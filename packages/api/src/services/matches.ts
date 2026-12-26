import { createHash } from 'node:crypto';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { lockedThrough } from './invoicing.js';
import type { MoneyKind } from './money-accounts.js';
import { assertCan, type Actor } from './permissions.js';
import { heldLines, letGo, lineStanding, makeWaiting, showAtBank } from './statement-payments.js';
import { isUuid, kenyaDate, optionalText } from './validate.js';

// Matching a statement's lines to the books by hand (part G2-12; docs/DECISIONS.md, "Bank matching"). A
// match says "this line is that payment". It posts nothing. A line is matched whole or not at all, both
// sides are the same to the cent, one side is a single thing, and both go the same way. Amounts, days and
// accounts come from Axyon's own rows, never from the request. The database holds every rule again.

/** As the pages write it: cents only when there are any. */
const kes = (minor: number) => `KES ${Math.floor(Math.abs(minor) / 100).toLocaleString('en-KE')}${Math.abs(minor) % 100 ? `.${String(Math.abs(minor) % 100).padStart(2, '0')}` : ''}`;
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
/** Days between a line and what it is matched to above which somebody says why. */
const FAR_DAYS = 31;
/** The most things on the many side of one match. */
export const MAX_SIDE = 200;
/** How many lines or entries one page lists. */
const LISTED = 300;
const NEAR_DAYS = 45;

const assertSees = (actor: Actor) => assertCan(actor, 'statements', 'view');
function assertMatches(actor: Actor): void {
  assertCan(actor, 'banking', 'edit');
  assertSees(actor);
}

// ------------------------------------------------------------- what the books hold, in words

/** One thing in the books a line can be matched to: a payment that came in, or a line of an entry of its own. */
export interface Move {
  key: string; arrivalId: string | null; entryId: string | null; lineNo: number | null; date: string; amount: number;
  /** What it is, for everybody; and what it says, for somebody whose role lets them open it. */
  what: string; detail: string | null; href: string | null;
  waiting: boolean;
}
export interface MoveRow {
  arrival_id: string | null; entry_id: string | null; line_no: number | null; day: string; amount: string; type: string; memo: string | null; state: string | null; origin: string | null;
  receipt_id: string | null; receipt: string | null; invoices: string | null; client: string | null; bill_id: string | null; bill: string | null; supplier: string | null; claim: string | null; run_id: string | null; run: string | null; reference: string | null;
}
const WHAT: Record<string, string> = {
  bill_payment: 'A bill payment', payroll: 'A payroll payment', expense_claim: 'An expense claim', transfer: 'A petty cash top-up', settlement: 'A Paystack payout', journal: 'A journal', asset: 'An asset sold', refund: 'A refund',
  bank_charge: 'A bank charge', other_receipt: 'A transfer from this account', receipt: 'A payment',
};
/** Who may read what an entry of each kind says: whoever may open the thing it records. */
const READS: Record<string, [Parameters<Actor['can']>[0], Parameters<Actor['can']>[1]]> = {
  bill_payment: ['bills', 'view'], payroll: ['payroll', 'view'], expense_claim: ['claims', 'view'], transfer: ['pettycash', 'view'], settlement: ['payments', 'view'], journal: ['journals', 'view'], asset: ['assets', 'view'],
  refund: ['payments', 'view'], bank_charge: ['journals', 'view'], other_receipt: ['payments', 'view'], receipt: ['payments', 'view'],
};

// Payments, and entry lines that belong to none, on one account. Names are joined here and shown only to
// somebody whose role opens the document (shape, below).
export const MOVES = `
  select * from (
    select a.id as arrival_id, null::uuid as entry_id, null::int as line_no, a.arrived_on::text as day, a.amount_minor::text as amount, 'payment' as type, null as memo, a.state, a.origin, a.money_account_id as account,
           r.id as receipt_id, r.number as receipt, r.invoices, k.name as client, null::uuid as bill_id, null as bill, null as supplier, null as claim, null::uuid as run_id, null as run,
           (select f.reference from arrival_refs f where f.arrival_id = a.id and f.released_at is null and f.reference !~ '^STM[0-9A-F]{32}$' order by f.added_at, f.id limit 1) as reference
      from arrivals a left join clients k on k.id = a.client_id
      left join lateral (select (array_agg(x.id order by x.created_at, x.id))[1] as id, (array_agg(x.number order by x.created_at, x.id))[1] as number, string_agg(i.number, ', ' order by i.number) as invoices
                           from receipts x join invoices i on i.id = x.invoice_id where x.arrival_id = a.id and x.reversed_at is null) r on true
     where a.state in ('to_confirm', 'awaiting_approval', 'confirmed', 'parked')
    union all
    select null, e.id, l.line_no, e.entry_date::text, (l.debit_minor - l.credit_minor)::text, e.source_type, e.memo, null, null, m.id,
           null, null, null, null, b.id, b.number, b.supplier_details->>'name', c.number, y.run_id, to_char((g.period || '-01')::date, 'FMMonth YYYY'),
           coalesce(p.reference, y.reference, c.reference, t.reference)
      from money_accounts m join journal_lines l on l.company_id = m.company_id and l.account_code = m.ledger_account join journal_entries e on e.id = l.entry_id
      left join bill_payments p on e.source_type = 'bill_payment' and p.id = journal_uuid(e.source_id) left join bills b on b.id = p.bill_id
      left join payroll_payments y on e.source_type = 'payroll' and y.id = journal_uuid(e.source_id) left join pay_runs g on g.id = y.run_id
      left join expense_claims c on e.source_type = 'expense_claim' and c.id = journal_uuid(e.source_id)
      left join petty_cash_topups t on e.source_type = 'transfer' and t.id = journal_uuid(e.source_id)
     where e.source_type <> 'opening' and e.reversal_of is null and not exists (select 1 from journal_entries x where x.reversal_of = e.id) and payment_of_entry(e.id, m.id, m.company_id) is null) v`;
