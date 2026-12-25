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
import { contrastOnWhite, readableShade, sniffImage } from '../src/services/settings.js';
import { taxCalendar } from '../src/services/home.js';
import { registerForVat } from './vat-kit.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let nowMs = Date.parse('2026-11-19T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;

class Client {
  cookie?: string;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.inject({
      method,
      url,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: { ...(this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {}), ...headers },
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    return { status: res.statusCode, body: isJson && res.body ? res.json() : undefined, raw: res.rawPayload, headers: res.headers };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

async function onboard(email: string, companyName: string, ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605 Safari/605') {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Owner', email, password: 'Nairobi rains in November' });
  await registerForVat(pg, signup.body.companyId);
  await c.req('POST', '/v1/auth/login', { email, password: 'Nairobi rains in November' }, { 'user-agent': ua });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.req('POST', '/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) }, { 'user-agent': ua });
  return { c, companyId: signup.body.companyId as string, secret: setup.body.secret as string };
}

// A 1×1 transparent PNG.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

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

describe('colour rules', () => {
  it('keeps readable colours and deepens ones too light for text', () => {
    expect(readableShade('#26399B')).toBe('#26399B');
    const red = readableShade('#FF0000');
    expect(red).not.toBe('#FF0000');
    expect(contrastOnWhite(red)).toBeGreaterThanOrEqual(4.5);
    expect(contrastOnWhite('#FF0000')).toBeLessThan(4.5);
  });

  it('recognises images by their bytes', () => {
    expect(sniffImage(Buffer.from(PNG.split(',')[1]!, 'base64'))).toBe('image/png');
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull();
  });
});

describe('company look and details', () => {
  let owner: Client;
  let companyId: string;
  const base = () => `/v1/companies/${companyId}`;

  beforeAll(async () => {
    ({ c: owner, companyId } = await onboard('owner@look.co.ke', 'Look Test Ltd'));
  });

  it('starts with the Axyon defaults and no logo', async () => {
    const look = (await owner.get(`${base()}/settings/look`)).body;
    // Axyon's dots in Axyon's blue until a company picks its own background (17 Dec 2026).
    expect(look).toMatchObject({ actionColor: '#2D4BD8', hasLogo: false, pattern: 'dots', patternTone: 'axyon' });
    expect((await owner.get(`${base()}/logo`)).status).toBe(404);
  });

  it('puts the dots in Axyon blue or the company’s own colour, nothing else', async () => {
    expect((await owner.put(`${base()}/settings/look`, { patternTone: 'neon' })).body.error.code).toBe('INVALID_PATTERN_TONE');
    expect((await owner.put(`${base()}/settings/look`, { patternTone: 'brand' })).body.patternTone).toBe('brand');
    expect((await owner.put(`${base()}/settings/look`, { patternTone: 'axyon' })).body).toMatchObject({ patternTone: 'axyon', pattern: 'dots' });
  });

  it('saves RADD colours and keeps the button colour readable', async () => {
    const res = await owner.put(`${base()}/settings/look`, {
      primaryColor: '#ff0000', secondaryColor: '#26399B', inkColor: '#0A0A0C', neutralColor: '#E3D7B9',
      actionSource: 'primary', warmth: 40, pattern: 'dots', documentFooter: 'RADD Ltd · Nairobi · radd.co.ke',
    });
    expect(res.status).toBe(200);
    expect(res.body.primaryColor).toBe('#FF0000');
    expect(contrastOnWhite(res.body.actionColor)).toBeGreaterThanOrEqual(4.5);
    expect((await owner.put(`${base()}/settings/look`, { actionSource: 'secondary' })).body.actionColor).toBe('#26399B');
    expect((await owner.put(`${base()}/settings/look`, { primaryColor: 'red' })).body.error.code).toBe('INVALID_COLOR');
    expect((await owner.put(`${base()}/settings/look`, { warmth: 140 })).body.error.code).toBe('INVALID_WARMTH');
  });

  it('accepts a PNG logo, serves it as an image, and refuses SVG or disguised files', async () => {
    const up = await owner.put(`${base()}/settings/logo`, { dataUrl: PNG });
    expect(up.status).toBe(200);
    expect(up.body.hasLogo).toBe(true);
    const logo = await owner.get(`${base()}/logo`);
    expect(logo.status).toBe(200);
    expect(logo.headers['content-type']).toBe('image/png');
    expect(logo.raw.subarray(1, 4).toString()).toBe('PNG');

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
    expect((await owner.put(`${base()}/settings/logo`, { dataUrl: `data:image/svg+xml;base64,${svg}` })).body.error.code).toBe('INVALID_LOGO');
    expect((await owner.put(`${base()}/settings/logo`, { dataUrl: `data:image/png;base64,${svg}` })).body.error.code).toBe('INVALID_LOGO');
    const big = `data:image/png;base64,${Buffer.concat([Buffer.from(PNG.split(',')[1]!, 'base64'), randomBytes(600 * 1024)]).toString('base64')}`;
    expect((await owner.put(`${base()}/settings/logo`, { dataUrl: big })).status).toBeGreaterThanOrEqual(400);
  });

  it('updates company details with Kenyan checks', async () => {
    const ok = await owner.put(`${base()}/settings/company`, { kraPin: 'p051234567a', vatRegistered: true, phone: '+254 705 000 888', email: 'info@radd.co.ke' });
    expect(ok.body).toMatchObject({ kraPin: 'P051234567A', vatRegistered: true, legalName: 'Look Test Ltd' });
    expect((await owner.put(`${base()}/settings/company`, { kraPin: '12345' })).body.error.code).toBe('INVALID_KRA_PIN');
    expect((await owner.put(`${base()}/settings/company`, { legalName: '' })).body.error.code).toBe('INVALID_DETAILS');
  });

  it('lets every member read the look, but only admins change settings', async () => {
    const viewerId = '00000000-0000-4000-8000-00000000f101';
    await pg.query(`insert into users (id, email, display_name) values ($1, 'viewer@look.co.ke', 'Viewer')`, [viewerId]);
    await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [viewerId, await hashPassword('Viewer password 2026!', FAST)]);
    await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = 'Viewer'`, [companyId, viewerId]);
    const v = new Client();
    await v.post('/v1/auth/login', { email: 'viewer@look.co.ke', password: 'Viewer password 2026!' });
    const s = await v.post('/v1/auth/mfa/setup');
    await v.post('/v1/auth/mfa/verify', { code: totp(s.body.secret, nowMs) });

    expect((await v.get(`${base()}/settings/look`)).body.primaryColor).toBe('#FF0000');
    expect((await v.get(`${base()}/logo`)).status).toBe(200);
    expect((await v.put(`${base()}/settings/look`, { warmth: 0 })).status).toBe(403);
    expect((await v.put(`${base()}/settings/logo`, { dataUrl: PNG })).status).toBe(403);
    expect((await v.put(`${base()}/settings/company`, { phone: '1' })).status).toBe(403);
    expect((await v.get(`${base()}/access`)).body.permissions).not.toContain('settings:edit');
    expect((await owner.get(`${base()}/access`)).body.permissions).toContain('settings:edit');
  });

  it('keeps another company out of this one\'s look and logo', async () => {
    const other = await onboard('owner@other-look.co.ke', 'Other Look Ltd');
    expect((await other.c.get(`${base()}/settings/look`)).status).toBe(404);
    expect((await other.c.get(`${base()}/logo`)).status).toBe(404);
    expect((await other.c.get(`/v1/companies/${other.companyId}/settings/look`)).body.primaryColor).toBe('#2D4BD8');
  });
});

describe('sessions', () => {
  it('lists signed-in devices and signs out the others', async () => {
    const { c, secret } = await onboard('sessions@look.co.ke', 'Sessions Ltd');
    nowMs += 31_000;
    const phone = new Client();
    await phone.req('POST', '/v1/auth/login', { email: 'sessions@look.co.ke', password: 'Nairobi rains in November' }, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604' });
    await phone.req('POST', '/v1/auth/mfa/verify', { code: totp(secret, nowMs) }, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604' });

    const list = (await c.get('/v1/me/sessions')).body;
    expect(list).toHaveLength(2);
    expect(list.find((s: { current: boolean }) => s.current).device).toBe('Safari on Mac');
    expect(list.find((s: { current: boolean }) => !s.current).device).toBe('Safari on iPhone or iPad');

    expect((await c.post('/v1/me/sessions/sign-out-others')).body.signedOut).toBeGreaterThanOrEqual(1);
    expect((await phone.get('/v1/me')).status).toBe(401);
    expect((await c.get('/v1/me')).status).toBe(200);
  });
});

describe('home', () => {
  it('lists Kenyan deadlines in date order', () => {
    expect(taxCalendar('2026-11-19', true).map((d) => [d.date, d.kind])).toEqual([
      ['2026-11-20', 'vat'],
      ['2026-12-09', 'payroll_tax'],
      // November's housing levy: the ninth working day of December.
      ['2026-12-11', 'housing_levy'],
      ['2026-12-20', 'vat'],
      ['2026-12-20', 'instalment_tax'],
    ]);
    expect(taxCalendar('2026-11-19', false).some((d) => d.kind === 'vat')).toBe(false);
  });

  it('summarises what needs attention, money coming in, cash and divisions', async () => {
    const { c, companyId } = await onboard('home@look.co.ke', 'Home Test Ltd');
    const base = `/v1/companies/${companyId}`;

    const empty = (await c.get(`${base}/home`)).body;
    expect(empty.setup).toMatchObject({ logo: false, kraPin: false, firstInvoice: false, firstPayment: false });
    expect(empty.receivables.total).toBe(0);
    expect(empty.attention).toEqual([]);

    const client = async (name: string, kraPin: string) => (await c.post(`${base}/clients`, { name, kraPin })).body.id as string;
    const savannah = await client('Savannah Telecom', 'P051200001A');
    const twiga = await client('Twiga Fresh', 'P051200002B');
    const tausi = await client('Tausi Hotels', 'P051200003C');
    const issue = (body: object) => c.post(`${base}/invoices`, body);
    const a = (await issue({ clientId: savannah, issueDate: '2026-10-20', dueDate: '2026-11-07', lines: [{ description: 'Support', net: 5_000_000, vat: 'standard', division: 'Managed Services' }] })).body;
    const b = (await issue({ clientId: twiga, issueDate: '2026-11-10', dueDate: '2026-11-21', lines: [{ description: 'Website', net: 3_000_000, vat: 'standard', account: '4010', division: 'Digital' }] })).body;
    await issue({ clientId: tausi, issueDate: '2026-11-12', lines: [{ description: 'Security review', net: 2_000_000, vat: 'standard', division: 'Cybersecurity' }] });
    await c.post(`${base}/invoices/${b.id}/receipts`, { date: '2026-11-15', channel: 'mpesa', amount: 1_000_000, reference: 'QFT1', requestKey: randomUUID() });

    const h = (await c.get(`${base}/home`)).body;
    expect(h.today).toBe('2026-11-19');
    expect(h.receivables).toMatchObject({ total: 5_800_000 + 2_480_000 + 2_320_000, overdue: 5_800_000, count: 3 });
    expect(h.receivables.invoices[0]).toMatchObject({ number: a.number, daysToDue: -12 });
    expect(h.attention.map((x: { kind: string }) => x.kind)).toEqual(['overdue', 'due_soon', 'vat_return']);
    expect(h.attention[0]).toMatchObject({ count: 1, amount: 5_800_000 });
    expect(h.attention[2]).toMatchObject({ dueDate: '2026-12-20', amount: 480_000 + 320_000 });
    expect(h.cash.today).toBe(1_000_000);
    expect(h.cash.forecast.at(-1).balance).toBe(1_000_000 + 2_480_000 + 2_320_000);
    expect(h.flow).toMatchObject({ invoiced: 3_480_000 + 2_320_000, paid: 1_000_000 });
    expect(h.divisions.rows.map((r: { name: string }) => r.name)).toEqual(['Digital', 'Cybersecurity', 'Managed Services']);
    expect(h.divisions.rows[2]).toMatchObject({ amount: 0, lastMonth: 5_000_000 });
    expect(h.setup).toMatchObject({ firstInvoice: true, firstPayment: true });
    expect(h.recent[0].type).toBe('payment.received');
    expect(h.recent[0].client).toBe('Twiga Fresh');
  });
});
