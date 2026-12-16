import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError } from '../errors.js';
import type { Session } from '../services/auth.js';
import { listAttachments, MAX_FILE_BYTES, readAttachment, removeAttachment, searchAttachments, tooLarge, uploadAttachment, type UploadInput } from '../services/attachments.js';
import { dispositionName } from '../services/filetype.js';
import type { Actor } from '../services/permissions.js';
import { queryText } from '../services/validate.js';

/** Files one signed-in session may add in a minute. */
export const ATTACHMENTS_PER_MINUTE = 30;
/** Files one signed-in session may open or download in a minute (pictures in a comment thread each count). */
export const FILE_READS_PER_MINUTE = 300;
/** A 10 MB file as base64 (a third larger), its name and a little room for the JSON around it. */
export const UPLOAD_BODY_LIMIT = Math.ceil((MAX_FILE_BYTES * 4) / 3) + 16 * 1024;

/**
 * Every file is served as what its bytes were found to be, never sniffed, in a sandbox with nothing
 * allowed to load or run, and never framed. Only pictures and PDFs are ever shown in the browser
 * (inside Axyon's own viewer); everything else downloads.
 */
export const FILE_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export interface AttachmentRouteHelpers {
  inCompany<T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>): Promise<T>;
  fullSession(req: FastifyRequest): Session;
  rateLimiter(now: () => Date): { allow(key: string, limit: number): boolean };
}

const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name] ?? '';
const query = (req: FastifyRequest) => (req.query ?? {}) as Record<string, unknown>;

/** Files on tasks, comments, projects, leads, deals and notes. Every route runs in the company, as the app role. */
export function registerAttachmentRoutes(app: FastifyInstance, deps: Deps, h: AttachmentRouteHelpers): void {
  const { inCompany } = h;
  const limiter = h.rateLimiter(deps.now);
  const base = '/v1/companies/:companyId/attachments';

  // Before the body is read: fully signed in, within this session's limit, and not declared too large.
  app.post(base, {
    bodyLimit: UPLOAD_BODY_LIMIT,
    onRequest: async (req) => {
      const session = h.fullSession(req);
      if (!limiter.allow(`attach:${session.id}`, ATTACHMENTS_PER_MINUTE)) {
        throw new ApiError(429, 'TOO_MANY_REQUESTS', 'That is a lot of files in one minute. Wait a minute and try again.');
      }
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > UPLOAD_BODY_LIMIT) throw tooLarge();
    },
  }, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => uploadAttachment(sql, deps, actor, (req.body ?? {}) as UploadInput))));

  app.get(base, async (req) => inCompany(req, (sql, actor) => listAttachments(sql, actor, { on: queryText(query(req).on), id: queryText(query(req).id) })));
  app.get(`${base}/search`, async (req) => inCompany(req, (sql, actor) => searchAttachments(sql, actor, queryText(query(req).q))));

  app.get(`${base}/:attachmentId/file`, {
    onRequest: async (req) => {
      const session = h.fullSession(req);
      if (!limiter.allow(`file:${session.id}`, FILE_READS_PER_MINUTE)) {
        throw new ApiError(429, 'TOO_MANY_REQUESTS', 'That is a lot of files opened in one minute. Wait a minute and try again.');
      }
    },
  }, async (req, reply) => {
    const inline = queryText(query(req).inline) === '1';
    const file = await inCompany(req, (sql, actor) => readAttachment(sql, actor, param(req, 'attachmentId'), inline));
    return reply
      .header('content-type', file.mime)
      .header('content-disposition', `${file.inline ? 'inline' : 'attachment'}; ${dispositionName(file.name)}`)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', FILE_CSP)
      .header('cross-origin-resource-policy', 'same-origin')
      .header('cache-control', 'private, no-store')
      .send(file.bytes);
  });

  app.delete(`${base}/:attachmentId`, async (req) => inCompany(req, (sql, actor) => removeAttachment(sql, actor, param(req, 'attachmentId'))));
}
