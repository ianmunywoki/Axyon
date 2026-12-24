import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { addContact, archiveContact, type ContactInput, listContacts, makePrimaryContact, updateContact } from '../services/contacts.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** The people at a client (services/contacts.ts, migration 0030). Each service checks its permission first. */
export function registerContactRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId/clients/:clientId/contacts';
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;
  const body = (req: FastifyRequest) => (req.body ?? {}) as ContactInput;

  app.get(base, async (req) => inCompany(req, (sql, actor) => listContacts(sql, actor, param(req, 'clientId'))));
  app.post(base, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => addContact(sql, deps, actor, param(req, 'clientId'), body(req)))));
  app.put(`${base}/:contactId`, async (req) => inCompany(req, (sql, actor) => updateContact(sql, actor, param(req, 'clientId'), param(req, 'contactId'), body(req))));
  app.post(`${base}/:contactId/primary`, async (req) => inCompany(req, (sql, actor) => makePrimaryContact(sql, actor, param(req, 'clientId'), param(req, 'contactId'))));
  app.post(`${base}/:contactId/archive`, async (req) => inCompany(req, (sql, actor) => archiveContact(sql, actor, param(req, 'clientId'), param(req, 'contactId'))));
}
