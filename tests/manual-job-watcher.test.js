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

function mockAxiosForJobs(jobs) {
  const originalGet = axios.get;
  const originalPost = axios.post;

  axios.get = async (url) => {
    const s = String(url);
    if (s.includes("/api/authentication/GenerateAPIToken")) {
      return { data: { Details: { Token: "TOKEN" } } };
    }
    if (s.includes("/api/jobs")) {
      return { data: { Details: { Items: jobs } } };
    }
    throw new Error(`Unexpected axios.get URL: ${url}`);
  };

  axios.post = async (url) => {
    throw new Error(`Unexpected axios.post URL: ${url}`);
  };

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

test("manual job watcher skips api-created and processed jobs, logs dry-run eligible", async () => {
  await withEnv(
    {
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_MANUAL_JOB_WATCHER_ENABLED: "true",
      THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN: "true",
      THARSTERN_MANUAL_JOB_API_CREATED_USERNAME: "api-user",
      THARSTERN_MANUAL_JOB_TRIGGER_WORD: "gimme",
      THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N: "1",
      ENABLE_HORIZON: "true"
    },
    async () => {
      const jobs = [
        { ID: 1, JobNo: "JOB-1", CreatedUserName: "api-user", CustomerRef1: "gimme", DbTimeStamp: "001" },
        { ID: 2, JobNo: "JOB-2", CustomerRef1: "SORD123", DbTimeStamp: "002" },
        { ID: 3, JobNo: "JOB-3", CreatedUserName: "alice", InvoiceCustomer: { Code: "CUST01" }, CustomerRef1: " gimme ", DbTimeStamp: "003" }
      ];

      const restore = mockAxiosForJobs(jobs);
      const events = [];
      const logEvent = (level, event, meta) => events.push({ level, event, meta });

      // Import after env setup so runtime config picks up the test values.
      delete require.cache[require.resolve("../src/services/manual-job-watcher")];
      const { runManualJobScanOnce } = require("../src/services/manual-job-watcher");

      await runManualJobScanOnce({ logEvent, requestId: "req-test" });

      const dryRun = events.find(e => e.event === "tharstern_manual_job_dry_run");
      const summary = events.find(e => e.event === "tharstern_manual_job_scan_completed");

      assert.ok(dryRun, "expected eligible job dry-run log");
      assert.ok(summary, "expected scan summary log");
      assert.equal(summary.meta.skippedApiCreatedCount, 1);
      assert.equal(summary.meta.skippedAlreadyHasSordCount, 1);
      assert.equal(summary.meta.eligibleCount, 1);
      assert.equal(summary.meta.dryRunCount, 1);

      restore();
    }
  );
});

test("manual job watcher tolerates non-string fields and logs raw snapshots", async () => {
  await withEnv(
    {
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_MANUAL_JOB_WATCHER_ENABLED: "true",
      THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN: "true",
      THARSTERN_MANUAL_JOB_API_CREATED_USERNAME: "api-user",
      THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N: "1",
      ENABLE_HORIZON: "true"
    },
    async () => {
      const jobs = [
        {
          ID: 10,
          JobNo: 100,
          CreatedUserName: { nested: true },
          CustomerRef1: ["SORD-ARRAY"],
          InvoiceCustomer: { Code: 456 },
          DbTimeStamp: "001"
        },
        {
          ID: 11,
          JobNo: "JOB-2",
          CreatedUserName: true,
          InvoiceCustomer: { Code: "CUST01" },
          CustomerRef1: "gimme",
          DbTimeStamp: "002"
        }
      ];

      const restore = mockAxiosForJobs(jobs);
      const events = [];
      const logEvent = (level, event, meta) => events.push({ level, event, meta });

      delete require.cache[require.resolve("../src/services/manual-job-watcher")];
      const { runManualJobScanOnce } = require("../src/services/manual-job-watcher");

      await runManualJobScanOnce({ logEvent, requestId: "req-nonstring" });

      const rawLog = events.find(e => e.event === "tharstern_manual_job_raw_fields");
      const dryRun = events.find(e => e.event === "tharstern_manual_job_dry_run");
      const summary = events.find(e => e.event === "tharstern_manual_job_scan_completed");

      assert.ok(rawLog, "expected raw field debug log");
      assert.ok(dryRun, "expected dry run log for eligible job");
      assert.ok(summary, "expected scan summary log");
      assert.equal(summary.meta.skippedNoTriggerCount, 1);
      assert.equal(summary.meta.eligibleCount, 1);

      restore();
    }
  );
});

test("manual job watcher logs classification errors per job and continues", async () => {
  await withEnv(
    {
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_MANUAL_JOB_WATCHER_ENABLED: "true",
      THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN: "true",
      THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N: "1",
      ENABLE_HORIZON: "true"
    },
    async () => {
      const badJob = { ID: 20, JobNo: "BAD", DbTimeStamp: "010" };
      Object.defineProperty(badJob, "CustomerRef1", {
        get() {
          throw new Error("boom-order-no");
        }
      });

      const jobs = [
        badJob,
        { ID: 21, JobNo: "GOOD", InvoiceCustomer: { Code: "CUST02" }, CustomerRef1: "gimme", DbTimeStamp: "011" }
      ];

      const restore = mockAxiosForJobs(jobs);
      const events = [];
      const logEvent = (level, event, meta) => events.push({ level, event, meta });

      delete require.cache[require.resolve("../src/services/manual-job-watcher")];
      const { runManualJobScanOnce } = require("../src/services/manual-job-watcher");

      const result = await runManualJobScanOnce({ logEvent, requestId: "req-classify" });

      const classificationError = events.find(e => e.event === "tharstern_manual_job_classification_error");
      const eligibleLogged = events.find(e => e.event === "tharstern_manual_job_eligible");

      assert.ok(classificationError, "expected classification error log for bad job");
      assert.ok(eligibleLogged, "expected good job to still be processed");
      assert.equal(result.processed, 2);

      restore();
    }
  );
});

test("manual job watcher skips when no trigger word present", async () => {
  await withEnv(
    {
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_MANUAL_JOB_WATCHER_ENABLED: "true",
      THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN: "true",
      THARSTERN_MANUAL_JOB_TRIGGER_WORD: "gimme",
      THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N: "1",
      ENABLE_HORIZON: "true"
    },
    async () => {
      const jobs = [
        { ID: 30, JobNo: "JOB-NT", InvoiceCustomer: { Code: "CUST03" }, CustomerRef1: "please", DbTimeStamp: "020" },
        { ID: 31, JobNo: "JOB-TR", InvoiceCustomer: { Code: "CUST04" }, CustomerRef1: "GIMME", DbTimeStamp: "021" }
      ];

      const restore = mockAxiosForJobs(jobs);
      const events = [];
      const logEvent = (level, event, meta) => events.push({ level, event, meta });

      delete require.cache[require.resolve("../src/services/manual-job-watcher")];
      const { runManualJobScanOnce } = require("../src/services/manual-job-watcher");

      await runManualJobScanOnce({ logEvent, requestId: "req-trigger" });

      const eligible = events.find(e => e.event === "tharstern_manual_job_eligible" && e.meta?.tharsternJobId === 31);
      const summary = events.find(e => e.event === "tharstern_manual_job_scan_completed");

      assert.ok(eligible, "job with trigger should be eligible");
      assert.ok(summary, "expected scan summary log");
      assert.equal(summary.meta.skippedNoTriggerCount, 1);
      assert.equal(summary.meta.eligibleCount, 1);

      restore();
    }
  );
});

test("manual job watcher requires exact trigger match (no contains)", async () => {
  await withEnv(
    {
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_MANUAL_JOB_WATCHER_ENABLED: "true",
      THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN: "true",
      THARSTERN_MANUAL_JOB_TRIGGER_WORD: "gimme",
      THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N: "1",
      ENABLE_HORIZON: "true"
    },
    async () => {
      const jobs = [
        { ID: 50, JobNo: "JOB-CT", InvoiceCustomer: { Code: "CUST06" }, CustomerRef1: "gimme please", DbTimeStamp: "040" },
        { ID: 51, JobNo: "JOB-EX", InvoiceCustomer: { Code: "CUST07" }, CustomerRef1: " gimme ", DbTimeStamp: "041" }
      ];

      const restore = mockAxiosForJobs(jobs);
      const events = [];
      const logEvent = (level, event, meta) => events.push({ level, event, meta });

      delete require.cache[require.resolve("../src/services/manual-job-watcher")];
      const { runManualJobScanOnce } = require("../src/services/manual-job-watcher");

      await runManualJobScanOnce({ logEvent, requestId: "req-exact" });

      const eligibleExact = events.find(e => e.event === "tharstern_manual_job_eligible" && e.meta?.tharsternJobId === 51);
      const summary = events.find(e => e.event === "tharstern_manual_job_scan_completed");

      assert.ok(eligibleExact, "exact trimmed trigger should be eligible");
      assert.ok(summary, "expected scan summary log");
      assert.equal(summary.meta.skippedNoTriggerCount, 1);
      assert.equal(summary.meta.eligibleCount, 1);

      restore();
    }
  );
});

test("manual job watcher logs bootstrap when no checkpoint", async () => {
  await withEnv(
    {
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_MANUAL_JOB_WATCHER_ENABLED: "true",
      THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN: "true",
      THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT: "5",
      THARSTERN_MANUAL_JOB_TRIGGER_WORD: "gimme",
      THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N: "1",
      ENABLE_HORIZON: "true"
    },
    async () => {
      const jobs = [
        { ID: 40, JobNo: "JOB-B1", InvoiceCustomer: { Code: "CUST05" }, CustomerRef1: "gimme", DbTimeStamp: "030" }
      ];

      const restore = mockAxiosForJobs(jobs);
      const events = [];
      const logEvent = (level, event, meta) => events.push({ level, event, meta });

      delete require.cache[require.resolve("../src/services/manual-job-watcher")];
      const { runManualJobScanOnce } = require("../src/services/manual-job-watcher");

      await runManualJobScanOnce({ logEvent, requestId: "req-bootstrap" });

      const bootstrapStart = events.find(e => e.event === "tharstern_manual_job_bootstrap_started");
      const bootstrapDone = events.find(e => e.event === "tharstern_manual_job_bootstrap_completed");

      assert.ok(bootstrapStart, "expected bootstrap start log");
      assert.ok(bootstrapDone, "expected bootstrap completed log");

      restore();
    }
  );
});

test("manual job watcher resolves customer code from invoice or delivery", async () => {
  await withEnv(
    {
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_MANUAL_JOB_WATCHER_ENABLED: "true",
      THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN: "true",
      THARSTERN_MANUAL_JOB_TRIGGER_WORD: "gimme",
      THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N: "1",
      ENABLE_HORIZON: "true"
    },
    async () => {
      const jobs = [
        { ID: 60, JobNo: "JOB-INV", InvoiceCustomer: { Code: "INV01" }, CustomerRef1: "gimme", DbTimeStamp: "050" },
        { ID: 61, JobNo: "JOB-DEL", DeliveryCustomer: { Code: "DEL01" }, CustomerRef1: "gimme", DbTimeStamp: "051" }
      ];

      const restore = mockAxiosForJobs(jobs);
      const events = [];
      const logEvent = (level, event, meta) => events.push({ level, event, meta });

      delete require.cache[require.resolve("../src/services/manual-job-watcher")];
      const { runManualJobScanOnce } = require("../src/services/manual-job-watcher");

      await runManualJobScanOnce({ logEvent, requestId: "req-customer" });

      const eligibleInv = events.find(e => e.event === "tharstern_manual_job_eligible" && e.meta?.tharsternJobId === 60);
      const eligibleDel = events.find(e => e.event === "tharstern_manual_job_eligible" && e.meta?.tharsternJobId === 61);

      assert.ok(eligibleInv, "invoice customer code should make job eligible");
      assert.ok(eligibleDel, "delivery customer code should make job eligible");

      restore();
    }
  );
});

test("manual job watcher sends only one outage email per incident and resets after recovery", async () => {
  await withEnv(
    {
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_MANUAL_JOB_WATCHER_ENABLED: "true",
      THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN: "true",
      THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N: "1",
      ENABLE_HORIZON: "true",
      ENABLE_THARSTERN_OUTAGE_ALERT_EMAILS: "true",
      ENABLE_THARSTERN_RECOVERY_ALERT_EMAILS: "true",
      THARSTERN_OUTAGE_ALERT_TO_ADDRESS: "dcoakes@tbsg.co.uk",
      THARSTERN_RECOVERY_ALERT_TO_ADDRESS: "dcoakes@tbsg.co.uk",
      SMTP_HOST: "eu-smtp-outbound-1.mimecast.com",
      SMTP_PORT: "587",
      SMTP_USERNAME: "gelato-reports@tbsg.co.uk",
      SMTP_PASSWORD: "mimecast-pass",
      SMTP_FROM_ADDRESS: "gelato-reports@tbsg.co.uk",
      SMTP_TO_ADDRESS: "print@tbsg.co.uk",
      SMTP_TIMEOUT_MS: "10000"
    },
    async () => {
      const originalGet = axios.get;
      const originalPost = axios.post;
      const mailer = mockNodemailer();
      const events = [];
      const logEvent = (level, event, meta) => events.push({ level, event, meta });
      let mode = "outage";

      axios.get = async (url) => {
        const s = String(url);
        if (s.includes("/api/authentication/GenerateAPIToken")) {
          if (mode === "outage") {
            const err = new Error("Auth Error: Request failed with status code 401");
            err.response = { status: 401, data: { message: "unauthorized" } };
            throw err;
          }
          return { data: { Details: { Token: "TOKEN" } } };
        }
        if (s.includes("/api/jobs")) {
          return { data: { Details: { Items: [], TimeStamp: "123" } } };
        }
        throw new Error(`Unexpected axios.get URL: ${url}`);
      };

      axios.post = async () => {
        throw new Error("Unexpected axios.post call");
      };

      delete require.cache[require.resolve("../src/services/manual-job-watcher")];
      delete require.cache[require.resolve("../src/clients/email-client")];
      const { runManualJobScanOnce } = require("../src/services/manual-job-watcher");

      try {
        await assert.rejects(
          () => runManualJobScanOnce({ logEvent, requestId: "req-outage-1" }),
          /401/
        );
        await assert.rejects(
          () => runManualJobScanOnce({ logEvent, requestId: "req-outage-2" }),
          /401/
        );

        mode = "healthy";
        await runManualJobScanOnce({ logEvent, requestId: "req-recovery" });

        mode = "outage";
        await assert.rejects(
          () => runManualJobScanOnce({ logEvent, requestId: "req-outage-3" }),
          /401/
        );

        const detectedEvents = events.filter((entry) => entry.event === "tharstern_manual_job_outage_detected");
        const recoveredEvent = events.find((entry) => entry.event === "tharstern_manual_job_outage_recovered");
        const recoveryEmailEvent = events.find((entry) => entry.event === "tharstern_recovery_alert_email_sent");

        assert.equal(detectedEvents.length, 2);
        assert.ok(recoveredEvent, "expected outage recovery log after healthy scan");
        assert.ok(recoveryEmailEvent, "expected recovery email log after healthy scan");
        assert.equal(mailer.transports.length, 1);
        assert.equal(mailer.transports[0].messages.length, 3);
        assert.match(mailer.transports[0].messages[0].text, /Stage: token_request/);
        assert.match(mailer.transports[0].messages[1].text, /successfully reconnected to the Tharstern API/i);
        assert.equal(mailer.transports[0].messages[0].to, "dcoakes@tbsg.co.uk");
      } finally {
        axios.get = originalGet;
        axios.post = originalPost;
        mailer.restore();
        delete require.cache[require.resolve("../src/clients/email-client")];
      }
    }
  );
});

test("manual job watcher failure log includes stage when token request fails", async () => {
  await withEnv(
    {
      THARSTERN_BASEURL: "http://tharstern.local",
      THARSTERN_MANUAL_JOB_WATCHER_ENABLED: "true",
      THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN: "true",
      THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N: "1",
      ENABLE_HORIZON: "true"
    },
    async () => {
      const originalGet = axios.get;
      const originalPost = axios.post;
      const events = [];
      const logEvent = (level, event, meta) => events.push({ level, event, meta });

      axios.get = async (url) => {
        const s = String(url);
        if (s.includes("/api/authentication/GenerateAPIToken")) {
          const err = new Error("Auth Error: Request failed with status code 401");
          err.response = { status: 401, data: { message: "unauthorized" } };
          throw err;
        }
        throw new Error(`Unexpected axios.get URL: ${url}`);
      };

      axios.post = async () => {
        throw new Error("Unexpected axios.post call");
      };

      delete require.cache[require.resolve("../src/services/manual-job-watcher")];
      const { runManualJobScanOnce } = require("../src/services/manual-job-watcher");

      try {
        await assert.rejects(
          () => runManualJobScanOnce({ logEvent, requestId: "req-stage-log" }),
          /401/
        );

        const failureEvent = events.find((entry) => entry.event === "tharstern_manual_job_scan_failed");
        assert.ok(failureEvent, "expected stage-aware failure log");
        assert.equal(failureEvent.meta.stage, "token_request");
        assert.equal(failureEvent.meta.status, 401);
      } finally {
        axios.get = originalGet;
        axios.post = originalPost;
      }
    }
  );
});
