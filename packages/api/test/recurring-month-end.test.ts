import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase, type Database } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { firstDate, nextDate, runDueRecurring } from '../src/services/recurring.js';
import { registerForVat } from './vat-kit.js';

// Recurring invoices and the month-end close (migration 0019).

const FAST = { N: 2 ** 10, r: 8, p: 1 };
// Monday 21 December 2026, 11:00 in Nairobi.
const nowMs = Date.parse('2026-12-21T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let db: Database;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.9.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method,
      url,
      remoteAddress: this.ip,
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
  await registerForVat(pg, signup.body.companyId);
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, companyId: signup.body.companyId as string };
}

/** A member with a role; `grants` makes a role of that name first (module:action pairs). */
async function member(companyId: string, email: string, role: string, grants?: string[]) {
  if (grants) {
    const { rows } = await pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, $2) returning id`, [companyId, role]);
    for (const g of grants) {
      const [module, action] = g.split(':');
      await pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [companyId, rows[0]!.id, module, action]);
    }
  }
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return c;
}

/** The scheduler, run as it would be on a later day (the API's own clock stays put). */
const runOn = (date: string) => runDueRecurring(defaultDeps(db, new SecretBox(randomBytes(32)), { now: () => new Date(`${date}T06:00:00Z`) }));

const drafts = async (scheduleId: string) =>
  (await pg.query<{ run_date: string; status: string }>(`select run_date::text as run_date, status from recurring_invoice_drafts where schedule_id = $1 order by run_date`, [scheduleId])).rows;

const line = { description: 'Managed IT support, monthly', rate: 4_500_000, vat: 'standard', account: '4000', division: 'Managed Services' };

let A: { c: Client; companyId: string };
let B: { c: Client; companyId: string };
let baseA: string;
let baseB: string;
let clientA: string;
let clientB: string;

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  db = pgliteDatabase(pg);
  app = buildApp(defaultDeps(db, new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST }));
  await app.ready();
  A = await onboard('owner@kilima.example', 'Kilima Tech');
  B = await onboard('owner@pwani.example', 'Pwani Works');
  baseA = `/v1/companies/${A.companyId}`;
  baseB = `/v1/companies/${B.companyId}`;
  clientA = (await A.c.post(`${baseA}/clients`, { name: 'Twiga Fresh Ltd', kraPin: 'P051889203K', paymentTermsDays: 14 })).body.id;
  clientB = (await B.c.post(`${baseB}/clients`, { name: 'Tausi Hotels', kraPin: 'P051889204K' })).body.id;
});

afterAll(async () => {
  await app?.close();
  await pg?.close();
});

describe('recurring invoices: dates', () => {
  it('keeps to the last day of short months, February 28 and 29 included', () => {
    const d31 = { day: 31, lastDay: false };
    expect(firstDate('2027-01-01', d31, 'monthly')).toBe('2027-01-31');
    expect(nextDate('2027-01-31', d31, 'monthly')).toBe('2027-02-28');
    expect(nextDate('2027-02-28', d31, 'monthly')).toBe('2027-03-31');
    expect(nextDate('2028-01-31', d31, 'monthly')).toBe('2028-02-29');
    const last = { day: null, lastDay: true };
    expect(firstDate('2028-02-10', last, 'monthly')).toBe('2028-02-29');
    expect(nextDate('2028-02-29', last, 'yearly')).toBe('2029-02-28');
    expect(nextDate('2027-11-30', last, 'quarterly')).toBe('2028-02-29');
    // A day already passed in the start month: the first date is one step on.
    expect(firstDate('2027-01-20', { day: 5, lastDay: false }, 'quarterly')).toBe('2027-04-05');
    expect(firstDate('2027-01-20', { day: 29, lastDay: false }, 'monthly')).toBe('2027-01-29');
    expect(nextDate('2027-01-29', { day: 29, lastDay: false }, 'monthly')).toBe('2027-02-28');
  });
});

describe('recurring invoices', () => {
  let monthly: string;

  it('makes a schedule from scratch, with nothing made before its first date', async () => {
    const res = await A.c.post(`${baseA}/recurring-invoices`, { clientId: clientA, lines: [line], frequency: 'monthly', dayOfMonth: 31, startDate: '2026-12-21' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ client: 'Twiga Fresh Ltd', frequency: 'monthly', dayOfMonth: 31, nextDate: '2026-12-31', status: 'active', made: 0, termsDays: 14, net: 4_500_000, vat: 720_000, gross: 5_220_000 });
    monthly = res.body.id;
    expect(await drafts(monthly)).toEqual([]);
    const audit = await pg.query(`select 1 from audit_log where action = 'recurring.created' and target_id = $1`, [monthly]);
    expect(audit.rows).toHaveLength(1);
  });

  it('catches up on every missed date, February 28 included, and makes drafts only', async () => {
    const invoicesBefore = (await pg.query<{ n: number }>(`select count(*)::int as n from invoices where company_id = $1`, [A.companyId])).rows[0]!.n;
    const r = await runOn('2027-03-05');
    expect(r.drafts).toBe(3);
    expect(await drafts(monthly)).toEqual([
      { run_date: '2026-12-31', status: 'ready' },
      { run_date: '2027-01-31', status: 'ready' },
      { run_date: '2027-02-28', status: 'ready' },
    ]);
    const s = (await A.c.get(`${baseA}/recurring-invoices/${monthly}`)).body;
    expect(s).toMatchObject({ nextDate: '2027-03-31', made: 3, ready: 3 });
    expect(s.history.map((h: { date: string }) => h.date)).toEqual(['2027-02-28', '2027-01-31', '2026-12-31']);
    // Never an invoice: issuing stays a person's action.
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from invoices where company_id = $1`, [A.companyId])).rows[0]!.n).toBe(invoicesBefore);
  });

  it('is idempotent: a second run, two runs at once, or a run from a stale view never make a second draft', async () => {
    expect((await runOn('2027-03-05')).drafts).toBe(0);
    const [x, y] = await Promise.all([runOn('2027-04-02'), runOn('2027-04-02')]);
    expect(x.drafts + y.drafts).toBe(1);
    expect((await drafts(monthly)).map((d) => d.run_date)).toEqual(['2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31']);
    // Another instance that read the schedule before this one moved it on: the unique key holds.
    await pg.query(`update recurring_invoices set next_date = '2026-12-31', made_count = 0 where id = $1`, [monthly]);
    expect((await runOn('2027-04-02')).drafts).toBe(0);
    expect(await drafts(monthly)).toHaveLength(4);
    expect((await A.c.get(`${baseA}/recurring-invoices/${monthly}`)).body).toMatchObject({ nextDate: '2027-04-30', made: 4 });
    // And straight at the database.
    await expect(pg.query(
      `insert into recurring_invoice_drafts (company_id, schedule_id, run_date, client_id, lines, terms_days) values ($1, $2, '2027-01-31', $3, '[]', 14)`,
      [A.companyId, monthly, clientA],
    )).rejects.toThrow(/duplicate key|unique/);
  });

  it('shows ready drafts on Home, and a person issues one as an ordinary invoice', async () => {
    const home = (await A.c.get(`${baseA}/home`)).body;
    expect(home.attention.find((a: { kind: string }) => a.kind === 'recurring_drafts')).toMatchObject({ count: 4, amount: 4 * 5_220_000 });
    const list = (await A.c.get(`${baseA}/recurring-drafts`)).body;
    expect(list).toHaveLength(4);
    const first = list[0];
    expect(first).toMatchObject({ date: '2026-12-31', client: 'Twiga Fresh Ltd', gross: 5_220_000, clientId: clientA });
    const issued = await A.c.post(`${baseA}/recurring-drafts/${first.id}/issue`, { clientId: first.clientId, issueDate: first.date, termsDays: first.termsDays, lines: [line] });
    expect(issued.status).toBe(201);
    expect(issued.body).toMatchObject({ client: 'Twiga Fresh Ltd', issueDate: '2026-12-31', gross: 5_220_000, status: 'issued' });
    expect((await A.c.post(`${baseA}/recurring-drafts/${first.id}/issue`, { clientId: first.clientId, issueDate: first.date, lines: [line] })).status).toBe(409);
    const s = (await A.c.get(`${baseA}/recurring-invoices/${monthly}`)).body;
    expect(s.history.find((h: { date: string }) => h.date === '2026-12-31')).toMatchObject({ status: 'issued', invoiceNumber: issued.body.number });
    // Skip one: the schedule carries on.
    expect((await A.c.post(`${baseA}/recurring-drafts/${list[1].id}/skip`)).body.status).toBe('skipped');
    expect((await A.c.get(`${baseA}/recurring-drafts`)).body).toHaveLength(2);
    expect((await A.c.get(`${baseA}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'recurring_drafts')).toMatchObject({ count: 2 });
  });

  it('makes a schedule from an existing invoice, and today’s draft straight away', async () => {
    const inv = (await A.c.post(`${baseA}/invoices`, { clientId: clientA, issueDate: '2026-12-01', lines: [line] })).body;
    const res = await A.c.post(`${baseA}/recurring-invoices`, { clientId: clientA, lines: [line], fromInvoiceId: inv.id, frequency: 'monthly', dayOfMonth: 21, startDate: '2026-12-21', times: 2 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ fromInvoiceId: inv.id, made: 1, nextDate: '2027-01-21', times: 2 });
    expect((await A.c.post(`${baseA}/recurring-invoices`, { clientId: clientA, lines: [line], fromInvoiceId: '00000000-0000-4000-8000-000000000000', frequency: 'monthly', dayOfMonth: 1, startDate: '2027-01-01' })).status).toBe(404);
  });

  it('ends after the number of times, or on its end date', async () => {
    const times = (await pg.query<{ id: string }>(`select id from recurring_invoices where max_count = 2`)).rows[0]!.id;
    await runOn('2027-03-25');
    expect((await drafts(times)).map((d) => d.run_date)).toEqual(['2026-12-21', '2027-01-21']);
    expect((await A.c.get(`${baseA}/recurring-invoices/${times}`)).body).toMatchObject({ status: 'ended', nextDate: null, made: 2 });

    const until = (await A.c.post(`${baseA}/recurring-invoices`, { clientId: clientA, lines: [line], frequency: 'monthly', dayOfMonth: 15, startDate: '2026-12-21', endDate: '2027-02-10' })).body;
    expect(until.nextDate).toBe('2027-01-15');
    await runOn('2027-06-01');
    expect((await drafts(until.id)).map((d) => d.run_date)).toEqual(['2027-01-15']);
    expect((await A.c.get(`${baseA}/recurring-invoices/${until.id}`)).body).toMatchObject({ status: 'ended', nextDate: null });
  });

  it('a last-day schedule makes its draft on 29 February in a leap year', async () => {
    const leap = (await A.c.post(`${baseA}/recurring-invoices`, { clientId: clientA, lines: [line], frequency: 'yearly', lastDay: true, startDate: '2028-02-01' })).body;
    expect(leap).toMatchObject({ lastDay: true, dayOfMonth: null, nextDate: '2028-02-29' });
    await runOn('2028-02-28');
    expect(await drafts(leap.id)).toEqual([]);
    await runOn('2028-02-29');
    expect((await drafts(leap.id)).map((d) => d.run_date)).toEqual(['2028-02-29']);
    expect((await A.c.get(`${baseA}/recurring-invoices/${leap.id}`)).body.nextDate).toBe('2029-02-28');
  });

  it('pauses, resumes and ends; a paused or ended schedule makes nothing', async () => {
    const s = (await A.c.post(`${baseA}/recurring-invoices`, { clientId: clientA, lines: [line], frequency: 'quarterly', dayOfMonth: 28, startDate: '2026-12-21' })).body;
    expect(s.nextDate).toBe('2026-12-28');
    expect((await A.c.post(`${baseA}/recurring-invoices/${s.id}/pause`)).body.status).toBe('paused');
    expect((await A.c.post(`${baseA}/recurring-invoices/${s.id}/pause`)).status).toBe(409);
    await runOn('2027-01-05');
    expect(await drafts(s.id)).toEqual([]);
    const resumed = (await A.c.post(`${baseA}/recurring-invoices/${s.id}/resume`)).body;
    expect(resumed).toMatchObject({ status: 'active', nextDate: '2026-12-28' });
    expect((await A.c.post(`${baseA}/recurring-invoices/${s.id}/end`)).body).toMatchObject({ status: 'ended', nextDate: null });
    await runOn('2027-12-31');
    expect(await drafts(s.id)).toEqual([]);
    expect((await A.c.post(`${baseA}/recurring-invoices/${s.id}/resume`)).status).toBe(409);
    const actions = (await pg.query<{ action: string }>(`select action from audit_log where target_id = $1 order by id`, [s.id])).rows.map((r) => r.action);
    expect(actions).toEqual(['recurring.created', 'recurring.paused', 'recurring.resumed', 'recurring.ended']);
  });

  it('refuses bad input', async () => {
    const ok = { clientId: clientA, lines: [line], frequency: 'monthly', dayOfMonth: 1, startDate: '2027-01-01' };
    const code = async (patch: Record<string, unknown>) => (await A.c.post(`${baseA}/recurring-invoices`, { ...ok, ...patch })).body.error?.code;
    expect(await code({ frequency: 'weekly' })).toBe('INVALID_FREQUENCY');
    expect(await code({ dayOfMonth: 32 })).toBe('INVALID_DAY');
    expect(await code({ dayOfMonth: '5' })).toBe('INVALID_DAY');
    expect(await code({ lastDay: true })).toBe('INVALID_DAY');
    expect(await code({ startDate: '2026-02-30' })).toBe('INVALID_DATE');
    expect(await code({ startDate: '2026-10-01' })).toBe('INVALID_DATE');
    expect(await code({ endDate: '2027-06-01', times: 3 })).toBe('INVALID_END');
    expect(await code({ endDate: '2026-12-25' })).toBe('INVALID_END');
    expect(await code({ times: 0 })).toBe('INVALID_TIMES');
    expect(await code({ lines: [] })).toBe('INVALID_LINES');
    expect(await code({ lines: [{ ...line, account: '1010' }] })).toBe('INVALID_ACCOUNT');
    expect(await code({ clientId: clientB })).toBe('CLIENT_REQUIRED');
    expect(await code({ termsDays: 400 })).toBe('INVALID_TERMS');
  });

  it('needs invoices:create to make and issue, and invoices:edit to pause, end or skip', async () => {
    const viewer = await member(A.companyId, 'viewer@kilima.example', 'Viewer');
    const s = (await A.c.get(`${baseA}/recurring-invoices`)).body.find((x: { status: string }) => x.status === 'active');
    expect((await viewer.get(`${baseA}/recurring-invoices`)).status).toBe(200);
    expect((await viewer.post(`${baseA}/recurring-invoices`, { clientId: clientA, lines: [line], frequency: 'monthly', dayOfMonth: 1, startDate: '2027-01-01' })).status).toBe(403);
    expect((await viewer.post(`${baseA}/recurring-invoices/${s.id}/pause`)).status).toBe(403);
    expect((await viewer.post(`${baseA}/recurring-invoices/${s.id}/end`)).status).toBe(403);
    const draft = (await A.c.get(`${baseA}/recurring-drafts`)).body[0];
    expect((await viewer.post(`${baseA}/recurring-drafts/${draft.id}/issue`, { clientId: clientA, issueDate: draft.date, lines: [line] })).status).toBe(403);
    expect((await viewer.post(`${baseA}/recurring-drafts/${draft.id}/skip`)).status).toBe(403);
    expect((await viewer.get(`${baseA}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'recurring_drafts')).toBeUndefined();
    const nobody = await member(A.companyId, 'nobody@kilima.example', 'Nothing', ['clients:view']);
    expect((await nobody.get(`${baseA}/recurring-invoices`)).status).toBe(403);
    expect((await nobody.get(`${baseA}/recurring-drafts`)).status).toBe(403);
  });

  it('never shows or changes another company’s schedules or drafts', async () => {
    const draft = (await A.c.get(`${baseA}/recurring-drafts`)).body[0];
    expect((await B.c.get(`${baseB}/recurring-invoices`)).body).toEqual([]);
    expect((await B.c.get(`${baseB}/recurring-drafts`)).body).toEqual([]);
    expect((await B.c.get(`${baseB}/recurring-invoices/${monthly}`)).status).toBe(404);
    expect((await B.c.post(`${baseB}/recurring-invoices/${monthly}/pause`)).status).toBe(404);
    expect((await B.c.get(`${baseB}/recurring-drafts/${draft.id}`)).status).toBe(404);
    expect((await B.c.post(`${baseB}/recurring-drafts/${draft.id}/skip`)).status).toBe(404);
    expect((await B.c.post(`${baseB}/recurring-drafts/${draft.id}/issue`, { clientId: clientB, issueDate: '2026-12-21', lines: [line] })).status).toBe(404);
    // Through A's address, B is not a member.
    expect((await B.c.get(`${baseA}/recurring-invoices`)).status).toBe(404);
    // B's own schedule is made in B only, by B's run.
    const b = (await B.c.post(`${baseB}/recurring-invoices`, { clientId: clientB, lines: [line], frequency: 'monthly', dayOfMonth: 21, startDate: '2026-12-21' })).body;
    expect(b.made).toBe(1);
    expect((await pg.query<{ company_id: string }>(`select company_id from recurring_invoice_drafts where schedule_id = $1`, [b.id])).rows[0]!.company_id).toBe(B.companyId);
    // As the app role, with no company set, nothing at all is visible. The scan belongs to the
    // background worker's role since 0027: it returns company ids only, and the app may not ask.
    const seen = await db.run('axyon_app', {}, async (sql) => ({
      schedules: (await sql.query(`select * from recurring_invoices`)).rows.length,
      drafts: (await sql.query(`select * from recurring_invoice_drafts`)).rows.length,
    }));
    expect(seen.schedules).toBe(0);
    expect(seen.drafts).toBe(0);
    const due = await db.run('axyon_worker', {}, async (sql) => (await sql.query<{ company_id: string }>(`select * from recurring_due_companies('2030-01-01')`)).rows);
    expect(Object.keys(due[0] ?? { company_id: '' })).toEqual(['company_id']);
    await expect(db.run('axyon_app', {}, (sql) => sql.query(`select * from recurring_due_companies('2030-01-01')`))).rejects.toMatchObject({ code: '42501' });
    await expect(db.run('axyon_worker', {}, (sql) => sql.query(`select * from recurring_invoices`))).rejects.toMatchObject({ code: '42501' });
    expect((await db.run('axyon_app', { companyId: B.companyId }, async (sql) => (await sql.query(`select * from recurring_invoices`)).rows.length))).toBe(1);
  });
});

