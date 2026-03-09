const axios = require("axios");

// ==============================
// 🔧 CONFIG – FILL THESE IN
// ==============================
const THARSTERN_BASE_URL = "http://10.1.70.2/TharsternAPI"; // no trailing slash
const EMAIL = "agaulton@tbsg.co.uk";
const PASSWORD = "Pa55word!";
const APPLICATION_ID = "api_gelato";
// ==============================

async function getApiToken() {
    const url = `${THARSTERN_BASE_URL}/api/authentication/GenerateAPIToken`;

    const res = await axios.get(url, {
        params: {
            email: EMAIL,
            password: PASSWORD,
            applicationId: APPLICATION_ID
        }
    });

    const token = res.data?.Details?.Token;
    if (!token) {
        throw new Error("Token not found in GenerateAPIToken response");
    }

    // Tharstern requires Basic <base64(token)>
    return "Basic " + Buffer.from(token).toString("base64");
}

async function fetchEstimateByRef(estimateRef) {
    const authHeader = await getApiToken();

    const url = `${THARSTERN_BASE_URL}/api/estimates`;

    const res = await axios.get(url, {
        headers: {
            Authorization: authHeader,
            "Content-Type": "application/json"
        },
        params: {
            estimateRef: estimateRef,
            includeAdditionalFinancialInformation: false
        }
    });

    return res.data;
}

// ==============================
// ▶ RUN
// ==============================
(async () => {
    const estimateRef = process.argv[2] || "65375";

    try {
        console.log(`🔍 Fetching estimate ref ${estimateRef}...`);
        const data = await fetchEstimateByRef(estimateRef);

        console.log(JSON.stringify(data, null, 2));
    } catch (err) {
        if (err.response) {
            console.error("❌ HTTP", err.response.status);
            console.error(JSON.stringify(err.response.data, null, 2));
        } else {
            console.error("❌", err.message);
        }
    }
})();