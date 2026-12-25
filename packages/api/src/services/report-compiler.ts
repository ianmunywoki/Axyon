import { comparePeriod, presetRange, previousRange, PRESETS, type Preset } from '@axyon/ledger';
import { badRequest, unprocessable } from '../errors.js';
import { CATALOGUE, needsOf, type DataSet, type Field, type Measure, type Need } from './report-catalogue.js';
import { fixed, Sentence, type Fixed } from './report-sql.js';

/**
 * A report is a short list of choices, not a query. This reads the choices, refuses anything not on the
 * list, and writes the SQL: from the pieces of the catalogue and nothing else, with every value beside it.
 */
export const REPORT_CAPS = { groupBy: 3, measures: 5, filters: 10, oneOf: 50, text: 120, top: 500, years: 5, groups: 5_000, onScreen: 500 } as const;
const OPS = ['is', 'is_not', 'one_of', 'is_empty'] as const;
type Op = (typeof OPS)[number];

/** What is kept when a report is saved, and what the page sends. Names and values only. */
export interface Definition {
  dataset: string;
  groupBy: string[];
  measures: string[];
  filters: { field: string; op: Op; value?: string | string[] }[];
  period: { preset: Exclude<Preset, 'custom'> | 'all' } | { from: string; to: string };
  compare: 'none' | 'previous' | 'last_year';
  sort: { by: string; direction: 'up' | 'down' } | null;
  top: number | null;
}
/** The same, looked up: every name is now the thing it names. */
export interface Report {
  definition: Definition;
  set: DataSet;
  groupBy: Field[];
  measures: Measure[];
  filters: { field: Field; op: Op; values: string[] }[];
  /** Everything it uses, whether shown or not. */
  needs: Need[];
}
export interface Dates { from: string; to: string; compare: { from: string; to: string } | null }

