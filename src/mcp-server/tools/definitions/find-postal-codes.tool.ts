/**
 * @fileoverview geonames_find_postal_codes — postal codes by code or place name
 * (`postalCodeSearchJSON`, 1 credit, paged by offset) or near a coordinate
 * (`findNearbyPostalCodesJSON`, 2 credits), both cached a day. A `limit` above 499 is held to
 * 499, and each call asks for one row past the page, which alone says whether more remain.
 * @module mcp-server/tools/definitions/find-postal-codes.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { logger, withExtra } from '@cyanheads/mcp-ts-core/utils';
import {
  blankAsUnset,
  clampedLimitInput,
  clampLimit,
  countriesInput,
  geonamesUsernameInput,
  latInput,
  lngInput,
  lowerCased,
  normalizeUpstreamQuery,
  offsetInput,
  TYPOGRAPHIC_DASHES,
  USERNAME_ALIASES,
  unknownCountryCodes,
  unlistedCountriesFragment,
} from '@/mcp-server/tools/shared-inputs.js';
import { type GeoNamesAccount, getGeoNamesService } from '@/services/geonames/geonames-service.js';
import type { PostalCode } from '@/services/geonames/types.js';
import { reasonOf } from '@/services/geonames/upstream-errors.js';
import { renderNotice, tableCell } from '@/utils/inline-text.js';

const MODES = ['code', 'place_name', 'nearby'] as const;

/**
 * The most rows one call returns; a larger `limit` is held to it. Leaves room for the
 * one-row lookahead (`maxRows=500`, GeoNames' free-tier ceiling and 2-credit tier).
 */
const MAX_LIMIT = 499;

/** GeoNames' free service pages postal searches no further than `startRow=5000` (status 14 beyond). */
const MAX_OFFSET = 5000;

/** GeoNames' free-tier ceiling on the nearby postal radius (status 24 beyond). */
const MAX_RADIUS_KM = 30;

/** Countries GeoNames holds only as code prefixes: Ireland's Eircode routing keys, Malta's letter prefixes. */
const PREFIX_ONLY = new Set(['IE', 'MT']);

/** Single-character foldings not decomposed by NFKD, applied after lower-casing. */
const FOLD_SPECIAL = new Map<string, string>([
  ['ß', 'ss'],
  ['æ', 'ae'],
  ['œ', 'oe'],
  ['ł', 'l'],
  ['ø', 'o'],
  ['đ', 'd'],
  ['ð', 'd'],
  ['ı', 'i'],
]);

/** Characters mapped by {@link FOLD_SPECIAL}. */
const FOLD_SPECIAL_CHARS = /[ßæœłøđðı]/g;

/** Combining marks stripped after NFKD decomposition. */
const COMBINING_MARKS = /\p{M}+/gu;

/** German, Nordic, and French digraphs collapsed after NFKD mark stripping. */
const UMLAUT_DIGRAPHS = /[aou]e/g;

/** Alphanumeric tokens in a folded place name. */
const ALPHANUMERIC_TOKENS = /[\p{L}\p{N}]+/gu;

/** Whether a token contains at least one Unicode letter. */
const HAS_LETTER = /\p{L}/u;

/** Notice fragment emitted in mode `place_name` at offset 0 when no returned `placeName` matches the query. */
const LOCAL_SPELLING_MISMATCH_NOTICE =
  'No place on this page is spelled like the query. GeoNames stores postal places under local spellings (such as Praha for Prague), so partial or admin-name matches can be incomplete; if you searched a translated name, find the local spelling with geonames_search_places (nameLanguage "local") and retry.';

/** Local-spelling advice appended to generic zero-hit notices at offset 0 when `placeName` is set. */
const LOCAL_SPELLING_ZERO_HIT_ADVICE =
  'GeoNames stores postal places under local spellings (such as Praha for Prague); if you searched a translated name, find the local spelling with geonames_search_places (nameLanguage "local") and retry.';

