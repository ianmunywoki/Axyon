import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { tooMany } from '../errors.js';
import { enterRate, foreignBalances, listCurrencies, listRates, ownValueJournals, setCurrency, switchOff } from '../services/fx.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** How many rates one person may enter in a company in a minute. */
export const RATES_PER_MINUTE = 30;

/**
 * Currencies (part FX-1): switching USD on (the company's owner alone), the day's rates, and what the
 * dollar accounts hold. Every route runs in the company's row-level security through `inCompany`; the
 * service checks permission first, and the database checks again (migration 0059).
 */
export function registerFxRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany, count: (req: FastifyRequest, family: string, limit: number) => boolean): void {
  const base = '/v1/companies/:companyId/currencies';
  const one = `${base}/:currency`;
  const code = (req: FastifyRequest) => (req.params as Record<string, string>).currency!;
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;

  app.get(base, async (req) => inCompany(req, (sql, actor) => listCurrencies(sql, deps, actor)));
  app.put(one, async (req) => inCompany(req, (sql, actor) => setCurrency(sql, deps, actor, code(req), body(req))));
  app.post(`${one}/off`, async (req) => inCompany(req, (sql, actor) => switchOff(sql, deps, actor, code(req))));
  app.get(`${one}/rates`, async (req) => inCompany(req, (sql, actor) => listRates(sql, actor, code(req), (req.query as Record<string, unknown>).page)));
  app.post(`${one}/rates`, {
    onRequest: async (req) => {
      if (!count(req, 'fx:rate', RATES_PER_MINUTE)) throw tooMany('Too many tries. Wait a minute and try again.');
    },
  }, async (req, reply) => {
    const r = await inCompany(req, (sql, actor) => enterRate(sql, deps, actor, code(req), body(req)));
    return reply.status(r.entered ? 201 : 200).send(r);
  });
  app.get(`${one}/own-value-journals`, async (req) => inCompany(req, (sql, actor) => ownValueJournals(sql, actor, code(req))));
  app.get(`${one}/balances`, async (req) => inCompany(req, (sql, actor) => foreignBalances(sql, actor, code(req))));
}
