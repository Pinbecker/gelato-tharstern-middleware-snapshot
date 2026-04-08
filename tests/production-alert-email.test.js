const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const nodemailer = require("nodemailer");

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

function createValidPayload(estimateNumber = "EST-EMAIL-1") {
  return {
    estimateNumber,
    jobName: "Production email test job",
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

function mockNodemailer() {
  const originalCreateTransport = nodemailer.createTransport;
  const transports = [];

  nodemailer.createTransport = (options) => {
    const transport = {
      options,
      messages: []
    };
    transports.push(transport);

    return {
      async sendMail(message) {
        transport.messages.push(message);
        return {
          messageId: `mock-${transports.length}`,
          accepted: [message.to]
        };
      },
      close() {}
    };
  };

  return {
    transports,
    restore() {
      nodemailer.createTransport = originalCreateTransport;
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

test("new Horizon order sends production alert email with required identifiers", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "false",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_PRODUCTION_ALERT_EMAILS: "true",
      PRODUCTION_ALERT_EMAIL_TEST_BANNER: "true",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "true",
      ENABLE_HORIZON: "true",
      THARSTERN_BASEURL: "http://tharstern.local",
      HORIZON_BASEURL: "http://horizon.local",
      HORIZON_USER: "user",
      HORIZON_PASS: "pass",
      HORIZON_DUMMY_PRODUCT: "GELATO_DEFAULT_PRODUCT",
      HORIZON_COUNTRY_CODE: "GB",
      SMTP_HOST: "eu-smtp-outbound-1.mimecast.com",
      SMTP_PORT: "587",
      SMTP_USERNAME: "gelato-reports@tbsg.co.uk",
      SMTP_PASSWORD: "mimecast-pass",
      SMTP_FROM_ADDRESS: "gelato-reports@tbsg.co.uk",
      SMTP_TO_ADDRESS: "print@tbsg.co.uk",
      SMTP_TIMEOUT_MS: "10000"
    },
    async () => {
      const counts = {
        horizonPostOrder: 0,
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
        post: async (url) => {
          const s = String(url);
          if (s.includes("/api/estrequest")) {
            return { data: { Details: { Estimate: { ID: 1001, EstimateRef: "EST-1001" } } } };
          }
          if (s.includes("/api/job/createfromestimate")) {
            return { data: { Details: { Job: { ID: 2001, JobNo: "JOB-2001" } } } };
          }
          if (s.includes("/api/job/update")) {
            return { data: { Details: { Result: { Success: true } } } };
          }
          if (s.includes("/api/OPXMLOrder/PostOPXMLOrder")) {
            counts.horizonPostOrder += 1;
            return { status: 204, data: "" };
          }
          throw new Error(`Unexpected axios.post URL: ${url}`);
        }
      });
      const mailer = mockNodemailer();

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
        assert.equal(body.horizonResult.status, "created");
        assert.equal(body.horizonResult.sordRef, "SORD-12345");
        assert.equal(body.horizonResult.newlyCreated, true);
        assert.equal(body.horizonResult.creationConfirmedStatusCode, 200);

        assert.equal(counts.horizonPostOrder, 1);
        assert.equal(mailer.transports.length, 1);
        assert.equal(mailer.transports[0].messages.length, 1);

        const transportOptions = mailer.transports[0].options;
        const message = mailer.transports[0].messages[0];

        assert.equal(transportOptions.host, "eu-smtp-outbound-1.mimecast.com");
        assert.equal(transportOptions.port, 587);
        assert.equal(transportOptions.secure, false);
        assert.equal(transportOptions.requireTLS, true);
        assert.equal(transportOptions.auth.user, "gelato-reports@tbsg.co.uk");
        assert.equal(transportOptions.auth.pass, "mimecast-pass");

        assert.match(message.subject, /SORD-12345/);
        assert.match(message.text, /THIS IS A TEST EMAIL - PLEASE IGNORE/);
        assert.match(message.text, /Gelato Estimate ID: EST-EMAIL-1/);
        assert.match(message.text, /Tharstern Estimate Number: EST-1001/);
        assert.match(message.text, /Tharstern Job Number: JOB-2001/);
        assert.match(message.text, /Horizon SORD Number: SORD-12345/);
        assert.match(message.html, /<strong>THIS IS A TEST EMAIL - PLEASE IGNORE<\/strong>/);
        assert.match(message.html, /Print Production Team/);
        assert.match(message.html, /Horizon SORD Number/);
      } finally {
        await stopHttp(server);
        restoreAxios();
        mailer.restore();
      }
    }
  );
});

test("retry after downstream failure does not resend production alert email", async () => {
  await withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "false",
      ENABLE_IDEMPOTENCY: "true",
      ENABLE_TEAMS_ALERTS: "false",
      ENABLE_PRODUCTION_ALERT_EMAILS: "true",
      ENABLE_THARSTERN_ESTIMATE: "true",
      ENABLE_THARSTERN_JOB: "true",
      ENABLE_HORIZON: "true",
      THARSTERN_BASEURL: "http://tharstern.local",
      HORIZON_BASEURL: "http://horizon.local",
      HORIZON_USER: "user",
      HORIZON_PASS: "pass",
      HORIZON_DUMMY_PRODUCT: "GELATO_DEFAULT_PRODUCT",
      HORIZON_COUNTRY_CODE: "GB",
      SMTP_HOST: "eu-smtp-outbound-1.mimecast.com",
      SMTP_PORT: "587",
      SMTP_USERNAME: "gelato-reports@tbsg.co.uk",
      SMTP_PASSWORD: "mimecast-pass",
      SMTP_FROM_ADDRESS: "gelato-reports@tbsg.co.uk",
      SMTP_TO_ADDRESS: "print@tbsg.co.uk",
      SMTP_TIMEOUT_MS: "10000"
    },
    async () => {
      const counts = {
        estimate: 0,
        jobCreate: 0,
        jobUpdateInitial: 0,
        jobUpdateWriteback: 0,
        horizonPostOrder: 0,
        horizonOrderLookups: 0
      };
      let writebackFailuresRemaining = 1;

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
              if (writebackFailuresRemaining > 0) {
                writebackFailuresRemaining -= 1;
                const err = new Error("Simulated writeback failure");
                err.response = { status: 500, data: { message: "writeback failed" } };
                throw err;
              }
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
      const mailer = mockNodemailer();

      const serverModule = loadServerFresh();
      await serverModule.resetIdempotencyStateForTests();
      serverModule.setReferenceDataForTests(createReferenceData());

      const payload = createValidPayload("EST-EMAIL-RETRY-1");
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

        assert.equal(counts.estimate, 1);
        assert.equal(counts.jobCreate, 1);
        assert.equal(counts.jobUpdateInitial, 1);
        assert.equal(counts.jobUpdateWriteback, 2);
        assert.equal(counts.horizonPostOrder, 1);
        assert.equal(mailer.transports.length, 1);
        assert.equal(mailer.transports[0].messages.length, 1);
        assert.match(mailer.transports[0].messages[0].text, /Horizon SORD Number: SORD-12345/);
      } finally {
        await stopHttp(server);
        restoreAxios();
        mailer.restore();
      }
    }
  );
});