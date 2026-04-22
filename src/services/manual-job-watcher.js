const crypto = require("crypto");
const { sendSmtpMail } = require("../clients/email-client");
const { createHorizonOrderFromGelato } = require("../clients/horizon-opxml-client");
const {
  getTharsternToken,
  listJobsSinceDbTimestamp,
  updateJobFields
} = require("../clients/tharstern-client");
const { buildManualJobCheckpointStore } = require("../data/manual-job-checkpoint");
const {
  envTrue,
  THARSTERN_URL,
  THARSTERN_TIMEOUT_MS,
  THARSTERN_MANUAL_JOB_WATCHER_ENABLED,
  THARSTERN_MANUAL_JOB_WATCHER_INTERVAL_MS,
  THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN,
  THARSTERN_MANUAL_JOB_API_CREATED_USERNAME,
  THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT,
  THARSTERN_MANUAL_JOB_TRIGGER_WORD,
  THARSTERN_MANUAL_JOB_VERBOSE_SKIP_LOGS,
  THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N,
  IDEMPOTENCY_STORE,
  IDEMPOTENCY_REDIS_URL,
  STAGES
} = require("../config/runtime");

const checkpointStore = buildManualJobCheckpointStore({
  backend: IDEMPOTENCY_STORE,
  redisUrl: IDEMPOTENCY_REDIS_URL
});

let initialized = false;
let intervalHandle = null;
let scanInFlight = false;
let scanCycleCount = 0;

function buildRequestId() {
  return crypto.randomUUID();
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return "[unserializable-object]";
  }
}

function previewValue(value) {
  const type = value === null ? "null" : typeof value;
  if (type === "string") return { type, value: value.trim() };
  if (type === "number" || type === "boolean" || type === "bigint") return { type, value: String(value).trim() };
  if (type === "object") {
    const asString = safeStringify(value);
    return { type: Array.isArray(value) ? "array" : "object", value: asString.slice(0, 200) };
  }
  return { type, value: String(value) };
}

function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function extractErrorStatus(error) {
  return error?.response?.status ?? error?.cause?.response?.status ?? null;
}

function normalizeErrorMessage(error) {
  return error?.message || String(error);
}

function resolveAlertRecipient(primaryEnvName, fallbackEnvName) {
  const primary = String(process.env[primaryEnvName] || "").trim();
  if (primary) return primary;
  return String(process.env[fallbackEnvName] || "").trim();
}

function computeOutageDurationMinutes(startedAt, recoveredAt) {
  const startedMs = Date.parse(startedAt || "");
  const recoveredMs = Date.parse(recoveredAt || "");
  if (!Number.isFinite(startedMs) || !Number.isFinite(recoveredMs) || recoveredMs < startedMs) {
    return null;
  }
  return Math.round((recoveredMs - startedMs) / 60000);
}

function isOutageStage(stage) {
  return stage === "token_request" || stage === "list_jobs";
}

function buildManualTriggerAlertEmail({ jobNo, sordRef, customerCode, jobTitle, requestId }) {
  const createdAt = new Date().toISOString();
  const resolvedJobNo = jobNo ?? "UNKNOWN";
  const resolvedSord = sordRef ?? "UNKNOWN";
  const resolvedCustomer = customerCode ?? "UNKNOWN";
  const resolvedTitle = jobTitle ?? "UNKNOWN";
  const includeTestBanner = envTrue("PRODUCTION_ALERT_EMAIL_TEST_BANNER", false);

  const subject = `Production alert: Horizon Sales Order ${resolvedSord} created (manual trigger)`;

  const text = [
    ...(includeTestBanner ? ["THIS IS A TEST EMAIL - PLEASE IGNORE", ""] : []),
    "Hello Print Production Team,",
    "",
    "A new Horizon Sales Order has been created from a manually triggered Tharstern job.",
    "",
    `Tharstern Job Number: ${resolvedJobNo}`,
    `Horizon SORD Number: ${resolvedSord}`,
    `Customer Code: ${resolvedCustomer}`,
    `Job Title: ${resolvedTitle}`,
    `Created At (UTC): ${createdAt}`,
    `Request ID: ${requestId}`,
    "",
    "This order was created via a manual trigger in Tharstern, not from a Gelato webhook.",
    "",
    "Please proceed with the usual production checks.",
    "",
    "Regards,",
    "Gelato Middleware"
  ].join("\n");

  const rows = [
    ["Tharstern Job Number", resolvedJobNo],
    ["Horizon SORD Number", resolvedSord],
    ["Customer Code", resolvedCustomer],
    ["Job Title", resolvedTitle],
    ["Created At (UTC)", createdAt],
    ["Request ID", requestId]
  ]
    .map(([label, value]) => (
      `<tr>` +
      `<td style="padding:8px 12px;border:1px solid #d6dde6;background:#f5f7fa;font-weight:600;">${escapeHtml(label)}</td>` +
      `<td style="padding:8px 12px;border:1px solid #d6dde6;">${escapeHtml(value)}</td>` +
      `</tr>`
    ))
    .join("");

  const html =
    `<div style="font-family:Segoe UI,Arial,sans-serif;color:#1f2933;line-height:1.5;">` +
    (includeTestBanner
      ? `<p style="margin:0 0 12px 0;"><strong>THIS IS A TEST EMAIL - PLEASE IGNORE</strong></p>`
      : "") +
    `<p>Hello Print Production Team,</p>` +
    `<p>A new Horizon Sales Order has been created from a manually triggered Tharstern job.</p>` +
    `<table style="border-collapse:collapse;border-spacing:0;min-width:520px;">${rows}</table>` +
    `<p style="margin-top:16px;font-style:italic;">This order was created via a manual trigger in Tharstern, not from a Gelato webhook.</p>` +
    `<p>Please proceed with the usual production checks.</p>` +
    `<p>Regards,<br>Gelato Middleware</p>` +
    `</div>`;

  return { subject, text, html };
}

