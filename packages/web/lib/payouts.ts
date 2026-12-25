import type { HeldReason, PayoutCharge, PayoutDifference, PayoutDispute, PayoutList, PayoutRow, PayoutsGlance } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { plural } from '@/lib/viz/format';

// Paystack's payouts in words, and which payments a payout holds. The API and the database decide what
// is booked; nothing here does.

/** Why a payout Paystack made is not in the books yet, and what to do about it. */
export const HELD: Record<HeldReason, { what: string; next: string }> = {
  hand_differs: { what: 'It isn’t quite the payout recorded by hand.', next: 'Compare the two with Paystack.' },
  changed_since: { what: 'It is in the books, and Paystack now says it wasn’t paid out.', next: 'Ask Paystack what happened. Your accountant can put the books right with a journal.' },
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
  booked: { label: 'In the books', tone: 'success', rank: 5 },
  waiting: { label: 'Waiting for approval', tone: 'warning', rank: 0 },
  matched: { label: 'Needs a look', tone: 'warning', rank: 0 },
  declined: { label: 'Not approved', tone: 'neutral', rank: 6 },
};

/** The state a payout's row shows: one recorded by hand stays marked until Paystack shows it, and one a person closed says so. */
export function payoutState(p: PayoutRow): { label: string; tone: 'neutral' | 'success' | 'warning' | 'critical'; rank: number } {
  if (p.unseen) return { label: 'Not seen at Paystack yet', tone: 'warning', rank: 1 };
  if (p.reason) return PAYOUT_STATE.held;
  if (p.word?.kind === 'same') return { label: 'Same as by hand', tone: 'neutral', rank: 6 };
  if (p.word?.kind === 'closed') return { label: 'Closed', tone: 'neutral', rank: 6 };
  if (p.state === 'declined' && p.declined && !p.declined.by) return { label: 'Paystack came first', tone: 'neutral', rank: 6 };
  return PAYOUT_STATE[p.state];
}

/** Each thing that differs between Paystack's payout and the one recorded by hand, with both sides. */
function difference(d: PayoutDifference, p: PayoutRow, paysInto: string | null): string {
  const like = p.like!;
  switch (d) {
    case 'reference': return `Paystack’s number is ${p.reference}, not ${like.reference}`;
    case 'date': return `Paystack dates it ${formatDate(p.date)}, not ${formatDate(like.date)}`;
    case 'account': return paysInto ? `Paystack pays into ${paysInto}, and it was recorded into ${like.account}` : `it was recorded into ${like.account}, and the owner hasn’t said which account Paystack pays into`;
    case 'amount': return p.net !== null && p.net !== like.net ? `Paystack paid out ${kes(p.net)}, not ${kes(like.net)}` : 'the figures behind it differ';
    case 'payments': return 'it holds other payments';
    case 'status': return 'Paystack says it was not paid out';
  }
}
const joined = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join('; ')}; and ${parts.at(-1)}`);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What a payout's row says under it: why it waits, for whom, and what to do. Null when there is nothing to say. */
export function payoutWords(p: PayoutRow, list: Pick<PayoutList, 'connected' | 'payoutAccount'>): { what: string; next: string } | null {
  if (p.state === 'waiting') {
    return { what: `${p.byHand ?? 'Someone'} recorded it by hand, and it isn’t in the books yet.`,
      next: p.approvesOwn ? 'Nobody else can approve it, so you can, with a note.' : p.canApprove ? 'Check it against your bank or Paystack, then approve it.' : 'Someone else has to approve it.' };
  }
  if (p.state === 'declined') {
    if (!p.declined?.by) return { what: 'Paystack reported this money before it was approved, so Axyon booked Paystack’s own payout.', next: '' };
    return { what: p.declined.by === p.byHand ? `${p.byHand} took it back.` : `${p.declined.by} turned it down.`, next: p.declined.note ? `“${p.declined.note}”` : '' };
  }
  if (p.word) {
    const what = { same: 'the same payout as the one recorded by hand', closed: 'needing nothing more', looked_into: 'looked into' }[p.word.kind];
    return { what: `${p.word.by} marked it as ${what} on ${formatDate(p.word.on)}.`, next: `“${p.word.note}”` };
  }
  if (p.reason === 'hand_differs' && p.like && p.differs) {
    return { what: `It isn’t quite the payout ${p.like.byHand ?? 'someone'} recorded by hand on ${formatDate(p.like.date)}.`, next: `${capital(joined(p.differs.map((d) => difference(d, p, list.payoutAccount?.name ?? null))))}.` };
  }
  if (p.reason) return HELD[p.reason];
  if (p.unseen) {
    if (p.compared) return { what: 'Paystack reports a payout like it, and something differs.', next: 'Someone has to compare the two.' };
    if (p.late) return { what: 'Paystack hasn’t shown this payout, more than five working days on.', next: 'Look for it in Paystack, under Payouts, and in your bank. The money may not have come.' };
    return { what: 'It is in the books on the word of the people who recorded and approved it.', next: list.connected ? 'Axyon looks for it at Paystack every hour.' : 'Axyon will look for it once it can ask Paystack.' };
  }
  return null;
}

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
