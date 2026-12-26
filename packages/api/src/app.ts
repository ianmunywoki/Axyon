import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { pgCode, type Sql } from './db.js';
import type { Deps } from './deps.js';
import { ApiError, unauthorised } from './errors.js';
import { clientAddress, fastifyTrustProxy, parseTrustProxy } from './security/client-address.js';
import { rateLimiter } from './security/rate-limiter.js';
import { choosePayoutAccount, goLive, nameInvoices, openToClients, putPaystackKeys, setPaystack, type KeysInput, type OwnerRequest } from './services/payment-keys.js';
import { changePassword, confirmAuthenticatorReplacement, listSessions, login, logout, mayKeepPlaces, myCompanies, passwordStatus, recoveryCodeStatus, regenerateRecoveryCodes, resolveSession, signOutOthers, startAuthenticatorReplacement, startTotpEnrollment, verifyMfa, verifyRecoveryCode, type RequestMeta, type Session } from './services/auth.js';
import { homeSummary } from './services/home.js';
import { getBackground, getDetails, getLogo, getLook, removeBackground, removeLogo, setBackground, setLogo, updateDetails, updateLook } from './services/settings.js';
import { getBrandControl, getLetterhead, letterheadImage, listMembers, removeLetterhead, saveLetterhead, setBrandManager } from './services/brand.js';
import { createCatalogueItem, createClient, getClient, listCatalogue, listClients, updateCatalogueItem, updateClient } from './services/clients.js';
import { tripsToBill } from './services/mileage.js';
import { goodsForInvoice } from './services/stock.js';
import { createCreditNote, createInvoice, getCreditNote, getInvoice, invoiceSummary, listInvoices, nextInvoiceNumber, recordReceipt } from './services/invoicing.js';
import { convertQuote, createQuote, getQuote, listQuotes, nextQuoteNumber, respondToQuote } from './services/quotes.js';
import { getOrCreateLink, publicDocument, publicImage, publicRespondQuote, recordShared, revokeLink } from './services/sharing.js';
import { acceptAsNewUser, acceptAsSignedIn, changeRole, invitationForJoin, invite, listTeam, removeMember, revokeInvitation } from './services/team.js';
import { VAT_NOT_REGISTERED, type DocType } from './services/documents.js';
import { publicRate, publicRating } from './services/desk-ratings.js';
import { getPaymentSettings, mpesaCallback, mpesaStatus, paymentsToReview, paystackWebhook, publicPayOptions, startMpesa, startPaystack, updateMpesa, verifyPaystackReturn } from './services/payments.js';
import { getReceipt, listPayments, reversePayment } from './services/money-in.js';
import { createBill, createSupplier, getBill, getSupplier, listBills, listSuppliers, payBill, spendSummary, updateSupplier } from './services/bills.js';
import { accountTransactions, agedReceivables, balanceSheet, cashFlow, listAccounts, recordCertificate, vatSummary, whtCertificates, decideJournal, listJournalRequests, lockPeriod, postJournal, profitAndLossReport, reportGlimpse, reviewAccount, trialBalance, unlockPeriod } from './services/reports.js';
import { queryText } from './services/validate.js';
import { assertCanImport, confirmImport, importStatus, importTemplate, kindFromPath, previewImport, reverseOpeningBalances, type ImportBody } from './services/imports.js';
import { signUp } from './services/onboarding.js';
import { loadActor, type Actor } from './services/permissions.js';
import { registerPettyCashRoutes } from './routes/pettycash.js';
import { registerPeopleRoutes } from './routes/people.js';
import { registerCrmRoutes } from './routes/crm.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerRecurringAndMonthEnd } from './routes/recurring-month-end.js';
import { registerConnectionRoutes } from './routes/connections.js';
import { registerContactRoutes } from './routes/contacts.js';
import { registerDeskRoutes } from './routes/desk.js';
import { registerDeskKnowledgeRoutes } from './routes/desk-knowledge.js';
import { registerAttachmentRoutes } from './routes/attachments.js';
import { registerDocumentRoutes } from './routes/document-store.js';
import { registerTemplateRoutes } from './routes/doc-templates.js';
import { registerRoleRoutes } from './routes/roles.js';
import { registerPayrollSettingsRoutes } from './routes/payroll-settings.js';
import { registerEtimsRoutes } from './routes/etims.js';
import { registerBankingRoutes } from './routes/banking.js';
import { registerFxRoutes } from './routes/fx.js';
import { registerStatementRoutes } from './routes/statements.js';
import { registerMatchRoutes } from './routes/matches.js';
import { registerPayoutRoutes } from './routes/payouts.js';
import { registerInboxRoutes } from './routes/inbox.js';
import { registerCreditRoutes } from './routes/credits.js';
import { registerStockRoutes } from './routes/stock.js';
import { registerAssetRoutes } from './routes/assets.js';
import { registerMessageRoutes } from './routes/messages.js';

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

