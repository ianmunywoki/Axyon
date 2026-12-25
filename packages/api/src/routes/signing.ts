import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { Actor } from '../services/permissions.js';
import { callOffSigning, getSigning, listSigning, planSigning, sendForSigning } from '../services/signing.js';
import { queryText } from '../services/validate.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;
const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name] ?? '';
const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
const BODY_LIMIT = 32 * 1024;

/** Documents out for signature (DOC-3, part 1). */
export function registerSigningRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId/signing';
  app.get(base, async (req) => inCompany(req, (sql, actor) => listSigning(sql, actor, queryText((req.query as Record<string, unknown>)?.state))));
  app.get(`${base}/:signingId`, async (req) => inCompany(req, (sql, actor) => getSigning(sql, actor, param(req, 'signingId'))));
  app.post(`${base}/:signingId/call-off`, { bodyLimit: BODY_LIMIT }, async (req) => inCompany(req, (sql, actor) => callOffSigning(sql, actor, param(req, 'signingId'), body(req))));
  // Not there at all while signing is off (signing-switch.ts).
  if (!deps.signing) return;
  app.post(`${base}/plan`, { bodyLimit: BODY_LIMIT }, async (req) => planSigning(deps, (fn) => inCompany(req, fn), body(req)));
  app.post(base, { bodyLimit: BODY_LIMIT }, async (req, reply) => reply.status(201).send(await sendForSigning(deps, (fn) => inCompany(req, fn), body(req))));
}
