const fs = require('fs');
const path = require('path');
const axios = require('axios');

const URL = "http://localhost:3100/gelato-webhook";
const PAYLOAD_FILE = path.join(__dirname, '../Payload-Test.json');

async function triggerTest() {
    console.log(`📖 Reading payload from ${PAYLOAD_FILE}...`);

    if (!fs.existsSync(PAYLOAD_FILE)) {
        console.error("❌ Error: Could not find Payload-Test.json in the project root.");
        process.exit(1);
    }

    try {
        const rawData = fs.readFileSync(PAYLOAD_FILE, 'utf8');
        const jsonPayload = JSON.parse(rawData);

        console.log(`🚀 Firing request to ${URL}...`);

        const response = await axios.post(URL, jsonPayload, {
            headers: { 'Content-Type': 'application/json' }
        });

        console.log("✅ Success!");
        console.table(response.data);

        if (!response.data.jobId || !response.data.jobNo) {
            console.warn("⚠️  Estimate created but job was not returned.");
        } else {
            console.log("📦 Job successfully created from estimate.");
        }

    } catch (err) {
        console.error("❌ Request Failed.");
        if (err.response) {
            console.log("   Server Response:", JSON.stringify(err.response.data, null, 2));
        } else {
            console.log("   Error Message:", err.message);
        }
    }
}

triggerTest();