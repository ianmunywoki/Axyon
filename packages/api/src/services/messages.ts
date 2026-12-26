import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, tooMany } from '../errors.js';
import { isMailHost } from '../mail/address.js';
import { buildMessage, headerText, isMessageKind, KIND_WORDS, SECRET_MARK, type LayoutParams, type MessageKind } from '../mail/layouts.js';
import { checkedAddresses, DEADLINE_MS, MailError, type MailServer } from '../mail/sender.js';
import type { JobSpec, RunBudget } from '../worker.js';
import { audit, lockCompany } from './books.js';
import type { Actor } from './permissions.js';
import { isUuid } from './validate.js';

// Email out of Axyon, through the company's own mail server (waves 2 and 3 design, 2.4; migration
// 0031). A part that has something to send calls queueMessage() inside its own transaction, and the
// background worker sends it (`mail.out`). Nothing else in Axyon talks to a mail server.
//
// Never logged, here or in the database: addresses, bodies, tokens, the password, and the mail
// server's own words. An error is a short code.

export type Run = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

const ADDRESS = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]{0,61}[A-Za-z0-9]$/;
/** One plain address, as the database allows it (mail_address_ok): no names, commas, quotes, comments or line breaks. */
function mailAddress(value: unknown, label: string): string {
  // Not trimmed of line breaks: a value with one in it is refused as it stands.
  const s = typeof value === 'string' ? value.replace(/^ +| +$/g, '') : '';
  if (!s || s.length > 254 || s.indexOf('@') > 64 || !ADDRESS.test(s)) throw badRequest('INVALID_EMAIL', `${label} must be one email address, like accounts@example.co.ke`);
  return s;
}

const passwordContext = (companyId: string) => `mail:${companyId}:password`;
const secretContext = (companyId: string, messageId: string) => `mail:${companyId}:${messageId}:secret`;

// ------------------------------------------------------------------ queueing

export interface OutgoingMessage {
  kind: MessageKind;
  /** One person. */
  to: { address: string; name?: string | null };
  /** The record it is about, for finding it later. */
  related?: { type: string; id: string };
  /** What the kind's layout needs (mail/layouts.ts). */
  params?: LayoutParams;
  /** A page of Axyon to link to, as a path written in code. With a secret it ends in a slash, and the token follows it. */
  path?: string;
  /** A one-time token (letters, digits, - and _). It is sealed, put into the text only as the message is sent, and then wiped. */
  secret?: string;
  /** When the token itself ends, if that is sooner than the kind's own life (`message_kinds.life`): the message is never sent after it. */
  sendBefore?: Date;
  /** Keep it as a draft for a person to send. Never with a secret. */
  draft?: boolean;
}
export type HeldReason = 'off' | 'company_limit' | 'address_limit' | 'person';
/** `held`: it will not be sent. Offer "Copy link", as when email is off. */
export interface QueuedMessage { id: string; status: 'draft' | 'queued' | 'held'; heldReason: HeldReason | null }

/**
 * Put one message in the company's outbox, inside the caller's transaction: if that is undone, so is
 * the message. The caller checks permission first; the database checks its own rule for the kind
 * (`message_kinds`). Answers `held` when email is off or a limit is reached: that is not an error.
 * It takes the company's lock (lockCompany).
 */
