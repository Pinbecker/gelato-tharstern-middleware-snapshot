const fs = require('fs');
const path = require('path');

const CSV_FILE = path.join(__dirname, '../Reference_Data/PaperCSVs/Gelato_Tharstern_Paper.csv');
const JSON_OUTPUT = path.join(__dirname, '../Mappings/PaperMap.json');

function convert() {
    console.log(`Reading ${CSV_FILE}...`);
    
    try {
        const rawContent = fs.readFileSync(CSV_FILE, 'utf8');
        // Handle Byte Order Mark (BOM)
        const content = rawContent.replace(/^\uFEFF/, '');
        
        const lines = content.split(/\r?\n/);
        const mapping = {};

        for (let i = 1; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;

            // Split by comma
            const cols = line.split(',');

            if (cols.length >= 5) {
                const gelatoDesc = cols[0].trim();
                const supplier = cols[1].trim();
                const tharsternCode2 = cols[4].trim();

                if (gelatoDesc) {
                    // Structure the JSON with all requested fields
                    mapping[gelatoDesc] = {
                        "tharsternCode": tharsternCode2,
                        "supplier": supplier
                    };
                }
            }
        }

        if (!fs.existsSync(path.dirname(JSON_OUTPUT))) {
            fs.mkdirSync(path.dirname(JSON_OUTPUT));
        }

        fs.writeFileSync(JSON_OUTPUT, JSON.stringify(mapping, null, 4));
        console.log(`✅ Created structured JSON at ${JSON_OUTPUT}`);
        console.log(`   Sample Entry: "${Object.keys(mapping)[0]}": ${JSON.stringify(mapping[Object.keys(mapping)[0]])}`);

    } catch (err) {
        console.error("❌ Conversion Error:", err.message);
    }
}

convert();