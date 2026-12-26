import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { calculatePay, csvText, kes, payrollRulesFor } from '@axyon/ledger';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { RETURNS_PER_MINUTE } from '../src/routes/people.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { workOutLine } from '../src/services/payroll.js';
import { SYSTEM_ROLES } from '../src/services/permissions.js';

// People (employees, leave, self-service) and Kenyan payroll (pay runs, approval, payments, payslips, returns).

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let nowMs = Date.parse('2026-12-10T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.1.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method, url, remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    return { status: res.statusCode, body: isJson && res.body ? res.json() : undefined };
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

/** A signed-in member with one of the company's roles; a role that does not exist is made with the grants given. */
async function member(companyId: string, email: string, role: string, grants: [string, string][] = []) {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  const existing = await pg.query<{ id: string }>(`select id from roles where company_id = $1 and name = $2`, [companyId, role]);
  if (!existing.rows[0]) {
    const made = await pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, $2) returning id`, [companyId, role]);
    for (const [m, a] of grants) await pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [companyId, made.rows[0]!.id, m, a]);
  }
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, id };
}

/** Run SQL as the application role inside one company as one person, the way the API does. */
async function asApp<T>(companyId: string, userId: string, fn: (q: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>): Promise<T> {
  return pg.transaction(async (tx) => {
    await tx.query('set local role axyon_app');
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return fn((text, params) => tx.query(text, params) as Promise<{ rows: Record<string, unknown>[] }>);
  });
}

const person = (name: string, extra: Record<string, unknown> = {}) => ({ name, startDate: '2024-03-01', contractType: 'permanent', ...extra });
const balanceOf = async (companyId: string, account: string) =>
  Number((await pg.query<{ v: string }>(`select coalesce(sum(credit_minor - debit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = $2`, [companyId, account])).rows[0]!.v);

/** Approve a run as the approver does: with the version of the run as they opened it. */
async function approve(who: Client, runPath: string, version?: string) {
  return who.post(`${runPath}/approve`, { version: version ?? (await who.get(runPath)).body.run.version });
}

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST, later: () => undefined }));
  await app.ready();
}, 60_000);
afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('roles for people and payroll', () => {
  it('gives each standard role exactly what was decided', () => {
    const grants = (name: string) => SYSTEM_ROLES.find((r) => r.name === name)!.grants.filter(([m]) => m === 'hr' || m === 'payroll').map(([m, a]) => `${m}:${a}`).sort();
    expect(grants('Owner')).toHaveLength(14);
    expect(grants('HR')).toEqual(['hr:approve', 'hr:create', 'hr:edit', 'hr:view', 'payroll:create', 'payroll:view']);
    expect(SYSTEM_ROLES.find((r) => r.name === 'HR')!.grants).toHaveLength(6);
    // 17 Dec 2026 took pay away from the Accountant; 23 Dec 2026 (AP-017) gave the view back, and only
    // the view: no people's records, no preparing or approving, no download of the return files.
    expect(grants('Accountant')).toEqual(['payroll:view']);
    expect(grants('Viewer')).toEqual([]);
    expect(SYSTEM_ROLES.find((r) => r.name === 'Employee')!.grants).toEqual([]);
  });

  it('the migration gives a company that already existed the same roles and permissions, run as the runner’s ordinary owner', async () => {
    // As production: an ordinary owner role (no superuser, no BYPASSRLS) applies the migrations, and
    // every table is held to its policies (FORCE), under which that owner sees no company.
    const old = new PGlite();
    await old.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
      create role axyon_portal nologin; create role axyon_portal_reader nologin; grant axyon_portal_reader to axyon_owner with inherit false, set true;
      alter schema public owner to axyon_owner;
    `);
    const all = migrations();
    const asOwner = async (sql: string) => {
      await old.exec('set role axyon_owner');
      try {
        await old.exec(sql);
      } finally {
        await old.exec('reset role');
      }
    };
    for (const m of all.filter((x) => x.name < '0016')) await asOwner(m.sql);
    const C1 = '00000000-0000-4000-8000-000000000003';
    const C2 = '00000000-0000-4000-8000-000000000013';
    for (const [n, c] of [[1, C1], [2, C2]] as const) {
      await old.exec(`
        insert into workspaces (id, name) values ('00000000-0000-4000-8000-00000000010${n}', 'W${n}');
        insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('00000000-0000-4000-8000-00000000020${n}', '00000000-0000-4000-8000-00000000010${n}', 'business', 'active', 'o${n}@old.co.ke');
        insert into users (id, email, display_name) values ('00000000-0000-4000-8000-00000000030${n}', 'o${n}@old.co.ke', 'O');
        insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id)
          values ('${c}', '00000000-0000-4000-8000-00000000010${n}', '00000000-0000-4000-8000-00000000020${n}', 'Old ${n} Ltd', '00000000-0000-4000-8000-00000000030${n}');
        insert into roles (company_id, name, is_system) values ('${c}', 'Owner', true), ('${c}', 'Accountant', true), ('${c}', 'Viewer', true);
      `);
    }
    // The second company already made its own "Employee" role: it keeps it, and gets no system one.
    await old.exec(`insert into roles (company_id, name, is_system) values ('${C2}', 'Employee', false)`);
    await asOwner(all.find((x) => x.name.startsWith('0016'))!.sql);
    const grantsOf = async (company: string) => {
      const { rows } = await old.query<{ name: string; is_system: boolean; g: string | null }>(
        `select r.name, r.is_system, string_agg(p.module || ':' || p.action, ',' order by p.module, p.action) as g
           from roles r left join role_permissions p on p.role_id = r.id and p.module in ('hr', 'payroll') where r.company_id = $1 group by r.name, r.is_system`, [company]);
      return Object.fromEntries(rows.map((r) => [r.name, { system: r.is_system, g: r.g }]));
    };
    for (const c of [C1, C2]) {
      const by = await grantsOf(c);
      expect(by.HR).toEqual({ system: true, g: 'hr:approve,hr:create,hr:edit,hr:view,payroll:create,payroll:view' });
      expect(by.Accountant!.g).toBe('payroll:view');
      expect(by.Viewer!.g).toBeNull();
      expect(by.Owner!.g!.split(',')).toHaveLength(14);
    }
    expect((await grantsOf(C1)).Employee).toEqual({ system: true, g: null });
    expect((await grantsOf(C2)).Employee).toEqual({ system: false, g: null });
    const { rows: forced } = await old.query<{ t: string; f: boolean }>(
      `select relname as t, relforcerowsecurity as f from pg_class where relname in ('companies', 'roles', 'role_permissions') order by 1`);
    expect(forced.every((r) => r.f)).toBe(true);
    await old.close();
  });
});

