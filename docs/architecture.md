# Architecture and Behavior

## Service Summary

The middleware exposes:

- `POST /gelato-webhook`
- `GET /healthz` (liveness)
- `GET /readyz` (readiness)

It receives a Gelato payload, maps it to Tharstern, and optionally extends the flow into Horizon.

## High-Level Flow

1. Receive webhook.
2. Optionally authenticate webhook (token or HMAC).
3. Optionally enforce durable idempotency (Redis-backed state + lease).
4. Validate payload and map first estimate/product.
5. Create Tharstern estimate.
6. Optionally add estimate note from metadata.
7. Optionally create/update Tharstern job.
8. Optionally create Horizon OPXML order, send a production email, and write back SORD to Tharstern.
9. Return JSON response.
10. Optionally send Teams alerts.

## Runtime Modes

- Estimate only
- Estimate + job
- Estimate + job + Horizon

Controlled by:

- `ENABLE_THARSTERN_ESTIMATE`
- `ENABLE_THARSTERN_JOB`
- `ENABLE_HORIZON`

## Request Notes

The current implementation processes:

- `payload.estimate[0]`
- `payload.estimate[0].products[0]`
- `payload.customer.accountIdentifier` is required (missing/blank fails validation)
- every incoming product part must map to a Tharstern part ID (missing mappings fail validation)

## Response Notes

Typical success response includes:

- `estimateId`, `estimateRef`
- `jobId`, `jobNo` (null when job stage is disabled)
- `horizonResult` (skipped or created details)

When idempotency is enabled:

- completed duplicate -> returns stored success payload plus `duplicate: true`
- in-flight duplicate -> returns HTTP `409` with `code: "IDEMPOTENCY_IN_PROGRESS"` and `Retry-After`
- retry after partial failure -> resumes from persisted stage checkpoints
- failed requests are classified as retryable or terminal: correctable business-input validation failures are retryable, auth/security failures are terminal

When Horizon is enabled:

- the service checks existing orders by `customerReference` (`buyersOrderNumber`) before posting OPXML
- after OPXML `204`, it performs bounded lookup polling before treating lookup as failed
- production email is sent only for newly created Horizon orders after the lookup confirms creation with `200`/`201`
- the production email body includes `payload.estimateNumber`, `estimateRef`, `jobNo`, and `horizonResult.sordRef`

## Security Model

Webhook auth supports:

- disabled mode (`ENABLE_WEBHOOK_AUTH=false`)
- token mode (`WEBHOOK_AUTH_TOKEN`)
- HMAC mode (`WEBHOOK_HMAC_SECRET`)

If auth is enabled but no secret/token is configured, requests fail.

## Known Technical Constraints

- External API calls are still synchronous in request lifecycle (no background queue yet).
- Mappings and paper data are loaded at startup only.
- Readiness intentionally checks only local prerequisites (reference data + idempotency store health when enabled), not live downstream availability of Tharstern/Horizon/Teams/SMTP.
