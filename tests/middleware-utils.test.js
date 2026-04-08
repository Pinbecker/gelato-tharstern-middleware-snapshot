const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

process.env.IDEMPOTENCY_STORE = "memory";

const { envTrue } = require("../src/config/runtime");
const {
  verifyWebhookAuth,
  buildIdempotencyKey,
  buildEstimateNoteText,
  resetIdempotencyStateForTests
} = require("../src/services/webhook-service");
const { parseCsvLine } = require("../tools/paper/convert-papers");

function withEnv(values, fn) {
  const keys = Object.keys(values);
  const backup = {};
  for (const key of keys) {
    backup[key] = process.env[key];
    process.env[key] = values[key];
  }
  try {
    fn();
  } finally {
    for (const key of keys) {
      if (backup[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = backup[key];
      }
    }
  }
}

function mockReq({ headers = {}, body = {} }) {
  const normalized = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return {
    body,
    rawBody: Buffer.from(JSON.stringify(body)),
    get(name) {
      return normalized[String(name).toLowerCase()];
    }
  };
}

test("envTrue handles common truthy and falsey values", () => {
  withEnv({ T_BOOL: "true" }, () => assert.equal(envTrue("T_BOOL"), true));
  withEnv({ T_BOOL: "false" }, () => assert.equal(envTrue("T_BOOL"), false));
  withEnv({ T_BOOL: "" }, () => assert.equal(envTrue("T_BOOL", true), true));
});

test("verifyWebhookAuth allows disabled mode", () => {
  withEnv({ ENABLE_WEBHOOK_AUTH: "false" }, () => {
    const result = verifyWebhookAuth(mockReq({}));
    assert.equal(result.ok, true);
    assert.equal(result.mode, "disabled");
  });
});

test("verifyWebhookAuth validates token mode", () => {
  withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "true",
      WEBHOOK_AUTH_TOKEN: "top-secret-token",
      WEBHOOK_HMAC_SECRET: ""
    },
    () => {
      const ok = verifyWebhookAuth(
        mockReq({
          headers: { "x-webhook-token": "top-secret-token" }
        })
      );
      assert.equal(ok.ok, true);
      assert.equal(ok.mode, "token");

      const bad = verifyWebhookAuth(
        mockReq({
          headers: { "x-webhook-token": "wrong" }
        })
      );
      assert.equal(bad.ok, false);
      assert.equal(bad.status, 401);
    }
  );
});

test("verifyWebhookAuth validates hmac mode", () => {
  const body = { estimateNumber: "EST123" };
  const secret = "shared-secret";
  const digest = crypto.createHmac("sha256", secret).update(Buffer.from(JSON.stringify(body))).digest("hex");

  withEnv(
    {
      ENABLE_WEBHOOK_AUTH: "true",
      WEBHOOK_AUTH_TOKEN: "",
      WEBHOOK_HMAC_SECRET: secret
    },
    () => {
      const ok = verifyWebhookAuth(
        mockReq({
          body,
          headers: { "x-gelato-signature": `sha256=${digest}` }
        })
      );
      assert.equal(ok.ok, true);
      assert.equal(ok.mode, "hmac");
    }
  );
});

test("buildIdempotencyKey uses estimate number when present", () => {
  const payload = {
    estimateNumber: "A100",
    estimate: [{ quantity: 5, products: [{ productSku: "flyer" }] }]
  };
  assert.equal(buildIdempotencyKey(payload), "estimate:A100:flyer:5");
});

test("buildEstimateNoteText always keeps section headers when any field is populated", () => {
  const note = buildEstimateNoteText({
    artworkInfo: "Front file uploaded",
    internalInstructions: "",
    notesForCustomer: "",
    deliveryAddress: "",
    recipientContactName: ""
  });

  assert.match(note, /Artwork Information:/);
  assert.match(note, /Internal Instructions:/);
  assert.match(note, /Notes for Customer:/);
  assert.match(note, /Delivery Address:/);
  assert.match(note, /Recipient Contact Name:/);
  assert.match(note, /No delivery address provided/);
  assert.match(note, /No recipient contact name provided/);
});

test("buildEstimateNoteText appends delivery and recipient sections", () => {
  const note = buildEstimateNoteText({
    artworkInfo: "Art",
    internalInstructions: "Instr",
    notesForCustomer: "Customer",
    deliveryAddress: "123 Test St",
    recipientContactName: "Alex Doe"
  });

  assert.match(note, /Delivery Address:\n123 Test St/);
  assert.match(note, /Recipient Contact Name:\nAlex Doe/);
});

test("parseCsvLine handles quoted commas and escaped quotes", () => {
  const row = "\"Silk, Premium\",\"Demo Supplier\",\"x\",\"y\",\"PAP-01\"";
  const parsed = parseCsvLine(row);
  assert.deepEqual(parsed, ["Silk, Premium", "Demo Supplier", "x", "y", "PAP-01"]);

  const row2 = "\"He said \"\"Hello\"\"\",Supplier,a,b,c";
  const parsed2 = parseCsvLine(row2);
  assert.deepEqual(parsed2[0], "He said \"Hello\"");
});

test("idempotency test helper resets state", async () => {
  await assert.doesNotReject(() => resetIdempotencyStateForTests());
});
