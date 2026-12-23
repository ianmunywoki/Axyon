import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { createMoneyAccount, listMoneyAccounts, updateMoneyAccount } from '../services/money-accounts.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * Money accounts (Gate 2, part G2-01): where the company holds money. Seen by anyone who sees money
 * in or the bank; added and changed by the company's owner alone. Every route runs in the company's
 * row-level security through `inCompany`; the service checks first, and the database checks again
 * (migration 0027, guard_money_account).
 */
export function registerBankingRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId/money-accounts';
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;

  app.get(base, async (req) => inCompany(req, (sql, actor) => listMoneyAccounts(sql, actor)));
  app.post(base, async (req, reply) => {
    const account = await inCompany(req, (sql, actor) => createMoneyAccount(sql, deps, actor, body(req)));
    return reply.status(201).send(account);
  });
  app.put(`${base}/:accountId`, async (req) =>
    inCompany(req, (sql, actor) => updateMoneyAccount(sql, actor, (req.params as Record<string, string>).accountId!, body(req))));
}
