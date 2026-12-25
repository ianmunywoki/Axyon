import { describe, expect, it } from 'vitest';
import type { Refund } from '../lib/api';
import { REFUND_STATE, REFUND_STEPS, refundLine } from '../lib/credits';

const refund = (o: Partial<Refund> = {}): Refund => ({
  id: 'r', state: 'asked', amount: 4_500_000, reason: 'Paid INV-7 twice', client: { id: 'c', name: 'Jaribio Clinic' }, creditDate: '2026-12-02', account: { id: 'b', name: 'Bank', kind: 'bank' },
  asked: { by: 'Faith', mine: false, at: '2026-12-09T22:00:00Z' }, approved: null, ended: null, paid: null, reversed: null, lapsed: false, earliest: null,
  can: { approve: false, alone: false, decline: false, withdraw: false, pay: false, takeBack: false }, ...o,
});
const approved = { by: 'Ian', at: '2026-12-10T08:00:00Z', note: null, alone: false };

describe('a refund, in words', () => {
  it('says who asked, on the day in Nairobi, and why; and who must act', () => {
    expect(refundLine(refund())).toBe('Faith asked on 10 Dec 2026. “Paid INV-7 twice” Someone else has to approve it.');
    expect(refundLine(refund({ can: { ...refund().can, approve: true } }))).not.toMatch(/Someone else/);
    expect(refundLine(refund({ state: 'approved', approved }))).toBe('Ian approved it. Send the money from Bank, then say so here.');
    expect(refundLine(refund({ state: 'approved', approved, lapsed: true }))).toMatch(/needs approving again/);
  });
  it('names an owner who approved alone, before it is paid and after', () => {
    const alone = { ...approved, alone: true };
    expect(refundLine(refund({ state: 'approved', approved: alone }))).toMatch(/approved it alone: nobody else could/);
    expect(refundLine(refund({ state: 'paid', approved: alone, paid: { by: 'Ian', on: '2026-12-11', reference: 'FT1', entryId: 'e' } }))).toBe('Paid from Bank on 11 Dec 2026, reference FT1. Faith asked, and Ian approved it alone.');
    expect(REFUND_STEPS.approve(refund({ can: { ...refund().can, approve: true, alone: true } })).lines.join(' ')).toMatch(/marked as approved by you alone/);
  });
  it('has words for every state, and never says Axyon sends the money', () => {
    for (const state of ['asked', 'approved', 'paid', 'reversed', 'declined', 'withdrawn'] as const) {
      expect(REFUND_STATE[state].label).toBeTruthy();
      expect(refundLine(refund({ state, approved, ended: { by: 'Ian', at: '2026-12-10T08:00:00Z', note: 'Not owed' }, paid: { by: 'Faith', on: '2026-12-11', reference: 'FT1', entryId: 'e' }, reversed: { by: 'Ian', at: '2026-12-12T08:00:00Z', reason: 'Came back' } }))).toMatch(/\.|”$/);
    }
    expect(REFUND_STEPS.paid(refund()).lines[0]).toMatch(/Axyon doesn’t send it/);
  });
});
