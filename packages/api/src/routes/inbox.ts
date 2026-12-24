import type { FastifyInstance, FastifyRequest } from 'fastify';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { confirmArrival, getArrival, listToConfirm, makeArrival, needsArrival, planConfirmation, setArrivalAside, setAside } from '../services/inbox.js';
import { decideAsk, decisionChoices, withdrawAsk } from '../services/inbox-other.js';
import { listDecided, planUndo, reopenArrival, undoArrival } from '../services/inbox-undo.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * The payments inbox (Gate 2, part G2-05): what waits for a person, what a decision would do, and the
 * decision. Every route runs in the company's row-level security through `inCompany`; the service
 * checks the permission before it reads anything, and the database checks again (migration 0053).
 */
export function registerInboxRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;

  /** Two sessions that each hold what the other wants: PostgreSQL ends one, and it is simply done again. Nothing of it was kept. */
  async function again<T>(run: () => Promise<T>): Promise<T> {
    for (let tries = 1; ; tries += 1) {
      try {
        return await run();
      } catch (err) {
        if (pgCode(err) !== '40P01' || tries >= 3) throw err;
      }
    }
  }

  app.get(`${base}/arrivals/to-confirm`, async (req) => inCompany(req, (sql, actor) => listToConfirm(sql, deps, actor)));
  app.get(`${base}/arrivals/:arrivalId`, async (req) => inCompany(req, (sql, actor) => getArrival(sql, actor, param(req, 'arrivalId'))));
  app.post(`${base}/arrivals/:arrivalId/plan`, async (req) => inCompany(req, (sql, actor) => planConfirmation(sql, deps, actor, param(req, 'arrivalId'), body(req))));
  // The same decision sent again (same requestKey) answers 200 and records nothing.
  app.post(`${base}/arrivals/:arrivalId/confirm`, async (req, reply) => {
    const result = await again(() => inCompany(req, (sql, actor) => confirmArrival(sql, deps, actor, param(req, 'arrivalId'), body(req))));
    // 202: it waits for a second person, and nothing is recorded yet.
    return reply.status('waiting' in result ? 202 : result.replayed ? 200 : 201).send(result);
  });
  app.get(`${base}/arrivals/:arrivalId/choices`, async (req) => inCompany(req, (sql, actor) => decisionChoices(sql, actor, param(req, 'arrivalId'))));
  // Part 2 (migration 0060): what was decided, and taking it back.
  app.get(`${base}/arrivals/decided`, async (req) => inCompany(req, (sql, actor) => listDecided(sql, actor, (req.query as Record<string, unknown>).state)));
  app.post(`${base}/arrivals/:arrivalId/undo/plan`, async (req) => inCompany(req, (sql, actor) => planUndo(sql, actor, param(req, 'arrivalId'))));
  app.post(`${base}/arrivals/:arrivalId/undo`, async (req) => again(() => inCompany(req, (sql, actor) => undoArrival(sql, deps, actor, param(req, 'arrivalId'), body(req)))));
  app.post(`${base}/arrivals/:arrivalId/set-aside`, async (req) => again(() => inCompany(req, (sql, actor) => setArrivalAside(sql, deps, actor, param(req, 'arrivalId'), body(req)))));
  app.post(`${base}/arrivals/:arrivalId/approval`, async (req) => again(() => inCompany(req, (sql, actor) => decideAsk(sql, deps, actor, param(req, 'arrivalId'), body(req)))));
  app.post(`${base}/arrivals/:arrivalId/withdraw`, async (req) => again(() => inCompany(req, (sql, actor) => withdrawAsk(sql, deps, actor, param(req, 'arrivalId'), body(req)))));
  app.post(`${base}/arrivals/:arrivalId/reopen`, async (req) => again(() => inCompany(req, (sql, actor) => reopenArrival(sql, deps, actor, param(req, 'arrivalId'), body(req)))));
  // From before the inbox: close one held online payment with nothing to record, for a reason on the list.
  app.post(`${base}/payments/review/:attemptId/dismiss`, async (req) => {
    const id = param(req, 'attemptId');
    const company = await inCompany(req, async (sql, actor) => ((await needsArrival(sql, actor, id)) ? actor.companyId : null));
    if (company) await again(() => makeArrival(deps, company, id));
    return again(() => inCompany(req, (sql, actor) => setAside(sql, deps, actor, id, body(req))));
  });
}
