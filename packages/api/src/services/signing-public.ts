import { createHash, randomInt } from 'node:crypto';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, notFound, tooMany } from '../errors.js';
import { clientAddress, recordedAddress } from '../security/client-address.js';
import { newToken, tokenHash } from '../security/crypto.js';
import { cleanText, oneLine } from './doc-templates.js';
import { signSoon } from './signing-job.js';
import { readableShade } from './settings.js';

// The page behind a signing link. It runs as the public role, which can call seven functions and read no table;
// each looks at everything again and answers nothing for any reason it won't. In order: a button, a code, the
// document, a decision. Opening the link does nothing: mail scanners open links.
//
// The code is six digits, made here, kept nowhere but as a keyed fingerprint, and sent from the platform's own mail
// server, so that nobody at the company that sent the link holds both. It isn't in the outbox, a log or an answer.

const TOKEN = /^[A-Za-z0-9_-]{40,60}$/;
/** One answer for a link that is unknown, used, ended, called off, stopped, out of turn or out of time. */
const gone = () => notFound('Page');
/** How long the platform's mail server has to take a code, before the person is told to ask again. */
const CODE_PATIENCE_MS = 10_000;

/** Who is there: whether they are signed in to Axyon, and what is written down of where they are. */
export interface Visitor { userId: string | null; ip: string | undefined; userAgent: string | undefined }
/** An address that can't tell people apart (a proxy's, a private one) is not evidence of anybody: left empty. */
const seenFrom = (v: Visitor) => (clientAddress(v.ip).distinct ? recordedAddress(v.ip) : null);
const browser = (v: Visitor) => (v.userAgent ?? '').replace(/[^ -~]+/g, '?').slice(0, 300) || null;
const hashOf = (token: string) => { if (!TOKEN.test(token)) throw gone(); return tokenHash(token); };
/** Named for its link, so that two documents can be open side by side. */
export const passCookie = (token: string) => `axyon_sign_${createHash('sha256').update(`cookie:${token}`).digest('hex').slice(0, 16)}`;
const codeMac = (deps: Deps, hash: Buffer, code: string) => deps.box.mac('signing-code', `${hash.toString('hex')}:${code}`);
const inside = () => new ApiError(403, 'INSIDE', 'You’re signed in to Axyon at the company that sent this. Only the person who was asked can sign. Open the link where you’re not signed in.');
const askAgain = () => new ApiError(401, 'CODE_NEEDED', 'Your time on this page is up. Ask for a new code to carry on.');

export async function openSigning(sql: Sql, deps: Deps, token: string, who: Visitor) {
  const { rows } = await sql.query<{ r: { company: string; to: string; inside: boolean; draft: boolean; code: { until: string; unsent: boolean } | null; look: { primaryColor: string; secondaryColor: string; actionSource: string } | null } | null }>(
    `select public_sign_open($1::bytea, $2::uuid) as r`, [hashOf(token), who.userId]);
  const r = rows[0]?.r;
  if (!r) throw gone();
  if (r.inside) throw inside();
  return {
    company: r.company, to: r.to, draft: r.draft, canSend: deps.codeMail !== null,
    code: r.code && { until: new Date(r.code.until).toISOString(), unsent: r.code.unsent },
    actionColor: r.look ? readableShade(r.look.actionSource === 'primary' ? r.look.primaryColor : r.look.secondaryColor) : null,
  };
}

