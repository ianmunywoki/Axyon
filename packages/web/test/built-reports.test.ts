import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  barsOf, behindBody, cellText, figureText, missing, nextSort, pathOf, sameChoices, scaleOf, settled, startOf, STARTS, startsFor,
  type BuiltReport, type ReportChoices, type SetInfo,
} from '../lib/builtReports';

// Reports people build: what the page asks for, says and draws. The figures are the API's own tests.

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: () => undefined, push: () => undefined }), useParams: () => ({}), usePathname: () => '' }));
vi.mock('../lib/useWidth', () => ({ useWidth: () => [{ current: null }, 900], useMedia: () => false }));

const report = (over: Partial<BuiltReport> = {}): BuiltReport => ({
  definition: { dataset: 'invoices', groupBy: ['client'], measures: ['after_credits'], filters: [], period: { preset: 'this_year' }, compare: 'none', sort: null, top: null },
  dates: { from: '2026-01-01', to: '2026-12-25', compare: null, all: false }, today: '2026-12-25', title: 'Sales by client', set: { key: 'invoices', words: 'Sales and invoices', day: 'the day it was issued, or credited' },
  columns: [{ key: 'client', words: 'Client', month: false }], measures: [{ key: 'after_credits', words: 'Sales', about: '', unit: 'money' }], filters: [],
  rows: [{ keys: ['a'], labels: ['Mto Water'], values: [500_000], before: null }, { keys: [null], labels: ['None given'], values: [-120_050], before: null }], groups: 2,
  total: { values: [379_950], before: null }, others: null, ...over,
});
const lines = (n: number, value = (i: number) => (n - i) * 100) => Array.from({ length: n }, (_, i) => ({ keys: [`k${i}`], labels: [`Client ${i}`], values: [value(i)], before: null }));
const drawn = (r: BuiltReport) => { const b = barsOf(r)!; return Math.round((b.bars.reduce((a, x) => a + x.value, 0) + (b.rest?.value ?? 0)) * 1000) / 1000; };

describe('the picture', () => {
  it('comes to the total, with whatever isn’t drawn said beside it', () => {
    expect(drawn(report())).toBe(379_950);
    const many = report({ rows: lines(30), groups: 45, total: { values: [90_000], before: null } });
    expect(barsOf(many)).toMatchObject({ way: 'across', rest: { groups: 33 } });
    expect(barsOf(many)!.bars).toHaveLength(12);
    expect(drawn(many)).toBe(90_000);
    // However the table is sorted, the bars run from the largest, whichever way from zero.
    const mixed = report({ rows: lines(20, (i) => (i % 2 ? -i : i) * 10), groups: 20, total: { values: [-100], before: null } });
    expect(barsOf(mixed)!.bars.slice(0, 3).map((b) => b.value)).toEqual([-190, 180, -170]);
    expect(drawn(mixed)).toBe(-100);
  });
  it('stands the months up in order, one with nothing in its place', () => {
    const month = (key: string, v: number) => ({ keys: [key], labels: [key], values: [v], before: [1] });
    const r = report({ columns: [{ key: 'month', words: 'Month', month: true }], rows: [month('2026-02', 5), month('2025-11', 7)], groups: 2, total: { values: [12], before: [2] }, dates: { from: '2025-11-01', to: '2026-02-28', compare: { from: '2024-11-01', to: '2025-02-28' }, all: false } });
    const b = barsOf(r)!;
    expect([b.way, b.bars.map((x) => [x.short, x.value, x.row !== null]), b.rest]).toEqual(['up', [['Nov 2025', 7, true], ['Dec 2025', 0, false], ['Jan 2026', 0, false], ['Feb 2026', 5, true]], null]);
    const long = report({ ...r, rows: Array.from({ length: 80 }, (_, i) => month(`${2019 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`, 1)), groups: 80, total: { values: [80], before: [80] } });
    expect(barsOf(long)).toMatchObject({ rest: { groups: 20, value: 20 } });
  });
  it('is never made of things that don’t add up, nor of nothing', () => {
    const q = { key: 'quantity', words: 'Change in quantity', about: '', unit: 'quantity' as const };
    expect(barsOf(report({ measures: [q], total: { values: [null], before: null } }))).toBeNull();
    expect(barsOf(report({ rows: [] }))).toBeNull();
    // With the value beside it, the value is drawn, and what is behind a bar is the value's too.
    const both = report({ measures: [q, { key: 'value', words: 'Change in value', about: '', unit: 'money' }], rows: [{ keys: ['a'], labels: ['Cable'], values: [12.5, 900], before: null }], groups: 1, total: { values: [null, 900], before: null } });
    expect(barsOf(both)).toMatchObject({ measure: 1, bars: [{ value: 900 }] });
    expect(behindBody(both, both.rows[0]!, 1)).toMatchObject({ report: { measures: ['value'], sort: null, top: null }, keys: ['a'] });
  });
  it('puts zero where it belongs', () => {
    const bars = barsOf(report())!.bars;
    const { zero, at } = scaleOf(bars, 620.05);
    expect(at(500_000)).toBeCloseTo(620.05);
    expect(at(-120_050)).toBeCloseTo(0);
    expect(zero).toBeCloseTo(120.05);
    expect(scaleOf([], 100).at(0)).toBe(0);
  });
});

