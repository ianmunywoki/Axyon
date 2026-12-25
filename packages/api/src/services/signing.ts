import { createHash } from 'node:crypto';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { headerText } from '../mail/layouts.js';
import { rowsWhere } from './attachments.js';
import { audit } from './books.js';
import { shortAddress } from './desk-ratings.js';
import { drawsTheSame, inOrder } from './doc-merge.js';
import { cleanText, oneLine } from './doc-templates.js';
import { assertCan, type Actor } from './permissions.js';
import { signSoon } from './signing-job.js';
import { isUuid } from './validate.js';

// Documents out for signature (DOC-3): working out what would be sent and to whom, sending it, seeing what is out,
// and calling it off. Every rule is the database's too (the signing migrations): this says the same things sooner
// and more kindly. Links are the worker's (signing-job.ts), and no member ever sees one: whoever holds a link can
// sign with it. The page behind a link: signing-public.ts.
//
// Nothing here says what a signature is worth in law. The words people agree to, and the list of what not to
// sign here, are drafts until a Kenyan advocate has read them, and every answer that carries them says so.

export type InCompany = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** The largest PDF that can go out: its record must fit in one file with it, 10 MB in all. */
export const SIGNING_FILE_MAX = 9 * 1024 * 1024;
export const SIGNERS_MAX = 10;
export const EXPIRES_DAYS = 30;
/** An address given this lately is pointed out to the sender. */
const NEW_ADDRESS_DAYS = 7;
const DAY_MS = 86_400_000;

const ADDRESS = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const addressOk = (a: string) => a.length <= 254 && a.indexOf('@') <= 64 && ADDRESS.test(a);
/** One mailbox, however it is written (mail_person in the database). */
const mailbox = (a: string) => a.toLowerCase().replace(/\+[^@]*@/, '@');

type Who = 'contact' | 'other' | 'member';
interface Signer { who: Who; contactId: string | null; userId: string | null; name: string; forName: string; address: string; addressBy: string | null; addressById: string | null; addressAt: string | null }
export type Warning = 'address_new' | 'address_yours' | 'address_typed' | 'address_unknown' | 'address_like_ours' | 'newer_version';

export interface SigningInput {
  attachmentId?: unknown;
  title?: unknown;
  message?: unknown;
  turns?: unknown;
  expiresDays?: unknown;
  /** In order: `{ who: 'contact', contactId }`, `{ who: 'member', userId }`, or `{ who: 'other', name, forName, address }`. */
  signers?: unknown;
  /** Sending: the plan's own mark, the list of what not to sign here that was read, and that no advocate read this contract. */
  stamp?: unknown;
  limitsRead?: unknown;
  unreviewedIsFine?: unknown;
}

interface Text { version: number; body: string; draft: boolean }
async function textsNow(sql: Sql): Promise<Record<'consent' | 'limits', Text>> {
  const { rows } = await sql.query<{ kind: 'consent' | 'limits'; version: number; body: string; read: boolean }>(
    `select kind, version, body, checked_by_advocate_on is not null as read from sign_texts where kind in ('consent', 'limits') and version = sign_text_version(kind)`);
  const of = (kind: string) => { const r = rows.find((x) => x.kind === kind)!; return { version: Number(r.version), body: r.body, draft: !r.read }; };
  return { consent: of('consent'), limits: of('limits') };
}

