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

/**
 * Loads all reference JSON data and mapping files into memory
 */
function loadData() {
    try {
        const buffer = fs.readFileSync(path.join(DATA_DIR, 'Papers.json'));
        let content = (buffer[0] === 0xFF && buffer[1] === 0xFE) ? buffer.toString('utf16le') : buffer.toString('utf8');
        if (content.charCodeAt(0) === 0xFEFF) content = content.slice(1);
        const json = JSON.parse(content);
        libraryPapers = (json.Details && json.Details.Items) ? json.Details.Items : (json.Items || json);
        
        productMap = JSON.parse(fs.readFileSync(path.join(MAPPING_DIR, 'ProductMap.json'), 'utf8'));
        pressMap = JSON.parse(fs.readFileSync(path.join(MAPPING_DIR, 'PressMap.json'), 'utf8'));

        const paperMapPath = path.join(MAPPING_DIR, 'PaperMap.json');
        if (fs.existsSync(paperMapPath)) {
            paperMap = JSON.parse(fs.readFileSync(paperMapPath, 'utf8'));
        }
        
        console.log(`✅ Loaded Data: ${libraryPapers.length} papers, ${Object.keys(paperMap).length} mappings.`);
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
/**
 * Main Webhook Handler
 */
app.post('/gelato-webhook', async (req, res) => {
    console.log("\n🔔 Received Gelato Order!");
    
    
    try {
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
        const artworkInfo = payload.metadata?.find(m => m.key === 'artwork-information')?.value || "";

        console.log(`   📝 Job Title: "${jobTitle}"`);
        console.log(`   👤 Customer:  "${customerCode}"`);

        // 2. Product Mapping lookup
        const mapping = productMap[gelatoSku];
        if (!mapping) throw new Error(`Unknown SKU: ${gelatoSku}`);

        // 3. Sizing Logic
        const gelatoSize = getAttribute(product.attributes, 'finishedSize');
        let tharsternSize;
        if (gelatoSize && gelatoSize !== "Custom Size") {
            tharsternSize = { "Code": gelatoSize };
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

            const printStep = part.productionSteps.find(s => s.machineType === 'print');
            const gelatoMachineName = printStep?.machineName;
            const tharsternPressName = pressMap[gelatoMachineName] || null;

            const [front, back] = (getAttribute(part.attributes, 'color') || "4/4").split('/').map(Number);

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

        // --- NEW: NOTEPAD BACKING BOARD LOGIC ---
        // If it's a notepad and Backing Board is "Yes", inject Part 93 (Standard Backing Board)
        const isNotepad = gelatoSku === 'notepads';
        const needsBackingBoard = getAttribute(product.attributes, 'backingBoardIncluded') === 'Yes';

        if (isNotepad && needsBackingBoard) {
            console.log("   🛡️  Notepad detected: Injecting Part 93 (Backing Board)");
            tharsternParts.push({
                "ProductTypePartID": 93, // Part ID for Backing Board in Product Type 59
                "PaperCode": "GREYBOARD_CODE", // <--- UPDATE THIS to your actual Greyboard code
                "Pages": 2, // 1 leaf = 2 faces
                "FrontProcess": 0,
                "BackProcess": 0
            });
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
            "Ref5": artworkInfo, 
            "Parts": tharsternParts
        };

        console.log(`🚀 Sending to Tharstern (ProductType: ${mapping.ProductTypeID})...`);
        const authHeader = await getTharsternToken();

        let apiResponse;
        try {
            apiResponse = await axios.post(
                `${THARSTERN_URL}/api/estrequest`,
                tharsternPayload,
                { headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' } }
            );
        } catch (err) {
            // Only dump payloads on failure so you can diagnose with `docker logs --tail 100`
            console.error("   🧾 DEBUG (inbound Gelato payload):\n" + safeJsonForLogs(payload));
            console.error("   🧾 DEBUG (outbound Tharstern payload):\n" + safeJsonForLogs(tharsternPayload));
            throw err; // preserve existing error handling below
        }

        const estimateId = apiResponse.data?.Details?.Estimate?.ID ?? null;
        const estimateRef = apiResponse.data?.Details?.Estimate?.EstimateRef ?? null;

        if (!estimateId) {
            throw new Error("Estimate created but EstimateID missing from response");
        }

        console.log("✅ Estimate created. Estimate ID:", estimateId, "| EstimateRef:", estimateRef ?? "N/A");
        console.log("🛠️  Creating Job from Estimate...");

        let jobResponse;
        try {
            jobResponse = await createJobFromEstimate(authHeader, estimateId);
        } catch (err) {
            console.error("   🧾 DEBUG (create job request):\n" + safeJsonForLogs({ EstimateID: estimateId }));

            if (err.response) {
                console.error("   API Detail:", safeJsonForLogs(err.response.data));
            } else {
                console.error("   Error Message:", err.message);
            }

            throw err; // preserve existing error handling below
        }

        const job = jobResponse.data?.Details?.Job ?? null;
        const jobId = job?.ID ?? null;
        const jobNo = job?.JobNo ?? null;
        console.log("✅ Job created. Job ID:", jobId ?? "N/A", "| JobNo:", jobNo ?? "N/A");

        // Horizon: create order via OPXML (only if ENABLE_HORIZON=true)
        let horizonResult = { enabled: false, status: "skipped" };

        try {
            const buyersOrderNumber = jobNo || estimateRef || `GELATO-${customerCode}-${payload.quoteId || payload.jobId || Date.now()}`;
            const lineDescription = jobTitle;

            console.log(`📦 Horizon: Posting OPXML order (BuyersOrderNumber: ${buyersOrderNumber})...`);

            horizonResult = await createHorizonOrderFromGelato({
                traderCode: customerCode,
                buyersOrderNumber,
                lineDescription
            });

            if (horizonResult.enabled) {
                console.log(`✅ Horizon order created via OPXML. CustomerId: ${horizonResult.customerId}, MainAddressId: ${horizonResult.mainAddressId}`);
            } else {
                console.log("ℹ️  Horizon disabled (ENABLE_HORIZON != true). Skipping.");
            }
        } catch (err) {
            // Do NOT dump full payloads here, keep your logging philosophy:
            // provide actionable error detail without noise
            console.error("❌ Horizon OPXML error:", err.message);
            throw err; // preserve the existing behaviour: fail the webhook => no 200 back to Gelato
        }

        res.status(200).json({ estimateId, estimateRef, jobId, jobNo, horizonResult });

    } catch (error) {
        console.error("❌ Error:", error.message);
        if (error.response) {
            console.error("   API Detail:", JSON.stringify(error.response.data, null, 2));
        }
        res.status(500).send(error.message);
    }
});

loadData();
app.listen(PORT, () => console.log(`\n🤖 Middleware running on http://localhost:${PORT}`));