async function sendManualTriggerAlertBestEffort({ jobNo, sordRef, customerCode, jobTitle, requestId, logEvent }) {
  if (!envTrue("ENABLE_MANUAL_TRIGGER_ALERT_EMAILS", false)) {
    return false;
  }

  try {
    const message = buildManualTriggerAlertEmail({ jobNo, sordRef, customerCode, jobTitle, requestId });
    const info = await sendSmtpMail(message);
    if (typeof logEvent === "function") {
      logEvent("info", "manual_trigger_alert_email_sent", {
        requestId,
        jobNo: jobNo ?? null,
        sordRef: sordRef ?? null,
        customerCode: customerCode ?? null,
        messageId: info?.messageId || null,
        acceptedCount: Array.isArray(info?.accepted) ? info.accepted.length : null
      });
    }
    return true;
  } catch (err) {
    if (typeof logEvent === "function") {
      logEvent("warn", "manual_trigger_alert_email_failed", {
        requestId,
        jobNo: jobNo ?? null,
        sordRef: sordRef ?? null,
        customerCode: customerCode ?? null,
        message: normalizeErrorMessage(err)
      });
    }
    return false;
  }
}

function buildTharsternOutageAlertEmail({ requestId, stage, status, message, detectedAt }) {
  const subject = `Tharstern API outage detected (${stage})`;
  const text = [
    "Hello,",
    "",
    "The Gelato middleware detected a Tharstern API outage while running the manual job watcher.",
    "",
    `Detected At (UTC): ${detectedAt}`,
    `Stage: ${stage}`,
    `HTTP Status: ${status ?? "UNKNOWN"}`,
    `Message: ${message}`,
    `Request ID: ${requestId}`,
    `Base URL: ${THARSTERN_URL || "UNKNOWN"}`,
    "",
    "Only the first detection in the current outage window is emailed. Recovery resets the alert state.",
    "",
    "Regards,",
    "Gelato Middleware"
  ].join("\n");

  const rows = [
    ["Detected At (UTC)", detectedAt],
    ["Stage", stage],
    ["HTTP Status", status ?? "UNKNOWN"],
    ["Message", message],
    ["Request ID", requestId],
    ["Base URL", THARSTERN_URL || "UNKNOWN"]
  ]
    .map(([label, value]) => (
      `<tr>` +
      `<td style="padding:8px 12px;border:1px solid #d6dde6;background:#f5f7fa;font-weight:600;">${escapeHtml(label)}</td>` +
      `<td style="padding:8px 12px;border:1px solid #d6dde6;">${escapeHtml(value)}</td>` +
      `</tr>`
    ))
    .join("");

  const html =
    `<div style="font-family:Segoe UI,Arial,sans-serif;color:#1f2933;line-height:1.5;">` +
    `<p>Hello,</p>` +
    `<p>The Gelato middleware detected a Tharstern API outage while running the manual job watcher.</p>` +
    `<table style="border-collapse:collapse;border-spacing:0;min-width:520px;">${rows}</table>` +
    `<p style="margin-top:16px;">Only the first detection in the current outage window is emailed. Recovery resets the alert state.</p>` +
    `<p>Regards,<br>Gelato Middleware</p>` +
    `</div>`;

  return { subject, text, html };
}

