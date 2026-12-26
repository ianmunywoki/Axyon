import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { ATTENTION_ORDER, orderAttention } from '../src/services/home.js';
import { registerForVat } from './vat-kit.js';

// Modules that know about each other (services/connections.ts, migration 0021): a client's records in
// every module, a won deal starting a project, a project's money and time, an employee's work, and
// Home's Needs attention from every module. Each part only for the roles that may see it.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-17T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;

class Client {
  cookie?: string;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method,
      url,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await registerForVat(pg, signup.body.companyId);
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
}

async function member(companyId: string, email: string, role: string) {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, id };
}

const line = (description: string, rate: number) => ({ description, quantity: 1, rate, vat: 'standard', account: '4010' });

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST }));
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('connected modules', () => {
  let owner: Awaited<ReturnType<typeof onboard>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let acc: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let hr: Awaited<ReturnType<typeof member>>;
  let staff: Awaited<ReturnType<typeof member>>;
  let sales: Awaited<ReturnType<typeof member>>;
  let lead: Awaited<ReturnType<typeof member>>;
  let base: string;
  let crm: string;
  let clientId: string;
  let otherClientId: string;
  let wonId: string;
  let projectId: string;
  const stage = async (name: string) => ((await owner.c.get(`${crm}/stages`)).body as { id: string; name: string }[]).find((s) => s.name === name)!.id;

  beforeAll(async () => {
    owner = await onboard('ian@radd.co.ke', 'RADD Limited');
    other = await onboard('boss@other.co.ke', 'Other Limited');
    base = `/v1/companies/${owner.companyId}`;
    crm = `${base}/crm`;
    acc = await member(owner.companyId, 'faith@radd.co.ke', 'Accountant');
    viewer = await member(owner.companyId, 'wanja@radd.co.ke', 'Viewer');

    // This company's owner has set its Accountant and Viewer as they were before 17 Dec 2026
    // (Settings › Roles), so these tests keep testing the module, not the defaults
    // (test/roles.test.ts and test/access-matrix.test.ts test the defaults).
    await pg.query(
      `insert into role_permissions (company_id, role_id, module, action)
       select $1, r.id, g.module, g.action from roles r
         join (values ('Accountant', 'crm', 'view'), ('Accountant', 'projects', 'create'), ('Accountant', 'payroll', 'view'),
                      ('Viewer', 'crm', 'view'), ('Viewer', 'projects', 'view')) as g(role_name, module, action) on g.role_name = r.name
        where r.company_id = $1
          and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = g.module and p.action = g.action)`,
      [owner.companyId],
    );
    hr = await member(owner.companyId, 'njeri@radd.co.ke', 'HR');
    staff = await member(owner.companyId, 'kevin@radd.co.ke', 'Employee');
    sales = await member(owner.companyId, 'owen@radd.co.ke', 'Sales');
    // A company's own role: projects, nothing else.
    await pg.query(`insert into roles (company_id, name) values ($1, 'Project lead')`, [owner.companyId]);
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'projects', 'view' from roles where company_id = $1 and name = 'Project lead'`, [owner.companyId]);
    lead = await member(owner.companyId, 'paul@radd.co.ke', 'Project lead');
    clientId = (await owner.c.post(`${base}/clients`, { name: 'Pwani Hotels', kraPin: 'P051889203K' })).body.id;
    otherClientId = (await owner.c.post(`${base}/clients`, { name: 'Someone Else', kraPin: 'P055555555E' })).body.id;
    const deal = await owner.c.post(`${crm}/deals`, { title: 'Pwani guest Wi-Fi', clientId, value: 1_250_000_00, division: 'Digital' });
    expect(deal.status).toBe(201);
    wonId = deal.body.id;
    expect((await owner.c.post(`${crm}/deals/${wonId}/move`, { stageId: await stage('Won') })).status).toBe(200);
  });

  it('starts a project from a won deal, with its client, value and division, and keeps the link both ways', async () => {
    // Needs projects:create and crm:view: Sales can't make projects, Viewer and HR can't either.
    for (const who of [sales, viewer, hr, staff, lead]) expect((await who.c.post(`${crm}/deals/${wonId}/project`, {})).status).toBe(403);
    // Another company can't reach the deal at all.
    expect((await other.c.post(`/v1/companies/${other.companyId}/crm/deals/${wonId}/project`, {})).status).toBe(404);

    const res = await owner.c.post(`${crm}/deals/${wonId}/project`, { clientId: otherClientId, billingType: 'fixed_price', status: 'active' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ code: 'PRJ-26-0001', name: 'Pwani guest Wi-Fi', clientId, clientName: 'Pwani Hotels', budget: 1_250_000_00, division: 'Digital', status: 'active' });
    projectId = res.body.id;

    // The deal shows its project; the project knows its deal.
    expect((await owner.c.get(`${crm}/deals/${wonId}`)).body.deal.project).toEqual({ id: projectId, code: 'PRJ-26-0001', name: 'Pwani guest Wi-Fi' });
    expect((await owner.c.get(`${base}/projects/${projectId}/connections`)).body.deal).toMatchObject({ id: wonId, title: 'Pwani guest Wi-Fi', outcome: 'won', value: 1_250_000_00 });
    // Sales may see the deal but not projects: the link isn't shown to them.
    expect((await sales.c.get(`${crm}/deals/${wonId}`)).body.deal.project).toBeNull();
    const audit = await pg.query<{ detail: Record<string, unknown> }>(`select detail from audit_log where action = 'crm.deal_project_started'`);
    expect(audit.rows[0]!.detail).toEqual({ title: 'Pwani guest Wi-Fi', project: 'PRJ-26-0001' });

    // One project per deal; only a won deal; only once the lead is a client.
    expect((await owner.c.post(`${crm}/deals/${wonId}/project`, {})).body.error.code).toBe('DEAL_HAS_PROJECT');
    const open = (await owner.c.post(`${crm}/deals`, { title: 'Still talking', clientId, value: 100_00 })).body;
    expect((await owner.c.post(`${crm}/deals/${open.id}/project`, {})).body.error.code).toBe('DEAL_NOT_WON');
    const prospect = await owner.c.post(`${crm}/leads`, { companyName: 'Mombasa Marine', personName: 'Ali' });
    expect(prospect.status, JSON.stringify(prospect.body)).toBe(201);
    const leadDealRes = await owner.c.post(`${crm}/deals`, { title: 'Marine radios', leadId: prospect.body.lead.id, value: 50_000_00 });
    expect(leadDealRes.status, JSON.stringify(leadDealRes.body)).toBe(201);
    const leadDeal = leadDealRes.body;
    await owner.c.post(`${crm}/deals/${leadDeal.id}/move`, { stageId: await stage('Won') });
    expect((await owner.c.post(`${crm}/deals/${leadDeal.id}/project`, {})).body.error.code).toBe('CLIENT_REQUIRED');
    expect((await owner.c.post(`${crm}/deals/not-a-uuid/project`, {})).status).toBe(404);
    // The project's own checks still apply.
    const won2 = (await owner.c.post(`${crm}/deals`, { title: 'Pwani CCTV', clientId, value: 400_000_00 })).body;
    await owner.c.post(`${crm}/deals/${won2.id}/move`, { stageId: await stage('Won') });
    expect((await owner.c.post(`${crm}/deals/${won2.id}/project`, { status: 'paused' })).body.error.code).toBe('INVALID_STATUS');
    // The Accountant may (projects:create and crm:view), and the form's own budget wins over the deal's value.
    const byAcc = await acc.c.post(`${crm}/deals/${won2.id}/project`, { name: 'CCTV install', budget: 300_000_00, division: null });
    expect(byAcc.status).toBe(201);
    expect(byAcc.body).toMatchObject({ name: 'CCTV install', budget: 300_000_00, division: null, clientId });

    // The link is set once: nobody can move it, not even the owner straight in the database.
    await expect(pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_app`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [owner.companyId, owner.userId]);
      await tx.query(`update projects set deal_id = null where id = $1`, [projectId]);
    })).rejects.toThrow(/permission denied/);
    // Nor point a new project at another company's deal.
    const theirs = (await other.c.post(`/v1/companies/${other.companyId}/clients`, { name: 'Theirs', kraPin: 'P051111111A' })).body;
    const theirDeal = (await other.c.post(`/v1/companies/${other.companyId}/crm/deals`, { title: 'Their deal', clientId: theirs.id, value: 1 })).body;
    await expect(pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_app`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [owner.companyId, owner.userId]);
      await tx.query(`insert into projects (company_id, code, year, seq, name, owner_id, created_by, deal_id) values ($1, 'PRJ-26-0099', 2026, 99, 'X', $2, $2, $3)`, [owner.companyId, owner.userId, theirDeal.id]);
    })).rejects.toThrow(/foreign key/);
  });

  it('shows a project its invoices, payments and time, each only to roles that may see them', async () => {
    // The deal's quote, accepted and invoiced, then paid in part.
    const q = await owner.c.post(`${crm}/deals/${wonId}/quote`, { issueDate: '2026-12-10', lines: [line('Pwani guest Wi-Fi', 1_250_000_00)] });
    expect(q.status).toBe(201);
    await owner.c.post(`${base}/quotes/${q.body.id}/response`, { accept: true, name: 'Grace' });
    const inv = await owner.c.post(`${base}/quotes/${q.body.id}/convert`, { issueDate: '2026-12-11' });
    expect(inv.status).toBe(201);
    const paid = await owner.c.post(`${base}/invoices/${inv.body.id}/receipts`, { date: '2026-12-15', channel: 'bank', amount: 500_000_00, reference: 'FT-PWANI-1', requestKey: randomUUID() });
    expect(paid.status).toBe(201);
    // Time: one billable entry, not billed yet.
    expect((await owner.c.post(`${base}/time`, { projectId, date: '2026-12-16', hours: 3.5 })).status).toBe(201);

    const forOwner = (await owner.c.get(`${base}/projects/${projectId}/connections`)).body;
    expect(forOwner.client).toEqual({ id: clientId, name: 'Pwani Hotels', code: expect.any(String) });
    expect(forOwner.invoices).toMatchObject({ count: 1, invoiced: inv.body.gross, owed: inv.body.gross - 500_000_00 });
    expect(forOwner.invoices.items[0]).toMatchObject({ id: inv.body.id, source: 'quote', outstanding: inv.body.gross - 500_000_00 });
    expect(forOwner.payments).toMatchObject({ count: 1, total: 500_000_00 });
    expect(forOwner.time).toEqual({ hours: 3.5, notBillable: 0, unbilled: 3.5, onDraft: 0, invoiced: 0 });

    // Viewer sees projects, the pipeline, invoices and payments: all of it.
    expect(Object.keys((await viewer.c.get(`${base}/projects/${projectId}/connections`)).body).sort()).toEqual(['client', 'deal', 'invoices', 'payments', 'time']);
    // A role with projects alone sees the project's client and time, never the deal or the money.
    const forLead = (await lead.c.get(`${base}/projects/${projectId}/connections`)).body;
    expect(Object.keys(forLead).sort()).toEqual(['client', 'time']);
    // No projects:view, no project: Sales, HR and Employee are refused; another company finds nothing.
    for (const who of [sales, hr, staff]) expect((await who.c.get(`${base}/projects/${projectId}/connections`)).status).toBe(403);
    expect((await other.c.get(`/v1/companies/${other.companyId}/projects/${projectId}/connections`)).status).toBe(404);
  });

  it('shows on a client’s page each module’s records, only to roles that may see that module', async () => {
    await owner.c.post(`${base}/recurring-invoices`, { clientId, lines: [line('Managed Wi-Fi', 80_000_00)], frequency: 'monthly', dayOfMonth: 1, startDate: '2027-01-01' });
    await owner.c.post(`${crm}/activities`, { kind: 'follow_up', subject: 'Check the guest portal', dueDate: '2026-12-15', dealId: wonId });
    await owner.c.post(`${crm}/activities`, { kind: 'call', subject: 'Kick-off call', dealId: wonId });

    const all = (await owner.c.get(`${base}/clients/${clientId}/connections`)).body;
    expect(Object.keys(all).sort()).toEqual(['activity', 'deals', 'invoices', 'payments', 'projects', 'quotes', 'recurring']);
    expect(all.deals.won).toMatchObject({ count: 2, value: 1_650_000_00 });
    expect(all.deals.open).toMatchObject({ count: 1, value: 100_00 });
    expect(all.projects).toMatchObject({ count: 2, open: 2 });
    expect(all.quotes).toMatchObject({ count: 1, open: 0, items: [{ status: 'converted' }] });
    expect(all.invoices).toMatchObject({ count: 1, owed: expect.any(Number), overdue: 0 });
    expect(all.payments).toMatchObject({ count: 1, total: 500_000_00, items: [{ invoiceNumber: expect.any(String), channel: 'bank' }] });
    expect(all.recurring).toMatchObject({ count: 1, active: 1, items: [{ frequency: 'monthly', nextDate: '2027-01-01' }] });
    // Open first by date, the late one marked; done last.
    expect(all.activity).toMatchObject({ count: 2, open: 1 });
    expect(all.activity.items.map((a: { subject: string; late: boolean }) => [a.subject, a.late])).toEqual([['Check the guest portal', true], ['Kick-off call', false]]);

    // Sales: clients and the pipeline only.
    expect(Object.keys((await sales.c.get(`${base}/clients/${clientId}/connections`)).body).sort()).toEqual(['activity', 'deals']);
    // Viewer and Accountant see every module they can open.
    expect(Object.keys((await viewer.c.get(`${base}/clients/${clientId}/connections`)).body).sort()).toEqual(Object.keys(all).sort());
    expect(Object.keys((await acc.c.get(`${base}/clients/${clientId}/connections`)).body).sort()).toEqual(Object.keys(all).sort());
    // Without clients:view, nothing; another company's client is not found; a bad id is not found.
    for (const who of [hr, staff, lead]) expect((await who.c.get(`${base}/clients/${clientId}/connections`)).status).toBe(403);
    expect((await other.c.get(`/v1/companies/${other.companyId}/clients/${clientId}/connections`)).status).toBe(404);
    expect((await owner.c.get(`${base}/clients/nope/connections`)).status).toBe(404);
  });

  it('shows an employee’s tasks, time and claims through their sign-in, each only with its permission', async () => {
    const emp = (await owner.c.post(`${base}/people/employees`, { name: 'Kevin Ochieng', startDate: '2026-02-01', kraPin: 'A000000002Z' })).body.employee;
    // Not linked yet: there is nothing to show beyond that.
    expect((await owner.c.get(`${base}/people/employees/${emp.id}/connections`)).body).toEqual({ linked: false });
    expect((await owner.c.put(`${base}/people/employees/${emp.id}/account`, { userId: staff.id })).status).toBe(200);
    const task = (await owner.c.post(`${base}/tasks`, { title: 'Install the access points', projectId, assigneeId: staff.id, dueDate: '2026-12-16' })).body;
    expect((await staff.c.post(`${base}/time`, { projectId, taskId: task.id, date: '2026-12-16', hours: 6 })).status).toBe(201);
    expect((await staff.c.post(`${base}/claims`, { title: 'Cable and clips', lines: [{ date: '2026-12-16', description: 'Cable', account: '6400', amount: 4_500_00 }] })).status).toBe(201);

    const forOwner = (await owner.c.get(`${base}/people/employees/${emp.id}/connections`)).body;
    expect(forOwner.account).toMatchObject({ userId: staff.id, role: 'Employee', active: true });
    expect(forOwner.tasks).toMatchObject({ count: 1, late: 1, items: [{ title: 'Install the access points', projectCode: 'PRJ-26-0001', late: true }] });
    expect(forOwner.time).toMatchObject({ month: '2026-12', hours: 6, billable: 6, byProject: [{ projectId, hours: 6 }] });
    expect(forOwner.claims).toMatchObject({ count: 1, open: 1, items: [{ title: 'Cable and clips', total: 4_500_00, status: 'submitted' }] });
    // HR sees the record, not projects, claims or the team: only that it is linked.
    expect((await hr.c.get(`${base}/people/employees/${emp.id}/connections`)).body).toEqual({ linked: true });
    // No hr:view: refused. Another company: not found.
    for (const who of [acc, viewer, sales, staff]) expect((await who.c.get(`${base}/people/employees/${emp.id}/connections`)).status).toBe(403);
    expect((await other.c.get(`/v1/companies/${other.companyId}/people/employees/${emp.id}/connections`)).status).toBe(404);
  });

  it('draws Home’s Needs attention from every module, once each, red first, never your own to decide', async () => {
    // Waiting: Kevin's claim (above), the Accountant's own claim, a leave request, an accepted quote,
    // a journal over the limit by the Accountant.
    expect((await acc.c.post(`${base}/claims`, { title: 'Taxi', lines: [{ date: '2026-12-16', description: 'Taxi', account: '6400', amount: 1_500_00 }] })).status).toBe(201);
    expect((await staff.c.post(`${base}/people/me/leave`, { type: 'annual', startDate: '2026-12-28', endDate: '2026-12-29' })).status).toBe(201);
    const q2 = (await owner.c.post(`${base}/quotes`, { clientId, issueDate: '2026-12-16', lines: [line('Extra access points', 90_000_00)] })).body;
    await owner.c.post(`${base}/quotes/${q2.id}/response`, { accept: true, name: 'Grace' });
    const j = await acc.c.post(`${base}/journals`, { date: '2026-12-10', memo: 'Year-end accrual', lines: [{ account: '6100', debit: 30_000_000 }, { account: '1010', credit: 30_000_000 }] });
    expect(j.status).toBe(202);

    const kinds = async (c: Client) => ((await c.get(`${base}/home`)).body.attention as { kind: string; tone: string; count?: number }[]);
    const own = await kinds(owner.c);
    expect(own.map((a) => a.kind)).toEqual(expect.arrayContaining(['claims_waiting', 'leave_waiting', 'quotes_accepted', 'journals_waiting', 'crm_followups']));
    expect(new Set(own.map((a) => a.kind)).size).toBe(own.length);
    // Red first, then the agreed order.
    const firstAmber = own.findIndex((a) => a.tone !== 'critical');
    expect(own.slice(firstAmber).every((a) => a.tone !== 'critical')).toBe(true);
    const ranks = own.slice(firstAmber).map((a) => (ATTENTION_ORDER as readonly string[]).indexOf(a.kind));
    expect(ranks).toEqual([...ranks].sort((x, y) => x - y));
    expect(own.find((a) => a.kind === 'claims_waiting')!.count).toBe(2);

    // The Accountant approves claims but not their own, sees accepted quotes, and never leave or journals they posted.
    const forAcc = await kinds(acc.c);
    expect(forAcc.find((a) => a.kind === 'claims_waiting')!.count).toBe(1);
    expect(forAcc.map((a) => a.kind)).toEqual(expect.arrayContaining(['quotes_accepted']));
    expect(forAcc.map((a) => a.kind)).not.toEqual(expect.arrayContaining(['leave_waiting']));
    expect(forAcc.map((a) => a.kind)).not.toContain('journals_waiting');
    // HR: leave, nothing about money.
    const forHr = (await kinds(hr.c)).map((a) => a.kind);
    expect(forHr).toContain('leave_waiting');
    expect(forHr.filter((k) => ['claims_waiting', 'quotes_accepted', 'journals_waiting', 'overdue', 'bills_due', 'payments_review'].includes(k))).toEqual([]);
    // Kevin (Employee): only his own late task.
    expect((await kinds(staff.c)).map((a) => a.kind)).toEqual(['my_tasks']);
    // Sales and the Viewer decide nothing.
    for (const c of [sales.c, viewer.c]) {
      expect((await kinds(c)).map((a) => a.kind).filter((k) => k.endsWith('_waiting') || k === 'claims_to_pay' || k === 'quotes_accepted')).toEqual([]);
    }
  });

  it('orders and de-duplicates attention items', () => {
    const items = [
      { kind: 'vat_return', tone: 'warning' },
      { kind: 'claims_waiting', tone: 'warning' },
      { kind: 'overdue', tone: 'critical' },
      { kind: 'claims_waiting', tone: 'warning', dup: true },
      { kind: 'my_tasks', tone: 'warning' },
      { kind: 'bills_due', tone: 'critical' },
      { kind: 'something_new', tone: 'warning' },
    ];
    expect(orderAttention(items).map((a) => a.kind)).toEqual(['overdue', 'bills_due', 'my_tasks', 'claims_waiting', 'vat_return', 'something_new']);
    expect(orderAttention(items).some((a) => 'dup' in a)).toBe(false);
  });
});
