import { describe, expect, it } from 'vitest';

describe('credit notes', () => {
  it('mirror the invoice: revenue and VAT back, receivables down', async () => {
    const { creditNoteEntry } = await import('../src/posting.js');
    const e = creditNoteEntry({
      id: 'cn1', number: 'CN-2026-0001', date: '2026-11-20', client: 'CL-26-0001', invoiceId: 'inv1', preparedBy: 'u1',
      lines: [{ description: 'Partial credit', net: 100_000, vat: 'standard', revenueAccount: '4000' }],
    });
    const by = Object.fromEntries(e.lines.map((l) => [l.account, (l.debit ?? 0) - (l.credit ?? 0)]));
    expect(by).toEqual({ '4000': 100_000, '2100': 16_000, '1100': -116_000 });
    expect(e.source).toEqual({ type: 'credit_note', id: 'cn1', documentId: 'inv1' });
  });
});

describe('matching a payment to an invoice from its totals (Money in)', () => {
  // KES 100,000 before VAT, KES 16,000 VAT: KES 116,000 in all.
  const inv = { date: '2026-12-01', net: 10_000_000, vat: 1_600_000, outstanding: 11_600_000 };

  it('gives the same answer as matching against the invoice’s lines', async () => {
    const { matchPayment, matchReceipt } = await import('../src/posting.js');
    const full = { id: 'i1', number: 'INV-2026-0001', date: '2026-12-01', client: 'CL-26-0001', preparedBy: 'u1', lines: [{ description: 'Support', net: 10_000_000, vat: 'standard' as const, revenueAccount: '4000' }] };
    for (const amount of [11_600_000, 11_100_000, 10_900_000, 11_400_000, 5_000_000, 12_000_000, 11_600_050]) {
      expect(matchPayment(amount, inv)).toEqual(matchReceipt(amount, full));
    }
    expect(matchPayment(3_000_000, { ...inv, outstanding: 3_000_000 })).toEqual(matchReceipt(3_000_000, full, { outstanding: 3_000_000 }));
  });

  it('knows the whole invoice, less 5% withholding tax, less 2% withholding VAT, both, part and too much', async () => {
    const { matchPayment } = await import('../src/posting.js');
    expect(matchPayment(11_600_000, inv).kind).toBe('full');
    expect(matchPayment(11_100_000, inv)).toEqual({ kind: 'full_less_wht', withheldIncomeTax: 500_000, withheldVat: 0 });
    expect(matchPayment(11_400_000, inv)).toEqual({ kind: 'full_less_whvat', withheldIncomeTax: 0, withheldVat: 200_000 });
    expect(matchPayment(10_900_000, inv)).toEqual({ kind: 'full_less_wht_and_whvat', withheldIncomeTax: 500_000, withheldVat: 200_000 });
    // A shilling either way is rounding by the payer.
    expect(matchPayment(11_100_090, inv).kind).toBe('full_less_wht');
    expect(matchPayment(5_000_000, inv).kind).toBe('partial');
    expect(matchPayment(12_000_000, inv).kind).toBe('overpayment');
    // Once part is paid, only what is left counts as in full.
    expect(matchPayment(6_600_000, { ...inv, outstanding: 6_600_000 }).kind).toBe('full');
    expect(matchPayment(6_100_000, { ...inv, outstanding: 6_600_000 }).kind).toBe('partial');
  });

  it('takes Wise money into its own account', async () => {
    const { receiptEntry } = await import('../src/posting.js');
    const full = { id: 'i1', number: 'INV-2026-0001', date: '2026-12-01', client: 'CL-26-0001', preparedBy: 'u1', lines: [{ description: 'Support', net: 10_000_000, vat: 'standard' as const, revenueAccount: '4000' }] };
    const e = receiptEntry({ id: 'r1', date: '2026-12-05', channel: 'wise', amount: 11_600_000, preparedBy: 'u1' }, full);
    expect(e.lines.find((l) => l.debit)).toMatchObject({ account: '1035', debit: 11_600_000 });
  });
});

describe('cash-basis profit with a reversed payment', () => {
  it('takes back the income a payment brought in, in the period it was reversed', async () => {
    const { Ledger } = await import('../src/ledger.js');
    const { KENYA_SERVICES_CHART } = await import('../src/chart/kenya-services.js');
    const { invoiceEntry, receiptEntry } = await import('../src/posting.js');
    const { profitAndLoss } = await import('../src/reports.js');
    const ledger = new Ledger({ companyId: 'c1', accounts: KENYA_SERVICES_CHART });
    const inv = { id: 'i1', number: 'INV-2026-0001', date: '2026-11-03', client: 'CL-26-0001', preparedBy: 'u1', lines: [{ description: 'Support', net: 10_000_000, vat: 'standard' as const, revenueAccount: '4000' }] };
    ledger.post(invoiceEntry(inv));
    const paid = ledger.post(receiptEntry({ id: 'r1', date: '2026-11-20', channel: 'bank', amount: 11_600_000, preparedBy: 'u1' }, inv));
    expect(profitAndLoss(ledger, { from: '2026-11-01', to: '2026-11-30', basis: 'cash' }).revenue).toBe(10_000_000);
    // Reversed in December: November keeps its income, December gives it back.
    ledger.reverse(paid.id, { date: '2026-12-02', by: 'u1', reason: 'Recorded against the wrong client' });
    expect(profitAndLoss(ledger, { from: '2026-11-01', to: '2026-11-30', basis: 'cash' }).revenue).toBe(10_000_000);
    expect(profitAndLoss(ledger, { from: '2026-12-01', to: '2026-12-31', basis: 'cash' }).revenue).toBe(-10_000_000);
    expect(profitAndLoss(ledger, { from: '2026-11-01', to: '2026-12-31', basis: 'cash' }).revenue).toBe(0);
  });
});