async function readSigner(sql: Sql, actor: Actor, s: Record<string, unknown>, client: string | null): Promise<Signer> {
  if (s.who === 'contact') {
    const { rows } = isUuid(s.contactId) ? await sql.query<{ id: string; name: string; email: string | null; client_id: string; client: string; by_id: string | null; by: string | null; at: Date | null }>(
      `select k.id, btrim(k.name) as name, lower(k.email) as email, k.client_id, c.name as client, k.email_set_by as by_id, u.display_name as by, k.email_set_at as at
         from client_contacts k join clients c on c.id = k.client_id left join users u on u.id = k.email_set_by where k.id = $1::uuid and k.archived_at is null`, [s.contactId]) : { rows: [] };
    const k = rows[0];
    if (!k) throw notFound('That contact');
    if (client && k.client_id !== client) throw badRequest('OTHER_CLIENT', `This document is for another client than ${k.name}’s. Choose someone at that client.`);
    if (!k.email || !addressOk(k.email)) throw badRequest('NO_ADDRESS', `${k.name} has no email address. Add one to the client first.`);
    return { who: 'contact', contactId: k.id, userId: null, name: k.name, forName: k.client, address: k.email, addressBy: k.by, addressById: k.by_id, addressAt: k.at ? new Date(k.at).toISOString() : null };
  }
  if (s.who === 'member') {
    const { rows } = isUuid(s.userId) ? await sql.query<{ id: string; name: string; email: string; company: string; may: boolean }>(
      `select u.id, u.display_name as name, lower(u.email) as email, c.legal_name as company, member_can(m.company_id, u.id, 'documents', 'approve') as may
         from memberships m join users u on u.id = m.user_id join companies c on c.id = m.company_id where u.id = $1::uuid and m.status = 'active'`, [s.userId]) : { rows: [] };
    const m = rows[0];
    if (!m) throw notFound('That person');
    if (!m.may) throw badRequest('CANT_SIGN', `${m.name} may not sign for the company. The owner decides who may, under Settings › Roles.`);
    return { who: 'member', contactId: null, userId: m.id, name: m.name, forName: m.company, address: m.email, addressBy: null, addressById: null, addressAt: null };
  }
  if (s.who !== 'other') throw badRequest('INVALID_SIGNER', 'Say who signs: a client’s contact, someone in your company, or someone else by their address');
  const name = oneLine(headerText(s.name, 120, 'The name of each person who signs'));
  const forName = oneLine(headerText(s.forName, 200, 'Whom they sign for'));
  const address = typeof s.address === 'string' ? s.address.trim().toLowerCase() : '';
  if (!name || !forName) throw badRequest('MISSING_FIELD', 'Give the name of each person who signs, and whom they sign for');
  if (!addressOk(address)) throw badRequest('INVALID_EMAIL', `${name}’s address must be one email address, like amina@example.co.ke`);
  return { who: 'other', contactId: null, userId: null, name, forName, address, addressBy: 'you', addressById: actor.userId, addressAt: null };
}

