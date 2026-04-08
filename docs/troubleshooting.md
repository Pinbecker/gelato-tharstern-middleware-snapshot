# Troubleshooting

Common errors, their causes, and how to fix them. Log events referenced here appear as the `event` field in the middleware's JSON-structured output.

---

## Startup Failures

### `Missing required env vars: ...`

**Cause:** One or more of the four required Tharstern env vars is not set.

**Fix:** Ensure your `.env` file contains:

```env
THARSTERN_BASEURL=...
THARSTERN_EMAIL=...
THARSTERN_PASSWORD=...
THARSTERN_APPID=...
```

Then restart: `docker compose restart gelato-bridge`

### `reference_data_load_failed`

**Cause:** A required mapping file is missing or contains invalid JSON:

- `Mappings/ProductMap.json`
- `Mappings/PressMap.json`
- `Reference_Data/Papers.json`

**Fix:**

1. Check the file exists and is valid JSON: `cat Mappings/ProductMap.json | python3 -m json.tool`
2. If using Docker, confirm the bind mounts are correct in `docker-compose.yml`
3. Restart: `docker compose restart gelato-bridge`

### Redis idempotency store errors on startup

**Cause:** Redis container not running or not reachable.

**Fix:**

```bash
docker compose ps                        # Is redis running?
docker compose logs --tail=50 redis      # Any errors?
docker compose restart redis
docker compose restart gelato-bridge
```

Also verify `IDEMPOTENCY_STORE=redis` and `IDEMPOTENCY_REDIS_URL=redis://redis:6379` are set (these are configured in `docker-compose.yml`).

---

## Mapping Errors

### `Unknown SKU: <sku-name>`

**Cause:** The Gelato `productSku` value is not a key in `Mappings/ProductMap.json`.

**Fix:**

1. Check the incoming payload for the exact `productSku` value
2. Add the SKU to `ProductMap.json` with the correct Tharstern `ProductTypeID` and `Parts`
3. Restart: `docker compose restart gelato-bridge`

### `PART_MAPPING_MISSING`

**Cause:** A part in the Gelato payload has no corresponding `ProductTypePartID` in `ProductMap.json` for that SKU.

**Fix:**

1. Check which part name is missing from the error log
2. Add the part mapping under the relevant SKU in `ProductMap.json`
3. Restart

### `PRESS_MAPPING_MISSING`

**Cause:** A printable part couldn't resolve a `SpecificPress` from `Mappings/PressMap.json`, and at least one other part in the same product did resolve one.

**Fix:**

1. Check the incoming machine name from the error log
2. Add it to `PressMap.json`
3. Restart

### `paper_map_missing_entry`

**Cause:** The Gelato substrate name is not in `Mappings/PaperMap.json`. The middleware falls back to `PAP_DEFAULT`.

**Fix:**

1. Add the substrate name to `PaperMap.json` with the correct `tharsternCode`
2. Restart

### `paper_map_code_not_in_library`

**Cause:** The `tharsternCode` from `PaperMap.json` doesn't exist in `Reference_Data/Papers.json`. Falls back to `PAP_DEFAULT`.

**Fix:**

1. Verify the code is correct in `PaperMap.json`
2. Refresh the paper library: `node tools/paper/fetch-all-papers.js`
3. Restart

### `NO_PRINTING_NOT_SUPPORTED`

**Cause:** A part resolved to `0/0` colour (no printing on either side) where non-printing behavior is not explicitly handled.

**Fix:** Review the product mapping and the incoming payload. This typically indicates a misconfigured product or an edge case that needs a code change.

---

## Tharstern API Errors

### Estimate or job creation fails

