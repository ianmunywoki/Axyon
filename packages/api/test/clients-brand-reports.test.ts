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
import { imageSize } from '../src/services/brand.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let nowMs = Date.parse('2026-11-26T08:00:00Z');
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
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string, secret: setup.body.secret as string, email };
}

/** Sign in again (sessions expire), with the authenticator secret from set-up. */
async function signInAgain(c: Client, email: string, secret: string) {
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  await c.post('/v1/auth/mfa/verify', { code: totp(secret, nowMs) });
}

/** Add a signed-in team member with a standard role. */
async function member(companyId: string, email: string, name: string, role: 'Owner' | 'Accountant' | 'Viewer') {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, name]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, id };
}

/** A PNG header of the given size. The server reads only the header, so no pixel data is needed. */
function pngOfSize(width: number, height: number): string {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = 2;
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return `data:image/png;base64,${Buffer.concat([sig, ihdr, iend]).toString('base64')}`;
}

const MARGINS = { first: { top: 45, right: 18, bottom: 30, left: 18 }, next: { top: 30, right: 18, bottom: 25, left: 18 } };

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

describe('clients', () => {
  let c: Client;
  let base: string;
  let o: Awaited<ReturnType<typeof onboard>>;

  beforeAll(async () => {
    o = await onboard('owner@clients.co.ke', 'Clients Ltd');
    c = o.c;
    base = `/v1/companies/${o.companyId}`;
  });

  it('gives each client an ID with the year they joined, counting from 0001 each year', async () => {
    const a = await c.post(`${base}/clients`, { name: 'Twiga Fresh Ltd', kraPin: 'p051889203k', paymentTermsDays: 14, withholdsIncomeTax: true });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ code: 'CL-26-0001', joinedYear: 2026, kraPin: 'P051889203K', country: 'KE' });
    expect((await c.post(`${base}/clients`, { name: 'Tausi Hotels', kraPin: 'P051889204K' })).body.code).toBe('CL-26-0002');
    // A client from before Axyon keeps the year they actually joined.
    expect((await c.post(`${base}/clients`, { name: 'Kilima Logistics', kraPin: 'P051889205K', joinedYear: 2019 })).body.code).toBe('CL-19-0001');
    expect((await c.post(`${base}/clients`, { name: 'Future Ltd', kraPin: 'P051889206K', joinedYear: 2027 })).body.error.code).toBe('INVALID_JOINED_YEAR');
  });

  it('needs a KRA PIN for every Kenyan client and a tax number for clients abroad', async () => {
    expect((await c.post(`${base}/clients`, { name: 'No PIN Ltd' })).body.error.code).toBe('KRA_PIN_REQUIRED');
    expect((await c.post(`${base}/clients`, { name: 'Bad PIN Ltd', kraPin: '12345' })).body.error.code).toBe('INVALID_KRA_PIN');
    const dup = await c.post(`${base}/clients`, { name: 'Copy Ltd', kraPin: 'P051889203K' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toContain('CL-26-0001');
    expect((await c.post(`${base}/clients`, { name: 'Harbour Freight', country: 'GB' })).body.error.code).toBe('TAX_ID_REQUIRED');
    const uk = await c.post(`${base}/clients`, { name: 'Harbour Freight', country: 'GB', taxId: 'GB123456789' });
    expect(uk.body).toMatchObject({ code: 'CL-26-0003', country: 'GB', taxId: 'GB123456789', kraPin: null });
  });

  it('finds clients by name, ID or PIN and edits them without changing the ID', async () => {
    expect((await c.get(`${base}/clients?q=tausi`)).body.map((x: { code: string }) => x.code)).toEqual(['CL-26-0002']);
    expect((await c.get(`${base}/clients?q=CL-19`)).body[0].name).toBe('Kilima Logistics');
    expect((await c.get(`${base}/clients?q=P051889203`)).body[0].name).toBe('Twiga Fresh Ltd');
    const id = (await c.get(`${base}/clients?q=tausi`)).body[0].id;
    const edited = await c.put(`${base}/clients/${id}`, { name: 'Tausi Hotels & Resorts', email: 'accounts@tausi.example' });
    expect(edited.body).toMatchObject({ code: 'CL-26-0002', name: 'Tausi Hotels & Resorts', email: 'accounts@tausi.example', kraPin: 'P051889204K' });
  });

  it('issues invoices to a saved client: terms, quantities, PO number and what will actually arrive', async () => {
    const twiga = (await c.get(`${base}/clients?q=twiga`)).body[0];
    const next = await c.get(`${base}/invoices/next-number?issueDate=2026-11-26`);
    expect(next.body.number).toBe('INV-2026-0001');
    const inv = await c.post(`${base}/invoices`, {
      clientId: twiga.id,
      issueDate: '2026-11-26',
      poNumber: 'LPO-7781',
      notes: 'Thank you for your business.',
      lines: [
        { description: 'Managed IT, per user', quantity: 12, rate: 450_000, vat: 'standard', division: 'Managed Services' },
        { description: 'Website redesign, milestone 2', rate: 2_000_000, vat: 'standard', account: '4010', division: 'Digital' },
      ],
    });
    expect(inv.status).toBe(201);
    expect(inv.body).toMatchObject({ number: 'INV-2026-0001', dueDate: '2026-12-10', termsDays: 14, net: 7_400_000, vat: 1_184_000, gross: 8_584_000, poNumber: 'LPO-7781' });
    expect(inv.body.lines[0]).toMatchObject({ quantity: 12, rate: 450_000, net: 5_400_000 });
    // Twiga withholds 5% income tax on the amount before VAT.
    expect(inv.body.expected).toEqual({ incomeTax: 370_000, vat: 0, receive: 8_214_000 });
    expect(inv.body.clientDetails).toMatchObject({ code: 'CL-26-0001', kraPin: 'P051889203K' });

    // The ledger tags the invoice with the client ID.
    const { rows } = await pg.query<{ client: string }>(`select distinct client from journal_lines where entry_id = $1`, [inv.body.journalEntryId]);
    expect(rows.map((r) => r.client)).toEqual(['CL-26-0001']);

    // Renaming the client later never changes the issued invoice.
    await c.put(`${base}/clients/${twiga.id}`, { name: 'Twiga Fresh Kenya Ltd' });
    expect((await c.get(`${base}/invoices/${inv.body.id}`)).body.clientDetails.name).toBe('Twiga Fresh Ltd');

    expect((await c.post(`${base}/invoices`, { clientId: twiga.id, issueDate: '2026-11-26', lines: [{ description: 'x', quantity: 1.234, rate: 100, vat: 'standard' }] })).body.error.code).toBe('INVALID_QUANTITY');
  });

  it("shows a client's invoices, payments and what they owe", async () => {
    const twiga = (await c.get(`${base}/clients?q=twiga`)).body[0];
    expect(twiga).toMatchObject({ owed: 8_584_000, invoiceCount: 1, overdue: 0 });
    const invId = (await c.get(`${base}/invoices?clientId=${twiga.id}`)).body[0].id;
    await c.post(`${base}/invoices/${invId}/receipts`, { date: '2026-11-26', channel: 'mpesa', amount: 4_000_000, reference: 'QFT77', requestKey: randomUUID() });
    const detail = (await c.get(`${base}/clients/${twiga.id}`)).body;
    expect(detail.totals).toMatchObject({ invoiced: 8_584_000, received: 4_000_000, owed: 4_584_000 });
    expect(detail.payments[0]).toMatchObject({ invoiceNumber: 'INV-2026-0001', reference: 'QFT77' });
    expect((await c.get(`${base}/invoices?q=twiga`)).body).toHaveLength(1);
  });

  it('keeps a catalogue of services with prices', async () => {
    const item = await c.post(`${base}/catalogue`, { name: 'IT Care, per user per month', unit: 'user', unitPrice: 450_000, division: 'Managed Services' });
    expect(item.status).toBe(201);
    expect((await c.post(`${base}/catalogue`, { name: 'Bad', unitPrice: 100, revenueAccount: '1010' })).body.error.code).toBe('INVALID_ACCOUNT');
    expect((await c.get(`${base}/catalogue`)).body.map((i: { name: string }) => i.name)).toEqual(['IT Care, per user per month']);
    await c.put(`${base}/catalogue/${item.body.id}`, { active: false });
    expect((await c.get(`${base}/catalogue`)).body).toEqual([]);
    expect((await c.get(`${base}/catalogue?all=true`)).body).toHaveLength(1);
  });

  it('rolls client IDs over at the start of a new year', async () => {
    const saved = nowMs;
    nowMs = Date.parse('2027-01-02T06:00:00Z');
    try {
      await signInAgain(c, o.email, o.secret);
      expect((await c.post(`${base}/clients`, { name: 'New Year Ltd', kraPin: 'P051889299K' })).body.code).toBe('CL-27-0001');
    } finally {
      nowMs = saved;
    }
  });
});

