require("dotenv").config();
const axios = require("axios");
const tharsternClient = require("../../src/clients/tharstern-client");

const BASE = process.env.THARSTERN_BASEURL;
const timeoutMs = Number(process.env.THARSTERN_TIMEOUT_MS || 15000);
const waitSeconds = Number(process.argv[2] || 0);

if (!BASE || !process.env.THARSTERN_EMAIL || !process.env.THARSTERN_PASSWORD || !process.env.THARSTERN_APPID) {
  console.error("Missing required env vars. Need:");
  console.error("THARSTERN_BASEURL, THARSTERN_EMAIL, THARSTERN_PASSWORD, THARSTERN_APPID");
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  const originalGet = axios.get;
  let tokenRequests = 0;
  let jobsRequests = 0;
  const events = [];
  const logEvent = (level, event, meta) => {
    events.push({ level, event, meta });
  };

  axios.get = async (url, config) => {
    const s = String(url);
    if (s.includes("/api/authentication/GenerateAPIToken")) tokenRequests += 1;
    if (s.includes("/api/jobs")) jobsRequests += 1;
    return originalGet(url, config);
  };

  tharsternClient.resetTharsternTokenCache();

  try {
    const authHeader = await tharsternClient.getTharsternToken({
      baseUrl: BASE,
      timeoutMs,
      forceRefresh: true,
      logEvent
    });
    const firstMeta = tharsternClient.getTharsternTokenMetadata();
    const tokenRequestsAfterFirstFetch = tokenRequests;

    const firstJobsResult = await tharsternClient.listJobsSinceDbTimestamp({
      baseUrl: BASE,
      authHeader,
      timeoutMs,
      pageSize: 1,
      logEvent
    });
    const tokenRequestsAfterFirstJobsCall = tokenRequests;

    if (waitSeconds > 0) {
      await sleep(waitSeconds * 1000);
    }

    const secondJobsResult = await tharsternClient.listJobsSinceDbTimestamp({
      baseUrl: BASE,
      authHeader,
      timeoutMs,
      pageSize: 1,
      logEvent
    });
    const tokenRequestsAfterSecondJobsCall = tokenRequests;

    const finalMeta = tharsternClient.getTharsternTokenMetadata();

    console.log(JSON.stringify({
      tokenRequests,
      jobsRequests,
      firstFetch: firstMeta,
      afterSecondJobsCall: finalMeta,
      waitSeconds,
      validation: {
        tokenRequestsAfterFirstFetch,
        tokenRequestsAfterFirstJobsCall,
        tokenRequestsAfterSecondJobsCall,
        firstJobsCallSucceeded: true,
        secondJobsCallSucceeded: true,
        sameTokenStillWorkedAfterWait: tokenRequestsAfterSecondJobsCall === tokenRequestsAfterFirstJobsCall,
        refreshedBeforeSecondJobsCall: tokenRequestsAfterSecondJobsCall > tokenRequestsAfterFirstJobsCall
      },
      responses: {
        firstJobsCount: Array.isArray(firstJobsResult?.jobs) ? firstJobsResult.jobs.length : null,
        secondJobsCount: Array.isArray(secondJobsResult?.jobs) ? secondJobsResult.jobs.length : null
      },
      authEvents: events
        .filter((entry) => entry.event.startsWith("tharstern_auth_"))
        .map((entry) => ({
          level: entry.level,
          event: entry.event,
          meta: entry.meta || null
        }))
    }, null, 2));
  } finally {
    axios.get = originalGet;
    tharsternClient.resetTharsternTokenCache();
  }
}

run().catch((err) => {
  console.error("\nERROR:");
  console.error(err.message);

  if (err.response) {
    console.error("Status:", err.response.status);
    console.error(JSON.stringify(err.response.data, null, 2));
  }

  process.exit(1);
});
