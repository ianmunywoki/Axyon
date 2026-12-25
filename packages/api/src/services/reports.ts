import { ACCOUNTS, hasStock, Ledger, LedgerError, whtCertificateEntry, plSection, profitAndLoss, profitabilityBy, type Account, type Basis, type CashPeriod, type SourceType } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { assertAccountsInUse, audit, ledgerFor, lockCompany, NOT_BROUGHT_FORWARD, postEntry } from './books.js';
import { assertJournalForeign, foreignHeld, rateApproval, rateFor } from './fx.js';
import { approvalLimit, DEFAULT_LIMITS } from './limits.js';
import { cashAccounts } from './money-accounts.js';
import { assertCan, type Actor } from './permissions.js';
import { addDays, assertAmount, assertDate, isUuid, kenyaDate, optionalText } from './validate.js';

const monthStart = (date: string) => `${date.slice(0, 8)}01`;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

function period(deps: Deps, from: unknown, to: unknown) {
  const end = to === undefined || to === '' ? kenyaDate(deps.now()) : assertDate(to, 'End date');
  const start = from === undefined || from === '' ? monthStart(end) : assertDate(from, 'Start date');
  if (start > end) throw badRequest('INVALID_PERIOD', 'The start date is after the end date');
  return { from: start, to: end };
}

/** The period of the same length just before, or the same dates a year earlier. */
function comparePeriod(from: string, to: string, compare: string) {
  if (compare === 'last_year') {
    const back = (d: string) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`.replace(/-02-29$/, '-02-28');
    return { from: back(from), to: back(to) };
  }
  if (compare === 'previous') {
    // Whole months compare with the month(s) before; any other range with the same number of days before it.
    const isMonthStart = from.endsWith('-01');
    const nextDay = addDays(to, 1);
    if (isMonthStart && nextDay.endsWith('-01')) {
      const months = (Number(nextDay.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(nextDay.slice(5, 7)) - Number(from.slice(5, 7));
      const d = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1 - months, 1));
      return { from: d.toISOString().slice(0, 10), to: addDays(from, -1) };
    }
    const days = daysBetween(from, to) + 1;
    return { from: addDays(from, -days), to: addDays(from, -1) };
  }
  return null;
}

// ------------------------------------------------------------- trial balance

export interface TrialBalanceRow {
  code: string;
  name: string;
  type: Account['type'];
  contra: boolean;
  /** Balances are signed: positive is a debit balance, negative a credit balance. */
  opening: number;
  debit: number;
  credit: number;
  closing: number;
  /** Net effect of adjusting entries in the period. */
  adjustments: number;
  /** Closing balance before adjusting entries. */
  unadjusted: number;
  compare: number | null;
  review: { by: string; at: string; note: string | null; stale: boolean } | null;
  /** A foreign account's own money at the period's end, beside its KES. Left out of every other line. */
  foreign?: { currency: string; amount: number };
}

/** The comparison period: given explicitly (the app knows "last quarter"), or worked out from the period. */
function compareFor(from: string, to: string, opts: { compare?: string; compareFrom?: string; compareTo?: string }) {
  if (!opts.compare || opts.compare === 'none') return null;
  if (opts.compareFrom && opts.compareTo) {
    const c = { from: assertDate(opts.compareFrom, 'Compare start'), to: assertDate(opts.compareTo, 'Compare end') };
    if (c.from > c.to) throw badRequest('INVALID_PERIOD', 'The comparison starts after it ends');
    return c;
  }
  return comparePeriod(from, to, opts.compare);
}

export async function trialBalance(sql: Sql, deps: Deps, actor: Actor, opts: { from?: string; to?: string; compare?: string; compareFrom?: string; compareTo?: string } = {}) {
  assertCan(actor, 'reports', 'view');
  const { from, to } = period(deps, opts.from, opts.to);
  const compare = compareFor(from, to, opts);
  if (opts.compare && !['none', 'previous', 'last_year'].includes(opts.compare)) throw badRequest('INVALID_COMPARE', 'Compare with none, previous or last_year');

  const { rows } = await sql.query<{ code: string; name: string; type: Account['type']; is_contra: boolean; opening: string; dr: string; cr: string; adj: string; cmp: string }>(
    `select a.code, a.name, a.type, a.is_contra,
            coalesce(sum(l.debit_minor - l.credit_minor) filter (where e.entry_date < $1::date), 0)::text as opening,
            coalesce(sum(l.debit_minor) filter (where e.entry_date between $1::date and $2::date), 0)::text as dr,
            coalesce(sum(l.credit_minor) filter (where e.entry_date between $1::date and $2::date), 0)::text as cr,
            coalesce(sum(l.debit_minor - l.credit_minor) filter (where e.entry_date between $1::date and $2::date and e.is_adjusting), 0)::text as adj,
            coalesce(sum(l.debit_minor - l.credit_minor) filter (where $3::date is not null and e.entry_date <= $3::date), 0)::text as cmp
       from accounts a
       left join journal_lines l on l.account_code = a.code
       left join journal_entries e on e.id = l.entry_id
      group by a.code, a.name, a.type, a.is_contra
      order by a.code`,
    [from, to, compare?.to ?? null],
  );

  // A review stands only while nothing has been posted to the account since: otherwise it is stale.
  const { rows: reviews } = await sql.query<{ account_code: string; by: string; at: string; note: string | null; closing_minor: string; last_seq: string; seq_now: string }>(
    `select r.account_code, u.display_name as by, r.reviewed_at::text as at, r.note, r.closing_minor::text as closing_minor, r.last_seq::text as last_seq,
            coalesce((select max(e.seq) from journal_lines l join journal_entries e on e.id = l.entry_id
                       where l.account_code = r.account_code and e.entry_date <= r.period_end), 0)::text as seq_now
       from account_reviews r join users u on u.id = r.reviewed_by where r.period_end = $1::date`,
    [to],
  );
  const reviewed = new Map(reviews.map((r) => [r.account_code, r]));

  const held = await foreignHeld(sql, to);
  const lines: TrialBalanceRow[] = rows
    .map((r) => {
      const opening = Number(r.opening);
      const debit = Number(r.dr);
      const credit = Number(r.cr);
      const closing = opening + debit - credit;
      const adjustments = Number(r.adj);
      return {
        code: r.code,
        name: r.name,
        type: r.type,
        contra: r.is_contra,
        opening,
        debit,
        credit,
        closing,
        adjustments,
        unadjusted: closing - adjustments,
        compare: compare ? Number(r.cmp) : null,
        review: (() => {
          const rv = reviewed.get(r.code);
          if (!rv) return null;
          const stale = rv.last_seq !== rv.seq_now || Number(rv.closing_minor) !== closing;
          return { by: rv.by, at: rv.at, note: rv.note, stale };
        })(),
        ...(held.has(r.code) ? { foreign: held.get(r.code)! } : {}),
      };
    })
    .filter((r) => r.opening || r.debit || r.credit || r.closing || r.compare || r.foreign?.amount);

  const sumDr = (pick: (r: TrialBalanceRow) => number) => lines.reduce((t, r) => t + Math.max(pick(r), 0), 0);
  const sumCr = (pick: (r: TrialBalanceRow) => number) => lines.reduce((t, r) => t + Math.max(-pick(r), 0), 0);
  const totals = {
    closingDebit: sumDr((r) => r.closing),
    closingCredit: sumCr((r) => r.closing),
    openingDebit: sumDr((r) => r.opening),
    openingCredit: sumCr((r) => r.opening),
    periodDebit: lines.reduce((t, r) => t + r.debit, 0),
    periodCredit: lines.reduce((t, r) => t + r.credit, 0),
    unadjustedDebit: sumDr((r) => r.unadjusted),
    unadjustedCredit: sumCr((r) => r.unadjusted),
    adjustmentsDebit: lines.reduce((t, r) => t + Math.max(r.adjustments, 0), 0),
    adjustmentsCredit: lines.reduce((t, r) => t + Math.max(-r.adjustments, 0), 0),
    compareDebit: compare ? sumDr((r) => r.compare ?? 0) : null,
    compareCredit: compare ? sumCr((r) => r.compare ?? 0) : null,
  };

  const notes = await trialBalanceNotes(sql, lines, to, totals.closingDebit - totals.closingCredit);
  const { rows: lock } = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);

  return {
    from,
    to,
    compare,
    lines,
    totals,
    balanced: totals.closingDebit === totals.closingCredit,
    notes,
    lockedThrough: lock[0]?.locked_through ?? null,
    reviewedCount: lines.filter((l) => l.review && !l.review.stale).length,
    canReview: actor.can('reports', 'edit'),
    canLock: actor.can('reports', 'approve'),
  };
}

export interface ReportNote {
  tone: 'warning' | 'critical' | 'info';
  account?: string;
  text: string;
  invoices?: { id: string; number: string }[];
}

/** Things an accountant would want flagged before signing off. */
async function trialBalanceNotes(sql: Sql, lines: TrialBalanceRow[], to: string, difference: number): Promise<ReportNote[]> {
  const notes: ReportNote[] = [];
  const kes = (minor: number) => `KES ${(Math.abs(minor) / 100).toLocaleString('en-KE', { maximumFractionDigits: 0 })}`;
  if (difference !== 0) {
    notes.push({ tone: 'critical', text: `Debits and credits differ by ${kes(difference)}. Contact support: this should never happen.` });
  }
  const pending = lines.find((l) => l.code === '1145');
  if (pending && pending.closing > 0) {
    const { rows } = await sql.query<{ id: string; number: string }>(
      `select distinct i.id, i.number from receipts r join invoices i on i.id = r.invoice_id
        where r.withheld_income_tax_minor > 0 and r.receipt_date <= $1::date and r.reversed_at is null
          and not exists (select 1 from wht_certificates w where w.receipt_id = r.id)
        order by i.number limit 8`,
      [to],
    );
    notes.push({
      tone: 'warning',
      account: '1145',
      text: `${kes(pending.closing)} of tax withheld by clients has no certificate yet. You can only claim it against your income tax once the client's certificate is in.`,
      invoices: rows,
    });
  }
  const cash = await cashAccounts(sql);
  for (const l of lines) {
    if (cash.has(l.code) && l.closing < 0) {
      notes.push({ tone: 'critical', account: l.code, text: `${l.name} shows a credit balance of ${kes(l.closing)}: more paid out than came in. Check for a missing receipt or a payment posted twice.` });
    }
  }
  const obe = lines.find((l) => l.code === '3400');
  if (obe && obe.closing !== 0) {
    notes.push({ tone: 'info', account: '3400', text: `Opening balance equity holds ${kes(obe.closing)}. Your accountant should move it to share capital or retained earnings.` });
  }
  const receivable = lines.find((l) => l.code === '1100');
  if (receivable && receivable.closing < 0) {
    notes.push({ tone: 'warning', account: '1100', text: `Trade receivables are in credit (${kes(receivable.closing)}): a client may have paid more than they owe.` });
  }
  return notes;
}

