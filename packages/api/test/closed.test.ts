import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registeredRoutes } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { registerStandardJobs } from '../src/jobs.js';
import { GETS_THAT_WRITE, OPEN_WHILE_CLOSED, OUTSIDE_COMPANY } from '../src/services/plans.js';
import { runDueRecurring } from '../src/services/recurring.js';
import { registeredJobs, runJobBody } from '../src/worker.js';
import { asApp, line, makeKit, member, onboard, refusal, SK, stkCallback, type Client, type Kit } from './gate2-kit.js';
import { registerForVat } from './vat-kit.js';

// A closed company (part TB-1): it starts no new business, and loses nothing. Which writes stay open is one
// list, held here against every route there is, so a new route is closed until someone decides otherwise.
let kit: Kit;
let o: { c: Client; companyId: string; userId: string; base: string };
let client: string;
let invoice: { id: string; number: string };
const X = '00000000-0000-4000-8000-000000000000';
const PREFIX = '/v1/companies/:companyId';
const close = (id = o.companyId, why = 'unpaid') => kit.pg.query(`select close_company($1::uuid, $2)`, [id, why]);
const reopen = (id = o.companyId) => kit.pg.query(`select reopen_company($1::uuid)`, [id]);
const VALUES: Record<string, string> = { docType: 'invoice', kind: 'clients', key: 'journal', month: '2026-11', currency: 'USD', step: 'vat', section: 'x' };
const address = (url: string) => url.replace(':companyId', o.companyId).replace(/:([a-zA-Z]+)/g, (_, name: string) => VALUES[name] ?? X);

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  o = await onboard(kit, 'owner@closed.example', 'Closed Ltd');
  await registerForVat(kit.pg, o.companyId);
  client = (await o.c.post(`${o.base}/clients`, { name: 'Twiga Fresh Ltd', kraPin: 'P051889203K' })).body.id;
  invoice = (await o.c.post(`${o.base}/invoices`, { clientId: client, issueDate: '2026-12-01', lines: [line('Work', 1_000_000)] })).body;
});
afterAll(async () => { await kit?.close(); });

