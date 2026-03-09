const fs = require("fs");
const path = require("path");
const axios = require("axios");

const URL = "http://localhost:3100/gelato-webhook";
const PAYLOAD_FILE = path.join(__dirname, "../../tests/fixtures/Payload-Test.json");
const ALERT_TIMEOUT_MS = Number(process.env.ALERT_TIMEOUT_MS) > 0
  ? Number(process.env.ALERT_TIMEOUT_MS)
  : 35000;

function isAxiosTimeoutError(err) {
  return err?.code === "ECONNABORTED";
}

async function triggerTest() {
  console.log(`Reading payload from ${PAYLOAD_FILE}...`);

  if (!fs.existsSync(PAYLOAD_FILE)) {
    console.error(`Error: Could not find payload file at ${PAYLOAD_FILE}`);
    process.exit(1);
  }

  try {
    const rawData = fs.readFileSync(PAYLOAD_FILE, "utf8");
    const jsonPayload = JSON.parse(rawData);

    console.log(`Sending request to ${URL}...`);

    const response = await axios.post(URL, jsonPayload, {
      headers: { "Content-Type": "application/json" },
      timeout: ALERT_TIMEOUT_MS,
    });

    console.log("Success.");
    console.table(response.data);

    if (!response.data.jobId || !response.data.jobNo) {
      console.warn("Estimate created but job was not returned.");
    } else {
      console.log("Job successfully created from estimate.");
    }
  } catch (err) {
    console.error("Request failed.");
    if (isAxiosTimeoutError(err)) {
      console.log(`[Timeout] Webhook test request timed out after ${ALERT_TIMEOUT_MS}ms`);
    }
    if (err.response) {
      console.log("   Server response:", JSON.stringify(err.response.data, null, 2));
    } else {
      console.log("   Error message:", err.message);
    }
  }
}

if (require.main === module) {
  triggerTest();
}

module.exports = {
  triggerTest,
};
