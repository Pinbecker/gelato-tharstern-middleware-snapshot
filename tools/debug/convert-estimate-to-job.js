require("dotenv").config();
const axios = require("axios");

const BASE = process.env.THARSTERN_BASEURL;
const EMAIL = process.env.THARSTERN_EMAIL;
const PASSWORD = process.env.THARSTERN_PASSWORD;
const APPID = process.env.THARSTERN_APPID;

const estimateRef = process.argv[2];
const timeout = Number(process.env.THARSTERN_TIMEOUT_MS || 60000);

if (!estimateRef) {
  console.error("Usage: node convert-estimate-ref-to-job.js <EstimateRef>");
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

  return `Basic ${Buffer.from(res.data.Details.Token).toString("base64")}`;
}

async function findEstimateId(auth) {
  const res = await axios.get(`${BASE}/api/estimates`, {
    headers: { Authorization: auth },
    params: {
      estimateRef: estimateRef,
      paging_startIndex: 0,
      paging_numberOfRecords: 5
    },
    timeout
  });

  const items = res.data?.Details?.Items || [];

  if (!items.length) {
    throw new Error(`No estimate found with ref ${estimateRef}`);
  }

  const estimate = items[0];

  console.log("Estimate lookup result:");
  console.log({
    EstimateID: estimate.ID,
    EstimateRef: estimate.EstimateRef,
    Title: estimate.Title
  });

  return estimate.ID;
}

async function convert(auth, estimateId) {
  console.log(`\nAttempting conversion for EstimateID ${estimateId}...\n`);

  const res = await axios.post(
    `${BASE}/api/job/createfromestimate?jobDetailLevel=Basic`,
    { EstimateID: estimateId },
    {
      headers: {
        Authorization: auth,
        "Content-Type": "application/json"
      },
      timeout
    }
  );

  console.log("API Response:");
  console.log(JSON.stringify(res.data, null, 2));
}

async function run() {
  const auth = await getToken();
  console.log("Token acquired");

  const estimateId = await findEstimateId(auth);

  await convert(auth, estimateId);
}

run().catch((err) => {
  console.error("\nERROR:");
  console.error(err.message);

  if (err.response) {
    console.error("Status:", err.response.status);
    console.error(JSON.stringify(err.response.data, null, 2));
  }
});