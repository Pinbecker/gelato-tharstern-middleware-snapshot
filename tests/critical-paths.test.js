const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const axios = require("axios");

process.env.IDEMPOTENCY_STORE = "memory";
function withEnv(values, fn) {
  const keys = Object.keys(values);
  const backup = {};
  for (const key of keys) {
    backup[key] = process.env[key];
    process.env[key] = values[key];
  }

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of keys) {
        if (backup[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = backup[key];
        }
      }
    });
}

function loadServerFresh() {
  delete require.cache[require.resolve("../server")];
  delete require.cache[require.resolve("../app")];
  delete require.cache[require.resolve("../src/clients/email-client")];
  return require("../server");
}

function createValidPayload() {
  return {
    estimateNumber: "EST-CRITICAL-1",
    jobName: "Critical path test job",
    customer: { accountIdentifier: "CUST01" },
    metadata: [],
    estimate: [
      {
        quantity: "10",
        pricing: { totalPrice: "12.50" },
        products: [
          {
            productSku: "sku-test",
            attributes: [{ key: "finishedSize", value: "A4" }],
            parts: [
              {
                productSku: "part-test",
                attributes: [
                  { key: "bleed", value: "3" },
                  { key: "pageCount", value: "2" },
                  { key: "color", value: "4/4" }
                ],
                productionSteps: [
                  {
                    machineType: "substrate",
                    attributes: [{ key: "substrateName", value: "My Stock" }]
                  },
                  {
                    machineType: "print",
                    machineName: "Press-X"
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  };
}

function createReferenceData() {
  return {
    libraryPapers: [{ Code: "PAPER01_MAIN" }],
    productMap: {
      "sku-test": {
        ProductTypeID: 39,
        Parts: {
          "part-test": 55
        }
      }
    },
    pressMap: {},
    paperMap: {
      "My Stock": {
        tharsternCode: "PAPER01"
      }
    },
    sizeMap: {
      A4: "A4"
    }
  };
}

function mockAxios(handlers) {
  const originalGet = axios.get;
  const originalPost = axios.post;

  axios.get = async (...args) => handlers.get(...args);
  axios.post = async (...args) => handlers.post(...args);

  return () => {
    axios.get = originalGet;
    axios.post = originalPost;
  };
}

async function startHttp(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`
      });
    });
  });
}

async function stopHttp(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function assertServerScriptStarts() {
  const serverPath = path.join(__dirname, "..", "server.js");

  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath], {
      cwd: path.join(__dirname, ".."),
      env: {
        ...process.env,
        PORT: "0",
        ENABLE_WEBHOOK_AUTH: "false",
        LOG_LEVEL: "error"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    let errorOutput = "";
    let started = false;

    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`server.js did not start in time. output=${output} stderr=${errorOutput}`));
    }, 10000);

    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("Middleware running on")) {
        started = true;
        child.kill();
      }
    });

    child.stderr.on("data", (chunk) => {
      errorOutput += chunk.toString();
    });

    child.on("exit", (code, signal) => {
      clearTimeout(timeout);
      if (!started) {
        reject(new Error(`server.js exited before startup. code=${code} signal=${signal} output=${output} stderr=${errorOutput}`));
        return;
      }
      resolve();
    });
  });
}

test("job-enabled flow creates and updates job exactly once", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "false",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "true",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const counts = {
        token: 0,
        estimate: 0,
        jobCreate: 0,
        jobUpdate: 0
      };

      const restoreAxios = mockAxios({
        get: async (url) => {
          if (String(url).includes("/api/authentication/GenerateAPIToken")) {
            counts.token += 1;
            return { data: { Details: { Token: "TOKEN" } } };
          }
          throw new Error(`Unexpected axios.get URL: ${url}`);
        },
        post: async (url) => {
          if (String(url).includes("/api/estrequest")) {
            counts.estimate += 1;
            return { data: { Details: { Estimate: { ID: 1001, EstimateRef: "EST-1001" } } } };
          }
          if (String(url).includes("/api/job/createfromestimate")) {
            counts.jobCreate += 1;
            return { data: { Details: { Job: { ID: 2001, JobNo: "JOB-2001" } } } };
          }
          if (String(url).includes("/api/job/update")) {
            counts.jobUpdate += 1;
            return { data: { Details: { Result: { Success: true } } } };
          }
          throw new Error(`Unexpected axios.post URL: ${url}`);
        }
      });

      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createValidPayload())
        });

        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.jobId, 2001);
        assert.equal(body.jobNo, "JOB-2001");

        assert.equal(counts.jobCreate, 1);
        assert.equal(counts.jobUpdate, 1);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("job create timeout reconciles created job and continues downstream", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "false",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_PRODUCTION_ALERT_EMAILS: "false",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "true",
      ENABLE_HORIZON: "true",
      THARSTERN_BASEURL: "http://tharstern.local",
      HORIZON_BASEURL: "http://horizon.local",
      HORIZON_USER: "user",
      HORIZON_PASS: "pass",
      HORIZON_DUMMY_PRODUCT: "GELATO_DEFAULT_PRODUCT",
      HORIZON_COUNTRY_CODE: "GB",
      THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS: "3",
      THARSTERN_JOB_RECONCILE_BACKOFF_MS: "1"
    },
    async () => {
      const counts = {
        jobCreate: 0,
        jobUpdateInitial: 0,
        jobUpdateWriteback: 0,
        horizonPostOrder: 0,
        horizonOrderLookups: 0,
        reconcileAttempts: 0
      };

      const timeoutError = new Error("Simulated timeout");
      timeoutError.code = "ECONNABORTED";

      const restoreAxios = mockAxios({
        get: async (url) => {
          const s = String(url);
          if (s.includes("/api/authentication/GenerateAPIToken")) {
            return { data: { Details: { Token: "TOKEN" } } };
          }
          if (s.includes("/api/jobs")) {
            counts.reconcileAttempts += 1;
            return {
              data: {
                Details: {
                  Items: counts.reconcileAttempts >= 1
                    ? [{ ID: 2001, JobNo: "JOB-RECOVERED" }]
                    : []
                }
              }
            };
          }
          if (s.includes("/api/Trader/GetTraderByCode/")) {
            return {
              data: {
                ID: 501,
                Code: "CUST01",
                Name: "Customer A",
                Address1: "1 Test Road",
                Address2: "",
                Address3: "",
                Town: "TestTown",
                County: "TestCounty",
                PostCode: "TE1 1ST"
              }
            };
          }
          if (s.includes("/api/v2/CustomerAddresses")) {
            return {
              data: {
                responseData: [
                  {
                    id: 901,
                    mainAddress: true,
                    name: "Customer A",
                    addressLine1: "1 Test Road",
                    addressLine2: "",
                    addressLine3: "",
                    town: "TestTown",
                    county: "TestCounty",
                    postcode: "TE1 1ST"
                  }
                ]
              }
            };
          }
          if (s.includes("/api/v2/Orders")) {
            counts.horizonOrderLookups += 1;
            if (counts.horizonOrderLookups === 1) {
              return { data: { responseData: [] } };
            }
            return {
              data: {
                responseData: [
                  {
                    id: 7001,
                    reference: "SORD-RECOVERED"
                  }
                ]
              }
            };
          }
          throw new Error(`Unexpected axios.get URL: ${url}`);
        },
        post: async (url, body) => {
          const s = String(url);
          if (s.includes("/api/estrequest")) {
            return { data: { Details: { Estimate: { ID: 1001, EstimateRef: "EST-1001" } } } };
          }
          if (s.includes("/api/job/createfromestimate")) {
            counts.jobCreate += 1;
            throw timeoutError;
          }
          if (s.includes("/api/job/update")) {
            if (body && Object.prototype.hasOwnProperty.call(body, "CustomerRef1")) {
              counts.jobUpdateWriteback += 1;
              assert.equal(body.CustomerRef1, "SORD-RECOVERED");
            } else {
              counts.jobUpdateInitial += 1;
            }
            return { data: { Details: { Result: { Success: true } } } };
          }
          if (s.includes("/api/OPXMLOrder/PostOPXMLOrder")) {
            counts.horizonPostOrder += 1;
            return { status: 204, data: "" };
          }
          throw new Error(`Unexpected axios.post URL: ${url}`);
        }
      });

      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createValidPayload())
        });

        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.jobId, 2001);
        assert.equal(body.jobNo, "JOB-RECOVERED");
        assert.equal(body.horizonResult.status, "created");
        assert.equal(body.horizonResult.sordRef, "SORD-RECOVERED");

        assert.equal(counts.jobCreate, 1);
        assert.equal(counts.reconcileAttempts >= 1, true);
        assert.equal(counts.jobUpdateInitial, 1);
        assert.equal(counts.jobUpdateWriteback, 1);
        assert.equal(counts.horizonPostOrder, 1);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("job create timeout fails when reconciliation finds no job", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "false",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "true",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS: "2",
      THARSTERN_JOB_RECONCILE_BACKOFF_MS: "1"
    },
    async () => {
      const counts = {
        jobCreate: 0,
        jobUpdateInitial: 0,
        reconcileAttempts: 0
      };

      const timeoutError = new Error("Simulated timeout");
      timeoutError.code = "ECONNABORTED";

      const restoreAxios = mockAxios({
        get: async (url) => {
          if (String(url).includes("/api/authentication/GenerateAPIToken")) {
            return { data: { Details: { Token: "TOKEN" } } };
          }
          if (String(url).includes("/api/jobs")) {
            counts.reconcileAttempts += 1;
            return { data: { Details: { Items: [] } } };
          }
          throw new Error(`Unexpected axios.get URL: ${url}`);
        },
        post: async (url) => {
          if (String(url).includes("/api/estrequest")) {
            return { data: { Details: { Estimate: { ID: 1001, EstimateRef: "EST-1001" } } } };
          }
          if (String(url).includes("/api/job/createfromestimate")) {
            counts.jobCreate += 1;
            throw timeoutError;
          }
          if (String(url).includes("/api/job/update")) {
            counts.jobUpdateInitial += 1;
            return { data: { Details: { Result: { Success: true } } } };
          }
          throw new Error(`Unexpected axios.post URL: ${url}`);
        }
      });

      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createValidPayload())
        });

        assert.equal(response.status, 500);
        const text = await response.text();
        assert.match(text, /Tharstern job creation/);
        assert.equal(counts.jobCreate, 1);
        assert.equal(counts.jobUpdateInitial, 0);
        assert.equal(counts.reconcileAttempts, 2);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("horizon-enabled flow creates horizon order and writes back SORD", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "false",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_PRODUCTION_ALERT_EMAILS: "false",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "true",
      ENABLE_HORIZON: "true",
      THARSTERN_BASEURL: "http://tharstern.local",
      HORIZON_BASEURL: "http://horizon.local",
      HORIZON_USER: "user",
      HORIZON_PASS: "pass",
      HORIZON_DUMMY_PRODUCT: "GELATO_DEFAULT_PRODUCT",
      HORIZON_COUNTRY_CODE: "GB"
    },
    async () => {
      const counts = {
        horizonPostOrder: 0,
        jobUpdateInitial: 0,
        jobUpdateWriteback: 0,
        horizonOrderLookups: 0
      };

      const restoreAxios = mockAxios({
        get: async (url) => {
          const s = String(url);
          if (s.includes("/api/authentication/GenerateAPIToken")) {
            return { data: { Details: { Token: "TOKEN" } } };
          }
          if (s.includes("/api/Trader/GetTraderByCode/")) {
            return {
              data: {
                ID: 501,
                Code: "CUST01",
                Name: "Customer A",
                Address1: "1 Test Road",
                Address2: "",
                Address3: "",
                Town: "TestTown",
                County: "TestCounty",
                PostCode: "TE1 1ST"
              }
            };
          }
          if (s.includes("/api/v2/CustomerAddresses")) {
            return {
              data: {
                responseData: [
                  {
                    id: 901,
                    mainAddress: true,
                    name: "Customer A",
                    addressLine1: "1 Test Road",
                    addressLine2: "",
                    addressLine3: "",
                    town: "TestTown",
                    county: "TestCounty",
                    postcode: "TE1 1ST"
                  }
                ]
              }
            };
          }
          if (s.includes("/api/v2/Orders")) {
            counts.horizonOrderLookups += 1;
            if (counts.horizonOrderLookups === 1) {
              return { data: { responseData: [] } };
            }
            return {
              data: {
                responseData: [
                  {
                    id: 7001,
                    reference: "SORD-12345"
                  }
                ]
              }
            };
          }
          throw new Error(`Unexpected axios.get URL: ${url}`);
        },
        post: async (url, body) => {
          const s = String(url);
          if (s.includes("/api/estrequest")) {
            return { data: { Details: { Estimate: { ID: 1001, EstimateRef: "EST-1001" } } } };
          }
          if (s.includes("/api/job/createfromestimate")) {
            return { data: { Details: { Job: { ID: 2001, JobNo: "JOB-2001" } } } };
          }
          if (s.includes("/api/job/update")) {
            if (body && Object.prototype.hasOwnProperty.call(body, "CustomerRef1")) {
              counts.jobUpdateWriteback += 1;
              assert.equal(body.CustomerRef1, "SORD-12345");
            } else {
              counts.jobUpdateInitial += 1;
            }
            return { data: { Details: { Result: { Success: true } } } };
          }
          if (s.includes("/api/OPXMLOrder/PostOPXMLOrder")) {
            counts.horizonPostOrder += 1;
            return { status: 204, data: "" };
          }
          throw new Error(`Unexpected axios.post URL: ${url}`);
        }
      });

      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createValidPayload())
        });

        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.jobId, 2001);
        assert.equal(body.jobNo, "JOB-2001");
        assert.equal(body.horizonResult.enabled, true);
        assert.equal(body.horizonResult.status, "created");
        assert.equal(body.horizonResult.sordRef, "SORD-12345");

        assert.equal(counts.horizonPostOrder, 1);
        assert.equal(counts.horizonOrderLookups, 2);
        assert.equal(counts.jobUpdateInitial, 1);
        assert.equal(counts.jobUpdateWriteback, 1);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("horizon recovery pre-check avoids duplicate OPXML post after delayed lookup failure", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_PRODUCTION_ALERT_EMAILS: "false",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "true",
      ENABLE_HORIZON: "true",
      THARSTERN_BASEURL: "http://tharstern.local",
      HORIZON_BASEURL: "http://horizon.local",
      HORIZON_USER: "user",
      HORIZON_PASS: "pass",
      HORIZON_DUMMY_PRODUCT: "GELATO_DEFAULT_PRODUCT",
      HORIZON_COUNTRY_CODE: "GB",
      HORIZON_LOOKUP_MAX_ATTEMPTS: "2",
      HORIZON_LOOKUP_BACKOFF_MS: "1"
    },
    async () => {
      const counts = {
        token: 0,
        estimate: 0,
        jobCreate: 0,
        jobUpdateInitial: 0,
        jobUpdateWriteback: 0,
        horizonPostOrder: 0,
        horizonOrderLookups: 0
      };

      const restoreAxios = mockAxios({
        get: async (url) => {
          const s = String(url);
          if (s.includes("/api/authentication/GenerateAPIToken")) {
            counts.token += 1;
            return { data: { Details: { Token: "TOKEN" } } };
          }
          if (s.includes("/api/Trader/GetTraderByCode/")) {
            return {
              data: {
                ID: 501,
                Code: "CUST01",
                Name: "Customer A",
                Address1: "1 Test Road",
                Address2: "",
                Address3: "",
                Town: "TestTown",
                County: "TestCounty",
                PostCode: "TE1 1ST"
              }
            };
          }
          if (s.includes("/api/v2/CustomerAddresses")) {
            return {
              data: {
                responseData: [
                  {
                    id: 901,
                    mainAddress: true,
                    name: "Customer A",
                    addressLine1: "1 Test Road",
                    addressLine2: "",
                    addressLine3: "",
                    town: "TestTown",
                    county: "TestCounty",
                    postcode: "TE1 1ST"
                  }
                ]
              }
            };
          }
          if (s.includes("/api/v2/Orders")) {
            counts.horizonOrderLookups += 1;
            if (counts.horizonOrderLookups <= 3) {
              return { data: { responseData: [] } };
            }
            return {
              data: {
                responseData: [
                  {
                    id: 7001,
                    reference: "SORD-12345"
                  }
                ]
              }
            };
          }
          throw new Error(`Unexpected axios.get URL: ${url}`);
        },
        post: async (url, body) => {
          const s = String(url);
          if (s.includes("/api/estrequest")) {
            counts.estimate += 1;
            return { data: { Details: { Estimate: { ID: 1001, EstimateRef: "EST-1001" } } } };
          }
          if (s.includes("/api/job/createfromestimate")) {
            counts.jobCreate += 1;
            return { data: { Details: { Job: { ID: 2001, JobNo: "JOB-2001" } } } };
          }
          if (s.includes("/api/job/update")) {
            if (body && Object.prototype.hasOwnProperty.call(body, "CustomerRef1")) {
              counts.jobUpdateWriteback += 1;
              assert.equal(body.CustomerRef1, "SORD-12345");
            } else {
              counts.jobUpdateInitial += 1;
            }
            return { data: { Details: { Result: { Success: true } } } };
          }
          if (s.includes("/api/OPXMLOrder/PostOPXMLOrder")) {
            counts.horizonPostOrder += 1;
            return { status: 204, data: "" };
          }
          throw new Error(`Unexpected axios.post URL: ${url}`);
        }
      });

      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();
      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const first = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        assert.equal(first.status, 500);

        const second = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        assert.equal(second.status, 200);
        const body = await second.json();
        assert.equal(body.horizonResult.sordRef, "SORD-12345");

        assert.equal(counts.horizonPostOrder, 1);
        assert.equal(counts.horizonOrderLookups, 4);
        assert.equal(counts.estimate, 1);
        assert.equal(counts.jobCreate, 1);
        assert.equal(counts.jobUpdateInitial, 1);
        assert.equal(counts.jobUpdateWriteback, 1);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("real express pipeline validates HMAC using raw request bytes", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "true",
      WEBHOOK_AUTH_TOKEN: "",
      WEBHOOK_HMAC_SECRET: "hmac-secret",
      ENABLE_IDEMPOTENCY: "false",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const counts = { estimate: 0 };
      const restoreAxios = mockAxios({
        get: async (url) => {
          if (String(url).includes("/api/authentication/GenerateAPIToken")) {
            return { data: { Details: { Token: "TOKEN" } } };
          }
          throw new Error(`Unexpected axios.get URL: ${url}`);
        },
        post: async (url) => {
          if (String(url).includes("/api/estrequest")) {
            counts.estimate += 1;
            return { data: { Details: { Estimate: { ID: 1001, EstimateRef: "EST-1001" } } } };
          }
          throw new Error(`Unexpected axios.post URL: ${url}`);
        }
      });

      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();
      const rawBody = JSON.stringify(payload);
      const digest = crypto
        .createHmac("sha256", process.env.WEBHOOK_HMAC_SECRET)
        .update(Buffer.from(rawBody))
        .digest("hex");

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const valid = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-gelato-signature": `sha256=${digest}`
          },
          body: rawBody
        });
        assert.equal(valid.status, 200);

        const invalid = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-gelato-signature": "sha256=deadbeef"
          },
          body: rawBody
        });
        assert.equal(invalid.status, 401);
        assert.equal(counts.estimate, 1);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("wrapper parity keeps startup behavior intentional", async () => {
  const serverModule = require("../server");
  const appModule = require("../app");

  assert.equal(typeof serverModule.startServer, "function");
  assert.equal(typeof appModule.app, "function");
  assert.equal(typeof appModule.app.listen, "function");

  await assertServerScriptStarts();

  const srcServerPath = path.join(__dirname, "..", "src", "server.js");
  const result = spawnSync(process.execPath, [srcServerPath], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PORT: "0" },
    timeout: 5000,
    encoding: "utf8"
  });

  assert.equal(result.status, 0);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stdout || "", /Middleware running on/);
});

test("idempotency returns stored result without duplicate downstream API calls", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const counts = {
        token: 0,
        estimate: 0
      };

      const restoreAxios = mockAxios({
        get: async (url) => {
          if (String(url).includes("/api/authentication/GenerateAPIToken")) {
            counts.token += 1;
            return { data: { Details: { Token: "TOKEN" } } };
          }
          throw new Error(`Unexpected axios.get URL: ${url}`);
        },
        post: async (url) => {
          if (String(url).includes("/api/estrequest")) {
            counts.estimate += 1;
            return { data: { Details: { Estimate: { ID: 1001, EstimateRef: "EST-1001" } } } };
          }
          throw new Error(`Unexpected axios.post URL: ${url}`);
        }
      });

      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();
      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const first = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        assert.equal(first.status, 200);
        const firstBody = await first.json();

        const second = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        assert.equal(second.status, 200);
        const secondBody = await second.json();

        assert.equal(secondBody.duplicate, true);
        assert.equal(secondBody.estimateId, firstBody.estimateId);
        assert.equal(secondBody.estimateRef, firstBody.estimateRef);
        assert.equal(secondBody.idempotencyKey, "estimate:EST-CRITICAL-1:sku-test:10");

        assert.equal(counts.token, 1);
        assert.equal(counts.estimate, 1);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

