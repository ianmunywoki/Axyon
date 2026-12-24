import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { Actor } from '../services/permissions.js';
import { approvePayout, choosePayoutAccount, decidePayout, declinePayout, listPayouts, payoutsGlance, recordPayout } from '../services/settlements.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * Paystack's payouts (Gate 2, part G2-04): what Paystack holds, what it has paid out, and disputes, for
 * people who see money in; recording a payout by hand, for people who keep the bank side of the books,
 * and approving it or deciding about one that waits, for someone else (banking:approve); and where Paystack pays out, for the company's owner. None of these ever calls Paystack.
 */
export function registerPayoutRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

  app.get(`${base}/payouts`, async (req) => inCompany(req, (sql, actor) => listPayouts(sql, deps, actor)));
  app.get(`${base}/payouts/glance`, async (req) => inCompany(req, (sql, actor) => payoutsGlance(sql, actor)));
  app.post(`${base}/payouts`, async (req, reply) => {
    const made = await inCompany(req, (sql, actor) => recordPayout(sql, deps, actor, body(req)));
    return reply.status(made.replayed ? 200 : 201).send(made);
  });
  app.post<{ Params: { id: string } }>(`${base}/payouts/:id/approval`, async (req) => inCompany(req, (sql, actor) => approvePayout(sql, deps, actor, req.params.id, body(req))));
  app.post<{ Params: { id: string } }>(`${base}/payouts/:id/decline`, async (req) => inCompany(req, (sql, actor) => declinePayout(sql, actor, req.params.id, body(req))));
  app.post<{ Params: { id: string } }>(`${base}/payouts/:id/decision`, async (req) => inCompany(req, (sql, actor) => decidePayout(sql, actor, req.params.id, body(req))));
  app.put(`${base}/settings/payments/payout-account`, async (req) => inCompany(req, (sql, actor) => choosePayoutAccount(sql, deps, actor, body(req))));
}
