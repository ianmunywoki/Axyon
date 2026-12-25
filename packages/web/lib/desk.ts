// The help desk in the web app: what the API sends, the words for it, and text from outside the
// company made safe to show. "Ticket" is the code's word; on screen it is always "request".

export type Priority = 'urgent' | 'high' | 'normal' | 'low';
export type RequestStatus = 'new' | 'open' | 'waiting_client' | 'resolved' | 'closed';

export interface RequestSummary {
  id: string;
  number: string;
  subject: string;
  source: 'staff' | 'portal' | 'email';
  priority: Priority;
  status: RequestStatus;
  client: { id: string; name: string | null } | null;
  contact: { id: string; name: string | null } | null;
  assignee: { id: string; name: string } | null;
  group: string | null;
  category: string | null;
  raisedBy: { id: string; name: string } | null;
  openedAt: string;
  firstRespondedAt: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
  timing: Timing | null;
  missed: { firstReply: boolean; resolution: boolean };
}
/** How an open request stands against its next target. Minutes are working minutes; below zero, past it. */
export interface Timing {
  next: 'first_reply' | 'resolution';
  /** Null while the clock stands still. */
  dueAt: string | null;
  left: number;
  /** The part of the target used: 1 is due, more is past. */
  used: number;
  paused: boolean;
  late: boolean;
}
export interface RequestList { requests: RequestSummary[]; more: boolean; seesAll: boolean }

export interface RequestMessage {
  id: string;
  kind: 'reply' | 'note' | 'client' | 'system';
  /** Null once removed. */
  body: string | null;
  author: { id: string; name: string } | null;
  at: string;
  removed: { at: string; by: string } | null;
  /** What became of its email: only for who wrote it, and the owner. */
  email: 'waiting' | 'sent' | 'not_sent' | null;
}
/** Time spent on a request, for staff alone. */
export interface RequestTime {
  /** Where it goes. No id for someone who can’t open projects. */
  project: { id: string | null; name: string; open: boolean } | null;
  /** Everyone’s hours, or only this person’s. */
  everyones: boolean;
  hours: number;
  entries: { id: string; date: string; hours: number; note: string | null; billable: boolean; by: { id: string; name: string }; canRemove: boolean }[];
  canLog: boolean;
  canChoose: boolean;
}
export interface RequestEvent { kind: string; field: string | null; from: string | null; to: string | null; by: string | null; at: string }
export interface RequestDetail {
  request: Omit<RequestSummary, 'contact'> & {
    description: string | null;
    contact: { id: string; name: string | null; jobTitle?: string | null; email?: string | null; phone?: string | null } | null;
    mergedInto: { id: string | null; number: string | null } | null;
    /** The support plan that covers it. `owesLate`: the client has an invoice more than 30 days late. */
    plan: { name: string; invoiceRepeats: 'monthly' | 'quarterly' | 'yearly' | null; owesLate: boolean } | null;
  };
  messages: RequestMessage[];
  events: RequestEvent[];
  time: RequestTime;
  /** What the client said when asked how it went. Null: they haven’t been asked. `to`: the address asked, shortened, for someone who may see the contact. `problem`: why no link reached them. */
  rating: { askedAt: string; until: string; given: { score: number; comment: string | null; at: string } | null; to: string | null; waiting: boolean; problem: string | null } | null;
  /** The statuses it can go to next, for someone who may move it. */
  moves: RequestStatus[];
  can: { answer: boolean; edit: boolean; removeMessages: boolean; /** The request names someone who can be emailed. */ email: boolean; openClient: boolean };
}

