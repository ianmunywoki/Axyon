import pg from 'pg';
import { buildApp } from './app.js';
import { pgDatabase } from './db.js';
import { defaultDeps } from './deps.js';
import { SecretBox } from './security/crypto.js';

/**
 * Production entry point.
 *   DATABASE_URL        Postgres connection. Use a login role created NOINHERIT and granted axyon_app,
 *                       axyon_auth and axyon_provisioner, so it holds no rights until the API switches role.
 *                       Never the role that owns the tables.
 *   AXYON_SECRET_KEY    32 random bytes, base64 (openssl rand -base64 32). Keep it in the host's secret store.
 *   AXYON_TRUST_PROXY   How many proxies sit in front (e.g. 1), or their address. Unset: none trusted.
 *   PORT                default 8080
 */
const trust = process.env.AXYON_TRUST_PROXY;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
const deps = defaultDeps(pgDatabase(pool), SecretBox.fromBase64(process.env.AXYON_SECRET_KEY), {
  session: { maxAgeMs: 12 * 3_600_000, idleMs: 3_600_000, secureCookie: process.env.NODE_ENV !== 'development' },
});
const app = buildApp(deps, { logger: true, ...(trust ? { trustProxy: /^\d+$/.test(trust) ? Number(trust) : trust } : {}) });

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
