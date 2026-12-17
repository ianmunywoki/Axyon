import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import {
  etimsCodes, getEtimsSettings, initialiseEtimsDevice, listEtimsSubmissions, refreshEtimsCodes, registerCatalogueItem, retryEtimsSubmission, searchItemClasses,
  sendEtimsNow, setCatalogueEtims, setEtimsKey, setEtimsNumber, setEtimsRate, testEtimsConnection, updateEtimsSettings, type EtimsSettingsInput, type Run,
} from '../services/etims.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * eTIMS through KRA's OSCU (services/etims.ts, migration 0026). Every route runs in the company's
 * row-level security through `inCompany`, and its service checks permission before anything else:
 * the settings are the company owner's alone, sending needs `invoices:create`, and what KRA returned
 * is seen by whoever sees the invoice. A route that calls KRA does so between two units of work,
 * never inside a transaction.
 */
export function registerEtimsRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const p = (req: FastifyRequest) => req.params as Record<string, string>;
  const run = (req: FastifyRequest): Run => (fn) => inCompany(req, fn);

  // Settings › eTIMS: the company's owner alone.
  app.get(`${base}/settings/etims`, async (req) => inCompany(req, (sql, actor) => getEtimsSettings(sql, actor)));
  app.put(`${base}/settings/etims`, async (req) => inCompany(req, (sql, actor) => updateEtimsSettings(sql, actor, body(req) as EtimsSettingsInput)));
  app.put(`${base}/settings/etims/key`, async (req) => inCompany(req, (sql, actor) => setEtimsKey(sql, deps, actor, body(req))));
  app.post(`${base}/settings/etims/initialise`, async (req) => initialiseEtimsDevice(run(req), deps, body(req)));
  app.post(`${base}/settings/etims/test`, async (req) => testEtimsConnection(run(req), deps, body(req)));

  // KRA's code lists, and the codes on each service.
  app.get(`${base}/etims/codes`, async (req) => inCompany(req, (sql, actor) => etimsCodes(sql, actor)));
  app.post(`${base}/etims/codes/refresh`, async (req) => refreshEtimsCodes(run(req), deps));
  app.get(`${base}/etims/item-classes`, async (req) => inCompany(req, (sql, actor) => searchItemClasses(sql, actor, (req.query as { q?: unknown }).q)));
  app.put(`${base}/catalogue/:itemId/etims`, async (req) => inCompany(req, (sql, actor) => setCatalogueEtims(sql, actor, p(req).itemId!, body(req))));
  app.post(`${base}/catalogue/:itemId/etims/register`, async (req) => registerCatalogueItem(run(req), deps, p(req).itemId!));

  // The queue: what has reached KRA and what hasn't; "Send now" and "Retry".
  app.get(`${base}/etims/submissions`, async (req) => inCompany(req, (sql, actor) => listEtimsSubmissions(sql, deps, actor, req.query as { status?: unknown })));
  app.post(`${base}/etims/send`, async (req) => sendEtimsNow(run(req), deps));
  app.post(`${base}/etims/submissions/:submissionId/retry`, async (req) => retryEtimsSubmission(run(req), deps, p(req).submissionId!));

  // Manual mode, and the rate for an invoice in another currency.
  app.put(`${base}/invoices/:invoiceId/etims-number`, async (req) => inCompany(req, (sql, actor) => setEtimsNumber(sql, deps, actor, 'invoice', p(req).invoiceId!, body(req))));
  app.put(`${base}/invoices/:invoiceId/etims-rate`, async (req) => inCompany(req, (sql, actor) => setEtimsRate(sql, deps, actor, p(req).invoiceId!, body(req))));
  app.put(`${base}/credit-notes/:noteId/etims-number`, async (req) => inCompany(req, (sql, actor) => setEtimsNumber(sql, deps, actor, 'credit_note', p(req).noteId!, body(req))));
}
