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

- `server.js`: process entrypoint, startup, and listener.
- `app.js`: webhook route, validation, mapping, Tharstern pipeline, idempotency.
- `horizon-opxml.js`: Horizon OPXML integration.
- `Mappings/`: product/press/paper/size mappings.
- `Reference_Data/`: paper library used for mapping resolution.
- `Tools/`: helper scripts for paper data and webhook testing.
- `tests/`: unit and integration tests.

## Runtime Modes

- Estimate only
- Estimate + job
- Estimate + job + Horizon

Controlled via `ENABLE_THARSTERN_ESTIMATE`, `ENABLE_THARSTERN_JOB`, and `ENABLE_HORIZON`.

## Production Baseline

- Enable webhook auth (`ENABLE_WEBHOOK_AUTH=true` with token or HMAC secret).
- Enable idempotency (`ENABLE_IDEMPOTENCY=true`).
- Keep verbose payload logs off in production (`LOG_VERBOSE_PAYLOADS=false`).
- Do not commit live `.env` values.

## Documentation

- [Architecture and behavior](readme/architecture.md)
- [Mapping guide](readme/mapping.md)
- [Deployment and operations](readme/deployment.md)
- [Troubleshooting](readme/troubleshooting.md)

## Naming Note

`package.json` currently uses `name: "tharstern-logic-builder"` while this repository functions as a wider integration service. Consider aligning package/repo naming when convenient.