/** Of those, what no line is matched to. A payment from a statement has its own line. */
export const FREE = `(v.arrival_id is null or (v.origin <> 'statement' and not payment_seen_at_bank(v.arrival_id, app_company_id())))
  and (v.entry_id is null or not exists (select 1 from statement_match_moves s where s.journal_entry_id = v.entry_id and s.line_no = v.line_no and s.live))`;

export function shape(actor: Actor, r: MoveRow): Move {
  const key = r.arrival_id ? `payment:${r.arrival_id}` : `entry:${r.entry_id}:${r.line_no}`;
  const base = { key, arrivalId: r.arrival_id, entryId: r.entry_id, lineNo: r.line_no, date: r.day, amount: Number(r.amount), waiting: r.state === 'to_confirm' || r.state === 'awaiting_approval' };
  if (r.arrival_id) {
    const sees = actor.can('payments', 'view');
    const names = [actor.can('clients', 'view') || actor.can('invoices', 'view') ? r.client : null, actor.can('invoices', 'view') ? r.invoices : null, r.receipt, r.reference];
    return { ...base, what: base.waiting ? 'A payment waiting to be confirmed' : 'A payment received', detail: sees ? names.filter(Boolean).join(' · ') || null : null, href: sees && r.receipt_id ? `/money-in/${r.receipt_id}` : sees && base.waiting ? '/money-in' : null };
  }
  const reads = READS[r.type];
  const sees = reads ? actor.can(...reads) : false;
  const names = r.type === 'bill_payment' ? [r.supplier, r.bill, r.reference] : r.type === 'payroll' ? (r.run ? [r.run, r.reference] : [r.memo, r.reference]) : r.type === 'expense_claim' ? [r.claim, r.reference] : [r.memo, r.reference];
  return { ...base, what: WHAT[r.type] ?? 'An entry', detail: sees ? names.filter(Boolean).join(' · ') || null : null, href: sees && r.bill_id ? `/spend/bills/${r.bill_id}` : sees && r.run_id ? `/people/payroll/${r.run_id}` : null };
}

// ------------------------------------------------------------- reading

interface AccountRow { id: string; name: string; kind: MoneyKind; last_four: string | null; archived: boolean; currency: string }
async function accountFor(sql: Sql, id: string): Promise<AccountRow> {
  if (!isUuid(id)) throw notFound('That account');
  const { rows } = await sql.query<AccountRow>(`select id, name, kind, last_four, archived_at is not null as archived, currency from money_accounts where id = $1::uuid`, [id]);
  if (!rows[0] || rows[0].kind === 'paystack' || rows[0].currency !== 'KES') throw notFound('That account');
  return rows[0];
}

export interface LineRow {
  id: string; account: string; day: string; time: string | null; amount: string; description: string; reference: string | null; bank_id: string | null; payer: string | null; state: string; import_id: string;
  match_id: string | null; door: string | null; arrival_id: string | null; arrival_state: string | null; cleared: boolean; decided: boolean;
}
const LINE = `select l.id, l.money_account_id as account, l.line_date::text as day, l.line_time::text as time, l.amount_minor::text as amount, l.description, l.reference, l.bank_id, l.payer_text as payer, l.state, l.import_id,
         h.id as match_id, h.door, a.id as arrival_id, a.state as arrival_state, h.cleared_at is not null as cleared, exists (select 1 from arrival_decisions d where d.arrival_id = a.id) as decided
    from statement_lines l left join statement_match_lines x on x.statement_line_id = l.id and x.live left join statement_matches h on h.id = x.match_id
    left join statement_match_moves m on m.match_id = h.id and m.live and h.door = 'arrived' left join arrivals a on a.id = m.arrival_id`;