async function sendTharsternOutageAlertBestEffort({ requestId, stage, status, message, detectedAt, logEvent }) {
  if (!envTrue("ENABLE_THARSTERN_OUTAGE_ALERT_EMAILS", false)) {
    return false;
  }

  const to = resolveAlertRecipient("THARSTERN_OUTAGE_ALERT_TO_ADDRESS", "SMTP_TO_ADDRESS");
  if (!to) {
    if (typeof logEvent === "function") {
      logEvent("warn", "tharstern_outage_alert_enabled_without_to_address", {
        requestId,
        stage
      });
    }
    return false;
  }

  try {
    const messagePayload = buildTharsternOutageAlertEmail({ requestId, stage, status, message, detectedAt });
    const info = await sendSmtpMail({
      ...messagePayload,
      to
    });
    if (typeof logEvent === "function") {
      logEvent("info", "tharstern_outage_alert_email_sent", {
        requestId,
        stage,
        status: status ?? null,
        to,
        messageId: info?.messageId || null,
        acceptedCount: Array.isArray(info?.accepted) ? info.accepted.length : null
      });
    }
    return true;
  } catch (error) {
    if (typeof logEvent === "function") {
      logEvent("warn", "tharstern_outage_alert_email_failed", {
        requestId,
        stage,
        status: status ?? null,
        to,
        message: normalizeErrorMessage(error)
      });
    }
    return false;
  }
}

function buildTharsternRecoveryAlertEmail({ requestId, recoveredAt, outageState }) {
  const durationMinutes = computeOutageDurationMinutes(outageState?.startedAt, recoveredAt);
  const subject = `Tharstern API recovered (${outageState?.stage || "unknown_stage"})`;
  const text = [
    "Hello,",
    "",
    "The Gelato middleware has successfully reconnected to the Tharstern API.",
    "",
    `Recovered At (UTC): ${recoveredAt}`,
    `Outage Started At (UTC): ${outageState?.startedAt || "UNKNOWN"}`,
    `Failed Stage: ${outageState?.stage || "UNKNOWN"}`,
    `Last Known HTTP Status: ${outageState?.status ?? "UNKNOWN"}`,
    `Last Known Message: ${outageState?.message || "UNKNOWN"}`,
    `Approx. Duration (minutes): ${durationMinutes ?? "UNKNOWN"}`,
    `Request ID: ${requestId}`,
    `Base URL: ${THARSTERN_URL || "UNKNOWN"}`,
    "",
    "Regards,",
    "Gelato Middleware"
  ].join("\n");

  const rows = [
    ["Recovered At (UTC)", recoveredAt],
    ["Outage Started At (UTC)", outageState?.startedAt || "UNKNOWN"],
    ["Failed Stage", outageState?.stage || "UNKNOWN"],
    ["Last Known HTTP Status", outageState?.status ?? "UNKNOWN"],
    ["Last Known Message", outageState?.message || "UNKNOWN"],
    ["Approx. Duration (minutes)", durationMinutes ?? "UNKNOWN"],
    ["Request ID", requestId],
    ["Base URL", THARSTERN_URL || "UNKNOWN"]
  ]
    .map(([label, value]) => (
      `<tr>` +
      `<td style="padding:8px 12px;border:1px solid #d6dde6;background:#f5f7fa;font-weight:600;">${escapeHtml(label)}</td>` +
      `<td style="padding:8px 12px;border:1px solid #d6dde6;">${escapeHtml(value)}</td>` +
      `</tr>`
    ))
    .join("");

  const html =
    `<div style="font-family:Segoe UI,Arial,sans-serif;color:#1f2933;line-height:1.5;">` +
    `<p>Hello,</p>` +
    `<p>The Gelato middleware has successfully reconnected to the Tharstern API.</p>` +
    `<table style="border-collapse:collapse;border-spacing:0;min-width:520px;">${rows}</table>` +
    `<p style="margin-top:16px;">Regards,<br>Gelato Middleware</p>` +
    `</div>`;

  return { subject, text, html };
}

async function sendTharsternRecoveryAlertBestEffort({ requestId, recoveredAt, outageState, logEvent }) {
  if (!envTrue("ENABLE_THARSTERN_RECOVERY_ALERT_EMAILS", false)) {
    return false;
  }

  const to = resolveAlertRecipient("THARSTERN_RECOVERY_ALERT_TO_ADDRESS", "THARSTERN_OUTAGE_ALERT_TO_ADDRESS");
  if (!to) {
    if (typeof logEvent === "function") {
      logEvent("warn", "tharstern_recovery_alert_enabled_without_to_address", {
        requestId,
        stage: outageState?.stage || null
      });
    }
    return false;
  }

  try {
    const messagePayload = buildTharsternRecoveryAlertEmail({ requestId, recoveredAt, outageState });
    const info = await sendSmtpMail({
      ...messagePayload,
      to
    });
    if (typeof logEvent === "function") {
      logEvent("info", "tharstern_recovery_alert_email_sent", {
        requestId,
        stage: outageState?.stage || null,
        status: outageState?.status ?? null,
        to,
        messageId: info?.messageId || null,
        acceptedCount: Array.isArray(info?.accepted) ? info.accepted.length : null
      });
    }
    return true;
  } catch (error) {
    if (typeof logEvent === "function") {
      logEvent("warn", "tharstern_recovery_alert_email_failed", {
        requestId,
        stage: outageState?.stage || null,
        status: outageState?.status ?? null,
        to,
        message: normalizeErrorMessage(error)
      });
    }
    return false;
  }
}

