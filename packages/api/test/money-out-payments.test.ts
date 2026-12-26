import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, redactUrl, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import type { PaymentProviders, PaystackTransaction } from '../src/payments/providers.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { registerForVat } from './vat-kit.js';

// Money out (suppliers, bills, paying bills) and money in online (Paystack, M-Pesa).

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let nowMs = Date.parse('2026-11-26T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  // Each client gets its own address, so the public rate limit only bites where a test means it to.
  ip = `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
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
    return { status: res.statusCode, body: isJson && res.body ? res.json() : undefined, raw: res.rawPayload, headers: res.headers };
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

/** A minimal JPEG: start, one frame header with the size, end. The server reads headers only. */
function jpegOfSize(width: number, height: number, extra = 0): string {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.alloc(extra), Buffer.from([0xff, 0xd9])]).toString('base64')}`;
}

// Fake Paystack and Safaricom: tests decide what they answer, and see what was asked.
const jobs: (() => Promise<void>)[] = [];
const flush = async () => { while (jobs.length) await jobs.shift()!(); };
const fake = {
  paystack: new Map<string, PaystackTransaction>(),
  checkoutHost: 'checkout.paystack.com',
  stk: [] as { phone: string; amount: number; accountReference: string; callbackUrl: string; checkoutId: string }[],
  query: '0' as string | null,
  // The push reaches Safaricom but the reply is lost (a timeout on our side).
  pushLost: false,
  providers: {} as PaymentProviders,
};
let checkoutN = 0;
fake.providers = {
  paystack: {
    async initialize(secret, init) {
      if (!secret.startsWith('sk_test_')) throw new Error('bad key');
      return { authorizationUrl: `https://${fake.checkoutHost}/${init.reference}`, accessCode: 'x', reference: init.reference };
    },
    async verify(_secret, reference) { return fake.paystack.get(reference) ?? null; },
  },
  mpesa: {
    async token() { return 'bearer'; },
    async stkPush(_env, _token, push) {
      const checkoutId = `ws_CO_${++checkoutN}`;
      fake.stk.push({ phone: push.phone, amount: push.amount, accountReference: push.accountReference, callbackUrl: push.callbackUrl, checkoutId });
      if (fake.pushLost) {
        fake.pushLost = false;
        throw new Error('The operation was aborted due to timeout');
      }
      return { checkoutId, merchantRequestId: 'm', accepted: true, message: 'ok' };
    },
    async stkQuery() { return { resultCode: fake.query, resultDesc: fake.query === '0' ? 'The service request is processed successfully.' : 'Request cancelled by user' }; },
  },
};

const line = (description: string, rate: number) => ({ description, quantity: 1, rate, vat: 'standard', account: '4010' });

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), {
    now: () => new Date(nowMs), passwordParams: FAST, providers: fake.providers, publicUrl: 'https://axyon.example.test',
    onlinePayments: true,
    later: (job) => { jobs.push(job); },
  }));
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pg.close();
});


