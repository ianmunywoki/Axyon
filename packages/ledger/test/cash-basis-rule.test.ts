import { describe, expect, it } from 'vitest';
import { cashPeriod, cashPosition, hasStock } from '../src/cash-basis.js';
import { KENYA_SERVICES_CHART } from '../src/chart/kenya-services.js';
import { Ledger } from '../src/ledger.js';
import { pettyCashTopUpEntry, pettyCashVoucherEntry } from '../src/petty-cash.js';
import { billEntry, billPaymentEntry, creditNoteEntry, invoiceEntry, paystackSettlementEntry, receiptEntry } from '../src/posting.js';
import { profitabilityBy, profitAndLoss } from '../src/reports.js';
import { payrollEntry, payrollPaymentEntry } from '../src/rules/kenya-payroll.js';
import { capitaliseEntry, disposalEntry } from '../src/assets.js';
import type { LineInput, SourceType } from '../src/types.js';

// The cash-basis rule (AP-026; docs/DECISIONS.md), one case at a time: the independent review's
// hand-worked figures (24 Dec 2026, commit 6164500) and the cases the rule names. The rule over
// thousands of made-up histories is in cash-basis-property.test.ts.

const kes = (n: number) => Math.round(n * 100);
const NOV = { from: '2026-11-01', to: '2026-11-30' };
const DEC = { from: '2026-12-01', to: '2026-12-31' };
const JAN = { from: '2027-01-01', to: '2027-01-31' };
const ALL = { from: '2026-01-01', to: '2027-12-31' };
type P = { from: string; to: string };
type Line = Parameters<typeof creditNoteEntry>[0]['lines'][number];

const book = () => new Ledger({ companyId: 'c1', accounts: KENYA_SERVICES_CHART });
let n = 0;
const post = (l: Ledger, date: string, type: SourceType, lines: LineInput[], documentId?: string) =>
  l.post({ date, memo: 'x', preparedBy: 'u1', approvedBy: 'u2', source: { type, id: `x${++n}`, ...(documentId ? { documentId } : {}) }, lines });
/** Money or paper moved from one account to another. */
const move = (l: Ledger, date: string, debit: string, credit: string, amount: number, documentId?: string, type: SourceType = 'journal') =>
  post(l, date, type, [{ account: debit, debit: kes(amount) }, { account: credit, credit: kes(amount) }], documentId);
const line = (revenueAccount: string, net: number, vat: Line['vat'] = 'standard', division = 'Support'): Line => ({ description: 'Work', net: kes(net), vat, revenueAccount, dimensions: { division } });
const invoice = (l: Ledger, lines: Line[], id = 'i1', date = '2026-11-03') => { const inv = { id, number: id, date, client: 'C1', preparedBy: 'u1', lines }; l.post(invoiceEntry(inv)); return inv; };
const receive = (l: Ledger, date: string, amount: number, id = 'i1') => move(l, date, '1010', '1100', amount, id, 'receipt');
const note = (l: Ledger, date: string, lines: Line[], id = 'cn1', invoiceId = 'i1') => l.post(creditNoteEntry({ id, number: id, date, client: 'C1', invoiceId, lines, preparedBy: 'u1' }));
const refund = (l: Ledger, date: string, amount: number, names?: string) => move(l, date, '1100', '1010', amount, names, 'refund');
const cash = (l: Ledger, p: P = ALL) => Object.fromEntries([...profitAndLoss(l, { ...p, basis: 'cash' }).byAccount].sort().map(([k, v]) => [k, v / 100]));
const loose = (l: Ledger, p: P = ALL) => { const u = profitAndLoss(l, { ...p, basis: 'cash' }).apart!.untraced; return { in: u.in / 100, out: u.out / 100 }; };
const stock = (l: Ledger, p: P = ALL) => profitAndLoss(l, { ...p, basis: 'cash' }).apart!.stock / 100;
const NOTHING = { in: 0, out: 0 };