function normalizeString(value, { fieldName, logEvent, requestId, jobId, jobNo } = {}) {
  if (value === null || value === undefined) return "";

  const type = typeof value;
  if (type === "string") return value.trim();
  if (type === "number" || type === "boolean" || type === "bigint") return String(value).trim();

  // Fallback for objects/arrays/functions/symbols. We do not throw; we log the odd shape when context is provided.
  if (typeof logEvent === "function" && fieldName) {
    const preview = previewValue(value);
    logEvent("debug", "tharstern_manual_job_field_nonstring", {
      requestId,
      tharsternJobId: jobId || null,
      jobNo: jobNo || null,
      fieldName,
      fieldType: preview.type,
      fieldValue: preview.value
    });
  }

  if (type === "object" || type === "function" || type === "symbol") {
    const asString = safeStringify(value);
    return typeof asString === "string" ? asString.trim() : "";
  }

  return "";
}

function safeExtract(fieldFn, { fieldName, logEvent, requestId, jobId, jobNo }) {
  try {
    return { value: fieldFn() };
  } catch (err) {
    if (typeof logEvent === "function") {
      logEvent("warn", "tharstern_manual_job_field_access_error", {
        requestId,
        tharsternJobId: jobId || null,
        jobNo: jobNo || null,
        fieldName,
        message: err?.message || String(err)
      });
    }
    return { error: err };
  }
}

function extractTriggerField(job) {
  return job?.CustomerRef1 || null;
}

function extractCustomerCode(job) {
  return (
    job?.InvoiceCustomer?.Code ||
    job?.DeliveryCustomer?.Code ||
    job?.CustomerCode ||
    job?.TraderCode ||
    job?.Customer?.Code ||
    null
  );
}

function extractCreatedUser(job) {
  return job?.CreatedUserName || job?.CreatedBy || job?.CreatedByName || job?.CreatedUser || null;
}

function extractDbTimestamp(job) {
  return job?.TimeStamp || job?.DbTimeStamp || job?.dbTimeStamp || job?.DBTimestamp || job?.DbTimestamp || null;
}

function matchesTrigger(normalizedValue) {
  if (!normalizedValue) return false;
  return normalizedValue.toLowerCase() === THARSTERN_MANUAL_JOB_TRIGGER_WORD.toLowerCase();
}

function looksLikeSord(normalizedValue) {
  if (!normalizedValue) return false;
  return /^SORD\d+$/i.test(normalizedValue);
}

function shouldSkipByStatus(job) {
  const status = normalizeString(job?.Status || job?.JobStatus);
  if (!status) return false;
  const skip = new Set(["complete", "completed", "cancelled", "canceled", "invoiced", "closed"]);
  return skip.has(status.toLowerCase());
}

async function initialize({ logEvent }) {
  if (initialized) return;
  await checkpointStore.initialize({ logEvent });
  initialized = true;
}

