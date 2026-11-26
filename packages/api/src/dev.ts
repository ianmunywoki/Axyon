import { buildApp } from './app.js';
import { openDevDatabase } from './dev-db.js';
import { pgliteDatabase } from './db.js';
import { defaultDeps } from './deps.js';

/**
 * Local development server: the real API on an embedded PostgreSQL (PGlite) kept in .axyon-dev/,
 * so nothing needs installing. Not for production: use server.ts with a real PostgreSQL.
 *
 *   npm run dev:api      (then npm run dev:web in another terminal)
 */
const { pg, box } = await openDevDatabase();

const deps = defaultDeps(pgliteDatabase(pg), box, {
  // Plain http on localhost: the cookie cannot be Secure here. Production always sets it.
  session: { maxAgeMs: 12 * 3_600_000, idleMs: 3_600_000, secureCookie: false },
});
const app = buildApp(deps, { logger: true });
const port = Number(process.env.PORT ?? 8080);
await app.listen({ port, host: '127.0.0.1' });
console.log(`Axyon API (development) on http://127.0.0.1:${port}`);
