const { loadPapers, loadPaperMap } = require("./paper-utils");

function audit() {
  try {
    const libraryPapers = loadPapers();
    const paperMap = loadPaperMap();

    console.log(`Auditing ${Object.keys(paperMap).length} mapped papers against ${libraryPapers.length} library items...\n`);

    let missingCount = 0;

    Object.keys(paperMap).forEach((gelatoDesc) => {
      const mapCode = paperMap[gelatoDesc].tharsternCode;

      // Keep matching behavior aligned with the runtime middleware.
      const match = libraryPapers.find((p) => p.Code && p.Code.includes(mapCode));

      if (!match) {
        missingCount += 1;
        console.log(`MISSING: "${mapCode}" (from ${gelatoDesc})`);
      }
    });

    console.log("\nAudit complete:");
    console.log(`- Total mapped: ${Object.keys(paperMap).length}`);
    console.log(`- Missing in Papers.json: ${missingCount}`);
  } catch (err) {
    console.error("Audit error:", err.message);
  }
}

if (require.main === module) {
  audit();
}

module.exports = {
  audit,
};
