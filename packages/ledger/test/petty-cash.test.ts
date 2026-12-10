import { describe, expect, it } from 'vitest';
import {
  cashCountEntry,
  expenseClaimPaymentEntry,
  KENYA_SERVICES_CHART,
  Ledger,
  LedgerError,
  maxVatIn,
  pettyCashTopUpEntry,
  pettyCashVoucherEntry,
  profitAndLoss,
  rulesFor,
} from '../src/index.js';

const ledger = () => new Ledger({ companyId: 'radd', accounts: KENYA_SERVICES_CHART, now: () => '2026-12-10T00:00:00Z' });
const net = (e: { lines: { account: string; debit?: number; credit?: number }[] }) =>
  Object.fromEntries(e.lines.map((l) => [l.account, (l.debit ?? 0) - (l.credit ?? 0)]));
const voucher = { id: 'v1', number: 'PCV-2026-0001', date: '2026-12-03', box: 'Office', payee: 'Naivas', description: 'Paper', expenseAccount: '6900', amount: 116_000, vat: 0, preparedBy: 'u1' };

describe('petty cash postings', () => {
  it('a voucher: expense and input VAT out of petty cash, balanced', () => {
    expect(net(pettyCashVoucherEntry(voucher))).toEqual({ '6900': 116_000, '1030': -116_000 });
    const withVat = pettyCashVoucherEntry({ ...voucher, vat: 16_000, etimsInvoiceNumber: 'KRA001', supplierPin: 'P051234567A' });
    expect(net(withVat)).toEqual({ '6900': 100_000, '1160': 16_000, '1030': -116_000 });
    expect(withVat.source).toEqual({ type: 'petty_cash', id: 'v1' });
    expect(() => ledger().post(withVat)).not.toThrow();
  });

  it('refuses VAT without eTIMS and PIN, or more VAT than the amount holds', () => {
    const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as LedgerError).code; } return null; };
    expect(code(() => pettyCashVoucherEntry({ ...voucher, vat: 16_000 }))).toBe('VAT_NEEDS_ETIMS');
    expect(code(() => pettyCashVoucherEntry({ ...voucher, vat: 16_000, etimsInvoiceNumber: 'KRA001' }))).toBe('VAT_NEEDS_ETIMS');
    expect(code(() => pettyCashVoucherEntry({ ...voucher, vat: 16_001, etimsInvoiceNumber: 'KRA001', supplierPin: 'P051234567A' }))).toBe('INVALID_VAT');
    expect(code(() => pettyCashVoucherEntry({ ...voucher, vat: 116_000, etimsInvoiceNumber: 'KRA001', supplierPin: 'P051234567A' }))).toBe('INVALID_VAT');
    expect(code(() => pettyCashVoucherEntry({ ...voucher, amount: 0 }))).toBe('INVALID_AMOUNT');
    expect(maxVatIn(116_000, rulesFor('2026-12-03'))).toBe(16_000);
    expect(maxVatIn(100, rulesFor('2026-12-03'))).toBe(14);
  });

  it('a top-up is a transfer from the bank or M-Pesa', () => {
    const e = pettyCashTopUpEntry({ id: 't1', date: '2026-12-01', box: 'Office', from: 'mpesa', amount: 500_000, preparedBy: 'u1' });
    expect(net(e)).toEqual({ '1030': 500_000, '1020': -500_000 });
    expect(e.source.type).toBe('transfer');
  });

  it('a count difference goes to cash over and short, either way', () => {
    const short = cashCountEntry({ id: 'k1', date: '2026-12-09', box: 'Office', difference: -5_000, reason: 'Coins', preparedBy: 'u1', approvedBy: 'u2' });
    expect(net(short)).toEqual({ '6330': 5_000, '1030': -5_000 });
    const over = cashCountEntry({ id: 'k2', date: '2026-12-09', box: 'Office', difference: 2_000, reason: 'Change', preparedBy: 'u1' });
    expect(net(over)).toEqual({ '6330': -2_000, '1030': 2_000 });
    expect(() => cashCountEntry({ id: 'k3', date: '2026-12-09', box: 'Office', difference: 0, reason: '', preparedBy: 'u1' })).toThrow(LedgerError);
    // Nobody approves their own count.
    expect(() => ledger().post({ ...short, approvedBy: 'u1' })).toThrow(/approve their own/);
  });

  it('paying a claim posts each expense and the payment, tagged with the person', () => {
    const e = expenseClaimPaymentEntry({
      id: 'c1', number: 'CLM-2026-0001', date: '2026-12-05', claimant: 'Amina', from: 'petty_cash', preparedBy: 'u1', approvedBy: 'u2',
      lines: [{ description: 'Fare', account: '5040', amount: 40_000 }, { description: 'Lunch', account: '6410', amount: 120_000 }],
    });
    expect(net(e)).toEqual({ '5040': 40_000, '6410': 120_000, '1030': -160_000 });
    expect(e.lines.every((l) => l.dimensions?.person === 'Amina')).toBe(true);
    expect(() => ledger().post(e)).not.toThrow();
    expect(() => expenseClaimPaymentEntry({ id: 'c', number: 'n', date: '2026-12-05', claimant: 'A', from: 'cash' as 'bank', preparedBy: 'u', lines: [{ description: 'x', account: '6400', amount: 1 }] })).toThrow(LedgerError);
  });

  it('refuses postings into a locked period', () => {
    const l = ledger();
    l.lockThrough('2026-11-30');
    expect(() => l.post({ ...pettyCashVoucherEntry(voucher), date: '2026-11-30' })).toThrow(/locked/);
  });

  it('a voided voucher drops out of cash-basis profit, as it does from accrual', () => {
    const l = ledger();
    l.post(pettyCashTopUpEntry({ id: 't1', date: '2026-12-01', box: 'Office', from: 'bank', amount: 500_000, preparedBy: 'u1' }));
    const v = l.post(pettyCashVoucherEntry(voucher));
    const opts = { from: '2026-12-01', to: '2026-12-31' };
    expect(profitAndLoss(l, { ...opts, basis: 'cash' }).operatingExpenses).toBe(116_000);
    l.reverse(v.id, { date: '2026-12-03', by: 'u1', reason: 'Paid twice' });
    expect(profitAndLoss(l, { ...opts, basis: 'accrual' }).operatingExpenses).toBe(0);
    expect(profitAndLoss(l, { ...opts, basis: 'cash' }).operatingExpenses).toBe(0);
  });
});
