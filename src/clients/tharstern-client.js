const axios = require("axios");
const { isAxiosTimeoutError, buildTimeoutMessage } = require("../utils/http-utils");

const EMPTY_GUID_TOKEN = "00000000-0000-0000-0000-000000000000";
const TOKEN_REFRESH_SKEW_MS = 30000;

let tokenCache = {
  cacheKey: null,
  authHeader: null,
  expiresAt: null,
  tokenInfo: null,
  refreshPromise: null,
  axiosGetRef: null
};

function tharsternHeaders(authHeader) {
  return {
    Authorization: authHeader,
    "Content-Type": "application/json"
  };
}

function buildCacheKey(baseUrl) {
  return JSON.stringify({
    baseUrl: String(baseUrl || "").trim(),
    email: String(process.env.THARSTERN_EMAIL || "").trim(),
    applicationId: String(process.env.THARSTERN_APPID || "").trim()
  });
}

function resetTharsternTokenCache() {
  tokenCache = {
    cacheKey: null,
    authHeader: null,
    expiresAt: null,
    tokenInfo: null,
    refreshPromise: null,
    axiosGetRef: null
  };
}

function ensureTokenCacheContext(baseUrl) {
  const cacheKey = buildCacheKey(baseUrl);
  if (tokenCache.cacheKey && tokenCache.cacheKey !== cacheKey) {
    resetTharsternTokenCache();
  } else if (tokenCache.axiosGetRef && tokenCache.axiosGetRef !== axios.get) {
    resetTharsternTokenCache();
  }
  return cacheKey;
}

