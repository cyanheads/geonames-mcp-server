/**
 * @fileoverview geonames_search_places — searches the GeoNames gazetteer by name and
 * filters (country, admin code, feature class or code, population tier, bounding box) through
 * `searchJSON`, one credit a call, cached for an hour.
 * @module mcp-server/tools/definitions/search-places.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  blankAsUnset,
  citiesInput,
  clampedLimitInput,
  clampLimit,
  countriesInput,
  featureClassesInput,
  featureCodesInput,
  featureFilterMismatch,
  geonamesUsernameInput,
  isBlank,
  lowerCased,
  nameLanguageInput,
  normalizeUpstreamQuery,
  offsetInput,
  USERNAME_ALIASES,
  unknownCountryCodes,
  unlistedCountriesFragment,
} from '@/mcp-server/tools/shared-inputs.js';
import { getFeatureCode } from '@/services/geonames/feature-codes.js';
import { getGeoNamesService } from '@/services/geonames/geonames-service.js';
import type { SearchMatch, SearchPlace } from '@/services/geonames/types.js';
import { inlineText, renderNotice, tableCell } from '@/utils/inline-text.js';

const MATCHES = ['name_required', 'any_field', 'exact_name', 'name_prefix'] as const;

/** GeoNames' free service pages no further than `startRow=5000` (status 25 beyond). */
const MAX_OFFSET = 5000;

/** Most places a call returns, matching GeoNames' `maxRows=1000` ceiling. */
const MAX_LIMIT = 1000;

/** The search row as this tool returns it: the gazetteer fields minus nearby and country-id extras. */
const toPlace = ({
  countryGeonameId: _countryId,
  distanceInKm: _distance,
  ...place
}: SearchPlace) => place;

const formatAdminLevel = (
  level: {
    code?: string | undefined;
    geonameId?: number | undefined;
    level: number;
    name?: string | undefined;
  },
  iso3166_2: string | undefined,
): string => {
  const meta = [
    level.code !== undefined && `code ${tableCell(level.code)}`,
    level.geonameId !== undefined && `geonameId ${level.geonameId}`,
  ]
    .filter(Boolean)
    .join(', ');
  return [
    `ADM${level.level}:`,
    level.name !== undefined && tableCell(level.name),
    meta && `(${meta})`,
    level.level === 1 && iso3166_2 !== undefined && `ISO ${tableCell(iso3166_2)}`,
  ]
    .filter(Boolean)
    .join(' ');
};

const orNotAvailable = (value: string | undefined): string =>
  value === undefined ? 'Not available' : tableCell(value);

/** feature_filter_mismatch recovery, one sentence per restriction; a throw carries those its call breaks. */
const MISMATCH_RECOVERY = {
  lists:
    'Call geonames_search_places again with featureCodes alone (each code implies its class) or featureClasses alone; for a whole class plus codes of another class, make one call per class.',
  cities:
    'cities keeps only class P: beside it, list only P or class-P codes such as PPLC, or drop cities.',
};

/**
 * A boundingBox bound. A blank or missing bound fails with a message that says so and
 * names both ways out, instead of the bare number-type error.
 */
const bound = () =>
  z.number({
    error: ({ input }) =>
      isBlank(input)
        ? `${input === undefined ? 'Missing' : 'Blank'} bound: give all four bounds as numbers, or omit boundingBox to search without a box`
        : undefined,
  });

/**
 * An admin code as GeoNames writes it, 1 to 20 letters or digits. It is trimmed and its
 * ASCII letters upper-cased before the pattern runs, otherwise kept verbatim, since zero
 * padding is significant (`02` is Bavaria, `2` matches nothing). The advertised pattern
 * admits the whitespace and lower case that normalization removes, so a validating client
 * sends every form the tool accepts; only ASCII is upper-cased, so a letter whose upper
 * case is ASCII (`ſ`) stays refused, as the pattern refuses it.
 */
const adminCodeInput = (description: string) =>
  blankAsUnset(
    z.preprocess(
      (value: unknown) =>
        typeof value === 'string'
          ? value.replace(/[a-z]+/g, (letters) => letters.toUpperCase())
          : value,
      z
        .string()
        .regex(/^\s*[A-Za-z0-9]{1,20}\s*$/)
        .optional(),
    ),
  ).describe(description);

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/** What an unscoped admin code lacks: its first-level code, a single country, or both. */
type AdminScopeGap = 'adminCode1' | 'countries';

