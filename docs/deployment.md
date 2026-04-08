# Deployment and Operations

This guide walks through deploying the middleware from scratch on a fresh Linux VM, as well as local development setup. No prior Docker or Node.js experience is assumed.

---

## Table of Contents

1. [Local Development](#local-development)
2. [Production Deployment (VM + Docker)](#production-deployment-vm--docker)
3. [TLS Certificates](#tls-certificates)
4. [Environment File (.env)](#environment-file-env)
5. [Starting the Stack](#starting-the-stack)
6. [Verifying the Deployment](#verifying-the-deployment)
7. [Day-to-Day Operations](#day-to-day-operations)
8. [Deploying Updates](#deploying-updates)
9. [Mapping Updates (No Code Change)](#mapping-updates-no-code-change)
10. [Rollback](#rollback)
11. [Redis and Data Persistence](#redis-and-data-persistence)

---

## Local Development

### Prerequisites

- **Node.js 18+** (20 or 24 recommended)
- **npm** (comes with Node.js)
- Access to the Tharstern API for live integration testing
- Optionally: access to Horizon API and an SMTP relay

### Steps

```bash
# Clone the repository
git clone <repo-url>
cd TharsternGelatoMiddleware

# Install all dependencies (including dev)
npm ci

# Create your local environment file
cp .env.example .env
```

Edit `.env` and fill in at minimum:

```env
THARSTERN_BASEURL=http://10.1.70.2:80/TharsternAPI
THARSTERN_EMAIL=your-email
THARSTERN_PASSWORD=your-password
THARSTERN_APPID=your-app-id
```

Start the server:

```bash
node server.js
```

You should see:

```
Middleware running on http://localhost:3100
```

### Running Tests

```bash
# Lint the codebase
npm run lint

# Run the full test suite (46 tests)
npm test
```

Tests use Node.js built-in test runner. They do **not** require Redis or external APIs — all dependencies are stubbed.

### Sending a Test Webhook

```bash
node tools/webhook/trigger-test.js
```

This sends the payload from `tests/fixtures/Payload-Test.json` to your locally running server.

---

## Production Deployment (VM + Docker)

### VM Prerequisites

You need a Linux VM (Ubuntu/Debian recommended) with:

1. **Docker Engine** (v20+)
2. **Docker Compose** (v2+ — usually bundled with Docker Engine)
3. **Git**
4. Network access to Tharstern API, Horizon API, and your SMTP relay
5. Port `3100` open for inbound HTTPS traffic from Gelato

#### Install Docker (Ubuntu)

```bash
# Update packages
sudo apt update && sudo apt upgrade -y

# Install Docker
sudo apt install -y docker.io docker-compose-plugin

# Add your user to the docker group (avoids needing sudo)
sudo usermod -aG docker $USER

# Log out and back in, then verify
docker --version
docker compose version
```

#### Install Git

```bash
sudo apt install -y git
```

### Clone the Repository

```bash
cd ~
git clone <repo-url>
cd TharsternGelatoMiddleware
```

---

## TLS Certificates

Caddy expects TLS certificate files mounted into the container. The `docker-compose.yml` maps a host directory to `/certs` inside the Caddy container:

```yaml
volumes:
  - /home/dan/certs/out:/certs:ro
```

You need two files in that directory:

| File | Purpose |
|------|---------|
| `fullchain.pem` | Full certificate chain (your cert + intermediate CAs) |
| `gelato_bridge.key` | Private key |

The `Caddyfile` references them as:

```
tls /certs/fullchain.pem /certs/gelato_bridge.key
```

**If your cert paths differ**, edit `docker-compose.yml` and/or `Caddyfile` accordingly.

> **Important:** Never commit private keys to Git.

---

## Environment File (.env)

Create `.env` in the project root. This file is read by docker-compose and the Node app.

Here is a complete production template — copy it and fill in the values marked with `<...>`:

```env
# ── Tharstern API (required) ──────────────────────────
THARSTERN_BASEURL=<http://your-tharstern-host/TharsternAPI>
THARSTERN_EMAIL=<tharstern-login-email>
THARSTERN_PASSWORD=<tharstern-login-password>
THARSTERN_APPID=<tharstern-app-id>
THARSTERN_SALES_REP_REF1=HOU
THARSTERN_TIMEOUT_MS=15000

# ── Pipeline Stages ───────────────────────────────────
ENABLE_THARSTERN_ESTIMATE=true
ENABLE_THARSTERN_JOB=true
ENABLE_HORIZON=true

# ── Horizon API ───────────────────────────────────────
HORIZON_BASEURL=<https://horizon-api.ecicloud.eu>
HORIZON_USER=<horizon-username>
HORIZON_PASS=<horizon-password>
HORIZON_DUMMY_PRODUCT=GELATO_DEFAULT_PRODUCT
HORIZON_COUNTRY_CODE=GB
HORIZON_TIMEOUT_MS=15000

# ── Webhook Authentication ────────────────────────────
ENABLE_WEBHOOK_AUTH=true
WEBHOOK_HMAC_SECRET=<shared-secret-from-gelato>
# WEBHOOK_AUTH_TOKEN=              # alternative to HMAC

# ── Idempotency ──────────────────────────────────────
ENABLE_IDEMPOTENCY=true
# IDEMPOTENCY_STORE and IDEMPOTENCY_REDIS_URL are set
# in docker-compose.yml — do not duplicate them here

# ── Teams Alerts ──────────────────────────────────────
ENABLE_TEAMS_ALERTS=true
TEAMS_WEBHOOK_URL=<power-automate-webhook-url>
TEAMS_NOTIFY_ON_SUCCESS=false

# ── Production Alert Email (SMTP) ────────────────────
ENABLE_PRODUCTION_ALERT_EMAILS=true
PRODUCTION_ALERT_EMAIL_TEST_BANNER=false
SMTP_HOST=<smtp-relay-host>
SMTP_PORT=587
SMTP_USERNAME=<smtp-username>
SMTP_PASSWORD=<smtp-password>
SMTP_FROM_ADDRESS=<sender@example.com>
SMTP_TO_ADDRESS=<recipient@example.com>
SMTP_TIMEOUT_MS=10000

# ── Tharstern Outage/Recovery Emails ─────────────────
ENABLE_THARSTERN_OUTAGE_ALERT_EMAILS=true
THARSTERN_OUTAGE_ALERT_TO_ADDRESS=<ops-email@example.com>
ENABLE_THARSTERN_RECOVERY_ALERT_EMAILS=true
THARSTERN_RECOVERY_ALERT_TO_ADDRESS=<ops-email@example.com>

# ── Manual Job Watcher ───────────────────────────────
THARSTERN_MANUAL_JOB_WATCHER_ENABLED=true
THARSTERN_MANUAL_JOB_WATCHER_INTERVAL_MS=60000
THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN=true
THARSTERN_MANUAL_JOB_TRIGGER_WORD=gimme
THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT=50
THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N=50
# THARSTERN_MANUAL_JOB_API_CREATED_USERNAME=
# THARSTERN_MANUAL_JOB_VERBOSE_SKIP_LOGS=false

# ── Job Timeout Reconciliation ────────────────────────
THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS=3
THARSTERN_JOB_RECONCILE_BACKOFF_MS=1500

# ── Logging ──────────────────────────────────────────
LOG_LEVEL=info
LOG_VERBOSE_PAYLOADS=false
```

> **Do not commit `.env` to Git.** It contains secrets. The `.gitignore` should already exclude it.

See [Environment Variables](environment-variables.md) for a detailed description of every variable.

---

## Starting the Stack

From the project root:

```bash
docker compose up -d --build
```

This will:

1. Build the `gelato-bridge` image from the Dockerfile
2. Pull `redis:7-alpine` and `caddy:2` if not already present
3. Start all three containers in the background

The startup order is enforced by `depends_on`:

```
redis (must be healthy) → gelato-bridge → caddy
```

---

## Verifying the Deployment

### Check Container Status

```bash
docker compose ps
```

Expected output (approximate):

```
NAME             IMAGE            STATUS                   PORTS
gelato-redis     redis:7-alpine   Up (healthy)
gelato-bridge    ...              Up (healthy)
gelato-tls       caddy:2          Up                       0.0.0.0:3100->3100/tcp
```

`gelato-bridge` should show `healthy`. If it shows `unhealthy`, check the logs.

### Check Application Logs

```bash
# Most recent 200 lines from the app
docker compose logs --tail=200 gelato-bridge

# Follow live
docker compose logs -f gelato-bridge
```

You should see:

- `Middleware running on http://localhost:3101`
- No `missing required env vars` errors
- If watcher enabled: `tharstern_manual_job_watcher_started`

### Check Redis

```bash
docker compose logs --tail=50 redis
```

Look for: `Ready to accept connections`

### Check Caddy (TLS)

```bash
docker compose logs --tail=50 caddy
```

Look for: no certificate errors.

### Test the Endpoint

From outside the VM (or using curl on the VM):

```bash
curl -k https://<vm-ip>:3100/healthz
# Expected: {"status":"ok"}

curl -k https://<vm-ip>:3100/readyz
# Expected: {"status":"ok","checks":{...}}
```

### Send a Test Webhook

```bash
node tools/webhook/trigger-test.js
```

Or use curl:

```bash
curl -X POST https://<vm-ip>:3100/gelato-webhook \
  -H "Content-Type: application/json" \
  -d @tests/fixtures/Payload-Test.json
```

---

## Day-to-Day Operations

### Useful Commands

```bash
# Container status
docker compose ps

# App logs (last 200 lines)
docker compose logs --tail=200 gelato-bridge

# Redis logs
docker compose logs --tail=100 redis

# Caddy logs
docker compose logs --tail=100 caddy

# Follow app logs in real time
docker compose logs -f gelato-bridge

# Restart the app only (e.g. after .env change)
docker compose restart gelato-bridge

# Restart everything
docker compose restart

# Stop everything (containers stop, data preserved)
docker compose down

# Stop everything AND delete Redis data (destructive!)
docker compose down -v
```

### Reading Structured Logs

The middleware outputs JSON-structured logs. Key fields:

- `event` — the log event name (e.g. `webhook_received`, `tharstern_estimate_created`)
- `level` — `debug`, `info`, `warn`, `error`
- `requestId` — ties all logs for a single request together (shown as `RequestId` in Teams/email alerts)

Filter for errors:

```bash
docker compose logs gelato-bridge | grep '"level":"error"'
```

Filter by request ID:

```bash
docker compose logs gelato-bridge | grep '"requestId":"abc123"'
```

---

## Deploying Updates

Standard flow:

```bash
# 1. Pull latest code
cd ~/TharsternGelatoMiddleware
git pull

# 2. Review any .env changes needed (check release notes / changelog)

# 3. Rebuild and restart
docker compose up -d --build

# 4. Verify
docker compose ps                      # all healthy?
docker compose logs --tail=50 gelato-bridge  # no errors?
```

The `--build` flag ensures Docker rebuilds the image with the new code. Unchanged layers are cached, so rebuilds are fast.

---

## Mapping Updates (No Code Change)

The `Mappings/` and `Reference_Data/` directories are bind-mounted into the container:

```yaml
volumes:
  - ./Reference_Data:/app/Reference_Data
  - ./Mappings:/app/Mappings
```

This means the files on disk are shared with the container. However, **mappings are loaded once at startup**, so after editing a mapping file you must restart the app container:

```bash
# Edit your mapping file, then:
docker compose restart gelato-bridge
```

No rebuild is needed for mapping-only changes.

---

## Rollback

If a deployment breaks something:

```bash
# Option 1: Check out a known-good commit
git checkout <good-commit-hash>
docker compose up -d --build

# Option 2: Revert the bad commit and push
git revert HEAD
docker compose up -d --build
```

Your `.env` file is not tracked by Git, so rollback does not affect it. If a new env var was added in the bad commit, remove it from `.env` if it causes issues.

---

## Redis and Data Persistence

Redis is configured with:

- **AOF persistence** (`--appendonly yes --appendfsync everysec`) — writes to disk every second
- **Named volume** (`redis-data:/data`) — data survives container restarts and VM reboots

This means idempotency records and manual job watcher checkpoints persist across deployments.

To inspect Redis data:

```bash
docker compose exec redis redis-cli
> KEYS *
> GET <key>
```

To wipe all Redis data (idempotency records, checkpoints):

```bash
docker compose exec redis redis-cli FLUSHALL
```

> **Warning:** Flushing Redis removes all idempotency state. Previously processed webhooks will be treated as new if re-sent.
