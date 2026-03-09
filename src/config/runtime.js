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
const ALERT_TIMEOUT_MS = Number(process.env.ALERT_TIMEOUT_MS) > 0
  ? Number(process.env.ALERT_TIMEOUT_MS)
  : 5000;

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
  ALERT_TIMEOUT_MS,
  STAGES
};