describe('every route there is', () => {
  it('is under a company, or on the list of those that aren’t, with its reason', () => {
    const all = registeredRoutes(kit.app).filter((r) => r.method !== 'GET' && r.method !== 'OPTIONS').map((r) => `${r.method} ${r.url}`);
    const outside = all.filter((r) => !r.includes(` ${PREFIX}`));
    expect(outside.sort()).toEqual(Object.keys(OUTSIDE_COMPANY).sort());
    for (const [r, why] of Object.entries(OUTSIDE_COMPANY)) expect(why.length, r).toBeGreaterThan(15);
    expect([...OPEN_WHILE_CLOSED].filter((r) => !all.includes(r)), 'on the open list, and no such route').toEqual([]);
  });

  it('that writes answers "closed" exactly when it isn’t on the open list', async () => {
    await close();
    const wrong: string[] = [];
    for (const { method, url } of registeredRoutes(kit.app).filter((r) => r.method !== 'GET' && r.url.startsWith(PREFIX))) {
      kit.clock.ms += 10_000;
      const r = await o.c.req(method as 'POST', address(url), method === 'DELETE' ? undefined : {});
      const said = r.body?.error?.code === 'SUBSCRIPTION_CLOSED';
      if (said === OPEN_WHILE_CLOSED.has(`${method} ${url}`) || (said && r.status !== 403) || r.status >= 500) wrong.push(`${method} ${url}: ${r.status} ${r.body?.error?.code}`);
    }
    await reopen();
    expect(wrong).toEqual([]);
  }, 120_000);

  it('that reads gives the same answer closed as open; and only the few named write anything', async () => {
    const gets = registeredRoutes(kit.app).filter((r) => r.method === 'GET' && r.url.startsWith(PREFIX));
    // What a GET writes is seen at the one place all SQL passes.
    let now = '';
    const wrote = new Set<string>();
    const db = kit.deps.db as { run: (role: string, ctx: object, fn: (sql: Sql) => Promise<unknown>) => Promise<unknown> };
    const run = db.run.bind(db);
    db.run = (role, ctx, fn) => run(role, ctx, (sql) => fn({ ...sql, query: (text: string, params?: unknown[]) => {
      // Every request notes when the session was last seen, as the sign-in role: that is the person's, not the company's.
      if (role !== 'axyon_auth' && (/^\s*(insert|update|delete)\b/i.test(text) || /^\s*with\b[\s\S]*\b(insert into|delete from)\b/i.test(text))) wrote.add(now);
      return (sql as { query: (t: string, p?: unknown[]) => Promise<unknown> }).query(text, params);
    } } as never));
    const ask = async () => {
      const out: Record<string, string> = {};
      for (const { url } of gets) {
        kit.clock.ms += 3_000;
        now = `GET ${url}`;
        const r = await o.c.get(address(url));
        // Times that move with the clock are no difference.
        out[url] = `${r.status} ${JSON.stringify(r.body ?? null).replace(/\d{4}-\d\d-\d\dT[\d:.]+(Z|\+00:00)/g, 'T').replace(/"closed":(true|false|null|\{[^}]*\})/g, '"closed"')}`;
      }
      return out;
    };
    const open = await ask();
    await close();
    const shut = await ask();
    await reopen();
    db.run = run as never;
    const differ = Object.keys(open).filter((u) => open[u] !== shut[u]);
    expect(differ.map((u) => `${u}\n  ${open[u]!.slice(0, 300)}\n  ${shut[u]!.slice(0, 300)}`)).toEqual([]);
    expect([...wrote].filter((g) => !(g in GETS_THAT_WRITE))).toEqual([]);
    const all = registeredRoutes(kit.app).map((r) => `${r.method} ${r.url}`);
    for (const g of Object.keys(GETS_THAT_WRITE)) expect(all, g).toContain(g);
  }, 120_000);

  it('asks first who someone is: a stranger is told there is no such company, closed or not', async () => {
    await close();
    const other = await onboard(kit, 'owner@elsewhere.example', 'Elsewhere Ltd');
    expect((await other.c.post(`${o.base}/invoices`, {})).status).toBe(404);
    // And closing one closes no other.
    expect((await other.c.post(`${other.base}/clients`, { name: 'Client', kraPin: 'P051889203K' })).status).toBe(201);
    expect((await o.c.get(`${o.base}/access`)).body.closed).toBe(true);
    expect((await other.c.get(`${other.base}/access`)).body.closed).toBe(false);
    await reopen();
  });
});