describe('month-end close', () => {
  const month = '2026-11';
  let mA: string;
  let accountant: Client;
  let viewer: Client;

  beforeAll(async () => {
    mA = `${baseA}/month-end/${month}`;
    accountant = await member(A.companyId, 'books@kilima.example', 'Accountant');
    viewer = await member(A.companyId, 'look@kilima.example', 'Looker', ['reports:view']);
    await A.c.post(`${baseA}/invoices`, { clientId: clientA, issueDate: '2026-11-10', lines: [line] });
  });

  it('shows each step with what the books say', async () => {
    const res = await viewer.get(mA);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ month, from: '2026-11-01', to: '2026-11-30', closed: false, canTick: false, canClose: false, canReopen: false });
    expect(res.body.steps.map((s: { key: string }) => s.key)).toEqual(['unpaid_invoices', 'bills_entered', 'bank_mpesa', 'petty_cash', 'payroll', 'journals', 'vat', 'withholding']);
    const by = Object.fromEntries(res.body.steps.map((s: { key: string }) => [s.key, s]));
    expect(by.unpaid_invoices).toMatchObject({ state: 'open', live: { count: 1, amount: 5_220_000 } });
    // Nothing waiting for approval: the books tick this one themselves.
    expect(by.journals).toMatchObject({ state: 'done', auto: true, live: { waiting: 0 } });
    expect(by.bank_mpesa.live.accounts.length).toBeGreaterThan(0);
    expect((await viewer.get(`${baseA}/month-end/2026-13`)).status).toBe(400);
  });

  it('records who ticked a step and when; a skip needs a reason; balances need the figures', async () => {
    const res = await accountant.put(`${mA}/steps/unpaid_invoices`, { state: 'done' });
    expect(res.status).toBe(200);
    const step = res.body.steps.find((s: { key: string }) => s.key === 'unpaid_invoices');
    expect(step).toMatchObject({ state: 'done', by: 'books' });
    expect(step.at).toBeTruthy();
    const audit = await pg.query<{ actor_id: string; detail: { step: string } }>(`select actor_id, detail from audit_log where action = 'month_end.ticked' and company_id = $1`, [A.companyId]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.detail.step).toBe('unpaid_invoices');

    expect((await accountant.put(`${mA}/steps/bank_mpesa`, { state: 'done' })).body.error.code).toBe('FIGURES_REQUIRED');
    expect((await accountant.put(`${mA}/steps/bank_mpesa`, { state: 'done', figures: { bank: '100' } })).body.error.code).toBe('INVALID_AMOUNT');
    const bank = await accountant.put(`${mA}/steps/bank_mpesa`, { state: 'done', figures: { bank: 12_345_600, mpesa: 98_700 } });
    expect(bank.body.steps.find((s: { key: string }) => s.key === 'bank_mpesa').figures).toEqual({ bank: 12_345_600, mpesa: 98_700 });
    expect((await accountant.put(`${mA}/steps/petty_cash`, { state: 'skipped' })).body.error.code).toBe('REASON_REQUIRED');
    expect((await accountant.put(`${mA}/steps/no_such_step`, { state: 'done' })).body.error.code).toBe('INVALID_STEP');
    expect((await accountant.put(`${baseA}/month-end/2027-02/steps/vat`, { state: 'done' })).body.error.code).toBe('INVALID_MONTH');
    // Taken back, and recorded.
    const cleared = await accountant.del(`${mA}/steps/unpaid_invoices`);
    expect(cleared.body.steps.find((s: { key: string }) => s.key === 'unpaid_invoices').state).toBe('open');
    expect((await pg.query(`select 1 from audit_log where action = 'month_end.cleared'`)).rows).toHaveLength(1);
  });

  it('a journal waiting for approval keeps its step open; it can only be skipped with a reason', async () => {
    const rent = await accountant.post(`${baseA}/journals`, { date: '2026-11-20', memo: 'November rent', lines: [{ account: '6100', debit: 100_000 }, { account: '1010', credit: 100_000 }] });
    expect(rent.status).toBe(202);
    const j = (await A.c.get(mA)).body.steps.find((s: { key: string }) => s.key === 'journals');
    expect(j).toMatchObject({ state: 'open', live: { waiting: 1 } });
    expect((await accountant.put(`${mA}/steps/journals`, { state: 'done' })).body.error.code).toBe('LIVE_STEP');
    await A.c.post(`${baseA}/journals/requests/${rent.body.requestId}/decision`, { approve: false, note: 'Wrong month' });
    expect((await A.c.get(mA)).body.steps.find((s: { key: string }) => s.key === 'journals').state).toBe('done');
  });

  it('refuses to close while a step is open, and without the lock permission', async () => {
    const res = await A.c.post(`${mA}/close`);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('STEPS_OPEN');
    expect((await pg.query(`select 1 from period_locks where company_id = $1`, [A.companyId])).rows).toHaveLength(0);
    // Ticks need reports:edit; closing needs reports:approve, which locks the books today.
    expect((await viewer.put(`${mA}/steps/vat`, { state: 'done' })).status).toBe(403);
    for (const step of ['unpaid_invoices', 'bills_entered', 'payroll', 'vat', 'withholding']) {
      expect((await accountant.put(`${mA}/steps/${step}`, { state: 'done' })).status).toBe(200);
    }
    expect((await accountant.put(`${mA}/steps/petty_cash`, { state: 'skipped', note: 'Petty cash not in Axyon yet' })).status).toBe(200);
    expect((await accountant.post(`${mA}/close`)).status).toBe(403);
    expect((await viewer.post(`${mA}/close`)).status).toBe(403);
  });

  it('closes the month with the period lock; posting into it is then refused', async () => {
    const res = await A.c.post(`${mA}/close`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ closed: true, lockedThrough: '2026-11-30', canTick: false, canReopen: true });
    expect((await pg.query<{ t: string }>(`select locked_through::text as t from period_locks where company_id = $1`, [A.companyId])).rows[0]!.t).toBe('2026-11-30');
    const closed = await pg.query<{ detail: { skipped: { step: string; reason: string }[] } }>(`select detail from audit_log where action = 'month_end.closed'`);
    expect(closed.rows[0]!.detail.skipped).toEqual([{ step: 'petty_cash', reason: 'Petty cash not in Axyon yet' }]);
    const posting = await A.c.post(`${baseA}/invoices`, { clientId: clientA, issueDate: '2026-11-25', lines: [line] });
    expect(posting.status).toBe(422);
    expect(posting.body.error.code).toBe('PERIOD_LOCKED');
    expect((await accountant.put(`${mA}/steps/vat`, { state: 'done' })).status).toBe(409);
    expect((await A.c.post(`${mA}/close`)).status).toBe(409);
    // Another company's books are untouched.
    expect((await B.c.get(`${baseB}/month-end/${month}`)).body).toMatchObject({ closed: false });
    expect((await B.c.get(`${baseB}/month-end/${month}`)).body.steps.filter((s: { state: string }) => s.state === 'open')).toHaveLength(7);
  });

  it('reopens only with the permission, as the owner, with a reason, and audits it', async () => {
    expect((await accountant.post(`${mA}/reopen`, { reason: 'Late bill from KPLC' })).status).toBe(403);
    expect((await A.c.post(`${mA}/reopen`, {})).body.error.code).toBe('REASON_REQUIRED');
    const res = await A.c.post(`${mA}/reopen`, { reason: 'Late bill from KPLC' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ closed: false, lockedThrough: '2026-10-31' });
    const rows = (await pg.query<{ action: string; detail: { reason: string } }>(`select action, detail from audit_log where action in ('books.reopened', 'month_end.reopened') and company_id = $1 order by id`, [A.companyId])).rows;
    expect(rows.map((r) => r.action)).toEqual(['books.reopened', 'month_end.reopened']);
    expect(rows[1]!.detail.reason).toBe('Late bill from KPLC');
    expect((await A.c.post(`${mA}/reopen`, { reason: 'Again' })).body.error.code).toBe('NOT_CLOSED');
    // Open again: posting works.
    expect((await A.c.post(`${baseA}/invoices`, { clientId: clientA, issueDate: '2026-11-25', lines: [line] })).status).toBe(201);
  });

  it('needs reports:view to see the checklist, and never shows another company’s', async () => {
    const nobody = await member(A.companyId, 'sales@kilima.example', 'Sales only', ['invoices:view']);
    expect((await nobody.get(mA)).status).toBe(403);
    expect((await B.c.get(mA)).status).toBe(404);
    expect((await B.c.put(`${mA}/steps/vat`, { state: 'done' })).status).toBe(404);
    expect((await B.c.post(`${mA}/close`)).status).toBe(404);
  });
});

