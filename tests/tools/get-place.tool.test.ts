/**
 * @fileoverview geonames_get_place: geonameId normalization, the nameLanguages filter,
 * record mapping with sparse and placeholder-only bodies, the found: false miss,
 * and format() parity with structuredContent, including hostile upstream text.
 * @module tests/tools/get-place.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { getPlaceTool } from '@/mcp-server/tools/definitions/get-place.tool.js';
import { getGeoNamesService } from '@/services/geonames/geonames-service.js';
import { readLine } from '../fixtures/commonmark.js';
import {
  CALLER_USERNAME,
  GET_ASIA_BODY,
  GET_EARTH_BODY,
  GET_LONDON_BODY,
  GET_MONACO_COUNTRY_BODY,
  GET_MONTE_CARLO_BODY,
  GET_SEATTLE_BODY,
  GET_SOUTH_PACIFIC_BODY,
  GET_SPARSE_BODY,
  GET_UNITED_STATES_BODY,
  jsonResponse,
  SERVER_USERNAME,
  statusEnvelope,
} from '../fixtures/geonames-upstream.js';
import {
  allText,
  errorOf,
  headingLines,
  installService,
  paramsOf,
  requestedUrls,
  successOf,
  textOf,
} from '../fixtures/service-harness.js';

type Input = Parameters<typeof runToolContract<typeof getPlaceTool>>[1];

interface Place {
  adminLevels: { code?: string; geonameId?: number; level: number; name?: string }[];
  alternateNames: {
    from?: string;
    isColloquial?: boolean;
    isHistoric?: boolean;
    isPreferredName?: boolean;
    isShortName?: boolean;
    lang?: string;
    name: string;
    to?: string;
  }[];
  asciiName?: string;
  boundingBox?: { east: number; north: number; south: number; west: number };
  continentCode?: string;
  countryCode?: string;
  countryGeonameId?: number;
  countryName?: string;
  demElevationInMeters?: number;
  elevationInMeters?: number;
  featureClass?: string;
  featureClassName?: string;
  featureCode?: string;
  featureName?: string;
  geonameId: number;
  identifiers: { type: string; value: string }[];
  iso3166_2?: string;
  lat?: number;
  links: string[];
  lng?: number;
  name: string;
  population?: number;
  postalCodes: string[];
  timezone?: { dstOffsetInHours?: number; gmtOffsetInHours?: number; timezoneId?: string };
  toponymName: string;
  wikipediaUrl?: string;
}

interface Result {
  found: boolean;
  guidance?: string;
  place?: Place;
}

const run = (input: unknown) => runToolContract(getPlaceTool, input as Input);

/** Serves `body` for every `getJSON` call; returns the fetch fake. */
const serve = (body: unknown = GET_SEATTLE_BODY, status = 200) =>
  installService({ getJSON: () => jsonResponse(body, status) });

/** The place of a found result. */
function placeOf(result: Awaited<ReturnType<typeof run>>): Place {
  const { place } = successOf<Result>(result);
  if (place === undefined) throw new Error('expected a found result');
  return place;
}

const MISS_BODY = statusEnvelope(11, 'the geoname feature does not exist.');

afterEach(() => {
  getGeoNamesService().dispose();
});

describe('geonameId input', () => {
  it.each([
    ['5809844', '5809844'],
    ['  5809844  ', '5809844'],
    ['https://www.geonames.org/5809844', '5809844'],
    ['https://www.geonames.org/5809844/seattle.html', '5809844'],
    ['http://sws.geonames.org/5809844/', '5809844'],
    ['sws.geonames.org/5809844/', '5809844'],
    ['geonames.org/5809844?lang=en', '5809844'],
    ['HTTPS://GEONAMES.ORG/5809844#top', '5809844'],
    ['1', '1'],
    ['2147483647', '2147483647'],
  ])('sends %j as geonameId %s', async (geonameId, expected) => {
    const fetchFake = serve();
    successOf<Result>(await run({ geonameId }));
    expect(paramsOf(requestedUrls(fetchFake)[0] as URL)).toEqual([['geonameId', expected]]);
  });

  it('repairs a JSON integer to its digit string', async () => {
    const fetchFake = serve();
    successOf<Result>(await run({ geonameId: 5809844 }));
    expect(requestedUrls(fetchFake)[0]?.searchParams.get('geonameId')).toBe('5809844');
  });

  it.each([
    '',
    ' ',
    '0',
    '05809844',
    '-5',
    '12.5',
    'abc',
    '5809844abc',
    '2147483648',
    '9999999999',
    '12345678901',
    'https://evil.test/5809844',
    'https://geonames.org.evil.test/5809844',
    'https://www.geonames.org/abc',
    'https://www.geonames.org/',
  ])('rejects geonameId %j before any request', async (geonameId) => {
    const fetchFake = serve();
    const error = errorOf(await run({ geonameId }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['geonameId'] })]);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('rejects an id past 2147483647 with a message naming the limit, never the upstream hint', async () => {
    const fetchFake = serve();
    const result = await run({ geonameId: '2147483648' });
    const error = errorOf(result);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.message).toContain('geonameId: Must be at most 2147483647');
    expect(allText(result)).not.toContain('feature classes');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('requires geonameId', async () => {
    const error = errorOf(await run({}));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['geonameId'] })]);
  });
});