/** Ask for a code. The answer doesn't wait for the mail server; a code that didn't go shows when the page is looked at again. */
export async function askForCode(run: Run, deps: Deps, token: string, input: { again?: unknown }, who: Visitor) {
  const hash = hashOf(token);
  if (!deps.codeMail) throw new ApiError(503, 'NO_CODES', 'Codes can’t be sent just now. Try again later, or write to whoever sent you this.');
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  const r = await run(async (sql) => (await sql.query<{ r: { result: string; codeId: string; companyId: string; to: string; name: string; company: string; draft: boolean } | null }>(
    `select public_sign_ask($1::bytea, $2::bytea, $3::boolean, $4::uuid, $5::inet, $6) as r`, [hash, codeMac(deps, hash, code), input.again === true, who.userId, seenFrom(who), browser(who)])).rows[0]?.r ?? null);
  if (!r) throw gone();
  if (r.result === 'inside') throw inside();
  if (r.result === 'wait') throw tooMany('A code was just sent. Give it half a minute, then ask for another.');
  if (r.result === 'many') throw tooMany('That’s a lot of codes. Wait an hour, then ask for another.');
  if (r.result === 'live') return { sent: false };
  const mail = deps.codeMail;
  deps.later(async () => {
    try {
      await deps.mail.send(mail.server, {
        messageId: `<${r.codeId}@${mail.from.slice(mail.from.indexOf('@') + 1)}>`, from: { name: 'Axyon', address: mail.from }, replyTo: null, to: { name: r.name, address: r.to },
        subject: 'Your code to open a document', text: codeText(r.company, code, r.draft),
      }, CODE_PATIENCE_MS);
    } catch {
      await deps.db.run('axyon_worker', { companyId: r.companyId }, (sql) => sql.query(`select sign_code_unsent($1::uuid)`, [r.codeId]));
    }
  });
  return { sent: true };
}
/** What the email with a code says. */
export const codeText = (company: string, code: string, draft: boolean) => [
  `Your code is ${code}. It works for 10 minutes.`,
  `Type it only on the page you opened yourself, from the link in ${company}’s email. Nobody will ask you for it: not ${company}, and not Axyon.`,
  'If you didn’t ask for it, ignore this message.', ...(draft ? ['Draft wording. No advocate has read it.'] : []), 'Axyon',
].join('\n\n');

type Run = <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>;
/** Give the code. Right: a pass, for the cookie. Every refusal is thrown after the transaction, never inside it: undone, a wrong try would not be counted. */
export async function giveCode(run: Run, deps: Deps, token: string, input: { code?: unknown }, who: Visitor): Promise<string> {
  const hash = hashOf(token);
  const code = typeof input.code === 'string' ? input.code.replace(/[ -]/g, '') : '';
  // Not a try: it can't be a code.
  if (!/^\d{6}$/.test(code)) throw badRequest('INVALID_CODE', 'The code is six digits');
  const pass = newToken();
  const r = await run(async (sql) => (await sql.query<{ r: string | null }>(`select public_sign_check($1::bytea, $2::bytea, $3::bytea, $4::uuid, $5::inet, $6) as r`, [hash, codeMac(deps, hash, code), tokenHash(pass), who.userId, seenFrom(who), browser(who)])).rows[0]?.r ?? null);
  if (!r) throw gone();
  if (r === 'wrong') throw badRequest('WRONG_CODE', 'That isn’t the code. Look at the newest email, and try again.');
  if (r === 'none') throw badRequest('NO_CODE', 'That code no longer works. Ask for a new one.');
  return pass;
}

const passHash = (pass: string | undefined) => { if (!pass || !TOKEN.test(pass)) throw askAgain(); return tokenHash(pass); };
/** A link that is good but a pass that isn't is told apart, so that the page can ask for a code again. It says nothing the first page doesn't. */
async function linkIsGood(sql: Sql, hash: Buffer) {
  const { rows } = await sql.query<{ ok: boolean }>(`select public_sign_open($1::bytea, null) is not null as ok`, [hash]);
  return rows[0]!.ok ? askAgain() : gone();
}

export async function signingPage(sql: Sql, token: string, pass: string | undefined) {
  const hash = hashOf(token);
  const { rows } = await sql.query<{ r: { title: string; sender: string; message: string | null; name: string; forName: string; bytes: number; until: string; passUntil: string; others: { name: string; state: string }[]; consent: { version: number; body: string } } | null }>(
    `select public_sign_page($1::bytea, $2::bytea) as r`, [hash, passHash(pass)]);
  const r = rows[0]?.r;
  if (!r) throw await linkIsGood(sql, hash);
  return { ...r, until: new Date(r.until).toISOString(), passUntil: new Date(r.passUntil).toISOString() };
}

