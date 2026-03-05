const express = require('express');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3100;

app.use(express.json({
    verify: (req, _res, buf) => {
        req.rawBody = Buffer.from(buf);
    }
}));

const THARSTERN_URL = process.env.THARSTERN_BASEURL; 
const DATA_DIR = path.join(__dirname, 'Reference_Data');
const MAPPING_DIR = path.join(__dirname, 'Mappings');
const { createHorizonOrderFromGelato } = require('./horizon-opxml');

// State Variables
let libraryPapers = [];
let productMap = {};
let pressMap = {};
let paperMap = {};
let sizeMap = {};
const processedWebhookRequests = new Map();
const inFlightWebhookRequests = new Set();

const IDEMPOTENCY_TTL_MS = Number(process.env.IDEMPOTENCY_TTL_MS || (6 * 60 * 60 * 1000));
const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LOG_LEVEL = String(process.env.LOG_LEVEL || "info").toLowerCase();


function envTrue(name, defaultValue = false) {
    const raw = process.env[name];
    if (raw === undefined || raw === null || raw === "") return defaultValue;
    return String(raw).trim().toLowerCase() === "true";
}

const STAGES = {
    estimate: envTrue("ENABLE_THARSTERN_ESTIMATE", true),
    job: envTrue("ENABLE_THARSTERN_JOB", true),
    horizon: envTrue("ENABLE_HORIZON", false)
};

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

function cleanupIdempotencyCache() {
    const now = Date.now();
    for (const [key, value] of processedWebhookRequests.entries()) {
        if ((now - value.completedAtMs) > IDEMPOTENCY_TTL_MS) {
            processedWebhookRequests.delete(key);
        }
    }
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
    } catch (_err) {
        return null;
    }
}

function rememberWebhookResult(idempotencyKey, responsePayload) {
    if (!idempotencyKey) return;
    processedWebhookRequests.set(idempotencyKey, {
        completedAtMs: Date.now(),
        responsePayload
    });
    inFlightWebhookRequests.delete(idempotencyKey);
}

function releaseInFlightRequest(idempotencyKey) {
    if (!idempotencyKey) return;
    inFlightWebhookRequests.delete(idempotencyKey);
}

function resetIdempotencyStateForTests() {
    processedWebhookRequests.clear();
    inFlightWebhookRequests.clear();
}

function buildSuccessAlertMessage({ payload, estimateRef, jobNo, customerCode, jobTitle }) {
    return (
        `âœ… Middleware SUCCESS\n` +
        `EstimateNumber: ${payload?.estimateNumber ?? "UNKNOWN"}\n` +
        `EstimateRef: ${estimateRef ?? "UNKNOWN"}\n` +
        `JobNo: ${jobNo ?? "UNKNOWN"}\n` +
        `Customer: ${customerCode ?? "UNKNOWN"}\n` +
        `Title: ${jobTitle ?? "UNKNOWN"}\n` +
        `Stages: estimate=${STAGES.estimate} job=${STAGES.job} horizon=${STAGES.horizon}`
    );
}

async function notifySuccessIfEnabled({ payload, estimateRef, jobNo, customerCode, jobTitle }) {
    if (!envTrue("TEAMS_NOTIFY_ON_SUCCESS", false)) return;
    await sendTeamsText(buildSuccessAlertMessage({ payload, estimateRef, jobNo, customerCode, jobTitle }));
}

setInterval(cleanupIdempotencyCache, 60 * 1000).unref();


/**
 * Loads all reference JSON data and mapping files into memory
 */
