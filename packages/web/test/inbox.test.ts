import { describe, expect, it } from 'vitest';
import type { WaitingPayment } from '../lib/api';
import { ASIDE, inboxLine, whyItWaits } from '../lib/inbox';

const p = (o: Partial<WaitingPayment> = {}): WaitingPayment => ({
  id: 'a', amount: 5_800_000, arrivedOn: '2026-12-08', case: 'amount_differs', account: { id: 'm', kind: 'paystack', name: 'Paystack' }, reference: 'AXP1', attemptId: 't',
  asked: { invoice: { id: 'i', number: 'INV-2026-0044' }, amount: 11_600_000, client: 'Jaribio Clinic', clientId: 'c' }, holder: null, providerConfirmed: true, ...o,
});
const holder = { arrivalId: 'h', state: 'confirmed', amount: 1_160_000, date: '2026-12-03', receipt: { id: 'r', number: 'RCT-2026-0007' } };

describe('payments that wait, in words', () => {
  it('says why each one waits, in the provider’s own amounts', () => {
    expect(whyItWaits(p(), ['record'])).toBe('Paystack received KES\u00a058,000 for INV-2026-0044, which asked for KES\u00a0116,000.');
    expect(whyItWaits(p({ case: 'test_payment' }), ['test_payment'])).toBe('A test payment. No money moved.');
    expect(whyItWaits(p({ case: 'provider_disagrees', providerConfirmed: false, account: { id: 'm', kind: 'mpesa', name: 'M-Pesa' } }), ['record'])).toBe('M-Pesa told us two different things. Check your M-Pesa statement.');
    expect(whyItWaits(p({ case: 'not_confirmed' }), ['record'])).toBe('Paystack has since confirmed it.');
  });
  it('says what holds its reference before anything else', () => {
    expect(whyItWaits(p({ holder }), ['same_payment'])).toContain('receipt RCT-2026-0007. It is already in the books.');
    expect(whyItWaits(p({ holder }), ['reverse_first'])).toContain('the owner reverses it first');
    expect(whyItWaits(p({ holder }), ['owner'])).toContain('holds it for the owner');
  });
  it('counts everything that waits, and says when an amount isn’t known', () => {
    expect(inboxLine({ count: 1, amount: 5_800_000, held: [], confirmedSince: [] })).toBe('1 payment is waiting: KES\u00a058,000.');
    expect(inboxLine({ count: 1, amount: 5_800_000, held: [{} as never], confirmedSince: [{ ...p(), decidedBy: null, decidedAt: null }] })).toBe('3 payments are waiting: KES\u00a0116,000 and what isn’t known yet.');
    expect(inboxLine({ count: 0, amount: 0, held: [{} as never], confirmedSince: [] })).toBe('1 payment is waiting.');
  });
  it('has words for each reason', () => {
    expect(ASIDE.provider_says_not_paid('mpesa')).toBe('The money never reached our M-Pesa account.');
  });
});
