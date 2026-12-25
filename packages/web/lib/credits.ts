import type { Refund } from './api';
import { formatDate } from './money';
import { kes } from './moneyIn';

// A client's credit and refunds of it, in words. What can be done about each is the API's answer
// (services/credits.ts): nothing here decides anything.

export const REFUND_STATE: Record<Refund['state'], { label: string; tone: string }> = {
  asked: { label: 'Waiting for approval', tone: 'warning' },
  approved: { label: 'Approved, to be paid', tone: 'warning' },
  paid: { label: 'Paid back', tone: 'success' },
  reversed: { label: 'Taken back', tone: 'neutral' },
  declined: { label: 'Declined', tone: 'neutral' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral' },
};

const quoted = (words: string | null) => (words ? ` “${words}”` : '');
const day = (iso: string) => formatDate(new Date(Date.parse(iso) + 3 * 3_600_000).toISOString().slice(0, 10));

/** Where a refund stands and who took it there, in one or two sentences. */
export function refundLine(r: Refund): string {
  const asker = r.asked.mine ? 'You' : r.asked.by;
  switch (r.state) {
    case 'asked': return `${asker} asked on ${day(r.asked.at)}.${quoted(r.reason)}${r.can.approve ? '' : ' Someone else has to approve it.'}`;
    case 'approved': return r.lapsed ? `${r.approved!.by} approved it and may not approve refunds any more, so it needs approving again.`
      : `${r.approved!.alone ? `${r.approved!.by} approved it alone: nobody else could.` : `${r.approved!.by} approved it.`} Send the money from ${r.account.name}, then say so here.`;
    case 'paid': return `Paid from ${r.account.name} on ${formatDate(r.paid!.on)}, reference ${r.paid!.reference}. ${asker} asked, ${r.approved!.alone ? `and ${r.approved!.by} approved it alone` : `${r.approved!.by} approved`}.`;
    case 'reversed': return `${r.reversed!.by} took it back on ${day(r.reversed!.at)}.${quoted(r.reversed!.reason)} The client has the credit again.`;
    case 'declined': return `${r.ended!.by} declined it.${quoted(r.ended!.note)}`;
    case 'withdrawn': return `${r.ended!.by} withdrew it.${quoted(r.ended!.note)}`;
  }
}

/** What each step does, before it is taken. */
export const REFUND_STEPS = {
  approve: (r: Refund) => ({ title: `Approve ${kes(r.amount)} back to ${r.client.name}?`, button: 'Approve',
    lines: [`${kes(r.amount)} of their credit can then be paid back from ${r.account.name}.`, `Nothing leaves your account from here: somebody sends the money, and says so.`, ...(r.can.alone ? ['You had a hand in this, and nobody else can approve it. It is marked as approved by you alone.'] : [])] }),
  decline: (r: Refund) => ({ title: `Decline ${kes(r.amount)}?`, button: 'Decline', lines: [`${r.client.name} keeps the credit, and ${r.asked.by} sees why.`] }),
  withdraw: (r: Refund) => ({ title: `Withdraw this refund?`, button: 'Withdraw it', lines: [`${r.client.name} keeps the ${kes(r.amount)} of credit. Nothing is recorded.`] }),
  paid: (r: Refund) => ({ title: `${kes(r.amount)} sent to ${r.client.name}?`, button: 'Record it', lines: [`Say so once the money has left ${r.account.name}. Axyon doesn’t send it.`, `${kes(r.amount)} comes out of ${r.account.name} in the books, and off the client’s credit.`] }),
  takeBack: (r: Refund) => ({ title: `Take this refund back?`, button: 'Take it back', lines: [`For a refund that was never sent, or came back. ${kes(r.amount)} returns to ${r.account.name} in the books, on ${formatDate(r.paid!.on)}.`, `${r.client.name} has the credit again, and the reference can be used again.`] }),
} as const;
export type RefundStep = keyof typeof REFUND_STEPS;
