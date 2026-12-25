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
  /** Only adds up within one of these: litres and boxes don't. The report is grouped by it, or asks for one of it; a total over several is never said. */
  within?: string;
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
const WORK: Shown = { page: 'projects', needs: 'projects:view' };
const ASK: Shown = { page: 'helpDesk', needs: 'desk:view' };
const PROMISED: Shown = { page: 'serviceReports', needs: 'desk:view' };
const DEAL: Shown = { page: 'pipeline', needs: 'crm:view' };
const GOODS: Shown = { page: 'stockMovements', needs: 'inventory:view' };
const WAGES: Shown = { page: 'payroll', needs: 'payroll:view' };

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

const time: DataSet = {
  key: 'time', words: 'Time', about: 'Hours people worked on projects.', day: 'the day of the work',
  behind: { number: fixed`x.project_code`, words: fixed`x.person_name`, order: fixed`x.entry_id::text`, kind: fixed`'project'`, id: fixed`x.project_id::text`,
    links: new Map([['project', WORK]]), shown: { day: WORK, number: WORK, words: WORK } },
  view: fixed`report_time`, needs: ['projects:view'], start: { groupBy: 'person', measure: 'hours' },
  fields: keyed([
    { key: 'person', words: 'Person', about: 'Whose time it is.', value: fixed`x.person_id::text`, label: fixed`x.person_name`, shown: WORK },
    { key: 'project', words: 'Project', about: 'What it was for.', value: fixed`x.project_id::text`, label: fixed`x.project_code || ' ' || x.project_name`, shown: WORK },
    { key: 'client', words: 'Client', about: 'The project’s client.', value: fixed`x.client_id::text`, label: fixed`x.client_name`, shown: WORK },
    month('When the work was done.', WORK),
    { key: 'billable', words: 'Can be billed', about: 'Whether the client can be charged for it.', value: fixed`case when x.billable then 'yes' else 'no' end`, codes: codes({ yes: 'Can be billed', no: 'Not billed' }), shown: WORK },
  ]),
  measures: keyed([
    { key: 'hours', words: 'Hours', about: 'Hours worked.', unit: 'hours', of: fixed`x.hours`, shown: WORK },
    { key: 'billed', words: 'Hours billed', about: 'Hours already on an invoice, or on a draft of one.', unit: 'hours', of: fixed`x.billed_hours`, shown: WORK },
  ]),
};

