const crypto = require('crypto');
require('dotenv').config();

const { createHorizonOrderFromGelato } = require('../clients/horizon-opxml-client');
const { sendSmtpMail } = require('../clients/email-client');
const { sendTeamsText } = require('../clients/teams-client');
const tharsternClient = require('../clients/tharstern-client');
const referenceData = require('../data/reference-data');
const { buildIdempotencyStore } = require("../data/idempotency-store");
const { isAxiosTimeoutError, buildTimeoutMessage } = require('../utils/http-utils');
const {
    envTrue,
    THARSTERN_URL,
    IDEMPOTENCY_TTL_MS,
    LOG_LEVELS,
    LOG_LEVEL,
    THARSTERN_TIMEOUT_MS,
    THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS,
    THARSTERN_JOB_RECONCILE_BACKOFF_MS,
    ALERT_TIMEOUT_MS,
    IDEMPOTENCY_STORE,
    IDEMPOTENCY_REDIS_URL,
    IDEMPOTENCY_LEASE_MS,
    IDEMPOTENCY_RETRY_AFTER_SECONDS,
    STAGES
} = require('../config/runtime');

const idempotencyStore = buildIdempotencyStore({
    backend: IDEMPOTENCY_STORE,
    redisUrl: IDEMPOTENCY_REDIS_URL,
    ttlMs: IDEMPOTENCY_TTL_MS,
    logEvent
});
let idempotencyReadyPromise = null;

function setReferenceDataForTests(data = {}) {
    referenceData.setReferenceDataForTests(data);
}

function shouldLog(level) {
    const threshold = LOG_LEVELS[LOG_LEVEL] ?? LOG_LEVELS.info;
    const value = LOG_LEVELS[level] ?? LOG_LEVELS.info;
    return value >= threshold;
}

function logEvent(level, event, meta = {}) {
    if (!shouldLog(level)) return;
    const entry = {
        timestamp: new Date().toISOString(),
        level,
        event,
        ...meta
    };
    let line;
    try {
        line = JSON.stringify(entry);
    } catch (err) {
        line = safeJsonForLogs({ level, event, serializeError: err.message }, 8000);
    }
    if (line.length > 8000) {
        line = line.slice(0, 8000) + `<<TRUNCATED:${line.length - 8000}>>`;
    }
    if (level === "error") {
        console.error(line);
        return;
    }
    if (level === "warn") {
        console.warn(line);
        return;
    }
    console.log(line);
}

function getHeader(req, name) {
    if (!req || !name) return undefined;
    return req.get ? req.get(name) : req.headers?.[name.toLowerCase()];
}

function getRequestId(req) {
    return (
        getHeader(req, "x-request-id") ||
        getHeader(req, "x-correlation-id") ||
        crypto.randomUUID()
    );
}

function getTokenFromHeaders(req) {
    const tokenHeader = getHeader(req, "x-webhook-token") || getHeader(req, "x-gelato-token");
    if (tokenHeader) return String(tokenHeader).trim();

    const authHeader = getHeader(req, "authorization");
    if (!authHeader) return "";
    const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : "";
}

function timingSafeEqualStrings(a, b) {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
}

function verifyWebhookAuth(req) {
    if (!envTrue("ENABLE_WEBHOOK_AUTH", false)) {
        return { ok: true, mode: "disabled" };
    }

    const expectedToken = (
        process.env.WEBHOOK_AUTH_TOKEN ||
        process.env.GELATO_WEBHOOK_TOKEN ||
        ""
    ).trim();

    const hmacSecret = (
        process.env.WEBHOOK_HMAC_SECRET ||
        process.env.GELATO_WEBHOOK_SECRET ||
        ""
    ).trim();

    if (!expectedToken && !hmacSecret) {
        return { ok: false, status: 500, reason: "auth_enabled_without_secret" };
    }

    const suppliedToken = getTokenFromHeaders(req);
    if (expectedToken && suppliedToken && timingSafeEqualStrings(suppliedToken, expectedToken)) {
        return { ok: true, mode: "token" };
    }

    if (hmacSecret) {
        const signatureHeader =
            getHeader(req, "x-gelato-signature") ||
            getHeader(req, "x-hub-signature-256") ||
            getHeader(req, "x-webhook-signature") ||
            "";

        if (!signatureHeader) {
            return { ok: false, status: 401, reason: "missing_signature" };
        }

        const suppliedSignature = String(signatureHeader).split("=").pop().trim().toLowerCase();
        const bodyBuffer = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
        const expectedSignature = crypto
            .createHmac("sha256", hmacSecret)
            .update(bodyBuffer)
            .digest("hex")
            .toLowerCase();

        if (timingSafeEqualStrings(suppliedSignature, expectedSignature)) {
            return { ok: true, mode: "hmac" };
        }

        return { ok: false, status: 401, reason: "invalid_signature" };
    }

    return { ok: false, status: 401, reason: "invalid_token" };
}

function isIdempotencyEnabled() {
    return envTrue("ENABLE_IDEMPOTENCY", true);
}

async function initializeRuntime() {
    if (!isIdempotencyEnabled()) return;
    if (!idempotencyReadyPromise) {
        idempotencyReadyPromise = idempotencyStore.initialize();
    }
    await idempotencyReadyPromise;
}

function buildInProgressDuplicateResponse({ idempotencyKey, requestId, record }) {
    const retryAfter = IDEMPOTENCY_RETRY_AFTER_SECONDS;
    return {
        statusCode: 409,
        headers: { "Retry-After": String(retryAfter) },
        body: {
            code: "IDEMPOTENCY_IN_PROGRESS",
            message: "Request is already being processed",
            retryable: true,
            retryAfterSeconds: retryAfter,
            idempotencyKey,
            requestId,
            state: "in_progress",
            lastStage: record?.lastStage || null
        }
    };
}

async function acquireIdempotencyLease({ idempotencyKey, requestId }) {
    await initializeRuntime();
    const acquired = await idempotencyStore.acquire({
        idempotencyKey,
        owner: requestId,
        leaseMs: IDEMPOTENCY_LEASE_MS
    });

    if (acquired.status === "succeeded") {
        return {
            type: "replay_success",
            record: acquired.record
        };
    }

    if (acquired.status === "failed_terminal") {
        return {
            type: "replay_failure",
            record: acquired.record
        };
    }

    if (acquired.status === "in_progress") {
        return {
            type: "duplicate_in_progress",
            response: buildInProgressDuplicateResponse({
                idempotencyKey,
                requestId,
                record: acquired.record
            })
        };
    }

    return {
        type: "acquired",
        record: acquired.record
    };
}

async function saveIdempotencyCheckpoint({ idempotencyKey, requestId, checkpoint, lastStage }) {
    if (!idempotencyKey || !isIdempotencyEnabled()) return null;
    return idempotencyStore.saveCheckpoint({
        idempotencyKey,
        owner: requestId,
        leaseMs: IDEMPOTENCY_LEASE_MS,
        checkpoint,
        lastStage
    });
}

async function markIdempotencySucceeded({ idempotencyKey, requestId, statusCode, responseBody, checkpoint }) {
    if (!idempotencyKey || !isIdempotencyEnabled()) return null;
    return idempotencyStore.markSucceeded({
        idempotencyKey,
        owner: requestId,
        statusCode,
        responseBody,
        leaseMs: IDEMPOTENCY_LEASE_MS,
        checkpoint
    });
}

async function markIdempotencyFailed({
    idempotencyKey,
    requestId,
    statusCode,
    responseBody,
    retryable,
    lastStage,
    errorMessage,
    checkpoint
}) {
    if (!idempotencyKey || !isIdempotencyEnabled()) return null;
    return idempotencyStore.markFailed({
        idempotencyKey,
        owner: requestId,
        statusCode,
        responseBody,
        retryable,
        lastStage,
        errorMessage,
        checkpoint
    });
}