function loadData() {
    try {
        // ---- Papers library (Reference_Data/Papers.json) ----
        const buffer = fs.readFileSync(path.join(DATA_DIR, 'Papers.json'));
        let content = (buffer[0] === 0xFF && buffer[1] === 0xFE) ? buffer.toString('utf16le') : buffer.toString('utf8');
        if (content.charCodeAt(0) === 0xFEFF) content = content.slice(1);
        const json = JSON.parse(content);
        libraryPapers = (json.Details && json.Details.Items) ? json.Details.Items : (json.Items || json);

        // ---- Required mapping files ----
        productMap = JSON.parse(fs.readFileSync(path.join(MAPPING_DIR, 'ProductMap.json'), 'utf8'));
        pressMap = JSON.parse(fs.readFileSync(path.join(MAPPING_DIR, 'PressMap.json'), 'utf8'));

        // ---- Optional mapping files ----
        const paperMapPath = path.join(MAPPING_DIR, 'PaperMap.json');
        if (fs.existsSync(paperMapPath)) {
            paperMap = JSON.parse(fs.readFileSync(paperMapPath, 'utf8'));
        } else {
            paperMap = {};
        }

        const sizeMapPath = path.join(MAPPING_DIR, 'SizeMap.json');
        if (fs.existsSync(sizeMapPath)) {
            sizeMap = JSON.parse(fs.readFileSync(sizeMapPath, 'utf8'));
        } else {
            sizeMap = {};
        }

        console.log(
            `âœ… Loaded Data: ${libraryPapers.length} papers, ` +
            `${Object.keys(paperMap).length} paper mappings, ` +
            `${Object.keys(sizeMap).length} size mappings.`
        );
    } catch (e) {
        console.error("âŒ Data Load Error:", e.message);
        process.exit(1);
    }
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
    // basic masking so logs don't leak the full signature
    return url.replace(/sig=[^&]+/i, "sig=***");
}

async function sendTeamsText(text) {
    if (!envTrue("ENABLE_TEAMS_ALERTS", false)) return;

    const url = process.env.TEAMS_WEBHOOK_URL;
    if (!url) {
        console.warn("âš ï¸ Teams alerts enabled but TEAMS_WEBHOOK_URL is missing");
        return;
    }

    try {
        // Flow expects: { "text": "..." }
        await axios.post(
            url,
            { text },
            { headers: { "Content-Type": "application/json" }, timeout: 10000 }
        );
    } catch (err) {
        // Never break the middleware if Teams alerting fails
        const status = err?.response?.status;
        const data = err?.response?.data ? safeJsonForLogs(err.response.data, 2000) : "";
        console.warn(`âš ï¸ Failed to send Teams alert (status=${status ?? "n/a"}) to ${maskSecretUrl(url)}: ${err.message}`);
        if (data) console.warn(`   Teams alert error detail: ${data}`);
    }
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
    // If Gelato ever sends non-string here, stringify safely.
    try { return String(val).trim(); } catch { return ""; }
}

function buildEstimateNoteText({ artworkInfo, internalInstructions, notesForCustomer }) {
    const a = (artworkInfo || "").trim();
    const i = (internalInstructions || "").trim();
    const n = (notesForCustomer || "").trim();

    // If all empty, return empty string so we can omit note entirely
    if (!a && !i && !n) return "";

    const artworkBlock = a ? a : "No artwork information";
    const internalBlock = i ? i : "No internal instructions";
    const customerBlock = n ? n : "No notes for customer";

    // IMPORTANT: keep the structure even if content is missing
    return [
        "Artwork Information:",
        artworkBlock,
        "",
        "Internal Instructions:",
        internalBlock,
        "",
        "Notes for Customer:",
        customerBlock
    ].join("\n");
}

async function postEstimateNoteToTharstern({ authHeader, estimateId, noteText }) {
    // ModuleType.Value for Estimate: you proved 1 works in your standalone script
    const payload = {
        ModuleType: { Value: 1 },
        ModuleID: estimateId,
        IsPriority: true,
        Notes: noteText
    };

    const res = await axios.post(
        `${THARSTERN_URL}/api/notes`,
        payload,
        { headers: { Authorization: authHeader, "Content-Type": "application/json" } }
    );

    return res.data;
}

/**
 * Authenticates with Tharstern
 */
async function getTharsternToken() {
    try {
        const res = await axios.get(`${THARSTERN_URL}/api/authentication/GenerateAPIToken`, { 
            params: { 
                email: process.env.THARSTERN_EMAIL, 
                password: process.env.THARSTERN_PASSWORD, 
                applicationId: process.env.THARSTERN_APPID 
            }
        });
        return `Basic ${Buffer.from(res.data.Details.Token).toString('base64')}`;
    } catch (err) { 
        throw new Error("Auth Error: " + err.message); 
    }
}

