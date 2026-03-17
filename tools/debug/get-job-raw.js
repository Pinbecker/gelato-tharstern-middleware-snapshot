require("dotenv").config();
const axios = require("axios");

const BASE = process.env.THARSTERN_BASEURL;
const EMAIL = process.env.THARSTERN_EMAIL;
const PASSWORD = process.env.THARSTERN_PASSWORD;
const APPID = process.env.THARSTERN_APPID;

const jobNo = process.argv[2];
const timeout = Number(process.env.THARSTERN_TIMEOUT_MS || 60000);

if (!jobNo) {
  console.error("Usage: node tools/debug/get-job-raw.js <JobNo>");
  process.exit(1);
}

if (!BASE || !EMAIL || !PASSWORD || !APPID) {
  console.error("Missing required env vars. Need:");
  console.error("THARSTERN_BASEURL, THARSTERN_EMAIL, THARSTERN_PASSWORD, THARSTERN_APPID");
  process.exit(1);
}

async function getToken() {
  const res = await axios.get(`${BASE}/api/authentication/GenerateAPIToken`, {
    params: {
      email: EMAIL,
      password: PASSWORD,
      applicationId: APPID
    },
    timeout
  });

  const token = res.data?.Details?.Token;
  if (!token) {
    throw new Error("No token returned from Tharstern");
  }

  return `Basic ${Buffer.from(token).toString("base64")}`;
}

async function getJob(auth, jobNo) {
  const res = await axios.get(`${BASE}/api/jobs`, {
    headers: {
      Authorization: auth
    },
    params: {
      jobNo,
      paging_startIndex: 0,
      paging_numberOfRecords: 10
    },
    timeout
  });

  const items = res.data?.Details?.Items || [];
  if (!items.length) {
    throw new Error(`No job found with jobNo ${jobNo}`);
  }

  const exact =
    items.find((j) => String(j.JobNo).trim() === String(jobNo).trim()) || items[0];

  console.log(JSON.stringify(exact, null, 2));
}

async function run() {
  const auth = await getToken();
  await getJob(auth, jobNo);
}

run().catch((err) => {
  console.error("\nERROR:");
  console.error(err.message);

  if (err.response) {
    console.error("Status:", err.response.status);
    console.error(JSON.stringify(err.response.data, null, 2));
  }
});