/**
 * @fileoverview geonames_find_postal_codes: input normalization and blank-as-unset, the
 * request each mode sends, row mapping, the one-row lookahead, offset paging and its notices,
 * the zero-hit and past-end notices, a limit held to the 499 cap, rows outside the listed
 * countries, every notice raw in structuredContent and escaped in content[], mode_fields_mismatch
 * and the shared error contracts on the wire, the required enrichment on the zero-result and
 * under-cap pages, upstream failure classes, and format() parity with structuredContent.
 * @module tests/tools/find-postal-codes.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findPostalCodesTool,
  foldForPostalMatch,
  placeNameMismatchesPage,
} from '@/mcp-server/tools/definitions/find-postal-codes.tool.js';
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
  jsonResponse,
  POSTAL_COUNTRIES_BODY,
  POSTAL_LONDON_GB_BODY,
  POSTAL_NEARBY_BODY,
  POSTAL_SEARCH_BODY,
  quotaMessage,
  SERVER_USERNAME,
  statusEnvelope,
  textResponse,
} from '../fixtures/geonames-upstream.js';
import { POSTAL_DUBLIN_BODY, postalRowsBody } from '../fixtures/geonames-upstream-spatial.js';
import {
  allText,
  errorOf,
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

type Input = Parameters<typeof runToolContract<typeof findPostalCodesTool>>[1];

interface PostalRow {
  adminCode1?: string;
  adminCode2?: string;
  adminCode3?: string;
  adminName1?: string;
  adminName2?: string;
  adminName3?: string;
  countryCode: string;
  distanceInKm?: number;
  iso3166_2?: string;
  lat?: number;
  lng?: number;
  placeName: string;
  postalCode: string;
}

interface Page {
  cap: number;
  mode: string;
  nextOffset?: number;
  notice?: string;
  postalCodes: PostalRow[];
  shown: number;
  truncated: boolean;
}

const run = (input: unknown) => runToolContract(findPostalCodesTool, input as Input);

const page = (result: Parameters<typeof successOf>[0]) => successOf<Page>(result);

const searchRoute =
  (body: unknown = POSTAL_SEARCH_BODY): Responder =>
  () =>
    jsonResponse(body);
const nearbyRoute =
  (body: unknown = POSTAL_NEARBY_BODY): Responder =>
  () =>
    jsonResponse(body);
const coverageRoute =
  (body: unknown = POSTAL_COUNTRIES_BODY): Responder =>
  () =>
    jsonResponse(body);

/** Serves the three postal endpoints; returns the fetch fake. */
const serve = (
  routes: { coverage?: unknown; nearby?: unknown; search?: unknown } = {},
  options: { server?: boolean } = {},
) =>
  installService(
    {
      postalCodeSearchJSON: searchRoute(routes.search),
      findNearbyPostalCodesJSON: nearbyRoute(routes.nearby),
      postalCodeCountryInfoJSON: coverageRoute(routes.coverage),
    },
    options,
  );

/** Request params of the n-th upstream call, minus `username`. */
const sent = (fetchFake: ReturnType<typeof serve>, n = 0) =>
  paramsOf(requestedUrls(fetchFake)[n] as URL);

const endpoints = (fetchFake: ReturnType<typeof serve>) =>
  requestedUrls(fetchFake).map((url) => url.pathname.slice(1));

const EMPTY = { postalCodes: [] };

/**
 * Answers with `total` postal rows (codes 98101 upward) the way GeoNames pages them: from
 * `startRow` (0 when unsent, as on the nearby endpoint), at most `maxRows`. `countryOf`
 * files a row under another country by its index across all `total` rows (US otherwise).
 */
const pagedRows =
  (total: number, countryOf?: (index: number) => string, placeName?: string): Responder =>
  (url) => {
    const start = Number(url.searchParams.get('startRow') ?? 0);
    const count = Number(url.searchParams.get('maxRows'));
    const rows = postalRowsBody(total).postalCodes.map((row, index) => ({
      ...row,
      ...(countryOf === undefined ? {} : { countryCode: countryOf(index) }),
      ...(placeName === undefined ? {} : { placeName }),
    }));
    return jsonResponse({ postalCodes: rows.slice(start, start + count) });
  };

/** Serves `total` rows on both postal lookup endpoints; returns the fetch fake. */
const servePaged = (total: number, countryOf?: (index: number) => string, placeName?: string) =>
  installService({
    postalCodeSearchJSON: pagedRows(total, countryOf, placeName),
    findNearbyPostalCodesJSON: pagedRows(total, countryOf, placeName),
    postalCodeCountryInfoJSON: coverageRoute(),
  });

/** The postal codes of `count` consecutive fixture rows starting at row `first`. */
const codesFrom = (first: number, count: number) =>
  Array.from({ length: count }, (_, index) => String(98101 + first + index));

/** The notice fragment for a limit held to the 499 cap. */
const CLAMP = (requested: number) =>
  `limit ${requested} was capped at 499, the most this tool returns per call.`;

/** The notice fragment naming the page's countries that `countries` does not list. */
const OUTSIDE = (codes: string) =>
  `This page also holds postal codes in ${codes}, which countries does not list: GeoNames returns the territories it files under a listed country, and each postal code's countryCode names its own country.`;

/** The local-spelling advice appended to generic zero-hit notices when `placeName` is set. */
const LOCAL_ZERO_HIT_ADVICE =
  'GeoNames stores postal places under local spellings (such as Praha for Prague); if you searched a translated name, find the local spelling with geonames_search_places (nameLanguage "local") and retry.';

/** The trailer's block-quote lines: the notice, as content[] carries it. */
const quotedLines = (text: string) => text.split('\n').filter((line) => line.startsWith('>'));

beforeEach(() => {
  installService();
});

afterEach(() => {
  getGeoNamesService().dispose();
  vi.useRealTimers();
});

