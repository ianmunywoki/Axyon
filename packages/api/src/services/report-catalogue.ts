import type { Action, Module } from './permissions.js';
import { fixed, type Fixed } from './report-sql.js';

/**
 * Everything a report can be built from: the closed list. A name somebody sends is looked up here, and
 * what is used afterwards is what was found, never the name sent (services/report-compiler.ts). Each
 * column says in plain words what it is, what it needs beyond its set, and which of today's pages shows
 * the same thing: it never needs less than that page does.
 *
 * What the database shows is held again by the views of migration 0070.
 */
export type Need = `${Module}:${Action}`;
/** Shown by this page today (its key in the web's PAGES), which asks this. */
export interface Shown { page: string; needs: Need }

export interface Field {
  key: string;
  /** What it is called, and what it means. */
  words: string;
  about: string;
  /** Text to group by and compare with: a code, an id, or the words themselves. Null is "none given". */
  value: Fixed;
  /** The name to show for it, when the value is not its own name. */
  label?: Fixed;
  /** A closed list of codes with their words. */
  codes?: ReadonlyMap<string, string>;
  /** The month of the set's day. Grouped by, never filtered on: the period does that. */
  month?: true;
  needs?: readonly Need[];
  shown: Shown;
}
export interface Measure {
  key: string;
  words: string;
  about: string;
  /** What is added up, one row at a time. Every measure is a sum, so a total is always the whole. */
  of: Fixed;
  unit: 'money' | 'count' | 'hours' | 'quantity';
  needs?: readonly Need[];
  shown: Shown;
}
/** What stands behind a line of a report, one row for each document, and which page shows each of these today. */
export interface Behind {
  number: Fixed;
  words: Fixed;
  /** Two rows of one day keep their order. */
  order: Fixed;
  /** What it is, and its id: for the link to its own page, offered to whoever may open that. */
  kind: Fixed;
  id: Fixed;
  links: ReadonlyMap<string, Shown>;
  shown: { day: Shown; number: Shown; words: Shown };
}
export interface DataSet {
  key: string;
  words: string;
  about: string;
  /** What the period picks by. */
  day: string;
  view: Fixed;
  /** Beside reports:view, which every report needs. */
  needs: readonly Need[];
  fields: ReadonlyMap<string, Field>;
  measures: ReadonlyMap<string, Measure>;
  behind: Behind;
  /** What the page starts with. */
  start: { groupBy: string; measure: string };
}

/** Goes up when a name is taken out or changes its meaning. A saved report keeps the one it was made with. */
export const CATALOGUE_VERSION = 1;

const keyed = <T extends { key: string }>(xs: T[]): ReadonlyMap<string, T> => {
  const m = new Map(xs.map((x) => [x.key, x]));
  if (m.size !== xs.length) throw new Error('Two columns with one name');
  return m;
};
const codes = (o: Record<string, string>): ReadonlyMap<string, string> => new Map(Object.entries(o));
const month = (about: string, shown: Shown): Field => ({ key: 'month', words: 'Month', about, value: fixed`to_char(x.at, 'YYYY-MM')`, month: true, shown });

const PL: Shown = { page: 'profitAndLoss', needs: 'reports:view' };
const TB: Shown = { page: 'trialBalance', needs: 'reports:view' };
const AGED: Shown = { page: 'agedReceivables', needs: 'reports:view' };
const INV: Shown = { page: 'invoices', needs: 'invoices:view' };
const PAY: Shown = { page: 'moneyIn', needs: 'payments:view' };
const BILL: Shown = { page: 'bills', needs: 'bills:view' };

export const SOURCES = {
  invoice: 'Invoice', receipt: 'Payment from a client', settlement: 'Paystack payout', bill: 'Bill', bill_payment: 'Paying a bill', payroll: 'Payroll', journal: 'Journal',
  reversal: 'Something taken back', credit_note: 'Credit note', opening: 'Brought in from earlier books', petty_cash: 'Petty cash', transfer: 'Moved between accounts',
  expense_claim: 'Expense claim', other_receipt: 'Other money in', bank_charge: 'Bank charge', refund: 'Refund', credit_applied: 'Client’s credit used', stock: 'Stock',
  asset: 'Assets', depreciation: 'Depreciation', fx_revaluation: 'Exchange rates',
} as const;

