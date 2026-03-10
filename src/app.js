const express = require("express");
const webhookRoutes = require("./routes/webhook-routes");
const { rawBodyJson } = require("./middleware/raw-body-json");
const webhookService = require("./services/webhook-service");

const app = express();
app.use(rawBodyJson());

app.get("/healthz", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

app.get("/readyz", async (_req, res) => {
  const readiness = await webhookService.getReadinessStatus();
  if (readiness.ready) {
    return res.status(200).json({ status: "ready" });
  }
  return res.status(503).json({
    status: "not_ready",
    reason: readiness.reason || "unknown"
  });
});

app.use(webhookRoutes);

module.exports = {
  app,
  initializeRuntime: webhookService.initializeRuntime,
  loadData: webhookService.loadData,
  getReadinessStatus: webhookService.getReadinessStatus,
  logEvent: webhookService.logEvent,
  envTrue: webhookService.envTrue,
  safeJsonForLogs: webhookService.safeJsonForLogs,
  maskSecretUrl: webhookService.maskSecretUrl,
  verifyWebhookAuth: webhookService.verifyWebhookAuth,
  buildIdempotencyKey: webhookService.buildIdempotencyKey,
  buildEstimateNoteText: webhookService.buildEstimateNoteText,
  resetIdempotencyStateForTests: webhookService.resetIdempotencyStateForTests,
  setReferenceDataForTests: webhookService.setReferenceDataForTests
};