/** The admin_code_unscoped message: the codes given, what they lack, and why it matters. */
function unscopedMessage(
  codes: readonly string[],
  missing: readonly AdminScopeGap[],
  countries: readonly string[],
): string {
  const needsCountry = missing.includes('countries');
  const needs = [
    missing.includes('adminCode1') && 'adminCode1',
    needsCountry && 'exactly one country in countries',
  ].filter(Boolean);
  const why =
    missing.length === 2
      ? 'admin codes repeat across countries and lower-level codes across first-level divisions'
      : needsCountry
        ? 'admin codes repeat across countries'
        : 'lower-level codes repeat across first-level divisions';
  const has = needsCountry
    ? `; countries has ${countries.length === 0 ? 'none' : countries.join(', ')}`
    : '';
  return `${LIST.format(codes)} ${codes.length === 1 ? 'needs' : 'need'} ${needs.join(' and ')}, since ${why}${has}.`;
}

export const searchPlacesTool = tool('geonames_search_places', {
  title: 'Search GeoNames places',
  description:
    'Search the GeoNames gazetteer of 13M+ places by name and filters: country, admin division by its GeoNames code (adminCode1 TX with countries US for Texas), feature class (P populated places, A admin divisions, T mountains and terrain, H water, S buildings and spots), feature code (PPLC capitals, ADM1 states, MT mountains, AIRP airports), population tier, and bounding box. Results carry the geonameId that geonames_get_place, geonames_get_hierarchy, and geonames_get_children take. The default match requires a query term in the place name while letting other terms match the country or admin names ("Berlin, Germany"). Costs 1 GeoNames credit per call (2 when a zero-hit fallback retry runs for typographic quotes, modifier apostrophes, backticks, or non-English ampersands).',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    query: blankAsUnset(z.string().max(200).optional()).describe(
      'Place name to search for, such as Springfield or "Berlin, Germany", up to 200 characters. match sets how it is compared. Omit it to search by filters alone, which then needs at least one of countries, featureClasses, featureCodes, or boundingBox (cities alone is not enough).',
    ),
    match: blankAsUnset(lowerCased(z.enum(MATCHES).optional())).describe(
      'How query is matched. name_required (the default) needs at least one query term in the place name while other terms may match the country or admin names; any_field lets every term match any of those fields; exact_name matches the whole name exactly, alternate and historical names included; name_prefix matches names that start with query. Needs query.',
    ),
    countries: countriesInput,
    adminCode1: adminCodeInput(
      'First-level admin division (state, province, region) to search inside, by its GeoNames admin code: TX is Texas in US. Take it from geonames_get_place or geonames_reverse_geocode (adminLevels[].code at level 1), or from adminCode1 on rows of geonames_search_places, geonames_get_hierarchy, and geonames_get_children. GeoNames codes are neither ISO 3166-2 nor postal admin codes: Bavaria is 02, not BY. Needs exactly one country in countries. 1 to 20 letters or digits, zero padding kept (02, not 2). Case-insensitive.',
    ),
    adminCode2: adminCodeInput(
      'Second-level admin division (a US county, a French département) to search inside, by its GeoNames admin code: 033 is King County in WA. Take it from geonames_search_places, geonames_get_place, or geonames_reverse_geocode (adminLevels[].code at level 2). Needs adminCode1 and exactly one country in countries. 1 to 20 letters or digits, zero padding kept (033, not 33). Case-insensitive.',
    ),
    adminCode3: adminCodeInput(
      'Third-level admin division to search inside, by its GeoNames admin code: 09162 is Munich in DE. Take it from geonames_search_places, geonames_get_place, or geonames_reverse_geocode (adminLevels[].code at level 3). Needs adminCode1 and exactly one country in countries. 1 to 20 letters or digits, zero padding kept. Case-insensitive.',
    ),
    adminCode4: adminCodeInput(
      'Fourth-level admin division to search inside, by its GeoNames admin code: 92012 is Boulogne-Billancourt in FR. Take it from geonames_search_places, geonames_get_place, or geonames_reverse_geocode (adminLevels[].code at level 4). Needs adminCode1 and exactly one country in countries. 1 to 20 letters or digits, zero padding kept. Case-insensitive.',
    ),
    featureClasses: featureClassesInput,
    featureCodes: featureCodesInput,
    cities: citiesInput,
    boundingBox: blankAsUnset(
      z
        .object({
          north: bound()
            .min(-90)
            .max(90)
            .describe('Northern latitude bound, decimal degrees, -90 to 90.'),
          south: bound()
            .min(-90)
            .max(90)
            .describe('Southern latitude bound, decimal degrees, -90 to 90; below north.'),
          east: bound()
            .min(-180)
            .max(180)
            .describe('Eastern longitude bound, decimal degrees, -180 to 180.'),
          west: bound()
            .min(-180)
            .max(180)
            .describe(
              'Western longitude bound, decimal degrees, -180 to 180; below east, or above it for a box that crosses the 180° meridian.',
            ),
        })
        .strict()
        .optional(),
    ).describe(
      'Keep only places inside this box. A box with west above east crosses the 180° meridian, as GeoNames reads it: west 170 and east -170 cover the 20° of longitude around it. Boxes from geonames_get_countries and geonames_get_place pass as they stand.',
    ),
    orderBy: blankAsUnset(
      lowerCased(z.enum(['relevance', 'population', 'elevation']).optional()),
    ).describe(
      "Result order: relevance, population (largest first), or elevation (highest recorded elevation first; GeoNames sorts by recorded elevation, not SRTM3 DEM, so features without a recorded elevation are not ranked by DEM height, and elevation cannot be combined with match name_prefix). Omit it for GeoNames' own order, which matches relevance except with match name_prefix.",
    ),
    nameLanguage: nameLanguageInput.describe(
      "Language for returned display names (name, countryName, adminName1, and adminLevels[].name): a 2- or 3-letter ISO 639 code (fr, de, ja, zh, ar, yue) or local (each place's local-language name). Returns the localized form where GeoNames has one and falls back to the default name otherwise; toponymName always stays GeoNames' default name. Omit for GeoNames' default English names.",
    ),
    limit: clampedLimitInput(MAX_LIMIT, 10),
    offset: offsetInput(MAX_OFFSET),
    geonamesUsername: geonamesUsernameInput,
  }),
  inputAliases: USERNAME_ALIASES,
  output: z.object({
    places: z
      .array(
        z
          .object({
            geonameId: z
              .number()
              .describe(
                'GeoNames feature id: pass it to geonames_get_place, geonames_get_hierarchy, or geonames_get_children.',
              ),
            name: z.string().describe('Name of the place, as GeoNames displays it.'),
            toponymName: z
              .string()
              .describe("GeoNames' main name for the feature, often the local-language form."),
            lat: z
              .number()
              .optional()
              .describe('Latitude in decimal degrees. Absent when GeoNames sent none.'),
            lng: z
              .number()
              .optional()
              .describe('Longitude in decimal degrees. Absent when GeoNames sent none.'),
            featureClass: z
              .string()
              .optional()
              .describe('One-letter feature class (P populated place, A admin division, …).'),
            featureClassName: z.string().optional().describe("GeoNames' label for the class."),
            featureCode: z
              .string()
              .optional()
              .describe('Feature code, such as PPLC (capital) or ADM1 (first-order division).'),
            featureName: z.string().optional().describe("GeoNames' name for the feature code."),
            countryCode: z
              .string()
              .optional()
              .describe('ISO 3166-1 alpha-2 code of the containing country.'),
            countryName: z.string().optional().describe('Name of the containing country.'),
            adminCode1: z
              .string()
              .optional()
              .describe('Code of the first-order admin division (state, province) containing it.'),
            adminName1: z
              .string()
              .optional()
              .describe('Name of the first-order admin division containing it.'),
            iso3166_2: z
              .string()
              .optional()
              .describe(
                'ISO 3166-2 code of the first-order admin division, subdivision part only: MO, not US-MO.',
              ),
            adminLevels: z
              .array(
                z
                  .object({
                    level: z.number().describe('Admin level, 1 (state, province) through 5.'),
                    code: z
                      .string()
                      .optional()
                      .describe(
                        "The division's GeoNames admin code. At levels 1 to 4, pass it as written to geonames_search_places as that level's adminCode (adminCode1 to adminCode4), with the level 1 code as adminCode1 and countryCode in countries, to search inside the division; level 5 has no search filter.",
                      ),
                    name: z.string().optional().describe("The division's name."),
                    geonameId: z
                      .number()
                      .optional()
                      .describe("The division's geonameId, where GeoNames gives one."),
                  })
                  .describe('One admin division containing the place.'),
              )
              .describe('Admin divisions containing the place, first level first.'),
            population: z
              .number()
              .optional()
              .describe('Population. Absent when GeoNames records none.'),
            elevationInMeters: z
              .number()
              .optional()
              .describe('Recorded elevation in metres. Often absent.'),
            demElevationInMeters: z
              .number()
              .optional()
              .describe('Elevation from the SRTM3 digital elevation model, in metres.'),
          })
          .describe('One matching place.'),
      )
      .describe('Places on this page, in the requested order.'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        "Offset of the next page; absent on the last page and once offset is 5000. Capped at 5000, the last offset GeoNames' free service accepts, so that page can repeat rows of this one.",
      ),
  }),
  enrichment: {
    totalCount: z.number().describe("GeoNames' count of matching places, before paging."),
    effectiveQuery: z
      .string()
      .describe('The match mode, query, and filters as the server sent them to GeoNames.'),
    truncated: z.boolean().describe('True when more matching places remain past this page.'),
    shown: z.number().describe('Places returned on this page.'),
    cap: z.number().describe('The limit applied: limit as given, or 1,000 when it asked for more.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance: the longitude span of a boundingBox that crosses the 180° meridian, why nothing matched, or how to reach the next page (naming a limit held to 1,000), which places on the page lie in countries that countries does not list, and the recorded-elevation caveat under orderBy elevation.',
      ),
  },
  enrichmentTrailer: {
    effectiveQuery: { render: (value) => `**effectiveQuery:** ${inlineText(value)}` },
    notice: { render: renderNotice },
  },
  errors: [
    {
      reason: 'query_or_filter_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither query nor a narrowing filter (countries, featureClasses, featureCodes, boundingBox) was given.',
      recovery:
        'Pass query, or at least one of countries, featureClasses, featureCodes, or boundingBox, then call geonames_search_places again.',
      severity: 'notice',
    },
    {
      reason: 'query_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'match was set without query.',
      recovery:
        'Call geonames_search_places again with query text for the chosen match mode, or drop match to search by filters alone.',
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
      reason: 'unknown_feature_code',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A featureCodes entry is not a GeoNames feature code.',
      recovery:
        'Look up valid codes with geonames_list_reference topic feature_codes, then retry with a listed code.',
      severity: 'notice',
    },
    {
      reason: 'admin_code_unscoped',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An admin code is set without exactly one country in countries, or adminCode2 to adminCode4 without adminCode1: codes repeat across countries, and lower-level codes across first-level divisions.',
      recovery:
        'Call geonames_search_places again with exactly one country in countries and, beside adminCode2 to adminCode4, the adminCode1 they belong to; geonames_search_places, geonames_get_place, and geonames_reverse_geocode list the codes of every level in adminLevels.',
      severity: 'notice',
    },
    {
      reason: 'feature_filter_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: "featureClasses and featureCodes are both set and a code's class is not listed or a listed class has no listed code, or cities (class P only) is set beside another class or a code outside class P. GeoNames intersects the filters, so those entries match nothing.",
      recovery: `${MISMATCH_RECOVERY.lists} ${MISMATCH_RECOVERY.cities}`,
      severity: 'notice',
    },
    {
      reason: 'invalid_bounding_box',
      code: JsonRpcErrorCode.ValidationError,
      when: 'boundingBox has south greater than or equal to north, or west and east on the same meridian (equal, or west 180 with east -180), which could mean a box of no width or one around the globe.',
      recovery:
        'Call geonames_search_places again with south below north and west and east on different meridians: west -180 and east 180 cover every longitude, and west above east crosses the 180° meridian.',
      severity: 'notice',
    },
    {
      reason: 'elevation_order_unsupported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'orderBy elevation was combined with match name_prefix: GeoNames ignores orderby=elevation under name_startsWith.',
      recovery:
        'Call geonames_search_places again with match name_required, any_field, or exact_name for elevation order, or drop orderBy or use population with match name_prefix.',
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
    const {
      query,
      countries,
      featureClasses,
      featureCodes,
      cities,
      boundingBox,
      orderBy,
      nameLanguage,
    } = input;
    const { adminCode1, adminCode2, adminCode3, adminCode4 } = input;
    const match: SearchMatch | undefined =
      query === undefined ? undefined : (input.match ?? 'name_required');
    const normalizedQuery =
      query === undefined
        ? undefined
        : normalizeUpstreamQuery(query, {
            rewriteOperators: match === 'name_required' || match === 'any_field',
          });
    let activeQuery = normalizedQuery?.primary;
    /** The admin codes given, first level first, each as `adminCodeN CODE`. */
    const adminCodes = Object.entries({ adminCode1, adminCode2, adminCode3, adminCode4 }).flatMap(
      ([name, code]) => (code === undefined ? [] : [`${name} ${code}`]),
    );
    const limit = clampLimit(input.limit, MAX_LIMIT);
    const formatEffectiveQuery = (sentQuery: string | undefined): string =>
      [
        sentQuery === undefined ? undefined : `${match} "${sentQuery}"`,
        countries && `countries ${countries.join(',')}`,
        ...adminCodes,
        featureClasses && `featureClasses ${featureClasses.join(',')}`,
        featureCodes && `featureCodes ${featureCodes.join(',')}`,
        cities && `cities ${cities}`,
        boundingBox &&
          `boundingBox north ${boundingBox.north} south ${boundingBox.south} east ${boundingBox.east} west ${boundingBox.west}`,
        orderBy && `orderBy ${orderBy}`,
        nameLanguage && `nameLanguage ${nameLanguage}`,
      ]
        .filter(Boolean)
        .join(' · ');
    let effectiveQuery = formatEffectiveQuery(activeQuery);
    ctx.enrich({ totalCount: 0, truncated: false, shown: 0, cap: limit.applied, effectiveQuery });

    if (input.match !== undefined && query === undefined) {
      throw ctx.fail('query_required', `match ${input.match} needs query text to match.`);
    }
    if (
      query === undefined &&
      countries === undefined &&
      featureClasses === undefined &&
      featureCodes === undefined &&
      boundingBox === undefined
    ) {
      throw ctx.fail(
        'query_or_filter_required',
        `geonames_search_places needs query or a narrowing filter (countries, featureClasses, featureCodes, boundingBox)${cities === undefined ? '' : '; cities alone does not narrow enough'}${adminCodes.length === 0 ? '' : '; admin codes also need exactly one country in countries'}.`,
      );
    }
    const unknownCountries = unknownCountryCodes(countries);
    if (unknownCountries !== undefined) {
      const { message, ...offending } = unknownCountries;
      throw ctx.fail('unknown_country_code', message, offending);
    }
    const unknownCodes = featureCodes?.filter((code) => getFeatureCode(code) === undefined) ?? [];
    if (unknownCodes.length > 0) {
      throw ctx.fail(
        'unknown_feature_code',
        `Not a GeoNames feature code: ${unknownCodes.join(', ')}.`,
        { featureCodes: unknownCodes },
      );
    }
    if (adminCodes.length > 0) {
      const scope = [...new Set(countries)];
      const missing = [
        adminCode1 === undefined && 'adminCode1',
        scope.length !== 1 && 'countries',
      ].filter((gap): gap is AdminScopeGap => gap !== false);
      if (missing.length > 0) {
        throw ctx.fail('admin_code_unscoped', unscopedMessage(adminCodes, missing, scope), {
          missing,
        });
      }
    }
    const mismatch = featureFilterMismatch({ featureClasses, featureCodes, cities });
    if (mismatch !== undefined) {
      const { message, ...offending } = mismatch;
      const listsDisagree =
        cities === undefined ||
        featureFilterMismatch({ featureClasses, featureCodes }) !== undefined;
      const hint = [
        listsDisagree && MISMATCH_RECOVERY.lists,
        cities !== undefined && MISMATCH_RECOVERY.cities,
      ]
        .filter(Boolean)
        .join(' ');
      throw ctx.fail('feature_filter_mismatch', message, { ...offending, recovery: { hint } });
    }
    if (
      boundingBox !== undefined &&
      (boundingBox.south >= boundingBox.north ||
        boundingBox.west === boundingBox.east ||
        // -180 and 180 name one meridian, so this box too has no width or circles the globe.
        (boundingBox.west === 180 && boundingBox.east === -180))
    ) {
      throw ctx.fail(
        'invalid_bounding_box',
        `boundingBox needs south below north, and west and east on different meridians; got north ${boundingBox.north}, south ${boundingBox.south}, east ${boundingBox.east}, west ${boundingBox.west}.`,
      );
    }
    if (orderBy === 'elevation' && match === 'name_prefix') {
      throw ctx.fail(
        'elevation_order_unsupported',
        'orderBy elevation cannot be combined with match name_prefix because GeoNames ignores elevation ordering under name_startsWith.',
      );
    }

    const service = getGeoNamesService();
    const account = service.resolveAccount(input.geonamesUsername);
    const baseParams = {
      limit: limit.applied,
      offset: input.offset,
      match,
      countries,
      adminCode1,
      adminCode2,
      adminCode3,
      adminCode4,
      featureClasses,
      featureCodes,
      cities,
      boundingBox,
      orderBy,
      nameLanguage,
    };
    let { places, totalCount } = await service.search(
      { ...baseParams, query: activeQuery },
      account,
      ctx,
    );
    if (totalCount === 0 && normalizedQuery?.fallback !== undefined) {
      const fallbackResult = await service.search(
        { ...baseParams, query: normalizedQuery.fallback },
        account,
        ctx,
      );
      activeQuery = normalizedQuery.fallback;
      effectiveQuery = formatEffectiveQuery(activeQuery);
      ctx.enrich({ effectiveQuery });
      places = fallbackResult.places;
      totalCount = fallbackResult.totalCount;
    }

    const shown = places.length;
    const next = input.offset + shown;
    const more = shown > 0 && next < totalCount;
    /** Past the cap, offset 5000 is still a page: it repeats this page's tail, then reaches row `next`. */
    const nextOffset = more && input.offset < MAX_OFFSET ? Math.min(next, MAX_OFFSET) : undefined;
    /**
     * The notice's fragments: a meridian crossing on every page, then clamp, continuation,
     * outside countries, and the elevation-order caveat, or the zero-hit notice.
     */
    const fragments: string[] = [];
    if (boundingBox !== undefined && boundingBox.west > boundingBox.east) {
      // GeoNames reads west above east as crossing the 180° meridian; the span shows swapped bounds.
      const gap = boundingBox.west - boundingBox.east;
      fragments.push(
        `boundingBox crosses the 180° meridian (west ${boundingBox.west} is above east ${boundingBox.east}) and spans ${Number((360 - gap).toFixed(3))}° of longitude; swap west and east to search the other ${Number(gap.toFixed(3))}° instead.`,
      );
    }
    ctx.enrich.total(totalCount);
    ctx.enrich({ shown });
    if (more) {
      ctx.enrich.truncated({ shown, cap: limit.applied });
      const remaining = `${(totalCount - next).toLocaleString('en-US')} more ${totalCount - next === 1 ? 'place' : 'places'}`;
      const repeated = next - MAX_OFFSET;
      if (limit.fragment !== undefined) fragments.push(limit.fragment);
      fragments.push(
        nextOffset === undefined
          ? "GeoNames' free service accepts no offset past 5,000, so no later page is reachable; narrow with countries, featureCodes, or boundingBox to reach the rest."
          : nextOffset < next
            ? `${remaining}; call again with offset ${MAX_OFFSET}, the last offset GeoNames' free service accepts (its first ${repeated} ${repeated === 1 ? 'row repeats' : 'rows repeat'} this page).`
            : `${remaining}; call again with offset ${next}.`,
      );
    }
    const unlisted = unlistedCountriesFragment(
      places.map(({ countryCode }) => countryCode),
      countries,
      'place',
    );
    if (unlisted !== undefined) fragments.push(unlisted);
    if (
      orderBy === 'elevation' &&
      shown > 0 &&
      totalCount > 1 &&
      (shown < totalCount || places.some((place) => place.elevationInMeters === undefined))
    ) {
      fragments.push(
        'GeoNames orders by recorded elevationInMeters (not SRTM3 DEM), so places without a recorded elevation are not ranked by height and higher places can appear later; read the full set and compare elevationInMeters, falling back to demElevationInMeters.',
      );
    }
    if (shown === 0) {
      fragments.push(
        totalCount > 0
          ? `offset ${input.offset} is past the last result (${totalCount}); call again with a smaller offset.`
          : [
              `No GeoNames place matched ${effectiveQuery}.`,
              match === 'exact_name' &&
                `No place is named exactly "${activeQuery ?? ''}"; retry with match name_prefix or name_required.`,
              match === 'name_required' &&
                'At least one query term must appear in the place name; retry with match any_field to also match country and admin names.',
              (featureCodes || featureClasses) &&
                'The feature filter may be too narrow; drop it, or check codes with geonames_list_reference topic feature_codes.',
              countries &&
                `Only ${countries.join(', ')} were searched; check the codes with geonames_get_countries, or drop countries to search worldwide.`,
              adminCodes.length > 0 &&
                `Only places with ${adminCodes.join(', ')} were searched; admin codes match exactly, zero padding included: copy them from adminLevels of geonames_search_places or geonames_get_place, or drop the deepest to widen the search.`,
              boundingBox &&
                'Only places inside the bounding box were searched; widen or drop boundingBox.',
              cities && `${cities} excludes smaller populated places; drop cities to include them.`,
            ]
              .filter(Boolean)
              .join(' '),
      );
    }
    if (fragments.length > 0) ctx.enrich.notice(fragments.join(' '));

    return { places: places.map(toPlace), ...(nextOffset === undefined ? {} : { nextOffset }) };
  },

  format: (result) => {
    const lines = ['## GeoNames places', ''];
    if (result.places.length === 0) {
      lines.push('No places on this page.');
    } else {
      lines.push(
        '| geonameId | Name | Feature | Country | Admin divisions | Population | Elevation | Lat, Lng |',
        '|:---|:---|:---|:---|:---|:---|:---|:---|',
      );
      for (const place of result.places) {
        const name =
          place.toponymName === place.name
            ? tableCell(place.name)
            : `${tableCell(place.name)} (toponym: ${tableCell(place.toponymName)})`;
        const feature =
          place.featureCode === undefined && place.featureClass === undefined
            ? 'Not available'
            : [
                place.featureCode && tableCell(place.featureCode),
                place.featureName && tableCell(place.featureName),
                place.featureClass &&
                  `(class ${tableCell(place.featureClass)}${place.featureClassName ? `: ${tableCell(place.featureClassName)}` : ''})`,
              ]
                .filter(Boolean)
                .join(' ');
        const country =
          place.countryCode === undefined
            ? orNotAvailable(place.countryName)
            : `${place.countryName ? `${tableCell(place.countryName)} ` : ''}(${tableCell(place.countryCode)})`;
        const level1 = place.adminLevels.find((entry) => entry.level === 1);
        const extraAdmin1 = [
          place.adminName1 !== undefined &&
            place.adminName1 !== level1?.name &&
            tableCell(place.adminName1),
          place.adminCode1 !== undefined &&
            place.adminCode1 !== level1?.code &&
            `(code ${tableCell(place.adminCode1)})`,
          level1 === undefined &&
            place.iso3166_2 !== undefined &&
            `ISO ${tableCell(place.iso3166_2)}`,
        ]
          .filter(Boolean)
          .join(' ');
        const adminDivisions =
          [
            ...place.adminLevels.map((entry) => formatAdminLevel(entry, place.iso3166_2)),
            extraAdmin1,
          ]
            .filter(Boolean)
            .join('; ') || 'Not available';
        const elevation =
          [
            place.elevationInMeters !== undefined && `${place.elevationInMeters} m recorded`,
            place.demElevationInMeters !== undefined &&
              `${place.demElevationInMeters} m DEM (SRTM3)`,
          ]
            .filter(Boolean)
            .join(' · ') || 'Not available';
        const coordinates =
          place.lat === undefined || place.lng === undefined
            ? 'Not available'
            : `${place.lat}, ${place.lng}`;
        lines.push(
          `| ${[
            place.geonameId,
            name,
            feature,
            country,
            adminDivisions,
            place.population === undefined
              ? 'Not available'
              : place.population.toLocaleString('en-US'),
            elevation,
            coordinates,
          ].join(' | ')} |`,
        );
      }
    }
    if (result.nextOffset !== undefined) lines.push('', `Next page: offset ${result.nextOffset}.`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