const requests: DataSet = {
  key: 'requests', words: 'Requests for help', about: 'What clients asked your help desk for. One merged into another is not counted.', day: 'the day it was raised',
  behind: { number: fixed`x.number`, words: fixed`x.client_name`, order: fixed`x.number`, kind: fixed`'request'`, id: fixed`x.request_id::text`,
    links: new Map([['request', ASK]]), shown: { day: ASK, number: ASK, words: ASK } },
  view: fixed`report_requests`, needs: ['desk:view'], start: { groupBy: 'client', measure: 'count' },
  fields: keyed([
    { key: 'client', words: 'Client', about: 'Who asked.', value: fixed`x.client_id::text`, label: fixed`x.client_name`, shown: ASK },
    month('When it was raised.', ASK),
    { key: 'priority', words: 'Priority', about: 'How urgent it is.', value: fixed`x.priority`, codes: codes({ urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low' }), shown: ASK },
    { key: 'status', words: 'Status', about: 'Where it stands today.', value: fixed`x.status`, codes: codes({ new: 'New', open: 'Open', waiting_client: 'Waiting for the client', resolved: 'Resolved', closed: 'Closed' }), shown: ASK },
    { key: 'assignee', words: 'Assigned to', about: 'Who has it today.', value: fixed`x.assignee_id::text`, label: fixed`x.assignee_name`, shown: ASK },
  ]),
  measures: keyed([
    { key: 'count', words: 'Requests', about: 'How many were raised.', unit: 'count', of: fixed`1`, shown: ASK },
    { key: 'late_reply', words: 'Late first replies', about: 'How many missed the target for a first reply.', unit: 'count', of: fixed`case when x.late_reply then 1 else 0 end`, shown: PROMISED },
    { key: 'late_end', words: 'Resolved late', about: 'How many missed the target for being resolved.', unit: 'count', of: fixed`case when x.late_end then 1 else 0 end`, shown: PROMISED },
    { key: 'hours', words: 'Hours spent', about: 'Everyone’s time on them. Time on a request merged into another is not in it.', unit: 'hours', of: fixed`x.hours`, needs: ['projects:view'], shown: WORK },
  ]),
};

const deals: DataSet = {
  key: 'deals', words: 'Deals', about: 'What you hope to sell, and what you won.', day: 'the day it was added',
  behind: { number: fixed`x.stage_name`, words: fixed`x.title`, order: fixed`x.deal_id::text`, kind: fixed`'deal'`, id: fixed`x.deal_id::text`,
    links: new Map([['deal', DEAL]]), shown: { day: DEAL, number: DEAL, words: DEAL } },
  view: fixed`report_deals`, needs: ['crm:view'], start: { groupBy: 'stage', measure: 'value' },
  fields: keyed([
    { key: 'stage', words: 'Stage', about: 'Where it stands today.', value: fixed`x.stage_id::text`, label: fixed`x.stage_name`, shown: DEAL },
    { key: 'outcome', words: 'Outcome', about: 'Still open, won or lost.', value: fixed`x.outcome`, codes: codes({ open: 'Open', won: 'Won', lost: 'Lost' }), shown: DEAL },
    { key: 'owner', words: 'Looked after by', about: 'Whose deal it is.', value: fixed`x.owner_id::text`, label: fixed`x.owner_name`, shown: DEAL },
    month('When it was added.', DEAL),
    { key: 'division', words: 'Division', about: 'The division it is for.', value: fixed`x.division`, shown: DEAL },
  ]),
  measures: keyed([
    { key: 'value', words: 'Worth', about: 'What the deals come to.', unit: 'money', of: fixed`x.value_minor`, shown: DEAL },
    { key: 'count', words: 'Deals', about: 'How many.', unit: 'count', of: fixed`1`, shown: DEAL },
    { key: 'likely', words: 'Likely value', about: 'What each is worth, times the chance of winning at its stage.', unit: 'money', of: fixed`x.likely_minor`, shown: DEAL },
  ]),
};

const stock: DataSet = {
  key: 'stock', words: 'Stock movements', about: 'Goods that came in, went out, moved or were counted.', day: 'the day they moved',
  behind: { number: fixed`x.sku`, words: fixed`x.item_name`, order: fixed`x.movement_id::text`, kind: fixed`'item'`, id: fixed`x.item_id::text`,
    links: new Map([['item', GOODS]]), shown: { day: GOODS, number: GOODS, words: GOODS } },
  view: fixed`report_stock`, needs: ['inventory:view'], start: { groupBy: 'item', measure: 'value' },
  fields: keyed([
    { key: 'item', words: 'Item', about: 'Which goods.', value: fixed`x.item_id::text`, label: fixed`x.item_name`, shown: GOODS },
    { key: 'location', words: 'Location', about: 'Where they moved.', value: fixed`x.location_id::text`, label: fixed`x.location_name`, shown: GOODS },
    { key: 'kind', words: 'What happened', about: 'Received, sold, counted and so on.', value: fixed`x.kind`,
      codes: codes({ opening: 'Opening stock', received: 'Received', sold: 'Sold', returned: 'Returned', transferred: 'Moved', adjusted: 'Adjusted', counted: 'Counted' }), shown: GOODS },
    month('When they moved.', GOODS),
  ]),
  measures: keyed([
    { key: 'value', words: 'Change in value', about: 'What the movements did to the value of your stock. Goods sold are below zero.', unit: 'money', of: fixed`x.value_minor`, shown: GOODS },
    { key: 'quantity', words: 'Change in quantity', about: 'In less out. Only for one item at a time: litres and boxes don’t add up.', unit: 'quantity', within: 'item', of: fixed`x.quantity`, shown: GOODS },
  ]),
};

const payroll: DataSet = {
  key: 'payroll', words: 'Pay runs', about: 'What approved pay runs came to, by month and division. Never a person: but a division of one is that person’s pay.', day: 'the month it pays for',
  behind: { number: fixed`x.period`, words: fixed`coalesce(x.division, 'No division')`, order: fixed`x.run_id::text`, kind: fixed`'pay_run'`, id: fixed`x.run_id::text`,
    links: new Map([['pay_run', WAGES]]), shown: { day: WAGES, number: WAGES, words: WAGES } },
  view: fixed`report_payroll`, needs: ['payroll:view'], start: { groupBy: 'month', measure: 'gross' },
  fields: keyed([
    month('The month it pays for.', WAGES),
    { key: 'division', words: 'Division', about: 'The division on the payslips, as it was then. A division of one is that person’s pay.', value: fixed`x.division`, shown: WAGES },
  ]),
  measures: keyed([
    { key: 'gross', words: 'Pay before deductions', about: 'Salaries, allowances and extras, before anything comes off.', unit: 'money', of: fixed`x.gross_minor`, shown: WAGES },
    { key: 'deductions', words: 'Deductions', about: 'PAYE, NSSF, SHIF, the housing levy and everything else that came off.', unit: 'money', of: fixed`x.deductions_minor`, shown: WAGES },
    { key: 'net', words: 'Take-home pay', about: 'What people were to be paid.', unit: 'money', of: fixed`x.net_minor`, shown: WAGES },
    { key: 'employer', words: 'Paid on top by you', about: 'The company’s own NSSF, housing levy and NITA.', unit: 'money', of: fixed`x.employer_minor`, shown: WAGES },
  ]),
};

/** In the order the page offers them. */
export const CATALOGUE: ReadonlyMap<string, DataSet> = keyed([invoices, moneyIn, bills, time, requests, deals, stock, payroll, ledger]);

/** Every grant a report needs: to open reports, the set's, and those of each column it uses, wherever it uses it. */
export function needsOf(set: DataSet, used: readonly (Field | Measure)[]): Need[] {
  return [...new Set<Need>(['reports:view', ...set.needs, ...used.flatMap((u) => u.needs ?? [])])];
}
