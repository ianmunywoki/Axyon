import type { InboxAction, ToConfirm, WaitingPayment } from './api';
import { formatDate } from './money';
import { kes } from './moneyIn';

// Payments waiting for a person, in words. What can be done about each is the API's answer
// (services/inbox.ts): nothing here decides anything.

const provider = (kind: string) => (kind === 'mpesa' ? 'M-Pesa' : 'Paystack');

/** Why this one waits, in one or two sentences. */
export function whyItWaits(p: Pick<WaitingPayment, 'case' | 'amount' | 'account' | 'asked' | 'holder' | 'providerConfirmed'>, actions: readonly InboxAction[]): string {
  const from = provider(p.account.kind);
  const h = p.holder;
  if (actions.includes('same_payment') && h) return `This is the payment of ${formatDate(h.date)}${h.receipt?.number ? `, receipt ${h.receipt.number}` : ''}. It is already in the books.`;
  if (actions.includes('reverse_first') && h) return `Its reference is on a payment of ${kes(h.amount)} typed in on ${formatDate(h.date)}. If that one was typed wrongly, the owner reverses it first, and this one can then be recorded.`;
  if (actions.includes('owner')) return `Another payment${h ? ` of ${kes(h.amount)}` : ''} already has its reference. Axyon holds it for the owner.`;
  switch (p.case) {
    case 'amount_differs':
    case 'mode_differs':
      return p.asked && p.asked.amount !== p.amount ? `${from} received ${kes(p.amount)} for ${p.asked.invoice.number}, which asked for ${kes(p.asked.amount)}.` : `${from}’s details didn’t match what was asked.`;
    case 'test_payment': return 'A test payment. No money moved.';
    case 'could_not_post': return 'It arrived and couldn’t be recorded, for example because the books were locked.';
    case 'provider_disagrees': return p.providerConfirmed ? `${from} has since confirmed it.` : `${from} told us two different things. Check your ${from} statement.`;
    case 'not_confirmed': return p.providerConfirmed ? `${from} has since confirmed it.` : `${from} said it was paid and never confirmed it. Check your ${from} statement.`;
    case 'already_recorded': return 'It can be recorded now.';
    default: return 'It came with no invoice or client on it.';
  }
}

/** "3 payments are waiting: KES 311,000." The amount is of those whose amount is known. */
export function inboxLine(t: Pick<ToConfirm, 'count' | 'amount' | 'held' | 'confirmedSince'>): string {
  const n = t.count + t.held.length + t.confirmedSince.length;
  const all = t.amount + t.confirmedSince.reduce((s, x) => s + x.amount, 0);
  return `${n} ${n === 1 ? 'payment is' : 'payments are'} waiting${all ? `: ${kes(all)}${t.held.length ? ' and what isn’t known yet' : ''}` : ''}.`;
}

export const ASIDE: Record<'test_payment' | 'provider_says_not_paid', (kind: string) => string> = {
  test_payment: () => 'It was a test. No money moved.',
  provider_says_not_paid: (kind) => `The money never reached our ${provider(kind)} account.`,
};
export const providerName = provider;
