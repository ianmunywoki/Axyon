import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { tooMany } from '../errors.js';
import type { Actor } from '../services/permissions.js';
import { callOffSigning, getSigning, listSigning, planSigning, readRecord, sendForSigning } from '../services/signing.js';
import { askForCode, declineDocument, giveCode, openSigning, passCookie, signDocument, signingFile, signingPage, type Visitor } from '../services/signing-public.js';
import { FILE_CSP } from './attachments.js';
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
  // What is on record once everyone has signed: for whoever sees the file; the evidence, for documents:admin.
  app.get(`${base}/:signingId/record`, async (req) => inCompany(req, (sql, actor) => readRecord(sql, actor, param(req, 'signingId'), 'certificate')));
  app.get(`${base}/:signingId/evidence`, async (req) => inCompany(req, (sql, actor) => readRecord(sql, actor, param(req, 'signingId'), 'evidence')));
  // Not there at all while signing is off (signing-switch.ts).
  if (!deps.signing) return;
  app.post(`${base}/plan`, { bodyLimit: BODY_LIMIT }, async (req) => planSigning(deps, (fn) => inCompany(req, fn), body(req)));
  app.post(base, { bodyLimit: BODY_LIMIT }, async (req, reply) => reply.status(201).send(await sendForSigning(deps, (fn) => inCompany(req, fn), body(req))));
}

/** The page behind a signing link: no sign-in. Counted by link and by address in app.ts, as every public route is. */
export function registerSigningPages(app: FastifyInstance, deps: Deps, publicHeaders: (reply: FastifyReply) => FastifyReply, allowFile: (link: string) => boolean): void {
  if (!deps.signing) return;
  const base = '/v1/public/signing/:token';
  const run = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_public', {}, fn);
  const token = (req: FastifyRequest) => param(req, 'token');
  const visitor = (req: FastifyRequest): Visitor => ({ userId: req.session?.mfaPassed ? req.session.userId : null, ip: req.ip, userAgent: req.headers['user-agent'] });
  const pass = (req: FastifyRequest) => req.cookies[passCookie(token(req))];
  const quiet = (reply: FastifyReply) => publicHeaders(reply).header('cache-control', 'no-store');
  // Only these pages are ever sent it, and no script can read it.
  const cookie = { path: '/v1/public/signing', httpOnly: true, sameSite: 'strict' as const, secure: deps.session.secureCookie };

  app.get(base, async (req, reply) => quiet(reply).send(await run((sql) => openSigning(sql, deps, token(req), visitor(req)))));
  app.post(`${base}/code`, { bodyLimit: BODY_LIMIT }, async (req, reply) => quiet(reply).send(await askForCode(run, deps, token(req), body(req), visitor(req))));
  app.post(`${base}/code/check`, { bodyLimit: BODY_LIMIT }, async (req, reply) => {
    const right = await run((sql) => giveCode(sql, deps, token(req), body(req), visitor(req)));
    return quiet(reply).setCookie(passCookie(token(req)), right, { ...cookie, maxAge: 3600 }).send({ ok: true });
  });
  app.get(`${base}/document`, async (req, reply) => quiet(reply).send(await run((sql) => signingPage(sql, token(req), pass(req)))));
  app.get(`${base}/file`, async (req, reply) => {
    // Up to 9 MB each time.
    if (!allowFile(token(req))) throw tooMany('That is a lot of times to open one document. Wait a minute and try again.');
    const bytes = await run((sql) => signingFile(sql, token(req), pass(req), visitor(req)));
    return quiet(reply).header('content-type', 'application/pdf').header('content-disposition', 'inline; filename="document.pdf"').header('x-content-type-options', 'nosniff')
      .header('content-security-policy', FILE_CSP).header('cross-origin-resource-policy', 'same-origin').send(bytes);
  });
  const over = (reply: FastifyReply, req: FastifyRequest) => quiet(reply).clearCookie(passCookie(token(req)), cookie);
  app.post(`${base}/sign`, { bodyLimit: 64 * 1024 }, async (req, reply) => {
    const done = await run((sql) => signDocument(sql, deps, token(req), pass(req), body(req), visitor(req)));
    return over(reply, req).send(done);
  });
  app.post(`${base}/decline`, { bodyLimit: BODY_LIMIT }, async (req, reply) => {
    const done = await run((sql) => declineDocument(sql, deps, token(req), pass(req), body(req), visitor(req)));
    return over(reply, req).send(done);
  });
}
