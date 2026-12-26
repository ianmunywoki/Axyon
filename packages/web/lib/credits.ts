import type { Refund } from './api';
import { formatDate } from './money';
import { kes } from './moneyIn';

// A client's credit and refunds of it, in words. What can be done about each is the API's answer
// (services/credits.ts): nothing here decides anything.

export const REFUND_STATE: Record<Refund['state'], { label: string; tone: string }> = {
  asked: { label: 'Waiting for approval', tone: 'warning' },
  approved: { label: 'Approved, to be paid', tone: 'warning' },
  paid: { label: 'Paid back', tone: 'success' },
  reversed: { label: 'Undone', tone: 'neutral' },
  declined: { label: 'Declined', tone: 'neutral' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral' },
};

const quoted = (words: string | null) => (words ? ` “${words}”` : '');
/** "your Bank account", "your KCB savings account". */
const from = (r: Refund) => `your ${r.account.name}${/account$/i.test(r.account.name) ? '' : ' account'}`;
/** A person's own words, closed with a full stop when more follows. */
const ends = (words: string) => (/[.!?]”$/.test(words) ? words : words.replace(/”$/, '.”'));
const day = (iso: string) => formatDate(new Date(Date.parse(iso) + 3 * 3_600_000).toISOString().slice(0, 10));

/** Where a refund stands and who took it there, in one or two sentences. */
export function refundLine(r: Refund): string {
  const asker = r.asked.mine ? 'You' : r.asked.by;
  switch (r.state) {
    case 'asked': return `${asker} asked on ${day(r.asked.at)}.${ends(quoted(r.reason))}${r.can.approve ? '' : ' Someone else has to approve it.'}`;
    case 'approved': return r.lapsed ? `${r.approved!.by} approved it and may not approve refunds any more, so it needs approving again.`
      : `${r.approved!.alone ? `${r.approved!.by} approved it alone: nobody else could.` : `${r.approved!.by} approved it.`} Pay the client from ${from(r)}, then press “I’ve paid it”.`;
    case 'paid': return `Paid from ${from(r)} on ${formatDate(r.paid!.on)}, reference ${r.paid!.reference}. ${asker} asked, ${r.approved!.alone ? `and ${r.approved!.by} approved it alone` : `${r.approved!.by} approved`}.`;
    case 'reversed': return `${r.reversed!.by} undid it on ${day(r.reversed!.at)}.${ends(quoted(r.reversed!.reason))} The client has the credit again.`;
    case 'declined': return `${r.ended!.by} declined it.${quoted(r.ended!.note)}`;
    case 'withdrawn': return `${r.ended!.by} withdrew it.${quoted(r.ended!.note)}`;
  }
}

/** What each step does, before it is taken. */
export const REFUND_STEPS = {
  approve: (r: Refund) => ({ title: `Approve paying ${r.client.name} back ${kes(r.amount)}?`, button: 'Approve',
    lines: [`Somebody can then pay it from ${from(r)}, and record it here.`, 'Axyon doesn’t send the money.', ...(r.can.alone ? ['You had a hand in this, and nobody else can approve it. It is marked as approved by you alone.'] : [])] }),
  decline: (r: Refund) => ({ title: `Decline ${kes(r.amount)}?`, button: 'Decline', lines: [`${r.client.name} keeps the credit, and ${r.asked.by} sees why.`] }),
  withdraw: (r: Refund) => ({ title: `Withdraw this refund?`, button: 'Withdraw it', lines: [`${r.client.name} keeps the ${kes(r.amount)} of credit. Nothing is recorded.`] }),
  paid: (r: Refund) => ({ title: `Have you paid ${r.client.name} ${kes(r.amount)}?`, button: 'Record it', lines: [`Record it only once the money has left ${from(r)}. Axyon doesn’t send it.`, `Your books then show ${kes(r.amount)} less in that account, and less credit for the client.`] }),
  takeBack: (r: Refund) => ({ title: 'Undo this refund?', button: 'Undo refund', lines: [`Do this only if the money was never sent, or came back to you. Your books put ${kes(r.amount)} back in ${from(r)}, on ${formatDate(r.paid!.on)}.`, `${r.client.name} has the credit again, and the reference can be used again.`] }),
} as const;
export type RefundStep = keyof typeof REFUND_STEPS;
