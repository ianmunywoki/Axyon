import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import {
  addMessage, assignable, assignRequest, cancelReplyMail, createRequest, getRequest, listRequests, mergeRequest, moveRequest, removeMessage, seesRequests, updateRequest, type RequestInput,
} from '../services/desk.js';
import type { Actor } from '../services/permissions.js';
import { queryText } from '../services/validate.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * The help desk (services/desk.ts, migration 0044). Reading is open to every member, because the
 * policy on requests cuts it to what each may see; every service that changes something checks first.
 */
export function registerDeskRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId/desk';
  const one = `${base}/requests/:requestId`;
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;
  const id = (req: FastifyRequest) => param(req, 'requestId');
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;

  app.get(`${base}/mine`, async (req) => inCompany(req, (sql, actor) => seesRequests(sql, actor)));
  app.get(`${base}/people`, async (req) => inCompany(req, (sql, actor) => assignable(sql, actor)));
  app.get(`${base}/requests`, async (req) => inCompany(req, (sql, actor) => listRequests(sql, actor, { show: queryText((req.query as Record<string, unknown>).show) })));
  app.post(`${base}/requests`, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => createRequest(sql, deps, actor, body(req) as RequestInput))));
  app.get(one, async (req) => inCompany(req, (sql, actor) => getRequest(sql, actor, id(req))));
  app.put(one, async (req) => inCompany(req, (sql, actor) => updateRequest(sql, actor, id(req), body(req) as RequestInput)));
  app.post(`${one}/status`, async (req) => inCompany(req, (sql, actor) => moveRequest(sql, actor, id(req), body(req))));
  app.post(`${one}/assign`, async (req) => inCompany(req, (sql, actor) => assignRequest(sql, actor, id(req), body(req))));
  app.post(`${one}/merge`, async (req) => inCompany(req, (sql, actor) => mergeRequest(sql, actor, id(req), body(req))));
  app.post(`${one}/messages`, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => addMessage(sql, deps, actor, id(req), body(req)))));
  app.post(`${one}/messages/:messageId/cancel-email`, async (req) => inCompany(req, (sql, actor) => cancelReplyMail(sql, actor, id(req), param(req, 'messageId'))));
  app.post(`${one}/messages/:messageId/remove`, async (req) => inCompany(req, (sql, actor) => removeMessage(sql, actor, id(req), param(req, 'messageId'))));
}
