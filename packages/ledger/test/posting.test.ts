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
