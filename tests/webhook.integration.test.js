const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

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
  return require("../server");
}

function createValidPayload() {
  return {
    estimateNumber: "EST-TEST-1",
    jobName: "Integration test job",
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

function mockAxiosForWebhookFlow(options = {}) {
  const { sequentialEstimates = false } = options;
  const originalGet = axios.get;
  const originalPost = axios.post;
  let estimateCounter = 1000;

  axios.get = async (url) => {
    if (String(url).includes("/api/authentication/GenerateAPIToken")) {
      return { data: { Details: { Token: "TOKEN" } } };
    }
    throw new Error(`Unexpected axios.get URL: ${url}`);
  };

  axios.post = async (url) => {
    if (String(url).includes("/api/estrequest")) {
      if (sequentialEstimates) {
        estimateCounter += 1;
        const estimateId = estimateCounter;
        return {
          data: {
            Details: {
              Estimate: {
                ID: estimateId,
                EstimateRef: `EST-${estimateId}`
              }
            }
          }
        };
      }
      return {
        data: {
          Details: {
            Estimate: {
              ID: 1001,
              EstimateRef: "EST-1001"
            }
          }
        }
      };
    }
    if (String(url).includes("/api/notes")) {
      return { data: { Details: { Result: { Success: true } } } };
    }
    if (String(url).includes("powerautomate")) {
      return { data: { ok: true } };
    }
    throw new Error(`Unexpected axios.post URL: ${url}`);
  };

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

test("webhook returns estimate response on happy path", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "false",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const restoreAxios = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      serverModule.resetIdempotencyStateForTests();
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
        assert.equal(body.estimateId, 1001);
        assert.equal(body.estimateRef, "EST-1001");
        assert.equal(body.jobId, null);
        assert.equal(body.jobNo, null);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("webhook auth token blocks unauthorized requests", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "true",
      WEBHOOK_AUTH_TOKEN: "abc123",
      WEBHOOK_HMAC_SECRET: "",
      ENABLE_IDEMPOTENCY: "false",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const restoreAxios = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const unauthorized = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createValidPayload())
        });
        assert.equal(unauthorized.status, 401);

        const authorized = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-token": "abc123"
          },
          body: JSON.stringify(createValidPayload())
        });
        assert.equal(authorized.status, 200);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("idempotency returns duplicate marker on replayed payload", async () => {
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
      const restoreAxios = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      serverModule.resetIdempotencyStateForTests();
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
        assert.equal(firstBody.duplicate, undefined);

        const second = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        assert.equal(second.status, 200);
        const secondBody = await second.json();
        assert.equal(secondBody.duplicate, true);
        assert.equal(typeof secondBody.idempotencyKey, "string");
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("concurrent identical webhooks trigger idempotency protection", async () => {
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
      const restoreAxios = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();
      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const responses = await Promise.all(
          Array.from({ length: 4 }, () =>
            fetch(`${baseUrl}/gelato-webhook`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload)
            })
          )
        );

        for (const response of responses) {
          assert.equal(response.status, 200);
        }

        const bodies = await Promise.all(responses.map((response) => response.json()));

        const realResults = bodies.filter(
          (body) => body.duplicate !== true && body.status !== "duplicate_in_progress"
        );
        const duplicateHandled = bodies.filter(
          (body) => body.duplicate === true || body.status === "duplicate_in_progress"
        );

        assert.equal(realResults.length, 1);
        assert.equal(duplicateHandled.length, 3);
        assert.equal(typeof realResults[0].estimateId, "number");
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});

test("concurrent different webhooks all succeed", async () => {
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
      const restoreAxios = mockAxiosForWebhookFlow({ sequentialEstimates: true });
      const serverModule = loadServerFresh();
      serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const payloads = Array.from({ length: 4 }, (_unused, index) => {
          const payload = createValidPayload();
          payload.estimateNumber = `EST-CONCURRENT-${index + 1}`;
          payload.jobName = `Concurrent integration test ${index + 1}`;
          return payload;
        });

        const responses = await Promise.all(
          payloads.map((payload) =>
            fetch(`${baseUrl}/gelato-webhook`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload)
            })
          )
        );

        for (const response of responses) {
          assert.equal(response.status, 200);
        }

        const bodies = await Promise.all(responses.map((response) => response.json()));
        const estimateIds = new Set();

        for (const body of bodies) {
          assert.equal(body.duplicate, undefined);
          assert.equal(body.jobId, null);
          assert.equal(body.jobNo, null);
          assert.equal(typeof body.estimateId, "number");
          assert.match(body.estimateRef, /^EST-\d+$/);
          estimateIds.add(body.estimateId);
        }

        assert.equal(estimateIds.size, payloads.length);
      } finally {
        await stopHttp(server);
        restoreAxios();
      }
    }
  );
});
