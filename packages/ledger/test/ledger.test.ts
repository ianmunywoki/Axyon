import { describe, expect, it } from 'vitest';
import {
  KENYA_SERVICES_CHART,
  Ledger,
  LedgerError,
  billEntry,
  billPaymentEntry,
  invoiceEntry,
  invoiceTotals,
  kes,
  matchReceipt,
  paystackSettlementEntry,
  profitAndLoss,
  profitabilityBy,
  receiptEntry,
  rulesFor,
  trialBalance,
  whtCertificateEntry,
  accountsForFramework,
  addWorkingDays,
  withholdingTaxDueDate,
  type Bill,
  type Invoice,
} from '../src/index.js';

const newLedger = () =>
  new Ledger({ companyId: 'radd', accounts: KENYA_SERVICES_CHART, approvalThreshold: kes(20_000), now: () => '2026-11-19T00:00:00Z' });

const expectCode = (fn: () => unknown, code: string) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(LedgerError);
    expect((e as LedgerError).code).toBe(code);
    return;
  }
  throw new Error(`Expected LedgerError ${code}`);
};

const consultingInvoice: Invoice = {
  id: 'inv-94',
  number: 'INV-2026-0094',
  date: '2026-11-03',
  client: 'Client B Bank',
  preparedBy: 'ian',
  lines: [
    { description: 'Security assessment', net: kes(500_000), vat: 'standard', revenueAccount: '4010', dimensions: { division: 'Cybersecurity', service: 'Assessment' } },
  ],
};

describe('posting rules the ledger enforces', () => {
  it('posts a balanced manual journal and freezes it', () => {
    const ledger = newLedger();
    const entry = ledger.post({
      date: '2026-11-01',
      memo: 'Owner capital',
      preparedBy: 'ian',
      lines: [
        { account: '1010', debit: kes(10_000) },
        { account: '3000', credit: kes(10_000) },
      ],
    });
    expect(entry.seq).toBe(1);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.lines[0])).toBe(true);
    expect(ledger.balance('1010')).toBe(kes(10_000));
  });

  it('rejects unbalanced entries', () => {
    expectCode(
      () =>
        newLedger().post({
          date: '2026-11-01',
          memo: 'x',
          preparedBy: 'ian',
          lines: [
            { account: '1010', debit: 100 },
            { account: '3000', credit: 99 },
          ],
        }),
      'UNBALANCED',
    );
  });

  it('rejects lines with both or neither side, negatives, fractions and unknown accounts', () => {
    const ledger = newLedger();
    const base = { date: '2026-11-01', memo: 'x', preparedBy: 'ian' };
    expectCode(() => ledger.post({ ...base, lines: [{ account: '1010', debit: 100, credit: 100 }, { account: '3000', credit: 0 }] }), 'INVALID_LINE');
    expectCode(() => ledger.post({ ...base, lines: [{ account: '1010', debit: -100 }, { account: '3000', credit: -100 }] }), 'INVALID_LINE');
    expectCode(() => ledger.post({ ...base, lines: [{ account: '1010', debit: 10.5 }, { account: '3000', credit: 10.5 }] }), 'INVALID_AMOUNT');
    expectCode(() => ledger.post({ ...base, lines: [{ account: '9999', debit: 100 }, { account: '3000', credit: 100 }] }), 'UNKNOWN_ACCOUNT');
    expectCode(() => ledger.post({ ...base, lines: [{ account: '1010', debit: 100 }] }), 'TOO_FEW_LINES');
    expectCode(() => ledger.post({ ...base, date: '19/11/2026', lines: [{ account: '1010', debit: 1 }, { account: '3000', credit: 1 }] }), 'INVALID_DATE');
  });

  it('requires a second person for large manual journals and blocks self-approval', () => {
    const ledger = newLedger();
    const input = {
      date: '2026-11-30',
      memo: 'November depreciation',
      preparedBy: 'finance-manager',
      lines: [
        { account: '6700', debit: kes(45_000), dimensions: { division: 'Managed Services' } },
        { account: '1505', credit: kes(45_000), dimensions: { division: 'Managed Services' } },
      ],
    };
    expectCode(() => ledger.post(input), 'APPROVAL_REQUIRED');
    expectCode(() => ledger.post({ ...input, approvedBy: 'finance-manager' }), 'SELF_APPROVAL');
    expect(ledger.post({ ...input, approvedBy: 'ian' }).approvedBy).toBe('ian');
  });

  it('locks periods and corrects mistakes only by reversal', () => {
    const ledger = newLedger();
    const wrong = ledger.post({
      date: '2026-10-15',
      memo: 'Rent posted to the wrong account',
      preparedBy: 'ian',
      lines: [
        { account: '6120', debit: kes(5_000) },
        { account: '1010', credit: kes(5_000) },
      ],
    });
    ledger.lockThrough('2026-10-31');
    expectCode(() => ledger.post({ date: '2026-10-20', memo: 'late', preparedBy: 'ian', lines: [{ account: '6100', debit: 1 }, { account: '1010', credit: 1 }] }), 'PERIOD_LOCKED');
    expectCode(() => ledger.reverse(wrong.id, { date: '2026-10-31', by: 'ian', reason: 'wrong account' }), 'PERIOD_LOCKED');
    expectCode(() => ledger.lockThrough('2026-09-30'), 'PERIOD_LOCKED');

    const reversal = ledger.reverse(wrong.id, { date: '2026-11-01', by: 'ian', reason: 'wrong account' });
    expect(reversal.reversalOf).toBe(wrong.id);
    expect(ledger.balance('6120')).toBe(0);
    expect(ledger.journal).toHaveLength(2);
    expectCode(() => ledger.reverse(wrong.id, { date: '2026-11-02', by: 'ian', reason: 'again' }), 'ALREADY_REVERSED');
    expectCode(() => ledger.reverse(reversal.id, { date: '2026-11-02', by: 'ian', reason: 'undo' }), 'CANNOT_REVERSE_REVERSAL');
  });
});