describe('input normalization', () => {
  it('requires a mode', async () => {
    serve();
    const error = errorOf(await run({ postalCode: '98101' }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
  });

  it.each(['', 'zip', 'postal_code'])('rejects mode %j', async (mode) => {
    const fetchFake = serve();
    const error = errorOf(await run({ mode, postalCode: '98101' }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it.each([
    ['Code', { postalCode: '98101' }, 'code', 'postalCodeSearchJSON'],
    ['PLACE_NAME', { placeName: 'Seattle' }, 'place_name', 'postalCodeSearchJSON'],
    ['Nearby', { lat: 47.6, lng: -122.33 }, 'nearby', 'findNearbyPostalCodesJSON'],
  ])('reads mode %j in any case', async (mode, fields, expected, endpoint) => {
    const fetchFake = serve();
    expect(page(await run({ mode, ...fields })).mode).toBe(expected);
    expect(endpoints(fetchFake)).toEqual([endpoint]);
  });

  it('names each mode as the advertised enum spells it, offering no other casing', () => {
    const { description } = findPostalCodesTool.input.shape.mode;
    expectInOrder(description, ['code:', 'place_name:', 'nearby:']);
    expect(description).not.toMatch(/case-insensitive/i);
  });

  it('advertises offset 0 to 5000 for modes code and place_name, in the field and the tool description', () => {
    const { offset } =
      z.toJSONSchema(findPostalCodesTool.input, { io: 'input', target: 'draft-2020-12' })
        .properties ?? {};
    expect(offset).toMatchObject({ type: 'integer', minimum: 0, maximum: 5000, default: 0 });
    expectInOrder((offset as { description?: string }).description, [
      '0 to 5000',
      'Modes code and place_name only',
      'nextOffset',
    ]);
    expectInOrder(findPostalCodesTool.description, ['page', 'offset', 'up to 5000']);
  });

  it('says the admin codes of a postal row are the postal dataset codes, not search filters', () => {
    const row = findPostalCodesTool.output.shape.postalCodes.element.shape;
    expect(row.adminCode1.description).toBe(
      "First-order admin division code (state, province) as the postal dataset records it, which can differ from the gazetteer code geonames_search_places filters on: DE 80331 carries BY here, where the gazetteer codes Bavaria 02. Not a geonames_search_places filter; for the gazetteer codes, call geonames_reverse_geocode at the row's lat and lng.",
    );
    for (const field of [row.adminCode2, row.adminCode3]) {
      expectInOrder(field.description, [
        'as the postal dataset records it',
        'Not a geonames_search_places filter.',
      ]);
    }
  });

  it('states the credit cost, including fallback/probe and the coverage-list read a zero-hit lookup with countries adds', () => {
    expect(findPostalCodesTool.description).toContain(
      'Costs 1 GeoNames credit (2 for nearby); a code or place_name lookup adds 1 credit when a zero-hit placeName fallback retry or offset > 0 probe runs (unless cached), and any mode with countries adds 1 credit to read the postal coverage list when no postal code matches countries at offset 0 (unless cached). Repeat lookups are cached.',
    );
  });

  it.each([
    [' sw1a   1aa ', 'SW1A 1AA'],
    ['k1a\t0b1', 'K1A 0B1'],
    ['98101-1234', '98101-1234'],
    ['d02', 'D02'],
    [98101, '98101'],
  ])('normalizes postalCode %j', async (postalCode, expected) => {
    const fetchFake = serve();
    const result = await run({ mode: 'code', postalCode });
    expect(page(result).mode).toBe('code');
    expect(sent(fetchFake)).toContainEqual(['postalcode', expected]);
  });

  it.each(['!!', '-98101', 'A'.repeat(13), '98101_1234', 'SW1A/1AA'])(
    'rejects postalCode %j',
    async (postalCode) => {
      const fetchFake = serve();
      const error = errorOf(await run({ mode: 'code', postalCode }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['postalCode'] })]);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('accepts a 12-character postalCode', async () => {
    const fetchFake = serve();
    await run({ mode: 'code', postalCode: 'AB12 CD34 EF' });
    expect(sent(fetchFake)).toContainEqual(['postalcode', 'AB12 CD34 EF']);
  });

  it.each(['', '   ', '\t'])('reads a blank postalCode (%j) as unset', async (blank) => {
    const fetchFake = serve();
    const error = errorOf(await run({ mode: 'code', postalCode: blank }));
    expect(error.data?.reason).toBe('mode_fields_mismatch');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it.each(['', '  '])('reads a blank placeName (%j) as unset', async (blank) => {
    const fetchFake = serve();
    const error = errorOf(await run({ mode: 'place_name', placeName: blank }));
    expect(error.data?.reason).toBe('mode_fields_mismatch');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('trims placeName and rejects one over 100 characters', async () => {
    const fetchFake = serve();
    await run({ mode: 'place_name', placeName: '  Seattle  ' });
    expect(sent(fetchFake)).toContainEqual(['placename', 'Seattle']);
    const error = errorOf(await run({ mode: 'place_name', placeName: 'a'.repeat(101) }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it.each([
    [{ lat: 90.0001, lng: 0 }, 'lat'],
    [{ lat: -91, lng: 0 }, 'lat'],
    [{ lat: 0, lng: 180.5 }, 'lng'],
    [{ lat: 0, lng: -181 }, 'lng'],
    [{ lat: 'north', lng: 0 }, 'lat'],
  ])('rejects the coordinate %j', async (point, field) => {
    const fetchFake = serve();
    const error = errorOf(await run({ mode: 'nearby', ...point }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.issues).toEqual([expect.objectContaining({ path: [field] })]);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('treats 0 as a coordinate, not a blank', async () => {
    const fetchFake = serve();
    const result = page(await run({ mode: 'nearby', lat: 0, lng: 0 }));
    expect(result.mode).toBe('nearby');
    expect(sent(fetchFake)).toEqual([
      ['lat', '0'],
      ['lng', '0'],
      ['radius', '10'],
      ['maxRows', '11'],
    ]);
  });

  it.each([
    [{ lat: '', lng: -122.33 }, 'lat'],
    [{ lat: 47.6, lng: null }, 'lng'],
    [{ lat: '', lng: '' }, 'lat and lng'],
    [{ lat: null, lng: '' }, 'lat and lng'],
    [{}, 'lat and lng'],
  ])('reads empty or null coordinates %j as unset', async (point, fragment) => {
    const fetchFake = serve();
    const error = errorOf(await run({ mode: 'nearby', ...point }));
    expect(error.data?.reason).toBe('mode_fields_mismatch');
    expect(error.message).toContain(fragment);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it.each(['', null])('reads an empty or null radiusKm (%j) as the default 10', async (blank) => {
    const fetchFake = serve();
    await run({ mode: 'nearby', lat: 47.6, lng: -122.33, radiusKm: blank });
    expect(sent(fetchFake)).toContainEqual(['radius', '10']);
  });

  it.each([0, -1, 30.01, 31, 'far'])('rejects radiusKm %j', async (radiusKm) => {
    const error = errorOf(await run({ mode: 'nearby', lat: 47.6, lng: -122.33, radiusKm }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it.each([0.5, 30])('accepts radiusKm %j', async (radiusKm) => {
    const fetchFake = serve();
    await run({ mode: 'nearby', lat: 47.6, lng: -122.33, radiusKm });
    expect(sent(fetchFake)).toContainEqual(['radius', String(radiusKm)]);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'many', true])(
    'rejects limit %j before any request',
    async (limit) => {
      const fetchFake = serve();
      const error = errorOf(await run({ mode: 'code', postalCode: '98101', limit }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['limit'] })]);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('advertises integer limit >= 1 with no 1,000 ceiling, naming the 499 cap and the clamp', () => {
    const { limit } =
      z.toJSONSchema(findPostalCodesTool.input, { io: 'input', target: 'draft-2020-12' })
        .properties ?? {};
    expect(limit).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      default: 10,
    });
    expect((limit as { description?: string }).description).toBe(
      'Maximum entries to return, at least 1. This tool returns at most 499 per call: a larger limit is held to 499, and the notice says so when more entries remain. Default 10.',
    );
  });

  it.each(['', null])('reads an empty or null limit (%j) as the default 10', async (blank) => {
    const fetchFake = serve();
    const result = page(await run({ mode: 'code', postalCode: '98101', limit: blank }));
    expect(result.cap).toBe(10);
    expect(sent(fetchFake)).toContainEqual(['maxRows', '11']);
  });

  it.each([5001, -1, 2.5, 'next', true])('rejects offset %j before any request', async (offset) => {
    const fetchFake = serve();
    const error = errorOf(await run({ mode: 'code', postalCode: '98101', offset }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['offset'] })]);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it.each(['', null])('reads an empty or null offset (%j) as 0', async (blank) => {
    const fetchFake = serve();
    await run({ mode: 'place_name', placeName: 'Seattle', offset: blank });
    expect(sent(fetchFake)).toContainEqual(['startRow', '0']);
  });

  it('accepts offset 0 and 5000', async () => {
    const fetchFake = serve();
    await run({ mode: 'code', postalCode: '98101', offset: 0 });
    await run({ mode: 'code', postalCode: '98101', offset: 5000 });
    expect(requestedUrls(fetchFake).map((url) => url.searchParams.get('startRow'))).toEqual([
      '0',
      '5000',
    ]);
  });

  it('accepts limit 1 and 499', async () => {
    serve();
    expect(page(await run({ mode: 'code', postalCode: '98101', limit: 1 })).cap).toBe(1);
    expect(page(await run({ mode: 'code', postalCode: '98101', limit: 499 })).cap).toBe(499);
  });

  describe('stringified numeric inputs and 499-row cap without ceiling', () => {
    it('accepts canonical numeric strings on lat, lng, radiusKm, limit, and offset', async () => {
      const fetchNearby = serve();
      const nearby = page(
        await run({
          mode: 'nearby',
          lat: ' 47.6 ',
          lng: '-122.33',
          radiusKm: '5.5',
          limit: '2',
        }),
      );
      expect(nearby.cap).toBe(2);
      expect(sent(fetchNearby)).toEqual([
        ['lat', '47.6'],
        ['lng', '-122.33'],
        ['radius', '5.5'],
        ['maxRows', '3'],
      ]);

      const fetchSearch = serve();
      const search = page(
        await run({ mode: 'code', postalCode: '98101', limit: ' 3 ', offset: ' 5 ' }),
      );
      expect(search.cap).toBe(3);
      expect(sent(fetchSearch)).toContainEqual(['maxRows', '4']);
      expect(sent(fetchSearch)).toContainEqual(['startRow', '5']);
    });

    it.each([' ', '  ', '\t\n', '05', '5 km', '1e3', '0x10', '-0', '1.50'])(
      'rejects whitespace-only or non-canonical numeric string %j on optional numeric fields',
      async (bad) => {
        const fetchFake = serve();
        for (const args of [
          { mode: 'nearby', lat: bad, lng: -122.33 },
          { mode: 'nearby', lat: 47.6, lng: bad },
          { mode: 'nearby', lat: 47.6, lng: -122.33, radiusKm: bad },
          { mode: 'code', postalCode: '98101', limit: bad },
          { mode: 'code', postalCode: '98101', offset: bad },
        ]) {
          expect(errorOf(await run(args)).code).toBe(JsonRpcErrorCode.InvalidParams);
        }
        expect(fetchFake).not.toHaveBeenCalled();
      },
    );

    it('rejects float string "5.5" on integer limit and offset', async () => {
      expect(errorOf(await run({ mode: 'code', postalCode: '98101', limit: '5.5' })).code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
      expect(errorOf(await run({ mode: 'code', postalCode: '98101', offset: '5.5' })).code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
    });

    it('accepts limit 499 with maxRows=500 and clamps limit 500 and 1001 to 499', async () => {
      const fetchAtCap = servePaged(500);
      const atCap = page(await run({ mode: 'nearby', lat: 51.5074, lng: -0.1278, limit: 499 }));
      expect(sent(fetchAtCap)).toContainEqual(['maxRows', '500']);
      expect(atCap).toMatchObject({
        cap: 499,
        shown: 499,
        truncated: true,
        notice:
          'More postal codes lie within 10 km, but 499 is the most one call returns and the nearby lookup does not page, so the rest cannot be reached in order of distance; a call from another point returns the nearest 499 to that point.',
      });

      for (const requested of [500, 1001]) {
        const fetchClamped = servePaged(500);
        const clamped = page(
          await run({ mode: 'nearby', lat: 51.5074, lng: -0.1278, limit: requested }),
        );
        expect(sent(fetchClamped)).toContainEqual(['maxRows', '500']);
        expect(clamped).toMatchObject({
          cap: 499,
          shown: 499,
          truncated: true,
          notice: `limit ${requested} was capped at 499, the most this tool returns per call. More postal codes lie within 10 km, but the nearby lookup does not page, so the rest cannot be reached in order of distance; a call from another point returns the nearest 499 to that point.`,
        });
      }
    });
  });

  it.each([
    ['us,gb', ['US', 'GB']],
    [' de , fr ,, ', ['DE', 'FR']],
    [
      ['uk', 'ca'],
      ['GB', 'CA'],
    ],
    ['UK', ['GB']],
    [['FL'], ['LI']],
    ['fl', ['LI']],
  ])('normalizes countries %j', async (countries, expected) => {
    const fetchFake = serve();
    await run({ mode: 'code', postalCode: '98101', countries });
    expect(sent(fetchFake).filter(([name]) => name === 'country')).toEqual(
      expected.map((code) => ['country', code]),
    );
  });

  it.each(['', '  ', ',', []])('reads blank countries %j as unset', async (countries) => {
    const fetchFake = serve();
    await run({ mode: 'code', postalCode: '98101', countries });
    expect(sent(fetchFake).map(([name]) => name)).not.toContain('country');
  });

  it.each(['U', '1A', 'USAA', '84', ['US', 'U1']])(
    'rejects countries %j at the schema',
    async (countries) => {
      const fetchFake = serve();
      const error = errorOf(await run({ mode: 'code', postalCode: '98101', countries }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('rejects more than ten countries', async () => {
    const countries = 'US,GB,DE,FR,CA,NL,BE,IT,ES,PT,AT';
    const error = errorOf(await run({ mode: 'code', postalCode: '98101', countries }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it('accepts ten countries', async () => {
    const fetchFake = serve();
    await run({ mode: 'code', postalCode: '98101', countries: 'US,GB,DE,FR,CA,NL,BE,IT,ES,PT' });
    expect(sent(fetchFake).filter(([name]) => name === 'country')).toHaveLength(10);
  });

  it('treats blank countries in mode nearby as unset, not as a conflict', async () => {
    serve();
    expect(page(await run({ mode: 'nearby', lat: 47.6, lng: -122.33, countries: ' ' })).mode).toBe(
      'nearby',
    );
  });

  it.each(['two words', 'x'.repeat(65)])(
    'rejects geonamesUsername %j',
    async (geonamesUsername) => {
      const result = await run({ mode: 'code', postalCode: '98101', geonamesUsername });
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(JSON.stringify(result)).not.toContain('two words');
    },
  );
});

describe('the upstream request', () => {
  it('mode code sends postalcode, one row past limit as maxRows, startRow, and the account, on postalCodeSearchJSON', async () => {
    const fetchFake = serve();
    await run({ mode: 'code', postalCode: '98101' });
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    expect(sent(fetchFake)).toEqual([
      ['postalcode', '98101'],
      ['maxRows', '11'],
      ['startRow', '0'],
    ]);
    expect(requestedUrls(fetchFake)[0]?.searchParams.get('username')).toBe(SERVER_USERNAME);
  });

  it('mode place_name sends placename, maxRows, and offset as startRow', async () => {
    const fetchFake = serve();
    await run({ mode: 'place_name', placeName: 'Seattle', limit: 3, offset: 40 });
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    expect(sent(fetchFake)).toEqual([
      ['placename', 'Seattle'],
      ['maxRows', '4'],
      ['startRow', '40'],
    ]);
  });

  it.each([1, 100])('asks for limit + 1 rows at limit %i', async (limit) => {
    const fetchFake = serve();
    await run({ mode: 'code', postalCode: '98101', limit });
    await run({ mode: 'nearby', lat: 47.6, lng: -122.33, limit });
    expect(requestedUrls(fetchFake).map((url) => url.searchParams.get('maxRows'))).toEqual([
      String(limit + 1),
      String(limit + 1),
    ]);
  });

  it.each([
    ['code', { postalCode: '98101', placeName: 'Seattle' }],
    ['place_name', { postalCode: '98101', placeName: 'Seattle' }],
  ])('mode %s sends both fields when both are given', async (mode, fields) => {
    const fetchFake = serve();
    await run({ mode, ...fields, countries: 'us' });
    expect(sent(fetchFake)).toEqual([
      ['postalcode', '98101'],
      ['placename', 'Seattle'],
      ['country', 'US'],
      ['maxRows', '11'],
      ['startRow', '0'],
    ]);
  });

  it('mode nearby sends lat, lng, radius, and maxRows on findNearbyPostalCodesJSON, and nothing of the other modes', async () => {
    const fetchFake = serve();
    await run({
      mode: 'nearby',
      lat: 47.6205,
      lng: -122.3493,
      radiusKm: 5,
      limit: 4,
      postalCode: '98101',
      placeName: 'Seattle',
    });
    expect(endpoints(fetchFake)).toEqual(['findNearbyPostalCodesJSON']);
    expect(sent(fetchFake)).toEqual([
      ['lat', '47.6205'],
      ['lng', '-122.3493'],
      ['radius', '5'],
      ['maxRows', '5'],
    ]);
  });

  it('mode nearby sends no startRow at offset 0', async () => {
    const fetchFake = serve();
    await run({ mode: 'nearby', lat: 47.6, lng: -122.3, offset: 0 });
    expect(sent(fetchFake).map(([name]) => name)).toEqual(['lat', 'lng', 'radius', 'maxRows']);
  });

  it('modes code and place_name never send coordinates or a radius', async () => {
    const fetchFake = serve();
    await run({ mode: 'code', postalCode: '98101', lat: 47.6, lng: -122.3, radiusKm: 5 });
    expect(sent(fetchFake).map(([name]) => name)).toEqual(['postalcode', 'maxRows', 'startRow']);
  });

  it.each([
    ['geonamesUsername', { geonamesUsername: CALLER_USERNAME }],
    ['username alias', { username: CALLER_USERNAME }],
  ])('spends the caller account through %s', async (_label, extra) => {
    const fetchFake = serve();
    const result = await run({ mode: 'code', postalCode: '98101', ...extra });
    expect(requestedUrls(fetchFake)[0]?.searchParams.get('username')).toBe(CALLER_USERNAME);
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });

  it.each(['', '   '])(
    'falls back to the server account for a blank username %j',
    async (blank) => {
      const fetchFake = serve();
      await run({ mode: 'code', postalCode: '98101', geonamesUsername: blank });
      expect(requestedUrls(fetchFake)[0]?.searchParams.get('username')).toBe(SERVER_USERNAME);
    },
  );

  it('caches an identical lookup for a day, whatever the account', async () => {
    const fetchFake = serve();
    await run({ mode: 'code', postalCode: '98101' });
    await run({ mode: 'code', postalCode: ' 98101 ', geonamesUsername: CALLER_USERNAME });
    expect(fetchFake).toHaveBeenCalledTimes(1);
    await run({ mode: 'code', postalCode: '98104' });
    await run({ mode: 'code', postalCode: '98101', limit: 5 });
    expect(fetchFake).toHaveBeenCalledTimes(3);
  });

  it('caches each offset as its own page', async () => {
    const fetchFake = serve();
    await run({ mode: 'place_name', placeName: 'London', offset: 10 });
    await run({ mode: 'place_name', placeName: 'London', offset: 10 });
    await run({ mode: 'place_name', placeName: 'London' });
    expect(requestedUrls(fetchFake).map((url) => url.searchParams.get('startRow'))).toEqual([
      '10',
      '0',
    ]);
  });
});

describe('rows', () => {
  it('maps a code lookup, stringifying a numeric code and dropping blank admin fields', async () => {
    serve();
    const result = page(await run({ mode: 'code', postalCode: '98101' }));
    expect(result.mode).toBe('code');
    expect(result.postalCodes).toEqual([
      {
        postalCode: '98101',
        placeName: 'Seattle',
        countryCode: 'US',
        adminCode1: 'WA',
        adminName1: 'Washington',
        adminCode2: '033',
        adminName2: 'King',
        iso3166_2: 'WA',
        lat: 47.6103,
        lng: -122.3341,
      },
      { postalCode: '75001', placeName: 'Paris 01', countryCode: 'FR', lat: 48.8625, lng: 2.3364 },
    ]);
    for (const row of result.postalCodes) {
      expect(row).not.toHaveProperty('distanceInKm');
    }
  });

  it('maps a nearby lookup with distances parsed to numbers, nearest first', async () => {
    serve();
    const result = page(await run({ mode: 'nearby', lat: 47.6205, lng: -122.3493 }));
    expect(result.postalCodes.map((row) => [row.postalCode, row.distanceInKm])).toEqual([
      ['98101', 0],
      ['98104', 1.2],
    ]);
    for (const row of result.postalCodes) expect(row).not.toHaveProperty('iso3166_2');
  });

  it('drops a distance and a coordinate that do not parse, keeping the row', async () => {
    serve({
      nearby: {
        postalCodes: [
          {
            postalCode: '98101',
            placeName: 'Seattle',
            countryCode: 'US',
            lat: 'north',
            lng: -122.33,
            distance: 'close',
          },
        ],
      },
    });
    const result = page(await run({ mode: 'nearby', lat: 47.6, lng: -122.33 }));
    expect(result.postalCodes).toEqual([
      { postalCode: '98101', placeName: 'Seattle', countryCode: 'US' },
    ]);
  });

  it('keeps an Irish routing key as stored', async () => {
    serve({ search: POSTAL_DUBLIN_BODY });
    const result = page(await run({ mode: 'code', postalCode: 'd02', countries: 'ie' }));
    expect(result.postalCodes[0]).toMatchObject({ postalCode: 'D02', countryCode: 'IE' });
  });
});

describe('notices', () => {
  describe('a page that reaches the limit', () => {
    const MODES_FIELDS = [
      ['code', { mode: 'code', postalCode: '98101' }],
      ['place_name', { mode: 'place_name', placeName: 'Seattle' }],
      ['nearby', { mode: 'nearby', lat: 47.6, lng: -122.33 }],
    ] as const;

    it.each(MODES_FIELDS)(
      'mode %s: exactly limit rows with no further upstream row is complete, with no notice',
      async (_mode, fields) => {
        const fetchFake = servePaged(3);
        const result = page(await run({ ...fields, limit: 3 }));
        expect(result).toMatchObject({ truncated: false, shown: 3, cap: 3 });
        expect(result.postalCodes.map((row) => row.postalCode)).toEqual(codesFrom(0, 3));
        expect(result).not.toHaveProperty('notice');
        expect(result).not.toHaveProperty('nextOffset');
        expect(sent(fetchFake)).toContainEqual(['maxRows', '4']);
      },
    );

    it.each(MODES_FIELDS)(
      'mode %s: a further upstream row truncates the page to limit rows and is not shown',
      async (_mode, fields) => {
        servePaged(4);
        const result = page(await run({ ...fields, limit: 3 }));
        expect(result).toMatchObject({ truncated: true, shown: 3, cap: 3 });
        expect(result.postalCodes.map((row) => row.postalCode)).toEqual(codesFrom(0, 3));
        expect(result.notice).toMatch(/^More postal codes (match|lie within 10 km);/);
      },
    );

    it('modes code and place_name: the notice states that more match and names the next offset', async () => {
      servePaged(4);
      for (const input of [
        { mode: 'code', postalCode: '98101', limit: 3 },
        { mode: 'place_name', placeName: 'Seattle', limit: 3 },
      ]) {
        const result = page(await run(input));
        expect(result.notice).toBe('More postal codes match; call again with offset 3.');
        expect(result.nextOffset).toBe(3);
      }
    });

    it('mode nearby: the notice states that more lie within the radius, with no next offset', async () => {
      servePaged(4);
      const result = page(await run({ mode: 'nearby', lat: 47.6, lng: -122.33, limit: 3 }));
      expect(result.notice).toBe(
        'More postal codes lie within 10 km; raise limit (max 499) to see them.',
      );
      expect(result).not.toHaveProperty('nextOffset');
      const wide = page(
        await run({ mode: 'nearby', lat: 47.6, lng: -122.33, limit: 3, radiusKm: 25.5 }),
      );
      expect(wide.notice).toBe(
        'More postal codes lie within 25.5 km; raise limit (max 499) to see them.',
      );
    });

    it('at the maximum limit in mode code the notice still pages, and 499 rows are shown', async () => {
      const fetchFake = servePaged(500);
      const result = page(await run({ mode: 'code', postalCode: '98101', limit: 499 }));
      expect(result).toMatchObject({ truncated: true, shown: 499, cap: 499, nextOffset: 499 });
      expect(result.postalCodes).toHaveLength(499);
      expect(result.notice).toBe('More postal codes match; call again with offset 499.');
      expect(sent(fetchFake)).toContainEqual(['maxRows', '500']);
    });

    it('at the maximum limit in mode nearby, says it is the most one call returns and the lookup does not page', async () => {
      servePaged(500);
      const result = await run({ mode: 'nearby', lat: 47.6, lng: -122.33, limit: 499 });
      const notice =
        'More postal codes lie within 10 km, but 499 is the most one call returns and the nearby lookup does not page, so the rest cannot be reached in order of distance; a call from another point returns the nearest 499 to that point.';
      expect(page(result)).toMatchObject({ truncated: true, shown: 499, cap: 499, notice });
      expect(quotedLines(allText(result))).toEqual([`> ${notice}`]);
    });

    it('at the maximum limit with exactly 499 rows, stays quiet', async () => {
      servePaged(499);
      const result = page(await run({ mode: 'nearby', lat: 47.6, lng: -122.33, limit: 499 }));
      expect(result).toMatchObject({ truncated: false, shown: 499, cap: 499 });
      expect(result).not.toHaveProperty('notice');
    });

    it('stays quiet one row short of the limit', async () => {
      serve({ search: postalRowsBody(2) });
      const result = page(await run({ mode: 'code', postalCode: '98101', limit: 3 }));
      expect(result).toMatchObject({ truncated: false, shown: 2, cap: 3 });
      expect(result.notice).toBeUndefined();
    });

    it('treats a single row at limit 1 as complete, and as truncated only when a second row comes back', async () => {
      servePaged(1);
      const alone = page(await run({ mode: 'code', postalCode: '98101', limit: 1 }));
      expect(alone).toMatchObject({ truncated: false, shown: 1, cap: 1 });
      expect(alone).not.toHaveProperty('notice');
      servePaged(2);
      const followed = page(await run({ mode: 'code', postalCode: '98101', limit: 1 }));
      expect(followed).toMatchObject({ truncated: true, shown: 1, cap: 1, nextOffset: 1 });
      expect(followed.postalCodes.map((row) => row.postalCode)).toEqual(['98101']);
    });
  });

  describe('offset paging', () => {
    it('two consecutive pages at limit 100 share and skip no row', async () => {
      servePaged(150);
      const lookup = { mode: 'place_name', placeName: 'London', countries: 'US', limit: 100 };
      const first = page(await run(lookup));
      expect(first).toMatchObject({ truncated: true, shown: 100, nextOffset: 100 });
      const second = page(await run({ ...lookup, offset: first.nextOffset }));
      expect(second).toMatchObject({ truncated: false, shown: 50 });
      expect(second).not.toHaveProperty('nextOffset');
      expect(second).not.toHaveProperty('notice');
      expect([...first.postalCodes, ...second.postalCodes].map((row) => row.postalCode)).toEqual(
        codesFrom(0, 150),
      );
    });

    it('a mid-walk page names the next offset, offset + limit', async () => {
      servePaged(150);
      const result = page(await run({ mode: 'code', postalCode: '98101', limit: 20, offset: 40 }));
      expect(result.postalCodes.map((row) => row.postalCode)).toEqual(codesFrom(40, 20));
      expect(result).toMatchObject({ truncated: true, shown: 20, nextOffset: 60 });
      expect(result.notice).toBe('More postal codes match; call again with offset 60.');
    });

    it('clamps nextOffset to 5000 and names the rows that page repeats', async () => {
      servePaged(5200);
      const result = page(
        await run({ mode: 'place_name', placeName: 'London', limit: 100, offset: 4950 }),
      );
      expect(result).toMatchObject({ truncated: true, shown: 100, nextOffset: 5000 });
      expect(result.notice).toBe(
        "More postal codes match; call again with offset 5000, the last offset GeoNames' free service accepts (its first 50 rows repeat this page).",
      );
    });

    it('names a single repeated row in the singular', async () => {
      servePaged(5200);
      const result = page(
        await run({ mode: 'place_name', placeName: 'London', limit: 100, offset: 4901 }),
      );
      expect(result.nextOffset).toBe(5000);
      expect(result.notice).toBe(
        "More postal codes match; call again with offset 5000, the last offset GeoNames' free service accepts (its first 1 row repeats this page).",
      );
    });

    it('does not clamp a next offset of exactly 5000', async () => {
      servePaged(5200);
      const result = page(
        await run({ mode: 'place_name', placeName: 'London', limit: 100, offset: 4900 }),
      );
      expect(result.nextOffset).toBe(5000);
      expect(result.notice).toBe('More postal codes match; call again with offset 5000.');
    });

    it('at offset 5000 with a further row: reaches 5,499 rows, truncated, no nextOffset, and the no-later-page notice', async () => {
      servePaged(5500);
      const result = page(
        await run({ mode: 'place_name', placeName: 'London', limit: 499, offset: 5000 }),
      );
      expect(result).toMatchObject({ truncated: true, shown: 499, cap: 499 });
      expect(result.postalCodes.map((row) => row.postalCode)).toEqual(codesFrom(5000, 499));
      expect(result).not.toHaveProperty('nextOffset');
      expect(result.notice).toBe(
        "More postal codes match, but GeoNames' free service accepts no offset past 5,000, so no later page is reachable; narrow with countries or a more specific postalCode or placeName to reach the rest.",
      );
    });

    it('at offset 5000 with nothing after the page: complete, with no notice', async () => {
      servePaged(5050);
      const result = page(
        await run({ mode: 'place_name', placeName: 'London', limit: 100, offset: 5000 }),
      );
      expect(result).toMatchObject({ truncated: false, shown: 50 });
      expect(result).not.toHaveProperty('nextOffset');
      expect(result).not.toHaveProperty('notice');
    });

    it('an offset past the last match returns an empty page with the nothing-at-this-offset notice', async () => {
      const fetchFake = servePaged(59);
      const result = page(
        await run({ mode: 'place_name', placeName: 'Seattle', countries: 'US,AF', offset: 59 }),
      );
      expect(result).toMatchObject({ postalCodes: [], truncated: false, shown: 0, cap: 10 });
      expect(result).not.toHaveProperty('nextOffset');
      expect(result.notice).toBe(
        'No postal code at offset 59; GeoNames reports no total, so the matches end before this offset or there are none. Call again with a smaller offset.',
      );
      expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    });

    it('an empty page at offset 0 keeps the zero-hit fragments', async () => {
      serve({ search: EMPTY });
      const result = page(await run({ mode: 'code', postalCode: '00000', offset: 0 }));
      expect(result.notice).toMatch(/^No postal code matched; check the spelling/);
    });
  });

  describe('a zero-hit page', () => {
    it('mode code: spelling advice', async () => {
      serve({ search: EMPTY });
      const result = page(await run({ mode: 'code', postalCode: '00000' }));
      expectInOrder(result.notice, ['No postal code matched', 'spelling', 'mode place_name']);
    });

    it('mode place_name: names the place inline and markdown-inert', async () => {
      serve({ search: EMPTY });
      const plain = page(await run({ mode: 'place_name', placeName: 'Nowhereville' }));
      expect(plain.notice).toBe(
        `No postal code matched "Nowhereville"; check the spelling of placeName. ${LOCAL_ZERO_HIT_ADVICE}`,
      );
      const placeName = 'q[x](http://e.test) <b>\r\n## Heading';
      const hostile = await run({ mode: 'place_name', placeName });
      expect(page(hostile).notice).toBe(
        `No postal code matched "${placeName}"; check the spelling of placeName. ${LOCAL_ZERO_HIT_ADVICE}`,
      );
      const text = allText(hostile);
      const escaped = `> No postal code matched "q\\[x\\](http://e.test) &lt;b&gt;  ## Heading"; check the spelling of placeName. ${LOCAL_ZERO_HIT_ADVICE}`;
      expect(text).toContain(`\n${escaped}`);
      expect(text.split('\n')).toContain(escaped);
      expect(text).not.toContain('<b>');
      expect(headingLines(text)).toEqual(['## GeoNames postal codes (mode place_name)']);
      expect(text.split('\n').filter((line) => line.startsWith('>'))).toEqual([escaped]);
    });

    it('mode nearby: raise the radius, naming it', async () => {
      serve({ nearby: EMPTY });
      expectInOrder(page(await run({ mode: 'nearby', lat: 30, lng: -40 })).notice, [
        'No postal code within 10 km',
        'raise radiusKm',
      ]);
      expectInOrder(page(await run({ mode: 'nearby', lat: 30, lng: -40, radiusKm: 2.5 })).notice, [
        'No postal code within 2.5 km',
        'raise radiusKm',
      ]);
    });

    it('mode nearby at the widest radius has no raise-radius clause and routes to the coverage list', async () => {
      serve({ nearby: EMPTY });
      const result = page(await run({ mode: 'nearby', lat: 30, lng: -40, radiusKm: 30 }));
      expectInOrder(result.notice, [
        'No postal code within 30 km',
        'widest radius',
        'geonames_list_reference',
        'postal_countries',
      ]);
      expect(result.notice).not.toContain('raise radiusKm');
    });

    it('a ZIP+4 in mode code: retry with five digits, and no spelling advice', async () => {
      const fetchFake = serve({ search: EMPTY });
      const result = page(await run({ mode: 'code', postalCode: '98101-1234' }));
      expectInOrder(result.notice, ['5-digit US ZIP', 'first five digits']);
      expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    });

    it.each(['98101-123', '9810-1234', 'AB101-1234', '98101 1234'])(
      'does not treat %j as a ZIP+4',
      async (postalCode) => {
        serve({ search: EMPTY });
        const result = page(await run({ mode: 'code', postalCode }));
        expect(result.notice).toMatch(/^No postal code matched; check the spelling/);
      },
    );

    it.each(['ie', 'MT'])('mode code with %s: the prefix-only note', async (countries) => {
      const fetchFake = serve({ search: EMPTY, coverage: { geonames: [] } });
      const result = page(await run({ mode: 'code', postalCode: 'D02 X285', countries }));
      expectInOrder(result.notice, ['Eircode routing key', 'Malta', 'retry with that prefix']);
      expect(result.notice).not.toContain('check the spelling');
      expect(endpoints(fetchFake)).toContain('postalCodeSearchJSON');
    });

    it('mode place_name with IE gets the spelling advice, not the prefix note', async () => {
      serve({ search: EMPTY, coverage: POSTAL_COUNTRIES_BODY });
      const result = page(await run({ mode: 'place_name', placeName: 'Dublin', countries: 'IE' }));
      expectInOrder(result.notice, ['Dublin', 'placeName']);
    });

    it('countries without postal data are named once each, from the cached coverage list', async () => {
      const fetchFake = serve({ search: EMPTY });
      const result = page(
        await run({ mode: 'code', postalCode: '12345', countries: 'AF,AFG,gb,nl,aq' }),
      );
      expectInOrder(result.notice, ['no postal data for AF, AQ;', 'postal_countries']);
      expect(result.notice).not.toContain('AF, AF');
      expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON', 'postalCodeCountryInfoJSON']);
      expect(sent(fetchFake, 1)).toEqual([]);
    });

    it('covered countries add no coverage fragment, so the spelling advice applies', async () => {
      serve({ search: EMPTY });
      const result = page(await run({ mode: 'code', postalCode: '12345', countries: 'GB,NL' }));
      expectInOrder(result.notice, ['No postal code matched', 'spelling', 'mode place_name']);
    });

    it('joins every fragment that applies, in order', async () => {
      serve({ search: EMPTY });
      const result = page(
        await run({ mode: 'code', postalCode: '98101-1234', countries: 'IE,AF' }),
      );
      expectInOrder(result.notice, [
        '5-digit US ZIP',
        'Eircode routing key',
        'no postal data for AF',
        'postal_countries',
      ]);
    });

    it('reads the coverage list once for repeated zero-hit lookups', async () => {
      const fetchFake = serve({ search: EMPTY });
      await run({ mode: 'code', postalCode: '12345', countries: 'AF' });
      await run({ mode: 'place_name', placeName: 'Nowhere', countries: 'AQ' });
      expect(
        endpoints(fetchFake).filter((name) => name === 'postalCodeCountryInfoJSON'),
      ).toHaveLength(1);
    });

    it('spends the same account on the coverage check as on the lookup', async () => {
      const fetchFake = serve({ search: EMPTY });
      await run({
        mode: 'code',
        postalCode: '12345',
        countries: 'AF',
        geonamesUsername: CALLER_USERNAME,
      });
      for (const url of requestedUrls(fetchFake)) {
        expect(url.searchParams.get('username')).toBe(CALLER_USERNAME);
      }
    });

    it('does not check coverage when there is a hit, or no country filter', async () => {
      const hit = serve();
      await run({ mode: 'code', postalCode: '98101', countries: 'AF' });
      expect(endpoints(hit)).toEqual(['postalCodeSearchJSON']);
      const noFilter = serve({ search: EMPTY });
      await run({ mode: 'code', postalCode: '00000' });
      expect(endpoints(noFilter)).toEqual(['postalCodeSearchJSON']);
    });
  });
});

describe('a limit above the 499 cap', () => {
  const FIELDS = {
    code: { mode: 'code', postalCode: '98101' },
    place_name: { mode: 'place_name', placeName: 'Seattle' },
    nearby: { mode: 'nearby', lat: 47.6, lng: -122.33 },
  } as const;
  const maxRows = (fetchFake: ReturnType<typeof serve>) =>
    requestedUrls(fetchFake).map((url) => url.searchParams.get('maxRows'));

  it.each([500, 600, 1001])(
    'mode code: limit %i sends maxRows 500, returns cap 499, and names the clamp before the next offset',
    async (limit) => {
      const fetchFake = servePaged(550);
      const result = await run({ ...FIELDS.code, limit });
      expect(maxRows(fetchFake)).toEqual(['500']);
      const notice = `${CLAMP(limit)} More postal codes match; call again with offset 499.`;
      expect(page(result)).toMatchObject({
        cap: 499,
        shown: 499,
        truncated: true,
        nextOffset: 499,
        notice,
      });
      expect(page(result).postalCodes.map((row) => row.postalCode)).toEqual(codesFrom(0, 499));
      expect(allText(result).split('\n')).toContain('**cap:** 499');
      expect(quotedLines(allText(result))).toEqual([`> ${notice}`]);
    },
  );

  it('mode place_name: the next page of a clamped walk starts where the capped page ended', async () => {
    servePaged(1050);
    const first = page(await run({ ...FIELDS.place_name, limit: 600 }));
    expect(first.notice).toBe(`${CLAMP(600)} More postal codes match; call again with offset 499.`);
    const second = page(await run({ ...FIELDS.place_name, limit: 600, offset: first.nextOffset }));
    expect(second.postalCodes.map((row) => row.postalCode)).toEqual(codesFrom(499, 499));
    expect(second).toMatchObject({ cap: 499, truncated: true, nextOffset: 998 });
  });

  it.each([500, 600, 1001])(
    'mode nearby: limit %i names the clamp once and says the lookup does not page, never routing to a larger limit',
    async (limit) => {
      const fetchFake = servePaged(550);
      const result = await run({ ...FIELDS.nearby, limit });
      expect(maxRows(fetchFake)).toEqual(['500']);
      const notice = `${CLAMP(limit)} More postal codes lie within 10 km, but the nearby lookup does not page, so the rest cannot be reached in order of distance; a call from another point returns the nearest 499 to that point.`;
      expect(page(result)).toMatchObject({ cap: 499, shown: 499, truncated: true, notice });
      expect(page(result)).not.toHaveProperty('nextOffset');
      expect(page(result).notice).not.toContain('most one call returns');
      expect(page(result).notice).not.toContain('raise limit');
      expect(quotedLines(allText(result))).toEqual([`> ${notice}`]);
    },
  );

  it('names the clamp before the offset-5000 continuation and before the no-later-page fragment', async () => {
    servePaged(5600);
    const overlapping = page(await run({ ...FIELDS.place_name, limit: 600, offset: 4800 }));
    expect(overlapping).toMatchObject({ cap: 499, nextOffset: 5000 });
    expect(overlapping.notice).toBe(
      `${CLAMP(600)} More postal codes match; call again with offset 5000, the last offset GeoNames' free service accepts (its first 299 rows repeat this page).`,
    );
    const last = page(await run({ ...FIELDS.place_name, limit: 600, offset: 5000 }));
    expect(last).toMatchObject({ cap: 499, truncated: true });
    expect(last).not.toHaveProperty('nextOffset');
    expect(last.notice).toBe(
      `${CLAMP(600)} More postal codes match, but GeoNames' free service accepts no offset past 5,000, so no later page is reachable; narrow with countries or a more specific postalCode or placeName to reach the rest.`,
    );
  });

  it.each([
    [40, 'code'],
    [499, 'code'],
    [499, 'nearby'],
  ] as const)('says nothing of the clamp when all %i rows fit (mode %s)', async (total, mode) => {
    const fetchFake = servePaged(total);
    const result = await run({ ...FIELDS[mode], limit: 600 });
    expect(maxRows(fetchFake)).toEqual(['500']);
    expect(page(result)).toMatchObject({ cap: 499, shown: total, truncated: false });
    expect(page(result)).not.toHaveProperty('notice');
    expect(allText(result).split('\n')).toContain('**cap:** 499');
  });

  it('says nothing of the clamp on a zero-hit or past-the-end page', async () => {
    serve({ search: EMPTY, nearby: EMPTY });
    const none = page(await run({ mode: 'code', postalCode: '00000', limit: 600 }));
    expect(none).toMatchObject({ cap: 499, shown: 0, truncated: false });
    expect(none.notice).toBe(
      'No postal code matched; check the spelling, or try mode place_name with the town name.',
    );
    const nowhere = page(await run({ mode: 'nearby', lat: 30, lng: -40, limit: 600 }));
    expect(nowhere).toMatchObject({ cap: 499, shown: 0 });
    expect(nowhere.notice).toBe('No postal code within 10 km; raise radiusKm (max 30).');
    servePaged(59);
    const past = page(await run({ ...FIELDS.place_name, limit: 600, offset: 59 }));
    expect(past).toMatchObject({ cap: 499, shown: 0 });
    expect(past.notice).toBe(
      'No postal code at offset 59; GeoNames reports no total, so the matches end before this offset or there are none. Call again with a smaller offset.',
    );
  });
});

describe('postal codes outside the listed countries', () => {
  const london = (countries?: unknown) =>
    run({
      mode: 'place_name',
      placeName: 'London',
      ...(countries === undefined ? {} : { countries }),
    });
  /** Files row `index` under the country at that position, GB past the end. */
  const filedUnder =
    (...codes: string[]) =>
    (index: number) =>
      codes[index] ?? 'GB';

  it('relays every row as GeoNames returned it, territories included', async () => {
    serve({ search: POSTAL_LONDON_GB_BODY });
    const result = page(await london(['GB']));
    expect(
      result.postalCodes.map(({ postalCode, countryCode }) => [postalCode, countryCode]),
    ).toEqual([
      ['IM6', 'IM'],
      ['EC4Y 9BE', 'GB'],
      ['E6 2DW', 'GB'],
      ['E6 2DX', 'GB'],
    ]);
    expect(result).toMatchObject({ shown: 4, truncated: false });
  });

  it.each([['GB'], ['uk'], [['gbr']], [['826']]])(
    'names IM, outside countries %j, in the notice of both surfaces',
    async (countries) => {
      serve({ search: POSTAL_LONDON_GB_BODY });
      const result = await london(countries);
      expect(page(result).notice).toBe(OUTSIDE('IM'));
      expect(quotedLines(allText(result))).toEqual([`> ${OUTSIDE('IM')}`]);
    },
  );

  it('names IM in mode code too', async () => {
    serve({ search: POSTAL_LONDON_GB_BODY });
    const result = page(await run({ mode: 'code', postalCode: 'IM6', countries: 'GB' }));
    expect(result.notice).toBe(OUTSIDE('IM'));
  });

  it.each([[['GB', 'IM']], ['uk, IMN'], [['826', '833']]])(
    'adds nothing when countries %j lists every code on the page',
    async (countries) => {
      serve({ search: POSTAL_LONDON_GB_BODY });
      const result = page(await london(countries));
      expect(result.postalCodes).toHaveLength(4);
      expect(result).not.toHaveProperty('notice');
    },
  );

  it('adds nothing to a lookup without countries', async () => {
    serve({ search: POSTAL_LONDON_GB_BODY });
    const result = page(await london());
    expect(result.postalCodes).toHaveLength(4);
    expect(result).not.toHaveProperty('notice');
  });

  it('names each outside code once, in the order the page holds them', async () => {
    servePaged(5, filedUnder('IM', 'JE', 'GB', 'IM', 'GG'), 'London');
    const result = page(await london('GB'));
    expect(result.notice).toBe(OUTSIDE('IM, JE, and GG'));
  });

  it('reads the rows on the page, not the row past it', async () => {
    servePaged(4, filedUnder('GB', 'GB', 'GB', 'IM'), 'London');
    const result = page(
      await run({ mode: 'place_name', placeName: 'London', countries: 'GB', limit: 3 }),
    );
    expect(result).toMatchObject({ truncated: true, shown: 3 });
    expect(result.notice).toBe('More postal codes match; call again with offset 3.');
  });

  it('joins the continuation and itself in one notice, itself last', async () => {
    servePaged(4, filedUnder('IM'), 'London');
    const result = await run({
      mode: 'place_name',
      placeName: 'London',
      countries: 'GB',
      limit: 3,
    });
    const notice = `More postal codes match; call again with offset 3. ${OUTSIDE('IM')}`;
    expect(page(result)).toMatchObject({ truncated: true, notice });
    expect(quotedLines(allText(result))).toEqual([`> ${notice}`]);
  });

  it('joins the clamp, the continuation, and itself in one notice, itself last', async () => {
    servePaged(550, filedUnder('IM'), 'London');
    const result = await run({
      mode: 'place_name',
      placeName: 'London',
      countries: 'GB',
      limit: 600,
    });
    const notice = `${CLAMP(600)} More postal codes match; call again with offset 499. ${OUTSIDE('IM')}`;
    expect(page(result)).toMatchObject({ cap: 499, truncated: true, nextOffset: 499, notice });
    expect(quotedLines(allText(result))).toEqual([`> ${notice}`]);
  });

  it('joins the clamp and the offset-5000 continuation ahead of itself', async () => {
    servePaged(5600, (index) => (index === 4810 ? 'JE' : 'GB'));
    const result = page(
      await run({
        mode: 'place_name',
        placeName: 'London',
        countries: 'GB',
        limit: 600,
        offset: 4800,
      }),
    );
    expect(result.notice).toBe(
      `${CLAMP(600)} More postal codes match; call again with offset 5000, the last offset GeoNames' free service accepts (its first 299 rows repeat this page). ${OUTSIDE('JE')}`,
    );
  });

  it('joins the no-later-page fragment ahead of itself', async () => {
    servePaged(5200, (index) => (index === 5000 ? 'IM' : 'GB'));
    const result = page(
      await run({
        mode: 'place_name',
        placeName: 'London',
        countries: 'GB',
        limit: 100,
        offset: 5000,
      }),
    );
    expect(result).not.toHaveProperty('nextOffset');
    expect(result.notice).toBe(
      `More postal codes match, but GeoNames' free service accepts no offset past 5,000, so no later page is reachable; narrow with countries or a more specific postalCode or placeName to reach the rest. ${OUTSIDE('IM')}`,
    );
  });

  it('leaves a zero-hit or past-the-end notice alone', async () => {
    serve({ search: EMPTY });
    expect(page(await london('GB')).notice).toBe(
      `No postal code matched "London"; check the spelling of placeName. ${LOCAL_ZERO_HIT_ADVICE}`,
    );
    servePaged(3, () => 'IM');
    const past = page(
      await run({ mode: 'place_name', placeName: 'London', countries: 'GB', offset: 3 }),
    );
    expect(past.notice).toBe(
      'No postal code at offset 3; GeoNames reports no total, so the matches end before this offset or there are none. Call again with a smaller offset.',
    );
  });
});

describe('mode_fields_mismatch', () => {
  it.each([
    ['code without postalCode', { mode: 'code' }, 'postalCode'],
    ['code with only a placeName', { mode: 'code', placeName: 'Seattle' }, 'postalCode'],
    ['place_name without placeName', { mode: 'place_name' }, 'placeName'],
    ['place_name with only a postalCode', { mode: 'place_name', postalCode: '98101' }, 'placeName'],
    ['nearby without lat', { mode: 'nearby', lng: 1 }, 'lat'],
    ['nearby without lng', { mode: 'nearby', lat: 1 }, 'lng'],
    ['nearby without either', { mode: 'nearby' }, 'lat and lng'],
    ['nearby with an offset', { mode: 'nearby', lat: 47.6, lng: -122.3, offset: 3 }, 'offset'],
  ])(
    '%s: ValidationError naming the field, with the contract recovery',
    async (_label, input, message) => {
      const fetchFake = serve();
      const result = await run(input);
      const error = expectDeclaredError(findPostalCodesTool, result, 'mode_fields_mismatch');
      expect(error.message).toContain(message);
      expect(allText(result)).toContain('reason mode_fields_mismatch');
      expect(allText(result)).toContain('Recovery:');
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('fires before the account check, so a missing account does not hide it', async () => {
    serve({}, { server: false });
    const error = errorOf(await run({ mode: 'code' }));
    expect(error.data?.reason).toBe('mode_fields_mismatch');
  });

  it('names the offset rule in mode nearby, in the message and the declared when and recovery', async () => {
    serve();
    const error = errorOf(await run({ mode: 'nearby', lat: 47.6, lng: -122.3, offset: 3 }));
    expect(error.message).toBe(
      'mode nearby takes no offset: it always returns the nearest postal codes first. Call again without offset.',
    );
    const declared = findPostalCodesTool.errors?.find(
      ({ reason }) => reason === 'mode_fields_mismatch',
    );
    expect(declared?.when).toContain('offset above 0 in mode nearby');
    expect(declared?.recovery).toContain('without offset');
    expect(declared?.recovery).not.toContain('without countries');
  });

  it('is not raised for a mode whose own fields are present, whatever else is set', async () => {
    serve();
    expect(
      page(await run({ mode: 'code', postalCode: '98101', lat: 47.6, lng: -122.3 })).mode,
    ).toBe('code');
    expect(page(await run({ mode: 'nearby', lat: 47.6, lng: -122.3, placeName: 'x' })).mode).toBe(
      'nearby',
    );
  });
});

describe('alpha-3 and numeric country codes', () => {
  const countryParams = (fetchFake: ReturnType<typeof serve>) =>
    sent(fetchFake).filter(([name]) => name === 'country');

  const RECOVERY =
    'Find the country with geonames_get_countries (nameContains matches its name), then call again with its alpha-2, alpha-3, or numeric code.';

  it('mode code with IRL sends IE, and a miss keeps the Ireland routing-key notice', async () => {
    const fetchFake = serve({ search: EMPTY });
    const result = await run({ mode: 'code', postalCode: 'D02 X285', countries: ['IRL'] });
    expect(countryParams(fetchFake)).toEqual([['country', 'IE']]);
    const zeroHit = page(result);
    expect(zeroHit).toMatchObject({ postalCodes: [], shown: 0 });
    expectInOrder(zeroHit.notice, ['Eircode routing key', 'retry with that prefix']);
    expect(zeroHit.notice).not.toContain('no postal data');
    expect(allText(result)).toContain('Eircode routing key');
  });

  it.each([
    ['deu, 250', ['DE', 'FR']],
    [
      ['372', 'nld'],
      ['IE', 'NL'],
    ],
    ['uk, GBR, 826', ['GB', 'GB', 'GB']],
  ])('mode place_name sends %j as alpha-2', async (countries, expected) => {
    const fetchFake = serve();
    await run({ mode: 'place_name', placeName: 'Springfield', countries });
    expect(countryParams(fetchFake)).toEqual(expected.map((code) => ['country', code]));
  });

  it.each([
    ['ZZZ', ['ZZZ'], 'No country has the code ZZZ.'],
    ['aaa', ['AAA'], 'No country has the code AAA.'],
    ['999', ['999'], 'No country has the code 999.'],
    [['US', 'ZZZ', 'irl', '000'], ['ZZZ', '000'], 'No country has the codes ZZZ, 000.'],
    [['US', 'EL'], ['EL'], 'No country has the code EL.'],
  ])('fails %j as unknown_country_code before any request', async (countries, unknown, opening) => {
    const fetchFake = serve();
    const result = await run({ mode: 'code', postalCode: '98101', countries });
    const error = expectDeclaredError(findPostalCodesTool, result, 'unknown_country_code');
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({ countries: unknown });
    expect(error.message).toBe(
      `${opening} countries takes ISO 3166-1 codes: alpha-2 (US, GB, DE), alpha-3 (USA), or three-digit numeric (840).`,
    );
    expect(allText(result)).toContain(`Error: ${error.message}`);
    expect(allText(result)).toContain(`Recovery: ${RECOVERY}`);
    expect(allText(result)).toContain('reason unknown_country_code');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it.each(['EL', 'XX', 'EU', 'FX', 'TP', 'ZR', 'SU'])(
    'fails the alpha-2 code %s beside a known one, in any case, before any request',
    async (code) => {
      const fetchFake = serve();
      for (const written of [code, code.toLowerCase()]) {
        const error = errorOf(
          await run({ mode: 'place_name', placeName: 'Athens', countries: ['US', written] }),
        );
        expect(error.data).toMatchObject({ reason: 'unknown_country_code', countries: [code] });
      }
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('sends the retired AN, CS, and YU upstream, and a miss lands on the no-postal-data notice', async () => {
    const fetchFake = serve({ search: EMPTY });
    const result = page(
      await run({ mode: 'place_name', placeName: 'Prague', countries: 'gb, cs, Yu, an' }),
    );
    expect(countryParams(fetchFake)).toEqual([
      ['country', 'GB'],
      ['country', 'CS'],
      ['country', 'YU'],
      ['country', 'AN'],
    ]);
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON', 'postalCodeCountryInfoJSON']);
    expect(result.notice).toBe(
      'GeoNames has no postal data for CS, YU, AN; see geonames_list_reference topic postal_countries.',
    );
  });

  it('still sends UK as GB, and gr, GRC, and 300 as GR', async () => {
    const fetchFake = serve();
    await run({ mode: 'place_name', placeName: 'Athens', countries: 'UK, uk, gr, GRC, 300' });
    expect(countryParams(fetchFake)).toEqual([
      ['country', 'GB'],
      ['country', 'GB'],
      ['country', 'GR'],
      ['country', 'GR'],
      ['country', 'GR'],
    ]);
  });

  it('declares the recovery that points to geonames_get_countries', () => {
    expect(declaredError(findPostalCodesTool, 'unknown_country_code').recovery).toBe(RECOVERY);
  });

  it('checks country codes after the mode fields', async () => {
    const fetchFake = serve();
    const reasonFor = async (input: Record<string, unknown>) =>
      errorOf(await run({ countries: 'ZZZ', ...input })).data?.reason;
    expect(await reasonFor({ mode: 'code' })).toBe('mode_fields_mismatch');
    expect(await reasonFor({ mode: 'place_name' })).toBe('mode_fields_mismatch');
    expect(await reasonFor({ mode: 'nearby' })).toBe('mode_fields_mismatch');
    expect(await reasonFor({ mode: 'nearby', lat: 47.6, lng: -122.3, offset: 3 })).toBe(
      'mode_fields_mismatch',
    );
    expect(await reasonFor({ mode: 'nearby', lat: 47.6, lng: -122.3 })).toBe(
      'unknown_country_code',
    );
    expect(await reasonFor({ mode: 'place_name', placeName: 'Dublin' })).toBe(
      'unknown_country_code',
    );
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('checks country codes before it resolves an account', async () => {
    serve({}, { server: false });
    expect(
      errorOf(await run({ mode: 'code', postalCode: '98101', countries: 'ZZZ' })).data?.reason,
    ).toBe('unknown_country_code');
    expect(
      errorOf(await run({ mode: 'code', postalCode: '98101', countries: 'EL' })).data?.reason,
    ).toBe('unknown_country_code');
    expect(
      errorOf(await run({ mode: 'code', postalCode: '98101', countries: 'IRL' })).data?.reason,
    ).toBe('username_required');
  });

  it('advertises alpha-2, alpha-3, and numeric items in tools/list, and says so', () => {
    const { countries } =
      z.toJSONSchema(findPostalCodesTool.input, { io: 'input', target: 'draft-2020-12' })
        .properties ?? {};
    expect(countries).toMatchObject({ items: { pattern: '^([A-Z]{2,3}|\\d{3})$' } });
    expectInOrder((countries as { description?: string }).description, [
      'alpha-2',
      'alpha-3',
      'numeric',
      'Accepted in all modes',
      'polygon-resolved postal area',
    ]);
  });

  it('says a listed country also returns its territories, never that only listed countries come back', () => {
    const { description } = findPostalCodesTool.input.shape.countries;
    expect(description).toContain(
      "A listed country also returns the territories GeoNames files under it (GB also returns IM, JE, and GG), each postal code's countryCode naming its own country.",
    );
    expect(description).not.toMatch(/\bonly postal codes\b|\bkeep only\b/i);
  });
});

describe('enrichment on the production output path', () => {
  it('writes the neutral fields on a zero-result page', async () => {
    serve({ search: EMPTY });
    const result = await run({ mode: 'code', postalCode: '00000', limit: 25 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      mode: 'code',
      postalCodes: [],
      truncated: false,
      shown: 0,
      cap: 25,
      notice: expect.stringContaining('No postal code matched'),
    });
  });

  it('writes the neutral fields on a zero-result nearby page', async () => {
    serve({ nearby: EMPTY });
    const result = await run({ mode: 'nearby', lat: 30, lng: -40, limit: 3 });
    expect(result.structuredContent).toMatchObject({
      postalCodes: [],
      truncated: false,
      shown: 0,
      cap: 3,
      notice: expect.stringContaining('No postal code within 10 km'),
    });
  });

  it('writes the fields on an under-cap page', async () => {
    serve();
    const result = await run({ mode: 'code', postalCode: '98101' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ truncated: false, shown: 2, cap: 10 });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(allText(result)).toContain('**shown:** 2');
  });

  it('writes the fields on an under-cap nearby page', async () => {
    serve();
    const result = await run({ mode: 'nearby', lat: 47.6205, lng: -122.3493, limit: 50 });
    expect(result.structuredContent).toMatchObject({ truncated: false, shown: 2, cap: 50 });
  });

  it('writes the fields on a truncated page, in structuredContent and the content[] trailer', async () => {
    servePaged(5);
    const result = await run({ mode: 'code', postalCode: '98101', limit: 4 });
    const notice = 'More postal codes match; call again with offset 4.';
    expect(result.structuredContent).toMatchObject({ truncated: true, shown: 4, cap: 4, notice });
    const lines = allText(result).split('\n');
    expect(lines).toContain('**truncated:** true');
    expect(lines).toContain(`> ${notice}`);
  });

  it('writes the neutral fields on an exactly full page', async () => {
    servePaged(4);
    const result = await run({ mode: 'code', postalCode: '98101', limit: 4 });
    expect(result.structuredContent).toMatchObject({ truncated: false, shown: 4, cap: 4 });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(allText(result).split('\n')).toContain('**truncated:** false');
  });

  it('writes the neutral fields on an empty page past the last match', async () => {
    servePaged(3);
    const result = await run({ mode: 'code', postalCode: '98101', offset: 3 });
    expect(result.structuredContent).toMatchObject({
      postalCodes: [],
      truncated: false,
      shown: 0,
      cap: 10,
      notice: expect.stringMatching(/^No postal code at offset 3;/),
    });
  });
});

describe('format()', () => {
  it('renders every row with the same code, place, and figures as structuredContent', async () => {
    serve();
    const result = await run({ mode: 'code', postalCode: '98101' });
    const data = page(result);
    const rendered = textOf(result);
    expect(rendered).toMatch(/^## GeoNames postal codes \(mode code\)/);
    expect(rendered).toContain(
      '| Postal code | Place | Country | First-level division | Second-level division | Third-level division | Lat, Lng |',
    );
    expect(rendered).not.toContain('Distance (km)');
    expect(tableRows(rendered)).toHaveLength(data.postalCodes.length + 2);
    for (const row of data.postalCodes) {
      expect(rendered).toContain(`| ${row.postalCode} | ${row.placeName} | ${row.countryCode} |`);
      expect(rendered).toContain(`${row.lat}, ${row.lng}`);
    }
    expect(rendered).toContain(
      '| 98101 | Seattle | US | Washington (code WA) ISO WA | King (code 033) | Not available | 47.6103, -122.3341 |',
    );
    expect(rendered).toContain(
      '| 75001 | Paris 01 | FR | Not available | Not available | Not available | 48.8625, 2.3364 |',
    );
  });

  it('adds a distance column in mode nearby and the distance-0 query-point note', async () => {
    serve();
    const result = await run({ mode: 'nearby', lat: 47.6205, lng: -122.3493 });
    const data = page(result);
    const rendered = textOf(result);
    expect(rendered).toContain('(mode nearby)');
    expect(rendered).toContain('Lat, Lng | Distance (km) |');
    for (const row of data.postalCodes) {
      expect(rendered).toContain(`| ${row.distanceInKm} |`);
    }
    expect(rendered).toContain(
      "The first row's coordinates match the query point (distance 0 — GeoNames resolves the containing postal area from polygons where available, such as US, CA, MX, and PR); any later rows are postal-code centroids.",
    );
  });

  it('leaves the query-point note off non-zero-distance nearby results and off the other modes', async () => {
    serve({
      nearby: {
        postalCodes: [
          { postalCode: '75001', placeName: 'Paris 01', countryCode: 'FR', distance: '0.4' },
        ],
      },
    });
    expect(textOf(await run({ mode: 'nearby', lat: 48.86, lng: 2.34 }))).not.toContain(
      'query point',
    );
    expect(textOf(await run({ mode: 'code', postalCode: '98101' }))).not.toContain('query point');
  });

  it('shows Not available for a nearby row that has no distance', async () => {
    serve({
      nearby: {
        postalCodes: [
          { postalCode: '98101', placeName: 'Seattle', countryCode: 'US', distance: '0' },
          { postalCode: '98104', placeName: 'Seattle', countryCode: 'US' },
        ],
      },
    });
    const rendered = textOf(await run({ mode: 'nearby', lat: 47.6, lng: -122.3 }));
    const rows = tableRows(rendered);
    expect(rows[2]).toMatch(/\| 0 \|$/);
    expect(rows[3]).toMatch(/\| Not available \| Not available \|$/);
  });

  it('says so when the page holds no postal code, without claiming nothing matched', async () => {
    serve({ search: EMPTY });
    const result = await run({ mode: 'place_name', placeName: 'Nowhere' });
    expect(textOf(result)).toBe(
      '## GeoNames postal codes (mode place_name)\n\nNo postal codes on this page.',
    );
    expect(tableRows(textOf(result))).toEqual([]);
    expect(quotedLines(allText(result))).toEqual([`> ${page(result).notice}`]);
  });

  it('closes with the next page line when nextOffset is set, matching structuredContent', async () => {
    servePaged(30);
    const result = await run({ mode: 'place_name', placeName: 'Seattle', offset: 10 });
    expect(page(result).nextOffset).toBe(20);
    expect(textOf(result)).toMatch(/\| 98120 \| Seattle \| US \|[^\n]*\n\nNext page: offset 20\.$/);
  });

  it.each([
    ['the last page', { mode: 'place_name', placeName: 'Seattle', offset: 20 }],
    ['mode nearby', { mode: 'nearby', lat: 47.6, lng: -122.33 }],
  ])('has no next page line on %s', async (_label, input) => {
    servePaged(30);
    const result = await run(input);
    expect(page(result)).not.toHaveProperty('nextOffset');
    expect(textOf(result)).not.toContain('Next page');
  });

  it('keeps hostile upstream text inside its table cell, one line per row', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const hostile = `Evil\r\n| fake | row |\n## Heading [x](http://e.test) <img src=x>${bidi}`;
    serve({
      search: {
        postalCodes: [
          {
            postalCode: 'A\nB',
            placeName: hostile,
            countryCode: 'US',
            adminName1: 'Wash\r\ninton',
            adminCode1: 'W|A',
            adminName2: 'K\ning',
            adminName3: '<b>x</b>',
            'ISO3166-2': 'W\nA',
          },
          { postalCode: '98104', placeName: 'Fine', countryCode: 'US' },
        ],
      },
    });
    const result = await run({ mode: 'code', postalCode: '98101' });
    const rendered = textOf(result);
    expect(page(result).postalCodes[0]?.placeName).toBe(hostile);
    expect(tableRows(rendered)).toHaveLength(4);
    expect(headingLines(rendered)).toEqual(['## GeoNames postal codes (mode code)']);
    expect(rendered).toContain('\\[x\\](http://e.test)');
    expect(rendered).toContain('&lt;img src=x&gt;');
    expect(rendered).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(rendered).not.toContain('<img');
    expect(rendered).not.toContain(bidi);
    expect(rendered).not.toContain('\r');
    const row = tableRows(rendered)[2] ?? '';
    expect(row.replace(/\\\|/g, '')).toMatch(/^\|( [^|]*\|){7}$/);
  });
});

describe('declared error contracts', () => {
  const failing = (value: number, message: string, http = 200) =>
    installService({
      postalCodeSearchJSON: () => jsonResponse(statusEnvelope(value, message), http),
      findNearbyPostalCodesJSON: () => jsonResponse(statusEnvelope(value, message), http),
    });

  it('username_required: no caller account and no server account, before any request', async () => {
    const fetchFake = installService({ postalCodeSearchJSON: searchRoute() }, { server: false });
    const result = await run({ mode: 'code', postalCode: '98101' });
    const error = expectDeclaredError(findPostalCodesTool, result, 'username_required');
    expect(allText(result)).toContain('reason username_required');
    expect(error.message).toBeTruthy();
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('caller_account_rejected: carries the declared recovery and names no username', async () => {
    failing(10, `user ${CALLER_USERNAME} does not exist.`, 401);
    const result = await run({
      mode: 'code',
      postalCode: '98101',
      geonamesUsername: CALLER_USERNAME,
    });
    expectDeclaredError(findPostalCodesTool, result, 'caller_account_rejected');
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });

  it('caller_account_rejected: the alias reaches the same contract, and a deployment with no server account is not told to omit the username', async () => {
    installService(
      { postalCodeSearchJSON: () => jsonResponse(statusEnvelope(10, 'invalid user'), 401) },
      { server: false },
    );
    const error = errorOf(
      await run({ mode: 'code', postalCode: '98101', username: CALLER_USERNAME }),
    );
    expect(error.code).toBe(declaredError(findPostalCodesTool, 'caller_account_rejected').code);
    expect(error.data?.reason).toBe('caller_account_rejected');
    const recovery = error.data?.recovery as { hint: string } | undefined;
    expect(recovery?.hint).not.toBe(
      declaredError(findPostalCodesTool, 'caller_account_rejected').recovery,
    );
    expect(recovery?.hint).not.toMatch(/omit|without geonamesUsername/i);
  });

  it('server_account_rejected: carries the declared code and recovery and names no username', async () => {
    failing(10, `user ${SERVER_USERNAME} does not exist.`, 401);
    const result = await run({ mode: 'code', postalCode: '98101' });
    expectDeclaredError(findPostalCodesTool, result, 'server_account_rejected');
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
      const result = await run({ mode: 'code', postalCode: '98101' });
      const error = expectDeclaredError(findPostalCodesTool, result, 'quota_exhausted');
      expect(error.data).toMatchObject({ window, account: 'server' });
      expect(allText(result)).toContain('reason quota_exhausted');
      expect(wire(result)).not.toContain(SERVER_USERNAME);
    },
  );

  it('quota_exhausted: a caller account is attributed to the caller', async () => {
    failing(19, quotaMessage('hour', CALLER_USERNAME));
    const result = await run({
      mode: 'code',
      postalCode: '98101',
      geonamesUsername: CALLER_USERNAME,
    });
    expect(errorOf(result).data).toMatchObject({ window: 'hour', account: 'caller' });
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });

  it('quota_exhausted: a pacer shed is restated with window local and its retryAfter', async () => {
    installService(
      { postalCodeSearchJSON: searchRoute() },
      { createPacer: sheddingCreatePacer(42) },
    );
    const result = await run({ mode: 'code', postalCode: '98101' });
    const error = expectDeclaredError(findPostalCodesTool, result, 'quota_exhausted');
    expect(error.data).toMatchObject({ window: 'local', account: 'server', retryAfter: 42 });
    expect(error.message).toContain('42');
  });

  it('upstream_rejected_parameter: forwards GeoNames text without the account name', async () => {
    failing(14, `invalid value for ${CALLER_USERNAME}`);
    const result = await run({
      mode: 'code',
      postalCode: '98101',
      geonamesUsername: CALLER_USERNAME,
    });
    const error = expectDeclaredError(findPostalCodesTool, result, 'upstream_rejected_parameter');
    expect(error.message).toMatch(/^GeoNames rejected a parameter: invalid value for \S+$/);
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });

  it('forwards GeoNames text in a rejection message on one line, with no markdown escapes', async () => {
    failing(14, 'bad\r\n## Heading [x](http://e.test) <b>');
    const error = errorOf(await run({ mode: 'code', postalCode: '98101' }));
    expect(error.message).toBe(
      'GeoNames rejected a parameter: bad  ## Heading [x](http://e.test) <b>',
    );
  });

  it('an unknown postal code is a result, not a status-17 error', async () => {
    installService({
      postalCodeSearchJSON: () => jsonResponse(statusEnvelope(17, 'postal code not found')),
    });
    const result = page(await run({ mode: 'code', postalCode: '00000' }));
    expect(result).toMatchObject({ postalCodes: [], shown: 0, truncated: false });
    expect(result.notice).toMatch(/^No postal code matched/);
  });

  describe('a failed coverage lookup on a zero-hit page', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** The process logger's debug records about the coverage lookup. */
    const coverageLogs = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.filter(([message]) => String(message).includes('coverage'));

    it('degrades to the generic notice and logs at debug, naming no account', async () => {
      const debug = vi.spyOn(logger, 'debug');
      installService({
        postalCodeSearchJSON: searchRoute(EMPTY),
        postalCodeCountryInfoJSON: () =>
          jsonResponse(statusEnvelope(19, quotaMessage('hour', CALLER_USERNAME))),
      });
      const result = await run({
        mode: 'code',
        postalCode: '12345',
        countries: 'AF',
        geonamesUsername: CALLER_USERNAME,
      });
      const success = page(result);
      expect(success).toMatchObject({ postalCodes: [], shown: 0, truncated: false });
      expectInOrder(success.notice, ['No postal code matched', 'spelling', 'mode place_name']);
      expect(success.notice).not.toContain('postal data');
      expect(wire(result)).not.toContain(CALLER_USERNAME);
      const records = coverageLogs(debug);
      expect(records).toHaveLength(1);
      expect(JSON.stringify(records)).toContain('quota_exhausted');
      expect(JSON.stringify(records)).not.toContain(CALLER_USERNAME);
    });

    it('keeps the fragments that do not need the coverage list', async () => {
      installService({
        postalCodeSearchJSON: searchRoute(EMPTY),
        postalCodeCountryInfoJSON: () => jsonResponse(statusEnvelope(10, 'user does not exist.')),
      });
      const result = page(
        await run({
          mode: 'code',
          postalCode: '98101-1234',
          countries: 'IE,AF',
          geonamesUsername: CALLER_USERNAME,
        }),
      );
      expectInOrder(result.notice, ['5-digit US ZIP', 'Eircode routing key']);
      expect(result.notice).not.toContain('postal data');
      expect(result.notice).not.toContain('check the spelling');
    });

    it('still cancels a call whose signal fired during the lookup', async () => {
      const debug = vi.spyOn(logger, 'debug');
      const controller = new AbortController();
      installService({
        postalCodeSearchJSON: searchRoute(EMPTY),
        postalCodeCountryInfoJSON: () => {
          controller.abort();
          return jsonResponse(statusEnvelope(19, quotaMessage('hour', SERVER_USERNAME)));
        },
      });
      const result = await runToolContract(
        findPostalCodesTool,
        { mode: 'code', postalCode: '12345', countries: 'AF' } as Input,
        { context: { signal: controller.signal } },
      );
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(coverageLogs(debug)).toHaveLength(0);
    });
  });
});

describe('upstream failure classes', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  /** Runs the tool and lets retry backoff elapse. */
  async function settled(input: unknown) {
    const pending = run(input);
    await vi.advanceTimersByTimeAsync(10_000);
    return pending;
  }

  const lookup = { mode: 'code', postalCode: '98101' } as const;

  it.each([
    [500, JsonRpcErrorCode.ServiceUnavailable],
    [503, JsonRpcErrorCode.ServiceUnavailable],
    [403, JsonRpcErrorCode.Forbidden],
  ])(
    'maps an HTTP %i with no GeoNames envelope to a baseline code and an upstream_http_error reason',
    async (status, code) => {
      installService({
        postalCodeSearchJSON: () => textResponse(`<html>for ${SERVER_USERNAME}</html>`, status),
      });
      const result = await settled(lookup);
      const error = errorOf(result);
      expect(error.code).toBe(code);
      expect(error.data).toMatchObject({ reason: 'upstream_http_error', httpStatus: status });
      expect(wire(result)).not.toContain(SERVER_USERNAME);
    },
  );

  it('maps a non-JSON 200 to upstream_unreadable with a retry hint, in either endpoint family', async () => {
    installService({
      postalCodeSearchJSON: () => textResponse('<html>busy</html>'),
      findNearbyPostalCodesJSON: () => textResponse('<html>busy</html>'),
    });
    for (const input of [lookup, { mode: 'nearby', lat: 47.6, lng: -122.3 }]) {
      const error = errorOf(await settled(input));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({
        reason: 'upstream_unreadable',
        recovery: { hint: 'GeoNames returned an unreadable response; retry shortly.' },
      });
    }
  });

  it('maps a body without the postalCodes key to upstream_unreadable', async () => {
    installService({ postalCodeSearchJSON: () => jsonResponse({ geonames: [] }) });
    expect(errorOf(await settled(lookup)).data?.reason).toBe('upstream_unreadable');
  });

  it('maps a truncated stream to upstream_unreadable', async () => {
    installService({
      postalCodeSearchJSON: () => brokenStreamResponse(['{"postalCodes":[{"postalCo']),
    });
    expect(errorOf(await settled(lookup)).data?.reason).toBe('upstream_unreadable');
  });

  it('maps a misshapen row to a non-retried upstream_unexpected_shape', async () => {
    const fetchFake = installService({
      postalCodeSearchJSON: () => jsonResponse({ postalCodes: [{ postalCode: '98101' }] }),
    });
    const error = errorOf(await settled(lookup));
    expect(error.data).toMatchObject({ reason: 'upstream_unexpected_shape', retryable: false });
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it('maps GeoNames status 13 to a retried Timeout', async () => {
    const fetchFake = installService({
      postalCodeSearchJSON: () => jsonResponse(statusEnvelope(13, 'database timeout')),
    });
    const error = errorOf(await settled(lookup));
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data?.reason).toBe('upstream_timeout');
    expect(fetchFake).toHaveBeenCalledTimes(3);
  });

  it('maps a rejected request to upstream_unreachable', async () => {
    initGeoNamesService({
      baseUrl: BASE_URL,
      createPacer: inertCreatePacer,
      serverUsername: SERVER_USERNAME,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    expect(errorOf(await settled(lookup)).data?.reason).toBe('upstream_unreachable');
  });

  it('recovers when a retry returns a good body', async () => {
    const answers = [textResponse('busy', 503), jsonResponse(POSTAL_SEARCH_BODY)];
    installService({ postalCodeSearchJSON: () => answers.shift() as Response });
    expect(page(await settled(lookup)).shown).toBe(2);
  });

  it('reports a cancelled call as RequestCancelled', async () => {
    const controller = new AbortController();
    controller.abort(new Error('client went away'));
    installService({
      postalCodeSearchJSON: (_url, init) =>
        init?.signal?.aborted
          ? Promise.reject(init.signal.reason)
          : Promise.resolve(jsonResponse(POSTAL_SEARCH_BODY)),
    });
    const result = await runToolContract(findPostalCodesTool, lookup, {
      context: { signal: controller.signal },
    });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });
});

describe('characterization: literal placeName preservation', () => {
  it.each([
    ['exclamation mark', 'Westward Ho!', 'GB'],
    ['slash', 'Biel/Bienne', 'CH'],
    ['ampersand', 'Trinidad & Tobago', 'TT'],
    ['semicolon', 'Paris; France', 'FR'],
    ['Lithuanian quotes', '„Širvintų“', 'LT'],
  ])(
    'sends placeName with %s (%j) verbatim in 1 upstream request with no rewritten notice when upstream matches',
    async (_label, placeName, country) => {
      const fetchFake = serve({
        search: {
          postalCodes: [
            { postalCode: '19001', placeName, countryCode: country, lat: 55.0, lng: 25.0 },
          ],
        },
      });
      const result = page(await run({ mode: 'place_name', placeName, countries: [country] }));
      expect(fetchFake).toHaveBeenCalledTimes(1);
      expect(requestedUrls(fetchFake)[0]?.searchParams.get('placename')).toBe(placeName);
      expect(result.shown).toBe(1);
      expect(result.notice).toBeUndefined();
    },
  );
});

describe('postalCode typographic dash normalization', () => {
  it.each([
    ['hyphen U+2010', '98101\u20101234'],
    ['non-breaking hyphen U+2011', '98101\u20111234'],
    ['figure dash U+2012', '98101\u20121234'],
    ['en dash U+2013', '98101\u20131234'],
    ['em dash U+2014', '98101\u20141234'],
    ['minus sign U+2212', '98101\u22121234'],
  ])(
    'normalizes %s (%j) to ASCII hyphen and triggers ZIP+4 guidance on zero hits',
    async (_label, postalCode) => {
      const fetchFake = serve({ search: EMPTY });
      const result = page(await run({ mode: 'code', postalCode, countries: ['US'] }));
      expect(sent(fetchFake)).toContainEqual(['postalcode', '98101-1234']);
      expect(result.notice).toContain('GeoNames stores 5-digit US ZIP codes');
    },
  );

  it('still rejects a leading typographic dash', async () => {
    const fetchFake = serve();
    expect(errorOf(await run({ mode: 'code', postalCode: '–98101' })).code).toBe(
      JsonRpcErrorCode.InvalidParams,
    );
    expect(fetchFake).not.toHaveBeenCalled();
  });
});

describe('placeName normalization and zero-hit fallback (#42)', () => {
  it.each([
    ['en dash U+2013', 'Saint–Étienne', 'Saint-Étienne'],
    ['right curly apostrophe', 'Coeur d’Alene', "Coeur d'Alene"],
    ['left curly apostrophe', 'Pu‘u', "Pu'u"],
    ['reversed single quote U+201B', '‛Ayn', "'Ayn"],
    ['Hawaiian okina U+02BB', 'Hawaiʻi', "Hawai'i"],
    ['acute accent U+00B4', 'L´Aquila', "L'Aquila"],
    ['non-breaking hyphen U+2011', 'Stratford‑upon‑Avon', 'Stratford-upon-Avon'],
    ['em dash U+2014', 'A—B', 'A-B'],
    ['minus sign U+2212', 'A−B', 'A-B'],
  ])(
    'Stage 1 normalizes %s in 1 upstream request and reports the spelling used in notice',
    async (_label, placeName, expected) => {
      const fetchFake = serve({
        search: {
          postalCodes: [
            { postalCode: '42000', placeName: expected, countryCode: 'FR', lat: 45.43, lng: 4.39 },
          ],
        },
      });
      const result = await run({ mode: 'place_name', placeName, countries: ['FR'] });
      expect(fetchFake).toHaveBeenCalledTimes(1);
      expect(requestedUrls(fetchFake)[0]?.searchParams.get('placename')).toBe(expected);
      expect(page(result).notice).toBe(`Searched placeName as "${expected}".`);
      expect(quotedLines(allText(result))).toEqual([`> Searched placeName as "${expected}".`]);
    },
  );

  it('normalizes placeName in mode code too and reports it in notice', async () => {
    const fetchFake = serve({
      search: {
        postalCodes: [
          {
            postalCode: '42000',
            placeName: 'Saint-Étienne',
            countryCode: 'FR',
            lat: 45.43,
            lng: 4.39,
          },
        ],
      },
    });
    const result = await run({
      mode: 'code',
      postalCode: '42000',
      placeName: 'Saint–Étienne',
      countries: ['FR'],
    });
    expect(fetchFake).toHaveBeenCalledTimes(1);
    expect(requestedUrls(fetchFake)[0]?.searchParams.get('placename')).toBe('Saint-Étienne');
    expect(page(result).notice).toBe('Searched placeName as "Saint-Étienne".');
  });

  it('does not emit a rewritten placeName notice in mode nearby where placeName is unused', async () => {
    serve();
    const result = page(
      await run({ mode: 'nearby', lat: 45.43, lng: 4.39, placeName: 'Saint–Étienne' }),
    );
    expect(result.notice).toBeUndefined();
  });

  it.each([
    ['curly double quotes', '“New York”', '"New York"'],
    ['German/Lithuanian quotes', '„New York“', '"New York"'],
    ['modifier apostrophe U+02BC', 'Tʼóokmen', "T'óokmen"],
    ['backtick', 'Archbishop`s', "Archbishop's"],
  ])(
    'retries once at offset 0 for %s (%j → %j) and names the fallback spelling in notice',
    async (_label, placeName, expectedFallback) => {
      const matchedBody = {
        postalCodes: [
          {
            postalCode: '10001',
            placeName: expectedFallback,
            countryCode: 'US',
            lat: 40.71,
            lng: -74.0,
          },
          {
            postalCode: '10002',
            placeName: expectedFallback,
            countryCode: 'US',
            lat: 40.72,
            lng: -73.99,
          },
        ],
      };
      const fetchFake = installService({
        postalCodeSearchJSON: (url) =>
          jsonResponse(
            url.searchParams.get('placename') === expectedFallback ? matchedBody : EMPTY,
          ),
        postalCodeCountryInfoJSON: coverageRoute(),
      });
      const result = page(await run({ mode: 'place_name', placeName }));
      expect(fetchFake).toHaveBeenCalledTimes(2);
      expect(requestedUrls(fetchFake).map((url) => url.searchParams.get('placename'))).toEqual([
        placeName,
        expectedFallback,
      ]);
      expect(result.shown).toBe(2);
      expect(result.notice).toBe(`Searched placeName as "${expectedFallback}".`);
    },
  );

  it('runs the 0-hit fallback in mode code at offset 0 when placeName has fallback chars', async () => {
    const usRows = postalRowsBody(2);
    const fetchFake = installService({
      postalCodeSearchJSON: (url) =>
        jsonResponse(url.searchParams.get('placename') === '"New York"' ? usRows : EMPTY),
      postalCodeCountryInfoJSON: coverageRoute(),
    });
    const result = page(
      await run({ mode: 'code', postalCode: '10001', placeName: '“New York”', countries: ['US'] }),
    );
    expect(fetchFake).toHaveBeenCalledTimes(2);
    expect(result.shown).toBe(2);
    expect(result.notice).toBe('Searched placeName as ""New York"".');
  });

  it('at offset > 0 with differing fallback, probes offset 0 limit 1 first (cached 24 h) and queries fallback directly', async () => {
    const fetchFake = installService({
      postalCodeSearchJSON: (url) => {
        if (url.searchParams.get('placename') === '"New York"') {
          return pagedRows(35)(url);
        }
        return jsonResponse(EMPTY);
      },
      postalCodeCountryInfoJSON: coverageRoute(),
    });
    const page2 = page(
      await run({
        mode: 'place_name',
        placeName: '“New York”',
        countries: ['US'],
        limit: 10,
        offset: 10,
      }),
    );
    expect(fetchFake).toHaveBeenCalledTimes(2);
    expect(
      requestedUrls(fetchFake).map((url) => [
        url.searchParams.get('placename'),
        url.searchParams.get('maxRows'),
        url.searchParams.get('startRow'),
      ]),
    ).toEqual([
      ['“New York”', '1', '0'],
      ['"New York"', '11', '10'],
    ]);
    expect(page2.shown).toBe(10);
    expect(page2.nextOffset).toBe(20);
    expect(page2.notice).toBe(
      'Searched placeName as ""New York"". More postal codes match; call again with offset 20.',
    );

    const page3 = page(
      await run({
        mode: 'place_name',
        placeName: '“New York”',
        countries: ['US'],
        limit: 10,
        offset: 20,
      }),
    );
    expect(fetchFake).toHaveBeenCalledTimes(3);
    expect(requestedUrls(fetchFake)[2]?.searchParams.get('placename')).toBe('"New York"');
    expect(requestedUrls(fetchFake)[2]?.searchParams.get('startRow')).toBe('20');
    expect(page3.shown).toBe(10);
  });

  it('at offset > 0 in mode code, carries postalCode in the cached probe before falling back', async () => {
    const fetchFake = installService({
      postalCodeSearchJSON: (url) =>
        jsonResponse(
          url.searchParams.get('placename') === '"New York"' ? POSTAL_SEARCH_BODY : EMPTY,
        ),
      postalCodeCountryInfoJSON: coverageRoute(),
    });
    const result = page(
      await run({
        mode: 'code',
        postalCode: '10001',
        placeName: '“New York”',
        countries: ['US'],
        offset: 5,
      }),
    );
    expect(fetchFake).toHaveBeenCalledTimes(2);
    expect(sent(fetchFake, 0)).toEqual([
      ['postalcode', '10001'],
      ['placename', '“New York”'],
      ['country', 'US'],
      ['maxRows', '1'],
      ['startRow', '0'],
    ]);
    expect(sent(fetchFake, 1)).toEqual([
      ['postalcode', '10001'],
      ['placename', '"New York"'],
      ['country', 'US'],
      ['maxRows', '11'],
      ['startRow', '5'],
    ]);
    expect(result.shown).toBe(2);
  });

  it('at offset > 0 for a literal-stored name past the end, probe succeeds and never falls back', async () => {
    const fetchFake = installService({
      postalCodeSearchJSON: (url) => {
        if (url.searchParams.get('placename') === '„Širvintų“') {
          return pagedRows(1, () => 'LT')(url);
        }
        return jsonResponse(POSTAL_SEARCH_BODY);
      },
      postalCodeCountryInfoJSON: coverageRoute(),
    });
    const past1 = page(
      await run({ mode: 'place_name', placeName: '„Širvintų“', countries: ['LT'], offset: 10 }),
    );
    expect(fetchFake).toHaveBeenCalledTimes(2);
    expect(requestedUrls(fetchFake).map((url) => url.searchParams.get('placename'))).toEqual([
      '„Širvintų“',
      '„Širvintų“',
    ]);
    expect(past1.shown).toBe(0);
    expect(past1.notice).toBe(
      'No postal code at offset 10; GeoNames reports no total, so the matches end before this offset or there are none. Call again with a smaller offset.',
    );

    const past2 = page(
      await run({ mode: 'place_name', placeName: '„Širvintų“', countries: ['LT'], offset: 20 }),
    );
    expect(fetchFake).toHaveBeenCalledTimes(3);
    expect(past2.shown).toBe(0);
    expect(requestedUrls(fetchFake)[2]?.searchParams.get('placename')).toBe('„Širvintų“');
  });

  it('keeps the zero-hit notice when a rewritten placeName still matches nothing (both modes and fallback)', async () => {
    serve({ search: EMPTY });
    const stage1Zero = page(await run({ mode: 'place_name', placeName: 'Saint–Nowhere' }));
    expect(stage1Zero.notice).toBe(
      `Searched placeName as "Saint-Nowhere". No postal code matched "Saint-Nowhere"; check the spelling of placeName. ${LOCAL_ZERO_HIT_ADVICE}`,
    );

    const fetchFallbackZero = serve({ search: EMPTY });
    const fallbackZero = page(await run({ mode: 'place_name', placeName: '“Nowhere”' }));
    expect(fetchFallbackZero).toHaveBeenCalledTimes(2);
    expect(fallbackZero.notice).toBe(
      `Searched placeName as ""Nowhere"". No postal code matched ""Nowhere""; check the spelling of placeName. ${LOCAL_ZERO_HIT_ADVICE}`,
    );

    serve({ search: EMPTY });
    const codeZero = page(
      await run({ mode: 'code', postalCode: '00000', placeName: 'Saint–Nowhere' }),
    );
    expect(codeZero.notice).toBe(
      `Searched placeName as "Saint-Nowhere". No postal code matched; check the spelling, or try mode place_name with the town name. ${LOCAL_ZERO_HIT_ADVICE}`,
    );

    serve({ search: EMPTY });
    const uncoveredZero = page(
      await run({ mode: 'place_name', placeName: 'Saint–Nowhere', countries: ['AF'] }),
    );
    expect(uncoveredZero.notice).toBe(
      'Searched placeName as "Saint-Nowhere". GeoNames has no postal data for AF; see geonames_list_reference topic postal_countries.',
    );
  });

  it('joins rewritten placeName with clamp, continuation, and unlisted countries in order', async () => {
    servePaged(550, (index) => (index === 0 ? 'IM' : 'GB'), 'Saint-London');
    const result = await run({
      mode: 'place_name',
      placeName: 'Saint–London',
      countries: ['GB'],
      limit: 600,
    });
    const expected = `Searched placeName as "Saint-London". ${CLAMP(600)} More postal codes match; call again with offset 499. ${OUTSIDE('IM')}`;
    expect(page(result).notice).toBe(expected);
    expect(quotedLines(allText(result))).toEqual([`> ${expected}`]);
  });

  it('keeps markdown-hostile rewritten placeName raw in structuredContent and CommonMark-safe in content[]', async () => {
    const hostile = 'q–[x](http://e.test) <b>\r\n## Heading';
    const expectedNormalized = 'q-[x](http://e.test) <b>\r\n## Heading';
    serve({
      search: {
        postalCodes: [
          {
            postalCode: '98101',
            placeName: expectedNormalized,
            countryCode: 'US',
            lat: 47.6103,
            lng: -122.3341,
          },
        ],
      },
    });
    const result = await run({ mode: 'place_name', placeName: hostile });
    const rawNotice = `Searched placeName as "${expectedNormalized}".`;
    expect(page(result).notice).toBe(rawNotice);
    const quote = quotedLines(allText(result));
    expect(quote).toHaveLength(1);
    const parsed = readLine(quote[0] ?? '');
    expect(parsed.blocks[0]).toBe('blockquote_open');
    expect(parsed.live).toEqual([]);
    expect(parsed.links).toEqual([]);
    expect(parsed.text).toBe('Searched placeName as "q-[x](http://e.test) <b>  ## Heading".');
    expect(allText(result)).not.toContain('<b>');
  });

  it('documents the optional fallback retry and offset > 0 probe credit in the tool description', () => {
    expect(findPostalCodesTool.description).toMatch(/fallback retry/i);
    expect(findPostalCodesTool.description).toMatch(/offset > 0 probe/i);
  });
});

describe('characterization: nearby unfiltered baseline before #45', () => {
  it('unfiltered nearby with US distance-0 row 0 emits no notice and stays a single upstream call', async () => {
    const fetchFake = serve({ nearby: POSTAL_NEARBY_BODY });
    const result = await run({ mode: 'nearby', lat: 47.6103, lng: -122.3341, radiusKm: 10 });
    expect(endpoints(fetchFake)).toEqual(['findNearbyPostalCodesJSON']);
    expect(page(result)).toMatchObject({ mode: 'nearby', shown: 2, truncated: false });
    expect(page(result).notice).toBeUndefined();
    expect(textOf(result)).toContain('query point');
  });

  it('unfiltered nearby with zero rows emits radius guidance without calling coverage', async () => {
    const fetchFake = serve({ nearby: EMPTY });
    const below = page(await run({ mode: 'nearby', lat: 30, lng: -40, radiusKm: 10 }));
    expect(below.notice).toBe('No postal code within 10 km; raise radiusKm (max 30).');
    const widest = page(await run({ mode: 'nearby', lat: 30, lng: -40, radiusKm: 30 }));
    expect(widest.notice).toBe(
      'No postal code within 30 km, the widest radius; check that GeoNames holds postal data for this country with geonames_list_reference topic postal_countries.',
    );
    expect(endpoints(fetchFake)).toEqual([
      'findNearbyPostalCodesJSON',
      'findNearbyPostalCodesJSON',
    ]);
  });
});

describe('mode nearby with countries (#45) and polygon-resolved row 0', () => {
  const BASEL_CH_FR_BODY = {
    postalCodes: [
      {
        postalCode: '4001',
        placeName: 'Basel',
        countryCode: 'CH',
        adminCode1: 'BS',
        adminName1: 'Kanton Basel-Stadt',
        lat: 47.5568,
        lng: 7.5887,
        distance: '0.31139',
      },
      {
        postalCode: '68128',
        placeName: 'Saint-Louis',
        countryCode: 'FR',
        adminCode1: '44',
        adminName1: 'Grand Est',
        lat: 47.5921,
        lng: 7.5592,
        distance: '4.22905',
      },
    ],
  };

  const SAN_DIEGO_MX_5 = {
    postalCodes: [
      {
        postalCode: '92173',
        placeName: 'San Ysidro',
        countryCode: 'US',
        adminCode1: 'CA',
        adminName1: 'California',
        lat: 32.5556,
        lng: -117.047,
        distance: '0',
      },
      {
        postalCode: '22024',
        placeName: 'Hipódromo Agua Caliente',
        countryCode: 'MX',
        adminCode1: '02',
        adminName1: 'Baja California',
        lat: 32.5167,
        lng: -117.0167,
        distance: '5.17928',
      },
      {
        postalCode: '22025',
        placeName: 'Colinas de Chapultepec',
        countryCode: 'MX',
        adminCode1: '02',
        adminName1: 'Baja California',
        lat: 32.5167,
        lng: -117.0167,
        distance: '5.17928',
      },
      {
        postalCode: '22020',
        placeName: 'Chapultepec Este',
        countryCode: 'MX',
        adminCode1: '02',
        adminName1: 'Baja California',
        lat: 32.5167,
        lng: -117.0167,
        distance: '5.17928',
      },
      {
        postalCode: '22024',
        placeName: 'Lomas de Agua Caliente',
        countryCode: 'MX',
        adminCode1: '02',
        adminName1: 'Baja California',
        lat: 32.5167,
        lng: -117.0167,
        distance: '5.17928',
      },
    ],
  };

  const WINDSOR_US_BODY = {
    postalCodes: [
      {
        postalCode: 'N9A',
        placeName: 'Windsor (City Centre / NW Walkerville)',
        countryCode: 'CA',
        adminCode1: 'ON',
        adminName1: 'Ontario',
        lat: 42.3149,
        lng: -83.0364,
        distance: '0',
      },
      {
        postalCode: '48232',
        placeName: 'Detroit',
        countryCode: 'US',
        adminCode1: 'MI',
        adminName1: 'Michigan',
        lat: 42.331427,
        lng: -83.0457538,
        distance: '1.99203',
      },
    ],
  };

  const TIJUANA_US_BODY = {
    postalCodes: [
      {
        postalCode: '22056',
        placeName: 'México',
        countryCode: 'MX',
        adminCode1: '02',
        adminName1: 'Baja California',
        lat: 32.5149,
        lng: -117.0382,
        distance: '0',
      },
      {
        postalCode: '92173',
        placeName: 'San Ysidro',
        countryCode: 'US',
        adminCode1: 'CA',
        adminName1: 'California',
        lat: 32.562567,
        lng: -117.042976,
        distance: '5.31895',
      },
    ],
  };

  const SAN_JUAN_US_BODY = {
    postalCodes: [
      {
        postalCode: '00901',
        placeName: 'San Juan',
        countryCode: 'PR',
        adminCode1: '127',
        adminName1: 'San Juan',
        lat: 18.4655,
        lng: -66.1057,
        distance: '0',
      },
    ],
  };

  const SEATTLE_SOLE_ROW_BODY = {
    postalCodes: [
      {
        postalCode: '98164',
        placeName: 'Seattle',
        countryCode: 'US',
        adminCode1: 'WA',
        adminName1: 'Washington',
        lat: 47.6062,
        lng: -122.3321,
        distance: '0',
      },
    ],
  };

  const COVERAGE_WITH_AMERICAS = {
    geonames: [
      ...POSTAL_COUNTRIES_BODY.geonames,
      {
        countryCode: 'US',
        countryName: 'United States',
        numPostalCodes: 41483,
        minPostalCode: '00501',
        maxPostalCode: '99950',
      },
      {
        countryCode: 'MX',
        countryName: 'Mexico',
        numPostalCodes: 31729,
        minPostalCode: '01000',
        maxPostalCode: '99998',
      },
      {
        countryCode: 'CA',
        countryName: 'Canada',
        numPostalCodes: 902333,
        minPostalCode: 'A0A',
        maxPostalCode: 'Y1A 7A4',
      },
    ],
  };

  it('Basel CH/FR sends repeated country params, returns only CH/FR rows, and stays quiet on 1 upstream call', async () => {
    const fetchFake = serve({ nearby: BASEL_CH_FR_BODY });
    const result = await run({
      mode: 'nearby',
      lat: 47.5596,
      lng: 7.5886,
      radiusKm: 10,
      countries: ['CH', 'FR'],
    });
    expect(endpoints(fetchFake)).toEqual(['findNearbyPostalCodesJSON']);
    expect(sent(fetchFake)).toEqual([
      ['lat', '47.5596'],
      ['lng', '7.5886'],
      ['radius', '10'],
      ['maxRows', '11'],
      ['country', 'CH'],
      ['country', 'FR'],
    ]);
    const data = page(result);
    expect(data.postalCodes.map((r) => [r.countryCode, r.postalCode])).toEqual([
      ['CH', '4001'],
      ['FR', '68128'],
    ]);
    expect(data.notice).toBeUndefined();
    expect(textOf(result)).not.toContain('query point');
  });

  it('normalizes alpha-3, numeric, UK/FL, and comma strings identically in mode nearby, and reuses cache across orderings', async () => {
    const fetchFake = serve({ nearby: BASEL_CH_FR_BODY });
    await run({
      mode: 'nearby',
      lat: 47.5596,
      lng: 7.5886,
      radiusKm: 10,
      countries: ['CHE', '250'],
    });
    expect(sent(fetchFake)).toEqual([
      ['lat', '47.5596'],
      ['lng', '7.5886'],
      ['radius', '10'],
      ['maxRows', '11'],
      ['country', 'CH'],
      ['country', 'FR'],
    ]);
    // Reordered countries reuse the same cached response (0 extra requests)
    await run({
      mode: 'nearby',
      lat: 47.5596,
      lng: 7.5886,
      radiusKm: 10,
      countries: 'fr,ch',
    });
    expect(fetchFake).toHaveBeenCalledTimes(1);
    // Unfiltered call caches separately
    await run({ mode: 'nearby', lat: 47.5596, lng: 7.5886, radiusKm: 10 });
    expect(fetchFake).toHaveBeenCalledTimes(2);
  });

  it('rejects unknown country codes like EL in mode nearby before any upstream request or account check', async () => {
    const fetchFake = serve({}, { server: false });
    const result = await run({
      mode: 'nearby',
      lat: 47.5596,
      lng: 7.5886,
      countries: ['EL'],
    });
    expectDeclaredError(findPostalCodesTool, result, 'unknown_country_code');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('still rejects offset > 0 in mode nearby with countries as mode_fields_mismatch before unknown_country_code', async () => {
    const fetchFake = serve();
    const result = await run({
      mode: 'nearby',
      lat: 47.6,
      lng: -122.3,
      countries: ['EL'],
      offset: 5,
    });
    const error = expectDeclaredError(findPostalCodesTool, result, 'mode_fields_mismatch');
    expect(error.message).toContain('offset');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('generalizes lat/lng descriptions beyond US to polygon-resolved areas', () => {
    const row = findPostalCodesTool.output.shape.postalCodes.element.shape;
    expectInOrder(row.lat.description, ['distance-0 first row', 'polygons', 'US, CA, MX, and PR']);
    expect(row.lng.description).toContain('same caveat as lat');
  });

  it('San Diego MX with limit 4 keeps US row 0, detects truncation via maxRows=5, and emits query-point notice instead of unlisted-countries', async () => {
    const fetchFake = serve({ nearby: SAN_DIEGO_MX_5, coverage: COVERAGE_WITH_AMERICAS });
    const result = await run({
      mode: 'nearby',
      lat: 32.5556,
      lng: -117.047,
      radiusKm: 30,
      countries: ['MX'],
      limit: 4,
    });
    expect(endpoints(fetchFake)).toEqual(['findNearbyPostalCodesJSON']);
    expect(sent(fetchFake)).toEqual([
      ['lat', '32.5556'],
      ['lng', '-117.047'],
      ['radius', '30'],
      ['maxRows', '5'],
      ['country', 'MX'],
    ]);
    const data = page(result);
    expect(data).toMatchObject({ shown: 4, truncated: true, cap: 4 });
    expect(data.postalCodes.map((r) => [r.countryCode, r.postalCode])).toEqual([
      ['US', '92173'],
      ['MX', '22024'],
      ['MX', '22025'],
      ['MX', '22020'],
    ]);
    const expectedNotice =
      "More postal codes lie within 30 km; raise limit (max 499) to see them. Row 1 (US 92173) is the query point's postal area, not a match for countries.";
    expect(data.notice).toBe(expectedNotice);
    expect(data.notice).not.toContain('which countries does not list');
    expect(quotedLines(allText(result))).toEqual([`> ${expectedNotice}`]);
    expect(textOf(result)).toContain("The first row's coordinates match the query point");
  });

  it('San Diego MX with limit 1 does not falsely report zero MX matches when lookahead row 2 exists', async () => {
    const fetchFake = serve({
      nearby: { postalCodes: SAN_DIEGO_MX_5.postalCodes.slice(0, 2) },
      coverage: COVERAGE_WITH_AMERICAS,
    });
    const result = await run({
      mode: 'nearby',
      lat: 32.5556,
      lng: -117.047,
      radiusKm: 30,
      countries: ['MX'],
      limit: 1,
    });
    expect(endpoints(fetchFake)).toEqual(['findNearbyPostalCodesJSON']);
    const data = page(result);
    expect(data).toMatchObject({ shown: 1, truncated: true, cap: 1 });
    expect(data.notice).toBe(
      "More postal codes lie within 30 km; raise limit (max 499) to see them. Row 1 (US 92173) is the query point's postal area, not a match for countries.",
    );
    expect(data.notice).not.toContain('No postal code in MX');
  });

  it.each([
    [
      'Windsor (CA) with countries US',
      { lat: 42.3149, lng: -83.0364, countries: ['US'] },
      WINDSOR_US_BODY,
      "Row 1 (CA N9A) is the query point's postal area, not a match for countries.",
    ],
    [
      'Tijuana (MX) with countries US',
      { lat: 32.5149, lng: -117.0382, countries: ['US'] },
      TIJUANA_US_BODY,
      "Row 1 (MX 22056) is the query point's postal area, not a match for countries.",
    ],
  ])(
    '%s keeps polygon row 0 and emits the query-point notice on both surfaces without calling coverage',
    async (_label, coords, body, expectedNotice) => {
      const fetchFake = serve({ nearby: body, coverage: COVERAGE_WITH_AMERICAS });
      const result = await run({ mode: 'nearby', radiusKm: 10, ...coords });
      expect(endpoints(fetchFake)).toEqual(['findNearbyPostalCodesJSON']);
      const data = page(result);
      expect(data.shown).toBe(2);
      expect(data.notice).toBe(expectedNotice);
      expect(data.notice).not.toContain('which countries does not list');
      expect(quotedLines(allText(result))).toEqual([`> ${expectedNotice}`]);
      expect(textOf(result)).toContain("The first row's coordinates match the query point");
    },
  );

  it('San Juan (PR) with countries US keeps sole PR row 0, emits query-point and no-match-for-US notices', async () => {
    const fetchFake = serve({ nearby: SAN_JUAN_US_BODY, coverage: COVERAGE_WITH_AMERICAS });
    const result = await run({
      mode: 'nearby',
      lat: 18.4655,
      lng: -66.1057,
      radiusKm: 10,
      countries: ['US'],
    });
    expect(endpoints(fetchFake)).toEqual([
      'findNearbyPostalCodesJSON',
      'postalCodeCountryInfoJSON',
    ]);
    const expectedNotice =
      "Row 1 (PR 00901) is the query point's postal area, not a match for countries. No postal code in US lies within 10 km; raise radiusKm (max 30) or drop countries.";
    expect(page(result)).toMatchObject({ shown: 1, truncated: false, notice: expectedNotice });
    expect(quotedLines(allText(result))).toEqual([`> ${expectedNotice}`]);
    expect(textOf(result)).toContain("The first row's coordinates match the query point");
  });

  it('Seattle with countries MX emits query-point and covered-no-match notices (below 30 km and at 30 km)', async () => {
    const fetchFake = serve({ nearby: SEATTLE_SOLE_ROW_BODY, coverage: COVERAGE_WITH_AMERICAS });
    const near = await run({
      mode: 'nearby',
      lat: 47.6062,
      lng: -122.3321,
      radiusKm: 10,
      countries: ['MX'],
    });
    expect(page(near).notice).toBe(
      "Row 1 (US 98164) is the query point's postal area, not a match for countries. No postal code in MX lies within 10 km; raise radiusKm (max 30) or drop countries.",
    );

    const wide = await run({
      mode: 'nearby',
      lat: 47.6062,
      lng: -122.3321,
      radiusKm: 30,
      countries: ['MX'],
    });
    expect(page(wide).notice).toBe(
      "Row 1 (US 98164) is the query point's postal area, not a match for countries. No postal code in MX lies within 30 km, the widest radius; drop countries or search from another point.",
    );
    // Coverage list is cached across both calls (1 coverage read total)
    expect(endpoints(fetchFake)).toEqual([
      'findNearbyPostalCodesJSON',
      'postalCodeCountryInfoJSON',
      'findNearbyPostalCodesJSON',
    ]);
  });

  it('Seattle with uncovered country AF emits query-point and uncovered-country notices (no raise radiusKm)', async () => {
    const fetchFake = serve({ nearby: SEATTLE_SOLE_ROW_BODY, coverage: COVERAGE_WITH_AMERICAS });
    const result = await run({
      mode: 'nearby',
      lat: 47.6062,
      lng: -122.3321,
      radiusKm: 10,
      countries: ['AF', 'AF'],
    });
    expect(endpoints(fetchFake)).toEqual([
      'findNearbyPostalCodesJSON',
      'postalCodeCountryInfoJSON',
    ]);
    const expectedNotice =
      "Row 1 (US 98164) is the query point's postal area, not a match for countries. GeoNames has no postal data for AF; see geonames_list_reference topic postal_countries.";
    expect(page(result).notice).toBe(expectedNotice);
    expect(page(result).notice).not.toContain('raise radiusKm');
    expect(quotedLines(allText(result))).toEqual([`> ${expectedNotice}`]);
  });

  it('Seattle with mixed uncovered + covered countries (AF, MX) reports both', async () => {
    serve({ nearby: SEATTLE_SOLE_ROW_BODY, coverage: COVERAGE_WITH_AMERICAS });
    const near = page(
      await run({
        mode: 'nearby',
        lat: 47.6062,
        lng: -122.3321,
        radiusKm: 10,
        countries: ['AF', 'MX'],
      }),
    );
    expect(near.notice).toBe(
      "Row 1 (US 98164) is the query point's postal area, not a match for countries. GeoNames has no postal data for AF; see geonames_list_reference topic postal_countries. No postal code in MX lies within 10 km; raise radiusKm (max 30) or drop countries.",
    );
    const wide = page(
      await run({
        mode: 'nearby',
        lat: 47.6062,
        lng: -122.3321,
        radiusKm: 30,
        countries: ['AF', 'MX'],
      }),
    );
    expect(wide.notice).toBe(
      "Row 1 (US 98164) is the query point's postal area, not a match for countries. GeoNames has no postal data for AF; see geonames_list_reference topic postal_countries. No postal code in MX lies within 30 km, the widest radius; drop countries or search from another point.",
    );
  });

  it('zero-hit non-polygon nearby (Newry IE / non-polygon QA / mixed) checks coverage and reports covered vs uncovered', async () => {
    const fetchFake = serve({ nearby: EMPTY, coverage: COVERAGE_WITH_AMERICAS });
    const newry10 = page(
      await run({ mode: 'nearby', lat: 54.1751, lng: -6.3402, radiusKm: 10, countries: ['IE'] }),
    );
    expect(newry10.notice).toBe(
      'No postal code in IE lies within 10 km; raise radiusKm (max 30) or drop countries.',
    );
    const newry30 = page(
      await run({ mode: 'nearby', lat: 54.1751, lng: -6.3402, radiusKm: 30, countries: ['IE'] }),
    );
    expect(newry30.notice).toBe(
      'No postal code in IE lies within 30 km, the widest radius; drop countries or search from another point.',
    );
    const uncovered = page(
      await run({ mode: 'nearby', lat: 54.1751, lng: -6.3402, radiusKm: 10, countries: ['QA'] }),
    );
    expect(uncovered.notice).toBe(
      'GeoNames has no postal data for QA; see geonames_list_reference topic postal_countries.',
    );
    const mixed = page(
      await run({
        mode: 'nearby',
        lat: 54.1751,
        lng: -6.3402,
        radiusKm: 10,
        countries: ['QA', 'IE'],
      }),
    );
    expect(mixed.notice).toBe(
      'GeoNames has no postal data for QA; see geonames_list_reference topic postal_countries. No postal code in IE lies within 10 km; raise radiusKm (max 30) or drop countries.',
    );
    // Coverage fetched once across all four zero-hit calls
    expect(
      endpoints(fetchFake).filter((name) => name === 'postalCodeCountryInfoJSON'),
    ).toHaveLength(1);
  });

  it('degrades gracefully when coverage lookup fails in mode nearby, and still cancels on abort', async () => {
    const debug = vi.spyOn(logger, 'debug');
    installService({
      findNearbyPostalCodesJSON: nearbyRoute(SEATTLE_SOLE_ROW_BODY),
      postalCodeCountryInfoJSON: () =>
        jsonResponse(statusEnvelope(19, quotaMessage('hour', CALLER_USERNAME))),
    });
    const result = await run({
      mode: 'nearby',
      lat: 47.6062,
      lng: -122.3321,
      radiusKm: 10,
      countries: ['AF'],
      geonamesUsername: CALLER_USERNAME,
    });
    expect(page(result).notice).toBe(
      "Row 1 (US 98164) is the query point's postal area, not a match for countries. No postal code in AF lies within 10 km; raise radiusKm (max 30) or drop countries.",
    );
    expect(wire(result)).not.toContain(CALLER_USERNAME);
    expect(debug).toHaveBeenCalled();
    vi.restoreAllMocks();

    const controller = new AbortController();
    installService({
      findNearbyPostalCodesJSON: nearbyRoute(EMPTY),
      postalCodeCountryInfoJSON: () => {
        controller.abort();
        return jsonResponse(statusEnvelope(19, quotaMessage('hour', SERVER_USERNAME)));
      },
    });
    const cancelled = await runToolContract(
      findPostalCodesTool,
      { mode: 'nearby', lat: 54.1751, lng: -6.3402, countries: ['AF'] } as Input,
      { context: { signal: controller.signal } },
    );
    expect(errorOf(cancelled).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('other side of guards: listed country on row 0 stays quiet; real unlisted territory on row 1+ is still reported alongside row-0 query-point echo', async () => {
    // Seattle with countries: ['US'] — row 0 IS in listed countries
    serve({ nearby: POSTAL_NEARBY_BODY });
    const listed = await run({
      mode: 'nearby',
      lat: 47.6103,
      lng: -122.3341,
      countries: ['US'],
    });
    expect(page(listed).notice).toBeUndefined();
    expect(textOf(listed)).toContain("The first row's coordinates match the query point");

    // Row 0 is polygon query-point echo (US) AND row 1 is an unlisted territory (IM) under GB
    serve({
      nearby: {
        postalCodes: [
          {
            postalCode: '98101',
            placeName: 'Seattle',
            countryCode: 'US',
            lat: 47.6,
            lng: -122.3,
            distance: '0',
          },
          {
            postalCode: 'IM6',
            placeName: 'Little London',
            countryCode: 'IM',
            lat: 54.28,
            lng: -4.58,
            distance: '1.2',
          },
          {
            postalCode: 'EC4Y 9BE',
            placeName: 'London',
            countryCode: 'GB',
            lat: 51.51,
            lng: -0.11,
            distance: '2.4',
          },
        ],
      },
    });
    const withTerritory = await run({
      mode: 'nearby',
      lat: 47.6,
      lng: -122.3,
      countries: ['GB'],
    });
    expect(page(withTerritory).notice).toBe(
      `Row 1 (US 98101) is the query point's postal area, not a match for countries. ${OUTSIDE('IM')}`,
    );
  });

  it('format() prints the distance-0 note for any distance-0 row 0 (US, CA, MX, PR, or exact centroid) and omits it for US centroid at distance > 0', async () => {
    // Offshore San Diego: US row 0 at distance > 0 must NOT print query-point note
    serve({
      nearby: {
        postalCodes: [
          {
            postalCode: '92107',
            placeName: 'San Diego',
            countryCode: 'US',
            lat: 32.742531,
            lng: -117.243307,
            distance: '4.54751',
          },
        ],
      },
    });
    const offshore = await run({
      mode: 'nearby',
      lat: 32.7157,
      lng: -117.28,
      radiusKm: 30,
      countries: ['US'],
    });
    expect(page(offshore).notice).toBeUndefined();
    expect(textOf(offshore)).not.toContain('query point');

    // Non-polygon exact-centroid hit at distance 0 prints the note truthfully
    serve({
      nearby: {
        postalCodes: [
          {
            postalCode: '75001',
            placeName: 'Paris 01',
            countryCode: 'FR',
            lat: 48.8625,
            lng: 2.3364,
            distance: '0',
          },
        ],
      },
    });
    const exactCentroid = await run({ mode: 'nearby', lat: 48.8625, lng: 2.3364 });
    expect(textOf(exactCentroid)).toContain(
      "The first row's coordinates match the query point (distance 0 — GeoNames resolves the containing postal area from polygons where available, such as US, CA, MX, and PR); any later rows are postal-code centroids.",
    );
  });

  it('keeps markdown-hostile row-0 postalCode raw in structuredContent and CommonMark-inert in content[]', async () => {
    const hostileCode = '98101[x](http://e.test)<b>\n## H';
    serve({
      nearby: {
        postalCodes: [
          {
            postalCode: hostileCode,
            placeName: 'Seattle',
            countryCode: 'US',
            lat: 47.6,
            lng: -122.3,
            distance: '0',
          },
          {
            postalCode: '22024',
            placeName: 'Tijuana',
            countryCode: 'MX',
            lat: 32.51,
            lng: -117.01,
            distance: '5.1',
          },
        ],
      },
    });
    const result = await run({ mode: 'nearby', lat: 47.6, lng: -122.3, countries: ['MX'] });
    expect(page(result).notice).toBe(
      `Row 1 (US ${hostileCode}) is the query point's postal area, not a match for countries.`,
    );
    const quotes = quotedLines(allText(result));
    expect(quotes).toHaveLength(1);
    const parsed = readLine(quotes[0] ?? '');
    expect(parsed.blocks[0]).toBe('blockquote_open');
    expect(parsed.live).toEqual([]);
    expect(parsed.links).toEqual([]);
    expect(allText(result)).not.toContain('<b>');
  });
});

describe('characterization: postal placeName baseline preserved by #47', () => {
  it('matching placeName at offset 0 emits no notice on 1 upstream request', async () => {
    const fetchFake = serve({ search: postalRowsBody(2) });
    const result = await run({ mode: 'place_name', placeName: 'Seattle', countries: ['US'] });
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    expect(page(result)).toMatchObject({ shown: 2, truncated: false });
    expect(page(result).notice).toBeUndefined();
  });

  it('mode code without placeName on zero hits keeps the spelling-only notice', async () => {
    const fetchFake = serve({ search: EMPTY });
    const result = page(await run({ mode: 'code', postalCode: '00000' }));
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    expect(result.notice).toBe(
      'No postal code matched; check the spelling, or try mode place_name with the town name.',
    );
  });

  it('mode code non-empty with mismatched placeName emits no mismatch notice', async () => {
    const fetchFake = serve({
      search: {
        postalCodes: [
          { postalCode: '110 00', placeName: 'Praha 1', countryCode: 'CZ', lat: 50.08, lng: 14.42 },
        ],
      },
    });
    const result = page(
      await run({ mode: 'code', postalCode: '110 00', placeName: 'Prague', countries: ['CZ'] }),
    );
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    expect(result.shown).toBe(1);
    expect(result.notice).toBeUndefined();
  });

  it('offset > 0 in mode place_name emits no mismatch notice on suburban rows', async () => {
    const fetchFake = serve({
      search: {
        postalCodes: [
          { postalCode: '85540', placeName: 'Haar', countryCode: 'DE', lat: 48.11, lng: 11.73 },
          {
            postalCode: '82008',
            placeName: 'Unterhaching',
            countryCode: 'DE',
            lat: 48.06,
            lng: 11.61,
          },
        ],
      },
    });
    const result = page(
      await run({ mode: 'place_name', placeName: 'Muenchen', countries: ['DE'], offset: 100 }),
    );
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    expect(result.shown).toBe(2);
    expect(result.notice).toBeUndefined();
  });

  it('zero-hit specific explanations (ZIP+4, IE/MT, uncovered country) and offset > 0 stay unchanged even with placeName', async () => {
    serve({ search: EMPTY });
    expect(
      page(await run({ mode: 'code', postalCode: '98101-1234', placeName: 'Prague' })).notice,
    ).toBe('GeoNames stores 5-digit US ZIP codes; retry with the first five digits.');

    serve({ search: EMPTY, coverage: POSTAL_COUNTRIES_BODY });
    expect(
      page(
        await run({
          mode: 'code',
          postalCode: 'D02 X285',
          placeName: 'Prague',
          countries: ['IE'],
        }),
      ).notice,
    ).toBe(
      'GeoNames stores only the Eircode routing key (first 3 characters) for Ireland and the letter prefix for Malta; retry with that prefix.',
    );

    serve({ search: EMPTY, coverage: POSTAL_COUNTRIES_BODY });
    expect(
      page(await run({ mode: 'place_name', placeName: 'Prague', countries: ['AF'] })).notice,
    ).toBe(
      'GeoNames has no postal data for AF; see geonames_list_reference topic postal_countries.',
    );

    serve({ search: EMPTY });
    expect(page(await run({ mode: 'place_name', placeName: 'Bucharest', offset: 10 })).notice).toBe(
      'No postal code at offset 10; GeoNames reports no total, so the matches end before this offset or there are none. Call again with a smaller offset.',
    );
  });
});

describe('local-spelling mismatch and zero-hit advice (#47)', () => {
  const MISMATCH_NOTICE =
    'No place on this page is spelled like the query. GeoNames stores postal places under local spellings (such as Praha for Prague), so partial or admin-name matches can be incomplete; if you searched a translated name, find the local spelling with geonames_search_places (nameLanguage "local") and retry.';

  const row = (
    postalCode: string,
    placeName: string,
    countryCode: string,
    adminName1?: string,
  ) => ({
    postalCode,
    placeName,
    countryCode,
    lat: 50,
    lng: 14,
    ...(adminName1 === undefined ? {} : { adminName1 }),
  });

  const COVERAGE_EXTENDED = {
    geonames: [
      ...POSTAL_COUNTRIES_BODY.geonames,
      {
        countryCode: 'CZ',
        countryName: 'Czechia',
        numPostalCodes: 15000,
        minPostalCode: '100 00',
        maxPostalCode: '798 62',
      },
      {
        countryCode: 'RO',
        countryName: 'Romania',
        numPostalCodes: 45000,
        minPostalCode: '010001',
        maxPostalCode: '927250',
      },
    ],
  };

  it.each([
    [
      'Prague (CZ)',
      'Prague',
      'CZ',
      [
        row('101 00', 'Praha 10-Vinohrady', 'CZ', 'Hlavní město Praha'),
        row('120 00', 'Praha 2-Vinohrady', 'CZ', 'Hlavní město Praha'),
        row('100 00', 'Vinohrady', 'CZ', 'Hlavní město Praha'),
      ],
    ],
    [
      'Prague 2 (CZ — digit token dropped)',
      'Prague 2',
      'CZ',
      [row('120 00', 'Praha 2-Vinohrady', 'CZ', 'Hlavní město Praha')],
    ],
    ['Munich (DE)', 'Munich', 'DE', [row('80331', 'München', 'DE', 'Bayern')]],
    [
      'Munich, DE (2-letter code token dropped)',
      'Munich, DE',
      'DE',
      [row('80331', 'München', 'DE', 'Bayern'), row('76530', 'Baden-Baden', 'DE', 'BW')],
    ],
    [
      'Rome (IT)',
      'Rome',
      'IT',
      [row('00118', 'Roma', 'IT', 'Lazio'), row('00053', 'Civitavecchia', 'IT', 'Lazio')],
    ],
    [
      'Rome, IT (2-letter code token dropped)',
      'Rome, IT',
      'IT',
      [row('00053', 'Civitavecchia', 'IT')],
    ],
    [
      'Vienna (AT)',
      'Vienna',
      'AT',
      [row('1010', 'Wien', 'AT', 'Wien'), row('1040', 'Wien, Wieden', 'AT', 'Wien')],
    ],
    ['Brussels (BE)', 'Brussels', 'BE', [row('1000', 'Bruxelles', 'BE', 'Bruxelles-Capitale')]],
    [
      'Brussels, BE (2-letter code token dropped)',
      'Brussels, BE',
      'BE',
      [row('1030', 'Schaerbeek', 'BE')],
    ],
    [
      'Copenhagen (DK)',
      'Copenhagen',
      'DK',
      [row('2300', 'København S', 'DK'), row('2500', 'Valby', 'DK'), row('2700', 'Brønshøj', 'DK')],
    ],
    [
      'Warsaw (PL)',
      'Warsaw',
      'PL',
      [row('00-001', 'Warszawa', 'PL', 'Mazovia'), row('05-092', 'Łomianki', 'PL', 'Mazovia')],
    ],
    [
      'Tokyo (JP — Romanized ward names under adminName1 Tokyo To emit conditional advisory)',
      'Tokyo',
      'JP',
      [
        row('100-0000', 'Chiyoda Ku', 'JP', 'Tokyo To'),
        row('100-0001', 'Chiyoda', 'JP', 'Tokyo To'),
        row('100-0004', 'Otemachi (Tsuginobiruonozoku)', 'JP', 'Tokyo To'),
      ],
    ],
  ])(
    'emits the mismatch notice at offset 0 for %s on both surfaces with 0 extra upstream requests',
    async (_label, placeName, country, rows) => {
      const fetchFake = serve({ search: { postalCodes: rows } });
      const result = await run({ mode: 'place_name', placeName, countries: [country] });
      expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
      expect(page(result).notice).toBe(MISMATCH_NOTICE);
      expect(quotedLines(allText(result))).toEqual([`> ${MISMATCH_NOTICE}`]);
    },
  );

  it('inspects only the returned page and never the limit + 1 lookahead row', async () => {
    const fetchFake = serve({
      search: {
        postalCodes: [
          row('101 00', 'Praha 10-Vinohrady', 'CZ'),
          row('120 00', 'Vinohrady', 'CZ'),
          row('110 00', 'Prague', 'CZ'),
        ],
      },
    });
    const result = await run({
      mode: 'place_name',
      placeName: 'Prague',
      countries: ['CZ'],
      limit: 2,
    });
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    expect(page(result)).toMatchObject({
      shown: 2,
      truncated: true,
      nextOffset: 2,
      notice: `More postal codes match; call again with offset 2. ${MISMATCH_NOTICE}`,
    });
    expect(quotedLines(allText(result))).toEqual([
      `> More postal codes match; call again with offset 2. ${MISMATCH_NOTICE}`,
    ]);
  });

  it.each([
    ['Muenchen → München', 'Muenchen', 'DE', 'München'],
    ['Lodz → Łódź', 'Lodz', 'PL', 'Łódź'],
    ['Zurich → Zürich', 'Zurich', 'CH', 'Zürich'],
    ['Giessen → Gießen', 'Giessen', 'DE', 'Gießen'],
    ['Naestved → Næstved', 'Naestved', 'DK', 'Næstved'],
    ['Koebenhavn → København', 'Koebenhavn', 'DK', 'København'],
    ['Coeur → Cœur', 'Coeur', 'FR', 'Cœur'],
    ['Diyarbakir → Diyarbakır', 'Diyarbakir', 'TR', 'Diyarbakır'],
    ['Dakovo → Đakovo', 'Dakovo', 'HR', 'Đakovo'],
    ['Hafnarfjordur → Hafnarfjörður', 'Hafnarfjordur', 'IS', 'Hafnarfjörður'],
    ['Faro → Færø', 'Faro', 'FO', 'Færø'],
    ['St. Louis → Saint Louis', 'St. Louis', 'US', 'Saint Louis'],
    ['Saint-Étienne → St-Etienne', 'Saint-Étienne', 'FR', 'St-Etienne'],
    ['Seattle', 'Seattle', 'US', 'Seattle'],
    ['Springfield Illinois', 'Springfield Illinois', 'US', 'Springfield'],
    ['New York', 'New York', 'US', 'New York'],
    ['Phoenix', 'Phoenix', 'US', 'Phoenix'],
    ['2-letter town Eu', 'Eu', 'FR', 'Eu'],
    ['punctuation-only placeName', '---', 'US', 'Seattle'],
  ])('stays quiet at offset 0 for %s', async (_label, placeName, country, returnedPlace) => {
    const fetchFake = serve({ search: { postalCodes: [row('10001', returnedPlace, country)] } });
    const result = page(await run({ mode: 'place_name', placeName, countries: [country] }));
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    expect(result.notice).toBeUndefined();
  });

  it('zero-hit offset 0 with placeName emits local-name advice in both place_name and code modes', async () => {
    const fetchPlace = serve({ search: EMPTY, coverage: COVERAGE_EXTENDED });
    const bucharest = await run({
      mode: 'place_name',
      placeName: 'Bucharest',
      countries: ['RO'],
    });
    expect(endpoints(fetchPlace)).toEqual(['postalCodeSearchJSON', 'postalCodeCountryInfoJSON']);
    const expectedPlaceNotice = `No postal code matched "Bucharest"; check the spelling of placeName. ${LOCAL_ZERO_HIT_ADVICE}`;
    expect(page(bucharest).notice).toBe(expectedPlaceNotice);
    expect(quotedLines(allText(bucharest))).toEqual([`> ${expectedPlaceNotice}`]);

    const fetchCode = serve({ search: EMPTY, coverage: COVERAGE_EXTENDED });
    const pragueCode = await run({
      mode: 'code',
      postalCode: '110 00',
      placeName: 'Prague',
      countries: ['CZ'],
    });
    expect(endpoints(fetchCode)).toEqual(['postalCodeSearchJSON', 'postalCodeCountryInfoJSON']);
    const expectedCodeNotice = `No postal code matched; check the spelling, or try mode place_name with the town name. ${LOCAL_ZERO_HIT_ADVICE}`;
    expect(page(pragueCode).notice).toBe(expectedCodeNotice);
    expect(quotedLines(allText(pragueCode))).toEqual([`> ${expectedCodeNotice}`]);
  });

  it('compares activePlaceName (rewritten spelling) and joins rewritten, clamp, more-rows, unlisted countries, and mismatch in one markdown-inert notice', async () => {
    const fetchFake = installService({
      postalCodeSearchJSON: () =>
        jsonResponse({
          postalCodes: Array.from({ length: 500 }, (_, index) => ({
            postalCode: String(10000 + index),
            placeName: 'Praha',
            countryCode: index === 0 ? 'IM' : 'GB',
            lat: 50.08,
            lng: 14.42,
          })),
        }),
      postalCodeCountryInfoJSON: coverageRoute(),
    });
    const hostileQuery = 'Prague–[x](http://e.test) <b>\r\n## H';
    const expectedActive = 'Prague-[x](http://e.test) <b>\r\n## H';
    const result = await run({
      mode: 'place_name',
      placeName: hostileQuery,
      countries: ['GB'],
      limit: 600,
    });
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    const expectedRaw = `Searched placeName as "${expectedActive}". ${CLAMP(600)} More postal codes match; call again with offset 499. ${OUTSIDE('IM')} ${MISMATCH_NOTICE}`;
    expect(page(result).notice).toBe(expectedRaw);
    const quotes = quotedLines(allText(result));
    expect(quotes).toHaveLength(1);
    const parsed = readLine(quotes[0] ?? '');
    expect(parsed.blocks[0]).toBe('blockquote_open');
    expect(parsed.live).toEqual([]);
    expect(parsed.links).toEqual([]);
    expect(allText(result)).not.toContain('<b>');
    expect(parsed.text).toContain(MISMATCH_NOTICE);
  });

  it('documents local spellings and the non-empty mismatch notice in input.placeName and enrichment.notice descriptions', () => {
    expectInOrder(findPostalCodesTool.input.shape.placeName.description, [
      'local spellings',
      'Praha',
      'geonames_search_places',
      'local',
    ]);
    expectInOrder(findPostalCodesTool.enrichment?.notice?.description, [
      'local-spelling',
      'offset 0',
      'local spelling',
    ]);
  });

  it('uses the retried #42 fallback spelling as activePlaceName when checking mismatch', async () => {
    const fetchMatch = installService({
      postalCodeSearchJSON: (url) =>
        jsonResponse(
          url.searchParams.get('placename') === '"Praha"'
            ? { postalCodes: [row('110 00', 'Praha 1', 'CZ')] }
            : EMPTY,
        ),
      postalCodeCountryInfoJSON: coverageRoute(),
    });
    const matched = page(
      await run({ mode: 'place_name', placeName: '“Praha”', countries: ['CZ'] }),
    );
    expect(fetchMatch).toHaveBeenCalledTimes(2);
    expect(matched.notice).toBe('Searched placeName as ""Praha"".');

    const fetchMismatch = installService({
      postalCodeSearchJSON: (url) =>
        jsonResponse(
          url.searchParams.get('placename') === '"Prague"'
            ? { postalCodes: [row('110 00', 'Praha 1', 'CZ')] }
            : EMPTY,
        ),
      postalCodeCountryInfoJSON: coverageRoute(),
    });
    const mismatched = page(
      await run({ mode: 'place_name', placeName: '“Prague”', countries: ['CZ'] }),
    );
    expect(fetchMismatch).toHaveBeenCalledTimes(2);
    expect(mismatched.notice).toBe(`Searched placeName as ""Prague"". ${MISMATCH_NOTICE}`);
  });

  it('stays quiet on offset > 0 suburban pages for Łódź as well as München', async () => {
    const fetchFake = serve({
      search: {
        postalCodes: [
          row('95-054', 'Ksawerów', 'PL'),
          row('95-039', 'Sokolniki-Las', 'PL'),
          row('99-300', 'Kutno', 'PL'),
        ],
      },
    });
    const result = page(
      await run({ mode: 'place_name', placeName: 'Lodz', countries: ['PL'], offset: 100 }),
    );
    expect(endpoints(fetchFake)).toEqual(['postalCodeSearchJSON']);
    expect(result.shown).toBe(3);
    expect(result.notice).toBeUndefined();
  });

  describe('foldForPostalMatch and placeNameMismatchesPage seam', () => {
    it.each([
      ['München', 'Muenchen', 'munchen'],
      ['Łódź', 'Lodz', 'lodz'],
      ['Zürich', 'Zurich', 'zurich'],
      ['Gießen', 'Giessen', 'giessen'],
      ['ẞ', 'ß', 'ss'],
      ['Næstved', 'Naestved', 'nastved'],
      ['København', 'Koebenhavn', 'kobenhavn'],
      ['Cœur', 'Coeur', 'cour'],
      ['Diyarbakır', 'Diyarbakir', 'diyarbakir'],
      ['İstanbul', 'Istanbul', 'istanbul'],
      ['Đakovo', 'Dakovo', 'dakovo'],
      ['Hafnarfjörður', 'Hafnarfjordur', 'hafnarfjordur'],
      ['Færø', 'Faro', 'faro'],
      ['Baden-Württemberg', 'Baden-Wuerttemberg', 'baden-wurttemberg'],
      ['Nürnberg', 'Nuernberg', 'nurnberg'],
      ['Österreich', 'Oesterreich', 'osterreich'],
      ['Phoenix', 'phoenix', 'phonix'],
      ['Goethe', 'goethe', 'gothe'],
      ['Boise', 'boise', 'boise'],
    ])('folds %j and %j identically to %j', (left, right, expected) => {
      expect(foldForPostalMatch(left)).toBe(expected);
      expect(foldForPostalMatch(right)).toBe(expected);
    });

    it('handles empty pages, punctuation-only queries, significant-token filtering, and all-token fallback', () => {
      expect(placeNameMismatchesPage('Prague', [])).toBe(false);
      expect(placeNameMismatchesPage('---', [{ placeName: 'Praha' }])).toBe(false);
      expect(placeNameMismatchesPage('   !?.  ', [{ placeName: 'Praha' }])).toBe(false);

      // Drops short (<3) and digit-only tokens when at least one letter token has length >= 3
      expect(placeNameMismatchesPage('Prague 2', [{ placeName: 'Praha 2-Vinohrady' }])).toBe(true);
      expect(placeNameMismatchesPage('Prague 12000', [{ placeName: 'Zone 12000' }])).toBe(true);
      expect(placeNameMismatchesPage('A Coruña', [{ placeName: 'Praha' }])).toBe(true);
      expect(placeNameMismatchesPage('A Coruña', [{ placeName: 'A Coruña' }])).toBe(false);

      // Falls back to all tokens only when no token has length >= 3 with a letter
      expect(placeNameMismatchesPage('Eu', [{ placeName: 'Eu' }])).toBe(false);
      expect(placeNameMismatchesPage('Eu', [{ placeName: 'Paris' }])).toBe(true);
      expect(placeNameMismatchesPage('1234', [{ placeName: 'Zone 1234' }])).toBe(false);
      expect(placeNameMismatchesPage('1234', [{ placeName: 'Zone 5678' }])).toBe(true);
      expect(placeNameMismatchesPage('東京', [{ placeName: '東京都' }])).toBe(false);
      expect(placeNameMismatchesPage('東京', [{ placeName: '京都' }])).toBe(true);

      // Any single matching row on the page silences the mismatch
      expect(
        placeNameMismatchesPage('Muenchen', [
          { placeName: 'Haar' },
          { placeName: 'Grafing bei München' },
        ]),
      ).toBe(false);
    });
  });

  describe('postal place-name folding and matching cost (#47)', () => {
    const fill = (unit: string, length: number) =>
      unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

    type Shape = [name: string, build: (length: number) => string];

    const SHAPES: Shape[] = [
      ['line breaks interleaved', (n) => `${fill('§1 x', n)}\ny`],
      ['spaces before CRLF line breaks', (n) => fill('  \r\n', n)],
      ['repeated diacritics and combining marks', (n) => fill('e\u0301ü\u0308äö', n)],
      ['repeated ligatures and special letters', (n) => fill('ßæœłøđðı', n)],
      ['repeated ae/oe/ue digraph runs', (n) => fill('aeoeue', n)],
      ['long punctuation runs', (n) => fill('.,-!?;:()[]', n)],
    ];

    /** Shortest input, in characters; six doublings span 64× (5,000 → 320,000). */
    const START = 5_000;
    const DOUBLINGS = 6;
    const CEILING_MS = 250;
    const TRIAL_CHARS = 320_000;

    function cpuMsOnce(fn: (text: string) => void, text: string): number {
      const calls = Math.max(1, Math.ceil(TRIAL_CHARS / text.length));
      const start = process.threadCpuUsage();
      for (let call = 0; call < calls; call++) fn(text);
      const used = process.threadCpuUsage(start);
      return (used.user + used.system) / 1000 / calls;
    }

    /** Re-times baseline beside each larger size and keeps the least growth across pairs. */
    function spanRatio(fn: (text: string) => void, build: (length: number) => string): number {
      const baseText = build(START);
      cpuMsOnce(fn, baseText);
      let fullSpanRatio = 0;
      for (let doubling = 1, length = START * 2; doubling <= DOUBLINGS; doubling++, length *= 2) {
        const largeText = build(length);
        let bestRatio = Number.POSITIVE_INFINITY;
        let bestLargeMs = Number.POSITIVE_INFINITY;
        for (let trial = 0; trial < 3; trial++) {
          const baseMs = cpuMsOnce(fn, baseText);
          const largeMs = cpuMsOnce(fn, largeText);
          bestLargeMs = Math.min(bestLargeMs, largeMs);
          bestRatio = Math.min(bestRatio, largeMs / Math.max(baseMs, 0.001));
        }
        expect(bestLargeMs, `${length} characters`).toBeLessThan(CEILING_MS);
        if (doubling === DOUBLINGS) fullSpanRatio = bestRatio;
      }
      return fullSpanRatio;
    }

    describe.each<[string, (text: string) => void]>([
      ['foldForPostalMatch', (text) => foldForPostalMatch(text)],
      [
        'placeNameMismatchesPage (query side)',
        (text) => placeNameMismatchesPage(text, [{ placeName: 'Praha' }]),
      ],
      [
        'placeNameMismatchesPage (row side)',
        (text) => placeNameMismatchesPage('Prague', [{ placeName: text }]),
      ],
    ])('%s', (_label, fn) => {
      it.each(SHAPES)(
        'runs on %s in time linear in length across 64× (5k → 320k)',
        (_shape, build) => {
          expect(spanRatio(fn, build)).toBeLessThan(256);
        },
        0,
      );
    });
  });
});
