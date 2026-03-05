const { loadPapers, loadPaperMap } = require("./paper-utils");

const digitalKeywords = [
  "Coral Digital",
  "Digituff",
  "Prem Elements Fire",
  "Evolution",
  "UPM Digi Finesse",
];

function checkSuitability() {
  try {
    const libraryPapers = loadPapers();
    const paperMap = loadPaperMap();

    console.log("\nChecking digital suitability for mapped papers...\n");
    console.log(`${"GELATO DESCRIPTION".padEnd(45)} | ${"CODE".padEnd(15)} | STATUS`);
    console.log("-".repeat(80));

    let failCount = 0;
    let passCount = 0;

    Object.keys(paperMap).forEach((desc) => {
      const isTargetBrand = digitalKeywords.some((kw) => desc.includes(kw));
      if (!isTargetBrand) return;

      const mapCode = paperMap[desc].tharsternCode;
      const tharsternPaper = libraryPapers.find((p) => p.Code && p.Code.includes(mapCode));

      if (!tharsternPaper) {
        console.log(`${desc.substring(0, 45).padEnd(45)} | ${mapCode.padEnd(15)} | NOT FOUND IN MIS`);
        failCount += 1;
        return;
      }

      const isDigital = tharsternPaper.SuitableDigital || tharsternPaper.SuitableForDigital;
      if (isDigital) {
        console.log(`${desc.substring(0, 45).padEnd(45)} | ${mapCode.padEnd(15)} | OK (Digital)`);
        passCount += 1;
      } else {
        console.log(`${desc.substring(0, 45).padEnd(45)} | ${mapCode.padEnd(15)} | NOT SET TO DIGITAL`);
        failCount += 1;
      }
    });

    console.log(`\n${"=".repeat(30)}`);
    console.log("Check complete:");
    console.log(`Ready for Digital: ${passCount}`);
    console.log(`Needs attention:   ${failCount}`);
    console.log(`${"=".repeat(30)}\n`);
  } catch (err) {
    console.error("Error:", err.message);
  }
}

if (require.main === module) {
  checkSuitability();
}

module.exports = {
  checkSuitability,
};
