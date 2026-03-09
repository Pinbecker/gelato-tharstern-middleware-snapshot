const path = require("path");

for (const key of Object.keys(require.cache)) {
  if (key.includes(`${path.sep}src${path.sep}`)) {
    delete require.cache[key];
  }
}

const serverModule = require("./src/server");

if (require.main === module) {
  serverModule.startServer();
}

module.exports = serverModule;
