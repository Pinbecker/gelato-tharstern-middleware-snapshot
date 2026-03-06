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
node Tools/trigger-test.js
```

Run checks:

```bash
npm run lint
npm test
```

## Docker Compose Deployment

`docker-compose.yml` defines:

- `gelato-bridge` (Node app on internal port `3101`)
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
LOG_VERBOSE_PAYLOADS=false
```

Prefer HMAC webhook verification where possible.

## VM Workflow

Typical cycle:

1. `git pull`
2. Validate `.env` and mounted data paths
3. `docker compose up -d --build`
4. Check logs and run controlled test webhook

For mapping-only updates (with bind mounts), restart app container:

```bash
docker compose restart gelato-bridge
```

## Operational Commands

```bash
docker compose ps
docker compose logs --tail=200 gelato-bridge
docker compose logs --tail=200 caddy
docker compose restart gelato-bridge
docker compose restart caddy
```

## Rollback

Either:

- checkout/pull known good commit and rebuild, or
- deploy a revert commit

Then:

```bash
docker compose up -d --build
```

Note that VM-local `.env` is not affected by Git rollback.