/**
 * Folds a postal place name or query for local-spelling comparison:
 * lower-case, map `ß`→`ss`, `æ`→`ae`, `œ`→`oe`, `ł`→`l`, `ø`→`o`, `đ`/`ð`→`d`, `ı`→`i`,
 * NFKD-decompose and strip combining marks, then collapse `ae`→`a`, `oe`→`o`, `ue`→`u`.
 */
export function foldForPostalMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(FOLD_SPECIAL_CHARS, (char) => FOLD_SPECIAL.get(char) ?? char)
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .replace(UMLAUT_DIGRAPHS, (pair) => pair[0] ?? pair);
}

/**
 * Whether a non-empty returned page has no `placeName` containing any significant query
 * word as a substring after {@link foldForPostalMatch} on both sides. Keeps query tokens
 * of length ≥ 3 with a letter, falling back to all tokens only if none qualifies; skips
 * the check (`false`) when the query has no alphanumeric tokens or the page is empty.
 */
export function placeNameMismatchesPage(
  query: string,
  postalCodes: readonly Pick<PostalCode, 'placeName'>[],
): boolean {
  if (postalCodes.length === 0) return false;
  const rawTokens = foldForPostalMatch(query).match(ALPHANUMERIC_TOKENS);
  if (rawTokens === null) return false;
  const uniqueTokens = [...new Set(rawTokens)];
  const significant = uniqueTokens.filter((token) => token.length >= 3 && HAS_LETTER.test(token));
  const kept = significant.length > 0 ? significant : uniqueTokens;
  return !postalCodes.some(({ placeName }) => {
    const folded = foldForPostalMatch(placeName);
    return kept.some((token) => folded.includes(token));
  });
}

/**
 * The requested countries GeoNames holds no postal data for, read from the cached
 * coverage list. The list only shapes a zero-hit notice, so a failed lookup returns
 * none and logs at debug through the process logger (`ctx.log` reaches the client)
 * instead of failing a search that succeeded. A cancelled call still cancels.
 */
async function uncoveredCountries(
  countries: readonly string[],
  account: GeoNamesAccount,
  ctx: Context,
): Promise<string[]> {
  try {
    const coverage = await getGeoNamesService().postalCountries(account, ctx);
    const covered = new Set(coverage.map(({ countryCode }) => countryCode));
    return [...new Set(countries)].filter((code) => !covered.has(code));
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    logger.debug(
      'Postal coverage lookup failed; the zero-hit notice skips the coverage check.',
      withExtra(ctx, {
        reason: reasonOf(error),
        code: error instanceof McpError ? error.code : undefined,
        payer: account.source,
      }),
    );
    return [];
  }
}

/** "Name (code) ISO x" from whichever parts are present; "Not available" when none is. */
const division = (name?: string, code?: string, iso?: string): string =>
  [name && tableCell(name), code && `(code ${tableCell(code)})`, iso && `ISO ${tableCell(iso)}`]
    .filter(Boolean)
    .join(' ') || 'Not available';