const lineView = (l: LineRow) => ({ id: l.id, date: l.day, time: l.time, amount: Number(l.amount), description: l.description, reference: l.reference, bankId: l.bank_id, payer: l.payer });
/** A line that made a payment nobody has decided: it can still be matched to something else. */
const stillWaits = (l: LineRow) => l.door === 'arrived' && l.arrival_state === 'to_confirm';

/**
 * One account's lines and what answers for them: what is still to explain, what waits in To confirm, and
 * the matches people made.
 */
export async function accountMatching(sql: Sql, deps: Deps, actor: Actor, accountId: string) {
  assertSees(actor);
  const account = await accountFor(sql, accountId);
  const { rows: counts } = await sql.query<{ open_in: number; open_out: number; waiting: number; answered: number; first: string | null; last: string | null; out_minor: string; in_minor: string }>(
    `select count(*) filter (where l.state = 'open' and l.amount_minor > 0)::int as open_in, count(*) filter (where l.state = 'open' and l.amount_minor < 0)::int as open_out,
            coalesce(-sum(l.amount_minor) filter (where l.state = 'open' and l.amount_minor < 0), 0)::text as out_minor, coalesce(sum(l.amount_minor) filter (where l.state = 'open' and l.amount_minor > 0), 0)::text as in_minor,
            count(*) filter (where l.state = 'matched' and a.state in ('to_confirm', 'awaiting_approval') and h.door = 'arrived')::int as waiting, count(*) filter (where l.state = 'matched' and statement_line_explained(l.id))::int as answered,
            min(l.line_date)::text as first, max(l.line_date)::text as last
       from statement_lines l left join statement_match_lines x on x.statement_line_id = l.id and x.live left join statement_matches h on h.id = x.match_id
       left join statement_match_moves m on m.match_id = h.id and m.live and h.door = 'arrived' left join arrivals a on a.id = m.arrival_id
      where l.money_account_id = $1::uuid and l.state <> 'withdrawn'`, [account.id]);
  const c = counts[0]!;
  const { rows: open } = await sql.query<LineRow>(`${LINE} where l.money_account_id = $1::uuid and l.state = 'open' order by l.line_date desc, l.created_at desc, l.position desc limit ${LISTED}`, [account.id]);
  const { rows: waiting } = await sql.query<LineRow>(`${LINE} where l.money_account_id = $1::uuid and l.state = 'matched' and h.door = 'arrived' and a.state in ('to_confirm', 'awaiting_approval') order by l.line_date desc, l.id limit ${LISTED}`, [account.id]);
  const held = await heldLines(sql, open.filter((l) => Number(l.amount) > 0).map((l) => l.id));
  const thoughts = await thoughtsOn(sql, actor, open.map((l) => l.id));
  const { rows: matches } = await sql.query<{ id: string; at: string; by: string | null; mine: boolean; note: string | null; lines: string[]; moves: { a: string | null; e: string | null; n: number | null }[] }>(
    `select h.id, to_json(h.made_at)#>>'{}' as at, u.display_name as by, h.door = 'person' as mine, h.note, array(select x.statement_line_id::text from statement_match_lines x where x.match_id = h.id) as lines,
            (select jsonb_agg(jsonb_build_object('a', m.arrival_id, 'e', m.journal_entry_id, 'n', m.line_no)) from statement_match_moves m where m.match_id = h.id) as moves
       from (select *, row_number() over (partition by door = 'person' order by made_at desc, id) as nth from statement_matches where money_account_id = $1::uuid and door <> 'arrived' and ended_at is null) h left join users u on u.id = h.made_by where h.nth <= 100 order by h.made_at desc, h.id`, [account.id]);
  const { rows: made } = await sql.query<{ n: number; linked: number }>(`select count(*) filter (where door = 'person')::int as n, count(*) filter (where door in ('reference', 'payout'))::int as linked from statement_matches where money_account_id = $1::uuid and ended_at is null`, [account.id]);
  const lineOf = new Map((await linesById(sql, matches.flatMap((m) => m.lines))).map((l) => [l.id, l]));
  const moveOf = new Map((await movesById(sql, actor, matches.flatMap((m) => m.moves.map((x) => ({ arrivalId: x.a, entryId: x.e, lineNo: x.n }))))).map((m) => [m.key, m]));
  return {
    account: { id: account.id, name: account.name, kind: account.kind, lastFour: account.last_four, archived: account.archived },
    canMatch: actor.can('banking', 'edit'), seesPayments: actor.can('payments', 'view'), asOf: kenyaDate(deps.now()), matchCount: made[0]!.n, linkedCount: made[0]!.linked,
    counts: { openIn: c.open_in, openOut: c.open_out, inAmount: Number(c.in_minor), outAmount: Number(c.out_minor), waiting: c.waiting, answered: c.answered }, from: c.first, to: c.last,
    open: open.map((l) => ({ ...lineView(l), held: Number(l.amount) > 0 ? held.get(l.id) ?? null : null, looks: thoughts.get(l.id) ?? null })),
    waiting: waiting.map((l) => ({ ...lineView(l), arrivalId: l.arrival_id!, asked: l.arrival_state === 'awaiting_approval' })),
    // `linked`: by Axyon, on the bank's reference or a payout (0069). `matches`: by somebody.
    ...Object.fromEntries((['linked', 'matches'] as const).map((which) => [which, matches.filter((m) => m.mine === (which === 'matches')).map((m) => ({
      id: m.id, at: m.at, by: m.by ?? 'Someone who has left', note: m.note,
      lines: m.lines.flatMap((id) => (lineOf.has(id) ? [lineView(lineOf.get(id)!)] : [])).sort((x, y) => x.date.localeCompare(y.date)),
      moves: m.moves.flatMap((x) => moveOf.get(x.a ? `payment:${x.a}` : `entry:${x.e}:${x.n}`) ?? []),
    }))])) as Record<'linked' | 'matches', { id: string; at: string; by: string; note: string | null; lines: ReturnType<typeof lineView>[]; moves: Move[] }[]>,
  };
}

