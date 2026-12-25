import type { Ledger } from './ledger.js';
import { cashPeriod, type CashPeriod } from './cash-basis.js';
import type { Minor } from './money.js';
import type { Account, DimensionKey, Dimensions } from './types.js';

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
  /** Cash basis only: what is known and in no figure above. For the whole company, whatever the filter. */
  apart: Pick<CashPeriod, 'untraced' | 'stock' | 'moneyIn'> | null;
}

/**
 * One ledger, two views.
 * - Accrual: income and costs on the date they are invoiced or billed.
 * - Cash: income and costs when the money that settles them moves. The rule, and all of its working,
 *   is in cash-basis.ts. `cashAccounts` are the company's own accounts beyond the standard ones.
 */
export function profitAndLoss(
  ledger: Ledger,
  options: { from: string; to: string; basis?: Basis; filter?: Partial<Record<DimensionKey, string>>; cashAccounts?: ReadonlySet<string>; /** Worked out once for several filters. */ period?: CashPeriod },
): ProfitAndLoss {
  const basis = options.basis ?? 'accrual';
  const byAccount = new Map<string, Minor>();
  let apart: ProfitAndLoss['apart'] = null;
  const add = (line: { account: string; dimensions: Dimensions }, net: Minor) => {
    if (options.filter) {
      for (const [k, v] of Object.entries(options.filter) as [DimensionKey, string][]) {
        if (line.dimensions[k] !== v) return;
      }
    }
    const section = plSection(line.account);
    if (!section) return;
    byAccount.set(line.account, (byAccount.get(line.account) ?? 0) + (isIncome(section) ? -net : net));
  };

  if (basis === 'accrual') {
    for (const entry of ledger.journal) {
      if (entry.date < options.from || entry.date > options.to) continue;
      for (const line of entry.lines) add(line, line.debit - line.credit);
    }
  } else {
    const period = options.period ?? cashPeriod(ledger, options.from, options.to, options.cashAccounts);
    for (const line of period.lines) add(line, line.net);
    apart = { untraced: period.untraced, stock: period.stock, moneyIn: period.moneyIn };
    for (const [code, amount] of byAccount) if (amount === 0) byAccount.delete(code);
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
    apart,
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
  const period = options.basis === 'cash' ? cashPeriod(ledger, options.from, options.to, options.cashAccounts) : undefined;
  return [...keys]
    .map((key) => {
      const pl = profitAndLoss(ledger, { ...options, ...(period ? { period } : {}), filter: { [dimension]: key } });
      return { key, revenue: pl.revenue, directCost: pl.costOfServices, margin: pl.grossProfit };
    })
    .sort((a, b) => b.margin - a.margin);
}

/** Accounts that only apply under some frameworks are hidden from others' statements. */
export function accountsForFramework(chart: readonly Account[], framework: Account['frameworks'] extends (infer F)[] | undefined ? F : never): Account[] {
  return chart.filter((a) => !a.frameworks || a.frameworks.includes(framework));
}
