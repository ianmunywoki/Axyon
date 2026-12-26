import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError } from '../errors.js';
import { clientAddress } from '../security/client-address.js';
import type { Actor } from '../services/permissions.js';
import { choosePlan, planPage, publicPlans } from '../services/plans.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;
/** Times one address may ask for the price list in a minute. */
export const PLANS_PER_MINUTE = 60;

/** The price list, and a company's plan (part TB-1). */
export function registerPlanRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany, allow: (key: string, limit: number) => boolean) {
  const list = publicPlans(deps);
  app.get('/v1/plans', async (req) => {
    const client = clientAddress(req.ip);
    if (client.distinct && !allow(`pl:${client.key}`, PLANS_PER_MINUTE)) throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many tries. Wait a minute and try again.');
    return list();
  });
  app.get('/v1/companies/:companyId/plan', async (req) => inCompany(req, planPage));
  app.post('/v1/companies/:companyId/plan/choice', async (req) =>
    inCompany(req, async (sql, actor) => {
      await choosePlan(sql, actor, (req.body ?? {}) as Record<string, unknown>);
      return planPage(sql, actor);
    }));
}