/** Hide the token part of public addresses (client document links, invitations) in logs. */
export function redactUrl(url: string): string {
  // Such a path is refused before anything else runs; it is never logged as sent.
  if (pathOf(url).includes('%')) return '[encoded path]';
  return url
    .replace(/\/v1\/public\/(documents|invitations|ratings)\/[^/?#]+/, '/v1/public/$1/[token]')
    .replace(/\/v1\/webhooks\/mpesa\/[^/?#]+/, '/v1/webhooks/mpesa/[token]')
    .replace(/\/v1\/webhooks\/paystack\/[^/?#]+/, '/v1/webhooks/paystack/[company]');
}

const pathOf = (url: string) => {
  const q = url.search(/[?#]/);
  return q === -1 ? url : url.slice(0, q);
};

const DOC_TYPES = new Set<DocType>(['invoice', 'quote', 'credit_note']);

/** Report glimpses one person may ask for in a minute, per company. */
export const GLIMPSE_PER_MINUTE = 20;
/** Reports one person may open in a minute, per company, every report together (the glimpse has its own count). */
export const REPORTS_PER_MINUTE = 60;
/** Images one person may upload in a minute, per company: logo, letterhead and background together. */
export const UPLOADS_PER_MINUTE = 10;
/** Replies and notes one person may write at the help desk in a minute, per company. */
export const DESK_MESSAGES_PER_MINUTE = 20;
/** Help articles one person may open in a minute and have counted, in each company. */
export const ARTICLE_READS_PER_MINUTE = 30;

/** Times one person may save the email settings or send themselves a test in a minute, the two together and across every company: each asks a name server, and a test a mail server. */
export const MAIL_CHECKS_PER_MINUTE = 10;
/** Reading the payments inbox and asking what a decision would do; and, counted apart, deciding. */
export const INBOX_PER_MINUTE = 60;

/** Documents one person may look at or make from a template in a minute, per company: each draws a PDF. */
export const DOCUMENTS_PER_MINUTE = 20;

const COMPANY_ROUTE = '/v1/companies/:companyId';
/** Every route that takes an image upload (a PUT with a large body). */
export const UPLOAD_ROUTES: ReadonlySet<string> = new Set(['logo', 'letterhead', 'background'].map((s) => `${COMPANY_ROUTE}/settings/${s}`));

/** The company id as the database reads it (letter case doesn't matter there), so a re-spelled id can't start a fresh count. */
const companyKey = (companyId: string) => (UUID.test(companyId) ? companyId.toLowerCase() : 'not-an-id');

/**
 * Which per-person limit a request counts against, from the route it matched (never the address as
 * typed): every upload, every report, the glimpse on its own, help desk messages, help articles opened, documents made from templates, and the email settings. Null for everything else.
 */
function personLimit(method: string, route: string | undefined): { family: string; limit: number; message: string; everyCompany?: boolean } | null {
  if (!route?.startsWith(`${COMPANY_ROUTE}/`)) return null;
  if (method === 'PUT' && UPLOAD_ROUTES.has(route)) {
    return { family: 'u', limit: UPLOADS_PER_MINUTE, message: 'That’s a lot of uploads in one minute. Wait a minute and try again.' };
  }
  if (method === 'POST' && route === `${COMPANY_ROUTE}/desk/requests/:requestId/messages`) {
    return { family: 'dm', limit: DESK_MESSAGES_PER_MINUTE, message: 'That’s a lot of messages in one minute. Wait a minute and try again.' };
  }
  if (method === 'POST' && (route === `${COMPANY_ROUTE}/made-documents` || route === `${COMPANY_ROUTE}/made-documents/preview`)) {
    return { family: 'pdf', limit: DOCUMENTS_PER_MINUTE, message: 'That’s a lot of documents in one minute. Wait a minute and try again.' };
  }
  if (method === 'POST' && route === `${COMPANY_ROUTE}/desk/articles/:articleId/read`) {
    return { family: 'ar', limit: ARTICLE_READS_PER_MINUTE, message: 'That’s a lot of articles in one minute. Wait a minute and try again.' };
  }
  if (route.startsWith(`${COMPANY_ROUTE}/statement-matches`) || route.startsWith(`${COMPANY_ROUTE}/statement-lines/`)) {
    return { family: 'sm', limit: INBOX_PER_MINUTE, message: 'That’s a lot of tries in one minute. Wait a minute and try again.' };
  }
  if (route.startsWith(`${COMPANY_ROUTE}/arrivals/`)) {
    return { family: method === 'POST' && route.endsWith('/confirm') ? 'ac' : 'ib', limit: INBOX_PER_MINUTE, message: 'That’s a lot of tries in one minute. Wait a minute and try again.' };
  }
  // Only the company's owner gets further, so a limit on the person is a limit on the company too.
  if ((method === 'PUT' && route === `${COMPANY_ROUTE}/settings/email`) || (method === 'POST' && route === `${COMPANY_ROUTE}/settings/email/test`)) {
    return { family: 'm', limit: MAIL_CHECKS_PER_MINUTE, message: 'That’s a lot of tries in one minute. Wait a minute and try again.', everyCompany: true };
  }
  // HEAD too: Fastify answers it by running the GET handler.
  if ((method === 'GET' || method === 'HEAD') && route.startsWith(`${COMPANY_ROUTE}/reports/`)) {
    return route === `${COMPANY_ROUTE}/reports/glimpse`
      ? { family: 'g', limit: GLIMPSE_PER_MINUTE, message: 'Too many tries. Wait a minute and try again.' }
      : { family: 'r', limit: REPORTS_PER_MINUTE, message: 'You’ve opened a lot of reports in the last minute. Wait a minute and try again.' };
  }
  return null;
}

/** Settings › Bring in data: what one person may do in a minute, per company. Checking a file reads up to 2 MB. */
export const IMPORT_PER_MINUTE = { check: 20, confirm: 6, reverse: 3, template: 30, status: 60 } as const;
/** A 2 MB file sent as a JSON string: quotes and line breaks are escaped, so allow room for that. */
const IMPORT_BODY_LIMIT = 5 * 1024 * 1024;

const meta = (req: FastifyRequest): RequestMeta => ({ ip: req.ip, userAgent: req.headers['user-agent'], client: clientAddress(req.ip) });

/** A fully signed-in person: password and second step both done. */
function fullSession(req: FastifyRequest): Session {
  if (!req.session) throw unauthorised();
  if (!req.session.mfaPassed) throw unauthorised('MFA_REQUIRED', 'Finish two-step sign-in first');
  return req.session;
}

const ROUTE_LISTS = new WeakMap<FastifyInstance, { method: string; url: string }[]>();
/**
 * Every route an app answers, as registered: method (HEAD, which Fastify adds to each GET, left out)
 * and pattern. The access matrix test checks each company route against its table, so a route added
 * without a row (and so perhaps without a permission check) fails the build.
 */
export const registeredRoutes = (app: FastifyInstance): readonly { method: string; url: string }[] => ROUTE_LISTS.get(app) ?? [];

/**
 * `trustProxy` is the text of AXYON_TRUST_PROXY (see security/client-address.ts): unset for none, the
 * web server's address (the supported layout), a number of proxies, or true. Anything else that isn't
 * an address or CIDR range is refused here, at start-up. `limiterKeys` is a smaller ceiling for the
 * request limiters, for tests.
 */
export function buildApp(deps: Deps, options: { logger?: boolean; trustProxy?: string; limiterKeys?: number } = {}): FastifyInstance {
  const trust = parseTrustProxy(options.trustProxy);
  const app = Fastify({
    logger: options.logger
      ? {
          redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
          // Client links and invitations carry their secret in the address: never write it to the logs.
          serializers: {
            req: (req: { method: string; url: string; ip?: string }) => ({ method: req.method, url: redactUrl(req.url), ip: req.ip }),
          },
        }
      : false,
    bodyLimit: 256 * 1024,
    // Only trust X-Forwarded-For from the proxy in front, never from anyone.
    trustProxy: fastifyTrustProxy(trust),
  });

  const routes: { method: string; url: string }[] = [];
  ROUTE_LISTS.set(app, routes);
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) if (method !== 'HEAD') routes.push({ method, url: r.url });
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

  // Public addresses take no sign-in. Limits are counted per link (so one visitor can't block every
  // company's clients) and, more loosely, per address. Behind a proxy, the address is only real if
  // the proxy overwrites X-Forwarded-For (see deploy notes). Checked before any database work.
  // Each remembers only so many keys (security/rate-limiter.ts), so they are kept apart: one address can
  // name hundreds of links, which must not push out the count of the address itself, and nothing done
  // without signing in may push out the counts of signed-in people (`limiter`).
  const addressLimiter = rateLimiter(deps.now, options.limiterKeys);
  const linkLimiter = rateLimiter(deps.now, options.limiterKeys);
  const limiter = rateLimiter(deps.now, options.limiterKeys);
  // No address here needs percent-encoding. The router decodes it (so /v1/%70ublic/… would reach
  // /v1/public/…), which would slip past the prefix checks below; such paths are refused first.
  app.addHook('onRequest', async (req) => {
    if (pathOf(req.url).includes('%')) throw new ApiError(404, 'NOT_FOUND', 'Not found');
  });
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/v1/public/')) return;
    const write = req.method !== 'GET';
    const m = /^\/v1\/public\/(documents|invitations|ratings)\/([^/?#]+)/.exec(req.url);
    const link = m ? `${m[1]}:${m[2]!.slice(0, 64)}` : 'none';
    // Asking whether one's own payment came through is a question, not a try: it has a count of its own.
    const asking = req.method === 'POST' && /\/pay\/paystack\/verify$/.test(pathOf(req.url));
    // Per address counted as sign-in counts it (an IPv6 /64 is one). An address that can't tell
    // clients apart (private, missing) gets no bucket: shared, one visitor could fill it for everyone.
    const client = clientAddress(req.ip);
    // The address first: one that is over its own limit can't go on adding links to be remembered.
    const ok = (!client.distinct || addressLimiter.allow(`a:${client.key}`, 600)) && linkLimiter.allow(`l:${link}:${asking ? 'p' : write ? 'w' : 'r'}`, asking ? 60 : write ? 10 : 120);
    if (!ok) throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many tries. Wait a minute and try again.');
  });

  // Webhooks come from the providers' servers: a loose cap per address, before anything else.
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/v1/webhooks/')) return;
    const client = clientAddress(req.ip);
    if (client.distinct && !addressLimiter.allow(`h:${client.key}`, 300)) throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many requests');
    // And for one address of a company, wherever it comes from, before the database is asked anything.
    const hook = /^\/v1\/webhooks\/[a-z]+\/([^/?#]{1,64})/.exec(req.url)?.[1];
    if (hook && !linkLimiter.allow(`w:${hook}`, 300)) throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many requests');
  });
  // M-Pesa prompts to one phone number, across every company on this server: a quick first check
  // in memory; the hour and day limits are counted in the database (payment_phone_recent).
  const phoneLimiter = rateLimiter(deps.now);
  const allowPhone = (key: string) => phoneLimiter.allow(`p:${key}`, 3);

  app.addHook('onRequest', async (req) => {
    req.session = await resolveSession(deps, tokenFrom(req));
    if (!req.session?.mfaPassed) return;
    const client = clientAddress(req.ip);
    if (!deps.signInThrottle.notedLately(client) && (await mayKeepPlaces(deps, req.session))) deps.signInThrottle.signedInFrom(client);
  });

  // Uploads and reports are the costly requests a signed-in person can repeat (Gate 1, A3): each
  // person has so many a minute in each company, so nobody can hold anyone else back. Counted before
  // the body is read (a letterhead can be 12 MB) and before any work in the database. Someone not
  // fully signed in is refused here, as the route itself would refuse them.
  app.addHook('onRequest', async (req) => {
    const rule = personLimit(req.method, req.routeOptions.url);
    if (!rule) return;
    const session = fullSession(req);
    const { companyId } = req.params as { companyId: string };
    if (!limiter.allow(`${rule.family}:${session.userId}:${rule.everyCompany ? '*' : companyKey(companyId)}`, rule.limit)) {
      throw new ApiError(429, 'TOO_MANY_REQUESTS', rule.message);
    }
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
    // A route may set a stricter policy of its own (a file download adds a sandbox).
    if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    reply.header('strict-transport-security', 'max-age=63072000; includeSubDomains');
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      // Something of ours went wrong behind an ordinary answer: the log says what, the answer doesn't.
      if (err.cause) req.log.error(err.cause);
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    // The database's own brand-control check (see migrations/0004) refused the change.
    if (pgCode(err) === '42501') {
      return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'Your role does not allow this' } });
    }
    // The database (0081): the switch for online payments, past what the service asks first (a race).
    if (pgCode(err) === 'P0081') {
      return reply.status(409).send({ error: { code: 'NOT_NOW', message: 'That can’t be changed just now. Nothing was changed. Open the page again.' } });
    }
    // The database (0046): a payment Paystack has paid out stays as it is.
    if (pgCode(err) === 'P0046') {
      return reply.status(409).send({ error: { code: 'PAID_OUT', message: 'Paystack has already paid this payment out to your account, so it can’t be changed. Nothing was changed.' } });
    }
    // The database (0027, 0053) refused what the service let through: a payment that has moved on.
    if (pgCode(err) === 'P0027') {
      return reply.status(409).send({ error: { code: 'NOT_NOW', message: 'That can’t be done with this payment any more. Nothing was changed. Open it again.' } });
    }
    // The database (0044a, 0068): a statement line, its match, or an entry a line is matched to.
    if (pgCode(err) === 'P0036') {
      const which = (err as { constraint?: string }).constraint;
      if (which === 'one_line_each') {
        return reply.status(409).send({ error: { code: 'ANOTHER_LINE', message: 'That payment is matched to a statement line of its own, so this is another payment. Nothing was changed. If that match is wrong, unmatch it first, under Statements.' } });
      }
      return reply.status(409).send({ error: which === 'entry_matched'
        ? { code: 'SEEN_AT_BANK', message: 'A bank statement line is matched to this, so it can’t be taken back. Unmatch it first, under Statements. Nothing was changed.' }
        : { code: 'NOT_NOW', message: 'That can’t be done with this statement line any more. Nothing was changed. Look at it again.' } });
    }
    // A payment from a statement came in for the same money a moment ago (0068): the sheet asks when it is sent again.
    if (pgCode(err) === 'P0027' && (err as { constraint?: string }).constraint === 'on_a_statement') {
      return reply.status(409).send({ error: { code: 'ON_STATEMENT', message: 'Nothing was recorded yet. Your statement already shows this money. If this is a different payment, say so and it is recorded.' } });
    }
    // Two people's changes stood in each other's way, and this one was stopped. Nothing of it was kept.
    if (pgCode(err) === '40P01') {
      return reply.status(409).send({ error: { code: 'TRY_AGAIN', message: 'Someone else was changing the same thing. Nothing was changed. Try again.' } });
    }
    // The currency rules (0059) refused it, past what the service asks first: a race, or a new way in.
    if (pgCode(err) === 'P0059') {
      return reply.status(422).send({ error: { code: 'CURRENCY_RULE', message: 'That doesn’t fit the rules for foreign money. Nothing was recorded. Open the page again and check it.' } });
    }
    // The database's own rule: VAT charged or claimed by a company that isn't registered for it, past what the service asks first (a race).
    if (pgCode(err) === 'PXVAT') {
      return reply.status(422).send({ error: { code: 'VAT_NOT_REGISTERED', message: VAT_NOT_REGISTERED } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 413) {
      return reply.status(413).send({ error: { code: 'TOO_LARGE', message: 'That is too large to send.' } });
    }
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
    return deps.db.run('axyon_app', { companyId, userId: session.userId, sessionId: session.id }, async (sql) => fn(sql, await loadActor(sql, companyId, session.userId)));
  }

  // People and payroll (routes/people.ts).
  registerPeopleRoutes(app, deps, inCompany, (key, limit) => limiter.allow(key, limit));

  /** For routes with large bodies: refuse before the body is read unless fully signed in. */
  const signedInFirst = { onRequest: async (req: FastifyRequest) => void fullSession(req) };

  // ------------------------------------------------------------------ public

  app.get('/health', async () => ({ ok: true }));
  // Ready: the database answers within 2 seconds, as the least-privileged role. Not under /v1, so
  // the web server never passes it on: only the container's own health check reaches it.
  app.get('/ready', async (_req, reply) => {
    const ok = await Promise.race([
      deps.db.run('axyon_public', {}, async (sql) => (await sql.query('select 1 as up')).rows.length === 1).catch(() => false),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 2000).unref()),
    ]);
    return reply.status(ok ? 200 : 503).send({ ok });
  });

  // What the sign-in and sign-up pages should offer. Says nothing about any person or account.
  app.get('/v1/auth/options', async () => ({ signUp: deps.tenancy.ownerEmail ? 'closed' : 'open' }));

  app.post('/v1/signup', async (req, reply) => {
    const result = await signUp(deps, req.body as Parameters<typeof signUp>[1], clientAddress(req.ip));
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
    const { token, recoveryCodes, sinceLastSignIn } = await verifyMfa(deps, req.session, code ?? '', meta(req));
    setSessionCookie(reply, token);
    // Only when this finished setup: the first recovery codes, in this response and never again.
    // Only at sign-in, when there were any: the wrong codes entered since the last one (review of 34d7183, L15).
    return { next: 'done', ...(recoveryCodes ? { recoveryCodes } : {}), ...(sinceLastSignIn ? { sinceLastSignIn } : {}) };
  });

  // Instead of the authenticator code: one of the person's recovery codes, spent on use. Every other
  // session ends (the lost phone's too).
  app.post('/v1/auth/mfa/recovery-code', async (req, reply) => {
    if (!req.session) throw unauthorised();
    const { code } = (req.body ?? {}) as { code?: unknown };
    const { token, remaining, signedOutOthers, sinceLastSignIn } = await verifyRecoveryCode(deps, req.session, code, meta(req));
    setSessionCookie(reply, token);
    return { next: 'done', recoveryCodesLeft: remaining, signedOutOthers, ...(sinceLastSignIn ? { sinceLastSignIn } : {}) };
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

  app.get('/v1/me/recovery-codes', async (req) => recoveryCodeStatus(deps, fullSession(req)));

  // A new set replaces the old one. Needs a current authenticator code as well as the session.
  app.post('/v1/me/recovery-codes', async (req, reply) => {
    const session = fullSession(req);
    const { code } = (req.body ?? {}) as { code?: unknown };
    return reply.status(201).send(await regenerateRecoveryCodes(deps, session, code, meta(req)));
  });

  // Moving two-step sign-in to a new phone. Start: the password again, plus a current authenticator
  // code, a recovery code, or a recovery sign-in in the last 10 minutes. The new seed is only staged.
  app.post('/v1/me/authenticator/replace', async (req) => {
    const session = fullSession(req);
    const body = (req.body ?? {}) as { password?: unknown; code?: unknown; recoveryCode?: unknown };
    return startAuthenticatorReplacement(deps, session, { password: body.password, code: body.code, recoveryCode: body.recoveryCode }, meta(req));
  });

  // Confirm with a code from the new phone: the swap, new recovery codes, every other session ended.
  app.post('/v1/me/authenticator/replace/confirm', async (req, reply) => {
    const session = fullSession(req);
    const { code } = (req.body ?? {}) as { code?: unknown };
    const { token, recoveryCodes, createdAt, signedOutOthers } = await confirmAuthenticatorReplacement(deps, session, code, meta(req));
    setSessionCookie(reply, token);
    return { recoveryCodes, createdAt, signedOutOthers };
  });

  // Changing your password. The status says when it was set and whether a change needs an
  // authenticator code too (it does once this session's second step is over 10 minutes old).
  app.get('/v1/me/password', async (req) => passwordStatus(deps, fullSession(req)));

  // The current password, plus a current authenticator code unless this session passed its second
  // step in the last 10 minutes. Every other session ends; this one gets a new cookie.
  app.post('/v1/me/password', async (req, reply) => {
    const session = fullSession(req);
    const body = (req.body ?? {}) as { currentPassword?: unknown; newPassword?: unknown; code?: unknown };
    const { token, signedOutOthers } = await changePassword(deps, session, { currentPassword: body.currentPassword, newPassword: body.newPassword, code: body.code }, meta(req));
    setSessionCookie(reply, token);
    return { signedOutOthers };
  });

  app.get('/v1/companies/:companyId/access', async (req) =>
    inCompany(req, async (_sql, actor) => ({ permissions: actor.granted, holdsGoods: actor.holdsGoods, vatRegistered: actor.vatRegistered })),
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

  // What clients owe over every invoice, for the page headline (the list itself stops at 500).
  app.get('/v1/companies/:companyId/invoices/summary', async (req) => inCompany(req, (sql, actor) => invoiceSummary(sql, deps, actor)));

  // For the invoice editor: where an item can leave from (and its serial numbers), and a client's trips to bill.
  app.get('/v1/companies/:companyId/invoices/goods', async (req) => inCompany(req, (sql, actor) => goodsForInvoice(sql, actor, (req.query as Record<string, unknown>).item)));
  app.get('/v1/companies/:companyId/invoices/trips-to-bill', async (req) => inCompany(req, (sql, actor) => tripsToBill(sql, actor, (req.query as Record<string, unknown>).client)));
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

  // The payment sheet. The same submission sent again (same requestKey) answers 200 and records nothing.
  app.post('/v1/companies/:companyId/invoices/:invoiceId/receipts', async (req, reply) => {
    const { invoiceId } = req.params as { invoiceId: string };
    const result = await inCompany(req, (sql, actor) => recordReceipt(sql, deps, actor, invoiceId, req.body as Parameters<typeof recordReceipt>[4]));
    return reply.status(result.replayed ? 200 : 201).send(result);
  });

  // ---------------------------------------------------------------- money in

  // Every payment received, newest first, reversed ones marked.
  app.get('/v1/companies/:companyId/payments', async (req) => {
    const q = req.query as { limit?: unknown };
    return inCompany(req, (sql, actor) => listPayments(sql, deps, actor, typeof q.limit === 'string' ? { limit: Number(q.limit) } : {}));
  });

  app.get('/v1/companies/:companyId/receipts/:receiptId', async (req) => {
    const { receiptId } = req.params as { receiptId: string };
    return inCompany(req, (sql, actor) => getReceipt(sql, actor, receiptId));
  });

  // Reverse a payment recorded by mistake: a reversing entry, never a deletion. Needs payments:edit.
  app.post('/v1/companies/:companyId/receipts/:receiptId/reversal', async (req, reply) => {
    const { receiptId } = req.params as { receiptId: string };
    const result = await inCompany(req, (sql, actor) => reversePayment(sql, deps, actor, receiptId, (req.body ?? {}) as { reason?: unknown }));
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

  // One live figure per report for the Reports page; each only if the person could open that report.
  // It runs seven reports at once, so each person has a few a minute per company (the page asks
  // once), counted apart from the other reports (see personLimit). The count is keyed on the id as
  // the database reads it (Fable review of pull request 19, N2).
  app.get('/v1/companies/:companyId/reports/glimpse', async (req) => inCompany(req, (sql, actor) => reportGlimpse(sql, deps, actor)));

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

  // ------------------------------------------------------- bringing data in

  // Limits per person and company, counted before anything is read (the body can be 2 MB), keyed on
  // the company id as the database reads it, so a re-spelled id can't start a fresh count.
  const importLimit = (what: keyof typeof IMPORT_PER_MINUTE) => async (req: FastifyRequest) => {
    const session = fullSession(req);
    const { companyId } = req.params as { companyId: string };
    const key = UUID.test(companyId) ? companyId.toLowerCase() : 'not-an-id';
    if (!limiter.allow(`imp:${what}:${session.userId}:${key}`, IMPORT_PER_MINUTE[what])) {
      throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many tries. Wait a minute and try again.');
    }
  };
  const importKind = (req: FastifyRequest) => {
    const kind = kindFromPath((req.params as { kind: string }).kind);
    if (!kind) throw new ApiError(404, 'NOT_FOUND', 'No such endpoint');
    return kind;
  };

  app.get('/v1/companies/:companyId/imports', { onRequest: importLimit('status') }, async (req) => inCompany(req, (sql, actor) => importStatus(sql, deps, actor)));

  app.get('/v1/companies/:companyId/imports/templates/:kind', { onRequest: importLimit('template') }, async (req, reply) => {
    const kind = importKind(req);
    const t = await inCompany(req, async (_sql, actor) => {
      assertCanImport(actor);
      return importTemplate(kind);
    });
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${t.filename}"`).send(t.body);
  });

  app.post('/v1/companies/:companyId/imports/:kind/preview', { bodyLimit: IMPORT_BODY_LIMIT, onRequest: importLimit('check') }, async (req) => {
    const kind = importKind(req);
    return inCompany(req, (sql, actor) => previewImport(sql, deps, actor, kind, (req.body ?? {}) as ImportBody));
  });

  app.post('/v1/companies/:companyId/imports/:kind/confirm', { bodyLimit: IMPORT_BODY_LIMIT, onRequest: importLimit('confirm') }, async (req, reply) => {
    const kind = importKind(req);
    const result = await inCompany(req, (sql, actor) => confirmImport(sql, deps, actor, kind, (req.body ?? {}) as ImportBody));
    return reply.status(201).send(result);
  });

  app.post('/v1/companies/:companyId/imports/opening-balances/reverse', { onRequest: importLimit('reverse') }, async (req) =>
    inCompany(req, (sql, actor) => reverseOpeningBalances(sql, deps, actor, (req.body ?? {}) as { reason?: unknown })),
  );

  // ------------------------------------------------------------ background

  // The browser re-draws the image as a JPEG of at most 2 MB before sending it.
  app.put('/v1/companies/:companyId/settings/background', { bodyLimit: 3 * 1024 * 1024, ...signedInFirst }, async (req) =>
    inCompany(req, (sql, actor) => setBackground(sql, actor, (req.body as { dataUrl?: string } | undefined)?.dataUrl)),
  );

  app.delete('/v1/companies/:companyId/settings/background', async (req) => inCompany(req, (sql, actor) => removeBackground(sql, actor)));

  app.get('/v1/companies/:companyId/background', async (req, reply) => {
    const bg = await inCompany(req, (sql) => getBackground(sql));
    if (!bg) throw new ApiError(404, 'NOT_FOUND', 'This company has no background image');
    // Addressed by version (?v=), so it can be kept for a day; still per signed-in user only.
    return reply.header('content-type', bg.type).header('content-disposition', 'inline').header('cache-control', 'private, max-age=86400').header('vary', 'Cookie').send(bg.data);
  });

  // ------------------------------------------------------------- money out

  app.get('/v1/companies/:companyId/suppliers', async (req) => inCompany(req, (sql, actor) => listSuppliers(sql, deps, actor)));

  app.post('/v1/companies/:companyId/suppliers', async (req, reply) => {
    const s = await inCompany(req, (sql, actor) => createSupplier(sql, deps, actor, (req.body ?? {}) as Parameters<typeof createSupplier>[3]));
    return reply.status(201).send(s);
  });

  app.get('/v1/companies/:companyId/suppliers/:supplierId', async (req) => {
    const { supplierId } = req.params as { supplierId: string };
    return inCompany(req, (sql, actor) => getSupplier(sql, deps, actor, supplierId));
  });

  app.put('/v1/companies/:companyId/suppliers/:supplierId', async (req) => {
    const { supplierId } = req.params as { supplierId: string };
    return inCompany(req, (sql, actor) => updateSupplier(sql, actor, supplierId, (req.body ?? {}) as Parameters<typeof updateSupplier>[3]));
  });

  app.get('/v1/companies/:companyId/bills', async (req) => {
    const q = req.query as Record<string, unknown>;
    return inCompany(req, (sql, actor) => listBills(sql, deps, actor, { status: queryText(q.status), supplierId: queryText(q.supplierId) } as { status?: string; supplierId?: string }));
  });

  app.get('/v1/companies/:companyId/bills/summary', async (req) => inCompany(req, (sql, actor) => spendSummary(sql, deps, actor)));

  app.post('/v1/companies/:companyId/bills', async (req, reply) => {
    const bill = await inCompany(req, (sql, actor) => createBill(sql, deps, actor, (req.body ?? {}) as Parameters<typeof createBill>[3]));
    return reply.status(201).send(bill);
  });

  app.get('/v1/companies/:companyId/bills/:billId', async (req) => {
    const { billId } = req.params as { billId: string };
    return inCompany(req, (sql, actor) => getBill(sql, deps, actor, billId));
  });

  app.post('/v1/companies/:companyId/bills/:billId/payment', async (req, reply) => {
    const { billId } = req.params as { billId: string };
    const bill = await inCompany(req, (sql, actor) => payBill(sql, deps, actor, billId, (req.body ?? {}) as Parameters<typeof payBill>[4]));
    return reply.status(201).send(bill);
  });

  registerPettyCashRoutes(app, deps, { inCompany, fullSession, rateLimiter });
  registerCrmRoutes(app, deps, { inCompany });
  registerAttachmentRoutes(app, deps, { inCompany, fullSession, rateLimiter });
  registerDocumentRoutes(app, deps, inCompany);
  registerTemplateRoutes(app, deps, inCompany);

  // ------------------------------------------------------------------ quotes

  app.get('/v1/companies/:companyId/quotes', async (req) => inCompany(req, (sql, actor) => listQuotes(sql, deps, actor)));

  app.get('/v1/companies/:companyId/quotes/next-number', async (req) => {
    const issueDate = queryText((req.query as Record<string, unknown>).issueDate);
    return inCompany(req, (sql, actor) => nextQuoteNumber(sql, actor, issueDate ?? deps.now().toISOString().slice(0, 10)));
  });

  app.post('/v1/companies/:companyId/quotes', async (req, reply) => {
    const quote = await inCompany(req, (sql, actor) => createQuote(sql, deps, actor, req.body as Parameters<typeof createQuote>[3]));
    return reply.status(201).send(quote);
  });

  app.get('/v1/companies/:companyId/quotes/:quoteId', async (req) => {
    const { quoteId } = req.params as { quoteId: string };
    return inCompany(req, (sql, actor) => getQuote(sql, deps, actor, quoteId));
  });

  app.post('/v1/companies/:companyId/quotes/:quoteId/response', async (req) => {
    const { quoteId } = req.params as { quoteId: string };
    return inCompany(req, (sql, actor) => respondToQuote(sql, deps, actor, quoteId, (req.body ?? {}) as Parameters<typeof respondToQuote>[4]));
  });

  app.post('/v1/companies/:companyId/quotes/:quoteId/convert', async (req, reply) => {
    const { quoteId } = req.params as { quoteId: string };
    const invoice = await inCompany(req, (sql, actor) => convertQuote(sql, deps, actor, quoteId, (req.body ?? {}) as Parameters<typeof convertQuote>[4]));
    return reply.status(201).send(invoice);
  });

  // ------------------------------------------------------------ credit notes

  app.post('/v1/companies/:companyId/invoices/:invoiceId/credit-notes', async (req, reply) => {
    const { invoiceId } = req.params as { invoiceId: string };
    const note = await inCompany(req, (sql, actor) => createCreditNote(sql, deps, actor, invoiceId, req.body as Parameters<typeof createCreditNote>[4]));
    return reply.status(201).send(note);
  });

  app.get('/v1/companies/:companyId/credit-notes/:noteId', async (req) => {
    const { noteId } = req.params as { noteId: string };
    return inCompany(req, (sql, actor) => getCreditNote(sql, actor, noteId));
  });

  registerProjectRoutes(app, deps, inCompany);

  // ----------------------------------------------------------------- sharing

  const docParams = (req: FastifyRequest) => {
    const { docType, docId } = req.params as { docType: string; docId: string };
    const type = docType.replace('-', '_') as DocType;
    if (!DOC_TYPES.has(type)) throw new ApiError(404, 'NOT_FOUND', 'Document was not found');
    return { type, docId };
  };

  app.post('/v1/companies/:companyId/documents/:docType/:docId/link', async (req) => {
    const { type, docId } = docParams(req);
    return inCompany(req, (sql, actor) => getOrCreateLink(sql, deps, actor, type, docId));
  });

  app.delete('/v1/companies/:companyId/documents/:docType/:docId/link', async (req) => {
    const { type, docId } = docParams(req);
    return inCompany(req, (sql, actor) => revokeLink(sql, actor, type, docId));
  });

  app.post('/v1/companies/:companyId/documents/:docType/:docId/shared', async (req) => {
    const { type, docId } = docParams(req);
    return inCompany(req, (sql, actor) => recordShared(sql, actor, type, docId, (req.body as { channel?: unknown } | undefined)?.channel));
  });

  // ------------------------------------------------------------------ team

  app.get('/v1/companies/:companyId/team', async (req) => inCompany(req, (sql, actor) => listTeam(sql, deps, actor)));

  app.post('/v1/companies/:companyId/team/invitations', async (req, reply) => {
    const result = await inCompany(req, (sql, actor) => invite(sql, deps, actor, (req.body ?? {}) as Parameters<typeof invite>[3]));
    return reply.status(201).send(result);
  });

  app.delete('/v1/companies/:companyId/team/invitations/:invitationId', async (req) => {
    const { invitationId } = req.params as { invitationId: string };
    return inCompany(req, (sql, actor) => revokeInvitation(sql, actor, invitationId));
  });

  app.put('/v1/companies/:companyId/team/members/:userId', async (req) => {
    const { userId } = req.params as { userId: string };
    return inCompany(req, (sql, actor) => changeRole(sql, actor, userId, (req.body ?? {}) as { roleId?: string }));
  });

  app.delete('/v1/companies/:companyId/team/members/:userId', async (req) => {
    const { userId } = req.params as { userId: string };
    return inCompany(req, (sql, actor) => removeMember(sql, actor, userId));
  });

  // ------------------------------------------------------- more reports

  app.get('/v1/companies/:companyId/reports/balance-sheet', async (req) => {
    const q = req.query as Record<string, unknown>;
    return inCompany(req, (sql, actor) => balanceSheet(sql, deps, actor, { asOf: queryText(q.asOf) } as { asOf?: string }));
  });

  app.get('/v1/companies/:companyId/reports/cash-flow', async (req) => {
    const q = req.query as Record<string, unknown>;
    return inCompany(req, (sql, actor) => cashFlow(sql, deps, actor, { from: queryText(q.from), to: queryText(q.to) } as { from?: string; to?: string }));
  });

  app.get('/v1/companies/:companyId/reports/vat', async (req) => {
    const q = req.query as Record<string, unknown>;
    return inCompany(req, (sql, actor) => vatSummary(sql, deps, actor, { from: queryText(q.from), to: queryText(q.to) } as { from?: string; to?: string }));
  });

  app.get('/v1/companies/:companyId/accounts', async (req) => inCompany(req, (sql, actor) => listAccounts(sql, actor)));

  app.get('/v1/companies/:companyId/reports/withholding', async (req) => inCompany(req, (sql, actor) => whtCertificates(sql, actor)));

  app.post('/v1/companies/:companyId/receipts/:receiptId/certificate', async (req, reply) => {
    const { receiptId } = req.params as { receiptId: string };
    const result = await inCompany(req, (sql, actor) => recordCertificate(sql, deps, actor, receiptId, (req.body ?? {}) as { number?: string; date?: string }));
    return reply.status(201).send(result);
  });

  // ------------------------------------------------------ public (no sign-in)
  // Each runs as axyon_public, which can only call the narrow functions in migrations/0005.

  const publicRun = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_public', {}, fn);
  const publicHeaders = (reply: FastifyReply) => reply.header('x-robots-tag', 'noindex, nofollow').header('referrer-policy', 'no-referrer');

  app.get('/v1/public/documents/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    // The company's own people previewing the link don't count as the client opening it.
    // Reading never counts as a view: link previews in WhatsApp and email would inflate it.
    // The page sends a separate beacon once it has been on screen for a moment.
    const doc = await publicRun((sql) => publicDocument(sql, token, false));
    return publicHeaders(reply).send(doc);
  });

  app.post('/v1/public/documents/:token/viewed', async (req, reply) => {
    const { token } = req.params as { token: string };
    // The company's own people opening the link don't count as the client.
    if (!req.session?.mfaPassed) await publicRun((sql) => publicDocument(sql, token, true));
    return publicHeaders(reply).status(204).send();
  });

  app.get('/v1/public/documents/:token/image/:kind', async (req, reply) => {
    const { token, kind } = req.params as { token: string; kind: string };
    const img = await publicRun((sql) => publicImage(sql, token, kind));
    return publicHeaders(reply).header('content-type', img.type).header('content-disposition', 'inline').header('cache-control', 'private, max-age=3600').send(img.data);
  });

  app.post('/v1/public/documents/:token/response', async (req, reply) => {
    const { token } = req.params as { token: string };
    const result = await publicRun((sql) => publicRespondQuote(sql, token, (req.body ?? {}) as Parameters<typeof publicRespondQuote>[2], meta(req)));
    return publicHeaders(reply).send(result);
  });

  // "How did we do?": one answer for each link (services/desk-ratings.ts, migration 0061).
  app.get('/v1/public/ratings/:token', async (req, reply) =>
    publicHeaders(reply).send(await publicRun((sql) => publicRating(sql, (req.params as { token: string }).token))));
  app.post('/v1/public/ratings/:token', async (req, reply) =>
    publicHeaders(reply).send(await publicRun((sql) => publicRate(sql, (req.params as { token: string }).token, req.body))));

  app.get('/v1/public/invitations/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    const info = await invitationForJoin(deps, token);
    const s = req.session;
    return publicHeaders(reply).send({ ...info, signedInAs: s?.mfaPassed ? s.email : null });
  });

  app.post('/v1/public/invitations/:token/accept', async (req, reply) => {
    const { token } = req.params as { token: string };
    const body = (req.body ?? {}) as { name?: string; password?: string };
    // Signed in fully: join with this account. Otherwise: create the account from the invitation.
    if (req.session?.mfaPassed) {
      return publicHeaders(reply).send(await acceptAsSignedIn(deps, token, { id: req.session.userId, email: req.session.email }));
    }
    return publicHeaders(reply).status(201).send(await acceptAsNewUser(deps, token, body, clientAddress(req.ip)));
  });

  // ------------------------------------------------------- online payments

  app.get('/v1/companies/:companyId/settings/payments', async (req) => inCompany(req, (sql, actor) => getPaymentSettings(sql, deps, actor)));

  // The keys and the switch (services/payment-keys.ts): what takes the owner's code, and what is one press.
  const asOwner = (req: FastifyRequest): OwnerRequest => ({ session: fullSession(req), meta: meta(req), run: (fn) => inCompany(req, fn) });
  const settingsPath = '/v1/companies/:companyId/settings/payments';
  app.put(`${settingsPath}/paystack/keys`, async (req) => putPaystackKeys(deps, asOwner(req), (req.body ?? {}) as KeysInput));
  app.put(`${settingsPath}/paystack/state`, async (req) => inCompany(req, (sql, actor) => setPaystack(sql, deps, actor, (req.body as { to?: unknown } | undefined)?.to)));
  app.put(`${settingsPath}/paystack/invoices`, async (req) => inCompany(req, (sql, actor) => nameInvoices(sql, deps, actor, (req.body ?? {}) as { test?: unknown; trial?: unknown })));
  app.post(`${settingsPath}/paystack/live`, async (req) => goLive(deps, asOwner(req), (req.body ?? {}) as { code?: unknown }));
  app.post(`${settingsPath}/paystack/open`, async (req) => openToClients(deps, asOwner(req), (req.body ?? {}) as { code?: unknown }));
  app.put(`${settingsPath}/payout-account`, async (req) => choosePayoutAccount(deps, asOwner(req), (req.body ?? {}) as { moneyAccountId?: unknown; code?: unknown }));
  // Safaricom's own prompt: not served by any server yet (deps.ts, mpesaPrompt).
  if (deps.mpesaPrompt) app.put(`${settingsPath}/mpesa`, async (req) => inCompany(req, (sql, actor) => updateMpesa(sql, deps, actor, (req.body ?? {}) as Parameters<typeof updateMpesa>[3])));

  app.get('/v1/companies/:companyId/payments/review', async (req) => inCompany(req, (sql, actor) => paymentsToReview(sql, actor)));

  // While online payments are off on this deployment (AXYON_ONLINE_PAYMENTS), none of the routes
  // below is served: the five public pay routes, the demo checkout and both webhooks answer the
  // same 404 as any unknown address, and no payment code runs.
  if (deps.onlinePayments) registerOnlinePayments();

  registerRecurringAndMonthEnd(app, deps, inCompany);
  registerConnectionRoutes(app, deps, inCompany);
  registerContactRoutes(app, deps, inCompany);
  // The help desk (routes/desk.ts).
  registerDeskRoutes(app, deps, inCompany);
  registerDeskKnowledgeRoutes(app, inCompany);
  registerRoleRoutes(app, deps, inCompany);
  registerPayrollSettingsRoutes(app, deps, inCompany);
  // eTIMS through KRA (routes/etims.ts).
  registerEtimsRoutes(app, deps, inCompany);
  registerBankingRoutes(app, deps, inCompany);
  registerFxRoutes(app, deps, inCompany, (req, family, limit) =>
    limiter.allow(`${family}:${fullSession(req).userId}:${companyKey((req.params as { companyId: string }).companyId)}`, limit));
  registerStatementRoutes(app, deps, inCompany, (req, family, limit) =>
    limiter.allow(`${family}:${fullSession(req).userId}:${companyKey((req.params as { companyId: string }).companyId)}`, limit));
  registerMatchRoutes(app, deps, inCompany);
  registerPayoutRoutes(app, deps, inCompany);
  // The payments inbox: what waits for a person (routes/inbox.ts).
  registerInboxRoutes(app, deps, inCompany);
  registerCreditRoutes(app, deps, inCompany);
  registerStockRoutes(app, deps, inCompany);
  registerAssetRoutes(app, deps, inCompany);
  // Settings › Email and the notices on Home (routes/messages.ts).
  registerMessageRoutes(app, deps, inCompany);

  // Agents and other non-browser clients use the same rules; nothing here bypasses permissions.
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } }));

  return app;

  function registerOnlinePayments() {
    // Whoever opens the link while fully signed in here: the owner sees the test payment on the invoice they named, and no client does.
    const viewer = (req: FastifyRequest) => (req.session?.mfaPassed ? { userId: req.session.userId } : null);
    app.get('/v1/public/documents/:token/pay', async (req, reply) => {
      const { token } = req.params as { token: string };
      return publicHeaders(reply).send(await publicPayOptions(deps, token, viewer(req)));
    });

    app.post('/v1/public/documents/:token/pay/paystack', async (req, reply) => {
      const { token } = req.params as { token: string };
      return publicHeaders(reply).send(await startPaystack(deps, token, (req.body ?? {}) as { email?: unknown }, viewer(req)));
    });

    app.post('/v1/public/documents/:token/pay/paystack/verify', async (req, reply) => {
      const { token } = req.params as { token: string };
      return publicHeaders(reply).send(await verifyPaystackReturn(deps, token, (req.body as { reference?: unknown } | undefined)?.reference));
    });

    if (deps.mpesaPrompt) app.post('/v1/public/documents/:token/pay/mpesa', async (req, reply) => {
      const { token } = req.params as { token: string };
      return publicHeaders(reply).send(await startMpesa(deps, token, (req.body ?? {}) as { phone?: unknown }, allowPhone));
    });

    if (deps.mpesaPrompt) app.get('/v1/public/documents/:token/pay/mpesa/:reference', async (req, reply) => {
      const { token, reference } = req.params as { token: string; reference: string };
      return publicHeaders(reply).send(await mpesaStatus(deps, token, reference));
    });

    // Local demo checkout only (dev.ts). Never registered when real providers are in use.
    if (deps.providers.demo) {
      const demo = deps.providers.demo;
      app.post('/v1/dev/pay-demo', async (req) => {
        const reference = String((req.body as { reference?: unknown } | undefined)?.reference ?? '');
        return { ok: demo.pay(reference) };
      });
    }

    // Provider webhooks. Paystack's signature is over the exact bytes sent, so this scope keeps the raw body.
    void app.register(async (hooks) => {
      hooks.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 64 * 1024 }, (_req, body, done) => done(null, body));
      hooks.post('/v1/webhooks/paystack/:hookId', async (req, reply) => {
        const { hookId } = req.params as { hookId: string };
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const status = await paystackWebhook(deps, hookId, raw, req.headers as Record<string, string | string[] | undefined>);
        return reply.status(status).send(status === 200 ? { ok: true } : { error: { code: 'REFUSED', message: 'Refused' } });
      });
      if (deps.mpesaPrompt) hooks.post('/v1/webhooks/mpesa/:callbackToken', async (req, reply) => {
        const { callbackToken } = req.params as { callbackToken: string };
        let body: unknown = null;
        try {
          body = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8')) : null;
        } catch {
          body = null;
        }
        await mpesaCallback(deps, callbackToken, body);
        return reply.send({ ResultCode: 0, ResultDesc: 'Accepted' });
      });
    });
  }
}
