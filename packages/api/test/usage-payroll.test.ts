import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { planUsageJob } from '../src/services/plans.js';
import { runJobBody } from '../src/worker.js';
import { asApp, makeKit, member, onboard, refusal, type Client, type Kit } from './gate2-kit.js';

// How many people's pay is counted (part TB-1): each person once for each month they were paid for, however
// often it is asked, and nobody named to the worker.
let kit: Kit;
let o: { c: Client; companyId: string; userId: string; base: string };
const people: string[] = [];
const count = () => runJobBody(kit.deps, planUsageJob);
const rows = async (company = o.companyId) => (await kit.pg.query<{ period: string; employee_id: string; counted_month: string }>(`select period, employee_id, counted_month from usage_payroll where company_id = $1 order by period, employee_id`, [company])).rows;
/** An approved run, as it stands once approved: written past the guards, which have tests of their own. */
async function run(period: string, employees: string[], status = 'approved') {
  await kit.pg.exec(`set session_replication_role = replica`);
  try {
    const { rows: [r] } = await kit.pg.query<{ id: string }>(
      `insert into pay_runs (company_id, period, pay_date, rule_pack, status, prepared_by, approved_by, approved_at, journal_entry_id, self_approved)
       values ($1, $2, ($2 || '-25')::date, 'TEST', $3, $4, case when $3 = 'approved' then $4::uuid end, case when $3 = 'approved' then '2020-01-01'::timestamptz end, case when $3 = 'approved' then gen_random_uuid() end, $3 = 'approved') returning id`,
      [o.companyId, period, status, o.userId]);
    const { rows: cols } = await kit.pg.query<{ c: string; t: string }>(
      `select column_name as c, data_type as t from information_schema.columns where table_name = 'pay_run_lines' and is_nullable = 'NO' and column_default is null and column_name not in ('company_id', 'run_id', 'employee_id', 'period', 'pay_date', 'employee')`);
    for (const e of employees) {
      await kit.pg.query(`insert into pay_run_lines (company_id, run_id, employee_id, period, pay_date, employee${cols.map((c) => `, ${c.c}`).join('')}) values ($1, $2, $3, $4, ($4 || '-25')::date, '{}'${cols.map((c) => (c.t === 'jsonb' ? `, '{}'` : ', 0')).join('')})`, [o.companyId, r!.id, e, period]);
    }
    return r!.id;
  } finally {
    await kit.pg.exec(`set session_replication_role = origin`);
  }
}

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  o = await onboard(kit, 'owner@usage.example', 'Usage Ltd');
  for (const name of ['Asha', 'Brian', 'Chebet']) people.push((await o.c.post(`${o.base}/people/employees`, { name, startDate: '2024-03-01', contractType: 'permanent' })).body.employee.id);
  expect(people.every(Boolean)).toBe(true);
});
afterAll(async () => { await kit?.close(); });

it('counts each person once for each month, whatever day the runs were approved, and never twice', async () => {
  const now = (await kit.pg.query<{ m: string }>(`select to_char(nairobi_today(), 'YYYY-MM') as m`)).rows[0]!.m;
  await run('2026-10', people);
  await run('2026-11', people.slice(0, 2));
  await run('2026-12', people, 'draft');
  expect(await count()).toMatchObject({ companies: 1, changed: 5, errors: 0 });
  const got = await rows();
  expect(got.map((r) => r.period)).toEqual(['2026-10', '2026-10', '2026-10', '2026-11', '2026-11']);
  // Counted in the database's month, not the day written on the run (2020).
  expect(new Set(got.map((r) => r.counted_month))).toEqual(new Set([now]));
  expect(await count()).toMatchObject({ companies: 0, changed: 0 });
  // A late run is counted when it comes, with what was there left alone.
  await run('2026-09', people.slice(2));
  expect(await count()).toMatchObject({ companies: 1, changed: 1 });
  expect((await rows()).length).toBe(6);
});

it('tells the worker which company and nothing more; and nobody reads another’s pay with the setting that lets the count look', async () => {
  await run('2026-08', people.slice(0, 1));
  const due = await kit.deps.db.run('axyon_worker', {}, async (sql) => (await sql.query(`select * from payroll_use_companies()`)).rows);
  expect(due).toEqual([{ payroll_use_companies: o.companyId }]);
  const other = await onboard(kit, 'owner@nosy.example', 'Nosy Ltd');
  const seen = await asApp(kit, other.companyId, other.userId, async (q) => {
    await q(`select set_config('app.usage_scan', 'on', true)`);
    return Promise.all(['pay_runs', 'pay_run_lines', 'usage_payroll'].map(async (t) => (await q(`select * from ${t}`)).rows.length));
  });
  expect(seen).toEqual([0, 0, 0]);
  for (const role of ['axyon_app', 'axyon_public', 'axyon_provisioner', 'axyon_auth']) {
    for (const fn of ['payroll_use_companies()', 'count_payroll_use()']) expect(await refusal(() => kit.deps.db.run(role as never, { companyId: o.companyId }, (sql) => sql.query(`select ${fn}`))), `${role} ${fn}`).toMatchObject({ code: '42501' });
  }
  // The setting is put back, so nothing later in the same transaction looks through it.
  const left = await kit.deps.db.run('axyon_worker', {}, async (sql) => { await sql.query(`select * from payroll_use_companies()`); return (await sql.query<{ v: string }>(`select current_setting('app.usage_scan', true) as v`)).rows[0]!.v; });
  expect(left).toBe('');
  await count();
});

it('is a number on the Plan page, for the owner and whoever sees pay; a company never charged isn’t counted', async () => {
  const p = (await o.c.get(`${o.base}/plan`)).body;
  expect(p.payrollCounted).toEqual([{ month: expect.stringMatching(/^\d{4}-\d\d$/), people: 7 }]);
  expect(JSON.stringify(p.payrollCounted)).not.toMatch(/Asha|Brian/);
  // Settings without pay: the page, and nothing about pay.
  const { rows: [r] } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, 'Settings') returning id`, [o.companyId]);
  await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'settings', 'edit')`, [o.companyId, r!.id]);
  const keeper = await member(kit, o.companyId, 'keeper@usage.example', 'Settings');
  expect((await keeper.c.get(`${o.base}/plan`)).body).toMatchObject({ payrollCounted: null, seats: { people: null } });
  expect(await asApp(kit, o.companyId, keeper.id, async (q) => (await q(`select * from usage_payroll`)).rows.length)).toBe(0);

  await kit.pg.query(`update subscriptions set no_charge = true, trial_ends_at = null, status = 'active' where id = (select subscription_id from companies where id = $1)`, [o.companyId]);
  await run('2026-07', people);
  expect(await count()).toMatchObject({ changed: 0, errors: 0 });
  expect((await rows()).length).toBe(7);
});