describe('the reviewer’s cases', () => {
  it('H1: opening balances put right are neither income, cost nor money that can’t be traced', () => {
    const l = book();
    const o = post(l, '2026-11-01', 'opening', [{ account: '1010', debit: kes(500_000) }, { account: '2000', credit: kes(200_000) }, { account: '3000', credit: kes(300_000) }]);
    expect(loose(l)).toEqual(NOTHING);
    l.reverse(o.id, { date: '2026-11-01', by: 'u1', reason: 'Wrong file' });
    post(l, '2026-11-01', 'opening', [{ account: '1100', debit: kes(70_000) }, { account: '1010', credit: kes(20_000) }, { account: '3000', credit: kes(50_000) }]);
    expect([cash(l), loose(l)]).toEqual([{}, NOTHING]);
  });

  it('H2: several refunds naming one invoice use each line once', () => {
    const l = book();
    invoice(l, [line('4000', 50_000), line('4010', 100_000, 'standard', 'Digital')]);
    receive(l, '2026-11-20', 174_000);
    note(l, '2026-11-28', [line('4010', 100_000, 'standard', 'Digital')]);
    expect(cash(l, NOV)).toEqual({ '4000': 50_000, '4010': 100_000 });
    refund(l, '2026-12-05', 58_000, 'i1');
    expect(cash(l, DEC)).toEqual({ '4010': -50_000 });
    refund(l, '2027-01-05', 116_000, 'i1');
    expect(cash(l, JAN)).toEqual({ '4000': -50_000, '4010': -50_000 });
    expect(cash(l)).toEqual({});
    expect(profitabilityBy(l, 'division', { ...ALL, basis: 'cash' }).every((d) => d.revenue === 0)).toBe(true);
    expect(loose(l)).toEqual(NOTHING);

    const m = book();
    invoice(m, [line('4000', 100_000, 'exempt'), line('4010', 100_000)]);
    receive(m, '2026-11-20', 216_000);
    note(m, '2026-11-28', [line('4000', 100_000, 'exempt')]);
    refund(m, '2026-12-05', 100_000, 'i1');
    expect(cash(m)).toEqual({ '4010': 100_000 });
    refund(m, '2027-01-05', 116_000, 'i1');
    expect([cash(m), loose(m)]).toEqual([{}, NOTHING]);
  });

  it('M1: a refund beyond its credit note comes off the rest of the invoice; beyond the invoice, it is shown apart', () => {
    const l = book();
    invoice(l, [line('4000', 100_000), line('4010', 100_000)]);
    receive(l, '2026-11-20', 232_000);
    note(l, '2026-11-28', [line('4010', 100_000)]);
    refund(l, '2026-12-05', 150_000, 'cn1');
    // 82,000 kept is 70,689.66 before VAT, all of it on the line that still stands.
    expect(cash(l)).toEqual({ '4000': 70_689.66 });
    refund(l, '2026-12-06', 90_000, 'cn1');
    expect([cash(l), loose(l)]).toEqual([{}, { in: 0, out: 8_000 }]);
  });

  it('M2 and M3: a mistaken journal put right by the opposite journal shows both ways, never one less the other; a reversal leaves nothing', () => {
    const l = book();
    move(l, '2026-12-01', '1100', '1010', 9_000);
    expect(loose(l)).toEqual({ in: 0, out: 9_000 });
    move(l, '2026-12-02', '1010', '1100', 9_000);
    expect(loose(l)).toEqual({ in: 9_000, out: 9_000 });
    const m = book();
    const wrong = move(m, '2026-11-30', '1100', '1010', 9_000);
    m.reverse(wrong.id, { date: '2026-12-02', by: 'u1', reason: 'Mistake' });
    expect([loose(m), loose(m, NOV), loose(m, DEC)]).toEqual([NOTHING, { in: 0, out: 9_000 }, { in: 0, out: -9_000 }]);
  });

  it('L1: shares add up to the cent', () => {
    const l = book();
    invoice(l, [line('4000', 1, 'exempt'), line('4010', 1, 'exempt'), line('4020', 1, 'exempt')]);
    receive(l, '2026-11-20', 3);
    refund(l, '2026-12-05', 0.5, 'i1');
    const sum = (o: Record<string, number>) => Math.round(Object.values(o).reduce((a, v) => a + v * 100, 0));
    expect(sum(cash(l, DEC))).toBe(-50);
    receive(l, '2027-01-05', 0.5);
    expect(cash(l)).toEqual({ '4000': 1, '4010': 1, '4020': 1 });
  });

  it('P1: salaries and what is owed from them count as they are paid', () => {
    const l = book();
    const totals = { gross: kes(100_000), paye: kes(15_000), nssfEmployee: kes(2_000), nssfEmployer: kes(2_000), shif: kes(2_750), housingLevyEmployee: kes(1_500), housingLevyEmployer: kes(1_500), nita: kes(50), helb: 0, advances: 0, otherDeductions: 0, netPay: kes(78_750) };
    l.post(payrollEntry({ id: 'run', period: '2026-11', date: '2026-11-30', totals, preparedBy: 'u1' }));
    expect(cash(l)).toEqual({});
    const pay = (kind: Parameters<typeof payrollPaymentEntry>[0]['kind'], amount: number, date: string) => l.post(payrollPaymentEntry({ id: `p${++n}`, runId: 'run', period: '2026-11', kind, date, from: 'bank', amount: kes(amount), preparedBy: 'u1' }));
    pay('net_pay', 78_750, '2026-12-01');
    const december = cash(l, DEC);
    expect(Math.round(Object.values(december).reduce((a, v) => a + v * 100, 0))).toBe(kes(78_750));
    pay('paye', 15_000, '2027-01-08');
    pay('nssf', 4_000, '2027-01-08');
    pay('shif', 2_750, '2027-01-08');
    pay('housing_levy', 3_000, '2027-01-08');
    pay('nita', 50, '2027-01-08');
    expect(cash(l)).toEqual({ '6000': 100_000, '6010': 2_000, '6015': 1_500, '6020': 50 });
    expect(loose(l)).toEqual(NOTHING);
  });

  it('P2: a credit note on an unpaid invoice with two rates of VAT: what is paid is the line that still stands', () => {
    const l = book();
    invoice(l, [line('4000', 100_000, 'exempt'), line('4010', 100_000)]);
    note(l, '2026-11-10', [line('4000', 100_000, 'exempt')]);
    receive(l, '2026-11-20', 116_000);
    expect(cash(l)).toEqual({ '4010': 100_000 });
  });

  it('the figures the review agreed', () => {
    const l = book();
    const inv = invoice(l, [line('4010', 100_000)]);
    receive(l, '2026-11-10', 50_000);
    expect(cash(l)).toEqual({ '4010': 43_103.45 });
    const second = l.post(receiptEntry({ id: 'r2', date: '2026-12-10', channel: 'bank', amount: kes(61_000), preparedBy: 'u1' }, inv, { kind: 'full_less_wht', withheldIncomeTax: kes(5_000), withheldVat: 0 }));
    expect(cash(l, DEC)).toEqual({ '4010': 56_896.55 });
    l.reverse(second.id, { date: '2027-01-02', by: 'u1', reason: 'Bounced' });
    expect(cash(l)).toEqual({ '4010': 43_103.45 });

    const over = book();
    const i2 = invoice(over, [line('4010', 100_000)]);
    over.post(receiptEntry({ id: 'r1', date: '2026-11-10', channel: 'bank', amount: kes(120_000), excess: kes(4_000), preparedBy: 'u1' }, i2, { kind: 'overpayment', withheldIncomeTax: 0, withheldVat: 0 }));
    const back = move(over, '2026-12-01', '2025', '1010', 4_000, 'i1', 'refund');
    expect([cash(over), loose(over)]).toEqual([{ '4010': 100_000 }, NOTHING]);
    over.reverse(back.id, { date: '2026-12-02', by: 'u1', reason: 'Bounced' });
    expect([cash(over), loose(over)]).toEqual([{ '4010': 100_000 }, NOTHING]);
  });
});

