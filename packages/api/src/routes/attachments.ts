import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError } from '../errors.js';
import type { Session } from '../services/auth.js';
import { fileSpace, freeFileSpace, setPersonDailyShare, listAttachments, MAX_FILE_BYTES, readAttachment, removeAttachment, searchAttachments, tooLarge, uploadAttachment, type UploadInput } from '../services/attachments.js';
import { dispositionName } from '../services/filetype.js';
import type { Actor } from '../services/permissions.js';
import { queryText } from '../services/validate.js';

/** Files one person may add in a minute in one company, every session of theirs together (and each session alone). */
export const ATTACHMENTS_PER_MINUTE = 30;
/** Files a whole company's members may add in a minute together: more than four people at their own limit. */
export const COMPANY_ATTACHMENTS_PER_MINUTE = 120;
/** Files one person may open or download in a minute in one company (pictures in a comment thread each count). */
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The company id as the database reads it (letter case doesn't matter there), so a re-spelled id can't start a fresh count. */
const companyKey = (req: FastifyRequest) => {
  const id = param(req, 'companyId');
  return UUID.test(id) ? id.toLowerCase() : 'not-an-id';
};
const tooMany = (message: string) => new ApiError(429, 'TOO_MANY_REQUESTS', message);
const query = (req: FastifyRequest) => (req.query ?? {}) as Record<string, unknown>;

/** Files on tasks, comments, projects, leads, deals and notes. Every route runs in the company, as the app role. */
export function registerAttachmentRoutes(app: FastifyInstance, deps: Deps, h: AttachmentRouteHelpers): void {
  const { inCompany } = h;
  const limiter = h.rateLimiter(deps.now);
  const base = '/v1/companies/:companyId/attachments';

  // Before the body is read (it can be 14 MB): fully signed in, within this session's and this
  // person's limits in this company, not declared too large, and a member of the company. Only then
  // does the upload count against the company's own limit, so nobody outside it can use that up.
  // (Security review of UI round 2, M2: the limit was per session, so signing in again reset it.)
  app.post(base, {
    bodyLimit: UPLOAD_BODY_LIMIT,
    onRequest: async (req) => {
      const session = h.fullSession(req);
      const company = companyKey(req);
      const message = 'That is a lot of files in one minute. Wait a minute and try again.';
      if (!limiter.allow(`attach:s:${session.id}`, ATTACHMENTS_PER_MINUTE)) throw tooMany(message);
      if (!limiter.allow(`attach:p:${session.userId}:${company}`, ATTACHMENTS_PER_MINUTE)) throw tooMany(message);
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > UPLOAD_BODY_LIMIT) throw tooLarge();
      await inCompany(req, async () => null);
      if (!limiter.allow(`attach:c:${company}`, COMPANY_ATTACHMENTS_PER_MINUTE)) {
        throw tooMany('Your company has added a lot of files in the last minute. Wait a minute and try again.');
      }
    },
  }, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => uploadAttachment(sql, deps, actor, (req.body ?? {}) as UploadInput))));

  app.get(base, async (req) => inCompany(req, (sql, actor) => listAttachments(sql, actor, { on: queryText(query(req).on), id: queryText(query(req).id) })));
  app.get(`${base}/search`, async (req) => inCompany(req, (sql, actor) => searchAttachments(sql, actor, queryText(query(req).q))));

  // The company's space for files: who uses it, and freeing what removed and long-waiting files hold. The owner alone.
  app.get(`${base}/space`, async (req) => inCompany(req, (sql, actor) => fileSpace(sql, deps, actor)));
  app.post(`${base}/space/free`, async (req) => inCompany(req, (sql, actor) => freeFileSpace(sql, deps, actor)));
  app.put(`${base}/space/daily-share`, async (req) => inCompany(req, (sql, actor) => setPersonDailyShare(sql, deps, actor, (req.body ?? {}) as { bytes?: unknown })));

  app.get(`${base}/:attachmentId/file`, {
    onRequest: async (req) => {
      const session = h.fullSession(req);
      const message = 'That is a lot of files opened in one minute. Wait a minute and try again.';
      if (!limiter.allow(`file:s:${session.id}`, FILE_READS_PER_MINUTE)) throw tooMany(message);
      if (!limiter.allow(`file:p:${session.userId}:${companyKey(req)}`, FILE_READS_PER_MINUTE)) throw tooMany(message);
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