function buildIdempotencyKey(payload) {
    const explicitEventId = payload?.eventId || payload?.eventID || payload?.id || payload?.event_id;
    if (explicitEventId) return `event:${String(explicitEventId)}`;

    const estimateNumber = payload?.estimateNumber;
    const productSku = payload?.estimate?.[0]?.products?.[0]?.productSku || "unknown_sku";
    const quantity = payload?.estimate?.[0]?.quantity || "unknown_qty";
    if (estimateNumber) return `estimate:${estimateNumber}:${productSku}:${quantity}`;

    try {
        const digest = crypto
            .createHash("sha256")
            .update(JSON.stringify(payload || {}))
            .digest("hex");
        return `body:${digest}`;
    } catch {
        return null;
    }
}

async function resetIdempotencyStateForTests() {
    await initializeRuntime();
    if (typeof idempotencyStore.resetForTests === "function") {
        await idempotencyStore.resetForTests();
    }
}

function buildSuccessAlertMessage({ payload, estimateRef, jobNo, customerCode, jobTitle }) {
    return (
        `Middleware SUCCESS\n` +
        `EstimateNumber: ${payload?.estimateNumber ?? "UNKNOWN"}\n` +
        `EstimateRef: ${estimateRef ?? "UNKNOWN"}\n` +
        `JobNo: ${jobNo ?? "UNKNOWN"}\n` +
        `Customer: ${customerCode ?? "UNKNOWN"}\n` +
        `Title: ${jobTitle ?? "UNKNOWN"}\n` +
        `Stages: estimate=${STAGES.estimate} job=${STAGES.job} horizon=${STAGES.horizon}`
    );
}

function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function buildProductionAlertEmail({
    payload,
    estimateRef,
    jobNo,
    sordRef,
    customerCode,
    jobTitle,
    requestId
}) {
    const createdAt = new Date().toISOString();
    const gelatoEstimateId = payload?.estimateNumber ?? "UNKNOWN";
    const tharsternEstimateNumber = estimateRef ?? "UNKNOWN";
    const tharsternJobNumber = jobNo ?? "UNKNOWN";
    const horizonSordNumber = sordRef ?? "UNKNOWN";
    const resolvedCustomerCode = customerCode ?? "UNKNOWN";
    const resolvedJobTitle = jobTitle ?? "UNKNOWN";
    const subject = `Production alert: Horizon Sales Order ${horizonSordNumber} created`;
    const includeTestBanner = envTrue("PRODUCTION_ALERT_EMAIL_TEST_BANNER", false);

    const text = [
        ...(includeTestBanner ? ['THIS IS A TEST EMAIL - PLEASE IGNORE', ''] : []),
        'Hello Print Production Team,',
        '',
        'A new Horizon Sales Order has been created successfully by the Gelato middleware.',
        '',
        `Gelato Estimate ID: ${gelatoEstimateId}`,
        `Tharstern Estimate Number: ${tharsternEstimateNumber}`,
        `Tharstern Job Number: ${tharsternJobNumber}`,
        `Horizon SORD Number: ${horizonSordNumber}`,
        `Customer Code: ${resolvedCustomerCode}`,
        `Job Title: ${resolvedJobTitle}`,
        `Created At (UTC): ${createdAt}`,
        `Request ID: ${requestId}`,
        '',
        'Please proceed with the usual production checks.',
        '',
        'Regards,',
        'Gelato Middleware'
    ].join('\n');

    const rows = [
        ['Gelato Estimate ID', gelatoEstimateId],
        ['Tharstern Estimate Number', tharsternEstimateNumber],
        ['Tharstern Job Number', tharsternJobNumber],
        ['Horizon SORD Number', horizonSordNumber],
        ['Customer Code', resolvedCustomerCode],
        ['Job Title', resolvedJobTitle],
        ['Created At (UTC)', createdAt],
        ['Request ID', requestId]
    ]
        .map(([label, value]) => (
            `<tr>` +
            `<td style="padding:8px 12px;border:1px solid #d6dde6;background:#f5f7fa;font-weight:600;">${escapeHtml(label)}</td>` +
            `<td style="padding:8px 12px;border:1px solid #d6dde6;">${escapeHtml(value)}</td>` +
            `</tr>`
        ))
        .join('');

    const html =
        `<div style="font-family:Segoe UI,Arial,sans-serif;color:#1f2933;line-height:1.5;">` +
        (includeTestBanner
            ? `<p style="margin:0 0 12px 0;"><strong>THIS IS A TEST EMAIL - PLEASE IGNORE</strong></p>`
            : "") +
        `<p>Hello Print Production Team,</p>` +
        `<p>A new Horizon Sales Order has been created successfully by the Gelato middleware.</p>` +
        `<table style="border-collapse:collapse;border-spacing:0;min-width:520px;">${rows}</table>` +
        `<p style="margin-top:16px;">Please proceed with the usual production checks.</p>` +
        `<p>Regards,<br>Gelato Middleware</p>` +
        `</div>`;

    return { subject, text, html };
}

function shouldSendProductionAlertEmail({ horizonResult, productionAlertEmailSent }) {
    const confirmationStatusCode = Number(horizonResult?.creationConfirmedStatusCode);
    return (
        envTrue("ENABLE_PRODUCTION_ALERT_EMAILS", false) &&
        productionAlertEmailSent !== true &&
        horizonResult?.enabled === true &&
        horizonResult?.status === "created" &&
        horizonResult?.newlyCreated === true &&
        Boolean(horizonResult?.sordRef) &&
        (confirmationStatusCode === 200 || confirmationStatusCode === 201)
    );
}

async function sendProductionAlertEmailBestEffort({
    payload,
    estimateRef,
    jobNo,
    sordRef,
    customerCode,
    jobTitle,
    requestId,
    idempotencyKey
}) {
    let message;
    try {
        message = buildProductionAlertEmail({
            payload,
            estimateRef,
            jobNo,
            sordRef,
            customerCode,
            jobTitle,
            requestId
        });
    } catch (err) {
        logEvent("warn", "production_alert_email_message_build_failed", {
            requestId,
            idempotencyKey: idempotencyKey ?? null,
            message: err?.message || String(err)
        });
        return false;
    }

    try {
        const info = await sendSmtpMail(message);
        logEvent("info", "production_alert_email_sent", {
            requestId,
            idempotencyKey: idempotencyKey ?? null,
            estimateNumber: payload?.estimateNumber ?? null,
            estimateRef: estimateRef ?? null,
            jobNo: jobNo ?? null,
            sordRef: sordRef ?? null,
            messageId: info?.messageId || null,
            acceptedCount: Array.isArray(info?.accepted) ? info.accepted.length : null
        });
        return true;
    } catch (err) {
        logEvent("warn", "production_alert_email_failed", {
            requestId,
            idempotencyKey: idempotencyKey ?? null,
            estimateNumber: payload?.estimateNumber ?? null,
            estimateRef: estimateRef ?? null,
            jobNo: jobNo ?? null,
            sordRef: sordRef ?? null,
            message: err?.message || String(err)
        });
        return false;
    }
}

function getPrimaryGelatoSku(payload) {
    return payload?.estimate?.[0]?.products?.[0]?.productSku || null;
}