describe('while closed', () => {
  it('people are paid, from the employee to the returns', async () => {
    await close();
    const hired = await o.c.post(`${o.base}/people/employees`, { name: 'Asha Mwangi', kraPin: 'A000000001A', idNumber: '20000001', startDate: '2024-03-01', contractType: 'permanent', pay: { basicSalary: 5_000_000 } });
    expect(hired.status, JSON.stringify(hired.body)).toBe(201);
    const run = await o.c.post(`${o.base}/payroll/runs`, { period: '2026-12' });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const path = `${o.base}/payroll/runs/${run.body.run.id}`;
    expect((await o.c.post(`${path}/approve`, { version: (await o.c.get(path)).body.run.version })).status).toBe(200);
    const paid = await o.c.post(`${path}/payments`, { kind: 'net_pay', date: '2026-12-10', channel: 'bank' });
    expect(paid.body.error?.code, JSON.stringify(paid.body)).not.toBe('SUBSCRIPTION_CLOSED');
    expect((await o.c.get(`${path}/returns/paye`)).status).toBe(200);
    const claim = await o.c.post(`${o.base}/claims`, {});
    expect(claim.body.error.code).not.toBe('SUBSCRIPTION_CLOSED');
    await reopen();
  });

  it('what was sold is still put right for KRA, and someone’s access is still taken away', async () => {
    const acc = await member(kit, o.companyId, 'acc@closed.example', 'Accountant');
    const inv = (await o.c.post(`${o.base}/invoices`, { clientId: client, issueDate: '2026-12-02', lines: [line('Extra', 100_000)] })).body;
    const link = (await o.c.post(`${o.base}/documents/invoice/${inv.id}/link`)).body;
    await close();
    expect((await o.c.post(`${o.base}/invoices/${inv.id}/credit-notes`, { date: '2026-12-10', reason: 'Billed twice', full: true })).status).toBe(201);
    expect((await o.c.req('DELETE', `${o.base}/documents/invoice/${inv.id}/link`)).status).toBe(200);
    expect((await o.c.req('DELETE', `${o.base}/team/members/${acc.id}`)).status).toBe(200);
    expect((await acc.c.get(`${o.base}/access`)).status).toBe(404);
    void link;
    await reopen();
  });

  it('a client opens what they were sent, pays it, and the money is recorded', async () => {
    expect((await o.c.put(`${o.base}/settings/payments/paystack`, { publicKey: 'pk_test_abcdefghijklmnop', secretKey: SK, enabled: true })).status).toBe(200);
    expect((await o.c.put(`${o.base}/settings/payments/mpesa`, { enabled: true, type: 'paybill', shortcode: '174379', consumerKey: 'consumerKey123', consumerSecret: 'consumerSecret123', passkey: 'passkey-sandbox-123' })).status).toBe(200); // gitleaks:allow (made-up test key)
    const token = (await o.c.post(`${o.base}/documents/invoice/${invoice.id}/link`)).body.token as string;
    const quote = (await o.c.post(`${o.base}/quotes`, { clientId: client, issueDate: '2026-12-10', lines: [line('Next year', 200_000)] })).body;
    const quoteToken = (await o.c.post(`${o.base}/documents/quote/${quote.id}/link`)).body.token as string;
    await close();
    const anon = (method: 'GET' | 'POST', url: string, body?: object) => kit.app.inject({ method, url, ...(body ? { payload: body } : {}) });
    expect((await anon('GET', `/v1/public/documents/${token}`)).statusCode).toBe(200);
    expect((await anon('POST', `/v1/public/documents/${token}/pay/mpesa`, { phone: '0712 345 678' })).json()).toMatchObject({ status: 'pending' });
    const push = kit.fake.stk.at(-1)!;
    expect((await anon('POST', new URL(push.callbackUrl).pathname, stkCallback(push.checkoutId, 0, 11_600, 'SKCLOSED01'))).statusCode).toBe(200);
    await kit.flush();
    expect((await o.c.get(`${o.base}/invoices/${invoice.id}`)).body.status).toBe('paid');
    expect((await anon('POST', `/v1/public/documents/${quoteToken}/response`, { accept: true, name: 'A Client', role: 'Buyer', authorised: true })).statusCode).toBe(200);
    await reopen();
  });

  it('the database starts no new business either, for SQL as the app’s own role', async () => {
    await close();
    const tables = ['invoices', 'quotes', 'recurring_invoices', 'recurring_invoice_drafts', 'bills', 'purchase_orders', 'journal_requests', 'clients', 'suppliers', 'projects', 'crm_leads', 'crm_deals', 'tickets', 'import_batches', 'attachments', 'invitations'];
    for (const t of tables) {
      // Refused for the statement itself, before a row is looked at.
      expect(await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`insert into ${t} (company_id) values ($1)`, [o.companyId]))), t).toMatchObject({ code: 'PSHUT' });
    }
    for (const sql of [`select close_company($1::uuid, 'ended')`, `select reopen_company($1::uuid)`]) expect(await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(sql, [o.companyId]))), sql).toMatchObject({ code: '42501' });
    expect(await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`update subscriptions set closed_at = null, closed_why = null`)))).toMatchObject({ code: '42501' });
    await reopen();
    expect(await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`insert into clients (company_id) values ($1)`, [o.companyId])))).not.toMatchObject({ code: 'PSHUT' });
  });
});