describe('Kenyan sales, withholding and payments', () => {
  it('invoices with 16% VAT', () => {
    const totals = invoiceTotals(consultingInvoice);
    expect(totals).toEqual({ net: kes(500_000), vat: kes(80_000), gross: kes(580_000) });
    const ledger = newLedger();
    ledger.post(invoiceEntry(consultingInvoice));
    expect(ledger.balance('1100')).toBe(kes(580_000));
    expect(ledger.balance('2100')).toBe(-kes(80_000));
    expect(ledger.balance('4010', { dimensions: { division: 'Cybersecurity' } })).toBe(-kes(500_000));
  });

  it('recognises a payment of gross less 5% withholding tax as paid in full, with WHT on the amount before VAT', () => {
    const match = matchReceipt(kes(555_000), consultingInvoice);
    expect(match).toEqual({ kind: 'full_less_wht', withheldIncomeTax: kes(25_000), withheldVat: 0 });

    const ledger = newLedger();
    ledger.post(invoiceEntry(consultingInvoice));
    ledger.post(receiptEntry({ id: 'rcpt-1', date: '2026-11-18', channel: 'bank', amount: kes(555_000), preparedBy: 'ian' }, consultingInvoice, match));
    expect(ledger.balance('1100')).toBe(0);
    expect(ledger.balance('1145')).toBe(kes(25_000));

    ledger.post(whtCertificateEntry({ id: 'cert-1', date: '2026-11-25', amount: kes(25_000), client: 'Client B Bank', preparedBy: 'ian' }));
    expect(ledger.balance('1145')).toBe(0);
    expect(ledger.balance('1140')).toBe(kes(25_000));
  });

  it('handles government clients deducting 5% WHT and 2% withholding VAT', () => {
    const match = matchReceipt(kes(580_000 - 25_000 - 10_000), consultingInvoice);
    expect(match).toEqual({ kind: 'full_less_wht_and_whvat', withheldIncomeTax: kes(25_000), withheldVat: kes(10_000) });
  });

  it('treats an unexplained short payment as partial', () => {
    expect(matchReceipt(kes(300_000), consultingInvoice).kind).toBe('partial');
    expect(matchReceipt(kes(600_000), consultingInvoice).kind).toBe('overpayment');
  });

  it('records Paystack sales in full and fees as an expense', () => {
    const ledger = newLedger();
    const inv: Invoice = { ...consultingInvoice, id: 'inv-96', number: 'INV-2026-0096', client: 'Client E', lines: [{ description: 'Website care', net: kes(100_000), vat: 'zero', revenueAccount: '4000' }] };
    ledger.post(invoiceEntry(inv));
    ledger.post(receiptEntry({ id: 'rcpt-ps', date: '2026-11-16', channel: 'paystack', amount: kes(100_000), preparedBy: 'system' }, inv));
    ledger.post(paystackSettlementEntry({ id: 'stl-1', date: '2026-11-17', gross: kes(100_000), fee: kes(1_500), net: kes(98_500), preparedBy: 'system' }));
    expect(ledger.balance('1025')).toBe(0);
    expect(ledger.balance('1010')).toBe(kes(98_500));
    expect(ledger.balance('6320')).toBe(kes(1_500));
    expect(ledger.balance('4000')).toBe(-kes(100_000));
    expectCode(() => paystackSettlementEntry({ id: 's', date: '2026-11-17', gross: 100, fee: 2, net: 99, preparedBy: 'x' }), 'SETTLEMENT_MISMATCH');
  });
});