function buildIdempotencyInProgressBlockedAlertMessage({
    requestId,
    idempotencyKey,
    estimateNumber,
    gelatoSku,
    retryAfterSeconds,
    lastStage
}) {
    return (
        `Middleware IDEMPOTENCY BLOCKED - request already in progress\n` +
        `RequestId: ${requestId}\n` +
        `IdempotencyKey: ${idempotencyKey ?? "UNKNOWN"}\n` +
        `EstimateNumber: ${estimateNumber ?? "UNKNOWN"}\n` +
        `GelatoSku: ${gelatoSku ?? "UNKNOWN"}\n` +
        `Outcome: idempotency_in_progress_blocked\n` +
        `RetryAfterSeconds: ${retryAfterSeconds ?? "UNKNOWN"}\n` +
        `LastStage: ${lastStage ?? "UNKNOWN"}`
    );
}

function buildIdempotencySuccessReplayedAlertMessage({
    requestId,
    idempotencyKey,
    estimateNumber,
    gelatoSku,
    replayStatus,
    lastStage
}) {
    return (
        `Middleware IDEMPOTENCY REPLAY - duplicate request already succeeded\n` +
        `RequestId: ${requestId}\n` +
        `IdempotencyKey: ${idempotencyKey ?? "UNKNOWN"}\n` +
        `EstimateNumber: ${estimateNumber ?? "UNKNOWN"}\n` +
        `GelatoSku: ${gelatoSku ?? "UNKNOWN"}\n` +
        `Outcome: idempotency_success_replayed\n` +
        `ReplayType: stored_success\n` +
        `StoredStatusCode: ${replayStatus ?? "UNKNOWN"}\n` +
        `LastStage: ${lastStage ?? "UNKNOWN"}`
    );
}

function buildIdempotencyTerminalFailureReplayedAlertMessage({
    requestId,
    idempotencyKey,
    estimateNumber,
    gelatoSku,
    replayStatus,
    lastStage
}) {
    return (
        `Middleware IDEMPOTENCY REPLAY - duplicate request already failed terminally\n` +
        `RequestId: ${requestId}\n` +
        `IdempotencyKey: ${idempotencyKey ?? "UNKNOWN"}\n` +
        `EstimateNumber: ${estimateNumber ?? "UNKNOWN"}\n` +
        `GelatoSku: ${gelatoSku ?? "UNKNOWN"}\n` +
        `Outcome: idempotency_terminal_failure_replayed\n` +
        `ReplayType: stored_failure\n` +
        `StoredStatusCode: ${replayStatus ?? "UNKNOWN"}\n` +
        `LastStage: ${lastStage ?? "UNKNOWN"}`
    );
}

function sendTeamsNotification({ text }) {
    return sendTeamsText({
        text,
        enabled: envTrue("ENABLE_TEAMS_ALERTS", false),
        webhookUrl: process.env.TEAMS_WEBHOOK_URL,
        timeoutMs: ALERT_TIMEOUT_MS,
        logEvent,
        safeJsonForLogs,
        maskSecretUrl
    });
}

function notifyIdempotencyOutcomeBestEffort({
    text,
    requestId,
    idempotencyKey,
    estimateNumber,
    gelatoSku,
    outcome
}) {
    void sendTeamsNotification({ text }).catch((err) => {
        logEvent("warn", "teams_idempotency_alert_dispatch_unhandled_error", {
            requestId,
            idempotencyKey: idempotencyKey ?? null,
            estimateNumber: estimateNumber ?? null,
            gelatoSku: gelatoSku ?? null,
            outcome,
            message: err?.message || String(err)
        });
    });
}

function notifySuccessBestEffort({
    payload,
    estimateRef,
    jobNo,
    customerCode,
    jobTitle,
    requestId,
    idempotencyKey
}) {
    if (!envTrue("TEAMS_NOTIFY_ON_SUCCESS", false)) return;

    let text;
    try {
        text = buildSuccessAlertMessage({ payload, estimateRef, jobNo, customerCode, jobTitle });
    } catch (err) {
        logEvent("warn", "teams_success_alert_message_build_failed", {
            requestId,
            idempotencyKey: idempotencyKey ?? null,
            message: err?.message || String(err)
        });
        return;
    }

    void sendTeamsNotification({ text }).catch((err) => {
        logEvent("warn", "teams_success_alert_dispatch_unhandled_error", {
            requestId,
            idempotencyKey: idempotencyKey ?? null,
            message: err?.message || String(err)
        });
    });
}

function loadData() {
    referenceData.loadData(logEvent);
}

async function getReadinessStatus() {
    if (!referenceData.isDataLoaded()) {
        return { ready: false, reason: "reference_data_not_loaded" };
    }

    if (isIdempotencyEnabled()) {
        if (typeof idempotencyStore.checkHealth === "function") {
            const health = await idempotencyStore.checkHealth();
            if (!health?.ok) {
                return {
                    ready: false,
                    reason: health?.reason || "idempotency_store_unhealthy"
                };
            }
        } else {
            return { ready: false, reason: "idempotency_healthcheck_unavailable" };
        }
    }

    return { ready: true };
}

function safeJsonForLogs(obj, maxChars = 20000) {
    let s;
    try {
        s = JSON.stringify(obj, null, 2);
    } catch (e) {
        return `<<Could not stringify payload: ${e.message}>>`;
    }
    if (s.length > maxChars) {
        return s.slice(0, maxChars) + `\n<<TRUNCATED: ${s.length - maxChars} chars omitted>>`;
    }
    return s;
}

function maskSecretUrl(url) {
    if (!url) return "";
    // Mask Flow query signatures if present.
    return url.replace(/sig=[^&]+/i, "sig=***");
}

function extractTharsternProblems(err) {
    const problems = err?.response?.data?.Details?.Result?.Problems;
    if (Array.isArray(problems) && problems.length) return problems.join(" | ");
    return null;
}

function getGelatoMetadataValue(payload, key) {
    const arr = payload?.metadata;
    if (!Array.isArray(arr)) return "";
    const found = arr.find(m => m?.key === key);
    const val = found?.value;
    if (val === null || val === undefined) return "";
    if (typeof val === "string") return val.trim();
    try { return String(val).trim(); } catch { return ""; }
}

function buildEstimateNoteText({
    artworkInfo,
    internalInstructions,
    notesForCustomer,
    deliveryAddress,
    recipientContactName
}) {
    const a = (artworkInfo || "").trim();
    const i = (internalInstructions || "").trim();
    const n = (notesForCustomer || "").trim();
    const d = (deliveryAddress || "").trim();
    const r = (recipientContactName || "").trim();

    if (!a && !i && !n && !d && !r) return "";

    const artworkBlock = a ? a : "No artwork information";
    const internalBlock = i ? i : "No internal instructions";
    const customerBlock = n ? n : "No notes for customer";
    const deliveryBlock = d ? d : "No delivery address provided";
    const recipientBlock = r ? r : "No recipient contact name provided";

    return [
        "Artwork Information:",
        artworkBlock,
        "",
        "Internal Instructions:",
        internalBlock,
        "",
        "Notes for Customer:",
        customerBlock,
        "",
        "Delivery Address:",
        deliveryBlock,
        "",
        "Recipient Contact Name:",
        recipientBlock
    ].join("\n");
}

class ValidationError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = "ValidationError";
        this.code = details.code || "VALIDATION_ERROR";
        this.details = details;
    }
}

const RETRYABLE_VALIDATION_CODES = new Set([
    "CUSTOMER_ACCOUNT_IDENTIFIER_MISSING",
    "PART_MAPPING_MISSING"
]);

function isRetryableFailure(error) {
    if (error instanceof ValidationError) {
        return RETRYABLE_VALIDATION_CODES.has(error.code);
    }
    return true;
}
function findPaperCode(gelatoString, context = {}) {
    return referenceData.findPaperCode(gelatoString, logEvent, context);
}