describe('bills', () => {
  const bill = { id: 'b1', date: '2026-11-04', supplier: 'Net Ltd', supplierPin: 'P051234567B', etimsInvoiceNumber: 'KRA1', supplierResident: true, wht: 'professional' as const, preparedBy: 'u1', lines: [{ description: 'Internet', net: kes(40_000), vat: 'standard' as const, expenseAccount: '6120' }, { description: 'Laptop', net: kes(60_000), vat: 'standard' as const, expenseAccount: '6130' }] };
  it('count without VAT, a supplier’s refund comes off, and a line made an asset stops being a cost', () => {
    const l = book();
    l.post(billEntry(bill).entry);
    l.post(billPaymentEntry(bill, { id: 'p1', date: '2026-11-21', preparedBy: 'u1' }));
    expect(cash(l)).toEqual({ '6120': 40_000, '6130': 60_000 });
    l.post(capitaliseEntry({ id: 'a1', date: '2026-12-01', name: 'Laptop', amount: kes(60_000), toAccount: '1500', fromAccount: '6130', billId: 'b1', preparedBy: 'u1' }));
    expect(cash(l)).toEqual({ '6120': 40_000 });
    // The supplier credits a quarter of the internet, and pays it back a month later.
    post(l, '2026-12-10', 'journal', [{ account: '2000', debit: kes(11_600) }, { account: '6120', credit: kes(10_000) }, { account: '1160', credit: kes(1_600) }], 'b1');
    expect(cash(l)).toEqual({ '6120': 40_000 });
    move(l, '2027-01-04', '1010', '2000', 11_600, 'b1', 'refund');
    expect([cash(l, JAN), cash(l), loose(l)]).toEqual([{ '6120': -10_000 }, { '6120': 30_000 }, NOTHING]);
  });
});

