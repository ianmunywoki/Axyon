import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps, type Deps } from '../src/deps.js';
import { recordedAddress } from '../src/security/client-address.js';
import { SecretBox } from '../src/security/crypto.js';
import { totp } from '../src/security/totp.js';
import { provisionCompany, SETTINGS_OUT_OF_DATE } from '../src/services/onboarding.js';
import type { Tenancy } from '../src/tenancy.js';
import { registerForVat } from './vat-kit.js';

// The Low findings batched for Gate 1: the client address stored at any length (review of 34d7183,
// L14); wrong codes between the owner's sign-ins (L15); an API whose database became private after
// it started (review of pull request 10, L4); withholding tax entered late, judged per payment
// (delta review of pull requests 18 and 19, L-A); and what clients owe, with credit notes, tax the
// client withheld and a void invoice (review of pull request 19, N6).

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const PASSWORD = 'Nairobi rains in November';
let nowMs = Date.parse('2026-12-10T08:00:00Z');
const tick = (seconds = 31) => (nowMs += seconds * 1000);
const box = new SecretBox(randomBytes(32));
const pgs: PGlite[] = [];
const apps: FastifyInstance[] = [];
let ipCounter = 0;

async function freshDb() {
  const pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  pgs.push(pg);
  return pg;
}

async function serve(pg: PGlite, overrides: Partial<Deps> = {}, trustProxy?: string) {
  const deps = defaultDeps(pgliteDatabase(pg), box, { now: () => new Date(nowMs), passwordParams: FAST, ...overrides });
  const app = buildApp(deps, trustProxy ? { trustProxy } : {});
  await app.ready();
  apps.push(app);
  return { app, deps };
}