async function createJobFromEstimate(authHeader, estimateId) {
    // Swagger says EstimateID is required.
    const body = { EstimateID: estimateId };

    // We only need basic detail for now.
    const url = `${THARSTERN_URL}/api/job/createfromestimate?jobDetailLevel=Basic`;

    return axios.post(url, body, {
        headers: {
            'Authorization': authHeader,
            'Content-Type': 'application/json'
        }
    });
}

async function updateJobFields(authHeader, jobId, fieldsToUpdate) {
    if (!jobId) throw new Error("updateJobFields called with missing jobId");

    // Build a minimal body:
    // - JobID is required
    // - Only include fields that are NOT null/undefined (so we donâ€™t overwrite by accident)
    const body = { JobID: jobId };

    for (const [key, value] of Object.entries(fieldsToUpdate || {})) {
        if (value !== undefined && value !== null) {
            body[key] = value;
        }
    }

    const url = `${THARSTERN_URL}/api/job/update`;

    return axios.post(url, body, {
        headers: {
            'Authorization': authHeader,
            'Content-Type': 'application/json'
        }
    });
}

class ValidationError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = "ValidationError";
        this.details = details;
    }
}



/**
 * Paper Lookup (Manual Map -> Partial Library Match)
 */
function findPaperCode(gelatoString) {
    if (!gelatoString) return "PAP_DEFAULT"; 

    const entry = paperMap[gelatoString];
    if (!entry || !entry.tharsternCode) {
        console.log(`   âš ï¸  NOT IN MAP: "${gelatoString}" -> Using PAP_DEFAULT`);
        return "PAP_DEFAULT";
    }

    const mapCode = entry.tharsternCode;
    const libraryMatch = libraryPapers.find(p => p.Code && p.Code.includes(mapCode));

    if (libraryMatch) {
        return libraryMatch.Code; 
    }

    console.log(`   âš ï¸  MAP CODE "${mapCode}" NOT FOUND IN Papers.json -> Using PAP_DEFAULT`);
    return "PAP_DEFAULT"; 
}

function getAttribute(attributes, key) {
    const attr = attributes?.find(a => a.key === key);
    return attr ? attr.value : null;
}
// Helper to find a value in Gelato's metadata array
function getMetadata(metadataArray, key) {
    const item = metadataArray?.find(m => m.key === key);
    return item ? item.value : null;
}

function findMachineNameForType(productionSteps, machineType) {
    const step = productionSteps?.find(s => s.machineType === machineType);
    return step?.machineName || null;
}

