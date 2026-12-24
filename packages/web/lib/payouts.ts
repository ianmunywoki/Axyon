import type { HeldReason, PayoutCharge, PayoutDispute, PayoutRow, PayoutsGlance } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { plural } from '@/lib/viz/format';

// Paystack's payouts in words, and which payments a payout holds. The API and the database decide what
// is booked; nothing here does.

/** Why a payout Paystack made is not in the books yet, and what to do about it. */
export const HELD: Record<HeldReason, { what: string; next: string }> = {
  unknown_charge: { what: 'It holds a payment Axyon has no record of.', next: 'Find that payment in Paystack and record it in Money in, with Paystack’s reference.' },
  charge_waiting: { what: 'One of its payments is still waiting to be confirmed.', next: 'Confirm that payment in Money in first.' },
  charge_differs: { what: 'Paystack’s amount for one of its payments isn’t the amount recorded here.', next: 'Compare the payments with Paystack.' },
  charge_settled: { what: 'One of its payments is already in another payout.', next: 'Compare the two payouts in Paystack.' },
  deduction: { what: 'Paystack took something off besides its fees, such as a refund or a lost dispute.', next: 'Axyon can’t book this kind yet. It waits here: don’t record it another way, or it may be counted twice.' },
  figures: { what: 'Paystack’s figures for it don’t add up to the cent.', next: 'Open it in Paystack and ask them about it.' },
  currency: { what: 'It isn’t in Kenya shillings.', next: 'Axyon can’t book this kind yet. It waits here: don’t record it another way, or it may be counted twice.' },
  too_many: { what: 'It holds more payments than Axyon can read at once.', next: 'Axyon can’t book this kind yet. It waits here: don’t record it another way, or it may be counted twice.' },
  no_payout_account: { what: 'Axyon doesn’t know which account Paystack pays into.', next: 'The owner chooses it in Settings › Online payments.' },
  not_posted: { what: 'The books wouldn’t take it, for example because they are locked to today.', next: 'Your accountant can check the locked period and the accounts.' },
};

export const PAYOUT_STATE: Record<PayoutRow['state'], { label: string; tone: 'neutral' | 'success' | 'warning' | 'critical'; rank: number }> = {
  held: { label: 'Needs a look', tone: 'warning', rank: 0 },
  failed: { label: 'Not paid out', tone: 'critical', rank: 1 },
  pending: { label: 'On its way', tone: 'neutral', rank: 2 },
  booked: { label: 'In the books', tone: 'success', rank: 3 },
};

const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** "Paystack holds KES 114,304 from 2 payments, usually in your account by Mon 14 Dec." */
export function holdingWords(h: PayoutsGlance['holding'], today: string): string {
  if (!h.count) return 'Paystack holds nothing for you right now.';
  const due = h.expectedBy && h.expectedBy >= today ? `, usually in your account by ${weekday(h.expectedBy)}` : '';
  return `Paystack holds ${kes(h.amount)} from ${plural(h.count, 'payment')}${due}.`;
}

const moment = (iso: string) => new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });

/** One dispute in a line: what is questioned, and who has to answer. */
export function disputeWords(d: PayoutDispute): { what: string; next: string } {
  const amount = d.amount === null ? 'a payment' : d.currency && d.currency !== 'KES' ? `${d.currency} ${kes(d.amount).replace('KES ', '')}` : kes(d.amount);
  const who = d.client ? `${d.client}’s bank` : 'A client’s bank';
  const paid = d.paidOn ? ` paid on ${formatDate(d.paidOn)}` : ' paid through Paystack';
  return {
    what: `${who} is disputing ${amount}${paid}.`,
    next: !d.waitingForYou
      ? 'You have answered, or Paystack is looking at it. There is nothing to do for now.'
      : d.dueAt
        ? `Answer it in Paystack by ${moment(d.dueAt)}. If nobody answers in time, Paystack gives the money back.`
        : 'Answer it in Paystack today: it allows 16 hours, and then gives the money back.',
  };
}

/**
 * Which payments a payout of `net` most likely holds: the oldest ones in a row that come to exactly
 * that, less Paystack's fees; else any run of days that does. Null when no run fits: the person
 * chooses. Only a starting point, and the figures are checked again when it is recorded.
 */
export function proposePayout(charges: readonly PayoutCharge[], net: number): string[] | null {
  const known = charges.filter((c) => c.fee !== null).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  if (net <= 0) return null;
  const run = (items: { ids: string[]; net: number }[]): string[] | null => {
    for (let from = 0; from < items.length; from++) {
      let sum = 0;
      for (let to = from; to < items.length && sum < net; to++) {
        sum += items[to]!.net;
        if (sum === net) return items.slice(from, to + 1).flatMap((x) => x.ids);
      }
    }
    return null;
  };
  const days = new Map<string, { ids: string[]; net: number }>();
  for (const c of known) {
    const d = days.get(c.date) ?? { ids: [], net: 0 };
    d.ids.push(c.id);
    d.net += c.amount - c.fee!;
    days.set(c.date, d);
  }
  // Whole days first: Paystack batches by day.
  return run([...days.values()]) ?? run(known.map((c) => ({ ids: [c.id], net: c.amount - c.fee! })));
}
