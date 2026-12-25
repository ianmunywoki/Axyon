import pg from 'pg';
import { buildApp } from './app.js';
import { pgDatabase, pgPortalDatabase } from './db.js';
import { assertSettingsMatchDatabase } from './deployment.js';
import { defaultDeps } from './deps.js';
import { parseTrustProxy, trustProxyWarning } from './security/client-address.js';
import { SecretBox } from './security/crypto.js';
import { usePasswordThreads } from './security/password-pool.js';
import { signInLimits, signInThrottle } from './security/throttle.js';
import { ConfigError, describeTenancy, tenancyFromEnv, type Tenancy } from './tenancy.js';
import { describeOnlinePayments, onlinePaymentsFromEnv } from './online-payments.js';
import { portalLoginProblems, portalProblems } from './portal-checks.js';
import { registerStandardJobs } from './jobs.js';
import { describeWorker, startWorker, workerFromEnv } from './worker.js';
import { checkEnvironment, clientAddressWatch, databaseRoleProblems, dbConnectionsFromEnv, describeDatabaseUrl, memoryWarnings, passwordThreadsFromEnv, PORTAL_DB_CONNECTIONS, portalFromEnv,  schemaState, startupChecksApply, temporaryTableProblems } from './startup.js';

/**
 * Production entry point.
 *   DATABASE_URL        Postgres connection. Use a login role created NOINHERIT and granted axyon_app,
 *                       axyon_auth, axyon_provisioner, axyon_public and axyon_worker, so it holds no rights until the
 *                       API switches role. Never the role that owns the tables (that one is only for
 *                       MIGRATION_DATABASE_URL, given to the migrate job alone). See docs/DEPLOY.md.
 *   AXYON_SECRET_KEY    32 random bytes, base64 (openssl rand -base64 32). Keep it in the host's secret store.
 *   AXYON_PUBLIC_URL    The public https address people and payment providers reach Axyon on: payment
 *                       return pages and M-Pesa callbacks are built on it. The only place the host name
 *                       is set: nothing in the code names it.
 *   AXYON_TRUST_PROXY   Who may say which address a request came from (X-Forwarded-For). Sign-in limits and
 *                       audit logs depend on it. Supported layout: an edge that overwrites X-Forwarded-For →
 *                       the Next.js web server → this API, with this set to the web server's address
 *                       (e.g. 127.0.0.1, or a comma-separated list of addresses or CIDR ranges; loopback,
 *                       linklocal and uniquelocal also work). A whole number trusts that many proxies,
 *                       whoever connects: only if this port can be reached through them alone. "true" trusts
 *                       every forwarded address: only if the edge replaces the header entirely.
 *                       Unset: none trusted, every request seems to come from the web server, and a warning
 *                       is logged at start-up. Anything else stops start-up with an error.
 *   AXYON_DEPLOYMENT    Required: "private" (one company, public sign-up closed) or "open" (the platform).
 *                       The server does not start without it, so a missing or mistyped setting can
 *                       never open a private deployment.
 *   AXYON_ALLOWED_EMAIL_DOMAINS, AXYON_OWNER_EMAIL
 *                       Both required when private; the owner must be unset when open, and the
 *                       domains are then optional (see tenancy.ts and `npm run provision`).
 *   AXYON_ONLINE_PAYMENTS
 *                       "on" lets clients pay online (Paystack, the M-Pesa prompt). Unset or "off": the public
 *                       pay routes and both webhooks are not served, and provider keys can't be saved.
 *                       Anything else stops start-up (online-payments.ts).
 *   AXYON_WORKER        "off" stops this process running background jobs (repeating invoice drafts, the sweep of
 *                       open online payments).
 *                       Unset or "on": it runs them; with several API processes, the database lets one run a
 *                       job at a time. Anything else stops start-up (worker.ts).
 *   AXYON_DB_CONNECTIONS
 *                       Database connections to open at most, 2 to 50. Unset: 10. Anything else stops start-up.
 *                       Each one can hold about 50 MB in PostgreSQL (docs/DEPLOY.md, "Memory").
 *   AXYON_PASSWORD_THREADS
 *                       Password checks that run at once, 1 to 8. Unset: 2. Anything else stops start-up. Each takes
 *                       128 MB while it runs; four times as many may be running or waiting (security/throttle.ts).
 *   AXYON_PORTAL        "on" serves the client portal. Unset or "off": none of its routes exists. Anything else stops
 *                       start-up.
 *   AXYON_PORTAL_DATABASE_URL
 *                       The portal's own database login (axyon_portal_api). Needed when the portal is on, and
 *                       looked at only then: the portal never runs on the login staff's requests use.
 *   PORT                default 8080
 *
 * Before it listens, in this order, each saying why it stops:
 *   1. The deployment settings (tenancy.ts), everywhere: anything that is not clearly one of the two
 *      kinds stops it, and nothing falls back to open sign-up.
 *   2. The start-up checks (startup.ts), below.
 *   3. The settings against the database's own record of a private deployment (deployment.ts),
 *      everywhere. If they disagree, or the database cannot be read, it stops.
 *
 * Unless NODE_ENV is development or test (a typo, "staging" or no NODE_ENV at all gets the checks), the
 * API refuses to start, saying why, when: DATABASE_URL or AXYON_SECRET_KEY is missing or malformed, or
 * the database is remote without sslmode=verify-full; AXYON_PUBLIC_URL isn't a bare https address;
 * AXYON_PAYMENTS_DEMO is set; AXYON_TRUST_PROXY would let a client name its own address (true, a hop
 * count, a huge range) without AXYON_TRUST_PROXY_ACKNOWLEDGED=yes; AXYON_OWNER_EMAIL or
 * AXYON_ALLOWED_EMAIL_DOMAINS holds a stand-in or a domain kept for examples (example.com, .test …),
 * which tenancy.ts allows for development and the tests; the database role is a superuser, has
 * BYPASSRLS (or similar powers), inherits the API roles' rights, can switch to any other role, owns or
 * may create anything, or holds rights of its own; anything in the schema belongs to another role, a
 * superuser or a BYPASSRLS role; or the schema has migrations pending (or changed since applied).
 */
