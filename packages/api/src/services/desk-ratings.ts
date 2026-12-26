import type { Sql } from '../db.js';
import { badRequest, notFound } from '../errors.js';
import { newToken, tokenHash } from '../security/crypto.js';
import { errorKind, type JobSpec } from '../worker.js';
import { text } from './desk.js';
import { mailErrorWords, queueMessage } from './messages.js';
import { readableShade } from './settings.js';

// "How did we do?" (migration 0061). Once a request is closed, the worker emails whoever asked one link,
// good for one answer in 30 days. The database keeps only the hash of the link's token; the token itself is
// sealed in the outbox until the email goes, and is in no answer of this API, no log and no audit entry. So
// nobody in the company can rate for a client, and nobody at all can change a rating.

const TOKEN = /^[A-Za-z0-9_-]{40,60}$/;
export const COMMENT_MAX = 1000;

/** Why nobody was asked about a request (ticket_ratings.not_asked). */
const NOT_ASKED: Record<string, string> = {
  no_address: 'The client wasn’t asked: the request was raised with nobody to email.',
  contact_changed: 'The client wasn’t asked: the request names someone else than when it was raised.',
  address_changed: 'The client wasn’t asked: their email address changed after the request was raised. The link only goes to the address it was raised with.',
  archived: 'The client wasn’t asked: their contact has been archived.',
  own_people: 'The client wasn’t asked: the address belongs to someone in your company.',
};
const HELD: Record<string, string> = {
  off: 'The email asking the client didn’t go: email was turned off.', company_limit: 'The email asking the client didn’t go: your company had sent its 500 for the day.',
  address_limit: 'The email asking the client didn’t go: that address had ten in an hour.',
};

/** Enough of an address to know it by, and no more: "gr…@kilima.co.ke". */
export const shortAddress = (a: string) => { const at = a.lastIndexOf('@'); return `${a.slice(0, Math.min(2, Math.max(1, at - 1)))}…${a.slice(at)}`; };

/** What a request's client said, or why they haven't been asked, for whoever sees the request. Null: the worker hasn't come to it, or ratings are off. */
export async function ratingOf(sql: Sql, ticketId: string) {
  // Where it went: the policy on ticket_askers shows it only to someone who may see the contact.
  const { rows } = await sql.query<{ score: number | null; comment: string | null; asked_at: Date; expires_at: Date; rated_at: Date | null; not_asked: string | null; trouble: string | null; address: string | null; status: string | null; reason: string | null }>(
    `select r.score, r.comment, r.asked_at, r.expires_at, r.rated_at, r.not_asked, r.trouble, a.address, e.status, e.reason
       from ticket_ratings r left join ticket_askers a on a.ticket_id = r.ticket_id left join desk_rating_email(r.ticket_id) e on true where r.ticket_id = $1::uuid`, [ticketId]);
  const r = rows[0];
  if (!r) return null;
  const iso = (d: Date) => new Date(d).toISOString();
  const problem = r.rated_at ? null
    : r.not_asked ? NOT_ASKED[r.not_asked] ?? 'The client wasn’t asked.'
      : r.status === 'held' ? HELD[r.reason ?? ''] ?? 'The email asking the client was held back.'
        : r.status === 'failed' ? `The email asking the client didn’t go. ${mailErrorWords(r.reason) ?? ''}`.trim()
          : r.status === 'cancelled' ? 'The email asking the client was called off before it went.'
            : !r.status && r.trouble ? `The email asking the client couldn’t be made (${r.trouble}). Axyon tries again for three days after the request is closed.` : null;
  return {
    askedAt: iso(r.asked_at), until: iso(r.expires_at), given: r.rated_at ? { score: r.score!, comment: r.comment, at: iso(r.rated_at) } : null,
    to: r.address && !r.not_asked ? shortAddress(r.address) : null, waiting: r.status === 'queued' || (!r.status && !r.rated_at && !problem), problem,
  };
}

