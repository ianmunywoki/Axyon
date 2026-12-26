import type pg from 'pg';
import { loginFor, type LoginKey } from './db-logins.js';

/** The slice of a SQL client the services need. Both node-postgres and PGlite fit it. */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * Database roles (see migrations/0002; axyon_worker, which can read no table, in 0027; axyon_rules, in
 * which a rule acts and every question about its author's rights is answered no, in 0065). Every unit of work runs in one transaction under exactly
 * one of them, with the company and user set for row-level security.
 */
export type DbRole = 'axyon_app' | 'axyon_auth' | 'axyon_provisioner' | 'axyon_public' | 'axyon_worker' | 'axyon_rules';
const ROLES: ReadonlySet<DbRole> = new Set(['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker', 'axyon_rules']);

export interface DbContext {
  companyId?: string;
  userId?: string;
  /** The run a rule is on (0065). Set in every transaction, so nothing is left over from the one before. */
  runId?: string;
}

export interface Database {
  run<T>(role: DbRole, ctx: DbContext, fn: (sql: Sql) => Promise<T>): Promise<T>;
}

async function enter(sql: Sql, role: DbRole, ctx: DbContext): Promise<void> {
  if (!ROLES.has(role)) throw new Error(`Unknown database role ${String(role)}`);
  await sql.query(`set local role ${role}`);
  await sql.query(`select set_config('app.company_id', $1::text, true), set_config('app.user_id', $2::text, true), set_config('app.run_id', $3::text, true)`, [
    ctx.companyId ?? '',
    ctx.userId ?? '',
    ctx.runId ?? '',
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

/** One pool for each kind of work, each signed in with a login of its own (db-logins.ts). */
export type Pools = Readonly<Record<LoginKey, pg.Pool>>;

/**
 * node-postgres (production). The connection is picked by the role asked for, and for axyon_app by whether a person
 * is given: one login may act for people, another only where there is nobody. Given one pool, everything runs
 * on it: the race tests, whose login is a superuser.
 */
export function pgDatabase(pools: Pools | pg.Pool): Database {
  const one = 'connect' in pools ? (pools as pg.Pool) : null;
  return {
    async run(role, ctx, fn) {
      const client = await (one ?? (pools as Pools)[loginFor(role, ctx)]).connect();
      // The database may end a connection while it is ours (left idle past its limit, or its login shut): with
      // nobody listening, that would stop the whole process. The next query on it fails, and says so.
      let gone: Error | undefined;
      const lost = (err: Error) => { gone = err; };
      client.on('error', lost);
      try {
        await client.query('begin');
        await enter(client as unknown as Sql, role, ctx);
        const result = await fn(client as unknown as Sql);
        await client.query('commit');
        return result;
      } catch (err) {
        // One that can't even be rolled back is thrown away, never given to the next.
        await client.query('rollback').catch((e: Error) => { gone ??= e; });
        throw err;
      } finally {
        client.off('error', lost);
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
