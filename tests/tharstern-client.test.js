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

function loadClientFresh() {
  delete require.cache[require.resolve("../src/clients/tharstern-client")];
  return require("../src/clients/tharstern-client");
}

test("getTharsternToken reuses one cached token and coalesces concurrent refreshes", async () => {
  await withEnv(
    {
      THARSTERN_EMAIL: "test@test.com",
      THARSTERN_PASSWORD: "secret",
      THARSTERN_APPID: "app-1"
    },
    async () => {
      const originalGet = axios.get;
      const originalPost = axios.post;
      let tokenRequests = 0;

      axios.get = async (url) => {
        if (String(url).includes("/api/authentication/GenerateAPIToken")) {
          tokenRequests += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            data: {
              Details: {
                Token: "TOKEN-1",
                TokenInfo: {
                  ExpiresDateTime: "2099-01-01T00:00:00Z"
                }
              }
            }
          };
        }
        throw new Error(`Unexpected axios.get URL: ${url}`);
      };

      axios.post = async () => {
        throw new Error("Unexpected axios.post call");
      };

      const client = loadClientFresh();
      client.resetTharsternTokenCache();

      try {
        const [first, second] = await Promise.all([
          client.getTharsternToken({ baseUrl: "http://tharstern.local", timeoutMs: 1000 }),
          client.getTharsternToken({ baseUrl: "http://tharstern.local", timeoutMs: 1000 })
        ]);
        const third = await client.getTharsternToken({ baseUrl: "http://tharstern.local", timeoutMs: 1000 });
        const meta = client.getTharsternTokenMetadata();

        assert.equal(first, second);
        assert.equal(second, third);
        assert.equal(tokenRequests, 1);
        assert.equal(meta.hasExpiry, true);
        assert.equal(meta.expiresAt, "2099-01-01T00:00:00.000Z");
      } finally {
        client.resetTharsternTokenCache();
        axios.get = originalGet;
        axios.post = originalPost;
      }
    }
  );
});

test("getTharsternToken rejects blank and placeholder tokens", async () => {
  await withEnv(
    {
      THARSTERN_EMAIL: "test@test.com",
      THARSTERN_PASSWORD: "secret",
      THARSTERN_APPID: "app-1"
    },
    async () => {
      const originalGet = axios.get;
      const originalPost = axios.post;

      axios.get = async (url) => {
        if (String(url).includes("/api/authentication/GenerateAPIToken")) {
          return {
            data: {
              Details: {
                Token: "00000000-0000-0000-0000-000000000000"
              }
            }
          };
        }
        throw new Error(`Unexpected axios.get URL: ${url}`);
      };

      axios.post = async () => {
        throw new Error("Unexpected axios.post call");
      };

      const client = loadClientFresh();
      client.resetTharsternTokenCache();

      try {
        await assert.rejects(
          () => client.getTharsternToken({ baseUrl: "http://tharstern.local", timeoutMs: 1000 }),
          /Invalid token returned from Tharstern/
        );
      } finally {
        client.resetTharsternTokenCache();
        axios.get = originalGet;
        axios.post = originalPost;
      }
    }
  );
});

test("createEstimateRequest clears cached auth and retries once on 401", async () => {
  await withEnv(
    {
      THARSTERN_EMAIL: "test@test.com",
      THARSTERN_PASSWORD: "secret",
      THARSTERN_APPID: "app-1"
    },
    async () => {
      const originalGet = axios.get;
      const originalPost = axios.post;
      let tokenRequests = 0;
      let postAttempts = 0;
      const refreshedAuthHeader = `Basic ${Buffer.from("TOKEN-REFRESH").toString("base64")}`;

      axios.get = async (url) => {
        if (String(url).includes("/api/authentication/GenerateAPIToken")) {
          tokenRequests += 1;
          return {
            data: {
              Details: {
                Token: "TOKEN-REFRESH",
                TokenInfo: {
                  ExpiresDateTime: "2099-01-01T00:00:00Z"
                }
              }
            }
          };
        }
        throw new Error(`Unexpected axios.get URL: ${url}`);
      };

      axios.post = async (url, payload, config) => {
        if (!String(url).includes("/api/estrequest")) {
          throw new Error(`Unexpected axios.post URL: ${url}`);
        }

        postAttempts += 1;

        if (postAttempts === 1) {
          assert.equal(config.headers.Authorization, "Basic c3RhbGU=");
          const err = new Error("Request failed with status code 401");
          err.response = { status: 401, data: { message: "unauthorized" } };
          throw err;
        }

        assert.equal(config.headers.Authorization, refreshedAuthHeader);
        return { data: { Details: { Estimate: { ID: 1001, EstimateRef: "EST-1001" } } } };
      };

      const client = loadClientFresh();
      client.resetTharsternTokenCache();

      try {
        const res = await client.createEstimateRequest({
          baseUrl: "http://tharstern.local",
          authHeader: "Basic c3RhbGU=",
          payload: { test: true },
          timeoutMs: 1000
        });

        assert.equal(res.data.Details.Estimate.ID, 1001);
        assert.equal(postAttempts, 2);
        assert.equal(tokenRequests, 1);
      } finally {
        client.resetTharsternTokenCache();
        axios.get = originalGet;
        axios.post = originalPost;
      }
    }
  );
});
