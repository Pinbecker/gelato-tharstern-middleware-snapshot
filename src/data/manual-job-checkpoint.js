const { createClient } = require("redis");

class MemoryCheckpointStore {
  constructor() {
    this.lastDbTimestamp = null;
    this.tharsternOutageState = null;
    this.warned = false;
  }

  async initialize({ logEvent }) {
    if (!this.warned && typeof logEvent === "function") {
      logEvent("warn", "manual_job_checkpoint_memory_backend", {
        message: "Using in-memory checkpoint store; not durable across restarts"
      });
      this.warned = true;
    }
  }

  async getLastDbTimestamp() {
    return this.lastDbTimestamp;
  }

  async saveLastDbTimestamp(value) {
    this.lastDbTimestamp = value;
    return value;
  }

  async getTharsternOutageState() {
    return this.tharsternOutageState;
  }

  async saveTharsternOutageState(value) {
    this.tharsternOutageState = value || null;
    return this.tharsternOutageState;
  }

  async clearTharsternOutageState() {
    this.tharsternOutageState = null;
  }

  async resetForTests() {
    this.lastDbTimestamp = null;
    this.tharsternOutageState = null;
  }
}

class RedisCheckpointStore {
  constructor({ redisUrl }) {
    this.redisUrl = redisUrl;
    this.client = null;
    this.initPromise = null;
    this.key = "manual_job_watcher:last_db_timestamp";
    this.outageKey = "manual_job_watcher:tharstern_outage_state";
  }

  async initialize({ logEvent }) {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      this.client = createClient({ url: this.redisUrl });
      this.client.on("error", (err) => {
        if (typeof logEvent === "function") {
          logEvent("error", "manual_job_checkpoint_redis_error", { message: err.message });
        }
      });
      await this.client.connect();
      await this.client.ping();
      if (typeof logEvent === "function") {
        logEvent("info", "manual_job_checkpoint_ready", {
          backend: "redis",
          redisUrl: this.redisUrl.replace(/:\/\/[^@]+@/, "://***@")
        });
      }
    })();
    return this.initPromise;
  }

  async _ensureReady() {
    if (!this.client || !this.client.isOpen) {
      await this.initialize({});
    }
  }

  async getLastDbTimestamp() {
    await this._ensureReady();
    const v = await this.client.get(this.key);
    return v || null;
  }

  async saveLastDbTimestamp(value) {
    await this._ensureReady();
    if (value === null || value === undefined) return null;
    await this.client.set(this.key, String(value));
    return value;
  }

  async getTharsternOutageState() {
    await this._ensureReady();
    const raw = await this.client.get(this.outageKey);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async saveTharsternOutageState(value) {
    await this._ensureReady();
    if (!value) {
      await this.client.del(this.outageKey);
      return null;
    }
    await this.client.set(this.outageKey, JSON.stringify(value));
    return value;
  }

  async clearTharsternOutageState() {
    await this._ensureReady();
    await this.client.del(this.outageKey);
  }

  async resetForTests() {
    await this._ensureReady();
    await this.client.del(this.key);
    await this.client.del(this.outageKey);
  }
}

function buildManualJobCheckpointStore({ backend, redisUrl }) {
  if (backend === "redis") {
    return new RedisCheckpointStore({ redisUrl });
  }
  return new MemoryCheckpointStore();
}

module.exports = {
  buildManualJobCheckpointStore
};
