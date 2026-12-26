import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { MigrationClient } from './migrator.js';
import { terminalIo } from './provision-run.js';
import { runPlans, type PlansJob } from './services/price-list.js';
import { databaseTlsProblem, describeDatabaseUrl, placeholderProblem } from './startup.js';

/**
 * Axyon's own prices, and terms agreed with one company.
 *
 *   npm run plans -- --file prices.json            shows the list, asks, publishes it
 *   npm run plans -- --file prices.json --check    says whether the file is right; changes nothing
 *   npm run plans -- --agree terms.json            the same for one company's terms
 *
 *   MIGRATION_DATABASE_URL  the role that owns the schema (axyon_owner), as for migrations. The API's
 *                           login can't change a price, and is refused here.
 *
 * Copy deploy/prices.example.json and fill it in. Run it yourself, at a terminal (docs/DEPLOY.md).
 */
function fail(...lines: string[]): never {
  for (const l of lines) console.error(l);
  console.error('Nothing was changed.');
  process.exit(1);
}

const args = process.argv.slice(2);
const check = args.includes('--check');
const rest = args.filter((a) => a !== '--check');
const kind: PlansJob['kind'] | null = rest[0] === '--file' ? 'publish' : rest[0] === '--agree' ? 'agree' : null;
if (!kind || rest.length !== 2) fail('Say which file: --file prices.json for a price list, or --agree terms.json for one company. Add --check to change nothing.');

const url = process.env.MIGRATION_DATABASE_URL || fail('MIGRATION_DATABASE_URL is not set. It must connect as the role that owns the schema (axyon_owner), as for migrations.');
const wrong = placeholderProblem('MIGRATION_DATABASE_URL', url) ?? databaseTlsProblem('MIGRATION_DATABASE_URL', url);
if (wrong) fail(wrong);

let text: string;
try {
  text = readFileSync(rest[1]!, 'utf8');
} catch {
  fail(`The file ${rest[1]} could not be read.`);
}

const io = terminalIo(process.stdin, process.stdout);
const client = new pg.Client({ connectionString: url, application_name: 'axyon-plans', connectionTimeoutMillis: 10_000 });
let code = 1;
try {
  await client.connect();
  const db: MigrationClient = { query: (t, params) => client.query(t, params) as never, exec: (script) => client.query(script) };
  // The database decides the same thing again (app_owner_session): this only says it in words.
  const { rows } = await client.query<{ ok: boolean }>(`select current_user = (select pg_get_userbyid(relowner) from pg_class where oid = 'public.companies'::regclass) as ok`);
  if (!rows[0]?.ok) console.error(`${describeDatabaseUrl(url)} isn’t the role that owns the schema. Nothing was changed.`);
  else code = await runPlans(io, db, { kind, text, check });
} catch (err) {
  // By kind only: the error itself could carry connection details.
  console.error(`It failed and nothing was changed (${err instanceof Error ? err.name : 'Error'} ${(err as { code?: string }).code ?? ''}). Check MIGRATION_DATABASE_URL and that the migrations are applied.`);
} finally {
  io.close();
  await client.end().catch(() => undefined);
}
process.exit(code);