const invoices: DataSet = {
  key: 'invoices', words: 'Sales and invoices', about: 'What you invoiced, what you credited and what is still owed.', day: 'the day it was issued, or credited',
  behind: { number: fixed`x.number`, words: fixed`x.client_name`, order: fixed`x.number`, kind: fixed`x.kind`, id: fixed`x.document_id::text`,
    links: new Map([['invoice', INV], ['credit_note', INV]]), shown: { day: INV, number: INV, words: INV } },
  view: fixed`report_invoices`, needs: ['invoices:view'], start: { groupBy: 'client', measure: 'after_credits' },
  fields: keyed([
    { key: 'client', words: 'Client', about: 'Who it was for.', value: fixed`coalesce(x.client_id::text, x.client_name)`, label: fixed`x.client_name`, shown: INV },
    month('When it was issued. A credit note counts in the month it was given.', INV),
    { key: 'status', words: 'Status', about: 'Where the invoice stands today.', value: fixed`x.status`, codes: codes({ issued: 'Unpaid', part_paid: 'Part paid', paid: 'Paid', credited: 'Credited' }), shown: INV },
    { key: 'currency', words: 'Currency', about: 'What it was issued in. Every amount here is in shillings.', value: fixed`x.currency`, shown: INV },
    { key: 'earlier', words: 'From earlier books', about: 'Whether it was brought in from the books you kept before Axyon.', value: fixed`case when x.brought_in then 'yes' else 'no' end`, codes: codes({ yes: 'Brought in', no: 'Made in Axyon' }), shown: INV },
  ]),
  measures: keyed([
    { key: 'after_credits', words: 'Sales', about: 'Invoiced before VAT, less credit notes. Leaves out invoices brought in from earlier books, as your profit does.', unit: 'money',
      of: fixed`case when x.brought_in and x.kind = 'invoice' then 0 else x.net_minor end - x.credited_net_minor`, shown: INV },
    { key: 'count', words: 'Invoices', about: 'How many.', unit: 'count', of: fixed`case when x.kind = 'invoice' then 1 else 0 end`, shown: INV },
    { key: 'net', words: 'Invoiced before VAT', about: 'Before any credit note, with those brought in from earlier books.', unit: 'money', of: fixed`x.net_minor`, shown: INV },
    { key: 'vat', words: 'VAT', about: 'VAT on the invoices. Not your VAT return: that takes credit notes off.', unit: 'money', of: fixed`x.vat_minor`, shown: INV },
    { key: 'gross', words: 'Invoiced with VAT', about: 'What the invoices ask for.', unit: 'money', of: fixed`x.gross_minor`, shown: INV },
    { key: 'credited', words: 'Credited', about: 'Credit notes, before VAT, in the month they were given.', unit: 'money', of: fixed`x.credited_net_minor`, shown: INV },
    { key: 'owed', words: 'Still owed', about: 'What is owed today on the invoices of the period, after payments, tax kept back and credit notes.', unit: 'money', of: fixed`x.owed_minor`, shown: INV },
  ]),
};

