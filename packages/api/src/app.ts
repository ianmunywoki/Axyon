import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { pgCode, type Sql } from './db.js';
import type { Deps } from './deps.js';
import { ApiError, unauthorised } from './errors.js';
import { listSessions, login, logout, myCompanies, resolveSession, signOutOthers, startTotpEnrollment, verifyMfa, type RequestMeta, type Session } from './services/auth.js';
import { homeSummary } from './services/home.js';
import { getDetails, getLogo, getLook, removeLogo, setLogo, updateDetails, updateLook } from './services/settings.js';
import { getBrandControl, getLetterhead, letterheadImage, listMembers, removeLetterhead, saveLetterhead, setBrandManager } from './services/brand.js';
import { createCatalogueItem, createClient, getClient, listCatalogue, listClients, updateCatalogueItem, updateClient } from './services/clients.js';
import { createInvoice, getInvoice, listInvoices, nextInvoiceNumber, recordReceipt } from './services/invoicing.js';
import { accountTransactions, agedReceivables, decideJournal, listJournalRequests, lockPeriod, postJournal, profitAndLossReport, reviewAccount, trialBalance, unlockPeriod } from './services/reports.js';
import { queryText } from './services/validate.js';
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

export function buildApp(deps: Deps, options: { logger?: boolean; trustProxy?: boolean | number | string } = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger
      ? { redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'] }
      : false,
    bodyLimit: 256 * 1024,
    // Only trust X-Forwarded-For from the proxy in front (hop count or address), never from anyone.
    trustProxy: (options.trustProxy ?? false) as boolean,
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
    // Versioned images (logo, letterhead) set their own caching; everything else is never stored.
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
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
    // The database's own brand-control check (see migrations/0004) refused the change.
    if (pgCode(err) === '42501') {
      return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'Your role does not allow this' } });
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

  /** For routes with large bodies: refuse before the body is read unless fully signed in. */
  const signedInFirst = { onRequest: async (req: FastifyRequest) => void fullSession(req) };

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

  app.put('/v1/companies/:companyId/settings/logo', { bodyLimit: 1024 * 1024, ...signedInFirst }, async (req) =>
    inCompany(req, (sql, actor) => setLogo(sql, actor, (req.body as { dataUrl?: string } | undefined)?.dataUrl)),
  );

  app.delete('/v1/companies/:companyId/settings/logo', async (req) => inCompany(req, (sql, actor) => removeLogo(sql, actor)));

  app.get('/v1/companies/:companyId/logo', async (req, reply) => {
    const logo = await inCompany(req, (sql) => getLogo(sql));
    if (!logo) throw new ApiError(404, 'NOT_FOUND', 'This company has no logo yet');
    // Served as an image only: the type comes from the file's own bytes, checked on upload.
    return reply.header('content-type', logo.type).header('content-disposition', 'inline').header('cache-control', 'private, no-cache').send(logo.data);
  });

  app.get('/v1/companies/:companyId/settings/company', async (req) => inCompany(req, (sql) => getDetails(sql)));

  app.put('/v1/companies/:companyId/settings/company', async (req) =>
    inCompany(req, (sql, actor) => updateDetails(sql, actor, (req.body ?? {}) as Parameters<typeof updateDetails>[2])),
  );

  // ----------------------------------------------------------- brand control

  app.get('/v1/companies/:companyId/settings/brand', async (req) => inCompany(req, (sql, actor) => getBrandControl(sql, actor)));

  app.put('/v1/companies/:companyId/settings/brand', async (req) =>
    inCompany(req, (sql, actor) => setBrandManager(sql, actor, (req.body as { brandManagerId?: string | null } | undefined)?.brandManagerId ?? null)),
  );

  app.get('/v1/companies/:companyId/members', async (req) => inCompany(req, (sql, actor) => listMembers(sql, actor)));

  app.get('/v1/companies/:companyId/settings/letterhead', async (req) => inCompany(req, (sql) => getLetterhead(sql)));

  // Two A4 page images of up to 4 MB each, sent as base64.
  app.put('/v1/companies/:companyId/settings/letterhead', { bodyLimit: 12 * 1024 * 1024, ...signedInFirst }, async (req) =>
    inCompany(req, (sql, actor) => saveLetterhead(sql, deps, actor, (req.body ?? {}) as Parameters<typeof saveLetterhead>[3])),
  );

  app.delete('/v1/companies/:companyId/settings/letterhead', async (req) => inCompany(req, (sql, actor) => removeLetterhead(sql, actor)));

  app.get('/v1/companies/:companyId/letterheads/:letterheadId/:page', async (req, reply) => {
    const { letterheadId, page } = req.params as { letterheadId: string; page: string };
    const img = await inCompany(req, (sql) => letterheadImage(sql, letterheadId, page));
    // A version never changes, but access can be taken away: keep it for a day at most, per signed-in user.
    return reply
      .header('content-type', img.type)
      .header('content-disposition', 'inline')
      .header('cache-control', 'private, max-age=86400')
      .header('vary', 'Cookie')
      .send(img.data);
  });

  // ----------------------------------------------------------------- clients

  app.get('/v1/companies/:companyId/clients', async (req) => {
    const q = req.query as { q?: unknown; archived?: string; limit?: string };
    const text = queryText(q.q);
    return inCompany(req, (sql, actor) => listClients(sql, deps, actor, { ...(text ? { q: text } : {}), archived: q.archived === 'true', ...(q.limit ? { limit: Number(q.limit) } : {}) }));
  });

  app.post('/v1/companies/:companyId/clients', async (req, reply) => {
    const client = await inCompany(req, (sql, actor) => createClient(sql, deps, actor, (req.body ?? {}) as Parameters<typeof createClient>[3]));
    return reply.status(201).send(client);
  });

  app.get('/v1/companies/:companyId/clients/:clientId', async (req) => {
    const { clientId } = req.params as { clientId: string };
    return inCompany(req, (sql, actor) => getClient(sql, deps, actor, clientId));
  });

  app.put('/v1/companies/:companyId/clients/:clientId', async (req) => {
    const { clientId } = req.params as { clientId: string };
    return inCompany(req, (sql, actor) => updateClient(sql, actor, clientId, (req.body ?? {}) as Parameters<typeof updateClient>[3]));
  });

  // --------------------------------------------------------------- catalogue

  app.get('/v1/companies/:companyId/catalogue', async (req) => {
    const q = req.query as { all?: string };
    return inCompany(req, (sql, actor) => listCatalogue(sql, actor, { all: q.all === 'true' }));
  });

  app.post('/v1/companies/:companyId/catalogue', async (req, reply) => {
    const item = await inCompany(req, (sql, actor) => createCatalogueItem(sql, deps, actor, (req.body ?? {}) as Parameters<typeof createCatalogueItem>[3]));
    return reply.status(201).send(item);
  });

  app.put('/v1/companies/:companyId/catalogue/:itemId', async (req) => {
    const { itemId } = req.params as { itemId: string };
    return inCompany(req, (sql, actor) => updateCatalogueItem(sql, actor, itemId, (req.body ?? {}) as Parameters<typeof updateCatalogueItem>[3]));
  });

  // ---------------------------------------------------------------- invoices

  app.get('/v1/companies/:companyId/invoices', async (req) => {
    const q = req.query as { status?: unknown; clientId?: unknown; q?: unknown; limit?: string };
    const status = queryText(q.status);
    const clientId = queryText(q.clientId);
    const text = queryText(q.q);
    return inCompany(req, (sql, actor) =>
      listInvoices(sql, deps, actor, {
        ...(status ? { status } : {}),
        ...(clientId ? { clientId } : {}),
        ...(text ? { q: text } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    );
  });

  app.get('/v1/companies/:companyId/invoices/next-number', async (req) => {
    const { issueDate } = req.query as { issueDate?: string };
    return inCompany(req, (sql, actor) => nextInvoiceNumber(sql, actor, issueDate ?? deps.now().toISOString().slice(0, 10)));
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

  // ----------------------------------------------------------------- reports

  app.get('/v1/companies/:companyId/reports/trial-balance', async (req) => {
    const q = req.query as Record<string, unknown>;
    const t = (k: string) => queryText(q[k]);
    return inCompany(req, (sql, actor) =>
      trialBalance(sql, deps, actor, { from: t('from'), to: t('to') ?? t('asOf'), compare: t('compare'), compareFrom: t('compareFrom'), compareTo: t('compareTo') } as Parameters<typeof trialBalance>[3]),
    );
  });

  app.get('/v1/companies/:companyId/reports/accounts/:code', async (req) => {
    const { code } = req.params as { code: string };
    const q = req.query as Record<string, unknown>;
    return inCompany(req, (sql, actor) => accountTransactions(sql, deps, actor, code, { from: queryText(q.from), to: queryText(q.to) } as { from?: string; to?: string }));
  });

  app.get('/v1/companies/:companyId/reports/profit-and-loss', async (req) => {
    const q = req.query as Record<string, unknown>;
    const t = (k: string) => queryText(q[k]);
    return inCompany(req, (sql, actor) =>
      profitAndLossReport(sql, deps, actor, { from: t('from'), to: t('to'), basis: t('basis'), division: t('division'), compare: t('compare'), compareFrom: t('compareFrom'), compareTo: t('compareTo') } as Parameters<typeof profitAndLossReport>[3]),
    );
  });

  app.get('/v1/companies/:companyId/reports/aged-receivables', async (req) => {
    const q = req.query as Record<string, unknown>;
    return inCompany(req, (sql, actor) => agedReceivables(sql, deps, actor, { asOf: queryText(q.asOf) } as { asOf?: string }));
  });

  app.post('/v1/companies/:companyId/reports/reviews', async (req) =>
    inCompany(req, (sql, actor) => reviewAccount(sql, actor, (req.body ?? {}) as Parameters<typeof reviewAccount>[2])),
  );

  app.post('/v1/companies/:companyId/books/lock', async (req) =>
    inCompany(req, (sql, actor) => lockPeriod(sql, deps, actor, (req.body ?? {}) as Parameters<typeof lockPeriod>[3])),
  );

  app.post('/v1/companies/:companyId/books/unlock', async (req) =>
    inCompany(req, (sql, actor) => unlockPeriod(sql, actor, (req.body ?? {}) as Parameters<typeof unlockPeriod>[2])),
  );

  app.post('/v1/companies/:companyId/journals', async (req, reply) => {
    const result = await inCompany(req, (sql, actor) => postJournal(sql, deps, actor, req.body as Parameters<typeof postJournal>[3]));
    return reply.status(result.status === 'pending' ? 202 : 201).send(result);
  });

  app.get('/v1/companies/:companyId/journals/requests', async (req) => inCompany(req, (sql, actor) => listJournalRequests(sql, actor)));

  app.post('/v1/companies/:companyId/journals/requests/:requestId/decision', async (req) => {
    const { requestId } = req.params as { requestId: string };
    return inCompany(req, (sql, actor) => decideJournal(sql, deps, actor, requestId, (req.body ?? {}) as Parameters<typeof decideJournal>[4]));
  });

  // Agents and other non-browser clients use the same rules; nothing here bypasses permissions.
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } }));

  return app;
}
