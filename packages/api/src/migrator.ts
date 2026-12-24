import { createHash } from 'node:crypto';
import { migrations as migrationSources } from '@axyon/db';

/**
 * Production schema migrations (see migrate.ts for the command, docs/DEPLOY.md for when to run it).
 *
 * - Runs as the role that owns the schema (MIGRATION_DATABASE_URL), never the API's login role, and
 *   refuses a superuser or a role with BYPASSRLS: the SECURITY DEFINER functions the migrations
 *   create run as their owner, so that owner must stay an ordinary role.
 * - One migration, one transaction: the file's own BEGIN/COMMIT is replaced by the runner's, so the
 *   migration and the row that records it commit together or not at all.
 * - A Postgres advisory lock: two deploys started at once take turns; the second finds nothing to do.
 * - Each applied migration is recorded with the SHA-256 of its file. A file changed after it was
 *   applied stops everything: fix forward with a new migration, never by editing an old one.
 */

export const MIGRATIONS_TABLE = 'axyon_schema_migrations';
/** Session-level advisory lock taken for the whole run. */
const LOCK_KEY_SQL = `hashtextextended('axyon:schema-migrations', 0)`;
/**
 * Four digits, then a short name. One lower-case letter may follow the digits (0029a_ledger_guard.sql)
 * for a migration that has to run between two numbers already given out; it sorts after the plain
 * number and before the next one, in JavaScript, in the shell and in every database collation that
 * matters here, because the comparison is settled by the digits or by "_" against a letter.
 */
const NAME = /^\d{4}[a-z]?_[a-z0-9_]+\.sql$/;
/** The part that must be unique: 0029 and 0029a are two different numbers. */
const numberOf = (name: string) => name.slice(0, name.indexOf('_'));
/** By code unit, like packages/db's readdir().sort() and planMigrations' own comparisons, whatever the process's locale. */
const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export interface MigrationFile {
  name: string;
  sql: string;
  /** SHA-256 of the file's bytes, lower-case hex (the same as `sha256sum <file>`). */
  checksum: string;
}

export interface AppliedMigration {
  name: string;
  checksum: string;
}

/** Anything that runs one statement with parameters: node-postgres, PGlite, or the API's Sql. */
export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/** A single connection that can also run a script of several statements (no parameters). */
export interface MigrationClient extends Queryable {
  exec(script: string): Promise<unknown>;
}