const moneyIn: DataSet = {
  key: 'money_in', words: 'Money in', about: 'Payments from clients, by the day they came.', day: 'the day it came',
  behind: { number: fixed`x.number`, words: fixed`x.client_name`, order: fixed`x.document_id::text`, kind: fixed`x.kind`, id: fixed`x.document_id::text`,
    links: new Map([['payment', PAY]]), shown: { day: PAY, number: PAY, words: PAY } },
  view: fixed`report_money_in`, needs: ['payments:view'], start: { groupBy: 'channel', measure: 'amount' },
  fields: keyed([
    { key: 'client', words: 'Client', about: 'Who paid.', value: fixed`coalesce(x.client_id::text, x.client_name)`, label: fixed`x.client_name`, shown: PAY },
    month('When it came.', PAY),
    { key: 'channel', words: 'How it was paid', about: 'M-Pesa, bank, Paystack or Wise.', value: fixed`x.channel`, codes: codes({ mpesa: 'M-Pesa', bank: 'Bank', paystack: 'Paystack', wise: 'Wise' }), shown: PAY },
    { key: 'account', words: 'Money account', about: 'The account it arrived in.', value: fixed`x.money_account_id::text`, label: fixed`x.money_account_name`, shown: { page: 'settingsMoneyAccounts', needs: 'payments:view' } },
  ]),
  measures: keyed([
    { key: 'amount', words: 'Money in', about: 'What arrived. Payments taken back are not counted.', unit: 'money', of: fixed`x.amount_minor`, shown: PAY },
    { key: 'count', words: 'Payments', about: 'How many. One payment put on two invoices is two.', unit: 'count', of: fixed`1`, shown: PAY },
    { key: 'withheld', words: 'Tax kept back', about: 'Withholding tax and VAT the clients kept for KRA.', unit: 'money', of: fixed`x.withheld_minor`, shown: PAY },
  ]),
};

const bills: DataSet = {
  key: 'bills', words: 'Bills', about: 'What suppliers charged you, and what you still have to pay.', day: 'the date on the bill',
  behind: { number: fixed`x.number`, words: fixed`x.supplier_name`, order: fixed`x.number`, kind: fixed`'bill'`, id: fixed`x.document_id::text`,
    links: new Map([['bill', BILL]]), shown: { day: BILL, number: BILL, words: BILL } },
  view: fixed`report_bills`, needs: ['bills:view'], start: { groupBy: 'supplier', measure: 'net' },
  fields: keyed([
    { key: 'supplier', words: 'Supplier', about: 'Whose bill it is.', value: fixed`coalesce(x.supplier_id::text, x.supplier_name)`, label: fixed`x.supplier_name`, shown: BILL },
    month('The month on the bill.', BILL),
    { key: 'status', words: 'Status', about: 'Paid or not.', value: fixed`x.status`, codes: codes({ unpaid: 'Unpaid', paid: 'Paid' }), shown: BILL },
  ]),
  measures: keyed([
    { key: 'net', words: 'Billed before VAT', about: 'What the bills come to without VAT.', unit: 'money', of: fixed`x.net_minor`, shown: BILL },
    { key: 'count', words: 'Bills', about: 'How many.', unit: 'count', of: fixed`1`, shown: BILL },
    { key: 'vat', words: 'VAT', about: 'VAT on the bills, whether or not you can claim it.', unit: 'money', of: fixed`x.vat_minor`, shown: BILL },
    { key: 'gross', words: 'Billed with VAT', about: 'What the bills ask for.', unit: 'money', of: fixed`x.gross_minor`, shown: BILL },
    { key: 'owed', words: 'Still to pay', about: 'What the suppliers are still to get. Tax you keep back goes to KRA and is not in it.', unit: 'money', of: fixed`x.owed_minor`, shown: BILL },
  ]),
};

