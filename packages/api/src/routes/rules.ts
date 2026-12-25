import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { Actor } from '../services/permissions.js';
import { createRule, getRule, listRules, pauseRules, ruleChoices, ruleRuns, switchRuleOff, switchRuleOn, updateRule, type RuleInput } from '../services/rules.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * Rules (services/rules.ts, migration 0066). Permission first, in each service. Someone else's rule that a
 * person may not see is "not found". No route here starts a run, writes what happened, or deletes a rule.
 */
export function registerRuleRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId/rules';
  const id = (req: FastifyRequest) => (req.params as { ruleId: string }).ruleId;
  const body = (req: FastifyRequest) => (req.body ?? {}) as RuleInput;

  app.get(base, async (req) => inCompany(req, (sql, actor) => listRules(sql, deps, actor)));
  app.get(`${base}/choices`, async (req) => inCompany(req, (sql, actor) => ruleChoices(sql, actor)));
  app.post(base, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => createRule(sql, deps, actor, body(req)))));
  app.post(`${base}/pause`, async (req) => inCompany(req, (sql, actor) => pauseRules(sql, deps, actor, true)));
  app.post(`${base}/resume`, async (req) => inCompany(req, (sql, actor) => pauseRules(sql, deps, actor, false)));
  app.get(`${base}/:ruleId`, async (req) => inCompany(req, (sql, actor) => getRule(sql, deps, actor, id(req))));
  app.put(`${base}/:ruleId`, async (req) => inCompany(req, (sql, actor) => updateRule(sql, deps, actor, id(req), body(req))));
  app.get(`${base}/:ruleId/runs`, async (req) => inCompany(req, (sql, actor) => ruleRuns(sql, actor, id(req))));
  app.post(`${base}/:ruleId/on`, async (req) => inCompany(req, (sql, actor) => switchRuleOn(sql, deps, actor, id(req))));
  app.post(`${base}/:ruleId/off`, async (req) => inCompany(req, (sql, actor) => switchRuleOff(sql, deps, actor, id(req))));
}
