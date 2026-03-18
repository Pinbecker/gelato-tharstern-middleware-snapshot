const crypto = require("crypto");
const { createHorizonOrderFromGelato } = require("../clients/horizon-opxml-client");
const {
  getTharsternToken,
  listJobsSinceDbTimestamp,
  updateJobFields
} = require("../clients/tharstern-client");
const { buildManualJobCheckpointStore } = require("../data/manual-job-checkpoint");
const {
  THARSTERN_URL,
  THARSTERN_TIMEOUT_MS,
  THARSTERN_MANUAL_JOB_WATCHER_ENABLED,
  THARSTERN_MANUAL_JOB_WATCHER_INTERVAL_MS,
  THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN,
  THARSTERN_MANUAL_JOB_API_CREATED_USERNAME,
  THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT,
  THARSTERN_MANUAL_JOB_TRIGGER_WORD,
  THARSTERN_MANUAL_JOB_VERBOSE_SKIP_LOGS,
  THARSTERN_MANUAL_JOB_LOG_HEARTBEAT,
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

function buildRequestId() {
  return crypto.randomUUID();
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch (err) {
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
        timeoutMs: THARSTERN_TIMEOUT_MS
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

  try {
    await initialize({ logEvent });

    const sinceDbTimestamp = await checkpointStore.getLastDbTimestamp();
    const isBootstrap = !sinceDbTimestamp;

    if (isBootstrap && typeof logEvent === "function") {
      logEvent("debug", "tharstern_manual_job_bootstrap_started", {
        requestId,
        bootstrapCount: THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT
      });
    }

    if (typeof logEvent === "function" && THARSTERN_MANUAL_JOB_LOG_HEARTBEAT) {
      logEvent("debug", "tharstern_manual_job_scan_started", {
        requestId,
        sinceDbTimestamp
      });
    }

    const authHeader = await getTharsternToken({
      baseUrl: THARSTERN_URL,
      timeoutMs: THARSTERN_TIMEOUT_MS,
      logEvent
    });

    const { jobs, detailsTimestamp, itemTimestamps } = await listJobsSinceDbTimestamp({
      baseUrl: THARSTERN_URL,
      authHeader,
      sinceDbTimestamp,
      timeoutMs: THARSTERN_TIMEOUT_MS,
      pageSize: isBootstrap ? THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT : undefined
    });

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
      logEvent("info", "tharstern_manual_job_timestamp_missing", {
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

    if (typeof logEvent === "function" && THARSTERN_MANUAL_JOB_LOG_HEARTBEAT) {
      logEvent("debug", "tharstern_manual_job_scan_completed", {
        requestId,
        sinceDbTimestamp,
        maxDbTimestamp,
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
      if (typeof logEvent === "function") {
        logEvent("error", "tharstern_manual_job_scan_unhandled_error", {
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

module.exports = {
  startManualJobWatcher,
  runManualJobScanOnce
};