export const PRIORITIES: Priority[] = ['urgent', 'high', 'normal', 'low'];
export const PRIORITY_WORDS: Record<Priority, string> = { urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low' };
export const STATUSES: RequestStatus[] = ['new', 'open', 'waiting_client', 'resolved', 'closed'];
export const STATUS_WORDS: Record<RequestStatus, { label: string; tone: 'axis' | 'neutral' | 'warning' | 'success' }> = {
  new: { label: 'New', tone: 'axis' },
  open: { label: 'Open', tone: 'neutral' },
  waiting_client: { label: 'Waiting for the client', tone: 'warning' },
  resolved: { label: 'Resolved', tone: 'success' },
  closed: { label: 'Closed', tone: 'neutral' },
};
/** What each move is called on its button. Resolved to open is a reopening. */
export function moveWords(from: RequestStatus, to: RequestStatus): string {
  if (to === 'open') return from === 'resolved' ? 'Reopen' : 'Open';
  return { new: 'New', waiting_client: 'Wait for the client', resolved: 'Resolve', closed: 'Close' }[to];
}

/** What became of a reply's email, once it is saved. */
export const mailWords = (mail: 'queued' | 'held' | 'failed' | null, name: string | null) =>
  mail === 'queued' ? `Saved, and on its way to ${name ?? 'the client'} by email.`
    : mail === 'held' ? 'Saved, but not emailed: email is off, or too many have gone today. Tell the client yourself.'
      : mail === 'failed' ? 'Saved, but the email couldn’t be made. Tell the client yourself.'
      : 'Saved. There is nobody to email on this request, so tell the client yourself.';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Whole days since it was opened. */
export const ageDays = (openedAt: string, now: number) => Math.max(0, (now - Date.parse(openedAt)) / DAY);

/** "just now", "20 minutes ago", "3 hours ago", "yesterday", "5 days ago". */
export function ageWords(at: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(at));
  const some = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'} ago`;
  if (ms < 60_000) return 'just now';
  if (ms < HOUR) return some(Math.floor(ms / 60_000), 'minute');
  if (ms < DAY) return some(Math.floor(ms / HOUR), 'hour');
  const days = Math.floor(ms / DAY);
  return days === 1 ? 'yesterday' : some(days, 'day');
}

const NUMBERS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const count = (n: number) => NUMBERS[n] ?? String(n);

/** The page's one sentence: "Seven requests are open. Two are past their target." */
export function summary(rows: readonly Pick<RequestSummary, 'status' | 'timing'>[]): string {
  const open = rows.filter((r) => r.status !== 'closed' && r.status !== 'resolved');
  if (open.length === 0) return 'No requests are open.';
  const late = open.filter((r) => r.timing?.late).length;
  const first = `${count(open.length)} ${open.length === 1 ? 'request is' : 'requests are'} open.`;
  if (late === 0) return `${first} ${open.length === 1 ? 'It is' : 'All are'} within target.`;
  return `${first} ${late === open.length && late > 1 ? 'All' : count(late)} ${late === 1 ? 'is past its target' : 'are past their target'}.`;
}

/** "25 working minutes", "2 working hours", "1½ working hours". */
export function workWords(minutes: number, word = 'working '): string {
  const m = Math.max(1, Math.round(Math.abs(minutes)));
  if (m < 60) return `${m} ${word}minute${m === 1 ? '' : 's'}`;
  const half = Math.round(m / 30) / 2;
  const whole = Math.floor(half);
  return `${whole}${half > whole ? '½' : ''} ${word}hour${half === 1 ? '' : 's'}`;
}
/** Where a request stands, in a sentence: "First reply due in 2 working hours". */
export function timingWords(t: Timing): string {
  const what = t.next === 'first_reply' ? 'First reply' : 'Resolving it';
  if (t.paused) return t.late ? 'Past its target. The clock stands still while it waits.' : `The clock stands still while it waits. ${workWords(t.left)} left after that.`;
  return t.late ? `${what} is ${workWords(t.left)} late` : `${what} due in ${workWords(t.left)}`;
}
/** The same for a table cell: "2 hours left", "3 hours late". */
export const timingShort = (t: Timing) => (t.paused ? (t.late ? 'Late, waiting' : 'Waiting') : `${workWords(t.left, '')} ${t.late ? 'late' : 'left'}`);
/** A closed request's targets. */
export const missedWords = (m: RequestSummary['missed']) => (m.firstReply && m.resolution ? 'Both missed' : m.firstReply ? 'First reply late' : m.resolution ? 'Resolved late' : 'Met');

/** What each score is called, on the page a client answers on and beside their answer. */
export const SCORE_WORDS: Record<number, string> = { 1: 'Poor', 2: 'Not good', 3: 'All right', 4: 'Good', 5: 'Very good' };

