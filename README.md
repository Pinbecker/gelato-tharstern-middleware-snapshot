# Gelato -> Tharstern -> Horizon Middleware

Node.js middleware that accepts Gelato webhooks, creates Tharstern estimates/jobs, optionally creates Horizon OPXML orders, and writes Horizon SORD references back to Tharstern.

## Quick Start (Local)

```bash
npm ci
cp .env.example .env
node server.js
```

Send a test payload:

```bash
node tools/webhook/trigger-test.js
```

Run checks:

```bash
npm run lint
npm test
```

## Architecture (High Level)

```text
Gelato
  |
  | webhook (POST /gelato-webhook)
  v
Middleware (Node / Express)
  |
  +-- Redis (durable idempotency + stage checkpoints)
  |
  +-- Tharstern API
  |     +-- Create Estimate
  |     +-- (optional) Create Job
  |     +-- (optional) Job updates / SORD write-back
  |
  +-- Horizon API (optional)
        +-- Create OPXML placeholder order
        +-- Lookup created order (SORD)

Teams notifications (optional success/failure alerts)
SMTP production alert email (optional, after confirmed Horizon order creation)
```

## Key Files

- `src/server.js`: server bootstrap and listener startup.
- `src/app.js`: Express app wiring (middleware + routes).
- `src/routes/webhook-routes.js`: HTTP endpoint definitions.
- `src/controllers/webhook-controller.js`: HTTP controller layer.
- `src/services/webhook-service.js`: orchestration/business flow.
- `src/clients/`: outbound integrations (Tharstern, Horizon, Teams).
- `src/data/reference-data.js`: mapping/reference data load and resolution.
- `src/data/idempotency-store.js`: durable idempotency backend (Redis) with checkpoint persistence.
- `server.js` / `app.js` / `horizon-opxml.js`: compatibility wrappers preserving existing entrypoints/import paths.
- `Mappings/`: product/press/paper/size mappings.
- `Reference_Data/`: paper library used for mapping resolution.
- `tools/`: helper scripts for paper data and webhook testing.
- `tests/`: unit and integration tests.

## Runtime Modes

- Estimate only
- Estimate + job
- Estimate + job + Horizon

Controlled via `ENABLE_THARSTERN_ESTIMATE`, `ENABLE_THARSTERN_JOB`, and `ENABLE_HORIZON`.

## Health Endpoints

- `GET /healthz`: liveness (process/server up)
- `GET /readyz`: readiness (reference data loaded, and idempotency store healthy when idempotency is enabled)

## Entrypoint Policy

- `node server.js` is the official startup command.
- `src/server.js` is an internal module and is not intended to be executed directly.
- Root `server.js`, `app.js`, and `horizon-opxml.js` exist as compatibility wrappers.

## Production Baseline

- Enable webhook auth (`ENABLE_WEBHOOK_AUTH=true` with token or HMAC secret).
- Enable idempotency (`ENABLE_IDEMPOTENCY=true`).
- Use Redis-backed idempotency in production (`IDEMPOTENCY_STORE=redis`).
- Keep verbose payload logs off in production (`LOG_VERBOSE_PAYLOADS=false`).
- Enable production email only after SMTP relay settings are populated (`ENABLE_PRODUCTION_ALERT_EMAILS=true`).
- Do not commit live `.env` values.

## Docker Health State

- `docker-compose.yml` now includes a `gelato-bridge` healthcheck against `/readyz`.
- Deployment flow is unchanged: `git pull` then `docker compose up -d --build`.
- After deploy, run `docker compose ps` to confirm service health (`healthy`/`unhealthy`).

## Durable Idempotency Behavior

- Webhook state is persisted as `received` -> `in_progress` -> `succeeded` / `failed`.
- The idempotency record is acquired before any downstream side effects.
- Duplicate while `in_progress` returns `409` + `Retry-After` with `code: IDEMPOTENCY_IN_PROGRESS`.
- Duplicate after `succeeded` returns stored success payload with `duplicate: true`.
- Checkpoints are persisted for estimate/job/horizon/write-back so retries resume instead of creating duplicates.

## Documentation

- [Architecture and behavior](docs/architecture.md)
- [Mapping guide](docs/mapping.md)
- [Deployment and operations](docs/deployment.md)
- [Troubleshooting](docs/troubleshooting.md)

## Naming Note

`package.json` currently uses `name: "tharstern-logic-builder"` while this repository functions as a wider integration service. Consider aligning package/repo naming when convenient.
