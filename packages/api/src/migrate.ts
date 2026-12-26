import pg from 'pg';
import { applyMigrations, loadMigrations, MigrationRefused, planMigrations, planProblems, readApplied, type MigrationClient, type MigrationFile } from './migrator.js';
import { DB_LOGINS } from './db-logins.js';
import { databaseTlsProblem, describeDatabaseUrl, placeholderProblem } from './startup.js';

/**
 * Production migrations.
 *
 *   node packages/api/dist/migrate.js            apply what is pending (npm run migrate)
 *   node packages/api/dist/migrate.js --check    change nothing; exit 1 if anything is pending or wrong
 *
 *   MIGRATION_DATABASE_URL     the role that owns the schema (axyon_owner), never the API's login role.
 *                              --check may use AXYON_AUTH_DATABASE_URL (the login that may read the list) instead.
 *   MIGRATION_LOCK_TIMEOUT_MS  how long one migration may wait for a table lock (default 30000), so a
 *                              migration never queues behind a long request and stalls the API.
 *
 * What it prints never includes a password.
 */

function fail(lines: string[]): never {
  console.error('Axyon migrations stopped:');
  for (const line of lines) console.error(`  - ${line}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const check = args.includes('--check');
const unknownArgs = args.filter((a) => a !== '--check');
if (unknownArgs.length) fail([`Unknown option ${unknownArgs.join(' ')}. Use no option to apply, or --check.`]);

const migrationUrl = process.env.MIGRATION_DATABASE_URL || undefined;
const url =
  migrationUrl ??
  (check ? process.env.AXYON_AUTH_DATABASE_URL || process.env.DATABASE_URL || undefined : undefined) ??
  fail([
    check
      ? 'Set MIGRATION_DATABASE_URL (the schema owner) or AXYON_AUTH_DATABASE_URL (the API’s sign-in login) to check the schema.'
      : 'MIGRATION_DATABASE_URL is not set. It must connect as the role that owns the schema (axyon_owner), not the API’s login role.',
  ]);
const urlName = migrationUrl ? 'MIGRATION_DATABASE_URL' : process.env.AXYON_AUTH_DATABASE_URL ? 'AXYON_AUTH_DATABASE_URL' : 'DATABASE_URL';
const placeholder = placeholderProblem(urlName, url);
if (placeholder) fail([placeholder]);
const tls = databaseTlsProblem(urlName, url);
if (tls) fail([tls]);
for (const l of check ? [] : DB_LOGINS) if (process.env[l.url] && sameLogin(process.env[l.url]!, url)) {
  fail([`MIGRATION_DATABASE_URL and ${l.url} use the same login. Migrations run as the schema owner; the API never does.`]);
}

const lockTimeoutMs = Number(process.env.MIGRATION_LOCK_TIMEOUT_MS ?? 30_000);
if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1000) fail(['MIGRATION_LOCK_TIMEOUT_MS must be a whole number of milliseconds, at least 1000.']);

const files: MigrationFile[] = (() => {
  try {
    return loadMigrations();
  } catch (err) {
    return fail([err instanceof Error ? err.message : String(err)]);
  }
})();

const where = describeDatabaseUrl(url);
const client = await connect(url);
const migrationClient: MigrationClient = {
  query: (text, params) => client.query(text, params) as never,
  // No parameters: node-postgres sends it as one simple query, so a script of statements is allowed.
  exec: (script) => client.query(script),
};

try {
  console.log(`Axyon migrations: ${where}; ${files.length} in this build.`);
  if (check) {
    // The API's login role holds no rights until it switches role; axyon_auth may read the list.
    const applied = migrationUrl ? await readApplied(migrationClient) : await asRole(client, 'axyon_auth', () => readApplied(migrationClient));
    const plan = planMigrations(files, applied ?? []);
    if (plan.unknown.length) console.log(`Note: the database also has ${plan.unknown.join(', ')}, from a newer build.`);
    const problems = planProblems(plan, 'serve');
    if (problems.length) throw new MigrationRefused(problems);
    console.log(`Up to date: ${plan.applied.length} applied, none pending.`);
  } else {
    const { applied } = await applyMigrations(migrationClient, { files, lockTimeoutMs });
    console.log(
      applied.length
        ? `Done: applied ${applied.length} migration${applied.length === 1 ? '' : 's'}. The schema is up to date.`
        : 'Nothing to apply. The schema is up to date.',
    );
  }
  await client.end();
} catch (err) {
  await client.end().catch(() => undefined);
  fail(err instanceof MigrationRefused ? err.problems : [err instanceof Error ? err.message : String(err)]);
}

/** The database may still be starting (a fresh container): a few tries, then give up. */
async function connect(connectionString: string): Promise<pg.Client> {
  for (let attempt = 1; ; attempt++) {
    // A pg.Client can't be reused after a failed connect.
    const c = new pg.Client({ connectionString, application_name: check ? 'axyon-migrate-check' : 'axyon-migrate', connectionTimeoutMillis: 10_000 });
    // What a migration has to say about the data it met (0030 counts clients it had to treat apart). Never notices, which are only noise.
    c.on('notice', (n) => { if (n.severity === 'WARNING') console.warn(n.message); });
    try {
      await c.connect();
      return c;
    } catch (err) {
      await c.end().catch(() => undefined);
      const code = (err as { code?: string }).code;
      const transient = code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === '57P03';
      if (!transient || attempt >= 10) return fail([`Could not connect to ${where}: ${(err as Error).message}`]);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function asRole<T>(c: pg.Client, role: 'axyon_auth', fn: () => Promise<T>): Promise<T> {
  await c.query('begin');
  try {
    await c.query(`set local role ${role}`);
    const result = await fn();
    await c.query('commit');
    return result;
  } catch (err) {
    await c.query('rollback').catch(() => undefined);
    throw err;
  }
}

/** Same user on the same server and database. */
function sameLogin(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return decodeURIComponent(x.username) === decodeURIComponent(y.username) && x.hostname === y.hostname && x.port === y.port && x.pathname === y.pathname;
  } catch {
    return false;
  }
}