describe('Kenyan purchases and eTIMS', () => {
  const consultantBill: Bill = {
    id: 'bill-1',
    date: '2026-11-10',
    supplier: 'J. Otieno',
    supplierPin: 'A012990000K',
    etimsInvoiceNumber: 'KRA-0293999',
    supplierResident: true,
    wht: 'professional',
    preparedBy: 'ian',
    lines: [{ description: 'Penetration testing', net: kes(60_000), vat: 'standard', expenseAccount: '5010', dimensions: { division: 'Cybersecurity', project: 'P-214' } }],
  };

  it('claims input VAT on a valid eTIMS bill and withholds 5% on payment', () => {
    const ledger = newLedger();
    const { entry, flags } = billEntry(consultantBill);
    expect(flags).toEqual([]);
    ledger.post(entry);
    expect(ledger.balance('1160')).toBe(kes(9_600));
    expect(ledger.balance('2000')).toBe(-kes(69_600));

    ledger.post(billPaymentEntry(consultantBill, { id: 'pay-1', date: '2026-11-20', preparedBy: 'fm', approvedBy: 'ian' }));
    expect(ledger.balance('2000')).toBe(0);
    expect(ledger.balance('2110')).toBe(-kes(3_000));
    expect(ledger.balance('1010')).toBe(-kes(66_600));
  });

  it('flags a bill with no eTIMS number and keeps its VAT in the cost', () => {
    const { entry, flags } = billEntry({ ...consultantBill, etimsInvoiceNumber: undefined });
    expect(flags.map((f) => f.code)).toEqual(['ETIMS_MISSING', 'INPUT_VAT_NOT_CLAIMED']);
    const ledger = newLedger();
    ledger.post(entry);
    expect(ledger.balance('1160')).toBe(0);
    expect(ledger.balance('5010')).toBe(kes(69_600));
  });

  it('accepts a documented eTIMS exclusion without flags', () => {
    const { flags } = billEntry({ ...consultantBill, supplierPin: undefined, etimsInvoiceNumber: undefined, etimsExclusion: 'Imported service from a non-resident supplier' });
    expect(flags).toEqual([]);
  });
});

describe('reports', () => {
  const month = () => {
    const ledger = newLedger();
    const managed: Invoice = {
      id: 'inv-91',
      number: 'INV-2026-0091',
      date: '2026-11-01',
      client: 'Client A',
      preparedBy: 'ian',
      lines: [{ description: 'IT Care Plus, November', net: kes(100_000), vat: 'standard', revenueAccount: '4000', dimensions: { division: 'Managed Services' } }],
    };
    ledger.post(invoiceEntry(managed));
    ledger.post(invoiceEntry(consultingInvoice));
    ledger.post(receiptEntry({ id: 'r1', date: '2026-11-05', channel: 'mpesa', amount: kes(116_000), preparedBy: 'system' }, managed));
    ledger.post(
      billEntry({
        id: 'b1',
        date: '2026-11-10',
        supplier: 'J. Otieno',
        supplierPin: 'A0',
        etimsInvoiceNumber: 'E1',
        supplierResident: true,
        wht: 'professional',
        preparedBy: 'ian',
        lines: [{ description: 'Pen test', net: kes(60_000), vat: 'standard', expenseAccount: '5010', dimensions: { division: 'Cybersecurity' } }],
      }).entry,
    );
    ledger.post({
      date: '2026-11-30',
      memo: 'Depreciation',
      preparedBy: 'fm',
      approvedBy: 'ian',
      lines: [
        { account: '6700', debit: kes(30_000) },
        { account: '1505', credit: kes(30_000) },
      ],
    });
    ledger.post({
      date: '2026-11-15',
      memo: 'Internet',
      preparedBy: 'fm',
      lines: [
        { account: '6120', debit: kes(10_000) },
        { account: '1010', credit: kes(10_000) },
      ],
    });
    return ledger;
  };

  it('keeps the trial balance in balance', () => {
    const tb = trialBalance(month(), '2026-11-30');
    expect(tb.totalDebit).toBe(tb.totalCredit);
    expect(tb.totalDebit).toBeGreaterThan(0);
  });

  it('gives accrual and cash views from the same ledger', () => {
    const ledger = month();
    const accrual = profitAndLoss(ledger, { from: '2026-11-01', to: '2026-11-30', basis: 'accrual' });
    expect(accrual.revenue).toBe(kes(600_000));
    expect(accrual.costOfServices).toBe(kes(60_000));
    expect(accrual.operatingExpenses).toBe(kes(40_000));
    expect(accrual.operatingProfit).toBe(kes(500_000));

    const cash = profitAndLoss(ledger, { from: '2026-11-01', to: '2026-11-30', basis: 'cash' });
    expect(cash.revenue).toBe(kes(100_000)); // only the invoice that was paid
    expect(cash.costOfServices).toBe(0); // the bill is unpaid
    expect(cash.operatingExpenses).toBe(kes(10_000)); // internet paid in cash; depreciation excluded
    expect(cash.operatingProfit).toBe(kes(90_000));
  });

  it('measures profitability by division from line tags', () => {
    const rows = profitabilityBy(month(), 'division', { from: '2026-11-01', to: '2026-11-30' });
    expect(rows).toEqual([
      { key: 'Cybersecurity', revenue: kes(500_000), directCost: kes(60_000), margin: kes(440_000) },
      { key: 'Managed Services', revenue: kes(100_000), directCost: 0, margin: kes(100_000) },
    ]);
  });
});

