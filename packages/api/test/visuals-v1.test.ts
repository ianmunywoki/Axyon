import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { kes } from '@axyon/ledger';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';

// The small API additions for the round-2 visuals (Part V1): leave by window for Roll Call, where
// each pay run's money goes for Pay Stack, and hours by person for Load. Each with its refusals.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
// Thursday 17 December 2026 in Nairobi. This week runs Monday 14 to Sunday 20.
const nowMs = Date.parse('2026-12-17T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.9.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method, url, remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.body ? res.json() : undefined, raw: res.body };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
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

const person = (name: string, extra: Record<string, unknown> = {}) => ({ name, startDate: '2024-03-01', contractType: 'permanent', ...extra });
/** Pay figures a hr:view-only response must never carry. */
const PAY_WORDS = /basicSalary|"gross"|netPay|"paye"|"nssf"|allowances|"pay":|paySet|salary/i;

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

describe('visuals, part V1: the API additions', () => {
  let owner: Awaited<ReturnType<typeof onboard>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let base: string;
  let theirs: string;
  let hrOnly: Awaited<ReturnType<typeof member>>;
  let accountant: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let staff: Awaited<ReturnType<typeof member>>;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    owner = await onboard('ian@radd.co.ke', 'RADD Limited');
    other = await onboard('boss@other.co.ke', 'Other Limited');
    base = `/v1/companies/${owner.companyId}`;
    theirs = `/v1/companies/${other.companyId}`;
    // People records only: hr:view and nothing about pay.
    hrOnly = await member(owner.companyId, 'njeri@radd.co.ke', 'People viewer', [['hr', 'view']]);
    accountant = await member(owner.companyId, 'faith@radd.co.ke', 'Accountant');
    // The owner gives this company's Accountant payroll view (Settings › Roles); the Viewer here also
    // sees projects, as an owner may set it. Neither is the default since 17 Dec 2026.
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'payroll', 'view' from roles where company_id = $1 and name = 'Accountant'`, [owner.companyId]);
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'projects', 'view' from roles where company_id = $1 and name = 'Viewer'`, [owner.companyId]);
    viewer = await member(owner.companyId, 'wanja@radd.co.ke', 'Viewer');
    staff = await member(owner.companyId, 'kevin@radd.co.ke', 'Employee');

    const add = async (name: string, extra: Record<string, unknown>) => {
      const res = await owner.c.post(`${base}/people/employees`, person(name, extra));
      expect(res.status).toBe(201);
      return res.body.employee.id as string;
    };
    ids.mercy = await add('Mercy Chebet', { division: 'Cybersecurity', kraPin: 'A012345678B', pay: { basicSalary: kes(150_000) } });
    ids.kevin = await add('Kevin Ochieng', { division: 'Managed Services', kraPin: 'A098765432B', pay: { basicSalary: kes(90_000), deductions: [{ label: 'HELB', kind: 'helb', amount: kes(3_000) }] } });
    ids.collins = await add('Collins Kiprotich', { division: 'Automation & AI', kraPin: 'A011122233C', pay: { basicSalary: kes(60_000), allowances: [{ label: 'House allowance', amount: kes(10_000) }] } });
    const leave = async (employeeId: string, startDate: string, endDate: string, type = 'annual') => {
      const res = await owner.c.post(`${base}/people/leave`, { employeeId, type, startDate, endDate });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body.id as string;
    };
    ids.past = await leave(ids.mercy!, '2026-10-05', '2026-10-09'); // long before the window
    ids.now = await leave(ids.mercy!, '2026-12-14', '2026-12-18'); // this week
    ids.edge = await leave(ids.kevin!, '2026-12-10', '2026-12-14'); // ends on the window's first day
    ids.later = await leave(ids.collins!, '2027-01-04', '2027-01-06'); // inside, later
    ids.after = await leave(ids.kevin!, '2027-03-01', '2027-03-05'); // after the window
    expect((await owner.c.post(`${base}/people/leave/${ids.now}/decision`, { decision: 'approve' })).status).toBe(200);
    expect((await owner.c.post(`${base}/people/leave/${ids.past}/decision`, { decision: 'approve' })).status).toBe(200);
  }, 120_000);

  describe('leave by window (Roll Call)', () => {
    const win = (from: string, to: string, extra = '') => `${base}/people/leave?from=${from}&to=${to}${extra}`;

    it('returns only the requests that touch the window, including one ending on its first day', async () => {
      const res = await owner.c.get(win('2026-12-14', '2027-01-24'));
      expect(res.status).toBe(200);
      expect(res.body.requests.map((r: { id: string }) => r.id).sort()).toEqual([ids.now, ids.edge, ids.later].sort());
      expect(res.body.can).toEqual({ decide: true, add: true });
      // Without a window it is the whole list, as before.
      expect((await owner.c.get(`${base}/people/leave`)).body.requests).toHaveLength(5);
    });

    it('keeps the status filter inside the window', async () => {
      const res = await owner.c.get(win('2026-12-14', '2027-01-24', '&status=pending'));
      expect(res.body.requests.map((r: { id: string }) => r.id).sort()).toEqual([ids.edge, ids.later].sort());
    });

    it('takes a window of up to 190 days, and refuses anything else', async () => {
      expect((await owner.c.get(win('2026-12-14', '2027-06-21'))).status).toBe(200); // 190 days, both ends included
      for (const url of [
        win('2026-12-14', '2027-06-22'), // 191 days
        win('2027-01-24', '2026-12-14'), // backwards
        win('2026-12-14', '2026-02-30'), // not a date
        win('14-12-2026', '2027-01-24'),
        `${base}/people/leave?from=2026-12-14`, // one end only
        `${base}/people/leave?to=2027-01-24`,
        `${base}/people/leave?from=2026-12-14&from=2026-12-15&to=2027-01-24`, // twice
      ]) {
        const res = await owner.c.get(url);
        expect(res.status, url).toBe(400);
        expect(res.body.error.code).toBe('INVALID_DATE');
      }
    });

    it('gives people records (hr:view) the leave, with no pay figure anywhere', async () => {
      const res = await hrOnly.c.get(win('2026-12-14', '2027-01-24'));
      expect(res.status).toBe(200);
      expect(res.body.requests).toHaveLength(3);
      expect(res.body.can).toEqual({ decide: false, add: false });
      expect(res.raw).not.toMatch(PAY_WORDS);
      const people = await hrOnly.c.get(`${base}/people/employees`);
      expect(people.status).toBe(200);
      expect(people.body.can.seePay).toBe(false);
      expect(people.raw).not.toMatch(PAY_WORDS);
      // And no pay runs at all.
      expect((await hrOnly.c.get(`${base}/payroll/runs`)).status).toBe(403);
    });

    it('refuses roles without hr:view, people signed out, and other companies', async () => {
      for (const who of [accountant, viewer, staff]) expect((await who.c.get(win('2026-12-14', '2027-01-24'))).status).toBe(403);
      expect((await new Client().get(win('2026-12-14', '2027-01-24'))).status).toBe(401);
      expect((await other.c.get(win('2026-12-14', '2027-01-24'))).status).toBe(404);
      const own = await other.c.get(`${theirs}/people/leave?from=2026-12-14&to=2027-01-24`);
      expect(own.status).toBe(200);
      expect(own.body.requests).toEqual([]);
    });
  });

  describe('where pay goes (Pay Stack)', () => {
    let runId: string;

    beforeAll(async () => {
      const made = await owner.c.post(`${base}/payroll/runs`, { period: '2026-11' });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      runId = made.body.run.id;
    });

    it('gives each run its parts, and they add up to gross pay and the employer’s cost', async () => {
      const res = await owner.c.get(`${base}/payroll/runs`);
      expect(res.status).toBe(200);
      const run = res.body.runs.find((r: { id: string }) => r.id === runId);
      const p = run.parts;
      expect(Object.keys(p).sort()).toEqual(['advances', 'employer', 'helb', 'housingLevy', 'netPay', 'nssf', 'otherDeductions', 'paye', 'shif']);
      expect(p.netPay).toBe(run.netPay);
      expect(p.helb).toBe(kes(3_000));
      expect(p.paye).toBeGreaterThan(0);
      const taken = p.paye + p.nssf + p.shif + p.housingLevy + p.helb + p.advances + p.otherDeductions;
      expect(p.netPay + taken).toBe(run.gross);
      expect(p.employer.nssf + p.employer.housingLevy + p.employer.nita).toBe(run.employerCost);
      // The same figures as the run's own page.
      const detail = (await owner.c.get(`${base}/payroll/runs/${runId}`)).body.totals;
      expect(p).toEqual({
        netPay: detail.netPay, paye: detail.paye, nssf: detail.nssfEmployee, shif: detail.shif, housingLevy: detail.housingLevyEmployee,
        helb: detail.helb, advances: detail.advances, otherDeductions: detail.otherDeductions,
        employer: { nssf: detail.nssfEmployer, housingLevy: detail.housingLevyEmployer, nita: detail.nita },
      });
    });

    it('lets payroll:view read them (the Accountant), and no one else', async () => {
      const res = await accountant.c.get(`${base}/payroll/runs`);
      expect(res.status).toBe(200);
      expect(res.body.runs[0].parts.netPay).toBeGreaterThan(0);
      for (const who of [hrOnly, viewer, staff]) expect((await who.c.get(`${base}/payroll/runs`)).status).toBe(403);
      expect((await other.c.get(`${base}/payroll/runs`)).status).toBe(404);
      expect((await other.c.get(`${theirs}/payroll/runs`)).body.runs).toEqual([]);
    });
  });

  describe('hours by person (Load)', () => {
    let projectId: string;

    beforeAll(async () => {
      projectId = (await owner.c.post(`${base}/projects`, { name: 'Fleet tracking', billingType: 'time_and_materials', status: 'active', rate: 500_000 })).body.id;
      const time = async (who: Client, body: Record<string, unknown>) => {
        const res = await who.post(`${base}/time`, { projectId, ...body });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
      };
      await time(owner.c, { date: '2026-12-14', hours: 3 });
      await time(owner.c, { date: '2026-12-16', hours: 2.5, billable: false });
      await time(owner.c, { date: '2026-12-07', hours: 8 }); // last week
      await time(owner.c, { userId: accountant.id, date: '2026-12-15', hours: 4 });
      await time(owner.c, { userId: accountant.id, date: '2026-12-21', hours: 6 }); // next week
      // Another company's time never shows here.
      const theirProject = (await other.c.post(`${theirs}/projects`, { name: 'Theirs', billingType: 'not_billable', status: 'active' })).body.id;
      expect((await other.c.post(`${theirs}/time`, { projectId: theirProject, date: '2026-12-15', hours: 7 })).status).toBe(201);
    });

    it('adds up each person’s hours, and the billable ones, between two dates', async () => {
      const res = await owner.c.get(`${base}/time/by-person?from=2026-12-14&to=2026-12-20`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual([
        { userId: owner.userId, name: 'Ian Owner', hours: 5.5, billableHours: 3 },
        { userId: accountant.id, name: 'faith', hours: 4, billableHours: 4 },
      ]);
      expect((await owner.c.get(`${base}/time/by-person?from=2026-12-21&to=2026-12-27`)).body).toEqual([
        { userId: accountant.id, name: 'faith', hours: 6, billableHours: 6 },
      ]);
      expect((await owner.c.get(`${base}/time/by-person?from=2027-02-01&to=2027-02-07`)).body).toEqual([]);
      // Viewers may see projects, so they may see this.
      expect((await viewer.c.get(`${base}/time/by-person?from=2026-12-14&to=2026-12-20`)).status).toBe(200);
    });

    it('takes up to 92 days, and refuses anything else', async () => {
      expect((await owner.c.get(`${base}/time/by-person?from=2026-12-01&to=2027-03-02`)).status).toBe(200); // 92 days
      for (const q of ['from=2026-12-01&to=2027-03-03', 'from=2026-12-20&to=2026-12-14', 'from=2026-12-14', 'to=2026-12-20', '', 'from=monday&to=sunday', 'from=2026-12-14&to=2026-12-32']) {
        const res = await owner.c.get(`${base}/time/by-person?${q}`);
        expect(res.status, q).toBe(400);
        expect(res.body.error.code).toBe('INVALID_DATE');
      }
    });

    it('refuses people without projects:view, even with time of their own, and other companies', async () => {
      // An Employee logs their own time, but may not see everyone's.
      for (const who of [staff, hrOnly]) expect((await who.c.get(`${base}/time/by-person?from=2026-12-14&to=2026-12-20`)).status).toBe(403);
      expect((await new Client().get(`${base}/time/by-person?from=2026-12-14&to=2026-12-20`)).status).toBe(401);
      expect((await other.c.get(`${base}/time/by-person?from=2026-12-14&to=2026-12-20`)).status).toBe(404);
      const own = await other.c.get(`${theirs}/time/by-person?from=2026-12-14&to=2026-12-20`);
      expect(own.body).toEqual([{ userId: other.userId, name: 'Ian Owner', hours: 7, billableHours: 0 }]);
    });
  });
});