describe('suppliers and bills', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let base: string;
  let designer: string;
  let landlord: string;

  beforeAll(async () => {
    o = await onboard('owner@spend.co.ke', 'Spend Ltd');
    base = `/v1/companies/${o.companyId}`;
  });

  it('numbers suppliers SUP-YY-NNNN and refuses a PIN twice', async () => {
    const s = await o.c.post(`${base}/suppliers`, { name: 'Kazi Design Studio', kraPin: 'P051112223K', whtCategory: 'professional', defaultAccount: '6300' });
    expect(s.status).toBe(201);
    expect(s.body).toMatchObject({ code: 'SUP-26-0001', resident: true, whtCategory: 'professional' });
    designer = s.body.id;
    expect((await o.c.post(`${base}/suppliers`, { name: 'Copy', kraPin: 'P051112223K' })).body.error.code).toBe('DUPLICATE_KRA_PIN');
    expect((await o.c.post(`${base}/suppliers`, { name: 'Bad', defaultAccount: '4000' })).body.error.code).toBe('INVALID_ACCOUNT');
    landlord = (await o.c.post(`${base}/suppliers`, { name: 'Westlands Towers', kraPin: 'P051112224K', defaultAccount: '6100' })).body.id;
  });

  it('books a bill with input VAT only when it has an eTIMS invoice', async () => {
    const good = await o.c.post(`${base}/bills`, {
      supplierId: landlord, billDate: '2026-11-01', supplierReference: 'WT-1101', etimsInvoiceNumber: 'KRAMW0042026110100012',
      lines: [{ description: 'November rent', net: 10_000_000, vat: 'standard' }],
    });
    expect(good.status).toBe(201);
    expect(good.body).toMatchObject({ number: 'BILL-2026-0001', net: 10_000_000, vat: 1_600_000, gross: 11_600_000, vatClaimed: true, flags: [], status: 'unpaid', dueDate: '2026-12-01' });

    const noEtims = await o.c.post(`${base}/bills`, {
      supplierId: designer, billDate: '2026-11-10', supplierReference: 'KDS-77',
      lines: [{ description: 'Brand illustrations', net: 5_000_000, vat: 'standard', division: 'Digital' }],
    });
    expect(noEtims.body.vatClaimed).toBe(false);
    expect(noEtims.body.flags.map((f: { code: string }) => f.code)).toEqual(['ETIMS_MISSING', 'INPUT_VAT_NOT_CLAIMED']);
    // Professional fees from a resident: 5% withheld at payment.
    expect(noEtims.body).toMatchObject({ wht: 250_000, toPay: 5_800_000 - 250_000 });
  });

  it('refuses the same supplier invoice twice, future dates and revenue accounts', async () => {
    const again = await o.c.post(`${base}/bills`, { supplierId: landlord, billDate: '2026-11-01', supplierReference: 'wt-1101', lines: [{ description: 'Rent', net: 100, vat: 'standard' }] });
    expect(again.body.error.code).toBe('DUPLICATE_BILL');
    expect((await o.c.post(`${base}/bills`, { supplierId: landlord, billDate: '2026-12-30', lines: [{ description: 'x', net: 100, vat: 'standard' }] })).body.error.code).toBe('INVALID_DATE');
    expect((await o.c.post(`${base}/bills`, { supplierId: landlord, billDate: '2026-11-02', lines: [{ description: 'x', net: 100, vat: 'standard', account: '4000' }] })).body.error.code).toBe('INVALID_ACCOUNT');
  });

  it('lets only payment approvers record paying, once, deducting withholding tax', async () => {
    const acc = await member(o.companyId, 'acc@spend.co.ke', 'Accountant');
    const bill = (await o.c.get(`${base}/bills?status=unpaid`)).body.find((b: { supplierReference: string }) => b.supplierReference === 'KDS-77');
    expect((await acc.c.post(`${base}/bills/${bill.id}/payment`, { date: '2026-11-20', channel: 'bank' })).status).toBe(403);
    const paid = await o.c.post(`${base}/bills/${bill.id}/payment`, { date: '2026-11-20', channel: 'bank', reference: 'FT26112099' });
    expect(paid.status).toBe(201);
    expect(paid.body).toMatchObject({ status: 'paid', payment: { amount: 5_550_000, wht: 250_000, channel: 'bank' } });
    expect((await o.c.post(`${base}/bills/${bill.id}/payment`, { date: '2026-11-21', channel: 'bank' })).status).toBe(409);
    const { rows } = await pg.query<{ v: string }>(
      `select coalesce(sum(credit_minor - debit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = '2110'`, [o.companyId]);
    expect(Number(rows[0]!.v)).toBe(250_000);
    const sum = (await o.c.get(`${base}/bills/summary`)).body;
    expect(sum).toMatchObject({ unpaid: 1, owed: 11_600_000, whtThisMonth: 250_000 });
  });

  it('gives one answer to "what do I owe suppliers": what they will be paid, after withholding tax', async () => {
    const bill = await o.c.post(`${base}/bills`, {
      supplierId: designer, billDate: '2026-11-12', supplierReference: 'KDS-78', lines: [{ description: 'Logo refresh', net: 10_000_000, vat: 'exempt' }],
    });
    expect(bill.body).toMatchObject({ gross: 10_000_000, wht: 500_000, toPay: 9_500_000 });
    const sum = (await o.c.get(`${base}/bills/summary`)).body;
    const suppliers = (await o.c.get(`${base}/suppliers`)).body as { id: string; owed: number; owedGross: number }[];
    // Bills ("You owe suppliers") and Suppliers ("You owe") agree, and both name the gross apart.
    expect(sum.owed).toBe(11_600_000 + 9_500_000);
    expect(sum.owedGross).toBe(11_600_000 + 10_000_000);
    expect(suppliers.reduce((t, s) => t + s.owed, 0)).toBe(sum.owed);
    expect(suppliers.find((s) => s.id === designer)).toMatchObject({ owed: 9_500_000, owedGross: 10_000_000 });
    expect(suppliers.find((s) => s.id === landlord)).toMatchObject({ owed: 11_600_000, owedGross: 11_600_000 });
    expect((await o.c.get(`${base}/suppliers/${designer}`)).body).toMatchObject({ owed: 9_500_000, owedGross: 10_000_000 });
  });

  it('makes withholding tax due to KRA five working days after each payment, not on the 20th', async () => {
    // Paid on Thursday 12 November: due Thursday 19 November, already gone by on the 26th. Axyon
    // doesn't record paying KRA yet, so a date gone by is shown as "was due", not called overdue.
    const bill = (await o.c.get(`${base}/bills?status=unpaid`)).body.find((b: { supplierReference: string }) => b.supplierReference === 'KDS-78');
    expect((await o.c.post(`${base}/bills/${bill.id}/payment`, { date: '2026-11-12', channel: 'bank' })).status).toBe(201);
    const sum = (await o.c.get(`${base}/bills/summary`)).body;
    // Paid on Friday 20 November: due on Friday 27 November (five working days), not 20 December.
    expect(sum.whtUpcoming).toEqual([{ dueDate: '2026-11-27', amount: 250_000, payments: 1, paidOn: ['2026-11-20'] }]);
    expect(sum).not.toHaveProperty('whtDueDate');
    expect(sum.whtThisMonth).toBe(250_000 + 500_000);
    // The date gone by stays on show, as past, for two weeks (Fable PR 19, N1).
    expect(sum.whtPast).toEqual([{ dueDate: '2026-11-19', amount: 500_000, payments: 1, paidOn: ['2026-11-12'] }]);
  });

  it('shows a payment entered late, whose date has long passed, until two weeks after it was entered', async () => {
    // Paid on Monday 2 November (due Monday 9 November), but entered only today, 26 November.
    const late = await o.c.post(`${base}/bills`, {
      supplierId: designer, billDate: '2026-11-02', supplierReference: 'KDS-60', lines: [{ description: 'Brand audit', net: 1_000_000, vat: 'exempt' }],
    });
    expect(late.body.wht).toBe(50_000);
    expect((await o.c.post(`${base}/bills/${late.body.id}/payment`, { date: '2026-11-02', channel: 'bank' })).status).toBe(201);
    let sum = (await o.c.get(`${base}/bills/summary`)).body;
    expect(sum.whtPast).toContainEqual({ dueDate: '2026-11-09', amount: 50_000, payments: 1, paidOn: ['2026-11-02'] });
    // Entered on the day instead (more than two weeks ago, as its date is): no longer shown.
    await pg.query(`update bill_payments set created_at = '2026-11-02T09:00:00Z' where bill_id = $1`, [late.body.id]);
    sum = (await o.c.get(`${base}/bills/summary`)).body;
    expect(sum.whtPast.map((w: { dueDate: string }) => w.dueDate)).not.toContain('2026-11-09');
    expect(sum.whtPast.map((w: { dueDate: string }) => w.dueDate)).toContain('2026-11-19');
  });

  it('keeps one company’s suppliers and bills from another', async () => {
    const other = await onboard('owner@spend2.co.ke', 'Other Spend Ltd');
    expect((await other.c.get(`/v1/companies/${other.companyId}/suppliers/${designer}`)).status).toBe(404);
    expect((await other.c.get(`/v1/companies/${other.companyId}/bills`)).body).toEqual([]);
    expect((await other.c.post(`/v1/companies/${other.companyId}/bills`, { supplierId: designer, billDate: '2026-11-01', lines: [{ description: 'x', net: 100, vat: 'standard', account: '6300' }] })).status).toBe(404);
  });
});

