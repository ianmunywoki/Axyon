import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { tooMany } from '../errors.js';
import { lookOver } from '../services/statement-payments.js';
import type { Actor } from '../services/permissions.js';
import { getStatement, getStatementProfile, importStatement, listStatements, previewStatement, saveStatementProfile, STATEMENT_BODY_LIMIT, withdrawStatement } from '../services/statements.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** What one person may do in a minute, per company. Imports also have a limit for the hour, counted in the database. */
export const STATEMENTS_PER_MINUTE = { check: 20, import: 6 } as const;

/**
 * Statement import (Gate 2, part G2-10). Seen with statements:view; imported with banking:create; how a
 * file is read, and withdrawing an import, with banking:edit; both of those need statements:view too. Every route runs in the company's
 * row-level security through `inCompany`; the service checks first, and the database checks again
 * (migration 0044a). The two routes that take rows read a larger body, so who is asking, and how
 * often, is settled before the body is read (`count`).
 */
export function registerStatementRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany, count: (req: FastifyRequest, family: string, limit: number) => boolean): void {
  const base = '/v1/companies/:companyId';
  const account = `${base}/money-accounts/:accountId`;
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
  const params = (req: FastifyRequest) => req.params as Record<string, string>;
  const rows = (what: keyof typeof STATEMENTS_PER_MINUTE) => ({
    bodyLimit: STATEMENT_BODY_LIMIT,
    onRequest: async (req: FastifyRequest) => {
      if (!count(req, `stm:${what}`, STATEMENTS_PER_MINUTE[what])) throw tooMany('Too many tries. Wait a minute and try again.');
    },
  });

  app.get(`${base}/statements`, async (req) => inCompany(req, (sql, actor) => listStatements(sql, deps, actor)));
  app.get(`${base}/statements/:importId`, async (req) => inCompany(req, (sql, actor) => getStatement(sql, actor, params(req).importId!)));
  app.post(`${base}/statements/:importId/withdraw`, async (req) => inCompany(req, (sql, actor) => withdrawStatement(sql, deps, actor, params(req).importId!, body(req))));

  app.get(`${account}/statement-profile`, async (req) => inCompany(req, (sql, actor) => getStatementProfile(sql, actor, params(req).accountId!)));
  app.put(`${account}/statement-profile`, async (req) => inCompany(req, (sql, actor) => saveStatementProfile(sql, actor, params(req).accountId!, body(req))));

  app.post(`${account}/statements/preview`, rows('check'), async (req) => inCompany(req, (sql, actor) => previewStatement(sql, deps, actor, params(req).accountId!, body(req))));
  app.post(`${account}/statements`, rows('import'), async (req, reply) => {
    const result = await inCompany(req, (sql, actor) => importStatement(sql, deps, actor, params(req).accountId!, body(req)));
    // Its money in waits in To confirm within moments, whether or not the background worker is on.
    if (!result.already) deps.later(async () => { await lookOver(deps, params(req).companyId!, params(req).accountId!); });
    return reply.status(result.already ? 200 : 201).send(result);
  });
}
