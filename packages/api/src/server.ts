import pg from 'pg';
import { buildApp } from './app.js';
import { pgDatabase } from './db.js';
import { assertSettingsMatchDatabase } from './deployment.js';
import { defaultDeps } from './deps.js';
import { parseTrustProxy, trustProxyWarning } from './security/client-address.js';
import { SecretBox } from './security/crypto.js';
import { ConfigError, describeTenancy, tenancyFromEnv, type Tenancy } from './tenancy.js';

/**
 * Production entry point.
 *   DATABASE_URL        Postgres connection. Use a login role created NOINHERIT and granted axyon_app,
 *                       axyon_auth and axyon_provisioner, so it holds no rights until the API switches role.
 *                       Never the role that owns the tables.
 *   AXYON_SECRET_KEY    32 random bytes, base64 (openssl rand -base64 32). Keep it in the host's secret store.
 *   AXYON_TRUST_PROXY   Who may say which address a request came from (X-Forwarded-For). Sign-in limits and
 *                       audit logs depend on it. Supported layout: an edge that overwrites X-Forwarded-For →
 *                       the Next.js web server → this API, with this set to the web server's address
 *                       (e.g. 127.0.0.1, or a comma-separated list of addresses or CIDR ranges; loopback,
 *                       linklocal and uniquelocal also work). A whole number trusts that many proxies,
 *                       whoever connects: only if this port can be reached through them alone. "true" trusts
 *                       every forwarded address: only if the edge replaces the header entirely.
 *                       Unset: none trusted, every request seems to come from the web server, and a warning
 *                       is logged at start-up. Anything else stops start-up with an error.
 *   AXYON_PUBLIC_URL    The https address people and payment providers reach Axyon on. The only place
 *                       the host name is set: nothing in the code names it.
 *   AXYON_DEPLOYMENT    Required: "private" (one company, public sign-up closed) or "open" (the platform).
 *                       The server does not start without it, so a missing or mistyped setting can
 *                       never open a private deployment.
 *   AXYON_ALLOWED_EMAIL_DOMAINS, AXYON_OWNER_EMAIL
 *                       Both required when private; the owner must be unset when open, and the
 *                       domains are then optional (see tenancy.ts and `npm run provision`).
 *   PORT                default 8080
 *
 * Before it listens, the server also checks its settings against the database's own record of a
 * private deployment (deployment.ts). If they disagree, or the database cannot be read, it stops.
 */
let tenancy: Tenancy;
try {
  tenancy = tenancyFromEnv(process.env, { requireKind: true });
} catch (err) {
  // A setting that is missing, blank, partial or unreadable stops the server: it never falls back to open sign-up.
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  process.exit(1);
}
const trust = process.env.AXYON_TRUST_PROXY;
// Read before the database is touched, as before: a missing or malformed key stops the server here.
const box = SecretBox.fromBase64(process.env.AXYON_SECRET_KEY);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
const db = pgDatabase(pool);
let privateCompany = false;
try {
  ({ privateCompany } = await assertSettingsMatchDatabase(db, tenancy));
} catch (err) {
  // Never print any other error itself: it could carry connection details.
  console.error(err instanceof ConfigError ? err.message : `The database could not be read, so nothing was started. Check DATABASE_URL and that the migrations are applied. ${err instanceof Error ? `(${err.name})` : ''}`);
  await pool.end().catch(() => undefined);
  process.exit(1);
}
const deps = defaultDeps(db, box, {
  session: { maxAgeMs: 12 * 3_600_000, idleMs: 3_600_000, secureCookie: process.env.NODE_ENV !== 'development' },
  tenancy,
});
const app = buildApp(deps, { logger: true, ...(trust ? { trustProxy: trust } : {}) });
const warning = trustProxyWarning(parseTrustProxy(trust), process.env.NODE_ENV !== 'development');
if (warning) app.log.warn(warning);
app.log.info(describeTenancy(tenancy));
if (tenancy.ownerEmail && !privateCompany) app.log.info('This private deployment has no company yet. Run npm run provision on the server.');

const port = Number(process.env.PORT ?? 8080);
app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void app.close().then(() => pool.end()).then(() => process.exit(0));
  });
}
