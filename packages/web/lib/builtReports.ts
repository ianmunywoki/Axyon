import { PRESETS } from '@axyon/ledger';
import { amt, shortDate } from './periods';
import { formatMoney } from './money';

/** Reports people build themselves: what the pages say and draw. The figures are the API's (services/built-reports.ts). */

export type Unit = 'money' | 'count' | 'hours' | 'quantity';
export interface FieldInfo { key: string; words: string; about: string; month: boolean; codes: { value: string; label: string }[] | null }
export interface MeasureInfo { key: string; words: string; about: string; unit: Unit; within: string | null }
export interface SetInfo { key: string; words: string; about: string; day: string; start: { groupBy: string; measure: string }; fields: FieldInfo[]; measures: MeasureInfo[] }
export interface CatalogueInfo { version: number; caps: { groupBy: number; measures: number; filters: number; oneOf: number; top: number; years: number }; sets: SetInfo[] }

export type FilterOp = 'is' | 'is_not' | 'one_of' | 'is_empty';
export interface FilterChoice { field: string; op: FilterOp; value?: string | string[] }
export interface ReportChoices {
  dataset: string;
  groupBy: string[];
  measures: string[];
  filters: FilterChoice[];
  period: { preset: string } | { from: string; to: string };
  compare: 'none' | 'previous' | 'last_year';
  sort: { by: string; direction: 'up' | 'down' } | null;
  top: number | null;
}

export interface BuiltRow { keys: (string | null)[]; labels: string[]; values: number[]; before: number[] | null }
export interface BuiltReport {
  definition: ReportChoices;
  dates: { from: string; to: string; compare: { from: string; to: string } | null; all: boolean };
  today: string;
  title: string;
  set: { key: string; words: string; day: string };
  columns: { key: string; words: string; month: boolean }[];
  measures: { key: string; words: string; about: string; unit: Unit }[];
  filters: { field: string; words: string }[];
  rows: BuiltRow[];
  groups: number;
  /** Null where a total would add up different things: a quantity over several items. */
  total: { values: (number | null)[]; before: (number | null)[] | null };
  others: { groups: number; values: (number | null)[]; before: (number | null)[] | null } | null;
}
export interface BehindLine {
  measure: { words: string; unit: Unit };
  count: number;
  total: number;
  items: { day: string; number: string | null; words: string | null; amount: number; link: { kind: string; id: string } | null }[];
}
export interface SavedReport {
  id: string; name: string; title: string | null; shared: boolean; mine: boolean; by: string; revision: number; changedAt: string;
  closed: 'gone' | 'not_yours' | null;
  can: { change: boolean; putAway: boolean };
}
export type OpenedReport = SavedReport & { definition: ReportChoices | null };

// ------------------------------------------------------------------ choosing

const base = { filters: [], compare: 'none' as const, sort: null, top: null };
/** A first report for each question an owner asks. One the person may not open is not offered. */
export const STARTS: { key: string; words: string; about: string; choices: ReportChoices }[] = [
  { key: 'sales', words: 'Sales by client this year', about: 'Who buys the most, after credit notes.', choices: { ...base, dataset: 'invoices', groupBy: ['client'], measures: ['after_credits'], period: { preset: 'this_year' } } },
  { key: 'costs', words: 'Costs by month', about: 'What the business cost you, month by month.', choices: { ...base, dataset: 'ledger', groupBy: ['month'], measures: ['costs'], period: { preset: 'this_year' } } },
  { key: 'owed', words: 'Who owes us', about: 'What each client still has to pay.', choices: { ...base, dataset: 'invoices', groupBy: ['client'], measures: ['owed'], period: { preset: 'all' } } },
  { key: 'owe', words: 'What we owe', about: 'What each supplier is still to get.', choices: { ...base, dataset: 'bills', groupBy: ['supplier'], measures: ['owed'], period: { preset: 'all' } } },
  { key: 'moneyIn', words: 'Money in by method', about: 'M-Pesa, bank, Paystack or Wise.', choices: { ...base, dataset: 'money_in', groupBy: ['channel'], measures: ['amount'], period: { preset: 'this_year' } } },
  { key: 'hours', words: 'Hours by person', about: 'Who worked how much this month.', choices: { ...base, dataset: 'time', groupBy: ['person'], measures: ['hours'], period: { preset: 'this_month' } } },
];
export const startsFor = (sets: SetInfo[]) => STARTS.filter((s) => sets.some((x) => x.key === s.choices.dataset));