export function checksum(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

/** The migration files shipped with this build, in order, with their checksums. */
export function loadMigrations(source: { name: string; sql: string }[] = migrationSources()): MigrationFile[] {
  const files = source.map((m) => {
    if (!NAME.test(m.name)) throw new Error(`Migration file name "${m.name}" must look like 0009_short_name.sql (or 0009a_short_name.sql)`);
    return { name: m.name, sql: m.sql, checksum: checksum(m.sql) };
  });
  const numbers = files.map((f) => numberOf(f.name));
  const repeated = numbers.filter((n, i) => numbers.indexOf(n) !== i);
  if (repeated.length) throw new Error(`Two migration files share the number ${repeated.join(', ')}`);
  return [...files].sort(byName);
}

// ------------------------------------------------------------------ plan

export interface SchemaPlan {
  applied: AppliedMigration[];
  /** In this build, not yet in the database, in order. */
  pending: MigrationFile[];
  /** Applied, but the file in this build is different. */
  changed: { name: string; recorded: string; file: string }[];
  /** In the database, not in this build (a newer version ran here). */
  unknown: string[];
  /** Pending, but numbered before a migration that is already applied. */
  outOfOrder: string[];
}

/**
 * The one way a migration goes in after a later number: it is named here, with every later
 * migration it was written to follow. 0030_w2_ground.sql, 0031_messages_out.sql and
 * 0044_desk_tickets.sql merged before 0029a_ledger_guard.sql did, so a database can hold them
 * without it. They touch nothing in common with it (0030 adds a journal source type by its
 * constraint, which 0029a never re-creates, and 0029a refuses that type until a rule is added for
 * it; 0031 is outgoing mail and notices; 0044 is the help desk and its own grants), so
 * either order ends in the same schema: tested in upgrade-backfill. A database with any other
 * later migration and no 0029a is still refused. Nothing is added to this list once 0029a has merged.
 */
const MAY_FOLLOW: Record<string, readonly string[]> = { '0029a_ledger_guard.sql': ['0030_w2_ground.sql', '0031_messages_out.sql', '0044_desk_tickets.sql'] };
function mayFollow(name: string, applied: Set<string>): boolean {
  const later = MAY_FOLLOW[name];
  return later !== undefined && [...applied].filter((a) => a > name).every((a) => later.includes(a));
}

export function planMigrations(files: MigrationFile[], applied: AppliedMigration[]): SchemaPlan {
  const byName = new Map(files.map((f) => [f.name, f]));
  const done = new Set(applied.map((a) => a.name));
  const changed = applied
    .filter((a) => byName.has(a.name) && byName.get(a.name)!.checksum !== a.checksum)
    .map((a) => ({ name: a.name, recorded: a.checksum, file: byName.get(a.name)!.checksum }));
  const unknown = applied.filter((a) => !byName.has(a.name)).map((a) => a.name).sort();
  const pending = files.filter((f) => !done.has(f.name));
  const newest = [...done].sort().at(-1);
  const outOfOrder = newest ? pending.filter((f) => f.name < newest && !mayFollow(f.name, done)).map((f) => f.name) : [];
  return { applied, pending, changed, unknown, outOfOrder };
}

/**
 * Reasons not to go on. `apply`: about to change the schema. `serve`: the API is about to start on it.
 * A database a newer build has migrated is allowed to serve (migrations are written to keep the
 * previous version working, which is what makes a rollback possible), but not to be migrated by an
 * older build.
 */
export function planProblems(plan: SchemaPlan, purpose: 'apply' | 'serve'): string[] {
  const problems: string[] = [];
  for (const c of plan.changed) {
    problems.push(
      `${c.name} has changed since it was applied (recorded sha256 ${c.recorded.slice(0, 12)}…, this build ${c.file.slice(0, 12)}…). ` +
        'Put the old file back and make the change in a new migration.',
    );
  }
  if (plan.outOfOrder.length) {
    problems.push(
      `${plan.outOfOrder.join(', ')} ${plan.outOfOrder.length === 1 ? 'is' : 'are'} not applied but numbered before ` +
        `${plan.applied.map((a) => a.name).sort().at(-1)}, which is. Renumber ${plan.outOfOrder.length === 1 ? 'it' : 'them'} after the newest applied migration.`,
    );
  }
  if (purpose === 'apply' && plan.unknown.length && plan.pending.length) {
    problems.push(
      `The database has migrations this build doesn't know (${plan.unknown.join(', ')}): it was migrated by a newer version. ` +
        'Deploy that version or a later one; an older build must not migrate it.',
    );
  }
  if (purpose === 'serve' && plan.pending.length) {
    problems.push(
      `The database schema is behind this build: ${plan.pending.map((p) => p.name).join(', ')} not applied. ` +
        'Run the migrations first (npm run migrate, or the migrate service).',
    );
  }
  return problems;
}

/** What has been applied, or null when the runner has never run on this database. */
export async function readApplied(sql: Queryable): Promise<AppliedMigration[] | null> {
  const { rows } = await sql.query<{ present: boolean }>(`select to_regclass($1) is not null as present`, [`public.${MIGRATIONS_TABLE}`]);
  if (!rows[0]?.present) return null;
  return (await sql.query<AppliedMigration>(`select name, checksum from public.${MIGRATIONS_TABLE} order by name`)).rows;
}

// ------------------------------------------------------------------ transactions

const LEADING_BEGIN = /^((?:\s|--[^\n]*(?:\n|$))*)begin\s*;/i;
const TRAILING_COMMIT = /commit\s*;((?:\s|--[^\n]*(?:\n|$))*)$/i;
/** Transaction control at the start of a line: it would end the runner's transaction early. */
const INNER_CONTROL = /^[ \t]*(begin\s*;|start\s+transaction\b|commit\b|rollback\b|end\s+transaction\b|abort\b|savepoint\b|release\s+savepoint\b|prepare\s+transaction\b)/im;

/**
 * The statements of a migration without the file's own BEGIN; … COMMIT; around them (files written
 * for `psql -f` have them; the runner supplies its own transaction). Anything else that would end a
 * transaction is refused, since the migration and its record must commit together.
 */
export function transactionBody(name: string, sql: string): string {
  const begins = LEADING_BEGIN.test(sql);
  const commits = TRAILING_COMMIT.test(sql);
  if (begins !== commits) {
    throw new Error(`${name} ${begins ? 'starts with BEGIN but does not end with COMMIT' : 'ends with COMMIT but does not start with BEGIN'}`);
  }
  const body = begins ? sql.replace(LEADING_BEGIN, '$1').replace(TRAILING_COMMIT, '$1') : sql;
  const inner = INNER_CONTROL.exec(body);
  if (inner) {
    throw new Error(
      `${name} has its own transaction control ("${inner[1]!.trim()}"). A migration runs in one transaction that the runner ` +
        'opens and commits; split it into separate migrations instead. (Statements that cannot run in a transaction, ' +
        'such as CREATE INDEX CONCURRENTLY, are not supported.)',
    );
  }
  return body;
}

// ------------------------------------------------------------------ apply

export interface ApplyOptions {
  files?: MigrationFile[];
  log?: (line: string) => void;
  /** How long a migration may wait for a table lock before it gives up (and is rolled back). */
  lockTimeoutMs?: number;
  /** How long to wait for another run to finish before giving up. */
  waitForRunMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ApplyResult {
  applied: string[];
  plan: SchemaPlan;
}

/** Who is connected, and whether that role may own the schema. */
async function ownerProblems(client: Queryable): Promise<{ user: string; problems: string[] }> {
  const { rows } = await client.query<{ user: string; rolsuper: boolean; rolbypassrls: boolean }>(
    `select current_user as user, r.rolsuper, r.rolbypassrls from pg_roles r where r.rolname = current_user`,
  );
  const me = rows[0];
  if (!me) return { user: '?', problems: ['Could not read the connected role from pg_roles.'] };
  const problems: string[] = [];
  if (me.rolsuper) {
    problems.push(
      `Connected as ${me.user}, a superuser. Migrations must run as the schema's owner role (axyon_owner in docs/DEPLOY.md), ` +
        'an ordinary role: the functions they create run with their owner’s rights.',
    );
  }
  if (me.rolbypassrls) problems.push(`Connected as ${me.user}, which has BYPASSRLS. The owner role must not: ALTER ROLE ${me.user} NOBYPASSRLS.`);
  return { user: me.user, problems };
}

async function takeLock(client: Queryable, opts: Required<Pick<ApplyOptions, 'waitForRunMs' | 'sleep' | 'log'>>): Promise<void> {
  const started = Date.now();
  let told = false;
  for (;;) {
    const { rows } = await client.query<{ ok: boolean }>(`select pg_try_advisory_lock(${LOCK_KEY_SQL}) as ok`);
    if (rows[0]?.ok) return;
    if (Date.now() - started >= opts.waitForRunMs) {
      throw new Error(`Another migration run still holds the lock after ${Math.round(opts.waitForRunMs / 1000)} s. Check for a stuck deploy, then try again.`);
    }
    if (!told) opts.log('Another migration run is in progress; waiting for it to finish…');
    told = true;
    await opts.sleep(1000);
  }
}

/** Apply every pending migration, in order, each in its own transaction, under the advisory lock. */
export async function applyMigrations(client: MigrationClient, options: ApplyOptions = {}): Promise<ApplyResult> {
  const files = options.files ?? loadMigrations();
  const log = options.log ?? ((line: string) => console.log(line));
  const lockTimeoutMs = options.lockTimeoutMs ?? 30_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const owner = await ownerProblems(client);
  if (owner.problems.length) throw new MigrationRefused(owner.problems);

  // Objects go in public whatever the role's own search_path says.
  await client.query(`select set_config('search_path', 'public', false)`);
  await takeLock(client, { waitForRunMs: options.waitForRunMs ?? 10 * 60_000, sleep, log });
  try {
    await client.exec(`
      create table if not exists public.${MIGRATIONS_TABLE} (
        name         text primary key,
        checksum     text not null check (checksum ~ '^[0-9a-f]{64}$'),
        applied_at   timestamptz not null default now(),
        applied_by   text not null default current_user,
        duration_ms  int not null check (duration_ms >= 0)
      );
      revoke all on public.${MIGRATIONS_TABLE} from public;
    `);
    // Read only after taking the lock: a run that finished while we waited has changed the answer.
    const plan = planMigrations(files, (await readApplied(client)) ?? []);
    const problems = planProblems(plan, 'apply');
    if (problems.length) throw new MigrationRefused(problems);
    if (plan.unknown.length) log(`Note: the database also has ${plan.unknown.join(', ')}, from a newer build. Nothing to apply from this one.`);

    log(`${plan.applied.length} applied, ${plan.pending.length} pending.`);
    const applied: string[] = [];
    for (const m of plan.pending) {
      const body = transactionBody(m.name, m.sql);
      const started = Date.now();
      await client.query('begin');
      try {
        await client.query(`select set_config('lock_timeout', $1, true), set_config('axyon.migration', $2, true)`, [`${lockTimeoutMs}ms`, m.name]);
        await client.exec(body);
        // A COMMIT hidden in the file would have ended our transaction and with it this setting.
        const still = await client.query<{ v: string | null }>(`select current_setting('axyon.migration', true) as v`);
        if (still.rows[0]?.v !== m.name) {
          throw new Error(`${m.name} ended the runner's transaction part-way. The database may be partly changed: check it before going on.`);
        }
        await client.query(`insert into public.${MIGRATIONS_TABLE} (name, checksum, duration_ms) values ($1, $2, $3)`, [m.name, m.checksum, Date.now() - started]);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`${m.name} failed and was rolled back; nothing from it was kept. ${reason}`, { cause: err });
      }
      applied.push(m.name);
      log(`Applied ${m.name} in ${Date.now() - started} ms (sha256 ${m.checksum.slice(0, 12)}…)`);
    }

    // The API checks the schema at start-up as axyon_auth (its login role holds no rights of its own).
    await client.exec(`
      do $$ begin
        if exists (select 1 from pg_roles where rolname = 'axyon_auth') then
          grant select on public.${MIGRATIONS_TABLE} to axyon_auth;
        end if;
      end $$;
    `);
    return { applied, plan };
  } finally {
    await client.query(`select pg_advisory_unlock(${LOCK_KEY_SQL})`).catch(() => undefined);
  }
}

/** Refused before anything was changed; each line says what to do. */
export class MigrationRefused extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('\n'));
    this.name = 'MigrationRefused';
  }
}
