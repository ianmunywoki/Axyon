import pg from 'pg';
import type { Pools } from './db.js';
import { connectionsOf, DB_LOGINS, type LoginKey } from './db-logins.js';

/** The pools of a running API or of the set-up command, and how to close them. */
export interface OpenPools {
  pools: Pools;
  /** Each login's pool once: they are one and the same where the settings name one login for everything. */
  each: readonly { key: LoginKey; pool: pg.Pool }[];
  end: () => Promise<void>;
}

/**
 * Open a pool for each login, from its own setting. A pool connects when it is first needed and lets a connection
 * go after ten idle seconds. A connection that can't be had in ten seconds is an error to report, never a request
 * that hangs.
 *
 * `together`: where the start-up checks don't run (NODE_ENV development or test) and only DATABASE_URL is set,
 * everything runs on that login. On a server it is never so: a login that is missing stops the API (startup.ts).
 */
export function openPools(env: NodeJS.ProcessEnv, total: number, opts: { together?: boolean; onError?: (key: LoginKey, err: Error) => void } = {}): OpenPools {
  const alone = opts.together === true && DB_LOGINS.every((l) => l.key === 'people' || !env[l.url]);
  const open = (key: LoginKey, url: string | undefined, max: number) => {
    // In the database's own list and log, each kind of work has its name.
    const pool = new pg.Pool({ connectionString: url, max, connectionTimeoutMillis: 10_000, application_name: alone ? 'axyon-api' : `axyon-api ${key}` });
    // An idle connection that drops (database restart) must not take the process down with it.
    pool.on('error', (err) => opts.onError?.(key, err));
    return pool;
  };
  if (alone) {
    const pool = open('people', env.DATABASE_URL, total);
    return { pools: Object.fromEntries(DB_LOGINS.map((l) => [l.key, pool])) as unknown as Pools, each: [{ key: 'people', pool }], end: () => pool.end() };
  }
  const each = DB_LOGINS.map((l) => ({ key: l.key, pool: open(l.key, env[l.url], connectionsOf(total, l.key)) }));
  return { pools: Object.fromEntries(each.map((e) => [e.key, e.pool])) as unknown as Pools, each, end: async () => void (await Promise.all(each.map((e) => e.pool.end()))) };
}