describe('brand control', () => {
  let owner: Client;
  let base: string;
  let companyId: string;
  let partner: { c: Client; id: string };
  let viewer: { c: Client; id: string };

  beforeAll(async () => {
    const o = await onboard('owner@brand.co.ke', 'Brand Ltd');
    owner = o.c;
    companyId = o.companyId;
    base = `/v1/companies/${companyId}`;
    // A second person with the full Owner role, who did not register the company.
    partner = await member(companyId, 'partner@brand.co.ke', 'Wanjiku Partner', 'Owner');
    viewer = await member(companyId, 'viewer@brand.co.ke', 'Brian Viewer', 'Viewer');
  });

  it('lets only the person who registered the company change the brand at first', async () => {
    expect((await owner.put(`${base}/settings/look`, { primaryColor: '#FF0000' })).status).toBe(200);
    const denied = await partner.c.put(`${base}/settings/look`, { primaryColor: '#00FF00' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toMatch(/owner, or the brand manager/);
    expect((await partner.c.put(`${base}/settings/logo`, { dataUrl: pngOfSize(64, 64) })).status).toBe(403);
    const control = (await partner.c.get(`${base}/settings/brand`)).body;
    expect(control).toMatchObject({ owner: { name: 'Ian Owner' }, brandManager: null, canBrand: false, isOwner: false });
    expect((await partner.c.get(`${base}/access`)).body.permissions).not.toContain('brand:edit');
    expect((await owner.get(`${base}/access`)).body.permissions).toContain('brand:edit');
  });

  it('lets the owner appoint one brand manager, and nobody else can', async () => {
    expect((await partner.c.put(`${base}/settings/brand`, { brandManagerId: partner.id })).status).toBe(403);
    const members = (await owner.get(`${base}/members`)).body;
    expect(members.map((m: { name: string }) => m.name).sort()).toEqual(['Brian Viewer', 'Ian Owner', 'Wanjiku Partner']);
    expect((await owner.put(`${base}/settings/brand`, { brandManagerId: '00000000-0000-4000-8000-000000000000' })).body.error.code).toBe('INVALID_USER');
    const set = await owner.put(`${base}/settings/brand`, { brandManagerId: viewer.id });
    expect(set.body.brandManager).toMatchObject({ id: viewer.id, name: 'Brian Viewer' });
    // The brand manager can change the brand even with a view-only role...
    expect((await viewer.c.put(`${base}/settings/look`, { secondaryColor: '#26399B', actionSource: 'secondary' })).status).toBe(200);
    // ...and the partner still cannot.
    expect((await partner.c.put(`${base}/settings/look`, { warmth: 10 })).status).toBe(403);
    // Removing the appointment takes the right away again.
    await owner.put(`${base}/settings/brand`, { brandManagerId: null });
    expect((await viewer.c.put(`${base}/settings/look`, { warmth: 10 })).status).toBe(403);
  });

  it('also blocks brand changes inside the database, whatever the code does', async () => {
    const asUser = (userId: string, q: string) =>
      pg.transaction(async (tx) => {
        await tx.query('set local role axyon_app');
        await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
        return tx.query(q);
      });
    await expect(asUser(partner.id, `update company_branding set warmth = 99`)).rejects.toThrow(/owner or the brand manager/);
    await expect(asUser(partner.id, `update companies set brand_manager_id = '${partner.id}'`)).rejects.toThrow(/Only the company owner/);
    await expect(asUser(partner.id, `update companies set owner_user_id = '${partner.id}'`)).rejects.toThrow(/permission denied/);
  });

  it('reads image sizes from PNG and JPEG headers', () => {
    expect(imageSize(Buffer.from(pngOfSize(1240, 1754).split(',')[1]!, 'base64'), 'image/png')).toEqual({ width: 1240, height: 1754 });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x06, 0xda, 0x04, 0xd8, 0x03, 0, 0, 0, 0, 0, 0]);
    expect(imageSize(jpeg, 'image/jpeg')).toEqual({ width: 1240, height: 1754 });
  });

  it('takes an A4 letterhead, versions every change and keeps issued invoices on their version', async () => {
    expect((await owner.put(`${base}/settings/letterhead`, { first: pngOfSize(1240, 1240), margins: MARGINS })).body.error.code).toBe('NOT_A4');
    expect((await owner.put(`${base}/settings/letterhead`, { first: pngOfSize(1240, 1754), margins: { first: { top: 200, right: 0, bottom: 50, left: 0 } } })).body.error.code).toBe('INVALID_MARGINS');
    expect((await viewer.c.put(`${base}/settings/letterhead`, { first: pngOfSize(1240, 1754), margins: MARGINS })).status).toBe(403);

    const v1 = await owner.put(`${base}/settings/letterhead`, { first: pngOfSize(1240, 1754), margins: MARGINS, sourceName: 'RADD letterhead.pdf' });
    expect(v1.status).toBe(200);
    expect(v1.body.active).toMatchObject({ version: 1, sourceName: 'RADD letterhead.pdf', hasNext: false });
    expect((await owner.get(`${base}/settings/look`)).body.documentStyle).toBe('letterhead');

    const client = (await owner.post(`${base}/clients`, { name: 'Amani Schools Trust', kraPin: 'P051300001A' })).body;
    const inv = (await owner.post(`${base}/invoices`, { clientId: client.id, issueDate: '2026-11-26', lines: [{ description: 'Support', rate: 1_000_000, vat: 'standard' }] })).body;
    expect(inv.letterhead).toMatchObject({ version: 1, id: v1.body.active.id });

    // Moving the writing area makes version 2; the invoice keeps version 1.
    const v2 = await owner.put(`${base}/settings/letterhead`, { margins: { ...MARGINS, first: { ...MARGINS.first, top: 50 } }, next: pngOfSize(1240, 1754) });
    expect(v2.body.active).toMatchObject({ version: 2, hasNext: true, sourceName: 'RADD letterhead.pdf' });
    expect(v2.body.history.map((h: { version: number }) => h.version)).toEqual([2, 1]);
    expect((await owner.get(`${base}/invoices/${inv.id}`)).body.letterhead.version).toBe(1);

    const img = await viewer.c.get(`${base}/letterheads/${v1.body.active.id}/first`);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.headers['cache-control']).toBe('private, max-age=86400');
    expect((await viewer.c.get(`${base}/letterheads/${v2.body.active.id}/next`)).status).toBe(200);

    const removed = await owner.del(`${base}/settings/letterhead`);
    expect(removed.body.active).toBeNull();
    expect((await owner.get(`${base}/settings/look`)).body.documentStyle).toBe('axyon');
    expect((await owner.put(`${base}/settings/look`, { documentStyle: 'letterhead' })).body.error.code).toBe('NO_LETTERHEAD');
  });

  it("keeps another company out of this company's letterheads", async () => {
    const other = await onboard('owner@brand-rival.co.ke', 'Rival Brand Ltd');
    const lh = (await owner.get(`${base}/settings/letterhead`)).body.history[0];
    expect((await other.c.get(`${base}/letterheads/${lh.id}/first`)).status).toBe(404);
    expect((await other.c.get(`/v1/companies/${other.companyId}/letterheads/${lh.id}/first`)).status).toBe(404);
  });
});