describe('the worker', () => {
  it('has every job say what it does for a closed company', () => {
    registerStandardJobs();
    expect(Object.fromEntries(registeredJobs().map((j) => [j.name, j.whileClosed]))).toMatchObject({
      'recurring.drafts': 'stop', 'assets.depreciation': 'stop', 'desk.ratings': 'stop',
      'payments.sweep': 'run', 'payments.payouts': 'run', 'payments.held': 'run', 'etims.send': 'run', 'mail.out': 'run', 'desk.watch': 'run', 'plan.usage': 'run',
    });
    for (const j of registeredJobs()) expect(['run', 'stop'], j.name).toContain(j.whileClosed);
  });

  it('leaves a closed company’s repeating invoice due, makes the others’, and catches up once it is open', async () => {
    const other = await onboard(kit, 'owner@open.example', 'Open Ltd');
    const theirs = (await other.c.post(`${other.base}/clients`, { name: 'Client', kraPin: 'P051889203K' })).body.id;
    const every = { frequency: 'monthly', dayOfMonth: 12, startDate: '2026-12-12' };
    const today = kit.clock.ms;
    const a = (await o.c.post(`${o.base}/recurring-invoices`, { clientId: client, lines: [line('Retainer', 100_000)], ...every })).body.id;
    const b = (await other.c.post(`${other.base}/recurring-invoices`, { clientId: theirs, lines: [line('Retainer', 100_000)], ...every })).body.id;
    kit.clock.ms = Date.parse('2027-01-15T08:00:00Z');
    const made = async (id: string) => (await kit.pg.query(`select 1 from recurring_invoice_drafts where schedule_id = $1`, [id])).rows.length;
    await close();
    await runDueRecurring(kit.deps);
    expect([await made(a), await made(b)]).toEqual([0, 2]);
    await reopen();
    await runDueRecurring(kit.deps);
    expect(await made(a)).toBe(2);
    kit.clock.ms = today;
  });

  it('runs a job that goes on, and asks nothing about closing for it', async () => {
    await close();
    const seen: string[] = [];
    const spec = (whileClosed: 'run' | 'stop') => ({ name: 'test.closed', everySeconds: 60, whileClosed, due: async () => [{ companyId: o.companyId }], handle: async (_: unknown, id: string) => { seen.push(`${whileClosed} ${id}`); } });
    await runJobBody(kit.deps, spec('run'));
    expect((await runJobBody(kit.deps, spec('stop'))).companies).toBe(0);
    expect(seen).toEqual([`run ${o.companyId}`]);
    await reopen();
  });
});

describe('closing itself', () => {
  it('is written once in the audit log, each way, and twice changes nothing', async () => {
    const log = async () => (await kit.pg.query(`select action from audit_log where company_id = $1 and action like 'subscription.%'`, [o.companyId])).rows.length;
    const before = await log();
    for (let i = 0; i < 2; i++) await close();
    for (let i = 0; i < 2; i++) await reopen();
    expect(await log()).toBe(before + 2);
  });

  it('never reaches a company that is never charged; a trial that is over or a late payment closes nothing', async () => {
    const p = await onboard(kit, 'owner@free.example', 'Free Ltd');
    const sub = `(select subscription_id from companies where id = '${p.companyId}')`;
    await kit.pg.query(`update subscriptions set trial_ends_at = '2020-01-01' where id = ${sub}`);
    expect((await p.c.get(`${p.base}/access`)).body.closed).toBe(false);
    await kit.pg.query(`update subscriptions set status = 'past_due' where id = ${sub}`);
    expect((await p.c.post(`${p.base}/clients`, { name: 'Client', kraPin: 'P051889203K' })).status).toBe(201);
    await kit.pg.query(`update subscriptions set no_charge = true, trial_ends_at = null, status = 'active' where id = ${sub}`);
    expect(await refusal(() => close(p.companyId))).toMatchObject({ code: '23514' });
  });
});