/** Another area: its own first choice, over the same days. */
export const startOf = (set: SetInfo, before: ReportChoices | null): ReportChoices => ({ ...base, dataset: set.key, groupBy: [set.start.groupBy], measures: [set.start.measure], period: before?.period ?? { preset: 'this_year' } });

export const PERIODS: { value: string; label: string }[] = [...PRESETS.filter((p) => p.value !== 'custom'), { value: 'all', label: 'Everything' }, { value: 'custom', label: 'Dates I choose' }];
export const periodChoice = (p: ReportChoices['period']): string => ('preset' in p ? p.preset : 'custom');

/** Nothing may be put in order by what is no longer there, and "the first ten" needs lines. */
export function settled(c: ReportChoices): ReportChoices {
  const shown = [...c.groupBy, ...c.measures];
  return {
    ...c,
    sort: c.sort && shown.includes(c.sort.by) ? c.sort : null,
    top: c.groupBy.length ? c.top : null,
    compare: periodChoice(c.period) === 'all' ? 'none' : c.compare,
  };
}
/** Is one item asked for alone? A quantity needs that, or a line for each. */
const alone = (c: ReportChoices, key: string) => c.filters.some((f) => f.field === key && (f.op === 'is' || (f.op === 'one_of' && f.value?.length === 1)));
/** What stops the report from running, in words, before it is asked for. */
export function missing(c: ReportChoices, set: SetInfo): string | null {
  if (!('preset' in c.period)) {
    if (!c.period.from || !c.period.to) return 'Choose both dates.';
    if (c.period.from > c.period.to) return 'The first day is after the last.';
  }
  const m = set.measures.find((x) => c.measures.includes(x.key) && x.within && !c.groupBy.includes(x.within) && !alone(c, x.within));
  if (m) return `“${m.words}” is for one thing at a time, because different goods don’t add up. Group it by ${set.fields.find((f) => f.key === m.within)?.words.toLowerCase() ?? 'item'}, or choose one.`;
  return null;
}

/** Two reports ask for the same thing. */
export const sameChoices = (a: ReportChoices | null, b: ReportChoices | null) => JSON.stringify(a && ordered(a)) === JSON.stringify(b && ordered(b));
const ordered = (c: ReportChoices) => [c.dataset, c.groupBy, c.measures, c.filters.map((f) => [f.field, f.op, f.value ?? null]), 'preset' in c.period ? c.period.preset : [c.period.from, c.period.to], c.compare, c.sort && [c.sort.by, c.sort.direction], c.top];

/** The next order when a column's title is clicked: names from A, figures from the largest; again turns it round. */
export function nextSort(r: BuiltReport, key: string): ReportChoices['sort'] {
  const now = sortNow(r);
  if (now?.by === key) return { by: key, direction: now.direction === 'up' ? 'down' : 'up' };
  return { by: key, direction: r.columns.some((c) => c.key === key) ? 'up' : 'down' };
}
/** The order the lines came in, whether or not one was chosen. */
export function sortNow(r: BuiltReport): NonNullable<ReportChoices['sort']> | null {
  if (r.definition.sort) return r.definition.sort;
  if (!r.columns.length) return null;
  return r.columns[0]!.month ? { by: r.columns[0]!.key, direction: 'up' } : { by: r.measures[0]!.key, direction: 'down' };
}

// ------------------------------------------------------------------ saying

const plain = (n: number, places: number) => `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-KE', { maximumFractionDigits: places })}`;
/** A figure by itself: "KES 47,650.00", "12.5 hours", "3". */
export function figureText(v: number | null, unit: Unit): string {
  if (v === null) return '–';
  if (unit === 'money') return formatMoney(v);
  if (unit === 'hours') return `${plain(v, 2)} ${Math.abs(v) === 1 ? 'hour' : 'hours'}`;
  return plain(v, 3);
}
/** The same in a column, whose title says what it is. */
export const cellText = (v: number | null, unit: Unit): string => (v === null ? '–' : unit === 'money' ? amt(v) : plain(v, unit === 'hours' ? 2 : 3));

export const monthText = (key: string, short = false) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: short ? 'short' : 'long', year: 'numeric', timeZone: 'UTC' });
export const labelOf = (r: BuiltReport, row: BuiltRow, i: number) => (r.columns[i]!.month && row.keys[i] ? monthText(row.keys[i]!) : row.labels[i]!);
export const rowLabel = (r: BuiltReport, row: BuiltRow) => row.labels.map((_, i) => labelOf(r, row, i)).join(' · ');
export const periodText = (r: BuiltReport) => (r.dates.all ? 'Everything' : r.dates.from === r.dates.to ? shortDate(r.dates.from) : `${shortDate(r.dates.from)} to ${shortDate(r.dates.to)}`);