function parseTokenExpiry(tokenInfo) {
  const raw =
    tokenInfo?.ExpiresDateTime ||
    tokenInfo?.ExpiryDateTime ||
    tokenInfo?.ValidUntilDateTime ||
    tokenInfo?.ValidToDateTime ||
    null;

  if (!raw) return null;

  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function remainingTokenLifetimeMs(expiresAt, now = Date.now()) {
  if (!Number.isFinite(expiresAt)) return null;
  return Math.max(0, expiresAt - now);
}

function shouldReuseCachedToken(now = Date.now()) {
  if (!tokenCache.authHeader) return false;
  if (!Number.isFinite(tokenCache.expiresAt)) return true;
  return tokenCache.expiresAt - TOKEN_REFRESH_SKEW_MS > now;
}

function extractTokenMetadata() {
  const expiresAtIso = Number.isFinite(tokenCache.expiresAt)
    ? new Date(tokenCache.expiresAt).toISOString()
    : null;

  return {
    expiresAt: expiresAtIso,
    expiresInMs: remainingTokenLifetimeMs(tokenCache.expiresAt),
    hasExpiry: Number.isFinite(tokenCache.expiresAt),
    tokenInfo: tokenCache.tokenInfo || null
  };
}

function normalizeToken(details) {
  const token = String(details?.Token || "").trim();
  if (!token || token === EMPTY_GUID_TOKEN) {
    throw new Error("Invalid token returned from Tharstern");
  }
  return token;
}

async function fetchFreshTharsternToken({ baseUrl, timeoutMs, logEvent }) {
  try {
    const res = await axios.get(`${baseUrl}/api/authentication/GenerateAPIToken`, {
      params: {
        email: process.env.THARSTERN_EMAIL,
        password: process.env.THARSTERN_PASSWORD,
        applicationId: process.env.THARSTERN_APPID
      },
      timeout: timeoutMs
    });

    const details = res.data?.Details || {};
    const token = normalizeToken(details);
    const tokenInfo = details.TokenInfo || null;
    const expiresAt = parseTokenExpiry(tokenInfo);

    if (typeof logEvent === "function") {
      logEvent("info", "tharstern_auth_token_acquired", {
        expiresAt: Number.isFinite(expiresAt) ? new Date(expiresAt).toISOString() : null,
        expiresInMs: remainingTokenLifetimeMs(expiresAt),
        hasExpiry: Number.isFinite(expiresAt),
        tokenInfo
      });
    }

    return {
      authHeader: `Basic ${Buffer.from(token).toString("base64")}`,
      expiresAt,
      tokenInfo
    };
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

async function refreshCachedToken({ baseUrl, timeoutMs, logEvent }) {
  const cacheKey = ensureTokenCacheContext(baseUrl);

  if (tokenCache.refreshPromise) {
    return tokenCache.refreshPromise;
  }

  const refreshPromise = fetchFreshTharsternToken({ baseUrl, timeoutMs, logEvent })
    .then(({ authHeader, expiresAt, tokenInfo }) => {
      tokenCache.cacheKey = cacheKey;
      tokenCache.authHeader = authHeader;
      tokenCache.expiresAt = expiresAt;
      tokenCache.tokenInfo = tokenInfo;
      tokenCache.axiosGetRef = axios.get;
      return authHeader;
    })
    .finally(() => {
      if (tokenCache.refreshPromise === refreshPromise) {
        tokenCache.refreshPromise = null;
      }
    });

  tokenCache.refreshPromise = refreshPromise;
  return refreshPromise;
}

async function getTharsternToken({ baseUrl, timeoutMs, logEvent, forceRefresh = false } = {}) {
  ensureTokenCacheContext(baseUrl);

  if (!forceRefresh && shouldReuseCachedToken()) {
    if (typeof logEvent === "function") {
      logEvent("debug", "tharstern_auth_token_reused", extractTokenMetadata());
    }
    return tokenCache.authHeader;
  }

  return refreshCachedToken({ baseUrl, timeoutMs, logEvent });
}

function isUnauthorizedError(err) {
  return err?.response?.status === 401 || err?.cause?.response?.status === 401;
}

async function withAuthRetry({
  baseUrl,
  authHeader,
  timeoutMs,
  logEvent,
  operationName,
  request
}) {
  try {
    return await request(authHeader);
  } catch (err) {
    if (!isUnauthorizedError(err)) throw err;

    resetTharsternTokenCache();

    if (typeof logEvent === "function") {
      logEvent("warn", "tharstern_auth_token_rejected", {
        operation: operationName || null
      });
    }

    const refreshedAuthHeader = await getTharsternToken({
      baseUrl,
      timeoutMs,
      logEvent,
      forceRefresh: true
    });

    return request(refreshedAuthHeader);
  }
}

async function createEstimateRequest({ baseUrl, authHeader, payload, timeoutMs, logEvent }) {
  return withAuthRetry({
    baseUrl,
    authHeader,
    timeoutMs,
    logEvent,
    operationName: "create_estimate",
    request: (resolvedAuthHeader) => axios.post(
      `${baseUrl}/api/estrequest`,
      payload,
      { headers: tharsternHeaders(resolvedAuthHeader), timeout: timeoutMs }
    )
  });
}

async function postEstimateNote({ baseUrl, authHeader, estimateId, noteText, timeoutMs, logEvent }) {
  const payload = {
    ModuleType: { Value: 1 },
    ModuleID: estimateId,
    IsPriority: true,
    Notes: noteText
  };

  const res = await withAuthRetry({
    baseUrl,
    authHeader,
    timeoutMs,
    logEvent,
    operationName: "post_estimate_note",
    request: (resolvedAuthHeader) => axios.post(
      `${baseUrl}/api/notes`,
      payload,
      { headers: tharsternHeaders(resolvedAuthHeader), timeout: timeoutMs }
    )
  });

  return res.data;
}

async function createJobFromEstimate({ baseUrl, authHeader, estimateId, timeoutMs, logEvent }) {
  const body = { EstimateID: estimateId };
  const url = `${baseUrl}/api/job/createfromestimate?jobDetailLevel=Basic`;

  return withAuthRetry({
    baseUrl,
    authHeader,
    timeoutMs,
    logEvent,
    operationName: "create_job_from_estimate",
    request: (resolvedAuthHeader) => axios.post(url, body, {
      headers: tharsternHeaders(resolvedAuthHeader),
      timeout: timeoutMs
    })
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
      const res = await withAuthRetry({
        baseUrl,
        authHeader,
        timeoutMs,
        logEvent,
        operationName: "find_job_by_estimate",
        request: (resolvedAuthHeader) => axios.get(`${baseUrl}/api/jobs`, {
          headers: tharsternHeaders(resolvedAuthHeader),
          params: {
            estimateId: estimateId ?? undefined,
            estimateRef: estimateRef ?? undefined,
            jobCheckOnly: true,
            paging_startIndex: 0,
            paging_numberOfRecords: 5
          },
          timeout: timeoutMs
        })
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
  pageSize = 100,
  logEvent
}) {
  const url = `${baseUrl}/api/jobs`;
  const params = {
    paging_startIndex: 0,
    paging_numberOfRecords: pageSize
  };

  if (sinceDbTimestamp) {
    params.dbTimeStamp = sinceDbTimestamp;
  }

  const res = await withAuthRetry({
    baseUrl,
    authHeader,
    timeoutMs,
    logEvent,
    operationName: "list_jobs",
    request: (resolvedAuthHeader) => axios.get(url, {
      headers: tharsternHeaders(resolvedAuthHeader),
      params,
      timeout: timeoutMs
    })
  });

  const detailsTimestamp = res.data?.Details?.TimeStamp || res.data?.Details?.Timestamp || null;
  const items = res.data?.Details?.Items || res.data?.Details?.Jobs || res.data?.Jobs || res.data?.items || [];
  const jobs = Array.isArray(items) ? items : [];

  const itemTimestamps = jobs
    .map((job) => job?.TimeStamp || job?.DbTimeStamp || job?.dbTimeStamp || job?.DBTimestamp || job?.DbTimestamp)
    .filter(Boolean);

  return { jobs, detailsTimestamp, itemTimestamps };
}

async function updateJobFields({ baseUrl, authHeader, jobId, fieldsToUpdate, timeoutMs, logEvent }) {
  if (!jobId) throw new Error("updateJobFields called with missing jobId");

  const body = { JobID: jobId };

  for (const [key, value] of Object.entries(fieldsToUpdate || {})) {
    if (value !== undefined && value !== null) {
      body[key] = value;
    }
  }

  const url = `${baseUrl}/api/job/update`;

  return withAuthRetry({
    baseUrl,
    authHeader,
    timeoutMs,
    logEvent,
    operationName: "update_job_fields",
    request: (resolvedAuthHeader) => axios.post(url, body, {
      headers: tharsternHeaders(resolvedAuthHeader),
      timeout: timeoutMs
    })
  });
}

module.exports = {
  getTharsternToken,
  resetTharsternTokenCache,
  getTharsternTokenMetadata: extractTokenMetadata,
  createEstimateRequest,
  postEstimateNote,
  createJobFromEstimate,
  updateJobFields,
  findJobByEstimate,
  listJobsSinceDbTimestamp
};