export async function queueMessage(sql: Sql, deps: Pick<Deps, 'box' | 'newId' | 'publicUrl'>, m: OutgoingMessage): Promise<QueuedMessage> {
  if (!isMessageKind(m.kind)) throw new Error('queueMessage: not a kind of message');
  if (m.path !== undefined && !/^\/[A-Za-z0-9/_-]*$/.test(m.path)) throw new Error('queueMessage: path must be a plain path in Axyon');
  if (m.secret !== undefined && (!/^[A-Za-z0-9_-]{16,200}$/.test(m.secret) || !m.path?.endsWith('/') || m.draft)) {
    throw new Error('queueMessage: a secret is a token, needs a path ending in a slash, and is never kept in a draft');
  }
  const address = mailAddress(m.to.address, 'The address');
  const name = m.to.name ? headerText(m.to.name, 120, 'The name') : null;
  const { rows: company } = await sql.query<{ id: string; name: string }>(`select id, coalesce(trading_name, legal_name) as name from companies where id = app_company_id()`);
  if (!company[0]) throw new Error('queueMessage: no company is set');
  const link = m.path === undefined ? null : `${deps.publicUrl.replace(/\/+$/, '')}${m.path}${m.secret === undefined ? '' : SECRET_MARK}`;
  const { subject, body } = buildMessage(m.kind, company[0].name, link, m.params ?? {});
  const id = deps.newId();
  const { rows } = await sql.query<{ id: string; status: QueuedMessage['status']; held_reason: HeldReason | null }>(
    `insert into outbound_messages (id, company_id, kind, to_address, to_name, subject, body_text, secret_sealed, related_type, related_id, status, send_before)
     values ($1::uuid, app_company_id(), $2, $3, $4, $5, $6, $7, $8, $9::uuid, $10, $11::timestamptz) returning id, status, held_reason`,
    [id, m.kind, address, name, subject, body, m.secret === undefined ? null : deps.box.seal(m.secret, secretContext(company[0].id, id)), m.related?.type ?? null, m.related?.id ?? null, m.draft ? 'draft' : 'queued', m.sendBefore?.toISOString() ?? null],
  );
  return { id: rows[0]!.id, status: rows[0]!.status, heldReason: rows[0]!.held_reason };
}

// ------------------------------------------------------------------ sending

interface Claimed {
  id: string; claim: string; kind: MessageKind; attempt: number; toAddress: string; toName: string | null; subject: string; body: string; secretSealed: string | null;
  settings: { version: number; host: string; port: number; username: string; passwordSealed: string; fromName: string; fromAddress: string; replyTo: string | null };
}
export interface MailRun { sent: number; failed: number; results: { id: string; ok: boolean; code?: string }[]; /** The mail server gave no answer or refused Axyon, so the rest was left for later. */ stopped?: boolean }

const SEND_LIMIT = 50;
const SEND_BUDGET_SECONDS = 40;
/** A server always has this long to answer, however many companies share the run. */
const LEAST_PATIENCE_MS = 15_000;

/**
 * Send what is due for one company. Each message is claimed in one transaction (so two senders never
 * have the same one), handed to the mail server outside any transaction, and its outcome recorded in
 * another. All three run as the worker's role: the app role can do none of them.
 *
 * A failure is its own message's: it gets its own next try (1, 5, 30, 120 minutes, then failed) and
 * the run goes on. When the server gives no answer at all the run ends for this company, and the
 * company waits 1, 5, then 30 minutes (mail_record_failed), so it can't take the next run from the
 * others; no other message spends a try. A server is waited for only as long as the company's share
 * of the run, though never less than 15 seconds. When the server or the settings refuse before any message is
 * named (a wrong password, say), that is nobody's message: the run ends for this company, it waits
 * the same way, and no message spends a try.
 *
 * A message can go twice only if this process stops between the server's answer and recording it, or
 * can't record it for five minutes and another process takes it. Every try
 * carries the same Message-ID, so a mail server can tell.
 */
