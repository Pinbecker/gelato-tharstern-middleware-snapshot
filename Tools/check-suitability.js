const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '../Reference_Data');
const MAPPING_DIR = path.join(__dirname, '../Mappings');

// The list of brands from your image that SHOULD be Digital
const digitalKeywords = [
    "Coral Digital",
    "Digituff",
    "Prem Elements Fire",
    "Evolution",
    "UPM Digi Finesse"
];

function checkSuitability() {
    try {
        // 1. Load Papers.json (UTF-16 handle)
        const buffer = fs.readFileSync(path.join(DATA_DIR, 'Papers.json'));
        let content = (buffer[0] === 0xFF && buffer[1] === 0xFE) ? buffer.toString('utf16le') : buffer.toString('utf8');
        if (content.charCodeAt(0) === 0xFEFF) content = content.slice(1);
        const json = JSON.parse(content);
        const libraryPapers = (json.Details && json.Details.Items) ? json.Details.Items : json;

        // 2. Load PaperMap.json
        const paperMap = JSON.parse(fs.readFileSync(path.join(MAPPING_DIR, 'PaperMap.json'), 'utf8'));

        console.log(`\n🔍 Checking Digital Suitability for mapped papers...\n`);
        console.log(`${'GELATO DESCRIPTION'.padEnd(45)} | ${'CODE'.padEnd(15)} | ${'STATUS'}`);
        console.log('-'.repeat(80));

        let failCount = 0;
        let passCount = 0;

        Object.keys(paperMap).forEach(desc => {
            // Check if this paper is one of the ones that SHOULD be digital based on your list
            const isTargetBrand = digitalKeywords.some(kw => desc.includes(kw));
            if (!isTargetBrand) return;

            const mapCode = paperMap[desc].tharsternCode;
            
            // Find in Tharstern Library (using partial match logic like server.js)
            const tharsternPaper = libraryPapers.find(p => p.Code && p.Code.includes(mapCode));

            if (!tharsternPaper) {
                console.log(`${desc.substring(0, 45).padEnd(45)} | ${mapCode.padEnd(15)} | ❌ NOT FOUND IN MIS`);
                failCount++;
            } else {
                // Check suitability flag. Note: Tharstern property is usually 'SuitableDigital' or 'SuitableForDigital'
                // We check both common API property names.
                const isDigital = tharsternPaper.SuitableDigital || tharsternPaper.SuitableForDigital;

                if (isDigital) {
                    console.log(`${desc.substring(0, 45).padEnd(45)} | ${mapCode.padEnd(15)} | ✅ OK (Digital)`);
                    passCount++;
                } else {
                    console.log(`${desc.substring(0, 45).padEnd(45)} | ${mapCode.padEnd(15)} | ⚠️  NOT SET TO DIGITAL`);
                    failCount++;
                }
            }
        });

        console.log(`\n${'='.repeat(30)}`);
        console.log(`Check Complete:`);
        console.log(`✅ Ready for Digital: ${passCount}`);
        console.log(`❌ Needs Attention:   ${failCount}`);
        console.log(`${'='.repeat(30)}\n`);

    } catch (e) {
        console.error("Error:", e.message);
    }
}

checkSuitability();