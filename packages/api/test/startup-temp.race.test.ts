import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { temporaryTableProblems } from '../src/startup.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Not a race: it is here because only the *.race.test.ts files run on a real PostgreSQL (race-kit.ts),
// and the embedded database can't revoke rights on a database. The API and its worker refuse to start
// while the roles they use may create temporary tables (startup.ts, temporaryTableProblems); this is
// that check against PostgreSQL's default, and after what deploy/postgres/bootstrap.sql does.

describe.skipIf(!RACE_PG_URL)('the TEMP right at start-up, on PostgreSQL', () => {
  let db: RaceDb;
  let name: string;
  const roles = ['axyon_app', 'axyon_auth', 'axyon_portal', 'axyon_portal_reader', 'axyon_provisioner', 'axyon_public', 'axyon_worker'];

  beforeAll(async () => {
    db = await makeRaceDb();
    name = (await db.pool.query<{ db: string }>(`select current_database() as db`)).rows[0]!.db;
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  /** The check as one of the app's roles would run it (the test's own login is a superuser, who holds everything). */
  const check = async () => {
    const c = await db.pool.connect();
    try {
      await c.query('begin');
      await c.query('set local role axyon_app');
      return await temporaryTableProblems(c);
    } finally {
      await c.query('rollback');
      c.release();
    }
  };

  it('refuses a database made without bootstrap.sql, accepts one made with it, and names a role given the right directly', async () => {
    // PostgreSQL's default: everyone may create temporary tables.
    // (And the portal's login, where a test on the same server has made it.)
    expect(await check()).toEqual([expect.stringMatching(new RegExp(`^${roles.join(', ').replace('axyon_portal, ', 'axyon_portal, (axyon_portal_api, )?')} may create temporary tables in this database.*REVOKE ALL ON DATABASE "${name}" FROM PUBLIC;`))]);
    await db.pool.query(`revoke all on database "${name}" from public`);
    expect(await check()).toEqual([]);
    // And the app's role then really can't make one.
    const c = await db.pool.connect();
    try {
      await c.query('begin');
      await c.query('set local role axyon_app');
      await expect(c.query('create temporary table approval_limits (company_id uuid, key text, amount_minor bigint)')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.query('rollback');
      c.release();
    }
    await db.pool.query(`grant temporary on database "${name}" to axyon_worker`);
    expect(await check()).toEqual([expect.stringMatching(/^axyon_worker may create temporary tables/)]);
    await db.pool.query(`revoke temporary on database "${name}" from axyon_worker`);
  });
});
