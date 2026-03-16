const test = require("node:test");
const assert = require("node:assert/strict");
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

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mockAxiosForWebhookFlow(options = {}) {
  const {
    sequentialEstimates = false,
    estimateDelayMs = 0,
    failEstimateNoteOnce = false,
    teamsDelayMs = 0,
    failTeams = false
  } = options;
  const originalGet = axios.get;
  const originalPost = axios.post;
  let estimateCounter = 1000;
  let noteFailuresRemaining = failEstimateNoteOnce ? 1 : 0;
  const counts = { token: 0, estimate: 0, notes: 0, teams: 0 };
  const teamsMessages = [];

  axios.get = async (url) => {
    if (String(url).includes("/api/authentication/GenerateAPIToken")) {
      counts.token += 1;
      return { data: { Details: { Token: "TOKEN" } } };
    }
    throw new Error(`Unexpected axios.get URL: ${url}`);
  };

  axios.post = async (url, data) => {
    if (String(url).includes("/api/estrequest")) {
      counts.estimate += 1;
      if (estimateDelayMs > 0) {
        await waitMs(estimateDelayMs);
      }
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
      counts.notes += 1;
      if (noteFailuresRemaining > 0) {
        noteFailuresRemaining -= 1;
        const err = new Error("Simulated note creation failure");
        err.response = { status: 500, data: { message: "simulated note failure" } };
        throw err;
      }
      return { data: { Details: { Result: { Success: true } } } };
    }
    if (String(url).includes("powerautomate")) {
      counts.teams += 1;
      teamsMessages.push(typeof data?.text === "string" ? data.text : "");
      if (teamsDelayMs > 0) {
        await waitMs(teamsDelayMs);
      }
      if (failTeams) {
        const err = new Error("Simulated Teams delivery failure");
        err.response = { status: 500, data: { message: "simulated teams failure" } };
        throw err;
      }
      return { data: { ok: true } };
    }
    throw new Error(`Unexpected axios.post URL: ${url}`);
  };

  return {
    counts,
    teamsMessages,
    restore: () => {
      axios.get = originalGet;
      axios.post = originalPost;
    }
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

test("healthz returns 200 when app is running", async () => {
  await withEnv(
    {
      ENABLE_IDEMPOTENCY: "false"
    },
    async () => {
      const serverModule = loadServerFresh();
      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/healthz`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.status, "ok");
      } finally {
        await stopHttp(server);
      }
    }
  );
});

test("readyz returns 503 when reference data is not loaded", async () => {
  await withEnv(
    {
      ENABLE_IDEMPOTENCY: "false"
    },
    async () => {
      const serverModule = loadServerFresh();
      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/readyz`);
        assert.equal(response.status, 503);
        const body = await response.json();
        assert.equal(body.status, "not_ready");
        assert.equal(body.reason, "reference_data_not_loaded");
      } finally {
        await stopHttp(server);
      }
    }
  );
});