describe('the words', () => {
  it('say a figure with its unit, a minus that is one, and no total where there is none', () => {
    expect([figureText(4_765_050, 'money'), figureText(-100, 'money'), figureText(1, 'hours'), figureText(2.5, 'hours'), figureText(1_234, 'count'), figureText(-0.125, 'quantity'), figureText(null, 'quantity')])
      .toEqual(['KES\u00a047,650.50', '−KES\u00a01.00', '1 hour', '2.5 hours', '1,234', '−0.125', '–']);
    expect([cellText(-150, 'money'), cellText(3, 'hours'), cellText(null, 'money')]).toEqual(['−1.50', '3', '–']);
  });
  it('lead to a document’s own page, and only by a kind Axyon has', () => {
    expect(pathOf('c1', { kind: 'credit_note', id: 'x' })).toBe('/c/c1/credit-notes/x');
    expect(pathOf('c1', { kind: 'constructor', id: 'x' })).toBeNull();
    expect(pathOf('c1', null)).toBeNull();
  });
});

describe('choosing', () => {
  const set: SetInfo = { key: 'stock', words: 'Stock movements', about: '', day: '', start: { groupBy: 'item', measure: 'value' },
    fields: [{ key: 'item', words: 'Item', about: '', month: false, codes: null }, { key: 'kind', words: 'What happened', about: '', month: false, codes: [] }],
    measures: [{ key: 'value', words: 'Change in value', about: '', unit: 'money', within: null }, { key: 'quantity', words: 'Change in quantity', about: '', unit: 'quantity', within: 'item' }] };
  const c = (over: Partial<ReportChoices>): ReportChoices => ({ ...startOf(set, null), ...over });
  it('offers six first reports, and only those whose area this person has', () => {
    expect(STARTS.map((s) => s.words)).toEqual(['Sales by client this year', 'Costs by month', 'Who owes us', 'What we owe', 'Money in by method', 'Hours by person']);
    expect(startsFor([set])).toEqual([]);
    expect(startsFor([{ ...set, key: 'ledger' }]).map((s) => s.key)).toEqual(['costs']);
  });
  it('lets go of an order, a comparison or a number of lines that no longer means anything', () => {
    expect(settled(c({ groupBy: ['kind'], sort: { by: 'item', direction: 'up' } })).sort).toBeNull();
    expect(settled(c({ groupBy: [], top: 10 })).top).toBeNull();
    expect(settled(c({ period: { preset: 'all' }, compare: 'last_year' })).compare).toBe('none');
    expect(settled(c({ sort: { by: 'value', direction: 'up' }, top: 5 }))).toMatchObject({ sort: { by: 'value' }, top: 5 });
  });
  it('says what is missing before asking', () => {
    expect(missing(c({ measures: ['quantity'], groupBy: ['kind'] }), set)).toMatch(/one thing at a time/);
    expect(missing(c({ measures: ['quantity'] }), set)).toBeNull();
    expect(missing(c({ measures: ['quantity'], groupBy: ['kind'], filters: [{ field: 'item', op: 'is', value: 'a' }] }), set)).toBeNull();
    expect(missing(c({ period: { from: '2026-02-01', to: '' } }), set)).toMatch(/both dates/);
    expect(missing(c({ period: { from: '2026-02-01', to: '2026-01-01' } }), set)).toMatch(/after the last/);
  });
  it('turns an order round, and starts names from A and figures from the largest', () => {
    const r = report();
    expect(nextSort(r, 'client')).toEqual({ by: 'client', direction: 'up' });
    expect(nextSort(r, 'after_credits')).toEqual({ by: 'after_credits', direction: 'up' }); // It came largest first.
    expect(nextSort(report({ definition: { ...r.definition, sort: { by: 'client', direction: 'up' } } }), 'after_credits')).toEqual({ by: 'after_credits', direction: 'down' });
  });
  it('knows two reports that ask the same thing', () => {
    expect(sameChoices(c({}), { ...c({}), period: { preset: 'this_year' } })).toBe(true);
    expect(sameChoices(c({}), c({ top: 5 }))).toBe(false);
  });
});

describe('the page', () => {
  it('shows the filters in words above the total, the total once in the picture and once in the table, and a way behind every line', async () => {
    const { Results } = await import('../components/ReportBuilder');
    const html = renderToStaticMarkup(createElement(Results, { report: report({ filters: [{ field: 'status', words: 'Status is Unpaid' }] }), busy: false, onSort: () => undefined, onOpen: () => undefined }));
    expect(html.indexOf('Status is Unpaid')).toBeGreaterThan(-1);
    expect(html.indexOf('Status is Unpaid')).toBeLessThan(html.indexOf('KES\u00a03,799.50'));
    expect(html).toMatch(/<tfoot>.*3,799\.50/);
    expect([...html.matchAll(/see what is behind it"/g)]).toHaveLength(2);
    expect([...html.matchAll(/class="rb-bar/g)]).toHaveLength(2);
    expect(html).toContain('aria-sort="descending"');
  });
  it('colours nothing by good or bad', () => {
    const css = readFileSync(fileURLToPath(new URL('../app/built-reports.css', import.meta.url)), 'utf8');
    expect(css).not.toMatch(/--critical|--success|--warning|gradient|#[0-9a-f]{3,6}\b/);
  });
});
