import { csvText, type CsvValue } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit } from './books.js';
import { assertCan, type Action, type Actor, type Module } from './permissions.js';
import { CATALOGUE, CATALOGUE_VERSION, needsOf, type Field, type Need } from './report-catalogue.js';
import { compile, compileBehind, compileChoices, compileMay, compileNames, datesOf, oneOnly, readReport, REPORT_CAPS, tooMany, type Report } from './report-compiler.js';
import type { Sentence } from './report-sql.js';
import type { Slots } from './report-slots.js';
import { isUuid, kenyaDate } from './validate.js';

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
      measures: [...s.measures.values()].filter((m) => may(m.needs)).map((m) => ({ key: m.key, words: m.words, about: m.about, unit: m.unit, within: m.within ?? null })),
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
  // What adds up only within one item has no total over several.
  const whole = measures.map((m) => !m.within || oneOnly(report.filters, m.within));
  const total = {
    values: measures.map((_, i) => (whole[i] ? figure(raw[0]?.[`t${i}`] ?? '0') : null)),
    before: compared ? measures.map((_, i) => (whole[i] ? figure(raw[0]?.[`tb${i}`] ?? '0') : null)) : null,
  };
  const less = (all: (number | null)[], shown: (r: Row) => number[]) => all.map((t, i) => t === null ? null : rounded(t - rows.reduce((a, r) => a + shown(r)[i]!, 0)));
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

const BEHIND = 200;
/** The documents behind one line: at most 200, newest first, with what all of them come to. */
export async function behind(b: Built, body: unknown) {
  assertCan(b.actor, 'reports', 'view');
  const m = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const report = readReport(m.report);
  const keys = m.keys;
  if (!Array.isArray(keys) || keys.length !== report.groupBy.length || !keys.every((k) => k === null || (typeof k === 'string' && k.length <= 200 && !/[\u0000-\u001f\ud800-\udfff]/u.test(k)))) throw badRequest('INVALID_REPORT', 'Open a line of the report to see what is behind it');
  assertNeeds(b.actor, report.needs);
  const rows = await asViewer(b, null, report.needs, (ask) => ask<{ day: string; number: string | null; words: string | null; kind: string; id: string; amount: string; n: string; total: string }>(
    compileBehind(report, datesOf(report.definition, kenyaDate(b.deps.now())), keys as (string | null)[], BEHIND)));
  const { links } = report.set.behind;
  return {
    measure: { words: report.measures[0]!.words, unit: report.measures[0]!.unit }, count: Number(rows[0]?.n ?? 0), total: figure(rows[0]?.total ?? '0'),
    items: rows.map((r) => {
      const to = links.get(r.kind);
      return { day: r.day, number: r.number, words: r.words, amount: figure(r.amount), link: to && b.actor.can(...parts(to.needs)) ? { kind: r.kind, id: r.id } : null };
    }),
  };
}

// ------------------------------------------------------------------------------------------ saved reports

interface SavedRow { id: string; owner_id: string; owner: string; name: string; definition: unknown; shared: 'private' | 'company'; revision: number; updated_at: Date }
const SAVED = `select s.id, s.owner_id, u.display_name as owner, s.name, s.definition, s.shared, s.revision, s.updated_at from saved_reports s join users u on u.id = s.owner_id where s.archived_at is null`;
/** The report, if the catalogue still has all of it and this person may see all it is about. */
function opened(actor: Actor, definition: unknown): { report: Report | null; closed: 'gone' | 'not_yours' | null } {
  let report: Report;
  try { report = readReport(definition); } catch (err) { if (err instanceof ApiError) return { report: null, closed: 'gone' }; throw err; }
  return report.needs.every((n) => actor.can(...parts(n))) ? { report, closed: null } : { report: null, closed: 'not_yours' };
}
function savedOut(actor: Actor, r: SavedRow) {
  const { report, closed } = opened(actor, r.definition);
  const mine = r.owner_id === actor.userId;
  return {
    id: r.id, name: r.name, title: report ? titleOf(report) : null, shared: r.shared === 'company', mine, by: r.owner, revision: r.revision, changedAt: new Date(r.updated_at).toISOString(),
    /** Why one's own can't be opened now: it uses something Axyon no longer has, or a right one has lost. */
    closed, can: { change: mine, putAway: mine || actor.can('reports', 'edit') },
  };
}

