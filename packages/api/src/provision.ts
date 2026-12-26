import { randomUUID } from 'node:crypto';
import { pgDatabase, pgliteDatabase, type Database } from './db.js';
import { DEFAULT_DB_CONNECTIONS } from './db-logins.js';
import { openPools } from './db-pools.js';
import { NOT_A_TERMINAL, runProvision, terminalIo } from './provision-run.js';
import { DEFAULT_PARAMS } from './security/password.js';
import { deploymentSettingsProblems, loginSettingsProblems, startupChecksApply } from './startup.js';
import { ConfigError, tenancyFromEnv, type Tenancy } from './tenancy.js';

/**
 * One-off set-up of a private deployment: creates its one company and the owner's account.
 *
 *   npm run provision        on the server, with the API's own settings (it uses the login in
 *                            AXYON_JOINING_DATABASE_URL)
 *   npm run dev:provision    on your computer, against the development database in .axyon-dev/
 *                            (stop dev:api first: the local database allows one process)
 *
 * In the production stack the image has no npm, and the command runs in the API's container with the
 * API's own settings: `docker compose -f deploy/docker-compose.yml run --rm --no-deps api node
 * packages/api/dist/provision.js`, from a terminal, by the owner (docs/DEPLOY.md, step 12).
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

const dev = process.argv.includes('--dev');
// On a server, the same settings check as the API's start-up (startup.ts): the company is recorded
// for this owner for good, so an example domain or a stand-in left in the env file stops it here.
if (!dev && startupChecksApply(process.env)) {
  const problems = deploymentSettingsProblems(process.env);
  if (problems.length) {
    for (const p of problems) console.error(p);
    console.error('Nothing was changed.');
    process.exit(1);
  }
}

let db: Database;
let close: () => Promise<void>;
if (dev) {
  const { openDevDatabase } = await import('./dev-db.js');
  const dev = await openDevDatabase();
  db = pgliteDatabase(dev.pg);
  close = () => dev.pg.close();
} else {
  const missing = startupChecksApply(process.env) ? loginSettingsProblems(process.env) : process.env.DATABASE_URL ? [] : ['DATABASE_URL is not set.'];
  if (missing.length) {
    for (const p of missing) console.error(p);
    console.error('Run this on the server with the same settings as the API. Nothing was changed.');
    process.exit(1);
  }
  // It creates a company (axyon_joining_api) and nothing else: no other login is opened, because a pool connects
  // only when it is first needed.
  const opened = openPools(process.env, DEFAULT_DB_CONNECTIONS, { together: !startupChecksApply(process.env) });
  db = pgDatabase(opened.pools);
  close = opened.end;
}

let code = 1;
try {
  code = await runProvision(io, { db, now: () => new Date(), newId: randomUUID, passwordParams: DEFAULT_PARAMS, tenancy });
} catch (err) {
  // Never print the error itself: it could carry connection details.
  console.error('Set-up failed and nothing was changed. Check the database settings and that the migrations are applied.', err instanceof Error ? `(${err.name})` : '');
} finally {
  io.close();
  await close().catch(() => undefined);
}
process.exit(code);
