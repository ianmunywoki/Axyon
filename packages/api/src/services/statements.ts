import { createHash } from 'node:crypto';
import {
  cleanMapping, cleanStatementText, formatKes, headingSignature, readStatement, rowsToKeep, STATEMENT_LIMITS, type StatementLine, type StatementMapping, type StatementReading,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, notFound, tooMany, unprocessable } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { accountIsUsd } from './fx.js';
import type { MoneyKind } from './money-accounts.js';
import { letGoOfImport } from './matches.js';
import { assertCan, type Actor } from './permissions.js';
import { letGo } from './statement-payments.js';
import { isUuid, kenyaDate } from './validate.js';

// Statement import (Gate 2 design, 5.3 to 5.5; migration 0044a). The browser reads a CSV file and
// sends rows of text; the file never comes here. Everything in a row is untrusted: it is bounded,
// read with the account's own saved mapping (packages/ledger/src/statement.ts), checked against what
// the account already holds, shown, and only then kept. A statement is the importer's claim, not
// proof from the bank (design 2.3), so who imported it is always kept. Nothing here posts to the
// books or matches a line.
//
// The database holds the same rules on its own (0044a): what is worked out here is for saying what is
// wrong in words, before anything is written.

const L = STATEMENT_LIMITS;
/** The largest request the two routes that take rows will read. */
export const STATEMENT_BODY_LIMIT = 2 * 1024 * 1024;
export const IMPORTS_PER_HOUR = 10;
const MAX_FILE = 10 * 1024 * 1024;

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const rowsWord = (n: number) => `${n.toLocaleString('en-GB')} ${n === 1 ? 'line' : 'lines'}`;

// -------------------------------------------------------------- accounts

interface Account { id: string; kind: MoneyKind; name: string; lastFour: string | null; archived: boolean }
interface AccountRow { id: string; kind: MoneyKind; name: string; last_four: string | null; archived: boolean; currency: string }

async function accountFor(sql: Sql, id: string): Promise<Account> {
  if (!isUuid(id)) throw notFound('That account');
  const { rows } = await sql.query<AccountRow>(
    `select id, kind, name, last_four, archived_at is not null as archived, currency from money_accounts where id = $1::uuid`, [id]);
  const r = rows[0];
  if (!r) throw notFound('That account');
  // Statement amounts are shillings until G2-16; the database refuses the first step too (0059).
  if (r.currency !== 'KES') throw accountIsUsd(r.name);
  return { id: r.id, kind: r.kind, name: r.name, lastFour: r.last_four, archived: r.archived };
}

function assertTakesStatements(a: Account) {
  if (a.kind === 'paystack') throw unprocessable('NO_STATEMENTS', 'Paystack’s payouts come straight from Paystack, so it takes no statements.');
  if (a.archived) throw conflict('ACCOUNT_ARCHIVED', `${a.name} is archived, so it takes no more statements.`);
}

// --------------------------------------------------------------- mapping

interface Profile { id: string; version: number; headings: string[]; signature: string; mapping: StatementMapping; savedBy: string; savedAt: string }

async function latestProfile(sql: Sql, accountId: string): Promise<Profile | null> {
  const { rows } = await sql.query<{ id: string; version: number; headings: string[]; signature: string; mapping: unknown; by: string; at: string }>(
    `select p.id, p.version, p.headings, p.signature, p.mapping, u.display_name as by, to_json(p.saved_at)#>>'{}' as at
       from statement_profiles p join users u on u.id = p.saved_by where p.money_account_id = $1::uuid order by p.version desc limit 1`, [accountId]);
  const r = rows[0];
  if (!r) return null;
  // Built again from what is known, whatever wrote it.
  const mapping = cleanMapping(r.mapping, r.signature.split('|').length);
  if (!mapping.ok) return null;
  return { id: r.id, version: r.version, headings: r.headings, signature: r.signature, mapping: mapping.value, savedBy: r.by, savedAt: r.at };
}

const profileView = (p: Profile | null) => (p ? { version: p.version, headings: p.headings, mapping: p.mapping, savedBy: p.savedBy, savedAt: p.savedAt } : null);

/** How this account's file is read, if anybody has said. */
export async function getStatementProfile(sql: Sql, actor: Actor, accountId: string) {
  assertCan(actor, 'statements', 'view');
  const account = await accountFor(sql, accountId);
  return { account, profile: profileView(await latestProfile(sql, account.id)), canImport: actor.can('banking', 'create'), canMap: actor.can('banking', 'edit') };
}