/** All that would be sent, worked out from Axyon's own records. The caller says which file and which people, never a fingerprint, a client, or who gave an address. */
async function workOut(sql: Sql, deps: Deps, actor: Actor, input: SigningInput) {
  assertCan(actor, 'documents', 'create');
  const list = input.signers;
  if (!Array.isArray(list) || list.length < 1 || list.length > SIGNERS_MAX || !list.every((s) => s && typeof s === 'object')) throw badRequest('SIGNERS_NEEDED', `Name one to ${SIGNERS_MAX} people to sign`);
  // Refused before any contact is looked for.
  if (list.some((s) => (s as { who?: unknown }).who === 'contact') && !actor.can('clients', 'view')) throw forbidden('Your role does not allow you to see clients, so you can’t send documents to their contacts.');
  if (input.turns !== 'in_turn' && input.turns !== 'any') throw badRequest('INVALID_ORDER', 'Say whether they sign one after the other, or in any order');
  const days = input.expiresDays ?? EXPIRES_DAYS;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 90) throw badRequest('INVALID_DAYS', 'Give them 1 to 90 days to sign');
  const message = input.message === undefined || input.message === null || input.message === '' ? null : typeof input.message === 'string' ? cleanText(input.message).trim() || null : null;
  if (message && message.length > 1000) throw badRequest('TOO_LONG', 'Keep the message under 1,000 characters');

  const [file] = isUuid(input.attachmentId) ? await rowsWhere(sql, actor, `a.id = $1::uuid and a.deleted_at is null and not a.draft`, [input.attachmentId], 1) : [];
  if (!file) throw notFound('File');
  const { rows: [made] } = await sql.query<{ sha: string; unreviewed: boolean; first: boolean; newer: boolean; client: string | null; busy: boolean }>(
    `select encode(a.sha256, 'hex') as sha, g.unreviewed, a.version_no = 1 as first,
            exists (select 1 from attachments n where n.company_id = a.company_id and n.version_of = a.version_of and n.version_no > a.version_no and n.deleted_at is null) as newer,
            coalesce(g.client_id, a.client_id, q.client_id, d.client_id, p.client_id) as client,
            exists (select 1 from sign_envelopes e where e.attachment_id = a.id and e.status in ('sent', 'signed')) as busy
       from attachments a join generated_documents g on g.attachment_id = a.id and g.resolved is not null
       left join quotes q on q.id = g.quote_id left join crm_deals d on d.id = g.deal_id left join projects p on p.id = g.project_id where a.id = $1::uuid`, [file.id]);
  // A PDF somebody uploaded can show one thing here and another elsewhere, and Axyon can't tell (part 5).
  if (!made?.first || file.kind !== 'pdf') throw badRequest('NOT_OURS', 'For now, only a document made from a template in Axyon can be sent for signature.');
  if (file.size > SIGNING_FILE_MAX) throw badRequest('FILE_TOO_LARGE', 'A document of up to 9 MB can be sent for signature.');
  if (made.busy) throw conflict('ALREADY_OUT', 'This document is already out for signature.');
  const { rows: [mail] } = await sql.query<{ is_on: boolean }>(`select sign_mail_is_on() as is_on`);
  if (!mail!.is_on) throw conflict('EMAIL_OFF', 'Signing links only go by email, and your company’s email isn’t on yet. The owner turns it on under Settings › Email.');

  const title = typeof input.title === 'string' && input.title.trim() ? oneLine(input.title) : file.name.replace(/\.[A-Za-z0-9]{1,8}$/, '').slice(0, 150).trim();
  if (!title || title.length > 150) throw badRequest('TOO_LONG', 'Give it a title of up to 150 characters');

  const signers: Signer[] = [];
  for (const s of list) signers.push(await readSigner(sql, actor, s as Record<string, unknown>, made.client));
  if (signers.every((s) => s.who === 'member')) throw badRequest('NOBODY_OUTSIDE', 'Name at least one person outside your company.');
  const seen = new Set<string>();
  for (const s of signers) {
    if (seen.has(mailbox(s.address))) throw badRequest('TWICE', `${s.name} is on the list twice, or shares an address with someone who is.`);
    seen.add(mailbox(s.address));
  }
  const { rows: ours } = await sql.query<{ email: string }>(`select u.email from memberships m join users u on u.id = m.user_id where m.status = 'active'`);
  const own = new Set(ours.map((u) => mailbox(u.email)));
  for (const s of signers) if (s.who !== 'member' && own.has(mailbox(s.address))) throw badRequest('OWN_PEOPLE', `${s.name}’s address belongs to someone in your company. Nobody signs for a client from inside.`);

  const { rows: [me] } = await sql.query<{ email: string }>(`select email from users where id = $1::uuid`, [actor.userId]);
  const home = me!.email.slice(me!.email.lastIndexOf('@')).toLowerCase();
  const warningsFor = (s: Signer): Warning[] => (s.who === 'member' ? [] : ([
    s.who === 'other' ? 'address_typed' : s.addressAt === null ? 'address_unknown' : null,
    s.who === 'contact' && s.addressAt && deps.now().getTime() - Date.parse(s.addressAt) < NEW_ADDRESS_DAYS * DAY_MS ? 'address_new' : null,
    s.who === 'contact' && s.addressById === actor.userId ? 'address_yours' : null,
    s.address.endsWith(home) ? 'address_like_ours' : null,
  ] as (Warning | null)[]).filter((w): w is Warning => w !== null));

  const texts = await textsNow(sql);
  const plan = {
    file: { id: file.id, name: file.name, size: file.size }, title, message, turns: input.turns as 'in_turn' | 'any', expiresDays: days, unreviewed: made.unreviewed,
    signers: signers.map((s, n) => ({ position: n + 1, who: s.who, contactId: s.contactId, userId: s.userId, name: s.name, forName: s.forName, address: s.address, addressBy: s.addressBy, addressAt: s.addressAt, warnings: warningsFor(s) })),
    warnings: made.newer ? ['newer_version' as Warning] : [],
    limits: texts.limits, consent: texts.consent,
  };
  // Of all that was shown, and of the very file.
  const stamp = createHash('sha256').update(inOrder({ plan, sha: made.sha })).digest('hex');
  return { plan: { ...plan, stamp }, companyId: actor.companyId };
}