// Prefer print step, then prepress, and fall back to product-level steps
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
app.post('/gelato-webhook', async (req, res) => {
    const requestId = getRequestId(req);
    res.set("X-Request-Id", requestId);

    const startedAtMs = Date.now();
    let notifyStage = "start";
    let notifyEstimateRef = null;
    let notifyJobNo = null;
    let idempotencyKey = null;
    let payload = {};

    const respondSuccess = async ({ responsePayload, estimateRef, jobNo, customerCode, jobTitle }) => {
        await notifySuccessIfEnabled({
            payload,
            estimateRef,
            jobNo,
            customerCode,
            jobTitle
        });
        rememberWebhookResult(idempotencyKey, responsePayload);
        logEvent("info", "webhook_success", {
            requestId,
            idempotencyKey,
            estimateNumber: payload?.estimateNumber ?? null,
            estimateRef: estimateRef ?? null,
            jobNo: jobNo ?? null,
            durationMs: Date.now() - startedAtMs
        });
        return res.status(200).json(responsePayload);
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
            return res.status(authResult.status || 401).json({ error: "Unauthorized webhook request" });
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
            cleanupIdempotencyCache();
            idempotencyKey = buildIdempotencyKey(payload);

            if (idempotencyKey) {
                const previous = processedWebhookRequests.get(idempotencyKey);
                if (previous) {
                    logEvent("warn", "webhook_duplicate_skipped", {
                        requestId,
                        idempotencyKey,
                        estimateNumber: payload?.estimateNumber ?? null
                    });
                    return res.status(200).json({
                        ...previous.responsePayload,
                        duplicate: true,
                        idempotencyKey
                    });
                }

                if (inFlightWebhookRequests.has(idempotencyKey)) {
                    logEvent("warn", "webhook_duplicate_in_flight", {
                        requestId,
                        idempotencyKey,
                        estimateNumber: payload?.estimateNumber ?? null
                    });
                    return res.status(200).json({
                        status: "duplicate_in_progress",
                        idempotencyKey
                    });
                }

                inFlightWebhookRequests.add(idempotencyKey);
            } else {
                logEvent("warn", "idempotency_key_missing", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null
                });
            }
        }

        if (!Array.isArray(payload.estimate) || payload.estimate.length < 1) {
            throw new ValidationError("Invalid payload: estimate array missing");
        }

        const estimate = payload.estimate[0];
        const product = estimate?.products?.[0];
        if (!product) {
            throw new ValidationError("Invalid payload: first estimate product missing");
        }

        const gelatoSku = product.productSku;
        const jobTitle = payload.jobName || `Gelato ${payload.estimateNumber || "Order"} - ${gelatoSku}`;
        const customerCode = payload?.customer?.accountIdentifier || "ORB001";

        const artworkInfo = getGelatoMetadataValue(payload, "artwork-information");
        const internalInstructions = getGelatoMetadataValue(payload, "internal-instructions");
        const notesForCustomer = getGelatoMetadataValue(payload, "notes-for-customer");

        const estimateNoteText = buildEstimateNoteText({
            artworkInfo,
            internalInstructions,
            notesForCustomer
        });

        logEvent("info", "webhook_mapped_identity", {
            requestId,
            estimateNumber: payload?.estimateNumber ?? null,
            customerCode,
            gelatoSku,
            title: jobTitle
        });

        const mapping = productMap[gelatoSku];
        if (!mapping) throw new Error(`Unknown SKU: ${gelatoSku}`);

        const gelatoSize = getAttribute(product.attributes, 'finishedSize');
        let tharsternSize;

        if (gelatoSize && gelatoSize !== "Custom Size") {
            const mappedSize = sizeMap[gelatoSize] || gelatoSize;
            tharsternSize = { "Code": mappedSize };
        } else {
            tharsternSize = {
                "Width": parseFloat(getAttribute(product.attributes, 'finishedWidth')),
                "Depth": parseFloat(getAttribute(product.attributes, 'finishedHeight'))
            };
        }

        const tharsternParts = product.parts.map(part => {
            const partSku = part.productSku;
            const partEntry = Object.keys(mapping.Parts).find(key => key.toLowerCase() === partSku.toLowerCase());
            const tharsternPartID = partEntry ? mapping.Parts[partEntry] : null;

            if (!tharsternPartID) return null;

            const bleedValue = parseFloat(getAttribute(part.attributes, 'bleed')) || 0;
            const hasBleed = bleedValue > 0;

            const isSheetWork = part.productionSteps.some(step =>
                step.machineName && step.machineName.toLowerCase().includes('sheetwork')
            );

            const gPages = getAttribute(part.attributes, 'pageCount');
            const gLeaves = getAttribute(part.attributes, 'leaves');
            const finalPageCount = gLeaves ? (parseInt(gLeaves) * 2) : parseInt(gPages || 2);

            const substrateStep = part.productionSteps.find(s => s.machineType === 'substrate');
            const paperCode = findPaperCode(getAttribute(substrateStep?.attributes, 'substrateName'));

            const gelatoMachineName = getGelatoPressMachineName(part, product);
            const tharsternPressName = pressMap[gelatoMachineName] || null;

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

        logEvent("info", "tharstern_estimate_start", {
            requestId,
            estimateNumber: payload?.estimateNumber ?? null,
            productTypeId: mapping.ProductTypeID,
            partsCount: tharsternParts.length
        });

        const authHeader = await getTharsternToken();
        let apiResponse;
        const estimateStart = Date.now();
        try {
            notifyStage = "tharstern_estimate";

            apiResponse = await axios.post(
                `${THARSTERN_URL}/api/estrequest`,
                tharsternPayload,
                { headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' } }
            );
        } catch (err) {
            logEvent("error", "tharstern_estimate_failed", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                durationMs: Date.now() - estimateStart,
                message: err.message,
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

        const estimateId = apiResponse.data?.Details?.Estimate?.ID ?? null;
        const estimateRef = apiResponse.data?.Details?.Estimate?.EstimateRef ?? null;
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

        if (estimateNoteText) {
            try {
                notifyStage = "tharstern_estimate_note";
                await postEstimateNoteToTharstern({ authHeader, estimateId, noteText: estimateNoteText });
                logEvent("info", "tharstern_estimate_note_success", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null,
                    estimateId
                });
            } catch (err) {
                logEvent("error", "tharstern_estimate_note_failed", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null,
                    estimateId,
                    message: err.message,
                    status: err?.response?.status ?? null
                });
                throw err;
            }
        } else {
            logEvent("debug", "tharstern_estimate_note_skipped", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                reason: "metadata_empty"
            });
        }

        let jobId = null;
        let jobNo = null;
        let horizonResult = { enabled: false, status: "skipped" };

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

        let jobResponse;
        const jobCreateStart = Date.now();
        try {
            notifyStage = "tharstern_job_create";
            jobResponse = await createJobFromEstimate(authHeader, estimateId);
        } catch (err) {
            logEvent("error", "tharstern_job_create_failed", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                estimateId,
                durationMs: Date.now() - jobCreateStart,
                message: err.message,
                status: err?.response?.status ?? null
            });
            throw err;
        }

        const job = jobResponse.data?.Details?.Job ?? null;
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

        const priorityValue = "Standard";
        const salesRepRef1 = process.env.THARSTERN_SALES_REP_REF1 || null;

        try {
            notifyStage = "tharstern_job_update";

            await updateJobFields(authHeader, jobId, {
                Ref4: priorityValue,
                Ref1: salesRepRef1
            });
        } catch (err) {
            logEvent("error", "tharstern_job_update_failed", {
                requestId,
                estimateNumber: payload?.estimateNumber ?? null,
                jobId,
                jobNo,
                message: err.message,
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

            try {
                notifyStage = "tharstern_writeback_sord";

                await updateJobFields(authHeader, jobId, {
                    CustomerRef1: sordRef
                });
            } catch (err) {
                logEvent("error", "tharstern_sord_writeback_failed", {
                    requestId,
                    estimateNumber: payload?.estimateNumber ?? null,
                    jobId,
                    jobNo,
                    message: err.message,
                    status: err?.response?.status ?? null
                });
                throw err;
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
        releaseInFlightRequest(idempotencyKey);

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
            `❌ Middleware ERROR\n` +
            `RequestId: ${requestId}\n` +
            `Stage: ${notifyStage}\n` +
            `EstimateNumber: ${payload?.estimateNumber ?? "UNKNOWN"}\n` +
            `EstimateRef: ${notifyEstimateRef ?? "UNKNOWN"}\n` +
            `JobNo: ${notifyJobNo ?? "UNKNOWN"}\n` +
            `Customer: ${payload?.customer?.accountIdentifier ?? "ORB001"}\n` +
            `Title: ${payload?.jobName ?? "UNKNOWN"}\n` +
            `Error: ${error.message}\n` +
            (problems ? `Problems: ${problems}\n` : "");

        await sendTeamsText(msg);

        if (error instanceof ValidationError) {
            return res.status(400).send(error.message);
        }

        return res.status(500).send(error.message);
    }
});
if (require.main === module) {
    if (!envTrue("ENABLE_WEBHOOK_AUTH", false)) {
        logEvent("warn", "webhook_auth_disabled", {
            message: "Webhook authentication is disabled. Set ENABLE_WEBHOOK_AUTH=true in production."
        });
    }
    loadData();
    app.listen(PORT, () => console.log(`\nMiddleware running on http://localhost:${PORT}`));
}

module.exports = {
    app,
    envTrue,
    safeJsonForLogs,
    maskSecretUrl,
    verifyWebhookAuth,
    buildIdempotencyKey,
    buildEstimateNoteText,
    resetIdempotencyStateForTests
};
