import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { decideLimitChange, listLimits, proposeLimit, withdrawLimitChange } from '../services/limits.js';
import { createRole, deleteRole, listRoles, markRolesReviewed, resetRole, updateRole } from '../services/roles.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * Settings › Roles: the company owner (the super administrator) decides what each role can do.
 * Every route runs in the company's row-level security through `inCompany`; the service refuses
 * anyone but the owner, and the database refuses them again (migration 0024).
 */
export function registerRoleRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId/roles';
  const roleId = (req: FastifyRequest) => (req.params as Record<string, string>).roleId!;
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;

  app.get(base, async (req) => inCompany(req, (sql, actor) => listRoles(sql, actor)));
  app.post(base, async (req, reply) => {
    const role = await inCompany(req, (sql, actor) => createRole(sql, deps, actor, body(req)));
    return reply.status(201).send(role);
  });
  app.post(`${base}/review`, async (req) => inCompany(req, (sql, actor) => markRolesReviewed(sql, actor, body(req))));
  app.put(`${base}/:roleId`, async (req) => inCompany(req, (sql, actor) => updateRole(sql, actor, roleId(req), body(req))));
  app.post(`${base}/:roleId/reset`, async (req) => inCompany(req, (sql, actor) => resetRole(sql, actor, roleId(req))));
  app.delete(`${base}/:roleId`, async (req) => inCompany(req, (sql, actor) => deleteRole(sql, actor, roleId(req))));

  // Approval limits: proposed by one person, co-signed by another (services/limits.ts).
  const limits = '/v1/companies/:companyId/approval-limits';
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;
  app.get(limits, async (req) => inCompany(req, (sql, actor) => listLimits(sql, actor)));
  app.post(`${limits}/:key/changes`, async (req, reply) => {
    const out = await inCompany(req, (sql, actor) => proposeLimit(sql, deps, actor, param(req, 'key'), body(req)));
    return reply.status(201).send(out);
  });
  app.post(`${limits}/changes/:changeId/decision`, async (req) => inCompany(req, (sql, actor) => decideLimitChange(sql, actor, param(req, 'changeId'), body(req))));
  app.post(`${limits}/changes/:changeId/withdraw`, async (req) => inCompany(req, (sql, actor) => withdrawLimitChange(sql, actor, param(req, 'changeId'))));
}
