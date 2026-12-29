/**
 * @fileoverview The bundled `countryInfo.txt` supplement: exact 250-country parity with
 * `COUNTRY_CODES`, retired/unknown/prototype-key rejection, field counts, neighbour
 * referential integrity, JS RegExp compilation, and CommonMark/GFM table-cell round-trip
 * across every bundled value.
 * @module tests/shared/country-supplement.test
 */

import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { COUNTRY_CODES } from '@/services/geonames/country-codes.js';
import {
  COUNTRY_SUPPLEMENTS,
  countrySupplementFor,
} from '@/services/geonames/country-supplement.js';
import { tableCell } from '@/utils/inline-text.js';
import { readLine } from '../fixtures/commonmark.js';

const gfm = new MarkdownIt('default', { linkify: true });

describe('COUNTRY_SUPPLEMENTS', () => {
  const activeCodes = COUNTRY_CODES.map((row) => row.alpha2);
  const activeSet = new Set(activeCodes);
  const keys = [...COUNTRY_SUPPLEMENTS.keys()];
  const entries = [...COUNTRY_SUPPLEMENTS.entries()];

  it('holds exact 250-country parity with COUNTRY_CODES, sorted by alpha-2', () => {
    expect(COUNTRY_SUPPLEMENTS.size).toBe(250);
    expect(keys).toEqual(activeCodes);
  });

  it.each(['AN', 'CS', 'YU', 'XX', 'us', 'USA', ''])(
    'returns undefined for retired, unknown, or non-alpha-2 code %j',
    (code) => {
      expect(countrySupplementFor(code)).toBeUndefined();
    },
  );

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'])(
    'does not hit Object.prototype for key %j',
    (key) => {
      expect(countrySupplementFor(key)).toBeUndefined();
    },
  );

  it('matches the exact active-table non-empty counts from countryInfo.txt', () => {
    const withNeighbours = entries.filter(([, s]) => s.neighbours.length > 0);
    const withoutNeighbours = entries.filter(([, s]) => s.neighbours.length === 0);
    const withPhone = entries.filter(([, s]) => s.phoneCode !== undefined);
    const withoutPhone = entries.filter(([, s]) => s.phoneCode === undefined).map(([code]) => code);
    const withTld = entries.filter(([, s]) => s.tld !== undefined);
    const withoutTld = entries.filter(([, s]) => s.tld === undefined).map(([code]) => code);
    const withRegex = entries.filter(([, s]) => s.postalCodeRegex !== undefined);

    expect(withNeighbours).toHaveLength(163);
    expect(withoutNeighbours).toHaveLength(87);
    expect(withPhone).toHaveLength(244);
    expect(withoutPhone).toEqual(['AQ', 'BV', 'GS', 'HM', 'TF', 'XK']);
    expect(withTld).toHaveLength(249);
    expect(withoutTld).toEqual(['XK']);
    expect(withRegex).toHaveLength(200);
  });

  it('lists only valid active alpha-2 codes in neighbours, with no self-references or duplicates', () => {
    for (const [alpha2, supplement] of entries) {
      expect(new Set(supplement.neighbours).size, alpha2).toBe(supplement.neighbours.length);
      for (const neighbour of supplement.neighbours) {
        expect(activeSet.has(neighbour), `${alpha2} -> ${neighbour}`).toBe(true);
        expect(neighbour, alpha2).not.toBe(alpha2);
      }
    }
  });

  it('stores trimmed non-empty scalars with no blank strings or leading/trailing whitespace', () => {
    for (const [alpha2, supplement] of entries) {
      for (const [field, value] of [
        ['phoneCode', supplement.phoneCode],
        ['tld', supplement.tld],
        ['postalCodeRegex', supplement.postalCodeRegex],
      ] as const) {
        if (value !== undefined) {
          expect(value.length, `${alpha2}.${field}`).toBeGreaterThan(0);
          expect(value, `${alpha2}.${field}`).toBe(value.trim());
        }
      }
    }
  });

  it('carries exact edge-case values from countryInfo.txt', () => {
    expect(countrySupplementFor('DE')).toEqual({
      neighbours: ['CH', 'PL', 'NL', 'DK', 'BE', 'CZ', 'LU', 'FR', 'AT'],
      phoneCode: '49',
      tld: '.de',
      postalCodeRegex: '^(\\d{5})$',
    });
    expect(countrySupplementFor('CY')).toEqual({
      neighbours: [],
      phoneCode: '357',
      tld: '.cy',
      postalCodeRegex: '^(?:CY-?)*(\\d{4})$',
    });
    expect(countrySupplementFor('XK')).toEqual({
      neighbours: ['RS', 'AL', 'MK', 'ME'],
      postalCodeRegex: '^(\\d{5})$',
    });
    expect(countrySupplementFor('DO')?.phoneCode).toBe('+1-809 and 1-829');
    expect(countrySupplementFor('PR')?.phoneCode).toBe('+1-787 and 1-939');
    expect(countrySupplementFor('HM')).not.toHaveProperty('phoneCode');
    // Canada's trailing space after `$` in countryInfo.txt is trimmed so valid postcodes match.
    const caRegex = countrySupplementFor('CA')?.postalCodeRegex;
    expect(caRegex).toBe(
      '^([ABCEGHJKLMNPRSTVXY]\\d[ABCEGHJKLMNPRSTVWXYZ]) ?(\\d[ABCEGHJKLMNPRSTVWXYZ]\\d)$',
    );
    if (caRegex === undefined) throw new Error('expected CA postalCodeRegex');
    expect(new RegExp(caRegex).test('K1A 0B1')).toBe(true);
  });

  it('compiles all 200 postal-code regexes cleanly in JavaScript RegExp', () => {
    let compiled = 0;
    for (const [alpha2, supplement] of entries) {
      const { postalCodeRegex } = supplement;
      if (postalCodeRegex === undefined) continue;
      expect(() => new RegExp(postalCodeRegex), alpha2).not.toThrow();
      compiled++;
    }
    expect(compiled).toBe(200);
  });

  it('round-trips all 200 regexes and 244 calling codes through tableCell() under CommonMark and GFM', () => {
    let checkedRegexes = 0;
    let checkedPhones = 0;
    for (const [alpha2, supplement] of entries) {
      for (const [label, value] of [
        ['postalCodeRegex', supplement.postalCodeRegex],
        ['phoneCode', supplement.phoneCode],
        ['tld', supplement.tld],
      ] as const) {
        if (value === undefined) continue;
        if (label === 'postalCodeRegex') checkedRegexes++;
        if (label === 'phoneCode') checkedPhones++;

        const escaped = tableCell(value);
        // CommonMark inline parse (pipes unescaped back to `|` when inside a GFM table cell below)
        const tableMarkdown = `| Value |\n|:---|\n| ${escaped} |`;
        const tokens = gfm.parse(tableMarkdown, {});
        const trCount = tokens.filter((t) => t.type === 'tr_open').length;
        const tdCount = tokens.filter((t) => t.type === 'td_open').length;
        expect(trCount, `${alpha2}.${label} row count`).toBe(2);
        expect(tdCount, `${alpha2}.${label} cell count`).toBe(1);

        const cellInline = tokens.filter((t) => t.type === 'inline')[1];
        const live = (cellInline?.children ?? [])
          .filter((child) => child.type !== 'text' && child.type !== 'text_special')
          .map((child) => child.type);
        const rendered = (cellInline?.children ?? []).map((child) => child.content).join('');
        expect(live, `${alpha2}.${label} GFM live tokens`).toEqual([]);
        expect(rendered, `${alpha2}.${label} GFM text`).toBe(value);

        // Also check CommonMark inline parsing directly (non-pipe values round-trip verbatim;
        // pipes are table-cell escapes `\|` which CommonMark itself unescapes to `|` too).
        const cm = readLine(`**V:** ${escaped}`, 'commonmark');
        expect(cm.blocks, `${alpha2}.${label} CM blocks`).toEqual([]);
        expect(cm.live, `${alpha2}.${label} CM live`).toEqual(['strong_open', 'strong_close']);
        expect(cm.text, `${alpha2}.${label} CM text`).toBe(`V: ${value}`);
      }
    }
    expect(checkedRegexes).toBe(200);
    expect(checkedPhones).toBe(244);
  });
});
