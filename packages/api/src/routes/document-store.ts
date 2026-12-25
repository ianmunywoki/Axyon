import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { archiveFolder, createFolder, eraseMistake, fileDetails, holdFile, keepFile, listFiles, moveFile, removeFileName, renameFolder, retentionRules, setRetentionRule, takeBackFile } from '../services/document-store.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;
const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name] ?? '';
const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

/** Documents (DOC-1): all files in one list, folders, versions, keeping and holds. Adding, reading and removing files: routes/attachments.ts. */
export function registerDocumentRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  app.get(`${base}/files`, async (req) => inCompany(req, (sql, actor) => listFiles(sql, actor)));

  app.post(`${base}/file-folders`, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => createFolder(sql, deps, actor, body(req)))));
  app.put(`${base}/file-folders/:folderId`, async (req) => inCompany(req, (sql, actor) => renameFolder(sql, actor, param(req, 'folderId'), body(req))));
  app.post(`${base}/file-folders/:folderId/archive`, async (req) => inCompany(req, (sql, actor) => archiveFolder(sql, actor, param(req, 'folderId'))));

  // The file is found first, through its record's own rules, so someone who can't see it gets 404.
  app.get(`${base}/attachments/:attachmentId`, async (req) => inCompany(req, (sql, actor) => fileDetails(sql, actor, param(req, 'attachmentId'))));
  app.put(`${base}/attachments/:attachmentId/folder`, async (req) => inCompany(req, (sql, actor) => moveFile(sql, actor, param(req, 'attachmentId'), body(req))));
  // A file added by mistake: whoever added it, for 24 hours; then the company's owner alone (AP-026).
  app.post(`${base}/attachments/:attachmentId/take-back`, async (req) => inCompany(req, (sql, actor) => takeBackFile(sql, actor, param(req, 'attachmentId'))));
  app.post(`${base}/attachments/:attachmentId/mistake`, async (req) => inCompany(req, (sql, actor) => eraseMistake(sql, actor, param(req, 'attachmentId'), body(req))));
  app.post(`${base}/attachments/:attachmentId/remove-name`, async (req) => inCompany(req, (sql, actor) => removeFileName(sql, actor, param(req, 'attachmentId'), body(req))));
  // documents:admin, before the file is looked for.
  app.put(`${base}/attachments/:attachmentId/keeping`, async (req) => inCompany(req, (sql, actor) => keepFile(sql, deps, actor, param(req, 'attachmentId'), body(req))));
  app.put(`${base}/attachments/:attachmentId/hold`, async (req) => inCompany(req, (sql, actor) => holdFile(sql, actor, param(req, 'attachmentId'), body(req))));

  app.get(`${base}/retention-rules`, async (req) => inCompany(req, (sql, actor) => retentionRules(sql, actor)));
  app.put(`${base}/retention-rules/:kind`, async (req) => inCompany(req, (sql, actor) => setRetentionRule(sql, actor, param(req, 'kind'), body(req))));
}
