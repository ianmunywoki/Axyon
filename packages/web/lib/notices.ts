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
  request_assigned: (n) => ({
    title: 'A request was given to you',
    detail: String(n.params.number ?? 'At the help desk'),
    verb: 'Open it',
    path: n.subject ? `/help-desk/${n.subject.id}` : '/help-desk',
  }),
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
