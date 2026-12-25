import { describe, expect, it } from 'vitest';
import { ACCOUNTS, KENYA_SERVICES_CHART } from '../src/chart/kenya-services.js';
import { Ledger } from '../src/ledger.js';
import { billEntry, billPaymentEntry, invoiceEntry, receiptEntry } from '../src/posting.js';
import { CASH_ACCOUNTS } from '../src/cash-basis.js';
import { profitabilityBy, profitAndLoss } from '../src/reports.js';
import type { Account, EntryInput } from '../src/types.js';

// A company may hold money in more places than the standard ones: a second bank account posts to a
// ledger account of its own (1011). Profit on the cash basis must not depend on which one was used,
// so each case is posted twice, on the standard bank account and on the second, and compared.

const SECOND = '1011';
const CHART: Account[] = [...KENYA_SERVICES_CHART, { code: SECOND, name: 'KCB savings', type: 'asset', statementLine: 'Cash and cash equivalents' }];
const kes = (n: number) => n * 100;
const NOV = { from: '2026-11-01', to: '2026-11-30' };
const MONEY = new Set([SECOND]);

const inv = { id: 'i1', number: 'INV-2026-0001', date: '2026-11-03', client: 'CL-26-0001', preparedBy: 'u1', lines: [{ description: 'Support', net: kes(100_000), vat: 'standard' as const, revenueAccount: '4000', dimensions: { division: 'Support' } }] };
const bill = {
  id: 'b1', date: '2026-11-04', supplier: 'Ann Auditor', supplierPin: 'A001234567B', etimsInvoiceNumber: 'KRA1', supplierResident: true, wht: 'professional' as const, preparedBy: 'u1',
  lines: [{ description: 'Audit', net: kes(40_000), vat: 'standard' as const, expenseAccount: '6310' }],
};
/** The same entry with its bank line on another account. */
const on = (bank: string, e: EntryInput): EntryInput => ({ ...e, lines: e.lines.map((l) => (l.account === ACCOUNTS.bankKes ? { ...l, account: bank } : l)) });

const CASES: Record<string, { post: (l: Ledger, bank: string) => void; revenue: number; costs: number }> = {
  'an invoice paid in full': {
    post: (l, bank) => { l.post(invoiceEntry(inv)); l.post(receiptEntry({ id: 'r1', date: '2026-11-20', channel: 'bank', amount: kes(116_000), cashAccount: bank, preparedBy: 'u1' }, inv)); },
    revenue: kes(100_000), costs: 0,
  },
  'an invoice paid less withholding tax and withholding VAT': {
    post: (l, bank) => { l.post(invoiceEntry(inv)); l.post(receiptEntry({ id: 'r1', date: '2026-11-20', channel: 'bank', amount: kes(109_000), cashAccount: bank, preparedBy: 'u1' }, inv)); },
    revenue: kes(100_000), costs: 0,
  },
  'a bill paid, withholding tax kept back': {
    post: (l, bank) => { l.post(billEntry(bill).entry); l.post(on(bank, billPaymentEntry(bill, { id: 'p1', date: '2026-11-21', preparedBy: 'u1' }))); },
    revenue: 0, costs: kes(40_000),
  },
  'a payment taken back in the same month': {
    post: (l, bank) => {
      l.post(invoiceEntry(inv));
      const paid = l.post(receiptEntry({ id: 'r1', date: '2026-11-20', channel: 'bank', amount: kes(116_000), cashAccount: bank, preparedBy: 'u1' }, inv));
      l.reverse(paid.id, { date: '2026-11-25', by: 'u1', reason: 'Wrong client' });
    },
    revenue: 0, costs: 0,
  },
  'a cost paid straight from the account': {
    post: (l, bank) => { l.post(on(bank, { date: '2026-11-15', memo: 'Internet', preparedBy: 'u1', lines: [{ account: '6120', debit: kes(10_000) }, { account: '1010', credit: kes(10_000) }] })); },
    revenue: 0, costs: kes(10_000),
  },
  'income paid straight in': {
    post: (l, bank) => { l.post(on(bank, { date: '2026-11-15', memo: 'Training day', preparedBy: 'u1', lines: [{ account: '1010', debit: kes(30_000) }, { account: '4000', credit: kes(30_000) }] })); },
    revenue: kes(30_000), costs: 0,
  },
  'a sale given back to the client': {
    post: (l, bank) => { l.post(on(bank, { date: '2026-11-15', memo: 'Refund, training day', preparedBy: 'u1', source: { type: 'refund', id: 'f1' }, lines: [{ account: '4000', debit: kes(5_000) }, { account: '1010', credit: kes(5_000) }] })); },
    revenue: -kes(5_000), costs: 0,
  },
  'a cost given back by a supplier': {
    post: (l, bank) => { l.post(on(bank, { date: '2026-11-15', memo: 'Refund, internet', preparedBy: 'u1', lines: [{ account: '1010', debit: kes(2_000) }, { account: '6120', credit: kes(2_000) }] })); },
    revenue: 0, costs: -kes(2_000),
  },
  'a cost paid from it and then reversed': {
    post: (l, bank) => {
      const e = l.post(on(bank, { date: '2026-11-15', memo: 'Internet', preparedBy: 'u1', lines: [{ account: '6120', debit: kes(10_000) }, { account: '1010', credit: kes(10_000) }] }));
      l.reverse(e.id, { date: '2026-11-16', by: 'u1', reason: 'Twice' });
    },
    revenue: 0, costs: 0,
  },
};