describe('reports', () => {
  let owner: Client;
  let accountant: { c: Client; id: string };
  let base: string;
  let invA: string;

  beforeAll(async () => {
    const o = await onboard('owner@books.co.ke', 'Books Ltd');
    owner = o.c;
    base = `/v1/companies/${o.companyId}`;
    accountant = await member(o.companyId, 'accountant@books.co.ke', 'Akinyi Accountant', 'Accountant');
    const kilima = (await owner.post(`${base}/clients`, { name: 'Kilima Logistics', kraPin: 'P051400001A', withholdsIncomeTax: true })).body;
    const jua = (await owner.post(`${base}/clients`, { name: 'Jua Solar', kraPin: 'P051400002B', paymentTermsDays: 7 })).body;

    // Opening balances (the owner posts straight away), then October and November trading.
    expect((await owner.post(`${base}/journals`, {
      date: '2026-10-01', memo: 'Opening balances',
      lines: [{ account: '1010', debit: 50_000_000 }, { account: '3000', credit: 10_000_000 }, { account: '3100', credit: 40_000_000 }],
    })).status).toBe(201);
    invA = (await owner.post(`${base}/invoices`, { clientId: kilima.id, issueDate: '2026-10-05', lines: [{ description: 'Support', rate: 10_000_000, vat: 'standard', division: 'Managed Services' }] })).body.id;
    await owner.post(`${base}/invoices/${invA}/receipts`, { date: '2026-11-03', channel: 'bank', amount: 11_100_000, reference: 'FT1', requestKey: randomUUID() });
    await owner.post(`${base}/invoices`, { clientId: jua.id, issueDate: '2026-11-10', lines: [{ description: 'Website', rate: 5_000_000, vat: 'standard', account: '4010', division: 'Digital' }] });
    await owner.post(`${base}/invoices`, { clientId: jua.id, issueDate: '2026-08-01', dueDate: '2026-08-08', lines: [{ description: 'Old audit', rate: 1_000_000, vat: 'standard', division: 'Cybersecurity' }] });
    // Rent paid from the bank touches a control account, so it waits for the owner.
    const rent = await accountant.c.post(`${base}/journals`, { date: '2026-11-20', memo: 'November rent', lines: [{ account: '6100', debit: 8_000_000 }, { account: '1010', credit: 8_000_000 }] });
    expect(rent.status).toBe(202);
    expect(rent.body).toMatchObject({ status: 'pending', reason: 'control_account' });
    expect((await accountant.c.post(`${base}/journals/requests/${rent.body.requestId}/decision`, { approve: true })).status).toBe(403);
    const ok = await owner.post(`${base}/journals/requests/${rent.body.requestId}/decision`, { approve: true });
    expect(ok.body.status).toBe('approved');
    // Small, away from control accounts: posts straight away.
    expect((await accountant.c.post(`${base}/journals`, {
      date: '2026-11-26', memo: 'Depreciation, November',
      lines: [{ account: '6700', debit: 500_000 }, { account: '1505', credit: 500_000 }],
    })).status).toBe(201);
  });

  it('shows opening balances, movements, closing balances and adjustments for a period', async () => {
    const tb = (await owner.get(`${base}/reports/trial-balance?from=2026-11-01&to=2026-11-30&compare=previous`)).body;
    expect(tb).toMatchObject({ from: '2026-11-01', to: '2026-11-30', balanced: true, compare: { from: '2026-10-01', to: '2026-10-31' } });
    const row = (code: string) => tb.lines.find((l: { code: string }) => l.code === code);
    expect(row('1010')).toMatchObject({ opening: 50_000_000, debit: 11_100_000, credit: 8_000_000, closing: 53_100_000, compare: 50_000_000 });
    expect(row('1100')).toMatchObject({ opening: 11_600_000 + 1_160_000, credit: 11_600_000 });
    expect(row('6700')).toMatchObject({ closing: 500_000, adjustments: 500_000, unadjusted: 0 });
    // Every manual journal counts as an adjustment.
    expect(tb.totals.adjustmentsDebit).toBe(8_000_000 + 500_000);
    expect(tb.totals.unadjustedDebit).toBe(tb.totals.unadjustedCredit);
    expect(tb.notes.find((n: { account?: string }) => n.account === '1145')).toMatchObject({ tone: 'warning', invoices: [{ number: 'INV-2026-0001' }] });
  });

  it('opens an account to its transactions with the invoice behind each one', async () => {
    const tx = (await owner.get(`${base}/reports/accounts/1100?from=2026-10-01&to=2026-11-30`)).body;
    expect(tx.account.name).toBe('Trade receivables');
    expect(tx.opening).toBe(1_160_000);
    expect(tx.transactions.map((t: { invoice: { number: string } | null; client: { name: string } | null; balance: number }) => [t.invoice?.number, t.client?.name, t.balance])).toEqual([
      ['INV-2026-0001', 'Kilima Logistics', 1_160_000 + 11_600_000],
      ['INV-2026-0001', 'Kilima Logistics', 1_160_000],
      ['INV-2026-0002', 'Jua Solar', 1_160_000 + 5_800_000],
    ]);
    expect(tx.closing).toBe(1_160_000 + 5_800_000);
    expect((await owner.get(`${base}/reports/accounts/9999`)).status).toBe(404);
  });

  it('gives a profit and loss on accrual or cash basis, with profit by division', async () => {
    const accrual = (await owner.get(`${base}/reports/profit-and-loss?from=2026-11-01&to=2026-11-30`)).body;
    expect(accrual.totals).toMatchObject({ revenue: 5_000_000, profitBeforeTax: 5_000_000 - 8_000_000 - 500_000 });
    expect(accrual.sections.map((s: { label: string }) => s.label)).toEqual(['Income', 'Running costs']);
    const cash = (await owner.get(`${base}/reports/profit-and-loss?from=2026-11-01&to=2026-11-30&basis=cash`)).body;
    // Cash basis: October's invoice counts in November, when it was paid; depreciation drops out.
    expect(cash.totals).toMatchObject({ revenue: 10_000_000, profitBeforeTax: 10_000_000 - 8_000_000 });
    expect(accrual.byDivision.map((d: { key: string }) => d.key)).toEqual(['Digital']);
    const digital = (await owner.get(`${base}/reports/profit-and-loss?from=2026-11-01&to=2026-11-30&division=Digital`)).body;
    expect(digital.totals.revenue).toBe(5_000_000);
  });

  it('ages what clients owe', async () => {
    const aged = (await owner.get(`${base}/reports/aged-receivables?asOf=2026-11-26`)).body;
    expect(aged.clients).toHaveLength(1);
    expect(aged.clients[0]).toMatchObject({ name: 'Jua Solar', code: 'CL-26-0002', total: 5_800_000 + 1_160_000 });
    expect(aged.totals).toMatchObject({ current: 0, d1_30: 5_800_000, d90plus: 1_160_000 });
  });

  it('lets the accountant mark accounts reviewed, and only the owner lock the books', async () => {
    expect((await accountant.c.post(`${base}/reports/reviews`, { periodEnd: '2026-11-30', code: '1010', note: 'Agrees to KCB statement' })).status).toBe(200);
    const tb = (await owner.get(`${base}/reports/trial-balance?from=2026-11-01&to=2026-11-30`)).body;
    expect(tb.lines.find((l: { code: string }) => l.code === '1010').review).toMatchObject({ by: 'Akinyi Accountant', note: 'Agrees to KCB statement', stale: false });
    expect(tb.reviewedCount).toBe(1);
    // A later posting to the account makes the review stale.
    await owner.post(`${base}/journals`, { date: '2026-11-26', memo: 'Bank charges', lines: [{ account: '6310', debit: 10_000 }, { account: '1010', credit: 10_000 }] });
    const after = (await owner.get(`${base}/reports/trial-balance?from=2026-11-01&to=2026-11-30`)).body;
    expect(after.lines.find((l: { code: string }) => l.code === '1010').review.stale).toBe(true);
    expect(after.reviewedCount).toBe(0);
    await accountant.c.post(`${base}/reports/reviews`, { periodEnd: '2026-11-30', code: '1010', reviewed: false });
    expect((await owner.get(`${base}/reports/trial-balance?from=2026-11-01&to=2026-11-30`)).body.lines.find((l: { code: string }) => l.code === '1010').review).toBeNull();

    expect((await accountant.c.post(`${base}/books/lock`, { through: '2026-10-31' })).status).toBe(403);
    expect((await owner.post(`${base}/books/lock`, { through: '2026-12-31' })).body.error.code).toBe('INVALID_LOCK');
    expect((await owner.post(`${base}/books/lock`, { through: '2026-10-31' })).body).toEqual({ lockedThrough: '2026-10-31' });
    expect((await owner.post(`${base}/books/lock`, { through: '2026-09-30' })).body.error.code).toBe('PERIOD_LOCKED');
    const late = await accountant.c.post(`${base}/journals`, { date: '2026-10-15', memo: 'Late', lines: [{ account: '6100', debit: 100 }, { account: '6400', credit: 100 }] });
    expect(late.body.error.code).toBe('PERIOD_LOCKED');
    expect((await accountant.c.post(`${base}/reports/reviews`, { periodEnd: '2026-10-31', code: '1010' })).body.error.code).toBe('PERIOD_LOCKED');
    expect((await owner.get(`${base}/reports/trial-balance`)).body.lockedThrough).toBe('2026-10-31');
    // Reopening: owner only, with a reason.
    expect((await accountant.c.post(`${base}/books/unlock`, { reason: 'Fix' })).status).toBe(403);
    expect((await owner.post(`${base}/books/unlock`, {})).body.error.code).toBe('REASON_REQUIRED');
    expect((await owner.post(`${base}/books/unlock`, { through: '2026-09-30', reason: 'Auditor adjustment for October' })).body).toEqual({ lockedThrough: '2026-09-30' });
  });

  it('cannot yet remove a lock altogether: the request is refused and nothing changes (known gap, docs/DECISIONS.md, 4 Dec 2026)', async () => {
    // Reopening with no date asks to remove the lock. The API then runs `delete from period_locks`,
    // and migration 0001 gives the app role select, insert and update on that table, never delete.
    // The database refuses, the transaction is rolled back, and the owner is told their role does
    // not allow it, which is the wrong reason. This test records today's behaviour so that it changes
    // only by decision: see "Still to do" in docs/DECISIONS.md for the proposed fix.
    const companyId = base.split('/').pop()!;
    const lockRow = async () => (await pg.query(`select locked_through::text as through, locked_by, locked_at from period_locks where company_id = $1`, [companyId])).rows;
    const reopenings = async () => (await pg.query<{ n: number }>(`select count(*)::int as n from audit_log where company_id = $1 and action = 'books.reopened'`, [companyId])).rows[0]!.n;
    const before = { lock: await lockRow(), reopenings: await reopenings() };
    expect(before.lock).toHaveLength(1);
    expect(before.lock[0]).toMatchObject({ through: '2026-09-30' });

    for (const body of [{ reason: 'Reopen everything' }, { through: null, reason: 'Reopen everything' }, { through: '', reason: 'Reopen everything' }]) {
      const res = await owner.post(`${base}/books/unlock`, body);
      expect(res.status).toBe(403);
      expect(res.body.error).toEqual({ code: 'FORBIDDEN', message: 'Your role does not allow this' });
    }
    // Nothing moved: the lock is as it was, and no reopening was written to the audit log.
    expect(await lockRow()).toEqual(before.lock);
    expect(await reopenings()).toBe(before.reopenings);
    expect((await owner.get(`${base}/reports/trial-balance`)).body.lockedThrough).toBe('2026-09-30');

    // What does work: moving the lock back to an earlier date, owner only, with the reason kept.
    expect((await owner.post(`${base}/books/unlock`, { through: '2026-08-31', reason: 'Reopen September' })).body).toEqual({ lockedThrough: '2026-08-31' });
    expect(await reopenings()).toBe(before.reopenings + 1);
    // Put back, so the tests that follow see the books as before.
    expect((await owner.post(`${base}/books/lock`, { through: '2026-09-30' })).body).toEqual({ lockedThrough: '2026-09-30' });
  });

  it('checks journals: dates, balance, accounts, size and who approves', async () => {
    const bad = async (body: object) => (await accountant.c.post(`${base}/journals`, body)).body.error.code;
    expect(await bad({ date: '2026-12-31', memo: 'Future', lines: [{ account: '6100', debit: 100 }, { account: '6400', credit: 100 }] })).toBe('INVALID_DATE');
    expect(await bad({ date: '2026-02-31', memo: 'No such day', lines: [{ account: '6100', debit: 100 }, { account: '6400', credit: 100 }] })).toBe('INVALID_DATE');
    expect(await bad({ date: '2026-11-21', memo: 'Nulls', lines: [null, null] })).toBe('INVALID_LINES');
    // Large, even away from control accounts: waits for approval.
    const big = await accountant.c.post(`${base}/journals`, { date: '2026-11-21', memo: 'Accrue audit fee', lines: [{ account: '6300', debit: 30_000_000 }, { account: '2010', credit: 30_000_000 }] });
    expect(big.body).toMatchObject({ status: 'pending', reason: 'over_limit' });
    const list = (await owner.get(`${base}/journals/requests`)).body;
    expect(list[0]).toMatchObject({ memo: 'Accrue audit fee', status: 'pending', canDecide: true, preparedBy: 'Akinyi Accountant' });
    expect((await owner.post(`${base}/journals/requests/${big.body.requestId}/decision`, { approve: false, note: 'Not yet invoiced' })).body.status).toBe('rejected');
    expect((await owner.post(`${base}/journals/requests/${big.body.requestId}/decision`, { approve: true })).body.error.code).toBe('ALREADY_DECIDED');
    expect(await bad({ date: '2026-11-21', memo: 'Unbalanced', lines: [{ account: '6100', debit: 100 }, { account: '1010', credit: 90 }] })).toBe('UNBALANCED');
    expect(await bad({ date: '2026-11-21', memo: 'Both', lines: [{ account: '6100', debit: 100, credit: 100 }, { account: '1010', credit: 100 }] })).toBe('INVALID_LINES');
    expect(await bad({ date: '2026-11-21', memo: 'Unknown', lines: [{ account: '9999', debit: 100 }, { account: '1010', credit: 100 }] })).toBe('UNKNOWN_ACCOUNT');
  });
});

