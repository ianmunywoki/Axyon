import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, GLIMPSE_PER_MINUTE, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { INVOICE_LIST_LIMIT, OPEN_INVOICE_LIMIT } from '../src/services/invoicing.js';
import { totp } from '../src/security/totp.js';
import { registerForVat } from './vat-kit.js';

// Fixes from the review of Version 5 (34d7183): totals that never come from a cut list (M1),
// the VAT glimpse saying "so far" (L6), and a limit on the glimpse (L3).

const FAST = { N: 2 ** 10, r: 8, p: 1 };
// Monday 21 December 2026, 11:00 in Nairobi: after the 20th, so December's VAT is the next return.
const nowMs = Date.parse('2026-12-21T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.2.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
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

describe('what clients owe, over every invoice', () => {
  let owner: Client;
  let base: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const o = await onboard('owner@summary.co.ke', 'Summary Ltd');
    owner = o.c;
    base = `/v1/companies/${o.companyId}`;
    const client = (await owner.post(`${base}/clients`, { name: 'Kilima Logistics', kraPin: 'P051400001A' })).body.id;
    const make = async (key: string, issueDate: string, dueDate: string, rate: number) => {
      const r = await owner.post(`${base}/invoices`, { clientId: client, issueDate, dueDate, lines: [line(key, rate)] });
      expect(r.status).toBe(201);
      ids[key] = r.body.id;
    };
    // Oldest first. The oldest two are unpaid and late; one in between is paid.
    await make('oldest', '2026-08-01', '2026-08-31', 1_000_000); // 1,160,000 with VAT
    await make('old', '2026-09-01', '2026-09-30', 2_000_000); // 2,320,000
    await make('paid', '2026-10-01', '2026-10-31', 3_000_000); // 3,480,000, paid below
    await make('part', '2026-11-01', '2026-11-30', 4_000_000); // 4,640,000, half paid below
    await make('current', '2026-12-01', '2026-12-31', 5_000_000); // 5,800,000, not yet due
    expect((await owner.post(`${base}/invoices/${ids.paid}/receipts`, { date: '2026-11-02', channel: 'bank', amount: 3_480_000, reference: 'FT1', requestKey: randomUUID() })).status).toBe(201);
    expect((await owner.post(`${base}/invoices/${ids.part}/receipts`, { date: '2026-12-02', channel: 'bank', amount: 2_320_000, reference: 'FT2', requestKey: randomUUID() })).status).toBe(201);
  });

  it('totals every invoice on the server, so a cut list never sets the headline', async () => {
    // The newest three: the two oldest unpaid invoices are not in it.
    const newest = (await owner.get(`${base}/invoices?limit=3`)).body as { id: string }[];
    expect(newest.map((i) => i.id)).toEqual([ids.current, ids.part, ids.paid]);

    const s = await owner.get(`${base}/invoices/summary`);
    expect(s.status).toBe(200);
    expect(s.body).toEqual({
      invoices: 5,
      unpaid: 4,
      owed: 1_160_000 + 2_320_000 + 2_320_000 + 5_800_000,
      overdueCount: 3,
      overdue: 1_160_000 + 2_320_000 + 2_320_000,
    });
    // The same money as Reports › Money owed by age, which reads every invoice too.
    const aged = (await owner.get(`${base}/reports/aged-receivables`)).body;
    expect(s.body.owed).toBe(aged.total);
    expect(s.body.overdue).toBe(aged.total - aged.totals.current);
  });

  it('lists every unpaid invoice, oldest due date first, so the most overdue are never cut', async () => {
    const open = (await owner.get(`${base}/invoices?status=open&limit=${OPEN_INVOICE_LIMIT}`)).body as { id: string; outstanding: number }[];
    expect(open.map((i) => i.id)).toEqual([ids.oldest, ids.old, ids.part, ids.current]);
    expect(open.reduce((t, i) => t + i.outstanding, 0)).toBe((await owner.get(`${base}/invoices/summary`)).body.owed);
    // With a small limit the oldest stay in.
    expect(((await owner.get(`${base}/invoices?status=open&limit=2`)).body as { id: string }[]).map((i) => i.id)).toEqual([ids.oldest, ids.old]);
    expect(OPEN_INVOICE_LIMIT).toBeGreaterThan(INVOICE_LIST_LIMIT);
  });

  it('asks the same permission as the list, and keeps each company to its own', async () => {
    const companyId = base.split('/')[3]!;
    const clerk = await member(companyId, 'clerk@summary.co.ke', 'Bills clerk', ['bills:view']);
    expect((await clerk.get(`${base}/invoices`)).status).toBe(403);
    expect((await clerk.get(`${base}/invoices/summary`)).status).toBe(403);
    const other = await onboard('owner@summary2.co.ke', 'Other Summary Ltd');
    expect((await other.c.get(`${base}/invoices/summary`)).status).toBe(404);
    expect((await other.c.get(`/v1/companies/${other.companyId}/invoices/summary`)).body).toEqual({ invoices: 0, unpaid: 0, owed: 0, overdueCount: 0, overdue: 0 });
    expect((await new Client().get(`${base}/invoices/summary`)).status).toBe(401);
  });
});

const companyIdOf = (path: string) => path.split('/')[3]!;

describe('report glimpses after the 20th', () => {
  let owner: Client;
  let accountant: Client;
  let base: string;

  beforeAll(async () => {
    const o = await onboard('owner@glimpse21.co.ke', 'Glimpse Later Ltd');
    owner = o.c;
    base = `/v1/companies/${o.companyId}`;
    accountant = await member(o.companyId, 'accountant@glimpse21.co.ke', 'Accountant');
    const client = (await owner.post(`${base}/clients`, { name: 'Jua Solar', kraPin: 'P051400002B' })).body.id;
    expect((await owner.post(`${base}/invoices`, { clientId: client, issueDate: '2026-12-05', dueDate: '2027-01-04', lines: [line('December work', 1_000_000)] })).status).toBe(201);
  });

  it('says a VAT figure for a month not yet over is so far', async () => {
    const g = await owner.get(`${base}/reports/glimpse`);
    expect(g.status).toBe(200);
    // November's return was due yesterday, so the next is December's: still adding up.
    expect(g.body.vat).toEqual({ month: '2026-12', dueDate: '2027-01-20', payable: 160_000, soFar: true });
  });

  it('limits how often one person can run the glimpse, without touching anyone else', async () => {
    // One glimpse above already counts.
    for (let i = 1; i < GLIMPSE_PER_MINUTE; i++) expect((await owner.get(`${base}/reports/glimpse`)).status).toBe(200);
    const over = await owner.get(`${base}/reports/glimpse`);
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe('TOO_MANY_REQUESTS');
    // The same company spelled in capitals is the same count (Fable PR 19, N2).
    const [prefix, id, rest] = [base.slice(0, base.indexOf(companyIdOf(base))), companyIdOf(base), base.slice(base.indexOf(companyIdOf(base)) + 36)];
    expect((await owner.get(`${prefix}${id.toUpperCase()}${rest}/reports/glimpse`)).status).toBe(429);
    // Another person in the same company is not held back, and the reports themselves still open.
    expect((await accountant.get(`${base}/reports/glimpse`)).status).toBe(200);
    expect((await owner.get(`${base}/reports/aged-receivables`)).status).toBe(200);
  });
});