/** One's own reports and those shared with the company that this person may open, by name. */
export async function listSaved(sql: Sql, actor: Actor) {
  assertCan(actor, 'reports', 'view');
  const { rows } = await sql.query<SavedRow>(`${SAVED} order by lower(s.name), s.id limit 500`);
  return rows.map((r) => savedOut(actor, r)).filter((r) => r.mine || r.closed === null);
}
async function savedRow(sql: Sql, id: string, lock = false): Promise<SavedRow> {
  if (!isUuid(id)) throw notFound('Report');
  if (lock) await sql.query(`select 1 from saved_reports where id = $1::uuid for update`, [id]);
  const { rows } = await sql.query<SavedRow>(`${SAVED} and s.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Report');
  return rows[0];
}
export async function getSaved(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'reports', 'view');
  const r = await savedRow(sql, id);
  const out = savedOut(actor, r);
  if (!out.mine && out.closed) throw notFound('Report');
  // One's own that no longer opens still has its name, and can be put away. Its choices stay unsaid.
  return { ...out, definition: opened(actor, r.definition).report?.definition ?? null };
}

function nameOf(v: unknown): string {
  const name = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!name || name.length > 120 || /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u.test(name)) throw badRequest('INVALID_NAME', 'Give the report a name of up to 120 characters');
  return name;
}
const fields = (body: unknown) => (body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {});
/** What the database refused past what is asked here first. */
async function kept<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (err) {
    if (pgCode(err) === 'P0070') throw conflict('TOO_MANY_SAVED', 'You have 50 saved reports. Put one away first.');
    if (pgCode(err) === '23514') throw badRequest('INVALID_NAME', 'That name can’t be used. Use letters, numbers and simple punctuation.');
    throw err;
  }
}

export async function saveReport(sql: Sql, deps: Deps, actor: Actor, body: unknown) {
  assertCan(actor, 'reports', 'view');
  const b = fields(body);
  const report = readReport(b.report);
  assertNeeds(actor, report.needs);
  const name = nameOf(b.name);
  const id = deps.newId();
  await kept(() => sql.query(
    `insert into saved_reports (id, company_id, owner_id, name, definition, catalogue_version, needs, shared) values ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6::int, $7::text[], 'private')`,
    [id, actor.companyId, actor.userId, name, JSON.stringify(report.definition), CATALOGUE_VERSION, report.needs]));
  await audit(sql, actor, 'report.saved', 'saved_report', id, { dataset: report.set.key });
  return getSaved(sql, actor, id);
}
/** Change one's own: its name and choices, from the state it was read in. */
export async function changeSaved(sql: Sql, actor: Actor, id: string, body: unknown) {
  assertCan(actor, 'reports', 'view');
  const b = fields(body);
  const r = await savedRow(sql, id, true);
  if (r.owner_id !== actor.userId) throw forbidden('Only the person who made this report can change it. Save a copy of your own instead.');
  const report = readReport(b.report);
  assertNeeds(actor, report.needs);
  const name = nameOf(b.name);
  if (b.revision !== r.revision) throw conflict('CHANGED_SINCE', 'This report was changed since you opened it. Open it again.');
  await kept(() => sql.query(`update saved_reports set name = $2, definition = $3::jsonb, catalogue_version = $4::int, needs = $5::text[] where id = $1::uuid`, [id, name, JSON.stringify(report.definition), CATALOGUE_VERSION, report.needs]));
  await audit(sql, actor, 'report.changed', 'saved_report', id, { dataset: report.set.key, shared: r.shared === 'company' });
  return getSaved(sql, actor, id);
}
/** Share with everyone in the company who may see all of it, or stop. The choices are shared, never the figures. */
export async function shareSaved(sql: Sql, actor: Actor, id: string, share: boolean) {
  assertCan(actor, 'reports', 'view');
  const r = await savedRow(sql, id, true);
  if (r.owner_id !== actor.userId) throw forbidden('Only the person who made this report can share it.');
  if (share && !opened(actor, r.definition).report) throw conflict('REPORT_CLOSED', 'This report can’t be opened any more, so it can’t be shared.');
  if ((r.shared === 'company') !== share) {
    await sql.query(`update saved_reports set shared = $2 where id = $1::uuid`, [id, share ? 'company' : 'private']);
    await audit(sql, actor, share ? 'report.shared' : 'report.unshared', 'saved_report', id, {});
  }
  return getSaved(sql, actor, id);
}
export async function putAwaySaved(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'reports', 'view');
  const r = await savedRow(sql, id, true);
  if (r.owner_id !== actor.userId && !actor.can('reports', 'edit')) throw forbidden('Only the person who made this report can put it away, or someone who looks after reports.');
  await sql.query(`update saved_reports set archived_at = now() where id = $1::uuid`, [id]);
  await audit(sql, actor, 'report.put_away', 'saved_report', id, { own: r.owner_id === actor.userId });
  return { ok: true };
}

// ------------------------------------------------------------------------------------------ the file

const shortDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const monthWords = (key: string) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
/** The whole report as a file: up to 5,000 lines, with what it is about, what was left off and the totals. */
export async function exportReport(b: Built, body: unknown) {
  assertCan(b.actor, 'reports', 'view');
  assertCan(b.actor, 'reports', 'export');
  const m = fields(body);
  const report = readReport(m.report);
  const name = m.name === undefined || m.name === null ? null : nameOf(m.name);
  const saved = m.savedId === undefined || m.savedId === null ? null : m.savedId;
  if (saved !== null && !isUuid(saved)) throw badRequest('INVALID_REPORT', 'The report can’t be read');
  const r = await runReport(b, report, REPORT_CAPS.groups);
  // Only what Axyon worked out is a number in the file. Everything else is text, whatever it looks like.
  const amount = (v: number | null, i: number) => (v === null ? '' : r.measures[i]!.unit === 'money' ? v / 100 : v);
  const line = (labels: string[], values: (number | null)[], before: (number | null)[] | null): CsvValue[] => [...labels, ...values.flatMap((v, i) => (before ? [amount(v, i), amount(before[i]!, i)] : [amount(v, i)]))];
  const wide = Math.max(1, r.columns.length);
  const beside = (first: string): string[] => [first, ...Array<string>(wide - 1).fill('')];
  const rows: CsvValue[][] = [
    [name ?? r.title], ...(name ? [[r.title]] : []),
    [r.dates.all ? 'Everything up to today and after' : `${shortDay(r.dates.from)} to ${shortDay(r.dates.to)}, by ${r.set.day}`],
    ...(r.dates.compare ? [[`Before: ${shortDay(r.dates.compare.from)} to ${shortDay(r.dates.compare.to)}`]] : []),
    ...r.filters.map((f) => [`Only where: ${f.words}`]), ['Amounts are in Kenyan shillings.'], [],
    [...(r.columns.length ? r.columns.map((c) => c.words) : ['']), ...r.measures.flatMap((x) => (r.dates.compare ? [x.words, `${x.words}, before`] : [x.words]))],
    ...r.rows.map((x) => line(x.labels.map((l, i) => (r.columns[i]!.month && x.keys[i] ? monthWords(l) : l)), x.values, x.before)),
    ...(r.others ? [line(beside(`${r.others.groups.toLocaleString('en-KE')} others`), r.others.values, r.others.before)] : []),
    line(beside('Total'), r.total.values, r.total.before),
  ];
  await b.deps.db.run('axyon_app', { companyId: b.actor.companyId, userId: b.actor.userId }, (sql) =>
    audit(sql, b.actor, 'report.exported', 'saved_report', saved ?? 'not saved', { dataset: r.set.key, lines: r.rows.length }));
  return { filename: `axyon-report-${r.today}.csv`, csv: csvText(rows) };
}
