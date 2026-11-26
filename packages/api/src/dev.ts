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

const pg = new PGlite(join(dir, 'db'));
// Apply any migrations this development database hasn't had yet, in order.
await pg.exec(`create table if not exists axyon_dev_migrations (name text primary key, applied_at timestamptz not null default now())`);
const done = new Set((await pg.query<{ name: string }>(`select name from axyon_dev_migrations`)).rows.map((r) => r.name));
if (done.size === 0) {
  // Databases made before this list existed already have the first migrations.
  const has = async (t: string) => (await pg.query<{ n: number }>(`select count(*)::int as n from pg_tables where tablename = $1`, [t])).rows[0]!.n > 0;
  for (const [name, table] of [['0001_foundation.sql', 'journal_entries'], ['0002_auth_and_documents.sql', 'invoices'], ['0003_company_settings.sql', 'company_branding']] as const) {
    if (await has(table)) {
      await pg.query(`insert into axyon_dev_migrations (name) values ($1)`, [name]);
      done.add(name);
    }
  }
}
for (const m of migrations()) {
  if (done.has(m.name)) continue;
  await pg.exec(m.sql);
  await pg.query(`insert into axyon_dev_migrations (name) values ($1)`, [m.name]);
  console.log('Applied', m.name);
}

const deps = defaultDeps(pgliteDatabase(pg), SecretBox.fromBase64(readFileSync(keyFile, 'utf8').trim()), {
  // Plain http on localhost: the cookie cannot be Secure here. Production always sets it.
  session: { maxAgeMs: 12 * 3_600_000, idleMs: 3_600_000, secureCookie: false },
});
const app = buildApp(deps, { logger: true });
const port = Number(process.env.PORT ?? 8080);
await app.listen({ port, host: '127.0.0.1' });
console.log(`Axyon API (development) on http://127.0.0.1:${port}`);