function getAttribute(attributes, key) {
    const attr = attributes?.find(a => a.key === key);
    return attr ? attr.value : null;
}
// Find the first machine name for a given production step type.
function findMachineNameForType(productionSteps, machineType) {
    const step = productionSteps?.find(s => s.machineType === machineType);
    return step?.machineName || null;
}

// Prefer part print/prepress, then product print/prepress.
function getGelatoPressMachineName(part, product) {
    return (
        findMachineNameForType(part?.productionSteps, 'print') ||
        findMachineNameForType(part?.productionSteps, 'prepress') ||
        findMachineNameForType(product?.productionSteps, 'print') ||
        findMachineNameForType(product?.productionSteps, 'prepress') ||
        null
    );
}

/**
 * Main Webhook Handler
 */
async function handleGelatoWebhook(req, res) {
    const requestId = getRequestId(req);
    res.set("X-Request-Id", requestId);

    const startedAtMs = Date.now();
    let notifyStage = "start";
    let notifyEstimateRef = null;
    let notifyJobNo = null;
    let idempotencyKey = null;
    let idempotencyCheckpoint = {};
    let payload = {};
    let estimateId = null;
    let estimateRef = null;
    let estimateNotePosted = false;
    let jobId = null;
    let jobNo = null;
    let jobFieldsUpdated = false;
    let horizonResult = { enabled: false, status: "skipped" };
    let productionAlertEmailSent = false;
    let sordWritebackDone = false;

    const persistCheckpoint = async (checkpoint, lastStage) => {
        idempotencyCheckpoint = { ...idempotencyCheckpoint, ...(checkpoint || {}) };
        await saveIdempotencyCheckpoint({
            idempotencyKey,
            requestId,
            checkpoint,
            lastStage
        });
    };

    const respondSuccess = async ({ responsePayload, estimateRef, jobNo, customerCode, jobTitle }) => {
        await markIdempotencySucceeded({
            idempotencyKey,
            requestId,
            statusCode: 200,
            responseBody: responsePayload,
            checkpoint: {
                ...idempotencyCheckpoint,
                estimateId: responsePayload?.estimateId ?? estimateId,
                estimateRef: responsePayload?.estimateRef ?? estimateRef,
                estimateNotePosted,
                jobId: responsePayload?.jobId ?? jobId,
                jobNo: responsePayload?.jobNo ?? jobNo,
                jobFieldsUpdated,
                horizonResult: responsePayload?.horizonResult ?? horizonResult,
                productionAlertEmailSent,
                sordWritebackDone
            }
        });
        logEvent("info", "webhook_success", {
            requestId,
            idempotencyKey,
            estimateNumber: payload?.estimateNumber ?? null,
            estimateRef: estimateRef ?? null,
            jobNo: jobNo ?? null,
            durationMs: Date.now() - startedAtMs
        });

        const response = res.status(200).json(responsePayload);
        notifySuccessBestEffort({
            payload,
            estimateRef,
            jobNo,
            customerCode,
            jobTitle,
            requestId,
            idempotencyKey
        });
        return response;
    };

    try {
        payload = req.body || {};
        logEvent("info", "webhook_received", {
            requestId,
            estimateNumber: payload?.estimateNumber ?? null,
            stageSwitches: STAGES
        });

        const authResult = verifyWebhookAuth(req);
        if (!authResult.ok) {
            logEvent("warn", "webhook_auth_failed", {
                requestId,
                reason: authResult.reason
            });
            const authStatus = authResult.status || 401;
            const authBody = { error: "Unauthorized webhook request" };

            if (isIdempotencyEnabled()) {
                idempotencyKey = buildIdempotencyKey(payload);
                if (idempotencyKey) {
                    const lease = await acquireIdempotencyLease({ idempotencyKey, requestId });
                    if (
                        lease.type === "replay_failure" &&
                        lease.record?.finalResponseBody?.error === "Unauthorized webhook request"
                    ) {
                        const replayStatus = lease.record?.finalStatusCode || authStatus;
                        const replayBody = lease.record?.finalResponseBody || authBody;
                        const gelatoSku = getPrimaryGelatoSku(payload);
                        const lastStage = lease.record?.lastStage || null;
                        logEvent("warn", "webhook_auth_duplicate_replay_failure", {
                            requestId,
                            idempotencyKey,
                            estimateNumber: payload?.estimateNumber ?? null,
                            gelatoSku,
                            statusCode: replayStatus,
                            lastStage
                        });
                        notifyIdempotencyOutcomeBestEffort({
                            text: buildIdempotencyTerminalFailureReplayedAlertMessage({
                                requestId,
                                idempotencyKey,
                                estimateNumber: payload?.estimateNumber ?? null,
                                gelatoSku,
                                replayStatus,
                                lastStage
                            }),
                            requestId,
                            idempotencyKey,
                            estimateNumber: payload?.estimateNumber ?? null,
                            gelatoSku,
                            outcome: "idempotency_terminal_failure_replayed"
                        });
                        return res.status(replayStatus).json({
                            ...replayBody,
                            duplicate: true,
                            idempotencyKey,
                            retryable: false
                        });
                    }

                    if (lease.type === "acquired") {
                        await markIdempotencyFailed({
                            idempotencyKey,
                            requestId,
                            statusCode: authStatus,
                            responseBody: authBody,
                            retryable: false,
                            lastStage: "auth",
                            errorMessage: authResult.reason,
                            checkpoint: {}
                        });
                    }
                }
            }

            return res.status(authStatus).json(authBody);
        }

        if (authResult.mode !== "disabled") {
            logEvent("info", "webhook_auth_verified", {
                requestId,
                mode: authResult.mode
            });
        }

        if (!STAGES.estimate) {
            return res.status(500).send("ENABLE_THARSTERN_ESTIMATE is false; refusing to process webhook");
        }

        if (isIdempotencyEnabled()) {
            idempotencyKey = buildIdempotencyKey(payload);

            if (idempotencyKey) {
                const estimateNumber = payload?.estimateNumber ?? null;
                const gelatoSku = getPrimaryGelatoSku(payload);
                const lease = await acquireIdempotencyLease({ idempotencyKey, requestId });
                if (lease.type === "replay_success") {
                    const replayStatus = lease.record?.finalStatusCode || 200;
                    const replayBody = lease.record?.finalResponseBody || {};
                    const lastStage = lease.record?.lastStage || null;
                    logEvent("warn", "webhook_duplicate_skipped", {
                        requestId,
                        idempotencyKey,
                        estimateNumber,
                        gelatoSku,
                        lastStage
                    });
                    notifyIdempotencyOutcomeBestEffort({
                        text: buildIdempotencySuccessReplayedAlertMessage({
                            requestId,
                            idempotencyKey,
                            estimateNumber,
                            gelatoSku,
                            replayStatus,
                            lastStage
                        }),
                        requestId,
                        idempotencyKey,
                        estimateNumber,
                        gelatoSku,
                        outcome: "idempotency_success_replayed"
                    });

                    if (replayStatus >= 200 && replayStatus < 300) {
                        return res.status(replayStatus).json({
                            ...replayBody,
                            duplicate: true,
                            idempotencyKey
                        });
                    }

                    return res.status(replayStatus).json({
                        ...replayBody,
                        duplicate: true,
                        idempotencyKey,
                        retryable: lease.record?.retryable !== false
                    });
                }

                if (lease.type === "replay_failure") {
                    const replayStatus = lease.record?.finalStatusCode || 400;
                    const replayBody = lease.record?.finalResponseBody || { error: "Webhook previously failed" };
                    const lastStage = lease.record?.lastStage || null;
                    logEvent("warn", "webhook_duplicate_replay_failure", {
                        requestId,
                        idempotencyKey,
                        estimateNumber,
                        gelatoSku,
                        statusCode: replayStatus,
                        lastStage
                    });
                    notifyIdempotencyOutcomeBestEffort({
                        text: buildIdempotencyTerminalFailureReplayedAlertMessage({
                            requestId,
                            idempotencyKey,
                            estimateNumber,
                            gelatoSku,
                            replayStatus,
                            lastStage
                        }),
                        requestId,
                        idempotencyKey,
                        estimateNumber,
                        gelatoSku,
                        outcome: "idempotency_terminal_failure_replayed"
                    });
                    return res.status(replayStatus).json({
                        ...replayBody,
                        duplicate: true,
                        idempotencyKey,
                        retryable: false
                    });
                }

                if (lease.type === "duplicate_in_progress") {
                    const duplicateResponse = lease.response;
                    const retryAfterSeconds = duplicateResponse?.body?.retryAfterSeconds ?? IDEMPOTENCY_RETRY_AFTER_SECONDS;
                    const lastStage = duplicateResponse?.body?.lastStage || null;
                    logEvent("warn", "webhook_duplicate_in_flight", {
                        requestId,
                        idempotencyKey,
                        estimateNumber,
                        gelatoSku,
                        retryAfterSeconds,
                        lastStage
                    });
                    notifyIdempotencyOutcomeBestEffort({
                        text: buildIdempotencyInProgressBlockedAlertMessage({
                            requestId,
                            idempotencyKey,
                            estimateNumber,
                            gelatoSku,
                            retryAfterSeconds,
                            lastStage
                        }),
                        requestId,
                        idempotencyKey,
                        estimateNumber,
                        gelatoSku,
                        outcome: "idempotency_in_progress_blocked"
                    });
                    for (const [name, value] of Object.entries(duplicateResponse.headers || {})) {
                        res.set(name, value);
                    }
                    return res.status(duplicateResponse.statusCode).json(duplicateResponse.body);
                }

                idempotencyCheckpoint = lease.record?.checkpoint || {};
                estimateId = idempotencyCheckpoint.estimateId || null;
                estimateRef = idempotencyCheckpoint.estimateRef || null;
                notifyEstimateRef = estimateRef;
                estimateNotePosted = idempotencyCheckpoint.estimateNotePosted === true;
                jobId = idempotencyCheckpoint.jobId || null;
                jobNo = idempotencyCheckpoint.jobNo || null;
                notifyJobNo = jobNo;
                jobFieldsUpdated = idempotencyCheckpoint.jobFieldsUpdated === true;
                horizonResult = idempotencyCheckpoint.horizonResult || { enabled: false, status: "skipped" };
                productionAlertEmailSent = idempotencyCheckpoint.productionAlertEmailSent === true;
                sordWritebackDone = idempotencyCheckpoint.sordWritebackDone === true;
            } else {
                logEvent("warn", "idempotency_key_missing", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null
                });
            }
        }

        if (!Array.isArray(payload.estimate) || payload.estimate.length < 1) {
            throw new ValidationError("Invalid payload: estimate array missing", {
                code: "ESTIMATE_ARRAY_MISSING"
            });
        }

        const estimate = payload.estimate[0];
        const product = estimate?.products?.[0];
        if (!product) {
            throw new ValidationError("Invalid payload: first estimate product missing", {
                code: "FIRST_PRODUCT_MISSING"
            });
        }

        const gelatoSku = product.productSku;
        const jobTitle = payload.jobName || `Gelato ${payload.estimateNumber || "Order"} - ${gelatoSku}`;
        const customerCode = String(payload?.customer?.accountIdentifier || "").trim();
        if (!customerCode) {
            logEvent("warn", "payload_validation_failed", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                reason: "missing_customer_account_identifier"
            });
            throw new ValidationError("Invalid payload: customer.accountIdentifier is required", {
                code: "CUSTOMER_ACCOUNT_IDENTIFIER_MISSING"
            });
        }

        const artworkInfo = getGelatoMetadataValue(payload, "artwork-information");
        const internalInstructions = getGelatoMetadataValue(payload, "internal-instructions");
        const notesForCustomer = getGelatoMetadataValue(payload, "notes-for-customer");
        const deliveryAddress = getGelatoMetadataValue(payload, "delivery-address");
        const recipientContactName = getGelatoMetadataValue(payload, "recipient-contact-name");

        const estimateNoteText = buildEstimateNoteText({
            artworkInfo,
            internalInstructions,
            notesForCustomer,
            deliveryAddress,
            recipientContactName
        });

        logEvent("info", "webhook_mapped_identity", {
            requestId,
            estimateNumber: payload?.estimateNumber ?? null,
            customerCode,
            gelatoSku,
            title: jobTitle
        });

        const requestLogContext = {
            requestId,
            estimateNumber: payload?.estimateNumber ?? null,
            gelatoSku
        };

        const productMap = referenceData.getProductMap();
        const mapping = productMap[gelatoSku];
        if (!mapping) {
            logEvent("warn", "product_mapping_missing", {
                ...requestLogContext,
                stage: "product_mapping",
                gelatoSku
            });
            throw new Error(`Unknown SKU: ${gelatoSku}`);
        }

        logEvent("info", "product_mapping_resolved", {
            ...requestLogContext,
            stage: "product_mapping",
            productTypeId: mapping.ProductTypeID
        });

        const gelatoSize = getAttribute(product.attributes, 'finishedSize');
        let tharsternSize;

        if (gelatoSize && gelatoSize !== "Custom Size") {
            const mappedSizeFromMap = referenceData.getSizeMap()[gelatoSize];
            const mappedSize = mappedSizeFromMap || gelatoSize;
            tharsternSize = { "Code": mappedSize };
            logEvent("info", "size_resolved", {
                ...requestLogContext,
                stage: "size_resolution",
                originalSize: gelatoSize,
                resolvedSize: mappedSize,
                reason: mappedSizeFromMap ? "size_map_match" : "size_passthrough"
            });
        } else {
            const width = parseFloat(getAttribute(product.attributes, 'finishedWidth'));
            const depth = parseFloat(getAttribute(product.attributes, 'finishedHeight'));
            tharsternSize = {
                "Width": width,
                "Depth": depth
            };
            logEvent("info", "size_resolved", {
                ...requestLogContext,
                stage: "size_resolution",
                originalSize: gelatoSize || null,
                resolvedSize: null,
                width: Number.isNaN(width) ? null : width,
                depth: Number.isNaN(depth) ? null : depth,
                reason: "custom_dimensions"
            });
        }

        const unmappedPartSkus = [];
        const pageCounts = [];
        let paperFallbackUsed = false;
        const tharsternParts = product.parts.map(part => {
            const partSku = part.productSku;
            const partName = part?.name || null;
            const partLogContext = {
                ...requestLogContext,
                stage: "part_mapping",
                partSku: partSku || null,
                partName
            };

            const partEntry = Object.keys(mapping.Parts).find(key => key.toLowerCase() === partSku.toLowerCase());
            const tharsternPartID = partEntry ? mapping.Parts[partEntry] : null;

            if (!tharsternPartID) {
                unmappedPartSkus.push(String(partSku || "UNKNOWN_PART"));
                return null;
            }

            logEvent("info", "part_mapping_resolved", {
                ...partLogContext,
                tharsternPartId: parseInt(tharsternPartID)
            });

            const bleedValue = parseFloat(getAttribute(part.attributes, 'bleed')) || 0;
            const hasBleed = bleedValue > 0;

            const isSheetWork = part.productionSteps.some(step =>
                step.machineName && step.machineName.toLowerCase().includes('sheetwork')
            );

            const gPages = getAttribute(part.attributes, 'pageCount');
            const gLeaves = getAttribute(part.attributes, 'leaves');
            const finalPageCount = gLeaves ? (parseInt(gLeaves) * 2) : parseInt(gPages || 2);
            pageCounts.push(finalPageCount);

            const substrateStep = part.productionSteps.find(s => s.machineType === 'substrate');
            const substrateName = getAttribute(substrateStep?.attributes, 'substrateName');
            const paperResolution = findPaperCode(substrateName, {
                ...partLogContext,
                stage: "paper_resolution"
            });
            const paperCode = paperResolution.code;
            if (paperResolution.fallbackUsed) {
                paperFallbackUsed = true;
            }

            const gelatoMachineName = getGelatoPressMachineName(part, product);
            const tharsternPressName = referenceData.getPressMap()[gelatoMachineName] || null;
            logEvent("info", "press_mapping_resolved", {
                ...partLogContext,
                stage: "press_resolution",
                machineName: gelatoMachineName || null,
                resolvedPress: tharsternPressName || null
            });

            const colourRaw = getAttribute(part.attributes, 'color') || "4/4";
            const [front, back] = colourRaw.split('/').map(Number);

            if (front === 0 && back === 0) {
                throw new Error(`NO_PRINTING_NOT_SUPPORTED: Estimate ${estimate.estimateNumber} color ${colourRaw} for SKU ${gelatoSku} (part ${partSku}).`);
            }

            const partObj = {
                "ProductTypePartID": parseInt(tharsternPartID),
                "PaperCode": paperCode,
                "Pages": finalPageCount,
                "FrontProcess": isNaN(front) ? 4 : front,
                "BackProcess": isNaN(back) ? 4 : back,
                "Bleed": hasBleed,
                "BleedTop": bleedValue,
                "BleedBottom": bleedValue,
                "BleedLeft": bleedValue,
                "BleedRight": bleedValue,
                "IsForceSheetWork": isSheetWork
            };

            if (tharsternPressName) partObj.SpecificPress = tharsternPressName;
            return partObj;
        }).filter(p => p !== null);

        if (unmappedPartSkus.length > 0) {
            const uniqueUnmappedSkus = [...new Set(unmappedPartSkus)];
            logEvent("warn", "part_mapping_missing", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                gelatoSku,
                stage: "part_mapping",
                unmappedPartSkus: uniqueUnmappedSkus
            });
            throw new ValidationError(
                `PART_MAPPING_MISSING: Missing Tharstern part mapping for SKU(s): ${uniqueUnmappedSkus.join(", ")}`,
                { code: "PART_MAPPING_MISSING", unmappedPartSkus: uniqueUnmappedSkus }
            );
        }

        const isNotepad = gelatoSku === 'notepads';
        const anyPartNeedsBackingBoard = product.parts?.some(p =>
            String(getAttribute(p.attributes, 'backingBoardIncluded') || '').trim().toLowerCase() === 'yes'
        );

        if (isNotepad && anyPartNeedsBackingBoard) {
            logEvent("info", "notepad_backing_board_added", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null
            });

            tharsternParts.push({
                "ProductTypePartID": 93,
                "PaperCode": "BACKINGBOARD",
                "Pages": 2,
                "FrontProcess": 0,
                "BackProcess": 0,
                "IsNoPrinting": true
            });
        }

        const anyHasSpecificPress = tharsternParts.some(p => !!p.SpecificPress);

        if (anyHasSpecificPress) {
            const missingIndex = tharsternParts.findIndex(p =>
                !p.SpecificPress && !(p.IsNoPrinting === true)
            );

            if (missingIndex >= 0) {
                const missingPart = tharsternParts[missingIndex];
                const missingPartId = missingPart?.ProductTypePartID;
                const productLevelMachineName = getGelatoPressMachineName(null, product);
                logEvent("warn", "press_mapping_missing", {
                    ...requestLogContext,
                    stage: "press_resolution",
                    missingPartIndex: missingIndex,
                    missingProductTypePartId: missingPartId ?? null,
                    productLevelMachineName: productLevelMachineName || null
                });

                throw new Error(
                    `PRESS_MAPPING_MISSING: Tharstern requires SpecificPress on all parts when any part has it. ` +
                    `Missing on Parts[${missingIndex}] ProductTypePartID=${missingPartId}. ` +
                    `Product-level machineName="${productLevelMachineName || "UNKNOWN"}". ` +
                    `Check PressMap.json for Gelato machineName aliases (including typos like "Xeorx").`
                );
            }
        }

        const tharsternPayload = {
            "ProductTypeID": mapping.ProductTypeID,
            "Title": jobTitle,
            "Customer": { "Code": customerCode },
            "Quantity": parseInt(estimate.quantity),
            "TotalPrice": parseFloat(estimate.pricing.totalPrice),
            "IsLocked": false,
            "FinishedSize": tharsternSize,
            "RequiredDateTime": new Date(Date.now() + 86400000).toISOString(),
            "Parts": tharsternParts
        };

        const paperCodesUsed = [...new Set(tharsternParts.map(part => part.PaperCode).filter(Boolean))];
        const pressCodesUsed = [...new Set(tharsternParts.map(part => part.SpecificPress).filter(Boolean))];
        const quantity = parseInt(estimate.quantity);
        const pageCountSummary = pageCounts.length > 0
            ? {
                min: Math.min(...pageCounts),
                max: Math.max(...pageCounts),
                total: pageCounts.reduce((sum, value) => sum + value, 0)
            }
            : null;

        logEvent("info", "tharstern_estimate_payload_summary", {
            ...requestLogContext,
            stage: "tharstern_estimate_payload",
            productTypeId: mapping.ProductTypeID,
            partsCount: tharsternParts.length,
            paperCodesUsed,
            pressCodesUsed,
            resolvedSize: tharsternSize?.Code ?? null,
            quantity: Number.isNaN(quantity) ? null : quantity,
            pageCountSummary,
            paperFallbackUsed
        });

        logEvent("info", "tharstern_estimate_start", {
            requestId,
            estimateNumber: payload?.estimateNumber ?? null,
            productTypeId: mapping.ProductTypeID,
            partsCount: tharsternParts.length
        });

        const authHeader = await tharsternClient.getTharsternToken({
            baseUrl: THARSTERN_URL,
            timeoutMs: THARSTERN_TIMEOUT_MS,
            logEvent
        });
        if (!estimateId) {
            let apiResponse;
            const estimateStart = Date.now();
            try {
                notifyStage = "tharstern_estimate";

                apiResponse = await tharsternClient.createEstimateRequest({
                    baseUrl: THARSTERN_URL,
                    authHeader,
                    payload: tharsternPayload,
                    timeoutMs: THARSTERN_TIMEOUT_MS,
                    logEvent
                });
            } catch (err) {
                const errorMessage = isAxiosTimeoutError(err)
                    ? buildTimeoutMessage("Tharstern estimate creation", THARSTERN_TIMEOUT_MS)
                    : err.message;
                logEvent("error", "tharstern_estimate_failed", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null,
                    durationMs: Date.now() - estimateStart,
                    message: errorMessage,
                    status: err?.response?.status ?? null
                });
                if (envTrue("LOG_VERBOSE_PAYLOADS", false)) {
                    logEvent("debug", "tharstern_estimate_debug_payloads", {
                        requestId,
                        inboundPayload: payload,
                        outboundPayload: tharsternPayload
                    });
                }
                throw err;
            }

            estimateId = apiResponse.data?.Details?.Estimate?.ID ?? null;
            estimateRef = apiResponse.data?.Details?.Estimate?.EstimateRef ?? null;
            notifyEstimateRef = estimateRef;

            if (!estimateId) {
                throw new Error("Estimate created but EstimateID missing from response");
            }

            logEvent("info", "tharstern_estimate_success", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                estimateId,
                estimateRef,
                durationMs: Date.now() - estimateStart
            });

            await persistCheckpoint(
                { estimateId, estimateRef },
                "tharstern_estimate_created"
            );
        } else {
            logEvent("info", "tharstern_estimate_resume_from_checkpoint", {
                requestId,
                idempotencyKey,
                estimateId,
                estimateRef: estimateRef ?? null
            });
        }

        if (estimateNoteText) {
            if (!estimateNotePosted) {
                try {
                    notifyStage = "tharstern_estimate_note";
                    await tharsternClient.postEstimateNote({
                        baseUrl: THARSTERN_URL,
                        authHeader,
                        estimateId,
                        noteText: estimateNoteText,
                        timeoutMs: THARSTERN_TIMEOUT_MS,
                        logEvent
                    });
                    logEvent("info", "tharstern_estimate_note_success", {
                        requestId,
                        estimateNumber: payload?.estimateNumber ?? null,
                        estimateId
                    });
                    estimateNotePosted = true;
                    await persistCheckpoint(
                        { estimateNotePosted: true },
                        "tharstern_estimate_note_created"
                    );
                } catch (err) {
                    const errorMessage = isAxiosTimeoutError(err)
                        ? buildTimeoutMessage("Tharstern estimate note creation", THARSTERN_TIMEOUT_MS)
                        : err.message;
                    logEvent("error", "tharstern_estimate_note_failed", {
                        requestId,
                        estimateNumber: payload?.estimateNumber ?? null,
                        estimateId,
                        message: errorMessage,
                        status: err?.response?.status ?? null
                    });
                    throw err;
                }
            } else {
                logEvent("info", "tharstern_estimate_note_resume_from_checkpoint", {
                    requestId,
                    idempotencyKey,
                    estimateId
                });
            }
        } else {
            logEvent("debug", "tharstern_estimate_note_skipped", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                reason: "metadata_empty"
            });
        }

        if (!STAGES.job) {
            logEvent("info", "tharstern_job_stage_skipped", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null
            });

            const responsePayload = { estimateId, estimateRef, jobId, jobNo, horizonResult };
            return respondSuccess({
                responsePayload,
                estimateRef,
                jobNo: "(skipped)",
                customerCode,
                jobTitle
            });
        }

        if (!jobId) {
            let jobResponse;
            const jobCreateStart = Date.now();
            let reconciledJob = null;
            try {
                notifyStage = "tharstern_job_create";
                jobResponse = await tharsternClient.createJobFromEstimate({
                    baseUrl: THARSTERN_URL,
                    authHeader,
                    estimateId,
                    timeoutMs: THARSTERN_TIMEOUT_MS,
                    logEvent
                });
            } catch (err) {
                const timedOut = isAxiosTimeoutError(err);
                const errorMessage = timedOut
                    ? buildTimeoutMessage("Tharstern job creation", THARSTERN_TIMEOUT_MS)
                    : err.message;

                logEvent("error", timedOut ? "tharstern_job_create_timed_out" : "tharstern_job_create_failed", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null,
                    estimateId,
                    estimateRef,
                    durationMs: Date.now() - jobCreateStart,
                    message: errorMessage,
                    status: err?.response?.status ?? null
                });

                if (!timedOut) {
                    throw err;
                }

                const reconcileStartedAt = Date.now();
                reconciledJob = await tharsternClient.findJobByEstimate({
                    baseUrl: THARSTERN_URL,
                    authHeader,
                    estimateId,
                    estimateRef,
                    timeoutMs: THARSTERN_TIMEOUT_MS,
                    maxAttempts: THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS,
                    backoffMs: THARSTERN_JOB_RECONCILE_BACKOFF_MS,
                    logEvent,
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null
                });

                if (!reconciledJob) {
                    logEvent("error", "tharstern_job_create_reconciliation_failed", {
                        requestId,
                        estimateNumber: payload?.estimateNumber ?? null,
                        estimateId,
                        estimateRef,
                        attemptsUsed: THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS,
                        durationMs: Date.now() - reconcileStartedAt
                    });
                    // Preserve a user-friendly timeout message for the response instead of the raw axios error text.
                    err.message = errorMessage;
                    throw err;
                }

                jobId = reconciledJob.jobId ?? null;
                jobNo = reconciledJob.jobNo ?? null;
                notifyJobNo = jobNo;

                logEvent("info", "tharstern_job_create_recovered_after_timeout", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null,
                    estimateId,
                    estimateRef,
                    jobId,
                    jobNo,
                    attemptsUsed: reconciledJob.attempt ?? null,
                    durationMs: reconciledJob.durationMs ?? null,
                    totalDurationMs: Date.now() - jobCreateStart
                });

                await persistCheckpoint(
                    { jobId, jobNo },
                    "tharstern_job_created"
                );
            }

            if (!jobId) {
                const job = jobResponse?.data?.Details?.Job ?? null;
                jobId = job?.ID ?? null;
                jobNo = job?.JobNo ?? null;
                notifyJobNo = jobNo;

                if (!jobId) {
                    throw new Error("Job created but JobID missing from response");
                }

                logEvent("info", "tharstern_job_create_success", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null,
                    estimateId,
                    jobId,
                    jobNo,
                    durationMs: Date.now() - jobCreateStart
                });

                await persistCheckpoint(
                    { jobId, jobNo },
                    "tharstern_job_created"
                );
            }
        } else {
            logEvent("info", "tharstern_job_resume_from_checkpoint", {
                requestId,
                idempotencyKey,
                jobId,
                jobNo: jobNo ?? null
            });
        }

        const priorityValue = "Standard";
        const salesRepRef1 = process.env.THARSTERN_SALES_REP_REF1 || null;

        if (!jobFieldsUpdated) {
            try {
                notifyStage = "tharstern_job_update";

                await tharsternClient.updateJobFields({
                    baseUrl: THARSTERN_URL,
                    authHeader,
                    jobId,
                    fieldsToUpdate: {
                        Ref4: priorityValue,
                        Ref1: salesRepRef1
                    },
                    timeoutMs: THARSTERN_TIMEOUT_MS,
                    logEvent
                });
            } catch (err) {
                const errorMessage = isAxiosTimeoutError(err)
                    ? buildTimeoutMessage("Tharstern job update", THARSTERN_TIMEOUT_MS)
                    : err.message;
                logEvent("error", "tharstern_job_update_failed", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null,
                    jobId,
                    jobNo,
                    message: errorMessage,
                    status: err?.response?.status ?? null
                });
                throw err;
            }

            logEvent("info", "tharstern_job_update_success", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                jobId,
                jobNo,
                priority: priorityValue,
                salesRepRef1: salesRepRef1 || null
            });
            jobFieldsUpdated = true;
            await persistCheckpoint(
                { jobFieldsUpdated: true },
                "tharstern_job_updated"
            );
        } else {
            logEvent("info", "tharstern_job_update_resume_from_checkpoint", {
                requestId,
                idempotencyKey,
                jobId,
                jobNo: jobNo ?? null
            });
        }

        if (!STAGES.horizon) {
            logEvent("info", "horizon_stage_skipped", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                jobNo
            });

            const responsePayload = { estimateId, estimateRef, jobId, jobNo, horizonResult };
            return respondSuccess({
                responsePayload,
                estimateRef,
                jobNo,
                customerCode,
                jobTitle
            });
        }

        if (!STAGES.job) {
            throw new Error("ENABLE_HORIZON is true but ENABLE_THARSTERN_JOB is false. Horizon stage requires a Tharstern job.");
        }

        try {
            if (!(horizonResult?.enabled === true && horizonResult?.status === "created")) {
                notifyStage = "horizon_opxml";

                const buyersOrderNumber = jobNo
                    ? `Tharstern JobNo: ${jobNo}`
                    : `Tharstern JobNo: UNKNOWN`;

                const lineDescription = "Gelato placeholder line";

                const deliveryInformation = [
                    "Created by Gelato middleware",
                    "",
                    `Tharstern EstimateRef: ${estimateRef ?? "UNKNOWN"}`,
                    `Tharstern JobNo: ${jobNo ?? "UNKNOWN"}`,
                    `Gelato EstimateNumber: ${payload?.estimateNumber ?? "UNKNOWN"}`,
                    "",
                    `Product: ${jobTitle ?? "UNKNOWN"}`
                ].join("\n");

                horizonResult = await createHorizonOrderFromGelato({
                    traderCode: customerCode,
                    buyersOrderNumber,
                    lineDescription,
                    deliveryInformation
                });

                await persistCheckpoint(
                    { horizonResult },
                    "horizon_created"
                );
            } else {
                logEvent("info", "horizon_resume_from_checkpoint", {
                    requestId,
                    idempotencyKey,
                    status: horizonResult?.status ?? null,
                    sordRef: horizonResult?.sordRef ?? null
                });
            }

            if (!horizonResult.enabled) {
                logEvent("info", "horizon_stage_skipped_internal", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null,
                    jobNo
                });

                const responsePayload = { estimateId, estimateRef, jobId, jobNo, horizonResult };
                return respondSuccess({
                    responsePayload,
                    estimateRef,
                    jobNo,
                    customerCode,
                    jobTitle
                });
            }

            if (horizonResult.status !== "created") {
                throw new Error("Horizon enabled but order was not created");
            }

            const sordRefRaw = horizonResult.sordRef || null;
            if (!sordRefRaw) {
                throw new Error("Horizon order created but no sordRef returned; cannot write back to Tharstern CustomerRef1");
            }

            const sordRef = String(sordRefRaw).slice(0, 32);

            if (shouldSendProductionAlertEmail({ horizonResult, productionAlertEmailSent })) {
                const sent = await sendProductionAlertEmailBestEffort({
                    payload,
                    estimateRef,
                    jobNo,
                    sordRef,
                    customerCode,
                    jobTitle,
                    requestId,
                    idempotencyKey
                });

                if (sent) {
                    productionAlertEmailSent = true;
                    try {
                        await persistCheckpoint(
                            { productionAlertEmailSent: true },
                            "horizon_production_alert_emailed"
                        );
                    } catch (persistErr) {
                        logEvent("warn", "production_alert_email_checkpoint_failed", {
                            requestId,
                            idempotencyKey,
                            estimateNumber: payload?.estimateNumber ?? null,
                            jobNo: jobNo ?? null,
                            sordRef,
                            message: persistErr?.message || String(persistErr)
                        });
                    }
                }
            }

            if (!sordWritebackDone) {
                try {
                    notifyStage = "tharstern_writeback_sord";

                    await tharsternClient.updateJobFields({
                        baseUrl: THARSTERN_URL,
                        authHeader,
                        jobId,
                        fieldsToUpdate: {
                            CustomerRef1: sordRef
                        },
                        timeoutMs: THARSTERN_TIMEOUT_MS,
                        logEvent
                    });
                } catch (err) {
                    const errorMessage = isAxiosTimeoutError(err)
                        ? buildTimeoutMessage("Tharstern SORD write-back", THARSTERN_TIMEOUT_MS)
                        : err.message;
                    logEvent("error", "tharstern_sord_writeback_failed", {
                        requestId,
                        estimateNumber: payload?.estimateNumber ?? null,
                        jobId,
                        jobNo,
                        message: errorMessage,
                        status: err?.response?.status ?? null
                    });
                    throw err;
                }
                sordWritebackDone = true;
                await persistCheckpoint(
                    { sordWritebackDone: true },
                    "tharstern_sord_written"
                );
            } else {
                logEvent("info", "tharstern_sord_writeback_resume_from_checkpoint", {
                    requestId,
                    idempotencyKey,
                    jobId,
                    jobNo: jobNo ?? null,
                    sordRef
                });
            }

            logEvent("info", "horizon_success", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                jobId,
                jobNo,
                sordRef: horizonResult.sordRef ?? null,
                customerId: horizonResult.customerId ?? null,
                mainAddressId: horizonResult.mainAddressId ?? null
            });
        } catch (err) {
            logEvent("error", "horizon_failed", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                jobId,
                jobNo,
                message: err.message,
                status: err?.response?.status ?? null
            });
            throw err;
        }

        const responsePayload = { estimateId, estimateRef, jobId, jobNo, horizonResult };
        return respondSuccess({
            responsePayload,
            estimateRef,
            jobNo,
            customerCode,
            jobTitle
        });

    } catch (error) {
        logEvent("error", "webhook_failed", {
            requestId,
            idempotencyKey,
            stage: notifyStage,
            estimateNumber: payload?.estimateNumber ?? null,
            estimateRef: notifyEstimateRef ?? null,
            jobNo: notifyJobNo ?? null,
            durationMs: Date.now() - startedAtMs,
            message: error.message,
            status: error?.response?.status ?? null,
            apiDetail: error?.response?.data || null
        });

        const problems = extractTharsternProblems(error);
        const msg =
            `Middleware ERROR\n` +
            `RequestId: ${requestId}\n` +
            `Stage: ${notifyStage}\n` +
            `EstimateNumber: ${payload?.estimateNumber ?? "UNKNOWN"}\n` +
            `EstimateRef: ${notifyEstimateRef ?? "UNKNOWN"}\n` +
            `JobNo: ${notifyJobNo ?? "UNKNOWN"}\n` +
            `Customer: ${String(payload?.customer?.accountIdentifier || "").trim() || "UNKNOWN"}\n` +
            `Title: ${payload?.jobName ?? "UNKNOWN"}\n` +
            `Error: ${error.message}\n` +
            (problems ? `Problems: ${problems}\n` : "");

        try {
            await sendTeamsNotification({ text: msg });
        } catch (teamsErr) {
            logEvent("warn", "teams_failure_alert_dispatch_unhandled_error", {
                requestId,
                idempotencyKey,
                stage: notifyStage,
                message: teamsErr?.message || String(teamsErr)
            });
        }

        const statusCode = error instanceof ValidationError ? 400 : 500;
        const failureBody = {
            error: error.message,
            stage: notifyStage,
            requestId
        };
        const retryable = isRetryableFailure(error);
        try {
            await markIdempotencyFailed({
                idempotencyKey,
                requestId,
                statusCode,
                responseBody: failureBody,
                retryable,
                lastStage: notifyStage,
                errorMessage: error.message,
                checkpoint: {
                    ...idempotencyCheckpoint,
                    estimateId,
                    estimateRef,
                    estimateNotePosted,
                    jobId,
                    jobNo,
                    jobFieldsUpdated,
                    horizonResult,
                    productionAlertEmailSent,
                    sordWritebackDone
                }
            });
        } catch (persistErr) {
            logEvent("error", "idempotency_mark_failed_write_error", {
                requestId,
                idempotencyKey,
                message: persistErr.message
            });
        }

        if (error instanceof ValidationError) {
            return res.status(400).send(error.message);
        }

        return res.status(500).send(error.message);
    }
}

module.exports = {
    handleGelatoWebhook,
    initializeRuntime,
    loadData,
    getReadinessStatus,
    logEvent,
    envTrue,
    safeJsonForLogs,
    maskSecretUrl,
    verifyWebhookAuth,
    buildIdempotencyKey,
    buildEstimateNoteText,
    resetIdempotencyStateForTests,
    setReferenceDataForTests
};