/** What the engine last thought of these lines, said with the reader's own rights, and only while it is still there to be matched. */
export interface Thought { sure: boolean; what: string; detail: string | null; date: string | null; key: string | null }
async function thoughtsOn(sql: Sql, actor: Actor, lineIds: string[]): Promise<Map<string, Thought>> {
  if (!lineIds.length) return new Map();
  const { rows } = await sql.query<{ line: string; level: string; seen: { key: string; level: string; kind: string }[] }>(`select statement_line_id as line, level, suggestions as seen from statement_suggestions where statement_line_id = any($1::uuid[])`, [lineIds]);
  const refOf = (key: string): MoveRef | null => {
    const [kind, id, n] = key.split(':');
    return kind === 'payment' && isUuid(id) ? { arrivalId: id!, entryId: null, lineNo: null } : kind === 'entry' && isUuid(id) && /^[0-9]+$/.test(n ?? '') ? { arrivalId: null, entryId: id!, lineNo: Number(n) } : null;
  };
  const first = rows.map((r) => ({ line: r.line, seen: r.seen[0]!, several: r.seen.filter((s) => s.kind === r.seen[0]!.kind).length > 1 }));
  const books = new Map((await moveRows(sql, first.flatMap((f) => (f.seen.kind === 'entry' ? refOf(f.seen.key) ?? [] : [])))).filter((m) => m.free).map((m) => { const x = shape(actor, m); return [x.key, x]; }));
  const say = (f: (typeof first)[number]): Thought | null => {
    const sure = f.seen.level === 'strong' && !f.several;
    if (f.seen.kind === 'entry') {
      const ref = refOf(f.seen.key);
      const m = ref && books.get(ref.arrivalId ? `payment:${ref.arrivalId}` : `entry:${ref.entryId}:${ref.lineNo}`);
      return m ? { sure, what: m.what, detail: m.detail, date: m.date, key: m.key } : null;
    }
    return { sure: false, what: f.seen.kind === 'settlement' ? 'A Paystack payout' : f.seen.kind === 'transfer' ? 'Money moved between your own accounts' : 'Money going back', detail: null, date: null, key: null };
  };
  return new Map(first.flatMap((f) => { const t = say(f); return t ? [[f.line, t] as const] : []; }));
}

/** Days a line is left alone before Home says so: what was imported this week is still being worked through. */
const HOME_AFTER = 7;
/** For Home: lines nothing answers for a week on, to whoever may match them. Not those from before the opening balances. */
export async function statementAttention(sql: Sql, deps: Deps, actor: Actor): Promise<Record<string, unknown>[]> {
  if (!actor.can('statements', 'view') || !actor.can('banking', 'edit')) return [];
  const { rows } = await sql.query<{ n: number; accounts: number; since: string | null }>(
    `select count(*)::int as n, count(distinct l.money_account_id)::int as accounts, min(l.line_date)::text as since from statement_lines l
      where l.state = 'open' and l.line_date <= $1::date - ${HOME_AFTER} and l.line_date >= coalesce((select b.opening_date from import_batches b where b.kind = 'opening_balances' and b.journal_entry_id is not null and b.reversed_at is null order by b.created_at desc limit 1), l.line_date)`, [kenyaDate(deps.now())]);
  return rows[0]!.n > 0 ? [{ kind: 'statement_unexplained', tone: 'warning', count: rows[0]!.n, accounts: rows[0]!.accounts, since: rows[0]!.since }] : [];
}

/** "Look again": the worker looks over the account's lines, whatever it did last. */
export async function lookAgain(sql: Sql, actor: Actor, accountId: string): Promise<{ accountId: string }> {
  assertMatches(actor);
  const account = await accountFor(sql, accountId);
  await sql.query(`insert into statement_passes (company_id, money_account_id) values ($1::uuid, $2::uuid) on conflict (company_id, money_account_id) do update set wanted_at = now()`, [actor.companyId, account.id]);
  return { accountId: account.id };
}

