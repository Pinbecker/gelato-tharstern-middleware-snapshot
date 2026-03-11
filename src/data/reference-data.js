const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "../../Reference_Data");
const MAPPING_DIR = path.join(__dirname, "../../Mappings");

let libraryPapers = [];
let productMap = {};
let pressMap = {};
let paperMap = {};
let sizeMap = {};
let dataLoaded = false;

function parseJsonWithBom(filePath) {
  const buffer = fs.readFileSync(filePath);
  let content = (buffer[0] === 0xff && buffer[1] === 0xfe)
    ? buffer.toString("utf16le")
    : buffer.toString("utf8");
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  return JSON.parse(content);
}

function loadData(logEvent) {
  try {
    const json = parseJsonWithBom(path.join(DATA_DIR, "Papers.json"));
    libraryPapers = (json.Details && json.Details.Items) ? json.Details.Items : (json.Items || json);

    productMap = JSON.parse(fs.readFileSync(path.join(MAPPING_DIR, "ProductMap.json"), "utf8"));
    pressMap = JSON.parse(fs.readFileSync(path.join(MAPPING_DIR, "PressMap.json"), "utf8"));

    const paperMapPath = path.join(MAPPING_DIR, "PaperMap.json");
    if (fs.existsSync(paperMapPath)) {
      paperMap = JSON.parse(fs.readFileSync(paperMapPath, "utf8"));
    } else {
      paperMap = {};
    }

    const sizeMapPath = path.join(MAPPING_DIR, "SizeMap.json");
    if (fs.existsSync(sizeMapPath)) {
      sizeMap = JSON.parse(fs.readFileSync(sizeMapPath, "utf8"));
    } else {
      sizeMap = {};
    }

    if (typeof logEvent === "function") {
      logEvent("info", "reference_data_loaded", {
        papers: libraryPapers.length,
        paperMappings: Object.keys(paperMap).length,
        sizeMappings: Object.keys(sizeMap).length
      });
    }
    dataLoaded = true;
  } catch (e) {
    dataLoaded = false;
    if (typeof logEvent === "function") {
      logEvent("error", "reference_data_load_failed", { message: e.message });
    }
    process.exit(1);
  }
}

function buildPaperContextMeta(context, extra = {}) {
  return {
    requestId: context?.requestId ?? null,
    estimateNumber: context?.estimateNumber ?? null,
    gelatoSku: context?.gelatoSku ?? null,
    stage: context?.stage ?? null,
    partSku: context?.partSku ?? null,
    partName: context?.partName ?? null,
    ...extra
  };
}

function findPaperCode(gelatoString, logEvent, context = {}) {
  const substrateName = gelatoString || null;

  if (!gelatoString) {
    const resolvedPaperCode = "PAP_DEFAULT";
    if (typeof logEvent === "function") {
      logEvent("warn", "paper_code_fallback", buildPaperContextMeta(context, {
        substrateName,
        mappedCode: null,
        resolvedPaperCode,
        fallbackUsed: true,
        reason: "paper_map_missing_entry"
      }));
    }
    return {
      code: resolvedPaperCode,
      mappedCode: null,
      fallbackUsed: true,
      reason: "paper_map_missing_entry"
    };
  }

  const entry = paperMap[gelatoString];
  if (!entry || !entry.tharsternCode) {
    if (typeof logEvent === "function") {
      logEvent("warn", "paper_code_fallback", buildPaperContextMeta(context, {
        substrateName,
        mappedCode: null,
        resolvedPaperCode: "PAP_DEFAULT",
        fallbackUsed: true,
        reason: "paper_map_missing_entry"
      }));
    }
    return {
      code: "PAP_DEFAULT",
      mappedCode: null,
      fallbackUsed: true,
      reason: "paper_map_missing_entry"
    };
  }

  const mapCode = entry.tharsternCode;
  const libraryMatch = libraryPapers.find((p) => p.Code && p.Code.includes(mapCode));

  if (libraryMatch) {
    if (typeof logEvent === "function") {
      logEvent("info", "paper_code_resolved", buildPaperContextMeta(context, {
        substrateName,
        mappedCode: mapCode,
        resolvedPaperCode: libraryMatch.Code,
        fallbackUsed: false,
        reason: "exact_match"
      }));
    }
    return {
      code: libraryMatch.Code,
      mappedCode: mapCode,
      fallbackUsed: false,
      reason: "exact_match"
    };
  }

  if (typeof logEvent === "function") {
    logEvent("warn", "paper_code_fallback", buildPaperContextMeta(context, {
      substrateName,
      mappedCode: mapCode,
      resolvedPaperCode: "PAP_DEFAULT",
      fallbackUsed: true,
      reason: "paper_map_code_not_in_library"
    }));
  }

  return {
    code: "PAP_DEFAULT",
    mappedCode: mapCode,
    fallbackUsed: true,
    reason: "paper_map_code_not_in_library"
  };
}

function setReferenceDataForTests(data = {}) {
  if (Array.isArray(data.libraryPapers)) libraryPapers = data.libraryPapers;
  if (data.productMap && typeof data.productMap === "object") productMap = data.productMap;
  if (data.pressMap && typeof data.pressMap === "object") pressMap = data.pressMap;
  if (data.paperMap && typeof data.paperMap === "object") paperMap = data.paperMap;
  if (data.sizeMap && typeof data.sizeMap === "object") sizeMap = data.sizeMap;
  dataLoaded = true;
}

function getProductMap() {
  return productMap;
}

function getPressMap() {
  return pressMap;
}

function getSizeMap() {
  return sizeMap;
}

function isDataLoaded() {
  return dataLoaded;
}

module.exports = {
  loadData,
  findPaperCode,
  setReferenceDataForTests,
  getProductMap,
  getPressMap,
  getSizeMap,
  isDataLoaded
};
