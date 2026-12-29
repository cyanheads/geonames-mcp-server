/**
 * @fileoverview geonames_reverse_geocode — a coordinate's country and admin subdivisions
 * (`countrySubdivisionJSON`), the ocean when no country contains it (`oceanJSON`), the
 * nearest populated places or features (`findNearbyPlaceNameJSON` / `findNearbyJSON`),
 * and optionally its timezone (`timezoneJSON`). The legs run in parallel inside a 30 s
 * budget and fail together.
 * @module mcp-server/tools/definitions/reverse-geocode.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  citiesInput,
  clampLimit,
  featureClassesInput,
  featureCodesInput,
  featureFilterMismatch,
  geonamesUsernameInput,
  latInput,
  lngInput,
  USERNAME_ALIASES,
} from '@/mcp-server/tools/shared-inputs.js';
import { getFeatureCode } from '@/services/geonames/feature-codes.js';
import { getGeoNamesService } from '@/services/geonames/geonames-service.js';
import type { Ocean, Subdivision, TimezoneInfo, Toponym } from '@/services/geonames/types.js';
import { inlineText, renderNotice, tableCell } from '@/utils/inline-text.js';

/** Wall-clock budget for the whole call, inside a 60 s client timeout. */
const TOOL_BUDGET_MS = 30_000;

/** Ceiling on the ocean follow-up's ladder; it also gets no more than what the budget has left. */
const OCEAN_BUDGET_MS = 10_000;

/**
 * The most nearby rows one call returns; a larger nearbyLimit is held to it. Leaves room
 * for the one-row lookahead (`maxRows=500`, GeoNames' free-tier ceiling).
 */
const MAX_NEARBY = 499;

/** GeoNames' free-tier ceiling on the nearby radius (status 24 beyond). */
const MAX_RADIUS_KM = 300;

/** Page size the full-page recipe asks geonames_search_places for: its per-call maximum. */
const SEARCH_PAGE = 1000;

/** Mean Earth radius in km: the sphere the full-page recipe's box is drawn on. */
const EARTH_RADIUS_KM = 6371;

/**
 * Factor on radiusKm for that box. Over the 500 nearest populated places to (-17.8, 179.9),
 * GeoNames' nearby distances ran from 0.47% shorter (rows due north) to 0.14% longer (rows
 * due east) than the haversine distance on this sphere, so an exact box can miss a row
 * GeoNames places just inside the radius; 1% more keeps it in.
 */
const BOX_MARGIN = 1.01;

const DEGREES = 180 / Math.PI;

/** Rounds a bound outward to 4 decimals (about 11 m), so rounding never shrinks the box. */
const ceil4 = (value: number) => Math.ceil(value * 1e4) / 1e4;
const floor4 = (value: number) => Math.floor(value * 1e4) / 1e4;

/**
 * The geonames_search_places boundingBox enclosing radiusKm around a point. A circle that
 * takes in a pole spans every longitude. One that crosses the 180° meridian gets a box whose
 * west lies above east, which geonames_search_places and GeoNames read as crossing. The
 * bound past ±180 wraps into range before it is rounded: rounded first, it can carry float
 * residue (-127.71459999999999 for -127.7146).
 */
function radiusBox(lat: number, lng: number, radiusKm: number) {
  const angle = (radiusKm * BOX_MARGIN) / EARTH_RADIUS_KM;
  const north = Math.min(90, ceil4(lat + angle * DEGREES));
  const south = Math.max(-90, floor4(lat - angle * DEGREES));
  /** sin(longitude half-span) of a spherical cap; at 1 or more the cap holds a pole. */
  const spanSine = Math.sin(angle) / Math.cos(lat / DEGREES);
  if (spanSine >= 1) return { north, south, east: 180, west: -180 };
  const span = Math.asin(spanSine) * DEGREES;
  const east = lng + span;
  const west = lng - span;
  return {
    north,
    south,
    east: ceil4(east > 180 ? east - 360 : east),
    west: floor4(west < -180 ? west + 360 : west),
  };
}