async function processEligibleJob({ job, authHeader, dryRun, requestId, logEvent }) {
  const jobId = job?.ID || job?.JobID || job?.JobId || null;
  const jobNo = job?.JobNo || job?.JobNumber || job?.JobNoFormatted || null;
  const customerCode = normalizeString(extractCustomerCode(job));
  const buyersOrderNumber = jobNo ? `Tharstern JobNo: ${jobNo}` : `Tharstern JobId: ${jobId || "UNKNOWN"}`;
  const lineDescription = job?.Title || job?.Description || `Tharstern Job ${jobNo || jobId || "UNKNOWN"}`;
  const deliveryInformation = [
    "Created by Tharstern manual job watcher",
    jobNo ? `Tharstern JobNo: ${jobNo}` : "Tharstern JobNo: UNKNOWN",
    customerCode ? `Customer: ${customerCode}` : "Customer: UNKNOWN"
  ].join("\n");

  if (!customerCode) {
    if (typeof logEvent === "function") {
      logEvent("warn", "tharstern_manual_job_skipped_missing_customer", {
        requestId,
        tharsternJobId: jobId,
        jobNo,
        reason: "missing_customer_code"
      });
    }
    return { status: "missing_customer" };
  }

  if (!STAGES.horizon) {
    if (typeof logEvent === "function") {
      logEvent("info", "tharstern_manual_job_skipped_horizon_disabled", {
        requestId,
        tharsternJobId: jobId,
        jobNo
      });
    }
    return { status: "horizon_disabled" };
  }

  if (dryRun) {
    if (typeof logEvent === "function") {
      logEvent("info", "tharstern_manual_job_dry_run", {
        requestId,
        tharsternJobId: jobId,
        jobNo,
        customerCode,
        buyersOrderNumber,
        triggerWord: THARSTERN_MANUAL_JOB_TRIGGER_WORD
      });
    }
    return { status: "dry_run" };
  }

  const creation = await createHorizonOrderFromGelato({
    traderCode: customerCode,
    buyersOrderNumber,
    lineDescription,
    deliveryInformation
  });

  const sordRef = creation?.sordRef || buyersOrderNumber;

  if (typeof logEvent === "function") {
    logEvent("info", "tharstern_manual_job_horizon_created", {
      requestId,
      tharsternJobId: jobId,
      jobNo,
      customerCode,
      sordRef,
      status: creation?.status || null,
      triggerWord: THARSTERN_MANUAL_JOB_TRIGGER_WORD
    });
  }

  try {
    if (creation?.enabled !== false && sordRef) {
      await updateJobFields({
        baseUrl: THARSTERN_URL,
        authHeader,
        jobId,
        fieldsToUpdate: {
          CustomerOrderNo: sordRef,
          CustomerRef1: sordRef,
          CustomerReference: sordRef
        },
        timeoutMs: THARSTERN_TIMEOUT_MS,
        logEvent
      });

      if (typeof logEvent === "function") {
        logEvent("info", "tharstern_manual_job_horizon_success", {
          requestId,
          tharsternJobId: jobId,
          jobNo,
          sordRef,
          triggerWord: THARSTERN_MANUAL_JOB_TRIGGER_WORD
        });
      }

      await sendManualTriggerAlertBestEffort({
        jobNo,
        sordRef,
        customerCode,
        jobTitle: lineDescription,
        requestId,
        logEvent
      });
    }
  } catch (err) {
    if (typeof logEvent === "function") {
      logEvent("warn", "tharstern_manual_job_horizon_failed", {
        requestId,
        tharsternJobId: jobId,
        jobNo,
        message: err?.message || String(err),
        triggerWord: THARSTERN_MANUAL_JOB_TRIGGER_WORD
      });
    }
  }

  return creation;
}

