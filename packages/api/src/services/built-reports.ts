import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, unprocessable } from '../errors.js';
import { assertCan, type Action, type Actor, type Module } from './permissions.js';
import { CATALOGUE, CATALOGUE_VERSION, needsOf, type DataSet, type Field, type Need } from './report-catalogue.js';
import { compile, compileChoices, compileMay, compileNames, datesOf, readReport, REPORT_CAPS, tooMany, type Report } from './report-compiler.js';
import type { Sentence } from './report-sql.js';
import type { Slots } from './report-slots.js';
import { kenyaDate } from './validate.js';

/**
 * Reports people build themselves. Each runs as whoever is looking, in the reports role, in a read-only
 * transaction of its own (db.ts), and shows all of what it is about or nothing.
 */
export interface Built { deps: Deps; slots: Slots; actor: Actor }

const parts = (n: Need) => n.split(':') as [Module, Action];
/** Refused before anything is looked up. The catalogue is open to read, so naming the area tells nobody anything. */
export function assertNeeds(actor: Actor, needs: readonly Need[]): void {
  for (const n of needs) assertCan(actor, ...parts(n));
}

/** Runs a report's statements as its viewer. What stops it becomes plain words; anything else stays our fault. */
async function asViewer<T>(b: Built, person: string | null, needs: readonly Need[], fn: (ask: <R>(s: Sentence) => Promise<R[]>) => Promise<T>): Promise<T> {
  return b.slots.run(person, async () => {
    try {
      return await b.deps.db.run('axyon_reports', { companyId: b.actor.companyId, userId: b.actor.userId }, async (sql: Sql) => {
        const ask = async <R>(s: Sentence) => (await sql.query<R>(s.text, [...s.values])).rows;
        // A right taken away since the first look: refused here, and never an empty report.
        const [may] = await ask<{ may: boolean }>(compileMay(needs));
        if (!may?.may) throw new ApiError(403, 'FORBIDDEN', 'Your role no longer shows you this. Ask your company admin.');
        return fn(ask);
      });
    } catch (err) {
      // Its time ran out (57014: one statement; 25P03, 25P04: the whole of it), or it would not wait for a lock.
      if (['57014', '25P03', '25P04', '55P03'].includes(pgCode(err) ?? '')) throw unprocessable('REPORT_TOO_SLOW', 'This report took too long. Choose a shorter period, or group it by less.');
      throw err;
    }
  });
}

/** A figure as the database added it up. Past what can be held exactly it is refused, never rounded. */
function figure(text: string): number {
  const n = Number(text);
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) throw unprocessable('TOO_LARGE_TO_SHOW', 'A figure in this report is too large to show exactly. Choose a shorter period.');
  return n;
}

/** What this person may build with, in plain words. */
export function describeCatalogue(actor: Actor) {
  assertCan(actor, 'reports', 'view');
  const may = (needs: readonly Need[] | undefined) => (needs ?? []).every((n) => actor.can(...parts(n)));
  return {
    version: CATALOGUE_VERSION,
    caps: { groupBy: REPORT_CAPS.groupBy, measures: REPORT_CAPS.measures, filters: REPORT_CAPS.filters, oneOf: REPORT_CAPS.oneOf, top: REPORT_CAPS.top, years: REPORT_CAPS.years },
    sets: [...CATALOGUE.values()].filter((s) => may(s.needs)).map((s) => ({
      key: s.key, words: s.words, about: s.about, day: s.day, start: s.start,
      fields: [...s.fields.values()].filter((f) => may(f.needs)).map((f) => ({ key: f.key, words: f.words, about: f.about, month: f.month ?? false, codes: f.codes ? [...f.codes].map(([value, label]) => ({ value, label })) : null })),
      measures: [...s.measures.values()].filter((m) => may(m.needs)).map((m) => ({ key: m.key, words: m.words, about: m.about, unit: m.unit })),
    })),
  };
}

const CHOICES = 50;
/** What a column can be, to choose from: at most 50, by name. */
export async function choices(b: Built, query: Record<string, unknown>) {
  assertCan(b.actor, 'reports', 'view');
  const set = typeof query.dataset === 'string' ? CATALOGUE.get(query.dataset) : undefined;
  const field = set && typeof query.field === 'string' ? set.fields.get(query.field) : undefined;
  if (!set || !field || field.month) throw badRequest('NOT_IN_CATALOGUE', 'Axyon has no such list to choose from');
  const needs = needsOf(set, [field]);
  assertNeeds(b.actor, needs);
  const q = typeof query.q === 'string' ? query.q.trim().slice(0, 60) : '';
  if (/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(q)) throw badRequest('INVALID_SEARCH', 'Search with letters and numbers');
  if (field.codes) return { items: [...field.codes].filter(([, w]) => w.toLowerCase().includes(q.toLowerCase())).map(([value, label]) => ({ value, label })), more: false };
  const like = q ? `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%` : null;
  const rows = await asViewer(b, null, needs, (ask) => ask<{ value: string; label: string | null }>(compileChoices(set, field, like, CHOICES + 1)));
  return { items: rows.slice(0, CHOICES).map((r) => ({ value: r.value, label: r.label ?? r.value })), more: rows.length > CHOICES };
}