/** Save how this account's file is read: a new version, kept beside the ones before it. */
export async function saveStatementProfile(sql: Sql, actor: Actor, accountId: string, body: Record<string, unknown>) {
  assertCan(actor, 'banking', 'edit');
  assertCan(actor, 'statements', 'view');
  const account = await accountFor(sql, accountId);
  assertTakesStatements(account);
  const raw = body.headings;
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > L.columns || !raw.every((h) => typeof h === 'string' && h.length <= L.cell)) {
    throw badRequest('INVALID_HEADINGS', `Send the file’s headings: 2 to ${L.columns} of them, up to ${L.cell} characters each.`);
  }
  const headings = (raw as string[]).map((h) => cleanStatementText(h));
  while (headings.length && headings[headings.length - 1] === '') headings.pop();
  const signature = headingSignature(headings);
  if (signature.split('|').filter(Boolean).length < 2) throw badRequest('INVALID_HEADINGS', 'That row has no headings in it. Choose the row that names the columns.');
  const mapping = cleanMapping(body.mapping, signature.split('|').length);
  if (!mapping.ok) throw badRequest('INVALID_MAPPING', mapping.problem);
  await lockCompany(sql, actor.companyId);
  const cur = await latestProfile(sql, account.id);
  if (body.version !== (cur?.version ?? 0)) throw conflict('MAPPING_CHANGED', 'Somebody else changed how this file is read a moment ago. Open it again to see their version. Nothing was saved.');
  if (cur && cur.signature === signature && JSON.stringify(cur.mapping) === JSON.stringify(mapping.value)) return { account, profile: profileView(cur) };
  const { rows } = await sql.query<{ id: string }>(
    // The version, who and when are the database's.
    `insert into statement_profiles (company_id, money_account_id, version, headings, signature, mapping, saved_by) values ($1::uuid, $2::uuid, 1, $3::text[], $4, $5::jsonb, $6::uuid) returning id`,
    [actor.companyId, account.id, headings.slice(0, signature.split('|').length), signature, JSON.stringify(mapping.value), actor.userId]);
  const saved = (await latestProfile(sql, account.id))!;
  await audit(sql, actor, 'statement.mapping_saved', 'money_account', account.id, { profileId: rows[0]!.id, version: saved.version, columns: saved.signature.split('|').length });
  return { account, profile: profileView(saved) };
}

// ------------------------------------------------------------- the request

interface StatementFile { name: string; size: number; sha256: string }
interface StatementRows { file: StatementFile; rows: string[][]; rowsHash: string }

/** What was sent, checked as if there were no browser: counts, lengths and types, before anything is read. */
function takeRows(body: Record<string, unknown>): StatementRows {
  const f = body.file as Record<string, unknown> | null | undefined;
  const name = typeof f?.name === 'string' && f.name.length <= 1000 ? cleanStatementText(f.name, 200).replace(/\d{9,}/g, (d) => `***${d.slice(-4)}`) : '';
  if (!f || !name || !Number.isInteger(f.size) || (f.size as number) < 1 || (f.size as number) > MAX_FILE || typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) {
    throw badRequest('INVALID_FILE', 'Choose the statement again: its name, size (up to 10 MB) or fingerprint is missing.');
  }
  const { rows } = body;
  if (!Array.isArray(rows) || rows.length < 1) throw badRequest('NO_ROWS', 'There are no rows in this file.');
  if (rows.length > L.rows) throw badRequest('TOO_MANY_ROWS', `A statement can have up to ${L.rows.toLocaleString('en-GB')} rows. Download it for a shorter time and import the parts one after another.`);
  rows.forEach((r, i) => {
    if (!Array.isArray(r) || r.length > L.columns) throw badRequest('TOO_MANY_COLUMNS', `Row ${i + 1} has more than ${L.columns} columns.`);
    for (const c of r) {
      if (typeof c !== 'string') throw badRequest('INVALID_CELL', `Row ${i + 1} has something that is not text.`);
      if (c.length > L.cell) throw badRequest('CELL_TOO_LONG', `Row ${i + 1} has a cell of more than ${L.cell} characters.`);
    }
  });
  return { file: { name, size: f.size as number, sha256: f.sha256 }, rows: rows as string[][], rowsHash: sha256(JSON.stringify(rows)) };
}

// ----------------------------------------------------- what is already held

export interface HeldImport { id: string; first: string; last: string; opening: number | null; closing: number | null; lines: number }

async function liveImports(sql: Sql, accountId: string): Promise<HeldImport[]> {
  const { rows } = await sql.query<{ id: string; first: string; last: string; opening: string | null; closing: string | null; lines: number }>(
    `select id, first_date::text as first, last_date::text as last, opening_minor::text as opening, closing_minor::text as closing, line_count as lines
       from statement_imports where money_account_id = $1::uuid and status = 'live' order by first_date, last_date, imported_at`, [accountId]);
  return rows.map((r) => ({ ...r, opening: r.opening === null ? null : Number(r.opening), closing: r.closing === null ? null : Number(r.closing) }));
}

export type LineState = 'new' | 'seen';
interface PlannedLine extends StatementLine { position: number; occurrence: number; lineId: string | null }