describe('nameLanguages input', () => {
  const langsOf = async (nameLanguages: unknown) =>
    placeOf(await run({ geonameId: '2643743', nameLanguages })).alternateNames.map(
      (entry) => entry.lang,
    );

  it('keeps every alternate name when it is unset or blank', async () => {
    serve(GET_LONDON_BODY);
    const all = placeOf(await run({ geonameId: '2643743' })).alternateNames;
    expect(all).toHaveLength(12);
    for (const blank of ['', '  ', [], ['', ' '], ' , ']) {
      expect(await langsOf(blank)).toHaveLength(12);
    }
  });

  it('matches a bare language and its regional forms, case-insensitively', async () => {
    serve(GET_LONDON_BODY);
    expect(await langsOf('zh')).toEqual(['zh-CN', 'zh-TW', 'zh']);
    expect(await langsOf('ZH')).toEqual(['zh-CN', 'zh-TW', 'zh']);
    expect(await langsOf(' Zh ')).toEqual(['zh-CN', 'zh-TW', 'zh']);
  });

  it('matches a regional tag exactly and no wider', async () => {
    serve(GET_LONDON_BODY);
    expect(await langsOf('zh-cn')).toEqual(['zh-CN']);
    expect(await langsOf('zh-TW')).toEqual(['zh-TW']);
  });

  it('shows an upper-case region subtag only as the tag GeoNames puts on a name, never as an input', () => {
    const { description = '' } = getPlaceTool.input.shape.nameLanguages;
    expect(description).toContain(
      'A tag also matches its regional forms: zh keeps names GeoNames tags zh, zh-CN, or zh-TW.',
    );
    const withRegion = description
      .split(/(?<=\.) /)
      .filter((sentence) => /\b[a-z]{2,3}-[A-Z]/.test(sentence));
    expect(withRegion).toHaveLength(1);
    for (const sentence of withRegion) expect(sentence).toMatch(/GeoNames tags [^.]*[a-z]-[A-Z]/);
  });

  it('does not match a longer language code that merely starts with the range', async () => {
    serve({
      ...GET_LONDON_BODY,
      alternateNames: [
        { name: 'a', lang: 'de' },
        { name: 'b', lang: 'deu' },
        { name: 'c', lang: 'de-AT' },
        { name: 'd', lang: 'fr_1793' },
        { name: 'e', lang: 'fr' },
      ],
    });
    expect(await langsOf('de')).toEqual(['de', 'de-AT']);
    expect(await langsOf('fr')).toEqual(['fr']);
    expect(await langsOf('deu')).toEqual(['deu']);
  });

  it('accepts a comma-separated string or a list, up to twenty', async () => {
    serve(GET_LONDON_BODY);
    expect(await langsOf('fr, es ,,it')).toEqual(['fr', 'es', 'it']);
    expect(await langsOf(['la', 'IT'])).toEqual(['it', 'la']);
    const twenty = Array.from({ length: 20 }, (_, index) => `a${String.fromCharCode(97 + index)}`);
    expect(await langsOf(twenty)).toEqual([]);
    const error = errorOf(await run({ geonameId: '2643743', nameLanguages: [...twenty, 'xx'] }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it.each(['e', 'english', 'fr_1793', 'zh-', 'zh-C', '12', 'en us'])(
    'rejects the tag %j',
    async (tag) => {
      const error = errorOf(await run({ geonameId: '2643743', nameLanguages: tag }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    },
  );

  it('drops untagged and pseudo-language names when a filter is set, and leaves the rest untouched', async () => {
    serve(GET_LONDON_BODY);
    const place = placeOf(await run({ geonameId: '2643743', nameLanguages: 'en' }));
    expect(place.alternateNames).toEqual([{ name: 'London', lang: 'en', isPreferredName: true }]);
    expect(place.postalCodes).toEqual(['EC1A']);
    expect(place.links).toEqual(['https://en.wikipedia.org/wiki/London']);
    expect(place.identifiers).toEqual([
      { type: 'iata', value: 'LON' },
      { type: 'unlc', value: 'GBLON' },
      { type: 'wkdt', value: 'Q84' },
    ]);
  });

  it('returns an empty list, rendered as none recorded, when nothing matches', async () => {
    serve(GET_LONDON_BODY);
    const result = await run({ geonameId: '2643743', nameLanguages: 'ja' });
    expect(placeOf(result).alternateNames).toEqual([]);
    expect(textOf(result)).toContain('### Alternate names (0)\nNone returned.');
  });

  it('filters per call: a cached record is not narrowed for the next caller', async () => {
    const fetchFake = serve(GET_LONDON_BODY);
    await run({ geonameId: '2643743', nameLanguages: 'zh' });
    expect(placeOf(await run({ geonameId: '2643743' })).alternateNames).toHaveLength(12);
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });
});

describe('the record', () => {
  it('maps a full getJSON body', async () => {
    serve();
    const place = placeOf(await run({ geonameId: '5809844' }));
    expect(place).toEqual({
      geonameId: 5809844,
      name: 'Seattle',
      toponymName: 'Seattle',
      asciiName: 'Seattle',
      lat: 47.60621,
      lng: -122.33207,
      featureClass: 'P',
      featureClassName: 'city, village,...',
      featureCode: 'PPLA2',
      featureName: 'seat of a second-order administrative division',
      countryCode: 'US',
      countryName: 'United States',
      countryGeonameId: 6252001,
      continentCode: 'NA',
      iso3166_2: 'WA',
      adminLevels: [
        { level: 1, code: 'WA', name: 'Washington', geonameId: 5815135 },
        { level: 2, code: '033', name: 'King County', geonameId: 5799783 },
      ],
      population: 737015,
      elevationInMeters: 125,
      demElevationInMeters: 54,
      timezone: { timezoneId: 'America/Los_Angeles', gmtOffsetInHours: -8, dstOffsetInHours: -7 },
      boundingBox: { north: 47.73, south: 47.49, east: -122.22, west: -122.44 },
      wikipediaUrl: 'en.wikipedia.org/wiki/Seattle',
      alternateNames: [
        { name: 'Seattle', lang: 'en', isPreferredName: true },
        { name: 'シアトル', lang: 'ja' },
        { name: 'Sea', lang: 'en', isShortName: true },
        { name: 'Emerald City' },
      ],
      postalCodes: ['98101', '98104'],
      links: ['https://en.wikipedia.org/wiki/Seattle'],
      identifiers: [
        { type: 'iata', value: 'SEA' },
        { type: 'unlc', value: 'USSEA' },
        { type: 'wkdt', value: 'Q5083' },
      ],
    });
  });

  it('splits pseudo-languages out of the names, and keeps name-like ones under their tag', async () => {
    serve(GET_LONDON_BODY);
    const place = placeOf(await run({ geonameId: '2643743' }));
    expect(place.alternateNames.map((entry) => entry.lang)).toEqual([
      'en',
      'fr',
      'es',
      'it',
      'zh-CN',
      'zh-TW',
      'zh',
      'la',
      'fr_1793',
      'abbr',
      'piny',
      undefined,
    ]);
    expect(place.alternateNames.at(-1)).toEqual({ name: 'The Smoke' });
    expect(place.alternateNames.find((entry) => entry.lang === 'abbr')).toEqual({
      name: 'LON',
      lang: 'abbr',
    });
    expect(place.postalCodes).toEqual(['EC1A']);
    expect(place.identifiers.map((entry) => entry.type)).toEqual(['iata', 'unlc', 'wkdt']);
  });

  it('routes every identifier pseudo-language into identifiers, including nuts, lauc, uicn, and geoid', async () => {
    serve({
      ...GET_SEATTLE_BODY,
      alternateNames: [
        { name: 'KSEA', lang: 'icao' },
        { name: 'SEA', lang: 'faac' },
        { name: 'YYZ', lang: 'tcid' },
        { name: 'DE2', lang: 'nuts' },
        { name: '09162000', lang: 'lauc' },
        { name: '8503000', lang: 'uicn' },
        { name: '17620', lang: 'geoid' },
        { name: 'BY', lang: 'abbr' },
        { name: 'ˈbaɪ̯ɐn', lang: 'phon' },
        { name: 'Běijīng', lang: 'piny' },
        { name: 'Commune-Affranchie', lang: 'fr_1793' },
      ],
    });
    const result = await run({ geonameId: '5809844' });
    const place = placeOf(result);
    expect(place.identifiers).toEqual([
      { type: 'icao', value: 'KSEA' },
      { type: 'faac', value: 'SEA' },
      { type: 'tcid', value: 'YYZ' },
      { type: 'nuts', value: 'DE2' },
      { type: 'lauc', value: '09162000' },
      { type: 'uicn', value: '8503000' },
      { type: 'geoid', value: '17620' },
    ]);
    expect(place.alternateNames.map((entry) => entry.lang)).toEqual([
      'abbr',
      'phon',
      'piny',
      'fr_1793',
    ]);
    const rendered = textOf(result);
    expect(rendered).toContain('- NUTS (nuts): DE2');
    expect(rendered).toContain('- LAU (lauc): 09162000');
    expect(rendered).toContain('- UIC station number (uicn): 8503000');
    expect(rendered).toContain('- US GEOID (geoid): 17620');
  });

  it('keeps uicn/nuts/lauc/geoid in identifiers when nameLanguages filters alternateNames (Zürich HB)', async () => {
    serve({
      ...GET_SEATTLE_BODY,
      geonameId: 6324510,
      name: 'Zürich HB',
      toponymName: 'Hauptbahnhof Zürich',
      alternateNames: [
        { name: '8503000', lang: 'uicn' },
        { name: 'CHZRH', lang: 'unlc' },
        { name: 'Q224494', lang: 'wkdt' },
        { name: 'ZLP', lang: 'iata' },
        { name: 'ZUE', lang: 'abbr' },
        { name: 'Zürich HB', lang: 'en', isShortName: true },
        { name: 'Hauptbahnhof Zürich', lang: 'de' },
      ],
    });
    const result = await run({ geonameId: '6324510', nameLanguages: ['en'] });
    const place = placeOf(result);
    expect(place.identifiers).toEqual([
      { type: 'uicn', value: '8503000' },
      { type: 'unlc', value: 'CHZRH' },
      { type: 'wkdt', value: 'Q224494' },
      { type: 'iata', value: 'ZLP' },
    ]);
    expect(place.alternateNames).toEqual([{ name: 'Zürich HB', lang: 'en', isShortName: true }]);
    expect(textOf(result)).toContain('- UIC station number (uicn): 8503000');
  });

  it('describes NUTS, LAU, UIC station number, and US GEOID in the tool and schema descriptions', () => {
    for (const label of ['NUTS', 'LAU', 'UIC station number', 'US GEOID']) {
      expect(getPlaceTool.description).toContain(label);
      expect(
        getPlaceTool.output.shape.place.unwrap().shape.identifiers.element.shape.type.description,
      ).toContain(label);
    }
  });

  it('keeps a false preferred, short, colloquial, or historic flag in structuredContent only', async () => {
    serve({
      ...GET_SEATTLE_BODY,
      alternateNames: [
        {
          name: 'Sea-Tac',
          lang: 'en',
          isPreferredName: false,
          isShortName: true,
          isColloquial: false,
          isHistoric: false,
        },
      ],
    });
    const result = await run({ geonameId: '5809844' });
    expect(placeOf(result).alternateNames).toEqual([
      {
        name: 'Sea-Tac',
        lang: 'en',
        isPreferredName: false,
        isShortName: true,
        isColloquial: false,
        isHistoric: false,
      },
    ]);
    expect(textOf(result)).toContain('- Sea-Tac — en (short)');
  });

  it('builds the admin chain from codes, names, and ids, skipping levels with none', async () => {
    serve(GET_SPARSE_BODY);
    expect(placeOf(await run({ geonameId: '2643743' })).adminLevels).toEqual([
      { level: 1, code: 'ENG', name: 'England', geonameId: 6269513 },
      { level: 2, name: 'Greater London', geonameId: 2648110 },
    ]);
  });

  it('drops the placeholders of a sparse body instead of stating them as facts', async () => {
    serve(GET_SPARSE_BODY);
    const place = placeOf(await run({ geonameId: '2643743' }));
    expect(place).toEqual({
      geonameId: 2643743,
      name: 'London',
      toponymName: 'London',
      lat: 51.50853,
      lng: -0.12574,
      featureClass: 'P',
      featureCode: 'PPLC',
      countryCode: 'GB',
      adminLevels: [
        { level: 1, code: 'ENG', name: 'England', geonameId: 6269513 },
        { level: 2, name: 'Greater London', geonameId: 2648110 },
      ],
      alternateNames: [],
      postalCodes: [],
      links: [],
      identifiers: [],
    });
  });

  it("keeps Monaco's first-level code 00, sent with its division's id, and drops a country's 00", async () => {
    serve(GET_MONTE_CARLO_BODY);
    expect(placeOf(await run({ geonameId: '2992741' })).adminLevels).toEqual([
      { level: 1, code: '00', geonameId: 3319178 },
    ]);
    serve(GET_UNITED_STATES_BODY);
    expect(placeOf(await run({ geonameId: '6252001' })).adminLevels).toEqual([]);
  });

  it("lists no admin level on Monaco's country record, which GeoNames sends with its division", async () => {
    serve(GET_MONACO_COUNTRY_BODY);
    const place = placeOf(await run({ geonameId: '2993457' }));
    expect(place.adminLevels).toEqual([]);
    expect(place).toMatchObject({ geonameId: 2993457, featureCode: 'PCLI' });
  });

  it.each([-32768, -9999])('treats the DEM no-data value %i as absent', async (srtm3) => {
    serve({ ...GET_SEATTLE_BODY, srtm3 });
    expect(placeOf(await run({ geonameId: '5809844' }))).not.toHaveProperty('demElevationInMeters');
  });

  it('keeps a sea-level elevation of 0 as a value', async () => {
    serve({ ...GET_SEATTLE_BODY, srtm3: 0, elevation: 0 });
    const place = placeOf(await run({ geonameId: '5809844' }));
    expect(place).toMatchObject({ demElevationInMeters: 0, elevationInMeters: 0 });
    const result = await run({ geonameId: '5809844' });
    expect(textOf(result)).toContain('**Elevation:** 0 m recorded · 0 m DEM (SRTM3)');
  });

  it('renders only the elevation it has', async () => {
    serve({ ...GET_SEATTLE_BODY, elevation: undefined });
    expect(textOf(await run({ geonameId: '5809844' }))).toContain(
      '- **Elevation:** 54 m DEM (SRTM3)\n',
    );
  });

  it('labels the timezone offsets by date, so a southern place does not read as DST in winter', async () => {
    serve({
      ...GET_SEATTLE_BODY,
      geonameId: 2147714,
      timezone: { timeZoneId: 'Australia/Sydney', gmtOffset: 11, dstOffset: 10 },
    });
    const result = await run({ geonameId: '2147714' });
    expect(placeOf(result).timezone).toEqual({
      timezoneId: 'Australia/Sydney',
      gmtOffsetInHours: 11,
      dstOffsetInHours: 10,
    });
    expect(textOf(result)).toContain(
      '- **Timezone:** Australia/Sydney (UTC offset 11 h on 1 January, 10 h on 1 July)\n',
    );
    expect(textOf(result)).not.toMatch(/GMT offset|DST offset/);
  });

  it('describes the timezone offsets by date, not as standard and daylight time', () => {
    const timezone = getPlaceTool.output.shape.place.unwrap().shape.timezone.unwrap().shape;
    expect(timezone.gmtOffsetInHours.description).toBe(
      'UTC offset in hours on 1 January of the current year in this zone.',
    );
    expect(timezone.dstOffsetInHours.description).toBe(
      'UTC offset in hours on 1 July of the current year in this zone.',
    );
  });

  it('says the linked postal codes can be fewer than geonames_find_postal_codes returns', () => {
    const { postalCodes } = getPlaceTool.output.shape.place.unwrap().shape;
    expect(postalCodes.description).toBe(
      'Postal codes GeoNames links to this feature. The list can be shorter than what geonames_find_postal_codes returns for the place, so it is not the complete set.',
    );
  });

  it("describes the timezone as GeoNames' association with the record, routing the time at a point to geonames_reverse_geocode", () => {
    const { timezone } = getPlaceTool.output.shape.place.unwrap().shape;
    expect(timezone.description).toBe(
      'The timezone GeoNames associates with this record, not one looked up at its coordinates: on a feature with no country (an ocean, a sea, a continent) it can differ from the time there. For the time at a point, call geonames_reverse_geocode with includeTimezone. Absent when GeoNames sends none.',
    );
  });

  it('names the geonames_search_places filter each admin code feeds, and that level 5 has none', () => {
    const { code } = getPlaceTool.output.shape.place.unwrap().shape.adminLevels.element.shape;
    expect(code.description).toBe(
      "The division's GeoNames admin code. At levels 1 to 4, pass it as written to geonames_search_places as that level's adminCode (adminCode1 to adminCode4), with the level 1 code as adminCode1 and countryCode in countries, to search inside the division; level 5 has no search filter.",
    );
  });

  it('keeps a partial timezone, and omits one with no usable field', async () => {
    serve({ ...GET_SEATTLE_BODY, timezone: { gmtOffset: 1 } });
    const result = await run({ geonameId: '5809844' });
    expect(placeOf(result).timezone).toEqual({ gmtOffsetInHours: 1 });
    expect(textOf(result)).toContain('**Timezone:** Not available (UTC offset 1 h on 1 January)\n');
    serve({ ...GET_SEATTLE_BODY, geonameId: 5809845, timezone: {} });
    const bare = await run({ geonameId: '5809845' });
    expect(placeOf(bare)).not.toHaveProperty('timezone');
    expect(textOf(bare)).toContain('**Timezone:** Not available');
  });

  it('omits a bounding box with a missing bound', async () => {
    serve({ ...GET_SEATTLE_BODY, bbox: { north: 47.73, south: 47.49, east: -122.22 } });
    expect(placeOf(await run({ geonameId: '5809844' }))).not.toHaveProperty('boundingBox');
  });

  it('sends one getJSON request with the server account, or the caller account when given', async () => {
    const fetchFake = serve();
    await run({ geonameId: '5809844' });
    await run({ geonameId: '5809844', geonamesUsername: CALLER_USERNAME });
    const [first] = requestedUrls(fetchFake);
    expect(first?.pathname).toBe('/getJSON');
    expect(first?.searchParams.get('username')).toBe(SERVER_USERNAME);
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it('spends the caller account on a cold cache', async () => {
    const fetchFake = serve();
    await run({ geonameId: '5809844', username: CALLER_USERNAME });
    expect(requestedUrls(fetchFake)[0]?.searchParams.get('username')).toBe(CALLER_USERNAME);
  });
});

describe('found: false', () => {
  it('answers a status 11 with HTTP 404 as a miss with guidance and no place', async () => {
    serve(MISS_BODY, 404);
    const result = await run({ geonameId: '999999999' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      found: false,
      guidance:
        'No GeoNames feature has geonameId 999999999; it may have been deleted or merged. Find the place again with geonames_search_places.',
    });
    expect(textOf(result)).toBe(
      '## GeoNames place\n\n**Found:** false\n\nNo GeoNames feature has geonameId 999999999; it may have been deleted or merged. Find the place again with geonames_search_places.',
    );
  });

  it('answers the miss in a 200 envelope the same way', async () => {
    serve(MISS_BODY, 200);
    expect(successOf<Result>(await run({ geonameId: '999999999' })).found).toBe(false);
  });

  it('does not cache a miss, so a feature that appears later is found', async () => {
    const answers = [jsonResponse(MISS_BODY, 404), jsonResponse(GET_SEATTLE_BODY)];
    const fetchFake = installService({ getJSON: () => answers.shift() as Response });
    expect(successOf<Result>(await run({ geonameId: '5809844' })).found).toBe(false);
    expect(successOf<Result>(await run({ geonameId: '5809844' })).found).toBe(true);
    expect(fetchFake).toHaveBeenCalledTimes(2);
  });

  it('caches a found record: the second call spends nothing', async () => {
    const fetchFake = serve();
    await run({ geonameId: '5809844' });
    await run({ geonameId: 'https://sws.geonames.org/5809844/' });
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });
});

describe('the timezone of a record without a country', () => {
  const NOTICE = (point: string) =>
    `GeoNames records no country for this feature, so its timezone is the zone GeoNames associates with the record, not the time at its coordinates or across its extent. For the time at a point, call geonames_reverse_geocode with ${point}.`;

  /** The `> …` trailer lines of content[]. */
  const trailer = (result: Awaited<ReturnType<typeof run>>) =>
    allText(result)
      .split('\n')
      .filter((line) => line.startsWith('> '));

  it('keeps the South Pacific Ocean zone as sent and qualifies it on both surfaces', async () => {
    serve(GET_SOUTH_PACIFIC_BODY);
    const result = await run({ geonameId: '4030483' });
    const notice = NOTICE('{"lat":-45,"lng":-130,"includeTimezone":true,"nearbyLimit":0}');
    expect(placeOf(result)).not.toHaveProperty('countryCode');
    expect(placeOf(result).timezone).toEqual({
      timezoneId: 'Pacific/Tongatapu',
      gmtOffsetInHours: 13,
      dstOffsetInHours: 13,
    });
    expect(successOf<Result & { notice?: string }>(result).notice).toBe(notice);
    expect(trailer(result)).toEqual([`> ${notice}`]);
    expect(textOf(result)).toContain(
      '- **Timezone:** Pacific/Tongatapu (UTC offset 13 h on 1 January, 13 h on 1 July)\n',
    );
  });

  it('qualifies a continent, which has a continent code but no country', async () => {
    serve(GET_ASIA_BODY);
    const result = await run({ geonameId: '6255147' });
    expect(placeOf(result)).toMatchObject({
      continentCode: 'AS',
      timezone: { timezoneId: 'Australia/Perth' },
    });
    expect(successOf<{ notice?: string }>(result).notice).toBe(
      NOTICE('{"lat":29.84064,"lng":89.29688,"includeTimezone":true,"nearbyLimit":0}'),
    );
  });

  it('qualifies a zone with offsets only the same way', async () => {
    serve({ ...GET_SOUTH_PACIFIC_BODY, timezone: { gmtOffset: -9 } });
    const result = await run({ geonameId: '4030483' });
    expect(placeOf(result).timezone).toEqual({ gmtOffsetInHours: -9 });
    expect(successOf<{ notice?: string }>(result).notice).toBe(
      NOTICE('{"lat":-45,"lng":-130,"includeTimezone":true,"nearbyLimit":0}'),
    );
  });

  it('names the parameters without coordinates when the record has none', async () => {
    const { lat: _lat, lng: _lng, ...noPoint } = GET_SOUTH_PACIFIC_BODY;
    serve(noPoint);
    const result = await run({ geonameId: '4030483' });
    expect(placeOf(result)).not.toHaveProperty('lat');
    expect(successOf<{ notice?: string }>(result).notice).toBe(
      NOTICE('the lat and lng of that point and {"includeTimezone":true,"nearbyLimit":0}'),
    );
  });

  it.each([
    ['Earth, which has no country and no timezone', GET_EARTH_BODY, '6295630'],
    ['a country-bearing place (Seattle, US)', GET_SEATTLE_BODY, '5809844'],
    [
      'country-bearing water carrying its coastal state zone (Aegean Sea, GR)',
      {
        ...GET_SOUTH_PACIFIC_BODY,
        geonameId: 265695,
        name: 'Aegean Sea',
        toponymName: 'Aegean Sea',
        asciiName: 'Aegean Sea',
        fcode: 'SEA',
        fcodeName: 'sea',
        lat: '39',
        lng: '25',
        countryCode: 'GR',
        countryName: 'Greece',
        countryId: '390903',
        continentCode: 'EU',
        timezone: { gmtOffset: 2, timeZoneId: 'Europe/Athens', dstOffset: 3 },
      },
      '265695',
    ],
  ])('adds no notice for %s', async (_label, body, geonameId) => {
    serve(body);
    const result = await run({ geonameId });
    expect(successOf<Result>(result).found).toBe(true);
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(trailer(result)).toEqual([]);
  });

  it('adds no notice to a miss', async () => {
    serve(MISS_BODY, 404);
    const result = await run({ geonameId: '4030483' });
    expect(result.structuredContent).toEqual({
      found: false,
      guidance:
        'No GeoNames feature has geonameId 4030483; it may have been deleted or merged. Find the place again with geonames_search_places.',
    });
    expect(trailer(result)).toEqual([]);
  });
});

describe('format()', () => {
  it('renders every field of the record that structuredContent carries', async () => {
    serve();
    const result = await run({ geonameId: '5809844' });
    const place = placeOf(result);
    const rendered = textOf(result);
    expect(rendered.split('\n')[0]).toBe('## Seattle');
    expect(rendered).toContain('**Found:** true');
    expect(rendered).toContain(`- **geonameId:** ${place.geonameId}`);
    expect(rendered).toContain('- **Toponym name:** Seattle');
    expect(rendered).toContain('- **ASCII name:** Seattle');
    expect(rendered).toContain('- **Coordinates:** 47.60621, -122.33207');
    expect(rendered).toContain(
      '- **Feature:** PPLA2 seat of a second-order administrative division (class P: city, village,...)',
    );
    expect(rendered).toContain(
      '- **Country:** United States (US) geonameId 6252001 · continent NA',
    );
    expect(rendered).toContain('- **ISO 3166-2 (first level):** WA');
    expect(rendered).toContain('- **Population:** 737,015');
    expect(rendered).toContain('- **Elevation:** 125 m recorded · 54 m DEM (SRTM3)');
    expect(rendered).toContain(
      '- **Timezone:** America/Los_Angeles (UTC offset -8 h on 1 January, -7 h on 1 July)',
    );
    expect(rendered).toContain(
      '- **Bounding box:** north 47.73, south 47.49, east -122.22, west -122.44',
    );
    expect(rendered).toContain('- **Wikipedia:** https://en.wikipedia.org/wiki/Seattle');
    expect(rendered).toContain('- ADM1: Washington (code WA, geonameId 5815135)');
    expect(rendered).toContain('- ADM2: King County (code 033, geonameId 5799783)');
    expect(rendered).toContain('- IATA (iata): SEA');
    expect(rendered).toContain('- UN/LOCODE (unlc): USSEA');
    expect(rendered).toContain('- Wikidata (wkdt): Q5083');
    expect(rendered).toContain('### Postal codes (2)\n98101, 98104');
    expect(rendered).toContain('### Links (1)\n- https://en.wikipedia.org/wiki/Seattle');
    expect(rendered).toContain('### Alternate names (4)');
    expect(rendered).toContain('- Seattle — en (preferred)');
    expect(rendered).toContain('- シアトル — ja');
    expect(rendered).toContain('- Sea — en (short)');
    expect(rendered).toContain('- Emerald City — untagged');
  });

  it('relays a box that crosses the 180° meridian as sent, and an east of -180 as 180, on both surfaces', async () => {
    serve(GET_SOUTH_PACIFIC_BODY);
    const crossing = await run({ geonameId: '4030483' });
    expect(placeOf(crossing).boundingBox).toEqual({
      north: 1.984193921089172,
      south: -85.582763671875,
      east: -66.51908111572266,
      west: 131.0236358642578,
    });
    expect(textOf(crossing)).toContain(
      '- **Bounding box:** north 1.984193921089172, south -85.582763671875, east -66.51908111572266, west 131.0236358642578\n',
    );
    serve({ ...GET_SOUTH_PACIFIC_BODY, bbox: { ...GET_SOUTH_PACIFIC_BODY.bbox, east: -180 } });
    const ending = await run({ geonameId: '4030483' });
    expect(placeOf(ending).boundingBox).toMatchObject({ east: 180, west: 131.0236358642578 });
    expect(textOf(ending)).toContain('east 180, west 131.0236358642578\n');
  });

  it.each([
    [
      'a continent, with a continent and no country',
      GET_ASIA_BODY,
      '6255147',
      'Not available · continent AS',
    ],
    ['Earth, with neither', GET_EARTH_BODY, '6295630', 'Not available'],
    [
      'Seattle, with a country',
      GET_SEATTLE_BODY,
      '5809844',
      'United States (US) geonameId 6252001 · continent NA',
    ],
  ])('renders the Country line of %s', async (_label, body, geonameId, line) => {
    serve(body);
    const result = await run({ geonameId });
    expect(textOf(result).split('\n')).toContain(`- **Country:** ${line}`);
  });

  it('leaves structuredContent of a continent as it was: a continent code and no country fields', async () => {
    serve(GET_ASIA_BODY);
    const place = placeOf(await run({ geonameId: '6255147' }));
    expect(place.continentCode).toBe('AS');
    expect(place).not.toHaveProperty('countryName');
    expect(place).not.toHaveProperty('countryCode');
    expect(place).not.toHaveProperty('countryGeonameId');
  });

  it('says in the output schema that west above east crosses the meridian', () => {
    const { boundingBox } = getPlaceTool.output.shape.place.unwrap().shape;
    expect(boundingBox.description).toBe(
      'Bounding box of the feature. A box with west above east crosses the 180° meridian; geonames_search_places takes it as it stands. Absent for most points.',
    );
  });

  it('renders Not available and None recorded or returned for what a sparse body lacks', async () => {
    serve(GET_SPARSE_BODY);
    const rendered = textOf(await run({ geonameId: '2643743' }));
    expect(rendered).toContain('- **ASCII name:** Not available');
    expect(rendered).toContain('- **Feature:** PPLC (class P)');
    expect(rendered).toContain('- **Country:** (GB)');
    expect(rendered).toContain('- **ISO 3166-2 (first level):** Not available');
    expect(rendered).toContain('- **Population:** Not available');
    expect(rendered).toContain('- **Elevation:** Not available\n');
    expect(rendered).toContain('- **Timezone:** Not available');
    expect(rendered).toContain('- **Bounding box:** Not available');
    expect(rendered).toContain('- **Wikipedia:** Not available');
    expect(rendered).toContain('- ADM2: Greater London (code Not available, geonameId 2648110)');
    expect(rendered).toContain('### External identifiers\nNone recorded.');
    expect(rendered).toContain('### Postal codes (0)\nNone recorded.');
    expect(rendered).toContain('### Links (0)\nNone recorded.');
    expect(rendered).toContain('### Alternate names (0)\nNone returned.');
  });

  it("renders Monaco's first-level division under code 00, and no division for a country's 00", async () => {
    serve(GET_MONTE_CARLO_BODY);
    expect(textOf(await run({ geonameId: '2992741' }))).toContain(
      '### Admin divisions\n- ADM1: Not available (code 00, geonameId 3319178)\n',
    );
    serve(GET_UNITED_STATES_BODY);
    expect(textOf(await run({ geonameId: '6252001' }))).toContain(
      '### Admin divisions\nNone recorded.\n',
    );
  });

  it("renders no division for Monaco's country record", async () => {
    serve(GET_MONACO_COUNTRY_BODY);
    const rendered = textOf(await run({ geonameId: '2993457' }));
    expect(rendered).toContain('### Admin divisions\nNone recorded.\n');
    expect(rendered).not.toContain('ADM1');
  });

  it('renders each flag and date-span combination of an alternate name in deterministic order', async () => {
    serve({
      ...GET_SEATTLE_BODY,
      alternateNames: [
        { name: 'Both', lang: 'en', isPreferredName: true, isShortName: true },
        { name: 'Leningrad', lang: 'en', isHistoric: true, from: '1924', to: '1991' },
        { name: 'Petrograd', lang: 'en', isHistoric: true, from: '1914', to: '1924' },
        { name: 'Peterburg', lang: 'en', isColloquial: true },
        { name: 'Bombay', lang: 'en', isHistoric: true, from: '', to: '1995' },
        { name: 'Nur-Sultan', lang: 'en', isHistoric: true, from: '2019-03-23', to: '2022-09-17' },
        { name: 'Bombay', lang: 'es', isPreferredName: true, isHistoric: true },
        {
          name: 'Macedonia',
          lang: 'en',
          isShortName: true,
          isHistoric: true,
          from: '1991',
          to: '2019',
        },
        { name: 'Pantruche', lang: 'fr', isColloquial: true, isHistoric: true, from: '', to: '' },
        { name: 'SinceHistoric', lang: 'en', isHistoric: true, from: '1991', to: '' },
        { name: 'SinceOnly', lang: 'en', from: '1991' },
        { name: 'UntilOnly', lang: 'en', to: '1995' },
        { name: 'SpanOnly', lang: 'en', from: '1924', to: '1991' },
        {
          name: 'AllFlags',
          lang: 'en',
          isPreferredName: true,
          isShortName: true,
          isColloquial: true,
          isHistoric: true,
          from: '1924',
          to: '1991',
        },
        { name: 'Plain', lang: 'en' },
      ],
    });
    const result = await run({ geonameId: '5809844' });
    const alternateLines = textOf(result).split('### Alternate names (15)\n')[1]?.split('\n');
    expect(alternateLines).toEqual([
      '- Both — en (preferred, short)',
      '- Leningrad — en (historic, 1924 to 1991)',
      '- Petrograd — en (historic, 1914 to 1924)',
      '- Peterburg — en (colloquial)',
      '- Bombay — en (historic, until 1995)',
      '- Nur-Sultan — en (historic, 2019-03-23 to 2022-09-17)',
      '- Bombay — es (preferred, historic)',
      '- Macedonia — en (short, historic, 1991 to 2019)',
      '- Pantruche — fr (colloquial, historic)',
      '- SinceHistoric — en (historic, from 1991)',
      '- SinceOnly — en (from 1991)',
      '- UntilOnly — en (until 1995)',
      '- SpanOnly — en (1924 to 1991)',
      '- AllFlags — en (preferred, short, colloquial, historic, 1924 to 1991)',
      '- Plain — en',
    ]);
  });

  it('escapes hostile from and to values via inlineText() in format() while keeping them raw in structuredContent', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const hostileFrom = `1924 *bold* [x](http://e.test) <img src=x>${bidi}`;
    const hostileTo = `1991\r\n## Injected _it_ \`code\``;
    serve({
      ...GET_SEATTLE_BODY,
      alternateNames: [
        { name: 'Leningrad', lang: 'en', isHistoric: true, from: hostileFrom, to: hostileTo },
      ],
    });
    const result = await run({ geonameId: '5809844' });
    expect(placeOf(result).alternateNames[0]).toEqual({
      name: 'Leningrad',
      lang: 'en',
      isHistoric: true,
      from: hostileFrom,
      to: hostileTo,
    });
    const rendered = textOf(result);
    const line = rendered.split('### Alternate names (1)\n')[1] ?? '';
    expect(line).not.toContain('\n');
    expect(line).not.toContain('\r');
    expect(line).not.toContain(bidi);
    expect(line).not.toContain('<img');
    expect(readLine(line, 'commonmark')).toMatchObject({
      blocks: ['bullet_list_open', 'list_item_open', 'list_item_close', 'bullet_list_close'],
      live: [],
      text: 'Leningrad — en (historic, 1924 *bold* [x](http://e.test) <img src=x> to 1991  ## Injected _it_ `code`)',
    });
  });

  it('prints a scheme-less Wikipedia URL with https and any other scheme as inert text', async () => {
    serve({
      ...GET_SEATTLE_BODY,
      wikipediaURL: 'en.wikipedia.org/wiki/Seattle',
      alternateNames: [
        { name: 'javascript:alert(1)', lang: 'link' },
        { name: 'http://e.test/a b|c>d]e', lang: 'link' },
      ],
    });
    const rendered = textOf(await run({ geonameId: '5809844' }));
    expect(rendered).toContain('- **Wikipedia:** https://en.wikipedia.org/wiki/Seattle');
    expect(rendered).toContain('- javascript:alert(1)');
    expect(rendered).toContain('- http://e.test/a%20b%7Cc%3Ed%5De');
    expect(rendered).not.toMatch(/\]\(/);
  });

  it('keeps hostile upstream text in its inline slot, one line per field', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const hostile = `Evil\r\n## Heading [x](http://e.test) <img src=x>${bidi}`;
    serve({
      ...GET_SEATTLE_BODY,
      name: hostile,
      toponymName: `${hostile}\n# Title`,
      asciiName: hostile,
      fclName: hostile,
      fcodeName: hostile,
      countryName: hostile,
      adminName1: hostile,
      wikipediaURL: `${hostile}.test`,
      timezone: { timeZoneId: hostile, gmtOffset: 1, dstOffset: 2 },
      alternateNames: [
        { name: hostile, lang: 'en' },
        { name: hostile },
        { name: hostile, lang: hostile },
        { name: hostile, lang: 'post' },
        { name: `${hostile}\n- injected`, lang: 'link' },
        { name: hostile, lang: 'iata' },
      ],
    });
    const result = await run({ geonameId: '5809844' });
    const rendered = textOf(result);
    expect(placeOf(result).name).toBe(hostile);
    expect(headingLines(rendered)).toEqual([
      expect.stringMatching(/^## Evil/),
      '### Admin divisions',
      '### External identifiers',
      '### Postal codes (1)',
      '### Links (1)',
      '### Alternate names (3)',
    ]);
    expect(rendered).not.toContain('<img');
    expect(rendered).not.toContain(bidi);
    expect(rendered).toContain('\\[x\\](http://e.test)');
    expect(rendered.split('\n').filter((line) => line.startsWith('- injected'))).toEqual([]);
    expect(allText(result)).not.toMatch(/\r/);
  });

  it('escapes markdown delimiters and a leading list marker in content[], and keeps both surfaces otherwise as received', async () => {
    const names = ['4. Wiener Gemeindebezirk', 'Route 4. North', 'W14_01'];
    serve({
      ...GET_SEATTLE_BODY,
      name: '**North** _Fork_ `Creek` ~~Old~~',
      asciiName: 'Binyamina-Giv`at `Ada',
      alternateNames: [
        { name: names[0], lang: 'de' },
        { name: names[1], lang: 'en' },
        { name: names[2] },
      ],
    });
    const result = await run({ geonameId: '5809844' });
    const place = placeOf(result);
    expect(place.name).toBe('**North** _Fork_ `Creek` ~~Old~~');
    expect(place.asciiName).toBe('Binyamina-Giv`at `Ada');
    expect(place.alternateNames.map(({ name }) => name)).toEqual(names);

    const rendered = textOf(result);
    expect(rendered.split('\n')[0]).toBe(
      '## \\*\\*North\\*\\* \\_Fork\\_ \\`Creek\\` \\~\\~Old\\~\\~',
    );
    expect(rendered).toContain('\n- **ASCII name:** Binyamina-Giv\\`at \\`Ada\n');
    const alternateLines = rendered.split('### Alternate names (3)\n')[1]?.split('\n');
    expect(alternateLines).toEqual([
      '- 4\\. Wiener Gemeindebezirk — de',
      '- Route 4. North — en',
      '- W14_01 — untagged',
    ]);
  });

  it('escapes a line-start marker only where the text opens the line, and drops leading spaces there', async () => {
    serve({
      ...GET_SEATTLE_BODY,
      name: 'Lot #',
      toponymName: '4. Wiener Gemeindebezirk',
      asciiName: '#####',
      alternateNames: [
        { name: '    four-space indent', lang: 'hu', isPreferredName: true },
        { name: '- Dash', lang: 'en' },
        { name: '4. 1040', lang: 'post' },
        { name: '- 1050', lang: 'post' },
      ],
    });
    const result = await run({ geonameId: '5809844' });
    const place = placeOf(result);
    expect(place).toMatchObject({
      name: 'Lot #',
      toponymName: '4. Wiener Gemeindebezirk',
      asciiName: '#####',
      postalCodes: ['4. 1040', '- 1050'],
    });
    expect(place.alternateNames.map(({ name }) => name)).toEqual([
      '    four-space indent',
      '- Dash',
    ]);

    const rendered = textOf(result);
    expect(rendered.split('\n')[0]).toBe('## Lot \\#');
    expect(rendered).toContain('\n- **Toponym name:** 4. Wiener Gemeindebezirk\n');
    expect(rendered).toContain('\n- **ASCII name:** #####\n');
    expect(rendered).toContain('\n### Postal codes (2)\n4\\. 1040, - 1050\n');
    expect(rendered.split('### Alternate names (2)\n')[1]?.split('\n')).toEqual([
      '- four-space indent — hu (preferred)',
      '- \\- Dash — en',
    ]);
  });

  describe('invisible characters and bare URLs in names', () => {
    const cp = (codePoint: number) => String.fromCodePoint(codePoint);
    const TAG_A = cp(0xe0041);
    const ZWSP = cp(0x200b);
    const WORD_JOINER = cp(0x2060);
    const BOM = cp(0xfeff);
    const SOFT_HYPHEN = cp(0x00ad);
    const ZWNJ = cp(0x200c);
    const ZWJ = cp(0x200d);

    it('drops tag characters from both surfaces and every invisible format character from content[]', async () => {
      serve({
        ...GET_SEATTLE_BODY,
        name: `Sea${ZWSP}ttle${TAG_A}${WORD_JOINER}${BOM}${SOFT_HYPHEN}`,
        alternateNames: [{ name: `می${ZWNJ}خواهم ক্${ZWJ}ষ${TAG_A}`, lang: 'fa' }],
      });
      const result = await run({ geonameId: '5809844' });
      const place = placeOf(result);
      expect(place.name).toBe(`Sea${ZWSP}ttle${WORD_JOINER}${BOM}${SOFT_HYPHEN}`);
      expect(place.alternateNames).toEqual([{ name: `می${ZWNJ}خواهم ক্${ZWJ}ষ`, lang: 'fa' }]);

      const rendered = allText(result);
      expect(rendered).toContain('## Seattle');
      expect(rendered).toContain(`می${ZWNJ}خواهم ক্${ZWJ}ষ`);
      for (const char of [TAG_A, ZWSP, WORD_JOINER, BOM, SOFT_HYPHEN]) {
        expect(rendered).not.toContain(char);
      }
    });

    it('prints a URL held in a name as written, as structuredContent carries it', async () => {
      serve({
        ...GET_SEATTLE_BODY,
        name: 'Seattle https://example.com',
        toponymName: 'Seattle www.example.com',
      });
      const result = await run({ geonameId: '5809844' });
      expect(placeOf(result).name).toBe('Seattle https://example.com');
      const rendered = textOf(result);
      expect(rendered).toContain('## Seattle https://example.com\n');
      expect(rendered).toContain('- **Toponym name:** Seattle www.example.com\n');
      expect(rendered).toContain('- **Wikipedia:** https://en.wikipedia.org/wiki/Seattle');
    });
  });
});
