import type { Sql } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit } from './books.js';
import { line, text } from './desk.js';
import { assertCan, type Actor } from './permissions.js';
import { isUuid, optionalBool } from './validate.js';

// Saved replies (migration 0049; "canned reply" in code): text a person puts into a reply, then changes as
// they like before it goes. One's own, or shared with everyone who answers requests. Plain text, with a
// closed list of names that are filled in here, never in the browser and never from the text itself.

export const CANNED_TITLE_MAX = 120;
export const CANNED_BODY_MAX = 5_000;
/** Saved replies one person may keep (guard_canned_reply, 0049). */
export const CANNED_PER_PERSON = 200;

/** What a saved reply may ask Axyon to fill in, and nothing else. The database holds the same list. */
export const PLACEHOLDERS = ['client.name', 'ticket.number', 'my.name'] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];
const MARK = /\{\{(client\.name|ticket\.number|my\.name)\}\}/g;

/**
 * Put the names in. Once over the text, so a client whose own name reads like a placeholder is written as
 * it is. A name there is none of (a request with no client) stays marked, and is listed, so the writer sees it.
 */
export function fillReply(body: string, values: Record<Placeholder, string | null>): { text: string; missing: Placeholder[] } {
  const missing = new Set<Placeholder>();
  const filled = body.replace(MARK, (mark, name: Placeholder) => {
    const v = values[name];
    if (v) return v;
    missing.add(name);
    return mark;
  });
  return { text: filled, missing: [...missing] };
}

function titleOf(value: unknown): string {
  const t = line(value, CANNED_TITLE_MAX, 'Name');
  if (!t) throw badRequest('INVALID_TITLE', 'Give the reply a name you will know it by');
  return t;
}
function bodyOf(value: unknown): string {
  const b = text(value, 'The reply', CANNED_BODY_MAX);
  if (!b) throw badRequest('INVALID_BODY', 'Write what the reply says');
  if (/\{\{|\}\}/.test(b.replace(MARK, ' '))) {
    throw badRequest('UNKNOWN_PLACEHOLDER', `Axyon can fill in ${PLACEHOLDERS.map((p) => `{{${p}}}`).join(', ')}. Take out any other double curly brackets.`);
  }
  return b;
}

interface Row { id: string; title: string; body: string; shared: boolean; owner_id: string; owner: string | null; updated_at: Date }
const SELECT = `select r.id, r.title, r.body, r.shared, r.owner_id, u.display_name as owner, r.updated_at
                  from canned_replies r left join users u on u.id = r.owner_id where r.archived_at is null`;
const mayChange = (actor: Actor, r: Row) => (r.shared ? actor.can('desk', 'edit') : r.owner_id === actor.userId);
const shape = (actor: Actor, r: Row) => ({
  id: r.id, title: r.title, body: r.body, shared: r.shared, mine: r.owner_id === actor.userId,
  by: r.owner ?? 'Someone who has left', updatedAt: new Date(r.updated_at).toISOString(), canChange: mayChange(actor, r),
});

/** Saved replies are for people who answer requests, and those who look after the shared ones. */
function assertUses(actor: Actor) {
  if (!actor.can('desk', 'edit')) assertCan(actor, 'desk', 'create');
}

async function rowOf(sql: Sql, id: string, hold = false): Promise<Row> {
  if (!isUuid(id)) throw notFound('Saved reply');
  const { rows } = await sql.query<Row>(`${SELECT} and r.id = $1::uuid${hold ? ' for update of r' : ''}`, [id]);
  if (!rows[0]) throw notFound('Saved reply');
  return rows[0];
}

/** One's own and the shared ones, by name. Somebody else's own are never listed, whoever asks. */
export async function listCanned(sql: Sql, actor: Actor) {
  assertUses(actor);
  const { rows } = await sql.query<Row>(`${SELECT} order by lower(r.title), r.id`);
  return { replies: rows.map((r) => shape(actor, r)), can: { create: actor.can('desk', 'create'), share: actor.can('desk', 'create') && actor.can('desk', 'edit') }, placeholders: PLACEHOLDERS };
}

