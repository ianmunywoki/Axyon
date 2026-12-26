import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrations } from '@axyon/db';
import { pgDatabase } from '../src/db.js';
import { defaultDeps, type Deps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';

/**
 * For the tests that need real connections at the same moment (files named *.race.test.ts; Gate 2
 * design, section 10). The embedded test database runs one connection and cannot show a race, so
 * these run only against a real PostgreSQL, when AXYON_TEST_PG_URL names a server whose user may
 * create databases and roles. CI's `races` job gives them PostgreSQL 17, as production runs. On a
 * laptop:
 *   AXYON_TEST_PG_URL=postgres://postgres@127.0.0.1:5432/postgres node_modules/.bin/vitest run --no-file-parallelism .race.test.
 * Without the setting they skip themselves (as in the main test job).
 *
 * Each file gets a scratch database of its own, made here and dropped at the end, so nothing that
 * already exists on the server is read or changed. Never point this at a server that matters.
 */
export const RACE_PG_URL = process.env.AXYON_TEST_PG_URL;
export const raceNowMs = Date.parse('2026-12-10T08:00:00Z');

export interface RaceDb { pool: pg.Pool; deps: Deps; close: () => Promise<void> }

/**
 * `ordinaryOwner`: the migrations run as axyon_owner, a role that is no superuser, as in production. Row
 * policies then bind whatever runs with its owner's rights: a definer function, or a view.
 */
export async function makeRaceDb(opts: { ordinaryOwner?: boolean } = {}): Promise<RaceDb> {
  if (!RACE_PG_URL) throw new Error('AXYON_TEST_PG_URL is not set');
  const name = `axyon_race_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: RACE_PG_URL });
  await admin.connect();
  // Roles belong to the whole server: two files starting together must not both try to make them.
  await admin.query(`select pg_advisory_lock(27027)`);
  try {
    for (const role of [...(opts.ordinaryOwner ? ['axyon_owner'] : []), 'axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker', 'axyon_rules', 'axyon_reports']) {
      const { rows } = await admin.query(`select 1 from pg_roles where rolname = $1`, [role]);
      if (!rows[0]) await admin.query(`create role ${role} nologin`);
    }
    await admin.query(`create database ${name}`);
  } finally {
    await admin.query(`select pg_advisory_unlock(27027)`);
  }
  const target = new URL(RACE_PG_URL);
  target.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: target.toString(), max: 12 });
  if (opts.ordinaryOwner) await pool.query(`alter schema public owner to axyon_owner`);
  const c = await pool.connect();
  try {
    if (opts.ordinaryOwner) await c.query(`set role axyon_owner`);
    for (const m of migrations()) await c.query(m.sql);
  } finally {
    await c.query(`reset role`).catch(() => undefined);
    c.release();
  }
  const deps = defaultDeps(pgDatabase(pool), new SecretBox(randomBytes(32)), { now: () => new Date(raceNowMs), passwordParams: { N: 2 ** 10, r: 8, p: 1 } });
  return {
    pool,
    deps,
    close: async () => {
      await pool.end();
      // The server lets go of the pool's connections a moment after the pool has: try a few times.
      for (let i = 0; i < 20; i++) {
        try {
          await admin.query(`drop database if exists ${name}`);
          break;
        } catch (err) {
          if ((err as { code?: string }).code !== '55006' || i === 19) throw err;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      await admin.end();
    },
  };
}
