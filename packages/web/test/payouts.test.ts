import { describe, expect, it } from 'vitest';
import type { PayoutCharge, PayoutDispute, PayoutRow } from '../lib/api';
import { disputeWords, HELD, holdingWords, payoutState, payoutWords, proposePayout } from '../lib/payouts';
import { layoutPayouts } from '../lib/viz/payouts';

const c = (id: string, date: string, amount: number, fee: number | null, payoutId: string | null = null): PayoutCharge => ({ id, date, amount, fee, payoutId, reference: null, client: 'Mfano', receiptId: null, invoice: null });
const p = (id: string, date: string, net: number | null, state: PayoutRow['state'] = 'booked'): PayoutRow => ({ id, date, net, state, reference: id, reason: null, entryDate: date, gross: net, fees: 0, deductions: 0, account: 'Bank', payments: 1, byHand: null,
  holds: null, approvedBy: null, soleSigner: false, declined: null, unseen: false, compared: false, late: false, differs: null, like: null, word: null, canApprove: false, approvesOwn: false, canTakeBack: false, canSaySame: false, canClose: false, canSayLookedInto: false });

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
    expect(holdingWords({ count: 2, amount: 11_430_400, expectedBy: '2026-12-14' }, '2026-12-10')).toMatch(/^Paystack holds KES\u00a0114,304(\.00)? from 2 payments, usually in your account by Mon,? 14 Dec\.$/);
    expect(holdingWords({ count: 1, amount: 100, expectedBy: '2026-12-14' }, '2026-12-15')).not.toMatch(/Dec/);
  });
  it('of a dispute say who must answer and by when', () => {
    const d: PayoutDispute = { id: '1', amount: 5_800_000, currency: 'KES', waitingForYou: true, dueAt: '2026-12-24T09:00:00Z', openedAt: '2026-12-23T17:00:00Z', reference: null, paidOn: '2026-12-03', receiptId: null, client: null };
    expect(disputeWords(d).what).toMatch(/^A client’s bank is disputing KES\u00a058,000(\.00)? paid on 3 Dec 2026\.$/);
    expect(disputeWords(d).next).toMatch(/^Answer it in Paystack by Thu,? 24 Dec.* 12:00/);
    expect(disputeWords({ ...d, dueAt: null }).next).toMatch(/16 hours/);
    expect(disputeWords({ ...d, waitingForYou: false }).next).toMatch(/nothing to do/);
  });
  it('exist for every reason a payout waits', () => {
    for (const r of Object.values(HELD)) expect(r.what.length > 10 && r.next.length > 10).toBe(true);
  });
});

describe('a payout recorded by hand', () => {
  const list = { connected: true, payoutAccount: { id: 'b', name: 'Bank' } };
  const like = { id: 'h', date: '2026-12-08', net: 5_910, account: 'M-Pesa', reference: 'H1', byHand: 'Faith' };
  it('says who has to approve it, and that nothing is in the books yet', () => {
    const w: PayoutRow = { ...p('H1', '2026-12-08', 5_910, 'waiting'), byHand: 'Faith' };
    expect(payoutState(w).label).toBe('Waiting for approval');
    expect(payoutWords(w, list)!.what).toMatch(/Faith recorded it by hand.*isn’t in the books yet/);
    expect(payoutWords(w, list)!.next).toMatch(/Someone else has to approve it/);
    expect(payoutWords({ ...w, canApprove: true, approvesOwn: true }, list)!.next).toMatch(/Nobody else can approve it/);
  });
  it('stays marked as not seen at Paystack until it is', () => {
    const b: PayoutRow = { ...p('H1', '2026-12-08', 5_910), unseen: true };
    expect(payoutState(b)).toMatchObject({ label: 'Not seen at Paystack yet', tone: 'warning' });
    expect(payoutWords(b, list)!.next).toMatch(/every hour/);
    expect(payoutWords(b, { ...list, connected: false })!.next).toMatch(/once it can ask/);
    expect(payoutWords({ ...b, late: true }, list)!.what).toMatch(/more than five working days/);
    expect(payoutWords({ ...b, compared: true }, list)!.what).toMatch(/like it, and something differs/);
    expect(payoutState({ ...b, unseen: false }).label).toBe('In the books');
  });
  it('names each thing that differs from Paystack’s, with both sides', () => {
    const h: PayoutRow = { ...p('309', '2026-12-09', 5_900, 'held'), reason: 'hand_differs', like, differs: ['reference', 'amount', 'date', 'account'] };
    const w = payoutWords(h, list)!;
    expect(w.what).toMatch(/Faith recorded by hand on 8 Dec 2026/);
    expect(w.next).toMatch(/^Paystack’s number is 309, not H1; Paystack paid out KES\u00a059(\.00)?, not KES\u00a059\.10; Paystack dates it 9 Dec 2026, not 8 Dec 2026; and Paystack pays into Bank, and it was recorded into M-Pesa\.$/);
    expect(payoutWords({ ...h, differs: ['account'] }, { ...list, payoutAccount: null })!.next).toMatch(/owner hasn’t said/);
    expect(payoutWords({ ...h, reason: null, word: { kind: 'same', note: 'Same money', by: 'Ian', on: '2026-12-10' } }, list)).toEqual({ what: 'Ian marked it as the same payout as the one recorded by hand on 10 Dec 2026.', next: '“Same money”' });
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
  it('leaves hollow what Paystack hasn’t shown, and draws money once when Paystack’s payout stands beside the one recorded by hand', () => {
    const like = { id: 'H', date: '2026-12-09', net: 500, account: 'Bank', reference: 'H', byHand: 'Faith' };
    const l = layoutPayouts([], [{ ...p('H', '2026-12-09', 500), unseen: true }, { ...p('S', '2026-12-09', 500, 'held'), like }, p('D', '2026-12-09', 500, 'declined'), p('M', '2026-12-09', 500, 'matched')], o);
    expect(l.down.map((m) => [m.id, m.waiting])).toEqual([['H', true]]);
    // And it isn't counted as paid out on a person's word.
    expect(l.out).toEqual({ amount: 0, count: 0 });
  });
  it('is an empty line with nothing to draw', () => {
    expect(layoutPayouts([], [], o)).toMatchObject({ up: [], down: [], base: 60 });
  });
});
