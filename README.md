# Gelato → Tharstern → Horizon Middleware

Node.js middleware that receives Gelato order webhooks and creates corresponding estimates and jobs in Tharstern. Optionally, it also creates Horizon OPXML placeholder orders and writes the resulting SORD (Sales Order) reference back to Tharstern, closing the loop between all three systems.

## What This Service Does

1. **Receives** a Gelato webhook (`POST /gelato-webhook`) whenever a new print order is placed.
2. **Maps** the Gelato product/part/paper/press data to Tharstern-compatible values using JSON mapping files.
3. **Creates** a Tharstern estimate (and optionally a job).
4. **Creates** a Horizon OPXML placeholder order (optional) and writes the Horizon SORD reference back to the Tharstern job.
5. **Sends notifications** — Teams messages and/or email alerts — at key points.

## Quick Start (Local Development)

```bash
# 1. Install dependencies
npm ci

# 2. Create your environment file
cp .env.example .env        # then edit .env with your Tharstern credentials

# 3. Start the server
node server.js

# 4. Send a test webhook payload
node tools/webhook/trigger-test.js

# 5. Run linting and tests
npm run lint
npm test
```

> **Note:** You need valid Tharstern API credentials even for local testing. See [Environment Variables](docs/environment-variables.md) for the full list.

## Architecture Overview

```text
Gelato (external)
  │
  │  POST /gelato-webhook
  ▼
┌─────────────────────────────────────────────┐
│  Middleware (Node.js / Express)              │
│                                             │
│  ┌─────────────────────────────────────┐    │
│  │ Webhook Authentication (optional)   │    │
│  │ Idempotency Check (Redis-backed)    │    │
│  │ Payload Validation & Mapping        │    │
│  └─────────────────────────────────────┘    │
│                                             │
│  ┌───────────────┐  ┌──────────────────┐    │
│  │ Tharstern API │  │ Horizon API      │    │
│  │ • Estimate    │  │ • OPXML Order    │    │
│  │ • Job         │  │ • SORD Lookup    │    │
│  │ • SORD Write  │  └──────────────────┘    │
│  └───────────────┘                          │
│                                             │
│  ┌─────────────────────────────────────┐    │
│  │ Notifications                       │    │
│  │ • Teams (success/failure)           │    │
│  │ • SMTP email (production alert)     │    │
│  └─────────────────────────────────────┘    │
│                                             │
│  ┌─────────────────────────────────────┐    │
│  │ Manual Job Watcher (background)     │    │
│  │ Polls Tharstern for manual jobs     │    │
│  │ and optionally creates Horizon      │    │
│  │ orders for them                     │    │
│  └─────────────────────────────────────┘    │
└─────────────────────────────────────────────┘
  │
  ▼
Redis (idempotency store, AOF-persisted)
Caddy (TLS termination, reverse proxy)
```

## Runtime Modes

The pipeline depth is controlled by three flags:

| Mode | Flags | What happens |
|------|-------|--------------|
| Estimate only | `ENABLE_THARSTERN_ESTIMATE=true` | Creates a Tharstern estimate and returns |
| Estimate + Job | `+ ENABLE_THARSTERN_JOB=true` | Also converts the estimate to a job |
| Full pipeline | `+ ENABLE_HORIZON=true` | Also creates a Horizon order and writes SORD back |

## Key Files

| Path | Purpose |
|------|---------|
| `src/server.js` | Server bootstrap, env validation, graceful shutdown |
| `src/app.js` | Express app wiring (middleware + routes) |
| `src/routes/webhook-routes.js` | HTTP endpoint definitions |
| `src/controllers/webhook-controller.js` | HTTP controller layer |
| `src/services/webhook-service.js` | Core business/orchestration logic |
| `src/services/manual-job-watcher.js` | Background poller for manually created Tharstern jobs |
| `src/clients/tharstern-client.js` | Tharstern API client |
| `src/clients/horizon-opxml-client.js` | Horizon OPXML API client |
| `src/clients/email-client.js` | Pooled SMTP email sender |
| `src/clients/teams-client.js` | Teams webhook notifications |
| `src/data/reference-data.js` | Mapping/reference data loader |
| `src/data/idempotency-store.js` | Redis-backed idempotency with checkpoints |
| `src/config/runtime.js` | Centralised env var parsing and defaults |
| `Mappings/` | Product, press, paper, and size mapping JSON files |
| `Reference_Data/` | Paper library data |
| `tests/` | Unit and integration tests (Node.js built-in runner) |
| `tools/` | Utility scripts for debugging, paper audits, webhooks |

Root-level `server.js`, `app.js`, and `horizon-opxml.js` are compatibility wrappers — do not edit them directly.

## Health Endpoints

| Endpoint | Purpose | Checks |
|----------|---------|--------|
| `GET /healthz` | Liveness | Process is up and responding |
| `GET /readyz` | Readiness | Reference data loaded + idempotency store healthy (when enabled) |

Docker Compose uses `/readyz` for health checks. The `gelato-bridge` container shows `healthy`/`unhealthy` in `docker compose ps`.

## Manual Job Watcher

A background poller that runs inside the same process. When enabled, it periodically fetches recent Tharstern jobs and looks for ones created manually (not via the API) that contain a trigger word in `CustomerRef1`. Eligible jobs can then have Horizon orders created automatically.

Key settings:

- `THARSTERN_MANUAL_JOB_WATCHER_ENABLED=true` — starts the poller
- `THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN=true` — log eligible jobs without acting (safe default)
- `THARSTERN_MANUAL_JOB_TRIGGER_WORD=gimme` — the trigger word to look for
- `THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N=50` — log a heartbeat summary every 50 scan cycles (0 = silent)

See [Environment Variables](docs/environment-variables.md) for the full configuration.

## Email Notifications

The middleware can send three types of emails:

1. **Production Alert** — sent when a new Horizon order is confirmed, containing order details for the print team.
2. **Tharstern Outage Detected** — sent on the first failed Tharstern API call in a failure window.
3. **Tharstern Recovery** — sent when API access is restored after an outage.

All emails use a pooled SMTP transport (Nodemailer) and require SMTP credentials to be configured. See [Environment Variables](docs/environment-variables.md#production-alert-email-smtp).

## Idempotency

When `ENABLE_IDEMPOTENCY=true`, every webhook is tracked through Redis with stage checkpoints:

- **New request** → state `received` → `in_progress` → `succeeded` or `failed`
- **Duplicate while in-progress** → HTTP `409` with `Retry-After` header
- **Duplicate after success** → returns stored response with `duplicate: true`
- **Retry after partial failure** → resumes from last completed checkpoint (estimate/job/horizon/write-back)

Redis data survives container restarts — Docker Compose mounts a named volume and uses AOF persistence.

## Graceful Shutdown

On `SIGTERM` or `SIGINT`, the server:

1. Stops the manual job watcher
2. Stops accepting new connections
3. Waits up to 15 seconds for in-flight requests to complete
4. Force-exits if the timeout is reached

## Documentation

- [Architecture and Behavior](docs/architecture.md) — detailed flow, security model, request/response format
- [Environment Variables](docs/environment-variables.md) — complete reference for every env var
- [Deployment and Operations](docs/deployment.md) — step-by-step setup from a blank VM
- [Mapping Guide](docs/mapping.md) — how Gelato products map to Tharstern/Horizon
- [Troubleshooting](docs/troubleshooting.md) — common errors and how to fix them
