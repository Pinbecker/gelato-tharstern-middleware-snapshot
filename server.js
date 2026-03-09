const path = require("path");

for (const key of Object.keys(require.cache)) {
  if (key.includes(`${path.sep}src${path.sep}`)) {
    delete require.cache[key];
  }
}

const serverModule = require("./src/server");

if (require.main === module) {
  Promise.resolve(serverModule.startServer()).catch((err) => {
    console.error(err?.stack || err?.message || String(err));
    process.exit(1);
  });
}

module.exports = serverModule;
