# Mapping Guide

The middleware translates Gelato product data into Tharstern-compatible values using JSON mapping files. This guide explains each mapping file, how lookups work, and how to add new products.

---

## Mapping Files

| File | Required | Purpose |
|------|----------|---------|
| `Mappings/ProductMap.json` | **Yes** | Maps Gelato SKUs → Tharstern product types and parts |
| `Mappings/PressMap.json` | **Yes** | Maps Gelato machine names → Tharstern press IDs |
| `Mappings/PaperMap.json` | No | Maps Gelato substrate names → Tharstern paper codes |
| `Mappings/SizeMap.json` | No | Maps Gelato finished size names → Tharstern size strings |
| `Reference_Data/Papers.json` | **Yes** | Full Tharstern paper library (used to validate paper codes) |

All files are loaded **once at startup**. After editing any file, restart the container:

```bash
docker compose restart gelato-bridge
```

---

## Product Mapping (`ProductMap.json`)

This is the core mapping file. Each key is a Gelato `productSku` string.

### Structure

```json
{
  "flat-products": {
    "ProductTypeID": "abc-123",
    "Parts": {
      "cover": "part-id-1"
    }
  },
  "stitched-book": {
    "ProductTypeID": "def-456",
    "Parts": {
      "cover": "part-id-2",
      "text": "part-id-3"
    }
  }
}
```

### How It Works

1. The middleware reads `productSku` from the Gelato payload.
2. It looks up the SKU in `ProductMap.json`.
3. If the SKU is missing → request fails with `Unknown SKU`.
4. For each part in the payload, it maps the Gelato part name to a Tharstern `ProductTypePartID`.
5. If any part has no mapping → request fails with `PART_MAPPING_MISSING`.

### Supported SKUs

Current `ProductMap.json` contains:

| SKU | Description |
|-----|-------------|
| `banner` | Banners |
| `board` | Board products |
| `calendars` | Calendars |
| `coil-bound-book` | Coil/spiral bound books |
| `die-cut` | Die-cut items |
| `envelope` | Envelopes |
| `flat-products` | Flat sheets, flyers, business cards |
| `folded-leaflets` | Folded leaflets/brochures |
| `hardback-casebound-books` | Hardback casebound books |
| `merchandise` | Merchandise items |
| `notepads` | Notepads |
| `pull-up-banner` | Pull-up/roller banners |
| `pur-softback-books` | PUR-bound softback books |
| `stitched-book` | Saddle-stitched booklets |
| `vinyl` | Vinyl products |
| `wire-o-bound-book` | Wire-O bound books |

### Adding a New Product

1. Get the Gelato SKU string from the webhook payload (look at `productSku`).
2. Find the corresponding Tharstern `ProductTypeID` in Tharstern.
3. List all Gelato parts the product can have, and find each Tharstern `ProductTypePartID`.
4. Add an entry to `ProductMap.json`.
5. Restart the container.

---

## Size Mapping (`SizeMap.json`)

Optional file that maps human-readable Gelato size names to Tharstern size strings.

### How It Works

1. If `finishedSize` in the payload is `"Custom Size"` → the middleware uses `finishedWidth` and `finishedHeight` directly.
2. Otherwise, it checks `SizeMap.json` for a match.
3. If no match → falls back to using the raw `finishedSize` string.

### Example Entry

```json
{
  "A4": "210x297",
  "A5": "148x210"
}
```

---

## Paper Mapping (`PaperMap.json` + `Papers.json`)

### How It Works

For each part in the payload:

1. Read the `substrateName` from the Gelato part.
2. Look up the substrate in `PaperMap.json` → get the `tharsternCode`.
3. Find that code in `Reference_Data/Papers.json` to get the full paper record.
4. Send the matched paper code to Tharstern.

If any step fails:

- Missing in `PaperMap.json` → logged as `paper_map_missing_entry`, falls back to `PAP_DEFAULT`
- Code not in `Papers.json` → logged as `paper_map_code_not_in_library`, falls back to `PAP_DEFAULT`

### Example `PaperMap.json` Entry

```json
{
  "Silk 150gsm": { "tharsternCode": "SLK150" },
  "Uncoated 120gsm": { "tharsternCode": "UNC120" }
}
```

### Updating the Paper Library

The paper library (`Reference_Data/Papers.json`) should mirror what's configured in Tharstern. Use the audit tool to check for mismatches:

```bash
node tools/paper/audit-papers.js
```

---

## Press Mapping (`PressMap.json`)

Maps Gelato machine names to Tharstern-specific press identifiers.

### Machine Lookup Order

For each part, the middleware checks these fields in order:

1. Part-level `print` machine
2. Part-level `prepress` machine
3. Product-level `print` machine
4. Product-level `prepress` machine

The first non-empty value found is looked up in `PressMap.json`.

### Press Consistency Rule

If **any** part in the product resolves a `SpecificPress`, then **all printable parts** must also resolve one. If a printable part can't resolve a press, the request fails with `PRESS_MAPPING_MISSING`.

### Example `PressMap.json` Entry

```json
{
  "Ricoh Pro C9200": "PRESS_RICOH_C9200",
  "HP Indigo 12000": "PRESS_HP_INDIGO_12K"
}
```

---

## Special Mapping Rules

### Notepad Backing Board

When `backingBoardIncluded=yes` on a notepad product, the middleware automatically appends a non-printing part for the backing board. No special mapping is needed — it uses a predetermined part ID.

### Non-Printing Parts (0/0 Colour)

Parts that resolve to `0/0` colour (no printing on either side) currently throw `NO_PRINTING_NOT_SUPPORTED`, except for paths with explicitly handled non-printing behavior (e.g. notepad backing boards).

### Page Count

The middleware calculates page count as:

- `leaves × 2` (preferred)
- Falls back to `pageCount` from the payload

---

## Debugging Mappings

If a webhook fails due to mapping issues:

1. Check the error log for the specific failure (`Unknown SKU`, `PART_MAPPING_MISSING`, `PRESS_MAPPING_MISSING`).
2. Look at the incoming payload to see what values Gelato sent.
3. Add/fix the relevant mapping entry.
4. Restart: `docker compose restart gelato-bridge`
5. Re-send the webhook.