/** Refuse a file that Axyon can't draw again as it is stored: what it says can't then be vouched for. */
async function assertDrawsTheSame(inCompany: InCompany, attachmentId: string) {
  if (!(await drawsTheSame(inCompany, attachmentId))) {
    throw conflict('MAKE_IT_AGAIN', 'Axyon can’t make this very file again: your logo, or the way documents are drawn, has changed since. Make the document again, then send the new one.');
  }
}

/** What would be sent, and to whom, with what the sender should look at twice. Nothing is written. */
export async function planSigning(deps: Deps, inCompany: InCompany, input: SigningInput) {
  const { plan } = await inCompany((sql, actor) => workOut(sql, deps, actor, input));
  await assertDrawsTheSame(inCompany, plan.file.id);
  return plan;
}

/** Send what the plan showed, or nothing. The first link goes once the worker has drawn the document again. */
export async function sendForSigning(deps: Deps, inCompany: InCompany, input: SigningInput) {
  const first = await inCompany((sql, actor) => workOut(sql, deps, actor, input));
  const confirmed = (plan: typeof first.plan) => {
    if (typeof input.stamp !== 'string') throw badRequest('LOOK_FIRST', 'Look at what will be sent first');
    if (input.stamp !== plan.stamp) throw conflict('CHANGED_SINCE', 'Something here has changed since you looked: the people, their addresses or the document. Look again, then send it.');
    if (input.limitsRead !== plan.limits.version) throw badRequest('READ_THE_LIST', 'Read the list of what not to sign here, and say that this is none of them.');
    if (plan.unreviewed && input.unreviewedIsFine !== true) throw badRequest('CONFIRM_NEEDED', 'No advocate has read the template this was made from. Say that you want to send it all the same.');
  };
  confirmed(first.plan);
  // Drawn while no database connection waits, then everything is read again.
  await assertDrawsTheSame(inCompany, first.plan.file.id);
  const out = await inCompany(async (sql, actor) => {
    const { plan } = await workOut(sql, deps, actor, input);
    confirmed(plan);
    const id = deps.newId();
    try {
      await sql.query(
        `insert into sign_envelopes (id, company_id, title, attachment_id, turns, message, limits_version, unreviewed_said, expires_days)
         values ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7::int, $8::boolean, $9::int)`,
        [id, actor.companyId, plan.title, plan.file.id, plan.turns, plan.message, plan.limits.version, plan.unreviewed, plan.expiresDays]);
      for (const s of plan.signers) {
        const typed = s.who === 'other';
        await sql.query(
          `insert into sign_signers (id, company_id, envelope_id, position, who, contact_id, user_id, name, for_name, address)
           values ($1::uuid, $2::uuid, $3::uuid, $4::int, $5, $6::uuid, $7::uuid, $8, $9, $10)`,
          [deps.newId(), actor.companyId, id, s.position, s.who, s.contactId, s.userId, typed ? s.name : null, typed ? s.forName : null, typed ? s.address : null]);
      }
      // The check that makes it whole, now rather than as the transaction ends, so that its words can be shown.
      await sql.query(`set constraints sign_envelopes_whole immediate`);
    } catch (err) {
      const e = err as { constraint?: string; message?: string };
      if (pgCode(err) === '23505' && e.constraint === 'sign_envelopes_one_open') throw conflict('ALREADY_OUT', 'This document is already out for signature.');
      // Raised by our own guards, in words meant to be read. A table's own check never gets this far: all of it is checked above.
      if (pgCode(err) === '23514' && !e.constraint) throw badRequest('NOT_SENT', `${e.message}.`);
      throw err;
    }
    // Nobody's name or address: the audit log can't be changed, and those may have to go (AP-026).
    await audit(sql, actor, 'signing.sent', 'sign_envelope', id, { attachment: plan.file.id, signers: plan.signers.length, turns: plan.turns, days: plan.expiresDays, unreviewed: plan.unreviewed });
    return getSigning(sql, actor, id);
  });
  signSoon(deps, first.companyId);
  return out;
}