**Cause:** Could be invalid credentials, invalid mapped values (size/paper/press IDs that Tharstern doesn't recognize), or Tharstern API downtime.

**Fix:**

1. Check the error log — Tharstern often returns a `Problems` array with specific messages
2. Verify credentials in `.env`
3. Verify the mapped values exist in Tharstern (e.g., the paper code, press ID, product type)

### Job creation timeout + reconciliation

**Cause:** The Tharstern API accepted the job creation but didn't respond within `THARSTERN_TIMEOUT_MS`. The middleware automatically retries lookup via reconciliation.

**Log events:**

- `tharstern_job_timeout_reconciliation_start` — reconciliation has begun
- `tharstern_job_reconciled` — job was found on retry
- `tharstern_job_reconciliation_failed` — couldn't find the job after max attempts

**Fix:** If reconciliation fails, check Tharstern directly to see if the job was created. The idempotency checkpoint prevents duplicate creation on retry.

---

## Horizon Errors

### OPXML `204` but no order found

**Cause:** Horizon accepted the OPXML write (HTTP 204) but the subsequent lookup polling didn't find the order.

**Fix:**

1. Check `HORIZON_LOOKUP_MAX_ATTEMPTS` and `HORIZON_LOOKUP_BACKOFF_MS` — the order may just need more time
2. Verify the `buyersOrderNumber` (customer reference) in logs
3. Check the Horizon dashboard directly
4. Re-send the same webhook — the pre-check will find the existing order and skip duplicate creation

### Horizon product shows 9999.99 price

**Cause:** The `HORIZON_DUMMY_PRODUCT` code doesn't exist in Horizon. The OPXML template uses `<UnitPrice>0.00</UnitPrice>`, but Horizon may substitute a default.

**Fix:** Create the product in Horizon matching your `HORIZON_DUMMY_PRODUCT` env var (e.g., `GELATO_DEFAULT_PRODUCT`). Set its price to 0.00 in Horizon.

---

## Email Errors

### Production alert emails not being sent

**Cause (most common):** `ENABLE_PRODUCTION_ALERT_EMAILS` is not `true`, or SMTP credentials are missing/invalid.

**Fix:**

1. Verify `ENABLE_PRODUCTION_ALERT_EMAILS=true` in `.env`
2. Verify all `SMTP_*` variables are set correctly
3. Check logs for `production_alert_email_failed` events
4. Test SMTP connectivity from the VM

### Outage/recovery emails not being sent

**Cause:** The feature flags are disabled or the watcher isn't running.

**Fix:**

1. Ensure `THARSTERN_MANUAL_JOB_WATCHER_ENABLED=true`
2. Ensure `ENABLE_THARSTERN_OUTAGE_ALERT_EMAILS=true` and/or `ENABLE_THARSTERN_RECOVERY_ALERT_EMAILS=true`
3. Verify `THARSTERN_OUTAGE_ALERT_TO_ADDRESS` is set (or `SMTP_TO_ADDRESS` as fallback)

### Emails have "THIS IS A TEST" banner

**Cause:** `PRODUCTION_ALERT_EMAIL_TEST_BANNER=true` in your `.env`.

**Fix:** Set `PRODUCTION_ALERT_EMAIL_TEST_BANNER=false` and restart.

---

## Idempotency Errors

### Duplicate request returned HTTP `409`

**Cause:** A request with the same idempotency key is currently being processed (`in_progress` state).

**Fix:**

- Wait for the `Retry-After` period and retry
- If the original request is stuck (crashed mid-processing), the lease will expire after `IDEMPOTENCY_LEASE_MS` (default 10 minutes)

### Requests being treated as duplicates unexpectedly

**Cause:** Same Gelato `estimateNumber` was sent twice before the first completed.

**Fix:** This is working as intended. If you need to re-process, either wait for the idempotency TTL to expire (6 hours by default) or manually delete the key from Redis:

```bash
docker compose exec redis redis-cli DEL "idempotency:<key>"
```

---

## Teams Alerts

### Teams alerts not arriving

**Cause:** `ENABLE_TEAMS_ALERTS=false`, or the `TEAMS_WEBHOOK_URL` is invalid/expired.

**Fix:**

1. Set `ENABLE_TEAMS_ALERTS=true`
2. Verify the URL is a valid Power Automate / Incoming Webhook URL
3. Check for `teams_alert_failed` in the logs

---

## Manual Job Watcher

### Watcher not starting

**Cause:** `THARSTERN_MANUAL_JOB_WATCHER_ENABLED` is not `true`.

**Fix:** Set it to `true` in `.env` and restart. Check for `tharstern_manual_job_watcher_started` in the logs.

### Watcher running but not creating Horizon orders

**Cause:** `THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN=true` (the safe default). In dry-run mode, eligible jobs are logged but no action is taken.

**Fix:** Set `THARSTERN_MANUAL_JOB_WATCHER_DRY_RUN=false` when you're ready to go live.

### Watcher logs filling up

**Cause:** Heartbeat or verbose skip logs are too frequent.

**Fix:**

- Increase `THARSTERN_MANUAL_JOB_HEARTBEAT_EVERY_N` (e.g., `50` means log every 50th cycle instead of every cycle)
- Set to `0` to disable heartbeat logs entirely
- Ensure `THARSTERN_MANUAL_JOB_VERBOSE_SKIP_LOGS=false`

---

## General Debugging Tips

1. **Find the request ID** — every request gets a unique `requestId` (shown as `RequestId` in Teams/email alerts). Use it to filter all related logs:
   ```bash
   docker compose logs gelato-bridge | grep '"requestId":"<id>"'
   ```

2. **Enable verbose payloads** (temporarily) — set `LOG_VERBOSE_PAYLOADS=true` to see full request/response bodies. Remember to turn it off after debugging.

3. **Enable debug logging** — set `LOG_LEVEL=debug` for maximum detail. This includes paper resolution traces, heartbeat internals, and more.

4. **Check the test suite** — if unsure whether a change broke something:
   ```bash
   npm test
   ```

5. **Replay a webhook** — re-send the original Gelato payload. With idempotency enabled, previously succeeded requests return the cached response. Delete the Redis key first if you need a fresh run.