// 1. The deployment settings.
let tenancy: Tenancy;
let onlinePayments: boolean;
let worker: boolean;
let dbConnections: number;
let passwordThreads: number;
let portalOn: boolean;
try {
  tenancy = tenancyFromEnv(process.env, { requireKind: true });
  onlinePayments = onlinePaymentsFromEnv(process.env);
  worker = workerFromEnv(process.env);
  dbConnections = dbConnectionsFromEnv(process.env);
  passwordThreads = passwordThreadsFromEnv(process.env);
  portalOn = portalFromEnv(process.env);
} catch (err) {
  // A setting that is missing, blank, partial or unreadable stops the server: it never falls back to open sign-up.
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  process.exit(1);
}
usePasswordThreads(passwordThreads);
const checked = startupChecksApply(process.env);

function refuseToStart(problems: string[]): never {
  console.error(`Axyon API will not start (NODE_ENV=${process.env.NODE_ENV ?? 'unset'}):`);
  for (const p of problems) console.error(`  - ${p}`);
  console.error('See docs/DEPLOY.md.');
  process.exit(1);
}

// 2. The start-up checks: the settings first, then (once connected) the database role and the schema.
const warnings: string[] = [];
if (checked) {
  const env = checkEnvironment(process.env);
  if (env.problems.length) refuseToStart(env.problems);
  warnings.push(...env.warnings);
}

const trust = process.env.AXYON_TRUST_PROXY;
// Read before the database is touched: a missing or malformed key stops the server here.
const box = SecretBox.fromBase64(process.env.AXYON_SECRET_KEY);
// A connection that can't be had in ten seconds is an error to report, never a request that hangs.
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: dbConnections, connectionTimeoutMillis: 10_000, application_name: 'axyon-api' });
// An idle connection that drops (database restart) must not take the process down with it.
pool.on('error', (err) => console.error('Database connection lost:', err.message));
const db = pgDatabase(pool);
// The client portal's own login and its own few connections, so that outsiders can't take the staff's.
const portalUrl = portalOn ? process.env.AXYON_PORTAL_DATABASE_URL : undefined;
const portalPool = portalUrl ? new pg.Pool({ connectionString: portalUrl, max: PORTAL_DB_CONNECTIONS, connectionTimeoutMillis: 5_000, application_name: 'axyon-portal' }) : null;
portalPool?.on('error', (err) => console.error('Portal database connection lost:', err.message));
const endPools = () => Promise.all([pool.end(), portalPool?.end()]);

