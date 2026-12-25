import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, notFound } from '../errors.js';
import { recordedAddress } from '../security/client-address.js';
import { newToken, tokenHash } from '../security/crypto.js';
import { audit, lockCompany } from './books.js';
import { addEvent, type DocType } from './documents.js';
import { assertCan, type Actor } from './permissions.js';
import { defaultDocumentLook, readableShade } from './settings.js';
import { isUuid } from './validate.js';

// Sharing a document with the client: an unguessable link (32 random bytes) that opens the
// document without signing in. Only its SHA-256 is used to find it; the token itself is kept
// sealed with the server key so the team can copy the same link again. Links expire, and can be
// switched off at any time.

const LINK_DAYS = 180;
const TABLE: Record<DocType, string> = { invoice: 'invoices', quote: 'quotes', credit_note: 'credit_notes' };

const sealContext = (companyId: string, docType: DocType, docId: string) => `document-link:${companyId}:${docType}:${docId}`;

async function assertDoc(sql: Sql, docType: DocType, docId: string) {
  if (!(docType in TABLE) || !isUuid(docId)) throw notFound('Document');
  const { rows } = await sql.query(`select 1 from ${TABLE[docType]} where id = $1::uuid`, [docId]);
  if (!rows[0]) throw notFound('Document');
}

type LinkRow = { id: string; token_sealed: string; created_at: string; expires_at: string; first_viewed_at: string | null; last_viewed_at: string | null; view_count: number };

function shape(deps: Deps, companyId: string, docType: DocType, docId: string, r: LinkRow) {
  return {
    token: deps.box.open(r.token_sealed, sealContext(companyId, docType, docId)),
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    firstViewedAt: r.first_viewed_at,
    lastViewedAt: r.last_viewed_at,
    views: r.view_count,
  };
}

/** The document's client link, made on first use. Returns the token: the web app builds the address. */
export async function getOrCreateLink(sql: Sql, deps: Deps, actor: Actor, docType: DocType, docId: string) {
  // The token opens the document and answers a quote as the client: only people who may send documents get it.
  assertCan(actor, 'invoices', 'create');
  await assertDoc(sql, docType, docId);
  const { rows } = await sql.query<LinkRow>(
    `select id, token_sealed, created_at::text as created_at, expires_at::text as expires_at, first_viewed_at::text as first_viewed_at,
            last_viewed_at::text as last_viewed_at, view_count
       from document_links where doc_type = $1 and doc_id = $2::uuid and revoked_at is null and expires_at > now()`,
    [docType, docId],
  );
  if (rows[0]) return shape(deps, actor.companyId, docType, docId, rows[0]);
  // Making a link sends nothing; it is still recorded, because it opens the document to whoever holds it.
  // Two people sharing at once: the company lock lets only one make the link.
  await lockCompany(sql, actor.companyId);
  const { rows: again } = await sql.query<LinkRow>(
    `select id, token_sealed, created_at::text as created_at, expires_at::text as expires_at, first_viewed_at::text as first_viewed_at,
            last_viewed_at::text as last_viewed_at, view_count
       from document_links where doc_type = $1 and doc_id = $2::uuid and revoked_at is null and expires_at > now()`,
    [docType, docId],
  );
  if (again[0]) return shape(deps, actor.companyId, docType, docId, again[0]);
  await sql.query(`update document_links set revoked_at = now() where doc_type = $1 and doc_id = $2::uuid and revoked_at is null`, [docType, docId]);
  const token = newToken();
  // The database stamps the expiry, because the database judges it (here and in link_for).
  const { rows: made } = await sql.query<LinkRow>(
    `insert into document_links (company_id, doc_type, doc_id, token_hash, token_sealed, created_by, expires_at)
     values ($1::uuid, $2, $3::uuid, $4::bytea, $5, $6::uuid, now() + make_interval(days => $7::int))
     returning id, token_sealed, created_at::text as created_at, expires_at::text as expires_at, first_viewed_at::text as first_viewed_at,
               last_viewed_at::text as last_viewed_at, view_count`,
    [actor.companyId, docType, docId, tokenHash(token), deps.box.seal(token, sealContext(actor.companyId, docType, docId)), actor.userId, LINK_DAYS],
  );
  await audit(sql, actor, 'document.link_created', docType, docId, {});
  return shape(deps, actor.companyId, docType, docId, made[0]!);
}

