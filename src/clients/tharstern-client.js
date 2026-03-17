const axios = require("axios");
const { isAxiosTimeoutError, buildTimeoutMessage } = require("../utils/http-utils");

function tharsternHeaders(authHeader) {
  return {
    Authorization: authHeader,
    "Content-Type": "application/json"
  };
}

async function getTharsternToken({ baseUrl, timeoutMs, logEvent }) {
  try {
    const res = await axios.get(`${baseUrl}/api/authentication/GenerateAPIToken`, {
      params: {
        email: process.env.THARSTERN_EMAIL,
        password: process.env.THARSTERN_PASSWORD,
        applicationId: process.env.THARSTERN_APPID
      },
      timeout: timeoutMs
    });

    return `Basic ${Buffer.from(res.data.Details.Token).toString("base64")}`;
  } catch (err) {
    if (isAxiosTimeoutError(err)) {
      const timeoutMessage = buildTimeoutMessage("Tharstern token request", timeoutMs);
      if (typeof logEvent === "function") {
        logEvent("error", "tharstern_auth_timeout", {
          timeoutMs,
          message: timeoutMessage
        });
      }
      throw new Error(timeoutMessage, { cause: err });
    }
    throw new Error(`Auth Error: ${err.message}`, { cause: err });
  }
}

async function createEstimateRequest({ baseUrl, authHeader, payload, timeoutMs }) {
  return axios.post(
    `${baseUrl}/api/estrequest`,
    payload,
    { headers: tharsternHeaders(authHeader), timeout: timeoutMs }
  );
}

async function postEstimateNote({ baseUrl, authHeader, estimateId, noteText, timeoutMs }) {
  const payload = {
    ModuleType: { Value: 1 },
    ModuleID: estimateId,
    IsPriority: true,
    Notes: noteText
  };

  const res = await axios.post(
    `${baseUrl}/api/notes`,
    payload,
    { headers: tharsternHeaders(authHeader), timeout: timeoutMs }
  );

  return res.data;
}

async function createJobFromEstimate({ baseUrl, authHeader, estimateId, timeoutMs }) {
  const body = { EstimateID: estimateId };
  const url = `${baseUrl}/api/job/createfromestimate?jobDetailLevel=Basic`;

  return axios.post(url, body, {
    headers: tharsternHeaders(authHeader),
    timeout: timeoutMs
  });
}

async function findJobByEstimate({
  baseUrl,
  authHeader,
  estimateId,
  estimateRef,
  timeoutMs,
  maxAttempts = 3,
  backoffMs = 1500,
  logEvent,
  requestId,
  estimateNumber
}) {
  if (!estimateId && !estimateRef) {
    throw new Error("findJobByEstimate requires estimateId or estimateRef");
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const startedAt = Date.now();
    try {
      const res = await axios.get(`${baseUrl}/api/jobs`, {
        headers: tharsternHeaders(authHeader),
        params: {
          estimateId: estimateId ?? undefined,
          estimateRef: estimateRef ?? undefined,
          jobCheckOnly: true,
          paging_startIndex: 0,
          paging_numberOfRecords: 5
        },
        timeout: timeoutMs
      });

      const jobs =
        res.data?.Details?.Items ||
        res.data?.Details?.Jobs ||
        res.data?.Jobs ||
        res.data?.items ||
        [];

      const job = Array.isArray(jobs) ? jobs[0] : null;
      const jobId = job?.ID || job?.JobID || job?.JobId || null;
      const jobNo = job?.JobNo || job?.JobNumber || job?.JobNoFormatted || null;

      if (jobId || jobNo) {
        if (typeof logEvent === "function") {
          logEvent("info", "tharstern_job_reconcile_found", {
            requestId,
            estimateNumber: estimateNumber ?? null,
            estimateId: estimateId ?? null,
            estimateRef: estimateRef ?? null,
            jobId,
            jobNo,
            attempt,
            durationMs: Date.now() - startedAt
          });
        }
        return { jobId, jobNo, attempt, durationMs: Date.now() - startedAt };
      }

      if (typeof logEvent === "function") {
        logEvent("debug", "tharstern_job_reconcile_not_found", {
          requestId,
          estimateNumber: estimateNumber ?? null,
          estimateId: estimateId ?? null,
          estimateRef: estimateRef ?? null,
          attempt,
          durationMs: Date.now() - startedAt
        });
      }
    } catch (err) {
      if (isAxiosTimeoutError(err)) {
        const timeoutMessage = buildTimeoutMessage("Tharstern job reconciliation", timeoutMs);
        if (typeof logEvent === "function") {
          logEvent("warn", "tharstern_job_reconcile_timeout", {
            requestId,
            estimateNumber: estimateNumber ?? null,
            estimateId: estimateId ?? null,
            estimateRef: estimateRef ?? null,
            attempt,
            timeoutMs,
            message: timeoutMessage
          });
        }
      } else if (typeof logEvent === "function") {
        logEvent("warn", "tharstern_job_reconcile_error", {
          requestId,
          estimateNumber: estimateNumber ?? null,
          estimateId: estimateId ?? null,
          estimateRef: estimateRef ?? null,
          attempt,
          message: err?.message || String(err),
          status: err?.response?.status ?? null
        });
      }
    }

    if (attempt < maxAttempts && backoffMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }

  return null;
}

async function listJobsSinceDbTimestamp({
  baseUrl,
  authHeader,
  sinceDbTimestamp,
  timeoutMs,
  pageSize = 100
}) {
  const url = `${baseUrl}/api/jobs`;
  const params = {
    paging_startIndex: 0,
    paging_numberOfRecords: pageSize
  };

  if (sinceDbTimestamp) {
    params.dbTimeStamp = sinceDbTimestamp;
  }

  const res = await axios.get(url, {
    headers: tharsternHeaders(authHeader),
    params,
    timeout: timeoutMs
  });

  const detailsTimestamp = res.data?.Details?.TimeStamp || res.data?.Details?.Timestamp || null;
  const items = res.data?.Details?.Items || res.data?.Details?.Jobs || res.data?.Jobs || res.data?.items || [];
  const jobs = Array.isArray(items) ? items : [];

  const itemTimestamps = jobs
    .map((job) => job?.TimeStamp || job?.DbTimeStamp || job?.dbTimeStamp || job?.DBTimestamp || job?.DbTimestamp)
    .filter(Boolean);

  return { jobs, detailsTimestamp, itemTimestamps };
}

async function updateJobFields({ baseUrl, authHeader, jobId, fieldsToUpdate, timeoutMs }) {
  if (!jobId) throw new Error("updateJobFields called with missing jobId");

  const body = { JobID: jobId };

  for (const [key, value] of Object.entries(fieldsToUpdate || {})) {
    if (value !== undefined && value !== null) {
      body[key] = value;
    }
  }

  const url = `${baseUrl}/api/job/update`;

  return axios.post(url, body, {
    headers: tharsternHeaders(authHeader),
    timeout: timeoutMs
  });
}

module.exports = {
  getTharsternToken,
  createEstimateRequest,
  postEstimateNote,
  createJobFromEstimate,
  updateJobFields,
  findJobByEstimate,
  listJobsSinceDbTimestamp
};
