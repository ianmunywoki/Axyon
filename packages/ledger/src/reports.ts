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
}

/**
 * The chart's own cash accounts. A company can hold money in others too: every bank account or till
 * it adds posts to a ledger account of its own. The caller passes those as `cashAccounts`.
 */
export const CASH_ACCOUNTS: ReadonlySet<string> = new Set(['1010', '1015', '1020', '1025', '1030', '1035']);

/**
 * One ledger, two views.
 * - Accrual: income and costs on the date they are invoiced or billed.
 * - Cash: invoice and bill income and costs recognised in proportion to how much of the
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
  };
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