/** Switch the link off: anyone holding it sees nothing. A new link can be made afterwards. */
export async function revokeLink(sql: Sql, actor: Actor, docType: DocType, docId: string) {
  assertCan(actor, 'invoices', 'edit');
  await assertDoc(sql, docType, docId);
  const { rows } = await sql.query(`update document_links set revoked_at = now() where doc_type = $1 and doc_id = $2::uuid and revoked_at is null returning id`, [docType, docId]);
  const rowCount = rows.length;
  if (rowCount) {
    await addEvent(sql, actor, docType, docId, 'link_revoked');
    await audit(sql, actor, 'document.link_revoked', docType, docId, {});
  }
  return { revoked: Boolean(rowCount) };
}

/** Note that the document was sent, and how: for the timeline. The message itself goes from the person's own email or WhatsApp. */
export async function recordShared(sql: Sql, actor: Actor, docType: DocType, docId: string, channel: unknown) {
  assertCan(actor, 'invoices', 'create');
  if (channel !== 'email' && channel !== 'whatsapp' && channel !== 'link') throw badRequest('INVALID_CHANNEL', 'Shared by email, WhatsApp or link');
  await assertDoc(sql, docType, docId);
  await addEvent(sql, actor, docType, docId, 'shared', { channel });
  return { ok: true };
}

// ---------------------------------------------------------- client side

const TOKEN = /^[A-Za-z0-9_-]{40,60}$/;

/** Read a shared document as the client, through the public role's functions only. */
export async function publicDocument(sql: Sql, token: string, countView: boolean) {
  if (!TOKEN.test(token)) throw notFound('Document');
  const { rows } = await sql.query<{ doc: Record<string, unknown> & { look?: Record<string, unknown> } | null }>(`select public_document($1::bytea, $2) as doc`, [tokenHash(token), countView]);
  const doc = rows[0]?.doc;
  if (!doc) throw notFound('Document');
  // The client's view uses the company's colours, with the button colour made readable as in the app.
  // A company that has not saved a look yet has Axyon's starting one, here as in the app.
  const look = (doc.look ?? defaultDocumentLook()) as { primaryColor: string; secondaryColor: string; inkColor: string; actionSource: string };
  const base = look.actionSource === 'primary' ? look.primaryColor : look.actionSource === 'ink' ? look.inkColor : look.secondaryColor;
  return { ...doc, look: { ...look, actionColor: readableShade(base) } };
}

export async function publicImage(sql: Sql, token: string, kind: string): Promise<{ type: string; data: Buffer }> {
  if (!TOKEN.test(token) || !['logo', 'first', 'next'].includes(kind)) throw notFound('Image');
  const { rows } = await sql.query<{ type: string; b64: string }>(`select type, encode(data, 'base64') as b64 from public_image($1::bytea, $2)`, [tokenHash(token), kind]);
  if (!rows[0]) throw notFound('Image');
  return { type: rows[0].type, data: Buffer.from(rows[0].b64, 'base64') };
}

export async function publicRespondQuote(
  sql: Sql,
  token: string,
  input: { accept?: unknown; name?: unknown; role?: unknown; reason?: unknown; authorised?: unknown },
  meta: { ip?: string; userAgent?: string } = {},
) {
  if (!TOKEN.test(token)) throw notFound('Document');
  if (typeof input?.accept !== 'boolean') throw badRequest('INVALID_DECISION', 'Accept or decline');
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 120) : '';
  // Accepting commits the client: they confirm they may do so for their organisation.
  if (input.accept && input.authorised !== true) throw badRequest('AUTHORITY_REQUIRED', 'Confirm you are authorised to accept this quote');
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const details = { role: text(input.role, 80), reason: input.accept ? null : text(input.reason, 500), authorised: input.accept ? true : null, ip: recordedAddress(meta.ip), userAgent: meta.userAgent?.slice(0, 300) ?? null };
  const { rows } = await sql.query<{ result: string }>(`select public_respond_quote($1::bytea, $2, $3, $4::jsonb) as result`, [tokenHash(token), input.accept, name, JSON.stringify(details)]);
  const result = rows[0]!.result;
  if (result === 'not_found') throw notFound('Document');
  if (result === 'name_required') throw badRequest('NAME_REQUIRED', 'Type your name to confirm');
  if (result === 'expired') throw badRequest('QUOTE_EXPIRED', 'This quote has expired. Ask for a new one.');
  if (result.startsWith('already_')) throw badRequest('QUOTE_CLOSED', `This quote has already been ${result.slice(8)}.`);
  return { status: result };
}
