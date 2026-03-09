const axios = require("axios");
const { isAxiosTimeoutError, buildTimeoutMessage } = require("../utils/http-utils");

async function sendTeamsText({ text, enabled, webhookUrl, timeoutMs, logEvent, safeJsonForLogs, maskSecretUrl }) {
  if (!enabled) return;

  if (!webhookUrl) {
    if (typeof logEvent === "function") {
      logEvent("warn", "teams_alerts_enabled_without_webhook_url");
    }
    return;
  }

  try {
    await axios.post(
      webhookUrl,
      { text },
      { headers: { "Content-Type": "application/json" }, timeout: timeoutMs }
    );
  } catch (err) {
    const status = err?.response?.status;
    const data = err?.response?.data
      ? safeJsonForLogs(err.response.data, 2000)
      : "";
    const message = isAxiosTimeoutError(err)
      ? buildTimeoutMessage("Teams alert delivery", timeoutMs)
      : err.message;

    if (typeof logEvent === "function") {
      logEvent("warn", "teams_alert_failed", {
        status: status ?? "n/a",
        url: maskSecretUrl(webhookUrl),
        timeoutMs: isAxiosTimeoutError(err) ? timeoutMs : null,
        message,
        detail: data || null
      });
    }
  }
}

module.exports = {
  sendTeamsText
};
