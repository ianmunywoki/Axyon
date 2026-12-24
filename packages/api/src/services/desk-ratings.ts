import type { Sql } from '../db.js';
import { badRequest, notFound } from '../errors.js';
import { newToken, tokenHash } from '../security/crypto.js';
import type { JobSpec } from '../worker.js';
import { text } from './desk.js';
import { queueMessage } from './messages.js';
import { readableShade } from './settings.js';

// "How did we do?" (migration 0061). Once a request is closed, the worker emails whoever asked one link,
// good for one answer in 30 days. The database keeps only the hash of the link's token; the token itself is
// sealed in the outbox until the email goes, and is in no answer of this API, no log and no audit entry. So
// nobody in the company can rate for a client, and nobody at all can change a rating.

const TOKEN = /^[A-Za-z0-9_-]{40,60}$/;
export const COMMENT_MAX = 1000;

/** What a request's client said, to whoever sees the request. Null: not asked. */
export async function ratingOf(sql: Sql, ticketId: string) {
  const { rows } = await sql.query<{ score: number | null; comment: string | null; asked_at: Date; expires_at: Date; rated_at: Date | null }>(
    `select score, comment, asked_at, expires_at, rated_at from ticket_ratings where ticket_id = $1::uuid`, [ticketId]);
  const r = rows[0];
  if (!r) return null;
  const iso = (d: Date) => new Date(d).toISOString();
  return { askedAt: iso(r.asked_at), until: iso(r.expires_at), given: r.rated_at ? { score: r.score!, comment: r.comment, at: iso(r.rated_at) } : null };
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
 * Every ten minutes: ask whoever's request was closed how it went. Which ones, and that each is asked once,
 * is the database's (desk_ratings_due, 0061). Nobody is asked while email is off, since only the email holds
 * the link.
 */
export const deskRatingsJob: JobSpec = {
  name: 'desk.ratings',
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
      } catch {
        errors += 1;
      }
    }
    return { changed, errors };
  },
};
