require("dotenv").config();

const PORT = process.env.PORT || 3100;
const appModule = require("./app");

if (require.main === module) {
  if (!appModule.envTrue("ENABLE_WEBHOOK_AUTH", false)) {
    appModule.logEvent("warn", "webhook_auth_disabled", {
      message: "Webhook authentication is disabled. Set ENABLE_WEBHOOK_AUTH=true in production.",
    });
  }

  appModule.loadData();
  appModule.app.listen(PORT, () => console.log(`\nMiddleware running on http://localhost:${PORT}`));
}

module.exports = appModule;
