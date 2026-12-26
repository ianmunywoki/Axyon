// "For you" on Home: what each kind of notice says, and where it leads. A part that adds a kind
// (packages/api/src/services/notices.ts) adds its words here.

export interface Notice {
  id: string;
  kind: string;
  subject: { type: string; id: string } | null;
  /** Ids and numbers only. */
  params: Record<string, string | number>;
  at: string;
  /** From a rule: whose it is. */
  by?: string;
}
export interface NoticeWords { title: string; detail: string; verb: string; /** Null: nothing to open, only to know. */ path: string | null }

/** About one help desk request: its number, and the way to it. */
const request = (n: Notice, title: string): NoticeWords => ({
  title, detail: String(n.params.number ?? 'At the help desk'), verb: 'Open it', path: n.subject ? `/help-desk/${n.subject.id}` : '/help-desk',
});

/** From a company's own rule: the record's number, whose rule it was, and the way to the record. */
const fromRule = (n: Notice, title: string, place: string, list = place): NoticeWords => ({
  title, detail: `${n.params.number ? `${n.params.number} · set` : 'Set'} up by ${n.by ?? 'someone who has left'}`, verb: 'Open it', path: n.subject ? `${place}/${n.subject.id}` : list,
});
/** About a rule itself, for its author and the owner. */
const aboutRule = (n: Notice, title: string, detail: string): NoticeWords => ({ title, detail, verb: 'See the rule', path: n.subject ? `/settings/rules/${n.subject.id}` : '/settings/rules' });
const days = (n: Notice) => `${Number(n.params.days ?? 0)} day${Number(n.params.days) === 1 ? '' : 's'}`;

const WORDS: Record<string, (n: Notice) => NoticeWords> = {
  mail_over_limit: (n) => ({
    title: 'Some email is being held back',
    detail: Number(n.params.limit) === 10 ? 'More than 10 messages in an hour were meant for one address · the rest wait for you' : 'Your company reached 500 messages in 24 hours · the rest wait for you',
    verb: 'See email',
    path: '/settings/email',
  }),
  mail_trouble: () => ({
    title: 'Axyon can’t send your email',
    detail: 'Your mail server refused Axyon or isn’t answering · messages wait, and are dropped if they wait too long',
    verb: 'See why',
    path: '/settings/email',
  }),
  request_assigned: (n) => request(n, 'A request was given to you'),
  request_reply_soon: (n) => request(n, 'A first reply is due soon'),
  request_due_soon: (n) => request(n, 'A request is due to be resolved soon'),
  request_reply_late: (n) => request(n, 'A first reply missed its target'),
  request_late: (n) => request(n, 'A request missed its target'),
  request_unassigned: (n) => request(n, 'A request has nobody yet'),
  rule_invoice_issued: (n) => fromRule(n, 'An invoice was issued', '/invoices'),
  rule_invoice_paid: (n) => fromRule(n, 'An invoice was paid in full', '/invoices'),
  rule_invoice_overdue: (n) => fromRule(n, `An invoice is ${days(n)} late`, '/invoices'),
  rule_quote_accepted: (n) => fromRule(n, 'A quote was accepted', '/quotes'),
  rule_quote_declined: (n) => fromRule(n, 'A quote was declined', '/quotes'),
  rule_bill_recorded: (n) => fromRule(n, 'A bill was recorded', '/spend/bills', '/spend'),
  rule_bill_due: (n) => fromRule(n, Number(n.params.days ?? 0) === 0 ? 'A bill is due today' : `A bill is due in ${days(n)}`, '/spend/bills', '/spend'),
  rule_deal_moved: (n) => fromRule(n, 'A deal moved to another stage', '/pipeline/deals', '/pipeline'),
  rule_request_opened: (n) => fromRule(n, 'A client’s request came in', '/help-desk'),
  rule_request_late: (n) => fromRule(n, 'A client’s request missed its target', '/help-desk'),
  rule_stopped: (n) => aboutRule(n, 'A rule has stopped', 'Axyon switched it off · its page says why'),
  rule_held: (n) => aboutRule(n, 'A rule is running too often', 'Some of its runs were left out · it stops if this goes on'),
  rules_full: () => ({ title: 'Rules have told you 50 things today', detail: 'The most in a day · what came after is left out, and is still on the records themselves', verb: '', path: null }),
  mail_failed: () => ({
    title: 'An email couldn’t be delivered',
    detail: 'Axyon has stopped trying · the log says why',
    verb: 'See why',
    path: '/settings/email',
  }),
};

/** The words for a notice. One this version of the app doesn't know yet is left out rather than shown as a code. */
export const noticeWords = (n: Notice): NoticeWords | null => (Object.hasOwn(WORDS, n.kind) ? WORDS[n.kind]!(n) : null);

/** How long ago, in a word or two; the date once it is a week old. */
export function ago(iso: string, now: number): string {
  const min = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return d === 1 ? 'yesterday' : `${d} days ago`;
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Nairobi' });
}
