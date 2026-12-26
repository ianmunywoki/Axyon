import {
  createMatcher, type BookEntry, type MatchContext, type MatchInvoice, type MatchLine, type MatchResult, type MatchSettlement, type MatchSuggestion, type MirrorLine, type MatchedLine, type ScopedReference,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { runJobBody, type DueItem, type JobResult, type JobSpec, type RunBudget } from '../worker.js';
import { lockCompany } from './books.js';
import { FREE, MOVES, type MoveRow } from './matches.js';
import type { MoneyKind } from './money-accounts.js';
import { payLines, showAtBank } from './statement-payments.js';

// Looking over a statement's open lines (part G2-12; docs/DECISIONS.md, "Bank matching: what Axyon links").
// Axyon links a line to what the books hold in two cases only: the bank's own reference, and a Paystack
// payout. The engine must be Certain, and the database must prove the link for itself (0069): it never
// takes the engine's word. What is left with nothing behind it waits as a payment; the rest is a person's,
// with what the engine thinks of it kept beside it as ids and codes.

/** Links written in one transaction, so that a long statement never holds the company's other work for long. */
const LINKS = 20;
/** Days either side of the lines that the engine is shown of the books. */
const AROUND = 60;

/** What the engine sees in a line that keeps it for a person: any of these, at any level. */
const KEPT = ['entry', 'settlement', 'transfer', 'reversal'] as const;
export type SeenKind = (typeof KEPT)[number];
const isKept = (s: MatchSuggestion): boolean => (KEPT as readonly string[]).includes(s.target.kind);
/** As it is kept: ids and codes. The engine's own values can quote the bank's words, so they stay behind. */
export interface Seen { key: string; level: 'strong' | 'likely' | 'possible'; kind: SeenKind; reasons: string[] }

const KIND: Record<string, BookEntry['kind']> = {
  payment: 'receipt', receipt: 'receipt', bill_payment: 'bill_payment', payroll: 'payroll', expense_claim: 'expense', transfer: 'transfer', other_receipt: 'transfer', settlement: 'settlement', journal: 'journal', bank_charge: 'charge',
};
type MovedRow = MoveRow & { account: string; free: boolean; refs: ScopedReference[] | null };
const keyOf = (r: MoveRow) => (r.arrival_id ? `payment:${r.arrival_id}` : `entry:${r.entry_id}:${r.line_no}`);

interface LineOf { id: string; account: string; day: string; amount: string; description: string; payer: string | null; reference: string | null; bank_id: string | null; clean: string | null; state: string }
const scopeOf = (kind: MoneyKind, account: string) => (kind === 'bank' ? `bank:${account}` : kind);
/** What the bank itself wrote as its reference. M-Pesa's and Wise's reference columns hold what the payer typed. */
const refsOf = (l: LineOf, kind: MoneyKind): ScopedReference[] => (l.clean ? [{ scope: scopeOf(kind, l.account), value: l.clean }] : []);

/** One account's open lines and all the engine needs of the company, read with no lock. */
async function gather(sql: Sql, accountId: string): Promise<{ kind: MoneyKind; lines: MatchLine[]; context: MatchContext } | null> {
  const { rows: accounts } = await sql.query<{ id: string; kind: MoneyKind; currency: string; hints: string[]; code: string | null }>(
    `select m.id, m.kind, m.currency, m.hint_words as hints, case when m.kind = 'mpesa' then (select p.mpesa_shortcode from payment_settings p where p.company_id = m.company_id) end as code from money_accounts m`);
  const mine = accounts.find((a) => a.id === accountId);
  if (!mine || mine.kind === 'paystack' || mine.currency !== 'KES') return null;
  const { rows: lines } = await sql.query<LineOf>(
    `select l.id, l.money_account_id as account, l.line_date::text as day, l.amount_minor::text as amount, l.description, l.payer_text as payer, l.reference, l.bank_id, l.state,
            coalesce(statement_reference(l.bank_id), case when m.kind = 'bank' then statement_reference(l.reference) end) as clean
       from statement_lines l join money_accounts m on m.id = l.money_account_id where l.money_account_id = $1::uuid and l.state in ('open', 'matched') order by l.line_date, l.id`, [accountId]);
  const open = lines.filter((l) => l.state === 'open');
  if (!open.length) return { kind: mine.kind, lines: [], context: { accounts: [] } };
  const span = [open[0]!.day, open[open.length - 1]!.day, AROUND];
  const between = (col: string) => `${col} between $1::date - $3::int and $2::date + $3::int`;
  const { rows: moves } = await sql.query<MovedRow>(
    `select v.*, (${FREE}) as free, (select jsonb_agg(jsonb_build_object('scope', f.scope, 'value', f.reference)) from arrival_refs f where f.arrival_id = v.arrival_id and f.released_at is null and f.reference !~ '^STM[0-9A-F]{32}$') as refs
       from (${MOVES}) v where v.account = $4::uuid and ${between('v.day::date')}`, [...span, accountId]);
  const refs = (r: MovedRow): ScopedReference[] => (r.arrival_id ? r.refs ?? [] : r.reference ? [{ scope: scopeOf(mine.kind, accountId), value: r.reference }] : []);
  const entries = moves.map((r) => ({
    id: keyOf(r), moneyAccountId: accountId, amount: Number(r.amount), currency: 'KES', date: r.day, kind: KIND[r.type] ?? 'other', references: refs(r), ...(r.invoices ? { invoiceNumbers: r.invoices.split(', ') } : {}), free: r.free,
  }));
  const { rows: payouts } = await sql.query<{ id: string; account: string; day: string; gross: string | null; fees: string | null; deductions: string | null; net: string; entry: string | null; line: number | null }>(
    `select s.id, coalesce(s.payout_account_id, p.paystack_payout_account) as account, s.settled_on::text as day, s.gross_minor::text as gross, s.fees_minor::text as fees, s.deductions_minor::text as deductions, s.net_minor::text as net, s.journal_entry_id as entry, j.line_no as line
       from provider_settlements s left join payment_settings p on p.company_id = s.company_id left join money_accounts m on m.id = coalesce(s.payout_account_id, p.paystack_payout_account)
       left join journal_lines j on j.entry_id = s.journal_entry_id and j.account_code = m.ledger_account
      where s.state in ('pending', 'held', 'waiting', 'booked') and s.net_minor > 0 and ${between('s.settled_on')}`, span);
  const free = new Set(entries.filter((e) => e.free).map((e) => e.id));
  const settlements: MatchSettlement[] = payouts.flatMap((s) => {
    if (s.account !== accountId) return [];
    const entry = s.entry ? `entry:${s.entry}:${s.line}` : null;
    if (entry && !free.has(entry)) return [];
    const [net, fee, deductions] = [Number(s.net), Number(s.fees ?? 0), Number(s.deductions ?? 0)];
    return [{ id: s.id, moneyAccountId: accountId, currency: 'KES', date: s.day, gross: s.gross === null ? net + fee + deductions : Number(s.gross), fee, deductions, net, entryIds: entry ? [entry] : [] }];
  });
  const { rows: mirrors } = await sql.query<{ id: string; account: string; amount: string; day: string }>(
    `select l.id, l.money_account_id as account, l.amount_minor::text as amount, l.line_date::text as day from statement_lines l where l.money_account_id <> $4::uuid and l.state = 'open' and ${between('l.line_date')}`, [...span, accountId]);
  // Open invoices only cast doubt here: one for a payout's exact amount leaves the line to a person.
  const { rows: invoices } = await sql.query<{ id: string; number: string; client_id: string; client: string; issued: string; due: string; net: string; vat: string; owed: string }>(
    `select i.id, i.number, i.client_id, i.client, i.issue_date::text as issued, i.due_date::text as due, i.net_minor::text as net, i.vat_minor::text as vat,
            (i.gross_minor - i.credited_minor - coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id and r.reversed_at is null), 0))::text as owed
       from invoices i where i.status in ('issued', 'part_paid') and i.currency = 'KES' and i.client_id is not null`);
  return {
    kind: mine.kind,
    lines: open.map((l): MatchLine => ({
      id: l.id, moneyAccountId: accountId, amount: Number(l.amount), currency: 'KES', date: l.day, description: l.description, payerText: l.payer, accountText: mine.kind === 'bank' ? null : l.reference, references: refsOf(l, mine.kind),
    })),
    context: {
      accounts: accounts.map((a) => ({ id: a.id, kind: a.kind, currency: a.currency, hintWords: a.hints, shortCode: a.code })),
      entries: entries.filter((e) => e.free).map(({ free: _, ...e }): BookEntry => e),
      earlierMoney: entries.map((e) => ({ id: e.id, moneyAccountId: e.moneyAccountId, amount: e.amount, currency: e.currency, date: e.date, references: e.references })),
      settlements,
      mirrorLines: mirrors.map((m): MirrorLine => ({ id: m.id, moneyAccountId: m.account, amount: Number(m.amount), currency: 'KES', date: m.day })),
      matchedLines: lines.filter((l) => l.state === 'matched').map((l): MatchedLine => ({ id: l.id, moneyAccountId: accountId, amount: Number(l.amount), references: refsOf(l, mine.kind) })),
      invoices: invoices.filter((i) => Number(i.owed) > 0).map((i): MatchInvoice => ({ id: i.id, number: i.number, clientId: i.client_id, clientName: i.client, currency: 'KES', issueDate: i.issued, dueDate: i.due, net: Number(i.net), vat: Number(i.vat), outstanding: Number(i.owed) })),
    },
  };
}

type Way = 'reference' | 'payout';
/** Link one line, if the database proves it this moment. The company's lock is held. */
async function link(sql: Sql, deps: Deps, companyId: string, accountId: string, lineId: string, way: Way): Promise<boolean> {
  const { rows: line } = await sql.query(`select 1 from statement_lines where id = $1::uuid and state = 'open' for update`, [lineId]);
  if (!line[0]) return false;
  const { rows } = await sql.query<{ arrival_id: string | null; journal_entry_id: string | null; line_no: number | null }>(`select * from statement_link_proven($1::uuid, $2)`, [lineId, way]);
  const to = rows[0];
  if (!to) return false;
  const id = deps.newId();
  await sql.query(`insert into statement_matches (id, company_id, money_account_id, door) values ($1::uuid, $2::uuid, $3::uuid, $4)`, [id, companyId, accountId, way]);
  await sql.query(`insert into statement_match_lines (match_id, company_id, money_account_id, statement_line_id) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid)`, [id, companyId, accountId, lineId]);
  await sql.query(`insert into statement_match_moves (match_id, company_id, money_account_id, arrival_id, journal_entry_id, line_no) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::int)`, [id, companyId, accountId, to.arrival_id, to.journal_entry_id, to.line_no]);
  if (to.arrival_id) await showAtBank(sql, companyId, [{ arrivalId: to.arrival_id, lineId }]);
  return true;
}

const wayOf = (r: MatchResult): Way | null => (r.level !== 'certain' ? null : r.suggestions[0]!.target.kind === 'entry' ? 'reference' : r.suggestions[0]!.target.kind === 'settlement' ? 'payout' : null);

/** Keep what the engine said of the lines still open, in place of what it said last time. */
async function keep(sql: Sql, companyId: string, accountId: string, results: MatchResult[]): Promise<void> {
  const rows = results.flatMap((r) => {
    const seen = r.suggestions.filter(isKept).slice(0, 5).map((s): Seen => ({ key: s.target.kind === 'entry' ? s.target.entryIds[0]! : s.key, level: s.level === 'certain' ? 'strong' : s.level, kind: s.target.kind as SeenKind, reasons: s.reasons.map((x) => x.code) }));
    return seen.length ? [{ id: r.lineId, level: seen[0]!.level, seen }] : [];
  });
  await sql.query(`delete from statement_suggestions where money_account_id = $1::uuid`, [accountId]);
  if (!rows.length) return;
  await sql.query(
    `insert into statement_suggestions (statement_line_id, company_id, money_account_id, level, suggestions) select x.id, $2::uuid, $3::uuid, x.level, x.seen from jsonb_to_recordset($1::jsonb) as x(id uuid, level text, seen jsonb)
       join statement_lines l on l.id = x.id and l.state = 'open' on conflict (statement_line_id) do nothing`, [JSON.stringify(rows), companyId, accountId]);
}

export interface Looked { linked: number; made: number }
/**
 * Look over one account's open lines: read, think, link what is proven, make payments wait of the money in
 * that nothing explains, and keep what was thought of the rest. The thinking holds no lock and no transaction.
 */
export async function lookOverAccount(deps: Deps, companyId: string, accountId: string, budget?: RunBudget): Promise<Looked> {
  const inCompany = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_app', { companyId }, fn);
  const started = deps.now().toISOString();
  const g = await inCompany((sql) => gather(sql, accountId));
  if (!g) return { linked: 0, made: 0 };
  const results = g.lines.length ? createMatcher(g.context).suggestForAll(g.lines) : [];
  const certain = results.flatMap((r) => { const way = wayOf(r); return way ? [{ lineId: r.lineId, way }] : []; });
  let linked = 0;
  for (let i = 0; i < certain.length; i += LINKS) {
    if (budget?.expired()) return { linked, made: 0 };
    linked += await inCompany(async (sql) => {
      await lockCompany(sql, companyId);
      const n = { reference: 0, payout: 0 };
      for (const c of certain.slice(i, i + LINKS)) if (await link(sql, deps, companyId, accountId, c.lineId, c.way)) n[c.way] += 1;
      if (n.reference + n.payout) {
        await sql.query(`insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, null, 'statement.linked', 'money_account', $2, $3::jsonb)`, [companyId, accountId, JSON.stringify({ byReference: n.reference, byPayout: n.payout })]);
      }
      return n.reference + n.payout;
    });
  }
  // A line that could be in the books, or our own money, or money going back, is never made a payment by Axyon.
  const made = await payLines(deps, companyId, accountId, results.filter((r) => r.suggestions.some(isKept)).map((r) => r.lineId), budget);
  if (budget?.expired()) return { linked, made };
  await inCompany(async (sql) => {
    // In turn with another look at this account, which would be writing the same rows.
    await sql.query(`select pg_advisory_xact_lock(hashtextextended('statement_suggestions:' || $1::text, 0))`, [accountId]);
    await keep(sql, companyId, accountId, results);
    await sql.query(
      `insert into statement_passes (company_id, money_account_id, wanted_at, done_at) values ($1::uuid, $2::uuid, $3::timestamptz, $3::timestamptz)
       on conflict (company_id, money_account_id) do update set done_at = $3::timestamptz, failures = 0, failed_at = null`, [companyId, accountId, started]);
  });
  return { linked, made };
}
/** The same, as the number of payments it made. */
export const lookOver = async (deps: Deps, companyId: string, accountId: string, budget?: RunBudget): Promise<number> => (await lookOverAccount(deps, companyId, accountId, budget)).made;

/** Most accounts one run looks over. */
const PASS_LIMIT = 200;
/** Every minute: accounts whose lines are due a look, after an import, a match that ended, "Look again", or an hour. */
export const statementPaymentsJob: JobSpec = {
  name: 'statements.look',
  everySeconds: 60,
  due: async (sql, deps): Promise<DueItem[]> => {
    const { rows } = await sql.query<{ company_id: string; money_account_id: string }>(`select company_id, money_account_id from due_statement_passes($1::timestamptz, $2::int)`, [deps.now().toISOString(), PASS_LIMIT]);
    return rows.map((r) => ({ companyId: r.company_id, item: r.money_account_id }));
  },
  handle: async (deps, companyId, items, inCompany, budget) => {
    let changed = 0;
    let errors = 0;
    for (const id of items) {
      if (budget.expired()) break;
      try {
        const { linked, made } = await lookOverAccount(deps, companyId, id, budget);
        changed += linked + made;
      } catch (err) {
        // Somebody typed the same payment, or matched the same line, a moment ago: the next look sees it.
        if (pgCode(err) === '23505' || pgCode(err) === 'P0036') continue;
        errors += 1;
        // It waits longer each time, and behind the others, so that one account never holds the rest up.
        await inCompany((sql) => sql.query(`update statement_passes set failures = failures + 1, failed_at = $2::timestamptz where money_account_id = $1::uuid`, [id, deps.now().toISOString()]));
      }
    }
    return { changed, errors };
  },
};
/** One pass, without the worker's claim (tests). */
export const lookOverAll = (deps: Deps): Promise<JobResult> => runJobBody(deps, statementPaymentsJob);
