import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { getMailSettings, listMessages, moveMessage, sendTestMessage, updateMailSettings, type MailSettingsInput, type Run } from '../services/messages.js';
import { readNotice } from '../services/notices.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * Email out and notices (services/messages.ts and notices.ts, migration 0031). Settings › Email and
 * its log are the company owner's alone, checked before anything else is read. A notice is marked
 * read by the member it belongs to. A route that waits on a name server or a mail server does so
 * between two units of work, never inside a transaction.
 */
export function registerMessageRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const p = (req: FastifyRequest) => req.params as Record<string, string>;
  const run = (req: FastifyRequest): Run => (fn) => inCompany(req, fn);

  app.get(`${base}/settings/email`, async (req) => inCompany(req, (sql, actor) => getMailSettings(sql, actor)));
  app.put(`${base}/settings/email`, async (req) => updateMailSettings(run(req), deps, (req.body ?? {}) as MailSettingsInput));
  app.post(`${base}/settings/email/test`, async (req) => sendTestMessage(run(req), deps));
  app.get(`${base}/settings/email/messages`, async (req) => inCompany(req, (sql, actor) => listMessages(sql, actor)));
  app.post(`${base}/settings/email/messages/:messageId/send`, async (req) => inCompany(req, (sql, actor) => moveMessage(sql, actor, p(req).messageId!, 'queued')));
  app.post(`${base}/settings/email/messages/:messageId/cancel`, async (req) => inCompany(req, (sql, actor) => moveMessage(sql, actor, p(req).messageId!, 'cancelled')));

  app.post(`${base}/notices/:noticeId/read`, async (req) => inCompany(req, (sql) => readNotice(sql, p(req).noticeId!)));
}
