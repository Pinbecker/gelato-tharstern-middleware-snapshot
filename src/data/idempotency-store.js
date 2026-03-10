const { createClient } = require("redis");

function nowIso() {
  return new Date().toISOString();
}

function safeParseJson(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function isTerminalState(state) {
  return state === "succeeded" || state === "failed";
}

function normalizeRecord(raw = {}) {
  return {
    state: raw.state || null,
    receivedAtIso: raw.receivedAtIso || null,
    updatedAtIso: raw.updatedAtIso || null,
    leaseOwner: raw.leaseOwner || null,
    leaseExpiresAtMs: asNumber(raw.leaseExpiresAtMs, 0),
    attemptCount: asNumber(raw.attemptCount, 0),
    retryable: String(raw.retryable || "true").toLowerCase() !== "false",
    lastStage: raw.lastStage || null,
    lastErrorMessage: raw.lastErrorMessage || null,
    finalStatusCode: raw.finalStatusCode ? asNumber(raw.finalStatusCode, 0) : null,
    finalResponseBody: safeParseJson(raw.finalResponseBody, null),
    checkpoint: safeParseJson(raw.checkpoint, {})
  };
}

function mergeCheckpoint(existing = {}, updates = {}) {
  return {
    ...existing,
    ...updates
  };
}

class MemoryIdempotencyStore {
  constructor({ ttlMs }) {
    this.ttlMs = ttlMs;
    this.records = new Map();
  }

  async initialize() {}

  async checkHealth() {
    return { ok: true, backend: "memory" };
  }

  _cleanupExpired(key, record) {
    if (!record || !this.ttlMs || !isTerminalState(record.state)) return;
    const updated = Date.parse(record.updatedAtIso || "");
    if (Number.isFinite(updated) && (Date.now() - updated) > this.ttlMs) {
      this.records.delete(key);
    }
  }

  async getRecord(idempotencyKey) {
    const record = this.records.get(idempotencyKey);
    this._cleanupExpired(idempotencyKey, record);
    return this.records.get(idempotencyKey) || null;
  }

  async acquire({ idempotencyKey, owner, leaseMs }) {
    const now = Date.now();
    const iso = nowIso();
    let record = this.records.get(idempotencyKey);

    this._cleanupExpired(idempotencyKey, record);
    record = this.records.get(idempotencyKey);

    if (!record) {
      record = {
        state: "received",
        receivedAtIso: iso,
        updatedAtIso: iso,
        leaseOwner: null,
        leaseExpiresAtMs: 0,
        attemptCount: 0,
        retryable: true,
        lastStage: null,
        lastErrorMessage: null,
        finalStatusCode: null,
        finalResponseBody: null,
        checkpoint: {}
      };
      this.records.set(idempotencyKey, record);
    }

    if (record.state === "succeeded") {
      return { status: "succeeded", record: { ...record } };
    }

    if (record.state === "failed" && record.retryable === false) {
      return { status: "failed_terminal", record: { ...record } };
    }

    if (
      record.state === "in_progress" &&
      record.leaseExpiresAtMs > now &&
      record.leaseOwner &&
      record.leaseOwner !== owner
    ) {
      return { status: "in_progress", record: { ...record } };
    }

    record.state = "in_progress";
    record.leaseOwner = owner;
    record.leaseExpiresAtMs = now + leaseMs;
    record.attemptCount += 1;
    record.updatedAtIso = iso;
    this.records.set(idempotencyKey, record);
    return { status: "acquired", record: { ...record } };
  }

  async saveCheckpoint({ idempotencyKey, owner, leaseMs, checkpoint, lastStage }) {
    const record = this.records.get(idempotencyKey);
    if (!record) throw new Error("Idempotency record missing");
    if (record.state === "in_progress" && record.leaseOwner !== owner) {
      throw new Error("Idempotency lease owner mismatch");
    }
    record.checkpoint = mergeCheckpoint(record.checkpoint, checkpoint || {});
    if (lastStage) record.lastStage = lastStage;
    record.updatedAtIso = nowIso();
    record.leaseExpiresAtMs = Date.now() + leaseMs;
    this.records.set(idempotencyKey, record);
    return { ...record };
  }

  async markSucceeded({ idempotencyKey, owner, statusCode, responseBody, leaseMs, checkpoint }) {
    const record = this.records.get(idempotencyKey);
    if (!record) throw new Error("Idempotency record missing");
    if (record.state === "in_progress" && record.leaseOwner !== owner) {
      throw new Error("Idempotency lease owner mismatch");
    }

    record.state = "succeeded";
    record.retryable = false;
    record.finalStatusCode = statusCode;
    record.finalResponseBody = responseBody;
    record.updatedAtIso = nowIso();
    record.leaseOwner = null;
    record.leaseExpiresAtMs = Date.now() + leaseMs;
    record.lastErrorMessage = null;
    if (checkpoint && typeof checkpoint === "object") {
      record.checkpoint = mergeCheckpoint(record.checkpoint, checkpoint);
    }
    this.records.set(idempotencyKey, record);
    return { ...record };
  }

  async markFailed({ idempotencyKey, owner, statusCode, responseBody, retryable, lastStage, errorMessage, checkpoint }) {
    const record = this.records.get(idempotencyKey);
    if (!record) throw new Error("Idempotency record missing");
    if (record.state === "in_progress" && record.leaseOwner !== owner) {
      throw new Error("Idempotency lease owner mismatch");
    }

    record.state = "failed";
    record.retryable = retryable !== false;
    record.finalStatusCode = statusCode;
    record.finalResponseBody = responseBody;
    record.updatedAtIso = nowIso();
    record.leaseOwner = null;
    record.leaseExpiresAtMs = 0;
    record.lastStage = lastStage || record.lastStage || null;
    record.lastErrorMessage = errorMessage || null;
    if (checkpoint && typeof checkpoint === "object") {
      record.checkpoint = mergeCheckpoint(record.checkpoint, checkpoint);
    }
    this.records.set(idempotencyKey, record);
    return { ...record };
  }

  async resetForTests() {
    this.records.clear();
  }
}

class RedisIdempotencyStore {
  constructor({ redisUrl, ttlMs, keyPrefix, logEvent }) {
    this.redisUrl = redisUrl;
    this.ttlMs = ttlMs;
    this.keyPrefix = keyPrefix || "idempotency:webhook:";
    this.logEvent = typeof logEvent === "function" ? logEvent : null;
    this.client = null;
    this.initPromise = null;
  }

  getKey(idempotencyKey) {
    return `${this.keyPrefix}${idempotencyKey}`;
  }

  async initialize() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      this.client = createClient({ url: this.redisUrl });
      this.client.on("error", (err) => {
        if (this.logEvent) {
          this.logEvent("error", "idempotency_store_redis_error", { message: err.message });
        }
      });
      await this.client.connect();
      await this.client.ping();
      if (this.logEvent) {
        this.logEvent("info", "idempotency_store_ready", {
          backend: "redis",
          redisUrl: this.redisUrl.replace(/:\/\/[^@]+@/, "://***@")
        });
      }
    })();
    return this.initPromise;
  }

  async checkHealth() {
    try {
      await this._ensureReady();
      const pong = await this.client.ping();
      return {
        ok: pong === "PONG",
        backend: "redis",
        reason: pong === "PONG" ? null : "redis_ping_unexpected"
      };
    } catch (err) {
      return {
        ok: false,
        backend: "redis",
        reason: "redis_unreachable",
        message: err.message
      };
    }
  }

  async _ensureReady() {
    if (!this.client || !this.client.isOpen) {
      await this.initialize();
    }
  }

  async _setExpiryIfConfigured(redisKey) {
    if (this.ttlMs > 0) {
      await this.client.pExpire(redisKey, this.ttlMs);
    }
  }

  async getRecord(idempotencyKey) {
    await this._ensureReady();
    const redisKey = this.getKey(idempotencyKey);
    const raw = await this.client.hGetAll(redisKey);
    if (!raw || Object.keys(raw).length === 0) return null;
    return normalizeRecord(raw);
  }

  async acquire({ idempotencyKey, owner, leaseMs }) {
    await this._ensureReady();
    const redisKey = this.getKey(idempotencyKey);
    const now = Date.now();
    const iso = nowIso();

    const script = `
      local key = KEYS[1]
      local now = tonumber(ARGV[1])
      local leaseMs = tonumber(ARGV[2])
      local owner = ARGV[3]
      local iso = ARGV[4]
      local ttlMs = tonumber(ARGV[5])

      if redis.call("EXISTS", key) == 0 then
        redis.call("HSET", key,
          "state", "received",
          "receivedAtIso", iso,
          "updatedAtIso", iso,
          "attemptCount", "0",
          "retryable", "true",
          "checkpoint", "{}"
        )
      end

      local state = redis.call("HGET", key, "state")
      if state == "succeeded" then
        return {"succeeded"}
      end

      if state == "failed" and (redis.call("HGET", key, "retryable") or "true") == "false" then
        return {"failed_terminal"}
      end

      local leaseExpiresAtMs = tonumber(redis.call("HGET", key, "leaseExpiresAtMs") or "0")
      local leaseOwner = redis.call("HGET", key, "leaseOwner") or ""
      if state == "in_progress" and leaseExpiresAtMs > now and leaseOwner ~= owner then
        return {"in_progress"}
      end

      local attempt = tonumber(redis.call("HGET", key, "attemptCount") or "0") + 1
      redis.call("HSET", key,
        "state", "in_progress",
        "leaseOwner", owner,
        "leaseExpiresAtMs", tostring(now + leaseMs),
        "attemptCount", tostring(attempt),
        "updatedAtIso", iso
      )

      if ttlMs > 0 then
        redis.call("PEXPIRE", key, ttlMs)
      end

      return {"acquired"}
    `;

    const result = await this.client.eval(script, {
      keys: [redisKey],
      arguments: [
        String(now),
        String(leaseMs),
        owner,
        iso,
        String(this.ttlMs || 0)
      ]
    });

    const status = Array.isArray(result) ? result[0] : result;
    if (
      status !== "acquired" &&
      status !== "in_progress" &&
      status !== "succeeded" &&
      status !== "failed_terminal"
    ) {
      throw new Error(`Unexpected idempotency acquire status: ${status}`);
    }

    const record = await this.getRecord(idempotencyKey);
    return { status, record };
  }

  async saveCheckpoint({ idempotencyKey, owner, leaseMs, checkpoint, lastStage }) {
    await this._ensureReady();
    const redisKey = this.getKey(idempotencyKey);
    const record = await this.getRecord(idempotencyKey);
    if (!record) throw new Error("Idempotency record missing");
    if (record.state === "in_progress" && record.leaseOwner !== owner) {
      throw new Error("Idempotency lease owner mismatch");
    }

    const merged = mergeCheckpoint(record.checkpoint, checkpoint || {});
    const fields = {
      checkpoint: JSON.stringify(merged),
      updatedAtIso: nowIso(),
      leaseExpiresAtMs: String(Date.now() + leaseMs)
    };

    if (lastStage) fields.lastStage = lastStage;
    await this.client.hSet(redisKey, fields);
    await this._setExpiryIfConfigured(redisKey);
    return this.getRecord(idempotencyKey);
  }

  async markSucceeded({ idempotencyKey, owner, statusCode, responseBody, leaseMs, checkpoint }) {
    await this._ensureReady();
    const redisKey = this.getKey(idempotencyKey);
    const record = await this.getRecord(idempotencyKey);
    if (!record) throw new Error("Idempotency record missing");
    if (record.state === "in_progress" && record.leaseOwner !== owner) {
      throw new Error("Idempotency lease owner mismatch");
    }

    const merged = checkpoint && typeof checkpoint === "object"
      ? mergeCheckpoint(record.checkpoint, checkpoint)
      : record.checkpoint;

    await this.client.hSet(redisKey, {
      state: "succeeded",
      retryable: "false",
      finalStatusCode: String(statusCode),
      finalResponseBody: JSON.stringify(responseBody || {}),
      checkpoint: JSON.stringify(merged || {}),
      leaseOwner: "",
      leaseExpiresAtMs: String(Date.now() + leaseMs),
      updatedAtIso: nowIso(),
      lastErrorMessage: ""
    });
    await this._setExpiryIfConfigured(redisKey);
    return this.getRecord(idempotencyKey);
  }

  async markFailed({ idempotencyKey, owner, statusCode, responseBody, retryable, lastStage, errorMessage, checkpoint }) {
    await this._ensureReady();
    const redisKey = this.getKey(idempotencyKey);
    const record = await this.getRecord(idempotencyKey);
    if (!record) throw new Error("Idempotency record missing");
    if (record.state === "in_progress" && record.leaseOwner !== owner) {
      throw new Error("Idempotency lease owner mismatch");
    }

    const merged = checkpoint && typeof checkpoint === "object"
      ? mergeCheckpoint(record.checkpoint, checkpoint)
      : record.checkpoint;

    await this.client.hSet(redisKey, {
      state: "failed",
      retryable: retryable === false ? "false" : "true",
      finalStatusCode: String(statusCode),
      finalResponseBody: JSON.stringify(responseBody || {}),
      checkpoint: JSON.stringify(merged || {}),
      leaseOwner: "",
      leaseExpiresAtMs: "0",
      updatedAtIso: nowIso(),
      lastStage: lastStage || record.lastStage || "",
      lastErrorMessage: errorMessage || ""
    });
    await this._setExpiryIfConfigured(redisKey);
    return this.getRecord(idempotencyKey);
  }

  async resetForTests() {
    await this._ensureReady();
    const keys = await this.client.keys(`${this.keyPrefix}*`);
    if (keys.length) {
      await this.client.del(keys);
    }
  }
}

function buildIdempotencyStore({ backend, redisUrl, ttlMs, logEvent }) {
  if (backend === "redis") {
    return new RedisIdempotencyStore({
      redisUrl,
      ttlMs,
      keyPrefix: "idempotency:webhook:",
      logEvent
    });
  }
  return new MemoryIdempotencyStore({ ttlMs });
}

module.exports = {
  buildIdempotencyStore,
  normalizeRecord
};