test("readyz returns 200 when readiness prerequisites are met", async () => {
  await withEnv(
    {
      ENABLE_IDEMPOTENCY: "false"
    },
    async () => {
      const serverModule = loadServerFresh();
      serverModule.setReferenceDataForTests(createReferenceData());

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/readyz`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.status, "ready");
      } finally {
        await stopHttp(server);
      }
    }
  );
});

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
      const mocked = mockAxiosForWebhookFlow();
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
        assert.equal(body.estimateId, 1001);
        assert.equal(body.estimateRef, "EST-1001");
        assert.equal(body.jobId, null);
        assert.equal(body.jobNo, null);
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("success workflow remains 200 when Teams success notify is slow and fails", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "true",
      TEAMS_NOTIFY_ON_SUCCESS: "true",
      TEAMS_WEBHOOK_URL: "https://example.powerautomate.local/flow",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const teamsDelayMs = 600;
      const mocked = mockAxiosForWebhookFlow({ teamsDelayMs, failTeams: true });
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const startedAt = Date.now();
        const response = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createValidPayload())
        });
        const durationMs = Date.now() - startedAt;

        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.estimateId, 1001);
        assert.equal(body.estimateRef, "EST-1001");
        assert.ok(
          durationMs < 450,
          `Expected success response to remain off Teams critical path, got ${durationMs}ms`
        );
        assert.equal(mocked.counts.teams, 1);

        await waitMs(teamsDelayMs + 50);
      } finally {
        await stopHttp(server);
        mocked.restore();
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
      const mocked = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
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
        mocked.restore();
      }
    }
  );
});

test("unmapped part SKU fails validation and no estimate is created", async () => {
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
      const mocked = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();
      payload.estimate[0].products[0].parts[0].productSku = "part-unmapped";

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        assert.equal(response.status, 400);
        const text = await response.text();
        assert.match(text, /PART_MAPPING_MISSING/);
        assert.match(text, /part-unmapped/);
        assert.equal(mocked.counts.token, 0);
        assert.equal(mocked.counts.estimate, 0);
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("missing customer account identifier fails validation and no estimate is created", async () => {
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
      const mocked = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();
      payload.customer = { accountIdentifier: "   " };

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        assert.equal(response.status, 400);
        const text = await response.text();
        assert.match(text, /customer\.accountIdentifier is required/);
        assert.equal(mocked.counts.token, 0);
        assert.equal(mocked.counts.estimate, 0);
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("failure response preserves original error when Teams failure notify also fails", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "false",
      ENABLE_TEAMS_ALERTS: "true",
      TEAMS_NOTIFY_ON_SUCCESS: "false",
      TEAMS_WEBHOOK_URL: "https://example.powerautomate.local/flow",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const mocked = mockAxiosForWebhookFlow({ failTeams: true });
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();
      payload.customer = { accountIdentifier: "   " };

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const response = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        assert.equal(response.status, 400);
        const text = await response.text();
        assert.match(text, /customer\.accountIdentifier is required/);
        assert.equal(mocked.counts.token, 0);
        assert.equal(mocked.counts.estimate, 0);
        assert.equal(mocked.counts.teams, 1);
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("missing customer account identifier is retryable after corrected resend with same idempotency key", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "true",
      TEAMS_NOTIFY_ON_SUCCESS: "false",
      TEAMS_WEBHOOK_URL: "https://example.powerautomate.local/flow",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const mocked = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const firstPayload = createValidPayload();
      firstPayload.customer = { accountIdentifier: "  " };

      const secondPayload = createValidPayload();
      secondPayload.customer = { accountIdentifier: "CUST01" };

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const first = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(firstPayload)
        });
        assert.equal(first.status, 400);

        const second = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(secondPayload)
        });
        assert.equal(second.status, 200);
        const secondBody = await second.json();
        assert.equal(secondBody.estimateId, 1001);
        assert.equal(secondBody.duplicate, undefined);

        assert.equal(mocked.counts.token, 1);
        assert.equal(mocked.counts.estimate, 1);
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("unmapped part mapping failure is retryable after corrected resend with same idempotency key", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "true",
      TEAMS_NOTIFY_ON_SUCCESS: "false",
      TEAMS_WEBHOOK_URL: "https://example.powerautomate.local/flow",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const mocked = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const firstPayload = createValidPayload();
      firstPayload.estimate[0].products[0].parts[0].productSku = "part-unmapped";

      const secondPayload = createValidPayload();
      secondPayload.estimate[0].products[0].parts[0].productSku = "part-test";

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const first = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(firstPayload)
        });
        assert.equal(first.status, 400);

        const second = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(secondPayload)
        });
        assert.equal(second.status, 200);
        const secondBody = await second.json();
        assert.equal(secondBody.estimateId, 1001);
        assert.equal(secondBody.duplicate, undefined);

        assert.equal(mocked.counts.token, 1);
        assert.equal(mocked.counts.estimate, 1);
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("invalid webhook auth remains non-retryable and replays failure for same idempotency key", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "true",
      WEBHOOK_AUTH_TOKEN: "correct-token",
      WEBHOOK_HMAC_SECRET: "",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "true",
      TEAMS_NOTIFY_ON_SUCCESS: "false",
      TEAMS_WEBHOOK_URL: "https://example.powerautomate.local/flow",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const mocked = mockAxiosForWebhookFlow();
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();

      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const first = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-token": "wrong-token"
          },
          body: JSON.stringify(payload)
        });
        assert.equal(first.status, 401);
        const firstBody = await first.json();
        assert.equal(firstBody.error, "Unauthorized webhook request");
        assert.equal(firstBody.duplicate, undefined);

        const second = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-webhook-token": "wrong-token"
          },
          body: JSON.stringify(payload)
        });
        assert.equal(second.status, 401);
        const secondBody = await second.json();
        assert.equal(secondBody.error, "Unauthorized webhook request");
        assert.equal(secondBody.duplicate, true);
        assert.equal(secondBody.retryable, false);
        assert.equal(typeof secondBody.idempotencyKey, "string");
        await waitMs(20);
        assert.equal(mocked.counts.teams, 1);
        assert.ok(
          mocked.teamsMessages.some((msg) =>
            msg.includes("Middleware IDEMPOTENCY REPLAY - duplicate request already failed terminally")
          )
        );
        assert.ok(
          mocked.teamsMessages.some((msg) => msg.includes(`IdempotencyKey: ${secondBody.idempotencyKey}`))
        );

        assert.equal(mocked.counts.token, 0);
        assert.equal(mocked.counts.estimate, 0);
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("idempotency returns duplicate marker on replayed payload", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "true",
      TEAMS_NOTIFY_ON_SUCCESS: "false",
      TEAMS_WEBHOOK_URL: "https://example.powerautomate.local/flow",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const mocked = mockAxiosForWebhookFlow();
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
        await waitMs(20);
        assert.equal(mocked.counts.teams, 1);
        assert.ok(
          mocked.teamsMessages.some((msg) =>
            msg.includes("Middleware IDEMPOTENCY REPLAY - duplicate request already succeeded")
          )
        );
        assert.ok(
          mocked.teamsMessages.some((msg) => msg.includes(`IdempotencyKey: ${secondBody.idempotencyKey}`))
        );
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("duplicate while original is in progress returns retriable non-success", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "true",
      TEAMS_NOTIFY_ON_SUCCESS: "false",
      TEAMS_WEBHOOK_URL: "https://example.powerautomate.local/flow",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const mocked = mockAxiosForWebhookFlow({ estimateDelayMs: 150 });
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();
      const { server, baseUrl } = await startHttp(serverModule.app);
      try {
        const firstRequest = fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        await waitMs(25);

        const duplicate = await fetch(`${baseUrl}/gelato-webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        assert.equal(duplicate.status, 409);
        assert.equal(duplicate.headers.get("retry-after"), "5");
        const duplicateBody = await duplicate.json();
        assert.equal(duplicateBody.code, "IDEMPOTENCY_IN_PROGRESS");
        assert.equal(duplicateBody.retryable, true);
        await waitMs(20);
        assert.equal(mocked.counts.teams, 1);
        assert.ok(
          mocked.teamsMessages.some((msg) =>
            msg.includes("Middleware IDEMPOTENCY BLOCKED - request already in progress")
          )
        );
        assert.ok(
          mocked.teamsMessages.some((msg) => msg.includes("RetryAfterSeconds: 5"))
        );

        const firstResponse = await firstRequest;
        assert.equal(firstResponse.status, 200);
        const firstBody = await firstResponse.json();
        assert.equal(typeof firstBody.estimateId, "number");
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("partial failure resumes from durable checkpoint without duplicate estimate creation", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "true",
      TEAMS_NOTIFY_ON_SUCCESS: "false",
      TEAMS_WEBHOOK_URL: "https://example.powerautomate.local/flow",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const mocked = mockAxiosForWebhookFlow({ failEstimateNoteOnce: true });
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload();
      payload.metadata = [
        { key: "artwork-information", value: "file.pdf" }
      ];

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
        assert.equal(body.estimateId, 1001);
        assert.equal(body.estimateRef, "EST-1001");
        assert.equal(mocked.counts.estimate, 1);
        assert.equal(mocked.counts.notes, 2);
      } finally {
        await stopHttp(server);
        mocked.restore();
      }
    }
  );
});

test("concurrent different webhooks all succeed", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "true",
      TEAMS_NOTIFY_ON_SUCCESS: "false",
      TEAMS_WEBHOOK_URL: "https://example.powerautomate.local/flow",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "false",
      ENABLE_HORIZON: "false",
      THARSTERN_BASEURL: "http://tharstern.local"
    },
    async () => {
      const mocked = mockAxiosForWebhookFlow({ sequentialEstimates: true });
      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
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
        mocked.restore();
      }
    }
  );
});

