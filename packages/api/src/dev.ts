import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { buildApp } from './app.js';
import { pgliteDatabase } from './db.js';
import { defaultDeps } from './deps.js';
import { SecretBox } from './security/crypto.js';

/**
 * Local development server: the real API on an embedded PostgreSQL (PGlite) kept in .axyon-dev/,
 * so nothing needs installing. Not for production: use server.ts with a real PostgreSQL.
 *
 *   npm run dev:api      (then npm run dev:web in another terminal)
 */
const dir = resolve(process.env.AXYON_DEV_DIR ?? '.axyon-dev');
mkdirSync(dir, { recursive: true });

const keyFile = join(dir, 'secret.key');
if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString('base64'), { mode: 0o600 });

const fresh = !existsSync(join(dir, 'db', 'PG_VERSION'));
const pg = new PGlite(join(dir, 'db'));
if (fresh) {
  for (const m of migrations()) await pg.exec(m.sql);
  console.log('Created a new development database in', dir);
} else {
  const applied = await pg.query<{ n: number }>(`select count(*)::int as n from pg_tables where tablename = 'invoices'`);
  if (applied.rows[0]?.n === 0) for (const m of migrations().slice(1)) await pg.exec(m.sql);
}

const deps = defaultDeps(pgliteDatabase(pg), SecretBox.fromBase64(readFileSync(keyFile, 'utf8').trim()), {
  // Plain http on localhost: the cookie cannot be Secure here. Production always sets it.
  session: { maxAgeMs: 12 * 3_600_000, idleMs: 3_600_000, secureCookie: false },
});
const app = buildApp(deps, { logger: true });
const port = Number(process.env.PORT ?? 8080);
await app.listen({ port, host: '127.0.0.1' });
console.log(`Axyon API (development) on http://127.0.0.1:${port}`);