describe('hardening from the security review', () => {
  let owner: Client;
  let base: string;
  let companyId: string;
  let partner: { c: Client; id: string };

  beforeAll(async () => {
    const o = await onboard('owner@hardening.co.ke', 'Hardening Ltd');
    owner = o.c;
    companyId = o.companyId;
    base = `/v1/companies/${companyId}`;
    partner = await member(companyId, 'partner@hardening.co.ke', 'Second Owner', 'Owner');
  });

  it('lets only the owner change how clients pay, and keeps issued invoices as they were', async () => {
    expect((await owner.put(`${base}/settings/company`, { paymentInstructions: 'M-Pesa paybill 123456, account: invoice number' })).status).toBe(200);
    const denied = await partner.c.put(`${base}/settings/company`, { paymentInstructions: 'Paybill 999999' });
    expect(denied.status).toBe(403);
    // Other details stay open to anyone allowed to edit settings.
    expect((await partner.c.put(`${base}/settings/company`, { phone: '+254 700 000 000' })).status).toBe(200);
    const asUser = (userId: string, q: string) =>
      pg.transaction(async (tx) => {
        await tx.query('set local role axyon_app');
        await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
        return tx.query(q);
      });
    await expect(asUser(partner.id, `update companies set payment_instructions = 'Paybill 999999'`)).rejects.toThrow(/Only the company owner/);

    const client = (await owner.post(`${base}/clients`, { name: 'Snapshot Ltd', kraPin: 'P051500001A' })).body;
    const inv = (await owner.post(`${base}/invoices`, { clientId: client.id, issueDate: '2026-11-26', lines: [{ description: 'Work', quantity: 1.15, rate: 333, vat: 'standard' }] })).body;
    expect(inv.lines[0].net).toBe(383);
    expect(inv.issuer).toMatchObject({ legalName: 'Hardening Ltd', paymentInstructions: 'M-Pesa paybill 123456, account: invoice number' });
    await owner.put(`${base}/settings/company`, { paymentInstructions: 'New paybill 222222' });
    expect((await owner.get(`${base}/invoices/${inv.id}`)).body.issuer.paymentInstructions).toBe('M-Pesa paybill 123456, account: invoice number');
    const audit = await pg.query<{ detail: { changes: Record<string, { from: unknown; to: unknown }> } }>(
      `select detail from audit_log where company_id = $1 and action = 'company.details_updated' order by id desc limit 1`, [companyId],
    );
    expect(audit.rows[0]!.detail.changes.paymentInstructions).toEqual({ from: 'M-Pesa paybill 123456, account: invoice number', to: 'New paybill 222222' });
  });

  it('refuses large uploads before reading them unless signed in', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `${base}/settings/letterhead`,
      payload: '{bad json and no session',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('takes the brand away from a brand manager who leaves, and never appoints an AI agent', async () => {
    await owner.put(`${base}/settings/brand`, { brandManagerId: partner.id });
    expect((await partner.c.put(`${base}/settings/look`, { warmth: 20 })).status).toBe(200);
    await pg.query(`update memberships set status = 'removed' where company_id = $1 and user_id = $2`, [companyId, partner.id]);
    const { rows } = await pg.query<{ brand_manager_id: string | null }>(`select brand_manager_id from companies where id = $1`, [companyId]);
    expect(rows[0]!.brand_manager_id).toBeNull();
    await pg.query(`update memberships set status = 'active' where company_id = $1 and user_id = $2`, [companyId, partner.id]);
    expect((await partner.c.put(`${base}/settings/look`, { warmth: 30 })).status).toBe(403);

    const { rows: agent } = await pg.query<{ id: string }>(`insert into users (email, display_name, is_agent) values ('agent@hardening.co.ke', 'Agent', true) returning id`);
    await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = 'Viewer'`, [companyId, agent[0]!.id]);
    expect((await owner.put(`${base}/settings/brand`, { brandManagerId: agent[0]!.id })).body.error.code).toBe('INVALID_USER');
  });

  it('only lets the owner lock the current month', async () => {
    expect((await partner.c.post(`${base}/books/lock`, { through: '2026-11-25' })).body.error.code).toBe('INVALID_LOCK');
    expect((await partner.c.post(`${base}/books/lock`, { through: '2026-10-31' })).status).toBe(200);
  });

  it('reads input strictly', async () => {
    expect((await owner.get(`${base}/clients?q=a&q=b`)).status).toBe(200);
    expect((await owner.get(`${base}/invoices?q=a&q=b`)).status).toBe(200);
    expect((await owner.post(`${base}/clients`, { name: 'Strict Ltd', kraPin: 'P051500002A', withholdsVat: 'false' })).body.error.code).toBe('INVALID_FIELD');
    const client = (await owner.get(`${base}/clients?q=Snapshot`)).body[0];
    expect((await owner.post(`${base}/invoices`, { clientId: client.id, issueDate: '2027-06-01', lines: [{ description: 'x', rate: 100, vat: 'standard' }] })).body.error.code).toBe('INVALID_DATE');
    const inv = (await owner.get(`${base}/invoices?clientId=${client.id}`)).body[0];
    expect((await owner.post(`${base}/invoices/${inv.id}/receipts`, { date: '2026-12-01', channel: 'bank', amount: 100, reference: 'TCLI0535', requestKey: randomUUID() })).body.error.code).toBe('INVALID_DATE');
  });
});