const notes: string[] = [];
if (checked) {
  const problems: string[] = [];
  try {
    problems.push(...(await databaseRoleProblems(pool)));
    problems.push(...(await temporaryTableProblems(pool)));
    problems.push(...(await portalProblems(pool)));
    if (portalPool) problems.push(...(await portalLoginProblems(portalPool)));
    const schema = await schemaState(db);
    problems.push(...schema.problems);
    notes.push(...schema.notes);
    if (!problems.length) notes.push(`Start-up checks passed: ${describeDatabaseUrl(process.env.DATABASE_URL!)}, schema at ${schema.newest ?? '(none)'}.`);
  } catch (err) {
    problems.push(`Could not check ${describeDatabaseUrl(process.env.DATABASE_URL!)}: ${(err as Error).message}`);
  }
  if (problems.length) {
    await endPools().catch(() => undefined);
    refuseToStart(problems);
  }
}

// 3. The settings against the database's own record.
let privateCompany = false;
try {
  ({ privateCompany } = await assertSettingsMatchDatabase(db, tenancy));
} catch (err) {
  // Never print any other error itself: it could carry connection details.
  console.error(err instanceof ConfigError ? err.message : `The database could not be read, so nothing was started. Check DATABASE_URL and that the migrations are applied. ${err instanceof Error ? `(${err.name})` : ''}`);
  await endPools().catch(() => undefined);
  process.exit(1);
}
// The database made private while this API runs with open settings (a sign-up finds it out): stop,
// so that it is started again with the settings that match (deployment.ts then checks them).
let stopping = false;
const deps = defaultDeps(db, box, {
  signInThrottle: signInThrottle(() => new Date(), signInLimits(passwordThreads)),
  session: { maxAgeMs: 12 * 3_600_000, idleMs: 3_600_000, secureCookie: process.env.NODE_ENV !== 'development' },
  tenancy,
  settingsMismatch: (message) => {
    if (stopping) return;
    stopping = true;
    app.log.error(message);
    void app.close().then(endPools).catch(() => undefined).finally(() => process.exit(1));
  },
  onlinePayments,
  ...(portalPool ? { portal: pgPortalDatabase(portalPool) } : {}),
});
const app = buildApp(deps, { logger: true, ...(trust ? { trustProxy: trust } : {}) });
// First, which rules are in force; then what the checks found.
app.log.info(describeTenancy(tenancy));
app.log.info(describeOnlinePayments(onlinePayments));
app.log.info(describeWorker(worker));
if (portalOn && !portalPool) app.log.warn('AXYON_PORTAL is on, but AXYON_PORTAL_DATABASE_URL is not set: the client portal is not served.');
if (tenancy.ownerEmail && !privateCompany) {
  app.log.info('This private deployment has no company yet. Its owner creates it with npm run provision, on the server at a terminal (docs/DEPLOY.md, step 12).');
}
for (const note of notes) app.log.info(note);
for (const w of warnings) app.log.warn(`SECURITY WARNING: ${w}`);
if (checked) {
  // Linux's own figure for this container; without a ceiling it is nothing, or more than any server has.
  const ceiling = Math.round(process.constrainedMemory() / 1_048_576);
  for (const w of memoryWarnings(process.env, ceiling > 0 && ceiling < 1_048_576 ? ceiling : null)) app.log.warn(`MEMORY WARNING: ${w}`);
}
const warning = trustProxyWarning(parseTrustProxy(trust), process.env.NODE_ENV !== 'development');
if (warning) app.log.warn(warning);
if (checked) {
  // Real client addresses are what sign-in limits and audit logs depend on: say so if they stop arriving.
  const watch = clientAddressWatch((message) => app.log.warn(message));
  app.addHook('onRequest', async (req) => watch(req.ip, req.url));
}

const port = Number(process.env.PORT ?? 8080);
app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});

// The background worker (worker.ts), the one scheduler: repeating invoice drafts on their dates (with a
// catch-up pass now for any missed while stopped) and the sweep of open online payments. One runner
// per job across every API process, by a lease in the database.
registerStandardJobs();
const stopWorker = worker ? startWorker(deps, { info: (m) => app.log.info(m), error: (m) => app.log.error(m) }) : () => undefined;

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopWorker();
    void app.close().then(endPools).then(() => process.exit(0));
  });
}
