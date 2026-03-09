const path = require("path");

for (const key of Object.keys(require.cache)) {
  if (key.includes(`${path.sep}src${path.sep}`)) {
    delete require.cache[key];
  }
}

module.exports = require("./src/app");
