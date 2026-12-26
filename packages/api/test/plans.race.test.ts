import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clientAddress } from '../src/security/client-address.js';
import { signUp } from '../src/services/onboarding.js';
import { agree, publish } from './plan-kit.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// The last seat, wanted by two at once, on real PostgreSQL (part TB-1): whatever two of the three places it is
// taken from, one gets it. And a smaller plan chosen while someone is invited; and payroll counted by two workers.
describe.skipIf(!RACE_PG_URL)('seats and plans, at the same moment', () => {
  let db: RaceDb;
  let company: string; let owner: string;
  let billing: string; let employee: string; let staff: string;
  let n = 0;
  beforeAll(async () => {
    db = await makeRaceDb();
    await publish(db.pool as never);
  }, 120_000);
  afterAll(async () => { await db?.close(); });
  const newCompany = async () => {
    n += 1;
    const made = await signUp(db.deps, { companyName: `Race ${n}`, plan: 'business', ownerName: 'Ian', email: `ian${n}@race.example`, password: 'Nairobi rains in November' } as never, clientAddress(undefined));
    company = made.companyId; owner = made.userId;
    const role = async (name: string) => (await db.pool.query(`select id from roles where company_id = $1 and name = $2`, [company, name])).rows[0].id as string;
    billing = await role('Billing'); employee = await role('Employee');
    staff = (await db.pool.query(`insert into users (email, display_name) values ($1, 'S') returning id`, [`staff${n}@race.example`])).rows[0].id;
    await db.pool.query(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [company, staff, employee]);
  };
  beforeEach(newCompany);
  const used = async () => {
    const c = await db.pool.connect();
    try {
      await c.query('begin'); await c.query(`select set_config('app.company_id', $1, true)`, [company]);
      return (await c.query(`select app_seats_used() as n`)).rows[0].n as number;
    } finally { await c.query('rollback'); c.release(); }
  };
  /** One transaction as the app's role (or another), with a wait before it commits so that the others are under way. */
  const at = async (fn: (c: pg.PoolClient) => Promise<unknown>, role = 'axyon_app') => {
    const c = await db.pool.connect();
    try {
      await c.query('begin'); await c.query(`set local role ${role}`);
      await c.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [company, owner]);
      await fn(c);
      await new Promise((r) => setTimeout(r, 20));
      await c.query('commit');
      return 'in';
    } catch (e) { await c.query('rollback').catch(() => undefined); return (e as { code?: string }).code ?? 'error'; } finally { c.release(); }
  };
  const invite = (c: pg.PoolClient) => c.query(`insert into invitations (company_id, email, role_id, token_hash, invited_by, expires_at) values ($1, $2, $3, $4, $5, now() + interval '7 days')`, [company, `${randomUUID()}@race.example`, billing, randomBytes(32), owner]);
  const promote = (c: pg.PoolClient) => c.query(`update memberships set role_id = $2 where company_id = $1 and user_id = $3`, [company, billing, staff]);
  const widen = (c: pg.PoolClient) => c.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'reports', 'edit')`, [company, employee]);
  const tally = (got: string[]) => got.reduce<Record<string, number>>((t, x) => ({ ...t, [x]: (t[x] ?? 0) + 1 }), {});

  it('twenty invitations for the last seat: one goes out', async () => {
    await agree(db.pool as never, company, 2);
    expect(tally(await Promise.all(Array.from({ length: 20 }, () => at(invite))))).toEqual({ in: 1, PSEAT: 19 });
    expect(await used()).toBe(2);
  });

  it('an invitation, a role changed and a role’s first grant together: one of them', async () => {
    await agree(db.pool as never, company, 2);
    const got = await Promise.all([at(invite), at(promote), at(widen)]);
    expect(tally(got)).toEqual({ in: 1, PSEAT: 2 });
    expect(await used()).toBe(2);
  });

  it('joining while a role changes: the invitation keeps its seat', async () => {
    await agree(db.pool as never, company, 2);
    expect(await at(invite)).toBe('in');
    const inv = (await db.pool.query(`select id from invitations where company_id = $1`, [company])).rows[0].id as string;
    const joining = (await db.pool.query(`insert into users (email, display_name) values ($1, 'J') returning id`, [`j${n}@race.example`])).rows[0].id as string;
    const join = async (c: pg.PoolClient) => {
      await c.query(`update invitations set accepted_at = now(), accepted_user_id = $2 where id = $1`, [inv, joining]);
      await c.query(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [company, joining, billing]);
    };
    expect(await Promise.all([at(join, 'axyon_provisioner'), at(promote), at(invite)])).toEqual(['in', 'PSEAT', 'PSEAT']);
    expect(await used()).toBe(2);
  });

  it('a smaller plan chosen while someone is invited: never fewer seats than are in use, and no deadlock in 25 rounds', async () => {
    const version = (await db.pool.query(`select version from live_plans() where code = 'starter'`)).rows[0].version as number;
    const seen = new Set<string>();
    for (let round = 0; round < 25; round++) {
      await newCompany();
      // Three in use on Business, and Starter holds three.
      for (let i = 0; i < 2; i++) expect(await at(invite)).toBe('in');
      const choose = (c: pg.PoolClient) => c.query(`select choose_plan('starter', 'yearly', $1)`, [version]);
      const [chosen, ...added] = await Promise.all(round % 2 ? [at(choose), at(invite), at(promote)] : [at(choose, 'axyon_app'), at(promote), at(invite)]);
      seen.add(chosen!);
      expect(chosen === 'in' ? added : ['PSEAT', 'PSEAT'], `${round}: ${chosen} ${added}`).toEqual(['PSEAT', 'PSEAT']);
      if (chosen === 'in') expect(await used()).toBe(3);
      else expect([chosen, await used() > 3]).toEqual(['PSEAT', true]);
    }
    expect(seen.size).toBeGreaterThan(0);
  }, 90_000);

  it('two workers count the same pay run: each person once', async () => {
    const emp = randomUUID(); const run = randomUUID();
    await db.pool.query(`begin; set local session_replication_role = replica;
      insert into employees (id, company_id${(await required('employees', ['id', 'company_id'])).names}) values ('${emp}', '${company}'${(await required('employees', ['id', 'company_id'])).values});
      insert into pay_runs (id, company_id, period, pay_date, rule_pack, status, prepared_by, approved_by, approved_at, journal_entry_id, self_approved) values ('${run}', '${company}', '2026-11', '2026-11-25', 'TEST', 'approved', '${owner}', '${owner}', now(), gen_random_uuid(), true);
      insert into pay_run_lines (company_id, run_id, employee_id, period, pay_date, employee${(await required('pay_run_lines', LINE)).names}) values ('${company}', '${run}', '${emp}', '2026-11', '2026-11-25', '{}'${(await required('pay_run_lines', LINE)).values}); commit`);
    const count = (c: pg.PoolClient) => c.query(`select count_payroll_use()`);
    expect(await Promise.all([at(count, 'axyon_worker'), at(count, 'axyon_worker')])).toEqual(['in', 'in']);
    expect((await db.pool.query(`select count(*)::int as n from usage_payroll where company_id = $1`, [company])).rows[0].n).toBe(1);
  });
  const LINE = ['company_id', 'run_id', 'employee_id', 'period', 'pay_date', 'employee'];
  /** The columns a table insists on, with a stand-in for each. */
  async function required(table: string, given: string[]) {
    const { rows } = await db.pool.query<{ c: string; t: string }>(`select column_name as c, data_type as t from information_schema.columns where table_name = $1 and is_nullable = 'NO' and column_default is null and not (column_name = any ($2))`, [table, given]);
    const v = (t: string) => (t === 'jsonb' ? `'{}'` : t === 'uuid' ? `'${owner}'` : t === 'date' ? `'2024-01-01'` : t === 'text' ? `'permanent'` : '1');
    return { names: rows.map((r) => `, ${r.c}`).join(''), values: rows.map((r) => `, ${v(r.t)}`).join('') };
  }
});