export async function signingFile(sql: Sql, token: string, pass: string | undefined, who: Visitor): Promise<Buffer> {
  const hash = hashOf(token);
  const { rows } = await sql.query<{ b64: string | null }>(`select public_sign_file($1::bytea, $2::bytea, $3::inet, $4) as b64`, [hash, passHash(pass), seenFrom(who), browser(who)]);
  if (!rows[0]?.b64) throw await linkIsGood(sql, hash);
  return Buffer.from(rows[0].b64, 'base64');
}

/** A drawn signature as the database takes it (sign_strokes_ok). */
export function strokesOk(v: unknown): v is [number, number][][] {
  if (!Array.isArray(v) || v.length < 1 || v.length > 200) return false;
  let n = 0;
  const xs: number[] = [], ys: number[] = [];
  for (const stroke of v) {
    if (!Array.isArray(stroke) || stroke.length < 1 || (n += stroke.length) > 2000) return false;
    for (const p of stroke) {
      if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isInteger) || p[0] < 0 || p[0] > 1000 || p[1] < 0 || p[1] > 300) return false;
      xs.push(p[0]); ys.push(p[1]);
    }
  }
  return n >= 2 && (Math.max(...xs) - Math.min(...xs) >= 40 || Math.max(...ys) - Math.min(...ys) >= 20);
}

export interface SignInput { kind?: unknown; text?: unknown; strokes?: unknown; authorised?: unknown; consentVersion?: unknown; sha256?: unknown }

export async function signDocument(sql: Sql, deps: Deps, token: string, pass: string | undefined, input: SignInput, who: Visitor) {
  const hash = hashOf(token);
  const p = passHash(pass);
  if (input.authorised !== true) throw badRequest('AGREE_FIRST', 'Tick the box to say that you agree');
  if (typeof input.consentVersion !== 'number' || !Number.isInteger(input.consentVersion) || typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256)) throw badRequest('LOOK_AGAIN', 'Open the document again, then sign it.');
  const text = input.kind === 'typed' && typeof input.text === 'string' ? oneLine(input.text) : null;
  if (input.kind === 'typed' ? !text || text.length > 120 : input.kind !== 'drawn' || !strokesOk(input.strokes)) throw badRequest('SIGNATURE_NEEDED', input.kind === 'drawn' ? 'Draw your signature in the box' : 'Type your name to sign');
  const given = { kind: input.kind, ...(text ? { text } : { strokes: input.strokes }), authorised: true, consentVersion: input.consentVersion, sha256: input.sha256 };
  try {
    const { rows } = await sql.query<{ r: { companyId: string } | null }>(`select public_sign($1::bytea, $2::bytea, $3::jsonb, $4::uuid, $5::inet, $6) as r`, [hash, p, JSON.stringify(given), who.userId, seenFrom(who), browser(who)]);
    if (!rows[0]?.r) throw await linkIsGood(sql, hash);
    // Whose turn is next, and telling people, without waiting for the minute's round.
    signSoon(deps, rows[0].r.companyId);
    return { signed: true };
  } catch (err) {
    // The words, the document or the turn aren't what they were a moment ago.
    if (pgCode(err) === '42501') throw conflict('LOOK_AGAIN', 'Something changed while you were reading. Open the link again.');
    throw err;
  }
}

export async function declineDocument(sql: Sql, deps: Deps, token: string, pass: string | undefined, input: { reason?: unknown }, who: Visitor) {
  const hash = hashOf(token);
  const p = passHash(pass);
  const reason = typeof input.reason === 'string' ? cleanText(input.reason).trim() : '';
  if (reason.length < 3) throw badRequest('REASON_NEEDED', 'Say why, in a few words');
  if (reason.length > 500) throw badRequest('TOO_LONG', 'Keep the reason under 500 characters');
  const { rows } = await sql.query<{ r: { companyId: string } | null }>(`select public_sign_decline($1::bytea, $2::bytea, $3, $4::uuid, $5::inet, $6) as r`, [hash, p, reason, who.userId, seenFrom(who), browser(who)]);
  if (!rows[0]?.r) throw await linkIsGood(sql, hash);
  signSoon(deps, rows[0].r.companyId);
  return { declined: true };
}
