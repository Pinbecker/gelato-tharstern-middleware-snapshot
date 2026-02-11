const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '../Reference_Data');
const MAPPING_DIR = path.join(__dirname, '../Mappings');

function audit() {
    try {
        // 1. Load Papers.json (handling potential UTF-16LE)
        const buffer = fs.readFileSync(path.join(DATA_DIR, 'Papers.json'));
        let content = (buffer[0] === 0xFF && buffer[1] === 0xFE) ? buffer.toString('utf16le') : buffer.toString('utf8');
        if (content.charCodeAt(0) === 0xFEFF) content = content.slice(1);
        const papersJson = JSON.parse(content);
        const libraryPapers = (papersJson.Details && papersJson.Details.Items) ? papersJson.Details.Items : papersJson;

        // 2. Load your new PaperMap.json
        const paperMap = JSON.parse(fs.readFileSync(path.join(MAPPING_DIR, 'PaperMap.json'), 'utf8'));

        console.log(`Auditing ${Object.keys(paperMap).length} mapped papers against ${libraryPapers.length} library items...\n`);

        let missingCount = 0;
        const missing = [];

        Object.keys(paperMap).forEach(gelatoDesc => {
            const mapCode = paperMap[gelatoDesc].tharsternCode;
            
            // The Logic: Does mapCode exist INSIDE any code in the library?
            const match = libraryPapers.find(p => p.Code && p.Code.includes(mapCode));

            if (match) {
                // console.log(`✅ MATCH: "${mapCode}" found in "${match.Code}"`);
            } else {
                missingCount++;
                missing.push({ gelatoDesc, mapCode });
                console.log(`❌ MISSING: "${mapCode}" (from ${gelatoDesc})`);
            }
        });

        console.log(`\nAudit Complete:`);
        console.log(`- Total Mapped: ${Object.keys(paperMap).length}`);
        console.log(`- Total Missing in Papers.json: ${missingCount}`);

    } catch (e) {
        console.error("Audit Error:", e.message);
    }
}

audit();