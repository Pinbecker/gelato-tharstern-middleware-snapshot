# Environment Variables Reference

Every environment variable used by the middleware, grouped by feature. Variables marked **required** must be set or the server will refuse to start. All others have sensible defaults.

## Tharstern API (required)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `THARSTERN_BASEURL` | **Yes** | — | Base URL of the Tharstern API, e.g. `http://10.1.70.2:80/TharsternAPI` |
| `THARSTERN_EMAIL` | **Yes** | — | Tharstern API login email |
| `THARSTERN_PASSWORD` | **Yes** | — | Tharstern API login password |
| `THARSTERN_APPID` | **Yes** | — | Tharstern API application ID |
| `THARSTERN_SALES_REP_REF1` | No | — | Sales rep code written to job updates (e.g. `HOU`) |
| `THARSTERN_TIMEOUT_MS` | No | `15000` | Timeout in ms for all Tharstern API calls |

## Pipeline Stage Switches

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ENABLE_THARSTERN_ESTIMATE` | No | `true` | Create Tharstern estimates from webhook payloads |
| `ENABLE_THARSTERN_JOB` | No | `true` | Create Tharstern jobs from estimates |
| `ENABLE_HORIZON` | No | `false` | Create Horizon OPXML orders and write SORD back to Tharstern |

## Horizon (OPXML)

Required only when `ENABLE_HORIZON=true`.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `HORIZON_BASEURL` | Conditional | — | Horizon API base URL, e.g. `https://horizon-api.ecicloud.eu` |
| `HORIZON_USER` | Conditional | — | Horizon API username (Basic Auth) |
| `HORIZON_PASS` | Conditional | — | Horizon API password (Basic Auth) |
| `HORIZON_DUMMY_PRODUCT` | Conditional | — | Product code for the OPXML placeholder line (must exist in Horizon, e.g. `GELATO_DEFAULT_PRODUCT`) |
| `HORIZON_COUNTRY_CODE` | No | `GB` | ISO country code for OPXML addresses |
| `HORIZON_TIMEOUT_MS` | No | `15000` | Timeout in ms for Horizon API calls |
| `HORIZON_LOOKUP_MAX_ATTEMPTS` | No | `4` | Max polling attempts when looking up newly created SORD |
| `HORIZON_LOOKUP_BACKOFF_MS` | No | `500` | Delay in ms between SORD lookup attempts |

## Webhook Authentication

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ENABLE_WEBHOOK_AUTH` | No | `false` | Enable authentication on `/gelato-webhook` |
| `WEBHOOK_AUTH_TOKEN` | No | — | Static bearer token for token-based auth |
| `WEBHOOK_HMAC_SECRET` | No | — | Shared secret for HMAC-SHA256 signature verification |

When auth is enabled, the middleware checks HMAC first (if secret is set), then falls back to token. If neither is configured with auth enabled, all requests are rejected.

## Idempotency

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ENABLE_IDEMPOTENCY` | No | `false` | Enable durable idempotency with stage checkpoints |
| `IDEMPOTENCY_STORE` | No | `redis` | Backend: `redis` (production) or `memory` (dev only) |
| `IDEMPOTENCY_REDIS_URL` | No | `redis://redis:6379` | Redis connection URL |
| `IDEMPOTENCY_TTL_MS` | No | `21600000` (6 hours) | How long idempotency records are retained |
| `IDEMPOTENCY_LEASE_MS` | No | `600000` (10 min) | Max time a single request can hold an idempotency lease |
| `IDEMPOTENCY_RETRY_AFTER_SECONDS` | No | `5` | Value returned in `Retry-After` header for in-progress duplicates |

