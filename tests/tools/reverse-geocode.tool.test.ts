/**
 * @fileoverview geonames_reverse_geocode: input normalization and blank-as-unset, the upstream
 * sequence each option selects, row mapping, every notice, the legs failing together as the
 * design specifies (first rejection wins, no partial output, completed legs stay cached), the
 * declared error contracts on the wire, the required enrichment on the zero-result and
 * under-cap pages, upstream failure classes per leg, and format() parity with structuredContent.
 * @module tests/tools/reverse-geocode.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reverseGeocodeTool } from '@/mcp-server/tools/definitions/reverse-geocode.tool.js';
import { searchPlacesTool } from '@/mcp-server/tools/definitions/search-places.tool.js';
import { getGeoNamesService, initGeoNamesService } from '@/services/geonames/geonames-service.js';
import { readLine } from '../fixtures/commonmark.js';
import {
  declaredError,
  expectDeclaredError,
  expectInOrder,
} from '../fixtures/contract-assertions.js';
import {
  BASE_URL,
  brokenStreamResponse,
  CALLER_USERNAME,
  EMPTY_GEONAMES_BODY,
  jsonResponse,
  NEARBY_BODY,
  OCEAN_BODY,
  OCEAN_NO_ID_BODY,
  quotaMessage,
  SEARCH_BODY,
  SERVER_USERNAME,
  SUBDIVISION_PARIS_BODY,
  statusEnvelope,
  TIMEZONE_ACCRA_BODY,
  TIMEZONE_AUCKLAND_DATED_BODY,
  TIMEZONE_OFFSHORE_BODY,
  TIMEZONE_OPEN_PACIFIC_BODY,
  TIMEZONE_PARIS_BODY,
  TIMEZONE_POLAR_DATED_BODY,
  TIMEZONE_REYKJAVIK_BODY,
  TIMEZONE_SYDNEY_BODY,
  TIMEZONE_TONGA_DATED_BODY,
  textResponse,
} from '../fixtures/geonames-upstream.js';
import {
  NEARBY_PEAKS_BODY,
  NEARBY_TOKYO_BODY,
  nearbyPlacesBody,
  SUBDIVISION_HUDSON_BUFFERED_BODY,
  SUBDIVISION_KEHL_BODY,
  SUBDIVISION_SEATTLE_BODY,
} from '../fixtures/geonames-upstream-spatial.js';
import {
  allText,
  errorOf,
  fixedNow,
  headingLines,
  inertCreatePacer,
  installService,
  paramsOf,
  type Responder,
  requestedUrls,
  sheddingCreatePacer,
  successOf,
  tableRows,
  textOf,
  wire,
} from '../fixtures/service-harness.js';

type Input = Parameters<typeof runToolContract<typeof reverseGeocodeTool>>[1];

interface Nearby {
  adminName1?: string;
  countryCode?: string;
  distanceInKm?: number;
  featureClass?: string;
  featureCode?: string;
  featureName?: string;
  geonameId: number;
  lat?: number;
  lng?: number;
  name: string;
  population?: number;
  toponymName: string;
}

interface Page {
  adminLevels: {
    code?: string;
    geonameId?: number;
    isoCode?: string;
    level: number;
    name?: string;
  }[];
  cap: number;
  country?: { countryCode: string; countryName?: string; distanceInKm?: number };
  lat: number;
  lng: number;
  nearby: Nearby[];
  nearbyKind: string;
  notice?: string;
  ocean?: { geonameId?: number; name: string };
  shown: number;
  timezone?: Record<string, unknown>;
  truncated: boolean;
}

const run = (input: unknown) => runToolContract(reverseGeocodeTool, input as Input);

const page = (result: Parameters<typeof successOf>[0]) => successOf<Page>(result);

/** Central Paris, a public landmark point. */
const PARIS = { lat: 48.8566, lng: 2.3522 } as const;

/** Open Atlantic: no country contains it. */
const SEA = { lat: 30, lng: -40 } as const;

const noContainment = () => jsonResponse(statusEnvelope(15, 'no administrative subdivision found'));

interface Routes {
  features?: Responder;
  ocean?: Responder;
  places?: Responder;
  subdivision?: Responder;
  timezone?: Responder;
}

/**
 * Routes every leg: Paris containment, a Seattle-shaped nearby list, the Atlantic, and Paris
 * time, on a service clock pinned at `FIXED_NOW` unless `now` is given.
 */
const serve = (routes: Routes = {}, options: { now?: () => number; server?: boolean } = {}) =>
  installService(
    {
      countrySubdivisionJSON: routes.subdivision ?? (() => jsonResponse(SUBDIVISION_PARIS_BODY)),
      oceanJSON: routes.ocean ?? (() => jsonResponse(OCEAN_BODY)),
      findNearbyPlaceNameJSON: routes.places ?? (() => jsonResponse(NEARBY_BODY)),
      findNearbyJSON: routes.features ?? (() => jsonResponse(NEARBY_PEAKS_BODY)),
      timezoneJSON: routes.timezone ?? (() => jsonResponse(TIMEZONE_PARIS_BODY)),
    },
    { now: fixedNow, ...options },
  );

/** A service clock that reads `iso`. */
const clockAt = (iso: string) => () => Date.parse(iso);

/** Serves an offshore point: containment finds nothing, the ocean answers, nothing is nearby. */
const serveOffshore = (routes: Routes = {}) =>
  serve({
    subdivision: noContainment,
    places: () => jsonResponse(EMPTY_GEONAMES_BODY),
    features: () => jsonResponse(EMPTY_GEONAMES_BODY),
    timezone: () => jsonResponse(TIMEZONE_OFFSHORE_BODY),
    ...routes,
  });

const endpoints = (fetchFake: ReturnType<typeof serve>) =>
  requestedUrls(fetchFake).map((url) => url.pathname.slice(1));

/** Request params of the first call to `endpoint`, minus `username`. */
const sentTo = (fetchFake: ReturnType<typeof serve>, endpoint: string) => {
  const url = requestedUrls(fetchFake).find((candidate) => candidate.pathname === `/${endpoint}`);
  if (!url) throw new Error(`no request to ${endpoint}`);
  return paramsOf(url);
};

const status =
  (value: number, message: string, http = 200): Responder =>
  () =>
    jsonResponse(statusEnvelope(value, message), http);

/**
 * Answers a nearby endpoint the way GeoNames does when `total` places lie within the radius:
 * the nearest `maxRows` of them (geonameIds 5800000 upward).
 */
const nearest =
  (total: number): Responder =>
  (url) =>
    jsonResponse({
      geonames: nearbyPlacesBody(total).geonames.slice(0, Number(url.searchParams.get('maxRows'))),
    });

/** The geonameIds of the nearest `count` rows {@link nearest} serves. */
const nearestIds = (count: number) =>
  Array.from({ length: count }, (_, index) => 5_800_000 + index);

/** A promise settled from outside, to order two legs deterministically. */
function deferred() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, promise };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  getGeoNamesService().dispose();
  vi.useRealTimers();
});