/** Give each line its fingerprint (the database works it out) and find the ones the account already holds. */
async function placeLines(sql: Sql, accountId: string, lines: StatementLine[]): Promise<{ lines: PlannedLine[]; changed: { row: number; message: string }[] }> {
  const { rows: prints } = await sql.query<{ n: number; f: string }>(
    `select x.n, statement_fingerprint(x.d, x.v, x.a, x.b, x.t, x.r, x.k) as f
       from jsonb_to_recordset($1::jsonb) as x(n int, d date, v date, a bigint, b bigint, t text, r text, k text)`,
    [JSON.stringify(lines.map((l, n) => ({ n, d: l.date, v: l.valueDate, a: l.amount, b: l.balance, t: l.description, r: l.reference, k: l.bankId })))]);
  const print = new Map(prints.map((p) => [p.n, p.f]));
  const { rows: held } = await sql.query<{ id: string; f: string; n: number; d: string; b: string | null }>(
    `select id, fingerprint as f, occurrence as n, line_date::text as d, balance_minor::text as b from statement_lines
      where money_account_id = $1::uuid and state <> 'withdrawn' and fingerprint = any($2::text[])`, [accountId, [...new Set(print.values())]]);
  const stored = new Map(held.map((h) => [`${h.f}:${h.n}`, h]));
  const count = new Map<string, number>();
  const changed: { row: number; message: string }[] = [];
  const placed = lines.map((l, i): PlannedLine => {
    const f = print.get(i)!;
    const occurrence = (count.get(f) ?? 0) + 1;
    count.set(f, occurrence);
    const h = stored.get(`${f}:${occurrence}`);
    // Known by the bank's id, and yet not the same: the bank changed it, or it is another line.
    if (h && (h.d !== l.date || h.b !== (l.balance === null ? null : String(l.balance)))) {
      changed.push({ row: l.row, message: `${l.bankId ?? 'This line'} was on an earlier statement with a different date or balance.` });
    }
    return { ...l, position: i + 1, occurrence, lineId: h?.id ?? null };
  });
  return { lines: placed, changed };
}

/**
 * Without a balance column nothing else catches a line the bank changed: an id already held with
 * another amount. Within the file's own days, when the file no longer shows the held line, that is a
 * problem; when it still does, this is another line under the same id (a charge). For other days it is
 * pointed out.
 */
async function otherAmounts(sql: Sql, accountId: string, r: StatementReading, lines: PlannedLine[]): Promise<{ problems: { row: number; message: string }[]; notes: string[] }> {
  const fresh = lines.filter((l) => !l.lineId && l.bankId);
  if (r.hasBalance || !fresh.length) return { problems: [], notes: [] };
  const { rows } = await sql.query<{ row: number; id: string; d: string; a: string }>(
    `select distinct on (x.n) x.n as row, l.bank_id as id, l.line_date::text as d, l.amount_minor::text as a
       from jsonb_to_recordset($2::jsonb) as x(n int, k text, a bigint)
       join statement_lines l on l.money_account_id = $1::uuid and l.state <> 'withdrawn' and l.bank_id = x.k and l.amount_minor <> x.a
        and not (l.id = any($5::uuid[]))
      order by x.n, (l.line_date between $3::date and $4::date) desc, l.line_date desc, l.id`,
    [accountId, JSON.stringify(fresh.map((l) => ({ n: l.row, k: l.bankId, a: l.amount }))), r.from, r.to, lines.flatMap((l) => l.lineId ?? [])]);
  const said = (cents: number) => `${formatKes(Math.abs(cents))} ${cents < 0 ? 'out' : 'in'}`;
  const out = { problems: [] as { row: number; message: string }[], notes: [] as string[] };
  for (const h of rows) {
    if (h.d >= r.from! && h.d <= r.to!) {
      out.problems.push({ row: h.row, message: `${h.id} is already here for ${day(h.d)} with ${said(Number(h.a))}, and this file says ${said(fresh.find((l) => l.row === h.row)!.amount)}. `
        + 'If the bank changed it, withdraw the earlier statement and import a file that covers its days.' });
    } else out.notes.push(`Row ${h.row}: ${h.id} is also on an earlier statement, for ${day(h.d)} with ${said(Number(h.a))}. Check that it is another payment.`);
  }
  if (out.notes.length > 20) out.notes.splice(20, Infinity, `And ${out.notes.length - 20} more rows like these.`);
  return out;
}