describe('month-end and reversed payments', () => {
  it('a reversed payment leaves the invoice unpaid on the checklist, as in money owed by age, and no certificate is asked for', async () => {
    const C = await onboard('owner@kurudi.example', 'Kurudi Ltd');
    const base = `/v1/companies/${C.companyId}`;
    const client = (await C.c.post(`${base}/clients`, { name: 'Mfano Logistics', kraPin: 'P051400011A', withholdsIncomeTax: true })).body.id;
    // KES 116,000 dated 10 Nov; the client pays it on 20 Nov less 5% income tax withheld, then the payment is reversed.
    const inv = (await C.c.post(`${base}/invoices`, { clientId: client, issueDate: '2026-11-10', lines: [{ ...line, rate: 10_000_000 }] })).body;
    expect(inv.gross).toBe(11_600_000);
    const paid = await C.c.post(`${base}/invoices/${inv.id}/receipts`, { date: '2026-11-20', channel: 'bank', amount: 11_100_000, reference: 'FT-NOV-1', requestKey: randomUUID() });
    expect(paid.body).toMatchObject({ match: 'full_less_wht', withheldIncomeTax: 500_000 });
    const before = Object.fromEntries((await C.c.get(`${base}/month-end/2026-11`)).body.steps.map((s: { key: string }) => [s.key, s]));
    expect(before.unpaid_invoices.live).toMatchObject({ count: 0, amount: 0 });
    expect(before.withholding.live).toEqual({ missing: 1, amount: 500_000 });
    expect((await C.c.post(`${base}/receipts/${paid.body.receiptId}/reversal`, { reason: 'Amount typed wrongly' })).status).toBe(201);

    const after = Object.fromEntries((await C.c.get(`${base}/month-end/2026-11`)).body.steps.map((s: { key: string }) => [s.key, s]));
    const aged = (await C.c.get(`${base}/reports/aged-receivables?asOf=2026-11-30`)).body;
    expect(aged.total).toBe(11_600_000);
    expect(after.unpaid_invoices.live).toMatchObject({ count: 1, amount: aged.total });
    // The reversed payment's withholding is not a certificate still to collect.
    expect(after.withholding.live).toEqual({ missing: 0, amount: 0 });
  });

  it('the owner reopens the books back to a date; with no date the answer says so plainly', async () => {
    const D = await onboard('owner@fungua.example', 'Fungua Ltd');
    const base = `/v1/companies/${D.companyId}`;
    expect((await D.c.post(`${base}/books/lock`, { through: '2026-11-30' })).status).toBe(200);
    expect((await D.c.get(`${base}/month-end/2026-11`)).body.closed).toBe(true);
    // Was "Your role does not allow this" from the database; now a plain answer, and nothing changes.
    const all = await D.c.post(`${base}/books/unlock`, { reason: 'Auditor asked for a correction' });
    expect(all.status).toBe(400);
    expect(all.body.error.code).toBe('DATE_REQUIRED');
    expect(all.body.error.message).toMatch(/choose a date before your first entry/);
    expect((await D.c.get(`${base}/month-end/2026-11`)).body.closed).toBe(true);
    // Reopening everything: back to a date before the first entry.
    expect((await D.c.post(`${base}/books/unlock`, { through: '2025-12-31', reason: 'Auditor asked for a correction' })).body).toEqual({ lockedThrough: '2025-12-31' });
    expect((await D.c.get(`${base}/month-end/2026-11`)).body.closed).toBe(false);
  });
});
