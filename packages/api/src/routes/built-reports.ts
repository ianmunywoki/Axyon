import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { behind, changeSaved, choices, describeCatalogue, exportReport, getSaved, listSaved, putAwaySaved, runForPage, saveReport, shareSaved } from '../services/built-reports.js';
import type { Actor } from '../services/permissions.js';
import { reportSlots } from '../services/report-slots.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** What one person may do in a minute, per company: run a report or look behind one; look for something to choose. */
export const BUILT_REPORTS_PER_MINUTE = { run: 30, choices: 60, export: 10 } as const;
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
  app.post(`${base}/behind`, BODY, async (req) => behind(await who(req), req.body));
  app.post(`${base}/export`, BODY, async (req, reply) => {
    const file = await exportReport(await who(req), req.body);
    // Its name is Axyon's own, never the report's. (nosniff is on every answer.)
    reply.header('content-type', 'text/csv; charset=utf-8').header('cache-control', 'no-store');
    reply.header('content-disposition', `attachment; filename="${file.filename}"`);
    return reply.send(file.csv);
  });

  // Saved ones: the choices, never the figures.
  const id = (req: FastifyRequest) => (req.params as { reportId: string }).reportId;
  app.get(base, async (req) => inCompany(req, (sql, actor) => listSaved(sql, actor)));
  app.post(base, BODY, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => saveReport(sql, deps, actor, req.body))));
  app.get(`${base}/:reportId`, async (req) => inCompany(req, (sql, actor) => getSaved(sql, actor, id(req))));
  app.put(`${base}/:reportId`, BODY, async (req) => inCompany(req, (sql, actor) => changeSaved(sql, actor, id(req), req.body)));
  app.post(`${base}/:reportId/share`, async (req) => inCompany(req, (sql, actor) => shareSaved(sql, actor, id(req), true)));
  app.post(`${base}/:reportId/unshare`, async (req) => inCompany(req, (sql, actor) => shareSaved(sql, actor, id(req), false)));
  app.post(`${base}/:reportId/put-away`, async (req) => inCompany(req, (sql, actor) => putAwaySaved(sql, actor, id(req))));
}