/** What stops this file from joining what the account holds, in words. The database checks the same (0044a). */
async function joinProblems(sql: Sql, accountId: string, r: StatementReading, lines: PlannedLine[]): Promise<string[]> {
  const held = await liveImports(sql, accountId);
  const from = r.from!;
  const to = r.to!;
  if (!held.length) return [];
  if (held.some((o) => (o.opening === null) === r.hasBalance)) {
    return [r.hasBalance
      ? 'The statements already here have no balance column, and this one has. Axyon can’t check one against the other. Withdraw the earlier ones and import them again with their balances, or read this one without.'
      : 'The statements already here have a balance on every line, and this one is read without. Choose the balance column, so that Axyon can check they follow from one another.'];
  }
  const mine = new Map(lines.filter((l) => l.lineId).map((l) => [l.lineId!, l.position]));
  if (!r.hasBalance) {
    const { rows } = await sql.query<{ n: number; d: string | null }>(
      `select count(*)::int as n, min(line_date)::text as d from statement_lines
        where money_account_id = $1::uuid and state <> 'withdrawn' and line_date > $2::date and line_date < $3::date and not (id = any($4::uuid[]))`, [accountId, from, to, [...mine.keys()]]);
    return rows[0]!.n === 0 ? [] : [`Axyon already holds ${rowsWord(rows[0]!.n)} between these dates that ${rows[0]!.n === 1 ? 'is' : 'are'} not in this file, the first on ${day(rows[0]!.d!)}. `
      + 'Check it is the right account and the whole statement. If the earlier statement was wrong, withdraw it first.'];
  }
  const near = held.filter((o) => o.first <= to && o.last >= from);
  if (near.length) {
    const { rows: members } = await sql.query<{ import_id: string; line_id: string; position: number }>(
      `select import_id, id as line_id, position from statement_lines where import_id = any($1::uuid[]) and id = any($2::uuid[])
       union all select import_id, line_id, position from statement_line_seen where import_id = any($1::uuid[]) and line_id = any($2::uuid[])`, [near.map((o) => o.id), [...mine.keys()]]);
    for (const o of near) {
      const shared = members.filter((m) => m.import_id === o.id).map((m) => ({ mine: mine.get(m.line_id)!, theirs: m.position }));
      const span = (v: number[]) => ({ from: Math.min(...v), to: Math.max(...v) });
      const a = span(shared.map((s) => s.mine));
      const b = span(shared.map((s) => s.theirs));
      const joined = shared.length === 0
        ? o.last <= from || o.first >= to
        : a.to - a.from + 1 === shared.length && b.to - b.from + 1 === shared.length && (a.from === 1 || b.from === 1) && (a.to === lines.length || b.to === o.lines);
      if (!joined) {
        return [`This statement and the one for ${day(o.first)} to ${day(o.last)} cover some of the same days and don’t show the same lines and balances. `
          + 'Check it is the right account. If the earlier one was wrong, or the bank has changed it since, withdraw it first.'];
      }
    }
  }
  if (mine.size) return [];
  const before = held.filter((o) => o.last <= from);
  const after = held.filter((o) => o.first >= to);
  if (before.some((o) => o.closing === r.opening) || after.some((o) => o.opening === r.closing)) return [];
  const prev = before.sort((x, y) => y.last.localeCompare(x.last))[0];
  const next = after.sort((x, y) => x.first.localeCompare(y.first))[0];
  if (prev) {
    return [`The last statement before this one ends on ${day(prev.last)} with ${formatKes(prev.closing!)}, and this one starts on ${day(from)} from ${formatKes(r.opening!)}. `
      + 'Lines are missing in between. Import a statement for those days first, or one that covers both.'];
  }
  return [`This statement ends on ${day(to)} with ${formatKes(r.closing!)}, and the next one starts on ${day(next!.first)} from ${formatKes(next!.opening!)}. `
    + 'Lines are missing in between. Import a statement for those days first, or one that covers both.'];
}

// ---------------------------------------------------------- check, then keep

interface Plan { reading: StatementReading; lines: PlannedLine[]; profile: Profile; problems: { row: number; message: string }[]; stops: string[]; repeats: number[]; notes: string[]; digest: string }

interface Read { profile: Profile; reading: StatementReading; today: string }

/** Turn the rows into lines with the account's saved mapping. The slow part of a large file, so it needs no lock (design 10, R19). */
async function readRows(sql: Sql, deps: Deps, account: Account, input: StatementRows): Promise<Read> {
  const profile = await latestProfile(sql, account.id);
  if (!profile) throw conflict('NO_MAPPING', `Nobody has said yet which column is which in ${account.name}’s file. Someone who can change how statements are read does it once.`);
  const today = kenyaDate(deps.now());
  const reading = readStatement(input.rows, profile.signature, profile.mapping, { today, phoneInReference: account.kind === 'mpesa' });
  if (!reading) throw conflict('LAYOUT_CHANGED', `This file’s headings are not the ones saved for ${account.name}. Say again which column is which. Nothing was saved.`);
  return { profile, reading, today };
}

/** Set what was read beside what the account holds: what is new, what is wrong, what a person must look at. */
async function plan(sql: Sql, account: Account, input: StatementRows, { profile, reading, today }: Read): Promise<Plan> {
  const { lines, changed } = await placeLines(sql, account.id, reading.lines);
  const other = await otherAmounts(sql, account.id, reading, lines);
  const problems = [...reading.problems, ...changed, ...other.problems].sort((a, b) => a.row - b.row);
  const stops: string[] = [];
  if (!lines.length && !problems.length) stops.push('There are no lines in this file.');
  if (lines.length && !problems.length) {
    const b = reading.chainBreak;
    if (b) stops.push(`The balances stop following at row ${b.row}: it should be ${formatKes(b.expected)} there, and the file says ${formatKes(b.found)}. A line is missing or out of order, or a column is read wrongly.`);
    else stops.push(...(await joinProblems(sql, account.id, reading, lines)));
  }
  const added = lines.filter((l) => !l.lineId);
  if (lines.length && !added.length && !stops.length && !problems.length) stops.push('Every line in this file is already here. There is nothing to add.');
  // Without a balance, two honest lines can look the same, a bank's id or not. On the file's first and last
  // day (which may be part days) a line that looks already held is shown to the person, not decided quietly.
  const repeats = reading.hasBalance ? [] : lines.filter((l) => l.lineId && (l.date === reading.from || l.date === reading.to)).map((l) => l.row);
  const notes: string[] = [...other.notes];
  if (!reading.hasBalance && lines.length) notes.push('This file has no balance column, so Axyon can’t check that no line is missing.');
  if (reading.to === today) notes.push('Lines dated today can still change at the bank. Import again tomorrow and Axyon adds only what is new.');
  const digest = sha256(JSON.stringify([account.id, profile.id, input.rowsHash, reading.opening, reading.closing, lines.map((l) => l.lineId), stops, problems.length]));
  return { reading, lines, profile, problems, stops, repeats, notes, digest };
}

