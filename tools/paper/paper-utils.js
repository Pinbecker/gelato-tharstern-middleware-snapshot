const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "../Reference_Data");
const MAPPING_DIR = path.join(__dirname, "../Mappings");

function parseJsonWithBom(filePath) {
  const buffer = fs.readFileSync(filePath);
  let content = (buffer[0] === 0xff && buffer[1] === 0xfe)
    ? buffer.toString("utf16le")
    : buffer.toString("utf8");

  if (content.charCodeAt(0) === 0xfeff) {
    content = content.slice(1);
  }

  return JSON.parse(content);
}

function loadPapers() {
  const filePath = path.join(DATA_DIR, "Papers.json");
  const papersJson = parseJsonWithBom(filePath);
  return (papersJson.Details && papersJson.Details.Items)
    ? papersJson.Details.Items
    : (papersJson.Items || papersJson);
}

function loadPaperMap() {
  const filePath = path.join(MAPPING_DIR, "PaperMap.json");
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

module.exports = {
  loadPapers,
  loadPaperMap
};