describe('online payments', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let base: string;
  let clientId: string;
  const anon = () => new Client();
  const newInvoice = async (rate = 1_000_000) =>
    (await o.c.post(`${base}/invoices`, { clientId, issueDate: '2026-11-20', termsDays: 14, lines: [line('Support', rate)] })).body;
  const linkFor = async (invoiceId: string) => (await o.c.post(`${base}/documents/invoice/${invoiceId}/link`)).body.token as string;
  const SK = 'sk_test_abcdefghijklmnop1234'; // gitleaks:allow (made-up test key)
  const WHSEC = 'whsec_testsigningsecret123';

  beforeAll(async () => {
    o = await onboard('owner@pay.co.ke', 'Pay Ltd');
    base = `/v1/companies/${o.companyId}`;
    clientId = (await o.c.post(`${base}/clients`, { name: 'Tausi Fashion House', kraPin: 'P051889299K', email: 'pay@tausi.co.ke', phone: '0712345678' })).body.id;
  });

  it('lets only the owner connect payments, and never shows a secret back', async () => {
    const acc = await member(o.companyId, 'acc@pay.co.ke', 'Accountant');
    expect((await acc.c.put(`${base}/settings/payments/paystack`, { publicKey: 'pk_test_abcdefghijklmnop', secretKey: SK, enabled: true })).status).toBe(403);
    expect((await o.c.put(`${base}/settings/payments/paystack`, { publicKey: 'pk_live_abcdefghijklmnop', secretKey: SK, enabled: true })).body.error.code).toBe('KEY_MODE_MISMATCH');
    const ok = await o.c.put(`${base}/settings/payments/paystack`, { publicKey: 'pk_test_abcdefghijklmnop', secretKey: SK, enabled: true });
    expect(ok.status).toBe(200);
    expect(ok.body.paystack).toMatchObject({ enabled: true, live: false, secretLast4: '1234', hasSigningSecret: false });
    expect(ok.body.paystack.webhookUrl).toMatch(/^https:\/\/axyon\.example\.test\/v1\/webhooks\/paystack\/[A-Za-z0-9_-]{32}$/);
    expect(JSON.stringify(ok.body)).not.toContain(SK);
    const { rows } = await pg.query<{ s: string }>(`select paystack_secret_sealed as s from payment_settings where company_id = $1`, [o.companyId]);
    expect(rows[0]!.s).not.toContain('sk_test');
    expect((await acc.c.get(`${base}/settings/payments`)).body).toEqual({ available: true, canEdit: false, paystack: { enabled: true }, mpesa: { enabled: false } });
    const m = await o.c.put(`${base}/settings/payments/mpesa`, { enabled: true, type: 'paybill', shortcode: '174379', consumerKey: 'consumerKey123', consumerSecret: 'consumerSecret123', passkey: 'passkey-sandbox-123' }); // gitleaks:allow (made-up test key)
    expect(m.body.mpesa).toMatchObject({ enabled: true, live: false, shortcode: '174379', keyLast4: 'y123' });
  });

  it('pays by Paystack only once Paystack confirms the exact amount in KES', async () => {
    const inv = await newInvoice();
    const token = await linkFor(inv.id);
    expect((await anon().get(`/v1/public/documents/${token}/pay`)).body).toMatchObject({ amount: 1_160_000, paystack: true, mpesa: true, needsEmail: false });
    const start = await anon().post(`/v1/public/documents/${token}/pay/paystack`, {});
    expect(start.status).toBe(200);
    expect(start.body.authorizationUrl).toBe(`https://checkout.paystack.com/${start.body.reference}`);
    const ref = start.body.reference as string;
    // Not paid yet.
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body).toEqual({ status: 'pending' });
    // Paid less than asked: held for a person, nothing posted.
    fake.paystack.set(ref, { status: 'success', reference: ref, amount: 1_000, currency: 'KES', id: 1, paidAt: '2026-11-26T07:00:00Z', channel: 'mobile_money', fees: 15, domain: 'test' });
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body).toEqual({ status: 'needs_review' });
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.status).toBe('issued');
    expect((await o.c.get(`${base}/payments/review`)).body[0]).toMatchObject({ reference: ref, invoice: { id: inv.id } });

    const again = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
    fake.paystack.set(again, { status: 'success', reference: again, amount: 1_160_000, currency: 'KES', id: 2, paidAt: '2026-11-26T07:05:00Z', channel: 'card', fees: 33_640, domain: 'test' });
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: again })).body).toEqual({ status: 'succeeded' });
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: again })).body).toEqual({ status: 'succeeded' });
    const after = (await o.c.get(`${base}/invoices/${inv.id}`)).body;
    expect(after).toMatchObject({ status: 'paid', outstanding: 0 });
    expect(after.receipts).toHaveLength(1);
    expect(after.receipts[0]).toMatchObject({ channel: 'paystack', amount: 1_160_000 });
    expect(after.timeline.map((e: { kind: string }) => e.kind)).toContain('paid');
    // Nothing left to pay now.
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.error.code).toBe('NOTHING_TO_PAY');
  });

  it('takes an online payment for an unpaid invoice brought in from earlier records, even one older than the tax rules', async () => {
    const code = (await o.c.get(`${base}/clients/${clientId}`)).body.client.code as string;
    const csv = `client_cl_number,invoice_number,issue_date,due_date,amount_owed\n${code},OLD-2024-17,2024-03-01,2024-03-31,"5,000.00"\n`;
    const p = await o.c.post(`${base}/imports/invoices/preview`, { csv });
    expect(p.body.counts).toEqual({ add: 1, skip: 0, error: 0 });
    expect((await o.c.post(`${base}/imports/invoices/confirm`, { csv, fileHash: p.body.fileHash, expected: { add: 1, skip: 0 } })).status).toBe(201);
    const inv = (await o.c.get(`${base}/invoices?q=OLD-2024-17`)).body[0];
    const token = await linkFor(inv.id);
    expect((await anon().get(`/v1/public/documents/${token}/pay`)).body).toMatchObject({ amount: 500_000, paystack: true });
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
    fake.paystack.set(ref, { status: 'success', reference: ref, amount: 500_000, currency: 'KES', id: 3, paidAt: '2026-11-26T07:10:00Z', channel: 'card', fees: 14_500, domain: 'test' });
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body).toEqual({ status: 'succeeded' });
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body).toMatchObject({ imported: true, status: 'paid', outstanding: 0 });
  });

  it('refuses a checkout address that is not Paystack’s, and a reference from another invoice', async () => {
    const inv = await newInvoice(200_000);
    const token = await linkFor(inv.id);
    fake.checkoutHost = 'paystack.com.evil.test';
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).status).toBe(502);
    fake.checkoutHost = 'checkout.paystack.com';
    const other = await newInvoice(300_000);
    const otherRef = (await anon().post(`/v1/public/documents/${await linkFor(other.id)}/pay/paystack`, {})).body.reference;
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: otherRef })).status).toBe(404);
  });

  it('accepts only correctly signed Paystack webhooks, then confirms with Paystack', async () => {
    const settings = (await o.c.put(`${base}/settings/payments/paystack`, { signingSecret: WHSEC })).body;
    expect(settings.paystack.hasSigningSecret).toBe(true);
    const hookPath = new URL(settings.paystack.webhookUrl).pathname;
    const inv = await newInvoice(500_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
    fake.paystack.set(ref, { status: 'success', reference: ref, amount: 580_000, currency: 'KES', id: 77, paidAt: null, channel: 'card', fees: 100, domain: 'test' });
    const body = JSON.stringify({ event: 'charge.success', data: { id: 77, reference: ref, amount: 580_000, currency: 'KES' } });
    const post = (headers: Record<string, string>, payload = body) =>
      app.inject({ method: 'POST', url: hookPath, payload, headers: { 'content-type': 'application/json', ...headers } });
    const t = Math.floor(nowMs / 1000);
    const sign = (ts: number, secret = WHSEC, payload = body) => `t=${ts},v1=whk_1:${createHmac('sha512', secret).update(`${ts}.${payload}`).digest('hex')}`;

    expect((await post({ 'paystack-signature': sign(t, 'whsec_wrongsecret12345') })).statusCode).toBe(401);
    expect((await post({ 'paystack-signature': sign(t - 600) })).statusCode).toBe(401);
    // With a signing secret set, the old unsigned-in-time header is no longer enough.
    expect((await post({ 'x-paystack-signature': createHmac('sha512', SK).update(body).digest('hex') })).statusCode).toBe(401);
    // A body changed after signing.
    expect((await post({ 'paystack-signature': sign(t) }, body.replace('580000', '1'))).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/webhooks/paystack/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', payload: body, headers: { 'content-type': 'application/json', 'paystack-signature': sign(t) } })).statusCode).toBe(404);

    expect((await post({ 'paystack-signature': sign(t) })).statusCode).toBe(200);
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.status).toBe('issued');
    await flush();
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.status).toBe('paid');
    // The same event again changes nothing.
    expect((await post({ 'paystack-signature': sign(t) })).statusCode).toBe(200);
    await flush();
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.receipts).toHaveLength(1);
  });

  it('sends one M-Pesa prompt at a time, and posts only when Safaricom confirms', async () => {
    const inv = await newInvoice(1_000_050); // a balance with cents
    const token = await linkFor(inv.id);
    expect((await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '12345' })).body.error.code).toBe('INVALID_PHONE');
    const start = await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0712 345 678' });
    expect(start.body).toMatchObject({ status: 'pending' });
    const push = fake.stk.at(-1)!;
    expect(push).toMatchObject({ phone: '254712345678', amount: 11_601, accountReference: inv.number.replace(/-/g, '') });
    expect(push.accountReference.length).toBeLessThanOrEqual(12);
    expect(push.callbackUrl).toMatch(/^https:\/\/axyon\.example\.test\/v1\/webhooks\/mpesa\/[A-Za-z0-9_-]{43}$/);
    expect((await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0712345678' })).body.error.code).toBe('MPESA_WAITING');

    const cbPath = new URL(push.callbackUrl).pathname;
    const callback = (checkoutId: string, code: number, receipt = 'SKM4XYZ123') => ({
      Body: { stkCallback: { MerchantRequestID: 'm', CheckoutRequestID: checkoutId, ResultCode: code, ResultDesc: 'x',
        ...(code === 0 ? { CallbackMetadata: { Item: [{ Name: 'Amount', Value: 11_601 }, { Name: 'MpesaReceiptNumber', Value: receipt }, { Name: 'PhoneNumber', Value: 254712345678 }] } } : {}) } },
    });
    // Someone guessing: wrong checkout id, or a made-up callback address.
    expect((await app.inject({ method: 'POST', url: cbPath, payload: callback('ws_CO_other', 0) })).json()).toEqual({ ResultCode: 0, ResultDesc: 'Accepted' });
    await app.inject({ method: 'POST', url: `/v1/webhooks/mpesa/${'Q'.repeat(43)}`, payload: callback(push.checkoutId, 0) });
    await flush();
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.status).toBe('issued');

    // The real callback: confirmed by the status query, then posted under the M-Pesa receipt number.
    fake.query = '0';
    await app.inject({ method: 'POST', url: cbPath, payload: callback(push.checkoutId, 0) });
    await flush();
    const after = (await o.c.get(`${base}/invoices/${inv.id}`)).body;
    expect(after).toMatchObject({ status: 'paid', outstanding: 0 });
    expect(after.receipts[0]).toMatchObject({ channel: 'mpesa', reference: 'SKM4XYZ123', amount: 1_160_058 });
    // The 42 cents rounded up are the client's credit, not lost.
    const { rows } = await pg.query<{ v: string }>(`select coalesce(sum(credit_minor - debit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = '2025'`, [o.companyId]);
    expect(Number(rows[0]!.v)).toBe(42);
    expect((await anon().get(`/v1/public/documents/${token}/pay/mpesa/${start.body.reference}`)).body.status).toBe('succeeded');
  });

  it('marks a cancelled prompt failed, and doesn’t count an M-Pesa code twice', async () => {
    const inv = await newInvoice(400_000);
    const token = await linkFor(inv.id);
    await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0722000111' });
    const push = fake.stk.at(-1)!;
    await app.inject({ method: 'POST', url: new URL(push.callbackUrl).pathname, payload: { Body: { stkCallback: { CheckoutRequestID: push.checkoutId, ResultCode: 1032, ResultDesc: 'Request cancelled by user' } } } });
    const ref = (await pg.query<{ reference: string; status: string }>(`select reference, status from payment_attempts where checkout_id = $1`, [push.checkoutId])).rows[0]!;
    expect(ref.status).toBe('failed');

    // The client then pays, and someone also records the same M-Pesa code by hand first.
    nowMs += 120_000;
    await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0722000111' });
    const second = fake.stk.at(-1)!;
    await o.c.post(`${base}/invoices/${inv.id}/receipts`, { date: '2026-11-26', channel: 'mpesa', amount: 464_000, reference: 'SKM4DUP001', requestKey: randomUUID() });
    fake.query = '0';
    await app.inject({ method: 'POST', url: new URL(second.callbackUrl).pathname, payload: { Body: { stkCallback: { CheckoutRequestID: second.checkoutId, ResultCode: 0, CallbackMetadata: { Item: [{ Name: 'Amount', Value: 4640 }, { Name: 'MpesaReceiptNumber', Value: 'SKM4DUP001' }] } } } } });
    await flush();
    const after = (await o.c.get(`${base}/invoices/${inv.id}`)).body;
    expect(after.receipts).toHaveLength(1);
    // Same M-Pesa code as the one typed in: one payment, so nothing more is posted and a person checks it.
    const st = (await pg.query<{ status: string }>(`select status from payment_attempts where checkout_id = $1`, [second.checkoutId])).rows[0]!;
    expect(st.status).toBe('needs_review');
    const { rows: credits } = await pg.query<{ n: number }>(`select count(*)::int as n from client_credits where reference = 'SKM4DUP001'`);
    expect(credits[0]!.n).toBe(0);
  });

  it('keeps a late payment as the client’s credit when the invoice was paid another way', async () => {
    const inv = await newInvoice(300_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
    await o.c.post(`${base}/invoices/${inv.id}/receipts`, { date: '2026-11-26', channel: 'bank', amount: 348_000, reference: 'FT-LATE-1', requestKey: randomUUID() });
    fake.paystack.set(ref, { status: 'success', reference: ref, amount: 348_000, currency: 'KES', id: 99, paidAt: null, channel: 'card', fees: 10, domain: 'test' });
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body.status).toBe('succeeded');
    const { rows } = await pg.query<{ amount_minor: string }>(`select amount_minor::text from client_credits where company_id = $1 and channel = 'paystack'`, [o.companyId]);
    expect(rows.map((r) => Number(r.amount_minor))).toContain(348_000);
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.receipts).toHaveLength(1);
  });

  // ---------------------------------------------------------------- hardening (security review of version 4)

  const stkCallback = (checkoutId: string, code: number, amount: number, receipt?: string) => ({
    Body: { stkCallback: { MerchantRequestID: 'm', CheckoutRequestID: checkoutId, ResultCode: code, ResultDesc: 'x',
      ...(code === 0 ? { CallbackMetadata: { Item: [{ Name: 'Amount', Value: amount }, ...(receipt ? [{ Name: 'MpesaReceiptNumber', Value: receipt }] : []), { Name: 'PhoneNumber', Value: 254711000222 }] } } : {}) } },
  });
  const attempt = async (checkoutId: string) =>
    (await pg.query<{ status: string; detail: Record<string, unknown>; provider_reference: string | null; checkout_id: string | null }>(
      `select status, detail, provider_reference, checkout_id from payment_attempts where checkout_id = $1`, [checkoutId])).rows[0]!;
  const statusOf = async (token: string, reference: string) => (await anon().get(`/v1/public/documents/${token}/pay/mpesa/${reference}`)).body;

  it('refuses percent-encoded paths, so limits and log redaction can’t be stepped around', async () => {
    const inv = await newInvoice(150_000);
    const token = await linkFor(inv.id);
    expect((await anon().get(`/v1/public/documents/${token}/pay`)).status).toBe(200);
    expect((await anon().get(`/v1/%70ublic/documents/${token}/pay`)).status).toBe(404);
    expect((await anon().get(`/v1/public/documents/${token}%2Fpay`)).status).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/v1/webhooks/%6Dpesa/${'Q'.repeat(43)}`, payload: {} })).statusCode).toBe(404);
    expect(redactUrl(`/v1/%70ublic/documents/${token}/pay`)).toBe('[encoded path]');
    expect(redactUrl(`/v1/public/documents/${token}/pay?x=%41`)).toBe('/v1/public/documents/[token]/pay?x=%41');
  });

  it('keeps waiting through a "still processing" answer, and fails only on a final one', async () => {
    const inv = await newInvoice(210_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0711000201' })).body.reference as string;
    const push = fake.stk.at(-1)!;
    fake.query = '4999';
    nowMs += 16_000;
    expect((await statusOf(token, ref)).status).toBe('pending');
    expect(await attempt(push.checkoutId)).toMatchObject({ status: 'pending', detail: { lastResultCode: '4999' } });
    fake.query = '1032';
    nowMs += 21_000;
    expect((await statusOf(token, ref)).status).toBe('failed');
    fake.query = '0';
  });

  it('settles a prompt whose push reply was lost, when M-Pesa’s callback says it was paid', async () => {
    const inv = await newInvoice(200_000);
    const token = await linkFor(inv.id);
    fake.pushLost = true;
    expect((await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0711000202' })).status).toBe(502);
    const push = fake.stk.at(-1)!;
    const before = (await pg.query<{ status: string; checkout_id: string | null }>(
      `select status, checkout_id from payment_attempts where invoice_id = $1 and provider = 'mpesa'`, [inv.id])).rows[0]!;
    expect(before).toEqual({ status: 'failed', checkout_id: null });
    fake.query = '0';
    await app.inject({ method: 'POST', url: new URL(push.callbackUrl).pathname, payload: stkCallback(push.checkoutId, 0, 2_320, 'SKL0STR001') });
    await flush();
    const after = (await o.c.get(`${base}/invoices/${inv.id}`)).body;
    expect(after).toMatchObject({ status: 'paid', outstanding: 0 });
    expect(after.receipts[0]).toMatchObject({ channel: 'mpesa', reference: 'SKL0STR001', amount: 232_000 });
  });

  it('waits for the M-Pesa code when the status query answers before the callback', async () => {
    const inv = await newInvoice(250_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0711000203' })).body.reference as string;
    const push = fake.stk.at(-1)!;
    fake.query = '0';
    nowMs += 16_000;
    expect(await statusOf(token, ref)).toEqual({ status: 'pending', message: 'M-Pesa has the payment. Confirming it now.' });
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.status).toBe('issued');
    await app.inject({ method: 'POST', url: new URL(push.callbackUrl).pathname, payload: stkCallback(push.checkoutId, 0, 2_900, 'SKQ1RST001') });
    await flush();
    const after = (await o.c.get(`${base}/invoices/${inv.id}`)).body;
    expect(after.status).toBe('paid');
    expect(after.receipts[0].reference).toBe('SKQ1RST001');
    // The same code typed in by hand later, on any invoice and under any channel, is refused.
    const other = await newInvoice(90_000);
    const dup = await o.c.post(`${base}/invoices/${other.id}/receipts`, { date: '2026-11-26', channel: 'bank', amount: 104_400, reference: 'skq1rst001', requestKey: randomUUID() });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE_PAYMENT');
  });

  it('settles under the checkout id when no callback comes, then remembers the code if it arrives late', async () => {
    const inv = await newInvoice(260_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0711000204' })).body.reference as string;
    const push = fake.stk.at(-1)!;
    fake.query = '0';
    for (const step of [16_000, 21_000, 41_000]) {
      nowMs += step;
      expect((await statusOf(token, ref)).status).toBe('pending');
    }
    nowMs += 91_000; // past two minutes: settle without the code
    expect((await statusOf(token, ref)).status).toBe('succeeded');
    const paid = (await o.c.get(`${base}/invoices/${inv.id}`)).body;
    expect(paid.receipts[0].reference).toBe(push.checkoutId.toUpperCase());
    await app.inject({ method: 'POST', url: new URL(push.callbackUrl).pathname, payload: stkCallback(push.checkoutId, 0, 3_016, 'SKLATE0001') });
    await flush();
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.receipts).toHaveLength(1);
    expect((await attempt(push.checkoutId)).provider_reference).toBe('SKLATE0001');
    const other = await newInvoice(80_000);
    expect((await o.c.post(`${base}/invoices/${other.id}/receipts`, { date: '2026-11-26', channel: 'mpesa', amount: 92_800, reference: 'SKLATE0001', requestKey: randomUUID() })).body.error.code).toBe('DUPLICATE_PAYMENT');
  });

  it('handles a resent Paystack webhook again until it reaches a final answer, and keeps no payer details', async () => {
    const settings = (await o.c.get(`${base}/settings/payments`)).body;
    const hookPath = new URL(settings.paystack.webhookUrl).pathname;
    const inv = await newInvoice(270_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
    const body = JSON.stringify({ event: 'charge.success', data: { id: 501, reference: ref, amount: 313_200, currency: 'KES', domain: 'test',
      customer: { email: 'payer@tausi.co.ke', phone: '+254712345678' }, authorization: { last4: '4081', bin: '408408' } } });
    const t = Math.floor(nowMs / 1000);
    const send = () => app.inject({ method: 'POST', url: hookPath, payload: body, headers: {
      'content-type': 'application/json', 'paystack-signature': `t=${t},v1=whk_1:${createHmac('sha512', WHSEC).update(`${t}.${body}`).digest('hex')}` } });
    // Paystack doesn't show it as paid yet when first asked.
    expect((await send()).statusCode).toBe(200);
    await flush();
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.status).toBe('issued');
    fake.paystack.set(ref, { status: 'success', reference: ref, amount: 313_200, currency: 'KES', id: 501, paidAt: null, channel: 'card', fees: 50, domain: 'test' });
    expect((await send()).statusCode).toBe(200);
    await flush();
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.status).toBe('paid');
    const { rows } = await pg.query<{ body: unknown; outcome: string }>(`select body, outcome from payment_events where event_key = $1`, ['charge.success:501']);
    expect(rows[0]!.outcome).toBe('succeeded');
    const kept = JSON.stringify(rows[0]!.body);
    for (const secret of ['payer@tausi.co.ke', '254712345678', '4081', '408408']) expect(kept).not.toContain(secret);
    const { rows: mp } = await pg.query<{ body: unknown }>(`select body from payment_events where provider = 'mpesa'`);
    expect(JSON.stringify(mp.map((r) => r.body))).not.toContain('254711000222');
  });

  it('re-asks Paystack about a card payment left open when the client comes back to the link', async () => {
    const inv = await newInvoice(280_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
    fake.paystack.set(ref, { status: 'success', reference: ref, amount: 324_800, currency: 'KES', id: 502, paidAt: null, channel: 'card', fees: 50, domain: 'test' });
    nowMs += 61_000;
    expect((await anon().get(`/v1/public/documents/${token}/pay`)).body.amount).toBe(324_800);
    await flush();
    expect((await anon().get(`/v1/public/documents/${token}/pay`)).body.amount).toBe(0);
  });

  it('won’t mix test and live Paystack keys, and holds a payment made in the other mode', async () => {
    expect((await o.c.put(`${base}/settings/payments/paystack`, { publicKey: 'pk_live_abcdefghijklmnop' })).body.error.code).toBe('KEY_MODE_MISMATCH');
    expect((await o.c.put(`${base}/settings/payments/paystack`, { secretKey: 'sk_live_abcdefghijklmnop9999' })).body.error.code).toBe('KEY_MODE_MISMATCH'); // gitleaks:allow (made-up test key)
    expect((await o.c.get(`${base}/settings/payments`)).body.paystack).toMatchObject({ live: false, secretLast4: '1234' });
    const inv = await newInvoice(290_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
    fake.paystack.set(ref, { status: 'success', reference: ref, amount: 336_400, currency: 'KES', id: 503, paidAt: null, channel: 'card', fees: 50, domain: 'live' });
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body.status).toBe('needs_review');
    expect((await o.c.get(`${base}/invoices/${inv.id}`)).body.status).toBe('issued');
  });

  it('doesn’t let a made-up link use up a phone’s prompts', async () => {
    const phone = '0711000299';
    for (let i = 0; i < 5; i++) {
      expect((await anon().post(`/v1/public/documents/${'Z'.repeat(43)}/pay/mpesa`, { phone })).status).toBe(404);
    }
    const inv = await newInvoice(110_000);
    expect((await anon().post(`/v1/public/documents/${await linkFor(inv.id)}/pay/mpesa`, { phone })).body.status).toBe('pending');
  });

  it('limits prompts to one phone, and never lets a quote link pay', async () => {
    const phone = '0733999888';
    for (let i = 0; i < 3; i++) {
      const inv = await newInvoice(100_000 + i);
      const r = await anon().post(`/v1/public/documents/${await linkFor(inv.id)}/pay/mpesa`, { phone });
      expect(r.body.status).toBe('pending');
    }
    const inv = await newInvoice(999_000);
    expect((await anon().post(`/v1/public/documents/${await linkFor(inv.id)}/pay/mpesa`, { phone })).status).toBe(429);

    const q = (await o.c.post(`${base}/quotes`, { clientId, issueDate: '2026-11-24', lines: [line('Offer', 100_000)] })).body;
    const qt = (await o.c.post(`${base}/documents/quote/${q.id}/link`)).body.token;
    expect((await anon().get(`/v1/public/documents/${qt}/pay`)).status).toBe(404);
    expect((await anon().post(`/v1/public/documents/${qt}/pay/paystack`, {})).status).toBe(404);
  });

  // Last in this group: the lock stays in place.
  it('posts a payment dated in a locked period on today’s date instead of leaving it waiting', async () => {
    const inv = await newInvoice(300_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
    expect((await o.c.post(`${base}/books/lock`, { through: '2026-11-20' })).status).toBeLessThan(300);
    fake.paystack.set(ref, { status: 'success', reference: ref, amount: 348_000, currency: 'KES', id: 504, paidAt: '2026-11-20T09:00:00Z', channel: 'card', fees: 50, domain: 'test' });
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body.status).toBe('succeeded');
    const r = (await o.c.get(`${base}/invoices/${inv.id}`)).body.receipts[0];
    expect(r.date ?? r.receiptDate).toBe(new Date(nowMs + 3 * 3_600_000).toISOString().slice(0, 10));
  });
});

describe('cash flow', () => {
  it('adds up money in and out of the cash accounts, by cause, month by month', async () => {
    const o = await onboard('owner@cash.co.ke', 'Cash Ltd');
    const base = `/v1/companies/${o.companyId}`;
    const client = (await o.c.post(`${base}/clients`, { name: 'Jua Solar', kraPin: 'P051889300K' })).body.id;
    const inv = (await o.c.post(`${base}/invoices`, { clientId: client, issueDate: '2026-10-10', termsDays: 30, lines: [line('Design', 1_000_000)] })).body;
    await o.c.post(`${base}/invoices/${inv.id}/receipts`, { date: '2026-10-20', channel: 'bank', amount: 1_160_000, reference: 'FT-JUA', requestKey: randomUUID() });
    const sup = (await o.c.post(`${base}/suppliers`, { name: 'Safaricom', kraPin: 'P051112299K', defaultAccount: '6120' })).body.id;
    const bill = (await o.c.post(`${base}/bills`, { supplierId: sup, billDate: '2026-11-02', etimsInvoiceNumber: 'ETIMS0001', lines: [{ description: 'Fibre', net: 500_000, vat: 'standard' }] })).body;
    await o.c.post(`${base}/bills/${bill.id}/payment`, { date: '2026-11-05', channel: 'mpesa', reference: 'SKP1AAAA01' });
    const cf = (await o.c.get(`${base}/reports/cash-flow?from=2026-10-01&to=2026-11-30`)).body;
    expect(cf.opening).toBe(0);
    expect(cf.months.map((m: { month: string }) => m.month)).toEqual(['2026-10', '2026-11']);
    expect(cf.months[0]).toMatchObject({ clients: 1_160_000, suppliers: 0, closing: 1_160_000 });
    expect(cf.months[1]).toMatchObject({ clients: 0, suppliers: -580_000, closing: 580_000 });
    expect(cf.accounts.find((a: { code: string }) => a.code === '1020').balance).toBe(-580_000);
  });
});
