const webhookService = require("../services/webhook-service");

async function handleGelatoWebhook(req, res) {
  return webhookService.handleGelatoWebhook(req, res);
}

module.exports = {
  handleGelatoWebhook
};
