<div align="center">
  <h1>@cyanheads/geonames-mcp-server</h1>
  <p><b>Search GeoNames places, walk admin hierarchies, reverse geocode, get postal codes and country info via MCP. STDIO or Streamable HTTP.</b>
  <div>8 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.2.2-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/geonames-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/geonames-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/geonames-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/geonames-mcp-server/releases/latest/download/geonames-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22geonames-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fgeonames-mcp-server%22%5D%2C%22env%22%3A%7B%22GEONAMES_USERNAME%22%3A%22your_geonames_username%22%7D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://geonames.caseyjhand.com/mcp](https://geonames.caseyjhand.com/mcp)

</div>

---

## Overview

The [GeoNames](https://www.geonames.org/) gazetteer: 13M+ places worldwide, linked into an administrative tree from continent to neighborhood. Search places, read full records, walk the admin hierarchy, reverse geocode coordinates, look up postal codes, and read country facts.

### Tools

| Tool | Description |
|:---|:---|
| `geonames_search_places` | Search places by name, country, admin division code, feature class or code, population tier, and bounding box |
| `geonames_get_place` | Full record for one `geonameId`: admin chain, timezone, elevation, alternate names, postal codes, external identifiers |
| `geonames_get_hierarchy` | Parent chain from Earth and the continent down to the feature |
| `geonames_get_children` | Direct children of a feature in the administrative, tourism, or dependency tree |
| `geonames_reverse_geocode` | Country and admin subdivisions (or the ocean) for a coordinate, plus the nearest places or features and an optional timezone |
| `geonames_find_postal_codes` | Postal codes by code, by place name, or near a coordinate |
| `geonames_get_countries` | Country facts: ISO and FIPS codes, `geonameId`, capital, population, area, languages, currency, bordering countries, calling code, TLD, postal-code format and regex |
| `geonames_list_reference` | Feature classes, feature codes, and the countries with postal-code data |

## Capability reference

### `geonames_search_places` <sub>tool</sub>

- `query` (up to 200 characters) compared per `match`: `name_required` (default), `any_field`, `exact_name`, or `name_prefix`; typographic quotes and dashes are normalized (and in `name_required`/`any_field`, query operators `! / ;` become spaces and `&` becomes `and`), with at most one zero-hit fallback retry for modifier apostrophes, backticks, double quotes, or non-English ampersands. Filters: `countries` (up to 10, by ISO alpha-2, alpha-3, or numeric code), `adminCode1`–`adminCode4`, `featureClasses`, `featureCodes` (up to 20), `cities` (`cities1000` / `cities5000` / `cities15000`), and `boundingBox` (`west` above `east` crosses the 180° meridian, and the notice gives the longitude span). A call needs `query` or one of `countries`, `featureClasses`, `featureCodes`, `boundingBox`
- A listed country also returns the territories GeoNames files under it (`GB` also returns IM, GG, JE, and GS), each place under its own `countryCode`; the notice names any country on the page that `countries` does not list
- `adminCode1`–`adminCode4` search inside an admin division by its GeoNames code, as `geonames_search_places`, `geonames_get_place`, and `geonames_reverse_geocode` return it in `adminLevels` (`countries: ["US"], adminCode1: "TX", featureCodes: ["AIRP"]` lists Texas airports). Codes are case-insensitive and zero padding counts (`02`, not `2`); they are not ISO 3166-2 or postal codes (Bavaria is `02`, not `BY`). Each needs exactly one country, and levels 2–4 need `adminCode1`
- `limit` at least 1 (default 10), held to 1,000 per call with a notice when more remain; `offset` 0–5000; `orderBy` `relevance`, `population` (largest first), or `elevation` (highest recorded `elevationInMeters` first, not SRTM3 DEM — unrecorded features sort behind lower recorded ones, with a notice when higher features may appear later; cannot be combined with `match: name_prefix`; omitted uses GeoNames' own order); `nameLanguage` (2- or 3-letter ISO 639 code or `local`) localizes `name`, `countryName`, `adminName1`, and `adminLevels[].name` while `toponymName` stays default
- Each row carries `adminLevels` (levels 1–5 with codes, names, and `geonameId`s, alongside `adminCode1`, `adminName1`, and `iso3166_2`) plus optional `elevationInMeters` (recorded) and `demElevationInMeters` (SRTM3 DEM); returns `totalCount`, `effectiveQuery`, and `nextOffset`
- `featureClasses`, `featureCodes`, and `cities` (class P only) intersect: with both lists set, each code's class must be listed and each listed class needs a code; beside `cities`, only class P and its codes. Anything else fails as `feature_filter_mismatch`
- Fails before any request with `query_or_filter_required`, `query_required`, `unknown_country_code`, `unknown_feature_code`, `admin_code_unscoped`, `feature_filter_mismatch`, `invalid_bounding_box`, or `elevation_order_unsupported`

---

### `geonames_get_place` <sub>tool</sub>

- One `geonameId`; an unknown id returns `found: false` with `guidance`
- Returns `adminLevels` 1–5 (code, name, `geonameId`), timezone (UTC offsets on 1 January and 1 July), bounding box, recorded and DEM elevation, population, Wikipedia URL, `alternateNames` (with preferred, short, colloquial, and historic flags plus historical `from`/`to` date spans), `postalCodes`, `links`, and `identifiers` (IATA, ICAO, FAA, Transport Canada, UN/LOCODE, Wikidata, NUTS, LAU, UIC station number, US GEOID)
- The timezone is the zone GeoNames associates with the record. On a record with no country (an ocean, a sea, a continent) a notice says so and gives the `geonames_reverse_geocode` call for the time at its coordinates
- `postalCodes` lists the codes GeoNames links to the feature, which can be fewer than `geonames_find_postal_codes` returns for the place
- `nameLanguages` (up to 20 tags; `zh` also matches `zh-CN`) filters `alternateNames` only

---

### `geonames_get_hierarchy` <sub>tool</sub>

- One `geonameId`, with optional `nameLanguage` (2- or 3-letter ISO 639 code or `local`) to localize `name` on each ancestor (`toponymName` stays default); `chain` runs from Earth and its continent through the country and admin divisions down to the feature, skipping levels it does not sit under
- Each level carries `geonameId`, feature class and code, country and first-level codes, coordinates, and population; an unknown id returns `found: false`

---

### `geonames_get_children` <sub>tool</sub>

- `hierarchy`: `administrative` (default), `tourism` (islands, coasts, and their municipalities; almost all in Spain), or `dependency` (a country's dependent territories). Children are mostly admin divisions (class A) and populated places (class P); continents and coasts are class L, islands class T
- Optional `nameLanguage` (2- or 3-letter ISO 639 code or `local`) localizes `name` and `adminName1` while `toponymName` stays default, so `nameContains` matches either form; for `tourism` and `dependency`, the secondary administrative comparison omits `lang` to reuse one cached administrative list across languages
- GeoNames answers a `tourism` or `dependency` request with the administrative children when the feature has no such tree. The tool compares the two lists and sets `sameAsAdministrative`, with a notice, when they match; the rows stay, since a real tree can match too
- Fetches up to 1,000 children per parent once and caches them, so `nameContains`, `limit` (at least 1, default 100, held to 1,000 per call with a notice when more remain), and `offset` cost no extra credits; a notice says when GeoNames lists more. A `nameContains` with no letter or digit fails before any request as `name_contains_unsearchable`
- An unknown id returns `found: false`; a leaf returns an empty `children` list with a notice

---

### `geonames_reverse_geocode` <sub>tool</sub>

- `lat` / `lng` resolve to `country` and `adminLevels` (down to ADM5, each with its `geonameId` and ISO 3166-2 subdivision code where one exists) or, offshore, the `ocean`. When no country or ocean matches (such as a border lake, polar area, or unmapped area), the notice suggests `featureCodes: ["LK"]` with `nearbyLimit` above 0 or a bounding-box search; when a country matches with empty `adminLevels` at the point, it points to `geonames_get_children`
- `coastalBufferKm` (0–50, default 0) matches the nearest country within that distance when none contains the point, for harbor, pier, and shoreline fixes; a buffered match carries `country.distanceInKm`, and the nearby and timezone lookups keep the exact point
- `nearby` lists the nearest populated places (`nearbyLimit` at least 0, default 5, held to 499 per call with a notice when more lie within the radius; `radiusKm` up to 300, default 20; optional `cities` tier) or, when `featureClasses` / `featureCodes` is set, the nearest features of that type; `nearbyKind` says which. `featureClasses` and `featureCodes` intersect
- When more than 499 lie within the radius, the notice prints the `geonames_search_places` call, with a `boundingBox` enclosing the radius, that lists them, up to the search's 6,000-row reach. The search returns rows by relevance, not distance, so read every page and keep the rows within `radiusKm`
- Fails before any request with `conflicting_filters` (`cities` with a feature filter), `unknown_feature_code`, or `feature_filter_mismatch` (a code whose class is not listed, or a listed class with no code)
- `includeTimezone` adds the IANA id, UTC offsets, local time, sunrise, and sunset (offsets only offshore, where both dates are reported at the standard offset)

---

### `geonames_find_postal_codes` <sub>tool</sub>

- `mode`: `code` (needs `postalCode`), `place_name` (needs `placeName`), or `nearby` (needs `lat` and `lng`; `radiusKm` up to 30, default 10); a missing required field, or an `offset` above 0 in `nearby`, fails as `mode_fields_mismatch`
- `countries` filter works in all modes (`code`, `place_name`, and `nearby`), by ISO alpha-2, alpha-3, or numeric code (the 250 country codes plus the retired `AN`, `CS`, and `YU`; any other, such as `EL` or `ZZZ`, fails as `unknown_country_code`). In `nearby`, GeoNames can still prepend the query point's own polygon-resolved postal area at distance 0 even when `countries` excludes it; the tool keeps row 1 and flags it in the notice
- A listed country also returns the territories GeoNames files under it (`GB` also returns IM, JE, and GG), each postal code under its own `countryCode`; the notice names any country on the page that `countries` does not list
- `placeName` matches GeoNames' local spellings (such as `Praha` for `Prague`): typographic quotes and dashes are normalized (with at most one zero-hit fallback retry, and `postalCode` normalizes typographic dashes to `-`), and when an English exonym misses or returns mismatched places at `offset` 0, a notice suggests `geonames_search_places` with `nameLanguage: "local"`
- `limit` at least 1 (default 10), held to 499 per call with a notice when more remain; `code` and `place_name` page with `offset` 0–5000 and return `nextOffset` while more rows remain below offset 5000; GeoNames reports no total, so `truncated` says whether more rows exist, never how many
- Covers 122 countries; Ireland returns only Eircode routing keys and Malta only letter prefixes
- Admin codes on postal rows come from the postal dataset and can differ from the gazetteer's (Bavaria is `BY` here, `02` in search), so they are not `geonames_search_places` filters

---

### `geonames_get_countries` <sub>tool</sub>

- Up to 250 `countries` by ISO alpha-2, alpha-3, or numeric code, a `continent`, `nameContains`, or no filter for all 250; `limit` at least 1 (default 50), held to 250 per call, with `offset`; a `nameContains` with no letter or digit fails before any request as `name_contains_unsearchable`
- Rows carry ISO and FIPS codes, `geonameId` (the starting point for `geonames_get_children`), capital, population, area, continent, languages, currency, bordering countries (`neighbours`), calling code (`phoneCode`), internet TLD (`tld`), postal-code format and regex (`postalCodeRegex`), and GeoNames' bounding box for the country (a rectangle that can take in neighboring land and leave out outlying territory); unknown codes land in `notFound`

---

### `geonames_list_reference` <sub>tool</sub>

- `topic`: `feature_classes` (9), `feature_codes` (684, filterable by `featureClass`), or `postal_countries` (122, with each country's code range and count); `featureClass` with another topic fails as `filter_not_applicable`
- `nameContains`, `limit` at least 1 (default 100, held to 700 per call, which fits every topic), and `offset`; feature classes and codes are bundled and spend no credits. A `nameContains` with no letter or digit fails before any request as `name_contains_unsearchable`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

GeoNames-specific:

- Data from [GeoNames](https://www.geonames.org/), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/): results you pass on must credit GeoNames. This server is independent of GeoNames.
- Per-account pacing at 1,000 requests an hour, with a cooldown after a quota error that holds only that account
- Responses are cached across callers: searches for 1 hour, timezones never, every other lookup for 24 hours. A cache hit spends no credit
- Forgiving inputs: alpha-3 and numeric country codes, `UK` for `GB`, and `FL` for `LI`. The server also accepts forms its advertised schemas leave out (a comma-joined string for a list, other casings of enums and codes, a `P.PPLC` class prefix, a geonames.org URL or a JSON integer for a `geonameId`, extra spaces in a postal code, `username` for `geonamesUsername`), but the tool descriptions offer only the canonical forms, since a client that validates arguments refuses the rest

Agent-friendly output:

- Typed failure reasons separate the caller's account (`caller_account_rejected`) from the operator's (`server_account_rejected`), a spent quota (`quota_exhausted`, with `data.window` of `hour`, `day`, `week`, or `local`), and a value GeoNames rejected (`upstream_rejected_parameter`)
- Unknown ids return `found: false` with `guidance` rather than an error; empty or partial pages carry a `notice` naming the next `offset` or the filter to loosen
- GeoNames placeholders for "none" (`population: 0`, empty admin names, `geonameId: 0`) are dropped rather than reported as facts

Known limitations:

- **Shared quota on a shared deployment.** All callers without their own username share the server account's 1,000 credits an hour. A burst of reverse geocodes (up to 7 credits each) can exhaust it, and GeoNames does not say when the window resets.
- **Search and postal searches reach only offset 5000** on the free tier. A search page holds at most 1,000 rows (reachable up to its 6,000th row), and a postal search page holds at most 499 rows (reachable up to its 5,499th row). Nearby postal lookups do not page: they return the nearest 499, which in a dense city covers little ground (under 0.5 km in central London).
- **Children cap at 1,000 per parent.**
- **Postal data covers 122 countries.** Ireland and Malta return only code prefixes. In polygon-resolved areas (such as US, CA, MX, and PR), nearby lookups place the first row at the query point (distance 0) rather than the postal-code centroid, and can still prepend it even when `countries` excludes that country. Postal places are stored under local spellings (`Praha` for `Prague`), so English exonyms can miss or return partial matches.
- **Nearby radius tops out at 300 km** for places and features and 30 km for postal codes, GeoNames' free-tier ceilings.
- **Coastal points can resolve to the ocean without a buffer.** By default only a country that contains the point matches, so a harbor or shoreline point just outside the outline returns the sea while its nearby places are on land. Set `coastalBufferKm` (up to 50) to match the nearest country instead; in a strait that can be either shore.
- **Microstates and enclaves can resolve to the surrounding country.** A point inside Vatican City returns Italy.
- **Nearest populated places include sections and historical places.** In a dense city the nearest rows are often `PPLX` quarters or `PPLH` former districts; each row's `featureCode` says which. `cities` restricts to places above a population tier, but a city section (`PPLX`) with its own population passes it.
- **Offshore timezones are offsets only.** No IANA id, local time, sunrise, or sunset is available at sea, and both dated offsets are the standard offset (open water has no DST).
- **A place record's timezone is GeoNames' association, not a lookup at its coordinates.** On a record with no country it can be far off (South Pacific Ocean carries Pacific/Tongatapu, +13), and a country-bearing record can still carry another country's zone, as some Antarctic seas do. `geonames_reverse_geocode` with `includeTimezone` gives the time at a point.
- **`exact_name` matches alternate and historical names**, so a result's `name` can differ from the query: "Springfield" can return Plattsburg or Palmyra, MO.
- **Data is community-edited and provided "as is".** Many features have no recorded population or elevation (so `orderBy: "elevation"` sorts unrecorded features behind lower recorded ones).

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http geonames-mcp-server https://geonames.caseyjhand.com/mcp
```

A call that passes no `geonamesUsername` spends the hosted instance's GeoNames account, whose 1,000 credits an hour are shared by every such caller. Pass your own `geonamesUsername` to spend your account's quota instead.

Or run it locally:

```sh
claude mcp add geonames-mcp-server -e GEONAMES_USERNAME=your_geonames_username -- npx -y @cyanheads/geonames-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "geonames-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/geonames-mcp-server"],
      "env": { "GEONAMES_USERNAME": "your_geonames_username" }
    }
  }
}
```

Create a free [GeoNames account](https://www.geonames.org/login), then enable free web services on its [account page](https://www.geonames.org/manageaccount); GeoNames rejects calls from an account until they are enabled. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

Every GeoNames call spends credits from a GeoNames account. `GEONAMES_USERNAME` is the server's account: a free GeoNames account with free web services enabled on its account page. Every tool also takes `geonamesUsername`, so a caller on a shared deployment can spend their own account instead of the server's. When neither is set, calls fail with `username_required`; only the bundled `feature_classes` and `feature_codes` topics of `geonames_list_reference` work without an account.

A free account gets 1,000 credits an hour and 10,000 a day. Cached lookups spend nothing.

| Tool | Credits per call |
|:---|:---|
| `geonames_search_places` | 1 (2 when a zero-hit fallback retry runs for typographic quotes, modifier apostrophes, backticks, or non-English ampersands, unless cached) |
| `geonames_get_place`, `geonames_get_hierarchy` | 1 |
| `geonames_get_children` | 1; 2 for `tourism` or `dependency` when the parent's administrative list is not cached |
| `geonames_find_postal_codes` | 1 (`code`, `place_name`; +1 for a zero-hit `placeName` fallback retry or `offset > 0` probe when needed, unless cached); 2 (`nearby`); any mode with `countries` adds 1 for the postal coverage list when no postal code matches `countries` at offset 0 (unless cached) |
| `geonames_reverse_geocode` | 1 for containment (with or without `coastalBufferKm`), plus 3 for nearest populated places or 4 for nearest features, 1 for the ocean when no country contains the point or lies within the buffer, and 1 for the timezone |
| `geonames_get_countries` | 1 a day; the country table is cached |
| `geonames_list_reference` | 0 for `feature_classes` and `feature_codes`; 1 a day for `postal_countries` |

| Variable | Description | Default |
|:---|:---|:---|
| `GEONAMES_USERNAME` | GeoNames account used when a call passes no `geonamesUsername`. Free at geonames.org; enable free web services on its account page. | none |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. `.env.example` and the Docker image set `stateless`. | `auto` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<app-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name: a GeoNames username is removed under `geonamesUsername`, `username`, or any near-miss key with a `user` or `account` word. | `false` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/geonames-mcp-server.git
  cd geonames-mcp-server && bun install
  cp .env.example .env   # set GEONAMES_USERNAME
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http   # listens at http://localhost:3010/mcp
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -e GEONAMES_USERNAME=your_geonames_username -p 3010:3010 ghcr.io/cyanheads/geonames-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/geonames-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "-e", "GEONAMES_USERNAME=your_geonames_username", "ghcr.io/cyanheads/geonames-mcp-server:latest"]`. To build locally, `docker build -t geonames-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: server instructions, tool registration, GeoNames service setup and teardown. |
| `src/config` | `GEONAMES_USERNAME` parsing and validation with Zod. |
| `src/mcp-server/tools` | The eight tool definitions (`*.tool.ts`) and the inputs they share (`shared-inputs.ts`). |
| `src/services/geonames` | GeoNames service: fetch boundary, status mapping, retry, per-account pacing, response cache, parsers, and the bundled feature-code, country-code, and country-supplement tables. |
| `src/utils` | Inline-text sanitizer for GeoNames-authored and caller-echoed text in `format()` output and the enrichment trailer renders. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |
| `docs/design.md` | Design notes: tool surface, credential model, upstream behavior. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools in `src/mcp-server/tools/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
