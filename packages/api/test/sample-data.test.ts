import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SAMPLE_NAME, addSalesSamples, addSpendSamples, createSampleCompany, seedSample } from '../src/sample/company.js';
import { SeedStop, type Owner } from '../src/sample/kit.js';
import { SecretBox } from '../src/security/crypto.js';

// npm run dev:seed (development only): the sample company, and topping up a named existing company.
// Each runs the seed twice: the first run fills every module, the second adds nothing at all.

const TODAY = '2026-12-15';
const box = new SecretBox(randomBytes(32));

/**
 * The clock is set for the app and the database together (PGlite reads the same Date), so what the
 * database judges by its own clock, like a quote's expiry on the client's link, agrees with the seed.
 */
const setClock = (iso: string) => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso), shouldAdvanceTime: true });
};
afterEach(() => {
  vi.useRealTimers();
});

async function database() {
  const pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ('owner@seed.test', 'Sample Owner') returning id`);
  const owner: Owner = { id: rows[0]!.id, email: 'owner@seed.test', name: 'Sample Owner' };
  // Online payments on, as npm run dev:seed has them.
  const deps = defaultDeps(pgliteDatabase(pg), box, { onlinePayments: true });
  return { pg, owner, deps };
}

/** Every row the company holds, table by table, and the sample sign-ins: a second run must change none of it. */
async function everything(pg: PGlite, companyId: string) {
  const { rows: tables } = await pg.query<{ t: string }>(
    `select c.table_name as t from information_schema.columns c join information_schema.tables x on x.table_name = c.table_name and x.table_schema = c.table_schema
      where c.table_schema = 'public' and c.column_name = 'company_id' and x.table_type = 'BASE TABLE' order by 1`,
  );
  const counts: Record<string, number> = {};
  for (const { t } of tables) counts[t] = (await pg.query<{ n: number }>(`select count(*)::int as n from ${t} where company_id = $1::uuid`, [companyId])).rows[0]!.n;
  counts['(users)'] = (await pg.query<{ n: number }>(`select count(*)::int as n from users`)).rows[0]!.n;
  counts['(companies)'] = (await pg.query<{ n: number }>(`select count(*)::int as n from companies`)).rows[0]!.n;
  return counts;
}

async function one<T = Record<string, unknown>>(pg: PGlite, sql: string, companyId: string, params: unknown[] = []) {
  return (await pg.query<T>(sql, [companyId, ...params])).rows;
}
const n = async (pg: PGlite, sql: string, companyId: string, params: unknown[] = []) => (await one<{ n: number }>(pg, `select count(*)::int as n ${sql}`, companyId, params))[0]!.n;

/** What the eight newer modules must show after the first run. */
async function expectModules(pg: PGlite, companyId: string, owner: Owner) {
  // People: eight staff, a starter this month, a leaver last month, a fixed-term contract, four linked sign-ins (the owner's included).
  expect(await n(pg, `from employees where company_id = $1`, companyId)).toBe(8);
  expect(await n(pg, `from employees where company_id = $1 and status = 'left' and left_on between '2026-11-01' and '2026-11-30'`, companyId)).toBe(1);
  expect(await n(pg, `from employees where company_id = $1 and contract_type = 'fixed_term'`, companyId)).toBe(1);
  expect(await n(pg, `from employees where company_id = $1 and start_date between '2026-12-02' and $2::date`, companyId, [TODAY])).toBe(1);
  expect(await n(pg, `from employees where company_id = $1 and user_id = $2 and job_title = 'Managing Director'`, companyId, [owner.id])).toBe(1);
  expect(await n(pg, `from employees where company_id = $1 and user_id is not null`, companyId)).toBe(4);
  expect(await n(pg, `from employees where company_id = $1 and kra_pin ~ '^A[0-9]{9}[A-Z]$' and nssf_number is not null and shif_number is not null`, companyId)).toBe(8);
  expect(await n(pg, `from employee_pay where company_id = $1 and basic_salary_minor between 4500000 and 45000000`, companyId)).toBe(8);
  expect(await n(pg, `from leave_requests where company_id = $1 and status = 'pending'`, companyId)).toBe(2);
  expect(await n(pg, `from leave_requests where company_id = $1 and status = 'approved' and end_date < $2::date`, companyId, [TODAY])).toBeGreaterThanOrEqual(3);
  expect(await n(pg, `from leave_requests where company_id = $1 and status = 'approved' and $2::date between start_date and end_date`, companyId, [TODAY])).toBe(1);
  const runs = await one<{ period: string; status: string; self_approved: boolean; approver: boolean }>(pg,
    `select period, status, self_approved, approved_by = $2 as approver from pay_runs where company_id = $1 order by period`, companyId, [owner.id]);
  expect(runs.map((r) => [r.period, r.status])).toEqual([['2026-10', 'approved'], ['2026-11', 'approved'], ['2026-12', 'draft']]);
  expect(runs.filter((r) => r.status === 'approved').every((r) => r.approver && !r.self_approved)).toBe(true);
  expect((await one<{ kind: string }>(pg, `select kind from pay_run_items where company_id = $1 order by kind`, companyId)).map((r) => r.kind)).toEqual(['advance', 'bonus', 'overtime']);
  for (const period of ['2026-10', '2026-11']) {
    const kinds = (await one<{ kind: string }>(pg, `select distinct p.kind from payroll_payments p join pay_runs r on r.id = p.run_id where p.company_id = $1 and r.period = $2 order by 1`, companyId, [period])).map((r) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(['net_pay', 'paye', 'nssf', 'shif', 'housing_levy', 'nita']));
  }
  expect(await n(pg, `from pay_run_lines where company_id = $1 and released and employee_id = (select id from employees where user_id = $2)`, companyId, [owner.id])).toBe(2);
  // Salaries counted once: in October and November the payroll costs are the pay run's posting and
  // nothing else. The seed's older journal is reversed ("Replaced by the pay run"), and its other
  // running costs (marketing, KES 25,000 a month) are still there.
  for (const [period, from, to] of [['2026-10', '2026-10-01', '2026-10-31'], ['2026-11', '2026-11-01', '2026-11-30']] as const) {
    const sum = async (where: string, params: unknown[], account = `in ('6000', '6010', '6015', '6020')`) => Number((await one<{ v: string }>(pg,
      `select coalesce(sum(l.debit_minor - l.credit_minor), 0)::text as v from journal_lines l join journal_entries e on e.id = l.entry_id
        where e.company_id = $1 and l.account_code ${account} and ${where}`, companyId, params))[0]!.v);
    const run = (await one<{ entry: string; gross: string }>(pg, `select journal_entry_id as entry, totals->>'gross' as gross from pay_runs where company_id = $1 and period = $2`, companyId, [period]))[0]!;
    expect(await sum(`e.entry_date between $2::date and $3::date`, [from, to])).toBe(await sum(`e.id = $2::uuid`, [run.entry]));
    expect(await sum(`e.entry_date between $2::date and $3::date`, [from, to], `= '6000'`)).toBe(Number(run.gross));
    expect(await n(pg, `from journal_entries r join journal_entries o on o.id = r.reversal_of
      where r.company_id = $1 and o.memo like 'Salaries and running costs, %' and r.memo like '%Replaced by the pay run' and r.entry_date between $2::date and $3::date`, companyId, [from, to])).toBe(1);
    expect(await sum(`e.entry_date between $2::date and $3::date`, [from, to], `= '6200'`)).toBe(2_500_000);
  }
  // Months without a posted pay run keep their journal as it was.
  expect(await n(pg, `from journal_entries r join journal_entries o on o.id = r.reversal_of where r.company_id = $1 and o.memo like 'Salaries and running costs, %'`, companyId)).toBe(2);

  // Pipeline: fourteen leads in every status, twelve deals on every stage, follow-ups due today and overdue.
  expect(await n(pg, `from crm_leads where company_id = $1`, companyId)).toBe(14);
  expect((await one<{ status: string }>(pg, `select distinct status from crm_leads where company_id = $1 order by 1`, companyId)).map((r) => r.status)).toEqual(['contacted', 'disqualified', 'new', 'qualified']);
  expect(await n(pg, `from crm_leads where company_id = $1 and status = 'disqualified' and disqualified_reason is not null`, companyId)).toBe(2);
  expect(await n(pg, `from crm_deals where company_id = $1`, companyId)).toBe(12);
  expect(await n(pg, `from crm_deals d join crm_stages s on s.id = d.stage_id where d.company_id = $1 and s.outcome = 'won'`, companyId)).toBe(2);
  expect(await n(pg, `from crm_deals d join crm_stages s on s.id = d.stage_id where d.company_id = $1 and s.outcome = 'lost' and d.lost_reason is not null`, companyId)).toBe(2);
  expect(await n(pg, `from (select distinct stage_id from crm_deals where company_id = $1) s`, companyId)).toBe(6);
  expect(await n(pg, `from crm_deals d join crm_leads l on l.id = d.lead_id where d.company_id = $1 and d.quote_id is not null and l.client_id is not null`, companyId)).toBe(1);
  expect(await n(pg, `from crm_activities where company_id = $1 and done_at is null and due_date = $2::date and owner_id = $3`, companyId, [TODAY, owner.id])).toBe(3);
  expect(await n(pg, `from crm_activities where company_id = $1 and done_at is null and due_date < $2::date and owner_id = $3`, companyId, [TODAY, owner.id])).toBe(2);
  expect(await n(pg, `from crm_activities where company_id = $1 and done_at is not null`, companyId)).toBeGreaterThanOrEqual(3);

  // Projects: five, of every billing type, active, planned and done; tasks due today and late for the owner; four weeks of time; a draft from time.
  expect(await n(pg, `from projects where company_id = $1 and client_id is not null`, companyId)).toBe(5);
  expect((await one<{ s: string }>(pg, `select distinct status as s from projects where company_id = $1 order by 1`, companyId)).map((r) => r.s)).toEqual(['active', 'done', 'planned']);
  expect(await n(pg, `from (select distinct billing_type from projects where company_id = $1) b`, companyId)).toBe(3);
  expect(await n(pg, `from tasks where company_id = $1 and assignee_id = $2 and status <> 'done' and due_date = $3::date`, companyId, [owner.id, TODAY])).toBeGreaterThanOrEqual(1);
  expect(await n(pg, `from tasks where company_id = $1 and assignee_id = $2 and status <> 'done' and due_date < $3::date`, companyId, [owner.id, TODAY])).toBeGreaterThanOrEqual(1);
  expect(await n(pg, `from tasks where company_id = $1 and jsonb_array_length(checklist) > 0`, companyId)).toBeGreaterThanOrEqual(4);
  expect(await n(pg, `from task_comments where company_id = $1`, companyId)).toBeGreaterThanOrEqual(4);
  expect(await n(pg, `from time_entries where company_id = $1 and entry_date between $2::date - 27 and $2::date`, companyId, [TODAY])).toBeGreaterThanOrEqual(20);
  expect(await n(pg, `from time_bills where company_id = $1 and status = 'draft'`, companyId)).toBe(1);

  // Petty cash and claims.
  expect(await n(pg, `from petty_cash_boxes b join users u on u.id = b.custodian_id where b.company_id = $1 and b.float_minor = 2000000 and u.email like '%@sample.axyon.test'`, companyId)).toBe(1);
  expect(await n(pg, `from petty_cash_vouchers where company_id = $1 and status = 'awaiting_approval'`, companyId)).toBe(1);
  expect(await n(pg, `from petty_cash_vouchers where company_id = $1 and status = 'posted' and voucher_date >= $2::date - 31`, companyId, [TODAY])).toBeGreaterThanOrEqual(6);
  expect(await n(pg, `from petty_cash_topups where company_id = $1`, companyId)).toBe(2);
  expect(await n(pg, `from petty_cash_counts where company_id = $1 and status = 'booked' and difference_minor = -15000`, companyId)).toBe(1);
  expect((await one<{ s: string }>(pg, `select distinct status as s from expense_claims where company_id = $1 order by 1`, companyId)).map((r) => r.s)).toEqual(['approved', 'paid', 'rejected', 'submitted']);

  // Money in: a spread of recent payments with references and receipt numbers, one reversed with a reason.
  expect(await n(pg, `from receipts where company_id = $1 and reversed_at is not null and length(reversal_reason) > 10`, companyId)).toBe(1);
  expect(await n(pg, `from receipts where company_id = $1 and receipt_date > $2::date - 14 and reference is not null and number is not null`, companyId, [TODAY])).toBeGreaterThanOrEqual(5);
  expect(await n(pg, `from (select distinct receipt_date from receipts where company_id = $1 and receipt_date > $2::date - 14) d`, companyId, [TODAY])).toBeGreaterThanOrEqual(4);

  // Repeating invoices, and November's close part done and still open.
  expect((await one<{ f: string }>(pg, `select frequency as f from recurring_invoices where company_id = $1 order by 1`, companyId)).map((r) => r.f)).toEqual(['monthly', 'quarterly']);
  expect(await n(pg, `from recurring_invoice_drafts where company_id = $1 and status = 'ready'`, companyId)).toBe(1);
  expect((await one<{ state: string; n: number }>(pg, `select state, count(*)::int as n from month_end_steps where company_id = $1 and month = '2026-11-01' group by 1 order by 1`, companyId))).toEqual([{ state: 'done', n: 4 }, { state: 'skipped', n: 1 }]);
  expect(await n(pg, `from month_end_steps where company_id = $1 and state = 'skipped' and length(note) > 10`, companyId)).toBe(1);
  // The payroll months were reopened and locked again to the same day; November stays open.
  expect((await one<{ d: string }>(pg, `select locked_through::text as d from period_locks where company_id = $1`, companyId))[0]!.d).toBe('2026-10-31');

  // Files, drawn or written by the seed: a screenshot on a task comment, a PDF on a deal's note, a CSV on a project.
  const files = `from attachments a join attachment_blobs b on b.attachment_id = a.id where a.company_id = $1 and not a.draft and a.deleted_at is null`;
  expect(await n(pg, `${files} and a.kind = 'image' and a.comment_id is not null and a.width = 360`, companyId)).toBe(1);
  expect(await n(pg, `${files} and a.kind = 'pdf' and a.activity_id is not null and a.deal_id is not null`, companyId)).toBe(1);
  expect(await n(pg, `${files} and a.kind = 'csv' and a.project_id is not null`, companyId)).toBe(1);
}

describe('sample data (npm run dev:seed)', () => {
  it('adds the sample company with every module filled in, and adds nothing the second time', async () => {
    setClock(`${TODAY}T06:00:00Z`); // 09:00 in Nairobi
    const { pg, owner, deps } = await database();
    const first = await seedSample(pg, deps);
    expect(first.kind).toBe('created');
    expect(first.added).toHaveLength(11);
    const { rows } = await pg.query<{ id: string }>(`select id from companies where legal_name = $1`, [SAMPLE_NAME]);
    const companyId = rows[0]!.id;
    await expectModules(pg, companyId, owner);

    const before = await everything(pg, companyId);
    const second = await seedSample(pg, deps);
    expect(second).toEqual({ kind: 'topped-up', company: SAMPLE_NAME, owner: owner.email, added: [] });
    expect(await everything(pg, companyId)).toEqual(before);
    await pg.close();
  }, 600_000);

  it('tops up a named existing company with recent activity and every module, never creating one, and adds nothing the second time', async () => {
    // The company as the seed made it on 8 December, since renamed.
    setClock('2026-12-08T06:00:00Z');
    const { pg, owner, deps } = await database();
    const made = await createSampleCompany(pg, deps, owner);
    const ctx = { pg, deps, owner, today: '2026-12-08', companyId: made.companyId };
    await addSalesSamples(ctx);
    await addSpendSamples(ctx);
    await pg.query(`update companies set legal_name = 'RADD ltd' where id = $1`, [made.companyId]);
    vi.setSystemTime(new Date(`${TODAY}T06:00:00Z`));

    // A name that isn't there stops with a plain message, and changes nothing.
    const untouched = await everything(pg, made.companyId);
    await expect(seedSample(pg, deps, { company: 'RADD Limited' })).rejects.toThrow(SeedStop);
    await expect(seedSample(pg, deps, { company: 'RADD Limited' })).rejects.toThrow(/No company called "RADD Limited"/);
    expect(await everything(pg, made.companyId)).toEqual(untouched);

    const first = await seedSample(pg, deps, { company: 'RADD ltd' });
    expect(first.kind).toBe('topped-up');
    expect(first.added).toHaveLength(10);
    expect(first.added.at(-1)).toMatch(/recent invoices/);
    await expectModules(pg, made.companyId, owner);
    // Never a new company: the sample company was not made.
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from companies`)).rows[0]!.n).toBe(1);

    // Recent activity: invoices this week and over three weeks, paid, due soon and overdue; quotes; bills; a credit note.
    const id = made.companyId;
    expect(await n(pg, `from invoices where company_id = $1 and issue_date > $2::date - 7`, id, [TODAY])).toBeGreaterThanOrEqual(2);
    expect(await n(pg, `from invoices where company_id = $1 and issue_date > $2::date - 21 and status = 'paid'`, id, [TODAY])).toBeGreaterThanOrEqual(3);
    expect(await n(pg, `from invoices where company_id = $1 and issue_date > $2::date - 21 and status = 'issued' and due_date < $2::date`, id, [TODAY])).toBeGreaterThanOrEqual(2);
    expect(await n(pg, `from invoices where company_id = $1 and issue_date > $2::date - 21 and status in ('issued', 'part_paid') and due_date between $2::date and $2::date + 14`, id, [TODAY])).toBeGreaterThanOrEqual(2);
    expect(await n(pg, `from quotes where company_id = $1 and issue_date in ($2::date - 9, $2::date - 6)`, id, [TODAY])).toBe(2);
    expect(await n(pg, `from quotes where company_id = $1 and issue_date in ($2::date - 9, $2::date - 6) and status = 'accepted'`, id, [TODAY])).toBe(1);
    const recentBills = `from bills where company_id = $1 and supplier_reference like '%-' || to_char($2::date, 'YYMMDD')`;
    expect(await n(pg, recentBills, id, [TODAY])).toBe(4);
    expect(await n(pg, `${recentBills} and status = 'paid'`, id, [TODAY])).toBe(2);
    expect(await n(pg, `from credit_notes where company_id = $1 and issue_date > $2::date - 7`, id, [TODAY])).toBe(1);

    const before = await everything(pg, id);
    const second = await seedSample(pg, deps, { company: 'RADD ltd' });
    expect(second).toEqual({ kind: 'topped-up', company: 'RADD ltd', owner: owner.email, added: [] });
    expect(await everything(pg, id)).toEqual(before);
    await pg.close();
  }, 600_000);
});