## Teams Alerts

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ENABLE_TEAMS_ALERTS` | No | `false` | Send Teams webhook notifications on success/failure |
| `TEAMS_WEBHOOK_URL` | No | — | Power Automate or Incoming Webhook URL |
| `TEAMS_NOTIFY_ON_SUCCESS` | No | `false` | Also send a Teams message on successful webhooks |
| `ALERT_TIMEOUT_MS` | No | `5000` | Timeout in ms for Teams webhook calls |

## Production Alert Email (SMTP)

Sent when a new Horizon order is confirmed. Requires all SMTP variables when enabled.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ENABLE_PRODUCTION_ALERT_EMAILS` | No | `false` | Enable email alerts for new Horizon orders |
| `ENABLE_MANUAL_TRIGGER_ALERT_EMAILS` | No | `false` | Enable email alerts for Horizon orders created by the manual job watcher |
| `PRODUCTION_ALERT_EMAIL_TEST_BANNER` | No | `false` | Prepend "THIS IS A TEST EMAIL" banner to emails |
| `SMTP_HOST` | Conditional | — | SMTP relay hostname, e.g. `eu-smtp-outbound-1.mimecast.com` |
| `SMTP_PORT` | No | `587` | SMTP port (587 = STARTTLS) |
| `SMTP_USERNAME` | Conditional | — | SMTP login username |
| `SMTP_PASSWORD` | Conditional | — | SMTP login password |
| `SMTP_FROM_ADDRESS` | Conditional | — | Sender email address |
| `SMTP_TO_ADDRESS` | Conditional | — | Recipient email address for production alerts |
| `SMTP_TIMEOUT_MS` | No | `10000` | Timeout in ms for SMTP connections |

## Tharstern Outage/Recovery Email Alerts

Sent by the manual job watcher when it detects Tharstern API failures or recovery.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ENABLE_THARSTERN_OUTAGE_ALERT_EMAILS` | No | `false` | Send email on first Tharstern outage detection |
| `THARSTERN_OUTAGE_ALERT_TO_ADDRESS` | No | Falls back to `SMTP_TO_ADDRESS` | Recipient for outage alerts |
| `ENABLE_THARSTERN_RECOVERY_ALERT_EMAILS` | No | `false` | Send email when Tharstern recovers after an outage |
| `THARSTERN_RECOVERY_ALERT_TO_ADDRESS` | No | Falls back to outage address | Recipient for recovery alerts |

## Manual Job Watcher

Polls Tharstern for manually created jobs and optionally creates Horizon orders for them.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `THARSTERN_MANUAL_JOB_WATCHER_ENABLED` | No | `false` | Enable the polling watcher |
| `THARSTERN_MANUAL_JOB_WATCHER_INTERVAL_MS` | No | `60000` | Polling interval in ms |
| `THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN` | No | `true` | Log eligible jobs but do not create Horizon orders |
| `THARSTERN_MANUAL_JOB_TRIGGER_WORD` | No | `make` | Value in `CustomerRef1` that marks a job as eligible |
| `THARSTERN_MANUAL_JOB_BOOTSTRAP_COUNT` | No | `50` | Number of recent jobs to fetch on first run (before a checkpoint exists) |
| `THARSTERN_MANUAL_JOB_API_CREATED_USERNAME` | No | — | Username string to skip (avoids re-processing API-created jobs) |
| `THARSTERN_MANUAL_JOB_VERBOSE_SKIP_LOGS` | No | `false` | Log every skipped job (noisy, useful for debugging) |
| `THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N` | No | `0` (off) | Log a heartbeat summary every N scan cycles. `0` = silent, `1` = every cycle, `50` = every 50th cycle |

## Job Timeout Reconciliation

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `THARSTERN_JOB_RECONCILE_MAX_ATTEMPTS` | No | `3` | Max retry attempts to find a job after creation timeout |
| `THARSTERN_JOB_RECONCILE_BACKOFF_MS` | No | `1500` | Delay in ms between reconciliation attempts |

## Logging

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `LOG_LEVEL` | No | `info` | Minimum log level: `debug`, `info`, `warn`, `error` |
| `LOG_VERBOSE_PAYLOADS` | No | `false` | Include full request/response payloads in logs |

## Server

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3100` | HTTP listen port (docker-compose overrides to `3101`) |