const ledger: DataSet = {
  key: 'ledger', words: 'The accounts', about: 'Every entry in your books, line by line. For your accountant, and for income and costs by division.', day: 'the date of the entry',
  // The entry's words are on the account's own page, in the trial balance, for anyone with reports:view. Some name
  // a person: "Expense claim CLM-2026-0001: Amina".
  behind: { number: fixed`x.account_code || ' ' || x.account_name`, words: fixed`x.words`, order: fixed`lpad(x.entry_no::text, 12, '0') || lpad(x.line_no::text, 4, '0')`, kind: fixed`x.source_type`, id: fixed`x.source_id`,
    links: new Map([['invoice', INV], ['credit_note', INV], ['receipt', PAY], ['bill', BILL]]), shown: { day: TB, number: TB, words: TB } },
  view: fixed`report_ledger`, needs: ['reports:view'], start: { groupBy: 'account', measure: 'net' },
  fields: keyed([
    { key: 'account', words: 'Account', about: 'The account, by code and name.', value: fixed`x.account_code`, label: fixed`x.account_code || ' ' || x.account_name`, shown: TB },
    { key: 'type', words: 'Kind of account', about: 'What you own, what you owe, the owners’ money, income or cost.', value: fixed`x.account_type`,
      codes: codes({ asset: 'What you own', liability: 'What you owe', equity: 'The owners’ money', revenue: 'Income', expense: 'Costs' }), shown: TB },
    { key: 'section', words: 'Part of the profit and loss', about: 'Where the account sits in the profit and loss. The others have none.',
      value: fixed`case when x.account_code >= '4000' and x.account_code < '4500' then 'revenue' when x.account_code >= '4500' and x.account_code < '5000' then 'otherIncome'
        when x.account_code >= '5000' and x.account_code < '6000' then 'costOfServices' when x.account_code >= '6000' and x.account_code < '7000' then 'operatingExpenses'
        when x.account_code >= '7000' and x.account_code < '8000' then 'otherExpenses' when x.account_code >= '8000' and x.account_code < '9000' then 'tax' end`,
      codes: codes({ revenue: 'Income', otherIncome: 'Other income', costOfServices: 'Cost of delivering services', operatingExpenses: 'Running costs', otherExpenses: 'Other costs', tax: 'Tax' }), shown: PL },
    { key: 'statement_line', words: 'Line in the accounts', about: 'The line of the formal accounts it adds to.', value: fixed`x.statement_line`, shown: { page: 'balanceSheet', needs: 'reports:view' } },
    month('The month of the entry.', { page: 'cashFlow', needs: 'reports:view' }),
    { key: 'division', words: 'Division', about: 'The division on the line. Many costs, salaries among them, carry none.', value: fixed`x.division`, shown: PL },
    { key: 'client', words: 'Client', about: 'The client on the line.', value: fixed`x.client_code`, label: fixed`coalesce(x.client_name, x.client_code)`, shown: AGED },
    { key: 'project', words: 'Project', about: 'The project’s code, where a line carries one.', value: fixed`x.project_code`, shown: TB },
    { key: 'service', words: 'Service', about: 'The service, where a line carries one.', value: fixed`x.service`, shown: TB },
    { key: 'source', words: 'Made by', about: 'What put the entry in the books.', value: fixed`x.source_type`, codes: codes(SOURCES), shown: TB },
    { key: 'claimed_by', words: 'Claimed by', about: 'Whose expense claim it paid.', value: fixed`x.claimed_by`, needs: ['claims:view'], shown: { page: 'claims', needs: 'claims:view' } },
  ]),
  measures: keyed([
    { key: 'income', words: 'Income', about: 'Income as billed, less credit notes and discounts.', unit: 'money', of: fixed`case when x.account_type = 'revenue' then x.credit_minor - x.debit_minor else 0 end`, shown: PL },
    { key: 'costs', words: 'Costs', about: 'Every cost in the books, paid or not, tax on profits included.', unit: 'money', of: fixed`case when x.account_type = 'expense' then x.debit_minor - x.credit_minor else 0 end`, shown: PL },
    { key: 'profit', words: 'Profit', about: 'Income less costs. Below zero is a loss.', unit: 'money', of: fixed`case when x.account_type in ('revenue', 'expense') then x.credit_minor - x.debit_minor else 0 end`, shown: PL },
    { key: 'net', words: 'Debits less credits', about: 'What the period added to each account.', unit: 'money', of: fixed`x.debit_minor - x.credit_minor`, shown: TB },
    { key: 'debit', words: 'Debits', about: 'Total debits.', unit: 'money', of: fixed`x.debit_minor`, shown: TB },
    { key: 'credit', words: 'Credits', about: 'Total credits.', unit: 'money', of: fixed`x.credit_minor`, shown: TB },
  ]),
};

/** In the order the page offers them. */
export const CATALOGUE: ReadonlyMap<string, DataSet> = keyed([invoices, moneyIn, bills, ledger]);

/** Every grant a report needs: to open reports, the set's, and those of each column it uses, wherever it uses it. */
export function needsOf(set: DataSet, used: readonly (Field | Measure)[]): Need[] {
  return [...new Set<Need>(['reports:view', ...set.needs, ...used.flatMap((u) => u.needs ?? [])])];
}
