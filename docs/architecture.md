# Architecture and Behavior

## Service Summary

The middleware is a Node.js / Express application that bridges three systems:

- **Gelato** — sends order webhooks
- **Tharstern** — receives estimates, jobs, and SORD write-backs
- **Horizon** — receives OPXML placeholder orders (optional)

It exposes three HTTP endpoints:

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/gelato-webhook` | POST | Receive Gelato order payloads |
| `/healthz` | GET | Liveness probe (process up) |
| `/readyz` | GET | Readiness probe (data loaded, Redis healthy) |

## Webhook Processing Flow

When a `POST /gelato-webhook` arrives, the middleware executes these steps in order:

```text
1. Parse JSON body
2. Authenticate request (if ENABLE_WEBHOOK_AUTH=true)
   ├─ HMAC-SHA256 signature check (if WEBHOOK_HMAC_SECRET set)
   └─ Bearer token check (if WEBHOOK_AUTH_TOKEN set)
3. Acquire idempotency lease (if ENABLE_IDEMPOTENCY=true)
   ├─ New key      → acquire lease, continue
   ├─ Succeeded    → return stored response (duplicate: true)
   ├─ In-progress  → return 409 + Retry-After
   └─ Failed       → resume from last checkpoint
4. Validate payload
   ├─ Check payload.estimate[0] exists
   ├─ Check payload.estimate[0].products[0] exists
   └─ Check payload.customer.accountIdentifier is not blank
5. Map product data
   ├─ Resolve product SKU → Tharstern ProductTypeID (ProductMap.json)
   ├─ Resolve parts → ProductTypePartIDs (ProductMap.json)
   ├─ Resolve paper substrate → paper code (PaperMap.json + Papers.json)
   ├─ Resolve press/machine → SpecificPress (PressMap.json)
   └─ Resolve size (SizeMap.json or raw dimensions)
6. Create Tharstern estimate (if ENABLE_THARSTERN_ESTIMATE=true)
   └─ Optionally attach estimate note from metadata
7. Create Tharstern job (if ENABLE_THARSTERN_JOB=true)
   └─ Includes timeout reconciliation (retries to find job on timeout)
8. Create Horizon OPXML order (if ENABLE_HORIZON=true)
   ├─ Pre-check: skip if order already exists by customerReference
   ├─ POST OPXML → expect 204
   ├─ Bounded polling to look up new SORD
   ├─ Send production alert email (if ENABLE_PRODUCTION_ALERT_EMAILS=true)
   └─ Write SORD reference back to Tharstern job
9. Return JSON response
10. Send Teams notification (if ENABLE_TEAMS_ALERTS=true)
    └─ Fire-and-forget (does not affect response)
```

## Manual Job Watcher Flow

A separate background loop runs inside the same process:

```text
1. Start polling (if THARSTERN_MANUAL_JOB_WATCHER_ENABLED=true)
2. Every INTERVAL_MS:
   a. Fetch recent jobs from Tharstern API
   b. Filter out:
      ├─ Jobs created by the API itself (by username)
      ├─ Jobs without the trigger word in CustomerRef1
      └─ Jobs already processed (checkpoint tracking)
   c. For each eligible job:
      ├─ DRY_RUN=true  → log only
      └─ DRY_RUN=false → create Horizon order + write back SORD
   d. Update checkpoint (last-seen timestamp)
   e. Optionally log heartbeat (every Nth cycle)
3. On Tharstern API failure:
   ├─ First failure → send outage email (if enabled)
   └─ Recovery after failure → send recovery email (if enabled)
```

## Startup Sequence

When `node server.js` runs:

1. Load `.env` via dotenv
2. Validate required env vars (`THARSTERN_BASEURL`, `THARSTERN_EMAIL`, `THARSTERN_PASSWORD`, `THARSTERN_APPID`)
3. Warn if webhook auth is disabled
4. Initialize idempotency store (connect to Redis if enabled)
5. Load mapping and reference data files from disk
6. Start manual job watcher (if enabled)
7. Begin listening on `PORT`

## Graceful Shutdown

On `SIGTERM` or `SIGINT`:

1. Stop the manual job watcher
2. Stop accepting new HTTP connections
3. Wait up to 15 seconds for in-flight requests
4. Force-exit if timeout is reached

## Request Format

The middleware processes:

- `payload.estimate[0]` — first estimate in the array
- `payload.estimate[0].products[0]` — first product of that estimate
- `payload.customer.accountIdentifier` — **required** (blank = validation failure)
- Every product part must map to a Tharstern `ProductTypePartID`

## Response Format

Successful response includes:

```json
{
  "estimateId": "...",
  "estimateRef": "...",
  "jobId": "...",
  "jobNo": "...",
  "horizonResult": { "status": "created", "sordRef": "..." }
}
```

- `jobId`/`jobNo` are `null` when `ENABLE_THARSTERN_JOB=false`
- `horizonResult.status` is `"skipped"` when Horizon is disabled or `"already_exists"` when a duplicate order was found

When idempotency is enabled:

| Scenario | HTTP Status | Response |
|----------|-------------|----------|
| New request, success | 200 | Full response |
| Duplicate, previously succeeded | 200 | Stored response + `duplicate: true` |
| Duplicate, currently in-progress | 409 | `{ code: "IDEMPOTENCY_IN_PROGRESS" }` + `Retry-After` header |
| Retry after partial failure | 200 | Resumes from last checkpoint |

## Security Model

### Webhook Authentication

Three modes, chosen by environment variables:

| Mode | Config | Behavior |
|------|--------|----------|
| Disabled | `ENABLE_WEBHOOK_AUTH=false` | All requests accepted |
| HMAC | `WEBHOOK_HMAC_SECRET=<secret>` | SHA-256 signature in header |
| Token | `WEBHOOK_AUTH_TOKEN=<token>` | Bearer token in Authorization header |

When auth is enabled, HMAC is checked first. If no HMAC secret is set, it falls back to token. If neither is configured with auth enabled, all requests are rejected.

### Transport Security

Caddy handles TLS termination on port `3100` using supplied certificates. The Node app listens on `3101` internally (plain HTTP within the Docker network).

## Email Notifications

### Production Alert Email

Sent after a new Horizon order is confirmed. Contains:

- Gelato estimate number
- Tharstern estimate reference and job number
- Horizon SORD reference

Uses a pooled SMTP transport (Nodemailer, `pool: true, maxConnections: 3`). The transport is created once and reused. A `PRODUCTION_ALERT_EMAIL_TEST_BANNER=true` flag prepends a "THIS IS A TEST" banner.

### Outage / Recovery Emails

The manual job watcher monitors Tharstern API health:

- **Outage email**: sent on the **first** failed API call in a failure window. No repeat alerts until recovery.
- **Recovery email**: sent when the first successful call follows a failure window.

Both use the same pooled SMTP transport.

## Infrastructure Components

| Component | Image | Purpose |
|-----------|-------|---------|
| `gelato-bridge` | `node:24-bookworm-slim` | The middleware application |
| `redis` | `redis:7-alpine` | Idempotency store (AOF persistence + named volume) |
| `caddy` | `caddy:2` | TLS termination + reverse proxy |

## Known Technical Constraints

- External API calls happen synchronously within the request lifecycle (no background job queue).
- Mappings and paper data are loaded once at startup — changes require a container restart.
- Readiness check validates local prerequisites only (data + Redis), not downstream availability of Tharstern, Horizon, Teams, or SMTP.
- `webhook-service.js` is a large single module (~1930 lines) containing all orchestration logic. This is a maintainability concern flagged for future refactoring but does not affect reliability.
