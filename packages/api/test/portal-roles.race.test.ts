import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgPortalDatabase } from '../src/db.js';
import { portalLoginProblems } from '../src/portal-checks.js';
import { loosened, LOOSENED, prepare, proof, QUESTIONS, type Proof } from './portal-proof.js';
import { A, hash, id, kinds, SESSION } from './portal-skeleton.js';
import { RACE_PG_URL } from './race-kit.js';

// The questions of portal-roles.test.ts on a real PostgreSQL (17 in CI and in production), and what only a
// server can show: the portal's own pool, and two requests at the same moment. A scratch database of its
// own, dropped at the end. (Run as race-kit.ts says.)
describe.skipIf(!RACE_PG_URL)('the client portal’s roles, on PostgreSQL', () => {
  const name = `axyon_portal_${randomBytes(6).toString('hex')}`;
  let admin: pg.Client;
  let c: pg.Client;
  let p: Proof;
  const at = (db: string, user?: string) => { const u = new URL(RACE_PG_URL!); u.pathname = `/${db}`; if (user) { u.username = user; u.password = ''; } return u.toString(); };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: RACE_PG_URL });
    await admin.connect();
    await admin.query(`create database ${name}`);
    c = new pg.Client({ connectionString: at(name) });
    await c.connect();
    await c.query('select pg_advisory_lock(27027)');
    p = proof({ query: (t, a) => c.query(t, a as never) as never, exec: (s) => c.query(s) });
    await prepare(p);
    await c.query('select pg_advisory_unlock(27027)');
  }, 240_000);
  afterAll(async () => {
    await c?.end();
    await admin?.query(`drop database if exists ${name} with (force)`).catch(() => undefined);
    await admin?.end();
  });

  it.each(QUESTIONS)('%s', async (_words, ask) => ask(p), 120_000);
  it.each(LOOSENED)('start-up refuses %s', async (_words, statement, says) => { expect((await loosened(p, statement)).join('\n')).toMatch(says); });

  it('the portal’s own pool: its role, its limits, nothing left behind, and no way to act as staff', async () => {
    // Where the test server asks this login for a password, there is no pool to try.
    const pool = new pg.Pool({ connectionString: at(name, 'axyon_portal_api'), max: 1 });
    try {
      const me = async () => (await pool.query<{ v: string }>(`select concat_ws('|', current_user, coalesce(current_setting('app.company_id', true), ''), coalesce(current_setting('app.portal_session', true), ''), current_setting('lock_timeout')) as v`)).rows[0]!.v;
      expect(await portalLoginProblems(pool)).toEqual([]);
      const before = await me();
      const db = pgPortalDatabase(pool);
      const seen = await db.run(async (sql) => (await sql.query(`select current_user::text as who, current_setting('statement_timeout') as statement, current_setting('lock_timeout') as lock`)).rows[0]);
      expect(seen).toEqual({ who: 'axyon_portal', statement: '5s', lock: '2s' });
      const read = (s: string) => db.run(async (sql) => (await sql.query<{ v: string }>(`select portal_all_invoices($1::bytea) as v`, [Buffer.from(s, 'hex')])).rows.map((r) => r.v));
      expect(await read(SESSION.one)).toEqual([id(kinds.invoice, '1')]);
      expect(await me()).toBe(before);
      await expect(read(SESSION.ended)).rejects.toMatchObject({ code: 'PTL01' });
      expect(await me()).toBe(before);
      expect(await read(SESSION.two)).toEqual([id(kinds.invoice, '2')]);
      await expect(db.run((sql) => sql.query('set local role axyon_app'))).rejects.toMatchObject({ code: '42501' });
      await expect(db.run((sql) => sql.query('select pg_sleep(6)'))).rejects.toMatchObject({ code: '57014' });
    } finally { await pool.end(); }
  }, 60_000);

  it('one link pressed ten times at once opens one session, and five wrong codes at once count five', async () => {
    const token = hash(0x1234);
    await c.query(`insert into portal_sign_in_tokens (company_id, kind, token_hash, portal_user_id, browser_hash, code_mac, ask_id, expires_at) values ($1, 'sign_in', $2, $3, $4, $5, gen_random_uuid(), now() + interval '15 minutes')`,
      [A, Buffer.from(token, 'hex'), id(kinds.person, '1'), Buffer.from(hash(0x4444), 'hex'), Buffer.from(hash(0x5555), 'hex')]);
    const clients = await Promise.all(Array.from({ length: 10 }, async () => { const x = new pg.Client({ connectionString: at(name) }); await x.connect(); return x; }));
    const one = async (x: pg.Client, text: string, params: unknown[]) => {
      await x.query('set session authorization axyon_portal_api');
      await x.query('begin'); await x.query('set local role axyon_portal');
      const { rows } = await x.query<{ r: string }>(text, params);
      await x.query('commit');
      return rows[0]!.r;
    };
    try {
      const wrong = await Promise.all(clients.slice(0, 5).map((x, i) => one(x, `select portal_open($1::uuid, null, $2::bytea, $3::bytea, $4::bytea) as r`, [A, Buffer.from(hash(0x4444), 'hex'), Buffer.from(hash(0x9999), 'hex'), Buffer.from(hash(0x7000 + i), 'hex')])));
      expect(wrong).toEqual(['no', 'no', 'no', 'no', 'no']);
      expect((await c.query(`select tries from portal_sign_in_tokens where token_hash = $1`, [Buffer.from(token, 'hex')])).rows).toEqual([{ tries: 5 }]);
      const got = await Promise.all(clients.map((x, i) => one(x, `select portal_open($1::uuid, $2::bytea, null, null, $3::bytea) as r`, [A, Buffer.from(token, 'hex'), Buffer.from(hash(0x6000 + i), 'hex')])));
      expect(got.filter((r) => r === 'ok')).toHaveLength(1);
      expect((await c.query(`select count(*)::int as n from portal_sessions where token_hash between $1 and $2`, [Buffer.from(hash(0x6000), 'hex'), Buffer.from(hash(0x6fff), 'hex')])).rows).toEqual([{ n: 1 }]);
    } finally { await Promise.all(clients.map((x) => x.end())); }
  }, 60_000);
});
