import type pg from 'pg';

/** The slice of a SQL client the services need. Both node-postgres and PGlite fit it. */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * Database roles (see migrations/0002; axyon_worker, which can read no table, in 0027). Every unit of work runs in one transaction under exactly
 * one of them, with the company and user set for row-level security.
 */
export type DbRole = 'axyon_app' | 'axyon_auth' | 'axyon_provisioner' | 'axyon_public' | 'axyon_worker';
const ROLES: ReadonlySet<DbRole> = new Set(['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker']);

export interface DbContext {
  companyId?: string;
  userId?: string;
}

export interface Database {
  run<T>(role: DbRole, ctx: DbContext, fn: (sql: Sql) => Promise<T>): Promise<T>;
}

async function enter(sql: Sql, role: DbRole, ctx: DbContext): Promise<void> {
  if (!ROLES.has(role)) throw new Error(`Unknown database role ${String(role)}`);
  await sql.query(`set local role ${role}`);
  await sql.query(`select set_config('app.company_id', $1::text, true), set_config('app.user_id', $2::text, true)`, [
    ctx.companyId ?? '',
    ctx.userId ?? '',
  ]);
}

interface TransactionCapable {
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

/** PGlite (tests, local demos). */
export function pgliteDatabase(db: TransactionCapable): Database {
  return {
    run: (role, ctx, fn) =>
      db.transaction(async (tx) => {
        await enter(tx, role, ctx);
        return fn(tx);
      }),
  };
}

/** node-postgres pool (production). */
export function pgDatabase(pool: pg.Pool): Database {
  return {
    async run(role, ctx, fn) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await enter(client as unknown as Sql, role, ctx);
        const result = await fn(client as unknown as Sql);
        await client.query('commit');
        return result;
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

// ---------------------------------------------------------------- the client portal's own way in
//
// Apart from Database on purpose: nothing written for staff can ask for the portal's role, and nothing
// written for the portal can ask for another. No company and no person is given: the functions find
// them from the session (migration portal_identity).

export interface PortalDatabase {
  run<T>(fn: (sql: Sql) => Promise<T>): Promise<T>;
}

/** Everything is `local`: at the end of the transaction, kept or not, the connection is as it was. */
async function enterPortal(sql: Sql): Promise<void> {
  await sql.query('set local role axyon_portal');
  await sql.query(`select set_config('statement_timeout', '5000', true), set_config('lock_timeout', '2000', true), set_config('app.company_id', '', true), set_config('app.user_id', '', true)`);
}

/** On the portal's own pool, whose login can switch to this role alone (AXYON_PORTAL_DATABASE_URL). */
export function pgPortalDatabase(pool: pg.Pool): PortalDatabase {
  return {
    async run(fn) {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('begin');
        await enterPortal(client as unknown as Sql);
        const result = await fn(client as unknown as Sql);
        await client.query('commit');
        return result;
      } catch (err) {
        // One that can't even be rolled back is thrown away, never given to the next request.
        await client.query('rollback').catch(() => { broken = true; });
        throw err;
      } finally {
        client.release(broken);
      }
    },
  };
}

/** Tests and local demos. */
export function pglitePortalDatabase(db: TransactionCapable): PortalDatabase {
  return { run: (fn) => db.transaction(async (tx) => { await enterPortal(tx); return fn(tx); }) };
}

/** Postgres error code, when there is one (23505 = unique violation, P000x = Axyon triggers). */
export function pgCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}
