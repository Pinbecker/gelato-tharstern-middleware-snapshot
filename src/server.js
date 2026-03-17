require("dotenv").config();

const PORT = process.env.PORT || 3100;
const appModule = require("./app");
const { startManualJobWatcher } = require("./services/manual-job-watcher");

async function startServer() {
  if (!appModule.envTrue("ENABLE_WEBHOOK_AUTH", false)) {
    appModule.logEvent("warn", "webhook_auth_disabled", {
      message: "Webhook authentication is disabled. Set ENABLE_WEBHOOK_AUTH=true in production."
    });
  }

  await appModule.initializeRuntime();
  appModule.loadData();
  startManualJobWatcher({ logEvent: appModule.logEvent });
  return appModule.app.listen(PORT, () => console.log(`\nMiddleware running on http://localhost:${PORT}`));
}

module.exports = {
  ...appModule,
  startServer
};
