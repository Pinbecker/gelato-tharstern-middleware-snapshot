# Mapping Guide

## Mapping Files

- `Mappings/ProductMap.json`
- `Mappings/PressMap.json`
- `Mappings/PaperMap.json` (optional)
- `Mappings/SizeMap.json` (optional)
- `Reference_Data/Papers.json`

## Supported Product SKUs

Current `ProductMap.json` keys:

- `banner`
- `board`
- `calendars`
- `coil-bound-book`
- `die-cut`
- `envelope`
- `flat-products`
- `folded-leaflets`
- `hardback-casebound-books`
- `merchandise`
- `notepads`
- `pull-up-banner`
- `pur-softback-books`
- `stitched-book`
- `vinyl`
- `wire-o-bound-book`

If a SKU is missing from product map, the request fails with `Unknown SKU`.

## Product Mapping

`ProductMap.json` maps each Gelato `productSku` to:

- Tharstern `ProductTypeID`
- `Parts` mappings from Gelato part name -> Tharstern `ProductTypePartID`

If any incoming part cannot be mapped to a `ProductTypePartID`, the request fails with `PART_MAPPING_MISSING`.

## Size Mapping

- If `finishedSize` exists and is not `Custom Size`, the service checks `SizeMap.json` first and then falls back to raw size string.
- For `Custom Size`, it sends `Width` from `finishedWidth` and `Depth` from `finishedHeight`.

## Paper Mapping

For each part, the middleware reads substrate `substrateName` and:

1. Finds exact key in `PaperMap.json`.
2. Reads mapped `tharsternCode`.
3. Finds matching paper code in `Reference_Data/Papers.json`.
4. Sends matched paper code to Tharstern.

Fallback is `PAP_DEFAULT` with warning logs when mapping/library matching fails.

## Press Mapping

Machine lookup preference:

1. Part-level `print`
2. Part-level `prepress`
3. Product-level `print`
4. Product-level `prepress`

If any part has `SpecificPress`, all printable parts must resolve one, or the request fails with `PRESS_MAPPING_MISSING`.

## Special Rules

- Notepad backing board: appends a non-printing part when `backingBoardIncluded=yes`.
- Colour `0/0` parts currently throw `NO_PRINTING_NOT_SUPPORTED` (except special non-printing handling paths).
- Page count prefers `leaves * 2` and falls back to `pageCount`.