// ------------------------------------------------------ account transactions

export async function accountTransactions(sql: Sql, deps: Deps, actor: Actor, code: string, opts: { from?: string; to?: string } = {}) {
  assertCan(actor, 'reports', 'view');
  if (!/^[0-9]{4}$/.test(code)) throw notFound('Account');
  const { from, to } = period(deps, opts.from, opts.to);
  const { rows: acc } = await sql.query<{ code: string; name: string; type: string }>(`select code, name, type from accounts where code = $1`, [code]);
  if (!acc[0]) throw notFound('Account');
  const { rows: op } = await sql.query<{ opening: string }>(
    `select coalesce(sum(l.debit_minor - l.credit_minor), 0)::text as opening
       from journal_lines l join journal_entries e on e.id = l.entry_id
      where l.account_code = $1 and e.entry_date < $2::date`,
    [code, from],
  );
  const { rows } = await sql.query<{ entry_id: string; seq: string; entry_date: string; memo: string; source_type: SourceType; source_id: string; document_id: string | null; is_adjusting: boolean; value_reason: string | null; debit_minor: string; credit_minor: string; client: string | null; division: string | null; line_memo: string | null }>(
    `select e.id as entry_id, e.seq::text as seq, e.entry_date::text as entry_date, e.memo, e.source_type, e.source_id, e.document_id, e.is_adjusting, e.fx_value_reason as value_reason,
            l.debit_minor::text as debit_minor, l.credit_minor::text as credit_minor, l.client, l.division, l.memo as line_memo
       from journal_lines l join journal_entries e on e.id = l.entry_id
      where l.account_code = $1 and e.entry_date between $2::date and $3::date
      order by e.entry_date, e.seq, l.line_no
      limit 2001`,
    [code, from, to],
  );
  const truncated = rows.length > 2000;
  if (truncated) rows.length = 2000;
  const invoiceIds = [...new Set(rows.map((r) => (r.source_type === 'invoice' ? r.source_id : r.document_id)).filter(isUuid))];
  const numbers = new Map<string, string>();
  if (invoiceIds.length) {
    const { rows: inv } = await sql.query<{ id: string; number: string }>(`select id, number from invoices where id = any($1::uuid[])`, [invoiceIds]);
    for (const i of inv) numbers.set(i.id, i.number);
  }
  const { rows: cl } = await sql.query<{ code: string; name: string }>(`select code, name from clients`);
  const clientNames = new Map(cl.map((c) => [c.code, c.name]));

  let balance = Number(op[0]!.opening);
  const opening = balance;
  const transactions = rows.map((r) => {
    const debit = Number(r.debit_minor);
    const credit = Number(r.credit_minor);
    balance += debit - credit;
    const invoiceId = r.source_type === 'invoice' ? r.source_id : r.document_id;
    return {
      entryId: r.entry_id,
      seq: Number(r.seq),
      date: r.entry_date,
      memo: r.line_memo ?? r.memo,
      entryMemo: r.memo,
      source: r.source_type,
      adjusting: r.is_adjusting,
      ...(r.value_reason ? { valueReason: r.value_reason } : {}),
      invoice: isUuid(invoiceId) && numbers.has(invoiceId) ? { id: invoiceId, number: numbers.get(invoiceId)! } : null,
      client: r.client ? { code: r.client, name: clientNames.get(r.client) ?? r.client } : null,
      division: r.division,
      debit,
      credit,
      balance,
    };
  });
  // When cut short, the closing balance shown is only up to the last row listed: say so.
  return { account: acc[0], from, to, opening, closing: balance, transactions, truncated };
}

// --------------------------------------------------------- profit and loss

/**
 * Rebuild the company's ledger in memory from the database, for reports that need every entry. In KES:
 * the accounts are given no currency, so entries already posted are never asked for foreign amounts.
 */