class Client {
  cookie?: string;
  headers: Record<string, string> = {};
  constructor(private app: FastifyInstance, readonly ip = `10.4.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`) {}
  async req(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) {
    const res = await this.app.inject({
      method,
      url,
      remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: { ...this.headers, ...(this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {}) },
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    return { status: res.statusCode, body: isJson && res.body ? res.json() : undefined };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
}

/** Sign up, set up the authenticator and keep the first recovery codes. */
async function onboard(app: FastifyInstance, email: string, companyName: string, pg?: PGlite) {
  const c = new Client(app);
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Owner', email, password: PASSWORD });
  expect(signup.status).toBe(201);
  if (pg) await registerForVat(pg, signup.body.companyId);
  await c.post('/v1/auth/login', { email, password: PASSWORD });
  const secret = (await c.post('/v1/auth/mfa/setup')).body.secret as string;
  const done = await c.post('/v1/auth/mfa/verify', { code: totp(secret, nowMs) });
  expect(done.status).toBe(200);
  return { c, secret, companyId: signup.body.companyId as string, recoveryCodes: done.body.recoveryCodes as string[] };
}

/** A wrong 6-digit code: the right one with its last digit changed. */
const wrong = (secret: string) => {
  const code = totp(secret, nowMs);
  return code.slice(0, 5) + String((Number(code[5]) + 1) % 10);
};

afterAll(async () => {
  for (const app of apps) await app.close();
  for (const pg of pgs) await pg.close();
});

// ------------------------------------------------------------------ L14

describe('the client address is stored only as an address (L14)', () => {
  it('keeps an IPv4 or IPv6 address in its plain form, and nothing else', () => {
    expect(recordedAddress('203.0.113.9')).toBe('203.0.113.9');
    expect(recordedAddress('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(recordedAddress('2001:DB8::1')).toBe('2001:db8::1');
    expect(recordedAddress('fe80::1%eth0')).toBe('fe80::1');
    for (const bad of ['', 'x'.repeat(5000), 'not an address', '203.0.113.9, 198.51.100.7', '<script>', '999.1.1.1', undefined, null]) {
      expect(recordedAddress(bad), String(bad).slice(0, 20)).toBeNull();
    }
  });

  it('never writes a made-up forwarded address into sessions or the person’s audit log', async () => {
    const pg = await freshDb();
    // As deployed: requests reach the API from the web server, which is trusted to say who the client is.
    const { app } = await serve(pg, {}, '127.0.0.1');
    const o = await onboard(app, 'owner@address.co.ke', 'Address Ltd');
    tick();

    const sneaky = new Client(app, '127.0.0.1');
    sneaky.headers['x-forwarded-for'] = 'A'.repeat(5000);
    expect((await sneaky.post('/v1/auth/login', { email: 'owner@address.co.ke', password: PASSWORD })).status).toBe(200);
    expect((await sneaky.post('/v1/auth/mfa/verify', { code: wrong(o.secret) })).status).toBe(401);

    const real = new Client(app, '127.0.0.1');
    real.headers['x-forwarded-for'] = '::ffff:198.51.100.23';
    expect((await real.post('/v1/auth/login', { email: 'owner@address.co.ke', password: PASSWORD })).status).toBe(200);

    const { rows: sessions } = await pg.query<{ ip: string | null }>(`select ip from sessions order by created_at`);
    expect(sessions.map((s) => s.ip)).toContain(null);
    expect(sessions.map((s) => s.ip)).toContain('198.51.100.23');
    const { rows: longest } = await pg.query<{ n: number }>(
      `select max(greatest(coalesce(length(s.ip), 0), coalesce(length(l.ip), 0)))::int as n from sessions s, user_audit_log l`,
    );
    expect(longest[0]!.n).toBeLessThanOrEqual(45);
    const { rows: refused } = await pg.query<{ ip: string | null }>(`select ip from user_audit_log where action = 'mfa.code_refused'`);
    expect(refused).toEqual([{ ip: null }]);
  });
});

// ------------------------------------------------------------------ L15

describe('wrong codes since the owner last signed in (L15)', () => {
  let app: FastifyInstance;
  let o: Awaited<ReturnType<typeof onboard>>;
  const email = 'owner@since.co.ke';

  /** The owner signs in on a new device; `slips` wrong codes of their own first. */
  async function ownerSignsIn(slips = 0) {
    tick();
    const c = new Client(app);
    expect((await c.post('/v1/auth/login', { email, password: PASSWORD })).status).toBe(200);
    for (let i = 0; i < slips; i++) expect((await c.post('/v1/auth/mfa/verify', { code: wrong(o.secret) })).status).toBe(401);
    tick();
    const done = await c.post('/v1/auth/mfa/verify', { code: totp(o.secret, nowMs) });
    expect(done.status).toBe(200);
    return { c, body: done.body };
  }

  /** Someone else who has the password guesses codes. */
  async function strangerGuesses(n: number, kind: 'code' | 'recovery' = 'code') {
    tick();
    const s = new Client(app);
    expect((await s.post('/v1/auth/login', { email, password: PASSWORD })).status).toBe(200);
    for (let i = 0; i < n; i++) {
      const r = kind === 'code'
        ? await s.post('/v1/auth/mfa/verify', { code: wrong(o.secret) })
        : await s.post('/v1/auth/mfa/recovery-code', { code: 'AAAAA-AAAAA' });
      expect(r.status).toBe(401);
    }
  }

  beforeAll(async () => {
    ({ app } = await serve(await freshDb()));
    o = await onboard(app, email, 'Since Ltd');
  });

  it('says nothing when there were none', async () => {
    expect((await ownerSignsIn()).body).toEqual({ next: 'done' });
  });

  it('counts a stranger’s wrong codes, and a wrong code at an extra check, but not the owner’s own slips', async () => {
    await strangerGuesses(2);
    // A wrong code to make new recovery codes counts; a wrong password to move phones does not.
    // (Four wrong codes in a row, the owner's slip included: one short of a pause.)
    tick();
    expect((await o.c.post('/v1/me/recovery-codes', { code: wrong(o.secret) })).status).toBe(403);
    expect((await o.c.post('/v1/me/authenticator/replace', { password: 'Not the password at all', code: totp(o.secret, nowMs) })).status).toBe(403);
    const { body } = await ownerSignsIn(1);
    expect(body).toEqual({ next: 'done', sinceLastSignIn: { wrongCodes: 3, pauses: 0 } });
  });

  it('starts again from each sign-in', async () => {
    expect((await ownerSignsIn()).body).toEqual({ next: 'done' });
  });

  it('says how many times sign-in was paused', async () => {
    await strangerGuesses(5);
    // Paused for 15 minutes: the owner waits it out.
    tick(16 * 60);
    expect((await ownerSignsIn()).body).toEqual({ next: 'done', sinceLastSignIn: { wrongCodes: 5, pauses: 1 } });
  });

  it('tells someone signing in with a recovery code too', async () => {
    await strangerGuesses(2, 'recovery');
    tick();
    const c = new Client(app);
    expect((await c.post('/v1/auth/login', { email, password: PASSWORD })).status).toBe(200);
    const r = await c.post('/v1/auth/mfa/recovery-code', { code: o.recoveryCodes[0] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ next: 'done', sinceLastSignIn: { wrongCodes: 2, pauses: 0 } });
    expect((await ownerSignsIn()).body).toEqual({ next: 'done' });
  });

  it('keeps each person’s count to themselves', async () => {
    const other = await onboard(app, 'owner@since2.co.ke', 'Since Two Ltd');
    await strangerGuesses(2);
    tick();
    const c = new Client(app);
    expect((await c.post('/v1/auth/login', { email: 'owner@since2.co.ke', password: PASSWORD })).status).toBe(200);
    expect((await c.post('/v1/auth/mfa/verify', { code: totp(other.secret, nowMs) })).body).toEqual({ next: 'done' });
  });
});

// ------------------------------------------------------------------ L4

describe('an API whose database became private after it started (pull request 10, L4)', () => {
  const PRIVATE: Tenancy = { allowedEmailDomains: ['radd.co.ke'], ownerEmail: 'ian@radd.co.ke' };
  const OPEN: Tenancy = { allowedEmailDomains: null, ownerEmail: null };

  it('refuses sign-up and asks to be stopped, naming no address', async () => {
    const pg = await freshDb();
    const said: string[] = [];
    const { app } = await serve(pg, { tenancy: OPEN, settingsMismatch: (m) => said.push(m) });
    // Started open on an empty database; then the database is set up as private from the server.
    const { deps: setUp } = await serve(pg, { tenancy: PRIVATE });
    await provisionCompany(setUp, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', password: 'Jacaranda blooms by October' });

    const r = await new Client(app).post('/v1/signup', { companyName: 'Second Ltd', plan: 'growth', ownerName: 'Someone', email: 'someone@elsewhere.co.ke', password: PASSWORD });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('SIGNUP_CLOSED');
    expect(said).toEqual([SETTINGS_OUT_OF_DATE]);
    expect(SETTINGS_OUT_OF_DATE).not.toContain('@');
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from companies`)).rows[0]!.n).toBe(1);
  });

  it('carries on as before where the settings and the database agree', async () => {
    const pg = await freshDb();
    const said: string[] = [];
    const { app } = await serve(pg, { tenancy: OPEN, settingsMismatch: (m) => said.push(m) });
    const r = await new Client(app).post('/v1/signup', { companyName: 'Open Ltd', plan: 'growth', ownerName: 'Someone', email: 'someone@open.co.ke', password: PASSWORD });
    expect(r.status).toBe(201);
    // Closed by the settings themselves: nothing disagrees.
    const { app: closed } = await serve(pg, { tenancy: PRIVATE, settingsMismatch: (m) => said.push(m) });
    expect((await new Client(closed).post('/v1/signup', {})).status).toBe(403);
    expect(said).toEqual([]);
  });
});

// ------------------------------------------------------- L-A and N6 (money)

describe('money owed and kept back, case by case', () => {
  let pg: PGlite;
  let owner: Client;
  let base: string;

  beforeAll(async () => {
    // Sunday 29 November 2026, for every test here.
    nowMs = Date.parse('2026-11-29T08:00:00Z');
    pg = await freshDb();
    const { app } = await serve(pg);
    const o = await onboard(app, 'owner@cases.co.ke', 'Cases Ltd', pg);
    owner = o.c;
    base = `/v1/companies/${o.companyId}`;
  });

  it('judges withholding tax entered late per payment, not per payment date (L-A)', async () => {
    // Payments dated Sunday 8 November are due to KRA on Friday 13 November, more than two weeks
    // before today (29 November), so they are shown only if entered in the last two weeks.
    const supplier = (await owner.post(`${base}/suppliers`, { name: 'Kazi Design Studio', kraPin: 'P051112223K', whtCategory: 'professional', defaultAccount: '6300' })).body.id;
    const bill = async (ref: string) =>
      (await owner.post(`${base}/bills`, { supplierId: supplier, billDate: '2026-11-02', supplierReference: ref, lines: [{ description: ref, net: 1_000_000, vat: 'exempt' }] })).body;
    const old = await bill('KDS-1');
    const late = await bill('KDS-2');
    expect([old.wht, late.wht]).toEqual([50_000, 50_000]);
    expect((await owner.post(`${base}/bills/${old.id}/payment`, { date: '2026-11-08', channel: 'bank' })).status).toBe(201);
    expect((await owner.post(`${base}/bills/${late.id}/payment`, { date: '2026-11-08', channel: 'bank' })).status).toBe(201);
    // The first was entered on the day it was paid; the second only today.
    await pg.query(`update bill_payments set created_at = '2026-11-08T09:00:00Z' where bill_id = $1`, [old.id]);

    const sum = (await owner.get(`${base}/bills/summary`)).body;
    expect(sum.whtPast).toEqual([{ dueDate: '2026-11-13', amount: 50_000, payments: 1, paidOn: ['2026-11-08'] }]);
    expect(sum.whtUpcoming).toEqual([]);

    // Entered on the day as well: nothing left to show for that date.
    await pg.query(`update bill_payments set created_at = '2026-11-08T09:00:00Z' where bill_id = $1`, [late.id]);
    expect((await owner.get(`${base}/bills/summary`)).body.whtPast).toEqual([]);
  });

  it('counts credit notes, tax the client withheld and void invoices in what clients owe (N6)', async () => {
    const line = (rate: number) => [{ description: 'Work', quantity: 1, rate, vat: 'standard', account: '4010' }];
    const plain = (await owner.post(`${base}/clients`, { name: 'Jua Solar', kraPin: 'P051400002B' })).body.id;
    const withholds = (await owner.post(`${base}/clients`, { name: 'Kilima Logistics', kraPin: 'P051400001A', withholdsIncomeTax: true })).body.id;
    const invoice = async (clientId: string, rate: number, dueDate: string) => {
      const r = await owner.post(`${base}/invoices`, { clientId, issueDate: '2026-11-01', dueDate, lines: line(rate) });
      expect(r.status).toBe(201);
      return r.body.id as string;
    };

    // Part credited: 2,320,000 less a credit of 1,000,000 + VAT. Overdue.
    const partCredited = await invoice(plain, 2_000_000, '2026-11-20');
    expect((await owner.post(`${base}/invoices/${partCredited}/credit-notes`, { date: '2026-11-15', reason: 'Half the work was dropped', lines: [{ line: 0, net: 1_000_000 }] })).status).toBe(201);
    // Credited in full: nothing owed.
    const fullyCredited = await invoice(plain, 3_000_000, '2026-11-30');
    expect((await owner.post(`${base}/invoices/${fullyCredited}/credit-notes`, { date: '2026-11-15', reason: 'Raised in error', full: true })).status).toBe(201);
    // Paid less 5% income tax that the client kept back for KRA: settled in full.
    const withheld = await invoice(withholds, 10_000_000, '2026-11-30');
    const paid = await owner.post(`${base}/invoices/${withheld}/receipts`, { date: '2026-11-20', channel: 'bank', amount: 11_100_000, reference: 'FT-WHT' , requestKey: randomUUID() });
    expect(paid.status).toBe(201);
    expect(paid.body.withheldIncomeTax).toBe(500_000);
    // Void: nothing owed, whatever its total. (Axyon has no way to void yet; older data may hold one.)
    const voided = await invoice(plain, 5_000_000, '2026-11-30');
    await pg.query(`update invoices set status = 'void' where id = $1`, [voided]);
    // Not yet due.
    await invoice(plain, 1_000_000, '2026-12-31');

    const s = (await owner.get(`${base}/invoices/summary`)).body;
    expect(s).toEqual({ invoices: 5, unpaid: 2, owed: 1_160_000 + 1_160_000, overdueCount: 1, overdue: 1_160_000 });
    // The same money as Reports › Money owed by age, and as the unpaid invoices listed.
    const aged = (await owner.get(`${base}/reports/aged-receivables`)).body;
    expect(s.owed).toBe(aged.total);
    expect(s.overdue).toBe(aged.total - aged.totals.current);
    const open = (await owner.get(`${base}/invoices?status=open`)).body as { outstanding: number }[];
    expect(open.reduce((t, i) => t + i.outstanding, 0)).toBe(s.owed);
  });
});
