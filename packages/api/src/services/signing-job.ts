import type { Deps } from '../deps.js';
import type { Sql } from '../db.js';
import { newToken, tokenHash } from '../security/crypto.js';
import type { JobSpec, RunBudget } from '../worker.js';
import { drawsAs, withPictures, type Frozen } from './doc-merge.js';
import { queueMessage } from './messages.js';

// What Axyon does by itself for documents out for signature: draws each one again and compares it before anyone
// is asked to sign it, makes links and sends them, reminds, tells people when it is over, and ends what has run
// out of time. Which, for whom and what it says are the database's to decide. A link's token is made here, goes
// sealed into the outbox, and is in no answer, log or audit entry: no member can ever see one.

const BATCH = 50;

/** One company's documents. Run every minute, and at once after one is sent or signed. */
export async function runSigning(deps: Deps, companyId: string, budget?: RunBudget): Promise<{ changed: number; errors: number }> {
  const asWorker = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_worker', { companyId }, fn);
  // As the app's role, for nobody: the outbox takes a signing email from no person.
  const asSystem = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_app', { companyId }, fn);
  let changed = await asWorker(async (sql) => Number((await sql.query<{ n: number }>(`select sign_tick() as n`)).rows[0]!.n));
  let errors = 0;
  const more = () => changed + errors < BATCH && !budget?.expired();

  // Nobody is sent a link to a document that Axyon can't draw again as it was sent (review of c821b57, M1).
  while (more()) {
    const next = await asWorker(async (sql) => (await sql.query<{ envelope_id: string; resolved: Frozen | null; sha256: string }>(`select * from sign_check_take()`)).rows[0]);
    if (!next) break;
    try {
      const same = await drawsAs(companyId, await asSystem((sql) => withPictures(sql, next.resolved)), next.sha256);
      await asWorker((sql) => sql.query(`select sign_check_done($1::uuid, $2::boolean)`, [next.envelope_id, same]));
      changed += 1;
    } catch {
      // The writer was busy or fell over: tried again in a minute, then five, then every half hour.
      errors += 1;
    }
  }

  while (more()) {
    const token = newToken();
    const hash = tokenHash(token);
    // Two transactions, as for ratings: only the worker's role keeps the hash, and only the app's queues an email.
    const l = await asWorker(async (sql) => (await sql.query<{ signer_id: string; kind: 'request' | 'reminder'; to_address: string; to_name: string; sender: string; title: string; note: string | null; draft: string | null }>(
      `select * from sign_link_take($1::bytea)`, [hash])).rows[0]);
    if (!l) break;
    let queued = false;
    try {
      const q = await asSystem((sql) => queueMessage(sql, deps, {
        kind: l.kind === 'request' ? 'signing_request' : 'signing_reminder', to: { address: l.to_address, name: l.to_name }, related: { type: 'sign_signer', id: l.signer_id },
        params: { sender: l.sender, document: l.title, ...(l.kind === 'request' && l.note ? { note: l.note } : {}), ...(l.draft ? { draft: l.draft } : {}) }, path: '/sign/', secret: token,
      }));
      queued = q.status === 'queued';
    } catch { /* Counted below. */ }
    if (queued) changed += 1;
    else {
      // Held back by a limit, or refused: the link is ended, and another is made in an hour, three times in all.
      errors += 1;
      await asWorker((sql) => sql.query(`select sign_link_unsent($1::bytea)`, [hash]));
    }
  }

  while (more()) {
    const s = await asWorker(async (sql) => (await sql.query<{ signer_id: string; to_address: string; to_name: string; title: string; why: string; draft: string | null }>(`select * from sign_ended_next()`)).rows[0]);
    if (!s) break;
    try {
      await asSystem((sql) => queueMessage(sql, deps, { kind: 'signing_ended', to: { address: s.to_address, name: s.to_name }, related: { type: 'sign_signer', id: s.signer_id }, params: { document: s.title, why: s.why, ...(s.draft ? { draft: s.draft } : {}) } }));
      changed += 1;
    } catch {
      // The same one would come round again at once: leave the rest for the next run.
      errors += 1;
      break;
    }
  }
  return { changed, errors };
}

/** After a reply has gone: don't leave people waiting for the minute's round. What fails is done by the job. */
export const signSoon = (deps: Deps, companyId: string) => deps.later(async () => { await runSigning(deps, companyId); });

export const signingJob: JobSpec = {
  name: 'documents.signing',
  everySeconds: 60,
  leaseSeconds: 600,
  budgetSeconds: 40,
  off: (deps) => !deps.signing,
  due: async (sql) => (await sql.query<{ id: string }>(`select sign_companies_due() as id`)).rows.map((r) => ({ companyId: r.id })),
  handle: async (deps, companyId, _items, _inCompany, budget) => runSigning(deps, companyId, budget),
};
