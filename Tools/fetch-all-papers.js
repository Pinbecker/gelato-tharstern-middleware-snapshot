const fs = require("fs");
const path = require("path");
const axios = require("axios");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const BASE_URL = process.env.THARSTERN_BASEURL;
const OUTPUT_FILE = path.join(__dirname, "../Reference_Data/Papers.json");
const PAGE_SIZE = 200;
const THARSTERN_TIMEOUT_MS = Number(process.env.THARSTERN_TIMEOUT_MS) > 0
  ? Number(process.env.THARSTERN_TIMEOUT_MS)
  : 15000;

function isAxiosTimeoutError(err) {
  return err?.code === "ECONNABORTED";
}

function buildTimeoutMessage(target, timeoutMs) {
  return `[Timeout] ${target} timed out after ${timeoutMs}ms`;
}

function ensureConfig() {
  if (!BASE_URL) {
    throw new Error("THARSTERN_BASEURL is not set");
  }
}

async function getTharsternToken() {
  try {
    const res = await axios.get(`${BASE_URL}/api/authentication/GenerateAPIToken`, {
      params: {
        email: process.env.THARSTERN_EMAIL,
        password: process.env.THARSTERN_PASSWORD,
        applicationId: process.env.THARSTERN_APPID,
      },
      timeout: THARSTERN_TIMEOUT_MS,
    });
    return `Basic ${Buffer.from(res.data.Details.Token).toString("base64")}`;
  } catch (err) {
    if (isAxiosTimeoutError(err)) {
      throw new Error(buildTimeoutMessage("Tharstern token request", THARSTERN_TIMEOUT_MS), { cause: err });
    }
    throw new Error(`Authentication failed: ${err.message}`, { cause: err });
  }
}

async function fetchAllPapers() {
  console.log("Starting Tharstern paper fetch...");

  try {
    ensureConfig();
    const authHeader = await getTharsternToken();
    const headers = { Authorization: authHeader, "Content-Type": "application/json" };

    const initialUrl = `${BASE_URL}/api/products?paging_startIndex=0&paging_numberOfRecords=1&types=PrintableFlat&types=Printable_Reel`;
    const initialRes = await axios.get(initialUrl, { headers, timeout: THARSTERN_TIMEOUT_MS });
    const totalItems = initialRes.data.Details.TotalItemCount;

    if (!totalItems) {
      console.log("No papers found to download.");
      return;
    }

    const totalPages = Math.ceil(totalItems / PAGE_SIZE);
    console.log(`Total papers: ${totalItems} | Pages: ${totalPages}`);

    let allPapers = [];

    for (let page = 0; page < totalPages; page++) {
      const url = `${BASE_URL}/api/products?paging_startIndex=${page}&paging_numberOfRecords=${PAGE_SIZE}&types=PrintableFlat&types=Printable_Reel`;

      const from = (page * PAGE_SIZE) + 1;
      const to = Math.min((page + 1) * PAGE_SIZE, totalItems);
      process.stdout.write(`   Fetching page ${page} (${from}-${to})... `);

      try {
        const response = await axios.get(url, { headers, timeout: THARSTERN_TIMEOUT_MS });
        const items = response.data.Details?.Items || [];
        allPapers = allPapers.concat(items);
        console.log(`OK (Collected: ${allPapers.length})`);
      } catch (err) {
        const message = isAxiosTimeoutError(err)
          ? buildTimeoutMessage("Tharstern paper page fetch", THARSTERN_TIMEOUT_MS)
          : err.message;
        console.log(`FAILED: ${message}`);
      }
    }

    const outputDir = path.dirname(OUTPUT_FILE);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    fs.writeFileSync(OUTPUT_FILE, JSON.stringify({ Details: { Items: allPapers } }, null, 4));
    console.log(`\nComplete. Saved ${allPapers.length} items to ${OUTPUT_FILE}`);
  } catch (err) {
    console.error("\nError:", err.message);
  }
}

if (require.main === module) {
  fetchAllPapers();
}

module.exports = {
  fetchAllPapers,
  getTharsternToken,
};