const linesById = async (sql: Sql, ids: string[]): Promise<LineRow[]> => (ids.length ? (await sql.query<LineRow>(`${LINE} where l.id = any($1::uuid[]) order by l.line_date, l.id`, [ids])).rows : []);
export interface MoveRef { arrivalId: string | null; entryId: string | null; lineNo: number | null }
async function moveRows(sql: Sql, refs: MoveRef[]): Promise<(MoveRow & { account: string; free: boolean })[]> {
  if (!refs.length) return [];
  return (await sql.query<MoveRow & { account: string; free: boolean }>(
    `select v.*, (${FREE}) as free from (${MOVES}) v where v.arrival_id = any($1::uuid[]) or (v.entry_id, v.line_no) in (select x.e, x.n from jsonb_to_recordset($2::jsonb) as x(e uuid, n int)) order by v.day, v.arrival_id, v.entry_id, v.line_no`,
    [refs.flatMap((r) => r.arrivalId ?? []), JSON.stringify(refs.filter((r) => r.entryId).map((r) => ({ e: r.entryId, n: r.lineNo })))])).rows;
}
export const movesById = async (sql: Sql, actor: Actor, refs: MoveRef[]): Promise<Move[]> => (await moveRows(sql, refs)).map((r) => shape(actor, r));

/** What one line could be matched to: the same amount first, nearest in days; and what else is near, for a line that is several things or a part of one. */
export async function lineChoices(sql: Sql, actor: Actor, lineId: string) {
  assertSees(actor);
  const [l] = isUuid(lineId) ? await linesById(sql, [lineId]) : [];
  if (!l) throw notFound('That line');
  const amount = Number(l.amount);
  const near = `v.account = $1::uuid and sign(v.amount::bigint) = sign($2::bigint) and ${FREE}`;
  const { rows: same } = await sql.query<MoveRow>(`select v.* from (${MOVES}) v where ${near} and v.amount::bigint = $2::bigint order by abs(v.day::date - $3::date), v.day, v.arrival_id, v.entry_id, v.line_no limit 50`, [l.account, amount, l.day]);
  const { rows: other } = await sql.query<MoveRow>(
    `select v.* from (${MOVES}) v where ${near} and v.amount::bigint <> $2::bigint and abs(v.amount::bigint) < abs($2::bigint) * 50 and v.day::date between $3::date - ${NEAR_DAYS} and $3::date + ${NEAR_DAYS}
      order by abs(v.day::date - $3::date), v.day, v.arrival_id, v.entry_id, v.line_no limit ${LISTED}`, [l.account, amount, l.day]);
  const { rows: lines } = await sql.query<LineRow>(
    `${LINE} where l.money_account_id = $1::uuid and l.id <> $4::uuid and (l.state = 'open' or (h.door = 'arrived' and a.state = 'to_confirm')) and sign(l.amount_minor) = sign($2::bigint)
      and l.line_date between $3::date - ${NEAR_DAYS} and $3::date + ${NEAR_DAYS} order by abs(l.line_date - $3::date), l.line_date, l.id limit ${LISTED}`, [l.account, amount, l.day, l.id]);
  const looks = l.state === 'open' ? (await thoughtsOn(sql, actor, [l.id])).get(l.id) ?? null : null;
  const standing = amount > 0 && l.state === 'open' ? await lineStanding(sql, l.id) : null;
  return {
    line: { ...lineView(l), state: l.state }, held: standing?.held ?? null, looks, waits: stillWaits(l) ? { arrivalId: l.arrival_id!, cleared: l.cleared } : null,
    canMatch: actor.can('banking', 'edit') && (l.state === 'open' || stillWaits(l)),
    same: same.map((r) => shape(actor, r)), other: other.map((r) => shape(actor, r)), lines: lines.map(lineView),
  };
}

// ------------------------------------------------------------- matching

export interface MatchInput { lineIds?: unknown; moves?: unknown; note?: unknown; stamp?: unknown; requestKey?: unknown }
interface Asked { lineIds: string[]; moves: MoveRef[]; note: string | null }