export const findPostalCodesTool = tool('geonames_find_postal_codes', {
  title: 'Find GeoNames postal codes',
  description:
    'Look up postal codes in the GeoNames postal database (122 countries): mode code resolves a postal code to its place, admin names, and centroid; mode place_name finds postal codes for a place name; both page with offset, up to 5000; mode nearby lists postal codes within radiusKm (up to 30 km) of a coordinate, nearest first. Ireland returns only Eircode routing keys and Malta only the letter prefix; the United Kingdom (GB), Canada, and the Netherlands hold both full codes and their outward or district prefixes. Check coverage with geonames_list_reference topic postal_countries. Costs 1 GeoNames credit (2 for nearby); a code or place_name lookup adds 1 credit when a zero-hit placeName fallback retry or offset > 0 probe runs (unless cached), and any mode with countries adds 1 credit to read the postal coverage list when no postal code matches countries at offset 0 (unless cached). Repeat lookups are cached.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    mode: lowerCased(z.enum(MODES)).describe(
      'What to look up. code: the place for postalCode (required). place_name: the postal codes of placeName (required). nearby: postal codes around lat and lng (both required; offset not accepted).',
    ),
    postalCode: blankAsUnset(
      z.preprocess(
        (value: unknown) =>
          typeof value === 'string'
            ? value.replace(TYPOGRAPHIC_DASHES, '-').replace(/\s+/g, ' ').toUpperCase()
            : value,
        z
          .string()
          .regex(/^[A-Z0-9][A-Z0-9 -]{0,11}$/)
          .optional(),
      ),
    ).describe(
      'Postal code to resolve, such as 98101, SW1A 1AA, or K1A 0A1: capital letters, digits, spaces, and hyphens, up to 12 characters. Required in mode code; in mode place_name it narrows the match; not used in mode nearby.',
    ),
    placeName: blankAsUnset(z.string().max(100).optional()).describe(
      'Place name to find postal codes for, up to 100 characters. GeoNames stores postal places under local spellings (such as Praha for Prague) and matches against place, admin, and country names, so an English exonym can miss codes or return none; find the local spelling with geonames_search_places (nameLanguage "local"). Required in mode place_name; in mode code it narrows the match; not used in mode nearby.',
    ),
    lat: latInput
      .optional()
      .describe('Latitude in decimal degrees, -90 to 90. Required in mode nearby.'),
    lng: lngInput
      .optional()
      .describe('Longitude in decimal degrees, -180 to 180. Required in mode nearby.'),
    radiusKm: z
      .number()
      .positive()
      .max(MAX_RADIUS_KM)
      .default(10)
      .describe(
        "Search radius in kilometres for mode nearby, above 0 and at most 30 (GeoNames' free-tier limit). Default 10.",
      ),
    countries: countriesInput.describe(
      "Countries to look up postal codes in: ISO 3166-1 codes, up to 10, as a list: alpha-2 (US, GB, DE), alpha-3 (USA, GBR, DEU), or three-digit numeric (840, 826, 276), each sent to GeoNames as alpha-2. UK is accepted for GB and FL for LI. A listed country also returns the territories GeoNames files under it (GB also returns IM, JE, and GG), each postal code's countryCode naming its own country. Accepted in all modes; in mode nearby, GeoNames may still prepend the query point's own polygon-resolved postal area at distance 0 even when countries excludes it.",
    ),
    limit: clampedLimitInput(MAX_LIMIT, 10),
    offset: offsetInput(MAX_OFFSET).describe(
      'Postal codes to skip before the first one returned, 0 to 5000. Default 0. Modes code and place_name only; pass the nextOffset of the previous page to read the next one.',
    ),
    geonamesUsername: geonamesUsernameInput,
  }),
  inputAliases: USERNAME_ALIASES,
  output: z.object({
    mode: z.enum(MODES).describe('The lookup mode that ran.'),
    postalCodes: z
      .array(
        z
          .object({
            postalCode: z.string().describe('The postal code, as GeoNames stores it.'),
            placeName: z.string().describe('Place the postal code serves.'),
            countryCode: z.string().describe('ISO 3166-1 alpha-2 country code.'),
            adminCode1: z
              .string()
              .optional()
              .describe(
                "First-order admin division code (state, province) as the postal dataset records it, which can differ from the gazetteer code geonames_search_places filters on: DE 80331 carries BY here, where the gazetteer codes Bavaria 02. Not a geonames_search_places filter; for the gazetteer codes, call geonames_reverse_geocode at the row's lat and lng.",
              ),
            adminName1: z.string().optional().describe('First-order admin division name.'),
            adminCode2: z
              .string()
              .optional()
              .describe(
                'Second-order admin division code (county, district) as the postal dataset records it, which can differ from the gazetteer code (Greater London rows carry 11609024, GLA, or E99999999). Not a geonames_search_places filter.',
              ),
            adminName2: z.string().optional().describe('Second-order admin division name.'),
            adminCode3: z
              .string()
              .optional()
              .describe(
                'Third-order admin division code as the postal dataset records it. Not a geonames_search_places filter.',
              ),
            adminName3: z.string().optional().describe('Third-order admin division name.'),
            iso3166_2: z
              .string()
              .optional()
              .describe(
                'ISO 3166-2 code of the first-order admin division, subdivision part only: MO, not US-MO. Not sent in mode nearby.',
              ),
            lat: z
              .number()
              .optional()
              .describe(
                "Latitude of the postal code's centroid in decimal degrees. In mode nearby, a distance-0 first row carries the query point itself where GeoNames resolves the containing postal area from polygons (such as US, CA, MX, and PR). Absent when GeoNames sent none.",
              ),
            lng: z
              .number()
              .optional()
              .describe(
                "Longitude of the postal code's centroid in decimal degrees; same caveat as lat. Absent when GeoNames sent none.",
              ),
            distanceInKm: z
              .number()
              .optional()
              .describe(
                'Distance from the query point in kilometres. Mode nearby only; absent when GeoNames sent none.',
              ),
          })
          .describe('One postal code.'),
      )
      .describe('Matching postal codes on this page; nearest first in mode nearby.'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        "Offset of the next page in modes code and place_name; absent on the last page, in mode nearby, and once offset is 5000. Capped at 5000, the last offset GeoNames' free service accepts, so that page can repeat rows of this one.",
      ),
  }),
  enrichment: {
    truncated: z
      .boolean()
      .describe(
        'True when more postal codes remain past this page; in mode nearby, more lie within radiusKm.',
      ),
    shown: z.number().describe('Postal codes returned on this page.'),
    cap: z.number().describe('The limit applied: limit as given, or 499 when it asked for more.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance: the placeName spelling sent when normalized or retried, why nothing matched (including local-spelling advice when placeName is set) or nothing lies at offset, how to reach the postal codes past this page (naming a limit held to 499), when row 1 in mode nearby is the query point rather than a match for countries, which postal codes on the page lie in countries that countries does not list, and in mode place_name at offset 0 when no returned placeName is spelled like the query (suggesting retrying with the local spelling).',
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'mode_fields_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A field the mode requires is missing, or offset above 0 in mode nearby. The message names the field.',
      recovery:
        'Supply the fields the chosen mode needs (code: postalCode; place_name: placeName; nearby: lat and lng, without offset) and call geonames_find_postal_codes again.',
      severity: 'notice',
    },
    {
      reason: 'unknown_country_code',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A countries entry, once mapped to alpha-2, is none of the 250 country codes or the retired AN, CS, and YU: an alpha-2 such as EL or EU, or an unassigned alpha-3 or numeric code.',
      recovery:
        'Find the country with geonames_get_countries (nameContains matches its name), then call again with its alpha-2, alpha-3, or numeric code.',
      severity: 'notice',
    },
    {
      reason: 'username_required',
      code: JsonRpcErrorCode.Unauthorized,
      when: "Neither geonamesUsername nor the server's GEONAMES_USERNAME supplies a GeoNames account.",
      recovery:
        'Call the tool again with geonamesUsername set to a free GeoNames account that has web services enabled, or ask the operator to set GEONAMES_USERNAME.',
      severity: 'notice',
      thrownBy: 'service',
    },
    {
      reason: 'caller_account_rejected',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'GeoNames rejected the caller-supplied geonamesUsername (unknown user, or free web services not enabled).',
      recovery:
        "Enable free web services for that account on its GeoNames account page, or call the tool again without geonamesUsername to use the server's account.",
      severity: 'notice',
      thrownBy: 'service',
    },
    {
      reason: 'server_account_rejected',
      code: JsonRpcErrorCode.ConfigurationError,
      when: "GeoNames rejected the server's GEONAMES_USERNAME.",
      recovery:
        'The operator must set GEONAMES_USERNAME to a registered account with free web services enabled; until then call the tool again with geonamesUsername set to your own account.',
      thrownBy: 'service',
    },
    {
      reason: 'quota_exhausted',
      code: JsonRpcErrorCode.RateLimited,
      when: "GeoNames reported the account's hourly, daily, or weekly credit limit spent, or this server's pacer for the account shed the call.",
      recovery:
        "Wait for the window named in the message before calling again, or call again with a different GeoNames account: pass geonamesUsername, or omit it to use the server's.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected_parameter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'GeoNames rejected a value the schema let through; the message carries its text.',
      recovery:
        'Correct the value named in the message and call again; geonames_list_reference lists valid feature classes, feature codes, and postal coverage.',
      severity: 'notice',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { mode, postalCode, placeName, lat, lng, countries, offset } = input;
    const { applied: limit, fragment: clampFragment } = clampLimit(input.limit, MAX_LIMIT);
    ctx.enrich({ truncated: false, shown: 0, cap: limit });
    if (mode === 'code' && postalCode === undefined) {
      throw ctx.fail('mode_fields_mismatch', 'mode code needs postalCode.');
    }
    if (mode === 'place_name' && placeName === undefined) {
      throw ctx.fail('mode_fields_mismatch', 'mode place_name needs placeName.');
    }
    let point: { lat: number; lng: number } | undefined;
    if (mode === 'nearby') {
      if (lat === undefined || lng === undefined) {
        const missing = [lat === undefined && 'lat', lng === undefined && 'lng'].filter(Boolean);
        throw ctx.fail('mode_fields_mismatch', `mode nearby needs ${missing.join(' and ')}.`);
      }
      if (offset > 0) {
        throw ctx.fail(
          'mode_fields_mismatch',
          'mode nearby takes no offset: it always returns the nearest postal codes first. Call again without offset.',
        );
      }
      point = { lat, lng };
    }
    const unknownCountries = unknownCountryCodes(countries);
    if (unknownCountries !== undefined) {
      const { message, ...offending } = unknownCountries;
      throw ctx.fail('unknown_country_code', message, offending);
    }

    const service = getGeoNamesService();
    const account = service.resolveAccount(input.geonamesUsername);
    const normalizedPlace =
      !point && placeName !== undefined
        ? normalizeUpstreamQuery(placeName, { rewriteOperators: false })
        : undefined;
    let activePlaceName = normalizedPlace?.primary;
    /** One row past the page: GeoNames sends no total, so the extra row is what says more remain. */
    let rows: PostalCode[];
    if (point) {
      rows = await service.postalNearby(
        { ...point, radiusKm: input.radiusKm, limit: limit + 1, countries },
        account,
        ctx,
      );
    } else {
      const searchPage = (name: string | undefined, page = { limit: limit + 1, offset }) =>
        service.postalSearch({ ...page, postalCode, placeName: name, countries }, account, ctx);
      if (normalizedPlace?.fallback !== undefined && offset > 0) {
        // Cached 24 h probe decides primary vs fallback before spending credits at `offset`.
        if ((await searchPage(normalizedPlace.primary, { limit: 1, offset: 0 })).length === 0) {
          activePlaceName = normalizedPlace.fallback;
        }
      }
      rows = await searchPage(activePlaceName);
      if (rows.length === 0 && normalizedPlace?.fallback !== undefined && offset === 0) {
        activePlaceName = normalizedPlace.fallback;
        rows = await searchPage(activePlaceName);
      }
    }
    const postalCodes = rows.slice(0, limit);
    const more = rows.length > limit;
    const next = offset + limit;
    /** Past the cap, offset 5000 is still a page: it repeats this page's tail, then reaches row `next`. */
    const nextOffset =
      more && !point && offset < MAX_OFFSET ? Math.min(next, MAX_OFFSET) : undefined;

    const shown = postalCodes.length;
    ctx.enrich({ shown });
    /** The notice's fragments: rewritten placeName, then clamp, more-rows, outside countries, local-spelling mismatch, or past-end / zero-hit. */
    const fragments: string[] = [];
    if (activePlaceName !== undefined && activePlaceName !== placeName) {
      fragments.push(`Searched placeName as "${activePlaceName}".`);
    }
    if (more) {
      ctx.enrich.truncated({ shown, cap: limit });
      if (clampFragment !== undefined) fragments.push(clampFragment);
      if (point) {
        fragments.push(
          limit < MAX_LIMIT
            ? `More postal codes lie within ${input.radiusKm} km; raise limit (max ${MAX_LIMIT}) to see them.`
            : `More postal codes lie within ${input.radiusKm} km, but ${clampFragment === undefined ? `${MAX_LIMIT} is the most one call returns and ` : ''}the nearby lookup does not page, so the rest cannot be reached in order of distance; a call from another point returns the nearest ${MAX_LIMIT} to that point.`,
        );
      } else if (nextOffset === undefined) {
        fragments.push(
          "More postal codes match, but GeoNames' free service accepts no offset past 5,000, so no later page is reachable; narrow with countries or a more specific postalCode or placeName to reach the rest.",
        );
      } else if (nextOffset < next) {
        const repeated = next - MAX_OFFSET;
        fragments.push(
          `More postal codes match; call again with offset ${MAX_OFFSET}, the last offset GeoNames' free service accepts (its first ${repeated} ${repeated === 1 ? 'row repeats' : 'rows repeat'} this page).`,
        );
      } else {
        fragments.push(`More postal codes match; call again with offset ${next}.`);
      }
    }
    const firstRow = postalCodes[0];
    const queryPointRow =
      point !== undefined &&
      countries !== undefined &&
      firstRow !== undefined &&
      !countries.includes(firstRow.countryCode) &&
      firstRow.distanceInKm === 0 &&
      firstRow.lat === point.lat &&
      firstRow.lng === point.lng
        ? firstRow
        : undefined;
    if (queryPointRow !== undefined) {
      fragments.push(
        `Row 1 (${queryPointRow.countryCode} ${queryPointRow.postalCode}) is the query point's postal area, not a match for countries.`,
      );
    }
    const unlisted = unlistedCountriesFragment(
      (queryPointRow !== undefined ? postalCodes.slice(1) : postalCodes).map(
        ({ countryCode }) => countryCode,
      ),
      countries,
      'postal code',
    );
    if (unlisted !== undefined) fragments.push(unlisted);
    if (
      mode === 'place_name' &&
      offset === 0 &&
      shown > 0 &&
      activePlaceName !== undefined &&
      placeNameMismatchesPage(activePlaceName, postalCodes)
    ) {
      fragments.push(LOCAL_SPELLING_MISMATCH_NOTICE);
    }
    if (shown === 0 && offset > 0) {
      fragments.push(
        `No postal code at offset ${offset}; GeoNames reports no total, so the matches end before this offset or there are none. Call again with a smaller offset.`,
      );
    } else if (
      mode === 'nearby' &&
      (shown === 0 || (queryPointRow !== undefined && shown === 1 && !more))
    ) {
      if (countries === undefined) {
        fragments.push(
          input.radiusKm < MAX_RADIUS_KM
            ? `No postal code within ${input.radiusKm} km; raise radiusKm (max ${MAX_RADIUS_KM}).`
            : `No postal code within ${MAX_RADIUS_KM} km, the widest radius; check that GeoNames holds postal data for this country with geonames_list_reference topic postal_countries.`,
        );
      } else {
        const requested = [...new Set(countries)];
        const uncovered = await uncoveredCountries(requested, account, ctx);
        if (uncovered.length > 0) {
          fragments.push(
            `GeoNames has no postal data for ${uncovered.join(', ')}; see geonames_list_reference topic postal_countries.`,
          );
        }
        const uncoveredSet = new Set(uncovered);
        const covered = requested.filter((code) => !uncoveredSet.has(code));
        if (covered.length > 0) {
          fragments.push(
            input.radiusKm < MAX_RADIUS_KM
              ? `No postal code in ${covered.join(', ')} lies within ${input.radiusKm} km; raise radiusKm (max ${MAX_RADIUS_KM}) or drop countries.`
              : `No postal code in ${covered.join(', ')} lies within ${MAX_RADIUS_KM} km, the widest radius; drop countries or search from another point.`,
          );
        }
      }
    } else if (shown === 0) {
      const zeroHit: string[] = [];
      if (mode === 'code' && postalCode !== undefined && /^\d{5}-\d{4}$/.test(postalCode)) {
        zeroHit.push('GeoNames stores 5-digit US ZIP codes; retry with the first five digits.');
      }
      if (mode === 'code' && countries?.some((code) => PREFIX_ONLY.has(code))) {
        zeroHit.push(
          'GeoNames stores only the Eircode routing key (first 3 characters) for Ireland and the letter prefix for Malta; retry with that prefix.',
        );
      }
      if (countries !== undefined) {
        const uncovered = await uncoveredCountries(countries, account, ctx);
        if (uncovered.length > 0) {
          zeroHit.push(
            `GeoNames has no postal data for ${uncovered.join(', ')}; see geonames_list_reference topic postal_countries.`,
          );
        }
      }
      if (zeroHit.length === 0) {
        const localAdvice = placeName === undefined ? '' : ` ${LOCAL_SPELLING_ZERO_HIT_ADVICE}`;
        zeroHit.push(
          mode === 'code'
            ? `No postal code matched; check the spelling, or try mode place_name with the town name.${localAdvice}`
            : `No postal code matched "${activePlaceName ?? ''}"; check the spelling of placeName.${localAdvice}`,
        );
      }
      fragments.push(...zeroHit);
    }
    if (fragments.length > 0) ctx.enrich.notice(fragments.join(' '));

    return { mode, postalCodes, ...(nextOffset === undefined ? {} : { nextOffset }) };
  },

  format: (result) => {
    const lines = [`## GeoNames postal codes (mode ${result.mode})`, ''];
    if (result.postalCodes.length === 0) {
      lines.push('No postal codes on this page.');
      return [{ type: 'text', text: lines.join('\n') }];
    }
    const withDistance = result.postalCodes.some((row) => row.distanceInKm !== undefined);
    lines.push(
      `| Postal code | Place | Country | First-level division | Second-level division | Third-level division | Lat, Lng |${withDistance ? ' Distance (km) |' : ''}`,
      `|:---|:---|:---|:---|:---|:---|:---|${withDistance ? ':---|' : ''}`,
    );
    for (const row of result.postalCodes) {
      const cells = [
        tableCell(row.postalCode),
        tableCell(row.placeName),
        tableCell(row.countryCode),
        division(row.adminName1, row.adminCode1, row.iso3166_2),
        division(row.adminName2, row.adminCode2),
        division(row.adminName3, row.adminCode3),
        row.lat === undefined || row.lng === undefined ? 'Not available' : `${row.lat}, ${row.lng}`,
      ];
      if (withDistance) {
        cells.push(row.distanceInKm === undefined ? 'Not available' : String(row.distanceInKm));
      }
      lines.push(`| ${cells.join(' | ')} |`);
    }
    if (result.mode === 'nearby' && result.postalCodes[0]?.distanceInKm === 0) {
      lines.push(
        '',
        "The first row's coordinates match the query point (distance 0 — GeoNames resolves the containing postal area from polygons where available, such as US, CA, MX, and PR); any later rows are postal-code centroids.",
      );
    }
    if (result.nextOffset !== undefined) lines.push('', `Next page: offset ${result.nextOffset}.`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
