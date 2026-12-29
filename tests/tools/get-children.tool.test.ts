/**
 * @fileoverview geonames_get_children: input normalization and blank-as-unset, the request
 * each tree sends, row mapping, local paging and name filtering, every notice, the miss and
 * leaf results, the tourism and dependency comparison with the administrative list (its
 * requests per call sequence and its whole-list semantics), the declared error contracts on
 * the wire, the required enrichment on the zero-result and under-cap pages, upstream failure
 * classes, and format() parity with structuredContent.
 * @module tests/tools/get-children.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getChildrenTool } from '@/mcp-server/tools/definitions/get-children.tool.js';
import { getGeoNamesService, initGeoNamesService } from '@/services/geonames/geonames-service.js';
import {
  declaredError,
  expectDeclaredError,
  expectInOrder,
} from '../fixtures/contract-assertions.js';
import {
  BASE_URL,
  brokenStreamResponse,
  CALLER_USERNAME,
  CHILDREN_CANARIES_TOURISM_BG_BODY,
  CHILDREN_ENGLAND_BODY,
  CHILDREN_JAPAN_JA_BODY,
  CHILDREN_OVERFLOW_BODY,
  EMPTY_GEONAMES_BODY,
  jsonResponse,
  quotaMessage,
  SERVER_USERNAME,
  statusEnvelope,
  textResponse,
} from '../fixtures/geonames-upstream.js';
import {
  CHILDREN_CANARIES_PROVINCES_BODY,
  CHILDREN_CANARIES_TOURISM_BODY,
  CHILDREN_CASTILLA_Y_LEON_PROVINCES_BODY,
  CHILDREN_SPAIN_REGIONS_BODY,
  CHILDREN_SPARSE_BODY,
  CHILDREN_UK_COUNTRIES_BODY,
  CHILDREN_UK_DEPENDENCIES_BODY,
  CHILDREN_US_STATES_BODY,
  childrenBody,
} from '../fixtures/geonames-upstream-spatial.js';
import {
  allText,
  errorOf,
  headingLines,
  inertCreatePacer,
  installService,
  paramsOf,
  requestedUrls,
  sheddingCreatePacer,
  successOf,
  tableRows,
  textOf,
  wire,
} from '../fixtures/service-harness.js';

type Input = Parameters<typeof runToolContract<typeof getChildrenTool>>[1];

interface Child {
  adminCode1?: string;
  adminName1?: string;
  countryCode?: string;
  featureClass?: string;
  featureCode?: string;
  featureName?: string;
  geonameId: number;
  iso3166_2?: string;
  lat?: number;
  lng?: number;
  name: string;
  population?: number;
  toponymName: string;
}

interface Page {
  cap: number;
  children: Child[];
  found: boolean;
  guidance?: string;
  hierarchy: string;
  nextOffset?: number;
  notice?: string;
  parentGeonameId: number;
  sameAsAdministrative?: boolean;
  shown: number;
  totalCount: number;
  truncated: boolean;
}

const run = (input: unknown) => runToolContract(getChildrenTool, input as Input);

const US = '6252001';

/** Serves `body` for every `childrenJSON` call; returns the fetch fake. */
const serve = (body: unknown = CHILDREN_US_STATES_BODY, status = 200) =>
  installService({ childrenJSON: () => jsonResponse(body, status) });

/** `<geonameId> <tree>` of a `childrenJSON` request; no `hierarchy` param is the administrative tree. */
const treeOf = (url: URL) =>
  `${url.searchParams.get('geonameId')} ${url.searchParams.get('hierarchy') ?? 'administrative'}`;

/**
 * Serves each `childrenJSON` call from `bodies` by parent and tree (`'2510769 dependency'`);
 * a request for a pair with no body fails the call loudly. Returns the fetch fake.
 */
const serveTrees = (bodies: Record<string, unknown>) =>
  installService({
    childrenJSON: (url) => {
      const body = bodies[treeOf(url)];
      if (body === undefined) throw new Error(`no childrenJSON body for ${treeOf(url)}`);
      return jsonResponse(body);
    },
  });

/** The parent and tree of every upstream request, in order. */
const treesSent = (fetchFake: ReturnType<typeof serve>) => requestedUrls(fetchFake).map(treeOf);

const SPAIN = '2510769';
const UK = '2635167';
const CANARIES = '2593110';
const CASTILLA_Y_LEON = '3336900';
const MALLORCA = '2514239';

/** The trees GeoNames holds for the parents above, with its fallback answers filled in. */
const TREES = {
  [`${SPAIN} administrative`]: CHILDREN_SPAIN_REGIONS_BODY,
  [`${SPAIN} dependency`]: CHILDREN_SPAIN_REGIONS_BODY,
  [`${UK} administrative`]: CHILDREN_UK_COUNTRIES_BODY,
  [`${UK} tourism`]: CHILDREN_UK_COUNTRIES_BODY,
  [`${UK} dependency`]: CHILDREN_UK_DEPENDENCIES_BODY,
  [`${CANARIES} administrative`]: CHILDREN_CANARIES_PROVINCES_BODY,
  [`${CANARIES} tourism`]: CHILDREN_CANARIES_TOURISM_BODY,
  [`${CASTILLA_Y_LEON} administrative`]: CHILDREN_CASTILLA_Y_LEON_PROVINCES_BODY,
  [`${CASTILLA_Y_LEON} tourism`]: CHILDREN_CASTILLA_Y_LEON_PROVINCES_BODY,
  [`${MALLORCA} administrative`]: EMPTY_GEONAMES_BODY,
  [`${MALLORCA} tourism`]: childrenBody(53),
};

const page = (result: Parameters<typeof successOf>[0]) => successOf<Page>(result);

/** Request params of the n-th upstream call, minus `username`. */
const sent = (fetchFake: ReturnType<typeof serve>, n = 0) =>
  paramsOf(requestedUrls(fetchFake)[n] as URL);

afterEach(() => {
  getGeoNamesService().dispose();
  vi.useRealTimers();
});

