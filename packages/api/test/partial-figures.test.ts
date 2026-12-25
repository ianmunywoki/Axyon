import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CASH_BASIS_ENTRIES } from '../src/services/reports.js';
import { makeKit, member, onboard, type Kit } from './gate2-kit.js';

/**
 * Three faults found while planning the report builder (25 Dec 2026). Some tables show a person without the
 * grant only their own rows, and refuse nothing, so a sum over them is short with no error: a time bill's
 * hours, and Home's count of leave to decide (which no role made in Settings can meet). And the cash basis read any number of entries into memory.
 */
let kit: Kit;
let o: Awaited<ReturnType<typeof onboard>>;
let projectId: string;
let clientId: string;

/** Someone in a role of the company's own, holding exactly these grants. */
async function holding(name: string, grants: string[]) {
  const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, $2) returning id`, [o.companyId, name]);
  for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [o.companyId, rows[0]!.id, ...g.split(':')]);
  return member(kit, o.companyId, `${name.toLowerCase()}@partial.co.ke`, name);
}

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'));
  o = await onboard(kit, 'ian@partial.co.ke', 'Partial Ltd');
  clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).body.id;
  projectId = (await o.c.post(`${o.base}/projects`, { name: 'Website', clientId, billingType: 'time_and_materials', rate: 300_000, status: 'active' })).body.id;
});
afterAll(async () => { await kit?.close(); });

describe('a draft invoice for time', () => {
  it('is opened, issued and deleted only by someone who sees all of its time', async () => {
    const clerk = await holding('Clerk', ['invoices:view', 'invoices:create']);
    const entry = (await o.c.post(`${o.base}/time`, { projectId, date: '2026-12-09', hours: 2 })).body.id;
    const draft = (await o.c.post(`${o.base}/projects/${projectId}/time-bills`, { entryIds: [entry] })).body;
    expect(draft).toMatchObject({ hours: 2, entries: 1 });
    const lines = draft.lines.map((l: object) => ({ ...l }));
    const one = `${o.base}/time-bills/${draft.id}`;
    expect((await clerk.c.get(one)).status).toBe(403);
    expect((await clerk.c.post(`${one}/invoice`, { issueDate: '2026-12-10', lines })).status).toBe(403);
    expect((await clerk.c.req('DELETE', one)).status).toBe(403);
    // Nothing was half done.
    expect((await o.c.get(one)).body).toMatchObject({ status: 'draft', hours: 2, entries: 1 });
    expect((await o.c.post(`${one}/invoice`, { issueDate: '2026-12-10', lines })).status).toBe(201);
    expect((await kit.pg.query(`select 1 from time_entries where time_bill_id = $1 and invoice_id is null`, [draft.id])).rows).toEqual([]);
  });
});

describe('leave waiting, on Home', () => {
  it('is counted only for someone who sees the team’s leave', async () => {
    const staff = await member(kit, o.companyId, 'kevin@partial.co.ke', 'Employee');
    const emp = (await o.c.post(`${o.base}/people/employees`, { name: 'Kevin Ochieng', startDate: '2026-02-01', kraPin: 'A000000002Z' })).body.employee;
    expect((await o.c.put(`${o.base}/people/employees/${emp.id}/account`, { userId: staff.id })).status).toBe(200);
    expect((await staff.c.post(`${o.base}/people/me/leave`, { type: 'annual', startDate: '2026-12-28', endDate: '2026-12-29' })).status).toBe(201);
    // Settings › Roles never makes a role that decides leave and can't see it.
    const odd = await o.c.post(`${o.base}/roles`, { name: 'Decider', grants: ['hr:approve'] });
    expect([odd.status, odd.body.error.code]).toEqual([400, 'INVALID_GRANTS']);
    // One put there otherwise is not told a count of what it can't see.
    const roleId = (await kit.pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, 'Approver') returning id`, [o.companyId])).rows[0]!.id;
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'hr', 'approve')`, [o.companyId, roleId]);
    const waiting = async (c: { get: (u: string) => Promise<{ body: { attention: { kind: string; count?: number }[] } }> }) => (await c.get(`${o.base}/home`)).body.attention.find((a) => a.kind === 'leave_waiting')?.count;
    await kit.pg.query(`update employees set user_id = null where id = $1`, [emp.id]);
    const approver = await member(kit, o.companyId, 'approver@partial.co.ke', 'Approver');
    expect(await waiting(approver.c)).toBeUndefined();
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'hr', 'view')`, [o.companyId, roleId]);
    expect(await waiting(approver.c)).toBe(1);
  });
});

describe('the cash basis', () => {
  it('counts the entries before it reads them, and stops past its limit; accrual goes on', async () => {
    const pl = (basis: string, to = '2026-12-31') => o.c.get(`${o.base}/reports/profit-and-loss?from=2026-12-01&to=${to}&basis=${basis}`);
    const { rows } = await kit.pg.query<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1`, [o.companyId]);
    // Another company's entries are not counted.
    const other = await onboard(kit, 'ann@elsewhere.co.ke', 'Elsewhere Ltd');
    const fill = async (company: string, user: string, from: number, n: number) => {
      await kit.pg.exec(`set session_replication_role = replica`);
      await kit.pg.query(`with e as (insert into journal_entries (company_id, seq, entry_date, memo, source_type, source_id, prepared_by)
          select $1, $3::int + g, '2026-12-05', 'Fill', 'journal', 'fill' || g, $2 from generate_series(1, $4::int) g returning id, company_id)
        insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor)
          select id, company_id, 1, '6120', 100, 0 from e union all select id, company_id, 2, '1010', 0, 100 from e`, [company, user, from, n]);
      await kit.pg.exec(`set session_replication_role = origin`);
    };
    await fill(other.companyId, other.userId, 1000, 10);
    await fill(o.companyId, o.userId, 1000, CASH_BASIS_ENTRIES - rows[0]!.n);
    expect((await pl('cash')).status).toBe(200);
    await fill(o.companyId, o.userId, 100_000, 1);
    const refused = await pl('cash');
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: 'CASH_BASIS_TOO_LARGE', message: expect.stringContaining('Choose Accrual') });
    expect((await pl('accrual')).status).toBe(200);
    // What comes after the last day isn't read, so it isn't counted.
    expect((await o.c.get(`${o.base}/reports/profit-and-loss?from=2026-11-01&to=2026-11-30&basis=cash`)).status).toBe(200);
  }, 120_000);
});
