import type { PlanOffer, PlanPage } from './api';
import { formatDate, formatMoney } from './money';

/** Whole shillings where the amount is whole. */
export const kes = (cents: number) => formatMoney(cents).replace(/\.00$/, '');

/** The company's plan in a sentence or three: what, how it is paid, and what comes next. Only what is true today. */
export function planSentence(p: PlanPage): string {
  if (p.neverCharged) return 'This company is never charged, and its number of people isn’t limited.';
  const chosen = p.plan.version !== null && p.plan.cycle !== null;
  const first = p.plan.how === 'agreed'
    ? `${p.plan.name}, on terms agreed with RADD.`
    : chosen ? `${p.plan.name}, paid ${p.plan.cycle === 'yearly' ? 'by the year' : 'by the month'}.`
    : p.offers.length ? 'No plan chosen yet.' : `${p.plan.name}. Prices aren’t published yet.`;
  const out = [first];
  if (p.closed) out.push('The company is closed to new work. You can still see everything, pay people and file taxes.');
  else if (p.trialEndsAt) out.push(`Your trial runs to ${formatDate(p.trialEndsAt)}.`);
  return out.join(' ');
}

/** Whether a plan can be chosen now, or why not. The API and the database decide it again. */
export function canPick(p: PlanPage, o: PlanOffer, cycle: 'yearly' | 'monthly'): { ok: boolean; why: string | null } {
  if (p.plan.code === o.code && p.plan.version === o.version && p.plan.cycle === cycle) return { ok: false, why: 'Your plan' };
  if (o.seats !== null && p.seats.used > o.seats) return { ok: false, why: `Too small: ${p.seats.used} seats are in use` };
  return { ok: true, why: p.plan.code === o.code && p.plan.cycle ? 'Your plan today, at an earlier price or paid another way' : null };
}

/** A plan as one line of the sign-up list. */
export const offerInWords = (o: PlanOffer) => `${o.name} · ${o.seats} people · ${kes(o.yearly ?? 0)} a year, or ${kes(o.monthly ?? 0)} a month`;