describe('input normalization', () => {
  beforeEach(() => {
    serve();
  });

  it('requires a geonameId', async () => {
    const error = errorOf(await run({}));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
  });

  it.each(['', '  ', '0', '-5', 'abc', '12345678901', '01', '6252001.5'])(
    'rejects geonameId %j before any request',
    async (geonameId) => {
      const fetchFake = serve();
      const error = errorOf(await run({ geonameId }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it.each([
    [` ${US} `, US],
    [`https://www.geonames.org/${US}/united-states.html`, US],
    [`http://geonames.org/${US}`, US],
    [`https://sws.geonames.org/${US}/`, US],
    [6252001, US],
  ])('reduces geonameId %j to %s', async (geonameId, expected) => {
    const fetchFake = serve();
    const result = page(await run({ geonameId }));
    expect(result.parentGeonameId).toBe(Number(expected));
    expect(sent(fetchFake)).toContainEqual(['geonameId', expected]);
  });

  it.each(['  ', ''])('reads a blank hierarchy (%j) as the administrative tree', async (blank) => {
    const fetchFake = serve();
    const result = page(await run({ geonameId: US, hierarchy: blank }));
    expect(result.hierarchy).toBe('administrative');
    expect(sent(fetchFake).map(([name]) => name)).not.toContain('hierarchy');
  });

  it.each(['2147483648', 2147483648])(
    'rejects geonameId %j, past 2147483647, with a message naming the limit and no request',
    async (geonameId) => {
      const fetchFake = serve();
      const error = errorOf(await run({ geonameId }));
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.message).toContain('geonameId: Must be at most 2147483647');
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('names the id limit in the parent geonameId description', () => {
    expect(getChildrenTool.input.shape.geonameId.description).toContain('up to 2147483647');
  });

  it.each([
    ['Tourism', 'tourism', CANARIES],
    ['DEPENDENCY', 'dependency', UK],
    ['Administrative', 'administrative', CANARIES],
  ])('reads hierarchy %j in any case as %s', async (hierarchy, expected, geonameId) => {
    const fetchFake = serveTrees(TREES);
    expect(page(await run({ geonameId, hierarchy })).hierarchy).toBe(expected);
    if (expected !== 'administrative') {
      expect(sent(fetchFake)).toContainEqual(['hierarchy', expected]);
    }
  });

  it('rejects an unknown hierarchy', async () => {
    const error = errorOf(await run({ geonameId: US, hierarchy: 'political' }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['hierarchy'] })]);
  });

  it.each(['geography', 'GEOGRAPHY', 'Geography'])(
    'rejects hierarchy %j, a tree GeoNames holds no edges for, before any request',
    async (hierarchy) => {
      const fetchFake = serve();
      const error = errorOf(await run({ geonameId: '1819730', hierarchy }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['hierarchy'] })]);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('offers the administrative, tourism, and dependency trees and no other', () => {
    expect(getChildrenTool.output.shape.hierarchy.options).toEqual([
      'administrative',
      'tourism',
      'dependency',
    ]);
  });

  it('describes the fallback, the comparison credit, and the class L and T children', () => {
    for (const text of [
      getChildrenTool.description,
      getChildrenTool.input.shape.hierarchy.description,
    ]) {
      expect(text).toContain('sameAsAdministrative');
      expect(text).toContain('1 more credit');
      expect(text).toContain('class L');
      expect(text).toContain('class T');
      expect(text).not.toContain('geography');
    }
    expect(getChildrenTool.description).not.toContain('Only admin divisions and populated places');
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'many', true, { value: 5 }])(
    'rejects limit %j before any request',
    async (limit) => {
      const fetchFake = serve();
      const error = errorOf(await run({ geonameId: US, limit }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it.each([-1, 0.5, 'next'])('rejects offset %j', async (offset) => {
    const error = errorOf(await run({ geonameId: US, offset }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it('accepts limit 1, 1000, and 1001, applying at most 1000', async () => {
    expect(page(await run({ geonameId: US, limit: 1 })).cap).toBe(1);
    expect(page(await run({ geonameId: US, limit: 1000 })).cap).toBe(1000);
    expect(page(await run({ geonameId: US, limit: 1001 })).cap).toBe(1000);
  });

  it('describes the 1,000 cap and the default with no upper ceiling', () => {
    expect(getChildrenTool.input.shape.limit.description).toBe(
      'Maximum entries to return, at least 1. This tool returns at most 1,000 per call: a larger limit is held to 1,000, and the notice says so when more entries remain. Default 100.',
    );
  });

  it.each(['', null])('reads an empty or null limit and offset (%j) as unset', async (blank) => {
    const result = page(await run({ geonameId: US, limit: blank, offset: blank }));
    expect(result.cap).toBe(100);
    expect(result.children).toHaveLength(6);
  });

  it('accepts canonical numeric strings on limit and offset and rejects whitespace or non-canonical forms', async () => {
    expect(page(await run({ geonameId: US, limit: '2', offset: '1' }))).toMatchObject({
      cap: 2,
      shown: 2,
    });
    expect(page(await run({ geonameId: US, limit: ' 2 ', offset: ' 1 ' }))).toMatchObject({
      cap: 2,
      shown: 2,
    });
    for (const bad of [' ', '  ', '\t\n', '5.5', '05', '5 km', '1e3', '0x10', '-0', '1.50']) {
      expect(errorOf(await run({ geonameId: US, limit: bad })).code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
      expect(errorOf(await run({ geonameId: US, offset: bad })).code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
    }
  });

  it.each(['', ' \t '])('reads a blank nameContains (%j) as unset', async (blank) => {
    const result = page(await run({ geonameId: US, nameContains: blank }));
    expect(result.totalCount).toBe(6);
    expect(result.notice).toBeUndefined();
  });

  it('rejects a nameContains over 100 characters', async () => {
    const error = errorOf(await run({ geonameId: US, nameContains: 'a'.repeat(101) }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it.each(['two words', 'x'.repeat(65)])(
    'rejects geonamesUsername %j',
    async (geonamesUsername) => {
      const result = await run({ geonameId: US, geonamesUsername });
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(JSON.stringify(result)).not.toContain('two words');
    },
  );
});

describe('the upstream request', () => {
  it('asks for up to 1,000 rows of the administrative tree with the server account', async () => {
    const fetchFake = serve();
    await run({ geonameId: US });
    expect(requestedUrls(fetchFake)).toHaveLength(1);
    expect(requestedUrls(fetchFake)[0]?.pathname).toBe('/childrenJSON');
    expect(sent(fetchFake)).toEqual([
      ['geonameId', US],
      ['maxRows', '1000'],
    ]);
    expect(requestedUrls(fetchFake)[0]?.searchParams.get('username')).toBe(SERVER_USERNAME);
  });

  it.each(['tourism', 'dependency'])('sends hierarchy %s', async (hierarchy) => {
    const fetchFake = serve();
    expect(page(await run({ geonameId: US, hierarchy })).hierarchy).toBe(hierarchy);
    expect(sent(fetchFake)).toContainEqual(['hierarchy', hierarchy]);
  });

  it('never sends paging or filter inputs upstream', async () => {
    const fetchFake = serve();
    await run({ geonameId: US, limit: 2, offset: 1, nameContains: 'wash' });
    expect(sent(fetchFake).map(([name]) => name)).toEqual(['geonameId', 'maxRows']);
  });

  it.each([
    ['geonamesUsername', { geonamesUsername: CALLER_USERNAME }],
    ['username alias', { username: CALLER_USERNAME }],
  ])('spends the caller account through %s', async (_label, extra) => {
    const fetchFake = serve();
    const result = await run({ geonameId: US, ...extra });
    expect(requestedUrls(fetchFake)[0]?.searchParams.get('username')).toBe(CALLER_USERNAME);
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });

  it.each(['', '   '])(
    'falls back to the server account for a blank username %j',
    async (blank) => {
      const fetchFake = serve();
      await run({ geonameId: US, geonamesUsername: blank });
      expect(requestedUrls(fetchFake)[0]?.searchParams.get('username')).toBe(SERVER_USERNAME);
    },
  );

  it('fetches once per parent and tree, then pages and filters from the cache', async () => {
    const fetchFake = serve();
    await run({ geonameId: US });
    await run({ geonameId: US, limit: 2, offset: 2 });
    await run({ geonameId: US, nameContains: 'oregon' });
    expect(fetchFake).toHaveBeenCalledTimes(1);
    await run({ geonameId: US, hierarchy: 'tourism' });
    await run({ geonameId: '2510769' });
    expect(fetchFake).toHaveBeenCalledTimes(3);
  });

  it('serves a cached list to a caller whose own account GeoNames would reject', async () => {
    const answers = [jsonResponse(CHILDREN_US_STATES_BODY)];
    const fetchFake = installService({
      childrenJSON: () =>
        answers.shift() ?? jsonResponse(statusEnvelope(10, 'user does not exist.'), 401),
    });
    await run({ geonameId: US });
    const result = page(await run({ geonameId: US, geonamesUsername: CALLER_USERNAME }));
    expect(result.children).toHaveLength(6);
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });
});

describe('nameLanguage', () => {
  it('sends lang when set, localizes name and adminName1, keeps toponymName default, and matches nameContains on either', async () => {
    const fetchFake = serve(CHILDREN_JAPAN_JA_BODY);
    const allJa = page(await run({ geonameId: '1861060', nameLanguage: 'JA' }));
    expect(sent(fetchFake)).toEqual([
      ['geonameId', '1861060'],
      ['maxRows', '1000'],
      ['lang', 'ja'],
    ]);
    expect(allJa.children[0]).toMatchObject({
      geonameId: 2112518,
      name: '岩手県',
      toponymName: 'Iwate',
      adminName1: '岩手県',
    });

    // Cached under normalized 'ja', and nameContains matches either localized name or default toponymName
    const byJapanese = page(
      await run({ geonameId: '1861060', nameLanguage: 'ja', nameContains: '長崎' }),
    );
    expect(byJapanese.children.map((c) => c.geonameId)).toEqual([1856156]);
    const byToponym = page(
      await run({ geonameId: '1861060', nameLanguage: 'ja', nameContains: 'iwate' }),
    );
    expect(byToponym.children.map((c) => c.geonameId)).toEqual([2112518]);
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it('trims fcodeName trailing space under lang=bg', async () => {
    const fetchFake = installService({
      childrenJSON: (url) =>
        url.searchParams.get('hierarchy') === 'tourism'
          ? jsonResponse(CHILDREN_CANARIES_TOURISM_BG_BODY)
          : jsonResponse(CHILDREN_CANARIES_PROVINCES_BODY),
    });
    const result = page(
      await run({ geonameId: CANARIES, hierarchy: 'tourism', nameLanguage: 'bg' }),
    );
    expect(result.children[0]?.featureName).toBe('остров');
    expect(result.children[1]).toMatchObject({
      name: 'Гомера',
      toponymName: 'La Gomera',
      featureName: 'остров',
    });
    expect(result.sameAsAdministrative).toBe(false);
    expect(fetchFake).toHaveBeenCalledTimes(2);
  });

  it('omits lang on the secondary administrative comparison fetch and reuses one cached administrative list across languages', async () => {
    const fetchFake = installService({
      childrenJSON: (url) => {
        const hierarchy = url.searchParams.get('hierarchy');
        if (hierarchy === 'tourism') return jsonResponse(CHILDREN_CANARIES_TOURISM_BODY);
        return jsonResponse(CHILDREN_CANARIES_PROVINCES_BODY);
      },
    });
    const ja = page(await run({ geonameId: CANARIES, hierarchy: 'tourism', nameLanguage: 'ja' }));
    const fr = page(await run({ geonameId: CANARIES, hierarchy: 'tourism', nameLanguage: 'fr' }));
    const local = page(
      await run({
        geonameId: CANARIES,
        hierarchy: 'tourism',
        nameLanguage: 'local',
        nameContains: 'tenerife',
      }),
    );
    expect(ja.sameAsAdministrative).toBe(false);
    expect(fr.sameAsAdministrative).toBe(false);
    expect(local.sameAsAdministrative).toBe(false);
    expect(local.children).toHaveLength(1);

    // Exactly 4 upstream calls: tourism(ja), administrative(no lang), tourism(fr), tourism(local)
    const calls = requestedUrls(fetchFake).map((url) => paramsOf(url));
    expect(calls).toEqual([
      [
        ['geonameId', CANARIES],
        ['maxRows', '1000'],
        ['hierarchy', 'tourism'],
        ['lang', 'ja'],
      ],
      [
        ['geonameId', CANARIES],
        ['maxRows', '1000'],
      ],
      [
        ['geonameId', CANARIES],
        ['maxRows', '1000'],
        ['hierarchy', 'tourism'],
        ['lang', 'fr'],
      ],
      [
        ['geonameId', CANARIES],
        ['maxRows', '1000'],
        ['hierarchy', 'tourism'],
        ['lang', 'local'],
      ],
    ]);
  });

  it('reuses the unlocalized administrative cache across languages for dependency matching administrative', async () => {
    const fetchFake = installService({
      childrenJSON: () => jsonResponse(CHILDREN_US_STATES_BODY),
    });
    const ja = page(await run({ geonameId: US, hierarchy: 'dependency', nameLanguage: 'ja' }));
    const fr = page(await run({ geonameId: US, hierarchy: 'dependency', nameLanguage: 'fr' }));
    expect(ja.sameAsAdministrative).toBe(true);
    expect(fr.sameAsAdministrative).toBe(true);
    const calls = requestedUrls(fetchFake).map((url) => paramsOf(url));
    expect(calls).toEqual([
      [
        ['geonameId', US],
        ['maxRows', '1000'],
        ['hierarchy', 'dependency'],
        ['lang', 'ja'],
      ],
      [
        ['geonameId', US],
        ['maxRows', '1000'],
      ],
      [
        ['geonameId', US],
        ['maxRows', '1000'],
        ['hierarchy', 'dependency'],
        ['lang', 'fr'],
      ],
    ]);
  });

  it('reads blank nameLanguage as unset and rejects invalid values before any request', async () => {
    const fetchFake = serve();
    await run({ geonameId: US, nameLanguage: '   ' });
    expect(sent(fetchFake)).toEqual([
      ['geonameId', US],
      ['maxRows', '1000'],
    ]);
    for (const bad of ['zh-CN', 'pt-BR', '123', 'abcd', 'fr;x']) {
      expect(errorOf(await run({ geonameId: US, nameLanguage: bad })).code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
    }
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });
});

describe('rows', () => {
  it('maps each child, keeping the fields the tool declares and dropping the rest', async () => {
    serve();
    const result = page(await run({ geonameId: US }));
    expect(result).toMatchObject({
      found: true,
      parentGeonameId: 6252001,
      hierarchy: 'administrative',
    });
    expect(result).not.toHaveProperty('guidance');
    expect(result.children[0]).toEqual({
      geonameId: 5815135,
      name: 'Washington',
      toponymName: 'Washington',
      lat: 47.50012,
      lng: -120.50147,
      featureClass: 'A',
      featureCode: 'ADM1',
      featureName: 'first-order administrative division',
      countryCode: 'US',
      adminCode1: 'WA',
      adminName1: 'Washington',
      iso3166_2: 'WA',
      population: 6724540,
    });
    for (const child of result.children) {
      expect(child).not.toHaveProperty('countryName');
      expect(child).not.toHaveProperty('countryGeonameId');
      expect(child).not.toHaveProperty('featureClassName');
      expect(child).not.toHaveProperty('distanceInKm');
    }
  });

  it('keeps GeoNames order and parses string coordinates to numbers', async () => {
    serve();
    const result = page(await run({ geonameId: US }));
    expect(result.children.map((child) => child.name)).toEqual([
      'Washington',
      'Oregon',
      'California',
      'Idaho',
      'Montana',
      'Nevada',
    ]);
    expect(result.children.every((child) => typeof child.lat === 'number')).toBe(true);
  });

  it('leaves out every field GeoNames did not send, and drops placeholder populations', async () => {
    serve(CHILDREN_SPARSE_BODY);
    const result = page(await run({ geonameId: '2988507' }));
    expect(result.children).toEqual([
      { geonameId: 6618620, name: 'Paris 04', toponymName: 'Paris 04' },
    ]);
    serveTrees(TREES);
    const tourism = page(await run({ geonameId: CANARIES, hierarchy: 'tourism' }));
    expect(tourism.children[0]).not.toHaveProperty('population');
    expect(tourism.children[1]).not.toHaveProperty('countryCode');
  });

  it('echoes the tree that was descended', async () => {
    serveTrees(TREES);
    const result = page(await run({ geonameId: CANARIES, hierarchy: 'tourism' }));
    expect(result).toMatchObject({ hierarchy: 'tourism', parentGeonameId: 2593110, totalCount: 2 });
  });
});

describe('paging', () => {
  beforeEach(() => {
    serve(childrenBody(5));
  });

  it('pages locally and reports where the next page starts', async () => {
    const first = page(await run({ geonameId: US, limit: 2 }));
    expect(first.children.map((child) => child.name)).toEqual(['Child 1', 'Child 2']);
    expect(first).toMatchObject({
      nextOffset: 2,
      truncated: true,
      shown: 2,
      cap: 2,
      totalCount: 5,
      notice: expect.stringContaining('3 more children'),
    });
    const last = page(await run({ geonameId: US, limit: 2, offset: 4 }));
    expect(last.children.map((child) => child.name)).toEqual(['Child 5']);
    expect(last).not.toHaveProperty('nextOffset');
    expect(last).toMatchObject({ truncated: false, shown: 1, cap: 2, totalCount: 5 });
    expect(last.notice).toBeUndefined();
  });

  it('uses the singular for one remaining child', async () => {
    const result = page(await run({ geonameId: US, limit: 4 }));
    expectInOrder(result.notice, ['1 more child', 'offset 4']);
    expect(result.nextOffset).toBe(4);
  });

  it('walks every child exactly once through nextOffset', async () => {
    const seen: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const result: Page = page(await run({ geonameId: US, limit: 2, offset }));
      seen.push(...result.children.map((child) => child.name));
      offset = result.nextOffset;
    }
    expect(seen).toEqual(['Child 1', 'Child 2', 'Child 3', 'Child 4', 'Child 5']);
  });

  it('is not truncated when the limit covers the whole list', async () => {
    const result = page(await run({ geonameId: US, limit: 5 }));
    expect(result).toMatchObject({ truncated: false, shown: 5, totalCount: 5 });
    expect(result).not.toHaveProperty('nextOffset');
    expect(result.notice).toBeUndefined();
  });

  it('reports an offset past the end with a recoverable notice', async () => {
    const result = page(await run({ geonameId: US, offset: 5 }));
    expect(result.children).toEqual([]);
    expect(result).toMatchObject({ found: true, totalCount: 5, shown: 0, truncated: false });
    expect(result).not.toHaveProperty('nextOffset');
    expectInOrder(result.notice, ['offset 5', 'past the last child', 'smaller offset']);
  });

  it('counts matches, not children, when the offset runs past a filtered list', async () => {
    const result = page(await run({ geonameId: US, nameContains: 'child 1', offset: 3 }));
    expectInOrder(result.notice, ['offset 3', 'past the last child', 'smaller offset']);
    expect(result.totalCount).toBe(1);
  });
});

describe('a limit above the 1,000 cap', () => {
  const CLAMP = (requested: number) =>
    `limit ${requested} was capped at 1000, the most this tool returns per call.`;

  it.each([1001, 1500])(
    'holds limit %i to 1000, returns cap 1000, and names the clamp before the next offset',
    async (limit) => {
      serve(childrenBody(1050));
      const result = await run({ geonameId: US, limit });
      const data = page(result);
      expect(data.children).toHaveLength(1000);
      expect(data.children.at(-1)?.name).toBe('Child 1000');
      expect(data).toMatchObject({
        cap: 1000,
        shown: 1000,
        totalCount: 1050,
        truncated: true,
        nextOffset: 1000,
        notice: `${CLAMP(limit)} 50 more children; call again with offset 1000.`,
      });
      const text = allText(result);
      expect(text.slice(text.lastIndexOf('\n'))).toBe(
        `\n> ${CLAMP(limit)} 50 more children; call again with offset 1000.`,
      );
    },
  );

  it('applies limit 1000 as given, with no clamp fragment', async () => {
    serve(childrenBody(1050));
    const result = page(await run({ geonameId: US, limit: 1000 }));
    expect(result).toMatchObject({ cap: 1000, shown: 1000, truncated: true });
    expect(result.notice).toBe('50 more children; call again with offset 1000.');
  });

  it('returns all 1,000 fetched children on one page, disclosing only the upstream fetch cap', async () => {
    serve(childrenBody(1000, 1500));
    const result = page(await run({ geonameId: US, limit: 1001 }));
    expect(result).toMatchObject({ cap: 1000, shown: 1000, totalCount: 1000, truncated: false });
    expect(result).not.toHaveProperty('nextOffset');
    expect(result.notice).toBe(
      "GeoNames lists 1,500 children but returns at most 1,000 per parent; narrow with geonames_search_places using featureCodes, the parent's country in countries, and its admin codes (adminLevels of geonames_get_place).",
    );
  });

  it('walks a clamped list in two pages, the last with no clamp fragment', async () => {
    serve(childrenBody(1050));
    const first = page(await run({ geonameId: US, limit: 1500 }));
    const last = page(await run({ geonameId: US, limit: 1500, offset: first.nextOffset }));
    expect(last.children).toHaveLength(50);
    expect([...first.children, ...last.children].map((child) => child.name)).toEqual(
      Array.from({ length: 1050 }, (_, index) => `Child ${index + 1}`),
    );
    expect(last).toMatchObject({ cap: 1000, shown: 50, truncated: false });
    expect(last).not.toHaveProperty('nextOffset');
    expect(last.notice).toBeUndefined();
  });

  it('says nothing of the clamp when every child fits', async () => {
    serve();
    const result = await run({ geonameId: US, limit: 1500 });
    expect(page(result)).toMatchObject({ cap: 1000, shown: 6, truncated: false });
    expect(page(result).notice).toBeUndefined();
    expect(allText(result)).not.toContain('capped');
  });

  it('says nothing of the clamp on a leaf, a no-match, or a past-the-end page', async () => {
    serve(EMPTY_GEONAMES_BODY);
    const leaf = page(await run({ geonameId: US, limit: 1500 }));
    expect(leaf.notice).toBe(
      "This feature has no children in the administrative tree. Try hierarchy tourism or dependency, or search inside it with geonames_search_places: an admin division by its country in countries and its admin codes (adminLevels of geonames_get_place), which match exactly, and a place that is not a division with a boundingBox. If the admin-code search returns only the division itself, GeoNames files nothing else under that code: search the division's boundingBox (geonames_get_place) instead, which also takes in neighboring areas.",
    );
    serve(childrenBody(853));
    const none = page(await run({ geonameId: US, nameContains: 'zzzqq', limit: 1500 }));
    expect(none.notice).toBe(
      'No child name contains "zzzqq" among 853; call again without nameContains to browse them all.',
    );
    const past = page(await run({ geonameId: US, limit: 1500, offset: 900 }));
    expect(past.notice).toBe(
      'offset 900 is past the last child (853); call again with a smaller offset.',
    );
    for (const result of [leaf, none, past]) expect(result.cap).toBe(1000);
  });

  it('puts the clamp after the fallback fragment and ahead of the paging and fetch-cap fragments', async () => {
    serveTrees({
      [`${UK} tourism`]: childrenBody(1050, 1500),
      [`${UK} administrative`]: childrenBody(1050, 1500),
    });
    const result = await run({ geonameId: UK, hierarchy: 'tourism', limit: 1200 });
    expect(page(result)).toMatchObject({
      sameAsAdministrative: true,
      cap: 1000,
      shown: 1000,
      nextOffset: 1000,
    });
    const notice = `These are the same children as the administrative tree's. GeoNames answers with the administrative children when a feature has no tourism tree, so this feature most likely has none; a real tourism tree can also match its administrative children. ${CLAMP(1200)} 50 more children; call again with offset 1000. GeoNames lists 1,500 children but returns at most 1,000 per parent; narrow with geonames_search_places using featureCodes, the parent's country in countries, and its admin codes (adminLevels of geonames_get_place).`;
    expect(page(result).notice).toBe(notice);
    const text = allText(result);
    expect(text.slice(text.lastIndexOf('\n'))).toBe(`\n> ${notice}`);
  });
});

describe('nameContains', () => {
  it('matches every word against name or toponym name, ignoring case, accents, and punctuation', async () => {
    serve({
      totalResultsCount: 3,
      geonames: [
        { geonameId: 1, name: 'Île-de-France', toponymName: 'Île-de-France' },
        { geonameId: 2, name: 'Paris 04', toponymName: 'Paris 4e Arrondissement' },
        { geonameId: 3, name: 'Lyon', toponymName: 'Lyon' },
      ],
    });
    const names = async (nameContains: string) =>
      page(await run({ geonameId: '3017382', nameContains })).children.map((child) => child.name);
    expect(await names('ile de FRANCE')).toEqual(['Île-de-France']);
    expect(await names('arrondissement')).toEqual(['Paris 04']);
    expect(await names('paris 04')).toEqual(['Paris 04']);
    expect(await names('paris lyon')).toEqual([]);
  });

  it('reports totalCount after the filter and pages the filtered list', async () => {
    serve(childrenBody(25));
    const first = page(await run({ geonameId: US, nameContains: 'child 2', limit: 3 }));
    expect(first.totalCount).toBe(8);
    expect(first.children.map((child) => child.name)).toEqual(['Child 2', 'Child 12', 'Child 20']);
    expect(first.nextOffset).toBe(3);
    expectInOrder(first.notice, ['5 more children', 'offset 3']);
  });

  it('names the filter and the unfiltered size when nothing matches', async () => {
    serve();
    const result = page(await run({ geonameId: US, nameContains: 'zzzqq' }));
    expect(result.children).toEqual([]);
    expect(result).toMatchObject({ found: true, totalCount: 0, shown: 0, truncated: false });
    expectInOrder(result.notice, ['"zzzqq"', 'among 6', 'without nameContains']);
  });

  it('carries the filter raw in structuredContent and markdown-inert in content[]', async () => {
    serve();
    const hostile = 'q[x](http://e.test) <b>\r\n## Heading\n> quote';
    const result = await run({ geonameId: US, nameContains: hostile });
    expect(page(result).notice).toBe(
      `No child name contains "${hostile}" among 6; call again without nameContains to browse them all.`,
    );
    const text = allText(result);
    expect(text.slice(text.lastIndexOf('\n'))).toBe(
      '\n> No child name contains "q\\[x\\](http://e.test) &lt;b&gt;  ## Heading &gt; quote" among 6; call again without nameContains to browse them all.',
    );
    expect(headingLines(text)).toEqual([
      `## GeoNames children of geonameId ${US} (administrative tree)`,
    ]);
    expect(text.split('\n').filter((line) => line.startsWith('>'))).toHaveLength(1);
    expect(text).not.toContain('<b>');
  });

  it.each(['!!!', '😀', '​'])(
    'fails nameContains %j, which has no letter or digit, before any request',
    async (nameContains) => {
      const fetchFake = installService(
        { childrenJSON: () => jsonResponse(CHILDREN_US_STATES_BODY) },
        { server: false },
      );
      const result = await run({ geonameId: US, nameContains });
      const error = expectDeclaredError(getChildrenTool, result, 'name_contains_unsearchable');
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data?.recovery).toEqual({
        hint: 'Pass at least one letter or digit of the child name in nameContains, or omit nameContains to list every child.',
      });
      expect(allText(result)).toContain('Recovery: Pass at least one letter or digit');
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('keeps filtering on the word beside punctuation', async () => {
    serve();
    expect(
      page(await run({ geonameId: US, nameContains: 'oregon!' })).children.map(
        (child) => child.name,
      ),
    ).toEqual(['Oregon']);
  });

  it('says nameContains needs a letter or digit', () => {
    expect(getChildrenTool.input.shape.nameContains.description).toContain(
      'at least one letter or digit',
    );
  });
});

describe('leaves and misses', () => {
  it.each([
    ['an empty list', () => jsonResponse(EMPTY_GEONAMES_BODY)],
    ['status 15', () => jsonResponse(statusEnvelope(15, 'no children for 2643743'))],
  ])('treats %s as a found feature with no children', async (_label, respond) => {
    installService({ childrenJSON: respond });
    const result = page(await run({ geonameId: '2643743' }));
    expect(result).toMatchObject({
      found: true,
      parentGeonameId: 2643743,
      children: [],
      totalCount: 0,
      shown: 0,
      truncated: false,
      cap: 100,
    });
    expect(result).not.toHaveProperty('guidance');
    expectInOrder(result.notice, [
      'no children in the administrative tree',
      'hierarchy tourism or dependency',
      'geonames_search_places',
      'admin codes (adminLevels of geonames_get_place)',
      'not a division with a boundingBox',
    ]);
    expect(result.notice).not.toContain('geography');
  });

  it('routes the search inside a division to its admin codes in the description, keeping the box for a place that is not one', () => {
    expect(getChildrenTool.description).toContain(
      'For other feature types inside a country or admin division, use geonames_search_places with its country in countries and its admin codes (adminLevels of geonames_get_place), which match exactly; a boundingBox also takes in neighboring areas, so keep it for a place that is not a division.',
    );
    expect(getChildrenTool.description).not.toContain(
      'inside a place, use geonames_search_places with a boundingBox',
    );
  });

  it('does not send a leaf in another tree to the administrative tree, which is empty too', async () => {
    serve(EMPTY_GEONAMES_BODY);
    const result = page(await run({ geonameId: US, hierarchy: 'dependency' }));
    expectInOrder(result.notice, [
      'no children in the dependency tree, nor in the administrative tree',
      'hierarchy tourism',
      'admin codes (adminLevels of geonames_get_place)',
    ]);
    expect(result.notice).not.toContain('hierarchy administrative');
  });

  it('keeps the leaf notice ahead of a name filter that has nothing to filter', async () => {
    serve(EMPTY_GEONAMES_BODY);
    const result = page(await run({ geonameId: US, nameContains: 'x' }));
    expect(result.notice).toContain('This feature has no children in the administrative tree.');
    expect(result.notice).not.toContain('No child name contains');
  });

  it('caches a leaf, so a second look spends nothing', async () => {
    const fetchFake = serve(EMPTY_GEONAMES_BODY);
    await run({ geonameId: US });
    await run({ geonameId: US });
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it('reports an unknown id (status 11, HTTP 404) as found false with guidance', async () => {
    installService({
      childrenJSON: () =>
        jsonResponse(statusEnvelope(11, 'no toponym found for id 999999999'), 404),
    });
    const result = await run({ geonameId: '999999999', limit: 7 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      found: false,
      parentGeonameId: 999999999,
      hierarchy: 'administrative',
      guidance:
        'No GeoNames feature has geonameId 999999999. Find it with geonames_search_places or geonames_get_countries.',
      children: [],
      totalCount: 0,
      truncated: false,
      shown: 0,
      cap: 7,
    });
    expect(allText(result)).toContain('**Found:** false');
    expect(allText(result)).toContain('Find it with geonames_search_places');
  });

  it('closes a miss with the same total line as every other page', async () => {
    installService({
      childrenJSON: () => jsonResponse(statusEnvelope(11, 'no toponym found'), 404),
    });
    const text = allText(await run({ geonameId: '999999999' }));
    expect(text).toContain('**0 total**');
    expect(text).not.toContain('**totalCount:**');
  });

  it('does not cache a miss', async () => {
    const fetchFake = installService({
      childrenJSON: () => jsonResponse(statusEnvelope(11, 'no toponym found'), 404),
    });
    await run({ geonameId: '999999999' });
    await run({ geonameId: '999999999' });
    expect(fetchFake).toHaveBeenCalledTimes(2);
  });

  it('keeps found false for an unknown id even with nameContains, offset, and another tree', async () => {
    installService({
      childrenJSON: () => jsonResponse(statusEnvelope(11, 'no toponym found'), 404),
    });
    const result = page(
      await run({ geonameId: '999999999', hierarchy: 'tourism', nameContains: 'x', offset: 9 }),
    );
    expect(result).toMatchObject({ found: false, hierarchy: 'tourism', shown: 0, totalCount: 0 });
    expect(result).not.toHaveProperty('notice');
  });
});

describe('the administrative fallback in the tourism and dependency trees', () => {
  const FALLBACK = 'GeoNames answers with the administrative children when a feature has no';
  const names = (result: Page) => result.children.map((child) => child.name);

  it('an administrative call makes one request and carries no sameAsAdministrative', async () => {
    const fetchFake = serveTrees(TREES);
    const result = page(await run({ geonameId: SPAIN }));
    await run({ geonameId: SPAIN, limit: 1, offset: 2 });
    expect(treesSent(fetchFake)).toEqual([`${SPAIN} administrative`]);
    expect(result).not.toHaveProperty('sameAsAdministrative');
    expect(result.notice).toBeUndefined();
  });

  it.each([
    [SPAIN, 'dependency', ['Andalusia', 'Aragon', 'Asturias', 'Canary Islands']],
    [UK, 'tourism', ['England', 'Northern Ireland', 'Scotland', 'Wales']],
  ])(
    'keeps %s %s rows that are the administrative children and marks them',
    async (geonameId, hierarchy, expected) => {
      serveTrees(TREES);
      const result = await run({ geonameId, hierarchy });
      const data = page(result);
      expect(data).toMatchObject({ found: true, hierarchy, sameAsAdministrative: true });
      expect(names(data)).toEqual(expected);
      expect(data.totalCount).toBe(expected.length);
      expectInOrder(data.notice, [
        'same children as the administrative tree',
        `${FALLBACK} ${hierarchy} tree`,
      ]);
      expect(headingLines(textOf(result))).toEqual([
        `## GeoNames children of geonameId ${geonameId} (${hierarchy} tree: same as the administrative children, GeoNames' answer when a feature has no ${hierarchy} tree)`,
      ]);
      expect(textOf(result)).toContain('**Same as administrative children:** true');
      expect(allText(result)).toContain(data.notice ?? 'missing notice');
    },
  );

  it('keeps and marks a real tree that matches its administrative children (Castilla y León)', async () => {
    serveTrees(TREES);
    const data = page(await run({ geonameId: CASTILLA_Y_LEON, hierarchy: 'Tourism' }));
    expect(data.sameAsAdministrative).toBe(true);
    expect(names(data)).toEqual(['Avila', 'Leon', 'Province of Burgos']);
  });

  it.each([
    [UK, 'dependency', 3],
    [CANARIES, 'tourism', 2],
    [MALLORCA, 'tourism', 53],
  ])(
    'reports %s %s, a real tree, as not the administrative children',
    async (geonameId, hierarchy, count) => {
      serveTrees(TREES);
      const result = await run({ geonameId, hierarchy, limit: 500 });
      const data = page(result);
      expect(data).toMatchObject({
        found: true,
        hierarchy,
        sameAsAdministrative: false,
        totalCount: count,
      });
      expect(data.notice).toBeUndefined();
      expect(headingLines(textOf(result))).toEqual([
        `## GeoNames children of geonameId ${geonameId} (${hierarchy} tree)`,
      ]);
      expect(textOf(result)).toContain('**Same as administrative children:** false');
    },
  );

  describe('upstream requests', () => {
    it('reads the tree, then the administrative list', async () => {
      const fetchFake = serveTrees(TREES);
      await run({ geonameId: UK, hierarchy: 'tourism' });
      expect(treesSent(fetchFake)).toEqual([`${UK} tourism`, `${UK} administrative`]);
      expect(requestedUrls(fetchFake).map((url) => url.searchParams.get('maxRows'))).toEqual([
        '1000',
        '1000',
      ]);
    });

    it('spends one request on a tree after an administrative call for the same parent', async () => {
      const fetchFake = serveTrees(TREES);
      await run({ geonameId: UK });
      const data = page(await run({ geonameId: UK, hierarchy: 'tourism' }));
      expect(data.sameAsAdministrative).toBe(true);
      expect(treesSent(fetchFake)).toEqual([`${UK} administrative`, `${UK} tourism`]);
    });

    it('spends nothing on an administrative call after a tree call for the same parent', async () => {
      const fetchFake = serveTrees(TREES);
      await run({ geonameId: UK, hierarchy: 'dependency' });
      const data = page(await run({ geonameId: UK }));
      expect(data).not.toHaveProperty('sameAsAdministrative');
      expect(treesSent(fetchFake)).toEqual([`${UK} dependency`, `${UK} administrative`]);
    });

    it('spends nothing on a repeated tree call, and reads the administrative list once per parent', async () => {
      const fetchFake = serveTrees(TREES);
      await run({ geonameId: UK, hierarchy: 'tourism' });
      await run({ geonameId: UK, hierarchy: 'tourism', limit: 2 });
      await run({ geonameId: UK, hierarchy: 'dependency' });
      expect(treesSent(fetchFake)).toEqual([
        `${UK} tourism`,
        `${UK} administrative`,
        `${UK} dependency`,
      ]);
    });

    it('spends one request on an unknown id, which has no administrative list to compare', async () => {
      const fetchFake = installService({
        childrenJSON: () => jsonResponse(statusEnvelope(11, 'no toponym found'), 404),
      });
      const data = page(await run({ geonameId: '999999999', hierarchy: 'dependency' }));
      expect(data).toMatchObject({ found: false, hierarchy: 'dependency' });
      expect(data).not.toHaveProperty('sameAsAdministrative');
      expect(fetchFake).toHaveBeenCalledTimes(1);
    });

    it('fails with the comparison request, and a retry spends only that request', async () => {
      const answers = [jsonResponse(statusEnvelope(19, quotaMessage('hour', SERVER_USERNAME)))];
      const fetchFake = installService({
        childrenJSON: (url) =>
          url.searchParams.has('hierarchy')
            ? jsonResponse(CHILDREN_UK_COUNTRIES_BODY)
            : (answers.shift() ?? jsonResponse(CHILDREN_UK_COUNTRIES_BODY)),
      });
      const failed = await run({ geonameId: UK, hierarchy: 'tourism' });
      expectDeclaredError(getChildrenTool, failed, 'quota_exhausted');
      const data = page(await run({ geonameId: UK, hierarchy: 'tourism' }));
      expect(data.sameAsAdministrative).toBe(true);
      expect(treesSent(fetchFake)).toEqual([
        `${UK} tourism`,
        `${UK} administrative`,
        `${UK} administrative`,
      ]);
    });
  });

  describe('the comparison covers the whole cached lists, not the page', () => {
    const ADMIN = childrenBody(4);
    const serveTree = (tree: unknown) =>
      serveTrees({ [`${UK} administrative`]: ADMIN, [`${UK} tourism`]: tree });

    it.each([
      ['limit 1', { limit: 1 }],
      ['offset 2', { offset: 2 }],
      ['nameContains', { nameContains: 'child 3' }],
    ])('marks a matching tree whatever the page (%s)', async (_label, extra) => {
      serveTree(ADMIN);
      const data = page(await run({ geonameId: UK, hierarchy: 'tourism', ...extra }));
      expect(data.sameAsAdministrative).toBe(true);
      expect(data.notice).toContain(`${FALLBACK} tourism tree`);
    });

    it('puts the fallback fragment first, ahead of the offset fragment', async () => {
      serveTree(ADMIN);
      const data = page(await run({ geonameId: UK, hierarchy: 'tourism', offset: 9 }));
      expect(data.children).toEqual([]);
      expectInOrder(data.notice, [
        `${FALLBACK} tourism tree`,
        'offset 9 is past the last child (4)',
      ]);
    });

    it('puts the fallback fragment ahead of the paging fragment', async () => {
      serveTree(ADMIN);
      const data = page(await run({ geonameId: UK, hierarchy: 'tourism', limit: 3 }));
      expect(data.truncated).toBe(true);
      expectInOrder(data.notice, [`${FALLBACK} tourism tree`, '1 more child', 'offset 3']);
    });

    it('does not mark a tree whose page matches but whose full list holds one more child', async () => {
      serveTree(childrenBody(5));
      const data = page(
        await run({ geonameId: UK, hierarchy: 'tourism', nameContains: 'child 1', limit: 1 }),
      );
      expect(names(data)).toEqual(['Child 1']);
      expect(data.sameAsAdministrative).toBe(false);
      expect(data.notice).toBeUndefined();
    });

    it('does not mark a tree holding only some of the administrative children', async () => {
      serveTree(childrenBody(3));
      expect(page(await run({ geonameId: UK, hierarchy: 'tourism' })).sameAsAdministrative).toBe(
        false,
      );
    });

    it('marks the same children in another order', async () => {
      serveTree({ ...ADMIN, geonames: ADMIN.geonames.toReversed() });
      const data = page(await run({ geonameId: UK, hierarchy: 'tourism' }));
      expect(data.sameAsAdministrative).toBe(true);
      expect(names(data)).toEqual(['Child 4', 'Child 3', 'Child 2', 'Child 1']);
    });

    it.each([
      ['each list repeats a different id', [0, 0, 1], [0, 1, 1]],
      ['only the tree repeats one', [0, 0, 1], [0, 1]],
    ])(
      'does not mark lists that hold the same ids a different number of times (%s)',
      async (_label, tree, administrative) => {
        const rowsOf = (indexes: number[]) => ({
          totalResultsCount: 3,
          geonames: indexes.map((index) => ADMIN.geonames[index]),
        });
        serveTrees({
          [`${UK} administrative`]: rowsOf(administrative),
          [`${UK} tourism`]: rowsOf(tree),
        });
        expect(page(await run({ geonameId: UK, hierarchy: 'tourism' })).sameAsAdministrative).toBe(
          false,
        );
      },
    );

    it('compares the upstream totals at the 1,000-row cap', async () => {
      serveTrees({
        [`${UK} administrative`]: childrenBody(1000, 1500),
        [`${UK} tourism`]: childrenBody(1000, 1500),
        [`${SPAIN} administrative`]: childrenBody(1000, 1500),
        [`${SPAIN} dependency`]: childrenBody(1000, 1200),
      });
      const capped = page(await run({ geonameId: UK, hierarchy: 'tourism', limit: 500 }));
      expect(capped.sameAsAdministrative).toBe(true);
      expectInOrder(capped.notice, [
        `${FALLBACK} tourism tree`,
        '500 more children',
        '1,500 children',
        '1,000 per parent',
      ]);
      const differing = page(await run({ geonameId: SPAIN, hierarchy: 'dependency' }));
      expect(differing.sameAsAdministrative).toBe(false);
      expect(differing.notice).not.toContain(FALLBACK);
    });
  });

  it('compares each parent with its own administrative children while descending', async () => {
    const fetchFake = serveTrees({
      ...TREES,
      '2511174 tourism': EMPTY_GEONAMES_BODY,
    });
    const spain = page(await run({ geonameId: SPAIN }));
    const canaries = spain.children.find((child) => child.name === 'Canary Islands');
    const islands = page(await run({ geonameId: canaries?.geonameId, hierarchy: 'tourism' }));
    expect(islands.sameAsAdministrative).toBe(false);
    const tenerife = islands.children.find((child) => child.name === 'Tenerife');
    const leaf = page(await run({ geonameId: tenerife?.geonameId, hierarchy: 'tourism' }));
    expect(leaf).toMatchObject({ found: true, children: [] });
    expect(leaf).not.toHaveProperty('sameAsAdministrative');
    const dependency = page(await run({ geonameId: SPAIN, hierarchy: 'dependency' }));
    expect(dependency.sameAsAdministrative).toBe(true);
    expect(treesSent(fetchFake)).toEqual([
      `${SPAIN} administrative`,
      `${CANARIES} tourism`,
      `${CANARIES} administrative`,
      '2511174 tourism',
      `${SPAIN} dependency`,
    ]);
  });

  it.each([
    ['tourism', 'dependency'],
    ['dependency', 'tourism'],
  ])(
    'says an empty %s tree means no administrative children either, with no comparison request',
    async (hierarchy, other) => {
      const fetchFake = serve(EMPTY_GEONAMES_BODY);
      const result = await run({ geonameId: MALLORCA, hierarchy });
      const data = page(result);
      expect(data).toMatchObject({ found: true, children: [], totalCount: 0 });
      expect(data).not.toHaveProperty('sameAsAdministrative');
      expect(fetchFake).toHaveBeenCalledTimes(1);
      expectInOrder(data.notice, [
        `no children in the ${hierarchy} tree, nor in the administrative tree`,
        `${FALLBACK} ${hierarchy} tree`,
        `hierarchy ${other}`,
        'geonames_search_places',
      ]);
      expect(data.notice).not.toContain('hierarchy administrative');
      expect(textOf(result)).not.toContain('Same as administrative children');
    },
  );
});

describe('the 1,000-row fetch cap', () => {
  it('discloses an upstream total larger than the rows returned', async () => {
    serve(CHILDREN_OVERFLOW_BODY);
    const result = page(await run({ geonameId: '2635167' }));
    expect(result.children).toHaveLength(1);
    expect(result.totalCount).toBe(1);
    expect(result.truncated).toBe(false);
    expectInOrder(result.notice, ['1,500 children', '1,000 per parent', 'geonames_search_places']);
  });

  it('joins the cap fragment to the paging fragment, paging first', async () => {
    serve(childrenBody(4, 1500));
    const result = page(await run({ geonameId: '2635167', limit: 3 }));
    expect(result.truncated).toBe(true);
    expectInOrder(result.notice, [
      '1 more child',
      'offset 3',
      '1,500 children',
      '1,000 per parent',
    ]);
  });

  it('does not warn when the total equals the rows returned', async () => {
    serve(CHILDREN_ENGLAND_BODY);
    expect(page(await run({ geonameId: '6269513' })).notice).toBeUndefined();
  });
});

describe('enrichment on the production output path', () => {
  it('writes the neutral fields on a zero-result page (a leaf)', async () => {
    serve(EMPTY_GEONAMES_BODY);
    const result = await run({ geonameId: US, limit: 25 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      children: [],
      totalCount: 0,
      truncated: false,
      shown: 0,
      cap: 25,
      notice: expect.stringContaining('no children in the administrative tree'),
    });
    expect(allText(result)).toContain('**0 total**');
  });

  it('writes the neutral fields on a zero-result page (nameContains matched nothing)', async () => {
    serve();
    const result = await run({ geonameId: US, nameContains: 'zzzqq', limit: 9 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      truncated: false,
      shown: 0,
      cap: 9,
    });
  });

  it('writes the neutral fields on a zero-result page (found false)', async () => {
    installService({
      childrenJSON: () => jsonResponse(statusEnvelope(11, 'no toponym found'), 404),
    });
    const result = await run({ geonameId: '999999999', limit: 12 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      found: false,
      totalCount: 0,
      truncated: false,
      shown: 0,
      cap: 12,
    });
  });

  it('writes the fields on an under-cap page', async () => {
    serve();
    const result = await run({ geonameId: US });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      totalCount: 6,
      truncated: false,
      shown: 6,
      cap: 100,
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(allText(result)).toContain('**shown:** 6');
  });

  it('writes the fields on a truncated page', async () => {
    serve(childrenBody(30));
    const result = await run({ geonameId: US, limit: 10 });
    expect(result.structuredContent).toMatchObject({
      totalCount: 30,
      truncated: true,
      shown: 10,
      cap: 10,
      notice: expect.stringContaining('20 more children'),
    });
  });

  it.each([
    ['zero-result', EMPTY_GEONAMES_BODY, { totalCount: 0, shown: 0, truncated: false }],
    ['under-cap', CHILDREN_US_STATES_BODY, { totalCount: 6, shown: 6, truncated: false }],
    ['clamped', childrenBody(1050), { totalCount: 1050, shown: 1000, truncated: true }],
  ])('writes cap 1000 for limit 1500 on the %s page', async (_page, body, fields) => {
    serve(body);
    const result = await run({ geonameId: US, limit: 1500 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ...fields, cap: 1000 });
    expect(allText(result)).toMatch(/\n\*\*cap:\*\* 1000(\n|$)/);
  });

  it.each([
    ['a leaf', EMPTY_GEONAMES_BODY, {}],
    ['a truncated page past the 1,000-row fetch cap', childrenBody(4, 1500), { limit: 3 }],
    ['an offset past the end', childrenBody(5), { offset: 5 }],
  ])(
    'prints its own notice text for %s unchanged in the content[] trailer',
    async (_page, body, input) => {
      serve(body);
      const result = await run({ geonameId: US, ...input });
      const { notice } = page(result);
      expect(notice).toBeDefined();
      const text = allText(result);
      expect(text.slice(text.lastIndexOf('\n'))).toBe(`\n> ${notice}`);
    },
  );
});

describe('format()', () => {
  it('renders every child with the same id, name, and figures as structuredContent', async () => {
    serve();
    const result = await run({ geonameId: US });
    const data = page(result);
    const rendered = textOf(result);
    expect(rendered).toMatch(/^## GeoNames children of geonameId 6252001 \(administrative tree\)/);
    expect(rendered).toContain('**Found:** true');
    expect(rendered).toContain(
      '| geonameId | Name | Feature | Country | First-level division | Population | Lat, Lng |',
    );
    expect(tableRows(rendered)).toHaveLength(data.children.length + 2);
    for (const child of data.children) {
      expect(rendered).toContain(`| ${child.geonameId} | ${child.name} |`);
      expect(rendered).toContain(`${child.lat}, ${child.lng}`);
      expect(rendered).toContain((child.population ?? 0).toLocaleString('en-US'));
      expect(rendered).toContain(`ISO ${child.iso3166_2}`);
    }
    expect(rendered).toContain(
      '| 5815135 | Washington | ADM1 first-order administrative division (class A) | US | Washington (code WA) ISO WA | 6,724,540 | 47.50012, -120.50147 |',
    );
    expect(rendered).not.toContain('Next page');
  });

  it('puts the tree in the heading and the next-page line after a truncated page', async () => {
    serveTrees(TREES);
    const result = await run({ geonameId: CANARIES, hierarchy: 'tourism', limit: 1 });
    expect(textOf(result)).toContain('(tourism tree)');
    expect(textOf(result)).toContain('Next page: offset 1.');
    expect(page(result).nextOffset).toBe(1);
  });

  it('shows the toponym next to a name that differs from it', async () => {
    serve({
      totalResultsCount: 1,
      geonames: [{ geonameId: 1, name: 'Munich', toponymName: 'München' }],
    });
    const rendered = textOf(await run({ geonameId: '2951839' }));
    expect(rendered).toContain('| 1 | Munich (toponym: München) |');
  });

  it('shows Not available for every field a sparse child lacks', async () => {
    serve(CHILDREN_SPARSE_BODY);
    const rendered = textOf(await run({ geonameId: '2988507' }));
    expect(rendered).toContain(
      '| 6618620 | Paris 04 | Not available | Not available | Not available | Not available | Not available |',
    );
  });

  it('says so when the page has no children, and when the feature is unknown', async () => {
    serve(EMPTY_GEONAMES_BODY);
    const leaf = textOf(await run({ geonameId: US }));
    expect(leaf).toContain('No children on this page.');
    expect(tableRows(leaf)).toEqual([]);
    installService({
      childrenJSON: () => jsonResponse(statusEnvelope(11, 'no toponym found'), 404),
    });
    const miss = textOf(await run({ geonameId: '999999999' }));
    expect(miss).toContain('**Found:** false');
    expect(miss).not.toContain('No children on this page.');
  });

  it('puts the notice in content[], matching structuredContent', async () => {
    serve(childrenBody(8));
    const result = await run({ geonameId: US, limit: 3 });
    expect(allText(result)).toContain(page(result).notice ?? 'missing notice');
  });

  it('keeps hostile upstream text inside its table cell, one line per row', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const hostile = `Evil\r\n| fake | row |\n## Heading [x](http://e.test) <img src=x>${bidi}`;
    serve({
      totalResultsCount: 2,
      geonames: [
        {
          geonameId: 11,
          name: hostile,
          toponymName: 'a\nb',
          fcode: 'ADM2\nX',
          fcodeName: 'cell|break',
          countryCode: 'US\n',
          adminName1: 'Wash\r\ninton',
        },
        { geonameId: 12, name: 'Fine', toponymName: 'Fine' },
      ],
    });
    const result = await run({ geonameId: US });
    const rendered = textOf(result);
    expect(page(result).children[0]?.name).toBe(hostile);
    expect(tableRows(rendered)).toHaveLength(4);
    expect(headingLines(rendered)).toEqual([
      '## GeoNames children of geonameId 6252001 (administrative tree)',
    ]);
    expect(rendered).toContain('\\[x\\](http://e.test)');
    expect(rendered).toContain('&lt;img src=x&gt;');
    expect(rendered).not.toContain('<img');
    expect(rendered).not.toContain(bidi);
    expect(rendered).not.toContain('\r');
    const row = tableRows(rendered)[2] ?? '';
    expect(row.replace(/\\\|/g, '')).toMatch(/^\| 11 \|( [^|]*\|){6}$/);
  });
});

describe('declared error contracts', () => {
  const failing = (value: number, message: string, http = 200) =>
    installService({ childrenJSON: () => jsonResponse(statusEnvelope(value, message), http) });

  it('username_required: no caller account and no server account, before any request', async () => {
    const fetchFake = installService(
      { childrenJSON: () => jsonResponse(CHILDREN_US_STATES_BODY) },
      { server: false },
    );
    const result = await run({ geonameId: US });
    const error = expectDeclaredError(getChildrenTool, result, 'username_required');
    expect(allText(result)).toContain('reason username_required');
    expect(error.message).toBeTruthy();
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('caller_account_rejected: carries the declared recovery and names no username', async () => {
    failing(10, `user ${CALLER_USERNAME} does not exist.`, 401);
    const result = await run({ geonameId: US, geonamesUsername: CALLER_USERNAME });
    expectDeclaredError(getChildrenTool, result, 'caller_account_rejected');
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });

  it('caller_account_rejected: the alias reaches the same contract, and a deployment with no server account is not told to omit the username', async () => {
    installService(
      { childrenJSON: () => jsonResponse(statusEnvelope(10, 'invalid user'), 401) },
      { server: false },
    );
    const error = errorOf(await run({ geonameId: US, username: CALLER_USERNAME }));
    expect(error.code).toBe(declaredError(getChildrenTool, 'caller_account_rejected').code);
    expect(error.data?.reason).toBe('caller_account_rejected');
    const recovery = error.data?.recovery as { hint: string } | undefined;
    expect(recovery?.hint).not.toBe(
      declaredError(getChildrenTool, 'caller_account_rejected').recovery,
    );
    expect(recovery?.hint).not.toMatch(/omit|without geonamesUsername/i);
  });

  it('server_account_rejected: carries the declared code and recovery and names no username', async () => {
    failing(10, `user ${SERVER_USERNAME} does not exist.`, 401);
    const result = await run({ geonameId: US });
    expectDeclaredError(getChildrenTool, result, 'server_account_rejected');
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
      const result = await run({ geonameId: US });
      const error = expectDeclaredError(getChildrenTool, result, 'quota_exhausted');
      expect(error.data).toMatchObject({ window, account: 'server' });
      expect(allText(result)).toContain('reason quota_exhausted');
      expect(wire(result)).not.toContain(SERVER_USERNAME);
    },
  );

  it('quota_exhausted: a caller account is attributed to the caller', async () => {
    failing(19, quotaMessage('hour', CALLER_USERNAME));
    const result = await run({ geonameId: US, geonamesUsername: CALLER_USERNAME });
    expect(errorOf(result).data).toMatchObject({ window: 'hour', account: 'caller' });
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });

  it('quota_exhausted: a pacer shed is restated with window local and its retryAfter', async () => {
    installService(
      { childrenJSON: () => jsonResponse(CHILDREN_US_STATES_BODY) },
      { createPacer: sheddingCreatePacer(42) },
    );
    const result = await run({ geonameId: US });
    const error = expectDeclaredError(getChildrenTool, result, 'quota_exhausted');
    expect(error.data).toMatchObject({ window: 'local', account: 'server', retryAfter: 42 });
    expect(error.message).toContain('42');
  });

  it('upstream_rejected_parameter: forwards GeoNames text without the account name', async () => {
    failing(14, `invalid value for ${CALLER_USERNAME}`);
    const result = await run({ geonameId: US, geonamesUsername: CALLER_USERNAME });
    const error = expectDeclaredError(getChildrenTool, result, 'upstream_rejected_parameter');
    expect(error.message).toMatch(/^GeoNames rejected a parameter: invalid value for \S+$/);
    expect(wire(result)).not.toContain(CALLER_USERNAME);
  });

  it('forwards GeoNames text in a rejection message on one line, with no markdown escapes', async () => {
    failing(14, 'bad\r\n## Heading [x](http://e.test) <b>');
    const error = errorOf(await run({ geonameId: US }));
    expect(error.message).toBe(
      'GeoNames rejected a parameter: bad  ## Heading [x](http://e.test) <b>',
    );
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

  it.each([
    [500, JsonRpcErrorCode.ServiceUnavailable],
    [503, JsonRpcErrorCode.ServiceUnavailable],
    [403, JsonRpcErrorCode.Forbidden],
  ])(
    'maps an HTTP %i with no GeoNames envelope to a baseline code and an upstream_http_error reason',
    async (status, code) => {
      installService({
        childrenJSON: () => textResponse(`<html>for ${SERVER_USERNAME}</html>`, status),
      });
      const result = await settled({ geonameId: US });
      const error = errorOf(result);
      expect(error.code).toBe(code);
      expect(error.data).toMatchObject({ reason: 'upstream_http_error', httpStatus: status });
      expect(wire(result)).not.toContain(SERVER_USERNAME);
    },
  );

  it('maps a non-JSON 200 to upstream_unreadable with a retry hint', async () => {
    installService({ childrenJSON: () => textResponse('<html>busy</html>') });
    const error = errorOf(await settled({ geonameId: US }));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({
      reason: 'upstream_unreadable',
      recovery: { hint: 'GeoNames returned an unreadable response; retry shortly.' },
    });
  });

  it('maps an HTML 404 (no GeoNames envelope) to upstream_unreadable, not found false', async () => {
    installService({ childrenJSON: () => textResponse('<html>not here</html>', 404) });
    const error = errorOf(await settled({ geonameId: US }));
    expect(error.data?.reason).toBe('upstream_unreadable');
  });

  it('maps a body without the geonames key to upstream_unreadable', async () => {
    installService({ childrenJSON: () => jsonResponse({ totalResultsCount: 3 }) });
    const error = errorOf(await settled({ geonameId: US }));
    expect(error.data?.reason).toBe('upstream_unreadable');
  });

  it('maps a truncated stream to upstream_unreadable', async () => {
    installService({
      childrenJSON: () => brokenStreamResponse(['{"totalResultsCount":2,"geonames":[{"geo']),
    });
    const error = errorOf(await settled({ geonameId: US }));
    expect(error.data?.reason).toBe('upstream_unreadable');
  });

  it('maps a misshapen row to a non-retried upstream_unexpected_shape', async () => {
    const fetchFake = installService({
      childrenJSON: () =>
        jsonResponse({ totalResultsCount: 1, geonames: [{ geonameId: 5, name: 'No toponym' }] }),
    });
    const error = errorOf(await settled({ geonameId: US }));
    expect(error.data).toMatchObject({ reason: 'upstream_unexpected_shape', retryable: false });
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it('maps GeoNames status 13 to a retried Timeout and status 22 to an overloaded ServiceUnavailable', async () => {
    const timeoutFetch = installService({
      childrenJSON: () => jsonResponse(statusEnvelope(13, 'database timeout')),
    });
    const timedOut = errorOf(await settled({ geonameId: US }));
    expect(timedOut.code).toBe(JsonRpcErrorCode.Timeout);
    expect(timedOut.data?.reason).toBe('upstream_timeout');
    expect(timeoutFetch).toHaveBeenCalledTimes(3);
    installService({ childrenJSON: () => jsonResponse(statusEnvelope(22, 'overloaded')) });
    const overloaded = errorOf(await settled({ geonameId: US }));
    expect(overloaded.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(overloaded.data?.reason).toBe('upstream_overloaded');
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
    const error = errorOf(await settled({ geonameId: US }));
    expect(error.data?.reason).toBe('upstream_unreachable');
  });

  it('recovers when a retry returns a good body', async () => {
    const answers = [textResponse('busy', 503), jsonResponse(CHILDREN_US_STATES_BODY)];
    installService({ childrenJSON: () => answers.shift() as Response });
    const result = page(await settled({ geonameId: US }));
    expect(result.totalCount).toBe(6);
  });

  it('reports a cancelled call as RequestCancelled', async () => {
    const controller = new AbortController();
    controller.abort(new Error('client went away'));
    installService({
      childrenJSON: (_url, init) =>
        init?.signal?.aborted
          ? Promise.reject(init.signal.reason)
          : Promise.resolve(jsonResponse(CHILDREN_US_STATES_BODY)),
    });
    const result = await runToolContract(
      getChildrenTool,
      { geonameId: US },
      { context: { signal: controller.signal } },
    );
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('cancels one of two identical calls while the other is served from the one request', async () => {
    const gates: (() => void)[] = [];
    const fetchFake = installService({
      childrenJSON: (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          gates.push(() => resolve(jsonResponse(CHILDREN_US_STATES_BODY)));
        }),
    });
    const controller = new AbortController();
    const cancelled = runToolContract(
      getChildrenTool,
      { geonameId: US },
      { context: { signal: controller.signal } },
    );
    const served = run({ geonameId: US });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('client went away'));
    const cancelledResult = await cancelled;
    for (const open of gates.splice(0)) open();
    const servedResult = await served;

    const error = errorOf(cancelledResult);
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.message).toBe('client went away');
    expect(textOf(cancelledResult)).toBe('Error: client went away');
    expect(page(servedResult).totalCount).toBe(6);
    expect(textOf(servedResult)).toContain('Washington');
    expect(fetchFake).toHaveBeenCalledTimes(1);
    expect(fetchFake.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });
});