describe('rule packs and frameworks', () => {
  it('picks the rule pack in force on a date', () => {
    expect(rulesFor('2026-03-01').turnoverTax.rate).toBe(100);
    expect(rulesFor('2026-11-19').turnoverTax.rate).toBe(300);
    expect(rulesFor('2026-11-19').status).toBe('draft-unreviewed');
    expectCode(() => rulesFor('2025-12-31'), 'NO_RULE_PACK');
  });

  it('counts working days, skipping weekends', () => {
    expect(addWorkingDays('2026-12-07', 5)).toBe('2026-12-14'); // Monday → the next Monday
    expect(addWorkingDays('2026-12-04', 5)).toBe('2026-12-11'); // Friday → the next Friday
    expect(addWorkingDays('2026-12-05', 5)).toBe('2026-12-11'); // Saturday → Friday
    expect(addWorkingDays('2026-12-06', 5)).toBe('2026-12-11'); // Sunday → Friday
    expect(addWorkingDays('2026-12-30', 5)).toBe('2027-01-06'); // across the year end
    expect(addWorkingDays('2026-12-07', 0)).toBe('2026-12-07');
    expectCode(() => addWorkingDays('7 Dec', 5), 'INVALID_DATE');
  });

  it('makes withholding tax due to KRA five working days after the payment, not on the 20th', () => {
    expect(rulesFor('2026-12-02').withholdingIncomeTaxDueWorkingDays).toBe(5);
    expect(withholdingTaxDueDate('2026-12-02')).toBe('2026-12-09');
    expect(withholdingTaxDueDate('2026-03-27')).toBe('2026-04-03');
    // Before the first rule pack: the first pack's rule.
    expect(withholdingTaxDueDate('2025-12-31')).toBe('2026-01-07');
  });

  it('hides full-IFRS-only accounts under IFRS for SMEs', () => {
    const sme = accountsForFramework(KENYA_SERVICES_CHART, 'ifrs_sme').map((a) => a.code);
    const full = accountsForFramework(KENYA_SERVICES_CHART, 'ifrs_full').map((a) => a.code);
    expect(sme).not.toContain('1700');
    expect(full).toContain('1700');
  });
});

describe('check without posting', () => {
  it('validates an entry and records nothing', () => {
    const ledger = newLedger();
    const { lines, source } = ledger.check(invoiceEntry(consultingInvoice));
    expect(source.type).toBe('invoice');
    expect(lines.reduce((t, l) => t + l.debit - l.credit, 0)).toBe(0);
    expect(ledger.balance('1100')).toBe(0);
    expectCode(() => ledger.check({ date: '2026-11-19', memo: 'x', preparedBy: 'a', lines: [{ account: '1010', debit: 1 }, { account: '3000', credit: 2 }] }), 'UNBALANCED');
  });
});
