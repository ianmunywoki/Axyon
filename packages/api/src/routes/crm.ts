import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import {
  checkLeadDuplicates, completeActivity, convertLead, createActivity, createDeal, createDealQuote, createLead, createStage, crmPeople,
  dealQuoteDraft, getDeal, getLead, listDueActivities, listLeads, listStages, moveDeal, orderStages, pipeline, updateDeal, updateLead,
  updateStage,
} from '../services/crm.js';
import type { Actor } from '../services/permissions.js';
import { queryText } from '../services/validate.js';

export interface CrmRouteHelpers {
  inCompany<T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>): Promise<T>;
}

const body = (req: FastifyRequest): unknown => req.body ?? {};
const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name] ?? '';
const query = (req: FastifyRequest) => (req.query ?? {}) as Record<string, unknown>;
const created = <T>(reply: FastifyReply, v: T) => reply.status(201).send(v);

/** Leads, deals, stages and activities. Every route checks crm permissions and runs in the company, as the app role. */
export function registerCrmRoutes(app: FastifyInstance, deps: Deps, { inCompany }: CrmRouteHelpers): void {
  const base = '/v1/companies/:companyId/crm';

  app.get(`${base}/people`, async (req) => inCompany(req, (sql, actor) => crmPeople(sql, actor)));

  // ------------------------------------------------------------ stages
  app.get(`${base}/stages`, async (req) => inCompany(req, (sql, actor) => listStages(sql, deps, actor)));
  app.post(`${base}/stages`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createStage(sql, deps, actor, body(req)))));
  app.put(`${base}/stages/order`, async (req) => inCompany(req, (sql, actor) => orderStages(sql, deps, actor, body(req))));
  app.put(`${base}/stages/:stageId`, async (req) => inCompany(req, (sql, actor) => updateStage(sql, deps, actor, param(req, 'stageId'), body(req))));

  // ------------------------------------------------------------- leads
  app.get(`${base}/leads`, async (req) =>
    inCompany(req, (sql, actor) => listLeads(sql, actor, { status: queryText(query(req).status), q: queryText(query(req).q) })),
  );
  app.get(`${base}/leads/duplicates`, async (req) =>
    inCompany(req, (sql, actor) => checkLeadDuplicates(sql, actor, { email: queryText(query(req).email), phone: queryText(query(req).phone), except: queryText(query(req).except) })),
  );
  app.post(`${base}/leads`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createLead(sql, deps, actor, body(req)))));
  app.get(`${base}/leads/:leadId`, async (req) => inCompany(req, (sql, actor) => getLead(sql, deps, actor, param(req, 'leadId'))));
  app.put(`${base}/leads/:leadId`, async (req) => inCompany(req, (sql, actor) => updateLead(sql, actor, param(req, 'leadId'), body(req))));
  app.post(`${base}/leads/:leadId/convert`, async (req, reply) =>
    created(reply, await inCompany(req, (sql, actor) => convertLead(sql, deps, actor, param(req, 'leadId'), body(req)))),
  );

  // ------------------------------------------------------------- deals
  app.get(`${base}/pipeline`, async (req) => inCompany(req, (sql, actor) => pipeline(sql, deps, actor)));
  app.post(`${base}/deals`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createDeal(sql, deps, actor, body(req)))));
  app.get(`${base}/deals/:dealId`, async (req) => inCompany(req, (sql, actor) => getDeal(sql, deps, actor, param(req, 'dealId'))));
  app.put(`${base}/deals/:dealId`, async (req) => inCompany(req, (sql, actor) => updateDeal(sql, deps, actor, param(req, 'dealId'), body(req))));
  app.post(`${base}/deals/:dealId/move`, async (req) => inCompany(req, (sql, actor) => moveDeal(sql, deps, actor, param(req, 'dealId'), body(req))));
  app.get(`${base}/deals/:dealId/quote-draft`, async (req) => inCompany(req, (sql, actor) => dealQuoteDraft(sql, deps, actor, param(req, 'dealId'))));
  app.post(`${base}/deals/:dealId/quote`, async (req, reply) =>
    created(reply, await inCompany(req, (sql, actor) => createDealQuote(sql, deps, actor, param(req, 'dealId'), body(req)))),
  );

  // -------------------------------------------------------- activities
  app.get(`${base}/activities/due`, async (req) =>
    inCompany(req, (sql, actor) => listDueActivities(sql, deps, actor, { mine: query(req).mine === '1' })),
  );
  app.post(`${base}/activities`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createActivity(sql, deps, actor, body(req)))));
  app.put(`${base}/activities/:activityId`, async (req) =>
    inCompany(req, (sql, actor) => completeActivity(sql, actor, param(req, 'activityId'), body(req))),
  );
}