export interface CannedInput { title?: unknown; body?: unknown; shared?: unknown }

export async function createCanned(sql: Sql, actor: Actor, input: CannedInput) {
  assertCan(actor, 'desk', 'create');
  const shared = optionalBool(input?.shared, 'Shared') ?? false;
  if (shared) assertCan(actor, 'desk', 'edit');
  const title = titleOf(input?.title);
  const body = bodyOf(input?.body);
  const { rows: [kept] } = await sql.query<{ n: number }>(`select count(*)::int as n from canned_replies where owner_id = $1::uuid and archived_at is null`, [actor.userId]);
  if (kept!.n >= CANNED_PER_PERSON) throw conflict('TOO_MANY_REPLIES', `You have ${CANNED_PER_PERSON} saved replies, the most one person can keep. Remove one first.`);
  const { rows: [row] } = await sql.query<{ id: string }>(
    `insert into canned_replies (company_id, title, body, shared, owner_id) values ($1::uuid, $2, $3, $4, $5::uuid) returning id`, [actor.companyId, title, body, shared, actor.userId]);
  await audit(sql, actor, 'saved_reply.created', 'canned_reply', row!.id, { shared });
  return shape(actor, await rowOf(sql, row!.id));
}

async function changeable(sql: Sql, actor: Actor, id: string): Promise<Row> {
  const r = await rowOf(sql, id, true);
  if (!mayChange(actor, r)) throw forbidden('Everyone uses this reply, so only someone who looks after shared replies can change it. Save one of your own instead.');
  return r;
}

/** Change one. What is left out keeps its value. Once shared it stays shared. */
export async function updateCanned(sql: Sql, actor: Actor, id: string, input: CannedInput) {
  assertUses(actor);
  const share = optionalBool(input?.shared, 'Shared');
  if (share) assertCan(actor, 'desk', 'edit');
  const r = await changeable(sql, actor, id);
  if (r.shared && share === false) throw conflict('STAYS_SHARED', 'Others use this reply, so it stays shared. Remove it if nobody should.');
  const next = { title: input?.title === undefined ? r.title : titleOf(input.title), body: input?.body === undefined ? r.body : bodyOf(input.body), shared: share ?? r.shared };
  const changed = (['title', 'body', 'shared'] as const).filter((k) => next[k] !== r[k]);
  if (changed.length > 0) {
    await sql.query(`update canned_replies set title = $2, body = $3, shared = $4 where id = $1::uuid`, [r.id, next.title, next.body, next.shared]);
    await audit(sql, actor, 'saved_reply.changed', 'canned_reply', r.id, { changed, shared: next.shared });
  }
  return shape(actor, await rowOf(sql, r.id));
}

export async function archiveCanned(sql: Sql, actor: Actor, id: string) {
  assertUses(actor);
  const r = await changeable(sql, actor, id);
  await sql.query(`update canned_replies set archived_at = now() where id = $1::uuid`, [r.id]);
  await audit(sql, actor, 'saved_reply.removed', 'canned_reply', r.id, { shared: r.shared });
  return { ok: true };
}

/** A saved reply with this request's names in it, for the reply box. Nothing is sent or saved. */
export async function cannedFor(sql: Sql, actor: Actor, requestId: string, id: string) {
  assertCan(actor, 'desk', 'create');
  if (!isUuid(requestId)) throw notFound('Request');
  // The policy on requests: one this person can't see does not exist.
  const { rows } = await sql.query<{ number: string; client: string | null; me: string | null }>(
    `select t.number, c.name as client, (select display_name from users where id = $2::uuid) as me from tickets t left join clients c on c.id = t.client_id where t.id = $1::uuid`, [requestId, actor.userId]);
  if (!rows[0]) throw notFound('Request');
  const r = await rowOf(sql, id);
  return fillReply(r.body, { 'client.name': rows[0].client, 'ticket.number': rows[0].number, 'my.name': rows[0].me });
}
