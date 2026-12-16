import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { Actor } from '../services/permissions.js';
import {
  addComment, billTime, createProject, createTask, createTime, deleteTime, deleteTimeBill, getProject, getTask, getTimeBill, invoiceTimeBill,
  listProjects, listTasks, myTasks, projectOptions, timeByPerson, timesheet, updateProject, updateTask, updateTime,
  type ProjectInput, type TaskInput, type TimeInput,
} from '../services/projects.js';
import { queryText } from '../services/validate.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** Projects, tasks, time, and billing time. Every route runs inside the company, under row-level security. */
export function registerProjectRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;
  const body = <T>(req: FastifyRequest) => (req.body ?? {}) as T;

  app.get(`${base}/projects`, async (req) => inCompany(req, (sql, actor) => listProjects(sql, deps, actor)));
  app.get(`${base}/projects/options`, async (req) => inCompany(req, (sql, actor) => projectOptions(sql, actor)));
  app.post(`${base}/projects`, async (req, reply) => {
    const project = await inCompany(req, (sql, actor) => createProject(sql, deps, actor, body<ProjectInput>(req)));
    return reply.status(201).send(project);
  });
  app.get(`${base}/projects/:projectId`, async (req) => inCompany(req, (sql, actor) => getProject(sql, deps, actor, param(req, 'projectId'))));
  app.put(`${base}/projects/:projectId`, async (req) => inCompany(req, (sql, actor) => updateProject(sql, actor, param(req, 'projectId'), body<ProjectInput>(req))));
  app.post(`${base}/projects/:projectId/time-bills`, async (req, reply) => {
    const bill = await inCompany(req, (sql, actor) => billTime(sql, deps, actor, param(req, 'projectId'), body(req)));
    return reply.status(201).send(bill);
  });

  app.get(`${base}/tasks`, async (req) => {
    const q = req.query as Record<string, unknown>;
    return inCompany(req, (sql, actor) => listTasks(sql, actor, { mine: queryText(q.mine) === 'true', open: queryText(q.open) === 'true' }));
  });
  app.get(`${base}/tasks/mine`, async (req) => inCompany(req, (sql, actor) => myTasks(sql, deps, actor)));
  app.post(`${base}/tasks`, async (req, reply) => {
    const task = await inCompany(req, (sql, actor) => createTask(sql, deps, actor, body<TaskInput>(req)));
    return reply.status(201).send(task);
  });
  app.get(`${base}/tasks/:taskId`, async (req) => inCompany(req, (sql, actor) => getTask(sql, actor, param(req, 'taskId'))));
  app.put(`${base}/tasks/:taskId`, async (req) => inCompany(req, (sql, actor) => updateTask(sql, actor, param(req, 'taskId'), body<TaskInput>(req))));
  app.post(`${base}/tasks/:taskId/comments`, async (req, reply) => {
    const task = await inCompany(req, (sql, actor) => addComment(sql, deps, actor, param(req, 'taskId'), body(req)));
    return reply.status(201).send(task);
  });

  app.get(`${base}/timesheet`, async (req) => {
    const q = req.query as Record<string, unknown>;
    return inCompany(req, (sql, actor) => timesheet(sql, deps, actor, { week: queryText(q.week), userId: queryText(q.userId) }));
  });
  app.get(`${base}/time/by-person`, async (req) => {
    const q = req.query as Record<string, unknown>;
    return inCompany(req, (sql, actor) => timeByPerson(sql, actor, { from: queryText(q.from), to: queryText(q.to) }));
  });
  app.post(`${base}/time`, async (req, reply) => {
    const entry = await inCompany(req, (sql, actor) => createTime(sql, deps, actor, body<TimeInput>(req)));
    return reply.status(201).send(entry);
  });
  app.put(`${base}/time/:entryId`, async (req) => inCompany(req, (sql, actor) => updateTime(sql, deps, actor, param(req, 'entryId'), body<TimeInput>(req))));
  app.delete(`${base}/time/:entryId`, async (req) => inCompany(req, (sql, actor) => deleteTime(sql, actor, param(req, 'entryId'))));

  app.get(`${base}/time-bills/:billId`, async (req) => inCompany(req, (sql, actor) => getTimeBill(sql, actor, param(req, 'billId'))));
  app.delete(`${base}/time-bills/:billId`, async (req) => inCompany(req, (sql, actor) => deleteTimeBill(sql, actor, param(req, 'billId'))));
  app.post(`${base}/time-bills/:billId/invoice`, async (req, reply) => {
    const invoice = await inCompany(req, (sql, actor) => invoiceTimeBill(sql, deps, actor, param(req, 'billId'), body(req)));
    return reply.status(201).send(invoice);
  });
}