function readAsked(input: MatchInput): Asked {
  const ids = input?.lineIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_SIDE || !ids.every(isUuid)) throw badRequest('LINES_REQUIRED', `Choose the statement line, or up to ${MAX_SIDE} of them.`);
  const raw = input.moves;
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_SIDE) throw badRequest('MOVES_REQUIRED', `Choose what it is in your books: one thing, or up to ${MAX_SIDE}.`);
  const moves = raw.map((m: unknown): MoveRef => {
    const x = m as { arrivalId?: unknown; entryId?: unknown; lineNo?: unknown } | null;
    if (isUuid(x?.arrivalId) && x?.entryId === undefined) return { arrivalId: x.arrivalId.toLowerCase(), entryId: null, lineNo: null };
    if (isUuid(x?.entryId) && x?.arrivalId === undefined && Number.isInteger(x?.lineNo) && (x!.lineNo as number) > 0 && (x!.lineNo as number) < 100_000) return { arrivalId: null, entryId: x!.entryId.toLowerCase(), lineNo: x!.lineNo as number };
    throw badRequest('MOVES_REQUIRED', 'Choose what it is in your books.');
  });
  const lineIds = [...new Set(ids.map((x: string) => x.toLowerCase()))];
  if (new Set(moves.map((m) => m.arrivalId ?? `${m.entryId}:${m.lineNo}`)).size !== moves.length) throw badRequest('MOVES_REQUIRED', 'Something is chosen twice.');
  return { lineIds, moves, note: optionalText(input.note, 300, 'Note') };
}

interface Worked { account: AccountRow; lines: LineRow[]; moves: (MoveRow & { account: string; free: boolean })[]; needsNote: boolean; words: string[]; stamp: string }

/** What the match would be, from Axyon's own rows alone; or why it can't be, in words. */
async function work(sql: Sql, actor: Actor, a: Asked, lock: boolean): Promise<Worked> {
  if (lock) await sql.query(`select id from statement_lines where id = any($1::uuid[]) order by id for update`, [a.lineIds]);
  const lines = await linesById(sql, a.lineIds);
  if (lines.length !== a.lineIds.length) throw notFound('That line');
  const account = await accountFor(sql, lines[0]!.account);
  if (lines.some((l) => l.account !== account.id)) throw unprocessable('ONE_ACCOUNT', 'Choose lines of one account.');
  const taken = lines.find((l) => l.state !== 'open' && !stillWaits(l));
  if (taken) {
    throw conflict('LINE_TAKEN', taken.state === 'withdrawn' ? 'That line’s statement was withdrawn. Nothing was changed.' : taken.door === 'arrived'
      ? `The line of ${day(taken.day)} is a payment somebody has decided. Undo that first. Nothing was changed.` : `The line of ${day(taken.day)} is matched already. Unmatch it first. Nothing was changed.`);
  }
  const decided = lines.find((l) => stillWaits(l) && l.decided);
  if (decided && !actor.isOwner) throw new ApiError(403, 'OWNER_DECIDES', `Somebody decided the payment of ${day(decided.day)} before and it was undone, so only the owner can match its line to something else.`);
  const moves = await moveRows(sql, a.moves);
  if (moves.length !== a.moves.length || moves.some((m) => m.account !== account.id)) throw conflict('NOT_THERE', `Something you chose is no longer in the books on ${account.name}. Look at it again. Nothing was changed.`);
  const used = moves.find((m) => !m.free);
  if (used) throw conflict('ALREADY_MATCHED', `${shape(actor, used).what} of ${day(used.day)} is matched to another line already. Nothing was changed.`);
  if (lines.length > 1 && moves.length > 1) throw unprocessable('ONE_SIDE', 'Match one line to several things, or several lines to one. Several against several would add up and explain nothing.');
  const ways = new Set([...lines, ...moves].map((x) => Math.sign(Number(x.amount))));
  if (ways.size !== 1) throw unprocessable('ONE_WAY', 'Money in and money out can’t be in one match.');
  const bank = lines.reduce((t, l) => t + Number(l.amount), 0);
  const books = moves.reduce((t, m) => t + Number(m.amount), 0);
  if (bank !== books) {
    const off = Math.abs(bank) - Math.abs(books);
    throw unprocessable('DIFFERENT_AMOUNTS', `The statement says ${kes(bank)} and your books say ${kes(books)}: ${kes(off)} ${off > 0 ? 'is still to find' : 'too much'}. A match is the same on both sides, to the cent.`);
  }
  const locked = await lockedThrough(sql);
  const apart = Math.max(...lines.flatMap((l) => moves.map((m) => Math.abs(Date.parse(l.day) - Date.parse(m.day)) / 86_400_000)));
  const across = locked !== null && lines.some((l) => moves.some((m) => (l.day <= locked) !== (m.day <= locked)));
  const what = moves.length === 1 ? shape(actor, moves[0]!).what.replace(/^A/, 'a') : `${moves.length} things`;
  const words = [`${lines.length === 1 ? `The ${kes(bank)}` : `${lines.length} lines, ${kes(bank)} in all,`} ${bank > 0 ? 'in' : 'out'} on the statement and ${what} in your books are the same money.`];
  if (lines.some(stillWaits)) words.push(`${lines.filter(stillWaits).length === 1 ? 'Its payment leaves' : 'Their payments leave'} the payments to check, because the money is in your books already.`);
  words.push('Nothing changes in your books.');
  if (apart > FAR_DAYS) words.push(`They are ${Math.round(apart)} days apart, so say why they are the same.`);
  else if (across) words.push(`The books were locked at ${day(locked!)}, between the two days, so say why they are the same.`);
  const stamp = createHash('sha256').update(JSON.stringify([account.id, lines.map((l) => [l.id, l.amount, l.day, l.arrival_id]), moves.map((m) => [m.arrival_id, m.entry_id, m.line_no, m.amount, m.day]), apart > FAR_DAYS || across])).digest('hex');
  return { account, lines, moves, needsNote: apart > FAR_DAYS || across, words, stamp };
}