export async function sendMailQueue(deps: Deps, companyId: string, opts: { userId?: string; only?: string; budget?: RunBudget } = {}): Promise<MailRun> {
  const asWorker = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_worker', { companyId, ...(opts.userId ? { userId: opts.userId } : {}) }, fn);
  const tried: string[] = [];
  const accepted = unrecorded.get(deps) ?? new Set<string>();
  unrecorded.set(deps, accepted);
  const out: MailRun = { sent: 0, failed: 0, results: [] };
  for (let n = 0; n < (opts.only ? 1 : SEND_LIMIT); n++) {
    if (opts.budget?.expired()) break;
    const m = await asWorker(async (sql) => (await sql.query<{ m: Claimed | null }>(
      `select mail_claim($1::timestamptz, $2::uuid, $3::uuid[]) as m`, [deps.now().toISOString(), opts.only ?? null, tried])).rows[0]?.m ?? null);
    if (!m) break;
    tried.push(m.id);
    let error: MailError | null = null;
    try {
      if (!accepted.has(m.id)) await handOver(deps, companyId, m, opts.budget && Math.min(DEADLINE_MS, Math.max(LEAST_PATIENCE_MS, opts.budget.leftMs())));
    } catch (err) {
      error = err instanceof MailError ? err : new MailError('message', 'NOT_SENT');
    }
    if (!error) {
      try {
        await recordSent(asWorker, deps, m);
        accepted.delete(m.id);
      } catch {
        // It went, and that couldn't be written down (its row is locked, or the database is away).
        // Its claim runs out in five minutes; the others go on.
        accepted.add(m.id);
        out.failed += 1;
        out.results.push({ id: m.id, ok: false, code: 'NOT_RECORDED' });
        continue;
      }
      out.sent += 1;
      out.results.push({ id: m.id, ok: true });
      continue;
    }
    const { code } = error;
    await asWorker((sql) => sql.query(`select mail_record_failed($1::uuid, $2::uuid, $3, $4, $5::int, $6::timestamptz)`, [m.id, m.claim, code, error.kind, m.settings.version, deps.now().toISOString()]));
    out.failed += 1;
    out.results.push({ id: m.id, ok: false, code });
    if (error.kind !== 'message') {
      out.stopped = true;
      break;
    }
  }
  return out;
}

async function handOver(deps: Deps, companyId: string, m: Claimed, patienceMs?: number): Promise<void> {
  const s = m.settings;
  const unseal = (sealed: string, context: string, code: string, kind: 'setup' | 'message') => {
    try {
      return deps.box.open(sealed, context);
    } catch {
      throw new MailError(kind, code);
    }
  };
  const server: MailServer = { host: s.host, port: s.port, username: s.username, password: unseal(s.passwordSealed, passwordContext(companyId), 'PASSWORD_UNREADABLE', 'setup') };
  // The token goes into the text here, for this one send. A function, so "$&" in a token could never mean anything.
  const secret = m.secretSealed === null ? null : unseal(m.secretSealed, secretContext(companyId, m.id), 'TOKEN_UNREADABLE', 'message');
  const text = secret === null ? m.body : m.body.replace(SECRET_MARK, () => secret);
  await deps.mail.send(server, {
    messageId: `<${m.id}@${s.fromAddress.slice(s.fromAddress.indexOf('@') + 1)}>`,
    from: { name: s.fromName, address: s.fromAddress }, replyTo: s.replyTo, to: { name: m.toName, address: m.toAddress }, subject: m.subject, text,
  }, patienceMs);
}

/** Messages a server has accepted that this process couldn't record. Whoever claims one here again records it, and doesn't send it. */
const unrecorded = new WeakMap<Deps, Set<string>>();

/** The server has the message: say so, trying again if the database stumbles, since not saying so would send it twice. */
async function recordSent(asWorker: <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>, deps: Deps, m: Claimed): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await asWorker((sql) => sql.query(`select mail_record_sent($1::uuid, $2::int, $3::timestamptz)`, [m.id, m.settings.version, deps.now().toISOString()]));
      return;
    } catch (err) {
      if (i >= 3) throw err;
      await new Promise((r) => setTimeout(r, 250 * 2 ** i));
    }
  }
}

/** The background worker's job (worker.ts, jobs.ts): every minute, each company with a message due sends its queue, in turns. */
export const mailOutJob: JobSpec = {
  name: 'mail.out',
  whileClosed: 'run',
  everySeconds: 60,
  leaseSeconds: 600,
  budgetSeconds: SEND_BUDGET_SECONDS,
  due: async (sql, deps) => (await sql.query<{ id: string }>(`select mail_companies_due($1::timestamptz) as id`, [deps.now().toISOString()])).rows.map((r) => ({ companyId: r.id })),
  handle: async (deps, companyId, _items, _inCompany, budget) => {
    const r = await sendMailQueue(deps, companyId, { budget });
    return { changed: r.sent, errors: r.failed };
  },
};

// ------------------------------------------------------------------ Settings › Email

function assertOwner(actor: Actor): void {
  if (!actor.isOwner) throw forbidden('Only the company’s owner can open the email settings.');
}

