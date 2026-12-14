import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { CreateInvoiceInput } from '../services/invoicing.js';
import { clearStep, closeMonth, monthEnd, reopenMonth, setStep } from '../services/month-end.js';
import type { Actor } from '../services/permissions.js';
import { createSchedule, endSchedule, getDraft, getSchedule, issueDraft, listReadyDrafts, listSchedules, pauseSchedule, resumeSchedule, skipDraft, type ScheduleInput } from '../services/recurring.js';

/** app.ts's inCompany: signed in fully, a member, and the company's row-level security set. */
export type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** Recurring invoices (under Sales) and the month-end close (under Reports). Every route checks permission in its service. */
export function registerRecurringAndMonthEnd(app: FastifyInstance, deps: Deps, inCompany: InCompany) {
  const base = '/v1/companies/:companyId';
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const p = (req: FastifyRequest) => req.params as Record<string, string>;

  // ------------------------------------------------------- recurring invoices

  app.get(`${base}/recurring-invoices`, async (req) => inCompany(req, (sql, actor) => listSchedules(sql, deps, actor)));

  app.post(`${base}/recurring-invoices`, async (req, reply) => {
    const schedule = await inCompany(req, (sql, actor) => createSchedule(sql, deps, actor, body(req) as ScheduleInput));
    return reply.status(201).send(schedule);
  });

  app.get(`${base}/recurring-invoices/:scheduleId`, async (req) => inCompany(req, (sql, actor) => getSchedule(sql, deps, actor, p(req).scheduleId!)));

  app.post(`${base}/recurring-invoices/:scheduleId/pause`, async (req) => inCompany(req, (sql, actor) => pauseSchedule(sql, deps, actor, p(req).scheduleId!)));
  app.post(`${base}/recurring-invoices/:scheduleId/resume`, async (req) => inCompany(req, (sql, actor) => resumeSchedule(sql, deps, actor, p(req).scheduleId!)));
  app.post(`${base}/recurring-invoices/:scheduleId/end`, async (req) => inCompany(req, (sql, actor) => endSchedule(sql, deps, actor, p(req).scheduleId!)));

  app.get(`${base}/recurring-drafts`, async (req) => inCompany(req, (sql, actor) => listReadyDrafts(sql, actor)));

  app.get(`${base}/recurring-drafts/:draftId`, async (req) => inCompany(req, (sql, actor) => getDraft(sql, actor, p(req).draftId!)));

  // The body is the invoice as checked in the editor, the same as a new invoice.
  app.post(`${base}/recurring-drafts/:draftId/issue`, async (req, reply) => {
    const invoice = await inCompany(req, (sql, actor) => issueDraft(sql, deps, actor, p(req).draftId!, body(req) as unknown as CreateInvoiceInput));
    return reply.status(201).send(invoice);
  });

  app.post(`${base}/recurring-drafts/:draftId/skip`, async (req) => inCompany(req, (sql, actor) => skipDraft(sql, actor, p(req).draftId!)));

  // ---------------------------------------------------------- month-end close

  app.get(`${base}/month-end/:month`, async (req) => inCompany(req, (sql, actor) => monthEnd(sql, deps, actor, p(req).month)));

  app.put(`${base}/month-end/:month/steps/:step`, async (req) =>
    inCompany(req, (sql, actor) => setStep(sql, deps, actor, p(req).month, p(req).step, body(req))),
  );

  app.delete(`${base}/month-end/:month/steps/:step`, async (req) =>
    inCompany(req, (sql, actor) => clearStep(sql, deps, actor, p(req).month, p(req).step)),
  );

  app.post(`${base}/month-end/:month/close`, async (req) => inCompany(req, (sql, actor) => closeMonth(sql, deps, actor, p(req).month)));

  app.post(`${base}/month-end/:month/reopen`, async (req) =>
    inCompany(req, (sql, actor) => reopenMonth(sql, deps, actor, p(req).month, body(req))),
  );
}