describe('people and payroll', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let base: string;
  let hr: Awaited<ReturnType<typeof member>>;
  let accountant: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let staff: Awaited<ReturnType<typeof member>>;
  let hrLite: Awaited<ReturnType<typeof member>>;
  let wanjiru = '';
  let otieno = '';
  let hrOwnRecord = '';
  let run = '';

  beforeAll(async () => {
    o = await onboard('owner@people.co.ke', 'People Ltd');
    other = await onboard('owner@elsewhere.co.ke', 'Elsewhere Ltd');
    base = `/v1/companies/${o.companyId}`;
    hr = await member(o.companyId, 'hr@people.co.ke', 'HR');
    accountant = await member(o.companyId, 'books@people.co.ke', 'Accountant');
    // The standard Accountant sees pay runs and salaries (payroll:view, AP-017): the reading below rests
    // on that one grant, which every new company's Accountant now has.
    viewer = await member(o.companyId, 'viewer@people.co.ke', 'Viewer');
    staff = await member(o.companyId, 'wanjiru@people.co.ke', 'Employee');
    hrLite = await member(o.companyId, 'records@people.co.ke', 'Records clerk', [['hr', 'view'], ['hr', 'create'], ['hr', 'edit']]);
  }, 60_000);

  describe('employees', () => {
    it('HR adds an employee with pay, and gets the next employee number', async () => {
      const res = await hr.c.post(`${base}/people/employees`, person('Wanjiru Kamau', {
        idNumber: '28123456', dateOfBirth: '1992-05-17', phone: '+254 712 345 678', email: 'Wanjiru@People.co.ke', kraPin: 'A012345678Z', nssfNumber: '2001234567',
        shifNumber: 'CR0012345', jobTitle: 'Engineer', division: 'Technology', payMethod: 'bank', bankName: 'KCB', bankAccount: '1100223344',
        nextOfKin: { name: 'Kamau Njoroge', phone: '+254 722 000 111', relation: 'Father' },
        pay: { basicSalary: kes(40_000), allowances: [{ label: 'House allowance', amount: kes(10_000) }] },
      }));
      expect(res.status).toBe(201);
      expect(res.body.employee).toMatchObject({ number: 'EMP-0001', name: 'Wanjiru Kamau', email: 'wanjiru@people.co.ke', status: 'active', division: 'Technology' });
      expect(res.body.pay).toMatchObject({ basicSalary: kes(40_000), personalRelief: true });
      wanjiru = res.body.employee.id;
      const second = await hr.c.post(`${base}/people/employees`, person('Otieno Odhiambo', { kraPin: 'A098765432B', pay: { basicSalary: kes(120_000), deductions: [{ label: 'HELB', kind: 'helb', amount: kes(3_000) }] } }));
      expect(second.body.employee.number).toBe('EMP-0002');
      otieno = second.body.employee.id;
    });

    it('refuses people whose role does not allow it', async () => {
      for (const who of [viewer, accountant, staff]) {
        expect((await who.c.get(`${base}/people/employees`)).status).toBe(403);
        expect((await who.c.get(`${base}/people/employees/${wanjiru}`)).status).toBe(403);
        expect((await who.c.post(`${base}/people/employees`, person('Nobody'))).status).toBe(403);
        expect((await who.c.put(`${base}/people/employees/${wanjiru}`, person('Renamed'))).status).toBe(403);
        expect((await who.c.put(`${base}/people/employees/${wanjiru}/pay`, { basicSalary: 1 })).status).toBe(403);
        expect((await who.c.put(`${base}/people/employees/${wanjiru}/account`, { userId: who.id })).status).toBe(403);
        expect((await who.c.get(`${base}/people/options`)).status).toBe(403);
      }
      expect((await new Client().get(`${base}/people/employees`)).status).toBe(401);
    });

    it('never shows a salary to someone without payroll view, and does not let them set one', async () => {
      const seen = await hrLite.c.get(`${base}/people/employees/${wanjiru}`);
      expect(seen.status).toBe(200);
      expect(seen.body.pay).toBeNull();
      expect(seen.body.payHidden).toBe(true);
      expect(JSON.stringify(seen.body)).not.toContain(String(kes(40_000)));
      const list = await hrLite.c.get(`${base}/people/employees`);
      expect(list.body.employees[0]).not.toHaveProperty('paySet');
      expect((await hrLite.c.put(`${base}/people/employees/${wanjiru}/pay`, { basicSalary: kes(1) })).status).toBe(403);
      const withPay = await hrLite.c.post(`${base}/people/employees`, person('Sneaky Pay', { pay: { basicSalary: kes(999_999) } }));
      expect(withPay.status).toBe(403);
      expect((await pg.query(`select 1 from employees where full_name = 'Sneaky Pay'`)).rows).toHaveLength(0);
    });

    it('the database itself hides people and salaries, whatever the API does', async () => {
      // A Viewer: nothing.
      await asApp(o.companyId, viewer.id, async (q) => {
        expect((await q(`select * from employees`)).rows).toHaveLength(0);
        expect((await q(`select * from employee_pay`)).rows).toHaveLength(0);
      });
      // The Accountant: salaries for the journals (payroll view), but no people records.
      await asApp(o.companyId, accountant.id, async (q) => {
        expect((await q(`select * from employees`)).rows).toHaveLength(0);
        expect((await q(`select * from employee_pay`)).rows.length).toBeGreaterThan(0);
      });
      // Someone with hr:view only: people, never salaries.
      await asApp(o.companyId, hrLite.id, async (q) => {
        expect((await q(`select * from employees`)).rows.length).toBeGreaterThan(1);
        expect((await q(`select * from employee_pay`)).rows).toHaveLength(0);
      });
      // Writes are refused there too.
      await expect(asApp(o.companyId, viewer.id, (q) => q(
        `insert into employees (company_id, employee_number, full_name, start_date, created_by) values ($1, 'X-1', 'X', '2026-01-01', $2)`, [o.companyId, viewer.id]))).rejects.toThrow(/row-level security/);
      await expect(asApp(o.companyId, hrLite.id, (q) => q(
        `insert into employee_pay (employee_id, company_id, basic_salary_minor, updated_by) values ($1, $2, 1, $3)`, [otieno, o.companyId, hrLite.id]))).rejects.toThrow(/row-level security/);
      await asApp(o.companyId, hrLite.id, async (q) => {
        expect((await q(`update employee_pay set basic_salary_minor = 1 returning employee_id`)).rows).toHaveLength(0);
      });
      await asApp(o.companyId, accountant.id, async (q) => {
        expect((await q(`update employee_pay set basic_salary_minor = 1 returning employee_id`)).rows).toHaveLength(0);
        expect((await q(`update employees set full_name = 'Hacked' returning id`)).rows).toHaveLength(0);
      });
      // Nobody deletes a person.
      await expect(asApp(o.companyId, o.userId, (q) => q(`delete from employees`))).rejects.toThrow(/permission denied/);
      // Another company sees nothing of this one.
      await asApp(other.companyId, other.userId, async (q) => {
        expect((await q(`select * from employees`)).rows).toHaveLength(0);
        expect((await q(`select * from employee_pay`)).rows).toHaveLength(0);
      });
    });

    it('keeps one company out of another’s people', async () => {
      expect((await other.c.get(`${base}/people/employees`)).status).toBe(404);
      expect((await other.c.get(`/v1/companies/${other.companyId}/people/employees/${wanjiru}`)).status).toBe(404);
      expect((await other.c.put(`/v1/companies/${other.companyId}/people/employees/${wanjiru}`, person('Stolen'))).status).toBe(404);
      expect((await other.c.put(`/v1/companies/${other.companyId}/people/employees/${wanjiru}/pay`, { basicSalary: 1 })).status).toBe(404);
      expect((await other.c.get(`/v1/companies/${other.companyId}/people/employees`)).body.employees).toEqual([]);
    });

    it('refuses bad details', async () => {
      const bad = async (extra: Record<string, unknown>, code?: string) => {
        const res = await hr.c.post(`${base}/people/employees`, person('Test Person', extra));
        expect(res.status).toBe(400);
        if (code) expect(res.body.error.code).toBe(code);
      };
      await bad({ name: '   ' });
      await bad({ startDate: '2026-02-31' }, 'INVALID_DATE');
      await bad({ kraPin: 'P051234567A' }, 'INVALID_KRA_PIN'); // a company's PIN, not a person's
      await bad({ contractType: 'fixed_term' });
      await bad({ contractType: 'zero-hours' });
      await bad({ endDate: '2020-01-01' }, 'INVALID_DATE');
      await bad({ phone: 'call me' }, 'INVALID_PHONE');
      await bad({ email: 'not-an-email' }, 'INVALID_EMAIL');
      await bad({ dateOfBirth: '2030-01-01' }, 'INVALID_DATE');
      await bad({ payMethod: 'cash' });
      await bad({ idType: 'library card' });
      await bad({ number: 'no spaces allowed' });
      await bad({ status: 'left', leftOn: '2026-12-01', leftReason: 'x' });
      await bad({ pay: { basicSalary: -5 } }, 'INVALID_AMOUNT');
      await bad({ pay: { basicSalary: 100.5 } }, 'INVALID_AMOUNT');
      await bad({ pay: { basicSalary: 100, allowances: [{ label: '', amount: 5 }] } }, 'INVALID_PAY');
      await bad({ pay: { basicSalary: 100, deductions: [{ label: 'Loan', kind: 'gift', amount: 5 }] } }, 'INVALID_PAY');
      await bad({ pay: { basicSalary: 100, allowances: 'lots' } }, 'INVALID_PAY');
      expect((await hr.c.get(`${base}/people/employees/not-an-id`)).status).toBe(404);
      expect((await hr.c.get(`${base}/people/employees/00000000-0000-4000-8000-000000000009`)).status).toBe(404);
    });

    it('refuses a second employee with the same number or KRA PIN', async () => {
      expect((await hr.c.post(`${base}/people/employees`, person('Copy', { number: 'EMP-0001' }))).status).toBe(409);
      expect((await hr.c.post(`${base}/people/employees`, person('Copy', { kraPin: 'A012345678Z' }))).status).toBe(409);
    });

    it('marks someone as left with a date and a reason, and never deletes them', async () => {
      const temp = (await hr.c.post(`${base}/people/employees`, person('Short Stay', { contractType: 'casual' }))).body.employee;
      expect((await hr.c.put(`${base}/people/employees/${temp.id}`, person('Short Stay', { status: 'left' }))).status).toBe(400);
      expect((await hr.c.put(`${base}/people/employees/${temp.id}`, person('Short Stay', { status: 'left', leftOn: '2026-11-30' }))).status).toBe(400);
      expect((await hr.c.put(`${base}/people/employees/${temp.id}`, person('Short Stay', { status: 'left', leftOn: '2020-01-01', leftReason: 'Resigned' }))).status).toBe(400);
      const left = await hr.c.put(`${base}/people/employees/${temp.id}`, person('Short Stay', { contractType: 'casual', status: 'left', leftOn: '2026-11-30', leftReason: 'Contract ended' }));
      expect(left.body.employee).toMatchObject({ status: 'left', leftOn: '2026-11-30', leftReason: 'Contract ended' });
      expect((await hr.c.del(`${base}/people/employees/${temp.id}`)).status).toBe(404);
      expect((await hr.c.get(`${base}/people/employees`)).body.employees.some((e: { id: string }) => e.id === temp.id)).toBe(true);
      expect((await hr.c.put(`${base}/people/employees/${temp.id}/pay`, { basicSalary: kes(1_000) })).status).toBe(409);
      expect((await hr.c.put(`${base}/people/employees/${temp.id}`, { ...person('Short Stay'), pay: { basicSalary: 5 } })).status).toBe(400);
    });

    it('keeps personal details and amounts out of the audit log', async () => {
      const { rows } = await pg.query<{ detail: unknown }>(`select detail from audit_log where company_id = $1 and action like 'employee.%'`, [o.companyId]);
      const text = JSON.stringify(rows);
      expect(rows.length).toBeGreaterThan(2);
      for (const secret of ['Wanjiru', '28123456', 'A012345678Z', '1100223344', String(kes(40_000))]) expect(text).not.toContain(secret);
    });

    it('only the owner links an employee to the account they sign in with, once', async () => {
      // The link decides whose pay and leave are "your own", so nobody but the owner links or unlinks one.
      expect((await hr.c.put(`${base}/people/employees/${wanjiru}/account`, { userId: staff.id })).status).toBe(403);
      expect((await hrLite.c.put(`${base}/people/employees/${otieno}/account`, { userId: hrLite.id })).status).toBe(403);
      expect((await hr.c.get(`${base}/people/options`)).body.members).toEqual([]);
      await expect(asApp(o.companyId, hr.id, (q) => q(`update employees set user_id = $1 where id = $2`, [staff.id, wanjiru]))).rejects.toThrow(/only the company owner/);
      await expect(asApp(o.companyId, hrLite.id, (q) => q(`update employees set user_id = $1 where id = $2`, [hrLite.id, otieno]))).rejects.toThrow(/only the company owner/);
      await asApp(o.companyId, hrLite.id, async (q) => expect((await q(`select * from employee_pay`)).rows).toHaveLength(0));
      expect((await o.c.put(`${base}/people/employees/${wanjiru}/account`, { userId: other.userId })).status).toBe(400); // not one of this company's people
      expect((await o.c.put(`${base}/people/employees/${wanjiru}/account`, { userId: 'nope' })).status).toBe(400);
      expect((await o.c.get(`${base}/people/options`)).body.members.length).toBeGreaterThan(0);
      const linked = await o.c.put(`${base}/people/employees/${wanjiru}/account`, { userId: staff.id });
      expect(linked.body.employee.account).toMatchObject({ userId: staff.id, email: 'wanjiru@people.co.ke' });
      expect((await o.c.put(`${base}/people/employees/${otieno}/account`, { userId: staff.id })).status).toBe(409);
      // Unlinking is the owner's too, in the API and in the database.
      expect((await hr.c.put(`${base}/people/employees/${wanjiru}/account`, { userId: null })).status).toBe(403);
      await expect(asApp(o.companyId, hr.id, (q) => q(`update employees set user_id = null where id = $1`, [wanjiru]))).rejects.toThrow(/only the company owner/);
      // HR is an employee too. HR can't link their own record; the owner does.
      const own = await hr.c.post(`${base}/people/employees`, person('Hana HR', { pay: { basicSalary: kes(80_000) } }));
      hrOwnRecord = own.body.employee.id;
      expect((await hr.c.put(`${base}/people/employees/${hrOwnRecord}/account`, { userId: hr.id })).status).toBe(403);
      expect((await o.c.put(`${base}/people/employees/${hrOwnRecord}/account`, { userId: hr.id })).status).toBe(200);
      expect((await hr.c.get(`${base}/people/employees/${hrOwnRecord}`)).body.can).toMatchObject({ edit: true, setPay: false, link: false });
      expect((await hr.c.get(`${base}/people/employees/${wanjiru}`)).body.can).toMatchObject({ setPay: true, link: false });
      expect((await o.c.get(`${base}/people/employees/${hrOwnRecord}`)).body.can).toMatchObject({ setPay: true, link: true });
      // Nobody sets their own pay, except the owner.
      expect((await hr.c.put(`${base}/people/employees/${hrOwnRecord}/pay`, { basicSalary: kes(900_000) })).status).toBe(403);
      expect((await o.c.put(`${base}/people/employees/${hrOwnRecord}/pay`, { basicSalary: kes(80_000) })).status).toBe(200);
    });

    it('nobody sets their own pay or deductions, even straight in the database; the owner can', async () => {
      // HR's own pay row: no raise, no dropped deductions, no new row.
      const refuse = (sql: string, params: unknown[]) => expect(asApp(o.companyId, hr.id, (q) => q(sql, params))).rejects.toThrow(/nobody changes their own pay/);
      await refuse(`update employee_pay set basic_salary_minor = 90000000 where employee_id = $1`, [hrOwnRecord]);
      await refuse(`update employee_pay set deductions = '[]'::jsonb where employee_id = $1`, [hrOwnRecord]);
      await refuse(`insert into employee_pay (employee_id, company_id, basic_salary_minor, updated_by) values ($1, $2, 1, $3)
                    on conflict (employee_id) do update set basic_salary_minor = excluded.basic_salary_minor`, [hrOwnRecord, o.companyId, hr.id]);
      // Everyone else's pay is still HR's to set.
      await asApp(o.companyId, hr.id, async (q) => {
        expect((await q(`update employee_pay set personal_relief = true where employee_id = $1 returning employee_id`, [otieno])).rows).toHaveLength(1);
      });
      // The owner may change anyone's, the owner's own included.
      await asApp(o.companyId, o.userId, async (q) => {
        expect((await q(`update employee_pay set basic_salary_minor = basic_salary_minor where employee_id = $1 returning employee_id`, [hrOwnRecord])).rows).toHaveLength(1);
      });
      expect((await pg.query<{ v: string }>(`select basic_salary_minor::text as v from employee_pay where employee_id = $1`, [hrOwnRecord])).rows[0]!.v).toBe(String(kes(80_000)));
    });
  });

  describe('self-service', () => {
    it('an employee sees their own record, pay and leave, and nothing else', async () => {
      const me = await staff.c.get(`${base}/people/me`);
      expect(me.status).toBe(200);
      expect(me.body.employee).toMatchObject({ id: wanjiru, name: 'Wanjiru Kamau', idNumber: '28123456' });
      expect(me.body.pay.basicSalary).toBe(kes(40_000));
      expect(me.body.payslips).toEqual([]);
      const annual = me.body.leave.balances.find((b: { type: string }) => b.type === 'annual');
      expect(annual).toMatchObject({ perYear: 21, earned: 19.25, taken: 0 }); // January to November 2026 complete
      expect((await staff.c.get(`${base}/people/me/linked`)).body).toEqual({ linked: true });
      // The database agrees: one row of each, their own.
      await asApp(o.companyId, staff.id, async (q) => {
        expect((await q(`select id from employees`)).rows).toEqual([{ id: wanjiru }]);
        expect((await q(`select employee_id from employee_pay`)).rows).toEqual([{ employee_id: wanjiru }]);
        expect((await q(`update employees set full_name = 'Promoted' returning id`)).rows).toHaveLength(0);
        expect((await q(`update employee_pay set basic_salary_minor = 99999999 returning employee_id`)).rows).toHaveLength(0);
      });
    });

    it('the Employee role opens nothing else: no sales, spend, clients, reports or team', async () => {
      expect((await staff.c.get(`${base}/home`)).status).toBe(200);
      expect((await staff.c.get(`${base}/access`)).body.permissions).toEqual([]);
      for (const path of ['invoices', 'bills', 'clients', 'suppliers', 'reports/trial-balance', 'team', 'payroll/runs', 'people/employees', 'people/leave']) {
        expect((await staff.c.get(`${base}/${path}`)).status).toBe(403);
      }
    });

    it('someone with no employee record gets nothing', async () => {
      expect((await viewer.c.get(`${base}/people/me`)).status).toBe(404);
      expect((await viewer.c.get(`${base}/people/me/linked`)).body).toEqual({ linked: false });
      expect((await viewer.c.post(`${base}/people/me/leave`, { type: 'annual', startDate: '2026-12-14', endDate: '2026-12-15' })).status).toBe(404);
      expect((await other.c.get(`${base}/people/me`)).status).toBe(404);
    });

    it('an employee asks for leave; bad requests are refused', async () => {
      const ask = (b: Record<string, unknown>) => staff.c.post(`${base}/people/me/leave`, b);
      expect((await ask({ type: 'gardening', startDate: '2026-12-14', endDate: '2026-12-15' })).status).toBe(400);
      expect((await ask({ type: 'annual', startDate: '2026-12-15', endDate: '2026-12-14' })).status).toBe(400);
      expect((await ask({ type: 'annual', startDate: '2026-12-12', endDate: '2026-12-13' })).body.error.code).toBe('INVALID_LEAVE'); // a weekend
      expect((await ask({ type: 'annual', startDate: '2020-01-06', endDate: '2020-01-07' })).status).toBe(400); // before they started
      expect((await ask({ type: 'annual', startDate: '2026-11-02', endDate: '2026-12-31' })).body.error.code).toBe('LEAVE_OVER_LIMIT'); // 44 working days
      const ok = await ask({ type: 'annual', startDate: '2026-12-21', endDate: '2026-12-24', reason: 'Christmas' });
      expect(ok.status).toBe(201);
      expect(ok.body.days).toBe(4);
      expect((await ask({ type: 'sick', startDate: '2026-12-24', endDate: '2026-12-28' })).body.error.code).toBe('LEAVE_OVERLAP');
      const me = await staff.c.get(`${base}/people/me`);
      expect(me.body.leave.balances.find((b: { type: string }) => b.type === 'annual')).toMatchObject({ pending: 4, taken: 0 });
    });

    it('only someone who approves leave decides it, and never their own', async () => {
      const pending = (await hr.c.get(`${base}/people/leave?status=pending`)).body.requests;
      expect(pending).toHaveLength(1);
      const id = pending[0].id;
      for (const who of [staff, viewer, accountant, hrLite]) expect((await who.c.post(`${base}/people/leave/${id}/decision`, { decision: 'approve' })).status).toBe(403);
      expect((await staff.c.get(`${base}/people/leave`)).status).toBe(403);
      expect((await hr.c.post(`${base}/people/leave/${id}/decision`, { decision: 'maybe' })).status).toBe(400);
      expect((await other.c.post(`/v1/companies/${other.companyId}/people/leave/${id}/decision`, { decision: 'approve' })).status).toBe(404);
      // The database refuses an employee approving their own request, even past the API.
      await expect(asApp(o.companyId, staff.id, (q) => q(`update leave_requests set status = 'approved', decided_by = $1, decided_at = now() where id = $2`, [staff.id, id]))).rejects.toThrow(/nobody decides their own leave|row-level security/);
      const done = await hr.c.post(`${base}/people/leave/${id}/decision`, { decision: 'approve', note: 'Enjoy' });
      expect(done.body.status).toBe('approved');
      expect((await hr.c.post(`${base}/people/leave/${id}/decision`, { decision: 'decline' })).status).toBe(409);
      expect((await staff.c.post(`${base}/people/me/leave/${id}/cancel`)).status).toBe(409); // already decided
      const me = await staff.c.get(`${base}/people/me`);
      expect(me.body.leave.balances.find((b: { type: string }) => b.type === 'annual')).toMatchObject({ taken: 4, pending: 0, left: 15.25 });

      // HR asks for their own leave: HR can't approve it, the owner can.
      const mine = await hr.c.post(`${base}/people/me/leave`, { type: 'annual', startDate: '2026-12-28', endDate: '2026-12-29' });
      expect((await hr.c.post(`${base}/people/leave/${mine.body.id}/decision`, { decision: 'approve' })).status).toBe(403);
      // Nor straight in the database, and HR can't step out of their own record to do it (only the owner unlinks).
      await expect(asApp(o.companyId, hr.id, (q) => q(`update leave_requests set status = 'approved', decided_by = $1, decided_at = now() where id = $2`, [hr.id, mine.body.id])))
        .rejects.toThrow(/nobody decides their own leave/);
      expect((await hr.c.put(`${base}/people/employees/${hrOwnRecord}/account`, { userId: null })).status).toBe(403);
      // HR still withdraws their own waiting request like anyone else; here it stays for the owner to decide.
      expect((await o.c.post(`${base}/people/leave/${mine.body.id}/decision`, { decision: 'decline', note: 'Month end' })).body.status).toBe('declined');
    });

    it('an employee withdraws a request that is still waiting, and only their own', async () => {
      const mine = await staff.c.post(`${base}/people/me/leave`, { type: 'compassionate', startDate: '2026-12-16', endDate: '2026-12-17' });
      expect((await hr.c.post(`${base}/people/me/leave/${mine.body.id}/cancel`)).status).toBe(404); // HR's own record has no such request
      expect((await staff.c.post(`${base}/people/me/leave/${mine.body.id}/cancel`)).body.status).toBe('cancelled');
      expect((await staff.c.post(`${base}/people/me/leave/not-an-id/cancel`)).status).toBe(404);
    });

    it('HR records leave for someone, within what the law gives', async () => {
      expect((await hrLite.c.post(`${base}/people/leave`, { employeeId: otieno, type: 'paternity', startDate: '2026-12-01', endDate: '2026-12-14' })).status).toBe(201);
      expect((await hr.c.post(`${base}/people/leave`, { employeeId: otieno, type: 'paternity', startDate: '2026-12-15', endDate: '2026-12-16' })).body.error.code).toBe('LEAVE_OVER_LIMIT');
      expect((await viewer.c.post(`${base}/people/leave`, { employeeId: otieno, type: 'sick', startDate: '2026-12-17', endDate: '2026-12-17' })).status).toBe(403);
      expect((await hr.c.post(`${base}/people/leave`, { employeeId: 'x', type: 'sick', startDate: '2026-12-17', endDate: '2026-12-17' })).status).toBe(404);
    });
  });

  describe('pay runs', () => {
    it('refuses people who can’t prepare payroll, and bad months', async () => {
      for (const who of [viewer, accountant, staff, hrLite]) expect((await who.c.post(`${base}/payroll/runs`, { period: '2026-12' })).status).toBe(403);
      for (const who of [viewer, staff, hrLite]) expect((await who.c.get(`${base}/payroll/runs`)).status).toBe(403);
      expect((await hr.c.post(`${base}/payroll/runs`, { period: 'December' })).status).toBe(400);
      expect((await hr.c.post(`${base}/payroll/runs`, { period: '2027-01' })).status).toBe(400); // not started yet
      expect((await hr.c.post(`${base}/payroll/runs`, { period: '2026-12', payDate: '2026-11-30' })).status).toBe(400);
      // No rule pack covers January 2026 (NSSF year 3): refused, never worked out with the wrong limits.
      expect((await hr.c.post(`${base}/payroll/runs`, { period: '2026-01' })).body.error.code).toBe('NO_RULE_PACK');
      // A company with nobody to pay.
      expect((await other.c.post(`/v1/companies/${other.companyId}/payroll/runs`, { period: '2026-12' })).body.error.code).toBe('NOBODY_TO_PAY');
      expect((await pg.query(`select 1 from pay_runs where company_id = $1`, [other.companyId])).rows).toHaveLength(0);
    });

    it('HR creates the month’s run: every active employee is worked out with the rule pack', async () => {
      const res = await hr.c.post(`${base}/payroll/runs`, { period: '2026-12' });
      expect(res.status).toBe(201);
      run = res.body.run.id;
      expect(res.body.run).toMatchObject({ period: '2026-12', status: 'draft', payDate: '2026-12-31', journalDate: '2026-12-31' });
      expect(res.body.rulePack).toMatchObject({ id: 'KE-PAYROLL-2026.03', status: 'draft-unreviewed', reviewed: false });
      expect(res.body.rulePack.note).toMatch(/not yet reviewed by an accountant/);
      const by = Object.fromEntries(res.body.lines.map((l: { employee: { name: string } }) => [l.employee.name, l]));
      expect(Object.keys(by).sort()).toEqual(['Hana HR', 'Otieno Odhiambo', 'Wanjiru Kamau']); // the one who left in November is not paid
      // Gross 50,000 (40,000 + 10,000 allowance): the published worked example.
      expect(by['Wanjiru Kamau']).toMatchObject({ gross: kes(50_000), nssf: kes(3_000), shif: kes(1_375), housingLevy: kes(750), taxablePay: kes(44_875), paye: kes(5_845.85), net: kes(39_029.15) });
      // Gross 120,000 with HELB 3,000 taken after tax.
      expect(by['Otieno Odhiambo']).toMatchObject({ gross: kes(120_000), nssf: kes(6_480), paye: kes(24_909.35), otherDeductions: kes(3_000), net: kes(83_510.65 - 3_000) });
      expect(by['Wanjiru Kamau'].employee.payTo).toBe('KCB ••••3344'); // the account number is not copied onto payslips in full
      expect(res.body.totals.employees).toBe(3);
      expect(res.body.can).toMatchObject({ change: true, approve: false, pay: false, export: false });
    });

    it('refuses a second run for the same month', async () => {
      expect((await hr.c.post(`${base}/payroll/runs`, { period: '2026-12' })).body.error.code).toBe('RUN_EXISTS');
    });

    it('lets the Accountant read the run, and nobody outside payroll', async () => {
      const forBooks = await accountant.c.get(`${base}/payroll/runs/${run}`);
      expect(forBooks.status).toBe(200);
      expect(JSON.stringify(forBooks.body)).not.toContain('28123456'); // no ID numbers with a run: only in the return files
      expect((await accountant.c.get(`${base}/payroll/runs`)).body.runs).toHaveLength(1);
      for (const who of [viewer, staff, hrLite]) expect((await who.c.get(`${base}/payroll/runs/${run}`)).status).toBe(403);
      expect((await other.c.get(`/v1/companies/${other.companyId}/payroll/runs/${run}`)).status).toBe(404);
      expect((await other.c.get(`${base}/payroll/runs/${run}`)).status).toBe(404);
      await asApp(o.companyId, viewer.id, async (q) => {
        for (const t of ['pay_runs', 'pay_run_lines', 'pay_run_items', 'payroll_payments']) expect((await q(`select * from ${t}`)).rows).toHaveLength(0);
      });
      await asApp(o.companyId, staff.id, async (q) => {
        expect((await q(`select * from pay_runs`)).rows).toHaveLength(0);
        expect((await q(`select * from pay_run_lines`)).rows).toHaveLength(0); // not released yet, even their own
      });
      await asApp(other.companyId, other.userId, async (q) => {
        expect((await q(`select * from pay_runs`)).rows).toHaveLength(0);
        expect((await q(`select * from pay_run_lines`)).rows).toHaveLength(0);
      });
    });

    it('one-off items change the pay of the person they are for', async () => {
      for (const who of [accountant, viewer, staff]) expect((await who.c.post(`${base}/payroll/runs/${run}/items`, { employeeId: wanjiru, kind: 'bonus', amount: kes(1) })).status).toBe(403);
      const bad = async (b: Record<string, unknown>) => expect((await hr.c.post(`${base}/payroll/runs/${run}/items`, b)).status).toBe(400);
      await bad({ employeeId: wanjiru, kind: 'gift', amount: kes(1) });
      await bad({ employeeId: wanjiru, kind: 'bonus', amount: 0 });
      await bad({ employeeId: wanjiru, kind: 'bonus', amount: -100 });
      await bad({ employeeId: wanjiru, kind: 'bonus', amount: 10.5 });
      await bad({ employeeId: 'nope', kind: 'bonus', amount: kes(1) });
      await bad({ employeeId: '00000000-0000-4000-8000-000000000009', kind: 'bonus', amount: kes(1) });
      const bonus = await hr.c.post(`${base}/payroll/runs/${run}/items`, { employeeId: wanjiru, kind: 'bonus', label: 'Year-end bonus', amount: kes(50_000) });
      expect(bonus.status).toBe(201);
      const line = () => bonus.body.lines.find((l: { employeeId: string }) => l.employeeId === wanjiru);
      // Gross 100,000 now: the published example again.
      expect(line()).toMatchObject({ gross: kes(100_000), paye: kes(19_308.35), net: kes(70_441.65) });
      const adv = await hr.c.post(`${base}/payroll/runs/${run}/items`, { employeeId: wanjiru, kind: 'advance', amount: kes(5_000) });
      const w = adv.body.lines.find((l: { employeeId: string }) => l.employeeId === wanjiru);
      expect(w).toMatchObject({ gross: kes(100_000), paye: kes(19_308.35), otherDeductions: kes(5_000), net: kes(65_441.65) });
      expect(adv.body.items).toHaveLength(2);
      // Take the bonus off again.
      const bonusId = adv.body.items.find((i: { kind: string }) => i.kind === 'bonus').id;
      expect((await hr.c.del(`${base}/payroll/runs/${run}/items/not-an-id`)).status).toBe(404);
      expect((await accountant.c.del(`${base}/payroll/runs/${run}/items/${bonusId}`)).status).toBe(403);
      const back = await hr.c.del(`${base}/payroll/runs/${run}/items/${bonusId}`);
      expect(back.body.lines.find((l: { employeeId: string }) => l.employeeId === wanjiru)).toMatchObject({ gross: kes(50_000), net: kes(39_029.15 - 5_000) });
    });

    it('nobody adds or takes off one-off items on their own line, in the API or the database; the owner can', async () => {
      const runPath = `${base}/payroll/runs/${run}`;
      // A bonus on their own line.
      expect((await hr.c.post(`${runPath}/items`, { employeeId: hrOwnRecord, kind: 'bonus', amount: kes(80_000) })).status).toBe(403);
      await expect(asApp(o.companyId, hr.id, (q) => q(
        `insert into pay_run_items (company_id, run_id, employee_id, kind, label, amount_minor, created_by) values ($1, $2, $3, 'bonus', 'Bonus', 8000000, $4)`,
        [o.companyId, run, hrOwnRecord, hr.id]))).rejects.toThrow(/nobody changes their own pay/);
      // A deduction on their own line, added by the owner: HR can't take it off.
      const ded = await o.c.post(`${runPath}/items`, { employeeId: hrOwnRecord, kind: 'deduction', label: 'Sacco', amount: kes(1_000) });
      expect(ded.status).toBe(201);
      const itemId = ded.body.items.find((i: { employeeId: string }) => i.employeeId === hrOwnRecord).id;
      expect((await hr.c.del(`${runPath}/items/${itemId}`)).status).toBe(403);
      await expect(asApp(o.companyId, hr.id, (q) => q(`delete from pay_run_items where id = $1`, [itemId]))).rejects.toThrow(/nobody changes their own pay/);
      expect((await pg.query(`select 1 from pay_run_items where id = $1`, [itemId])).rows).toHaveLength(1);
      // The owner can.
      expect((await o.c.del(`${runPath}/items/${itemId}`)).status).toBe(200);
      expect((await hr.c.get(runPath)).body.items.some((i: { employeeId: string }) => i.employeeId === hrOwnRecord)).toBe(false);
    });

    it('approval covers exactly the figures the approver opened', async () => {
      const runPath = `${base}/payroll/runs/${run}`;
      const seen = (await o.c.get(runPath)).body;
      expect(seen.run.version).toMatch(/^[0-9a-f]{64}$/);
      expect((await hr.c.get(runPath)).body.run.version).toBe(seen.run.version); // the same run gives the same version to everyone
      // HR adds an item after the owner opened the run: approving what the owner saw is refused.
      const added = await hr.c.post(`${runPath}/items`, { employeeId: otieno, kind: 'overtime', amount: kes(2_500) });
      expect(added.body.run.version).not.toBe(seen.run.version);
      const stale = await approve(o.c, runPath, seen.run.version);
      expect(stale.status).toBe(409);
      expect(stale.body.error).toMatchObject({ code: 'RUN_CHANGED' });
      expect(stale.body.error.message).toMatch(/changed since you opened it/);
      // Recalculating also changes what is approved.
      const before = (await o.c.get(runPath)).body.run.version;
      await o.c.put(`${base}/people/employees/${otieno}/pay`, { basicSalary: kes(121_000), deductions: [{ label: 'HELB', kind: 'helb', amount: kes(3_000) }] });
      await hr.c.post(`${runPath}/recalculate`);
      expect((await approve(o.c, runPath, before)).body.error.code).toBe('RUN_CHANGED');
      // No version, or a made-up one, is refused too.
      expect((await o.c.post(`${runPath}/approve`)).body.error.code).toBe('INVALID_VERSION');
      expect((await o.c.post(`${runPath}/approve`, { version: 'latest' })).body.error.code).toBe('INVALID_VERSION');
      expect((await pg.query<{ status: string }>(`select status from pay_runs where id = $1`, [run])).rows[0]!.status).toBe('draft');
      expect((await pg.query(`select 1 from journal_entries where company_id = $1 and source_type = 'payroll'`, [o.companyId])).rows).toHaveLength(0);
      // Put things back as they were for the tests that follow.
      await o.c.put(`${base}/people/employees/${otieno}/pay`, { basicSalary: kes(120_000), deductions: [{ label: 'HELB', kind: 'helb', amount: kes(3_000) }] });
      const overtime = (await hr.c.get(runPath)).body.items.find((i: { kind: string }) => i.kind === 'overtime').id;
      await hr.c.del(`${runPath}/items/${overtime}`);
      await hr.c.post(`${runPath}/recalculate`);
    });

    it('recalculates a draft after someone’s pay is corrected', async () => {
      await o.c.put(`${base}/people/employees/${hrOwnRecord}/pay`, { basicSalary: kes(100_000) });
      expect((await accountant.c.post(`${base}/payroll/runs/${run}/recalculate`)).status).toBe(403);
      const again = await hr.c.post(`${base}/payroll/runs/${run}/recalculate`);
      expect(again.body.lines.find((l: { employeeId: string }) => l.employeeId === hrOwnRecord)).toMatchObject({ gross: kes(100_000), paye: kes(19_308.35) });
      expect(again.body.items).toHaveLength(1); // one-off items are kept
    });

    it('only the owner approves: HR, who prepared it, can’t', async () => {
      for (const who of [hr, accountant, viewer, staff]) expect((await who.c.post(`${base}/payroll/runs/${run}/approve`)).status).toBe(403);
      // The database refuses too, past the API.
      await expect(asApp(o.companyId, hr.id, (q) => q(
        `update pay_runs set status = 'approved', approved_by = $1, approved_at = now(), self_approved = true, journal_entry_id = null where id = $2`, [hr.id, run]))).rejects.toThrow();
      expect((await pg.query<{ status: string }>(`select status from pay_runs where id = $1`, [run])).rows[0]!.status).toBe('draft');
    });

    it('refuses to approve when someone’s deductions are more than their pay', async () => {
      const item = await hr.c.post(`${base}/payroll/runs/${run}/items`, { employeeId: wanjiru, kind: 'deduction', label: 'Laptop', amount: kes(60_000) });
      const res = await approve(o.c, `${base}/payroll/runs/${run}`);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('NEGATIVE_NET_PAY');
      await hr.c.del(`${base}/payroll/runs/${run}/items/${item.body.items.find((i: { kind: string }) => i.kind === 'deduction').id}`);
    });

    it('the owner approves: the journal is posted through the ledger and balances', async () => {
      const before = await o.c.get(`${base}/payroll/runs/${run}`);
      expect(before.body.can.approve).toBe(true);
      expect(before.body.can.approveNote).toBeNull();
      const t = before.body.totals;
      const res = await approve(o.c, `${base}/payroll/runs/${run}`, before.body.run.version);
      expect(res.status).toBe(200);
      expect(res.body.run).toMatchObject({ status: 'approved', selfApproved: false, preparedBy: 'hr', approvedBy: 'Ian Owner' });
      const { rows } = await pg.query<{ account_code: string; d: string; c: string }>(
        `select l.account_code, sum(l.debit_minor)::text as d, sum(l.credit_minor)::text as c from journal_lines l join journal_entries e on e.id = l.entry_id
          where e.id = $1 group by 1`, [res.body.run.journalEntryId]);
      const acct = Object.fromEntries(rows.map((r) => [r.account_code, Number(r.d) - Number(r.c)]));
      expect(acct['6000']).toBe(t.gross);
      expect(acct['6010']).toBe(t.nssfEmployer);
      expect(acct['6015']).toBe(t.housingLevyEmployer);
      expect(acct['6020']).toBe(kes(150)); // NITA: 50 each for three people
      expect(acct['2120']).toBe(-t.paye);
      expect(acct['2125']).toBe(-(t.nssfEmployee + t.nssfEmployer));
      expect(acct['2130']).toBe(-t.shif);
      expect(acct['2135']).toBe(-(t.housingLevyEmployee + t.housingLevyEmployer));
      expect(acct['2140']).toBe(-kes(150));
      expect(acct['2145']).toBe(-kes(3_000)); // HELB
      expect(acct['1120']).toBe(-kes(5_000)); // the advance taken back
      expect(acct['2150']).toBe(-t.netPay);
      expect(Object.values(acct).reduce((a, b) => a + b, 0)).toBe(0);
      const entry = (await pg.query<{ entry_date: string; source_type: string; prepared_by: string; approved_by: string }>(
        `select entry_date::text as entry_date, source_type, prepared_by, approved_by from journal_entries where id = $1`, [res.body.run.journalEntryId])).rows[0]!;
      expect(entry).toMatchObject({ entry_date: '2026-12-31', source_type: 'payroll', prepared_by: hr.id, approved_by: o.userId });
      // The audit log says it happened, with no one's pay in it.
      const log = (await pg.query<{ detail: Record<string, unknown> }>(`select detail from audit_log where company_id = $1 and action = 'payroll.run_approved'`, [o.companyId])).rows[0]!;
      expect(log.detail).toEqual({ period: '2026-12', employees: 3, selfApproved: false, rulePack: 'KE-PAYROLL-2026.03' });
    });

    it('an approved run is never changed', async () => {
      expect((await hr.c.post(`${base}/payroll/runs/${run}/items`, { employeeId: wanjiru, kind: 'bonus', amount: kes(1) })).body.error.code).toBe('RUN_FINAL');
      expect((await hr.c.post(`${base}/payroll/runs/${run}/recalculate`)).status).toBe(409);
      expect((await hr.c.post(`${base}/payroll/runs/${run}/cancel`)).status).toBe(409);
      expect((await o.c.post(`${base}/payroll/runs/${run}/approve`)).status).toBe(409);
      const item = (await pg.query<{ id: string }>(`select id from pay_run_items where run_id = $1`, [run])).rows[0]!.id;
      expect((await hr.c.del(`${base}/payroll/runs/${run}/items/${item}`)).status).toBe(409);
      // Nor in the database, even by the owner.
      const refuse = (sql: string) => expect(asApp(o.companyId, o.userId, (q) => q(sql, [run]))).rejects.toThrow(/Axyon/);
      await refuse(`update pay_runs set totals = '{}'::jsonb where id = $1`);
      await refuse(`update pay_runs set status = 'draft' where id = $1`);
      await refuse(`update pay_run_lines set released = false where run_id = $1`);
      await refuse(`delete from pay_run_lines where run_id = $1`);
      await refuse(`delete from pay_run_items where run_id = $1`);
      await refuse(`insert into pay_run_items (company_id, run_id, employee_id, kind, label, amount_minor, created_by) select company_id, id, '${wanjiru}', 'bonus', 'x', 1, prepared_by from pay_runs where id = $1`);
      await expect(asApp(o.companyId, o.userId, (q) => q(`delete from pay_runs where id = $1`, [run]))).rejects.toThrow();
    });

    it('whoever prepares a run does not approve it, when someone else can', async () => {
      // November, prepared by the owner. Nobody else approves payroll here yet, so the page says the owner may, and that the run will say so.
      const nov = await o.c.post(`${base}/payroll/runs`, { period: '2026-11' });
      expect(nov.status).toBe(201);
      expect(nov.body.can.approve).toBe(true);
      expect(nov.body.can.approveNote).toMatch(/only person who can approve payroll/);
      // A second owner joins: now the first can no longer approve their own run.
      const second = await member(o.companyId, 'partner@people.co.ke', 'Owner');
      const again = await o.c.get(`${base}/payroll/runs/${nov.body.run.id}`);
      expect(again.body.can.approve).toBe(false);
      expect(again.body.can.approveNote).toMatch(/someone else/);
      const refused = await o.c.post(`${base}/payroll/runs/${nov.body.run.id}/approve`);
      expect(refused.status).toBe(403);
      expect(refused.body.error.message).toMatch(/someone else must approve/);
      // The database refuses a self-approval that isn't recorded as one.
      await expect(asApp(o.companyId, o.userId, (q) => q(
        `update pay_runs set status = 'approved', approved_by = $1, approved_at = now(), journal_entry_id = (select journal_entry_id from pay_runs where status = 'approved' limit 1) where id = $2`,
        [o.userId, nov.body.run.id]))).rejects.toThrow();
      const ok = await approve(second.c, `${base}/payroll/runs/${nov.body.run.id}`);
      expect(ok.body.run).toMatchObject({ status: 'approved', selfApproved: false });
      await pg.query(`update memberships set status = 'removed' where user_id = $1`, [second.id]);
    });

    it('an owner who is the only approver may approve their own run, and the run says so', async () => {
      const base2 = `/v1/companies/${other.companyId}`;
      const e = await other.c.post(`${base2}/people/employees`, person('Solo Worker', { pay: { basicSalary: kes(30_000) } }));
      expect(e.status).toBe(201);
      const r = await other.c.post(`${base2}/payroll/runs`, { period: '2026-12' });
      expect(r.body.can.approveNote).toMatch(/one person did both/);
      const done = await approve(other.c, `${base2}/payroll/runs/${r.body.run.id}`, r.body.run.version);
      expect(done.body.run).toMatchObject({ status: 'approved', selfApproved: true });
      const audit = (await pg.query<{ detail: { selfApproved: boolean } }>(`select detail from audit_log where company_id = $1 and action = 'payroll.run_approved'`, [other.companyId])).rows[0]!;
      expect(audit.detail.selfApproved).toBe(true);
      const slip = await other.c.get(`${base2}/payroll/runs/${r.body.run.id}/payslips/${done.body.lines[0].id}`);
      expect(slip.body.approval).toMatchObject({ selfApproved: true });
      expect(slip.body).toMatchObject({ gross: kes(30_000), paye: kes(731.25), net: kes(26_193.75) });
    });

    it('refuses to post payroll into a locked period', async () => {
      const locked = await onboard('owner@locked.co.ke', 'Locked Ltd');
      const b = `/v1/companies/${locked.companyId}`;
      await locked.c.post(`${b}/people/employees`, person('Early Bird', { pay: { basicSalary: kes(50_000) } }));
      const oct = await locked.c.post(`${b}/payroll/runs`, { period: '2026-10' });
      expect(oct.status).toBe(201);
      expect((await locked.c.post(`${b}/books/lock`, { through: '2026-11-30' })).status).toBe(200);
      // A new run for a locked month is refused at once.
      expect((await locked.c.post(`${b}/payroll/runs`, { period: '2026-11' })).body.error.code).toBe('PERIOD_LOCKED');
      // A draft made before the lock can't be approved into it.
      const res = await approve(locked.c, `${b}/payroll/runs/${oct.body.run.id}`);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('PERIOD_LOCKED');
      expect((await pg.query<{ status: string }>(`select status from pay_runs where id = $1`, [oct.body.run.id])).rows[0]!.status).toBe('draft');
      expect((await pg.query(`select 1 from journal_entries where company_id = $1 and source_type = 'payroll'`, [locked.companyId])).rows).toHaveLength(0);
      // The draft can be cancelled, and the month then run again once the books are reopened.
      expect((await locked.c.post(`${b}/payroll/runs/${oct.body.run.id}/cancel`)).body.status).toBe('cancelled');
      // Payments into a locked period are refused too.
      const dec = await locked.c.post(`${b}/payroll/runs`, { period: '2026-12' });
      expect((await approve(locked.c, `${b}/payroll/runs/${dec.body.run.id}`)).status).toBe(200);
      await locked.c.post(`${b}/books/lock`, { through: '2026-12-05' });
      const pay = await locked.c.post(`${b}/payroll/runs/${dec.body.run.id}/payments`, { kind: 'net_pay', date: '2026-12-04', channel: 'bank', amount: kes(100) });
      expect(pay.status).toBe(422);
      expect(pay.body.error.code).toBe('PERIOD_LOCKED');
    });
  });

  describe('paying what a run owes', () => {
    it('refuses the wrong people, a draft run and bad payments', async () => {
      const pay = (who: Client, b: Record<string, unknown>, id = run) => who.post(`${base}/payroll/runs/${id}/payments`, b);
      const good = { kind: 'paye', date: '2026-12-10', channel: 'bank', amount: kes(100) };
      for (const who of [hr, accountant, viewer, staff]) expect((await pay(who.c, good)).status).toBe(403);
      expect((await pay(other.c, good)).status).toBe(404);
      expect((await pay(o.c, { ...good, kind: 'tips' })).status).toBe(400);
      expect((await pay(o.c, { ...good, channel: 'cash' })).status).toBe(400);
      expect((await pay(o.c, { ...good, date: '2026-12-11' })).status).toBe(400); // tomorrow
      expect((await pay(o.c, { ...good, date: '2026-11-30' })).status).toBe(400); // before the month it pays
      expect((await pay(o.c, { ...good, amount: 0 })).status).toBe(400);
      expect((await pay(o.c, { ...good, amount: kes(10_000_000) })).body.error.code).toBe('TOO_MUCH');
      expect((await pay(o.c, good, 'not-an-id')).status).toBe(404);
    });

    it('records paying each amount, in parts, and never more than is owed', async () => {
      const view = await o.c.get(`${base}/payroll/runs/${run}`);
      const owed = Object.fromEntries(view.body.owed.map((x: { kind: string }) => [x.kind, x]));
      expect(Object.keys(owed).sort()).toEqual(['helb', 'housing_levy', 'net_pay', 'nita', 'nssf', 'paye', 'shif']);
      expect(owed.paye.dueDate).toBe('2027-01-09');
      expect(owed.net_pay.dueDate).toBeNull();
      const part = await o.c.post(`${base}/payroll/runs/${run}/payments`, { kind: 'paye', date: '2026-12-10', channel: 'bank', reference: 'KRA-PRN-1', amount: kes(10_000) });
      expect(part.status).toBe(201);
      expect(part.body.owed.find((x: { kind: string }) => x.kind === 'paye')).toMatchObject({ paid: kes(10_000), left: owed.paye.owed - kes(10_000) });
      const rest = await o.c.post(`${base}/payroll/runs/${run}/payments`, { kind: 'paye', date: '2026-12-10', channel: 'bank', amount: owed.paye.owed - kes(10_000) });
      expect(rest.body.owed.find((x: { kind: string }) => x.kind === 'paye').left).toBe(0);
      expect((await o.c.post(`${base}/payroll/runs/${run}/payments`, { kind: 'paye', date: '2026-12-10', channel: 'bank', amount: 1 })).body.error.code).toBe('NOTHING_OWED');
      await o.c.post(`${base}/payroll/runs/${run}/payments`, { kind: 'net_pay', date: '2026-12-10', channel: 'mpesa', amount: owed.net_pay.owed });
      // The books: PAYE owed for December is cleared, net salaries too; the bank and M-Pesa went down by what was paid.
      const novPaye = Number((await pg.query<{ v: string }>(`select (totals->>'paye') as v from pay_runs where company_id = $1 and period = '2026-11'`, [o.companyId])).rows[0]!.v);
      expect(await balanceOf(o.companyId, '2120')).toBe(novPaye);
      expect(await balanceOf(o.companyId, '1010')).toBe(owed.paye.owed); // credits less debits: money out of the bank
      expect(await balanceOf(o.companyId, '1020')).toBe(owed.net_pay.owed);
      // A payment is never edited or deleted.
      await expect(asApp(o.companyId, o.userId, (q) => q(`update payroll_payments set amount_minor = 1`))).rejects.toThrow();
      await expect(asApp(o.companyId, hr.id, (q) => q(
        `insert into payroll_payments (company_id, run_id, kind, payment_date, channel, amount_minor, journal_entry_id, created_by) select company_id, id, 'shif', '2026-12-10', 'bank', 1, journal_entry_id, prepared_by from pay_runs where id = $1`, [run]))).rejects.toThrow(/row-level security/);
    });

    it('Home’s tax calendar shows what is still owed on the 9th, and the housing levy on its ninth working day, only to people who may see payroll', async () => {
      const home = await o.c.get(`${base}/home`);
      const entry = home.body.calendar.find((d: { kind: string; date: string }) => d.kind === 'payroll_tax' && d.date === '2027-01-09');
      expect(entry.title).toBe('PAYE, SHIF, NSSF and NITA');
      const view = await o.c.get(`${base}/payroll/runs/${run}`);
      const leftOf = (kinds: string[]) => view.body.owed.filter((x: { kind: string }) => kinds.includes(x.kind)).reduce((t: number, x: { left: number }) => t + x.left, 0);
      const left = leftOf(['paye', 'shif', 'nssf', 'nita']);
      expect(left).toBeGreaterThan(0);
      expect(entry.amount).toBe(left);
      // December's levy: 1 January 2027 is a holiday and a Friday, so the ninth working day is Thursday the 14th.
      const levy = home.body.calendar.find((d: { kind: string; date: string }) => d.kind === 'housing_levy' && d.date === '2027-01-14');
      expect(levy.title).toBe('Housing levy (ninth working day)');
      expect(levy.amount).toBe(leftOf(['housing_levy']));
      expect(view.body.owed.find((x: { kind: string }) => x.kind === 'housing_levy').dueDate).toBe('2027-01-14');
      expect((await viewer.c.get(`${base}/home`)).body.calendar.find((d: { kind: string }) => d.kind === 'housing_levy')).not.toHaveProperty('amount');
      const forViewer = (await viewer.c.get(`${base}/home`)).body.calendar.find((d: { kind: string }) => d.kind === 'payroll_tax');
      expect(forViewer).toBeDefined();
      expect(forViewer).not.toHaveProperty('amount');
    });
  });

  describe('payslips', () => {
    it('payroll people open any payslip of the run; it carries the working and the draft-rules note', async () => {
      const view = await hr.c.get(`${base}/payroll/runs/${run}`);
      const line = view.body.lines.find((l: { employeeId: string }) => l.employeeId === otieno);
      const slip = await hr.c.get(`${base}/payroll/runs/${run}/payslips/${line.id}`);
      expect(slip.status).toBe(200);
      expect(slip.body).toMatchObject({ period: '2026-12', payDate: '2026-12-31', gross: kes(120_000), paye: kes(24_909.35), draft: false });
      expect(slip.body.company.name).toBe('People Ltd');
      expect(slip.body.employee).toMatchObject({ name: 'Otieno Odhiambo', number: 'EMP-0002', kraPin: 'A098765432B' });
      expect(slip.body.detail.deductions.map((d: { label: string }) => d.label)).toEqual(['PAYE', 'NSSF', 'SHIF', 'Housing levy', 'HELB']);
      expect(slip.body.rulePack.reviewed).toBe(false);
      for (const who of [viewer, staff, hrLite]) expect((await who.c.get(`${base}/payroll/runs/${run}/payslips/${line.id}`)).status).toBe(403);
      expect((await hr.c.get(`${base}/payroll/runs/${run}/payslips/not-an-id`)).status).toBe(404);
      expect((await other.c.get(`/v1/companies/${other.companyId}/payroll/runs/${run}/payslips/${line.id}`)).status).toBe(404);
    });

    it('an employee sees their own payslips once the run is approved, and never anyone else’s', async () => {
      const me = await staff.c.get(`${base}/people/me`);
      expect(me.body.payslips.map((p: { period: string }) => p.period)).toEqual(['2026-12', '2026-11']);
      const mine = await staff.c.get(`${base}/people/me/payslips/${me.body.payslips[0].id}`);
      expect(mine.status).toBe(200);
      expect(mine.body).toMatchObject({ gross: kes(50_000), net: kes(39_029.15 - 5_000) });
      expect(mine.body.approval).toBeNull();
      const view = await hr.c.get(`${base}/payroll/runs/${run}`);
      const theirs = view.body.lines.find((l: { employeeId: string }) => l.employeeId === otieno).id;
      expect((await staff.c.get(`${base}/people/me/payslips/${theirs}`)).status).toBe(404);
      expect((await staff.c.get(`${base}/people/me/payslips/nope`)).status).toBe(404);
      expect((await viewer.c.get(`${base}/people/me/payslips/${me.body.payslips[0].id}`)).status).toBe(404);
      // The database: their own released lines only.
      await asApp(o.companyId, staff.id, async (q) => {
        const rows = (await q(`select employee_id from pay_run_lines`)).rows;
        expect(rows.length).toBe(2);
        expect(rows.every((r) => r.employee_id === wanjiru)).toBe(true);
      });
    });

    it('a draft run’s payslips stay hidden from the employee', async () => {
      const oct = await hr.c.post(`${base}/payroll/runs`, { period: '2026-10' });
      expect(oct.status).toBe(201);
      const line = oct.body.lines.find((l: { employeeId: string }) => l.employeeId === wanjiru).id;
      expect((await staff.c.get(`${base}/people/me/payslips/${line}`)).status).toBe(404);
      expect((await staff.c.get(`${base}/people/me`)).body.payslips).toHaveLength(2);
      const slip = await hr.c.get(`${base}/payroll/runs/${oct.body.run.id}/payslips/${line}`);
      expect(slip.body.draft).toBe(true);
      // Returns need an approved run.
      expect((await o.c.get(`${base}/payroll/runs/${oct.body.run.id}/returns/paye`)).status).toBe(409);
      expect((await hr.c.post(`${base}/payroll/runs/${oct.body.run.id}/cancel`)).body.status).toBe('cancelled');
      expect((await hr.c.get(`${base}/payroll/runs`)).body.runs.map((r: { period: string }) => r.period)).toEqual(['2026-12', '2026-11']);
    });
  });

  describe('statutory returns', () => {
    it('only someone who may export payroll downloads them', async () => {
      for (const who of [hr, accountant, viewer, staff]) expect((await who.c.get(`${base}/payroll/runs/${run}/returns/paye`)).status).toBe(403);
      expect((await other.c.get(`${base}/payroll/runs/${run}/returns/paye`)).status).toBe(404);
      expect((await o.c.get(`${base}/payroll/runs/${run}/returns/p9`)).status).toBe(404);
    });

    it('gives the PAYE, SHIF and NSSF files, marked to verify, and logs each download', async () => {
      const paye = await o.c.get(`${base}/payroll/runs/${run}/returns/paye`);
      expect(paye.body).toMatchObject({ filename: 'paye-return-2026-12.csv', toVerify: true });
      const rows = paye.body.csv.trim().split('\r\n');
      expect(rows[0]).toMatch(/^PIN of Employee,Name of Employee,Residential Status,/);
      expect(rows).toHaveLength(4);
      expect(rows.find((r: string) => r.startsWith('A098765432B'))).toBe(
        'A098765432B,Otieno Odhiambo,Resident,Primary Employee,No,,120000.00,0.00,0.00,0.00,0.00,0.00,3300.00,6480.00,0.00,0.00,1800.00,0.00,108420.00,27309.35,2400.00,0.00,24909.35');
      const shif = await o.c.get(`${base}/payroll/runs/${run}/returns/shif`);
      expect(shif.body.csv).toContain('EMP-0001,28123456,Wanjiru Kamau,CR0012345,A012345678Z,50000.00,1375.00,2026-12');
      const nssf = await o.c.get(`${base}/payroll/runs/${run}/returns/nssf`);
      expect(nssf.body.csv).toContain('EMP-0002,Otieno Odhiambo,,A098765432B,,120000.00,540.00,5940.00,540.00,5940.00,12960.00,2026-12');
      const log = await pg.query<{ detail: { kind: string } }>(`select detail from audit_log where company_id = $1 and action = 'payroll.return_exported' order by id`, [o.companyId]);
      expect(log.rows.map((r) => r.detail.kind)).toEqual(['paye', 'shif', 'nssf']);
    });

    it('writes the return files byte for byte as they were before the one CSV helper', async () => {
      // Taken from main's own code (e153a6e): no byte-order mark, and quotes only where a cell needs them.
      // Change these only once a real portal has taken the new form.
      const was: Record<string, string[]> = {
        paye: [
          'PIN of Employee,Name of Employee,Residential Status,Type of Employee,Person with Disability,Exemption Certificate Number,Total Cash Pay,Value of Car Benefit,Meals,Non-Cash Benefits,Value of Housing,Other Benefits,SHIF,NSSF and Pension Contributions,Post Retirement Medical Fund,Mortgage Interest,Affordable Housing Levy,Exemption for Persons with Disability,Taxable Pay,Tax Payable,Personal Relief,Insurance Relief,PAYE Tax (Self Assessed)',
          ',Hana HR,Resident,Primary Employee,No,,100000.00,0.00,0.00,0.00,0.00,0.00,2750.00,6000.00,0.00,0.00,1500.00,0.00,89750.00,21708.35,2400.00,0.00,19308.35',
          'A098765432B,Otieno Odhiambo,Resident,Primary Employee,No,,120000.00,0.00,0.00,0.00,0.00,0.00,3300.00,6480.00,0.00,0.00,1800.00,0.00,108420.00,27309.35,2400.00,0.00,24909.35',
          'A012345678Z,Wanjiru Kamau,Resident,Primary Employee,No,,50000.00,0.00,0.00,0.00,0.00,0.00,1375.00,3000.00,0.00,0.00,750.00,0.00,44875.00,8245.85,2400.00,0.00,5845.85',
        ],
        shif: [
          'Payroll Number,ID Number,Name of Employee,SHIF Number,KRA PIN,Gross Pay,SHIF Contribution,Period',
          'EMP-0004,,Hana HR,,,100000.00,2750.00,2026-12',
          'EMP-0002,,Otieno Odhiambo,,A098765432B,120000.00,3300.00,2026-12',
          'EMP-0001,28123456,Wanjiru Kamau,CR0012345,A012345678Z,50000.00,1375.00,2026-12',
        ],
        nssf: [
          'Payroll Number,Name of Employee,ID Number,KRA PIN,NSSF Number,Gross Pay,Employee Tier I,Employee Tier II,Employer Tier I,Employer Tier II,Total Contribution,Period',
          'EMP-0004,Hana HR,,,,100000.00,540.00,5460.00,540.00,5460.00,12000.00,2026-12',
          'EMP-0002,Otieno Odhiambo,,A098765432B,,120000.00,540.00,5940.00,540.00,5940.00,12960.00,2026-12',
          'EMP-0001,Wanjiru Kamau,28123456,A012345678Z,2001234567,50000.00,540.00,2460.00,540.00,2460.00,6000.00,2026-12',
        ],
        housing_levy: [
          'Member Number (ID Number),Member Name,KRA PIN,Gross Salary,Basic Salary,Member Contribution - Housing Levy (A),Employer Contribution (B),Total Contribution (A+B) (Ksh)',
          ',Hana HR,,100000.00,100000.00,1500.00,1500.00,3000.00',
          ',Otieno Odhiambo,A098765432B,120000.00,120000.00,1800.00,1800.00,3600.00',
          '28123456,Wanjiru Kamau,A012345678Z,50000.00,40000.00,750.00,750.00,1500.00',
          'Sum of Total Contribution,,,,,,,8100.00',
        ],
      };
      for (const [kind, lines] of Object.entries(was)) expect((await o.c.get(`${base}/payroll/runs/${run}/returns/${kind}`)).body.csv, kind).toBe(`${lines.join('\r\n')}\r\n`);
    });

    it('limits how many files one person takes in a minute', async () => {
      // Someone not signed in is refused before the limit is counted, however often they try.
      for (let i = 0; i < RETURNS_PER_MINUTE + 2; i++) expect((await new Client().get(`${base}/payroll/runs/${run}/returns/nssf`)).status).toBe(401);
      let last = 200;
      for (let i = 0; i < RETURNS_PER_MINUTE; i++) last = (await o.c.get(`${base}/payroll/runs/${run}/returns/nssf`)).status;
      expect(last).toBe(429);
    });

    it('never lets a name start a spreadsheet formula', () => {
      const csvCell = (v: string | number | null) => csvText([[v]], { upload: true }).slice(0, -2);
      expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
      expect(csvCell('+254712')).toBe(`'+254712`);
      expect(csvCell('Wanjiru, K')).toBe('"Wanjiru, K"');
      expect(csvCell(null)).toBe('');
      expect(csvCell(12.5)).toBe('12.5');
    });
  });

  describe('part of a month', () => {
    it('pays starters and leavers for the calendar days they worked, before tax, at the band edges; the payslip shows the days', async () => {
      const p = await onboard('owner@partmonth.co.ke', 'Part Month Ltd');
      const b = `/v1/companies/${p.companyId}`;
      const add = async (name: string, extra: Record<string, unknown>) => {
        const res = await p.c.post(`${b}/people/employees`, person(name, extra));
        expect(res.status).toBe(201);
        return res.body.employee.id as string;
      };
      // November 2026 has 30 days: a starter on the 15th is paid for 16 of them, a leaver on the 10th for 10.
      await add('Starter Lower', { startDate: '2026-11-15', pay: { basicSalary: kes(15_000), allowances: [{ label: 'House allowance', amount: kes(1_875) }] } });
      await add('Starter Band', { startDate: '2026-11-15', pay: { basicSalary: kes(50_139.28) } });
      const upper = await add('Leaver Upper', { pay: { basicSalary: kes(300_000), allowances: [{ label: 'House allowance', amount: kes(24_000) }] } });
      const band = await add('Leaver Band', { pay: { basicSalary: kes(108_076.86) } });
      await add('Contract Ends', { contractType: 'fixed_term', endDate: '2026-11-20', pay: { basicSalary: kes(30_000) } });
      await add('Whole Month', { pay: { basicSalary: kes(50_000) } });
      for (const [id, name] of [[upper, 'Leaver Upper'], [band, 'Leaver Band']] as const) {
        expect((await p.c.put(`${b}/people/employees/${id}`, person(name, { status: 'left', leftOn: '2026-11-10', leftReason: 'Resigned' }))).status).toBe(200);
      }
      const res = await p.c.post(`${b}/payroll/runs`, { period: '2026-11' });
      expect(res.status).toBe(201);
      const pack = payrollRulesFor('2026-11-30');
      const by = Object.fromEntries(res.body.lines.map((l: { employee: { name: string } }) => [l.employee.name, l]));
      /** The line must be exactly the rule pack's sums on the pay for the days worked. */
      const worked = (name: string, basic: number, allowances: number, days: { from: string; to: string; worked: number }) => {
        const r = calculatePay({ basicMinor: basic, allowancesMinor: allowances }, pack);
        expect(by[name], name).toMatchObject({
          basic, gross: r.gross, nssf: r.nssf.employee, nssfEmployer: r.nssf.employer, shif: r.shif, housingLevy: r.housingLevy.employee,
          housingLevyEmployer: r.housingLevy.employer, taxablePay: r.taxablePay, paye: r.paye, otherDeductions: 0, net: r.netPay,
        });
        expect(by[name].detail.days, name).toEqual({ ...days, inMonth: 30 });
        return r;
      };
      // At the NSSF lower earnings limit: 8,000 + 1,000 = 9,000 for 16 days. A full month (16,875) would have paid Tier II too.
      const lower = worked('Starter Lower', kes(8_000), kes(1_000), { from: '2026-11-15', to: '2026-11-30', worked: 16 });
      expect(lower.gross).toBe(kes(9_000));
      expect(lower.nssf).toMatchObject({ tier1: kes(540), tier2: 0 });
      expect(by['Starter Lower'].detail.earnings).toEqual([{ label: 'Basic salary', amount: kes(8_000) }, { label: 'House allowance', amount: kes(1_000) }]);
      expect(calculatePay({ basicMinor: kes(15_000), allowancesMinor: kes(1_875) }, pack).nssf.tier2).toBeGreaterThan(0);
      // At the top of the 10% band: taxable pay exactly 24,000, so the relief wipes out the tax.
      const top10 = worked('Starter Band', kes(26_740.95), 0, { from: '2026-11-15', to: '2026-11-30', worked: 16 });
      expect(top10.taxablePay).toBe(kes(24_000));
      expect(top10.taxBands).toEqual([{ rate: 1000, onMinor: kes(24_000), taxMinor: kes(2_400) }]);
      expect(by['Starter Band'].paye).toBe(0);
      // At the NSSF upper earnings limit: 100,000 + 8,000 = 108,000 for 10 days.
      const upperLine = worked('Leaver Upper', kes(100_000), kes(8_000), { from: '2026-11-01', to: '2026-11-10', worked: 10 });
      expect(upperLine.nssf).toMatchObject({ tier1: kes(540), tier2: kes(5_940) });
      // At the top of the 25% band: taxable pay exactly 32,333; nothing at 30%.
      const top25 = worked('Leaver Band', kes(36_025.62), 0, { from: '2026-11-01', to: '2026-11-10', worked: 10 });
      expect(top25.taxablePay).toBe(kes(32_333));
      expect(top25.taxBands.map((x) => [x.rate, x.onMinor])).toEqual([[1000, kes(24_000)], [2500, kes(8_333)]]);
      // A fixed-term contract that ends on the 20th, and someone paid for the whole month.
      worked('Contract Ends', kes(20_000), 0, { from: '2026-11-01', to: '2026-11-20', worked: 20 });
      worked('Whole Month', kes(50_000), 0, { from: '2026-11-01', to: '2026-11-30', worked: 30 });
      // The run says why, and no longer suggests taking days off after tax.
      const notes = res.body.notes.map((n: { name: string; note: string }) => `${n.name}: ${n.note}`).join('\n');
      expect(notes).toMatch(/Starter Lower: Part of the month \(started on 2026-11-15\): basic pay and allowances are for 16 of 30 days, before tax/);
      expect(notes).toMatch(/Leaver Upper: Part of the month \(last day 2026-11-10\): basic pay and allowances are for 10 of 30 days/);
      expect(notes).not.toMatch(/one-off deduction|full month/);
      expect(notes).not.toMatch(/Whole Month: Part/);
      // Approved: salaries are what was earned, and nothing is owed on to anyone as "other deductions".
      const done = await approve(p.c, `${b}/payroll/runs/${res.body.run.id}`, res.body.run.version);
      expect(done.status).toBe(200);
      const { rows } = await pg.query<{ account_code: string; v: string }>(
        `select l.account_code, sum(l.debit_minor - l.credit_minor)::text as v from journal_lines l where l.entry_id = $1 group by 1`, [done.body.run.journalEntryId]);
      const acct = Object.fromEntries(rows.map((r) => [r.account_code, Number(r.v)]));
      expect(acct['6000']).toBe(kes(9_000 + 26_740.95 + 108_000 + 36_025.62 + 20_000 + 50_000));
      expect(acct['2010']).toBeUndefined();
      // The payslip shows the days paid.
      const slip = await p.c.get(`${b}/payroll/runs/${res.body.run.id}/payslips/${by['Starter Lower'].id}`);
      expect(slip.body.detail.days).toEqual({ from: '2026-11-15', to: '2026-11-30', worked: 16, inMonth: 30 });
      expect(slip.body).toMatchObject({ basic: kes(8_000), gross: kes(9_000) });
    });
  });

  it('works a line out from pay, recurring items and one-off items', () => {
    const pack = payrollRulesFor('2026-12-31');
    const w = workOutLine(
      { basic: kes(40_000), allowances: [{ label: 'House', amount: kes(8_000) }], deductions: [{ label: 'Sacco', kind: 'other', amount: kes(2_000) }] },
      [{ kind: 'overtime', label: 'Overtime', amount: kes(2_000) }, { kind: 'advance', label: 'Advance', amount: kes(1_000) }],
      pack,
    );
    expect(w.result.gross).toBe(kes(50_000));
    expect(w.other).toBe(kes(3_000));
    expect(w.net).toBe(kes(39_029.15 - 3_000));
    expect(w.detail.advances).toBe(kes(1_000));
    expect(w.detail.otherDeductions).toBe(kes(2_000));
    expect(w.detail.earnings.map((e) => e.label)).toEqual(['Basic salary', 'House', 'Overtime']);
  });
});
