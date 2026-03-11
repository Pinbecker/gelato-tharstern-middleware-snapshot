const test = require("node:test");
const assert = require("node:assert/strict");

const referenceData = require("../src/data/reference-data");

function createPaperContext() {
  return {
    requestId: "req-123",
    estimateNumber: "EST-123",
    gelatoSku: "sku-test",
    stage: "paper_resolution",
    partSku: "part-test"
  };
}

test("paper_code_resolved log includes request-scoped context", () => {
  const events = [];
  referenceData.setReferenceDataForTests({
    libraryPapers: [{ Code: "PAPER01_MAIN" }],
    paperMap: {
      "My Stock": { tharsternCode: "PAPER01" }
    }
  });

  const result = referenceData.findPaperCode("My Stock", (level, event, meta) => {
    events.push({ level, event, meta });
  }, createPaperContext());

  assert.equal(result.code, "PAPER01_MAIN");
  assert.equal(result.fallbackUsed, false);
  assert.equal(result.reason, "exact_match");

  const resolvedLog = events.find((entry) => entry.event === "paper_code_resolved");
  assert.ok(resolvedLog);
  assert.equal(resolvedLog.level, "info");
  assert.equal(resolvedLog.meta.requestId, "req-123");
  assert.equal(resolvedLog.meta.estimateNumber, "EST-123");
  assert.equal(resolvedLog.meta.gelatoSku, "sku-test");
  assert.equal(resolvedLog.meta.partSku, "part-test");
  assert.equal(resolvedLog.meta.substrateName, "My Stock");
  assert.equal(resolvedLog.meta.mappedCode, "PAPER01");
  assert.equal(resolvedLog.meta.resolvedPaperCode, "PAPER01_MAIN");
  assert.equal(resolvedLog.meta.reason, "exact_match");
});

test("paper_code_fallback log includes fallback reason and request context", () => {
  const events = [];
  referenceData.setReferenceDataForTests({
    libraryPapers: [{ Code: "PAPER01_MAIN" }],
    paperMap: {
      "Unknown Stock": { tharsternCode: "PAPER_MISSING" }
    }
  });

  const result = referenceData.findPaperCode("Unknown Stock", (level, event, meta) => {
    events.push({ level, event, meta });
  }, createPaperContext());

  assert.equal(result.code, "PAP_DEFAULT");
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.reason, "paper_map_code_not_in_library");

  const fallbackLog = events.find((entry) => entry.event === "paper_code_fallback");
  assert.ok(fallbackLog);
  assert.equal(fallbackLog.level, "warn");
  assert.equal(fallbackLog.meta.requestId, "req-123");
  assert.equal(fallbackLog.meta.substrateName, "Unknown Stock");
  assert.equal(fallbackLog.meta.mappedCode, "PAPER_MISSING");
  assert.equal(fallbackLog.meta.resolvedPaperCode, "PAP_DEFAULT");
  assert.equal(fallbackLog.meta.reason, "paper_map_code_not_in_library");
});
