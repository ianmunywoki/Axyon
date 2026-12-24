import type { Ledger } from './ledger.js';
import { ACCOUNTS } from './chart/kenya-services.js';
import type { Minor } from './money.js';
import type { Account, DimensionKey, PostedEntry, PostedLine } from './types.js';

export type Basis = 'accrual' | 'cash';

export interface TrialBalanceRow {
  code: string;
  name: string;
  debit: Minor;
  credit: Minor;
}

export function trialBalance(ledger: Ledger, asOf: string): { rows: TrialBalanceRow[]; totalDebit: Minor; totalCredit: Minor } {
  const rows: TrialBalanceRow[] = [];
  for (const account of ledger.chart) {
    const balance = ledger.balance(account.code, { to: asOf });
    if (balance === 0) continue;
    rows.push({ code: account.code, name: account.name, debit: balance > 0 ? balance : 0, credit: balance < 0 ? -balance : 0 });
  }
  return {
    rows,
    totalDebit: rows.reduce((a, r) => a + r.debit, 0),
    totalCredit: rows.reduce((a, r) => a + r.credit, 0),
  };
}

export type PlSection = 'revenue' | 'otherIncome' | 'costOfServices' | 'operatingExpenses' | 'otherExpenses' | 'tax';

export function plSection(code: string): PlSection | undefined {
  const n = Number(code);
  if (n >= 4000 && n < 4500) return 'revenue';
  if (n >= 4500 && n < 5000) return 'otherIncome';
  if (n >= 5000 && n < 6000) return 'costOfServices';
  if (n >= 6000 && n < 7000) return 'operatingExpenses';
  if (n >= 7000 && n < 8000) return 'otherExpenses';
  if (n >= 8000 && n < 9000) return 'tax';
  return undefined;
}

export interface ProfitAndLoss {
  basis: Basis;
  from: string;
  to: string;
  revenue: Minor;
  costOfServices: Minor;
  grossProfit: Minor;
  operatingExpenses: Minor;
  operatingProfit: Minor;
  otherIncome: Minor;
  otherExpenses: Minor;
  profitBeforeTax: Minor;
  tax: Minor;
  profitAfterTax: Minor;
  byAccount: Map<string, Minor>;
  /**
   * Cash basis only: money paid back to clients, and paid back by suppliers, that names no document
   * in the books. Its VAT and its accounts can't be known, so it is in no figure above.
   */
  untracedRefunds: { clients: Minor; suppliers: Minor };
}

/**
 * The chart's own cash accounts. A company can hold money in others too: every bank account or till
 * it adds posts to a ledger account of its own. The caller passes those as `cashAccounts`.
 */
export const CASH_ACCOUNTS: ReadonlySet<string> = new Set(['1010', '1015', '1020', '1025', '1030', '1035']);

/**
 * One ledger, two views.
 * - Accrual: income and costs on the date they are invoiced or billed.
 * - Cash: money paid back takes back income (or a supplier's refund, a cost) when it is paid back, as
 *   `refundedInPeriod` below says. Invoice and bill income and costs recognised in proportion to how much of the
 *   document was settled in the period (withheld taxes count as settled, because they are
 *   tax credits). Manual entries count only if they touch a cash account (the standard ones and the
 *   company's own, `cashAccounts`), so depreciation and accruals drop out of the cash view.
 */
