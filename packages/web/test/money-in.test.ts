import { anyProblem } from '@/components/PaymentSheet';
import { describe, expect, it } from 'vitest';
import { kes, likelyNext, suggest, whatWillHappen, type OpenInvoice } from '../lib/moneyIn';

// "What arrived?" on Money in: say what came in and Axyon finds the invoice, with the ledger's rule.

const inv = (n: number, client: string, net: number, o: Partial<OpenInvoice> = {}): OpenInvoice => {
  const vat = Math.round(net * 0.16);
  return {
    id: `i${n}`, number: `INV-2026-${String(n).padStart(4, '0')}`, client, clientId: `c-${client}`, clientCode: `CL-26-${String(n).padStart(4, '0')}`,
    issueDate: '2026-11-20', dueDate: '2026-12-04', status: 'issued', net, vat, gross: net + vat, outstanding: net + vat, expected: net + vat, daysOverdue: 0, ...o,
  };
};

// Mfano withholds 5%: 100,000 + 16,000 VAT, so 111,000 arrives.
const mfano = inv(41, 'Mfano Logistics', 10_000_000, { expected: 11_100_000, daysOverdue: 5, dueDate: '2026-12-05' });
const jaribio = inv(39, 'Jaribio Clinic', 5_000_000, { dueDate: '2026-12-12' });
// Two invoices for the same amount: both are offered, and the person chooses.
const kielelezo = inv(40, 'Kielelezo Schools', 6_000_000, { daysOverdue: 2, dueDate: '2026-12-08' });
const sampuli = inv(44, 'Sampuli Traders', 6_000_000, { dueDate: '2026-12-20' });
const paid = inv(30, 'Paid Ltd', 1_000_000, { status: 'paid', outstanding: 0, expected: 0 });
const all = [mfano, jaribio, kielelezo, sampuli, paid];

describe('suggesting the invoice a payment is for', () => {
  it('finds an invoice by the same amount', () => {
    const r = suggest('58,000', all);
    expect(r.amount).toBe(5_800_000);
    expect(r.suggestions).toEqual([{ invoice: jaribio, amount: 5_800_000, kind: 'full', reason: 'the same amount' }]);
  });

  it('finds the invoice less 5% withholding tax', () => {
    const r = suggest('111000', all);
    expect(r.suggestions.map((s) => [s.invoice.number, s.kind, s.reason])).toEqual([['INV-2026-0041', 'full_less_wht', 'the invoice less 5% withholding tax']]);
    // KES before it, and a shilling of rounding, find it too.
    expect(suggest('KES 111,000.50', all).suggestions[0]?.invoice).toBe(mfano);
    expect(suggest('KES 110,999', all).suggestions[0]?.kind).toBe('full_less_wht');
  });

  it('offers several invoices when the amount fits more than one, most overdue first', () => {
    const r = suggest('69,600', all);
    expect(r.suggestions.map((s) => s.invoice.number)).toEqual(['INV-2026-0040', 'INV-2026-0044']);
    expect(r.suggestions.every((s) => s.reason === 'the same amount')).toBe(true);
    // 2% withholding VAT, 5% income tax, or both: each a match of its own.
    expect(suggest('68,400', all).suggestions.map((s) => s.kind)).toEqual(['full_less_whvat', 'full_less_whvat']);
    expect(suggest('65,400', all).suggestions.map((s) => s.kind)).toEqual(['full_less_wht_and_whvat', 'full_less_wht_and_whvat']);
  });

  it('never offers a paid invoice, and says so when nothing matches', () => {
    expect(suggest('11,600', all).suggestions).toEqual([]);
    expect(suggest('1,000', all).suggestions).toEqual([]);
    expect(suggest('', all)).toEqual({ amount: null, suggestions: [] });
  });

  it('finds by client or invoice number, filling in what is expected', () => {
    const byName = suggest('mfano', all);
    expect(byName.amount).toBeNull();
    expect(byName.suggestions).toEqual([{ invoice: mfano, amount: 11_100_000, kind: 'full_less_wht', reason: 'the invoice less 5% withholding tax' }]);
    expect(suggest('jaribio', all).suggestions[0]).toMatchObject({ invoice: jaribio, amount: 5_800_000, reason: 'the whole invoice' });
    expect(suggest('inv-2026-0039', all).suggestions.map((s) => s.invoice)).toEqual([jaribio]);
    expect(suggest('CL-26-0044', all).suggestions.map((s) => s.invoice)).toEqual([sampuli]);
    // Digits alone may be the end of an invoice number.
    expect(suggest('41', all).suggestions.map((s) => s.invoice)).toEqual([mfano]);
  });

  it('with a client and an amount, offers a part payment of theirs too', () => {
    const r = suggest('Jaribio 20,000', all);
    expect(r.amount).toBe(2_000_000);
    expect(r.suggestions).toEqual([{ invoice: jaribio, amount: 2_000_000, kind: 'partial', reason: 'part of what is owed' }]);
    // Without the client, a part payment could be anyone's: nothing is guessed.
    expect(suggest('20,000', all).suggestions).toEqual([]);
  });

  it('counts only what is left once part is paid', () => {
    const part = inv(50, 'Baraka Motors', 10_000_000, { status: 'part_paid', outstanding: 6_600_000, expected: 6_600_000 });
    expect(suggest('66,000', [part]).suggestions[0]).toMatchObject({ kind: 'full', reason: 'what is still owed' });
  });
});

describe('likely next', () => {
  it('lists up to three unpaid invoices, most overdue first, then the soonest due', () => {
    expect(likelyNext(all).map((i) => i.number)).toEqual(['INV-2026-0041', 'INV-2026-0040', 'INV-2026-0039']);
  });
});

describe('what will happen, before anything is saved', () => {
  it('says what arrives, what the client keeps as tax, and what is left', () => {
    expect(whatWillHappen(11_100_000, mfano, 'bank')).toEqual({
      ok: true, kind: 'full_less_wht', withheld: 500_000,
      lines: ['KES\u00a0111,000 arrives in the bank.', 'KES\u00a05,000 stays with the client as withholding tax until their certificate comes.', 'INV-2026-0041 is then paid in full.'],
    });
    expect(whatWillHappen(2_000_000, jaribio, 'mpesa').lines).toEqual(['KES\u00a020,000 arrives on M-Pesa.', 'INV-2026-0039 then still has KES\u00a038,000 to pay.']);
    expect(whatWillHappen(5_800_000, jaribio, 'wise').lines[0]).toBe('KES\u00a058,000 arrives in Wise.');
  });

  it('refuses more than is owed, saying by how much', () => {
    expect(whatWillHappen(12_000_000, mfano, 'bank')).toMatchObject({ ok: false, kind: 'overpayment', lines: ['This is KES\u00a04,000 more than the KES\u00a0116,000 still owed on INV-2026-0041.'] });
  });

  it('writes shillings whole unless there are cents', () => {
    expect(kes(11_100_000)).toBe('KES\u00a0111,000');
    expect(kes(11_100_050)).toBe('KES\u00a0111,000.50');
    expect(kes(-500)).toBe('−KES\u00a05');
  });
});

describe('the payment sheet’s own notice', () => {
  it('shows only while a field has something wrong: not after typing in one, nor once it is put right', () => {
    expect(anyProblem({})).toBe(false);
    expect(anyProblem({ amount: undefined })).toBe(false);
    expect(anyProblem({ amount: undefined, reference: 'Enter the M-Pesa code.' })).toBe(true);
  });
});