const importedBefore = async (sql: Sql, accountId: string, rowsHash: string) =>
  (await sql.query<{ id: string; at: string; by: string }>(
    `select i.id, to_json(i.imported_at)#>>'{}' as at, u.display_name as by from statement_imports i join users u on u.id = i.imported_by
      where i.money_account_id = $1::uuid and i.rows_hash = $2 and i.status = 'live'`, [accountId, rowsHash])).rows[0] ?? null;

/** Check a statement: every line, what is new, whether it joins what is held, and every row that can't be read. Nothing is written. */
export async function previewStatement(sql: Sql, deps: Deps, actor: Actor, accountId: string, body: Record<string, unknown>) {
  assertCan(actor, 'banking', 'create');
  // The answer says what the account already holds, so it needs seeing as well.
  assertCan(actor, 'statements', 'view');
  const account = await accountFor(sql, accountId);
  assertTakesStatements(account);
  const input = takeRows(body);
  const before = await importedBefore(sql, account.id, input.rowsHash);
  const p = await plan(sql, account, input, await readRows(sql, deps, account, input));
  const { reading: r } = p;
  const seen = p.lines.filter((l) => l.lineId).length;
  return {
    account: { id: account.id, name: account.name, kind: account.kind },
    already: before,
    profileVersion: p.profile.version,
    counts: { rows: input.rows.length, lines: p.lines.length, added: p.lines.length - seen, seen, leftOut: r.leftOut.length, problems: p.problems.length },
    headingsRow: r.headingsRow, newestFirst: r.newestFirst, hasBalance: r.hasBalance, from: r.from, to: r.to, opening: r.opening, closing: r.closing,
    problems: p.problems, stops: before ? [] : p.stops, leftOut: r.leftOut, repeats: p.repeats, notes: p.notes,
    lines: p.lines.map(({ lineId, position: _p, occurrence: _o, ...l }) => ({ ...l, state: (lineId ? 'seen' : 'new') as LineState })),
    canImport: !before && !p.problems.length && !p.stops.length,
    digest: p.digest,
  };
}

/**
 * Keep a statement that was checked. The same rows come again and are read again; what they add to
 * the account is worked out under the company's lock, and must agree with the check. The same rows
 * twice give the first import back.
 */
