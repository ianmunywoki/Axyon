import { describe, expect, it } from 'vitest';
import { KENYA_SERVICES_CHART } from '../src/chart/kenya-services.js';
import { Ledger } from '../src/ledger.js';
import { billEntry, billPaymentEntry, creditNoteEntry, invoiceEntry, receiptEntry } from '../src/posting.js';
import { profitabilityBy, profitAndLoss } from '../src/reports.js';
import type { SourceType } from '../src/types.js';

// Money paid back, on the cash basis (AP-026): it lowers income, or a cost, in the period it is paid
// back, without its VAT, on the accounts of the document it names. With no document: on its own.

const kes = (n: number) => n * 100;
const NOV = { from: '2026-11-01', to: '2026-11-30' };
const DEC = { from: '2026-12-01', to: '2026-12-31' };
const BOTH = { from: NOV.from, to: DEC.to };
const web = { description: 'Website', net: kes(100_000), vat: 'standard' as const, revenueAccount: '4010', dimensions: { division: 'Digital' } };
const care = { description: 'Support', net: kes(50_000), vat: 'standard' as const, revenueAccount: '4000', dimensions: { division: 'Support' } };
const inv = { id: 'i1', number: 'INV-1', date: '2026-11-03', client: 'C1', preparedBy: 'u1', lines: [web, care] };
const bill = { id: 'b1', date: '2026-11-04', supplier: 'Net Ltd', supplierPin: 'P051234567B', etimsInvoiceNumber: 'KRA1', supplierResident: true, wht: 'none' as const, preparedBy: 'u1', lines: [{ description: 'Internet', net: kes(40_000), vat: 'standard' as const, expenseAccount: '6120' }] };

const start = () => {
  const l = new Ledger({ companyId: 'c1', accounts: KENYA_SERVICES_CHART });
  l.post(invoiceEntry(inv));
  l.post(receiptEntry({ id: 'r1', date: '2026-11-20', channel: 'bank', amount: kes(174_000), preparedBy: 'u1' }, inv));
  return l;
};
const note = (l: Ledger, id: string, date: string, lines: typeof inv.lines) => l.post(creditNoteEntry({ id, number: id, date, client: 'C1', invoiceId: 'i1', lines, preparedBy: 'u1' }));
const move = (l: Ledger, date: string, debit: string, credit: string, amount: number, documentId?: string, type: SourceType = 'refund') =>
  l.post({ date, memo: 'Refund', preparedBy: 'u1', approvedBy: 'u2', source: { type, id: `${type}-${l.journal.length}`, ...(documentId ? { documentId } : {}) }, lines: [{ account: debit, debit: amount }, { account: credit, credit: amount }] });
const accounts = (l: Ledger, p: { from: string; to: string }, basis: 'cash' | 'accrual' = 'cash') => Object.fromEntries([...profitAndLoss(l, { ...p, basis }).byAccount].filter(([, v]) => v).sort());
const apart = (l: Ledger, p = DEC) => profitAndLoss(l, { ...p, basis: 'cash' }).untracedRefunds;

describe('money paid back to a client, on the cash basis', () => {
  it('comes off the income it was, without VAT, when it is paid: two periods add up to what was kept', () => {
    for (const names of ['cn1', 'i1']) {
      const l = start();
      note(l, 'cn1', '2026-11-28', [web]);
      // Credited in November, paid back in December.
      expect(accounts(l, NOV)).toEqual({ '4000': kes(50_000), '4010': kes(100_000) });
      move(l, '2026-12-05', '1100', '1010', kes(116_000), names);
      expect(accounts(l, NOV), names).toEqual({ '4000': kes(50_000), '4010': kes(100_000) });
      expect(accounts(l, DEC), names).toEqual({ '4010': -kes(100_000) });
      // Kept: 174,000 in less 116,000 back is 58,000, of which 8,000 is VAT.
      expect(profitAndLoss(l, { ...BOTH, basis: 'cash' }).revenue).toBe(kes(50_000));
      expect(profitAndLoss(l, { ...NOV, basis: 'cash' }).revenue + profitAndLoss(l, { ...DEC, basis: 'cash' }).revenue).toBe(kes(50_000));
      expect(apart(l)).toEqual({ clients: 0, suppliers: 0 });
      expect(profitabilityBy(l, 'division', { ...DEC, basis: 'cash' })).toEqual([{ key: 'Support', revenue: 0, directCost: 0, margin: 0 }, { key: 'Digital', revenue: -kes(100_000), directCost: 0, margin: -kes(100_000) }]);
    }
  });

  it('counts part of a refund in part, and what goes beyond the credit notes against the invoice', () => {
    const l = start();
    note(l, 'cn1', '2026-11-28', [web]);
    move(l, '2026-12-05', '1100', '1010', kes(29_000), 'i1');
    expect(accounts(l, DEC)).toEqual({ '4010': -kes(25_000) });
    // Paid back before its credit note was written: the invoice says what it was, in proportion.
    const early = start();
    move(early, '2026-12-05', '1100', '1010', kes(17_400), 'i1');
    note(early, 'cn1', '2026-12-20', [web]);
    expect(accounts(early, DEC)).toEqual({ '4000': -kes(5_000), '4010': -kes(10_000) });
    const beyond = start();
    note(beyond, 'cn1', '2026-11-28', [{ ...web, net: kes(20_000) }]);
    move(beyond, '2026-12-05', '1100', '1010', kes(23_200) + kes(17_400), 'i1');
    expect(accounts(beyond, DEC)).toEqual({ '4000': -kes(5_000), '4010': -kes(30_000) });
  });

  it('works when the credit note was held as the client’s credit, but never for an overpayment, which was never income', () => {
    const l = start();
    note(l, 'cn1', '2026-11-28', [web]);
    move(l, '2026-11-28', '1100', '2025', kes(116_000), undefined, 'journal');
    move(l, '2026-12-05', '2025', '1010', kes(116_000), 'cn1');
    expect(accounts(l, DEC)).toEqual({ '4010': -kes(100_000) });
    for (const names of ['i1', undefined]) {
      const over = start();
      move(over, '2026-11-21', '1010', '2025', kes(5_000), undefined, 'other_receipt');
      move(over, '2026-12-05', '2025', '1010', kes(5_000), names);
      expect(accounts(over, DEC)).toEqual({});
      expect(apart(over)).toEqual({ clients: 0, suppliers: 0 });
    }
  });

  it('gives the income back when the refund itself is reversed', () => {
    const l = start();
    note(l, 'cn1', '2026-11-28', [web]);
    const r = move(l, '2026-11-29', '1100', '1010', kes(116_000), 'cn1');
    l.reverse(r.id, { date: '2026-12-03', by: 'u1', reason: 'Bounced' });
    expect(accounts(l, NOV)).toEqual({ '4000': kes(50_000) });
    expect(accounts(l, DEC)).toEqual({ '4010': kes(100_000) });
  });

  it('changes nothing for a credit note on an unpaid invoice', () => {
    const l = new Ledger({ companyId: 'c1', accounts: KENYA_SERVICES_CHART });
    l.post(invoiceEntry(inv));
    note(l, 'cn1', '2026-11-28', [web]);
    expect(accounts(l, BOTH)).toEqual({});
  });
});

