import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Sql } from './db.js';
import type { Deps } from './deps.js';
import { ApiError, unauthorised } from './errors.js';
import { listSessions, login, logout, myCompanies, resolveSession, signOutOthers, startTotpEnrollment, verifyMfa, type RequestMeta, type Session } from './services/auth.js';
import { homeSummary } from './services/home.js';
import { getDetails, getLogo, getLook, removeLogo, setLogo, updateDetails, updateLook } from './services/settings.js';
import { createInvoice, getInvoice, listInvoices, recordReceipt, trialBalanceReport } from './services/invoicing.js';
import { signUp } from './services/onboarding.js';
import { loadActor, type Actor } from './services/permissions.js';

export const SESSION_COOKIE = 'axyon_session';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

declare module 'fastify' {
  interface FastifyRequest {
    session: Session | null;
  }
}

function tokenFrom(req: FastifyRequest): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7).trim();
  return req.cookies[SESSION_COOKIE];
}

const meta = (req: FastifyRequest): RequestMeta => ({ ip: req.ip, userAgent: req.headers['user-agent'] });

/** A fully signed-in person: password and second step both done. */
function fullSession(req: FastifyRequest): Session {
  if (!req.session) throw unauthorised();
  if (!req.session.mfaPassed) throw unauthorised('MFA_REQUIRED', 'Finish two-step sign-in first');
  return req.session;
}