export function profitAndLoss(
  ledger: Ledger,
  options: { from: string; to: string; basis?: Basis; filter?: Partial<Record<DimensionKey, string>>; cashAccounts?: ReadonlySet<string> },
): ProfitAndLoss {
  const basis = options.basis ?? 'accrual';
  const isCash = (code: string) => CASH_ACCOUNTS.has(code) || !!options.cashAccounts?.has(code);
  const byAccount = new Map<string, Minor>();
  const untracedRefunds = { clients: 0, suppliers: 0 };
  const add = (line: PostedLine, factor: number) => {
    if (options.filter) {
      for (const [k, v] of Object.entries(options.filter) as [DimensionKey, string][]) {
        if (line.dimensions[k] !== v) return;
      }
    }
    const section = plSection(line.account);
    if (!section) return;
    const signed = isIncome(section) ? line.credit - line.debit : line.debit - line.credit;
    byAccount.set(line.account, (byAccount.get(line.account) ?? 0) + Math.round(signed * factor));
  };

  if (basis === 'accrual') {
    for (const entry of ledger.journal) {
      if (entry.date < options.from || entry.date > options.to) continue;
      for (const line of entry.lines) add(line, 1);
    }
  } else {
    const documents = new Map<string, PostedEntry[]>();
    const settledInPeriod = new Map<string, Minor>();
    for (const entry of ledger.journal) {
      const s = entry.source;
      if (s.type === 'invoice' || s.type === 'bill') {
        documents.set(s.id, [...(documents.get(s.id) ?? []), entry]);
      }
      if (s.type === 'reversal' && s.documentId && documents.has(s.documentId)) {
        documents.set(s.documentId, [...(documents.get(s.documentId) ?? []), entry]);
      }
      // A payment reversed (recorded by mistake) takes back what it settled, in the period of the
      // reversal. It is the payment's mirror: receivables debited, or payables credited. A
      // document's own reversal moves them the other way and settles nothing.
      if (s.type === 'reversal' && s.documentId && entry.date >= options.from && entry.date <= options.to) {
        const undone = entry.lines.reduce(
          (a, l) => a + (l.account === ACCOUNTS.receivables ? l.debit : 0) + (l.account === ACCOUNTS.payables ? l.credit : 0),
          0,
        );
        if (undone) settledInPeriod.set(s.documentId, (settledInPeriod.get(s.documentId) ?? 0) - undone);
      }
      if ((s.type === 'receipt' || s.type === 'bill_payment') && s.documentId) {
        if (entry.date < options.from || entry.date > options.to) continue;
        const settled = entry.lines
          .filter((l) => l.account === ACCOUNTS.receivables || l.account === ACCOUNTS.payables)
          .reduce((a, l) => a + l.credit + l.debit, 0);
        settledInPeriod.set(s.documentId, (settledInPeriod.get(s.documentId) ?? 0) + settled);
      }
    }
    for (const [docId, entries] of documents) {
      const settled = settledInPeriod.get(docId);
      if (!settled) continue;
      const original = entries.find((e) => e.source.type === 'invoice' || e.source.type === 'bill');
      if (!original) continue;
      const gross = original.lines
        .filter((l) => l.account === ACCOUNTS.receivables || l.account === ACCOUNTS.payables)
        .reduce((a, l) => a + l.debit + l.credit, 0);
      if (gross === 0) continue;
      const factor = Math.min(1, settled / gross);
      for (const entry of entries) for (const line of entry.lines) add(line, factor);
    }
    for (const r of refundedInPeriod(ledger, options, isCash)) {
      if (r.parts.length === 0) untracedRefunds[r.from] += r.amount;
      for (const p of r.parts) for (const line of p.entry.lines) add(line, p.factor);
    }
    for (const entry of ledger.journal) {
      if (entry.date < options.from || entry.date > options.to) continue;
      const t = entry.source.type;
      if (t === 'invoice' || t === 'bill' || t === 'receipt' || t === 'bill_payment') continue;
      // A reversal of an invoice or bill is counted with its document above; any other reversal (a
      // voided petty cash voucher) counts like the entry it reverses: in full, if it touches cash.
      if (t === 'reversal' && (!entry.source.documentId || documents.has(entry.source.documentId))) continue;
      if (!entry.lines.some((l) => isCash(l.account))) continue;
      for (const line of entry.lines) add(line, 1);
    }
  }

  const total = (section: PlSection) =>
    [...byAccount.entries()].filter(([code]) => plSection(code) === section).reduce((a, [, v]) => a + v, 0);
  const revenue = total('revenue');
  const costOfServices = total('costOfServices');
  const operatingExpenses = total('operatingExpenses');
  const otherIncome = total('otherIncome');
  const otherExpenses = total('otherExpenses');
  const tax = total('tax');
  const grossProfit = revenue - costOfServices;
  const operatingProfit = grossProfit - operatingExpenses;
  const profitBeforeTax = operatingProfit + otherIncome - otherExpenses;
  return {
    basis,
    from: options.from,
    to: options.to,
    revenue,
    costOfServices,
    grossProfit,
    operatingExpenses,
    operatingProfit,
    otherIncome,
    otherExpenses,
    profitBeforeTax,
    tax,
    profitAfterTax: profitBeforeTax - tax,
    byAccount,
    untracedRefunds,
  };
}

/**
 * Money paid back in the period: to a client (receivables up, cash down) or by a supplier (payables
 * up, cash up). Undoing one counts the other way. Each comes with the entries it takes back, and how
 * much of them, so that VAT stays out and the right accounts move:
 * - it names a credit note: that credit note;
 * - it names an invoice: its credit notes so far, and the invoice itself for anything beyond them;
 * - it names a bill: the bill;
 * - it names nothing in the books: no parts. It is reported apart, never guessed.
 * A client's overpayment given back is none of these: it was held as their credit, never income.
 */