const bad = (message: string) => badRequest('INVALID_REPORT', message);
/** An object with these keys and no others. `need`: must be there. */
function shape(input: unknown, what: string, keys: readonly string[], need: readonly string[] = []): Map<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad(`${what} can’t be read`);
  const m = new Map(Object.entries(input));
  for (const k of m.keys()) if (!keys.includes(k)) throw bad(`${what} has something in it Axyon doesn’t know`);
  for (const k of need) if (!m.has(k)) throw bad(`${what} is not complete`);
  return m;
}
function list(input: unknown, most: number, what: string): unknown[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw bad(`${what} can’t be read`);
  if (input.length > most) throw bad(`Choose at most ${most} for ${what.toLowerCase()}`);
  return input;
}
const has = (s: string) => /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(s);
function text(v: unknown): string {
  if (typeof v !== 'string' || !v.length || v.length > REPORT_CAPS.text || has(v)) throw bad('One of the values to look for can’t be used');
  return v;
}
/** Looks a name up. An unknown one is not said back. */
function find<T>(from: ReadonlyMap<string, T>, name: unknown): T {
  const found = typeof name === 'string' ? from.get(name) : undefined;
  if (!found) throw badRequest('NOT_IN_CATALOGUE', 'This report uses something Axyon doesn’t have, or no longer has. Take it out and choose again.');
  return found;
}
function once<T extends { key: string }>(xs: T[]): T[] {
  if (new Set(xs.map((x) => x.key)).size !== xs.length) throw bad('The same thing is chosen twice');
  return xs;
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;
function date(v: unknown): string {
  const ok = typeof v === 'string' && DATE.test(v) && v >= '1990-01-01' && v <= '2199-12-31' && new Date(`${v}T00:00:00Z`).toString() !== 'Invalid Date' && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  if (!ok) throw bad('Choose dates like 2026-11-30');
  return v as string;
}
function period(input: unknown): Definition['period'] {
  const m = shape(input, 'The period', ['preset', 'from', 'to']);
  if (m.has('preset')) {
    if (m.size !== 1) throw bad('Choose a period or dates, not both');
    const p = m.get('preset');
    if (p !== 'all' && !PRESETS.some((x) => x.value === p && x.value !== 'custom')) throw bad('Choose one of the periods on the list');
    return { preset: p as 'all' };
  }
  const [from, to] = [date(m.get('from')), date(m.get('to'))];
  if (from > to) throw bad('The first day is after the last');
  if (`${Number(from.slice(0, 4)) + REPORT_CAPS.years}${from.slice(4)}` <= to) throw bad(`Choose at most ${REPORT_CAPS.years} years, or everything`);
  return { from, to };
}

/** Is the report about one of these alone? Then even what adds up only within it has a total. */
export const oneOnly = (filters: Report['filters'], key: string): boolean => filters.some((f) => f.field.key === key && f.values.length === 1 && (f.op === 'is' || f.op === 'one_of'));

/** Reads what was sent or saved. Everything in it is on the list, or it is refused. */
export function readReport(input: unknown, catalogue: ReadonlyMap<string, DataSet> = CATALOGUE): Report {
  const m = shape(input, 'The report', ['dataset', 'groupBy', 'measures', 'filters', 'period', 'compare', 'sort', 'top'], ['dataset', 'measures', 'period']);
  const set = find(catalogue, m.get('dataset'));
  const groupBy = once(list(m.get('groupBy'), REPORT_CAPS.groupBy, 'Grouped by').map((n) => find(set.fields, n)));
  const measures = once(list(m.get('measures'), REPORT_CAPS.measures, 'What to add up').map((n) => find(set.measures, n)));
  if (!measures.length) throw bad('Choose what to add up');
  const filters = list(m.get('filters'), REPORT_CAPS.filters, 'Only where').map((f) => {
    const x = shape(f, 'A filter', ['field', 'op', 'value'], ['field', 'op']);
    const field = find(set.fields, x.get('field'));
    if (field.month) throw bad('To choose months, change the period');
    const op = OPS.find((o) => o === x.get('op'));
    if (!op) throw bad('A filter is “is”, “is not”, “one of” or “has none”');
    const v = x.get('value');
    if (op === 'is_empty' && v !== undefined && v !== null) throw bad('“Has none” takes no value');
    const values = op === 'is_empty' ? [] : op === 'one_of' ? list(v, REPORT_CAPS.oneOf, 'One of').map(text) : [text(v)];
    if (op === 'one_of' && !values.length) throw bad('Choose at least one to look for');
    if (field.codes) for (const c of values) find(field.codes, c);
    return { field, op, values };
  });
  for (const x of measures) if (x.within && !groupBy.some((g) => g.key === x.within) && !oneOnly(filters, x.within)) throw bad(`“${x.words}” is for one thing at a time. Group it by ${set.fields.get(x.within)!.words.toLowerCase()}, or choose one`);
  const compare = m.get('compare') ?? 'none';
  if (compare !== 'none' && compare !== 'previous' && compare !== 'last_year') throw bad('Compare with nothing, the period before, or a year earlier');
  const when = period(m.get('period'));
  if (compare !== 'none' && 'preset' in when && when.preset === 'all') throw bad('Everything has nothing before it to compare with');
  let sort: Definition['sort'] = null;
  if (m.get('sort') !== undefined && m.get('sort') !== null) {
    const x = shape(m.get('sort'), 'The order', ['by', 'direction'], ['by', 'direction']);
    // Only by what the report shows: an order by anything else would tell of it.
    const by = [...groupBy, ...measures].find((c) => c.key === x.get('by'));
    if (!by) throw bad('Put it in order by something the report shows');
    if (x.get('direction') !== 'up' && x.get('direction') !== 'down') throw bad('The order is up or down');
    sort = { by: by.key, direction: x.get('direction') as 'up' };
  }
  const top = m.get('top') ?? null;
  if (top !== null && !(typeof top === 'number' && Number.isInteger(top) && top >= 1 && top <= REPORT_CAPS.top)) throw bad(`Show the top 1 to ${REPORT_CAPS.top}`);
  if (top !== null && !groupBy.length) throw bad('Group it by something first, then show the top of it');
  return {
    set, groupBy, measures, filters, needs: needsOf(set, [...groupBy, ...measures, ...filters.map((f) => f.field)]),
    definition: {
      dataset: set.key, groupBy: groupBy.map((g) => g.key), measures: measures.map((x) => x.key),
      filters: filters.map((f) => ({ field: f.field.key, op: f.op, ...(f.op === 'is_empty' ? {} : { value: f.op === 'one_of' ? f.values : f.values[0]! }) })),
      period: when, compare, sort, top: top as number | null,
    },
  };
}

/** The days a report covers when run on `today` (Nairobi), and those it is compared with. */
export function datesOf(d: Definition, today: string): Dates {
  if ('preset' in d.period && d.period.preset === 'all') return { from: '0001-01-01', to: '9999-12-31', compare: null };
  const preset = 'preset' in d.period ? (d.period.preset as Preset) : 'custom';
  const range = 'preset' in d.period ? presetRange(preset, today) : { from: d.period.from, to: d.period.to };
  if (d.compare === 'none') return { ...range, compare: null };
  // The period before, in the sense the fixed reports use.
  const before = d.compare === 'previous' ? previousRange(preset, range) : null;
  return { ...range, compare: before ? { from: before.compareFrom, to: before.compareTo } : comparePeriod(range.from, range.to, d.compare) };
}

/** How far to move a day of the earlier period to stand beside its own day in this one: whole months where the periods begin on the same day of a month. */
function apart(d: Dates): { months: number; days: number } {
  if (!d.compare) return { months: 0, days: 0 };
  const [a, b] = [d.from, d.compare.from];
  if (a.slice(8) === b.slice(8)) return { months: (Number(a.slice(0, 4)) - Number(b.slice(0, 4))) * 12 + Number(a.slice(5, 7)) - Number(b.slice(5, 7)), days: 0 };
  return { months: 0, days: Math.round((Date.parse(a) - Date.parse(b)) / 86_400_000) };
}

const G = [fixed`g0`, fixed`g1`, fixed`g2`] as const;
const L = [fixed`l0`, fixed`l1`, fixed`l2`] as const;
const M = [fixed`m0`, fixed`m1`, fixed`m2`, fixed`m3`, fixed`m4`] as const;
const B = [fixed`b0`, fixed`b1`, fixed`b2`, fixed`b3`, fixed`b4`] as const;
const T = [fixed`t0`, fixed`t1`, fixed`t2`, fixed`t3`, fixed`t4`] as const;
const TB = [fixed`tb0`, fixed`tb1`, fixed`tb2`, fixed`tb3`, fixed`tb4`] as const;
const AS = fixed` as `; const COMMA = fixed`, `; const DATE_T = fixed`::date`; const INT = fixed`::int`; const TEXT = fixed`::text`; const TEXTS = fixed`::text[]`;

/** The rows a report is about, in its period and the one it is compared with, after its filters. */
function rows(s: Sentence, r: Report, d: Dates): void {
  s.add(fixed` from (select false as earlier, v.day as at, v.* from `, r.set.view, fixed` v where v.day between `).value(d.from, DATE_T).add(fixed` and `).value(d.to, DATE_T);
  if (d.compare) {
    const by = apart(d);
    s.add(fixed` union all select true, (v.day + make_interval(months => `).value(by.months, INT).add(fixed`, days => `).value(by.days, INT).add(fixed`))::date, v.* from `, r.set.view, fixed` v where v.day between `)
      .value(d.compare.from, DATE_T).add(fixed` and `).value(d.compare.to, DATE_T);
  }
  s.add(fixed`) x`);
  r.filters.forEach((f, i) => {
    s.add(i ? fixed` and (` : fixed` where (`, f.field.value);
    if (f.op === 'is') s.add(fixed`) = `).value(f.values[0]!, TEXT);
    else if (f.op === 'is_not') s.add(fixed`) is distinct from `).value(f.values[0]!, TEXT);
    else if (f.op === 'one_of') s.add(fixed`) = any(`).value(f.values, TEXTS).add(fixed`)`);
    else s.add(fixed`) is null`);
  });
}

/**
 * One row for each group, `limit` at most, in the order asked. Beside each, the whole: how many groups there
 * are, and every measure's total over all of them, worked out before anything is left off.
 */
export function compile(r: Report, d: Dates, limit: number): Sentence {
  const s = new Sentence().add(fixed`with r as (select `);
  const cols: Fixed[][] = [];
  r.groupBy.forEach((g, i) => { cols.push([fixed`(`, g.value, fixed`)`, AS, G[i]!]); cols.push([fixed`max(`, g.label ?? g.value, fixed`)`, AS, L[i]!]); });
  r.measures.forEach((m, i) => {
    cols.push([fixed`coalesce(sum(`, m.of, fixed`) filter (where not x.earlier), 0)`, AS, M[i]!]);
    cols.push([fixed`coalesce(sum(`, m.of, fixed`) filter (where x.earlier), 0)`, AS, B[i]!]);
  });
  cols.forEach((c, i) => { if (i) s.add(COMMA); s.add(...c); });
  rows(s, r, d);
  if (r.groupBy.length) s.add(fixed` group by `).list(r.groupBy.map((_, i) => G[i]!), COMMA);
  s.add(fixed`) select count(*) over () as n`);
  r.groupBy.forEach((_, i) => s.add(COMMA, G[i]!, COMMA, L[i]!));
  r.measures.forEach((_, i) => s.add(COMMA, M[i]!, TEXT, COMMA, B[i]!, TEXT, fixed`, (sum(`, M[i]!, fixed`) over ())::text as `, T[i]!, fixed`, (sum(`, B[i]!, fixed`) over ())::text as `, TB[i]!));
  s.add(fixed` from r`);
  if (r.groupBy.length) {
    // A group with nothing in it, now or before, is no line: an account a filter left empty, say.
    s.add(fixed` where `).list(r.measures.flatMap((_, i) => [M[i]!, B[i]!]), fixed` <> 0 or `).add(fixed` <> 0`);
    s.add(fixed` order by `);
    const sort = r.definition.sort ?? (r.groupBy[0]!.month ? { by: 'month', direction: 'up' as const } : { by: r.measures[0]!.key, direction: 'down' as const });
    const g = r.groupBy.findIndex((x) => x.key === sort.by);
    const way = sort.direction === 'down' ? fixed` desc nulls last` : fixed` asc nulls last`;
    if (g >= 0) s.add(...(r.groupBy[g]!.month ? [G[g]!] : [fixed`lower(coalesce(`, L[g]!, fixed`, `, G[g]!, fixed`))`]), way);
    // r.: the figure itself. By its bare name the text shown for it would be put in order, 9 after 10.
    else s.add(fixed`r.`, M[r.measures.findIndex((x) => x.key === sort.by)]!, way);
    // The same every time it is run.
    for (let i = 0; i < r.groupBy.length; i++) s.add(COMMA, G[i]!, fixed` nulls last`);
  }
  return s.add(fixed` limit `).value(limit, INT);
}

/** The documents behind one line of a report: the same period and filters, and the line's own groups. */
export function compileBehind(r: Report, d: Dates, keys: readonly (string | null)[], limit: number): Sentence {
  const b = r.set.behind;
  const s = new Sentence().add(fixed`select to_char(x.day, 'YYYY-MM-DD') as day, `, b.number, fixed` as number, `, b.words, fixed` as words, `, b.kind, fixed` as kind, `, b.id, fixed` as id, (`, r.measures[0]!.of, fixed`)::text as amount, count(*) over () as n, (sum(`, r.measures[0]!.of, fixed`) over ())::text as total`);
  rows(s, r, { ...d, compare: null });
  // Every filter is a bracket of its own, so one more always follows on.
  s.add(r.filters.length ? fixed` and (` : fixed` where (`, r.measures[0]!.of, fixed`) <> 0`);
  // Null is a line of its own: "none given".
  r.groupBy.forEach((g, i) => s.add(fixed` and (`, g.value, fixed`) is not distinct from `).value(keys[i] ?? null, TEXT));
  return s.add(fixed` order by x.day desc, (`, b.order, fixed`) desc limit `).value(limit, INT);
}

/** What a column holds, by name, for choosing one to look for. */
export function compileChoices(set: DataSet, field: Field, like: string | null, limit: number): Sentence {
  return new Sentence().add(fixed`select value, label from (select (`, field.value, fixed`) as value, max(`, field.label ?? field.value, fixed`) as label from (select v.*, v.day as at from `, set.view, fixed` v) x group by 1) y where value is not null and (`)
    .value(like, TEXT).add(fixed` is null or label ilike `).value(like, TEXT).add(fixed`) order by lower(label), value limit `).value(limit, INT);
}

/** The names of some of a column's values. */
export function compileNames(set: DataSet, field: Field, values: readonly string[]): Sentence {
  return new Sentence().add(fixed`select (`, field.value, fixed`) as value, max(`, field.label ?? field.value, fixed`) as label from (select v.*, v.day as at from `, set.view, fixed` v) x where (`, field.value, fixed`) = any(`).value(values, TEXTS).add(fixed`) group by 1`);
}

/** Does the person still hold all of it? Asked in the same moment as the figures. */
export function compileMay(needs: readonly Need[]): Sentence {
  const [m, a] = [needs.map((n) => n.split(':')[0]!), needs.map((n) => n.split(':')[1]!)];
  return new Sentence().add(fixed`select coalesce(bool_and(app_can(n.m, n.a)), false) as may from unnest(`).value(m, TEXTS).add(fixed`, `).value(a, TEXTS).add(fixed`) as n(m, a)`);
}

export const tooMany = () => unprocessable('TOO_MANY_ROWS', `This makes more than ${REPORT_CAPS.groups.toLocaleString('en-KE')} lines. Group it by less, choose a shorter period, or show the top of it.`);
