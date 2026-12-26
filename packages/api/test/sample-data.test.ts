import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { tickingDatabase } from './ticking-db.js';
import { defaultDeps } from '../src/deps.js';
import { SAMPLE_NAME, addSalesSamples, addSpendSamples, createSampleCompany, seedSample } from '../src/sample/company.js';
import { SeedStop, actIn, lockedThrough, madeBySeed, withBooksReopened, type Owner, type SeedContext } from '../src/sample/kit.js';
import { createClient } from '../src/services/clients.js';
import { lockPeriod } from '../src/services/reports.js';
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

async function database(onlinePayments = true) {
  const pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ('owner@seed.test', 'Sample Owner') returning id`);
  const owner: Owner = { id: rows[0]!.id, email: 'owner@seed.test', name: 'Sample Owner' };
  // Online payments on, as npm run dev:seed has them.
  const deps = defaultDeps(tickingDatabase(pg), box, { onlinePayments });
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

  // Wave 1. Money accounts: the four every company has, and a second bank account and M-Pesa till, each on its own ledger account.
  expect((await one<{ kind: string; n: number }>(pg, `select kind, count(*)::int as n from money_accounts where company_id = $1 group by 1 order by 1`, companyId)))
    .toEqual([{ kind: 'bank', n: 2 }, { kind: 'mpesa', n: 2 }, { kind: 'paystack', n: 1 }, { kind: 'wise', n: 1 }]);
  expect(await n(pg, `from (select distinct ledger_account from money_accounts where company_id = $1) a`, companyId)).toBe(6);
  expect(await n(pg, `from money_accounts where company_id = $1 and last_four ~ '^[0-9]{4}$'`, companyId)).toBe(2);

  // Statements: two on the bank that overlap by a week and follow from one another, one from M-Pesa.
  const stm = await one<{ code: string; f: string; t: string; seen: number; joined: boolean }>(pg,
    `select m.ledger_account as code, i.first_date::text as f, i.last_date::text as t, i.seen_count as seen, i.opening_minor is not null as joined
       from statement_imports i join money_accounts m on m.id = i.money_account_id where i.company_id = $1 and i.status = 'live' order by 1, 2`, companyId);
  expect(stm.map((s) => s.code)).toEqual(['1010', '1010', '1020']);
  expect(stm[1]!.f < '2026-12-01' && stm[1]!.seen > 0 && stm[1]!.t > '2026-12-05' && stm.every((s) => s.joined)).toBe(true);
  // They fit what is recorded: every payment from a client since 1 November is on one of them, once, with its reference and amount.
  const paid = await one<{ n: number }>(pg,
    `select (select count(*)::int from statement_lines l join money_accounts m on m.id = l.money_account_id
               where l.company_id = r.company_id and l.amount_minor = r.amount_minor and l.line_date = r.receipt_date
                 and m.ledger_account = case r.channel when 'bank' then '1010' else '1020' end
                 and coalesce(l.bank_id, l.reference) = upper(regexp_replace(r.reference, '[^A-Za-z0-9]', '', 'g'))) as n
       from receipts r where r.company_id = $1 and r.channel in ('bank', 'mpesa') and r.reversed_at is null and r.receipt_date between '2026-11-01' and $2::date - 1`, companyId, [TODAY]);
  expect(paid.length).toBeGreaterThan(8);
  expect(paid.every((p) => p.n === 1)).toBe(true);
  // And they show what isn't recorded yet: the bank's charges and one deposit.
  expect(await n(pg, `from statement_lines where company_id = $1 and description in ('LEDGER FEE', 'SMS ALERTS', 'CASH DEPOSIT WESTLANDS')`, companyId)).toBe(3);

  // Assets: eight across five categories, brought in as at the end of September with their depreciation to then; five in someone's hands.
  expect(await n(pg, `from fixed_assets where company_id = $1 and status = 'active' and origin = 'opening'`, companyId)).toBe(8);
  expect((await one<{ k: string }>(pg, `select distinct c.kind as k from fixed_assets a join asset_categories c on c.id = a.category_id where a.company_id = $1 order by 1`, companyId)).map((r) => r.k))
    .toEqual(['computers', 'furniture', 'machinery', 'office_equipment', 'vehicles']);
  expect(await n(pg, `from asset_custody where company_id = $1 and asset_id is not null and returned_on is null`, companyId)).toBe(5);
  // Depreciation: one posted run for each of October and November, each with its journal; December is not run (it hasn't ended).
  const runs2 = await one<{ month: string; status: string; posted: boolean; assets: number }>(pg,
    `select month::text as month, status, journal_entry_id is not null as posted, asset_count as assets from depreciation_runs where company_id = $1 order by month`, companyId);
  expect(runs2).toEqual([{ month: '2026-10-01', status: 'posted', posted: true, assets: 8 }, { month: '2026-11-01', status: 'posted', posted: true, assets: 8 }]);
  expect(await n(pg, `from fixed_assets where company_id = $1 and depreciated_through = '2026-11-01'`, companyId)).toBe(8);
  // The register agrees with the books: cost and depreciation to date, account by account.
  const book = async (contra: boolean) => Number((await one<{ v: string }>(pg,
    `select coalesce(sum(l.debit_minor - l.credit_minor), 0)::text as v from journal_lines l join journal_entries e on e.id = l.entry_id
      where e.company_id = $1 and e.source_type in ('asset', 'depreciation') and l.account_code in (select ${contra ? 'accum_account' : 'asset_account'} from asset_categories where company_id = $1)`, companyId))[0]!.v);
  const register = (await one<{ cost: string; acc: string }>(pg, `select sum(cost_minor)::text as cost, sum(accumulated_minor)::text as acc from fixed_assets where company_id = $1`, companyId))[0]!;
  expect(await book(false)).toBe(Number(register.cost));
  expect(await book(true)).toBe(-Number(register.acc));
  // The vehicle: its papers, dates coming up, three fill-ups and three trips, one of them billed to a project by the kilometre.
  expect(await n(pg, `from vehicles where company_id = $1 and registration = 'KDG 412X' and inspection_due > $2::date and odometer_km = 91446`, companyId, [TODAY])).toBe(1);
  expect(await n(pg, `from vehicle_fuel where company_id = $1`, companyId)).toBe(3);
  expect(await n(pg, `from vehicle_trips where company_id = $1`, companyId)).toBe(3);
  expect(await n(pg, `from vehicle_trips where company_id = $1 and billable and project_id is not null and amount_minor = 148 * 6000`, companyId)).toBe(1);
  expect(await n(pg, `from fixed_assets where company_id = $1 and (insurance_end between $2::date and $2::date + 30 or warranty_end between $2::date and $2::date + 30)`, companyId, [TODAY])).toBe(2);
  // Small items: three, at or under the limit, two of them held.
  expect(await n(pg, `from equipment_items where company_id = $1 and cost_minor <= 500000`, companyId)).toBe(3);
  expect(await n(pg, `from asset_custody where company_id = $1 and item_id is not null and returned_on is null`, companyId)).toBe(2);
  // A services firm holds no goods: the switch is off and there is no stock, order or count.
  expect(await n(pg, `from stock_settings where company_id = $1 and enabled`, companyId)).toBe(0);
  for (const t of ['stock_locations', 'stock_movements', 'purchase_orders', 'goods_receipts', 'stock_counts']) expect(await n(pg, `from ${t} where company_id = $1`, companyId), t).toBe(0);
  expect(await n(pg, `from catalogue_items where company_id = $1 and kind <> 'service'`, companyId)).toBe(0);
}

/** What AXYON_SEED_GOODS=1 adds: goods switched on, locations, items with KRA's codes, orders, sales and a count. */
async function expectGoods(pg: PGlite, companyId: string) {
  expect(await n(pg, `from stock_settings where company_id = $1 and enabled and valuation = 'average' and not allow_negative`, companyId)).toBe(1);
  expect((await one<{ name: string }>(pg, `select name from stock_locations where company_id = $1 order by is_default desc, name`, companyId)).map((r) => r.name)).toEqual(['Main store', 'Delivery van', 'Westlands shop']);
  expect(await n(pg, `from catalogue_items where company_id = $1 and kind = 'stocked'`, companyId)).toBe(9);
  expect(await n(pg, `from catalogue_items where company_id = $1 and kind = 'non_stocked'`, companyId)).toBe(1);
  // Every one carries KRA's codes, as a finished product, each with its own item code.
  expect(await n(pg, `from catalogue_items where company_id = $1 and kind <> 'service' and etims_item_type = '2' and etims_item_code ~ '^KE2NTU[0-9]{7}$'`, companyId)).toBe(10);
  expect(await n(pg, `from (select distinct etims_item_code from catalogue_items where company_id = $1 and kind <> 'service') c`, companyId)).toBe(10);
  // Two purchase orders: one received in full and billed (the bill matches), one sent and part received.
  expect((await one<{ status: string }>(pg, `select status from purchase_orders where company_id = $1 order by number`, companyId)).map((r) => r.status)).toEqual(['billed', 'part_received']);
  expect(await n(pg, `from goods_receipts where company_id = $1`, companyId)).toBe(2);
  expect(await n(pg, `from bills where company_id = $1 and purchase_order_id is not null and match_status = 'matched'`, companyId)).toBe(1);
  // Goods received and billed leave nothing in "goods received not invoiced" but the part delivery still to be billed.
  const bal = async (code: string) => Number((await one<{ v: string }>(pg, `select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = $2`, companyId, [code]))[0]!.v);
  expect(await bal('2005')).toBe(-3 * 1_320_000);
  // Three sales took goods out at cost; a count is handed in and waiting, one bag short and one cable over.
  expect(await n(pg, `from (select distinct source_id from stock_movements where company_id = $1 and kind = 'sold') s`, companyId)).toBe(3);
  expect(await bal('5050')).toBeGreaterThan(0);
  expect((await one<{ status: string; differences: number }>(pg,
    `select status, (select count(*)::int from jsonb_array_elements(lines) l where (l->>'difference')::numeric <> 0) as differences from stock_counts where company_id = $1`, companyId)))
    .toEqual([{ status: 'submitted', differences: 2 }]);
  // The stock ledger and the books agree: inventory in the books is the value held, item by item.
  const held = Number((await one<{ v: string }>(pg, `select coalesce(sum(value_minor), 0)::text as v from stock_values where company_id = $1`, companyId))[0]!.v);
  expect(await bal('1200')).toBe(held);
  expect(held).toBeGreaterThan(0);
  // Nothing went below zero, and nothing was sent to KRA (eTIMS is off).
  expect(await n(pg, `from (select item_id, location_id from stock_movements where company_id = $1 group by 1, 2 having sum(quantity) < 0) x`, companyId)).toBe(0);
  expect(await n(pg, `from etims_submissions where company_id = $1`, companyId)).toBe(0);
}

describe('sample data (npm run dev:seed)', () => {
  it('adds the sample company with every module filled in, and adds nothing the second time', async () => {
    setClock(`${TODAY}T06:00:00Z`); // 09:00 in Nairobi
    const { pg, owner, deps } = await database();
    const first = await seedSample(pg, deps);
    expect(first.kind).toBe('created');
    expect(first.added).toHaveLength(22);
    expect(first.added).toContain('two notices on Home');
    // Two or three people at each of the twelve clients: one main contact, whose details are the client's, and what each gets.
    const people = await one<{ n: number; mains: number; same: boolean }>(pg,
      `select count(*)::int as n, (count(*) filter (where k.is_primary))::int as mains,
              bool_and(not k.is_primary or (k.name, k.email, k.phone) is not distinct from (c.contact_name, c.email, c.phone)) as same
         from client_contacts k join clients c on c.id = k.client_id
        where k.company_id = $1 and c.id in (select client_id from client_contacts where not is_primary) group by c.id`,
      (await pg.query<{ id: string }>(`select id from companies where legal_name = $1`, [SAMPLE_NAME])).rows[0]!.id);
    expect(people).toHaveLength(12);
    expect(people.every((p) => (p.n === 2 || p.n === 3) && p.mains === 1 && p.same)).toBe(true);
    expect(first.added.slice(-3)).toEqual([expect.stringMatching(/second bank account/), expect.stringMatching(/eight assets/), 'two bank statements and one from M-Pesa']);
    const { rows } = await pg.query<{ id: string }>(`select id from companies where legal_name = $1`, [SAMPLE_NAME]);
    const companyId = rows[0]!.id;
    await expectModules(pg, companyId, owner);

    // A support plan, and requests on both sides of their targets.
    expect(await n(pg, `from support_plans where company_id = $1 and recurring_invoice_id is not null and status = 'active'`, companyId)).toBe(1);
    expect(await n(pg, `from tickets t join support_plans p on p.id = t.plan_id where t.company_id = $1 and p.client_id = t.client_id`, companyId)).toBeGreaterThan(0);
    // Hours on a request of the plan that has a project, two ratings, and last month's report.
    expect(await n(pg, `from time_entries e join tickets t on t.id = e.ticket_id join support_plans p on p.id = t.plan_id where e.company_id = $1 and e.project_id = p.project_id`, companyId)).toBe(2);
    expect(await n(pg, `from ticket_ratings where company_id = $1 and rated_at is not null`, companyId)).toBe(2);
    expect(await n(pg, `from service_reports where company_id = $1`, companyId)).toBe(1);
    const late = await n(pg, `from tickets where company_id = $1 and status <> 'closed' and (breached_response or breached_resolution)`, companyId);
    expect(late).toBeGreaterThan(0);
    expect(late).toBeLessThan(9);
    expect(await n(pg, `from tickets where company_id = $1 and (first_response_due < opened_at or resolution_due < first_response_due)`, companyId)).toBe(0);
    // A dozen requests at the help desk: every status, several clients and ages, and times that agree with each other.
    const desk = await one<{ status: string; n: number }>(pg, `select status, count(*)::int as n from tickets where company_id = $1 group by 1 order by 1`, companyId);
    expect(desk).toEqual([{ status: 'closed', n: 3 }, { status: 'new', n: 3 }, { status: 'open', n: 3 }, { status: 'resolved', n: 1 }, { status: 'waiting_client', n: 2 }]);
    expect(await n(pg, `from (select distinct client_id from tickets where company_id = $1 and contact_id is not null) x`, companyId)).toBe(12);
    expect(await n(pg, `from tickets where company_id = $1 and (opened_at > now() or first_responded_at < opened_at or resolved_at < opened_at or closed_at < resolved_at)`, companyId)).toBe(0);
    expect(await n(pg, `from ticket_events e join tickets t on t.id = e.ticket_id where e.company_id = $1 and (e.at < t.opened_at or e.at > now())`, companyId)).toBe(0);
    expect(await n(pg, `from tickets where company_id = $1 and opened_at < now() - interval '14 days'`, companyId)).toBe(3);
    expect(await one<{ number: string }>(pg, `select number from tickets where company_id = $1 order by opened_at`, companyId).then((r) => r.map((x) => x.number.slice(-4))))
      .toEqual(Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(4, '0')));

    // Help articles and saved replies: one with a newer version waiting, one draft, and opens inside the last 13 weeks.
    expect(await one<object>(pg, `select status, count(*)::int as n from kb_articles where company_id = $1 group by 1 order by 1`, companyId)).toEqual([{ status: 'draft', n: 1 }, { status: 'published', n: 6 }]);
    expect(await n(pg, `from kb_article_versions where company_id = $1`, companyId)).toBe(8);
    expect(await n(pg, `from kb_article_reads where company_id = $1 and (day > current_date + 1 or day < current_date - 91)`, companyId)).toBe(0);
    expect(await one<object>(pg, `select shared, count(*)::int as n from canned_replies where company_id = $1 group by 1 order by 1`, companyId)).toEqual([{ shared: false, n: 1 }, { shared: true, n: 3 }]);
    // The library in two folders, three files with later versions, and papers on clients and invoices.
    const docs = `from attachments where company_id = $1`;
    expect([await n(pg, `${docs} and in_library`, companyId), await n(pg, `${docs} and version_no > 1`, companyId), await n(pg, `${docs} and client_id is not null`, companyId)]).toEqual([11, 3, 5]);
    expect(await n(pg, `${docs} and invoice_id is not null and retention_kind = 'tax_record' and retention_until > current_date + 2500`, companyId)).toBe(2);
    expect(await n(pg, `${docs} and retention_kind = 'contract' and retention_until is null`, companyId)).toBe(1);
    // Axyon's four starting templates, and one proposal made from a quote and filed on it.
    expect([await n(pg, `from doc_templates where company_id = $1`, companyId), await n(pg, `from generated_documents g join attachments a on a.id = g.attachment_id where g.company_id = $1 and a.quote_id = g.quote_id and not g.unreviewed`, companyId)]).toEqual([4, 1]);

    const before = await everything(pg, companyId);
    const second = await seedSample(pg, deps);
    expect(second).toEqual({ kind: 'topped-up', company: SAMPLE_NAME, owner: owner.email, added: [] });
    expect(await everything(pg, companyId)).toEqual(before);

    // AXYON_SEED_GOODS=1: goods are switched on and stock is added, once.
    const goods = await seedSample(pg, deps, { goods: true });
    expect(goods).toEqual({ kind: 'topped-up', company: SAMPLE_NAME, owner: owner.email, added: [expect.stringMatching(/^goods: /)] });
    await expectGoods(pg, companyId);
    const withGoods = await everything(pg, companyId);
    expect(await seedSample(pg, deps, { goods: true })).toEqual({ kind: 'topped-up', company: SAMPLE_NAME, owner: owner.email, added: [] });
    // Without the switch, a company that now holds goods is still left as it is.
    expect(await seedSample(pg, deps)).toEqual({ kind: 'topped-up', company: SAMPLE_NAME, owner: owner.email, added: [] });
    expect(await everything(pg, companyId)).toEqual(withGoods);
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
    expect(first.added).toHaveLength(19);
    expect(first.added.at(-4)).toMatch(/recent invoices/);
    // RADD is a services firm: no goods unless the seed is told to (expectModules checks there are none).
    expect(first.added.some((a) => a.startsWith('goods'))).toBe(false);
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

  it('fills a named company that has no clients yet: what needs clients waits, and comes once there are some', async () => {
    setClock(`${TODAY}T06:00:00Z`);
    const { pg, deps } = await database();
    const app = buildApp(defaultDeps(tickingDatabase(pg), box, { passwordParams: { N: 2 ** 10, r: 8, p: 1 } }));
    await app.ready();
    const signup = await app.inject({ method: 'POST', url: '/v1/signup', payload: { companyName: 'Mpya Traders Ltd', plan: 'business', ownerName: 'Neema Owner', email: 'neema@mpya.example', password: 'Nairobi rains in November' } });
    expect(signup.statusCode).toBe(201);
    await app.close();
    const id: string = signup.json().companyId;
    const first = await seedSample(pg, deps, { company: 'Mpya Traders Ltd' });
    expect(first.added.some((a) => a.startsWith('people'))).toBe(true);
    expect(first.added.some((a) => /leads|projects|repeating/.test(a))).toBe(false);
    expect(await n(pg, `from crm_leads where company_id = $1`, id)).toBe(0);
    const ctx: SeedContext = { pg, deps, owner: { id: signup.json().userId, email: 'neema@mpya.example', name: 'Neema Owner' }, today: TODAY, companyId: id };
    for (const [i, name] of ['Mto Water Services', 'Kilimani School', 'Pwani Traders', 'Baraka Logistics'].entries()) {
      await actIn(ctx)(ctx.owner.id, (sql, a) => createClient(sql, deps, a, { name, kraPin: `P05123456${i}A`, email: `accounts${i}@client.example` }));
    }
    const second = await seedSample(pg, deps, { company: 'Mpya Traders Ltd' });
    expect(second.added).toEqual(expect.arrayContaining(['leads, deals and follow-ups', 'projects, tasks and time']));
    await pg.close();
  }, 600_000);

  // Review of pull request 52, L8, and its second review: naming a company is not enough to have its books opened.
  it('refuses to run in production, and opens locked books only for a company the seed made itself', async () => {
    setClock(`${TODAY}T06:00:00Z`);
    const { pg, owner, deps } = await database();
    const made = await createSampleCompany(pg, deps, owner);
    const ctx: SeedContext = { pg, deps, owner, today: TODAY, companyId: made.companyId };
    const lock = await lockedThrough(ctx);
    expect(lock).toBe('2026-10-31');
    const unlocks = (companyId = made.companyId) => n(pg, `from audit_log where company_id = $1 and action = 'books.reopened'`, companyId);
    const before = await everything(pg, made.companyId);

    // NODE_ENV=production: the seed stops before it looks at anything.
    vi.stubEnv('NODE_ENV', 'production');
    await expect(seedSample(pg, deps)).rejects.toThrow(/development only, and NODE_ENV is production/);
    await expect(seedSample(pg, deps, { company: SAMPLE_NAME })).rejects.toThrow(SeedStop);
    let ran = 0;
    await expect(withBooksReopened(ctx, '2026-10-01', 'In production', 'work', async () => { ran += 1; })).rejects.toThrow(/development only/);
    vi.unstubAllEnvs();
    expect([ran, await everything(pg, made.companyId), await lockedThrough(ctx)]).toEqual([0, before, lock]);

    // The company the seed made carries the seed's mark on its creation record, whatever it is called later.
    expect(await madeBySeed(ctx)).toBe(true);
    await pg.query(`update companies set legal_name = 'RADD ltd' where id = $1`, [made.companyId]);
    expect(await withBooksReopened(ctx, '2026-10-01', 'Sample work for a locked month (test)', 'work', async () => { ran += 1; expect(await lockedThrough(ctx)).toBe('2026-09-30'); })).toBe(true);
    expect([ran, await lockedThrough(ctx), await unlocks()]).toEqual([1, lock, 1]);
    // Locked again to the same day whatever the work did.
    await expect(withBooksReopened(ctx, '2026-10-01', 'Sample work that fails (test)', 'work', async () => { throw new Error('the work failed'); })).rejects.toThrow('the work failed');
    expect([await lockedThrough(ctx), await unlocks()]).toEqual([lock, 2]);

    // A real company: made by signing up, not by the seed, with its books locked through November.
    const app = buildApp(defaultDeps(tickingDatabase(pg), box, { passwordParams: { N: 2 ** 10, r: 8, p: 1 } }));
    await app.ready();
    const signup = await app.inject({ method: 'POST', url: '/v1/signup', payload: { companyName: 'Halisi Traders Ltd', plan: 'business', ownerName: 'Halima Owner', email: 'halima@halisi.example', password: 'Nairobi rains in November' } });
    expect(signup.statusCode).toBe(201);
    await app.close();
    const real: SeedContext = { pg, deps, owner: { id: signup.json().userId, email: 'halima@halisi.example', name: 'Halima Owner' }, today: TODAY, companyId: signup.json().companyId };
    await actIn(real)(real.owner.id, (sql, a) => lockPeriod(sql, deps, a, { through: '2026-11-30' }));
    expect([await madeBySeed(real), await lockedThrough(real)]).toEqual([false, '2026-11-30']);
    // Work dated in its locked months is not done, its books stay locked, and what was left out is noted. Work in its open months runs.
    expect(await withBooksReopened(real, '2026-10-01', 'A real company (test)', 'sample payroll', async () => { ran += 1; })).toBe(false);
    expect(await withBooksReopened(real, '2026-12-01', 'A real company, an open month (test)', 'this month', async () => { ran += 1; })).toBe(true);
    expect([ran, real.leftLocked, await lockedThrough(real), await unlocks(real.companyId)]).toEqual([2, ['sample payroll'], '2026-11-30', 0]);
    // A forged mark added later changes nothing: the creation record is the first one.
    await pg.query(`insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, $2::uuid, 'company.created', 'company', $3, '{"sample": true}')`, [real.companyId, real.owner.id, real.companyId]);
    expect(await madeBySeed(real)).toBe(false);

    // (A company with a few clients, which the top-ups need.)
    for (const [i, name] of ['Mto Water Services', 'Kilimani School', 'Pwani Traders', 'Baraka Logistics'].entries()) {
      await actIn(real)(real.owner.id, (sql, a) => createClient(sql, deps, a, { name, kraPin: `P05123456${i}A`, email: `accounts${i}@client.example` }));
    }
    // The reviewer's point: named in AXYON_SEED_COMPANY, the real company was reopened and had sample assets posted. Now it is topped up without that.
    const result = await seedSample(pg, deps, { company: 'Halisi Traders Ltd' });
    expect(result).toMatchObject({ kind: 'topped-up', company: 'Halisi Traders Ltd', leftLocked: ['payroll for the last two months', 'sample assets, small items and a vehicle'] });
    expect([await lockedThrough(real), await unlocks(real.companyId)]).toEqual(['2026-11-30', 0]);
    expect(await n(pg, `from fixed_assets where company_id = $1`, real.companyId)).toBe(0);
    expect(await n(pg, `from depreciation_runs where company_id = $1`, real.companyId)).toBe(0);
    expect(await n(pg, `from journal_entries where company_id = $1 and entry_date <= '2026-11-30'`, real.companyId)).toBe(0);
    expect(result.added.some((a) => /assets/.test(a))).toBe(false);
    await pg.close();
  }, 600_000);

  it('works with online payments off: everything is added but the demo payment keys, goods included', async () => {
    setClock(`${TODAY}T06:00:00Z`);
    const { pg, owner, deps } = await database(false);
    const first = await seedSample(pg, deps, { goods: true });
    expect(first.kind).toBe('created');
    expect(first.added).toHaveLength(23);
    const companyId = (await pg.query<{ id: string }>(`select id from companies where legal_name = $1`, [SAMPLE_NAME])).rows[0]!.id;
    // No provider keys were saved, and money in still has its accounts and its payments.
    expect(await n(pg, `from payment_settings where company_id = $1`, companyId)).toBe(0);
    expect(await n(pg, `from money_accounts where company_id = $1`, companyId)).toBe(6);
    expect(await n(pg, `from fixed_assets where company_id = $1`, companyId)).toBe(8);
    expect(await n(pg, `from depreciation_runs where company_id = $1 and status = 'posted'`, companyId)).toBe(2);
    await expectGoods(pg, companyId);
    const before = await everything(pg, companyId);
    expect(await seedSample(pg, deps, { goods: true })).toEqual({ kind: 'topped-up', company: SAMPLE_NAME, owner: owner.email, added: [] });
    expect(await everything(pg, companyId)).toEqual(before);
    await pg.close();
  }, 600_000);
});