interface SettingsRow {
  mode: 'off' | 'smtp'; host: string | null; port: 465 | 587 | null; username: string | null; has_password: boolean;
  from_name: string | null; from_address: string | null; reply_to: string | null; verified_at: Date | null;
  trouble: string | null; paused_until: Date | null;
}
const NONE: SettingsRow = { mode: 'off', host: null, port: null, username: null, has_password: false, from_name: null, from_address: null, reply_to: null, verified_at: null, trouble: null, paused_until: null };
const settingsRow = async (sql: Sql): Promise<SettingsRow> =>
  (await sql.query<SettingsRow>(`select mode, host, port, username, has_password, from_name, from_address, reply_to, verified_at, trouble, paused_until from mail_settings where company_id = app_company_id()`)).rows[0] ?? NONE;

/** Never the password, sealed or not: only whether there is one. */
export async function getMailSettings(sql: Sql, actor: Actor) {
  assertOwner(actor);
  const s = await settingsRow(sql);
  const { rows } = await sql.query<{ email: string }>(`select email from users where id = $1::uuid`, [actor.userId]);
  return {
    mode: s.mode, host: s.host, port: s.port, username: s.username, hasPassword: s.has_password, fromName: s.from_name, fromAddress: s.from_address, replyTo: s.reply_to,
    verifiedAt: s.verified_at ? new Date(s.verified_at).toISOString() : null,
    /** What stands between Axyon and the mail server now, and when it is tried again. */
    trouble: s.trouble ? { words: mailErrorWords(s.trouble), nextTryAt: s.paused_until ? new Date(s.paused_until).toISOString() : null } : null,
    /** Where a test message goes. */
    testTo: rows[0]!.email,
  };
}

export interface MailSettingsInput { mode?: unknown; host?: unknown; port?: unknown; username?: unknown; password?: unknown; fromName?: unknown; fromAddress?: unknown; replyTo?: unknown }

const hostTrouble = (err: unknown) => {
  if (!(err instanceof MailError)) return err;
  // One answer whatever the reason: a name that leads inside is never told from one that doesn't exist.
  return badRequest('HOST_NOT_USABLE', 'Axyon found no mail server on the public internet under that name. Check the spelling, or try again in a moment.');
};

/** Work out the settings as they would be saved. The host's addresses are checked by the caller, outside any transaction. */
function nextSettings(cur: SettingsRow, input: MailSettingsInput) {
  const given = <T>(v: unknown, keep: T, read: (v: unknown) => T): T | null => (v === undefined ? keep : v === null || v === '' ? null : read(v));
  const host = given(input.host, cur.host, (v) => {
    const h = String(v).trim().toLowerCase().replace(/\.$/, '');
    if (!isMailHost(h)) throw badRequest('INVALID_HOST', 'The mail server is a name on the public internet, like mail.example.co.ke, not a number or a name inside a network');
    return h;
  });
  const port = given(input.port, cur.port, (v) => {
    if (v !== 465 && v !== 587) throw badRequest('INVALID_PORT', 'The port is 465 or 587');
    return v;
  });
  const username = given(input.username, cur.username, (v) => headerText(v, 254, 'The username'));
  const fromName = given(input.fromName, cur.from_name, (v) => headerText(v, 100, 'The sender’s name'));
  const fromAddress = given(input.fromAddress, cur.from_address, (v) => mailAddress(v, 'The sender’s address'));
  const replyTo = given(input.replyTo, cur.reply_to, (v) => mailAddress(v, 'The reply address'));
  let password: string | null = null;
  if (input.password !== undefined && input.password !== null && input.password !== '') {
    if (typeof input.password !== 'string' || input.password.length > 500 || /[\u0000-\u001f\u007f]/.test(input.password)) throw badRequest('INVALID_PASSWORD', 'That isn’t a password Axyon can use. Type it again.');
    password = input.password;
  }
  if (cur.has_password && !password && (host !== cur.host || username !== cur.username)) {
    throw badRequest('PASSWORD_AGAIN', 'Type the password again: the saved one is only ever used with the mail server and username it was typed for.');
  }
  if (input.mode !== undefined && input.mode !== 'off' && input.mode !== 'smtp') throw badRequest('INVALID_MODE', 'Email is off or on');
  const mode = (input.mode as 'off' | 'smtp' | undefined) ?? cur.mode;
  if (mode === 'smtp' && !(host && port && username && (password || cur.has_password) && fromName && fromAddress)) {
    throw badRequest('DETAILS_REQUIRED', 'Fill in the mail server, port, username, password, sender’s name and sender’s address before turning email on');
  }
  return { mode, host, port, username, fromName, fromAddress, replyTo, password };
}