async function runManualJobScanOnce({ logEvent, requestId: providedRequestId } = {}) {
  if (!THARSTERN_MANUAL_JOB_WATCHER_ENABLED) {
    return { processed: 0, maxDbTimestamp: null, disabled: true };
  }

  if (scanInFlight) {
    if (typeof logEvent === "function") {
      logEvent("debug", "tharstern_manual_job_scan_skipped_inflight", {});
    }
    return { processed: 0, maxDbTimestamp: null, inFlight: true };
  }

  const requestId = providedRequestId || buildRequestId();
  scanInFlight = true;
  scanCycleCount += 1;
  let scanStage = "initialize";
  let activeOutage = null;

  try {
    await initialize({ logEvent });
    activeOutage = await checkpointStore.getTharsternOutageState();

    const sinceDbTimestamp = await checkpointStore.getLastDbTimestamp();
    const isBootstrap = !sinceDbTimestamp;

    if (isBootstrap && typeof logEvent === "function") {
      logEvent("debug", "tharstern_manual_job_bootstrap_started", {
        requestId,
        bootstrapCount: THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT
      });
    }

    if (typeof logEvent === "function" && THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N > 0 && scanCycleCount % THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N === 0) {
      logEvent("debug", "tharstern_manual_job_scan_started", {
        requestId,
        sinceDbTimestamp
      });
    }

    scanStage = "token_request";
    const authHeader = await getTharsternToken({
      baseUrl: THARSTERN_URL,
      timeoutMs: THARSTERN_TIMEOUT_MS,
      logEvent
    });

    scanStage = "list_jobs";
    const { jobs, detailsTimestamp, itemTimestamps } = await listJobsSinceDbTimestamp({
      baseUrl: THARSTERN_URL,
      authHeader,
      sinceDbTimestamp,
      timeoutMs: THARSTERN_TIMEOUT_MS,
      pageSize: isBootstrap ? THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT : undefined,
      logEvent
    });

    if (activeOutage?.active) {
      const recoveredAt = new Date().toISOString();
      await checkpointStore.clearTharsternOutageState();
      if (typeof logEvent === "function") {
        logEvent("info", "tharstern_manual_job_outage_recovered", {
          requestId,
          recoveredAt,
          startedAt: activeOutage.startedAt || null,
          stage: activeOutage.stage || null,
          status: activeOutage.status ?? null,
          message: activeOutage.message || null
        });
      }
      await sendTharsternRecoveryAlertBestEffort({
        requestId,
        recoveredAt,
        outageState: activeOutage,
        logEvent
      });
      activeOutage = null;
    }

    const chosenMetaTimestamp = detailsTimestamp || (itemTimestamps && itemTimestamps.length
      ? itemTimestamps.reduce((max, ts) => {
          if (!max) return ts;
          return String(ts) > String(max) ? ts : max;
        }, null)
      : null);

    const stats = {
      scannedCount: 0,
      eligibleCount: 0,
      dryRunCount: 0,
      successCount: 0,
      failedCount: 0,
      skippedNoTriggerCount: 0,
      skippedAlreadyHasSordCount: 0,
      skippedApiCreatedCount: 0,
      skippedMissingCustomerCount: 0,
      skippedStatusCount: 0
    };

    if (typeof logEvent === "function") {
      logEvent("debug", "tharstern_manual_job_timestamp_selection", {
        requestId,
        detailsTimestampPresent: Boolean(detailsTimestamp),
        itemTimestampCount: Array.isArray(itemTimestamps) ? itemTimestamps.length : 0,
        chosenTimestamp: chosenMetaTimestamp || null
      });
    }

    if (!chosenMetaTimestamp && typeof logEvent === "function") {
      logEvent("debug", "tharstern_manual_job_timestamp_missing", {
        requestId,
        detailsTimestampPresent: Boolean(detailsTimestamp),
        itemTimestampCount: Array.isArray(itemTimestamps) ? itemTimestamps.length : 0
      });
    }

    let maxDbTimestamp = chosenMetaTimestamp || sinceDbTimestamp || null;

    for (const job of jobs) {
      stats.scannedCount += 1;
      const jobId = job?.ID || job?.JobID || job?.JobId || null;
      const jobNo = job?.JobNo || job?.JobNumber || job?.JobNoFormatted || null;

      try {
        const dbTsResult = safeExtract(() => extractDbTimestamp(job), {
          fieldName: "DbTimeStamp",
          logEvent,
          requestId,
          jobId,
          jobNo
        });
        const dbTs = dbTsResult.value || null;

        if (dbTs && (!maxDbTimestamp || String(dbTs) > String(maxDbTimestamp))) {
          maxDbTimestamp = dbTs;
        }

        const createdUserResult = safeExtract(() => extractCreatedUser(job), {
          fieldName: "CreatedUserName",
          logEvent,
          requestId,
          jobId,
          jobNo
        });
        if (createdUserResult.error) {
          if (typeof logEvent === "function") {
            logEvent("warn", "tharstern_manual_job_classification_error", {
              requestId,
              tharsternJobId: jobId || null,
              jobNo: jobNo || null,
              fieldName: "CreatedUserName",
              message: createdUserResult.error?.message || String(createdUserResult.error)
            });
          }
          continue;
        }

        const triggerResult = safeExtract(() => extractTriggerField(job), {
          fieldName: "CustomerRef1",
          logEvent,
          requestId,
          jobId,
          jobNo
        });
        if (triggerResult.error) {
          if (typeof logEvent === "function") {
            logEvent("warn", "tharstern_manual_job_classification_error", {
              requestId,
              tharsternJobId: jobId || null,
              jobNo: jobNo || null,
              fieldName: "CustomerRef1",
              message: triggerResult.error?.message || String(triggerResult.error)
            });
          }
          continue;
        }

        const customerCodeResult = safeExtract(() => extractCustomerCode(job), {
          fieldName: "CustomerCode",
          logEvent,
          requestId,
          jobId,
          jobNo
        });
        if (customerCodeResult.error) {
          if (typeof logEvent === "function") {
            logEvent("warn", "tharstern_manual_job_classification_error", {
              requestId,
              tharsternJobId: jobId || null,
              jobNo: jobNo || null,
              fieldName: "CustomerCode",
              message: customerCodeResult.error?.message || String(customerCodeResult.error)
            });
          }
          continue;
        }

        const createdUserName = normalizeString(createdUserResult.value, {
          fieldName: "CreatedUserName",
          logEvent,
          requestId,
          jobId,
          jobNo
        });
        const customerOrderNo = normalizeString(triggerResult.value, {
          fieldName: "CustomerRef1",
          logEvent,
          requestId,
          jobId,
          jobNo
        });
        const customerCode = normalizeString(customerCodeResult.value, {
          fieldName: "CustomerCode",
          logEvent,
          requestId,
          jobId,
          jobNo
        });

        if (THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN && typeof logEvent === "function") {
          const rawSnapshot = [
            { name: "CreatedUserName", result: createdUserResult },
            { name: "CustomerRef1", result: triggerResult },
            { name: "InvoiceCustomer.Code", result: safeExtract(() => job?.InvoiceCustomer?.Code, { fieldName: "InvoiceCustomer.Code", logEvent, requestId, jobId, jobNo }) },
            { name: "DeliveryCustomer.Code", result: safeExtract(() => job?.DeliveryCustomer?.Code, { fieldName: "DeliveryCustomer.Code", logEvent, requestId, jobId, jobNo }) }
          ].map(({ name, result }) => {
            const val = result?.value;
            return {
              fieldName: name,
              value: previewValue(val).value,
              fieldType: previewValue(val).type,
              error: result?.error ? (result.error?.message || String(result.error)) : null
            };
          });

          logEvent("debug", "tharstern_manual_job_raw_fields", {
            requestId,
            tharsternJobId: jobId || null,
            jobNo: jobNo || null,
            fields: rawSnapshot
          });
        }

        if (typeof logEvent === "function") {
          logEvent("debug", "tharstern_manual_job_detected", {
            requestId,
            tharsternJobId: jobId,
            jobNo,
            createdUserName: createdUserName || null,
            customerCode: customerCode || null,
            customerOrderNo: customerOrderNo || null,
            dbTimeStamp: dbTs || null
          });
        }

        if (shouldSkipByStatus(job)) {
          stats.skippedStatusCount += 1;
          if (THARSTERN_MANUAL_JOB_VERBOSE_SKIP_LOGS && typeof logEvent === "function") {
            logEvent("debug", "tharstern_manual_job_skipped_status", {
              requestId,
              tharsternJobId: jobId,
              jobNo,
              status: job?.Status || job?.JobStatus || null,
              dbTimeStamp: dbTs || null,
              triggerWord: THARSTERN_MANUAL_JOB_TRIGGER_WORD,
              reason: "status"
            });
          }
          continue;
        }

        if (
          THARSTERN_MANUAL_JOB_API_CREATED_USERNAME &&
          createdUserName &&
          createdUserName.toLowerCase() === THARSTERN_MANUAL_JOB_API_CREATED_USERNAME.toLowerCase()
        ) {
          stats.skippedApiCreatedCount += 1;
          if (THARSTERN_MANUAL_JOB_VERBOSE_SKIP_LOGS && typeof logEvent === "function") {
            logEvent("info", "tharstern_manual_job_skipped_api_created", {
              requestId,
              tharsternJobId: jobId,
              jobNo,
              createdUserName,
              dbTimeStamp: dbTs || null,
              triggerWord: THARSTERN_MANUAL_JOB_TRIGGER_WORD,
              reason: "api_created"
            });
          }
          continue;
        }

        const hasSord = looksLikeSord(customerOrderNo);
        const hasTrigger = matchesTrigger(customerOrderNo);

        if (hasSord) {
          stats.skippedAlreadyHasSordCount += 1;
          if (THARSTERN_MANUAL_JOB_VERBOSE_SKIP_LOGS && typeof logEvent === "function") {
            logEvent("info", "tharstern_manual_job_skipped_already_has_sord", {
              requestId,
              tharsternJobId: jobId,
              jobNo,
              customerOrderNo,
              dbTimeStamp: dbTs || null,
              triggerWord: THARSTERN_MANUAL_JOB_TRIGGER_WORD,
              reason: "already_has_sord"
            });
          }
          continue;
        }

        if (!hasTrigger) {
          stats.skippedNoTriggerCount += 1;
          if (THARSTERN_MANUAL_JOB_VERBOSE_SKIP_LOGS && typeof logEvent === "function") {
            logEvent("info", "tharstern_manual_job_skipped_no_trigger", {
              requestId,
              tharsternJobId: jobId,
              jobNo,
              customerOrderNo: customerOrderNo || null,
              dbTimeStamp: dbTs || null,
              triggerWord: THARSTERN_MANUAL_JOB_TRIGGER_WORD,
              reason: "missing_trigger"
            });
          }
          continue;
        }

        if (typeof logEvent === "function") {
          logEvent("info", "tharstern_manual_job_eligible", {
            requestId,
            tharsternJobId: jobId,
            jobNo,
            createdUserName: createdUserName || null,
            customerCode,
            dbTimeStamp: dbTs || null,
            dryRun: THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN,
            triggerWord: THARSTERN_MANUAL_JOB_TRIGGER_WORD
          });
        }
        stats.eligibleCount += 1;

        try {
          await processEligibleJob({
            job,
            authHeader,
            dryRun: THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN,
            requestId,
            logEvent
          });
          if (THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN) {
            stats.dryRunCount += 1;
          } else {
            stats.successCount += 1;
          }
        } catch (err) {
          if (typeof logEvent === "function") {
            logEvent("error", "tharstern_manual_job_processing_failed", {
              requestId,
              tharsternJobId: jobId,
              jobNo,
              message: err?.message || String(err)
            });
          }
          stats.failedCount += 1;
        }
      } catch (err) {
        if (typeof logEvent === "function") {
          logEvent("error", "tharstern_manual_job_classification_error", {
            requestId,
            tharsternJobId: jobId || null,
            jobNo: jobNo || null,
            message: err?.message || String(err)
          });
        }
        continue;
      }
    }

    if (typeof logEvent === "function" && THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N > 0 && scanCycleCount % THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N === 0) {
      logEvent("debug", "tharstern_manual_job_scan_completed", {
        requestId,
        sinceDbTimestamp,
        maxDbTimestamp,
        scanCycleCount,
        scannedCount: stats.scannedCount,
        eligibleCount: stats.eligibleCount,
        dryRunCount: stats.dryRunCount,
        successCount: stats.successCount,
        failedCount: stats.failedCount,
        skippedNoTriggerCount: stats.skippedNoTriggerCount,
        skippedAlreadyHasSordCount: stats.skippedAlreadyHasSordCount,
        skippedApiCreatedCount: stats.skippedApiCreatedCount,
        skippedMissingCustomerCount: stats.skippedMissingCustomerCount,
        skippedStatusCount: stats.skippedStatusCount
      });
    }

    if (isBootstrap && typeof logEvent === "function") {
      logEvent("debug", "tharstern_manual_job_bootstrap_completed", {
        requestId,
        bootstrapCount: THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT,
        maxDbTimestamp
      });
    }

    if (maxDbTimestamp !== null) {
      await checkpointStore.saveLastDbTimestamp(maxDbTimestamp);
    }

    return { processed: jobs.length, maxDbTimestamp };
  } catch (err) {
    const status = extractErrorStatus(err);
    const message = normalizeErrorMessage(err);

    if (typeof logEvent === "function") {
      logEvent("error", "tharstern_manual_job_scan_failed", {
        requestId,
        stage: scanStage,
        status: status ?? null,
        message
      });
    }

    if (isOutageStage(scanStage) && !activeOutage?.active) {
      const detectedAt = new Date().toISOString();
      activeOutage = {
        active: true,
        startedAt: detectedAt,
        stage: scanStage,
        status: status ?? null,
        message
      };

      await checkpointStore.saveTharsternOutageState(activeOutage);

      if (typeof logEvent === "function") {
        logEvent("error", "tharstern_manual_job_outage_detected", {
          requestId,
          stage: scanStage,
          status: status ?? null,
          message,
          startedAt: detectedAt
        });
      }

      await sendTharsternOutageAlertBestEffort({
        requestId,
        stage: scanStage,
        status,
        message,
        detectedAt,
        logEvent
      });
    }

    err.manualJobScanLogged = true;
    err.scanStage = scanStage;
    err.scanStatus = status ?? null;
    throw err;
  } finally {
    scanInFlight = false;
  }
}

function startManualJobWatcher({ logEvent }) {
  if (!THARSTERN_MANUAL_JOB_WATCHER_ENABLED) {
    if (typeof logEvent === "function") {
      logEvent("info", "tharstern_manual_job_watcher_disabled", {});
    }
    return;
  }

  if (intervalHandle) return;

  intervalHandle = setInterval(() => {
    void runManualJobScanOnce({ logEvent, requestId: buildRequestId() }).catch((err) => {
      if (err?.manualJobScanLogged) return;
      if (typeof logEvent === "function") {
        logEvent("error", "tharstern_manual_job_scan_unhandled_error", {
          stage: err?.scanStage || null,
          status: err?.scanStatus ?? null,
          message: err?.message || String(err)
        });
      }
    });
  }, THARSTERN_MANUAL_JOB_WATCHER_INTERVAL_MS);

  if (typeof logEvent === "function") {
    logEvent("debug", "tharstern_manual_job_watcher_started", {
      intervalMs: THARSTERN_MANUAL_JOB_WATCHER_INTERVAL_MS,
      dryRun: THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN
    });
  }
}

function stopManualJobWatcher() {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

module.exports = {
  startManualJobWatcher,
  stopManualJobWatcher,
  runManualJobScanOnce
};
