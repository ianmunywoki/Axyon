import type { FastifyInstance, FastifyRequest } from 'fastify';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { accountMatching, endMatch, lookAgain, lineChoices, makeMatch, noneOfThese, planMatch } from '../services/matches.js';
import type { Actor } from '../services/permissions.js';
import { lookOver } from '../services/statement-links.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * Matching statement lines to the books by hand (part G2-12). Seen with statements:view; made and ended
 * with banking:edit as well. The service checks before it reads anything, and the database checks again.
 */
export function registerMatchRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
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

  app.get(`${base}/money-accounts/:accountId/matching`, async (req) => inCompany(req, (sql, actor) => accountMatching(sql, deps, actor, param(req, 'accountId'))));
  app.post(`${base}/money-accounts/:accountId/look-again`, async (req) => {
    const asked = await inCompany(req, (sql, actor) => lookAgain(sql, actor, param(req, 'accountId')));
    // Now, whether or not the background worker is on.
    deps.later(async () => { await lookOver(deps, param(req, 'companyId'), asked.accountId); });
    return asked;
  });
  app.get(`${base}/statement-lines/:lineId/choices`, async (req) => inCompany(req, (sql, actor) => lineChoices(sql, actor, param(req, 'lineId'))));
  app.post(`${base}/statement-lines/:lineId/none-of-these`, async (req) => again(() => inCompany(req, (sql, actor) => noneOfThese(sql, deps, actor, param(req, 'lineId')))));
  app.post(`${base}/statement-matches/plan`, async (req) => inCompany(req, (sql, actor) => planMatch(sql, actor, body(req))));
  // The same match sent again (same requestKey) answers 200 and makes nothing.
  app.post(`${base}/statement-matches`, async (req, reply) => {
    const result = await again(() => inCompany(req, (sql, actor) => makeMatch(sql, deps, actor, body(req))));
    return reply.status(result.replayed ? 200 : 201).send(result);
  });
  app.post(`${base}/statement-matches/:matchId/end`, async (req) => again(() => inCompany(req, (sql, actor) => endMatch(sql, actor, param(req, 'matchId'), body(req)))));
}
