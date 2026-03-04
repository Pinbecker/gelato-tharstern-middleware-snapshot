const express = require('express');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3100;

app.use(express.json());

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
            `✅ Loaded Data: ${libraryPapers.length} papers, ` +
            `${Object.keys(paperMap).length} paper mappings, ` +
            `${Object.keys(sizeMap).length} size mappings.`
        );
    } catch (e) {
        console.error("❌ Data Load Error:", e.message);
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
        console.warn("⚠️ Teams alerts enabled but TEAMS_WEBHOOK_URL is missing");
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
        console.warn(`⚠️ Failed to send Teams alert (status=${status ?? "n/a"}) to ${maskSecretUrl(url)}: ${err.message}`);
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
    // - Only include fields that are NOT null/undefined (so we don’t overwrite by accident)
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
        console.log(`   ⚠️  NOT IN MAP: "${gelatoString}" -> Using PAP_DEFAULT`);
        return "PAP_DEFAULT";
    }

    const mapCode = entry.tharsternCode;
    const libraryMatch = libraryPapers.find(p => p.Code && p.Code.includes(mapCode));

    if (libraryMatch) {
        return libraryMatch.Code; 
    }

    console.log(`   ⚠️  MAP CODE "${mapCode}" NOT FOUND IN Papers.json -> Using PAP_DEFAULT`);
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
    console.log("\n🔔 Received Gelato Order!");

    // For alerting (keep updated as we progress)
    let notifyStage = "start";
    let notifyEstimateRef = null;
    let notifyJobNo = null;

    try {
        // Log switches once per request
        console.log("⚙️  Stage switches:", safeJsonForLogs(STAGES, 2000));

        // Safety: never accept a webhook and do nothing
        if (!STAGES.estimate) {
            return res.status(500).send("ENABLE_THARSTERN_ESTIMATE is false; refusing to process webhook");
        }

        const payload = req.body;

        console.log(`   🔗 Gelato EstimateNumber: ${payload.estimateNumber ?? "N/A"}`);

        // 1. Metadata & Customer Extraction
        const estimate = payload.estimate[0];
        const product = estimate.products[0];
        const gelatoSku = product.productSku;

        const jobTitle = payload.jobName || `Gelato ${payload.estimateNumber || 'Order'} - ${gelatoSku}`;
        const customerCode = (payload.customer && payload.customer.accountIdentifier)
            ? payload.customer.accountIdentifier
            : "ORB001";

        // --- GELATO METADATA -> THARSTERN NOTE (single structured note) ---
        const artworkInfo = getGelatoMetadataValue(payload, "artwork-information");
        const internalInstructions = getGelatoMetadataValue(payload, "internal-instructions");
        const notesForCustomer = getGelatoMetadataValue(payload, "notes-for-customer");

        const estimateNoteText = buildEstimateNoteText({
            artworkInfo,
            internalInstructions,
            notesForCustomer
        });

        console.log(`   📝 Job Title: "${jobTitle}"`);
        console.log(`   👤 Customer:  "${customerCode}"`);

        // 2. Product Mapping lookup
        const mapping = productMap[gelatoSku];
        if (!mapping) throw new Error(`Unknown SKU: ${gelatoSku}`);

        // 3. Sizing Logic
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

        // 4. Parts Transformation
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
            let finalPageCount = gLeaves ? (parseInt(gLeaves) * 2) : parseInt(gPages || 2);

            const substrateStep = part.productionSteps.find(s => s.machineType === 'substrate');
            const paperCode = findPaperCode(getAttribute(substrateStep?.attributes, 'substrateName'));

            // ✅ UPDATED PRESS RESOLUTION (print -> prepress -> product-level)
            const gelatoMachineName = getGelatoPressMachineName(part, product);
            const tharsternPressName = pressMap[gelatoMachineName] || null;

            const colourRaw = getAttribute(part.attributes, 'color') || "4/4";
            const [front, back] = colourRaw.split('/').map(Number);

            // 🚫 Intentionally fail for "no printing" jobs (0/0) for now
            if (front === 0 && back === 0) {
                console.error("⚠️ No-print (0/0) received from Gelato. This is intentionally blocked for now.");
                console.error(`   Gelato SKU: ${gelatoSku}`);
                console.error(`   Part SKU: ${partSku}`);
                console.error(`   Colour: ${colourRaw}`);
                console.error(`   PaperCode: ${paperCode}`);
                console.error(`   Pages: ${finalPageCount}`);
                console.error("   Reason: Tharstern estimation rejects 0/0 with 'no suitable ink profiles', and no-print mode is not implemented yet.");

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

        // --- NOTEPAD BACKING BOARD LOGIC ---
        const isNotepad = gelatoSku === 'notepads';

        // backingBoardIncluded is on part.attributes in Gelato payloads (not product.attributes)
        const anyPartNeedsBackingBoard = product.parts?.some(p =>
            String(getAttribute(p.attributes, 'backingBoardIncluded') || '').trim().toLowerCase() === 'yes'
        );

        if (isNotepad && anyPartNeedsBackingBoard) {
            console.log("   🛡️  Notepad detected: Injecting Part 93 (Backing Board)");

            tharsternParts.push({
                "ProductTypePartID": 93,
                "PaperCode": "BACKINGBOARD",   // confirm this exists in Papers.json / MIS
                "Pages": 2,
                "FrontProcess": 0,
                "BackProcess": 0,
                "IsNoPrinting": true
            });
        }

        // --- ENFORCE THARSTERN RULE ---
        // Tharstern rejects if one part has SpecificPress and another part does not.
        // So: if ANY part has SpecificPress, require it on ALL printable parts.
        const anyHasSpecificPress = tharsternParts.some(p => !!p.SpecificPress);

        if (anyHasSpecificPress) {
            // Strict mode (recommended for your error-hunting):
            // If any printable part is missing SpecificPress, fail early with a clear message.
            const missingIndex = tharsternParts.findIndex(p =>
                !p.SpecificPress && !(p.IsNoPrinting === true)
            );

            if (missingIndex >= 0) {
                const missingPart = tharsternParts[missingIndex];

                // Extra diagnostics for the log to help you fix PressMap.json quickly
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

        // 5. Build Final Tharstern Payload
        const tharsternPayload = {
            "ProductTypeID": mapping.ProductTypeID,
            "Title": jobTitle,
            "Customer": { "Code": customerCode },
            "Quantity": parseInt(estimate.quantity),
            "TotalPrice": parseFloat(estimate.pricing.totalPrice),
            "IsLocked": false,
            "FinishedSize": tharsternSize,
            "RequiredDateTime": new Date(Date.now() + 86400000).toISOString(),
            // ✅ Removed Ref5 (artwork-info no longer stored in Ref fields)
            "Parts": tharsternParts
        };

        console.log(`🚀 Sending to Tharstern (ProductType: ${mapping.ProductTypeID})...`);
        const authHeader = await getTharsternToken();

        let apiResponse;
        try {
            notifyStage = "tharstern_estimate";

            apiResponse = await axios.post(
                `${THARSTERN_URL}/api/estrequest`,
                tharsternPayload,
                { headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' } }
            );
        } catch (err) {
            console.error("   🧾 DEBUG (inbound Gelato payload):\n" + safeJsonForLogs(payload));
            console.error("   🧾 DEBUG (outbound Tharstern payload):\n" + safeJsonForLogs(tharsternPayload));
            throw err;
        }

        const estimateId = apiResponse.data?.Details?.Estimate?.ID ?? null;
        const estimateRef = apiResponse.data?.Details?.Estimate?.EstimateRef ?? null;
        notifyEstimateRef = estimateRef;

        if (!estimateId) {
            throw new Error("Estimate created but EstimateID missing from response");
        }

        console.log("✅ Estimate created. Estimate ID:", estimateId, "| EstimateRef:", estimateRef ?? "N/A");

        // -------------------------
        // STAGE 1b: Add Note to Estimate (from Gelato metadata)
        // -------------------------
        if (estimateNoteText) {
            try {
                notifyStage = "tharstern_estimate_note";

                console.log("📝 Adding estimate note (Gelato metadata → Tharstern Notes)...");
                await postEstimateNoteToTharstern({ authHeader, estimateId, noteText: estimateNoteText });
                console.log("✅ Estimate note added.");
            } catch (err) {
                console.error("❌ Failed to add estimate note.");
                throw err;
            }
        } else {
            console.log("📝 No metadata note to add (all three fields empty).");
        }

        // Defaults if stages are skipped
        let jobId = null;
        let jobNo = null;
        let horizonResult = { enabled: false, status: "skipped" };

        // -------------------------
        // STAGE 2: Create Job + Update Job Fields
        // -------------------------
        if (!STAGES.job) {
            console.log("⏭️  Stage skip: Tharstern job creation disabled (ENABLE_THARSTERN_JOB != true).");

            if (envTrue("TEAMS_NOTIFY_ON_SUCCESS", false)) {
                const msg =
                    `✅ Middleware SUCCESS\n` +
                    `EstimateNumber: ${payload?.estimateNumber ?? "UNKNOWN"}\n` +
                    `EstimateRef: ${estimateRef ?? "UNKNOWN"}\n` +
                    `JobNo: (skipped)\n` +
                    `Customer: ${customerCode ?? "UNKNOWN"}\n` +
                    `Title: ${jobTitle ?? "UNKNOWN"}\n` +
                    `Stages: estimate=${STAGES.estimate} job=${STAGES.job} horizon=${STAGES.horizon}`;
                await sendTeamsText(msg);
            }

            return res.status(200).json({ estimateId, estimateRef, jobId, jobNo, horizonResult });
        }

        console.log("🛠️  Creating Job from Estimate...");

        let jobResponse;
        try {
            notifyStage = "tharstern_job_create";

            jobResponse = await createJobFromEstimate(authHeader, estimateId);
        } catch (err) {
            console.error("   🧾 DEBUG (create job request):\n" + safeJsonForLogs({ EstimateID: estimateId }));

            if (err.response) {
                console.error("   API Detail:", safeJsonForLogs(err.response.data));
            } else {
                console.error("   Error Message:", err.message);
            }
            throw err;
        }

        const job = jobResponse.data?.Details?.Job ?? null;
        jobId = job?.ID ?? null;
        jobNo = job?.JobNo ?? null;
        notifyJobNo = jobNo;

        console.log("✅ Job created. Job ID:", jobId ?? "N/A", "| JobNo:", jobNo ?? "N/A");

        if (!jobId) {
            throw new Error("Job created but JobID missing from response");
        }

        console.log("🧩 Updating Tharstern job fields (Ref4 Priority, optional Ref1 Sales Rep)...");

        const priorityValue = "Standard";
        const salesRepRef1 = process.env.THARSTERN_SALES_REP_REF1 || null;

        try {
            notifyStage = "tharstern_job_update";

            await updateJobFields(authHeader, jobId, {
                Ref4: priorityValue,
                Ref1: salesRepRef1
            });

            console.log(`✅ Job updated. Ref4="${priorityValue}"` + (salesRepRef1 ? `, Ref1="${salesRepRef1}"` : ", Ref1 skipped"));
        } catch (err) {
            console.error("❌ Job update failed:", err.message);

            console.error("   🧾 DEBUG (job update request):\n" + safeJsonForLogs({
                JobID: jobId,
                Ref4: priorityValue,
                Ref1: salesRepRef1
            }));

            if (err.response) {
                console.error("   API Detail:", safeJsonForLogs(err.response.data));
            }

            throw err;
        }

        // -------------------------
        // STAGE 3: Horizon + SORD writeback
        // -------------------------
        if (!STAGES.horizon) {
            console.log("⏭️  Stage skip: Horizon disabled (ENABLE_HORIZON != true).");

            if (envTrue("TEAMS_NOTIFY_ON_SUCCESS", false)) {
                const msg =
                    `✅ Middleware SUCCESS\n` +
                    `EstimateNumber: ${payload?.estimateNumber ?? "UNKNOWN"}\n` +
                    `EstimateRef: ${estimateRef ?? "UNKNOWN"}\n` +
                    `JobNo: ${jobNo ?? "UNKNOWN"}\n` +
                    `Customer: ${customerCode ?? "UNKNOWN"}\n` +
                    `Title: ${jobTitle ?? "UNKNOWN"}\n` +
                    `Stages: estimate=${STAGES.estimate} job=${STAGES.job} horizon=${STAGES.horizon}`;
                await sendTeamsText(msg);
            }

            return res.status(200).json({ estimateId, estimateRef, jobId, jobNo, horizonResult });
        }

        // Safety: Horizon requires a job
        if (!STAGES.job) {
            throw new Error("ENABLE_HORIZON is true but ENABLE_THARSTERN_JOB is false. Horizon stage requires a Tharstern job.");
        }

        try {
            notifyStage = "horizon_opxml";

            const buyersOrderNumber = jobNo
                ? `Tharstern JobNo: ${jobNo}`
                : `Tharstern JobNo: UNKNOWN`;

            const lineDescription = "Gelato placeholder line";

            console.log(`📦 Horizon: Posting OPXML order (BuyersOrderNumber: ${buyersOrderNumber})...`);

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

            // createHorizonOrderFromGelato also has its own ENABLE_HORIZON check,
            // but we gate it above anyway. Still, handle the return shape safely:
            if (!horizonResult.enabled) {
                console.log("ℹ️  Horizon disabled inside module (ENABLE_HORIZON != true). Skipping.");
                return res.status(200).json({ estimateId, estimateRef, jobId, jobNo, horizonResult });
            }

            if (horizonResult.status !== "created") {
                throw new Error("Horizon enabled but order was not created");
            }

            const sordRefRaw = horizonResult.sordRef || null;
            if (!sordRefRaw) {
                throw new Error("Horizon order created but no sordRef returned; cannot write back to Tharstern CustomerRef1");
            }

            const sordRef = String(sordRefRaw).slice(0, 32);

            console.log(`🔁 Tharstern writeback: setting CustomerRef1="${sordRef}" on JobID=${jobId}`);

            try {
                notifyStage = "tharstern_writeback_sord";

                await updateJobFields(authHeader, jobId, {
                    CustomerRef1: sordRef
                });

                console.log("✅ Tharstern job updated: CustomerRef1 set to SORD reference");
            } catch (err) {
                console.error("❌ Failed to write SORD ref back to Tharstern (CustomerRef1):", err.message);

                console.error(
                    "   🧾 DEBUG (Tharstern job update request):\n" +
                    safeJsonForLogs({
                        JobID: jobId,
                        CustomerRef1: sordRef
                    })
                );

                if (err.response) {
                    console.error("   API Detail:", safeJsonForLogs(err.response.data));
                }

                throw err;
            }

            console.log(`✅ Horizon order created via OPXML. CustomerId: ${horizonResult.customerId}, MainAddressId: ${horizonResult.mainAddressId}`);
        } catch (err) {
            console.error("❌ Horizon OPXML error:", err.message);
            throw err;
        }

        // SUCCESS (all enabled stages completed)
        if (envTrue("TEAMS_NOTIFY_ON_SUCCESS", false)) {
            const msg =
                `✅ Middleware SUCCESS\n` +
                `EstimateNumber: ${payload?.estimateNumber ?? "UNKNOWN"}\n` +
                `EstimateRef: ${estimateRef ?? "UNKNOWN"}\n` +
                `JobNo: ${jobNo ?? "UNKNOWN"}\n` +
                `Customer: ${customerCode ?? "UNKNOWN"}\n` +
                `Title: ${jobTitle ?? "UNKNOWN"}\n` +
                `Stages: estimate=${STAGES.estimate} job=${STAGES.job} horizon=${STAGES.horizon}`;
            await sendTeamsText(msg);
        }

        // Full success response
        return res.status(200).json({ estimateId, estimateRef, jobId, jobNo, horizonResult });

    } catch (error) {
        console.error("❌ Error:", error.message);
        if (error.response) {
            console.error("   API Detail:", JSON.stringify(error.response.data, null, 2));
        }

        // Teams error alert (never throw from this)
        const problems = extractTharsternProblems(error);

        const msg =
            `❌ Middleware ERROR\n` +
            `Stage: ${notifyStage}\n` +
            `EstimateNumber: ${req?.body?.estimateNumber ?? "UNKNOWN"}\n` +
            `EstimateRef: ${notifyEstimateRef ?? "UNKNOWN"}\n` +
            `JobNo: ${notifyJobNo ?? "UNKNOWN"}\n` +
            `Customer: ${(req?.body?.customer?.accountIdentifier) ?? "ORB001"}\n` +
            `Title: ${req?.body?.jobName ?? "UNKNOWN"}\n` +
            `Error: ${error.message}\n` +
            (problems ? `Problems: ${problems}\n` : "");

        await sendTeamsText(msg);

        res.status(500).send(error.message);
    }
});

loadData();
app.listen(PORT, () => console.log(`\n🤖 Middleware running on http://localhost:${PORT}`));