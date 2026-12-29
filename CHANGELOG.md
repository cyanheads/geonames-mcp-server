# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-12-28 · ⚠️ Breaking

Raises tool page caps, enriches place and country records, normalizes typographic queries, adds nearby postal country filtering and local-spelling guidance, and adopts mcp-ts-core 0.13.29 input coercion.

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-12-23

Adds elevation ordering and elevation fields on geonames_search_places, nameLanguage across search, children, and hierarchy tools, full adminLevels on search rows, and opt-in usage reports.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-11-15

geonames_search_places accepts a boundingBox with west above east as crossing the 180° meridian, geonames_reverse_geocode prints one such box when a full nearby page's radius meets the meridian, and the Country line of a continent record names the missing country.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-29

Publishes the geonames-guide agent skill over MCP, prints the search call that lists a full nearby page, notes the timezone of countryless records, rejects nameContains with no letter or digit, and keeps URLs as written in content[].

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-10-18

Over-cap limits are clamped with a notice, postal searches page with offset, a full page reports truncation only when more rows exist, enrichment text stays raw in structuredContent, search filters by admin code, and country filters reject codes GeoNames files nothing under.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-10-01

Feature filters GeoNames can never match now fail before the request, reverse geocoding gains an opt-in coastal buffer, and country filters accept alpha-3 and numeric codes.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-10-01

First published release — eight GeoNames tools for place search, full place records, admin hierarchies and children, reverse geocoding, postal codes, country facts, and reference vocabulary, spending the server's GeoNames account or the caller's own.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-09-29

Unpublished project scaffold from @cyanheads/mcp-ts-core — no package was released under this version.
