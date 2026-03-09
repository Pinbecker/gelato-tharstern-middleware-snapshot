const express = require("express");
const webhookRoutes = require("./routes/webhook-routes");
const { rawBodyJson } = require("./middleware/raw-body-json");
const webhookService = require("./services/webhook-service");

const app = express();
app.use(rawBodyJson());
app.use(webhookRoutes);

module.exports = {
  app,
  initializeRuntime: webhookService.initializeRuntime,
  loadData: webhookService.loadData,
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