export async function updateMailSettings(run: Run, deps: Deps, input: MailSettingsInput) {
  const first = await run(async (sql, actor) => {
    assertOwner(actor);
    const cur = await settingsRow(sql);
    return { cur, next: nextSettings(cur, input) };
  });
  // Turning email off, or changing a name while it is off, never waits on a name server.
  if (first.next.host && (first.next.mode === 'smtp' || first.next.host !== first.cur.host)) {
    try {
      await checkedAddresses(first.next.host, deps.resolveHost);
    } catch (err) {
      throw hostTrouble(err);
    }
  }
  return run(async (sql, actor) => {
    assertOwner(actor);
    await lockCompany(sql, actor.companyId);
    const cur = await settingsRow(sql);
    const next = nextSettings(cur, input);
    if (next.host !== first.next.host) throw conflict('CHANGED_MEANWHILE', 'The email settings were changed in another window. Look again and save once more.');
    await sql.query(`insert into mail_settings (company_id) values (app_company_id()) on conflict (company_id) do nothing`);
    const values = [next.mode, next.host, next.port, next.username, next.fromName, next.fromAddress, next.replyTo];
    const set = `mode = $1, host = $2, port = $3::int, username = $4, from_name = $5, from_address = $6, reply_to = $7`;
    if (next.password) {
      await sql.query(`update mail_settings set ${set}, password_sealed = $8 where company_id = app_company_id()`, [...values, deps.box.seal(next.password, passwordContext(actor.companyId))]);
    } else {
      await sql.query(`update mail_settings set ${set} where company_id = app_company_id()`, values);
    }
    const changed = (Object.entries({ mode: [cur.mode, next.mode], host: [cur.host, next.host], port: [cur.port, next.port], username: [cur.username, next.username],
      fromName: [cur.from_name, next.fromName], fromAddress: [cur.from_address, next.fromAddress], replyTo: [cur.reply_to, next.replyTo] }))
      .filter(([, [a, b]]) => a !== b).map(([k]) => k).concat(next.password ? ['password'] : []);
    // What changed, by name, and the server: never the password, nor anyone's address.
    await audit(sql, actor, 'mail.settings_updated', 'company', actor.companyId, { mode: next.mode, host: next.host, changed });
    return getMailSettings(sql, actor);
  });
}

/** What a code means, for the owner. */
export function mailErrorWords(code: string | null): string | null {
  if (!code) return null;
  const words: Record<string, string> = {
    NO_ANSWER: 'The mail server didn’t answer.', LOGIN_REFUSED: 'The mail server refused the username or password.', TLS_FAILED: 'The mail server couldn’t prove who it is, or offers no secure connection.',
    HOST_NOT_ALLOWED: 'Axyon finds no mail server on the public internet under that name.', PASSWORD_UNREADABLE: 'The saved password can’t be read. Type it again.',
    EXPIRED: 'It waited too long to be worth sending.', NOT_ACCEPTED: 'The mail server didn’t accept this message.',
  };
  const reply = /^SMTP_(\d{3})$/.exec(code);
  return reply ? `The mail server said no (reply ${reply[1]}).` : words[code] ?? 'This message couldn’t be sent.';
}