/** What a match would do, and its stamp. Writes nothing. */
export async function planMatch(sql: Sql, actor: Actor, input: MatchInput) {
  assertMatches(actor);
  const w = await work(sql, actor, readAsked(input), false);
  return { amount: w.lines.reduce((t, l) => t + Number(l.amount), 0), lines: w.lines.map(lineView), moves: w.moves.map((m) => shape(actor, m)), needsNote: w.needsNote, words: w.words, stamp: w.stamp };
}

/** Match them. One transaction, the company's lock first; what was shown is what is done. The same key again answers as the first time did. */
export async function makeMatch(sql: Sql, deps: Deps, actor: Actor, input: MatchInput) {
  assertMatches(actor);
  const asked = readAsked(input);
  if (!isUuid(input.requestKey)) throw badRequest('REQUEST_KEY_REQUIRED', 'Each match needs a one-time key (requestKey, a UUID), so sending it twice makes it once.');
  if (typeof input.stamp !== 'string' || !/^[0-9a-f]{64}$/.test(input.stamp)) throw badRequest('STAMP_REQUIRED', 'Send the stamp of what was shown.');
  const key = input.requestKey.toLowerCase();
  await lockCompany(sql, actor.companyId);
  const { rows: before } = await sql.query<{ id: string; mine: boolean; same: boolean; over: boolean }>(
    `select h.id, h.made_by = $2::uuid as mine, h.ended_at is not null as over,
            (select array_agg(l.statement_line_id::text order by l.statement_line_id) from statement_match_lines l where l.match_id = h.id) = (select array_agg(x order by x::uuid) from unnest($3::text[]) x) as same
       from statement_matches h where h.request_key = $1::uuid`, [key, actor.userId, asked.lineIds]);
  if (before[0]) {
    if (!before[0].mine || !before[0].same) throw conflict('REQUEST_KEY_USED', 'This form was already used for another match. Nothing was changed. Close it and start again.');
    if (before[0].over) throw conflict('UNDONE_SINCE', 'This was matched, and that match has ended since. Nothing was changed. Look at the line again.');
    return { matchId: before[0].id, replayed: true };
  }
  const w = await work(sql, actor, asked, true);
  if (w.stamp !== input.stamp) throw conflict('CHANGED_LOOK_AGAIN', 'Something changed since you looked. Nothing was matched. Look at it again.');
  if (w.needsNote && (asked.note ?? '').length < 3) throw badRequest('NOTE_REQUIRED', 'Say why these are the same money: they are far apart, or on two sides of a locked month.');
  const id = deps.newId();
  // A line that made a payment nobody decided lets it go: the money is in the books under something else.
  const waiting = w.lines.filter(stillWaits);
  for (const l of waiting) await endOne(sql, l.match_id!, 'Matched to something in the books');
  try {
    await sql.query(`insert into statement_matches (id, company_id, money_account_id, door, made_by, note, request_key) values ($1::uuid, $2::uuid, $3::uuid, 'person', $4::uuid, $5, $6::uuid)`, [id, actor.companyId, w.account.id, actor.userId, asked.note, key]);
    await sql.query(`insert into statement_match_lines (match_id, company_id, money_account_id, statement_line_id) select $1::uuid, $2::uuid, $3::uuid, x from unnest($4::uuid[]) x`, [id, actor.companyId, w.account.id, w.lines.map((l) => l.id)]);
    await sql.query(`insert into statement_match_moves (match_id, company_id, money_account_id, arrival_id, journal_entry_id, line_no) select $1::uuid, $2::uuid, $3::uuid, x.a, x.e, x.n from jsonb_to_recordset($4::jsonb) as x(a uuid, e uuid, n int)`,
      [id, actor.companyId, w.account.id, JSON.stringify(w.moves.map((m) => ({ a: m.arrival_id, e: m.entry_id, n: m.line_no })))]);
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('ALREADY_MATCHED', 'One of these was matched a moment ago. Nothing was changed. Look at it again.');
    throw err;
  }
  const seen = w.moves.flatMap((m) => (m.arrival_id ? w.lines.map((l) => ({ arrivalId: m.arrival_id!, lineId: l.id })) : []));
  if (seen.length) await showAtBank(sql, actor.companyId, seen);
  for (const l of waiting) await letGo(sql, deps, actor.userId, l.arrival_id!, 'matched_elsewhere');
  await audit(sql, actor, 'statement.matched', 'statement_match', id, {
    moneyAccountId: w.account.id, amount: w.lines.reduce((t, l) => t + Number(l.amount), 0), lines: w.lines.map((l) => l.id), payments: w.moves.flatMap((m) => m.arrival_id ?? []), entries: w.moves.flatMap((m) => m.entry_id ?? []),
    ...(waiting.length ? { letGo: waiting.map((l) => l.arrival_id) } : {}), ...(asked.note ? { note: asked.note } : {}),
  });
  return { matchId: id, replayed: false };
}