/**
 * Ceiling on the containment buffer: room for harbors, estuaries, and the 12-nautical-mile
 * territorial sea, and well below the 300 km GeoNames rejects with status 24.
 */
const MAX_COASTAL_BUFFER_KM = 50;

const NEARBY_KINDS = ['populated_places', 'features', 'none'] as const;

type NearbyKind = (typeof NEARBY_KINDS)[number];

const NEARBY_TITLES: Record<NearbyKind, string> = {
  populated_places: 'Nearest populated places',
  features: 'Nearest features',
  none: 'Nearby lookup skipped (nearbyLimit 0)',
};

/** A nearby row as this tool returns it: no country label or id, no first-level code. */
const toNearby = ({
  adminCode1: _adminCode,
  countryGeonameId: _countryId,
  countryName: _countryName,
  featureClassName: _className,
  iso3166_2: _iso,
  ...row
}: Toponym) => row;

/** The timezone block without its country name (the containment already names the country). */
const toTimezone = ({ countryName: _countryName, ...timezone }: TimezoneInfo) => timezone;

const orNotAvailable = (value: string | number | undefined): string =>
  value === undefined ? 'Not available' : tableCell(String(value));

export const reverseGeocodeTool = tool('geonames_reverse_geocode', {
  title: 'Reverse geocode with GeoNames',
  description:
    "Resolve a latitude/longitude to the country and admin subdivisions that contain it (down to ADM5, each with its geonameId and ISO 3166-2 code where one exists), or the ocean or sea when the point is offshore, plus the nearest populated places with distances; these include neighborhood sections (PPLX) and historical places (PPLH), marked by featureCode. Set featureClasses or featureCodes to list the nearest features of that type instead (peaks, lakes, airports), cities to keep only places above a population tier, and includeTimezone for the IANA timezone with local time, sunrise, and sunset (offshore points get only GeoNames' UTC-offset estimate). A harbor, pier, or shoreline point can fall just outside every country outline and resolve to the sea; coastalBufferKm (up to 50) matches the nearest country within that distance instead. Costs 1 GeoNames credit for containment, with or without the buffer, plus 3 for nearest populated places or 4 for nearest features (nearbyLimit 0 skips them), 1 for the ocean when no country contains the point or lies within the buffer, and 1 for the timezone.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    lat: latInput,
    lng: lngInput,
    nearbyLimit: z
      .number()
      .int()
      .min(0)
      .default(5)
      .describe(
        'How many nearest places or features to list, at least 0. This tool returns at most 499 per call: a larger nearbyLimit is held to 499, and the notice says so when more lie within the radius. Default 5. 0 skips the nearby lookup and its 3 or 4 credits.',
      ),
    radiusKm: z
      .number()
      .positive()
      .max(MAX_RADIUS_KM)
      .default(20)
      .describe(
        "Radius in kilometres for the nearby lookup, above 0 and at most 300 (GeoNames' free-tier limit). Default 20.",
      ),
    cities: citiesInput.describe(
      "Keep only nearby populated places with a population of at least 1,000 (cities1000), 5,000 (cities5000), or 15,000 (cities15000), plus seats of admin divisions: GeoNames' cities tiers. A city's sections (PPLX) with their own population pass too. Not combinable with featureClasses or featureCodes.",
    ),
    featureClasses: featureClassesInput.describe(
      'List the nearest features of these GeoNames classes instead of populated places: A admin divisions, H water, L areas, P populated places, R roads, S spots and buildings, T terrain, U undersea, V vegetation. With featureCodes too, the two lists intersect: list exactly the classes of those codes, or pass featureCodes alone. Not combinable with cities.',
    ),
    featureCodes: featureCodesInput.describe(
      "List the nearest features with these GeoNames codes instead of populated places (MT mountain, PK peak, LK lake, AIRP airport), up to 20, as a list. Each code implies its class; with featureClasses too, the two lists intersect, so featureClasses must list exactly these codes' classes. geonames_list_reference topic feature_codes lists every code. Not combinable with cities.",
    ),
    includeTimezone: z
      .boolean()
      .default(false)
      .describe(
        'Also return the timezone: IANA id, UTC offsets, local time, sunrise, and sunset (1 more credit). Default false.',
      ),
    coastalBufferKm: z
      .number()
      .min(0)
      .max(MAX_COASTAL_BUFFER_KM)
      .default(0)
      .describe(
        "When no country contains the point, match the nearest country within this many kilometres, 0 to 50. Default 0: exact containment only. Set it for a harbor, pier, or shoreline point, which can fall just outside a country's outline as GeoNames maps it and otherwise resolves to the sea; a match carries country.distanceInKm. The nearby and timezone lookups keep the exact point. No extra credit.",
      ),
    geonamesUsername: geonamesUsernameInput,
  }),
  inputAliases: USERNAME_ALIASES,
  output: z.object({
    lat: z.number().describe('The latitude that was looked up.'),
    lng: z.number().describe('The longitude that was looked up.'),
    country: z
      .object({
        countryCode: z.string().describe('ISO 3166-1 alpha-2 country code.'),
        countryName: z
          .string()
          .optional()
          .describe('Country name. Absent when GeoNames sent none.'),
        distanceInKm: z
          .number()
          .optional()
          .describe(
            'Kilometres from the point to this country as GeoNames maps it, to the metre. Present only when no country contains the point and this one was matched within coastalBufferKm.',
          ),
      })
      .optional()
      .describe(
        'The country containing the point, or with coastalBufferKm the nearest country within that distance (then distanceInKm is set); absent offshore, in border lakes, and in polar or unmapped areas.',
      ),
    adminLevels: z
      .array(
        z
          .object({
            level: z.number().describe('Admin level: 1 for the first-order division, up to 5.'),
            code: z
              .string()
              .optional()
              .describe(
                "GeoNames admin code at this level. At levels 1 to 4, pass it as written to geonames_search_places as that level's adminCode (adminCode1 to adminCode4), with the level 1 code as adminCode1 and country.countryCode in countries, to search inside the division; level 5 has no search filter.",
              ),
            name: z.string().optional().describe('Name of the division.'),
            geonameId: z
              .number()
              .optional()
              .describe('GeoNames feature id of the division: pass it to geonames_get_place.'),
            isoCode: z
              .string()
              .optional()
              .describe(
                'ISO 3166-2 code of the division, subdivision part only (IDF, not FR-IDF), where one exists.',
              ),
          })
          .describe(
            'One admin division containing the point, or for a country matched within coastalBufferKm, the one nearest it.',
          ),
      )
      .describe(
        'Admin divisions containing the point, first level first; for a country matched within coastalBufferKm, the divisions of its part nearest the point. Empty offshore, where GeoNames records no subdivision for the country, or where the point lies outside all of them (such as in a lake).',
      ),
    ocean: z
      .object({
        name: z.string().describe('Name of the ocean or sea.'),
        geonameId: z
          .number()
          .optional()
          .describe('GeoNames feature id of the water body. Absent when GeoNames has none.'),
      })
      .optional()
      .describe(
        'The ocean or sea at the point; present only when no country contains it or lies within coastalBufferKm.',
      ),
    nearbyKind: z
      .enum(NEARBY_KINDS)
      .describe(
        'What nearby lists: populated_places, features (featureClasses or featureCodes was set), or none (nearbyLimit 0).',
      ),
    nearby: z
      .array(
        z
          .object({
            geonameId: z
              .number()
              .describe(
                'GeoNames feature id: pass it to geonames_get_place or geonames_get_hierarchy.',
              ),
            name: z.string().describe('Name of the place or feature, as GeoNames displays it.'),
            toponymName: z
              .string()
              .describe("GeoNames' main name for the feature, often the local-language form."),
            featureClass: z
              .string()
              .optional()
              .describe('One-letter feature class (P populated place, T terrain, H water, …).'),
            featureCode: z
              .string()
              .optional()
              .describe(
                'Feature code, such as PPL (populated place), PPLX (section), PPLH (historical place), or MT (mountain).',
              ),
            featureName: z.string().optional().describe("GeoNames' name for the feature code."),
            countryCode: z
              .string()
              .optional()
              .describe('ISO 3166-1 alpha-2 code of the containing country.'),
            adminName1: z
              .string()
              .optional()
              .describe('Name of the first-order admin division containing it.'),
            lat: z
              .number()
              .optional()
              .describe('Latitude in decimal degrees. Absent when GeoNames sent none.'),
            lng: z
              .number()
              .optional()
              .describe('Longitude in decimal degrees. Absent when GeoNames sent none.'),
            distanceInKm: z
              .number()
              .optional()
              .describe(
                'Distance from the point in kilometres. Absent when GeoNames sent no usable value.',
              ),
            population: z
              .number()
              .optional()
              .describe('Population. Absent when GeoNames records none.'),
          })
          .describe('One nearby place or feature.'),
      )
      .describe('Nearest places or features, nearest first; empty when nearbyKind is none.'),
    timezone: z
      .object({
        timezoneId: z
          .string()
          .optional()
          .describe('IANA timezone id, such as Europe/Paris. Absent offshore.'),
        countryCode: z
          .string()
          .optional()
          .describe('ISO 3166-1 alpha-2 code of the timezone country. Absent offshore.'),
        rawOffsetInHours: z.number().describe('Standard UTC offset in hours, without DST.'),
        gmtOffsetInHours: z
          .number()
          .describe('UTC offset in hours on 1 January of the current local year.'),
        dstOffsetInHours: z
          .number()
          .describe(
            "UTC offset in hours on 1 July of the current local year. Without a timezoneId the offsets are GeoNames' open-water estimate, which has no DST, so both equal rawOffsetInHours.",
          ),
        localTime: z
          .string()
          .optional()
          .describe('Current local time, YYYY-MM-DD HH:mm. Absent offshore.'),
        sunrise: z
          .string()
          .optional()
          .describe(
            "Local sunrise on localTime's date, YYYY-MM-DD HH:mm. Absent offshore, in polar day or night, and when GeoNames has none for that date.",
          ),
        sunset: z
          .string()
          .optional()
          .describe(
            'Local sunset of the same day as sunrise, YYYY-MM-DD HH:mm; it can fall after midnight. Absent offshore, in polar day or night, and when GeoNames has none for that date.',
          ),
      })
      .optional()
      .describe('The timezone at the point; present only with includeTimezone.'),
  }),
  enrichment: {
    truncated: z
      .boolean()
      .describe('True when more places or features lie within the radius than nearby holds.'),
    shown: z.number().describe('Nearby places or features returned.'),
    cap: z
      .number()
      .describe('The nearbyLimit applied: nearbyLimit as given, or 499 when it asked for more.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when the point is offshore, in a border lake, or in a polar or unmapped area, its country was matched within coastalBufferKm, GeoNames returned no admin division for its country at this point, nothing is nearby, more lie within the radius than nearby holds (naming a nearbyLimit held to 499, and past 499 the geonames_search_places call that lists the rest), or no IANA timezone covers it.',
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'unknown_feature_code',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A featureCodes entry is not a GeoNames feature code.',
      recovery:
        'Look up valid codes with geonames_list_reference topic feature_codes, then retry with a listed code.',
      severity: 'notice',
    },
    {
      reason: 'conflicting_filters',
      code: JsonRpcErrorCode.ValidationError,
      when: 'cities was combined with featureClasses or featureCodes.',
      recovery:
        'Call geonames_reverse_geocode again with cities for the nearest populated places, or featureClasses/featureCodes for the nearest features of a type, not both.',
      severity: 'notice',
    },
    {
      reason: 'feature_filter_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: "featureClasses and featureCodes are both set and a code's class is not listed or a listed class has no listed code. GeoNames intersects the two lists, so those entries match nothing.",
      recovery:
        'Call geonames_reverse_geocode again with featureCodes alone (each code implies its class) or featureClasses alone; for a whole class plus codes of another class, make one call per class.',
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
    const startedAt = Date.now();
    const clamp = clampLimit(input.nearbyLimit, MAX_NEARBY, 'nearbyLimit');
    const nearbyLimit = clamp.applied;
    ctx.enrich({ truncated: false, shown: 0, cap: nearbyLimit });
    const { lat, lng, radiusKm, cities, featureClasses, featureCodes, coastalBufferKm } = input;
    if (cities !== undefined && (featureClasses !== undefined || featureCodes !== undefined)) {
      throw ctx.fail(
        'conflicting_filters',
        'cities narrows the nearest populated places, while featureClasses and featureCodes switch to the nearest features of a type; pass one or the other.',
      );
    }
    const unknownCodes = featureCodes?.filter((code) => getFeatureCode(code) === undefined) ?? [];
    if (unknownCodes.length > 0) {
      throw ctx.fail(
        'unknown_feature_code',
        `Not a GeoNames feature code: ${unknownCodes.join(', ')}.`,
        { featureCodes: unknownCodes },
      );
    }
    const mismatch = featureFilterMismatch({ featureClasses, featureCodes });
    if (mismatch !== undefined) {
      const { message, ...offending } = mismatch;
      throw ctx.fail('feature_filter_mismatch', message, offending);
    }

    const service = getGeoNamesService();
    const account = service.resolveAccount(input.geonamesUsername);
    const nearbyKind: NearbyKind =
      nearbyLimit === 0
        ? 'none'
        : featureClasses !== undefined || featureCodes !== undefined
          ? 'features'
          : 'populated_places';

    /** Containment, then the ocean only when no country contains the point or lies within the buffer. */
    const locate = async (): Promise<{ subdivision?: Subdivision; ocean?: Ocean }> => {
      const subdivision = await service.subdivision(lat, lng, account, ctx, {
        bufferKm: coastalBufferKm,
      });
      if (subdivision !== undefined) return { subdivision };
      const remainingMs = TOOL_BUDGET_MS - (Date.now() - startedAt);
      const ocean = await service.ocean(lat, lng, account, ctx, {
        deadlineMs: Math.min(OCEAN_BUDGET_MS, remainingMs),
      });
      return ocean === undefined ? {} : { ocean };
    };
    /** One row past nearbyLimit: the extra row is what says more lie within the radius. */
    const nearbyParams = { lat, lng, radiusKm, limit: nearbyLimit + 1 };
    let nearbyLeg: Promise<Toponym[]> = Promise.resolve([]);
    if (nearbyKind === 'populated_places') {
      nearbyLeg = service.nearbyPlaces({ ...nearbyParams, cities }, account, ctx);
    } else if (nearbyKind === 'features') {
      nearbyLeg = service.nearbyFeatures(
        { ...nearbyParams, featureClasses, featureCodes },
        account,
        ctx,
      );
    }
    const [{ subdivision, ocean }, nearbyRows, timezone] = await Promise.all([
      locate(),
      nearbyLeg,
      input.includeTimezone ? service.timezone(lat, lng, account, ctx) : undefined,
    ]);
    const nearby = nearbyRows.slice(0, nearbyLimit);

    const shown = nearby.length;
    ctx.enrich({ shown });
    const fragments: string[] = [];
    if (subdivision === undefined && ocean !== undefined) {
      fragments.push(
        coastalBufferKm > 0
          ? `No country lies within ${coastalBufferKm} km of this point; it lies in ${ocean.name}.`
          : `No country contains this point; it lies in ${ocean.name}. A harbor or shoreline point just outside a country's outline resolves to the water body: set coastalBufferKm (up to ${MAX_COASTAL_BUFFER_KM}) to match the nearest country within that distance.`,
      );
    } else if (subdivision === undefined) {
      const noCountry =
        coastalBufferKm > 0
          ? `GeoNames has no country within ${coastalBufferKm} km of this point and no ocean for it`
          : 'GeoNames has no country or ocean for this point';
      const alreadyQueriedLakes =
        nearbyKind === 'features' &&
        (featureCodes?.includes('LK') ||
          (featureCodes === undefined && featureClasses?.includes('H')));
      fragments.push(
        alreadyQueriedLakes
          ? `${noCountry} (a lake shared by several countries, a polar area, or an unmapped area); call geonames_search_places with a boundingBox around it to find other named features.`
          : `${noCountry} (a lake shared by several countries, a polar area, or an unmapped area); call geonames_reverse_geocode with featureCodes ["LK"] and nearbyLimit above 0 (without cities, raising radiusKm past 20 if none is returned) to list the nearest lakes, or call geonames_search_places with a boundingBox around it to find other named features.`,
      );
      if (coastalBufferKm === 0) {
        fragments.push(
          `A shoreline or lake point just outside a country's outline can land here too: set coastalBufferKm (up to ${MAX_COASTAL_BUFFER_KM}) to match the nearest country within that distance.`,
        );
      }
    } else if (subdivision.country?.distanceInKm !== undefined) {
      const { countryCode, countryName, distanceInKm } = subdivision.country;
      const label = countryName === undefined ? countryCode : `${countryName} (${countryCode})`;
      fragments.push(
        `No country contains this point exactly; ${label} was matched ${distanceInKm} km away, within the ${coastalBufferKm} km coastal buffer.`,
      );
    }
    if (subdivision?.country !== undefined && subdivision.adminLevels.length === 0) {
      fragments.push(
        "GeoNames returned no admin division at this point: it may record none for the country, or the point may lie outside all of them (as in a lake). Call geonames_get_children with the country's geonameId (from geonames_get_countries) to list any divisions it has.",
      );
    }
    const widen =
      radiusKm < MAX_RADIUS_KM
        ? `raise radiusKm (max ${MAX_RADIUS_KM})`
        : 'search a wider area with geonames_search_places and a boundingBox';
    if (nearbyKind === 'populated_places' && shown === 0) {
      fragments.push(
        `No populated place within ${radiusKm} km${cities === undefined ? '' : ` in ${cities}`}; ${widen}${cities === undefined ? '' : ' or drop cities'}.`,
      );
    }
    if (nearbyKind === 'features' && shown === 0) {
      // Past feature_filter_mismatch, any listed classes are the codes' own: the codes are the filter.
      const filter =
        featureCodes === undefined
          ? `of class ${featureClasses?.join(', ')}`
          : `with code ${featureCodes.join(', ')}`;
      fragments.push(
        `No feature ${filter} within ${radiusKm} km; ${widen} or widen the feature filter (geonames_list_reference topic feature_codes).`,
      );
    }
    if (nearbyRows.length > nearbyLimit) {
      ctx.enrich.truncated({ shown, cap: nearbyLimit });
      if (clamp.fragment !== undefined) fragments.push(clamp.fragment);
      if (nearbyLimit < MAX_NEARBY) {
        fragments.push(
          `Only the nearest ${nearbyLimit} are listed, and more lie within ${radiusKm} km; raise nearbyLimit (max ${MAX_NEARBY}) to see them.`,
        );
      } else {
        /** The search filter that selects what this nearby lookup lists. */
        const filter =
          nearbyKind === 'features'
            ? { featureClasses, featureCodes }
            : { featureClasses: ['P'], cities };
        const args = { ...filter, boundingBox: radiusBox(lat, lng, radiusKm), limit: SEARCH_PAGE };
        fragments.push(
          `Only the nearest ${MAX_NEARBY} are listed, ${clamp.fragment === undefined ? 'the most one call returns, ' : ''}and more lie within ${radiusKm} km.`,
          `To list them all, call geonames_search_places with ${JSON.stringify(args)}: the box encloses the radius, but the search lists its rows in relevance order, not by distance, so read every page (the search reaches its first 6,000 rows; split a box whose totalCount runs past that) and keep the rows whose lat and lng lie within ${radiusKm} km of this point.`,
        );
      }
    }
    if (input.includeTimezone && timezone?.timezoneId === undefined) {
      fragments.push(
        timezone === undefined
          ? 'GeoNames has no timezone for this point.'
          : "No IANA timezone covers this point; the offsets are GeoNames' estimate for open water.",
      );
    }
    if (fragments.length > 0) ctx.enrich.notice(fragments.join(' '));

    return {
      lat,
      lng,
      ...(subdivision?.country === undefined ? {} : { country: subdivision.country }),
      adminLevels: subdivision?.adminLevels ?? [],
      ...(ocean === undefined ? {} : { ocean }),
      nearbyKind,
      nearby: nearby.map(toNearby),
      ...(timezone === undefined ? {} : { timezone: toTimezone(timezone) }),
    };
  },

  format: (result) => {
    const lines = [`## GeoNames reverse geocode of ${result.lat}, ${result.lng}`, ''];
    const { country, ocean, timezone } = result;
    lines.push(
      `**Country:** ${
        country === undefined
          ? 'None'
          : `${country.countryName === undefined ? '' : `${inlineText(country.countryName)} `}(${inlineText(country.countryCode)})${country.distanceInKm === undefined ? '' : `, ${country.distanceInKm} km away (matched within the coastal buffer)`}`
      }`,
    );
    if (ocean !== undefined) {
      lines.push(
        `**Ocean or sea:** ${inlineText(ocean.name)}${ocean.geonameId === undefined ? '' : ` (geonameId ${ocean.geonameId})`}`,
      );
    }

    lines.push('', '### Admin divisions');
    if (result.adminLevels.length === 0) {
      lines.push(
        country === undefined
          ? 'None: no country contains this point.'
          : 'None returned at this point (the country may have none recorded, or the point may lie outside its divisions, as in a lake).',
      );
    } else {
      lines.push('| Level | Name | Code | geonameId | ISO 3166-2 |', '|:---|:---|:---|:---|:---|');
      for (const level of result.adminLevels) {
        lines.push(
          `| ADM${level.level} | ${orNotAvailable(level.name)} | ${orNotAvailable(level.code)} | ${orNotAvailable(level.geonameId)} | ${orNotAvailable(level.isoCode)} |`,
        );
      }
    }

    lines.push('', `### ${NEARBY_TITLES[result.nearbyKind]} (nearbyKind ${result.nearbyKind})`);
    if (result.nearby.length === 0) {
      lines.push(result.nearbyKind === 'none' ? 'Not requested.' : 'None within the radius.');
    } else {
      lines.push(
        '| Distance (km) | geonameId | Name | Feature | Country | First-level division | Population | Lat, Lng |',
        '|:---|:---|:---|:---|:---|:---|:---|:---|',
      );
      for (const row of result.nearby) {
        const name =
          row.toponymName === row.name
            ? tableCell(row.name)
            : `${tableCell(row.name)} (toponym: ${tableCell(row.toponymName)})`;
        const feature =
          row.featureCode === undefined && row.featureClass === undefined
            ? 'Not available'
            : [
                row.featureCode && tableCell(row.featureCode),
                row.featureName && tableCell(row.featureName),
                row.featureClass && `(class ${tableCell(row.featureClass)})`,
              ]
                .filter(Boolean)
                .join(' ');
        lines.push(
          `| ${[
            orNotAvailable(row.distanceInKm),
            row.geonameId,
            name,
            feature,
            orNotAvailable(row.countryCode),
            orNotAvailable(row.adminName1),
            row.population === undefined ? 'Not available' : row.population.toLocaleString('en-US'),
            row.lat === undefined || row.lng === undefined
              ? 'Not available'
              : `${row.lat}, ${row.lng}`,
          ].join(' | ')} |`,
        );
      }
    }

    if (timezone !== undefined) {
      lines.push(
        '',
        '### Timezone',
        `- **IANA id:** ${timezone.timezoneId === undefined ? 'Not available' : inlineText(timezone.timezoneId)}`,
        `- **Country:** ${timezone.countryCode === undefined ? 'Not available' : inlineText(timezone.countryCode)}`,
        `- **UTC offsets (hours):** standard ${timezone.rawOffsetInHours}, 1 January ${timezone.gmtOffsetInHours}, 1 July ${timezone.dstOffsetInHours}`,
        `- **Local time:** ${timezone.localTime === undefined ? 'Not available' : inlineText(timezone.localTime)}`,
        `- **Sunrise:** ${timezone.sunrise === undefined ? 'Not available' : inlineText(timezone.sunrise)}`,
        `- **Sunset:** ${timezone.sunset === undefined ? 'Not available' : inlineText(timezone.sunset)}`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
