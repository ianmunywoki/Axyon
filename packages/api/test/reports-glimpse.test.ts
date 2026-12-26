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
import { registerForVat } from './vat-kit.js';

// The Reports page's live figures: each must equal its report, and appear only for people who can open it.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
// 2 December 2026, 11:00 in Nairobi: November's VAT return is the next one due.
const nowMs = Date.parse('2026-12-02T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.1.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST', url: string, body?: unknown) {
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
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, companyId: signup.body.companyId as string };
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
  return c;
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

describe('report glimpses', () => {
  let owner: Client;
  let accountant: Client;
  let viewer: Client;
  let companyId: string;
  let base: string;

  beforeAll(async () => {
    const o = await onboard('owner@glimpse.co.ke', 'Glimpse Ltd');
    await registerForVat(pg, o.companyId);
    owner = o.c;
    companyId = o.companyId;
    base = `/v1/companies/${companyId}`;
    accountant = await member(companyId, 'accountant@glimpse.co.ke', 'Accountant');
    viewer = await member(companyId, 'viewer@glimpse.co.ke', 'Viewer');

    expect((await owner.post(`${base}/journals`, {
      date: '2026-10-01', memo: 'Opening balances',
      lines: [{ account: '1010', debit: 50_000_000 }, { account: '3000', credit: 10_000_000 }, { account: '3100', credit: 40_000_000 }],
    })).status).toBe(201);
    const kilima = (await owner.post(`${base}/clients`, { name: 'Kilima Logistics', kraPin: 'P051400001A', withholdsIncomeTax: true })).body.id;
    const jua = (await owner.post(`${base}/clients`, { name: 'Jua Solar', kraPin: 'P051400002B' })).body.id;

    // Paid in November less 5% income tax: one certificate to collect.
    const paid = (await owner.post(`${base}/invoices`, { clientId: kilima, issueDate: '2026-10-05', dueDate: '2026-11-04', lines: [line('Support', 10_000_000)] })).body.id;
    expect((await owner.post(`${base}/invoices/${paid}/receipts`, { date: '2026-11-03', channel: 'bank', amount: 11_100_000, reference: 'FT1', requestKey: randomUUID() })).status).toBe(201);
    // Due 19 November and unpaid: overdue on 2 December.
    expect((await owner.post(`${base}/invoices`, { clientId: jua, issueDate: '2026-10-20', dueDate: '2026-11-19', lines: [line('Panels audit', 2_000_000)] })).status).toBe(201);
    // November sales: the VAT due on 20 December. Not yet due.
    expect((await owner.post(`${base}/invoices`, { clientId: jua, issueDate: '2026-11-15', dueDate: '2026-12-15', lines: [line('Website', 5_000_000)] })).status).toBe(201);
    // December so far: one sale and the bank's charges.
    expect((await owner.post(`${base}/invoices`, { clientId: jua, issueDate: '2026-12-01', dueDate: '2026-12-31', lines: [line('Retainer, December', 3_000_000)] })).status).toBe(201);
    expect((await owner.post(`${base}/journals`, { date: '2026-12-01', memo: 'Bank charges', lines: [{ account: '6310', debit: 10_000 }, { account: '1010', credit: 10_000 }] })).status).toBe(201);
    // Touches the bank, so it waits for the owner.
    expect((await accountant.post(`${base}/journals`, { date: '2026-12-01', memo: 'December rent', lines: [{ account: '6100', debit: 8_000_000 }, { account: '1010', credit: 8_000_000 }] })).status).toBe(202);
  });

  it('gives one figure per report, each equal to the report itself', async () => {
    const g = await owner.get(`${base}/reports/glimpse`);
    expect(g.status).toBe(200);
    const pl = (await owner.get(`${base}/reports/profit-and-loss`)).body;
    const cf = (await owner.get(`${base}/reports/cash-flow`)).body;
    const aged = (await owner.get(`${base}/reports/aged-receivables`)).body;
    const vat = (await owner.get(`${base}/reports/vat?from=2026-11-01&to=2026-11-30`)).body;
    const wht = (await owner.get(`${base}/reports/withholding`)).body;
    const bs = (await owner.get(`${base}/reports/balance-sheet`)).body;
    const tb = (await owner.get(`${base}/reports/trial-balance`)).body;
    const requests = (await owner.get(`${base}/journals/requests`)).body;

    expect(g.body.asOf).toBe('2026-12-02');
    expect(g.body.profit).toEqual({ from: pl.from, to: pl.to, amount: pl.totals.profitAfterTax });
    expect(g.body.cash.amount).toBe(cf.closing);
    expect(g.body.overdue.amount).toBe(aged.total - aged.totals.current);
    const nov = vat.months.find((m: { month: string }) => m.month === '2026-11');
    // November has ended, so its figure is final, not "so far".
    expect(g.body.vat).toEqual({ month: '2026-11', dueDate: nov.dueDate, payable: nov.payable, soFar: false });
    expect(g.body.withholding).toEqual({ count: wht.pendingCount, amount: wht.pendingTotal });
    expect(g.body.netAssets.amount).toBe(bs.totals.assets - bs.totals.liabilities);
    expect(g.body.trialBalance).toEqual({ balanced: tb.balanced, difference: tb.totals.closingDebit - tb.totals.closingCredit });
    expect(g.body.journals.waiting).toBe(requests.filter((r: { status: string }) => r.status === 'pending').length);

    // And the figures themselves, worked out by hand.
    expect(g.body).toEqual({
      asOf: '2026-12-02',
      profit: { from: '2026-12-01', to: '2026-12-02', amount: 2_990_000 },
      cash: { amount: 61_090_000 },
      overdue: { amount: 2_320_000, invoices: 1 },
      vat: { month: '2026-11', dueDate: '2026-12-20', payable: 800_000, soFar: false },
      withholding: { count: 1, amount: 500_000 },
      netAssets: { amount: 69_990_000 },
      trialBalance: { balanced: true, difference: 0 },
      journals: { waiting: 1 },
    });
  });

  it('leaves out what a role cannot open', async () => {
    const all = (await owner.get(`${base}/reports/glimpse`)).body;
    // A Viewer the owner has kept off journals (the standard Viewer reads them since 17 Dec 2026)
    // sees reports but not journals.
    await pg.query(`delete from role_permissions where company_id = $1 and module = 'journals' and role_id = (select id from roles where company_id = $1 and name = 'Viewer')`, [companyId]);
    const v = await viewer.get(`${base}/reports/glimpse`);
    expect(v.status).toBe(200);
    expect(v.body).not.toHaveProperty('journals');
    const { journals: _journals, ...reports } = all;
    expect(v.body).toEqual(reports);
    expect((await viewer.get(`${base}/journals/requests`)).status).toBe(403);
    // The accountant sees both.
    expect((await accountant.get(`${base}/reports/glimpse`)).body).toEqual(all);

    // A role with journals and nothing else gets the journals figure alone.
    const { rows } = await pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, 'Journals clerk') returning id`, [companyId]);
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'journals', 'view')`, [companyId, rows[0]!.id]);
    const clerk = await member(companyId, 'clerk@glimpse.co.ke', 'Journals clerk');
    expect((await clerk.get(`${base}/reports/profit-and-loss`)).status).toBe(403);
    expect((await clerk.get(`${base}/reports/glimpse`)).body).toEqual({ asOf: '2026-12-02', journals: { waiting: 1 } });
  });

  it("never shows another company's figures", async () => {
    const before = (await owner.get(`${base}/reports/glimpse`)).body;

    const rival = await onboard('owner@rival-glimpse.co.ke', 'Rival Glimpse Ltd');
    const rivalBase = `/v1/companies/${rival.companyId}`;
    // A new company: nothing yet, and no VAT figure for a company that is not registered and has charged none.
    expect((await rival.c.get(`${rivalBase}/reports/glimpse`)).body).toEqual({
      asOf: '2026-12-02',
      profit: { from: '2026-12-01', to: '2026-12-02', amount: 0 },
      cash: { amount: 0 },
      overdue: { amount: 0, invoices: 0 },
      withholding: { count: 0, amount: 0 },
      netAssets: { amount: 0 },
      trialBalance: { balanced: true, difference: 0 },
      journals: { waiting: 0 },
    });

    await registerForVat(pg, rival.companyId);
    const client = (await rival.c.post(`${rivalBase}/clients`, { name: 'Pwani Traders', kraPin: 'P051400003C' })).body.id;
    expect((await rival.c.post(`${rivalBase}/invoices`, { clientId: client, issueDate: '2026-12-01', dueDate: '2026-12-31', lines: [line('Consulting', 7_000_000)] })).status).toBe(201);
    const theirs = (await rival.c.get(`${rivalBase}/reports/glimpse`)).body;
    expect(theirs.profit.amount).toBe(7_000_000);
    expect(theirs.journals.waiting).toBe(0);
    expect(theirs.withholding.count).toBe(0);

    // Their sale changes nothing here, and neither side can read the other's.
    expect((await owner.get(`${base}/reports/glimpse`)).body).toEqual(before);
    expect((await rival.c.get(`${base}/reports/glimpse`)).status).toBe(404);
    expect((await viewer.get(`${rivalBase}/reports/glimpse`)).status).toBe(404);
  });

  it('needs a signed-in person', async () => {
    expect((await new Client().get(`${base}/reports/glimpse`)).status).toBe(401);
  });
});
