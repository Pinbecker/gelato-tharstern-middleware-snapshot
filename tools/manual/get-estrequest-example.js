// scripts/get-estrequest-example.js
//
// Usage:
//   node scripts/get-estrequest-example.js 59
//   node scripts/get-estrequest-example.js 59 --out Reference_Data/estrequest-example-59.json
//
// Requires .env values (same as your other scripts):
//   THARSTERN_BASEURL
//   THARSTERN_EMAIL
//   THARSTERN_PASSWORD
//   THARSTERN_APPID

const fs = require("fs");
const path = require("path");
const axios = require("axios");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const BASE_URL = process.env.THARSTERN_BASEURL;

function getArg(name) {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return null;
  return process.argv[idx + 1] || null;
}

async function getTharsternToken() {
  if (!BASE_URL) throw new Error("Missing THARSTERN_BASEURL in .env");
  const email = process.env.THARSTERN_EMAIL;
  const password = process.env.THARSTERN_PASSWORD;
  const applicationId = process.env.THARSTERN_APPID;

  if (!email || !password || !applicationId) {
    throw new Error(
      "Missing THARSTERN_EMAIL / THARSTERN_PASSWORD / THARSTERN_APPID in .env"
    );
  }

  const res = await axios.get(`${BASE_URL}/api/authentication/GenerateAPIToken`, {
    params: { email, password, applicationId }
  });

  const token = res.data?.Details?.Token;
  if (!token) {
    throw new Error("Auth response did not include Details.Token");
  }

  // Matches your existing approach: Tharstern returns a token string, you base64 it for Basic auth.
  return `Basic ${Buffer.from(token).toString("base64")}`;
}

async function main() {
  const productTypeIdRaw = process.argv[2];
  if (!productTypeIdRaw) {
    console.error("❌ Missing productTypeId.\n   Example: node scripts/get-estrequest-example.js 59");
    process.exit(1);
  }

  const productTypeId = Number(productTypeIdRaw);
  if (!Number.isInteger(productTypeId) || productTypeId <= 0) {
    console.error(`❌ Invalid productTypeId: "${productTypeIdRaw}" (must be a positive integer)`);
    process.exit(1);
  }

  const outPathArg = getArg("--out");
  const authHeader = await getTharsternToken();

  const url = `${BASE_URL}/api/estrequest/${productTypeId}/example`;

  console.log(`🔎 Fetching EstRequest example for ProductTypeID=${productTypeId}`);
  console.log(`➡️  GET ${url}`);

  try {
    const res = await axios.get(url, {
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json"
      }
    });

    const body = res.data;

    // Print a helpful summary first
    const problems = body?.Details?.Result?.Problems || body?.Details?.Problems || null;
    if (problems && Array.isArray(problems) && problems.length) {
      console.warn("⚠️  API returned problems:\n", problems.join("\n"));
    }

    // Dump full JSON (pretty)
    const pretty = JSON.stringify(body, null, 2);

    if (outPathArg) {
      const outPath = path.isAbsolute(outPathArg)
        ? outPathArg
        : path.join(process.cwd(), outPathArg);

      const dir = path.dirname(outPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      fs.writeFileSync(outPath, pretty, "utf8");
      console.log(`✅ Saved output to: ${outPath}`);
    } else {
      console.log(pretty);
    }
  } catch (err) {
    console.error("❌ Request failed.");

    if (err.response) {
      console.error(`HTTP ${err.response.status}`);
      try {
        console.error(JSON.stringify(err.response.data, null, 2));
      } catch {
        console.error(String(err.response.data));
      }
    } else {
      console.error(err.message);
    }

    process.exit(1);
  }
}

main().catch((e) => {
  console.error("❌ Fatal:", e.message);
  process.exit(1);
});