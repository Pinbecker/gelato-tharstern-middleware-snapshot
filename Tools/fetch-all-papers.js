const fs = require('fs');
const path = require('path');
const axios = require('axios');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const BASE_URL = process.env.THARSTERN_BASEURL;
const OUTPUT_FILE = path.join(__dirname, '../Reference_Data/Papers.json');
const PAGE_SIZE = 200;

async function getTharsternToken() {
    try {
        const res = await axios.get(`${BASE_URL}/api/authentication/GenerateAPIToken`, {
            params: {
                email: process.env.THARSTERN_EMAIL,
                password: process.env.THARSTERN_PASSWORD,
                applicationId: process.env.THARSTERN_APPID
            }
        });
        return `Basic ${Buffer.from(res.data.Details.Token).toString('base64')}`;
    } catch (err) {
        throw new Error("Authentication failed: " + err.message);
    }
}

async function fetchAllPapers() {
    console.log("🚀 Starting Tharstern Paper Fetch...");

    try {
        const authHeader = await getTharsternToken();
        const headers = { 'Authorization': authHeader, 'Content-Type': 'application/json' };

        // 1. Get total count
        const initialUrl = `${BASE_URL}/api/products?paging_startIndex=0&paging_numberOfRecords=1&types=PrintableFlat&types=Printable_Reel`;
        const initialRes = await axios.get(initialUrl, { headers });
        const totalItems = initialRes.data.Details.TotalItemCount;

        if (!totalItems) {
            console.log("⚠️ No papers found to download.");
            return;
        }

        const totalPages = Math.ceil(totalItems / PAGE_SIZE);
        console.log(`📊 Total Papers: ${totalItems} | Pages: ${totalPages}`);

        let allPapers = [];

        // 2. Loop through pages
        for (let page = 0; page < totalPages; page++) {
            const url = `${BASE_URL}/api/products?paging_startIndex=${page}&paging_numberOfRecords=${PAGE_SIZE}&types=PrintableFlat&types=Printable_Reel`;
            
            const from = (page * PAGE_SIZE) + 1;
            const to = Math.min((page + 1) * PAGE_SIZE, totalItems);

            process.stdout.write(`   Fetching page ${page} (${from}-${to})... `);

            try {
                const response = await axios.get(url, { headers });
                const items = response.data.Details?.Items || [];
                allPapers = allPapers.concat(items);
                console.log(`✅ OK (Collected: ${allPapers.length})`);
            } catch (err) {
                console.log(`❌ FAILED: ${err.message}`);
            }
        }

        // 3. Save to file
        const outputDir = path.dirname(OUTPUT_FILE);
        if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

        fs.writeFileSync(OUTPUT_FILE, JSON.stringify({ Details: { Items: allPapers } }, null, 4));
        console.log(`\n🎉 COMPLETE! Saved ${allPapers.length} items to ${OUTPUT_FILE}`);

    } catch (err) {
        console.error("\n❌ Error:", err.message);
    }
}

fetchAllPapers();