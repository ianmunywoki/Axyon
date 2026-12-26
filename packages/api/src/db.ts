import type pg from 'pg';

/** The slice of a SQL client the services need. Both node-postgres and PGlite fit it. */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * Database roles (see migrations/0002; axyon_worker, which can read no table, in 0027; axyon_rules, in
 * which a rule acts and every question about its author's rights is answered no, in 0065; axyon_reports, which reads the report views and writes nothing, in 0070). Every unit of work runs in one transaction under exactly
 * one of them, with the company and user set for row-level security.
 */
export type DbRole = 'axyon_app' | 'axyon_auth' | 'axyon_provisioner' | 'axyon_public' | 'axyon_worker' | 'axyon_rules' | 'axyon_reports';
const ROLES: ReadonlySet<DbRole> = new Set(['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker', 'axyon_rules', 'axyon_reports']);

export interface DbContext {
  companyId?: string;
  userId?: string;
  /** The run a rule is on (0065). Set in every transaction, so nothing is left over from the one before. */
  runId?: string;
}

export interface Database {
  run<T>(role: DbRole, ctx: DbContext, fn: (sql: Sql) => Promise<T>): Promise<T>;
}

/** Built reports: read-only, all of it from one moment, and never for long. */
const REPORTS = 'isolation level repeatable read read only';
/** How long a statement of a report may take, and the whole of its transaction, in milliseconds. */
export const REPORT_LIMITS = { statement: 5_000, transaction: 8_000, lock: 1_000 };

async function enter(sql: Sql, role: DbRole, ctx: DbContext): Promise<void> {
  if (!ROLES.has(role)) throw new Error(`Unknown database role ${String(role)}`);
  await sql.query(`set local role ${role}`);
  await sql.query(`select set_config('app.company_id', $1::text, true), set_config('app.user_id', $2::text, true), set_config('app.run_id', $3::text, true)`, [
    ctx.companyId ?? '',
    ctx.userId ?? '',
    ctx.runId ?? '',
  ]);
  if (role !== 'axyon_reports') return;
  await sql.query(
    `select set_config('statement_timeout', $1::text, true), set_config('lock_timeout', $2::text, true), set_config('idle_in_transaction_session_timeout', $3::text, true),
            set_config('max_parallel_workers_per_gather', '0', true)`,
    [String(REPORT_LIMITS.statement), String(REPORT_LIMITS.lock), String(REPORT_LIMITS.transaction)],
  );
  // PostgreSQL 17 can end a transaction for its whole length, however busy it keeps itself.
  await sql.query(`select set_config('transaction_timeout', $1::text, true) where current_setting('server_version_num')::int >= 170000`, [String(REPORT_LIMITS.transaction)]);
}

/** Some of the tables' own rules let work through when no person is set. A report always has one, and a company. */
function assertWho(role: DbRole, ctx: DbContext): void {
  if (role === 'axyon_reports' && !(ctx.companyId && ctx.userId)) throw new Error('A report runs for a person, in a company');
}

interface TransactionCapable {
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

/** PGlite (tests, local demos). */
export function pgliteDatabase(db: TransactionCapable): Database {
  return {
    run: async (role, ctx, fn) => {
      assertWho(role, ctx);
      return db.transaction(async (tx) => {
        // PGlite begins the transaction itself, so this is its first statement and not part of BEGIN.
        if (role === 'axyon_reports') await tx.query(`set transaction ${REPORTS}`);
        await enter(tx, role, ctx);
        return fn(tx);
      });
    },
  };
}

/** node-postgres pool (production). */
export function pgDatabase(pool: pg.Pool): Database {
  return {
    async run(role, ctx, fn) {
      assertWho(role, ctx);
      const client = await pool.connect();
      // The database may end a connection while it is ours (a report past its time): with nobody listening,
      // that would stop the whole process. The next query on it fails, and says so.
      let gone: Error | undefined;
      const lost = (err: Error) => { gone = err; };
      client.on('error', lost);
      try {
        await client.query(role === 'axyon_reports' ? `begin ${REPORTS}` : 'begin');
        await enter(client as unknown as Sql, role, ctx);
        const result = await fn(client as unknown as Sql);
        await client.query('commit');
        return result;
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.off('error', lost);
        // One that is gone is thrown away and not given to the next.
        client.release(gone);
      }
    },
  };
}

/** Postgres error code, when there is one (23505 = unique violation, P000x = Axyon triggers). */
export function pgCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}
