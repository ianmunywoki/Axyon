import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError } from '../errors.js';
import type { Session } from '../services/auth.js';
import { claimAccounts, createClaim, decideClaim, getClaim, listClaims, payClaim } from '../services/claims.js';
import type { Actor } from '../services/permissions.js';
import {
  countCash, createBox, createVoucher, custodians, decideCount, decideVoucher, getBox, getReceipt, listBoxes, setPolicy, topUp, updateBox,
  uploadReceipt, voidVoucher,
} from '../services/pettycash.js';
import { queryText } from '../services/validate.js';

/** Receipt photos one person may upload in a minute in one company, every session of theirs together. */
export const RECEIPTS_PER_MINUTE = 20;

export interface RouteHelpers {
  inCompany<T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>): Promise<T>;
  fullSession(req: FastifyRequest): Session;
  rateLimiter(now: () => Date): { allow(key: string, limit: number): boolean };
}

type Body = Record<string, unknown>;
const body = (req: FastifyRequest): Body => (req.body && typeof req.body === 'object' ? (req.body as Body) : {});
const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name] ?? '';
const created = <T>(reply: FastifyReply, v: T) => reply.status(201).send(v);

/** Petty cash (under Spend) and staff expense claims. Every route runs in the company, as the app role. */
export function registerPettyCashRoutes(app: FastifyInstance, deps: Deps, h: RouteHelpers): void {
  const { inCompany } = h;
  const limiter = h.rateLimiter(deps.now);
  const base = '/v1/companies/:companyId';

  // ------------------------------------------------------------ petty cash

  app.get(`${base}/petty-cash`, async (req) => inCompany(req, (sql, actor) => listBoxes(sql, actor)));
  app.get(`${base}/petty-cash/custodians`, async (req) => inCompany(req, (sql, actor) => custodians(sql, actor)));
  app.put(`${base}/petty-cash/policy`, async (req) => inCompany(req, (sql, actor) => setPolicy(sql, actor, body(req))));

  app.post(`${base}/petty-cash/boxes`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createBox(sql, deps, actor, body(req)))));
  app.get(`${base}/petty-cash/boxes/:boxId`, async (req) => inCompany(req, (sql, actor) => getBox(sql, actor, param(req, 'boxId'))));
  app.put(`${base}/petty-cash/boxes/:boxId`, async (req) => inCompany(req, (sql, actor) => updateBox(sql, actor, param(req, 'boxId'), body(req))));

  app.post(`${base}/petty-cash/boxes/:boxId/vouchers`, async (req, reply) =>
    created(reply, await inCompany(req, (sql, actor) => createVoucher(sql, deps, actor, param(req, 'boxId'), body(req)))));
  app.post(`${base}/petty-cash/boxes/:boxId/top-ups`, async (req, reply) =>
    created(reply, await inCompany(req, (sql, actor) => topUp(sql, deps, actor, param(req, 'boxId'), body(req)))));
  app.post(`${base}/petty-cash/boxes/:boxId/counts`, async (req, reply) =>
    created(reply, await inCompany(req, (sql, actor) => countCash(sql, deps, actor, param(req, 'boxId'), body(req)))));

  app.post(`${base}/petty-cash/vouchers/:voucherId/decision`, async (req) =>
    inCompany(req, (sql, actor) => decideVoucher(sql, deps, actor, param(req, 'voucherId'), body(req))));
  app.post(`${base}/petty-cash/vouchers/:voucherId/void`, async (req) =>
    inCompany(req, (sql, actor) => voidVoucher(sql, deps, actor, param(req, 'voucherId'), body(req))));
  app.post(`${base}/petty-cash/counts/:countId/decision`, async (req) =>
    inCompany(req, (sql, actor) => decideCount(sql, deps, actor, param(req, 'countId'), body(req))));

  // -------------------------------------------------------------- receipts

  // A receipt photo, re-drawn as a JPEG of at most 2 MB by the browser. Refused before the body is
  // read unless fully signed in, and limited per session.
  app.post(`${base}/receipt-photos`, {
    bodyLimit: 3 * 1024 * 1024,
    onRequest: async (req) => {
      const session = h.fullSession(req);
      // Per session and per person in this company, as attachments count (review of UI round 2, M2).
      const company = /^[0-9a-f-]{36}$/i.test(param(req, 'companyId')) ? param(req, 'companyId').toLowerCase() : 'not-an-id';
      if (!limiter.allow(`receipt:${session.id}`, RECEIPTS_PER_MINUTE) || !limiter.allow(`receipt:p:${session.userId}:${company}`, RECEIPTS_PER_MINUTE)) {
        throw new ApiError(429, 'TOO_MANY_REQUESTS', 'That is a lot of photos at once. Wait a minute and try again.');
      }
    },
  }, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => uploadReceipt(sql, deps, actor, body(req)))));

  app.get(`${base}/receipt-photos/:receiptId`, async (req, reply) => {
    const img = await inCompany(req, (sql, actor) => getReceipt(sql, actor, param(req, 'receiptId')));
    // Only ever an image: the bytes were checked to be a JPEG on upload, and nosniff is set for every answer.
    return reply.header('content-type', 'image/jpeg').header('content-disposition', 'inline').header('cache-control', 'private, no-store').send(img);
  });

  // ---------------------------------------------------------------- claims

  app.get(`${base}/claims`, async (req) => inCompany(req, (sql, actor) => listClaims(sql, actor, queryText((req.query as Body).scope))));
  app.get(`${base}/claims/accounts`, async (req) => inCompany(req, (sql) => claimAccounts(sql)));
  app.post(`${base}/claims`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createClaim(sql, deps, actor, body(req)))));
  app.get(`${base}/claims/:claimId`, async (req) => inCompany(req, (sql, actor) => getClaim(sql, actor, param(req, 'claimId'))));
  app.post(`${base}/claims/:claimId/decision`, async (req) => inCompany(req, (sql, actor) => decideClaim(sql, deps, actor, param(req, 'claimId'), body(req))));
  app.post(`${base}/claims/:claimId/payment`, async (req, reply) =>
    created(reply, await inCompany(req, (sql, actor) => payClaim(sql, deps, actor, param(req, 'claimId'), body(req)))));
}