export function buildApp(deps: Deps, options: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger
      ? { redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'] }
      : false,
    bodyLimit: 256 * 1024,
    trustProxy: true,
  });

  app.register(cookie);
  app.decorateRequest('session', null);

  const setSessionCookie = (reply: FastifyReply, token: string) =>
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: deps.session.secureCookie,
      sameSite: 'strict',
      path: '/',
      maxAge: Math.floor(deps.session.maxAgeMs / 1000),
    });

  app.addHook('onRequest', async (req) => {
    req.session = await resolveSession(deps, tokenFrom(req));
  });

  // Cookies are SameSite=Strict. As a second guard, state-changing requests must be JSON, which a
  // cross-site HTML form cannot send without a CORS preflight.
  app.addHook('preValidation', async (req) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.body !== undefined) {
      const type = req.headers['content-type'] ?? '';
      if (!type.startsWith('application/json')) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON');
    }
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    reply.header('strict-transport-security', 'max-age=63072000; includeSubDomains');
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: { code: 'BAD_REQUEST', message: 'The request could not be read' } });
    }
    req.log.error(err);
    // Never leak internals (SQL, stack traces) to the caller.
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong on our side. It has been logged.' } });
  });

  /** Run a unit of work inside one company, as the app role, after checking membership. */
  async function inCompany<T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>): Promise<T> {
    const session = fullSession(req);
    const { companyId } = req.params as { companyId: string };
    if (!UUID.test(companyId)) throw new ApiError(404, 'NOT_FOUND', 'Company was not found');
    return deps.db.run('axyon_app', { companyId, userId: session.userId }, async (sql) => fn(sql, await loadActor(sql, companyId, session.userId)));
  }

  // ------------------------------------------------------------------ public

  app.get('/health', async () => ({ ok: true }));

  app.post('/v1/signup', async (req, reply) => {
    const result = await signUp(deps, req.body as Parameters<typeof signUp>[1]);
    return reply.status(201).send(result);
  });

  app.post('/v1/auth/login', async (req, reply) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
    const { token, mfaEnrolled } = await login(deps, email ?? '', password ?? '', meta(req));
    setSessionCookie(reply, token);
    // The token travels only in the HttpOnly cookie, never in the body where page scripts could read it.
    return { next: mfaEnrolled ? 'mfa' : 'mfa_setup' };
  });

  // -------------------------------------------------------- partly signed in

  app.post('/v1/auth/mfa/setup', async (req) => {
    if (!req.session) throw unauthorised();
    return startTotpEnrollment(deps, req.session);
  });

  app.post('/v1/auth/mfa/verify', async (req, reply) => {
    if (!req.session) throw unauthorised();
    const { code } = (req.body ?? {}) as { code?: string };
    const token = await verifyMfa(deps, req.session, code ?? '', meta(req));
    setSessionCookie(reply, token);
    return { next: 'done' };
  });

  app.post('/v1/auth/logout', async (req, reply) => {
    if (req.session) await logout(deps, req.session);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  // ------------------------------------------------------- fully signed in

  app.get('/v1/me', async (req) => {
    const s = fullSession(req);
    return { id: s.userId, email: s.email, name: s.displayName, companies: await myCompanies(deps, s.userId) };
  });

  app.get('/v1/me/sessions', async (req) => listSessions(deps, fullSession(req)));

  app.post('/v1/me/sessions/sign-out-others', async (req) => ({ signedOut: await signOutOthers(deps, fullSession(req)) }));

  app.get('/v1/companies/:companyId/access', async (req) =>
    inCompany(req, async (_sql, actor) => ({ permissions: actor.granted })),
  );

  app.get('/v1/companies/:companyId/home', async (req) => inCompany(req, (sql, actor) => homeSummary(sql, deps, actor)));

  app.get('/v1/companies/:companyId/settings/look', async (req) => inCompany(req, (sql) => getLook(sql)));

  app.put('/v1/companies/:companyId/settings/look', async (req) =>
    inCompany(req, (sql, actor) => updateLook(sql, actor, (req.body ?? {}) as Parameters<typeof updateLook>[2])),
  );

  app.put('/v1/companies/:companyId/settings/logo', { bodyLimit: 1024 * 1024 }, async (req) =>
    inCompany(req, (sql, actor) => setLogo(sql, actor, (req.body as { dataUrl?: string } | undefined)?.dataUrl)),
  );

  app.delete('/v1/companies/:companyId/settings/logo', async (req) => inCompany(req, (sql, actor) => removeLogo(sql, actor)));

  app.get('/v1/companies/:companyId/logo', async (req, reply) => {
    const logo = await inCompany(req, (sql) => getLogo(sql));
    if (!logo) throw new ApiError(404, 'NOT_FOUND', 'This company has no logo yet');
    // Served as an image only: the type comes from the file's own bytes, checked on upload.
    return reply.header('content-type', logo.type).header('content-disposition', 'inline').send(logo.data);
  });

  app.get('/v1/companies/:companyId/settings/company', async (req) => inCompany(req, (sql) => getDetails(sql)));

  app.put('/v1/companies/:companyId/settings/company', async (req) =>
    inCompany(req, (sql, actor) => updateDetails(sql, actor, (req.body ?? {}) as Parameters<typeof updateDetails>[2])),
  );

  app.get('/v1/companies/:companyId/invoices', async (req) => {
    const q = req.query as { status?: string; limit?: string };
    return inCompany(req, (sql, actor) => listInvoices(sql, actor, { ...(q.status ? { status: q.status } : {}), ...(q.limit ? { limit: Number(q.limit) } : {}) }));
  });

  app.post('/v1/companies/:companyId/invoices', async (req, reply) => {
    const invoice = await inCompany(req, (sql, actor) => createInvoice(sql, deps, actor, req.body as Parameters<typeof createInvoice>[3]));
    return reply.status(201).send(invoice);
  });

  app.get('/v1/companies/:companyId/invoices/:invoiceId', async (req) => {
    const { invoiceId } = req.params as { invoiceId: string };
    return inCompany(req, (sql, actor) => getInvoice(sql, actor, invoiceId));
  });

  app.post('/v1/companies/:companyId/invoices/:invoiceId/receipts', async (req, reply) => {
    const { invoiceId } = req.params as { invoiceId: string };
    const result = await inCompany(req, (sql, actor) => recordReceipt(sql, deps, actor, invoiceId, req.body as Parameters<typeof recordReceipt>[4]));
    return reply.status(201).send(result);
  });

  app.get('/v1/companies/:companyId/reports/trial-balance', async (req) => {
    const { asOf } = req.query as { asOf?: string };
    return inCompany(req, (sql, actor) => trialBalanceReport(sql, actor, asOf ?? deps.now().toISOString().slice(0, 10)));
  });

  // Agents and other non-browser clients use the same rules; nothing here bypasses permissions.
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } }));

  return app;
}