describe('input normalization', () => {
  it('requires lat and lng', async () => {
    const fetchFake = serve();
    for (const input of [{}, { lat: 1 }, { lng: 1 }]) {
      const error = errorOf(await run(input));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
    }
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it.each([
    [{ lat: 90.0001, lng: 0 }, 'lat'],
    [{ lat: -90.5, lng: 0 }, 'lat'],
    [{ lat: 0, lng: 180.01 }, 'lng'],
    [{ lat: 0, lng: -181 }, 'lng'],
    [{ lat: 'north', lng: 0 }, 'lat'],
    [{ lat: '', lng: 0 }, 'lat'],
    [{ lat: 0, lng: null }, 'lng'],
  ])('rejects the coordinate %j', async (point, field) => {
    const fetchFake = serve();
    const error = errorOf(await run(point));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.issues).toEqual([expect.objectContaining({ path: [field] })]);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('accepts the coordinate extremes and 0, sending each as written', async () => {
    for (const point of [
      { lat: 90, lng: 180 },
      { lat: -90, lng: -180 },
      { lat: 0, lng: 0 },
    ]) {
      const fetchFake = serve();
      const result = page(await run({ ...point, nearbyLimit: 0 }));
      expect(result).toMatchObject(point);
      expect(sentTo(fetchFake, 'countrySubdivisionJSON')).toEqual([
        ['lat', String(point.lat)],
        ['lng', String(point.lng)],
        ['level', '5'],
      ]);
    }
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'five', true, { rows: 5 }])(
    'rejects nearbyLimit %j before any request',
    async (nearbyLimit) => {
      const fetchFake = serve();
      const error = errorOf(await run({ ...PARIS, nearbyLimit }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['nearbyLimit'] })]);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('accepts nearbyLimit 0 and above, reporting the applied value, held to 499, as cap', async () => {
    serve();
    expect(page(await run({ ...PARIS, nearbyLimit: 0 })).cap).toBe(0);
    expect(page(await run({ ...PARIS, nearbyLimit: 1 })).cap).toBe(1);
    expect(page(await run({ ...PARIS, nearbyLimit: 499 })).cap).toBe(499);
    expect(page(await run({ ...PARIS, nearbyLimit: 500 })).cap).toBe(499);
    expect(page(await run({ ...PARIS, nearbyLimit: 1001 })).cap).toBe(499);
  });

  it('names the 499 cap, the clamp, and the default in the nearbyLimit description', () => {
    expect(reverseGeocodeTool.input.shape.nearbyLimit.description).toBe(
      'How many nearest places or features to list, at least 0. This tool returns at most 499 per call: a larger nearbyLimit is held to 499, and the notice says so when more lie within the radius. Default 5. 0 skips the nearby lookup and its 3 or 4 credits.',
    );
  });

  it.each(['', null])('reads an empty or null nearbyLimit (%j) as the default 5', async (blank) => {
    const fetchFake = serve();
    expect(page(await run({ ...PARIS, nearbyLimit: blank })).cap).toBe(5);
    expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toContainEqual(['maxRows', '6']);
  });

  it.each([0, -1, 300.01, 301, 'wide', true])('rejects radiusKm %j', async (radiusKm) => {
    const error = errorOf(await run({ ...PARIS, radiusKm }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it.each([0.5, 300])('accepts radiusKm %j', async (radiusKm) => {
    const fetchFake = serve();
    await run({ ...PARIS, radiusKm });
    expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toContainEqual([
      'radius',
      String(radiusKm),
    ]);
  });

  it.each(['', null])('reads an empty or null radiusKm (%j) as the default 20', async (blank) => {
    const fetchFake = serve();
    await run({ ...PARIS, radiusKm: blank });
    expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toContainEqual(['radius', '20']);
  });

  it.each(['', null])('reads an empty or null includeTimezone (%j) as false', async (blank) => {
    const fetchFake = serve();
    const result = page(await run({ ...PARIS, includeTimezone: blank }));
    expect(result).not.toHaveProperty('timezone');
    expect(endpoints(fetchFake)).not.toContain('timezoneJSON');
  });

  describe('stringified numeric and boolean inputs and 499-row cap', () => {
    it('accepts canonical numeric and boolean strings on optional inputs', async () => {
      const fetchFake = serve();
      const result = page(
        await run({
          lat: '48.8566',
          lng: '2.3522',
          nearbyLimit: ' 2 ',
          radiusKm: '25.5',
          includeTimezone: ' true ',
          coastalBufferKm: '5.5',
        }),
      );
      expect(result.cap).toBe(2);
      expect(result.timezone).toBeDefined();
      expect(sentTo(fetchFake, 'countrySubdivisionJSON')).toContainEqual(['radius', '5.5']);
      expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toContainEqual(['radius', '25.5']);
      expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toContainEqual(['maxRows', '3']);

      const fetchFalse = serve();
      const noTz = page(
        await run({
          ...PARIS,
          nearbyLimit: '0',
          includeTimezone: ' false ',
          coastalBufferKm: '0',
        }),
      );
      expect(noTz.cap).toBe(0);
      expect(noTz.nearbyKind).toBe('none');
      expect(noTz).not.toHaveProperty('timezone');
      expect(endpoints(fetchFalse)).toEqual(['countrySubdivisionJSON']);
    });

    it.each([' ', '  ', '\t\n', '05', '5 km', '1e3', '0x10', '-0', '1.50'])(
      'rejects whitespace-only or non-canonical numeric string %j on optional numeric inputs',
      async (bad) => {
        const fetchFake = serve();
        for (const args of [
          { ...PARIS, nearbyLimit: bad },
          { ...PARIS, radiusKm: bad },
          { ...PARIS, coastalBufferKm: bad },
        ]) {
          expect(errorOf(await run(args)).code).toBe(JsonRpcErrorCode.InvalidParams);
        }
        expect(fetchFake).not.toHaveBeenCalled();
      },
    );

    it('rejects float string "5.5" on integer nearbyLimit', async () => {
      expect(errorOf(await run({ ...PARIS, nearbyLimit: '5.5' })).code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
    });

    it.each([' ', '  ', 'TRUE', 'FALSE', 'True', '1', '0', 'yes', 'no', 0, 1])(
      'rejects non-canonical boolean value %j on includeTimezone',
      async (bad) => {
        const fetchFake = serve();
        expect(errorOf(await run({ ...PARIS, includeTimezone: bad })).code).toBe(
          JsonRpcErrorCode.InvalidParams,
        );
        expect(fetchFake).not.toHaveBeenCalled();
      },
    );

    it('accepts nearbyLimit 499 with maxRows=500 and clamps 500 and 1001 with 6,000-row search recipe', async () => {
      const fetchAtCap = serve({ places: nearest(500) });
      const atCap = page(await run({ ...PARIS, nearbyLimit: 499 }));
      expect(sentTo(fetchAtCap, 'findNearbyPlaceNameJSON')).toContainEqual(['maxRows', '500']);
      expect(atCap).toMatchObject({
        cap: 499,
        shown: 499,
        truncated: true,
        notice:
          'Only the nearest 499 are listed, the most one call returns, and more lie within 20 km. To list them all, call geonames_search_places with {"featureClasses":["P"],"boundingBox":{"north":49.0383,"south":48.6749,"east":2.6284,"west":2.076},"limit":1000}: the box encloses the radius, but the search lists its rows in relevance order, not by distance, so read every page (the search reaches its first 6,000 rows; split a box whose totalCount runs past that) and keep the rows whose lat and lng lie within 20 km of this point.',
      });

      for (const requested of [500, 1001]) {
        const fetchClamped = serve({ places: nearest(500) });
        const clamped = page(await run({ ...PARIS, nearbyLimit: requested }));
        expect(sentTo(fetchClamped, 'findNearbyPlaceNameJSON')).toContainEqual(['maxRows', '500']);
        expect(clamped).toMatchObject({
          cap: 499,
          shown: 499,
          truncated: true,
          notice: `nearbyLimit ${requested} was capped at 499, the most this tool returns per call. Only the nearest 499 are listed, and more lie within 20 km. To list them all, call geonames_search_places with {"featureClasses":["P"],"boundingBox":{"north":49.0383,"south":48.6749,"east":2.6284,"west":2.076},"limit":1000}: the box encloses the radius, but the search lists its rows in relevance order, not by distance, so read every page (the search reaches its first 6,000 rows; split a box whose totalCount runs past that) and keep the rows whose lat and lng lie within 20 km of this point.`,
        });
      }
    });
  });

  it.each(['', ' ', '\t'])('reads a blank cities (%j) as unset', async (blank) => {
    const fetchFake = serve();
    const result = await run({ ...PARIS, cities: blank });
    expect(page(result).nearbyKind).toBe('populated_places');
    expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON').map(([name]) => name)).not.toContain(
      'cities',
    );
  });

  it.each(['cities500', 'cities', 'big'])('rejects cities %j', async (cities) => {
    const error = errorOf(await run({ ...PARIS, cities }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['cities'] })]);
  });

  it.each(['', '  ', ',', []])(
    'reads blank featureClasses and featureCodes %j as unset',
    async (blank) => {
      const fetchFake = serve();
      const result = page(
        await run({ ...PARIS, featureClasses: blank, featureCodes: blank, cities: 'cities1000' }),
      );
      expect(result.nearbyKind).toBe('populated_places');
      expect(endpoints(fetchFake).sort()).toEqual([
        'countrySubdivisionJSON',
        'findNearbyPlaceNameJSON',
      ]);
    },
  );

  it.each([
    ['p, t', ['P', 'T']],
    [
      ['h', 'S'],
      ['H', 'S'],
    ],
    ['a', ['A']],
  ])('normalizes featureClasses %j', async (featureClasses, expected) => {
    const fetchFake = serve();
    const result = page(await run({ ...PARIS, featureClasses }));
    expect(result.nearbyKind).toBe('features');
    expect(sentTo(fetchFake, 'findNearbyJSON').filter(([name]) => name === 'featureClass')).toEqual(
      expected.map((code) => ['featureClass', code]),
    );
  });

  it.each(['Z', 'PP', '7', ['P', 'X']])('rejects featureClasses %j', async (featureClasses) => {
    const error = errorOf(await run({ ...PARIS, featureClasses }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it.each([
    ['t.mt, PK', ['MT', 'PK']],
    [
      ['p.pplc', ' airp '],
      ['PPLC', 'AIRP'],
    ],
    ['LK', ['LK']],
  ])('normalizes featureCodes %j, dropping a class prefix', async (featureCodes, expected) => {
    const fetchFake = serve();
    await run({ ...PARIS, featureCodes });
    expect(sentTo(fetchFake, 'findNearbyJSON').filter(([name]) => name === 'featureCode')).toEqual(
      expected.map((code) => ['featureCode', code]),
    );
  });

  it.each(['M', 'TOOLONG', 'm-t', ['MT', '!!']])(
    'rejects featureCodes %j',
    async (featureCodes) => {
      const error = errorOf(await run({ ...PARIS, featureCodes }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    },
  );

  it('rejects more than twenty featureCodes', async () => {
    const codes =
      'MT,PK,LK,AIRP,PPL,ADM1,ADM2,ADM3,ADM4,ADM5,STM,ISL,HLL,VLC,RSV,PRK,CH,HTL,BDG,CMTY,ZOO';
    const error = errorOf(await run({ ...PARIS, featureCodes: codes }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it.each(['two words', 'x'.repeat(65)])(
    'rejects geonamesUsername %j',
    async (geonamesUsername) => {
      const result = await run({ ...PARIS, geonamesUsername });
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(JSON.stringify(result)).not.toContain('two words');
    },
  );
});

describe('the upstream sequence', () => {
  it('default call: containment, then the nearest populated places, nothing else', async () => {
    const fetchFake = serve();
    const result = page(await run(PARIS));
    expect(result.nearbyKind).toBe('populated_places');
    expect(endpoints(fetchFake).sort()).toEqual([
      'countrySubdivisionJSON',
      'findNearbyPlaceNameJSON',
    ]);
    expect(sentTo(fetchFake, 'countrySubdivisionJSON')).toEqual([
      ['lat', '48.8566'],
      ['lng', '2.3522'],
      ['level', '5'],
    ]);
    expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toEqual([
      ['lat', '48.8566'],
      ['lng', '2.3522'],
      ['radius', '20'],
      ['maxRows', '6'],
    ]);
  });

  it.each([1, 499])(
    'asks both nearby endpoints for one row past nearbyLimit %i',
    async (nearbyLimit) => {
      const fetchFake = serve();
      await run({ ...PARIS, nearbyLimit });
      await run({ ...PARIS, nearbyLimit, featureCodes: 'MT' });
      expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toContainEqual([
        'maxRows',
        String(nearbyLimit + 1),
      ]);
      expect(sentTo(fetchFake, 'findNearbyJSON')).toContainEqual([
        'maxRows',
        String(nearbyLimit + 1),
      ]);
    },
  );

  it.each([500, 600, 1001])(
    'asks both nearby endpoints for 500 rows when nearbyLimit %i is held to 499',
    async (nearbyLimit) => {
      const fetchFake = serve();
      await run({ ...PARIS, nearbyLimit });
      await run({ ...PARIS, nearbyLimit, featureCodes: 'MT' });
      expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toContainEqual(['maxRows', '500']);
      expect(sentTo(fetchFake, 'findNearbyJSON')).toContainEqual(['maxRows', '500']);
    },
  );

  it('nearbyLimit 0 skips the nearby lookup', async () => {
    const fetchFake = serve();
    const result = page(await run({ ...PARIS, nearbyLimit: 0 }));
    expect(endpoints(fetchFake)).toEqual(['countrySubdivisionJSON']);
    expect(result).toMatchObject({
      nearbyKind: 'none',
      nearby: [],
      shown: 0,
      cap: 0,
      truncated: false,
    });
    expect(result).not.toHaveProperty('notice');
  });

  it('nearbyLimit 0 skips the nearby lookup even when feature filters are set', async () => {
    const fetchFake = serve();
    const result = page(await run({ ...PARIS, nearbyLimit: 0, featureCodes: 'MT' }));
    expect(result.nearbyKind).toBe('none');
    expect(endpoints(fetchFake)).toEqual(['countrySubdivisionJSON']);
  });

  it('cities adds the tier to the populated-places call only', async () => {
    const fetchFake = serve();
    await run({ ...PARIS, cities: 'cities15000', radiusKm: 50, nearbyLimit: 3 });
    expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toEqual([
      ['lat', '48.8566'],
      ['lng', '2.3522'],
      ['radius', '50'],
      ['maxRows', '4'],
      ['cities', 'cities15000'],
    ]);
  });

  it('featureClasses and featureCodes switch to findNearbyJSON, never also calling the places endpoint', async () => {
    const fetchFake = serve();
    const result = page(
      await run({
        ...PARIS,
        featureClasses: 't,h',
        featureCodes: 'MT,PK,LK',
        radiusKm: 8,
        nearbyLimit: 7,
      }),
    );
    expect(result.nearbyKind).toBe('features');
    expect(endpoints(fetchFake)).not.toContain('findNearbyPlaceNameJSON');
    expect(sentTo(fetchFake, 'findNearbyJSON')).toEqual([
      ['lat', '48.8566'],
      ['lng', '2.3522'],
      ['radius', '8'],
      ['maxRows', '8'],
      ['featureClass', 'T'],
      ['featureClass', 'H'],
      ['featureCode', 'MT'],
      ['featureCode', 'PK'],
      ['featureCode', 'LK'],
    ]);
  });

  it.each([
    ['2026-10-18T11:50:00Z', '2026-10-17'],
    ['2026-10-18T11:51:00Z', '2026-10-19'],
  ])(
    'includeTimezone adds timezoneJSON with the point and, at %s, the date %s',
    async (iso, date) => {
      const fetchFake = serve({}, { now: clockAt(iso) });
      await run({ ...PARIS, includeTimezone: true });
      expect(endpoints(fetchFake)).toContain('timezoneJSON');
      expect(sentTo(fetchFake, 'timezoneJSON')).toEqual([
        ['lat', '48.8566'],
        ['lng', '2.3522'],
        ['date', date],
      ]);
    },
  );

  it('asks for the ocean only after containment finds no country, and sends the point', async () => {
    const mapped = serve();
    await run(PARIS);
    expect(endpoints(mapped)).not.toContain('oceanJSON');
    const offshore = serveOffshore();
    await run(SEA);
    expect(endpoints(offshore).indexOf('oceanJSON')).toBeGreaterThan(
      endpoints(offshore).indexOf('countrySubdivisionJSON'),
    );
    expect(sentTo(offshore, 'oceanJSON')).toEqual([
      ['lat', '30'],
      ['lng', '-40'],
    ]);
  });

  it('runs a four-leg call: containment, ocean, nearby features, and timezone', async () => {
    const fetchFake = serveOffshore();
    const result = page(
      await run({
        ...SEA,
        featureClasses: 'H',
        includeTimezone: true,
        geonamesUsername: CALLER_USERNAME,
      }),
    );
    expect(endpoints(fetchFake).sort()).toEqual([
      'countrySubdivisionJSON',
      'findNearbyJSON',
      'oceanJSON',
      'timezoneJSON',
    ]);
    for (const url of requestedUrls(fetchFake)) {
      expect(url.searchParams.get('username')).toBe(CALLER_USERNAME);
    }
    expect(result.nearbyKind).toBe('features');
    expect(JSON.stringify(result)).not.toContain(CALLER_USERNAME);
  });

  it.each([
    ['geonamesUsername', { geonamesUsername: CALLER_USERNAME }],
    ['username alias', { username: CALLER_USERNAME }],
  ])(
    'spends the caller account on every leg through %s, never the server account',
    async (_label, extra) => {
      const fetchFake = serve();
      const result = await run({ ...PARIS, includeTimezone: true, ...extra });
      expect(requestedUrls(fetchFake)).toHaveLength(3);
      for (const url of requestedUrls(fetchFake)) {
        expect(url.searchParams.get('username')).toBe(CALLER_USERNAME);
      }
      expect(wire(result)).not.toContain(CALLER_USERNAME);
      expect(wire(result)).not.toContain(SERVER_USERNAME);
    },
  );

  it.each(['', '   '])(
    'falls back to the server account for a blank username %j',
    async (blank) => {
      const fetchFake = serve();
      await run({ ...PARIS, geonamesUsername: blank });
      for (const url of requestedUrls(fetchFake)) {
        expect(url.searchParams.get('username')).toBe(SERVER_USERNAME);
      }
    },
  );

  it('caches containment and nearby for a day, but never the timezone', async () => {
    const fetchFake = serve();
    await run({ ...PARIS, includeTimezone: true });
    await run({ ...PARIS, includeTimezone: true });
    expect(endpoints(fetchFake).filter((name) => name === 'countrySubdivisionJSON')).toHaveLength(
      1,
    );
    expect(endpoints(fetchFake).filter((name) => name === 'findNearbyPlaceNameJSON')).toHaveLength(
      1,
    );
    expect(endpoints(fetchFake).filter((name) => name === 'timezoneJSON')).toHaveLength(2);
  });

  it('caches a no-country result, so the ocean follow-up is not repeated either', async () => {
    const fetchFake = serveOffshore();
    await run(SEA);
    await run(SEA);
    expect(endpoints(fetchFake).filter((name) => name === 'countrySubdivisionJSON')).toHaveLength(
      1,
    );
    expect(endpoints(fetchFake).filter((name) => name === 'oceanJSON')).toHaveLength(1);
  });

  it('serves a fully cached call to a caller whose own account GeoNames would reject', async () => {
    const once = (body: unknown): Responder => {
      let calls = 0;
      return () =>
        ++calls === 1
          ? jsonResponse(body)
          : jsonResponse(statusEnvelope(10, 'user does not exist.'), 401);
    };
    const fetchFake = serve({
      subdivision: once(SUBDIVISION_PARIS_BODY),
      places: once(NEARBY_BODY),
    });
    await run(PARIS);
    const spent = requestedUrls(fetchFake).length;
    const result = page(await run({ ...PARIS, geonamesUsername: CALLER_USERNAME }));
    expect(result.country?.countryCode).toBe('FR');
    expect(result.nearby).toHaveLength(2);
    expect(requestedUrls(fetchFake)).toHaveLength(spent);
  });
});

describe('rows', () => {
  it('maps a full Paris containment: country, five admin levels, ISO codes where they exist', async () => {
    serve();
    const result = page(await run({ ...PARIS, nearbyLimit: 0 }));
    expect(result).toMatchObject({
      lat: 48.8566,
      lng: 2.3522,
      country: { countryCode: 'FR', countryName: 'France' },
    });
    expect(result).not.toHaveProperty('ocean');
    expect(result.adminLevels).toEqual([
      { level: 1, code: '11', name: 'Île-de-France', geonameId: 3012874, isoCode: 'IDF' },
      { level: 2, code: '75', name: 'Paris Department', geonameId: 2988430, isoCode: '75' },
      { level: 3, code: '751', name: 'Paris', geonameId: 6455259 },
      { level: 4, code: '75056', name: 'Paris', geonameId: 2988507 },
      { level: 5, code: '75104', name: 'Paris 04', geonameId: 6618620 },
    ]);
  });

  it('maps a containment that stops at level 2', async () => {
    serve({ subdivision: () => jsonResponse(SUBDIVISION_SEATTLE_BODY) });
    const result = page(await run({ lat: 47.6205, lng: -122.3493, nearbyLimit: 0 }));
    expect(result.country).toEqual({ countryCode: 'US', countryName: 'United States' });
    expect(result.adminLevels).toEqual([
      { level: 1, code: 'WA', name: 'Washington', geonameId: 5815135, isoCode: 'WA' },
      { level: 2, code: '033', name: 'King County', geonameId: 5799783 },
    ]);
  });

  it('leaves out a country name GeoNames did not send', async () => {
    serve({ subdivision: () => jsonResponse({ countryCode: 'VA', adminCode1: '' }) });
    const result = page(await run({ lat: 41.9029, lng: 12.4534, nearbyLimit: 0 }));
    expect(result.country).toEqual({ countryCode: 'VA' });
    expect(result.adminLevels).toEqual([]);
  });

  it('maps nearby rows with the fields the tool declares, dropping the rest, nearest first', async () => {
    serve();
    const result = page(await run({ lat: 47.6205, lng: -122.3493 }));
    expect(result.nearbyKind).toBe('populated_places');
    expect(result.nearby[0]).toEqual({
      geonameId: 5809844,
      name: 'Seattle',
      toponymName: 'Seattle',
      lat: 47.60621,
      lng: -122.33207,
      featureClass: 'P',
      featureCode: 'PPLA2',
      featureName: 'seat of a second-order administrative division',
      countryCode: 'US',
      adminName1: 'Washington',
      distanceInKm: 0.22,
      population: 737015,
    });
    expect(result.nearby[1]).toMatchObject({
      name: 'Capitol Hill',
      featureCode: 'PPLX',
      distanceInKm: 2.9,
    });
    expect(result.nearby[1]).not.toHaveProperty('population');
    for (const row of result.nearby) {
      for (const dropped of [
        'adminCode1',
        'countryName',
        'countryGeonameId',
        'featureClassName',
        'iso3166_2',
      ]) {
        expect(row).not.toHaveProperty(dropped);
      }
    }
  });

  it('maps nearest features of a type', async () => {
    serve();
    const result = page(await run({ lat: 35.3606, lng: 138.7274, featureCodes: 'MT,PK' }));
    expect(result.nearbyKind).toBe('features');
    expect(result.nearby.map((row) => [row.name, row.featureCode, row.distanceInKm])).toEqual([
      ['Mount Fuji', 'MT', 0.08],
      ['Kenga-mine', 'PK', 0.4],
    ]);
  });

  it('keeps a nearby row whose distance does not parse, without the distance', async () => {
    serve({ places: () => jsonResponse(NEARBY_TOKYO_BODY) });
    const result = page(await run({ lat: 35.6895, lng: 139.6917 }));
    expect(result.nearby[0]).toMatchObject({ name: 'Tokyo', distanceInKm: 0 });
    expect(result.nearby[1]).toMatchObject({ name: 'Chiyoda' });
    expect(result.nearby[1]).not.toHaveProperty('distanceInKm');
  });

  it('reports the ocean when no country contains the point, with no country and no admin levels', async () => {
    serveOffshore();
    const result = page(await run(SEA));
    expect(result).not.toHaveProperty('country');
    expect(result.adminLevels).toEqual([]);
    expect(result.ocean).toEqual({ name: 'North Atlantic Ocean', geonameId: 3373405 });
  });

  it('omits an ocean geonameId of 0', async () => {
    serveOffshore({ ocean: () => jsonResponse(OCEAN_NO_ID_BODY) });
    const result = page(await run(SEA));
    expect(result.ocean).toEqual({ name: 'Canarias Sea' });
  });

  it('maps the Paris timezone, dropping the country name', async () => {
    serve();
    const result = page(await run({ ...PARIS, includeTimezone: true, nearbyLimit: 0 }));
    expect(result.timezone).toEqual({
      timezoneId: 'Europe/Paris',
      countryCode: 'FR',
      rawOffsetInHours: 1,
      gmtOffsetInHours: 1,
      dstOffsetInHours: 2,
      localTime: '2026-09-30 15:04',
      sunrise: '2026-09-30 07:31',
      sunset: '2026-09-30 19:34',
    });
  });

  it('maps an offshore timezone to the three offsets alone, 1 July at the standard offset', async () => {
    serveOffshore();
    const result = page(await run({ ...SEA, includeTimezone: true, nearbyLimit: 0 }));
    expect(result.timezone).toEqual({
      rawOffsetInHours: -3,
      gmtOffsetInHours: -3,
      dstOffsetInHours: -3,
    });
  });

  it('reports UTC-10 for 1 July in the open Pacific, on both surfaces', async () => {
    serveOffshore({ timezone: () => jsonResponse(TIMEZONE_OPEN_PACIFIC_BODY) });
    const result = await run({ lat: 0, lng: -150, includeTimezone: true, nearbyLimit: 0 });
    expect(page(result).timezone).toEqual({
      rawOffsetInHours: -10,
      gmtOffsetInHours: -10,
      dstOffsetInHours: -10,
    });
    expect(textOf(result)).toContain(
      '- **UTC offsets (hours):** standard -10, 1 January -10, 1 July -10',
    );
  });

  it.each([
    ['Atlantic/Reykjavik', { lat: 64.1355, lng: -21.8954 }, TIMEZONE_REYKJAVIK_BODY],
    ['Africa/Accra', { lat: 5.556, lng: -0.1969 }, TIMEZONE_ACCRA_BODY],
  ])(
    'keeps the 0 offsets of %s, a land zone at UTC+0, on both surfaces',
    async (timezoneId, point, body) => {
      serve({ timezone: () => jsonResponse(body) });
      const result = await run({ ...point, includeTimezone: true, nearbyLimit: 0 });
      expect(page(result).timezone).toMatchObject({
        timezoneId,
        rawOffsetInHours: 0,
        gmtOffsetInHours: 0,
        dstOffsetInHours: 0,
      });
      expect(textOf(result)).toContain(
        '- **UTC offsets (hours):** standard 0, 1 January 0, 1 July 0',
      );
    },
  );

  it('derives the offsets from the zone when GeoNames sends no gmtOffset or dstOffset, on both surfaces', async () => {
    const { gmtOffset: _gmt, dstOffset: _dst, ...sydney } = TIMEZONE_SYDNEY_BODY;
    serve({ timezone: () => jsonResponse(sydney) });
    const result = await run({
      lat: -33.8688,
      lng: 151.2093,
      includeTimezone: true,
      nearbyLimit: 0,
    });
    expect(page(result).timezone).toMatchObject({
      timezoneId: 'Australia/Sydney',
      rawOffsetInHours: 10,
      gmtOffsetInHours: 11,
      dstOffsetInHours: 10,
    });
    expect(textOf(result)).toContain(
      '- **UTC offsets (hours):** standard 10, 1 January 11, 1 July 10\n',
    );
  });

  it('reports UTC-10 for both dates in the open Pacific when GeoNames sends no gmtOffset or dstOffset', async () => {
    serveOffshore({ timezone: () => jsonResponse({ lat: 0, lng: -150, rawOffset: -10 }) });
    const result = await run({ lat: 0, lng: -150, includeTimezone: true, nearbyLimit: 0 });
    expect(page(result).timezone).toEqual({
      rawOffsetInHours: -10,
      gmtOffsetInHours: -10,
      dstOffsetInHours: -10,
    });
    expect(textOf(result)).toContain(
      '- **UTC offsets (hours):** standard -10, 1 January -10, 1 July -10\n',
    );
  });

  it('sends the date that covers the local day and returns its sunrise and sunset, on both surfaces', async () => {
    const fetchFake = serve(
      { timezone: () => jsonResponse(TIMEZONE_TONGA_DATED_BODY) },
      { now: clockAt('2026-10-18T07:50:52Z') },
    );
    const result = await run({
      lat: -21.1394,
      lng: -175.2018,
      includeTimezone: true,
      nearbyLimit: 0,
    });
    expect(sentTo(fetchFake, 'timezoneJSON')).toContainEqual(['date', '2026-10-17']);
    expect(endpoints(fetchFake).filter((name) => name === 'timezoneJSON')).toHaveLength(1);
    expect(page(result).timezone).toMatchObject({
      localTime: '2026-10-18 20:50',
      sunrise: '2026-10-18 06:07',
      sunset: '2026-10-18 18:44',
    });
    const rendered = textOf(result);
    expect(rendered).toContain('- **Local time:** 2026-10-18 20:50\n');
    expect(rendered).toContain('- **Sunrise:** 2026-10-18 06:07\n');
    expect(rendered).toMatch(/^- \*\*Sunset:\*\* 2026-10-18 18:44$/m);
  });

  it('keeps the default sunrise and sunset when they fall on the local date', async () => {
    serve({ timezone: () => jsonResponse(TIMEZONE_AUCKLAND_DATED_BODY) });
    const result = await run({
      lat: -36.8485,
      lng: 174.7633,
      includeTimezone: true,
      nearbyLimit: 0,
    });
    expect(page(result).timezone).toMatchObject({
      sunrise: '2026-10-18 06:33',
      sunset: '2026-10-18 19:39',
    });
    expect(textOf(result)).toContain('- **Sunrise:** 2026-10-18 06:33\n');
  });

  it.each([
    ['in polar night', TIMEZONE_POLAR_DATED_BODY],
    [
      'when neither pair is on the local date',
      { ...TIMEZONE_TONGA_DATED_BODY, time: '2026-10-20 08:00' },
    ],
  ])('returns no sunrise or sunset %s, rendered Not available', async (_label, body) => {
    serve({ timezone: () => jsonResponse(body) });
    const result = await run({ ...PARIS, includeTimezone: true, nearbyLimit: 0 });
    const timezone = page(result).timezone;
    expect(timezone).toHaveProperty('localTime');
    expect(timezone).not.toHaveProperty('sunrise');
    expect(timezone).not.toHaveProperty('sunset');
    expect(textOf(result)).toMatch(
      /^- \*\*Sunrise:\*\* Not available\n- \*\*Sunset:\*\* Not available$/m,
    );
  });

  it('describes the 1 July offset as the standard offset when no timezoneId comes with it', () => {
    const timezone = reverseGeocodeTool.output.shape.timezone.unwrap().shape;
    expect(timezone.dstOffsetInHours.description).toBe(
      "UTC offset in hours on 1 July of the current local year. Without a timezoneId the offsets are GeoNames' open-water estimate, which has no DST, so both equal rawOffsetInHours.",
    );
    expect(timezone.gmtOffsetInHours.description).toBe(
      'UTC offset in hours on 1 January of the current local year.',
    );
  });

  it('names the geonames_search_places filter each admin code feeds, and that level 5 has none', () => {
    const { code } = reverseGeocodeTool.output.shape.adminLevels.element.shape;
    expect(code.description).toBe(
      "GeoNames admin code at this level. At levels 1 to 4, pass it as written to geonames_search_places as that level's adminCode (adminCode1 to adminCode4), with the level 1 code as adminCode1 and country.countryCode in countries, to search inside the division; level 5 has no search filter.",
    );
  });
});

describe('notices', () => {
  it('has none for a mapped point with an under-cap nearby list', async () => {
    serve();
    const result = page(await run(PARIS));
    expect(result).not.toHaveProperty('notice');
  });

  it('names the ocean when only the ocean is found', async () => {
    serveOffshore();
    const result = page(await run({ ...SEA, nearbyLimit: 0 }));
    expectInOrder(result.notice, ['No country contains this point', 'North Atlantic Ocean']);
  });

  it('says so when neither a country nor an ocean is found', async () => {
    serveOffshore({ ocean: status(15, 'no ocean found') });
    const result = page(await run({ lat: 89.9, lng: 0, nearbyLimit: 0 }));
    expect(result).not.toHaveProperty('ocean');
    expect(result).not.toHaveProperty('country');
    expectInOrder(result.notice, [
      'no country or ocean',
      'lake shared by several countries',
      'polar area',
      'unmapped area',
      'boundingBox',
    ]);
  });

  it('keeps hostile ocean text raw in structuredContent and inline, markdown-inert in the notice trailer', async () => {
    const hostile = 'Sea [x](http://e.test)\r\n## Heading <b>';
    serveOffshore({ ocean: () => jsonResponse({ ocean: { name: hostile, geonameId: 1 } }) });
    const result = await run({ ...SEA, nearbyLimit: 0 });
    const notice = (ocean: string) =>
      `No country contains this point; it lies in ${ocean}. A harbor or shoreline point just outside a country's outline resolves to the water body: set coastalBufferKm (up to 50) to match the nearest country within that distance.`;
    expect(page(result).ocean?.name).toBe(hostile);
    expect(page(result).notice).toBe(notice(hostile));
    const text = allText(result);
    expect(text.slice(text.lastIndexOf('\n'))).toBe(
      `\n> ${notice('Sea \\[x\\](http://e.test)  ## Heading &lt;b&gt;')}`,
    );
    expect(headingLines(text)).toEqual([
      '## GeoNames reverse geocode of 30, -40',
      '### Admin divisions',
      '### Nearby lookup skipped (nearbyLimit 0) (nearbyKind none)',
    ]);
    expect(text.split('\n').filter((line) => line.startsWith('>'))).toHaveLength(1);
    expect(text).not.toContain('<b>');
  });

  it('says no populated place was found, naming the radius', async () => {
    serve({ places: () => jsonResponse(EMPTY_GEONAMES_BODY) });
    const result = page(await run({ ...PARIS, radiusKm: 2.5 }));
    expect(result).toMatchObject({ nearby: [], shown: 0, truncated: false, cap: 5 });
    expectInOrder(result.notice, ['No populated place within 2.5 km', 'raise radiusKm']);
  });

  it('names the cities tier and suggests dropping it', async () => {
    serve({ places: () => jsonResponse(EMPTY_GEONAMES_BODY) });
    const result = page(await run({ ...PARIS, cities: 'cities15000' }));
    expectInOrder(result.notice, [
      'No populated place within 20 km',
      'cities15000',
      'raise radiusKm',
      'drop cities',
    ]);
  });

  it.each([
    [{ featureCodes: 'MT' }, 'No feature with code MT within 20 km'],
    [{ featureCodes: 'mt, pk' }, 'No feature with code MT, PK within 20 km'],
    [{ featureClasses: 't,h' }, 'No feature of class T, H within 20 km'],
    [{ featureCodes: 'MT', featureClasses: 'T' }, 'No feature with code MT within 20 km'],
    [{ featureCodes: 'MT,PK', featureClasses: 'T' }, 'No feature with code MT, PK within 20 km'],
  ])('names the feature filter %j when nothing of that type is near', async (filter, lead) => {
    serve({ features: () => jsonResponse(EMPTY_GEONAMES_BODY) });
    const result = page(await run({ ...PARIS, ...filter }));
    expect(result.nearbyKind).toBe('features');
    expectInOrder(result.notice, [
      lead,
      'raise radiusKm',
      'feature filter',
      'geonames_list_reference',
    ]);
    expect(result.notice).not.toContain(' or of class');
  });

  it('says more lie within the radius when a row past nearbyLimit comes back, with the contract wording', async () => {
    serve({ places: nearest(4) });
    const result = page(await run({ ...PARIS, nearbyLimit: 3, radiusKm: 12.5 }));
    expect(result).toMatchObject({ truncated: true, shown: 3, cap: 3 });
    expect(result.nearby.map((row) => row.geonameId)).toEqual(nearestIds(3));
    expect(result.notice).toBe(
      'Only the nearest 3 are listed, and more lie within 12.5 km; raise nearbyLimit (max 499) to see them.',
    );
  });

  it('truncates the features leg the same way', async () => {
    serve({ features: nearest(3) });
    const result = page(await run({ ...PARIS, featureCodes: 'MT', nearbyLimit: 2 }));
    expect(result).toMatchObject({ nearbyKind: 'features', truncated: true, shown: 2, cap: 2 });
    expect(result.nearby.map((row) => row.geonameId)).toEqual(nearestIds(2));
    expect(result.notice).toBe(
      'Only the nearest 2 are listed, and more lie within 20 km; raise nearbyLimit (max 499) to see them.',
    );
  });

  it.each([
    ['populated places', {}, 'places'],
    ['features', { featureCodes: 'MT' }, 'features'],
  ] as const)(
    'stays quiet at exactly nearbyLimit %s with no further upstream row',
    async (_label, filter, route) => {
      serve({ [route]: nearest(3) });
      const result = page(await run({ ...PARIS, ...filter, nearbyLimit: 3 }));
      expect(result).toMatchObject({ truncated: false, shown: 3, cap: 3 });
      expect(result.nearby.map((row) => row.geonameId)).toEqual(nearestIds(3));
      expect(result).not.toHaveProperty('notice');
    },
  );

  it('at nearbyLimit 499 there is no raise clause: it is the most one call returns', async () => {
    serve({ places: nearest(500) });
    const result = page(await run({ ...PARIS, nearbyLimit: 499 }));
    expect(result).toMatchObject({ truncated: true, shown: 499, cap: 499 });
    expect(result.nearby).toHaveLength(499);
    expect(result.notice).toBe(
      'Only the nearest 499 are listed, the most one call returns, and more lie within 20 km. To list them all, call geonames_search_places with {"featureClasses":["P"],"boundingBox":{"north":49.0383,"south":48.6749,"east":2.6284,"west":2.076},"limit":1000}: the box encloses the radius, but the search lists its rows in relevance order, not by distance, so read every page (the search reaches its first 6,000 rows; split a box whose totalCount runs past that) and keep the rows whose lat and lng lie within 20 km of this point.',
    );
  });

  it('at nearbyLimit 499 with exactly 499 nearby, stays quiet', async () => {
    serve({ places: nearest(499) });
    const result = page(await run({ ...PARIS, nearbyLimit: 499 }));
    expect(result).toMatchObject({ truncated: false, shown: 499, cap: 499 });
    expect(result).not.toHaveProperty('notice');
  });

  describe('a nearbyLimit above the 499 cap', () => {
    const CLAMP = (requested: number) =>
      `nearbyLimit ${requested} was capped at 499, the most this tool returns per call.`;
    const ROUTE = (radiusKm: number, args: string) =>
      `Only the nearest 499 are listed, and more lie within ${radiusKm} km. To list them all, call geonames_search_places with ${args}: the box encloses the radius, but the search lists its rows in relevance order, not by distance, so read every page (the search reaches its first 6,000 rows; split a box whose totalCount runs past that) and keep the rows whose lat and lng lie within ${radiusKm} km of this point.`;
    const PARIS_20 =
      '{"featureClasses":["P"],"boundingBox":{"north":49.0383,"south":48.6749,"east":2.6284,"west":2.076},"limit":1000}';

    it.each([500, 600, 1001])(
      'names the clamp of nearbyLimit %i ahead of the routing continuation on a full page',
      async (nearbyLimit) => {
        const fetchFake = serve({ places: nearest(500) });
        const result = await run({ ...PARIS, nearbyLimit });
        const notice = `${CLAMP(nearbyLimit)} ${ROUTE(20, PARIS_20)}`;
        expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toContainEqual(['maxRows', '500']);
        expect(page(result)).toMatchObject({ truncated: true, shown: 499, cap: 499, notice });
        expect(page(result).nearby.map((row) => row.geonameId)).toEqual(nearestIds(499));
        const text = allText(result);
        expect(text.split('\n')).toContain('**cap:** 499');
        expect(text.slice(text.lastIndexOf('\n'))).toBe(
          `\n> ${notice.replaceAll('[', '\\[').replaceAll(']', '\\]')}`,
        );
        expect(readLine(text.slice(text.lastIndexOf('\n') + 1))).toMatchObject({
          live: [],
          text: notice,
        });
      },
    );

    it('names the clamp on a full features page the same way, with its own feature filter', async () => {
      serve({ features: nearest(500) });
      const result = page(
        await run({ ...PARIS, featureCodes: 'MT', nearbyLimit: 600, radiusKm: 7.5 }),
      );
      expect(result).toMatchObject({
        nearbyKind: 'features',
        truncated: true,
        shown: 499,
        cap: 499,
      });
      expect(result.notice).toBe(
        `${CLAMP(600)} ${ROUTE(7.5, '{"featureCodes":["MT"],"boundingBox":{"north":48.9248,"south":48.7884,"east":2.4558,"west":2.2486},"limit":1000}')}`,
      );
    });

    it.each([499, 12])(
      'says nothing of the clamp when every nearby row fits (%i within the radius)',
      async (total) => {
        serve({ places: nearest(total) });
        const result = await run({ ...PARIS, nearbyLimit: 600 });
        expect(page(result)).toMatchObject({ truncated: false, shown: total, cap: 499 });
        expect(page(result)).not.toHaveProperty('notice');
        expect(allText(result).split('\n')).toContain('**cap:** 499');
      },
    );

    it('says nothing of the clamp on a zero-nearby page', async () => {
      serve({ places: () => jsonResponse(EMPTY_GEONAMES_BODY) });
      const result = await run({ ...PARIS, nearbyLimit: 600 });
      expect(page(result)).toMatchObject({ nearby: [], truncated: false, shown: 0, cap: 499 });
      expect(page(result).notice).toBe(
        'No populated place within 20 km; raise radiusKm (max 300).',
      );
      expect(allText(result).split('\n')).toContain('**cap:** 499');
    });

    it('joins the clamp after the place fragment, ahead of the continuation and the timezone', async () => {
      serveOffshore({ places: nearest(500) });
      const result = page(await run({ ...SEA, nearbyLimit: 600, includeTimezone: true }));
      expectInOrder(result.notice, [
        'No country contains this point',
        'North Atlantic Ocean',
        CLAMP(600),
        'Only the nearest 499 are listed, and more lie within 20 km.',
        'geonames_search_places',
        'No IANA timezone covers this point',
      ]);
    });
  });

  describe('the full-page route to geonames_search_places', () => {
    /** The geonames_search_places arguments a full-page notice prints. */
    const recipeOf = (notice: string | undefined) => {
      const json = notice?.match(/call geonames_search_places with (\{.*\})(?=:)/)?.[1];
      if (json === undefined) throw new Error(`no search arguments in: ${notice}`);
      return JSON.parse(json) as {
        boundingBox?: { east: number; north: number; south: number; west: number };
        cities?: string;
        featureClasses?: string[];
        featureCodes?: string[];
        limit: number;
      };
    };

    /** The point `distanceKm` from (lat, lng) along `bearing` degrees, on a 6,371 km sphere. */
    const destination = (lat: number, lng: number, bearing: number, distanceKm: number) => {
      const rad = Math.PI / 180;
      const d = distanceKm / 6371;
      const [phi, lambda, theta] = [lat * rad, lng * rad, bearing * rad];
      const phi2 = Math.asin(
        Math.sin(phi) * Math.cos(d) + Math.cos(phi) * Math.sin(d) * Math.cos(theta),
      );
      const lambda2 =
        lambda +
        Math.atan2(
          Math.sin(theta) * Math.sin(d) * Math.cos(phi),
          Math.cos(d) - Math.sin(phi) * Math.sin(phi2),
        );
      return { lat: phi2 / rad, lng: ((lambda2 / rad + 540) % 360) - 180 };
    };

    it.each([
      ['cities', { cities: 'cities5000' }, '{"featureClasses":["P"],"cities":"cities5000",'],
      ['featureClasses', { featureClasses: 't,h' }, '{"featureClasses":["T","H"],'],
      ['featureCodes', { featureCodes: 'mt,pk' }, '{"featureCodes":["MT","PK"],'],
      [
        'both lists',
        { featureClasses: 'T', featureCodes: 'MT' },
        '{"featureClasses":["T"],"featureCodes":["MT"],',
      ],
    ])('names the filter of the call itself (%s)', async (_label, filter, lead) => {
      serve({ places: nearest(500), features: nearest(500) });
      const result = page(await run({ ...PARIS, ...filter, nearbyLimit: 499 }));
      expect(result.notice).toContain(`call geonames_search_places with ${lead}"boundingBox":`);
    });

    it.each([
      [48.8566, 2.3522, 20],
      [46.55, 8, 20],
      [-33.9, 151.2, 300],
      [64.15, -21.94, 0.5],
      [85, 10, 300],
      [0, 179, 100],
      [0, -179, 100],
      [-62, -58.5, 300],
    ])(
      'prints a box at %f, %f (%f km) that encloses every point GeoNames can place inside the radius',
      async (lat, lng, radiusKm) => {
        serve({ places: nearest(500) });
        const { boundingBox: box } = recipeOf(
          page(await run({ lat, lng, radiusKm, nearbyLimit: 499 })).notice,
        );
        if (box === undefined) throw new Error('no box printed');
        // GeoNames' distances run up to 0.47% under the haversine, so a row it places at radiusKm can sit 0.47% farther out; sampling at 0.5% past the radius holds the box to that.
        for (let bearing = 0; bearing < 360; bearing += 0.5) {
          const edge = destination(lat, lng, bearing, radiusKm * 1.005);
          expect(edge.lat).toBeLessThanOrEqual(box.north);
          expect(edge.lat).toBeGreaterThanOrEqual(box.south);
          expect(edge.lng).toBeLessThanOrEqual(box.east);
          expect(edge.lng).toBeGreaterThanOrEqual(box.west);
        }
        expect([box.north, box.south, box.east, box.west].every(Number.isFinite)).toBe(true);
        expect(box.south).toBeLessThan(box.north);
        expect(box.west).toBeLessThan(box.east);
      },
    );

    it.each([
      [0, 179.95, 20],
      [-17.8, -179.9, 20],
      [65, 179.7, 20],
      [-17.8, 179.9, 100],
      [65, 179.7, 300],
      [0, -179.99, 300],
      [86.6, 179, 300],
      [0, 180, 20],
      [0, -180, 20],
    ])(
      'prints one box at %f, %f (%f km) whose west lies above east, enclosing the radius read across the 180° meridian',
      async (lat, lng, radiusKm) => {
        serve({ places: nearest(500) });
        const { boundingBox: box } = recipeOf(
          page(await run({ lat, lng, radiusKm, nearbyLimit: 499 })).notice,
        );
        if (box === undefined) throw new Error('no box printed');
        // The same 0.5% past the radius as above, longitude read across the meridian.
        for (let bearing = 0; bearing < 360; bearing += 0.5) {
          const edge = destination(lat, lng, bearing, radiusKm * 1.005);
          expect(edge.lat).toBeLessThanOrEqual(box.north);
          expect(edge.lat).toBeGreaterThanOrEqual(box.south);
          expect(edge.lng >= box.west || edge.lng <= box.east).toBe(true);
        }
        expect(box.south).toBeLessThan(box.north);
        expect(box.west).toBeGreaterThan(box.east);
        for (const bound of [box.east, box.west]) {
          expect(Math.abs(bound)).toBeLessThan(180);
        }
        for (const bound of [box.north, box.south, box.east, box.west]) {
          expect(String(bound)).toMatch(/^-?\d+(\.\d{1,4})?$/);
        }
      },
    );

    it.each([
      ['the North Pole', 89.9, 0, { north: 90, south: 89.7183, east: 180, west: -180 }],
      ['the South Pole', -89.9, 0, { north: -89.7183, south: -90, east: 180, west: -180 }],
      ['a pole exactly', 90, 45, { north: 90, south: 89.8183, east: 180, west: -180 }],
    ])(
      'spans every longitude when the radius takes in %s, latitudes held to ±90',
      async (_label, lat, lng, box) => {
        serve({ places: nearest(500) });
        const result = page(await run({ lat, lng, nearbyLimit: 499 }));
        expect(recipeOf(result.notice).boundingBox).toEqual(box);
      },
    );

    it.each([
      ['Paris, cities', { ...PARIS, cities: 'cities5000' }],
      [
        'the Alps, both feature lists',
        { lat: 46.55, lng: 8, featureClasses: 'T', featureCodes: 'MT' },
      ],
      ['the North Pole', { lat: 89.9, lng: 0 }],
      ['the 180° meridian', { lat: -17.8, lng: 179.9, radiusKm: 100 }],
    ])(
      'prints arguments geonames_search_places takes as they stand, sending the box (%s)',
      async (_label, point) => {
        serve({ places: nearest(500), features: nearest(500) });
        const recipe = recipeOf(page(await run({ ...point, nearbyLimit: 499 })).notice);
        const fetchFake = installService({ searchJSON: () => jsonResponse(SEARCH_BODY) });
        successOf(await runToolContract(searchPlacesTool, recipe as never));
        const sent = sentTo(fetchFake, 'searchJSON');
        const box = recipe.boundingBox;
        if (box === undefined) throw new Error('no box printed');
        for (const side of ['north', 'south', 'east', 'west'] as const) {
          expect(sent).toContainEqual([side, String(box[side])]);
        }
        expect(sent).toContainEqual(['maxRows', '1000']);
      },
    );

    it.each([
      [
        0,
        179.95,
        20,
        '{"featureClasses":["P"],"boundingBox":{"north":0.1817,"south":-0.1817,"east":-179.8683,"west":179.7683},"limit":1000}',
      ],
      [
        -17.8,
        -179.9,
        20,
        '{"featureClasses":["P"],"boundingBox":{"north":-17.6183,"south":-17.9817,"east":-179.7092,"west":179.9092},"limit":1000}',
      ],
      [
        65,
        179.7,
        20,
        '{"featureClasses":["P"],"boundingBox":{"north":65.1817,"south":64.8183,"east":-179.8701,"west":179.2701},"limit":1000}',
      ],
      [
        -17.8,
        179.9,
        100,
        '{"featureClasses":["P"],"boundingBox":{"north":-16.8916,"south":-18.7084,"east":-179.146,"west":178.946},"limit":1000}',
      ],
      [
        -17.8,
        -179.9,
        100,
        '{"featureClasses":["P"],"boundingBox":{"north":-16.8916,"south":-18.7084,"east":-178.946,"west":179.146},"limit":1000}',
      ],
      // Rounded before wrapping, these bounds would print as ±127.71459999999999.
      [
        86.6,
        179,
        300,
        '{"featureClasses":["P"],"boundingBox":{"north":89.325,"south":83.875,"east":-127.7146,"west":125.7146},"limit":1000}',
      ],
      [
        86.6,
        -179,
        300,
        '{"featureClasses":["P"],"boundingBox":{"north":89.325,"south":83.875,"east":-125.7146,"west":127.7146},"limit":1000}',
      ],
    ])(
      'prints the box around %f, %f (%f km) that crosses the 180° meridian in the single-box sentence',
      async (lat, lng, radiusKm, args) => {
        serve({ places: nearest(500) });
        const result = await run({ lat, lng, radiusKm, nearbyLimit: 499 });
        const notice = `Only the nearest 499 are listed, the most one call returns, and more lie within ${radiusKm} km. To list them all, call geonames_search_places with ${args}: the box encloses the radius, but the search lists its rows in relevance order, not by distance, so read every page (the search reaches its first 6,000 rows; split a box whose totalCount runs past that) and keep the rows whose lat and lng lie within ${radiusKm} km of this point.`;
        expect(page(result)).toMatchObject({ truncated: true, shown: 499, cap: 499, notice });
        const text = allText(result);
        expect(text.slice(text.lastIndexOf('\n'))).toBe(
          `\n> ${notice.replaceAll('[', '\\[').replaceAll(']', '\\]')}`,
        );
        expect(readLine(text.slice(text.lastIndexOf('\n') + 1))).toMatchObject({
          live: [],
          text: notice,
        });
      },
    );

    it('prints the box a radius just short of the meridian still fits', async () => {
      serve({ places: nearest(500) });
      const result = page(await run({ lat: 0, lng: 179.8, radiusKm: 20, nearbyLimit: 499 }));
      expect(recipeOf(result.notice).boundingBox).toEqual({
        north: 0.1817,
        south: -0.1817,
        east: 179.9817,
        west: 179.6183,
      });
    });

    it('keeps the raise clause below nearbyLimit 499, with no search route', async () => {
      serve({ places: nearest(31) });
      const result = page(await run({ ...PARIS, nearbyLimit: 30 }));
      expect(result.notice).toBe(
        'Only the nearest 30 are listed, and more lie within 20 km; raise nearbyLimit (max 499) to see them.',
      );
    });
  });

  it.each([
    [{}, 'No populated place within 300 km'],
    [{ cities: 'cities5000' }, 'No populated place within 300 km'],
    [{ featureCodes: 'MT' }, 'No feature with code MT within 300 km'],
  ])(
    'at radiusKm 300 the widen clause searches a wider area instead of raising the radius (%j)',
    async (filter, lead) => {
      serve({
        places: () => jsonResponse(EMPTY_GEONAMES_BODY),
        features: () => jsonResponse(EMPTY_GEONAMES_BODY),
      });
      const result = page(await run({ ...PARIS, radiusKm: 300, ...filter }));
      expectInOrder(result.notice, [
        lead,
        'search a wider area',
        'geonames_search_places',
        'boundingBox',
      ]);
      expect(result.notice).not.toContain('raise radiusKm');
    },
  );

  it('treats a single row at nearbyLimit 1 as complete, and as full only when a second row comes back', async () => {
    serve({ places: nearest(1) });
    const alone = page(await run({ ...PARIS, nearbyLimit: 1 }));
    expect(alone).toMatchObject({ truncated: false, shown: 1, cap: 1 });
    expect(alone).not.toHaveProperty('notice');
    serve({ places: nearest(2) });
    const followed = page(await run({ ...PARIS, nearbyLimit: 1 }));
    expect(followed).toMatchObject({ truncated: true, shown: 1, cap: 1 });
    expect(followed.nearby.map((row) => row.geonameId)).toEqual(nearestIds(1));
  });

  it('stays quiet one row short of nearbyLimit', async () => {
    serve({ places: () => jsonResponse(nearbyPlacesBody(2)) });
    const result = page(await run({ ...PARIS, nearbyLimit: 3 }));
    expect(result).toMatchObject({ truncated: false, shown: 2, cap: 3 });
    expect(result).not.toHaveProperty('notice');
  });

  it('notes a timezone with offsets only', async () => {
    serveOffshore();
    const result = page(await run({ ...SEA, includeTimezone: true, nearbyLimit: 0 }));
    expectInOrder(result.notice, [
      'No country contains this point',
      'North Atlantic Ocean',
      'No IANA timezone covers this point',
    ]);
  });

  it('notes a timezone GeoNames has no block for (status 15)', async () => {
    serve({ timezone: status(15, 'no timezone information found') });
    const result = page(await run({ ...PARIS, includeTimezone: true, nearbyLimit: 0 }));
    expect(result).not.toHaveProperty('timezone');
    expectInOrder(result.notice, ['no timezone for this point']);
  });

  it('stays silent about the timezone when it was not asked for, and when the zone resolved', async () => {
    serveOffshore();
    expect(page(await run({ ...SEA, nearbyLimit: 0 })).notice).not.toContain('timezone');
    serve();
    expect(page(await run({ ...PARIS, includeTimezone: true, nearbyLimit: 0 }))).not.toHaveProperty(
      'notice',
    );
  });

  it('joins every fragment that applies in order: place, nearby, truncation, timezone', async () => {
    serveOffshore({ places: () => jsonResponse(EMPTY_GEONAMES_BODY) });
    const result = page(await run({ ...SEA, includeTimezone: true, cities: 'cities1000' }));
    expectInOrder(result.notice, [
      'No country contains this point',
      'North Atlantic Ocean',
      'No populated place within 20 km',
      'cities1000',
      'drop cities',
      'No IANA timezone covers this point',
    ]);
  });

  it('joins truncation after the place fragment', async () => {
    serve({
      subdivision: noContainment,
      ocean: () => jsonResponse(OCEAN_BODY),
      places: nearest(3),
    });
    const result = page(await run({ ...SEA, nearbyLimit: 2 }));
    expectInOrder(result.notice, [
      'No country contains this point',
      'North Atlantic Ocean',
      'Only the nearest 2',
      'within 20 km',
      'raise nearbyLimit (max 499)',
    ]);
  });
});

describe('coastal buffer', () => {
  /** Upper New York Bay, 134 m outside the nearest country outline GeoNames holds. */
  const HARBOR = { lat: 40.69, lng: -74.03 } as const;

  /** Containment that matches only with a radius, as GeoNames answers the harbor point. */
  const harbor = (routes: Routes = {}) =>
    serve({
      subdivision: (url) =>
        url.searchParams.has('radius')
          ? jsonResponse(SUBDIVISION_HUDSON_BUFFERED_BODY)
          : noContainment(),
      ...routes,
    });

  it.each([-0.1, -1, 50.01, 51, 'wide', true])(
    'rejects coastalBufferKm %j before any request',
    async (coastalBufferKm) => {
      const fetchFake = serve();
      const error = errorOf(await run({ ...PARIS, coastalBufferKm }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['coastalBufferKm'] })]);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it.each([
    [0.14, '0.14'],
    [5, '5'],
    [50, '50'],
  ])(
    'sends coastalBufferKm %j as radius %j on containment alone',
    async (coastalBufferKm, radius) => {
      const fetchFake = serve();
      await run({ ...PARIS, coastalBufferKm, includeTimezone: true });
      expect(sentTo(fetchFake, 'countrySubdivisionJSON')).toEqual([
        ['lat', '48.8566'],
        ['lng', '2.3522'],
        ['level', '5'],
        ['radius', radius],
      ]);
      expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON')).toContainEqual(['radius', '20']);
      expect(sentTo(fetchFake, 'timezoneJSON').filter(([name]) => name !== 'date')).toEqual([
        ['lat', '48.8566'],
        ['lng', '2.3522'],
      ]);
    },
  );

  it.each([
    ['omitted', {}],
    ['0', { coastalBufferKm: 0 }],
    ['blank', { coastalBufferKm: '' }],
    ['null', { coastalBufferKm: null }],
  ])(
    'sends no radius when coastalBufferKm is %s, and shares the unbuffered cache entry',
    async (_label, extra) => {
      const fetchFake = serveOffshore();
      const first = await run({ ...SEA, nearbyLimit: 0, ...extra });
      const second = await run({ ...SEA, nearbyLimit: 0 });
      expect(sentTo(fetchFake, 'countrySubdivisionJSON')).toEqual([
        ['lat', '30'],
        ['lng', '-40'],
        ['level', '5'],
      ]);
      expect(endpoints(fetchFake)).toEqual(['countrySubdivisionJSON', 'oceanJSON']);
      expect(first.structuredContent).toEqual(second.structuredContent);
      expect(textOf(first)).toBe(textOf(second));
    },
  );

  it('matches the harbor point to New Jersey, with its distance and no ocean request', async () => {
    const fetchFake = harbor({ timezone: () => jsonResponse(TIMEZONE_PARIS_BODY) });
    const result = page(await run({ ...HARBOR, coastalBufferKm: 5, includeTimezone: true }));
    expect(result.country).toEqual({
      countryCode: 'US',
      countryName: 'United States',
      distanceInKm: 0.134,
    });
    expect(result.adminLevels).toEqual([
      { level: 1, code: 'NJ', name: 'New Jersey', geonameId: 5101760, isoCode: 'NJ' },
      { level: 2, code: '017', name: 'Hudson', geonameId: 5099357 },
    ]);
    expect(result).not.toHaveProperty('ocean');
    expect(endpoints(fetchFake)).not.toContain('oceanJSON');
    expect(sentTo(fetchFake, 'findNearbyPlaceNameJSON').slice(0, 2)).toEqual([
      ['lat', '40.69'],
      ['lng', '-74.03'],
    ]);
    expect(sentTo(fetchFake, 'timezoneJSON').filter(([name]) => name !== 'date')).toEqual([
      ['lat', '40.69'],
      ['lng', '-74.03'],
    ]);
    expectInOrder(result.notice, [
      'No country contains this point exactly',
      'United States (US)',
      '0.134 km away',
      'within the 5 km coastal buffer',
    ]);
  });

  it('renders the buffered match with its distance, and the notice, in content[]', async () => {
    harbor();
    const result = await run({ ...HARBOR, coastalBufferKm: 5, nearbyLimit: 0 });
    const rendered = textOf(result);
    expect(rendered).toContain(
      '**Country:** United States (US), 0.134 km away (matched within the coastal buffer)',
    );
    expect(rendered).toContain('| ADM2 | Hudson | 017 | 5099357 | Not available |');
    expect(rendered).not.toContain('**Ocean or sea:**');
    expect(allText(result)).toContain(page(result).notice ?? 'missing notice');
  });

  it('renders a buffered match whose country GeoNames sent no name for', async () => {
    serve({ subdivision: () => jsonResponse({ countryCode: 'FR', distance: 0.048 }) });
    const result = await run({ lat: 43.29, lng: 5.35, coastalBufferKm: 3, nearbyLimit: 0 });
    expect(page(result).country).toEqual({ countryCode: 'FR', distanceInKm: 0.048 });
    expect(textOf(result)).toContain(
      '**Country:** (FR), 0.048 km away (matched within the coastal buffer)',
    );
    expectInOrder(page(result).notice, ['FR was matched 0.048 km away', 'within the 3 km']);
  });

  it('keeps a hostile buffered country name raw in structuredContent and inline, markdown-inert in the notice trailer', async () => {
    const hostile = 'Evil\r\n> quote *bold* [x](http://e.test) <b>';
    serve({
      subdivision: () =>
        jsonResponse({ ...SUBDIVISION_HUDSON_BUFFERED_BODY, countryName: hostile }),
    });
    const result = await run({ ...HARBOR, coastalBufferKm: 5, nearbyLimit: 0 });
    const notice = (name: string) =>
      `No country contains this point exactly; ${name} (US) was matched 0.134 km away, within the 5 km coastal buffer.`;
    expect(page(result).country?.countryName).toBe(hostile);
    expect(page(result).notice).toBe(notice(hostile));
    const text = allText(result);
    expect(text.slice(text.lastIndexOf('\n'))).toBe(
      `\n> ${notice('Evil  &gt; quote \\*bold\\* \\[x\\](http://e.test) &lt;b&gt;')}`,
    );
    expect(text.split('\n').filter((line) => line.startsWith('>'))).toHaveLength(1);
    expect(text).not.toContain('<b>');
  });

  it.each([
    ['Kehl, beside the French border', { lat: 48.5717, lng: 7.8147 }, SUBDIVISION_KEHL_BODY, 'DE'],
    ['central Paris', PARIS, SUBDIVISION_PARIS_BODY, 'FR'],
  ])(
    'keeps the containment of %s, with no distance and no buffer notice',
    async (_label, point, body, countryCode) => {
      const fetchFake = serve({ subdivision: () => jsonResponse(body) });
      const result = await run({ ...point, coastalBufferKm: 5, nearbyLimit: 0 });
      expect(page(result).country?.countryCode).toBe(countryCode);
      expect(page(result).country).not.toHaveProperty('distanceInKm');
      expect(page(result)).not.toHaveProperty('notice');
      expect(textOf(result)).not.toContain('coastal buffer');
      expect(endpoints(fetchFake)).not.toContain('oceanJSON');
    },
  );

  it('still returns the ocean when no country lies within the buffer, sending the ocean the exact point', async () => {
    const fetchFake = serveOffshore();
    const result = page(await run({ ...SEA, coastalBufferKm: 50, nearbyLimit: 0 }));
    expect(sentTo(fetchFake, 'countrySubdivisionJSON')).toContainEqual(['radius', '50']);
    expect(sentTo(fetchFake, 'oceanJSON')).toEqual([
      ['lat', '30'],
      ['lng', '-40'],
    ]);
    expect(result).not.toHaveProperty('country');
    expect(result.ocean).toEqual({ name: 'North Atlantic Ocean', geonameId: 3373405 });
    expect(result.notice).toBe(
      'No country lies within 50 km of this point; it lies in North Atlantic Ocean.',
    );
  });

  it('points the ocean-only notice at coastalBufferKm when no buffer was set', async () => {
    serveOffshore();
    const result = page(await run({ ...SEA, nearbyLimit: 0 }));
    expectInOrder(result.notice, [
      'No country contains this point',
      'it lies in North Atlantic Ocean',
      'harbor',
      'coastalBufferKm (up to 50)',
    ]);
  });

  it('points the no-country, no-ocean notice at coastalBufferKm only when no buffer was set', async () => {
    serveOffshore({ ocean: status(15, 'no ocean found') });
    const station = { lat: -77.846, lng: 166.676, nearbyLimit: 0 };
    expectInOrder(page(await run(station)).notice, [
      'no country or ocean',
      'lake shared by several countries',
      'polar area',
      'unmapped area',
      'boundingBox',
      "just outside a country's outline",
      'coastalBufferKm (up to 50)',
    ]);
    const buffered = page(await run({ ...station, coastalBufferKm: 10 })).notice;
    expect(buffered).not.toContain("just outside a country's outline");
    expect(buffered).not.toContain('set coastalBufferKm');
  });

  it('names the buffer when neither a country within it nor an ocean is found', async () => {
    serveOffshore({ ocean: status(15, 'no ocean found') });
    const result = page(await run({ lat: 89.9, lng: 0, coastalBufferKm: 10, nearbyLimit: 0 }));
    expectInOrder(result.notice, [
      'GeoNames has no country within 10 km of this point and no ocean for it',
      'lake shared by several countries',
      'polar area',
      'unmapped area',
      'boundingBox',
    ]);
  });

  it('caches a buffered match, so a repeat spends nothing and never asks for the ocean', async () => {
    const fetchFake = harbor();
    await run({ ...HARBOR, coastalBufferKm: 5, nearbyLimit: 0 });
    const repeat = page(await run({ ...HARBOR, coastalBufferKm: 5, nearbyLimit: 0 }));
    expect(endpoints(fetchFake)).toEqual(['countrySubdivisionJSON']);
    expect(repeat.country?.distanceInKm).toBe(0.134);
  });

  it('says what a buffered country carries in the output schema', () => {
    const { country, adminLevels, ocean } = reverseGeocodeTool.output.shape;
    expect(country.description).toContain('coastalBufferKm');
    expect(country.unwrap().shape.distanceInKm.description).toContain('coastalBufferKm');
    expect(adminLevels.description).toContain('coastalBufferKm');
    expect(adminLevels.element.description).toContain('coastalBufferKm');
    expect(ocean.description).toContain('coastalBufferKm');
    expect(reverseGeocodeTool.description).toContain('coastalBufferKm');
  });
});

describe('input conflicts', () => {
  it.each([
    [{ cities: 'cities1000', featureClasses: 'T' }],
    [{ cities: 'cities1000', featureCodes: 'MT' }],
    [{ cities: 'cities5000', featureClasses: 'T', featureCodes: 'MT' }],
  ])('conflicting_filters for %j: ValidationError with the contract recovery', async (filters) => {
    const fetchFake = serve();
    const result = await run({ ...PARIS, ...filters });
    expectDeclaredError(reverseGeocodeTool, result, 'conflicting_filters');
    expect(allText(result)).toContain('reason conflicting_filters');
    expect(allText(result)).toContain('Recovery:');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('conflicting_filters wins over an unknown feature code, and nearbyLimit 0 does not excuse it', async () => {
    serve();
    const both = errorOf(await run({ ...PARIS, cities: 'cities1000', featureCodes: 'ZZZZ' }));
    expect(both.data?.reason).toBe('conflicting_filters');
    const none = errorOf(
      await run({ ...PARIS, nearbyLimit: 0, cities: 'cities1000', featureClasses: 'T' }),
    );
    expect(none.data?.reason).toBe('conflicting_filters');
  });

  it('unknown_feature_code: names every unknown code, keeps the known ones out, spends nothing', async () => {
    const fetchFake = serve();
    const result = await run({ ...PARIS, featureCodes: 'MT, zzzz,QQQ' });
    const error = expectDeclaredError(reverseGeocodeTool, result, 'unknown_feature_code');
    expect(error.message).toContain('ZZZZ, QQQ');
    expect(error.data).toMatchObject({ featureCodes: ['ZZZZ', 'QQQ'] });
    expect(allText(result)).toContain('reason unknown_feature_code');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('checks the code after a class prefix is dropped', async () => {
    serve();
    const error = errorOf(await run({ ...PARIS, featureCodes: 'T.ZZZZ' }));
    expect(error.data?.featureCodes).toEqual(['ZZZZ']);
    expect(page(await run({ ...PARIS, featureCodes: 'T.MT' })).nearbyKind).toBe('features');
  });

  it('fires both input errors before the account check', async () => {
    serve({}, { server: false });
    expect(errorOf(await run({ ...PARIS, featureCodes: 'ZZZZ' })).data?.reason).toBe(
      'unknown_feature_code',
    );
    expect(
      errorOf(await run({ ...PARIS, cities: 'cities1000', featureClasses: 'T' })).data?.reason,
    ).toBe('conflicting_filters');
  });

  it('still checks an unknown code when nearbyLimit is 0', async () => {
    serve();
    const error = errorOf(await run({ ...PARIS, nearbyLimit: 0, featureCodes: 'ZZZZ' }));
    expect(error.data?.reason).toBe('unknown_feature_code');
  });

  it.each([
    [{ featureClasses: 'T', featureCodes: 'MT,PK' }, ['T'], ['MT', 'PK']],
    [{ featureClasses: 't,h', featureCodes: 'MT,LK' }, ['T', 'H'], ['MT', 'LK']],
  ])("sends %j, whose classes are exactly its codes' classes", async (filters, classes, codes) => {
    const fetchFake = serve();
    expect(page(await run({ ...PARIS, ...filters })).nearbyKind).toBe('features');
    const params = sentTo(fetchFake, 'findNearbyJSON');
    expect(params.filter(([name]) => name === 'featureClass').map(([, value]) => value)).toEqual(
      classes,
    );
    expect(params.filter(([name]) => name === 'featureCode').map(([, value]) => value)).toEqual(
      codes,
    );
  });

  /** Mount Rainier, the point the mismatch repros use. */
  const RAINIER = { lat: 46.85, lng: -121.76, radiusKm: 10 } as const;

  it.each([
    [
      { featureClasses: 'H', featureCodes: 'MT' },
      { featureCodes: ['MT'], featureClasses: ['H'] },
      ['MT is class T, outside featureClasses', 'class H has no code in featureCodes'],
    ],
    [
      { featureClasses: 'T,H', featureCodes: 'MT' },
      { featureCodes: [], featureClasses: ['H'] },
      ['class H has no code in featureCodes'],
    ],
    [
      { featureClasses: 'T', featureCodes: 'MT,LK' },
      { featureCodes: ['LK'], featureClasses: [] },
      ['LK is class H, outside featureClasses'],
    ],
  ])(
    'feature_filter_mismatch for %j: no request, at any nearbyLimit',
    async (filters, offending, stems) => {
      const fetchFake = serve();
      for (const nearbyLimit of [5, 0]) {
        const result = await run({ ...RAINIER, ...filters, nearbyLimit });
        const error = expectDeclaredError(reverseGeocodeTool, result, 'feature_filter_mismatch');
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data).toMatchObject(offending);
        expectInOrder(error.message, [
          'GeoNames applies featureClasses and featureCodes together',
          ...stems,
        ]);
        expect(allText(result)).toContain(`Error: ${error.message}`);
        expect(allText(result)).toContain(
          `Recovery: ${declaredError(reverseGeocodeTool, 'feature_filter_mismatch').recovery}`,
        );
        expect(allText(result)).toContain('reason feature_filter_mismatch');
      }
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('feature_filter_mismatch names each entry once and fires before the account check', async () => {
    serve({}, { server: false });
    const error = errorOf(await run({ ...RAINIER, featureClasses: 'H,H', featureCodes: 'MT,MT' }));
    expect(error.message).toBe(
      'GeoNames applies featureClasses and featureCodes together, so these entries can never match: MT is class T, outside featureClasses; class H has no code in featureCodes.',
    );
    expect(error.data).toMatchObject({ featureCodes: ['MT'], featureClasses: ['H'] });
  });

  it('conflicting_filters and unknown_feature_code both win over a mismatched pair', async () => {
    serve();
    expect(
      errorOf(
        await run({ ...RAINIER, cities: 'cities1000', featureClasses: 'H', featureCodes: 'MT' }),
      ).data?.reason,
    ).toBe('conflicting_filters');
    expect(
      errorOf(await run({ ...RAINIER, featureClasses: 'H', featureCodes: 'MT,ZZZZ' })).data?.reason,
    ).toBe('unknown_feature_code');
  });

  it('says featureClasses and featureCodes intersect', () => {
    const { featureClasses, featureCodes } = reverseGeocodeTool.input.shape;
    expect(featureClasses.description).toContain('intersect');
    expect(featureCodes.description).toContain('intersect');
    expect(featureCodes.description).toContain('Each code implies its class');
  });

  it('says a city section with its own population passes the cities tier', () => {
    expect(reverseGeocodeTool.input.shape.cities.description).toContain(
      "A city's sections (PPLX) with their own population pass too.",
    );
  });
});

describe('legs failing together', () => {
  const legs = [
    { name: 'containment', endpoint: 'countrySubdivisionJSON', input: {}, route: 'subdivision' },
    { name: 'nearby places', endpoint: 'findNearbyPlaceNameJSON', input: {}, route: 'places' },
    {
      name: 'nearby features',
      endpoint: 'findNearbyJSON',
      input: { featureCodes: 'MT' },
      route: 'features',
    },
    {
      name: 'timezone',
      endpoint: 'timezoneJSON',
      input: { includeTimezone: true },
      route: 'timezone',
    },
    { name: 'ocean', endpoint: 'oceanJSON', input: {}, route: 'ocean', offshore: true },
  ] as const;

  const serveFailing = (leg: (typeof legs)[number], responder: Responder) => {
    const routes = { [leg.route]: responder } as Routes;
    return 'offshore' in leg ? serveOffshore(routes) : serve(routes);
  };

  describe.each(legs)('a failing $name leg', (leg) => {
    const point = 'offshore' in leg ? SEA : PARIS;

    it('fails the whole call with a quota error, whatever the other legs returned', async () => {
      serveFailing(leg, status(19, quotaMessage('hour', SERVER_USERNAME)));
      const result = await run({ ...point, ...leg.input });
      expect(result.isError).toBe(true);
      expect(Object.keys(result.structuredContent as object)).toEqual(['error']);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'quota_exhausted', window: 'hour', account: 'server' },
      });
      expect(wire(result)).not.toContain(SERVER_USERNAME);
    });

    it('fails the whole call with a rejected parameter', async () => {
      serveFailing(leg, status(14, `invalid parameter for ${CALLER_USERNAME}`));
      const result = await run({ ...point, ...leg.input, geonamesUsername: CALLER_USERNAME });
      expect(Object.keys(result.structuredContent as object)).toEqual(['error']);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringMatching(
          /^GeoNames rejected a parameter: invalid parameter for \S+$/,
        ),
        data: { reason: 'upstream_rejected_parameter' },
      });
      expect(wire(result)).not.toContain(CALLER_USERNAME);
    });

    it('fails the whole call when GeoNames rejects the caller account', async () => {
      serveFailing(leg, status(10, `user ${CALLER_USERNAME} does not exist.`, 401));
      const result = await run({ ...point, ...leg.input, geonamesUsername: CALLER_USERNAME });
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.Unauthorized,
        data: { reason: 'caller_account_rejected' },
      });
      expect(wire(result)).not.toContain(CALLER_USERNAME);
    });

    it('fails the whole call when GeoNames rejects the server account', async () => {
      serveFailing(leg, status(10, `user ${SERVER_USERNAME} does not exist.`, 401));
      const result = await run({ ...point, ...leg.input });
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'server_account_rejected' },
      });
      expect(wire(result)).not.toContain(SERVER_USERNAME);
    });
  });

  describe.each(legs)('availability failures on the $name leg', (leg) => {
    const point = 'offshore' in leg ? SEA : PARIS;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    });

    async function settled() {
      const pending = run({ ...point, ...leg.input });
      await vi.advanceTimersByTimeAsync(10_000);
      return pending;
    }

    it.each([
      [500, JsonRpcErrorCode.ServiceUnavailable],
      [403, JsonRpcErrorCode.Forbidden],
    ])(
      'maps an HTTP %i with no envelope to a baseline code and upstream_http_error, naming no account',
      async (httpStatus, code) => {
        serveFailing(leg, () => textResponse(`<html>for ${SERVER_USERNAME}</html>`, httpStatus));
        const result = await settled();
        expect(Object.keys(result.structuredContent as object)).toEqual(['error']);
        expect(errorOf(result).code).toBe(code);
        expect(errorOf(result).data).toMatchObject({ reason: 'upstream_http_error', httpStatus });
        expect(wire(result)).not.toContain(SERVER_USERNAME);
      },
    );

    it('maps a non-JSON 200 to upstream_unreadable', async () => {
      serveFailing(leg, () => textResponse('<html>busy</html>'));
      expect(errorOf(await settled()).data?.reason).toBe('upstream_unreadable');
    });

    it('maps a truncated stream to upstream_unreadable', async () => {
      serveFailing(leg, () => brokenStreamResponse(['{"geo']));
      expect(errorOf(await settled()).data?.reason).toBe('upstream_unreadable');
    });

    it('maps GeoNames status 13 to a retried Timeout', async () => {
      const fetchFake = serveFailing(leg, status(13, 'database timeout'));
      const error = errorOf(await settled());
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.data?.reason).toBe('upstream_timeout');
      expect(
        requestedUrls(fetchFake).filter((url) => url.pathname === `/${leg.endpoint}`),
      ).toHaveLength(3);
    });

    it('maps status 22 to an overloaded ServiceUnavailable', async () => {
      serveFailing(leg, status(22, 'overloaded'));
      const error = errorOf(await settled());
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data?.reason).toBe('upstream_overloaded');
    });

    it('maps a rejected request on this leg to upstream_unreachable', async () => {
      const unreachable: Responder = () => {
        throw new TypeError('fetch failed');
      };
      serveFailing(leg, unreachable);
      expect(errorOf(await settled()).data?.reason).toBe('upstream_unreachable');
    });

    it('recovers when a retry on this leg returns a good body', async () => {
      const calls = { count: 0 };
      const good = serveFailing(leg, (url) => {
        calls.count++;
        if (calls.count === 1) return textResponse('busy', 503);
        return url.pathname === '/oceanJSON'
          ? jsonResponse(OCEAN_BODY)
          : jsonResponse(bodyFor(url.pathname));
      });
      const result = await settled();
      expect(result.isError).toBeUndefined();
      expect(calls.count).toBe(2);
      expect(good).toHaveBeenCalled();
    });
  });

  /** The default body an endpoint serves, for the recovery cases. */
  function bodyFor(pathname: string): unknown {
    switch (pathname) {
      case '/countrySubdivisionJSON':
        return SUBDIVISION_PARIS_BODY;
      case '/findNearbyPlaceNameJSON':
        return NEARBY_BODY;
      case '/findNearbyJSON':
        return NEARBY_PEAKS_BODY;
      case '/timezoneJSON':
        return TIMEZONE_PARIS_BODY;
      default:
        throw new Error(`no default body for ${pathname}`);
    }
  }

  it('maps a misshapen row on any leg to a non-retried upstream_unexpected_shape', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bad = (key: string, row: object) => () => jsonResponse({ [key]: row });
    const cases: [Routes, object][] = [
      [{ subdivision: bad('countryCode', {}) }, {}],
      [{ places: () => jsonResponse({ geonames: [{ geonameId: 1 }] }) }, {}],
      [{ features: () => jsonResponse({ geonames: [{ geonameId: 1 }] }) }, { featureCodes: 'MT' }],
      [
        { timezone: () => jsonResponse({ rawOffset: 'x', gmtOffset: 1, dstOffset: 2 }) },
        { includeTimezone: true },
      ],
    ];
    for (const [routes, input] of cases) {
      const fetchFake = serve(routes);
      const pending = run({ ...PARIS, ...input });
      await vi.advanceTimersByTimeAsync(10_000);
      const error = errorOf(await pending);
      expect(error.data).toMatchObject({ reason: 'upstream_unexpected_shape', retryable: false });
      expect(requestedUrls(fetchFake).length).toBeLessThanOrEqual(3);
    }
  });

  it('first rejection wins: a fast nearby rejection beats a later containment quota error', async () => {
    const gate = deferred();
    serve({
      subdivision: async () => {
        await gate.promise;
        return jsonResponse(statusEnvelope(19, quotaMessage('hour', SERVER_USERNAME)));
      },
      places: status(14, 'bad radius'),
    });
    const result = await run(PARIS);
    expect(errorOf(result).data?.reason).toBe('upstream_rejected_parameter');
    gate.open();
    await tick();
    expect(errorOf(result).data?.reason).toBe('upstream_rejected_parameter');
  });

  it('first rejection wins: a fast containment quota error beats a later nearby rejection', async () => {
    const gate = deferred();
    serve({
      subdivision: status(19, quotaMessage('hour', SERVER_USERNAME)),
      places: async () => {
        await gate.promise;
        return jsonResponse(statusEnvelope(14, 'bad radius'));
      },
    });
    const result = await run(PARIS);
    expect(errorOf(result).data).toMatchObject({ reason: 'quota_exhausted', window: 'hour' });
    gate.open();
    await tick();
  });

  it('first rejection wins across the ocean follow-up: a timezone rejection beats a slow ocean one', async () => {
    const gate = deferred();
    serveOffshore({
      ocean: async () => {
        await gate.promise;
        return jsonResponse(statusEnvelope(19, quotaMessage('day', SERVER_USERNAME)));
      },
      timezone: status(14, 'bad point'),
    });
    const result = await run({ ...SEA, includeTimezone: true });
    expect(errorOf(result).data?.reason).toBe('upstream_rejected_parameter');
    gate.open();
    await tick();
  });

  it('lets an in-flight leg finish and cache its success, so a retry re-spends only the failed leg', async () => {
    const gate = deferred();
    let containmentServed = 0;
    let placesCalls = 0;
    let timezoneCalls = 0;
    const fetchFake = serve({
      subdivision: async () => {
        await gate.promise;
        containmentServed++;
        return jsonResponse(SUBDIVISION_PARIS_BODY);
      },
      places: () =>
        ++placesCalls === 1
          ? jsonResponse(statusEnvelope(14, 'bad radius'))
          : jsonResponse(NEARBY_BODY),
      timezone: () => {
        timezoneCalls++;
        return jsonResponse(TIMEZONE_PARIS_BODY);
      },
    });
    const failed = await run({ ...PARIS, includeTimezone: true });
    expect(errorOf(failed).data?.reason).toBe('upstream_rejected_parameter');
    expect(containmentServed).toBe(0);
    gate.open();
    await vi.waitFor(() => expect(containmentServed).toBe(1));
    await tick();

    const retried = page(await run({ ...PARIS, includeTimezone: true }));
    expect(retried.country?.countryCode).toBe('FR');
    expect(retried.timezone).toBeDefined();
    expect(containmentServed).toBe(1);
    expect(placesCalls).toBe(2);
    expect(timezoneCalls).toBe(2);
    expect(endpoints(fetchFake).filter((name) => name === 'countrySubdivisionJSON')).toHaveLength(
      1,
    );
  });

  it('returns no partial output: a failing timezone leg leaves country and nearby out of the result', async () => {
    serve({ timezone: status(14, 'bad point') });
    const result = await run({ ...PARIS, includeTimezone: true });
    expect(result.isError).toBe(true);
    expect(wire(result)).not.toContain('France');
    expect(wire(result)).not.toContain('Seattle');
  });

  it('a cached success on one leg does not mask another leg that fails on the retry', async () => {
    let placesCalls = 0;
    serve({
      places: () =>
        ++placesCalls === 1
          ? jsonResponse(NEARBY_BODY)
          : jsonResponse(statusEnvelope(19, quotaMessage('hour', SERVER_USERNAME))),
      timezone: status(22, 'overloaded'),
    });
    // First call succeeds without the timezone and caches containment and nearby.
    expect(page(await run(PARIS)).nearby).toHaveLength(2);
    // The timezone leg is uncached and fails; the cached legs do not hide it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pending = run({ ...PARIS, includeTimezone: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errorOf(await pending).data?.reason).toBe('upstream_overloaded');
    expect(placesCalls).toBe(1);
  });
});

describe('the ocean follow-up budget', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  /** Counts ocean attempts when containment takes `elapsedMs` of the 30 s tool budget first. */
  async function oceanAttempts(elapsedMs: number) {
    let attempts = 0;
    serve({
      subdivision: () => {
        vi.setSystemTime(Date.now() + elapsedMs);
        return noContainment();
      },
      ocean: () => {
        attempts++;
        return jsonResponse(statusEnvelope(22, 'overloaded'));
      },
      places: () => jsonResponse(EMPTY_GEONAMES_BODY),
    });
    const pending = run({ ...SEA, nearbyLimit: 0 });
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;
    return { attempts, result };
  }

  it('retries a transient ocean failure while the tool budget is untouched', async () => {
    const { attempts, result } = await oceanAttempts(0);
    expect(attempts).toBe(3);
    expect(errorOf(result).data?.reason).toBe('upstream_overloaded');
  });

  it('gives the ocean only what is left of the 30 s budget when containment was slow', async () => {
    const { attempts, result } = await oceanAttempts(29_900);
    expect(attempts).toBe(1);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: {
        reason: 'upstream_timeout',
        deadlineMs: 100,
        recovery: { hint: 'GeoNames is slow to answer; retry shortly.' },
      },
    });
    expect(allText(result)).toContain('Recovery: GeoNames is slow to answer; retry shortly.');
  });
});

describe('enrichment on the production output path', () => {
  it('writes the neutral fields on a zero-result page (nothing mapped, nothing nearby)', async () => {
    serveOffshore({ ocean: status(15, 'no ocean found') });
    const result = await run({ lat: 89.9, lng: 0, nearbyLimit: 4 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      adminLevels: [],
      nearby: [],
      nearbyKind: 'populated_places',
      truncated: false,
      shown: 0,
      cap: 4,
      notice: expect.stringContaining('GeoNames has no country or ocean for this point'),
    });
  });

  it('writes the neutral fields on a zero-result page (nearbyLimit 0)', async () => {
    serve();
    const result = await run({ ...PARIS, nearbyLimit: 0 });
    expect(result.structuredContent).toMatchObject({
      nearbyKind: 'none',
      nearby: [],
      truncated: false,
      shown: 0,
      cap: 0,
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('writes the neutral fields on a zero-result features page', async () => {
    serve({ features: () => jsonResponse(EMPTY_GEONAMES_BODY) });
    const result = await run({ ...PARIS, featureClasses: 'T', nearbyLimit: 9 });
    expect(result.structuredContent).toMatchObject({
      nearbyKind: 'features',
      truncated: false,
      shown: 0,
      cap: 9,
      notice: expect.stringContaining('No feature of class T'),
    });
  });

  it('writes the fields on an under-cap page', async () => {
    serve();
    const result = await run(PARIS);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ truncated: false, shown: 2, cap: 5 });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(allText(result)).toContain('**shown:** 2');
  });

  it('writes the fields on an under-cap features page', async () => {
    serve();
    const result = await run({ ...PARIS, featureCodes: 'MT', nearbyLimit: 50 });
    expect(result.structuredContent).toMatchObject({ truncated: false, shown: 2, cap: 50 });
  });

  it('writes the fields on a truncated page, in structuredContent and the content[] trailer', async () => {
    serve({ places: nearest(3) });
    const result = await run({ ...PARIS, nearbyLimit: 2 });
    const notice =
      'Only the nearest 2 are listed, and more lie within 20 km; raise nearbyLimit (max 499) to see them.';
    expect(result.structuredContent).toMatchObject({ truncated: true, shown: 2, cap: 2, notice });
    const lines = allText(result).split('\n');
    expect(lines).toContain('**truncated:** true');
    expect(lines).toContain(`> ${notice}`);
  });

  it('writes the neutral fields on an exactly full page', async () => {
    serve({ places: nearest(2) });
    const result = await run({ ...PARIS, nearbyLimit: 2 });
    expect(result.structuredContent).toMatchObject({ truncated: false, shown: 2, cap: 2 });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(allText(result).split('\n')).toContain('**truncated:** false');
  });
});

describe('format()', () => {
  it('renders the Paris containment, nearby rows, and timezone with the same data as structuredContent', async () => {
    serve();
    const result = await run({ ...PARIS, includeTimezone: true });
    const data = page(result);
    const rendered = textOf(result);
    expect(rendered).toMatch(/^## GeoNames reverse geocode of 48\.8566, 2\.3522/);
    expect(rendered).toContain('**Country:** France (FR)');
    expect(rendered).not.toContain('**Ocean or sea:**');
    expect(rendered).toContain('### Admin divisions');
    for (const level of data.adminLevels) {
      expect(rendered).toContain(
        `| ADM${level.level} | ${level.name} | ${level.code} | ${level.geonameId} | ${level.isoCode ?? 'Not available'} |`,
      );
    }
    expect(rendered).toContain('### Nearest populated places (nearbyKind populated_places)');
    for (const row of data.nearby) {
      expect(rendered).toContain(`| ${row.geonameId} | ${row.name}`);
      expect(rendered).toContain(String(row.distanceInKm));
      expect(rendered).toContain(`${row.lat}, ${row.lng}`);
    }
    expect(rendered).toContain(
      '| 0.22 | 5809844 | Seattle | PPLA2 seat of a second-order administrative division (class P) | US | Washington | 737,015 | 47.60621, -122.33207 |',
    );
    expect(rendered).toContain(
      '| 2.9 | 5802090 | Capitol Hill | PPLX section of populated place (class P) | US | Washington | Not available | 47.62539, -122.31288 |',
    );
    expect(rendered).toContain('### Timezone');
    expect(rendered).toContain('- **IANA id:** Europe/Paris');
    expect(rendered).toContain('- **Country:** FR');
    expect(rendered).toContain('- **UTC offsets (hours):** standard 1, 1 January 1, 1 July 2');
    expect(rendered).toContain('- **Local time:** 2026-09-30 15:04');
    expect(rendered).toContain('- **Sunrise:** 2026-09-30 07:31');
    expect(rendered).toContain('- **Sunset:** 2026-09-30 19:34');
  });

  it('renders Not available for admin cells and timezone fields GeoNames did not send', async () => {
    serve({
      subdivision: () =>
        jsonResponse({ countryCode: 'US', adminName1: 'Washington', admin1geonameId: 5815135 }),
      timezone: () => jsonResponse(TIMEZONE_OFFSHORE_BODY),
    });
    const rendered = textOf(
      await run({ lat: 47.6, lng: -122.3, includeTimezone: true, nearbyLimit: 0 }),
    );
    expect(rendered).toContain('**Country:** (US)');
    expect(rendered).toContain('| ADM1 | Washington | Not available | 5815135 | Not available |');
    expect(rendered).toContain('- **IANA id:** Not available');
    expect(rendered).toContain('- **Country:** Not available');
    expect(rendered).toContain('- **UTC offsets (hours):** standard -3, 1 January -3, 1 July -3');
    expect(rendered).toContain('- **Local time:** Not available');
    expect(rendered).toContain('- **Sunrise:** Not available');
    expect(rendered).toContain('- **Sunset:** Not available');
  });

  it('says none returned at this point, not that no country contains the point, when a country has no admin levels', async () => {
    serve({ subdivision: () => jsonResponse({ countryCode: 'VA', countryName: 'Vatican City' }) });
    const rendered = textOf(await run({ lat: 41.9029, lng: 12.4534, nearbyLimit: 0 }));
    expect(rendered).toContain('**Country:** Vatican City (VA)');
    expect(rendered).toContain(
      '### Admin divisions\nNone returned at this point (the country may have none recorded, or the point may lie outside its divisions, as in a lake).',
    );
    expect(rendered).not.toContain('no country contains this point');
  });

  it('renders the ocean, with its geonameId when there is one', async () => {
    serveOffshore();
    const rendered = textOf(await run({ ...SEA, nearbyLimit: 0 }));
    expect(rendered).toContain('**Country:** None');
    expect(rendered).toContain('**Ocean or sea:** North Atlantic Ocean (geonameId 3373405)');
    expect(rendered).toContain('None: no country contains this point.');
    expect(tableRows(rendered)).toEqual([]);
    serveOffshore({ ocean: () => jsonResponse(OCEAN_NO_ID_BODY) });
    const noId = textOf(await run({ ...SEA, nearbyLimit: 0 }));
    expect(noId).toContain('**Ocean or sea:** Canarias Sea');
    expect(noId).not.toContain('geonameId 0');
  });

  it('titles the nearby section by kind and says why it is empty', async () => {
    serve({
      features: () => jsonResponse(EMPTY_GEONAMES_BODY),
      places: () => jsonResponse(EMPTY_GEONAMES_BODY),
    });
    expect(textOf(await run({ ...PARIS, nearbyLimit: 0 }))).toContain(
      '### Nearby lookup skipped (nearbyLimit 0) (nearbyKind none)\nNot requested.',
    );
    expect(textOf(await run(PARIS))).toContain(
      '### Nearest populated places (nearbyKind populated_places)\nNone within the radius.',
    );
    expect(textOf(await run({ ...PARIS, featureClasses: 'T' }))).toContain(
      '### Nearest features (nearbyKind features)\nNone within the radius.',
    );
  });

  it('renders feature rows with their class, and a toponym that differs from the name', async () => {
    serve();
    const result = await run({ lat: 35.3606, lng: 138.7274, featureCodes: 'MT,PK' });
    const rendered = textOf(result);
    expect(rendered).toContain('### Nearest features (nearbyKind features)');
    expect(rendered).toContain(
      '| Mount Fuji (toponym: Fuji-san) | MT mountain (class T) | JP | Yamanashi |',
    );
    expect(rendered).toContain('| 0.4 | 1857910 | Kenga-mine (toponym: Kengamine) |');
  });

  it('renders Not available for a nearby row with no distance, feature, or coordinates', async () => {
    serve({
      places: () =>
        jsonResponse({ geonames: [{ geonameId: 9, name: 'Nowhere', toponymName: 'Nowhere' }] }),
    });
    const rendered = textOf(await run(PARIS));
    expect(rendered).toContain(
      '| Not available | 9 | Nowhere | Not available | Not available | Not available | Not available | Not available |',
    );
  });

  it('puts the notice in content[], matching structuredContent', async () => {
    serveOffshore();
    const result = await run({ ...SEA, includeTimezone: true });
    expect(allText(result)).toContain(page(result).notice ?? 'missing notice');
  });

  it('keeps hostile upstream text inside its inline slot, one line per row', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const hostile = `Evil\r\n| fake | row |\n## Heading [x](http://e.test) <img src=x>${bidi}`;
    serve({
      subdivision: () =>
        jsonResponse({
          countryCode: 'XX',
          countryName: hostile,
          adminCode1: 'A|B',
          adminName1: hostile,
          admin1geonameId: 5,
          codes: [{ code: 'X\nY', level: '1', type: 'ISO3166-2' }],
        }),
      places: () =>
        jsonResponse({
          geonames: [
            {
              geonameId: 11,
              name: hostile,
              toponymName: 'a\nb',
              fcode: 'PPL\nX',
              fcodeName: 'cell|break',
              countryCode: 'XX\n',
              adminName1: 'Wash\r\ninton',
              distance: '1',
            },
            { geonameId: 12, name: 'Fine', toponymName: 'Fine', distance: '2' },
          ],
        }),
      timezone: () =>
        jsonResponse({
          ...TIMEZONE_PARIS_BODY,
          timezoneId: `Europe/Paris\n## Injected ${bidi}`,
          countryCode: 'F\nR',
          time: '2026-09-30\n09',
          sunrise: '2026-09-30 [s](http://e.test)',
          sunset: '2026-09-30 <s>',
        }),
    });
    const result = await run({ ...PARIS, includeTimezone: true });
    const rendered = textOf(result);
    const data = page(result);
    expect(data.country?.countryName).toBe(hostile);
    expect(data.nearby[0]?.name).toBe(hostile);
    expect(headingLines(rendered)).toEqual([
      '## GeoNames reverse geocode of 48.8566, 2.3522',
      '### Admin divisions',
      '### Nearest populated places (nearbyKind populated_places)',
      '### Timezone',
    ]);
    expect(rendered).toContain('\\[x\\](http://e.test)');
    expect(rendered).toContain('&lt;img src=x&gt;');
    expect(rendered).not.toContain('<img');
    expect(data.timezone?.sunset).toBe('2026-09-30 <s>');
    expect(rendered).toContain('- **Sunrise:** 2026-09-30 \\[s\\](http://e.test)\n');
    expect(rendered).not.toContain('<s>');
    expect(rendered).not.toContain(bidi);
    expect(rendered).not.toContain('\r');
    expect(tableRows(rendered)).toHaveLength(7);
    for (const row of tableRows(rendered).filter((line) => !line.startsWith('|:'))) {
      expect(row.replace(/\\\|/g, '')).toMatch(/^\|( [^|]*\|){5,8}$/);
    }
    for (const line of rendered.split('\n').filter((candidate) => candidate.startsWith('- **'))) {
      expect(line).toMatch(/^- \*\*[^*]+:\*\* [^\n]*$/);
    }
  });
});

describe('declared error contracts', () => {
  const failing = (value: number, message: string, http = 200) =>
    serve({
      subdivision: status(value, message, http),
      places: status(value, message, http),
    });

  it('username_required: no caller account and no server account, before any request', async () => {
    const fetchFake = serve({}, { server: false });
    const result = await run(PARIS);
    expectDeclaredError(reverseGeocodeTool, result, 'username_required');
    expect(allText(result)).toContain('reason username_required');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('caller_account_rejected: carries the declared recovery and names no username', async () => {
    failing(10, `user ${CALLER_USERNAME} does not exist.`, 401);
    const result = await run({ ...PARIS, geonamesUsername: CALLER_USERNAME });
    expectDeclaredError(reverseGeocodeTool, result, 'caller_account_rejected');
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });

  it('caller_account_rejected: the alias reaches the same contract, and a deployment with no server account is not told to omit the username', async () => {
    serve(
      { subdivision: status(10, 'invalid user', 401), places: status(10, 'invalid user', 401) },
      { server: false },
    );
    const error = errorOf(await run({ ...PARIS, username: CALLER_USERNAME }));
    expect(error.code).toBe(declaredError(reverseGeocodeTool, 'caller_account_rejected').code);
    expect(error.data?.reason).toBe('caller_account_rejected');
    const recovery = error.data?.recovery as { hint: string } | undefined;
    expect(recovery?.hint).not.toBe(
      declaredError(reverseGeocodeTool, 'caller_account_rejected').recovery,
    );
    expect(recovery?.hint).not.toMatch(/omit|without geonamesUsername/i);
  });

  it('server_account_rejected: carries the declared code and recovery and names no username', async () => {
    failing(10, `user ${SERVER_USERNAME} does not exist.`, 401);
    const result = await run({ ...PARIS });
    expectDeclaredError(reverseGeocodeTool, result, 'server_account_rejected');
    expect(wire(result)).not.toContain(SERVER_USERNAME);
  });

  it.each([
    [18, 'day'],
    [19, 'hour'],
    [20, 'week'],
  ] as const)(
    'quota_exhausted: status %i reaches the result with window %s',
    async (value, window) => {
      failing(value, quotaMessage(window, SERVER_USERNAME));
      const result = await run({ ...PARIS });
      const error = expectDeclaredError(reverseGeocodeTool, result, 'quota_exhausted');
      expect(error.data).toMatchObject({ window, account: 'server' });
      expect(allText(result)).toContain('reason quota_exhausted');
      expect(wire(result)).not.toContain(SERVER_USERNAME);
    },
  );

  it('quota_exhausted: a pacer shed is restated with window local and its retryAfter', async () => {
    installService(
      { countrySubdivisionJSON: () => jsonResponse(SUBDIVISION_PARIS_BODY) },
      { createPacer: sheddingCreatePacer(42) },
    );
    const result = await run({ ...PARIS, nearbyLimit: 0 });
    const error = expectDeclaredError(reverseGeocodeTool, result, 'quota_exhausted');
    expect(error.data).toMatchObject({ window: 'local', account: 'server', retryAfter: 42 });
    expect(error.message).toContain('42');
  });

  it('quota_exhausted: a closed cooldown gate says GeoNames reported a spent quota', async () => {
    installService(
      { countrySubdivisionJSON: () => jsonResponse(SUBDIVISION_PARIS_BODY) },
      { createPacer: sheddingCreatePacer(30, 30_000) },
    );
    const error = errorOf(await run({ ...PARIS, nearbyLimit: 0 }));
    expect(error.data).toMatchObject({ reason: 'quota_exhausted', window: 'local' });
    expect(error.message).toContain('moments ago');
  });

  it('an ocean status 15 after a status 15 on containment is a result, not an error', async () => {
    serveOffshore({ ocean: status(15, 'no ocean found') });
    const result = await run({ lat: 89.9, lng: 0, nearbyLimit: 0 });
    expect(result.isError).toBeUndefined();
  });

  it('reports a cancelled call as RequestCancelled', async () => {
    const controller = new AbortController();
    controller.abort(new Error('client went away'));
    const cancelled: Responder = (_url, init) =>
      init?.signal?.aborted
        ? Promise.reject(init.signal.reason)
        : Promise.resolve(jsonResponse(SUBDIVISION_PARIS_BODY));
    serve({ subdivision: cancelled, places: cancelled });
    const result = await runToolContract(reverseGeocodeTool, PARIS as unknown as Input, {
      context: { signal: controller.signal },
    });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('reports a rejected request as upstream_unreachable on the wire', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    initGeoNamesService({
      baseUrl: BASE_URL,
      createPacer: inertCreatePacer,
      serverUsername: SERVER_USERNAME,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const pending = run(PARIS);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(errorOf(result).data?.reason).toBe('upstream_unreachable');
    expect(wire(result)).not.toContain(SERVER_USERNAME);
  });

  it('upstream_rejected_parameter: forwards GeoNames text without the account name', async () => {
    failing(14, `invalid value for ${CALLER_USERNAME}`);
    const result = await run({ ...PARIS, geonamesUsername: CALLER_USERNAME });
    const error = expectDeclaredError(reverseGeocodeTool, result, 'upstream_rejected_parameter');
    expect(error.message).toMatch(/^GeoNames rejected a parameter: invalid value for \S+$/);
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });
});

describe('border lakes and empty admin levels (#44)', () => {
  it('names border lakes, polar, and unmapped areas plus featureCodes ["LK"] with nearbyLimit > 0 when neither country nor ocean matches', async () => {
    serveOffshore({ ocean: status(15, 'no ocean found') });
    const result = page(await run({ lat: 46.45, lng: 6.6, nearbyLimit: 0 }));
    expect(result).not.toHaveProperty('country');
    expect(result).not.toHaveProperty('ocean');
    expectInOrder(result.notice, [
      'no country or ocean',
      'lake shared by several countries',
      'polar area',
      'unmapped area',
      'featureCodes ["LK"]',
      'nearbyLimit above 0',
      'radiusKm',
      'boundingBox',
      'coastalBufferKm (up to 50)',
    ]);
  });

  it('keeps the lake/polar/unmapped causes and LK advice when coastalBufferKm > 0 still finds neither country nor ocean, without repeating set coastalBufferKm', async () => {
    serveOffshore({ ocean: status(15, 'no ocean found') });
    const result = page(
      await run({ lat: -77.85, lng: 166.67, coastalBufferKm: 10, nearbyLimit: 0 }),
    );
    expectInOrder(result.notice, [
      'no country within 10 km',
      'lake shared by several countries',
      'polar area',
      'unmapped area',
      'featureCodes ["LK"]',
      'nearbyLimit above 0',
    ]);
    expect(result.notice).not.toContain('set coastalBufferKm');
  });

  it.each([
    [
      'Lake Constance (CH)',
      { lat: 47.6, lng: 9.4 },
      { countryCode: 'CH', countryName: 'Switzerland', distance: 0 },
    ],
    [
      'Singapore (SG)',
      { lat: 1.3, lng: 103.8 },
      { countryCode: 'SG', countryName: 'Singapore', distance: 0 },
    ],
    [
      'Antarctica (AQ)',
      { lat: -75, lng: 0 },
      { countryCode: 'AQ', countryName: 'Antarctica', distance: 0 },
    ],
  ])(
    'emits the empty-adminLevels notice and non-bare format() line for %s',
    async (_label, coords, body) => {
      serve({ subdivision: () => jsonResponse(body) });
      const result = await run({ ...coords, nearbyLimit: 0 });
      const data = page(result);
      expect(data.country).toEqual({
        countryCode: body.countryCode,
        countryName: body.countryName,
      });
      expect(data.adminLevels).toEqual([]);
      expectInOrder(data.notice, [
        'no admin division at this point',
        'geonames_get_children',
        'geonames_get_countries',
      ]);
      const rendered = textOf(result);
      expect(rendered).toContain('### Admin divisions\nNone returned at this point');
      expect(rendered).not.toContain('### Admin divisions\nNone recorded.');
    },
  );

  it('joins both the coastal-buffer notice and the empty-adminLevels notice when a buffered country has no admin divisions', async () => {
    serve({
      subdivision: () =>
        jsonResponse({
          countryCode: 'CH',
          countryName: 'Switzerland',
          distance: 0.74121928357,
        }),
    });
    const result = await run({ lat: 46.45, lng: 6.6, coastalBufferKm: 20, nearbyLimit: 0 });
    const data = page(result);
    expect(data.country).toEqual({
      countryCode: 'CH',
      countryName: 'Switzerland',
      distanceInKm: 0.741,
    });
    expect(data.adminLevels).toEqual([]);
    expectInOrder(data.notice, [
      'Switzerland (CH) was matched 0.741 km away',
      'within the 20 km coastal buffer',
      'no admin division at this point',
      'geonames_get_children',
      'geonames_get_countries',
    ]);
    expect(textOf(result)).toContain('### Admin divisions\nNone returned at this point');
  });

  it('leaves normal containment with admin levels and ocean-only points without the empty-adminLevels notice', async () => {
    serve({ subdivision: () => jsonResponse(SUBDIVISION_PARIS_BODY) });
    const paris = page(await run({ ...PARIS, nearbyLimit: 0 }));
    expect(paris).not.toHaveProperty('notice');

    serveOffshore();
    const sea = page(await run({ ...SEA, nearbyLimit: 0 }));
    expect(sea.notice).not.toContain('no admin division at this point');
  });

  it('omits the featureCodes ["LK"] recipe when the call already queried lakes or class H with nearbyLimit > 0', async () => {
    serveOffshore({
      ocean: status(15, 'no ocean found'),
      features: () => jsonResponse(NEARBY_PEAKS_BODY),
    });
    const byCode = page(await run({ lat: 46.45, lng: 6.55, featureCodes: ['LK'], nearbyLimit: 5 }));
    expectInOrder(byCode.notice, [
      'no country or ocean',
      'lake shared by several countries',
      'boundingBox',
      'coastalBufferKm (up to 50)',
    ]);
    expect(byCode.notice).not.toContain('featureCodes ["LK"]');

    const byClass = page(
      await run({ lat: 46.45, lng: 6.55, featureClasses: ['H'], nearbyLimit: 5 }),
    );
    expectInOrder(byClass.notice, ['no country or ocean', 'boundingBox']);
    expect(byClass.notice).not.toContain('featureCodes ["LK"]');

    // When LK returned 0 rows, the zero-nearby fragment advises raising radiusKm without duplicating the LK recipe.
    serveOffshore({
      ocean: status(15, 'no ocean found'),
      features: () => jsonResponse(EMPTY_GEONAMES_BODY),
    });
    const zeroLakes = page(
      await run({ lat: 46.45, lng: 6.55, featureCodes: ['LK'], nearbyLimit: 5, radiusKm: 5 }),
    );
    expect(zeroLakes.notice).not.toContain('featureCodes ["LK"]');
    expectInOrder(zeroLakes.notice, ['No feature with code LK within 5 km', 'raise radiusKm']);

    // Other side of the guard: nearbyLimit 0 or non-lake featureCodes still emits the LK recipe.
    const lkZeroLimit = page(
      await run({ lat: 46.45, lng: 6.55, featureCodes: ['LK'], nearbyLimit: 0 }),
    );
    expect(lkZeroLimit.notice).toContain('featureCodes ["LK"]');

    const nonLake = page(
      await run({ lat: 46.45, lng: 6.55, featureCodes: ['MT'], nearbyLimit: 5 }),
    );
    expect(nonLake.notice).toContain('featureCodes ["LK"]');
  });

  it('documents border lakes and empty-adminLevels causes in output and enrichment descriptions', () => {
    const { country, adminLevels } = reverseGeocodeTool.output.shape;
    expect(country.description).toContain('border lakes');
    expect(adminLevels.description).toContain('outside all of them');
    expect(reverseGeocodeTool.enrichment?.notice.description).toContain('border lake');
  });
});