export async function importStatement(sql: Sql, deps: Deps, actor: Actor, accountId: string, body: Record<string, unknown>) {
  assertCan(actor, 'banking', 'create');
  // The answer says what the account already holds, so it needs seeing as well.
  assertCan(actor, 'statements', 'view');
  const account = await accountFor(sql, accountId);
  assertTakesStatements(account);
  const input = takeRows(body);
  // Read before the lock, so that a large file never holds up the company's other work.
  const read = (await importedBefore(sql, account.id, input.rowsHash)) ? null : await readRows(sql, deps, account, input);
  const kept = read && rowsToKeep(input.rows, read.reading.headingsRow, read.profile.mapping, { phoneInReference: account.kind === 'mpesa' });
  await lockCompany(sql, actor.companyId);
  const before = await importedBefore(sql, account.id, input.rowsHash);
  if (before) return { already: true, import: (await readImport(sql, actor, before.id, false)).import };
  if (!read) throw conflict('CHECK_AGAIN', 'This statement was withdrawn a moment ago. Check it again. Nothing was saved.');
  if ((await latestProfile(sql, account.id))?.id !== read.profile.id) throw conflict('CHECK_AGAIN', 'Somebody changed how this file is read a moment ago. Check it again. Nothing was saved.');
  const { rows: recent } = await sql.query<{ n: number }>(`select count(*)::int as n from statement_imports where imported_by = $1::uuid and imported_at > now() - interval '1 hour'`, [actor.userId]);
  if (recent[0]!.n >= IMPORTS_PER_HOUR) throw tooMany(`You’ve imported ${IMPORTS_PER_HOUR} statements in the last hour. Wait a while and carry on. Nothing was saved.`);

  const p = await plan(sql, account, input, read);
  if (p.problems.length) throw new ApiError(422, 'ROWS_NOT_READ', `${rowsWord(p.problems.length).replace('line', 'row')} can’t be read. Nothing was saved.`, { problems: p.problems.slice(0, 200) });
  if (p.stops.length) throw unprocessable('NOT_IMPORTED', `${p.stops[0]} Nothing was saved.`);
  if (body.digest !== p.digest) throw conflict('CHECK_AGAIN', 'Something changed since this statement was checked. Check it again. Nothing was saved.');
  if (p.repeats.length && body.repeatsChecked !== true) throw conflict('REPEATS', 'Some lines look like ones already here. Look at them and say so before importing. Nothing was saved.');

  const { reading: r, lines } = p;
  const id = deps.newId();
  const added = lines.filter((l) => !l.lineId);
  const seen = lines.filter((l) => l.lineId);
  try {
    // Who and when are the database's; it also refuses the last step unless every rule holds (0044a).
    await sql.query(
      `insert into statement_imports (id, company_id, money_account_id, profile_id, file_name, file_size, file_hash, rows_hash, row_count, line_count, new_count, seen_count, left_out_count,
                                      first_date, last_date, opening_minor, closing_minor, imported_by)
       values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::int, $7, $8, $9::int, $10::int, $11::int, $12::int, $13::int, $14::date, $15::date, $16::bigint, $17::bigint, $18::uuid)`,
      [id, actor.companyId, account.id, p.profile.id, input.file.name, input.file.size, input.file.sha256, input.rowsHash, input.rows.length, lines.length, added.length, seen.length, r.leftOut.length,
        r.from, r.to, r.opening, r.closing, actor.userId]);
    await sql.query(`insert into statement_import_rows (import_id, company_id, money_account_id, rows) values ($1::uuid, $2::uuid, $3::uuid, $4::jsonb)`, [id, actor.companyId, account.id, JSON.stringify(kept)]);
    await sql.query(
      `insert into statement_lines (company_id, money_account_id, import_id, position, row_no, line_date, value_date, line_time, amount_minor, balance_minor, description, reference, bank_id, payer_text, fingerprint, occurrence)
       select $2::uuid, $3::uuid, $4::uuid, x.p, x.n, x.d, x.v, x.h, x.a, x.b, x.t, x.r, x.k, x.w, repeat('0', 64), x.o
         from jsonb_to_recordset($1::jsonb) as x(p int, n int, d date, v date, h time, a bigint, b bigint, t text, r text, k text, w text, o int) order by x.p`,
      [JSON.stringify(added.map((l) => ({ p: l.position, n: l.row, d: l.date, v: l.valueDate, h: l.time, a: l.amount, b: l.balance, t: l.description, r: l.reference, k: l.bankId, w: l.payer, o: l.occurrence }))),
        actor.companyId, account.id, id]);
    if (seen.length) {
      await sql.query(
        `insert into statement_line_seen (company_id, money_account_id, import_id, line_id, position, row_no)
         select $2::uuid, $3::uuid, $4::uuid, x.l, x.p, x.n from jsonb_to_recordset($1::jsonb) as x(l uuid, p int, n int)`,
        [JSON.stringify(seen.map((l) => ({ l: l.lineId, p: l.position, n: l.row }))), actor.companyId, account.id, id]);
    }
    await sql.query(`update statement_imports set status = 'live' where id = $1::uuid`, [id]);
  } catch (err) {
    if (pgCode(err) === '23505' || pgCode(err) === 'P0036') throw conflict('CHECK_AGAIN', 'This statement no longer fits what the account holds. Check it again. Nothing was saved.');
    throw err;
  }
  // What was brought in, never a line's words or a payer's name.
  await audit(sql, actor, 'statement.imported', 'statement_import', id, {
    moneyAccountId: account.id, file: input.file.name, fileSha256: input.file.sha256, rowsSha256: input.rowsHash, mappingVersion: p.profile.version,
    lines: lines.length, added: added.length, seen: seen.length, leftOut: r.leftOut.length, from: r.from, to: r.to, opening: r.opening, closing: r.closing,
  });
  return { already: false, import: (await readImport(sql, actor, id, false)).import };
}

// --------------------------------------------------------------- reading

interface ImportRow {
  id: string; account: string; file_name: string; first: string; last: string; lines: number; added: number; seen: number; left_out: number; opening: string | null; closing: string | null;
  status: 'live' | 'withdrawn'; by: string; at: string; withdrawn_by: string | null; withdrawn_at: string | null; reason: string | null;
}
const IMPORT_COLUMNS = `i.id, i.money_account_id as account, i.file_name, i.first_date::text as first, i.last_date::text as last, i.line_count as lines, i.new_count as added, i.seen_count as seen,
  i.left_out_count as left_out, i.opening_minor::text as opening, i.closing_minor::text as closing, i.status, u.display_name as by, to_json(i.imported_at)#>>'{}' as at,
  w.display_name as withdrawn_by, to_json(i.withdrawn_at)#>>'{}' as withdrawn_at, i.withdrawn_reason as reason`;
const IMPORT_FROM = `statement_imports i join users u on u.id = i.imported_by left join users w on w.id = i.withdrawn_by`;
const importView = (r: ImportRow) => ({
  id: r.id, accountId: r.account, fileName: r.file_name, from: r.first, to: r.last, lines: r.lines, added: r.added, seen: r.seen, leftOut: r.left_out,
  opening: r.opening === null ? null : Number(r.opening), closing: r.closing === null ? null : Number(r.closing), status: r.status, by: r.by, at: r.at,
  withdrawn: r.withdrawn_at ? { by: r.withdrawn_by, at: r.withdrawn_at, reason: r.reason } : null,
});

export interface Coverage {
  /** Runs of statements that follow from one another, oldest first. */
  runs: { from: string; to: string; opening: number | null; closing: number | null; imports: string[] }[];
  /** Between one run and the next. `shows`: the balances themselves say lines are missing. */
  gaps: { after: string; before: string; closing: number | null; opening: number | null; shows: boolean }[];
}

/** Two live imports of one account that hold a line together, and where it is in each. */
export interface Share { a: string; b: string; atA: number; atB: number }

