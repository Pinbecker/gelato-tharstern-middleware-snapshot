require("dotenv").config();

const PORT = process.env.PORT || 3100;
const appModule = require("./app");
const { validateRequiredEnv } = require("./config/runtime");
const { startManualJobWatcher, stopManualJobWatcher } = require("./services/manual-job-watcher");

async function startServer() {
  validateRequiredEnv();

  if (!appModule.envTrue("ENABLE_WEBHOOK_AUTH", false)) {
    appModule.logEvent("warn", "webhook_auth_disabled", {
      message: "Webhook authentication is disabled. Set ENABLE_WEBHOOK_AUTH=true in production."
    });
  }

  await appModule.initializeRuntime();
  appModule.loadData();
  startManualJobWatcher({ logEvent: appModule.logEvent });

  const server = appModule.app.listen(PORT, () => console.log(`\nMiddleware running on http://localhost:${PORT}`));

  const shutdown = (signal) => {
    appModule.logEvent("info", "shutdown_initiated", { signal });
    stopManualJobWatcher();
    server.close(() => {
      appModule.logEvent("info", "shutdown_complete", { signal });
      process.exit(0);
    });
    setTimeout(() => {
      appModule.logEvent("warn", "shutdown_forced", { signal, reason: "timeout" });
      process.exit(1);
    }, 15000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  return server;
}

module.exports = {
  ...appModule,
  startServer
};