const NONE = 'None given';
const wordOf = (f: Field, value: string | null, label: string | null) => (value === null ? NONE : f.codes?.get(value) ?? label ?? value);

export interface Row { keys: (string | null)[]; labels: string[]; values: number[]; before: number[] | null }
export type Run = Awaited<ReturnType<typeof runReport>>;

/** Runs a report. `most`: how many lines come back; the totals are always of every line there is. */
export async function runReport(b: Built, report: Report, most: number) {
  assertNeeds(b.actor, report.needs);
  const today = kenyaDate(b.deps.now());
  const dates = datesOf(report.definition, today);
  const { set, groupBy, measures, definition } = report;
  const limit = Math.min(definition.top ?? most, most);
  type Raw = Record<string, string | null> & { n: string };
  const { raw, names } = await asViewer(b, b.actor.userId, report.needs, async (ask) => {
    const found = await ask<Raw>(compile(report, dates, limit));
    // The names of what the filters look for, to say them in words.
    const named = new Map<string, string>();
    for (const f of report.filters) {
      if (f.field.codes || !f.field.label || !f.values.length) continue;
      for (const r of await ask<{ value: string; label: string | null }>(compileNames(set, f.field, f.values))) named.set(`${f.field.key} ${r.value}`, r.label ?? r.value);
    }
    return { raw: found, names: named };
  });
  const groups = groupBy.length ? Number(raw[0]?.n ?? 0) : 1;
  if (groups > REPORT_CAPS.groups && definition.top === null) throw tooMany();
  const compared = dates.compare !== null;
  const rows: Row[] = groupBy.length ? raw.map((r) => ({
    keys: groupBy.map((_, i) => r[`g${i}`] ?? null),
    labels: groupBy.map((g, i) => wordOf(g, r[`g${i}`] ?? null, r[`l${i}`] ?? null)),
    values: measures.map((_, i) => figure(r[`m${i}`]!)),
    before: compared ? measures.map((_, i) => figure(r[`b${i}`]!)) : null,
  })) : [];
  const total = {
    values: measures.map((_, i) => figure(raw[0]?.[`t${i}`] ?? '0')),
    before: compared ? measures.map((_, i) => figure(raw[0]?.[`tb${i}`] ?? '0')) : null,
  };
  const less = (all: number[], shown: (r: Row) => number[]) => all.map((t, i) => rounded(t - rows.reduce((a, r) => a + shown(r)[i]!, 0)));
  return {
    definition, dates: { from: dates.from, to: dates.to, compare: dates.compare, all: 'preset' in definition.period && definition.period.preset === 'all' }, today,
    title: titleOf(report),
    set: { key: set.key, words: set.words, day: set.day },
    columns: groupBy.map((g) => ({ key: g.key, words: g.words, month: g.month ?? false })),
    measures: measures.map((m) => ({ key: m.key, words: m.words, about: m.about, unit: m.unit })),
    filters: report.filters.map((f) => ({ field: f.field.key, words: filterWords(f, (v) => f.field.codes?.get(v) ?? names.get(`${f.field.key} ${v}`) ?? (f.field.label ? 'something that isn’t there' : v)) })),
    rows, groups, total,
    /** The lines there are beyond those here, and what they come to. */
    others: groups > rows.length && groupBy.length ? { groups: groups - rows.length, values: less(total.values, (r) => r.values), before: total.before ? less(total.before, (r) => r.before!) : null } : null,
  };
}
/** Hours and quantities have decimals: a difference of two sums is theirs, to three places. */
const rounded = (n: number) => (Number.isInteger(n) ? n : Math.round(n * 1000) / 1000);

/** "Sales by Client and Month". */
export function titleOf(r: { measures: { words: string }[]; groupBy: { words: string }[] }): string {
  const and = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
  const small = (w: string) => (/^[A-Z]{2}/.test(w) ? w : w[0]!.toLowerCase() + w.slice(1));
  return `${and(r.measures.map((m, i) => (i ? small(m.words) : m.words)))}${r.groupBy.length ? ` by ${and(r.groupBy.map((g) => small(g.words)))}` : ''}`;
}
function filterWords(f: Report['filters'][number], name: (v: string) => string): string {
  if (f.op === 'is_empty') return `${f.field.words}: none given`;
  if (f.op === 'one_of') return `${f.field.words} is one of ${f.values.map(name).join(', ')}`;
  return `${f.field.words} ${f.op === 'is' ? 'is' : 'is not'} ${name(f.values[0]!)}`;
}

/** What the page asks for: at most 500 lines, for anyone. The whole file is a download (reports:export). */
export async function runForPage(b: Built, body: unknown) {
  assertCan(b.actor, 'reports', 'view');
  return runReport(b, readReport(body), REPORT_CAPS.onScreen);
}
export type { DataSet };