describe('what is never income or cost', () => {
  it('loans, owners, assets, tax paid to KRA, transfers, advances, depreciation, bad debts and unpaid items', () => {
    const l = book();
    move(l, '2026-11-01', '1010', '2300', 900_000);
    move(l, '2026-11-01', '1010', '3000', 100_000);
    move(l, '2026-11-02', '2400', '1010', 5_000);
    move(l, '2026-11-02', '1500', '1010', 80_000);
    move(l, '2026-11-03', '2105', '1010', 16_000);
    move(l, '2026-11-03', '2110', '1010', 1_000);
    move(l, '2026-11-03', '8000', '1010', 7_000);
    move(l, '2026-11-04', '1020', '1010', 3_000);
    move(l, '2026-11-05', '1120', '1010', 2_000);
    move(l, '2026-11-30', '6700', '1505', 4_000);
    move(l, '2026-11-30', '6800', '1105', 4_500);
    move(l, '2026-11-30', '6100', '2010', 30_000);
    l.post(disposalEntry({ id: 'd1', date: '2026-12-05', name: 'Van', cost: kes(80_000), accumulated: kes(4_000), catchUp: kes(1_000), accounts: { asset: '1500', accumulated: '1505', expense: '6700' }, proceeds: kes(90_000), vat: 'standard', channel: 'bank', preparedBy: 'u1' }).entry);
    expect([cash(l), loose(l)]).toEqual([{}, NOTHING]);
  });

  it('a loan repayment counts its interest alone, and an advance its salary when it is taken back', () => {
    const l = book();
    post(l, '2026-11-20', 'journal', [{ account: '2300', debit: kes(9_000) }, { account: '7000', debit: kes(1_000) }, { account: '1010', credit: kes(10_000) }]);
    move(l, '2026-11-05', '1120', '1010', 2_000);
    const totals = { gross: kes(10_000), paye: 0, nssfEmployee: 0, nssfEmployer: 0, shif: 0, housingLevyEmployee: 0, housingLevyEmployer: 0, nita: 0, helb: 0, advances: kes(2_000), otherDeductions: 0, netPay: kes(8_000) };
    l.post(payrollEntry({ id: 'run', period: '2026-11', date: '2026-11-30', totals, preparedBy: 'u1' }));
    expect(cash(l)).toEqual({ '6000': 2_000, '7000': 1_000 });
  });
});

