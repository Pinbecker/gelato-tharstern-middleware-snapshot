function envTrue(name, defaultValue = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  return String(raw).trim().toLowerCase() === "true";
}

const THARSTERN_URL = process.env.THARSTERN_BASEURL;
const IDEMPOTENCY_TTL_MS = Number(process.env.IDEMPOTENCY_TTL_MS || (6 * 60 * 60 * 1000));
const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LOG_LEVEL = String(process.env.LOG_LEVEL || "info").toLowerCase();
const THARSTERN_TIMEOUT_MS = Number(process.env.THARSTERN_TIMEOUT_MS) > 0
  ? Number(process.env.THARSTERN_TIMEOUT_MS)
  : 15000;
const THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS = Number(process.env.THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS) > 0
  ? Number(process.env.THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS)
  : 3;
const THARSTERN_JOB_RECONCILE_BACKOFF_MS = Number(process.env.THARSTERN_JOB_RECONCILE_BACKOFF_MS) >= 0
  ? Number(process.env.THARSTERN_JOB_RECONCILE_BACKOFF_MS)
  : 1500;
const ALERT_TIMEOUT_MS = Number(process.env.ALERT_TIMEOUT_MS) > 0
  ? Number(process.env.ALERT_TIMEOUT_MS)
  : 5000;
const IDEMPOTENCY_STORE = String(process.env.IDEMPOTENCY_STORE || "redis").toLowerCase();
const IDEMPOTENCY_REDIS_URL = process.env.IDEMPOTENCY_REDIS_URL || "redis://redis:6379";
const IDEMPOTENCY_LEASE_MS = Number(process.env.IDEMPOTENCY_LEASE_MS) > 0
  ? Number(process.env.IDEMPOTENCY_LEASE_MS)
  : 10 * 60 * 1000;
const IDEMPOTENCY_RETRY_AFTER_SECONDS = Number(process.env.IDEMPOTENCY_RETRY_AFTER_SECONDS) > 0
  ? Number(process.env.IDEMPOTENCY_RETRY_AFTER_SECONDS)
  : 5;

const STAGES = {
  estimate: envTrue("ENABLE_THARSTERN_ESTIMATE", true),
  job: envTrue("ENABLE_THARSTERN_JOB", true),
  horizon: envTrue("ENABLE_HORIZON", false)
};

module.exports = {
  envTrue,
  THARSTERN_URL,
  IDEMPOTENCY_TTL_MS,
  LOG_LEVELS,
  LOG_LEVEL,
  THARSTERN_TIMEOUT_MS,
  THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS,
  THARSTERN_JOB_RECONCILE_BACKOFF_MS,
  ALERT_TIMEOUT_MS,
  IDEMPOTENCY_STORE,
  IDEMPOTENCY_REDIS_URL,
  IDEMPOTENCY_LEASE_MS,
  IDEMPOTENCY_RETRY_AFTER_SECONDS,
  STAGES
};