// ------------------------------------------------------------------ what is out

const STATES = ['sent', 'signed', 'completed', 'declined', 'voided', 'expired'] as const;
interface Row {
  id: string; title: string | null; attachment_id: string; turns: 'in_turn' | 'any'; message: string | null; status: (typeof STATES)[number]; sent_by: string; sender: string; sent_at: Date; expires_at: Date;
  ended_at: Date | null; stored: string; ended_by: string | null; end_reason: string | null; cleared_at: Date | null; unreviewed_said: boolean;
  signers: { id: string; position: number; who: Who; name: string | null; for_name: string | null; address: string | null; status: string; stopped: string | null; decided_at: string | null; decline_reason: string | null }[];
}
/** One whose time is up reads as expired, whether or not the worker has come round to saying so. */
const STATE = `case when e.status = 'sent' and e.expires_at <= now() then 'expired' else e.status end`;
const SELECT = `
  select e.id, e.title, e.attachment_id, e.turns, e.message, ${STATE} as status, e.status as stored, e.sent_by, u.display_name as sender, e.sent_at, e.expires_at, e.ended_at, x.display_name as ended_by, e.end_reason, e.cleared_at, e.unreviewed_said,
         (select jsonb_agg(jsonb_build_object('id', s.id, 'position', s.position, 'who', s.who, 'name', s.name, 'for_name', s.for_name, 'address', s.address, 'status', s.status, 'stopped', s.stopped,
                                              'decided_at', s.decided_at, 'decline_reason', s.decline_reason) order by s.position) from sign_signers s where s.envelope_id = e.id) as signers
    from sign_envelopes e join users u on u.id = e.sent_by left join users x on x.id = e.ended_by`;
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

function shape(actor: Actor, r: Row) {
  // An address in full for whoever may see clients, or sent it themselves; otherwise enough to know it by.
  const full = actor.can('clients', 'view') || r.sent_by === actor.userId;
  const next = r.status !== 'sent' ? null : r.signers.find((s) => s.status === 'waiting')?.position ?? null;
  return {
    id: r.id, title: r.title, fileId: r.attachment_id, turns: r.turns, message: r.message, state: r.status, sentBy: { id: r.sent_by, name: r.sender }, sentAt: iso(r.sent_at)!, expiresAt: iso(r.expires_at)!,
    ended: r.ended_at ? { at: iso(r.ended_at)!, by: r.ended_by, reason: r.end_reason } : null,
    unreviewed: r.unreviewed_said, cleared: r.cleared_at !== null,
    signers: r.signers.map((s) => ({
      id: s.id, position: s.position, who: s.who, name: s.name, forName: s.for_name, address: s.address && (full ? s.address : shortAddress(s.address)), state: s.status, stopped: s.stopped,
      decidedAt: s.decided_at ? new Date(s.decided_at).toISOString() : null, reason: s.decline_reason,
      /** Whose turn it is. In any order, everyone who hasn't signed. */
      next: next !== null && s.status === 'waiting' && (r.turns === 'any' || s.position === next),
    })),
    // One whose time is up too, until the worker has come round to it (review of c821b57, L1).
    canCallOff: r.stored === 'sent' && ((r.sent_by === actor.userId && actor.can('documents', 'create')) || actor.can('documents', 'edit')),
  };
}