/** Which statements follow from which: the runs they make, and what is missing between them. */
export function coverageOf(held: readonly HeldImport[], shares: readonly Share[]): Coverage {
  const size = new Map(held.map((h) => [h.id, h.lines]));
  const pairs = new Set<string>();
  // An import whose first line, or last, is in the middle of another: not where the lines start or stop.
  const starts = new Set<string>();
  const ends = new Set<string>();
  for (const s of shares) {
    pairs.add(`${s.a}|${s.b}`);
    if (s.atA === 1 && s.atB > 1) starts.add(s.a);
    if (s.atA === size.get(s.a) && s.atB < (size.get(s.b) ?? 0)) ends.add(s.a);
  }
  const next = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  // `y` starts exactly where `x` stops. Without balances, only the dates can say so.
  const follows = (x: HeldImport, y: HeldImport) => x.id !== y.id && (x.closing === null || y.opening === null ? y.first <= next(x.last) && x.first <= y.first : x.closing === y.opening && x.last <= y.first);
  const groups: HeldImport[][] = [];
  for (const i of [...held].sort((a, b) => a.first.localeCompare(b.first) || a.last.localeCompare(b.last))) {
    const mine = groups.filter((g) => g.some((m) => pairs.has(`${m.id}|${i.id}`) || follows(m, i) || follows(i, m)));
    const merged = [...mine.flat(), i];
    for (const g of mine) groups.splice(groups.indexOf(g), 1);
    groups.push(merged);
  }
  const runs = groups.map((g) => {
    const from = g.map((m) => m.first).sort()[0]!;
    const to = g.map((m) => m.last).sort().at(-1)!;
    const first = g.filter((m) => m.first === from && !starts.has(m.id));
    const last = g.filter((m) => m.last === to && !ends.has(m.id));
    return {
      from, to, imports: g.map((m) => m.id),
      opening: (first.find((m) => !g.some((x) => x.closing !== null && follows(x, m))) ?? first[0] ?? g[0]!).opening,
      closing: (last.find((m) => !g.some((x) => x.closing !== null && follows(m, x))) ?? last[0] ?? g[0]!).closing,
    };
  }).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const gaps = runs.slice(1).map((r, n) => ({ after: runs[n]!.to, before: r.from, closing: runs[n]!.closing, opening: r.opening, shows: r.opening !== null }));
  return { runs, gaps };
}

/** Every account that takes statements, the dates its statements cover, and the imports themselves. */
export async function listStatements(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'statements', 'view');
  const { rows: accounts } = await sql.query<{ id: string; kind: MoneyKind; name: string; last_four: string | null; archived: boolean; mapped: boolean }>(
    `select m.id, m.kind, m.name, m.last_four, m.archived_at is not null as archived, exists (select 1 from statement_profiles p where p.money_account_id = m.id) as mapped
       from money_accounts m where m.kind <> 'paystack' and m.currency = 'KES' order by m.archived_at is not null, m.ledger_account`);
  const { rows } = await sql.query<ImportRow>(`select ${IMPORT_COLUMNS} from ${IMPORT_FROM} order by i.last_date desc, i.imported_at desc, i.id limit 500`);
  const { rows: total } = await sql.query<{ n: number }>(`select count(*)::int as n from statement_imports`);
  // Only lines met more than once join two statements, so only those are read.
  const { rows: shares } = await sql.query<Share>(
    `with m as (select s.line_id, s.import_id, s.position from statement_line_seen s
                union all select l.id, l.import_id, l.position from statement_lines l where l.id in (select line_id from statement_line_seen))
     select x.import_id as a, y.import_id as b, x.position as "atA", y.position as "atB"
       from m x join m y on y.line_id = x.line_id and y.import_id <> x.import_id
       join statement_imports i on i.id = x.import_id and i.status = 'live' join statement_imports j on j.id = y.import_id and j.status = 'live'
      where x.position = 1 or x.position = i.line_count or y.position = 1 or y.position = j.line_count`);
  // Every line held is counted once, under one live statement: the one that first brought it, or, when
  // that one was withdrawn, the first of those that met it again.
  const { rows: taken } = await sql.query<{ id: string; n: number }>(
    `select x.import_id as id, count(*)::int as n from (
       select distinct on (s.line_id) s.line_id, s.import_id from statement_line_seen s
         join statement_lines l on l.id = s.line_id join statement_imports f on f.id = l.import_id and f.status = 'withdrawn'
         join statement_imports i on i.id = s.import_id and i.status = 'live' order by s.line_id, i.imported_at, i.id) x group by 1`);
  const extra = new Map(taken.map((t) => [t.id, t.n]));
  const imports = rows.map((r) => ({ ...importView(r), own: r.status === 'live' ? r.added + (extra.get(r.id) ?? 0) : 0 }));
  // Lines nothing in the books answers for yet (matching: services/matches.ts).
  const { rows: open } = await sql.query<{ id: string; n: number }>(`select money_account_id as id, count(*)::int as n from statement_lines where state = 'open' group by 1`);
  const toExplain = new Map(open.map((o) => [o.id, o.n]));
  const out = [];
  for (const a of accounts) {
    const held = await liveImports(sql, a.id);
    if (a.archived && !imports.some((i) => i.accountId === a.id)) continue;
    out.push({ id: a.id, kind: a.kind, name: a.name, lastFour: a.last_four, archived: a.archived, mapped: a.mapped, hasBalance: held.length > 0 && held[0]!.opening !== null, coverage: coverageOf(held, shares), toExplain: toExplain.get(a.id) ?? 0 });
  }
  return { asOf: kenyaDate(deps.now()), accounts: out, imports, total: total[0]!.n, canImport: actor.can('banking', 'create'), canMap: actor.can('banking', 'edit') };
}

