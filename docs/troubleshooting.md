# Troubleshooting

## `reference_data_load_failed`

Cause:

- missing or invalid `Reference_Data/Papers.json`
- missing required mappings (`ProductMap.json`, `PressMap.json`)

Fix:

- restore/validate files
- restart middleware

## `Unknown SKU: ...`

Cause:

- missing SKU mapping in `Mappings/ProductMap.json`

Fix:

- add SKU mapping
- restart middleware

## `PRESS_MAPPING_MISSING`

Cause:

- one or more printable parts could not resolve `SpecificPress`

Fix:

- inspect incoming machine names
- add aliases to `Mappings/PressMap.json`
- restart middleware

## `PART_MAPPING_MISSING`

Cause:

- one or more incoming product parts had no `ProductTypePartID` mapping in `Mappings/ProductMap.json`

Fix:

- add missing part mappings under the relevant product SKU in `ProductMap.json`
- restart middleware

## `paper_map_missing_entry` / `paper_map_code_not_in_library`

Cause:

- substrate mapping missing or mapped code not present in `Papers.json`

Fix:

- update `PaperMap.json`
- refresh paper library data
- re-run paper audit tools

## `NO_PRINTING_NOT_SUPPORTED`

Cause:

- part resolved to `0/0` colour where non-printing behavior is not handled

Fix:

- review mapping logic and intended non-print behavior

## Tharstern estimate/job creation failures

Cause:

- invalid credentials
- invalid map values (size/paper/press)
- upstream API issues

Fix:

- inspect middleware logs
- inspect Tharstern `Problems` list when returned

## Horizon OPXML `204` but no order found

Cause:

- accepted write but lookup by `customerReference` stayed empty through bounded polling attempts

Fix:

- verify generated `buyersOrderNumber`
- validate Horizon lookup/filter behavior for environment
- re-send the same webhook after Horizon order visibility catches up; pre-check now prevents duplicate OPXML posting when an order already exists

## Teams alerts not arriving

Cause:

- `ENABLE_TEAMS_ALERTS=false`
- invalid/unreachable `TEAMS_WEBHOOK_URL`

Fix:

- verify flag + URL
- inspect `teams_alert_failed` logs

## Duplicate request returned HTTP `409`

Cause:

- request with the same idempotency key is currently `in_progress`

Fix:

- retry after the `Retry-After` value
- check current stage in logs (`IDEMPOTENCY_IN_PROGRESS`)

## Redis idempotency store errors on startup

Cause:

- Redis container not running/healthy
- invalid `IDEMPOTENCY_REDIS_URL`

Fix:

- `docker compose ps` and confirm `redis` is running
- inspect `docker compose logs redis`
- verify `.env` / Compose overrides for `IDEMPOTENCY_STORE` and `IDEMPOTENCY_REDIS_URL`