/** The ratings one client gave in a month and the address each was asked at, for staff beside the report: never in it. Empty for someone who may not see the contact. */
export async function ratingsIn(sql: Sql, client: string, month: string) {
  const { rows } = await sql.query<{ id: string; number: string; score: number; address: string | null }>(
    `select t.id, t.number, r.score, a.address from ticket_ratings r join tickets t on t.id = r.ticket_id join ticket_askers a on a.ticket_id = t.id
      where t.client_id = $1::uuid and r.via = 'link' and r.rated_at >= $2::date::timestamp at time zone 'Africa/Nairobi' and r.rated_at < ($2::date + interval '1 month') at time zone 'Africa/Nairobi'
      order by r.rated_at, t.number limit 200`, [client, month]);
  return rows.map((r) => ({ id: r.id, number: r.number, score: r.score, to: r.address ? shortAddress(r.address) : null }));
}

// ------------------------------------------------------------- the client

/** One answer for a link that is unknown, used or past its time. */
const gone = () => notFound('Page');

/** What the page behind a link shows: whose request it was, by the company's name and the request's number. */
export async function publicRating(sql: Sql, token: string) {
  if (!TOKEN.test(token)) throw gone();
  const { rows } = await sql.query<{ r: { company: string; number: string; look: { primaryColor: string; secondaryColor: string; actionSource: string } | null } | null }>(
    `select public_rating($1::bytea) as r`, [tokenHash(token)]);
  const r = rows[0]?.r;
  if (!r) throw gone();
  // The company's own button colour, made readable as in the app.
  return { company: r.company, number: r.number, actionColor: r.look ? readableShade(r.look.actionSource === 'primary' ? r.look.primaryColor : r.look.secondaryColor) : null };
}

/** Take the one rating the link is good for. */
export async function publicRate(sql: Sql, token: string, input: unknown) {
  if (!TOKEN.test(token)) throw gone();
  const { score, comment } = (input ?? {}) as Record<string, unknown>;
  if (typeof score !== 'number' || !Number.isInteger(score) || score < 1 || score > 5) throw badRequest('INVALID_SCORE', 'Choose from 1 to 5');
  const words = text(comment, 'What you write', COMMENT_MAX);
  const { rows } = await sql.query<{ done: boolean }>(`select public_rate($1::bytea, $2::int, $3) as done`, [tokenHash(token), score, words]);
  if (!rows[0]?.done) throw gone();
  return { rated: true };
}

// ------------------------------------------------------------- the worker

const ASK_BATCH = 50;

/**
 * Every ten minutes: ask whoever's request was closed how it went. Which ones, at which address, and that each is
 * asked once, is the database's (desk_ratings_due, 0061). Nobody is asked while email is off, since only the email holds
 * the link.
 */
export const deskRatingsJob: JobSpec = {
  name: 'desk.ratings',
  whileClosed: 'stop',
  everySeconds: 600,
  due: async (sql) => (await sql.query<{ id: string }>(`select desk_rating_companies() as id`)).rows.map((r) => ({ companyId: r.id })),
  handle: async (deps, companyId, _items, inCompany, budget) => {
    let changed = 0;
    let errors = 0;
    while (changed + errors < ASK_BATCH && !budget.expired()) {
      const token = newToken();
      // Only the worker's role may keep the hash, and only the app's may queue an email: two transactions. If
      // this process stops in between, the request is asked about again with a new token.
      const ask = await deps.db.run('axyon_worker', { companyId }, async (sql) =>
        (await sql.query<{ ticket_id: string; number: string; title: string; to_address: string; to_name: string }>(`select * from desk_rating_ask($1::bytea)`, [tokenHash(token)])).rows[0]);
      if (!ask) break;
      try {
        await inCompany((sql) => queueMessage(sql, deps, {
          kind: 'ticket_rating', to: { address: ask.to_address, name: ask.to_name }, related: { type: 'ticket', id: ask.ticket_id },
          params: { number: ask.number, title: ask.title }, path: '/rate/', secret: token,
        }));
        changed += 1;
      } catch (err) {
        errors += 1;
        // Shown on the request, by kind only.
        await deps.db.run('axyon_worker', { companyId }, (sql) => sql.query(`select desk_rating_failed($1::uuid, $2)`, [ask.ticket_id, errorKind(err)]));
      }
    }
    return { changed, errors };
  },
};