/** "Send a test message to myself": one message to the owner's own address, now, with what the mail server said. */
export async function sendTestMessage(run: Run, deps: Deps) {
  const q = await run(async (sql, actor) => {
    assertOwner(actor);
    const { rows } = await sql.query<{ email: string; display_name: string }>(`select email, display_name from users where id = $1::uuid`, [actor.userId]);
    const m = await queueMessage(sql, deps, { kind: 'mail_test', to: { address: rows[0]!.email } });
    if (m.heldReason === 'off') throw badRequest('DETAILS_REQUIRED', 'Save the mail server, username, password and sender first, then send a test.');
    if (m.status === 'held') throw tooMany(m.heldReason === 'address_limit' ? 'That is ten messages to this address in an hour. Try again later.' : 'Your company has sent 500 messages in 24 hours. Try again later.');
    await audit(sql, actor, 'mail.test_asked', 'outbound_message', m.id, {});
    return { id: m.id, companyId: actor.companyId, userId: actor.userId, to: rows[0]!.email };
  });
  const r = (await sendMailQueue(deps, q.companyId, { userId: q.userId, only: q.id })).results[0];
  // The worker may have taken it in the same moment: the log says how it went.
  if (!r) return { ok: false, message: 'The test is being sent. Look at the log below in a moment.' };
  return r.ok ? { ok: true, message: `Sent. Look in ${q.to}: if it isn’t there in a few minutes, check the spam folder.` } : { ok: false, message: `Not sent. ${mailErrorWords(r.code ?? null)}` };
}

interface LogRow {
  id: string; kind: MessageKind; to_address: string; status: string; held_reason: HeldReason | null; needs_secret: boolean; attempts: number; next_attempt_at: Date | null;
  last_error: string | null; sent_at: Date | null; created_at: Date; busy: boolean;
}
const LOG = `id, kind, to_address, status, held_reason, needs_secret, attempts, next_attempt_at, last_error, sent_at, created_at, coalesce(claimed_until > now(), false) as busy`;
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
const shape = (m: LogRow) => ({
  id: m.id, kind: m.kind, kindWords: KIND_WORDS[m.kind] ?? m.kind, to: m.to_address, status: m.status, heldReason: m.held_reason, attempts: m.attempts,
  at: iso(m.sent_at ?? m.created_at), nextAttemptAt: m.status === 'queued' ? iso(m.next_attempt_at) : null, error: mailErrorWords(m.last_error),
  // A link in a message is good once: a new one is asked for where it came from, never sent again from here.
  canSend: ['held', 'failed'].includes(m.status) && !m.needs_secret && m.kind !== 'mail_test',
  canCancel: ['queued', 'held'].includes(m.status) && !m.busy,
});

/** The log: kind, to, time and status, newest first. Never the subject or the text. */
export async function listMessages(sql: Sql, actor: Actor) {
  assertOwner(actor);
  const { rows } = await sql.query<LogRow>(`select ${LOG} from outbound_messages where company_id = app_company_id() order by created_at desc, id limit 200`);
  return { messages: rows.map(shape) };
}

/** Send a held or failed message after all, or cancel one that hasn't gone. */
export async function moveMessage(sql: Sql, actor: Actor, id: string, to: 'queued' | 'cancelled') {
  assertOwner(actor);
  if (!isUuid(id)) throw notFound('That message');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<LogRow>(`select ${LOG} from outbound_messages where company_id = app_company_id() and id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('That message');
  const now = shape(rows[0]);
  if (rows[0].busy) throw conflict('BEING_SENT', 'This message is being sent right now. Look again in a moment.');
  if (to === 'queued' && !now.canSend) throw conflict('NOT_AGAIN', 'This message can’t be sent from here. If it held a link, ask for a new one where it came from.');
  if (to === 'cancelled' && !now.canCancel) throw conflict('TOO_LATE', 'This message is no longer waiting, so there is nothing to cancel.');
  let after: LogRow;
  try {
    after = (await sql.query<LogRow>(`update outbound_messages set status = $2 where company_id = app_company_id() and id = $1::uuid returning ${LOG}`, [id, to])).rows[0]!;
  } catch (err) {
    if (pgCode(err) === '55006') throw conflict('BEING_SENT', 'This message is being sent right now. Look again in a moment.');
    throw err;
  }
  if (to === 'queued' && after.status === 'held') {
    if (after.held_reason === 'off') throw conflict('EMAIL_OFF', 'Email is off, so nothing is sent. Turn it on above first.');
    throw tooMany(after.held_reason === 'address_limit' ? 'That address has had ten messages in the last hour. Try again later.' : 'Your company has sent 500 messages in 24 hours. Try again later.');
  }
  await audit(sql, actor, to === 'queued' ? 'mail.sent_again' : 'mail.cancelled', 'outbound_message', id, { kind: after.kind });
  return shape(after);
}
