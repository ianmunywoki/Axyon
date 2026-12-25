import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { choices, describeCatalogue, runForPage } from '../services/built-reports.js';
import type { Actor } from '../services/permissions.js';
import { reportSlots } from '../services/report-slots.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** What one person may do in a minute, per company: run a report or look behind one; look for something to choose. */
export const BUILT_REPORTS_PER_MINUTE = { run: 30, choices: 60 } as const;
const BODY = { bodyLimit: 16 * 1024 };

/**
 * Reports people build themselves (part RB-1). The person's rights are read in the company as always; then
 * the report runs in a second transaction of its own, in the reports role, which reads the report views and
 * writes nothing. The first is over before the second begins, so a waiting report holds no connection.
 */
export function registerBuiltReportRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId/built-reports';
  const slots = reportSlots(deps.reportsAtOnce);
  const who = async (req: FastifyRequest) => ({ deps, slots, actor: await inCompany(req, async (_sql, actor) => actor) });

  app.get(`${base}/catalogue`, async (req) => describeCatalogue((await who(req)).actor));
  app.get(`${base}/choices`, async (req) => choices(await who(req), req.query as Record<string, unknown>));
  app.post(`${base}/run`, BODY, async (req) => runForPage(await who(req), req.body));
}