/** What is out for signature, and what has ended, newest first, among files this person can see. */
export async function listSigning(sql: Sql, actor: Actor, state?: string) {
  assertCan(actor, 'documents', 'view');
  if (state !== undefined && !(STATES as readonly string[]).includes(state)) throw badRequest('INVALID_STATE', 'There is no such state');
  const { rows } = await sql.query<Row>(`${SELECT} where ($1::text is null or ${STATE} = $1::text) order by e.sent_at desc, e.id limit 201`, [state ?? null]);
  return { signings: rows.slice(0, 200).map((r) => shape(actor, r)), more: rows.length > 200 };
}

/** One, with what happened to it. Never a network address or a browser: those are in the evidence record alone. */
export async function getSigning(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'documents', 'view');
  const { rows: [r] } = isUuid(id) ? await sql.query<Row>(`${SELECT} where e.id = $1::uuid`, [id]) : { rows: [] };
  if (!r) throw notFound('That document');
  const { rows: events } = await sql.query<{ kind: string; at: Date; by: string | null; signer_id: string | null }>(
    `select v.kind, v.at, u.display_name as by, v.signer_id from sign_events v left join users u on u.id = v.user_id where v.envelope_id = $1::uuid order by v.seq limit 1000`, [id]);
  const texts = await textsNow(sql);
  return { ...shape(actor, r), events: events.map((v) => ({ kind: v.kind, at: iso(v.at)!, by: v.by, signerId: v.signer_id })), draftWording: texts.consent.draft || texts.limits.draft };
}

/** Call it off, with a reason: whoever sent it, or documents:edit. */
export async function callOffSigning(sql: Sql, actor: Actor, id: string, input: { reason?: unknown }) {
  if (!actor.can('documents', 'edit')) assertCan(actor, 'documents', 'create');
  const now = await getSigning(sql, actor, id);
  if (now.sentBy.id !== actor.userId && !actor.can('documents', 'edit')) throw forbidden('A document is called off by whoever sent it, or by someone who may write templates.');
  const reason = typeof input.reason === 'string' ? cleanText(input.reason).trim() : '';
  if (reason.length < 3) throw badRequest('REASON_NEEDED', 'Say why, for the record');
  if (reason.length > 500) throw badRequest('TOO_LONG', 'Keep the reason under 500 characters');
  if (!now.canCallOff) throw conflict('NOT_OUT', 'This document is no longer out for signature.');
  try {
    await sql.query(`select sign_void($1::uuid, $2)`, [id, reason]);
  } catch (err) {
    if (pgCode(err) === 'P0001') throw conflict('NOT_OUT', 'This document is no longer out for signature.');
    throw err;
  }
  await audit(sql, actor, 'signing.called_off', 'sign_envelope', id, {});
  return getSigning(sql, actor, id);
}

/** What is on record once everyone has signed: the record they all get, or the company's own evidence behind it. As it was written, letter for letter: its fingerprint is of these very bytes. */
export async function readRecord(sql: Sql, actor: Actor, id: string, what: 'certificate' | 'evidence') {
  assertCan(actor, 'documents', what === 'certificate' ? 'view' : 'admin');
  const now = await getSigning(sql, actor, id);
  const { rows } = await sql.query<{ text: string | null; sha256: string | null }>(`select sign_read($1::uuid, $2) as text, encode(${what}_sha256, 'hex') as sha256 from sign_envelopes where id = $1::uuid`, [now.id, what]);
  if (!rows[0]?.text) throw conflict('NOT_YET', 'There is no record yet: not everyone has signed.');
  if (what === 'evidence') await audit(sql, actor, 'signing.evidence_read', 'sign_envelope', id, {});
  return { text: rows[0].text, sha256: rows[0].sha256 };
}
