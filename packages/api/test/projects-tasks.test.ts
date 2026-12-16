import { randomBytes } from 'node:crypto';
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
import { SYSTEM_ROLES } from '../src/services/permissions.js';

// Projects, tasks and time (migration 0018): permissions, self-service, isolation and billing time once.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
// Thursday 10 December 2026 in Nairobi. The week runs Monday 7 to Sunday 13.
const nowMs = Date.parse('2026-12-10T08:00:00Z');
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
  del = (url: string) => this.req('DELETE', url);
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
}

async function member(companyId: string, email: string, role: 'Owner' | 'Accountant' | 'Viewer') {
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

/** Run SQL as the app role, as one person in one company: what row-level security lets through. */
async function asApp<T>(companyId: string, userId: string, fn: (tx: { query: PGlite['query'] }) => Promise<T>): Promise<T> {
  return pg.transaction(async (tx) => {
    await tx.query(`set local role axyon_app`);
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return fn(tx as unknown as { query: PGlite['query'] });
  });
}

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

describe('projects, tasks and time', () => {
  let owner: Awaited<ReturnType<typeof onboard>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let accountant: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let base: string;
  let clientId: string;
  let tm: { id: string; code: string };
  let fixed: { id: string };
  let viewerTask: string;

  beforeAll(async () => {
    owner = await onboard('ian@radd.co.ke', 'RADD Limited');
    other = await onboard('boss@other.co.ke', 'Other Limited');
    base = `/v1/companies/${owner.companyId}`;
    accountant = await member(owner.companyId, 'faith@radd.co.ke', 'Accountant');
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
    clientId = (await owner.c.post(`${base}/clients`, { name: 'Pwani Hotels', kraPin: 'P051889203K' })).body.id;
  });

  it('gives Owner every projects permission, the Project manager view, create and edit, the Accountant view', async () => {
    const grants = (name: string) => SYSTEM_ROLES.find((r) => r.name === name)!.grants.filter(([m]) => m === 'projects').map(([, a]) => a).sort();
    expect(grants('Owner')).toEqual(['admin', 'approve', 'create', 'delete', 'edit', 'export', 'view']);
    expect(grants('Project manager')).toEqual(['create', 'edit', 'view']);
    expect(grants('Accountant')).toEqual(['view']);
    expect(grants('Viewer')).toEqual([]);
    // This company's Accountant also starts projects (set by its owner above).
    expect((await accountant.c.get(`${base}/access`)).body.permissions).toEqual(expect.arrayContaining(['projects:view', 'projects:create']));
    expect((await accountant.c.get(`${base}/access`)).body.permissions).not.toContain('projects:edit');
  });

  it('creates projects with PRJ-YY-NNNN codes and checks every field', async () => {
    const res = await owner.c.post(`${base}/projects`, {
      name: 'Pwani website', clientId, division: 'Digital', startDate: '2026-12-01', endDate: '2027-02-28', status: 'active',
      budget: 50_000_000, billingType: 'time_and_materials', rate: 500_000, personRates: { [viewer.id]: 300_000 }, description: 'New site',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ code: 'PRJ-26-0001', clientName: 'Pwani Hotels', ownerId: owner.userId, status: 'active', budget: 50_000_000, rate: 500_000 });
    expect(res.body.personRates).toEqual({ [viewer.id]: 300_000 });
    tm = res.body;
    fixed = (await owner.c.post(`${base}/projects`, { name: 'Office move', billingType: 'fixed_price' })).body;
    expect((fixed as { code?: string }).code).toBe('PRJ-26-0002');
    // Another company counts its own codes.
    expect((await other.c.post(`/v1/companies/${other.companyId}/projects`, { name: 'Theirs' })).body.code).toBe('PRJ-26-0001');

    const bad = async (body: object) => (await owner.c.post(`${base}/projects`, body)).body.error.code;
    expect(await bad({})).toBe('INVALID_NAME');
    expect(await bad({ name: 'x'.repeat(201) })).toBe('INVALID_NAME');
    expect(await bad({ name: 'A', status: 'paused' })).toBe('INVALID_STATUS');
    expect(await bad({ name: 'A', billingType: 'hourly' })).toBe('INVALID_BILLING');
    expect(await bad({ name: 'A', startDate: '2026-12-10', endDate: '2026-12-01' })).toBe('INVALID_DATE');
    expect(await bad({ name: 'A', startDate: '2026-02-31' })).toBe('INVALID_DATE');
    expect(await bad({ name: 'A', budget: -1 })).toBe('INVALID_AMOUNT');
    expect(await bad({ name: 'A', budget: 10.5 })).toBe('INVALID_AMOUNT');
    expect(await bad({ name: 'A', clientId: 'nope' })).toBe('INVALID_CLIENT');
    expect(await bad({ name: 'A', ownerId: other.userId })).toBe('INVALID_PERSON');
    expect(await bad({ name: 'A', personRates: { [other.userId]: 100 } })).toBe('INVALID_PERSON');
    expect(await bad({ name: 'A', personRates: [] })).toBe('INVALID_RATES');
    // A client of another company is not a choice.
    const theirClient = (await other.c.post(`/v1/companies/${other.companyId}/clients`, { name: 'Their client', kraPin: 'P051889204K' })).body.id;
    expect(await bad({ name: 'A', clientId: theirClient })).toBe('INVALID_CLIENT');
  });

  it('refuses project changes without the permission', async () => {
    expect((await viewer.c.post(`${base}/projects`, { name: 'Mine' })).status).toBe(403);
    const made = await accountant.c.post(`${base}/projects`, { name: 'Audit prep', billingType: 'not_billable' });
    expect(made.status).toBe(201);
    expect((await accountant.c.put(`${base}/projects/${made.body.id}`, { status: 'active' })).status).toBe(403);
    expect((await viewer.c.put(`${base}/projects/${tm.id}`, { status: 'done' })).status).toBe(403);
    const edited = await owner.c.put(`${base}/projects/${made.body.id}`, { status: 'on_hold', budget: 1_000_000 });
    expect(edited.body).toMatchObject({ status: 'on_hold', budget: 1_000_000, name: 'Audit prep' });
    expect((await owner.c.put(`${base}/projects/${made.body.id}`, { status: 'stopped' })).body.error.code).toBe('INVALID_STATUS');
    // And in the database: the Accountant's role can't update a project, even straight in SQL.
    await asApp(owner.companyId, accountant.id, async (tx) => {
      const r = await tx.query(`update projects set status = 'done' where id = $1 returning id`, [made.body.id]);
      expect(r.rows).toHaveLength(0);
    });
  });

  it('keeps projects inside their company', async () => {
    const theirs = `/v1/companies/${other.companyId}`;
    expect((await owner.c.get(`${base}/projects/${tm.id}`)).status).toBe(200);
    expect((await other.c.get(`${theirs}/projects/${tm.id}`)).status).toBe(404);
    expect((await other.c.put(`${theirs}/projects/${tm.id}`, { name: 'Taken' })).status).toBe(404);
    expect((await other.c.get(`${base}/projects`)).status).toBe(404);
    expect((await other.c.get(`${theirs}/projects`)).body.map((p: { name: string }) => p.name)).toEqual(['Theirs']);
    expect((await viewer.c.get(`${base}/projects`)).status).toBe(200);
    expect((await owner.c.get(`${base}/projects/not-an-id`)).status).toBe(404);
    // Hourly rates are for people who edit projects or bill: not for a Viewer.
    expect((await viewer.c.get(`${base}/projects/${tm.id}`)).body).toMatchObject({ rate: null, personRates: {} });
    expect((await viewer.c.get(`${base}/projects`)).body.find((p: { id: string }) => p.id === tm.id)).toMatchObject({ rate: null, personRates: {} });
    expect((await accountant.c.get(`${base}/projects/${tm.id}`)).body.rate).toBe(500_000);
  });

  it('lets anyone see and move along the tasks assigned to them, and nothing more', async () => {
    const res = await owner.c.post(`${base}/tasks`, {
      title: 'Write the home page', projectId: tm.id, assigneeId: viewer.id, dueDate: '2026-12-09', priority: 'high',
      checklist: [{ text: 'Draft', done: false }, { text: 'Review', done: false }],
    });
    expect(res.status).toBe(201);
    viewerTask = res.body.id;
    expect(res.body).toMatchObject({ status: 'todo', projectCode: 'PRJ-26-0001', assigneeName: 'wanja' });
    const ownersTask = (await owner.c.post(`${base}/tasks`, { title: 'Sign the contract', projectId: tm.id, dueDate: '2026-12-10' })).body.id;

    // The Viewer sees only their own task in the list (no projects:view needed for that).
    const mine = await viewer.c.get(`${base}/tasks/mine`);
    expect(mine.body.overdue.map((t: { id: string }) => t.id)).toEqual([viewerTask]);
    expect(mine.body.dueToday).toEqual([]);
    const ownerMine = await owner.c.get(`${base}/tasks/mine`);
    expect(ownerMine.body.dueToday.map((t: { id: string }) => t.id)).toEqual([ownersTask]);

    // Status and checklist: yes. Anything else: no.
    const moved = await viewer.c.put(`${base}/tasks/${viewerTask}`, { status: 'in_progress', checklist: [{ text: 'Draft', done: true }, { text: 'Review', done: false }] });
    expect(moved.status).toBe(200);
    expect(moved.body.checklist[0].done).toBe(true);
    expect((await viewer.c.put(`${base}/tasks/${viewerTask}`, { title: 'Easier' })).status).toBe(403);
    expect((await viewer.c.put(`${base}/tasks/${viewerTask}`, { assigneeId: owner.userId })).status).toBe(403);
    expect((await viewer.c.put(`${base}/tasks/${viewerTask}`, { status: 'finished' })).body.error.code).toBe('INVALID_STATUS');
    expect((await viewer.c.put(`${base}/tasks/${viewerTask}`, { checklist: [{ text: '' }] })).body.error.code).toBe('INVALID_CHECKLIST');
    expect((await viewer.c.put(`${base}/tasks/${viewerTask}`, { checklist: 'all done' })).body.error.code).toBe('INVALID_CHECKLIST');

    // Someone else's task: the Viewer can read it (projects:view) but not move it. The Accountant can't edit either.
    expect((await viewer.c.put(`${base}/tasks/${ownersTask}`, { status: 'done' })).status).toBe(403);
    expect((await accountant.c.put(`${base}/tasks/${ownersTask}`, { status: 'done' })).status).toBe(403);

    // The same rules in the database.
    await asApp(owner.companyId, viewer.id, async (tx) => {
      expect((await tx.query(`update tasks set status = 'done' where id = $1 returning id`, [ownersTask])).rows).toHaveLength(0);
      await expect(tx.query(`update tasks set title = 'Easier' where id = $1`, [viewerTask])).rejects.toThrow(/status and checklist/);
    });
    await asApp(owner.companyId, viewer.id, async (tx) => {
      expect((await tx.query(`update tasks set status = 'waiting' where id = $1 returning id`, [viewerTask])).rows).toHaveLength(1);
    });
  });

  it('hides other people’s tasks from someone without projects:view', async () => {
    // A role with no projects permission at all: only their own tasks, in the API and in the database.
    const { rows } = await pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, 'Helper') returning id`, [owner.companyId]);
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'invoices', 'view')`, [owner.companyId, rows[0]!.id]);
    const helper = await member(owner.companyId, 'max@radd.co.ke', 'Viewer');
    await pg.query(`update memberships set role_id = $1 where user_id = $2`, [rows[0]!.id, helper.id]);
    const helperTask = (await owner.c.post(`${base}/tasks`, { title: 'Call the printer', projectId: tm.id, assigneeId: helper.id })).body.id;

    const list = await helper.c.get(`${base}/tasks`);
    expect(list.body.map((t: { id: string }) => t.id)).toEqual([helperTask]);
    expect((await helper.c.get(`${base}/tasks/${viewerTask}`)).status).toBe(404);
    expect((await helper.c.get(`${base}/projects`)).status).toBe(403);
    expect((await helper.c.get(`${base}/projects/${tm.id}`)).status).toBe(403);
    // Only projects with a task of theirs, and only their names, to log time against.
    const options = await helper.c.get(`${base}/projects/options`);
    expect(options.body.projects.map((p: { id: string }) => p.id)).toEqual([tm.id]);
    expect(Object.keys(options.body.projects[0]).sort()).toEqual(['code', 'id', 'name', 'status']);
    // Nor the names of everyone in the company: only their own.
    expect(options.body.people.map((p: { id: string }) => p.id)).toEqual([helper.id]);
    expect((await owner.c.get(`${base}/projects/options`)).body.people.length).toBeGreaterThan(1);
    await asApp(owner.companyId, helper.id, async (tx) => {
      expect((await tx.query(`select id from tasks`)).rows.map((r) => (r as { id: string }).id)).toEqual([helperTask]);
      expect((await tx.query(`select id from projects`)).rows).toHaveLength(1);
      expect((await tx.query(`select id from time_entries`)).rows).toHaveLength(0);
    });

    // Their own time on that project: yes. A project without a task of theirs: no.
    expect((await helper.c.post(`${base}/time`, { projectId: tm.id, date: '2026-12-08', hours: 1 })).status).toBe(201);
    expect((await helper.c.post(`${base}/time`, { projectId: fixed.id, date: '2026-12-08', hours: 1 })).body.error.code).toBe('INVALID_PROJECT');
    // A personal task is fine; a task in a project, or for someone else, is not.
    const personal = await helper.c.post(`${base}/tasks`, { title: 'Renew my permit', dueDate: '2026-12-11' });
    expect(personal.status).toBe(201);
    // Their own personal task: all of it can change, but it can't be moved into a project or given away.
    expect((await helper.c.put(`${base}/tasks/${personal.body.id}`, { title: 'Renew my work permit', priority: 'high' })).body).toMatchObject({ title: 'Renew my work permit', priority: 'high' });
    expect((await helper.c.put(`${base}/tasks/${personal.body.id}`, { projectId: tm.id })).status).toBe(403);
    expect((await helper.c.put(`${base}/tasks/${personal.body.id}`, { assigneeId: owner.userId })).status).toBe(403);
    await asApp(owner.companyId, helper.id, async (tx) => {
      await expect(tx.query(`update tasks set project_id = $2 where id = $1`, [personal.body.id, tm.id])).rejects.toThrow(/status and checklist/);
    });
    await asApp(owner.companyId, helper.id, async (tx) => {
      await expect(tx.query(`update tasks set assignee_id = $2 where id = $1`, [personal.body.id, owner.userId])).rejects.toThrow(/status and checklist/);
    });
    expect((await helper.c.post(`${base}/tasks`, { title: 'Project work', projectId: tm.id })).status).toBe(403);
    expect((await helper.c.post(`${base}/tasks`, { title: 'For Ian', assigneeId: owner.userId })).status).toBe(403);
    await asApp(owner.companyId, helper.id, async (tx) => {
      await expect(tx.query(
        `insert into tasks (company_id, project_id, title, assignee_id, created_by) values ($1, $2, 'Sneaky', $3, $3)`,
        [owner.companyId, tm.id, helper.id],
      )).rejects.toThrow(/row-level security/);
    });
    await pg.query(`update memberships set status = 'removed' where user_id = $1`, [helper.id]);
  });

  it('checks task input and keeps tasks inside their company', async () => {
    const bad = async (body: object) => (await owner.c.post(`${base}/tasks`, body)).body.error.code;
    expect(await bad({ title: ' ' })).toBe('INVALID_TITLE');
    expect(await bad({ title: 'A', priority: 'asap' })).toBe('INVALID_PRIORITY');
    expect(await bad({ title: 'A', dueDate: 'tomorrow' })).toBe('INVALID_DATE');
    expect(await bad({ title: 'A', assigneeId: other.userId })).toBe('INVALID_PERSON');
    expect(await bad({ title: 'A', projectId: 'x' })).toBe('INVALID_PROJECT');
    expect(await bad({ title: 'A', checklist: Array.from({ length: 51 }, () => ({ text: 'x' })) })).toBe('INVALID_CHECKLIST');
    const theirProject = (await other.c.get(`/v1/companies/${other.companyId}/projects`)).body[0].id;
    expect(await bad({ title: 'A', projectId: theirProject })).toBe('INVALID_PROJECT');
    expect((await other.c.get(`/v1/companies/${other.companyId}/tasks/${viewerTask}`)).status).toBe(404);
    expect((await other.c.put(`/v1/companies/${other.companyId}/tasks/${viewerTask}`, { status: 'done' })).status).toBe(404);
    expect((await other.c.post(`/v1/companies/${other.companyId}/tasks/${viewerTask}/comments`, { body: 'Hi' })).status).toBe(404);
    // A closed project takes no new tasks.
    const closed = (await owner.c.post(`${base}/projects`, { name: 'Old', status: 'done' })).body.id;
    expect(await bad({ title: 'A', projectId: closed })).toBe('PROJECT_CLOSED');
  });

  it('keeps comments with their task', async () => {
    const res = await viewer.c.post(`${base}/tasks/${viewerTask}/comments`, { body: 'Draft is in the shared folder' });
    expect(res.status).toBe(201);
    expect(res.body.comments).toEqual([expect.objectContaining({ authorId: viewer.id, body: 'Draft is in the shared folder' })]);
    expect((await owner.c.post(`${base}/tasks/${viewerTask}/comments`, { body: '  ' })).body.error.code).toBe('INVALID_COMMENT');
    expect((await owner.c.post(`${base}/tasks/${viewerTask}/comments`, { body: 'x'.repeat(2001) })).body.error.code).toBe('INVALID_COMMENT');
    const task = await owner.c.get(`${base}/tasks/${viewerTask}`);
    expect(task.body.comments).toHaveLength(1);
    expect(task.body.canEdit).toBe(true);
    expect((await viewer.c.get(`${base}/tasks/${viewerTask}`)).body).toMatchObject({ canEdit: false, canMove: true });
  });

  it('shows my overdue and due-today tasks on Home', async () => {
    const home = await viewer.c.get(`${base}/home`);
    expect(home.body.attention).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'my_tasks', count: 1, overdue: 1, tone: 'critical' })]));
    const ownerHome = await owner.c.get(`${base}/home`);
    expect(ownerHome.body.attention).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'my_tasks', count: 1, overdue: 0, tone: 'warning' })]));
  });

  let viewerEntries: string[] = [];
  let ownerEntry: string;

  it('lets everyone enter their own time, and only theirs', async () => {
    const add = (c: Client, body: object) => c.post(`${base}/time`, body);
    const a = await add(viewer.c, { projectId: tm.id, taskId: viewerTask, date: '2026-12-07', hours: 2.5, note: 'Layout' });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ userId: viewer.id, hours: 2.5, billable: true, billing: null });
    const b = await add(viewer.c, { projectId: tm.id, taskId: viewerTask, date: '2026-12-08', hours: 1.25 });
    const c = await add(viewer.c, { projectId: tm.id, date: '2026-12-08', hours: 0.75, billable: false });
    viewerEntries = [a.body.id, b.body.id, c.body.id];
    ownerEntry = (await add(owner.c, { projectId: tm.id, date: '2026-12-09', hours: 3 })).body.id;
    // Not-billable projects default to not billable.
    const notBillable = (await owner.c.get(`${base}/projects`)).body.find((p: { name: string }) => p.name === 'Audit prep');
    await owner.c.put(`${base}/projects/${notBillable.id}`, { status: 'active' });
    expect((await add(owner.c, { projectId: notBillable.id, date: '2026-12-09', hours: 1 })).body.billable).toBe(false);

    const bad = async (body: object) => (await add(viewer.c, { projectId: tm.id, date: '2026-12-08', ...body })).body.error.code;
    expect(await bad({ hours: 0 })).toBe('INVALID_HOURS');
    expect(await bad({ hours: 24.5 })).toBe('INVALID_HOURS');
    expect(await bad({ hours: 1.234 })).toBe('INVALID_HOURS');
    expect(await bad({ hours: '2' })).toBe('INVALID_HOURS');
    expect(await bad({ hours: 1, date: '2026-13-01' })).toBe('INVALID_DATE');
    expect(await bad({ hours: 1, date: '2027-01-30' })).toBe('INVALID_DATE');
    expect(await bad({ hours: 1, taskId: 'x' })).toBe('INVALID_TASK');
    expect(await bad({ hours: 1, billable: 'yes' })).toBe('INVALID_FIELD');
    expect((await add(viewer.c, { date: '2026-12-08', hours: 1 })).body.error.code).toBe('INVALID_PROJECT');
    // Someone else's time needs projects:edit.
    expect((await add(viewer.c, { projectId: tm.id, date: '2026-12-08', hours: 1, userId: owner.userId })).status).toBe(403);
    expect((await add(accountant.c, { projectId: tm.id, date: '2026-12-08', hours: 1, userId: viewer.id })).status).toBe(403);
    const forViewer = await add(owner.c, { projectId: tm.id, date: '2026-12-10', hours: 1, userId: viewer.id });
    expect(forViewer.body.userId).toBe(viewer.id);
    viewerEntries.push(forViewer.body.id);

    // Change and delete: your own only.
    expect((await viewer.c.put(`${base}/time/${ownerEntry}`, { hours: 1 })).status).toBe(403);
    expect((await viewer.c.del(`${base}/time/${ownerEntry}`)).status).toBe(403);
    expect((await viewer.c.put(`${base}/time/${c.body.id}`, { hours: 1 })).body.hours).toBe(1);
    expect((await viewer.c.put(`${base}/time/${c.body.id}`, { userId: owner.userId })).body.error.code).toBe('INVALID_PERSON');
    const extra = (await add(viewer.c, { projectId: tm.id, date: '2026-12-08', hours: 1 })).body.id;
    expect((await viewer.c.del(`${base}/time/${extra}`)).body).toEqual({ deleted: true });
    await asApp(owner.companyId, viewer.id, async (tx) => {
      // Row-level security leaves someone else's time out of reach: nothing is updated.
      expect((await tx.query(`update time_entries set hours = 9 where id = $1 returning id`, [ownerEntry])).rows).toHaveLength(0);
      await expect(tx.query(
        `insert into time_entries (company_id, user_id, project_id, entry_date, hours, created_by) values ($1, $2, $3, '2026-12-08', 1, $4)`,
        [owner.companyId, owner.userId, tm.id, viewer.id],
      )).rejects.toThrow(/row-level security/);
    });
    // The Accountant may reach every entry (to bill it) but may not change someone else's work.
    await asApp(owner.companyId, accountant.id, async (tx) => {
      await expect(tx.query(`update time_entries set hours = 9 where id = $1`, [ownerEntry])).rejects.toThrow(/own time/);
    });
    // Another company sees none of it.
    expect((await other.c.put(`/v1/companies/${other.companyId}/time/${ownerEntry}`, { hours: 1 })).status).toBe(404);
    expect((await other.c.del(`/v1/companies/${other.companyId}/time/${ownerEntry}`)).status).toBe(404);
  });

  it('shows a weekly timesheet: yours, or anyone’s with projects:view', async () => {
    const week = await viewer.c.get(`${base}/timesheet?week=2026-12-09`);
    expect(week.body.weekStart).toBe('2026-12-07');
    expect(week.body.days[6]).toBe('2026-12-13');
    expect(week.body.dayTotals).toEqual([2.5, 2.25, 0, 1, 0, 0, 0]);
    expect(week.body.total).toBe(5.75);
    const row = week.body.rows.find((r: { taskId: string | null }) => r.taskId === viewerTask);
    expect(row.hours).toEqual([2.5, 1.25, 0, 0, 0, 0, 0]);
    // Today's week by default.
    expect((await viewer.c.get(`${base}/timesheet`)).body.weekStart).toBe('2026-12-07');
    expect((await owner.c.get(`${base}/timesheet?userId=${viewer.id}`)).body.total).toBe(5.75);
    expect((await viewer.c.get(`${base}/timesheet?week=someday`)).body.error.code).toBe('INVALID_DATE');
    // The Helper (no projects:view) can't read someone else's week.
    await pg.query(`update memberships set status = 'active' where user_id = (select id from users where email = 'max@radd.co.ke')`);
    const helperId = (await pg.query<{ id: string }>(`select id from users where email = 'max@radd.co.ke'`)).rows[0]!.id;
    await pg.query(`update memberships set status = 'removed' where user_id = $1`, [helperId]);
    expect((await other.c.get(`/v1/companies/${other.companyId}/timesheet?userId=${viewer.id}`)).body.total).toBe(0);
  });

  it('adds up hours against the budget', async () => {
    const p = (await owner.c.get(`${base}/projects/${tm.id}`)).body;
    // Viewer: 2.5 + 1.25 + 1 (billable, at 3,000) + 1 (not billable); Ian: 3 at 5,000; the Helper's 1 at 5,000.
    expect(p.hours).toBe(9.75);
    expect(p.billableHours).toBe(8.75);
    expect(p.unbilledHours).toBe(8.75);
    expect(p.timeValue).toBe(475 * 300_000 / 100 + 100 * 300_000 / 100 + 300 * 500_000 / 100 + 100 * 500_000 / 100);
    expect(p.budget).toBe(50_000_000);
    expect(p.tasks.length).toBeGreaterThanOrEqual(3);
    expect(p.time).toHaveLength(6);
    const listed = (await viewer.c.get(`${base}/projects`)).body.find((x: { id: string }) => x.id === tm.id);
    expect(listed).toMatchObject({ hours: 9.75, openTasks: 3, overdueTasks: 1 });
  });

  let draftId: string;

  it('bills time once: only with invoices:create, only time-and-materials, only unbilled billable time', async () => {
    const billable = [viewerEntries[0]!, viewerEntries[1]!, viewerEntries[3]!, ownerEntry];
    const bill = (c: Client, project: string, body: object) => c.post(`${base}/projects/${project}/time-bills`, body);
    expect((await bill(viewer.c, tm.id, { entryIds: billable })).status).toBe(403);
    expect((await bill(other.c, tm.id, { entryIds: billable })).status).toBe(404);
    expect((await bill(owner.c, fixed.id, { entryIds: billable })).body.error.code).toBe('NOT_TIME_BILLED');
    expect((await bill(owner.c, tm.id, { entryIds: [] })).body.error.code).toBe('INVALID_ENTRIES');
    expect((await bill(owner.c, tm.id, { entryIds: ['nope'] })).body.error.code).toBe('INVALID_ENTRIES');
    expect((await bill(owner.c, tm.id, { entryIds: billable, groupBy: 'client' })).body.error.code).toBe('INVALID_GROUPING');
    expect((await bill(owner.c, tm.id, { entryIds: [viewerEntries[2]] })).body.error.code).toBe('NOT_BILLABLE');

    // The Accountant has invoices:create and projects:view: they may bill.
    const res = await bill(accountant.c, tm.id, { entryIds: billable, groupBy: 'task' });
    expect(res.status).toBe(201);
    draftId = res.body.id;
    expect(res.body).toMatchObject({ status: 'draft', clientId, hours: 7.75, entries: 4 });
    // One line per task and rate: the home page at Wanja's rate; other work at hers and at Ian's.
    expect(res.body.lines).toEqual([
      expect.objectContaining({ description: 'Pwani website: Other work', quantity: 1, rate: 300_000, project: 'PRJ-26-0001', division: 'Digital' }),
      expect.objectContaining({ description: 'Pwani website: Other work', quantity: 3, rate: 500_000 }),
      expect.objectContaining({ description: 'Pwani website: Write the home page', quantity: 3.75, rate: 300_000 }),
    ]);

    // Never twice: not the same time, not one entry of it.
    expect((await bill(owner.c, tm.id, { entryIds: billable })).body.error.code).toBe('ALREADY_BILLED');
    expect((await bill(owner.c, tm.id, { entryIds: [ownerEntry] })).status).toBe(409);
    await asApp(owner.companyId, owner.userId, async (tx) => {
      const other = await tx.query<{ id: string }>(
        `insert into time_bills (company_id, project_id, client_id, group_by, lines, created_by) values ($1, $2, $3, 'task', '[{}]', $4) returning id`,
        [owner.companyId, tm.id, clientId, owner.userId],
      );
      await expect(tx.query(`update time_entries set time_bill_id = $1 where id = $2`, [other.rows[0]!.id, ownerEntry])).rejects.toThrow(/already on another invoice/);
    });
    // Time on a draft is held: it can't be changed or deleted until the draft goes.
    expect((await viewer.c.put(`${base}/time/${viewerEntries[0]}`, { hours: 9 })).body.error.code).toBe('TIME_ON_DRAFT');
    expect((await viewer.c.del(`${base}/time/${viewerEntries[0]}`)).body.error.code).toBe('TIME_ON_DRAFT');
    expect((await owner.c.get(`${base}/projects/${tm.id}`)).body.unbilledHours).toBe(1);
  });

  it('needs a rate and a client before billing', async () => {
    const p = (await owner.c.post(`${base}/projects`, { name: 'No rate', billingType: 'time_and_materials', status: 'active' })).body;
    const entry = (await owner.c.post(`${base}/time`, { projectId: p.id, date: '2026-12-09', hours: 1 })).body.id;
    expect((await owner.c.post(`${base}/projects/${p.id}/time-bills`, { entryIds: [entry] })).body.error.code).toBe('NO_CLIENT');
    await owner.c.put(`${base}/projects/${p.id}`, { clientId });
    expect((await owner.c.post(`${base}/projects/${p.id}/time-bills`, { entryIds: [entry] })).body.error.code).toBe('NO_RATE');
    // Time from another project is refused.
    expect((await owner.c.post(`${base}/projects/${p.id}/time-bills`, { entryIds: [ownerEntry] })).body.error.code).toBe('INVALID_ENTRIES');
  });

  it('releases the time when the draft is deleted', async () => {
    expect((await viewer.c.del(`${base}/time-bills/${draftId}`)).status).toBe(403);
    expect((await other.c.del(`/v1/companies/${other.companyId}/time-bills/${draftId}`)).status).toBe(404);
    expect((await accountant.c.del(`${base}/time-bills/${draftId}`)).body).toEqual({ released: 4 });
    expect((await owner.c.get(`${base}/time-bills/${draftId}`)).status).toBe(404);
    expect((await owner.c.get(`${base}/projects/${tm.id}`)).body.unbilledHours).toBe(8.75);
    // Released time can be changed again, and billed again.
    expect((await viewer.c.put(`${base}/time/${viewerEntries[0]}`, { note: 'Layout and copy' })).status).toBe(200);
    const again = await owner.c.post(`${base}/projects/${tm.id}/time-bills`, { entryIds: [viewerEntries[0], viewerEntries[1], viewerEntries[3], ownerEntry], groupBy: 'person' });
    expect(again.status).toBe(201);
    expect(again.body.lines.map((l: { description: string; quantity: number }) => [l.description, l.quantity])).toEqual([
      ['Pwani website: Ian Owner', 3],
      ['Pwani website: wanja', 4.75],
    ]);
    draftId = again.body.id;
  });

  it('issues the invoice through the usual checks and marks the time with it for good', async () => {
    const draft = (await owner.c.get(`${base}/time-bills/${draftId}`)).body;
    expect((await viewer.c.get(`${base}/time-bills/${draftId}`)).status).toBe(403);
    const lines = draft.lines.map((l: object) => ({ ...l }));
    expect((await viewer.c.post(`${base}/time-bills/${draftId}/invoice`, { issueDate: '2026-12-10', lines })).status).toBe(403);
    expect((await owner.c.post(`${base}/time-bills/${draftId}/invoice`, { issueDate: '2026-12-10', lines: [] })).body.error.code).toBe('INVALID_LINES');
    // The client is the project's, whatever is sent.
    const theirClient = (await other.c.get(`/v1/companies/${other.companyId}/clients`)).body[0].id;
    const res = await owner.c.post(`${base}/time-bills/${draftId}/invoice`, { clientId: theirClient, issueDate: '2026-12-10', lines });
    expect(res.status).toBe(201);
    expect(res.body.clientDetails.id).toBe(clientId);
    expect(res.body.net).toBe(300 * 500_000 / 100 + 475 * 300_000 / 100);

    expect((await owner.c.post(`${base}/time-bills/${draftId}/invoice`, { issueDate: '2026-12-10', lines })).body.error.code).toBe('ALREADY_INVOICED');
    expect((await owner.c.del(`${base}/time-bills/${draftId}`)).body.error.code).toBe('ALREADY_INVOICED');
    expect((await viewer.c.put(`${base}/time/${viewerEntries[0]}`, { hours: 1 })).body.error.code).toBe('TIME_INVOICED');
    expect((await owner.c.post(`${base}/projects/${tm.id}/time-bills`, { entryIds: [ownerEntry] })).body.error.code).toBe('ALREADY_BILLED');
    await asApp(owner.companyId, owner.userId, async (tx) => {
      await expect(tx.query(`update time_entries set time_bill_id = null, invoice_id = null where id = $1`, [ownerEntry])).rejects.toThrow(/invoiced/);
    });
    await asApp(owner.companyId, owner.userId, async (tx) => {
      await expect(tx.query(`delete from time_entries where id = $1`, [ownerEntry])).rejects.toThrow(/on an invoice/);
    });

    const p = (await owner.c.get(`${base}/projects/${tm.id}`)).body;
    expect(p.invoicedHours).toBe(7.75);
    expect(p.unbilledHours).toBe(1);
    expect(p.bills).toEqual([expect.objectContaining({ status: 'invoiced', invoiceId: res.body.id, invoiceNumber: res.body.number, hours: 7.75 })]);
    expect(p.time.find((t: { id: string }) => t.id === ownerEntry)).toMatchObject({ billing: 'invoiced', invoiceNumber: res.body.number });
    // Someone who can't bill sees no drafts or invoices on the project page.
    expect((await viewer.c.get(`${base}/projects/${tm.id}`)).body).toMatchObject({ canBill: false, bills: [] });
  });

  it('keeps billing drafts inside the company in the database too', async () => {
    await asApp(other.companyId, other.userId, async (tx) => {
      expect((await tx.query(`select id from time_bills`)).rows).toHaveLength(0);
      expect((await tx.query(`select id from time_entries`)).rows).toHaveLength(0);
      expect((await tx.query(`select id from tasks`)).rows).toHaveLength(0);
      expect((await tx.query(`select id from task_comments`)).rows).toHaveLength(0);
    });
    // A Viewer (no invoices:create) can't see drafts even in SQL.
    await asApp(owner.companyId, viewer.id, async (tx) => {
      expect((await tx.query(`select id from time_bills`)).rows).toHaveLength(0);
    });
  });
});