const endOne = (sql: Sql, matchId: string, why: string) => sql.query(`update statement_matches set ended_at = now(), end_note = $2 where id = $1::uuid`, [matchId, why]);

/** End a match somebody made. Posts nothing: its lines are to explain again, and what it was matched to stays in the books. */
export async function endMatch(sql: Sql, actor: Actor, matchId: string, input: { reason?: unknown }) {
  assertMatches(actor);
  const reason = optionalText(input?.reason, 300, 'Reason');
  if (!reason || reason.length < 3) throw badRequest('REASON_REQUIRED', 'Say why, for example “that was the other payment of the same amount”.');
  if (!isUuid(matchId)) throw notFound('That match');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ door: string; over: boolean; lines: string[] }>(
    `select h.door, h.ended_at is not null as over, array(select l.statement_line_id::text from statement_match_lines l where l.match_id = h.id) as lines from statement_matches h where h.id = $1::uuid for update of h`, [matchId]);
  if (!rows[0]) throw notFound('That match');
  if (rows[0].over) throw conflict('MATCH_OVER', 'That match has ended already.');
  if (rows[0].door === 'arrived') throw conflict('PAYMENT_WAITS', 'This line is a payment waiting to be confirmed. Match the line to what it is instead, or confirm the payment under Payments to check.');
  await endOne(sql, matchId, reason);
  await audit(sql, actor, 'statement.match_ended', 'statement_match', matchId, { lines: rows[0].lines, reason });
  return { matchId, lines: rows[0].lines };
}

/** "It's none of these": the money is not what the books hold already, so it waits to be confirmed, and can be recorded there. */
export async function noneOfThese(sql: Sql, deps: Deps, actor: Actor, lineId: string) {
  assertMatches(actor);
  if (!isUuid(lineId)) throw notFound('That line');
  await lockCompany(sql, actor.companyId);
  const [l] = await linesById(sql, [lineId]);
  if (!l) throw notFound('That line');
  if (Number(l.amount) < 0) throw unprocessable('MONEY_OUT', 'Only money in waits to be confirmed.');
  if (stillWaits(l)) {
    if (!l.cleared) await sql.query(`update statement_matches set cleared_by = $2::uuid, cleared_at = now() where id = $1::uuid`, [l.match_id, actor.userId]);
    await audit(sql, actor, 'statement.none_of_these', 'statement_line', l.id, { arrival: l.arrival_id });
    return { arrivalId: l.arrival_id! };
  }
  if (l.state !== 'open') throw conflict('LINE_TAKEN', 'Something answers for that line already. Nothing was changed. Look at it again.');
  const s = (await lineStanding(sql, l.id))!;
  if (s.held === 'opening') throw conflict('BEFORE_OPENING', 'This is from before your opening balances, which hold it already. There is nothing to do.');
  const account = await accountFor(sql, l.account);
  const [made] = await makeWaiting(sql, deps, actor.companyId, account, [s], actor.userId);
  await audit(sql, actor, 'statement.none_of_these', 'statement_line', l.id, { arrival: made!.arrivalId, was: s.held });
  return { arrivalId: made!.arrivalId };
}

/**
 * Before a statement is withdrawn: Axyon's own links end, and the payments its lines made, which nobody decided, go with it. Lines
 * that another statement shows too keep theirs. `statement_withdrawal` (the database) has said it may go.
 */
export async function letGoOfImport(sql: Sql, importId: string): Promise<string[]> {
  const { rows } = await sql.query<{ match_id: string; arrival_id: string | null; door: string }>(
    `select x.match_id, m.arrival_id, h.door from statement_lines l join statement_match_lines x on x.statement_line_id = l.id and x.live join statement_matches h on h.id = x.match_id and h.door <> 'person' join statement_match_moves m on m.match_id = h.id and m.live
      where (l.import_id = $1::uuid or l.id in (select s.line_id from statement_line_seen s where s.import_id = $1::uuid))
        and not exists (select 1 from statement_imports o where o.id <> $1::uuid and o.status = 'live' and (o.id = l.import_id or exists (select 1 from statement_line_seen s where s.line_id = l.id and s.import_id = o.id)))`, [importId]);
  for (const r of rows) await endOne(sql, r.match_id, 'Its statement was withdrawn');
  // Axyon's own links only end: what they pointed at was in the books without them.
  return rows.flatMap((r) => (r.door === 'arrived' && r.arrival_id ? r.arrival_id : []));
}
