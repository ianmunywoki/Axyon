import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { Actor } from '../services/permissions.js';
import { updatePayrollSettings, viewPayrollSettings } from '../services/payroll-settings.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * Payroll settings: whether NSSF Tier II is contracted out to an approved pension scheme. Read with
 * payroll:view; changed by the company's owner alone (the service refuses first, the database again).
 * Both run inside the company's row-level security through `inCompany`.
 */
export function registerPayrollSettingsRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const path = '/v1/companies/:companyId/payroll/settings';
  app.get(path, async (req) => inCompany(req, (sql, actor) => viewPayrollSettings(sql, actor)));
  app.put(path, async (req) => inCompany(req, (sql, actor) => updatePayrollSettings(sql, deps, actor, (req.body ?? {}) as Record<string, unknown>)));
}
