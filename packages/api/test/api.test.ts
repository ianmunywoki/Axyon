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
import { SYSTEM_ROLES } from '../src/services/permissions.js';
import { registerForVat } from './vat-kit.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let nowMs = Date.parse('2026-11-19T08:00:00Z');
const tick = (seconds: number) => (nowMs += seconds * 1000);

let pg: PGlite;
let app: FastifyInstance;

/** A client that keeps its session cookie, like a browser, from one network address. */
class Client {
  cookie?: string;
  constructor(readonly ip = '127.0.0.1') {}
  async req(method: 'GET' | 'POST', url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.inject({
      method,
      url,
      remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: { ...(this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {}), ...headers },
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.body ? res.json() : undefined, headers: res.headers, setCookie: set };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
}

const RADD = {
  companyName: 'RADD Ltd',
  kraPin: 'P051234567A',
  plan: 'business',
  ownerName: 'Ian Munywoki',
  email: 'ian@radd.co.ke',
  password: 'Nairobi rains in November',
};

/** Sign up, sign in and finish two-step sign-in. Returns the client and the TOTP secret. */
async function fullyOnboard(input: typeof RADD) {
  const c = new Client();
  const signup = await c.post('/v1/signup', input);
  await registerForVat(pg, signup.body.companyId);
  expect(signup.status).toBe(201);
  expect((await c.post('/v1/auth/login', { email: input.email, password: input.password })).body).toEqual({ next: 'mfa_setup' });
  const setup = await c.post('/v1/auth/mfa/setup');
  expect(setup.status).toBe(200);
  const verify = await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  expect(verify.status).toBe(200);
  return { client: c, secret: setup.body.secret as string, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
}

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  const deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), {
    now: () => new Date(nowMs),
    passwordParams: FAST,
    session: { maxAgeMs: 12 * 3_600_000, idleMs: 3_600_000, secureCookie: true },
  });
  app = buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('sign-up and sign-in', () => {
  let secret: string;

  it('signs a company up on a one-month trial, with roles and a chart of accounts', async () => {
    const c = new Client();
    const res = await c.post('/v1/signup', RADD);
    expect(res.status).toBe(201);
    expect(res.body.trialEndsAt).toBe('2026-12-19');
    const { rows } = await pg.query<{ roles: number; accounts: number; status: string }>(
      `select (select count(*)::int from roles where company_id = $1) as roles,
              (select count(*)::int from accounts where company_id = $1) as accounts,
              (select s.status from subscriptions s join companies c on c.subscription_id = s.id where c.id = $1) as status`,
      [res.body.companyId],
    );
    // Every system role (Owner, Accountant, Viewer, Sales and any added since).
    expect(rows[0]).toMatchObject({ roles: SYSTEM_ROLES.length, status: 'trialing' });
    expect(rows[0]!.accounts).toBeGreaterThan(80);
  });

  it('refuses a taken email, a weak password and a bad KRA PIN', async () => {
    const c = new Client();
    expect((await c.post('/v1/signup', RADD)).body.error.code).toBe('EMAIL_TAKEN');
    expect((await c.post('/v1/signup', { ...RADD, email: 'x@radd.co.ke', password: 'short' })).body.error.code).toBe('WEAK_PASSWORD');
    expect((await c.post('/v1/signup', { ...RADD, email: 'y@radd.co.ke', kraPin: '123' })).body.error.code).toBe('INVALID_KRA_PIN');
    // Enterprise is agreed with RADD, never taken at sign-up.
    for (const plan of ['enterprise', 'free', undefined]) expect((await c.post('/v1/signup', { ...RADD, email: 'z@radd.co.ke', plan })).body.error).toEqual({ code: 'INVALID_PLAN', message: 'Choose one of: starter, growth, business' });
  });

  it('gives the same answer for a wrong password and an unknown email', async () => {
    const c = new Client();
    const wrong = await c.post('/v1/auth/login', { email: RADD.email, password: 'Nairobi rains in December' });
    const unknown = await c.post('/v1/auth/login', { email: 'nobody@radd.co.ke', password: 'Nairobi rains in December' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  it('keeps a password-only session out of everything until MFA is set up', async () => {
    const c = new Client();
    const login = await c.post('/v1/auth/login', { email: RADD.email.toUpperCase(), password: RADD.password });
    expect(login.body).toEqual({ next: 'mfa_setup' });
    expect(login.setCookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict' });
    expect(JSON.stringify(login.body)).not.toContain(c.cookie!); // token only in the cookie

    expect((await c.get('/v1/me')).body.error.code).toBe('MFA_REQUIRED');

    const setup = await c.post('/v1/auth/mfa/setup');
    secret = setup.body.secret;
    expect(setup.body.otpauthUri).toContain('issuer=Axyon');
    // The seed is stored sealed, never in plain text.
    const { rows } = await pg.query<{ totp_secret: string }>(`select totp_secret from user_credentials`);
    expect(rows.some((r) => r.totp_secret?.includes(secret))).toBe(false);

    expect((await c.post('/v1/auth/mfa/verify', { code: '000000' })).status).toBe(401);

    const before = c.cookie;
    const ok = await c.post('/v1/auth/mfa/verify', { code: totp(secret, nowMs) });
    // Finishing setup also hands over the first recovery codes, once (see recovery-codes.test.ts).
    expect(ok.body).toEqual({ next: 'done', recoveryCodes: expect.any(Array) });
    expect(c.cookie).not.toBe(before); // session rotated after MFA

    const me = await c.get('/v1/me');
    expect(me.status).toBe(200);
    expect(me.body.companies.map((x: { legalName: string }) => x.legalName)).toEqual(['RADD Ltd']);

    // The pre-MFA token is dead.
    const stale = new Client();
    stale.cookie = before;
    expect((await stale.get('/v1/me')).status).toBe(401);
  });

  it('refuses a replayed code and asks for MFA on the next sign-in', async () => {
    const c = new Client();
    expect((await c.post('/v1/auth/login', { email: RADD.email, password: RADD.password })).body).toEqual({ next: 'mfa' });
    expect((await c.post('/v1/auth/mfa/verify', { code: totp(secret, nowMs) })).body.error.code).toBe('INVALID_CODE');
    tick(30);
    expect((await c.post('/v1/auth/mfa/verify', { code: totp(secret, nowMs) })).status).toBe(200);
    expect((await c.post('/v1/auth/mfa/setup')).body.error.code).toBe('MFA_ALREADY_ENABLED');
  });

  it('ends idle sessions and signed-out sessions', async () => {
    const c = new Client();
    await c.post('/v1/auth/login', { email: RADD.email, password: RADD.password });
    tick(30);
    await c.post('/v1/auth/mfa/verify', { code: totp(secret, nowMs) });
    expect((await c.get('/v1/me')).status).toBe(200);
    const token = c.cookie;
    tick(61 * 60);
    expect((await c.get('/v1/me')).status).toBe(401);

    const d = new Client();
    await d.post('/v1/auth/login', { email: RADD.email, password: RADD.password });
    tick(30);
    await d.post('/v1/auth/mfa/verify', { code: totp(secret, nowMs) });
    const live = d.cookie;
    await d.post('/v1/auth/logout');
    const again = new Client();
    again.cookie = live;
    expect((await again.get('/v1/me')).status).toBe(401);
    expect(token).not.toBe(live);
  });

  it('holds back an address after five wrong passwords for an email, without locking the owner out elsewhere', async () => {
    const victim = { ...RADD, email: 'lock@example.co.ke', companyName: 'Lock Test Ltd', kraPin: undefined };
    await new Client().post('/v1/signup', victim);
    // Documentation addresses (TEST-NET), so each is a distinct client.
    const guesser = new Client('203.0.113.10');
    for (let i = 0; i < 5; i++) expect((await guesser.post('/v1/auth/login', { email: victim.email, password: 'Totally wrong password' })).status).toBe(401);
    // That address, for that email, waits 15 minutes, even with the right password...
    expect((await guesser.post('/v1/auth/login', { email: victim.email, password: victim.password })).status).toBe(429);
    // ...but the account isn't locked: the owner, somewhere else, signs in.
    expect((await new Client('198.51.100.20').post('/v1/auth/login', { email: victim.email, password: victim.password })).status).toBe(200);
    tick(16 * 60);
    expect((await guesser.post('/v1/auth/login', { email: victim.email, password: victim.password })).status).toBe(200);
  });
});

describe('invoices and payments through the ledger', () => {
  let owner: Client;
  let companyId: string;
  let invoiceId: string;
  const ids: Record<string, string> = {};
  const base = () => `/v1/companies/${companyId}`;

  beforeAll(async () => {
    const o = await fullyOnboard({ ...RADD, email: 'owner@raddtest.co.ke', companyName: 'RADD Test Ltd' });
    owner = o.client;
    companyId = o.companyId;
    for (const [key, name, kraPin] of [['saf', 'Safaricom PLC', 'P051100001A'], ['kcb', 'KCB Bank', 'P051100002B'], ['x', 'X Ltd', 'P051100003C']] as const) {
      const res = await owner.post(`${base()}/clients`, { name, kraPin });
      expect(res.status).toBe(201);
      ids[key] = res.body.id;
    }
  });

  it('issues an invoice and posts it to the ledger', async () => {
    const res = await owner.post(`${base()}/invoices`, {
      clientId: ids.saf,
      poNumber: 'LPO-7781',
      issueDate: '2026-11-19',
      lines: [
        { description: 'Website redesign, milestone 2', net: 6_000_000, vat: 'standard', account: '4010', division: 'Digital', project: 'SAF-WEB' },
        { description: 'Managed hosting, November', net: 4_000_000, vat: 'standard', division: 'Managed Services' },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ number: 'INV-2026-0001', net: 10_000_000, vat: 1_600_000, gross: 11_600_000, outstanding: 11_600_000, status: 'issued', dueDate: '2026-12-19', poNumber: 'LPO-7781' });
    expect(res.body.clientDetails).toMatchObject({ code: 'CL-26-0001', name: 'Safaricom PLC', kraPin: 'P051100001A' });
    invoiceId = res.body.id;

    const { rows } = await pg.query<{ account_code: string; debit_minor: number; credit_minor: number; division: string | null }>(
      `select account_code, debit_minor::int, credit_minor::int, division from journal_lines l join journal_entries e on e.id = l.entry_id
        where e.id = $1 order by line_no`,
      [res.body.journalEntryId],
    );
    expect(rows.map((r) => [r.account_code, r.debit_minor, r.credit_minor])).toEqual([
      ['1100', 11_600_000, 0],
      ['4010', 0, 6_000_000],
      ['4000', 0, 4_000_000],
      ['2100', 0, 1_600_000],
    ]);
    expect(rows[1]!.division).toBe('Digital');
  });

  it('numbers invoices in sequence and checks the input', async () => {
    const second = await owner.post(`${base()}/invoices`, { clientId: ids.kcb, issueDate: '2026-11-19', lines: [{ description: 'Training', net: 500_000, vat: 'exempt', account: '4040' }] });
    expect(second.body.number).toBe('INV-2026-0002');
    expect(second.body.vat).toBe(0);

    const bad = async (body: unknown) => (await owner.post(`${base()}/invoices`, body)).body.error.code;
    expect(await bad({ client: 'Free text', issueDate: '2026-11-19', lines: [{ description: 'a', net: 1, vat: 'standard' }] })).toBe('CLIENT_REQUIRED');
    expect(await bad({ clientId: ids.x, issueDate: '19/11/2026', lines: [{ description: 'a', net: 1, vat: 'standard' }] })).toBe('INVALID_DATE');
    expect(await bad({ clientId: ids.x, issueDate: '2026-11-19', lines: [{ description: 'a', net: 10.5, vat: 'standard' }] })).toBe('INVALID_AMOUNT');
    expect(await bad({ clientId: ids.x, issueDate: '2026-11-19', lines: [{ description: 'a', net: 100, vat: 'standard', account: '1010' }] })).toBe('INVALID_ACCOUNT');
    expect(await bad({ clientId: ids.x, issueDate: '2026-11-19', lines: [{ description: 'a', net: 100, vat: 'luxury' }] })).toBe('INVALID_VAT');
    expect(await bad({ clientId: ids.x, issueDate: '2026-11-19', lines: [] })).toBe('INVALID_LINES');
  });

  it('matches an M-Pesa payment net of 5% withholding tax and marks the invoice paid', async () => {
    const res = await owner.post(`${base()}/invoices/${invoiceId}/receipts`, { date: '2026-11-19', channel: 'mpesa', amount: 11_100_000, reference: 'skl1234xyz', requestKey: randomUUID() });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ match: 'full_less_wht', withheldIncomeTax: 500_000, withheldVat: 0 });
    expect(res.body.invoice).toMatchObject({ status: 'paid', outstanding: 0 });
    expect(res.body.invoice.receipts[0].reference).toBe('SKL1234XYZ');
  });

  it('refuses a second payment on a paid invoice and a reused M-Pesa code', async () => {
    expect((await owner.post(`${base()}/invoices/${invoiceId}/receipts`, { date: '2026-11-19', channel: 'mpesa', amount: 100, reference: 'TAPI0262', requestKey: randomUUID() })).body.error.code).toBe('ALREADY_PAID');
    const list = await owner.get(`${base()}/invoices?status=issued`);
    const other = list.body[0].id;
    expect((await owner.post(`${base()}/invoices/${other}/receipts`, { date: '2026-11-19', channel: 'mpesa', amount: 100_000, reference: 'SKL1234XYZ', requestKey: randomUUID() })).body.error.code).toBe('DUPLICATE_PAYMENT');
  });

  it('takes part payments and refuses overpayments', async () => {
    const inv = (await owner.get(`${base()}/invoices?status=issued`)).body[0];
    const part = await owner.post(`${base()}/invoices/${inv.id}/receipts`, { date: '2026-11-19', channel: 'bank', amount: 200_000, reference: 'TAPI0270', requestKey: randomUUID() });
    expect(part.body.invoice).toMatchObject({ status: 'part_paid', outstanding: 300_000 });
    expect((await owner.post(`${base()}/invoices/${inv.id}/receipts`, { date: '2026-11-19', channel: 'bank', amount: 400_000, reference: 'TAPI0272', requestKey: randomUUID() })).body.error.code).toBe('OVERPAYMENT');
    expect((await owner.post(`${base()}/invoices/${inv.id}/receipts`, { date: '2026-11-19', channel: 'bank', amount: 300_000, reference: 'TAPI0273', requestKey: randomUUID() })).body.invoice.status).toBe('paid');
  });

  it('produces a balanced trial balance', async () => {
    const tb = await owner.get(`${base()}/reports/trial-balance?to=2026-11-30`);
    expect(tb.status).toBe(200);
    expect(tb.body.balanced).toBe(true);
    expect(tb.body.totals.closingDebit).toBe(tb.body.totals.closingCredit);
    const by = Object.fromEntries(tb.body.lines.map((l: { code: string; closing: number }) => [l.code, l.closing]));
    expect(by).toMatchObject({ '1020': 11_100_000, '1010': 500_000, '1145': 500_000, '2100': -1_600_000, '4010': -6_000_000, '4000': -4_000_000, '4040': -500_000 });
    expect(by['1100'] ?? 0).toBe(0);
  });

  it('refuses postings into a locked period', async () => {
    await pg.query(`insert into period_locks (company_id, locked_through, locked_by) select $1, '2026-10-31', user_id from memberships where company_id = $1 limit 1`, [companyId]);
    const res = await owner.post(`${base()}/invoices`, { clientId: ids.x, issueDate: '2026-10-15', lines: [{ description: 'Old work', net: 100_000, vat: 'standard' }] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('PERIOD_LOCKED');
  });

  it('keeps tenants apart: another company cannot see or touch these invoices', async () => {
    const other = await fullyOnboard({ ...RADD, email: 'owner@rival.co.ke', companyName: 'Rival Ltd', kraPin: undefined } as typeof RADD);
    const theirs = `/v1/companies/${other.companyId}`;
    expect((await other.client.get(`${theirs}/invoices/${invoiceId}`)).status).toBe(404);
    expect((await other.client.get(`${base()}/invoices`)).status).toBe(404);
    expect((await other.client.post(`${base()}/invoices/${invoiceId}/receipts`, { date: '2026-11-19', channel: 'bank', amount: 100, reference: 'TAPI0298', requestKey: randomUUID() })).status).toBe(404);
    expect((await other.client.get(`${theirs}/invoices`)).body).toEqual([]);
    expect((await owner.get(`/v1/companies/not-a-uuid/invoices`)).status).toBe(404);
  });

  it('enforces roles: a Viewer can read invoices and payments but not issue or record them', async () => {
    const viewerId = '00000000-0000-4000-8000-00000000f001';
    await pg.query(`insert into users (id, email, display_name) values ($1, 'viewer@raddtest.co.ke', 'Viewer')`, [viewerId]);
    await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [viewerId, await hashPassword('Viewer password 2026!', FAST)]);
    await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = 'Viewer'`, [companyId, viewerId]);

    const v = new Client();
    await v.post('/v1/auth/login', { email: 'viewer@raddtest.co.ke', password: 'Viewer password 2026!' });
    const setup = await v.post('/v1/auth/mfa/setup');
    await v.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });

    expect((await v.get(`${base()}/invoices`)).status).toBe(200);
    const inv = await v.get(`${base()}/invoices/${invoiceId}`);
    expect(inv.body.receipts).toHaveLength(1);
    expect((await v.post(`${base()}/invoices/${invoiceId}/receipts`, { date: '2026-11-19', channel: 'bank', amount: 100, reference: 'TAPI0317', requestKey: randomUUID() })).status).toBe(403);
    expect((await v.get(`${base()}/reports/trial-balance`)).status).toBe(200);
    const create = await v.post(`${base()}/invoices`, { clientId: ids.x, issueDate: '2026-11-19', lines: [{ description: 'a', net: 100, vat: 'standard' }] });
    expect(create.status).toBe(403);
    expect(create.body.error.message).toMatch(/create invoices/);
  });
});

describe('hardening', () => {
  it('sends security headers and refuses non-JSON writes', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['strict-transport-security']).toContain('max-age');
    const form = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: 'email=a&password=b', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(form.statusCode).toBe(415);
  });

  it('never leaks internals in errors', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: '{bad json', headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toMatch(/at |stack|Unexpected token/);
  });

  it('stops tenant code from reading credentials or sessions at the database level', async () => {
    const asApp = (q: string) =>
      pg.transaction(async (tx) => {
        await tx.query('set local role axyon_app');
        return tx.query(q);
      });
    await expect(asApp('select * from user_credentials')).rejects.toThrow(/permission denied/);
    await expect(asApp('select * from sessions')).rejects.toThrow(/permission denied/);
    await expect(asApp(`update invoices set gross_minor = 1`)).rejects.toThrow(/permission denied/);
  });
});
