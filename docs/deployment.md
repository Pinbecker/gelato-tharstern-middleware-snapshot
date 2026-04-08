# Deployment and Operations

## Local Development

### Prerequisites

- Node.js 18+
- npm
- Valid mapping/reference data files
- Access to Tharstern/Horizon when testing live integrations

### Start locally

```bash
npm ci
cp .env.example .env
node server.js
```

Send a test webhook:

```bash
node tools/webhook/trigger-test.js
```

Run checks:

```bash
npm run lint
npm test
```

## Docker Compose Deployment

`docker-compose.yml` defines:

- `redis` (durable idempotency store with AOF persistence)
- `gelato-bridge` (Node app on internal port `3101`, healthchecked via `/readyz`)
- `caddy` (TLS termination on `3100`, reverse proxy to app)

Start:

```bash
docker compose up -d --build
```

Logs:

```bash
docker compose logs -f gelato-bridge
docker compose logs -f caddy
```

Stop:

```bash
docker compose down
```

## Production Baseline Settings

Recommended minimum:

```env
ENABLE_WEBHOOK_AUTH=true
ENABLE_IDEMPOTENCY=true
IDEMPOTENCY_STORE=redis
IDEMPOTENCY_REDIS_URL=redis://redis:6379
LOG_VERBOSE_PAYLOADS=false
```

Production email relay settings:

```env
ENABLE_PRODUCTION_ALERT_EMAILS=true
SMTP_HOST=eu-smtp-outbound-1.mimecast.com
SMTP_PORT=587
SMTP_USERNAME=gelato-reports@tbsg.co.uk
SMTP_PASSWORD=<mimecast-relay-password>
SMTP_FROM_ADDRESS=gelato-reports@tbsg.co.uk
SMTP_TO_ADDRESS=print@tbsg.co.uk
SMTP_TIMEOUT_MS=10000
```

The SMTP transport uses STARTTLS on port `587` and requires a successful TLS upgrade before sending.

Optional Tharstern outage alert settings:

```env
ENABLE_THARSTERN_OUTAGE_ALERT_EMAILS=true
THARSTERN_OUTAGE_ALERT_TO_ADDRESS=dcoakes@tbsg.co.uk
ENABLE_THARSTERN_RECOVERY_ALERT_EMAILS=true
THARSTERN_RECOVERY_ALERT_TO_ADDRESS=dcoakes@tbsg.co.uk
```

The manual job watcher sends the outage alert only on the first detected failure in a failure window. A successful Tharstern scan clears the outage state, sends a one-off recovery email if enabled, and allows a later incident to alert again.

Prefer HMAC webhook verification where possible.

## VM Workflow

Typical cycle:

1. `git pull`
2. Validate `.env` and mounted data paths
3. `docker compose up -d --build`
4. Verify health:
   - `docker compose ps` shows `redis`, `gelato-bridge`, `caddy` as running and `gelato-bridge` health as `healthy`
   - `docker compose logs --tail=100 redis` contains `Ready to accept connections`
   - `docker compose logs --tail=200 gelato-bridge` shows startup and no idempotency store errors
5. Run controlled test webhook

For mapping-only updates (with bind mounts), restart app container:

```bash
docker compose restart gelato-bridge
```

## Operational Commands

```bash
docker compose ps
docker compose logs --tail=200 gelato-bridge
docker compose logs --tail=200 redis
docker compose logs --tail=200 caddy
docker compose restart gelato-bridge
docker compose restart caddy
```

## Duplicate Webhook Semantics

- Completed duplicate: HTTP `200` with stored success payload and `duplicate: true`.
- In-progress duplicate: HTTP `409` with `Retry-After` header and `code: IDEMPOTENCY_IN_PROGRESS`.
- Partial failures store checkpoints; retried requests resume from the last completed checkpoint to avoid duplicate estimate/job/horizon creation.

## Rollback

Either:

- checkout/pull known good commit and rebuild, or
- deploy a revert commit

Then:

```bash
docker compose up -d --build
```

Note that VM-local `.env` is not affected by Git rollback.
