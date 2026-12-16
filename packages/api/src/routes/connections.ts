import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { clientConnections, employeeConnections, projectConnections, startProjectFromDeal } from '../services/connections.js';
import type { Actor } from '../services/permissions.js';
import type { ProjectInput } from '../services/projects.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * Where the modules meet. Each route runs inside the company's row-level security through
 * `inCompany`, and each service checks the role first and leaves out what the role may not see.
 */
export function registerConnectionRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;

  app.get(`${base}/clients/:clientId/connections`, async (req) => inCompany(req, (sql, actor) => clientConnections(sql, deps, actor, param(req, 'clientId'))));
  app.get(`${base}/projects/:projectId/connections`, async (req) => inCompany(req, (sql, actor) => projectConnections(sql, deps, actor, param(req, 'projectId'))));
  app.get(`${base}/people/employees/:employeeId/connections`, async (req) =>
    inCompany(req, (sql, actor) => employeeConnections(sql, deps, actor, param(req, 'employeeId'))));

  // A won deal starts a project: filled with the deal's client, value (as the budget) and division.
  app.post(`${base}/crm/deals/:dealId/project`, async (req, reply) => {
    const project = await inCompany(req, (sql, actor) => startProjectFromDeal(sql, deps, actor, param(req, 'dealId'), (req.body ?? {}) as ProjectInput));
    return reply.status(201).send(project);
  });
}