describe('money that names no document', () => {
  it('counts by its own income and cost lines, and only the part that is paid', () => {
    const l = book();
    l.post(pettyCashTopUpEntry({ id: 't1', date: '2026-11-01', box: 'Office', from: 'bank', amount: kes(5_000), preparedBy: 'u1' }));
    l.post(pettyCashVoucherEntry({ id: 'v1', number: 'PCV1', date: '2026-11-02', box: 'Office', payee: 'Shop', description: 'Tea', expenseAccount: '6040', amount: kes(1_160), vat: kes(160), etimsInvoiceNumber: 'K1', supplierPin: 'P051234567A', preparedBy: 'u1' }));
    l.post(paystackSettlementEntry({ id: 's1', date: '2026-11-03', gross: kes(1_000), fee: kes(29), net: kes(971), preparedBy: 'u1' }));
    // Rent of 100,000: 40,000 paid, the rest owed.
    post(l, '2026-11-04', 'journal', [{ account: '6100', debit: kes(100_000) }, { account: '1010', credit: kes(40_000) }, { account: '2010', credit: kes(60_000) }]);
    expect([cash(l), loose(l)]).toEqual([{ '6040': 1_000, '6100': 40_000, '6320': 29 }, NOTHING]);
    // The rest, paid by a journal that says only "owed": it can't be tied to the rent.
    move(l, '2026-12-04', '2010', '1010', 60_000);
    expect([cash(l, DEC), loose(l)]).toEqual([{}, { in: 0, out: 60_000 }]);
  });

  it('money not yet identified is shown apart until someone says what it was', () => {
    const l = book();
    invoice(l, [line('4010', 100_000)]);
    move(l, '2026-11-10', '1010', '2030', 121_800, undefined, 'other_receipt');
    expect([cash(l), loose(l)]).toEqual([{}, { in: 121_800, out: 0 }]);
    move(l, '2026-12-01', '2030', '1100', 116_000, 'i1', 'receipt');
    post(l, '2026-12-02', 'other_receipt', [{ account: '2030', debit: kes(5_800) }, { account: '4590', credit: kes(5_000) }, { account: '2100', credit: kes(800) }]);
    expect([cash(l, DEC), loose(l)]).toEqual([{ '4010': 100_000, '4590': 5_000 }, NOTHING]);
  });

  it('goods bought for stock, a prepayment and a client’s old balance are shown apart, or known never to be income', () => {
    const l = book();
    post(l, '2026-10-31', 'opening', [{ account: '1100', debit: kes(50_000) }, { account: '3400', credit: kes(50_000) }], 'old');
    l.post({ date: '2026-10-31', memo: 'Brought forward', preparedBy: 'u1', source: { type: 'opening', id: 'old', documentId: 'old' }, lines: [{ account: '1100', debit: kes(10_000) }, { account: '3400', credit: kes(10_000) }] });
    const old = receive(l, '2026-11-05', 10_000, 'old');
    l.reverse(old.id, { date: '2026-11-06', by: 'u1', reason: 'Wrong client' });
    receive(l, '2026-11-07', 10_000, 'old');
    expect([cash(l), loose(l)]).toEqual([{}, NOTHING]);
    move(l, '2026-11-08', '1200', '1010', 30_000);
    move(l, '2026-11-08', '1130', '1010', 12_000);
    move(l, '2026-11-30', '5050', '1200', 20_000, undefined, 'stock');
    expect([cash(l), loose(l), stock(l)]).toEqual([{}, { in: 0, out: 12_000 }, 30_000]);
  });

  it('H3: goods bought one month and sold the next: no cost in the result, what was paid for stock apart, and the company known to hold stock', () => {
    const l = book();
    expect(hasStock(l, '2026-12-31')).toBe(false);
    const bill = { id: 'b9', date: '2026-10-05', supplier: 'S', supplierPin: 'P051234567B', etimsInvoiceNumber: 'K', supplierResident: true, wht: 'none' as const, preparedBy: 'u1', lines: [{ description: 'Goods', net: kes(600_000), vat: 'standard' as const, expenseAccount: '2005' }, { description: 'Delivery', net: kes(10_000), vat: 'standard' as const, expenseAccount: '6400' }] };
    move(l, '2026-10-04', '1200', '2005', 600_000, undefined, 'stock');
    l.post(billEntry(bill).entry);
    expect(stock(l)).toBe(0);
    move(l, '2026-10-20', '2000', '1010', 353_800, 'b9', 'bill_payment');
    // Half paid: half of the goods and half of the delivery.
    expect([cash(l), stock(l)]).toEqual([{ '6400': 5_000 }, 300_000]);
    move(l, '2026-11-02', '2000', '1010', 353_800, 'b9', 'bill_payment');
    invoice(l, [line('4050', 1_000_000)], 'i9', '2026-11-05');
    move(l, '2026-11-05', '5050', '1200', 600_000, undefined, 'stock');
    receive(l, '2026-11-20', 1_160_000, 'i9');
    expect([cash(l, NOV), stock(l, NOV), loose(l)]).toEqual([{ '4050': 1_000_000, '6400': 5_000 }, 300_000, NOTHING]);
    expect([hasStock(l, '2026-10-03'), hasStock(l, '2026-10-04'), hasStock(l, '2027-01-31')]).toEqual([false, true, true]);
  });

  it('lists the entries behind each untraced figure, and they add up to it', () => {
    const l = book();
    invoice(l, [line('4010', 100)]);
    receive(l, '2026-11-10', 116);
    refund(l, '2026-11-11', 126, 'i1');
    move(l, '2026-11-12', '2000', '1010', 40);
    move(l, '2026-11-13', '1010', '1100', 25);
    move(l, '2026-11-14', '1010', '2300', 1_000);
    const p = cashPeriod(l, NOV.from, NOV.to);
    expect(p.untraced.entries.map((u) => [u.side, u.amount / 100, u.entry.date])).toEqual([['out', 10, '2026-11-11'], ['out', 40, '2026-11-12'], ['in', 25, '2026-11-13']]);
    expect([p.untraced.in / 100, p.untraced.out / 100, p.moneyIn / 100]).toEqual([25, 50, 1_141]);
  });

  it('a credit given to a client is not the company’s until it is used', () => {
    const l = book();
    invoice(l, [line('4010', 100_000)]);
    receive(l, '2026-11-10', 116_000);
    note(l, '2026-11-12', [line('4010', 50_000)]);
    move(l, '2026-12-01', '1100', '2025', 58_000, 'i1', 'credit_applied');
    expect(cash(l, DEC)).toEqual({ '4010': -50_000 });
    invoice(l, [line('4020', 50_000)], 'i2', '2026-12-10');
    move(l, '2027-01-05', '2025', '1100', 58_000, 'i2', 'credit_applied');
    expect([cash(l, JAN), cash(l), loose(l)]).toEqual([{ '4020': 50_000 }, { '4010': 50_000, '4020': 50_000 }, NOTHING]);
  });
});

it('gives the same figures however the days are cut, and never moves accrual', () => {
  const l = book();
  invoice(l, [line('4000', 33.33), line('4010', 66.67, 'exempt')]);
  for (const [d, a] of [['2026-11-05', 10.01], ['2026-11-19', 20.02], ['2026-12-03', 7.77]] as const) receive(l, d, a);
  const days = Array.from({ length: 61 }, (_, i) => new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10));
  const cut = new Map<string, number>();
  for (const d of days) for (const x of cashPeriod(l, d, d).lines) cut.set(x.account, (cut.get(x.account) ?? 0) + x.net);
  const whole = new Map<string, number>();
  for (const x of cashPosition(l, '2026-12-31').lines) whole.set(x.account, (whole.get(x.account) ?? 0) + x.net);
  expect([...cut].sort()).toEqual([...whole].sort());
  expect(profitAndLoss(l, ALL).revenue).toBe(kes(100));
  expect(profitAndLoss(l, ALL).apart).toBeNull();
});
