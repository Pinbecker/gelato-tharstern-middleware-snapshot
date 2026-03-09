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
  updateJobFields
};
