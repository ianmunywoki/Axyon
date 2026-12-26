import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ClosedBar } from '@/components/ClosedBar';
import { canOpen } from '@/lib/access';
import type { PlanOffer, PlanPage, SeatPerson } from '@/lib/api';
import { canPick, offerInWords, planSentence } from '@/lib/plan';
import { MOST_MARKS, seatMarks, seatsInWords } from '@/lib/viz/seats';

const offer = (code: string, seats: number, more: Partial<PlanOffer> = {}): PlanOffer => ({ code, name: code[0]!.toUpperCase() + code.slice(1), selfServe: true, version: 2, yearly: 240_000, monthly: 22_000, seats, payrollPerson: 700, vatIncluded: false, ...more });
const page = (plan: Partial<PlanPage['plan']> = {}, more: Partial<PlanPage> = {}): PlanPage => ({
  plan: { code: 'growth', name: 'Growth', version: null, cycle: null, how: 'sign_up', since: '2026-12-01', yearly: null, monthly: null, agreedPrice: null, payrollPerson: null, vatIncluded: null, ...plan },
  neverCharged: false, trialEndsAt: null, closed: null, seats: { used: 4, limit: 5, people: null }, payrollCounted: null, offers: [], canChoose: true, ...more,
});
const person = (id: string, why: SeatPerson['why'] = 'seat', invited = false): SeatPerson => ({ id, name: id, role: 'Billing', invited, why });

describe('the plan in a sentence', () => {
  it('says only what is so: no price where none is published, no plan where none is chosen', () => {
    expect(planSentence(page())).toBe('Growth. Prices aren’t published yet.');
    expect(planSentence(page({}, { offers: [offer('growth', 5)] }))).toBe('No plan chosen yet.');
    expect(planSentence(page({ version: 2, cycle: 'yearly', how: 'chosen' }, { trialEndsAt: '2027-01-24' }))).toBe('Growth, paid by the year. Your trial runs to 24 Jan 2027.');
    expect(planSentence(page({ how: 'agreed', name: 'Enterprise' }))).toBe('Enterprise, on terms agreed with RADD.');
    expect(planSentence(page({}, { neverCharged: true }))).toContain('never charged');
    expect(planSentence(page({}, { closed: { at: '2027-01-01', why: 'unpaid' } }))).toContain('closed to new work');
  });

  it('says why a plan can’t be taken, before anyone tries', () => {
    const mine = page({ version: 2, cycle: 'yearly', how: 'chosen' });
    expect(canPick(mine, offer('growth', 5), 'yearly')).toEqual({ ok: false, why: 'Your plan' });
    expect(canPick(mine, offer('growth', 5), 'monthly').ok).toBe(true);
    expect(canPick(mine, offer('starter', 3), 'yearly')).toEqual({ ok: false, why: 'Too small: 4 seats are in use' });
    expect(canPick(mine, offer('business', 10), 'yearly')).toEqual({ ok: true, why: null });
    expect(offerInWords(offer('growth', 5))).toMatch(/^Growth · 5 people · KES\s2,400 a year, or KES\s220 a month$/);
  });
});

describe('the seats', () => {
  it('draw a mark for each: as many taken as the count, the rest free, and nobody who takes none', () => {
    const people = [person('a'), person('b', 'view_only'), person('c', 'nothing'), person('d', 'seat', true)];
    expect(seatMarks(2, 4, people).map((m) => [m.kind, m.person?.id])).toEqual([['taken', 'a'], ['invited', 'd'], ['free', undefined], ['free', undefined]]);
    // Without sight of the team: the count alone. Over the limit: everyone, and nothing free. No limit: nothing free either.
    expect(seatMarks(3, 5, null).map((m) => m.kind)).toEqual(['taken', 'taken', 'taken', 'free', 'free']);
    expect(seatMarks(2, 1, people).map((m) => m.kind)).toEqual(['taken', 'invited']);
    expect(seatMarks(2, null, people)).toHaveLength(2);
    expect(seatMarks(5, 9_000, null)).toHaveLength(MOST_MARKS);
    expect([seatsInWords(1, null), seatsInWords(4, 5)]).toEqual(['1 seat in use', '4 of 5 seats in use']);
  });
});

describe('a closed company', () => {
  it('says what still works, to everyone, and leads only those who can see the plan to it', () => {
    const html = (href: string | null) => renderToStaticMarkup(createElement(ClosedBar, { href })).replace(/<[^>]+>/g, '');
    expect(html(null)).toBe('This company is closed to new work. You can still see everything, pay people and file taxes. The owner can open it again.');
    expect(html('/x')).toContain('See the plan');
    const can = (...held: string[]) => (p: string) => held.includes(p);
    expect([canOpen('settingsPlan', can('settings:edit')), canOpen('settingsPlan', can('roles:edit')), canOpen('settingsPlan', can('invoices:view', 'users:view'))]).toEqual([true, true, false]);
  });
});