async function loadLedger(sql: Sql, companyId: string, to: string): Promise<Ledger> {
  const base = await ledgerFor(sql, companyId);
  const ledger = new Ledger({ companyId, accounts: base.chart.map(({ currency: _, ...a }) => ({ ...a, active: true })) });
  const { rows: entries } = await sql.query<{ id: string; entry_date: string; memo: string; source_type: SourceType; source_id: string; document_id: string | null; prepared_by: string; approved_by: string | null; reversal_of: string | null }>(
    `select id, entry_date::text as entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by, reversal_of
       from journal_entries where entry_date <= $1::date order by seq`,
    [to],
  );
  const { rows: lines } = await sql.query<{ entry_id: string; account_code: string; debit_minor: string; credit_minor: string; division: string | null; client: string | null; project: string | null; service: string | null }>(
    `select l.entry_id, l.account_code, l.debit_minor::text as debit_minor, l.credit_minor::text as credit_minor, l.division, l.client, l.project, l.service
       from journal_lines l join journal_entries e on e.id = l.entry_id where e.entry_date <= $1::date order by l.entry_id, l.line_no`,
    [to],
  );
  const byEntry = new Map<string, typeof lines>();
  for (const l of lines) {
    const list = byEntry.get(l.entry_id);
    if (list) list.push(l);
    else byEntry.set(l.entry_id, [l]);
  }
  // The ledger names its own entries: which of them each of ours became, to link a reversal to its original.
  const posted = new Map<string, string>();
  for (const e of entries) {
    const original = e.reversal_of ? posted.get(e.reversal_of) : undefined;
    posted.set(e.id, ledger.post({
      date: e.entry_date,
      memo: e.memo,
      source: { type: e.source_type, id: e.source_id, ...(e.document_id ? { documentId: e.document_id } : {}) },
      preparedBy: e.prepared_by,
      ...(e.approved_by ? { approvedBy: e.approved_by } : {}),
      lines: (byEntry.get(e.id) ?? []).map((l) => ({
        account: l.account_code,
        ...(Number(l.debit_minor) ? { debit: Number(l.debit_minor) } : { credit: Number(l.credit_minor) }),
        dimensions: {
          ...(l.division ? { division: l.division } : {}),
          ...(l.client ? { client: l.client } : {}),
          ...(l.project ? { project: l.project } : {}),
          ...(l.service ? { service: l.service } : {}),
        },
      })),
    }, original ? { reversalOf: original } : {}).id);
  }
  return ledger;
}

/**
 * The cash basis is worked out here, in memory, from every entry up to the last day, while nobody else is
 * served. So it stops at this many, counted before one is loaded. Measured on 25 Dec 2026 on a busy
 * two-processor machine: the page took 0.6 seconds of work on 20,000 entries and 3.2 on 40,000.
 */
export const CASH_BASIS_ENTRIES = 25_000;

