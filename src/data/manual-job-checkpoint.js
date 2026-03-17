const { createClient } = require("redis");

class MemoryCheckpointStore {
  constructor() {
    this.lastDbTimestamp = null;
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

  async resetForTests() {
    this.lastDbTimestamp = null;
  }
}

class RedisCheckpointStore {
  constructor({ redisUrl }) {
    this.redisUrl = redisUrl;
    this.client = null;
    this.initPromise = null;
    this.key = "manual_job_watcher:last_db_timestamp";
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

  async resetForTests() {
    await this._ensureReady();
    await this.client.del(this.key);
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
