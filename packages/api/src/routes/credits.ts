import type { FastifyInstance, FastifyRequest } from 'fastify';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { askRefund, clientCredit, decideRefund, listRefunds, payRefund, planCreditUse, takeBackRefund, takeBackUse, useCredit, withdrawRefund } from '../services/credits.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * A client's credit, and refunding it by hand (Gate 2, part G2-08, first half). The service checks the
 * permission before it reads anything, and the database checks every rule again (migration 0064).
 */
export function registerCreditRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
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

  app.get(`${base}/clients/:clientId/credit`, async (req) => inCompany(req, (sql, actor) => clientCredit(sql, actor, param(req, 'clientId'))));
  app.post(`${base}/invoices/:invoiceId/credit/plan`, async (req) => again(() => inCompany(req, (sql, actor) => planCreditUse(sql, deps, actor, param(req, 'invoiceId'), body(req)))));
  app.post(`${base}/invoices/:invoiceId/credit`, async (req, reply) => {
    const made = await again(() => inCompany(req, (sql, actor) => useCredit(sql, deps, actor, param(req, 'invoiceId'), body(req))));
    return reply.status(made.replayed ? 200 : 201).send(made);
  });
  app.post(`${base}/credit-uses/:receiptId/take-back`, async (req) => again(() => inCompany(req, (sql, actor) => takeBackUse(sql, deps, actor, param(req, 'receiptId'), body(req)))));

  app.get(`${base}/refunds`, async (req) => inCompany(req, (sql, actor) => listRefunds(sql, actor, (req.query as Record<string, unknown>).state)));
  app.post(`${base}/refunds`, async (req, reply) => {
    const made = await again(() => inCompany(req, (sql, actor) => askRefund(sql, deps, actor, body(req))));
    return reply.status(made.replayed ? 200 : 201).send(made);
  });
  app.post(`${base}/refunds/:refundId/approval`, async (req) => again(() => inCompany(req, (sql, actor) => decideRefund(sql, actor, param(req, 'refundId'), body(req)))));
  app.post(`${base}/refunds/:refundId/withdraw`, async (req) => again(() => inCompany(req, (sql, actor) => withdrawRefund(sql, actor, param(req, 'refundId'), body(req)))));
  app.post(`${base}/refunds/:refundId/paid`, async (req, reply) => {
    const done = await again(() => inCompany(req, (sql, actor) => payRefund(sql, deps, actor, param(req, 'refundId'), body(req))));
    // Kept, and still a refusal: it is back with whoever can approve it.
    if (done.lapsed) return reply.status(409).send({ error: { code: 'APPROVAL_LAPSED', message: 'Whoever approved this refund may not approve refunds any more, so it needs approving again. Nothing was recorded as paid.' } });
    return done.refund;
  });
  app.post(`${base}/refunds/:refundId/take-back`, async (req) => again(() => inCompany(req, (sql, actor) => takeBackRefund(sql, deps, actor, param(req, 'refundId'), body(req)))));
}