// ------------------------------------------------------------------ drawing

export interface Bar { id: string; label: string; short: string; value: number; before: number | null; row: BuiltRow | null }
export interface Bars { way: 'across' | 'up'; measure: number; bars: Bar[]; rest: { groups: number; value: number } | null }
const ACROSS = 12;
const UP = 60;

/**
 * The bars of a report: what is drawn and what is left over always come to its total. By month they stand
 * up in the months' own order, a month with nothing in its place. Otherwise the largest twelve lie across.
 * Null when there is nothing to draw, or nothing that can be put side by side (litres beside boxes).
 */
export function barsOf(r: BuiltReport): Bars | null {
  const measure = r.total.values.findIndex((v) => v !== null);
  if (measure < 0 || !r.rows.length) return null;
  const bar = (row: BuiltRow, i: number): Bar => ({ id: String(i), label: rowLabel(r, row), short: rowLabel(r, row), value: row.values[measure]!, before: row.before?.[measure] ?? null, row });
  const all = r.rows.map(bar);
  const left = (drawn: Bar[]) => {
    const groups = r.groups - drawn.filter((b) => b.row).length;
    return groups > 0 ? { groups, value: round(r.total.values[measure]! - drawn.reduce((a, b) => a + b.value, 0)) } : null;
  };
  if (r.columns.length === 1 && r.columns[0]!.month) {
    const have = new Map(all.filter((b) => b.row!.keys[0] !== null).map((b) => [b.row!.keys[0]!, b]));
    const keys = [...have.keys()].sort();
    if (!keys.length) return null;
    const bars: Bar[] = [];
    for (let k = keys[0]!; k <= keys.at(-1)!; k = nextMonth(k)) {
      const b = have.get(k) ?? { id: `none-${k}`, label: monthText(k), short: '', value: 0, before: r.dates.compare ? 0 : null, row: null };
      bars.push({ ...b, short: monthText(k, true) });
    }
    const drawn = bars.slice(-UP);
    return { way: 'up', measure, bars: drawn, rest: left(drawn) };
  }
  const drawn = [...all].sort((a, b) => Math.abs(b.value) - Math.abs(a.value) || Number(a.id) - Number(b.id)).slice(0, ACROSS);
  return { way: 'across', measure, bars: drawn, rest: left(drawn) };
}
const round = (n: number) => Math.round(n * 1000) / 1000;
const nextMonth = (k: string) => (k.slice(5) === '12' ? `${Number(k.slice(0, 4)) + 1}-01` : `${k.slice(0, 5)}${String(Number(k.slice(5)) + 1).padStart(2, '0')}`);

/** Where zero is, and how long a bar: figures to pixels, with nothing said beyond the largest. */
export function scaleOf(bars: Bar[], length: number): { zero: number; at: (v: number) => number } {
  const all = bars.flatMap((b) => [b.value, b.before ?? 0]);
  const [lo, hi] = [Math.min(0, ...all), Math.max(0, ...all)];
  const span = hi - lo || 1;
  const at = (v: number) => ((v - lo) / span) * length;
  return { zero: at(0), at };
}

// ------------------------------------------------------------------ behind a line

/** What to ask for the documents behind a line: its own choices, by the measure shown. */
export const behindBody = (r: BuiltReport, row: BuiltRow | null, measure: number) => ({
  report: { ...r.definition, measures: [r.measures[measure]!.key], sort: null, top: null }, keys: row ? row.keys : [],
});
const PATHS: Record<string, string> = {
  invoice: 'invoices', credit_note: 'credit-notes', payment: 'money-in', receipt: 'money-in', bill: 'spend/bills', project: 'projects',
  request: 'help-desk', deal: 'pipeline/deals', item: 'stock/items', pay_run: 'people/payroll',
};
/** The document's own page. The API gives a link only to somebody who may open it. */
export const pathOf = (companyId: string, link: { kind: string; id: string } | null): string | null => (link && Object.hasOwn(PATHS, link.kind) ? `/c/${companyId}/${PATHS[link.kind]}/${encodeURIComponent(link.id)}` : null);

/** What a saved report's owner is told when it can't be opened. */
export const CLOSED: Record<'gone' | 'not_yours', string> = {
  gone: 'This report uses something Axyon no longer has, so it can’t be opened. You can put it away and build a new one.',
  not_yours: 'This report uses something your role no longer shows you. Ask your company admin if you need it.',
};