function refundedInPeriod(ledger: Ledger, period: { from: string; to: string }, isCash: (code: string) => boolean) {
  const documents = new Map<string, PostedEntry>();
  const notesOf = new Map<string, PostedEntry[]>();
  for (const e of ledger.journal) {
    if (e.source.type === 'invoice' || e.source.type === 'bill' || e.source.type === 'credit_note') documents.set(e.source.id, e);
    if (e.source.type === 'credit_note' && e.source.documentId) notesOf.set(e.source.documentId, [...(notesOf.get(e.source.documentId) ?? []), e]);
  }
  const net = (e: PostedEntry, pick: (code: string) => boolean) => e.lines.reduce((a, l) => a + (pick(l.account) ? l.debit - l.credit : 0), 0);
  const gross = (e: PostedEntry) => Math.abs(net(e, (c) => c === ACCOUNTS.receivables || c === ACCOUNTS.payables));

  const out: { from: 'clients' | 'suppliers'; amount: Minor; parts: { entry: PostedEntry; factor: number }[] }[] = [];
  for (const e of ledger.journal) {
    if (e.date < period.from || e.date > period.to) continue;
    const undoes = e.source.type === 'reversal';
    if (e.source.type !== 'refund' && e.source.type !== 'journal' && !undoes) continue;
    const sign = undoes ? -1 : 1;
    const doc = e.source.documentId ? documents.get(e.source.documentId) : undefined;
    const cash = sign * net(e, isCash);
    // What a credit note put into the client's credit was income once, so giving it back counts too.
    const owed = sign * net(e, (c) => c === ACCOUNTS.receivables || (doc?.source.type === 'credit_note' && c === ACCOUNTS.clientCredits));
    const owing = -sign * net(e, (c) => c === ACCOUNTS.payables);
    const from = owed > 0 && cash < 0 ? 'clients' : owing > 0 && cash > 0 ? 'suppliers' : null;
    if (!from) continue;
    if (!doc || (doc.source.type === 'bill') !== (from === 'suppliers')) {
      out.push({ from, amount: sign * Math.min(from === 'clients' ? owed : owing, Math.abs(cash)), parts: [] });
      continue;
    }
    // A credit note's own lines already take income back; an invoice's or a bill's are turned round.
    const parts: { entry: PostedEntry; factor: number }[] = [];
    let left = from === 'clients' ? owed : owing;
    const take = (entries: PostedEntry[], direction: 1 | -1) => {
      const total = entries.reduce((a, x) => a + gross(x), 0);
      if (total === 0 || left === 0) return;
      const now = Math.min(left, total);
      for (const entry of entries) parts.push({ entry, factor: (sign * direction * now) / total });
      left -= now;
    };
    if (doc.source.type === 'credit_note') take([doc], 1);
    else {
      if (doc.source.type === 'invoice') take((notesOf.get(doc.source.id) ?? []).filter((n) => n.date <= e.date), 1);
      take([doc], -1);
    }
    out.push({ from, amount: sign * (from === 'clients' ? owed : owing), parts });
  }
  return out;
}

function isIncome(section: PlSection): boolean {
  return section === 'revenue' || section === 'otherIncome';
}

/** True profitability: revenue, direct costs and margin for each value of a dimension. */
export function profitabilityBy(
  ledger: Ledger,
  dimension: DimensionKey,
  options: { from: string; to: string; basis?: Basis; cashAccounts?: ReadonlySet<string> },
): { key: string; revenue: Minor; directCost: Minor; margin: Minor }[] {
  const keys = new Set<string>();
  for (const entry of ledger.journal) for (const l of entry.lines) if (l.dimensions[dimension]) keys.add(l.dimensions[dimension]!);
  return [...keys]
    .map((key) => {
      const pl = profitAndLoss(ledger, { ...options, filter: { [dimension]: key } });
      return { key, revenue: pl.revenue, directCost: pl.costOfServices, margin: pl.grossProfit };
    })
    .sort((a, b) => b.margin - a.margin);
}

/** Accounts that only apply under some frameworks are hidden from others' statements. */
export function accountsForFramework(chart: readonly Account[], framework: Account['frameworks'] extends (infer F)[] | undefined ? F : never): Account[] {
  return chart.filter((a) => !a.frameworks || a.frameworks.includes(framework));
}