const STATUS_LOWER = (s: string | null) => (s && Object.hasOwn(STATUS_WORDS, s) ? STATUS_WORDS[s as RequestStatus].label.toLowerCase() : 'another status');
const PRIORITY_LOWER = (s: string | null) => (s && Object.hasOwn(PRIORITY_WORDS, s) ? PRIORITY_WORDS[s as Priority].toLowerCase() : 'another priority');

/** One line of the history, after the person's name: "gave it to Kevin", "moved it from open to resolved". */
export function eventWords(e: RequestEvent): string {
  switch (e.kind) {
    case 'raised': return e.to === 'portal' ? 'sent it from the client’s own page' : 'raised it';
    case 'status': return `moved it from ${STATUS_LOWER(e.from)} to ${STATUS_LOWER(e.to)}`;
    case 'assignment': return e.to ? (e.from ? `moved it from ${e.from} to ${e.to}` : `gave it to ${e.to}`) : `took it off ${e.from ?? 'its assignee'}`;
    case 'priority': return `changed the priority from ${PRIORITY_LOWER(e.from)} to ${PRIORITY_LOWER(e.to)}`;
    case 'edited':
      if (e.field === 'subject') return `changed the subject from “${e.from}”`;
      if (e.field === 'project') return e.to ? `sent its time to ${e.to}` : 'sent its time back to the plan’s project';
      if (!e.to) return `took off the ${e.field}${e.from ? ` ${e.from}` : ''}`;
      return e.from ? `changed the ${e.field} from ${e.from} to ${e.to}` : `set the ${e.field} to ${e.to}`;
    case 'merged': return e.to ? `merged it into ${e.to}` : `merged ${e.from ?? 'another request'} into it`;
    case 'rated': return `rated it ${SCORE_WORDS[Number(e.to)]?.toLowerCase() ?? ''} (${e.to} of 5)`;
    case 'target_missed': return `marked ${e.to === 'first_reply' ? 'the first reply' : 'it'} past its target`;
    case 'escalation': return 'said its target was close';
    case 'message_removed': return `removed a ${e.from === 'note' ? 'staff note' : e.from === 'client' ? 'message from the client' : 'reply'}`;
    default: return 'updated it';
  }
}

export type TextPart = { text: string } | { href: string; text: string };

/**
 * Text someone typed, cut into plain pieces and web addresses. Only an address that starts with
 * https:// becomes a link, and what it opens is exactly what is written: one that hides its real
 * host behind a name (https://radd.co.ke@elsewhere) stays plain text. Every piece is shown by React
 * as text, so nothing a client writes is ever read as HTML or Markdown.
 */
export function textParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  const plain = (t: string) => {
    if (!t) return;
    const last = parts.at(-1);
    if (last && !('href' in last)) last.text += t;
    else parts.push({ text: t });
  };
  for (const piece of text.split(/(https:\/\/[^\s<>"'`]+)/)) {
    if (!piece.startsWith('https://')) {
      plain(piece);
      continue;
    }
    // Closing punctuation belongs to the sentence. Counted back by hand: a pattern takes minutes on a long run of dots.
    let end = piece.length;
    while (end > 0 && '.,;:!?)]}'.includes(piece[end - 1]!)) end--;
    const address = piece.slice(0, end);
    let ok = false;
    try {
      const u = new URL(address);
      ok = u.protocol === 'https:' && !u.username && !u.password && u.hostname.includes('.');
    } catch {
      /* not an address after all */
    }
    if (ok) parts.push({ href: address, text: address });
    else plain(address);
    plain(piece.slice(address.length));
  }
  return parts;
}

/** Where a request's rating stands, when there is no answer. */
export function askedWords(r: NonNullable<RequestDetail['rating']>, when: (iso: string) => string, now: number): string {
  if (r.problem) return r.problem;
  if (r.waiting) return 'The email asking them is waiting to go.';
  return `Asked ${when(r.askedAt)}${r.to ? ` at ${r.to}` : ''}. ${Date.parse(r.until) > now ? 'No answer yet.' : 'No answer came.'}`;
}