/** Refuses the cash basis for books too large for it, before any of them is read. */
export async function assertCashBasisFits(sql: Sql, to: string): Promise<void> {
  const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from (select 1 from journal_entries where entry_date <= $1::date limit $2::int) x`, [to, CASH_BASIS_ENTRIES + 1]);
  if (rows[0]!.n > CASH_BASIS_ENTRIES) {
    throw unprocessable('CASH_BASIS_TOO_LARGE', 'Your books have grown past what Axyon can work out on the cash basis at once. Choose Accrual.');
  }
}

const PL_SECTIONS = [
  { key: 'revenue', label: 'Income', sign: 1 },
  { key: 'costOfServices', label: 'Cost of delivering services', sign: -1 },
  { key: 'operatingExpenses', label: 'Running costs', sign: -1 },
  { key: 'otherIncome', label: 'Other income', sign: 1 },
  { key: 'otherExpenses', label: 'Other costs', sign: -1 },
  { key: 'tax', label: 'Tax', sign: -1 },
] as const;

export async function profitAndLossReport(sql: Sql, deps: Deps, actor: Actor, opts: { from?: string; to?: string; basis?: string; division?: string; compare?: string; compareFrom?: string; compareTo?: string } = {}) {
  assertCan(actor, 'reports', 'view');
  const { from, to } = period(deps, opts.from, opts.to);
  const basis = (opts.basis ?? 'accrual') as Basis;
  if (!['accrual', 'cash'].includes(basis)) throw badRequest('INVALID_BASIS', 'Basis is accrual or cash');
  const division = optionalText(opts.division, 100, 'Division');
  if (opts.compare && !['none', 'previous', 'last_year'].includes(opts.compare)) throw badRequest('INVALID_COMPARE', 'Compare with none, previous or last_year');
  const compare = compareFor(from, to, opts);

  if (basis === 'cash') await assertCashBasisFits(sql, to);
  const ledger = await loadLedger(sql, actor.companyId, to);
  const filter = division ? { division } : undefined;
  const cash = await cashAccounts(sql);
  const now = profitAndLoss(ledger, { from, to, basis, cashAccounts: cash, ...(filter ? { filter } : {}) });
  const before = compare ? profitAndLoss(ledger, { from: compare.from, to: compare.to, basis, cashAccounts: cash, ...(filter ? { filter } : {}) }) : null;
  const names = new Map(ledger.chart.map((a) => [a.code, a.name]));

  const sections = PL_SECTIONS.map((s) => {
    const codes = new Set<string>();
    for (const m of [now.byAccount, before?.byAccount]) for (const [code] of m ?? []) if (plSection(code) === s.key) codes.add(code);
    const accounts = [...codes]
      .sort()
      .map((code) => ({ code, name: names.get(code) ?? code, amount: now.byAccount.get(code) ?? 0, compare: before ? before.byAccount.get(code) ?? 0 : null }))
      .filter((a) => a.amount || a.compare);
    return {
      key: s.key,
      label: s.label,
      accounts,
      total: accounts.reduce((t, a) => t + a.amount, 0),
      compareTotal: before ? accounts.reduce((t, a) => t + (a.compare ?? 0), 0) : null,
    };
  }).filter((s) => s.accounts.length);

  const pick = (p: typeof now) => ({
    revenue: p.revenue,
    grossProfit: p.grossProfit,
    operatingProfit: p.operatingProfit,
    profitBeforeTax: p.profitBeforeTax,
    profitAfterTax: p.profitAfterTax,
  });
  const byDivision = division ? [] : profitabilityBy(ledger, 'division', { from, to, basis, cashAccounts: cash }).filter((d) => d.revenue || d.directCost);
  return { from, to, basis, division, compare, sections, cash: now.apart ? cashSide(ledger, now.apart, before?.apart ?? null, from, to) : null, totals: pick(now), compareTotals: before ? pick(before) : null, byDivision };
}

/** Untraced money over this part of all the money in is worth a warning by the result. */
const UNTRACED_WORTH_SAYING = 0.01;
/** The entries shown behind each untraced figure. The rest are counted, and said to be left out. */
const UNTRACED_SHOWN = 200;

/** What the cash basis knows and keeps out of its result, for the whole company whatever division is chosen. */
function cashSide(ledger: Ledger, now: CashApart, before: CashApart | null, from: string, to: string) {
  const way = (side: 'in' | 'out') => {
    const entries = now.untraced.entries.filter((u) => u.side === side);
    return {
      amount: now.untraced[side], compare: before ? before.untraced[side] : null, count: entries.length,
      entries: entries.slice(0, UNTRACED_SHOWN).map((u) => ({ date: u.entry.date, memo: u.entry.memo, source: u.entry.source.type, amount: u.amount })),
    };
  };
  const [cameIn, wentOut] = [way('in'), way('out')];
  const largest = Math.max(Math.abs(cameIn.amount), Math.abs(wentOut.amount));
  return {
    moneyIn: now.moneyIn,
    untraced: cameIn.count || wentOut.count || cameIn.compare || wentOut.compare ? { in: cameIn, out: wentOut, large: largest > now.moneyIn * UNTRACED_WORTH_SAYING } : null,
    // A company with goods: the result has no cost of goods in it, so it is never called profit.
    goods: hasStock(ledger, to)
      ? { costOfGoodsSold: profitAndLoss(ledger, { from, to }).byAccount.get(ACCOUNTS.costOfGoodsSold) ?? 0, paidForStock: now.stock, comparePaid: before ? before.stock : null }
      : null,
  };
}
type CashApart = Pick<CashPeriod, 'untraced' | 'stock' | 'moneyIn'>;

// --------------------------------------------------------- aged receivables

export async function agedReceivables(sql: Sql, deps: Deps, actor: Actor, opts: { asOf?: string } = {}) {
  assertCan(actor, 'reports', 'view');
  const asOf = opts.asOf ? assertDate(opts.asOf, 'Date') : kenyaDate(deps.now());
  const { rows } = await sql.query<{ id: string; number: string; client: string; client_id: string | null; code: string | null; due_date: string; gross_minor: string; settled: string }>(
    `select i.id, i.number, i.client, i.client_id, i.client_details->>'code' as code, i.due_date::text as due_date, i.gross_minor::text as gross_minor,
            (coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r
                        where r.invoice_id = i.id and r.receipt_date <= $1::date and r.reversed_at is null), 0)
             + coalesce((select sum(c.gross_minor) from credit_notes c where c.invoice_id = i.id and c.issue_date <= $1::date), 0))::text as settled
       from invoices i
      where i.status <> 'void' and i.issue_date <= $1::date`,
    [asOf],
  );
  const BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90plus'] as const;
  type Bucket = (typeof BUCKETS)[number];
  const bucketOf = (dueDate: string): Bucket => {
    const late = daysBetween(dueDate, asOf);
    if (late <= 0) return 'current';
    if (late <= 30) return 'd1_30';
    if (late <= 60) return 'd31_60';
    if (late <= 90) return 'd61_90';
    return 'd90plus';
  };
  const empty = () => Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<Bucket, number>;
  const byClient = new Map<string, { clientId: string | null; code: string | null; name: string; buckets: Record<Bucket, number>; total: number; invoices: { id: string; number: string; dueDate: string; outstanding: number; bucket: Bucket }[] }>();
  const totals = empty();
  for (const r of rows) {
    const outstanding = Number(r.gross_minor) - Number(r.settled);
    if (outstanding <= 0) continue;
    const key = r.client_id ?? `name:${r.client}`;
    const entry = byClient.get(key) ?? { clientId: r.client_id, code: r.code, name: r.client, buckets: empty(), total: 0, invoices: [] };
    const b = bucketOf(r.due_date);
    entry.buckets[b] += outstanding;
    entry.total += outstanding;
    entry.invoices.push({ id: r.id, number: r.number, dueDate: r.due_date, outstanding, bucket: b });
    totals[b] += outstanding;
    byClient.set(key, entry);
  }
  const clients = [...byClient.values()].sort((a, b) => b.total - a.total);
  return { asOf, clients, totals, total: Object.values(totals).reduce((t, v) => t + v, 0) };
}

// ------------------------------------------------------------ manual journals

export interface JournalInput {
  date: string;
  memo: string;
  lines: { account: string; debit?: number; credit?: number; division?: string; memo?: string; foreign?: { currency?: unknown; amount?: unknown } | null }[];
  /** Why its dollars are not at the day's rate. The owner's alone, for dollars already held (services/fx.ts). */
  valueReason?: unknown;
}

/**
 * Accounts that hold money or mirror documents. A manual journal touching them can hide a cash
 * shortfall or write off what a client owes, so it needs a second person unless the owner posts it.
 */
/**
 * Accounts a manual journal also can't touch without a second person, though they are not control
 * accounts for any other kind of entry (stock and payroll post to them every day): what payroll
 * owes (2120 to 2150), stock (1200) and goods received not invoiced (2005). Ian, 24 Dec 2026,
 * AP-025 item 6. The same list as journal_second_person_accounts() in the database (0056); a test
 * compares them.
 */
export const SECOND_PERSON_ACCOUNTS = new Set(['1200', '2005', '2120', '2125', '2127', '2130', '2135', '2140', '2145', '2150']);

/**
 * The standard control accounts. A company's own are these and the ledger account of every money
 * account it has added since (a second bank account, another till): controlAccounts, below.
 */
export const CONTROL_ACCOUNTS = new Set(['1010', '1015', '1020', '1025', '1030', '1035', '1100', '1140', '1145', '1150', '1160', '2000', '2025', '2030', '2100', '2105', '2110', '2115']);
/** Axyon's starting journal limit (KES 250,000); each company's own is in services/limits.ts. */
export const JOURNAL_APPROVAL_LIMIT = DEFAULT_LIMITS.journal;

function cleanJournal(input: JournalInput, today: string) {
  const date = assertDate(input?.date, 'Date');
  if (date > today) throw badRequest('INVALID_DATE', 'A journal cannot be dated in the future');
  const memo = optionalText(input.memo, 300, 'Description');
  if (!memo) throw badRequest('INVALID_MEMO', 'Describe the journal');
  if (!Array.isArray(input.lines) || input.lines.length < 2 || input.lines.length > 100) throw badRequest('INVALID_LINES', 'A journal needs between 2 and 100 lines');
  const lines = input.lines.map((l, i) => {
    if (!l || typeof l !== 'object') throw badRequest('INVALID_LINES', `Line ${i + 1} is not valid`);
    const debit = l.debit ? assertAmount(l.debit, `Line ${i + 1} debit`) : 0;
    const credit = l.credit ? assertAmount(l.credit, `Line ${i + 1} credit`) : 0;
    if ((debit > 0) === (credit > 0)) throw badRequest('INVALID_LINES', `Line ${i + 1} needs a debit or a credit, not both`);
    const division = optionalText(l.division, 100, 'Division');
    // A foreign account's line also says how many dollars, in cents. Which lines may: assertJournalForeign.
    if (l.foreign !== undefined && l.foreign !== null && (typeof l.foreign !== 'object' || l.foreign.currency !== 'USD')) throw badRequest('INVALID_LINES', `Line ${i + 1}: a foreign amount is in USD`);
    const fx = l.foreign ? { currency: 'USD' as const, amount: assertAmount(l.foreign.amount, `Line ${i + 1} dollars`) } : undefined;
    return { account: String(l.account), debit: debit || undefined, credit: credit || undefined, dimensions: division ? { division } : {}, ...(l.memo ? { memo: String(l.memo).slice(0, 200) } : {}), ...(fx ? { fx } : {}) };
  });
  const total = lines.reduce((t, l) => t + (l.debit ?? 0), 0);
  return { date, memo, lines, total };
}

async function postChecked(sql: Sql, deps: Deps, actor: Actor, j: ReturnType<typeof cleanJournal>, preparedBy: string, approvedBy?: string, fxValueReason?: string) {
  const ledger = await ledgerFor(sql, actor.companyId);
  // Every manual journal counts as an adjustment, so none can be kept out of the adjusted trial balance.
  return postEntry(
    sql, deps, ledger, actor,
    { date: j.date, memo: j.memo, lines: j.lines, source: { type: 'journal', id: deps.newId() }, preparedBy, ...(approvedBy ? { approvedBy } : {}) },
    { adjusting: true, ...(fxValueReason ? { fxValueReason } : {}) },
  );
}

/**
 * Post a manual journal. The owner's post straight away. Anyone else's go straight through only when
 * small and away from control accounts; otherwise they wait for a second person to approve them.
 */
export async function postJournal(sql: Sql, deps: Deps, actor: Actor, input: JournalInput) {
  assertCan(actor, 'journals', 'create');
  const j = cleanJournal(input, kenyaDate(deps.now()));
  await lockCompany(sql, actor.companyId);
  // Check the journal against the ledger now, so a bad one is refused before anyone is asked to approve it.
  const own = await assertJournalForeign(sql, j.date, j.lines, actor.isOwner, input.valueReason);
  const ledger = await ledgerFor(sql, actor.companyId);
  try {
    ledger.check({ date: j.date, memo: j.memo, lines: j.lines, preparedBy: actor.userId });
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
  const control = await controlAccounts(sql);
  const touchesControl = j.lines.some((l) => control.has(l.account));
  const limit = await approvalLimit(sql, 'journal');
  const reason = !actor.isOwner && touchesControl ? 'control_account' : !actor.isOwner && j.total >= limit ? 'over_limit' : null;
  if (reason) {
    // Posting asks this itself; one that waits would only be refused later.
    await assertAccountsInUse(sql, j.lines.map((l) => l.account));
    const id = deps.newId();
    await sql.query(
      `insert into journal_requests (id, company_id, entry_date, memo, lines, total_minor, reason, prepared_by)
       values ($1::uuid, $2::uuid, $3::date, $4, $5::jsonb, $6::bigint, $7, $8::uuid)`,
      [id, actor.companyId, j.date, j.memo, JSON.stringify(j.lines), j.total, reason, actor.userId],
    );
    await audit(sql, actor, 'journal.submitted', 'journal_request', id, { date: j.date, memo: j.memo, total: j.total, reason });
    return { status: 'pending' as const, requestId: id, reason };
  }
  const entryId = await postChecked(sql, deps, actor, j, actor.userId, undefined, own?.reason);
  await audit(sql, actor, 'journal.posted', 'journal_entry', entryId, { date: j.date, memo: j.memo, total: j.total, ...(own ? { ownValue: own } : {}) });
  return { status: 'posted' as const, id: entryId };
}

export async function listJournalRequests(sql: Sql, actor: Actor) {
  assertCan(actor, 'journals', 'view');
  const { rows } = await sql.query<{ id: string; entry_date: string; memo: string; lines: unknown; total_minor: string; reason: string; status: string; prepared_by: string; preparer: string; prepared_at: string; decider: string | null; decided_at: string | null; decision_note: string | null; rate_sole_signer: boolean }>(
    `select r.id, r.entry_date::text as entry_date, r.memo, r.rate_sole_signer, r.lines, r.total_minor::text as total_minor, r.reason, r.status, r.prepared_by,
            p.display_name as preparer, r.prepared_at::text as prepared_at, d.display_name as decider, r.decided_at::text as decided_at, r.decision_note
       from journal_requests r join users p on p.id = r.prepared_by left join users d on d.id = r.decided_by
      order by (r.status = 'pending') desc, r.prepared_at desc limit 100`,
  );
  const { rows: acc } = await sql.query<{ code: string; name: string }>(`select code, name from accounts`);
  const names = new Map(acc.map((a) => [a.code, a.name]));
  // For one waiting with dollars in it: the day's rate, to read beside the rate its lines imply.
  const rates = new Map<string, Awaited<ReturnType<typeof rateFor>>>();
  const approval = new Map<string, Awaited<ReturnType<typeof rateApproval>>>();
  if (actor.can('journals', 'approve')) {
    for (const r of rows) if (r.status === 'pending' && r.prepared_by !== actor.userId && (r.lines as { fx?: unknown }[]).some((l) => l.fx)) approval.set(r.id, await rateApproval(sql, actor, r.entry_date, r.prepared_by));
  }
  for (const r of rows) if (r.status === 'pending' && !rates.has(r.entry_date) && (r.lines as { fx?: unknown }[]).some((l) => l.fx)) rates.set(r.entry_date, await rateFor(sql, r.entry_date));
  return rows.map((r) => ({
    id: r.id, date: r.entry_date, memo: r.memo,
    lines: (r.lines as { account: string; fx?: { currency: string; amount: number } }[]).map(({ fx, ...l }) => ({ ...l, name: names.get(l.account) ?? l.account, ...(fx ? { foreign: fx } : {}) })),
    ...(rates.has(r.entry_date) && (r.lines as { fx?: unknown }[]).some((l) => l.fx) ? { dayRate: rates.get(r.entry_date) ?? null } : {}),
    total: Number(r.total_minor), reason: r.reason, status: r.status,
    preparedBy: r.preparer, preparedAt: r.prepared_at, decidedBy: r.decider, decidedAt: r.decided_at, note: r.decision_note,
    canDecide: r.status === 'pending' && actor.can('journals', 'approve') && r.prepared_by !== actor.userId,
    // In dollars, for someone who entered the rate it uses: 'no' (someone else approves it), or 'note' (the owner, with nobody else to).
    ...(approval.has(r.id) && approval.get(r.id) !== 'yes' ? { rateApproval: approval.get(r.id) } : {}),
    ...(r.rate_sole_signer ? { oneSigner: true } : {}),
  }));
}

/** Approve or reject a waiting journal. Never by the person who prepared it. */
export async function decideJournal(sql: Sql, deps: Deps, actor: Actor, id: string, input: { approve?: boolean; note?: string | null }) {
  assertCan(actor, 'journals', 'approve');
  if (!isUuid(id)) throw notFound('Journal');
  if (typeof input?.approve !== 'boolean') throw badRequest('INVALID_DECISION', 'Approve or reject');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ entry_date: string; memo: string; lines: JournalInput['lines']; total_minor: string; status: string; prepared_by: string }>(
    `select entry_date::text as entry_date, memo, lines, total_minor::text as total_minor, status, prepared_by from journal_requests where id = $1::uuid`,
    [id],
  );
  const r = rows[0];
  if (!r) throw notFound('Journal');
  if (r.status !== 'pending') throw conflict('ALREADY_DECIDED', 'This journal has already been decided');
  if (r.prepared_by === actor.userId) throw forbidden('Someone other than the person who prepared a journal must approve it.');
  const note = optionalText(input.note, 300, 'Note');
  let entryId: string | null = null;
  if (input.approve) {
    const j = cleanJournal({ date: r.entry_date, memo: r.memo, lines: (r.lines as { account: string; debit?: number; credit?: number; dimensions?: { division?: string }; memo?: string; fx?: { currency: string; amount: number } }[]).map((l) => ({ account: l.account, debit: l.debit, credit: l.credit, division: l.dimensions?.division, memo: l.memo, foreign: l.fx })) }, kenyaDate(deps.now()));
    await assertJournalForeign(sql, j.date, j.lines, false);
    if (j.lines.some((l) => l.fx)) {
      const may = await rateApproval(sql, actor, j.date, r.prepared_by);
      if (may === 'no') throw forbidden('You entered the exchange rate this journal uses, so someone else who may approve journals approves it.');
      if (may === 'note' && (note ?? '').length < 3) throw badRequest('NOTE_REQUIRED', 'You entered the exchange rate this journal uses, and nobody else can approve it. Say why it is right: it is kept as approved by one signer.');
    }
    entryId = await postChecked(sql, deps, actor, j, r.prepared_by, actor.userId);
  }
  await sql.query(
    `update journal_requests set status = $2, decided_by = $3::uuid, decided_at = now(), decision_note = $4, entry_id = $5::uuid where id = $1::uuid`,
    [id, input.approve ? 'approved' : 'rejected', actor.userId, note, entryId],
  );
  await audit(sql, actor, input.approve ? 'journal.approved' : 'journal.rejected', 'journal_request', id, { entryId, note });
  return { status: input.approve ? 'approved' : 'rejected', entryId };
}

// ----------------------------------------------------- review and period lock

export async function reviewAccount(sql: Sql, actor: Actor, input: { periodEnd?: string; code?: string; reviewed?: boolean; note?: string | null }) {
  assertCan(actor, 'reports', 'edit');
  const periodEnd = assertDate(input?.periodEnd, 'Period end');
  const code = String(input.code ?? '');
  const { rows } = await sql.query(`select 1 from accounts where code = $1`, [code]);
  if (!rows[0]) throw notFound('Account');
  const { rows: lock } = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  if (lock[0] && periodEnd <= lock[0].locked_through) {
    throw unprocessable('PERIOD_LOCKED', `The books are locked through ${lock[0].locked_through}, so reviews for that period are final.`);
  }
  if (input.reviewed === false) {
    await sql.query(`delete from account_reviews where period_end = $1::date and account_code = $2`, [periodEnd, code]);
  } else {
    const note = optionalText(input.note, 500, 'Note');
    // Remember what was seen, so any later posting shows the review as stale.
    const { rows: seen } = await sql.query<{ closing: string; last_seq: string }>(
      `select coalesce(sum(l.debit_minor - l.credit_minor), 0)::text as closing, coalesce(max(e.seq), 0)::text as last_seq
         from journal_lines l join journal_entries e on e.id = l.entry_id where l.account_code = $1 and e.entry_date <= $2::date`,
      [code, periodEnd],
    );
    await sql.query(
      `insert into account_reviews (company_id, period_end, account_code, reviewed_by, note, closing_minor, last_seq)
       values ($1::uuid, $2::date, $3, $4::uuid, $5, $6::bigint, $7::bigint)
       on conflict (company_id, period_end, account_code) do update
         set reviewed_by = excluded.reviewed_by, reviewed_at = now(), note = excluded.note, closing_minor = excluded.closing_minor, last_seq = excluded.last_seq`,
      [actor.companyId, periodEnd, code, actor.userId, note, seen[0]!.closing, seen[0]!.last_seq],
    );
  }
  await audit(sql, actor, input.reviewed === false ? 'report.review_cleared' : 'report.account_reviewed', 'account', code, { periodEnd });
  return { ok: true };
}

/**
 * Close the books up to a date: nothing can be posted on or before it afterwards. Locks move
 * forward only, and only to the end of a past month, unless the owner decides otherwise.
 */
export async function lockPeriod(sql: Sql, deps: Deps, actor: Actor, input: { through?: string }) {
  assertCan(actor, 'reports', 'approve');
  const through = assertDate(input?.through, 'Lock date');
  const today = kenyaDate(deps.now());
  if (through > today) throw badRequest('INVALID_LOCK', 'You can only lock dates that have passed');
  if (through >= monthStart(today) && !actor.isOwner) {
    throw badRequest('INVALID_LOCK', 'Only the owner can lock the current month. Lock up to the end of last month instead.');
  }
  // Take the posting lock, so nothing can slip into the period while it is being closed.
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  if (rows[0] && through <= rows[0].locked_through) {
    throw unprocessable('PERIOD_LOCKED', `The books are already locked through ${rows[0].locked_through}. Locks only move forward.`);
  }
  await sql.query(
    `insert into period_locks (company_id, locked_through, locked_by) values ($1::uuid, $2::date, $3::uuid)
     on conflict (company_id) do update set locked_through = excluded.locked_through, locked_by = excluded.locked_by, locked_at = now()`,
    [actor.companyId, through, actor.userId],
  );
  await audit(sql, actor, 'books.locked', 'company', actor.companyId, { through, previous: rows[0]?.locked_through ?? null });
  return { lockedThrough: through };
}

/** Reopen locked books, owner only, with a reason that goes in the audit log. */
export async function unlockPeriod(sql: Sql, actor: Actor, input: { through?: string | null; reason?: string }) {
  if (!actor.isOwner) throw forbidden('Only the company owner can reopen locked books.');
  const reason = optionalText(input?.reason, 300, 'Reason');
  if (!reason) throw badRequest('REASON_REQUIRED', 'Say why the books are being reopened');
  // A lock is moved back, never removed: the database gives the app no right to delete it (0001), so a
  // request with no date is answered here, plainly, instead of failing there as "your role does not allow this".
  if (!input.through) {
    throw badRequest('DATE_REQUIRED', 'Choose the date to reopen the books back to. A lock is moved back, never removed: to reopen everything, choose a date before your first entry.');
  }
  const through = assertDate(input.through, 'Lock date');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  if (!rows[0]) throw badRequest('NOT_LOCKED', 'The books are not locked');
  if (through >= rows[0].locked_through) throw badRequest('INVALID_LOCK', 'To lock further, use Lock instead');
  await sql.query(`update period_locks set locked_through = $1::date, locked_by = $2::uuid, locked_at = now()`, [through, actor.userId]);
  await audit(sql, actor, 'books.reopened', 'company', actor.companyId, { from: rows[0].locked_through, to: through, reason });
  return { lockedThrough: through };
}

// ------------------------------------------------------------ balance sheet

/** What the company owns and owes on a date. Profit not yet closed into retained earnings shows as its own line. */
export async function balanceSheet(sql: Sql, deps: Deps, actor: Actor, opts: { asOf?: string } = {}) {
  assertCan(actor, 'reports', 'view');
  const asOf = opts.asOf ? assertDate(opts.asOf, 'Date') : kenyaDate(deps.now());
  const { rows } = await sql.query<{ code: string; name: string; type: Account['type']; statement_line: string; balance: string }>(
    `select a.code, a.name, a.type, a.statement_line,
            coalesce(sum(l.debit_minor - l.credit_minor) filter (where e.entry_date <= $1::date), 0)::text as balance
       from accounts a left join journal_lines l on l.account_code = a.code left join journal_entries e on e.id = l.entry_id
      group by a.code, a.name, a.type, a.statement_line order by a.code`,
    [asOf],
  );
  const held = await foreignHeld(sql, asOf);
  const group = (type: Account['type'], sign: 1 | -1) => {
    const lines = new Map<string, { line: string; total: number; accounts: { code: string; name: string; amount: number; foreign?: { currency: string; amount: number } }[] }>();
    for (const r of rows.filter((x) => x.type === type)) {
      const amount = sign * Number(r.balance);
      const foreign = held.get(r.code);
      if (!amount && !foreign?.amount) continue;
      const g = lines.get(r.statement_line) ?? { line: r.statement_line, total: 0, accounts: [] };
      g.total += amount;
      g.accounts.push({ code: r.code, name: r.name, amount, ...(foreign ? { foreign } : {}) });
      lines.set(r.statement_line, g);
    }
    return [...lines.values()];
  };
  const assets = group('asset', 1);
  const liabilities = group('liability', -1);
  const equity = group('equity', -1);
  const profit = -rows.filter((r) => r.type === 'revenue' || r.type === 'expense').reduce((t, r) => t + Number(r.balance), 0);
  if (profit) equity.push({ line: 'Profit not yet closed to retained earnings', total: profit, accounts: [] });
  const sum = (g: { total: number }[]) => g.reduce((t, x) => t + x.total, 0);
  const totals = { assets: sum(assets), liabilities: sum(liabilities), equity: sum(equity) };
  return { asOf, assets, liabilities, equity, totals, balanced: totals.assets === totals.liabilities + totals.equity };
}

// ------------------------------------------------------------- VAT summary

/** "2026-11" → "2026-12". */
const nextMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};
/** A month's VAT return and payment are due on the 20th of the month after. */
const vatDueDate = (month: string) => `${nextMonth(month)}-20`;

/** VAT month by month: sales by rate, output VAT, VAT clients withheld, and an estimate of what to pay KRA. */
export async function vatSummary(sql: Sql, deps: Deps, actor: Actor, opts: { from?: string; to?: string } = {}) {
  assertCan(actor, 'reports', 'view');
  const { from, to } = period(deps, opts.from, opts.to);
  const { rows: docs } = await sql.query<{ kind: string; issue_date: string; lines: { net: number; vat: string }[] }>(
    // Invoices brought in from earlier records were sales of the old books, reported there: not this return.
    `select 'invoice' as kind, issue_date::text as issue_date, lines from invoices where status <> 'void' and import_batch_id is null and issue_date between $1::date and $2::date
     union all
     select 'credit' as kind, issue_date::text as issue_date, lines from credit_notes where issue_date between $1::date and $2::date`,
    [from, to],
  );
  const { rows: ledgerRows } = await sql.query<{ month: string; account_code: string; amount: string }>(
    // Balances brought forward from earlier records (and their reversal) are not VAT of the month they are dated in.
    `select to_char(e.entry_date, 'YYYY-MM') as month, l.account_code, sum(l.credit_minor - l.debit_minor)::text as amount
       from journal_lines l join journal_entries e on e.id = l.entry_id
      where l.account_code in ('2100', '1150', '1160') and e.entry_date between $1::date and $2::date and ${NOT_BROUGHT_FORWARD}
      group by 1, 2`,
    [from, to],
  );
  type Month = { month: string; standard: number; reduced: number; zero: number; exempt: number; outputVat: number; inputVat: number; withheld: number; payable: number; dueDate: string };
  const months = new Map<string, Month>();
  const m = (key: string): Month => {
    let x = months.get(key);
    if (!x) {
      x = { month: key, standard: 0, reduced: 0, zero: 0, exempt: 0, outputVat: 0, inputVat: 0, withheld: 0, payable: 0, dueDate: vatDueDate(key) };
      months.set(key, x);
    }
    return x;
  };
  for (const d of docs) {
    const row = m(d.issue_date.slice(0, 7));
    for (const l of d.lines) {
      const k = (['standard', 'reduced', 'zero', 'exempt'].includes(l.vat) ? l.vat : 'standard') as 'standard';
      row[k] += d.kind === 'credit' ? -l.net : l.net;
    }
  }
  for (const r of ledgerRows) {
    const row = m(r.month);
    const v = Number(r.amount);
    if (r.account_code === '2100') row.outputVat += v;
    if (r.account_code === '1160') row.inputVat += -v;
    if (r.account_code === '1150') row.withheld += -v;
  }
  const list = [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
  for (const x of list) x.payable = x.outputVat - x.inputVat - x.withheld;
  return { from, to, months: list, totals: list.reduce((t, x) => ({ outputVat: t.outputVat + x.outputVat, inputVat: t.inputVat + x.inputVat, withheld: t.withheld + x.withheld, payable: t.payable + x.payable }), { outputVat: 0, inputVat: 0, withheld: 0, payable: 0 }) };
}

// ------------------------------------------------- withholding certificates

/** Every payment where the client withheld income tax, and whether their certificate is in. */
export async function whtCertificates(sql: Sql, actor: Actor) {
  assertCan(actor, 'reports', 'view');
  const { rows } = await sql.query<{ receipt_id: string; receipt_date: string; wht: string; invoice_id: string; number: string; client: string; code: string | null; certificate_number: string | null; certificate_date: string | null }>(
    `select r.id as receipt_id, r.receipt_date::text as receipt_date, r.withheld_income_tax_minor::text as wht, i.id as invoice_id, i.number, i.client,
            i.client_details->>'code' as code, w.certificate_number, w.certificate_date::text as certificate_date
       from receipts r join invoices i on i.id = r.invoice_id
       left join wht_certificates w on w.receipt_id = r.id
      where r.withheld_income_tax_minor > 0 and r.reversed_at is null
      order by (w.receipt_id is null) desc, r.receipt_date desc`,
  );
  const items = rows.map((r) => ({
    receiptId: r.receipt_id, date: r.receipt_date, amount: Number(r.wht), invoice: { id: r.invoice_id, number: r.number }, client: r.client, clientCode: r.code,
    certificate: r.certificate_number ? { number: r.certificate_number, date: r.certificate_date } : null,
  }));
  const pending = items.filter((i) => !i.certificate);
  return { items, pendingTotal: pending.reduce((t, i) => t + i.amount, 0), pendingCount: pending.length, canRecord: actor.can('payments', 'create') };
}

/** The client's certificate arrived: move the tax credit from pending to received, so it can be claimed. */
export async function recordCertificate(sql: Sql, deps: Deps, actor: Actor, receiptId: string, input: { number?: string; date?: string }) {
  assertCan(actor, 'payments', 'create');
  if (!isUuid(receiptId)) throw notFound('Payment');
  const number = optionalText(input?.number, 60, 'Certificate number');
  if (!number || number.length < 3) throw badRequest('INVALID_CERTIFICATE', 'Enter the certificate number from iTax');
  const date = assertDate(input.date, 'Certificate date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'The certificate date cannot be in the future');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ wht: string; client: string; receipt_date: string; has: boolean }>(
    `select r.withheld_income_tax_minor::text as wht, coalesce(i.client_details->>'code', i.client) as client, r.receipt_date::text as receipt_date,
            exists (select 1 from wht_certificates w where w.receipt_id = r.id) as has
       from receipts r join invoices i on i.id = r.invoice_id where r.id = $1::uuid and r.reversed_at is null`,
    [receiptId],
  );
  const r = rows[0];
  if (!r || Number(r.wht) <= 0) throw notFound('Payment');
  if (r.has) throw conflict('ALREADY_RECORDED', 'The certificate for this payment is already recorded');
  if (date < r.receipt_date) throw badRequest('INVALID_DATE', 'The certificate cannot be dated before the payment');
  const ledger = await ledgerFor(sql, actor.companyId);
  const entryId = await postEntry(sql, deps, ledger, actor, { ...whtCertificateEntry({ id: deps.newId(), date, amount: Number(r.wht), client: r.client, preparedBy: actor.userId }), approvedBy: undefined } as never);
  try {
    await sql.query(
      `insert into wht_certificates (company_id, receipt_id, certificate_number, certificate_date, amount_minor, journal_entry_id, recorded_by)
       values ($1::uuid, $2::uuid, $3, $4::date, $5::bigint, $6::uuid, $7::uuid)`,
      [actor.companyId, receiptId, number.toUpperCase(), date, r.wht, entryId, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_CERTIFICATE', `Certificate ${number} is already recorded`);
    throw err;
  }
  await audit(sql, actor, 'wht.certificate_recorded', 'receipt', receiptId, { number, amount: Number(r.wht) });
  return { ok: true };
}

/**
 * Every account a manual journal may not touch without a second person: the standard ones, and
 * any bank or mobile money account the company added later (Ian, 17 Dec 2026, AP-014: the journal
 * limit is fine "if it doesn't touch bank"). The database holds the same rule (0029a).
 */
export async function controlAccounts(sql: Sql): Promise<Set<string>> {
  const { rows } = await sql.query<{ code: string }>(
    // An inventory account the company keeps beside 1200 counts like 1200 (0058, journal_second_person_touched).
    `select ledger_account as code from money_accounts union select code from accounts where type = 'asset' and statement_line = 'Inventories'`);
  return new Set([...CONTROL_ACCOUNTS, ...SECOND_PERSON_ACCOUNTS, ...rows.map((r) => r.code)]);
}

// ------------------------------------------------------------- chart of accounts

/** Every active account, for choosing one in a journal. */
export async function listAccounts(sql: Sql, actor: Actor) {
  if (!actor.can('journals', 'view') && !actor.can('reports', 'view') && !actor.can('bills', 'view')) assertCan(actor, 'journals', 'view');
  const { rows } = await sql.query<{ code: string; name: string; type: string; contra: boolean; currency: string | null }>(
    `select a.code, a.name, a.type, a.is_contra as contra, m.currency from accounts a
       left join money_accounts m on m.company_id = a.company_id and m.ledger_account = a.code and m.currency <> 'KES' where a.is_active order by a.code`);
  const control = await controlAccounts(sql);
  // The currency only where it is a foreign one: a company without USD sees no such field.
  return rows.map(({ currency, ...r }) => ({ ...r, control: control.has(r.code), ...(currency ? { currency } : {}) }));
}

// ------------------------------------------------------------------ cash flow

/**
 * Money in and out of the cash accounts (bank, M-Pesa, Paystack clearing, petty cash), month by
 * month, by what caused it. Moves between the company's own cash accounts (a Paystack payout to
 * the bank) net to the fee alone.
 */
export async function cashFlow(sql: Sql, deps: Deps, actor: Actor, opts: { from?: string; to?: string }) {
  assertCan(actor, 'reports', 'view');
  const today = kenyaDate(deps.now());
  const to = opts.to ? assertDate(opts.to, 'To') : today;
  // By default, this month and the five before it.
  const start = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 6, 1)).toISOString().slice(0, 10);
  const from = opts.from ? assertDate(opts.from, 'From') : start;
  if (from > to) throw badRequest('INVALID_RANGE', 'The start is after the end');
  const CASH = `a.statement_line = 'Cash and cash equivalents'`;
  const { rows: open } = await sql.query<{ v: string }>(
    `select coalesce(sum(l.debit_minor - l.credit_minor), 0)::text as v from journal_lines l join journal_entries e on e.id = l.entry_id
       join accounts a on a.code = l.account_code and a.company_id = l.company_id where ${CASH} and e.entry_date < $1::date`,
    [from],
  );
  const { rows } = await sql.query<{ month: string; source: string; v_in: string; v_out: string }>(
    `select to_char(e.entry_date, 'YYYY-MM') as month,
            -- A reversal counts under what it reverses: a payment from a client taken back is still "clients".
            -- Money kept as a client's credit came from a client.
            -- Money that came from another of the company's own accounts is a transfer.
            case when coalesce((select o.source_type from journal_entries o where o.id = e.reversal_of), e.source_type) = 'other_receipt'
                 then case when exists (select 1 from journal_lines x where x.entry_id = e.id and x.account_code = '2025') then 'receipt'
                           when (select count(*) from journal_lines x join accounts b on b.code = x.account_code and b.company_id = x.company_id where x.entry_id = e.id and b.statement_line = 'Cash and cash equivalents') = 2 then 'transfer'
                           else 'other_receipt' end
                 else coalesce((select o.source_type from journal_entries o where o.id = e.reversal_of), e.source_type) end as source,
            coalesce(sum(greatest(l.debit_minor - l.credit_minor, 0)), 0)::text as v_in,
            coalesce(sum(greatest(l.credit_minor - l.debit_minor, 0)), 0)::text as v_out
       from journal_lines l join journal_entries e on e.id = l.entry_id join accounts a on a.code = l.account_code and a.company_id = l.company_id
      where ${CASH} and e.entry_date between $1::date and $2::date
      group by 1, 2 order by 1`,
    [from, to],
  );
  const { rows: accounts } = await sql.query<{ code: string; name: string; v: string }>(
    `select a.code, a.name, coalesce(sum(l.debit_minor - l.credit_minor), 0)::text as v
       from accounts a left join journal_lines l on l.account_code = a.code and l.company_id = a.company_id
            and exists (select 1 from journal_entries e where e.id = l.entry_id and e.entry_date <= $1::date)
      where ${CASH} group by a.code, a.name order by a.code`,
    [to],
  );
  const held = await foreignHeld(sql, to);
  // Gate 2's sources (0027): a refund goes back to a client; other money in and bank charges are "other";
  // credit used on an invoice moves no cash, so it never reaches here.
  const LABEL: Record<string, string> = { receipt: 'clients', refund: 'clients', bill_payment: 'suppliers', settlement: 'transfers', transfer: 'transfers', payroll: 'payroll', other_receipt: 'other', bank_charge: 'other' };
  const months = new Map<string, { month: string; clients: number; suppliers: number; payroll: number; transfers: number; other: number; in: number; out: number }>();
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); ) {
    months.set(m, { month: m, clients: 0, suppliers: 0, payroll: 0, transfers: 0, other: 0, in: 0, out: 0 });
    const [y, mo] = m.split('-').map(Number) as [number, number];
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  }
  for (const r of rows) {
    const mm = months.get(r.month);
    if (!mm) continue;
    const net = Number(r.v_in) - Number(r.v_out);
    const key = (LABEL[r.source] ?? 'other') as 'clients' | 'suppliers' | 'payroll' | 'transfers' | 'other';
    mm[key] += net;
    if (key !== 'transfers') {
      mm.in += Number(r.v_in);
      mm.out += Number(r.v_out);
    } else if (net < 0) mm.out += -net;
  }
  let balance = Number(open[0]!.v);
  const list = [...months.values()].map((m) => {
    const opening = balance;
    const net = m.clients + m.suppliers + m.payroll + m.transfers + m.other;
    balance += net;
    return { ...m, opening, net, closing: balance };
  });
  return {
    from,
    to,
    opening: Number(open[0]!.v),
    closing: balance,
    months: list,
    totals: list.reduce((t, m) => ({ clients: t.clients + m.clients, suppliers: t.suppliers + m.suppliers, payroll: t.payroll + m.payroll, transfers: t.transfers + m.transfers, other: t.other + m.other }), { clients: 0, suppliers: 0, payroll: 0, transfers: 0, other: 0 }),
    accounts: accounts.map((a) => ({ code: a.code, name: a.name, balance: Number(a.v), ...(held.has(a.code) ? { foreign: held.get(a.code)! } : {}) })),
  };
}

// --------------------------------------------------------- report glimpses

/**
 * One live figure per report, for the Reports page. Each is taken from the report it stands for,
 * run as that report opens by default, so the two always agree. A figure is left out when the
 * person could not open its report.
 */
export interface ReportGlimpse {
  asOf: string;
  /** Profit and loss: profit after tax this month so far, accrual basis. Negative is a loss. */
  profit?: { from: string; to: string; amount: number };
  /** Cash flow: bank, M-Pesa, Paystack clearing and petty cash together, today. */
  cash?: { amount: number };
  /** Money owed by age: what clients owe past the due date, and on how many invoices. */
  overdue?: { amount: number; invoices: number };
  /**
   * VAT summary: the next return, the month it covers and the estimate to pay. Negative is a credit.
   * `soFar` while that month has not ended: the figure is still adding up.
   */
  vat?: { month: string; dueDate: string; payable: number; soFar: boolean };
  /** Withholding certificates still to collect, and the tax they release. */
  withholding?: { count: number; amount: number };
  /** Balance sheet: assets less liabilities, today. */
  netAssets?: { amount: number };
  /** Trial balance: whether debits equal credits. Difference is debits less credits. */
  trialBalance?: { balanced: boolean; difference: number };
  /** Journals: manual journals waiting for a second person. */
  journals?: { waiting: number };
}

export async function reportGlimpse(sql: Sql, deps: Deps, actor: Actor): Promise<ReportGlimpse> {
  const asOf = kenyaDate(deps.now());
  const out: ReportGlimpse = { asOf };

  if (actor.can('reports', 'view')) {
    const pl = await profitAndLossReport(sql, deps, actor);
    out.profit = { from: pl.from, to: pl.to, amount: pl.totals.profitAfterTax };

    out.cash = { amount: (await cashFlow(sql, deps, actor, {})).closing };

    const aged = await agedReceivables(sql, deps, actor);
    out.overdue = {
      amount: aged.total - aged.totals.current,
      invoices: aged.clients.reduce((n, c) => n + c.invoices.filter((i) => i.bucket !== 'current').length, 0),
    };

    // The return due next: last month's until its 20th has passed, then this month's (still adding up).
    const thisMonth = asOf.slice(0, 7);
    const lastMonth = addDays(`${thisMonth}-01`, -1).slice(0, 7);
    const month = vatDueDate(lastMonth) >= asOf ? lastMonth : thisMonth;
    const monthEnd = addDays(`${nextMonth(month)}-01`, -1);
    const vat = await vatSummary(sql, deps, actor, { from: `${month}-01`, to: monthEnd < asOf ? monthEnd : asOf });
    const row = vat.months.find((m) => m.month === month);
    const { rows: company } = await sql.query<{ vat_registered: boolean }>(`select vat_registered from companies`);
    // As on Home: shown for a company that files VAT, or one that has charged or paid some.
    if (company[0]?.vat_registered || row?.outputVat || row?.inputVat || row?.withheld) {
      out.vat = { month, dueDate: vatDueDate(month), payable: row?.payable ?? 0, soFar: monthEnd >= asOf };
    }

    const wht = await whtCertificates(sql, actor);
    out.withholding = { count: wht.pendingCount, amount: wht.pendingTotal };

    const bs = await balanceSheet(sql, deps, actor);
    out.netAssets = { amount: bs.totals.assets - bs.totals.liabilities };

    const tb = await trialBalance(sql, deps, actor);
    out.trialBalance = { balanced: tb.balanced, difference: tb.totals.closingDebit - tb.totals.closingCredit };
  }

  if (actor.can('journals', 'view')) {
    const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from journal_requests where status = 'pending'`);
    out.journals = { waiting: rows[0]!.n };
  }
  return out;
}