const view = (p: ReturnType<typeof profitAndLoss>) => ({ ...p, byAccount: [...p.byAccount.entries()].sort() });

describe('cash-basis profit, whichever account the money went through', () => {
  for (const [name, c] of Object.entries(CASES)) {
    it(`counts ${name}`, () => {
      const [first, second] = ['1010', SECOND].map((bank) => {
        const l = new Ledger({ companyId: 'c1', accounts: CHART });
        c.post(l, bank);
        return l;
      }) as [Ledger, Ledger];
      const cash = profitAndLoss(second, { ...NOV, basis: 'cash', cashAccounts: MONEY });
      expect({ revenue: cash.revenue, costs: cash.operatingExpenses }).toEqual({ revenue: c.revenue, costs: c.costs });
      expect(view(cash)).toEqual(view(profitAndLoss(first, { ...NOV, basis: 'cash' })));
      expect(profitabilityBy(second, 'division', { ...NOV, basis: 'cash', cashAccounts: MONEY })).toEqual(profitabilityBy(first, 'division', { ...NOV, basis: 'cash' }));
      // Accrual never asks where the money went.
      expect(view(profitAndLoss(second, { ...NOV, cashAccounts: MONEY }))).toEqual(view(profitAndLoss(second, NOV)));
      expect(view(profitAndLoss(second, NOV))).toEqual(view(profitAndLoss(first, NOV)));
    });
  }

  it('keeps the standard accounts whatever it is given, and leaves out what moved no money', () => {
    const l = new Ledger({ companyId: 'c1', accounts: CHART });
    l.post({ date: '2026-11-15', memo: 'Internet', preparedBy: 'u1', lines: [{ account: '6120', debit: kes(10_000) }, { account: '1010', credit: kes(10_000) }] });
    l.post({ date: '2026-11-30', memo: 'Depreciation', preparedBy: 'u1', approvedBy: 'u2', lines: [{ account: '6700', debit: kes(3_000) }, { account: '1505', credit: kes(3_000) }] });
    // Between two of its own accounts: no profit, no cost.
    l.post({ date: '2026-11-16', memo: 'To savings', preparedBy: 'u1', lines: [{ account: SECOND, debit: kes(50_000) }, { account: '1010', credit: kes(50_000) }] });
    const p = profitAndLoss(l, { ...NOV, basis: 'cash', cashAccounts: MONEY });
    expect([...p.byAccount]).toEqual([['6120', kes(10_000)]]);
    expect([...CASH_ACCOUNTS].sort()).toEqual(['1010', '1015', '1020', '1025', '1030', '1035']);
    expect([...CASH_ACCOUNTS].sort()).toEqual(KENYA_SERVICES_CHART.filter((a) => a.statementLine === 'Cash and cash equivalents').map((a) => a.code).sort());
  });
});
