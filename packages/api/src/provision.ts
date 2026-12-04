import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { pgDatabase, pgliteDatabase, type Database } from './db.js';
import { NOT_A_TERMINAL, runProvision, terminalIo } from './provision-run.js';
import { DEFAULT_PARAMS } from './security/password.js';
import { ConfigError, tenancyFromEnv, type Tenancy } from './tenancy.js';

/**
 * One-off set-up of a private deployment: creates its one company and the owner's account.
 *
 *   npm run provision        on the server, against DATABASE_URL (the same login role as the API)
 *   npm run dev:provision    on your computer, against the development database in .axyon-dev/
 *                            (stop dev:api first: the local database allows one process)
 *
 * Needs AXYON_DEPLOYMENT=private, AXYON_OWNER_EMAIL and AXYON_ALLOWED_EMAIL_DOMAINS, set exactly as
 * for the API. It asks for the company name, the KRA PIN, the owner's name and a password. Run it
 * yourself at a terminal: the password is typed at the prompt and is not shown. Piped or redirected
 * input is refused before anything is read or opened.
 *
 * It refuses to run twice: once the deployment has a company, nothing is changed.
 */

// Before the settings, the database or anything else: this command reads a password, so it runs
// only where a person types it. Nothing is read from a pipe, and nothing is opened or created.
const io = terminalIo(process.stdin, process.stdout);
if (!io.interactive) {
  console.error(NOT_A_TERMINAL);
  process.exit(1);
}

let tenancy: Tenancy;
try {
  tenancy = tenancyFromEnv(process.env);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  process.exit(1);
}

let db: Database;
let close: () => Promise<void>;
if (process.argv.includes('--dev')) {
  const { openDevDatabase } = await import('./dev-db.js');
  const dev = await openDevDatabase();
  db = pgliteDatabase(dev.pg);
  close = () => dev.pg.close();
} else {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Run this on the server with the same settings as the API.');
    process.exit(1);
  }
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  db = pgDatabase(pool);
  close = () => pool.end();
}

let code = 1;
try {
  code = await runProvision(io, { db, now: () => new Date(), newId: randomUUID, passwordParams: DEFAULT_PARAMS, tenancy });
} catch (err) {
  // Never print the error itself: it could carry connection details.
  console.error('Set-up failed and nothing was changed. Check DATABASE_URL and that the migrations are applied.', err instanceof Error ? `(${err.name})` : '');
} finally {
  io.close();
  await close().catch(() => undefined);
}
process.exit(code);
