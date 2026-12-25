import { badRequest } from '../errors.js';

// What each kind of message says (waves 2 and 3 design, 2.4). The text is built here, on the server,
// from a fixed layout; what people typed goes in as text and nothing else. Plain text only.
//
// The kinds are the rows of `message_kinds` (migration 0031), and messages-out.test.ts checks that
// the two lists agree.

/** Where the token goes. The database allows it once, and only on a message that carries a token. */
export const SECRET_MARK = '[[axyon:secret]]';

/** Values a caller gives. Text is what people wrote; `path` is a path in Axyon, written by code, never by a person. */
export interface LayoutParams {
  /** A person's or a document's name, a title: one line. */
  [key: string]: string | number | undefined;
}
interface Given { company: string; link: string | null; p: (key: string, max?: number) => string; opt: (key: string, max?: number) => string | null; long: (key: string) => string; n: (key: string) => number }
interface Layout {
  subject: (g: Given) => string;
  body: (g: Given) => (string | null)[];
}

const YOURS_ALONE = 'The link is yours alone. Please don’t forward it. The page asks for a code, which Axyon emails to this same address.';

const MESSAGE_KINDS = {
  mail_test: {
    subject: (g) => `Test message from ${g.company}`,
    body: () => ['This is a test message from Axyon.', 'It reached you, so your mail server is set up and Axyon can send email for your company.'],
  },
  portal_sign_in: {
    subject: (g) => `Sign in to ${g.company}`,
    body: (g) => [`Here is your link to sign in to ${g.company}’s client portal:`, g.link, `It works once, for ${g.n('minutes')} minutes.`,
      'If you didn’t ask for it, ignore this message. Nobody can sign in without the link.'],
  },
  portal_invite: {
    subject: (g) => `${g.company} invites you to their client portal`,
    body: (g) => [`${g.p('inviter')} at ${g.company} has invited you to their client portal, where you can see your documents and messages with them.`, 'Open this link to start:', g.link,
      `It works once, for ${g.n('days')} days. If you weren’t expecting it, ignore this message.`],
  },
  // The words of these three are the database's too (sign_words): it takes no others.
  signing_request: {
    subject: (g) => `${g.company} asks you to sign: ${g.p('document')}`,
    body: (g) => [`${g.p('sender')} at ${g.company} asks you to read and sign “${g.p('document')}”.`, g.opt('note', 2000), 'Read it here:', g.link, YOURS_ALONE, g.opt('draft')],
  },
  signing_reminder: {
    subject: (g) => `Reminder to sign: ${g.p('document')}`,
    body: (g) => [`“${g.p('document')}” from ${g.company} is still waiting for your signature.`, 'Read it here:', g.link, YOURS_ALONE, g.opt('draft')],
  },
  signing_ended: {
    subject: (g) => `No longer for signing: ${g.p('document')}`,
    body: (g) => [`“${g.p('document')}” from ${g.company} is no longer waiting for signatures. ${g.p('why')}`, 'You don’t need to do anything.', g.opt('draft')],
  },
  signing_done: {
    subject: (g) => `Signed by everyone: ${g.p('document')}`,
    body: (g) => [`Everyone has signed “${g.p('document')}”.`, g.link && 'See the signed document here:', g.link],
  },
  ticket_received: {
    subject: (g) => `We have your message (${g.p('number', 40)}): ${g.p('title')}`,
    body: (g) => [`Thank you. ${g.company} has your message “${g.p('title')}”. Its number is ${g.p('number', 40)}.`, g.link && 'Follow it here:', g.link],
  },
  ticket_reply: {
    subject: (g) => `Reply from ${g.company} (${g.p('number', 40)}): ${g.p('title')}`,
    body: (g) => [`${g.p('author')} at ${g.company} replied:`, g.long('reply'), g.link && 'See the whole conversation here:', g.link],
  },
  ticket_rating: {
    subject: (g) => `How did we do? (${g.p('number', 40)})`,
    body: (g) => [`${g.company} has closed “${g.p('title')}” (${g.p('number', 40)}).`, 'Tell us how we did. It takes a moment:', g.link, 'The link works once, for 30 days.'],
  },
  statement: {
    subject: (g) => `Your statement from ${g.company}, ${g.p('period', 60)}`,
    body: (g) => [`Your statement of account with ${g.company} for ${g.p('period', 60)} is ready.`, g.opt('note', 2000), g.link && 'See it here:', g.link],
  },
} as const satisfies Record<string, Layout>;

export type MessageKind = keyof typeof MESSAGE_KINDS;
export const messageKinds = Object.keys(MESSAGE_KINDS) as MessageKind[];
export const isMessageKind = (k: unknown): k is MessageKind => typeof k === 'string' && Object.hasOwn(MESSAGE_KINDS, k);

/** What the owner's log calls each kind. */
export const KIND_WORDS: Record<MessageKind, string> = {
  mail_test: 'Test message', portal_sign_in: 'Portal sign-in link', portal_invite: 'Portal invitation', signing_request: 'Request to sign',
  signing_reminder: 'Reminder to sign', signing_ended: 'No longer for signing', signing_done: 'Signed by everyone', ticket_received: 'Ticket received', ticket_reply: 'Ticket reply',
  ticket_rating: 'How did we do?', statement: 'Statement',
};

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** Control characters in longer text, line breaks and tabs apart. */
const CONTROL_BUT_LINES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** One line of text for a header: a line break in it is refused, not removed, so nobody can add a header of their own. */
export function headerText(value: unknown, max: number, label: string): string {
  const s = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!s) throw badRequest('MISSING_FIELD', `${label} is needed`);
  if (CONTROL.test(s)) throw badRequest('INVALID_TEXT', `${label} must be one line of plain text`);
  if (s.length > max) throw badRequest('TOO_LONG', `${label} is too long (keep it under ${max} characters)`);
  return s;
}
/** Text can't stand in for the token's place. Round brackets, so that what is left can't fold back into the mark. */
const plain = (s: string) => s.replaceAll(SECRET_MARK, '(axyon:secret)');

/** The subject and the text of a message. `link` is the whole address, with SECRET_MARK where a token goes. */
export function buildMessage(kind: MessageKind, company: string, link: string | null, params: LayoutParams): { subject: string; body: string } {
  const p = (key: string, max = 200) => plain(headerText(params[key], max, `“${key}”`));
  const long = (key: string, max = 15_000) => {
    const v = params[key];
    const s = typeof v === 'string' ? v.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim() : '';
    if (!s) throw badRequest('MISSING_FIELD', `“${key}” is needed`);
    if (CONTROL_BUT_LINES.test(s)) throw badRequest('INVALID_TEXT', `“${key}” must be plain text`);
    if (s.length > max) throw badRequest('TOO_LONG', `“${key}” is too long (keep it under ${max} characters)`);
    return plain(s);
  };
  const given: Given = {
    company: plain(company.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()), link, p, long,
    opt: (key, max) => (params[key] === undefined || params[key] === '' ? null : long(key, max)),
    n: (key) => {
      const v = params[key];
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw badRequest('MISSING_FIELD', `“${key}” must be a whole number`);
      return v;
    },
  };
  const layout: Layout = MESSAGE_KINDS[kind];
  const chars = [...layout.subject(given)];
  // Cut by whole characters, so half an emoji is never left at the end.
  let subject = chars.join('');
  while (subject.length > 200) { chars.pop(); subject = `${chars.join('')}…`; }
  const body = [...layout.body(given).filter((l): l is string => !!l), `${given.company}\nSent with Axyon`].join('\n\n');
  return { subject, body };
}
