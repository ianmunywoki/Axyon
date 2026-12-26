import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { listMade, makeDocument, previewDocument } from '../services/doc-merge.js';
import { archiveTemplate, createTemplate, fieldCatalogue, getTemplate, listTemplates, reviewTemplate, saveTemplate } from '../services/doc-templates.js';
import type { Actor } from '../services/permissions.js';
import { queryText } from '../services/validate.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;
const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name] ?? '';
const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

/** A template's text is at most 100,000 letters, some of three bytes; a document's answers less. */
const BODY_LIMIT = 512 * 1024;

/** Templates, and documents made from them (DOC-2). The file a document becomes is served by routes/attachments.ts. */
export function registerTemplateRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  app.get(`${base}/doc-templates`, async (req) => inCompany(req, (sql, actor) => listTemplates(sql, actor)));
  app.get(`${base}/doc-templates/fields`, async (req) => inCompany(req, async (_, actor) => fieldCatalogue(actor)));
  app.post(`${base}/doc-templates`, { bodyLimit: BODY_LIMIT }, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => createTemplate(sql, deps, actor, body(req)))));
  app.get(`${base}/doc-templates/:templateId`, async (req) => inCompany(req, (sql, actor) => getTemplate(sql, actor, param(req, 'templateId'), queryText((req.query as Record<string, unknown>)?.version))));
  app.put(`${base}/doc-templates/:templateId`, { bodyLimit: BODY_LIMIT }, async (req) => inCompany(req, (sql, actor) => saveTemplate(sql, deps, actor, param(req, 'templateId'), body(req))));
  app.post(`${base}/doc-templates/:templateId/archive`, async (req) => inCompany(req, (sql, actor) => archiveTemplate(sql, actor, param(req, 'templateId'), true)));
  app.post(`${base}/doc-templates/:templateId/restore`, async (req) => inCompany(req, (sql, actor) => archiveTemplate(sql, actor, param(req, 'templateId'), false)));
  // The company's owner alone.
  app.post(`${base}/doc-templates/:templateId/review`, async (req) => inCompany(req, (sql, actor) => reviewTemplate(sql, deps, actor, param(req, 'templateId'), body(req))));

  // Drawing a PDF is costly, so each person has so many a minute (DOCUMENTS_PER_MINUTE, app.ts).
  app.get(`${base}/made-documents`, async (req) => inCompany(req, (sql, actor) => listMade(sql, actor)));
  app.post(`${base}/made-documents/preview`, { bodyLimit: BODY_LIMIT }, async (req) => previewDocument(deps, (fn) => inCompany(req, fn), body(req)));
  app.post(`${base}/made-documents`, { bodyLimit: BODY_LIMIT }, async (req, reply) => reply.status(201).send(await makeDocument(deps, (fn) => inCompany(req, fn), body(req))));
}
