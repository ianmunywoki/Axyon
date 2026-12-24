import { describe, expect, it } from 'vitest';
import type { PayoutCharge, PayoutDispute, PayoutRow } from '../lib/api';
import { disputeWords, HELD, holdingWords, proposePayout } from '../lib/payouts';
import { layoutPayouts } from '../lib/viz/payouts';

const c = (id: string, date: string, amount: number, fee: number | null, payoutId: string | null = null): PayoutCharge => ({ id, date, amount, fee, payoutId, reference: null, client: 'Mfano', receiptId: null, invoice: null });
const p = (id: string, date: string, net: number | null, state: PayoutRow['state'] = 'booked'): PayoutRow => ({ id, date, net, state, reference: id, reason: null, entryDate: date, gross: net, fees: 0, deductions: 0, account: 'Bank', payments: 1, byHand: null });

describe('which payments a payout holds', () => {
  const held = [c('a', '2026-12-07', 10_000, 150), c('b', '2026-12-07', 20_000, 300), c('d', '2026-12-08', 30_000, 450), c('e', '2026-12-09', 40_000, 600), c('x', '2026-12-07', 9_850, null)];
  it('proposes whole days first, oldest first, then any run that comes to it exactly', () => {
    expect(proposePayout(held, 29_550)).toEqual(['a', 'b']);
    expect(proposePayout(held, 29_550 + 29_550)).toEqual(['a', 'b', 'd']);
    expect(proposePayout(held, 39_400)).toEqual(['e']);
    expect(proposePayout(held, 9_850)).toEqual(['a']);
  });
  it('proposes nothing when nothing fits, one cent out included, and never a payment whose fee is unknown', () => {
    expect(proposePayout(held, 29_551)).toBeNull();
    expect(proposePayout(held, 0)).toBeNull();
    expect(proposePayout([held[4]!], 9_850)).toBeNull();
  });
});

describe('the words', () => {
  it('say what Paystack holds, and stop naming a day once it has passed', () => {
    expect(holdingWords({ count: 0, amount: 0, expectedBy: null }, '2026-12-10')).toBe('Paystack holds nothing for you right now.');
    expect(holdingWords({ count: 2, amount: 11_430_400, expectedBy: '2026-12-14' }, '2026-12-10')).toMatch(/^Paystack holds KES 114,304(\.00)? from 2 payments, usually in your account by Mon,? 14 Dec\.$/);
    expect(holdingWords({ count: 1, amount: 100, expectedBy: '2026-12-14' }, '2026-12-15')).not.toMatch(/Dec/);
  });
  it('of a dispute say who must answer and by when', () => {
    const d: PayoutDispute = { id: '1', amount: 5_800_000, currency: 'KES', waitingForYou: true, dueAt: '2026-12-24T09:00:00Z', openedAt: '2026-12-23T17:00:00Z', reference: null, paidOn: '2026-12-03', receiptId: null, client: null };
    expect(disputeWords(d).what).toMatch(/^A client’s bank is disputing KES 58,000(\.00)? paid on 3 Dec 2026\.$/);
    expect(disputeWords(d).next).toMatch(/^Answer it in Paystack by Thu,? 24 Dec.* 12:00/);
    expect(disputeWords({ ...d, dueAt: null }).next).toMatch(/16 hours/);
    expect(disputeWords({ ...d, waitingForYou: false }).next).toMatch(/nothing to do/);
  });
  it('exist for every reason a payout waits', () => {
    for (const r of Object.values(HELD)) expect(r.what.length > 10 && r.next.length > 10).toBe(true);
  });
});

describe('the picture', () => {
  const o = { from: '2026-11-11', to: '2026-12-10', width: 600, top: 10, plot: 100 };
  it('stands payments above the line and hangs payouts below it, on one scale, inside the plot', () => {
    const l = layoutPayouts([c('a', '2026-12-07', 6_000, 90, 'P'), c('b', '2026-12-07', 2_000, 30), c('old', '2026-10-01', 9_000, 0, 'Q')], [p('P', '2026-12-09', 5_910), p('F', '2026-12-09', 100, 'failed'), p('N', '2026-12-08', null, 'held')], o);
    expect(l.up.map((m) => m.id)).toEqual(['a', 'b']);
    expect(l.down.map((m) => m.id)).toEqual(['P']);
    expect(l.paid).toEqual({ amount: 8_000, count: 2 });
    expect(l.out).toEqual({ amount: 5_910, count: 1 });
    for (const m of l.up) expect(m.y >= o.top - 0.01 && m.y + m.h <= l.base + 0.01).toBe(true);
    for (const m of l.down) expect(m.y >= l.base - 0.01 && m.y + m.h <= o.top + o.plot + 0.01).toBe(true);
    expect(l.up[0]!.h / l.down[0]!.h).toBeCloseTo(6_000 / 5_910, 3);
    expect(l.up[1]).toMatchObject({ waiting: true });
  });
  it('is an empty line with nothing to draw', () => {
    expect(layoutPayouts([], [], o)).toMatchObject({ up: [], down: [], base: 60 });
  });
});
