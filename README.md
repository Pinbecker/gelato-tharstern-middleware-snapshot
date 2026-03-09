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
node Tools/trigger-test.js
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
  +-- Tharstern API
  |     +-- Create Estimate
  |     +-- (optional) Create Job
  |     +-- (optional) Job updates / SORD write-back
  |
  +-- Horizon API (optional)
        +-- Create OPXML placeholder order
        +-- Lookup created order (SORD)

Teams notifications (optional success/failure alerts)
```

## Key Files

- `src/server.js`: server bootstrap and listener startup.
- `src/app.js`: Express app wiring (middleware + routes).
- `src/routes/webhook-routes.js`: HTTP endpoint definitions.
- `src/controllers/webhook-controller.js`: HTTP controller layer.
- `src/services/webhook-service.js`: orchestration/business flow.
- `src/clients/`: outbound integrations (Tharstern, Horizon, Teams).
- `src/data/reference-data.js`: mapping/reference data load and resolution.
- `server.js` / `app.js` / `horizon-opxml.js`: compatibility wrappers preserving existing entrypoints/import paths.
- `Mappings/`: product/press/paper/size mappings.
- `Reference_Data/`: paper library used for mapping resolution.
- `Tools/`: helper scripts for paper data and webhook testing.
- `tests/`: unit and integration tests.

## Runtime Modes

- Estimate only
- Estimate + job
- Estimate + job + Horizon

Controlled via `ENABLE_THARSTERN_ESTIMATE`, `ENABLE_THARSTERN_JOB`, and `ENABLE_HORIZON`.

## Entrypoint Policy

- `node server.js` is the official startup command.
- `src/server.js` is an internal module and is not intended to be executed directly.
- Root `server.js`, `app.js`, and `horizon-opxml.js` exist as compatibility wrappers.

## Production Baseline

- Enable webhook auth (`ENABLE_WEBHOOK_AUTH=true` with token or HMAC secret).
- Enable idempotency (`ENABLE_IDEMPOTENCY=true`).
- Keep verbose payload logs off in production (`LOG_VERBOSE_PAYLOADS=false`).
- Do not commit live `.env` values.

## Documentation

- [Architecture and behavior](docs/architecture.md)
- [Mapping guide](docs/mapping.md)
- [Deployment and operations](docs/deployment.md)
- [Troubleshooting](docs/troubleshooting.md)

## Naming Note

`package.json` currently uses `name: "tharstern-logic-builder"` while this repository functions as a wider integration service. Consider aligning package/repo naming when convenient.
