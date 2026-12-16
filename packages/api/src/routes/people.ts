import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError } from '../errors.js';
import {
  addPayRunItem, approvePayRun, cancelPayRun, createPayRun, getMyPayslip, getPayRun, getPayslip, listPayRuns, payrollReturn, recalculatePayRun,
  recordPayrollPayment, removePayRunItem,
} from '../services/payroll.js';
import {
  cancelMyLeave, createEmployee, decideLeave, getEmployee, hasOwnRecord, linkEmployeeAccount, listEmployees, listLeave, myRecord, peopleOptions,
  requestLeaveFor, requestMyLeave, setEmployeePay, updateEmployee,
} from '../services/people.js';
import type { Actor } from '../services/permissions.js';
import { queryText } from '../services/validate.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** Return files of everyone's pay one person may download in a minute, per company. */
export const RETURNS_PER_MINUTE = 10;

/**
 * People (employees, leave, self-service) and payroll. Every route runs inside the company's
 * row-level security through `inCompany`, and every service function checks the role first.
 * The `me` routes need no role: they only ever reach the signed-in person's own record.
 */
export function registerPeopleRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany, allow: (key: string, limit: number) => boolean): void {
  const base = '/v1/companies/:companyId';
  const body = <T>(req: FastifyRequest) => (req.body ?? {}) as T;
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;

  // ---------------------------------------------------------- employees
  app.get(`${base}/people/employees`, async (req) => inCompany(req, (sql, actor) => listEmployees(sql, actor)));
  app.get(`${base}/people/options`, async (req) => inCompany(req, (sql, actor) => peopleOptions(sql, actor)));
  app.post(`${base}/people/employees`, async (req, reply) =>
    reply.status(201).send(await inCompany(req, (sql, actor) => createEmployee(sql, deps, actor, body(req)))));
  app.get(`${base}/people/employees/:employeeId`, async (req) => inCompany(req, (sql, actor) => getEmployee(sql, deps, actor, param(req, 'employeeId'))));
  app.put(`${base}/people/employees/:employeeId`, async (req) => inCompany(req, (sql, actor) => updateEmployee(sql, deps, actor, param(req, 'employeeId'), body(req))));
  app.put(`${base}/people/employees/:employeeId/pay`, async (req) => inCompany(req, (sql, actor) => setEmployeePay(sql, deps, actor, param(req, 'employeeId'), body(req))));
  app.put(`${base}/people/employees/:employeeId/account`, async (req) => inCompany(req, (sql, actor) => linkEmployeeAccount(sql, deps, actor, param(req, 'employeeId'), body(req))));

  // -------------------------------------------------------------- leave
  app.get(`${base}/people/leave`, async (req) => {
    const q = req.query as { status?: unknown; from?: unknown; to?: unknown };
    return inCompany(req, (sql, actor) => listLeave(sql, actor, queryText(q.status), { from: queryText(q.from), to: queryText(q.to) }));
  });
  app.post(`${base}/people/leave`, async (req, reply) =>
    reply.status(201).send(await inCompany(req, (sql, actor) => requestLeaveFor(sql, deps, actor, body(req)))));
  app.post(`${base}/people/leave/:leaveId/decision`, async (req) => inCompany(req, (sql, actor) => decideLeave(sql, deps, actor, param(req, 'leaveId'), body(req))));

  // ------------------------------------------------------- self-service
  app.get(`${base}/people/me/linked`, async (req) => inCompany(req, async (sql, actor) => ({ linked: await hasOwnRecord(sql, actor) })));
  app.get(`${base}/people/me`, async (req) => inCompany(req, (sql, actor) => myRecord(sql, deps, actor)));
  app.post(`${base}/people/me/leave`, async (req, reply) =>
    reply.status(201).send(await inCompany(req, (sql, actor) => requestMyLeave(sql, deps, actor, body(req)))));
  app.post(`${base}/people/me/leave/:leaveId/cancel`, async (req) => inCompany(req, (sql, actor) => cancelMyLeave(sql, deps, actor, param(req, 'leaveId'))));
  app.get(`${base}/people/me/payslips/:lineId`, async (req) => inCompany(req, (sql, actor) => getMyPayslip(sql, actor, param(req, 'lineId'))));

  // ------------------------------------------------------------ payroll
  app.get(`${base}/payroll/runs`, async (req) => inCompany(req, (sql, actor) => listPayRuns(sql, deps, actor)));
  app.post(`${base}/payroll/runs`, async (req, reply) =>
    reply.status(201).send(await inCompany(req, (sql, actor) => createPayRun(sql, deps, actor, body(req)))));
  app.get(`${base}/payroll/runs/:runId`, async (req) => inCompany(req, (sql, actor) => getPayRun(sql, deps, actor, param(req, 'runId'))));
  app.post(`${base}/payroll/runs/:runId/recalculate`, async (req) => inCompany(req, (sql, actor) => recalculatePayRun(sql, deps, actor, param(req, 'runId'))));
  app.post(`${base}/payroll/runs/:runId/items`, async (req, reply) =>
    reply.status(201).send(await inCompany(req, (sql, actor) => addPayRunItem(sql, deps, actor, param(req, 'runId'), body(req)))));
  app.delete(`${base}/payroll/runs/:runId/items/:itemId`, async (req) => inCompany(req, (sql, actor) => removePayRunItem(sql, deps, actor, param(req, 'runId'), param(req, 'itemId'))));
  app.post(`${base}/payroll/runs/:runId/approve`, async (req) => inCompany(req, (sql, actor) => approvePayRun(sql, deps, actor, param(req, 'runId'), body(req))));
  app.post(`${base}/payroll/runs/:runId/cancel`, async (req) => inCompany(req, (sql, actor) => cancelPayRun(sql, deps, actor, param(req, 'runId'))));
  app.post(`${base}/payroll/runs/:runId/payments`, async (req, reply) =>
    reply.status(201).send(await inCompany(req, (sql, actor) => recordPayrollPayment(sql, deps, actor, param(req, 'runId'), body(req)))));
  app.get(`${base}/payroll/runs/:runId/payslips/:lineId`, async (req) => inCompany(req, (sql, actor) => getPayslip(sql, actor, param(req, 'runId'), param(req, 'lineId'))));

  // A file of everyone's pay and ID numbers: a few a minute for each person, and each one is written to the audit log.
  // Counted once sign-in and membership are checked (inside inCompany), per person and company, so a
  // caller who is not signed in can't add limiter keys.
  app.get(`${base}/payroll/runs/:runId/returns/:kind`, async (req) => inCompany(req, (sql, actor) => {
    if (!allow(`pr:${actor.userId}:${actor.companyId}`, RETURNS_PER_MINUTE)) throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many tries. Wait a minute and try again.');
    return payrollReturn(sql, actor, param(req, 'runId'), param(req, 'kind'));
  }));
}