describe('money paid back by a supplier, on the cash basis', () => {
  it('comes off the cost, without VAT, when it arrives', () => {
    const l = start();
    l.post(billEntry(bill).entry);
    l.post(billPaymentEntry(bill, { id: 'p1', date: '2026-11-21', preparedBy: 'u1' }));
    move(l, '2026-12-05', '1010', '2000', kes(11_600), 'b1');
    expect(accounts(l, DEC)).toEqual({ '6120': -kes(10_000) });
    expect(profitAndLoss(l, { ...BOTH, basis: 'cash' }).operatingExpenses).toBe(kes(30_000));
  });
});

describe('money paid back that names no document', () => {
  it('stands on its own, in no total, and comes off again if it is reversed', () => {
    const l = start();
    const a = move(l, '2026-12-05', '1100', '1010', kes(11_600), undefined, 'journal');
    move(l, '2026-12-06', '1010', '2000', kes(2_320), undefined, 'journal');
    move(l, '2026-12-07', '1100', '1010', kes(1_000), 'brought-forward');
    expect(accounts(l, DEC)).toEqual({});
    expect(apart(l)).toEqual({ clients: kes(12_600), suppliers: kes(2_320) });
    expect(apart(l, NOV)).toEqual({ clients: 0, suppliers: 0 });
    l.reverse(a.id, { date: '2026-12-08', by: 'u1', reason: 'Twice' });
    expect(apart(l)).toEqual({ clients: kes(1_000), suppliers: kes(2_320) });
  });

  it('is not mistaken for a payment taken back, a bill paid by journal, or opening balances', () => {
    const l = new Ledger({ companyId: 'c1', accounts: KENYA_SERVICES_CHART });
    // A client's payment on an invoice from before Axyon, then reversed.
    const paid = l.post(receiptEntry({ id: 'r9', date: '2026-12-02', channel: 'bank', amount: kes(174_000), preparedBy: 'u1' }, { ...inv, id: 'old' }));
    l.reverse(paid.id, { date: '2026-12-03', by: 'u1', reason: 'Wrong client' });
    move(l, '2026-12-04', '2000', '1010', kes(500), undefined, 'journal');
    move(l, '2026-12-04', '1010', '1100', kes(700), undefined, 'journal');
    move(l, '2026-12-04', '1100', '1010', kes(900), undefined, 'opening');
    expect(apart(l)).toEqual({ clients: 0, suppliers: 0 });
  });
});

it('never moves accrual figures: income falls with the credit note, whatever is paid back', () => {
  const l = start();
  note(l, 'cn1', '2026-11-28', [web]);
  const before = [NOV, DEC].map((p) => accounts(l, p, 'accrual'));
  expect(before).toEqual([{ '4000': kes(50_000) }, {}]);
  move(l, '2026-12-05', '1100', '1010', kes(116_000), 'cn1');
  move(l, '2026-12-06', '1100', '1010', kes(1_000), undefined, 'journal');
  expect([NOV, DEC].map((p) => accounts(l, p, 'accrual'))).toEqual(before);
  expect(profitAndLoss(l, DEC).untracedRefunds).toEqual({ clients: 0, suppliers: 0 });
});
