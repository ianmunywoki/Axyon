import type { Minor } from './money.js';

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export interface Account {
  code: string;
  name: string;
  type: AccountType;
  /** The financial statement line this account rolls up to. */
  statementLine: string;
  contra?: boolean;
  active?: boolean;
  /** Set only for a money account: what it holds. An account without one is never checked for foreign amounts. */
  currency?: string;
  /** Only meaningful under some reporting frameworks (e.g. IFRS 16 lease accounts). */
  frameworks?: ReportingFramework[];
}

export type ReportingFramework = 'ifrs_sme' | 'ifrs_full' | 'ipsas_accrual' | 'non_profit';

/** Tags on every journal line. These replace per-division accounts and power profitability reports. */
export interface Dimensions {
  division?: string;
  client?: string;
  project?: string;
  service?: string;
  person?: string;
  costCentre?: string;
}

export type DimensionKey = keyof Dimensions;

/** The foreign amount a line moves, beside its KES: cents of that currency, on the line's own side. */
export interface ForeignAmount {
  currency: 'USD';
  amount: Minor;
}

export interface LineInput {
  account: string;
  debit?: Minor;
  credit?: Minor;
  dimensions?: Dimensions;
  memo?: string;
  fx?: ForeignAmount;
}

export type SourceType =
  | 'invoice'
  | 'receipt'
  | 'settlement'
  | 'bill'
  | 'bill_payment'
  | 'payroll'
  | 'journal'
  | 'reversal'
  | 'credit_note'
  /** Figures brought in from a company's earlier records: open invoices and opening balances. */
  | 'opening'
  /** Petty cash vouchers and cash count differences. */
  | 'petty_cash'
  /** Money moved between the company's own cash accounts (a petty cash top-up). */
  | 'transfer'
  /** Paying a staff member's approved expense claim. */
  | 'expense_claim'
  // The same list as journal_entries_source_type_check, set for all of wave 2 by 0030.
  /** Gate 2 (design 3.2): money in that is not for an invoice, a bank's charge, a refund to a client, and a client's credit used on an invoice (arrivals, 0027). */
  | 'other_receipt'
  | 'bank_charge'
  | 'refund'
  | 'credit_applied'
  /** Goods received, sold, returned, counted or written off, and their cost (stock.ts, 0028). */
  | 'stock'
  /** Fixed assets: a cost moved to an asset account, an asset brought in from earlier records, a sale or write-off (0029). */
  | 'asset'
  /** A month's depreciation run over the asset register (0029). */
  | 'depreciation'
  /** Foreign-currency balances restated at a new rate (wave 2, 0030). Nothing posts it yet: part FX-4 does. */
  | 'fx_revaluation';

export interface Source {
  type: SourceType;
  id: string;
  /** For receipts and payments: the invoice or bill they settle. For a refund: the credit note, invoice or bill it pays back. Drives cash-basis reporting. */
  documentId?: string;
}

export interface EntryInput {
  /** ISO date, YYYY-MM-DD. */
  date: string;
  memo: string;
  lines: LineInput[];
  source?: Source;
  preparedBy: string;
  approvedBy?: string;
}

export interface PostedLine {
  account: string;
  debit: Minor;
  credit: Minor;
  dimensions: Dimensions;
  memo?: string;
  fx?: ForeignAmount;
}

export interface PostedEntry {
  readonly id: string;
  readonly seq: number;
  readonly date: string;
  readonly memo: string;
  readonly lines: readonly PostedLine[];
  readonly source: Source;
  readonly preparedBy: string;
  readonly approvedBy?: string;
  readonly reversalOf?: string;
  readonly postedAt: string;
}
