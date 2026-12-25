// "For you" on Home: what each kind of notice says, and where it leads. A part that adds a kind
// (packages/api/src/services/notices.ts) adds its words here.

export interface Notice {
  id: string;
  kind: string;
  subject: { type: string; id: string } | null;
  /** Ids and numbers only. */
  params: Record<string, string | number>;
  at: string;
}
export interface NoticeWords { title: string; detail: string; verb: string; path: string }

/** About one help desk request: its number, and the way to it. */
const request = (n: Notice, title: string): NoticeWords => ({
  title, detail: String(n.params.number ?? 'At the help desk'), verb: 'Open it', path: n.subject ? `/help-desk/${n.subject.id}` : '/help-desk',
});

/** About a document out for signature. */
const signing = (title: string, detail: string): NoticeWords => ({ title, detail, verb: 'See documents', path: '/documents' });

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
  signing_address: () => ({
    title: 'Check who a document went out to',
    detail: 'Someone sent it for signature to an address they gave themselves in the last week',
    verb: 'See documents',
    path: '/documents',
  }),
  signing_all_signed: () => signing('Everyone has signed a document', 'The last person has signed it'),
  signing_declined: () => signing('Someone declined to sign', 'The document is no longer out for signature'),
  signing_expired: () => signing('A document ran out of time to be signed', 'Send it again if it is still wanted'),
  signing_stopped: () => signing('Someone can no longer sign', 'Their address or your mail server changed, or too many wrong codes were tried · call it off and send a new one'),
  signing_link_trouble: () => signing('A request to sign didn’t go out', 'The email failed three times · check the address and your email settings'),
  signing_drawn_other: () => signing('A document was not sent to be signed', 'Axyon drew it again and it came out differently · call it off, make it again and send the new one'),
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