/** One import and its lines, in order. A line first brought by an earlier statement says so. */
export async function getStatement(sql: Sql, actor: Actor, importId: string) {
  assertCan(actor, 'statements', 'view');
  return readImport(sql, actor, importId, true);
}

async function readImport(sql: Sql, actor: Actor, importId: string, withLines: boolean) {
  if (!isUuid(importId)) throw notFound('That statement');
  const row = (await sql.query<ImportRow>(`select ${IMPORT_COLUMNS} from ${IMPORT_FROM} where i.id = $1::uuid`, [importId])).rows[0];
  if (!row) throw notFound('That statement');
  const account = await accountFor(sql, row.account);
  // What stops it from being withdrawn. A payment decided once and undone since takes the owner, and stops nobody else's other work.
  const stops = (await sql.query<{ held: string | null }>(`select statement_withdrawal($1::uuid) as held`, [importId])).rows[0]!.held;
  const held = stops === 'owner' && actor.isOwner ? null : stops;
  const { rows: lines } = withLines ? await sql.query<{
    id: string; position: number; row_no: number; date: string; value_date: string | null; time: string | null; amount: string; balance: string | null; description: string; reference: string | null;
    bank_id: string | null; payer: string | null; again: boolean; state: string; explained: boolean;
  }>(
    `select l.id, m.position, m.row_no, l.line_date::text as date, l.value_date::text as value_date, l.line_time::text as time, l.amount_minor::text as amount, l.balance_minor::text as balance,
            l.description, l.reference, l.bank_id, l.payer_text as payer, m.again, l.state, l.state = 'matched' and statement_line_explained(l.id) as explained
       from (select id as line_id, position, row_no, false as again from statement_lines where import_id = $1::uuid
             union all select line_id, position, row_no, true from statement_line_seen where import_id = $1::uuid) m
       join statement_lines l on l.id = m.line_id order by m.position`, [importId]) : { rows: [] };
  return {
    import: importView(row),
    account: { id: account.id, name: account.name, kind: account.kind, lastFour: account.lastFour },
    lines: lines.map((l) => ({
      id: l.id, position: l.position, row: l.row_no, date: l.date, valueDate: l.value_date, time: l.time, amount: Number(l.amount), balance: l.balance === null ? null : Number(l.balance),
      description: l.description, reference: l.reference, bankId: l.bank_id, payer: l.payer, again: l.again, state: l.state, explained: l.explained,
    })),
    held, canWithdraw: actor.can('banking', 'edit') && row.status === 'live' && held === null,
  };
}

/** Take a whole import back, with the reason. Its lines go with it, except those another statement still holds. */
export async function withdrawStatement(sql: Sql, deps: Deps, actor: Actor, importId: string, body: Record<string, unknown>) {
  assertCan(actor, 'banking', 'edit');
  assertCan(actor, 'statements', 'view');
  if (!isUuid(importId)) throw notFound('That statement');
  const reason = typeof body.reason === 'string' ? cleanStatementText(body.reason) : '';
  if (reason.length < 5 || reason.length > 300) throw badRequest('REASON_REQUIRED', 'Say why, in 5 to 300 characters.');
  await lockCompany(sql, actor.companyId);
  const cur = await readImport(sql, actor, importId, false);
  if (cur.import.status === 'withdrawn') throw conflict('ALREADY_WITHDRAWN', 'This statement was already withdrawn.');
  if (cur.held === 'owner') throw new ApiError(403, 'OWNER_DECIDES', 'Somebody decided one of these payments before, and it was undone. Only the owner can withdraw this statement now.');
  if (cur.held === 'decided') throw conflict('IN_USE', 'Some of these lines are payments that somebody has decided, so the statement stays. Undo those first, in Money in. Nothing was changed.');
  if (cur.held) throw conflict('IN_USE', 'Some of these lines are already matched, so the statement stays. End the matches first. Nothing was changed.');
  const going = await letGoOfImport(sql, importId);
  await sql.query(`update statement_imports set status = 'withdrawn', withdrawn_reason = $2 where id = $1::uuid`, [importId, reason]);
  const { rows } = await sql.query<{ gone: number; kept: number }>(
    `select count(*) filter (where l.state = 'withdrawn')::int as gone, count(*) filter (where l.state <> 'withdrawn')::int as kept from statement_lines l
      where l.import_id = $1::uuid or l.id in (select line_id from statement_line_seen where import_id = $1::uuid)`, [importId]);
  for (const arrival of going) await letGo(sql, deps, actor.userId, arrival, 'statement_withdrawn');
  await audit(sql, actor, 'statement.withdrawn', 'statement_import', importId, { moneyAccountId: cur.import.accountId, reason, linesWithdrawn: rows[0]!.gone, linesKept: rows[0]!.kept, paymentsLetGo: going.length });
  return { import: (await readImport(sql, actor, importId, false)).import, withdrawn: rows[0]!.gone, kept: rows[0]!.kept };
}
