import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, GLIMPSE_PER_MINUTE, REPORTS_PER_MINUTE, SESSION_COOKIE, UPLOAD_ROUTES, UPLOADS_PER_MINUTE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';

// Gate 1, A3: each person has so many uploads and reports a minute in each company. The limit is
// theirs alone (another person, or the same person in another company, is not held back), it can't
// be dodged by spelling the company id in capitals, and it comes back after a minute.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let nowMs = Date.parse('2026-12-10T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

// A 1×1 PNG: a logo the server accepts.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

type Method = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE';

class Client {
  cookie?: string;
  id = '';
  ip = `10.3.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: Method, url: string, body?: unknown) {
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
}

async function signedIn(c: Client, email: string, password: string) {
  await c.post('/v1/auth/login', { email, password });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  c.id = (await c.get('/v1/me')).body.id;
  return c;
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Owner', email, password: 'Nairobi rains in November' });
  await signedIn(c, email, 'Nairobi rains in November');
  return { c, companyId: signup.body.companyId as string };
}

/** A new person with a role in a company. */
async function member(companyId: string, email: string, role: string) {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [rows[0]!.id, await hashPassword('Team password 2026!', FAST)]);
  await join(companyId, rows[0]!.id, role);
  return signedIn(new Client(), email, 'Team password 2026!');
}

/** Someone who already has an account joins another company. */
const join = (companyId: string, userId: string, role: string) =>
  pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, userId, role]);

/** The same path with the company id in capitals: the database reads it as the same company. */
const shouted = (base: string) => base.replace(/[0-9a-f-]{36}/, (id) => id.toUpperCase());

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

describe('uploads: per person, per company, a minute', () => {
  let owner: Client;
  let brandManager: Client;
  let base: string;
  let otherBase: string;

  beforeAll(async () => {
    const a = await onboard('owner@uploads.co.ke', 'Uploads Ltd');
    owner = a.c;
    base = `/v1/companies/${a.companyId}`;
    // Someone else in the same company who may also change the brand.
    brandManager = await member(a.companyId, 'brand@uploads.co.ke', 'Accountant');
    expect((await owner.put(`${base}/settings/brand`, { brandManagerId: brandManager.id })).status).toBe(200);
    // The same owner is also the brand manager of a second company.
    const b = await onboard('owner@uploads2.co.ke', 'Uploads Two Ltd');
    otherBase = `/v1/companies/${b.companyId}`;
    await join(b.companyId, owner.id, 'Accountant');
    expect((await b.c.put(`${otherBase}/settings/brand`, { brandManagerId: owner.id })).status).toBe(200);
  });

  it('covers every route that takes an image', () => {
    for (const url of UPLOAD_ROUTES) expect(app.hasRoute({ method: 'PUT', url }), url).toBe(true);
    expect([...UPLOAD_ROUTES].sort()).toEqual([
      '/v1/companies/:companyId/settings/background',
      '/v1/companies/:companyId/settings/letterhead',
      '/v1/companies/:companyId/settings/logo',
    ]);
  });

  it('counts logo, letterhead and background together, refused or not, then answers 429', async () => {
    // A good logo, a letterhead that isn't A4 and a background that isn't a JPEG: all count, as each
    // is counted when it arrives, before its body is read.
    const sent = [
      ...Array.from({ length: 4 }, () => owner.put(`${base}/settings/logo`, { dataUrl: PNG })),
      ...Array.from({ length: 3 }, () => owner.put(`${base}/settings/letterhead`, { first: 'not an image' })),
      ...Array.from({ length: 3 }, () => owner.put(`${base}/settings/background`, { dataUrl: 'not an image' })),
    ];
    expect(sent).toHaveLength(UPLOADS_PER_MINUTE);
    const statuses = [];
    for (const s of sent) statuses.push((await s).status);
    expect(statuses.slice(0, 4)).toEqual([200, 200, 200, 200]);
    expect(statuses.every((s) => s !== 429)).toBe(true);

    for (const path of ['logo', 'letterhead', 'background']) {
      const over = await owner.put(`${base}/settings/${path}`, { dataUrl: PNG });
      expect(over.status, path).toBe(429);
      expect(over.body.error).toEqual({ code: 'TOO_MANY_REQUESTS', message: 'That’s a lot of uploads in one minute. Wait a minute and try again.' });
    }
    // The company id in capitals is the same company: the same count.
    expect((await owner.put(`${shouted(base)}/settings/logo`, { dataUrl: PNG })).status).toBe(429);
  });

  it('holds back only that person in that company', async () => {
    // Someone else in the same company.
    expect((await brandManager.put(`${base}/settings/logo`, { dataUrl: PNG })).status).toBe(200);
    // The same person in another company.
    expect((await owner.put(`${otherBase}/settings/logo`, { dataUrl: PNG })).status).toBe(200);
    // Removing an image, reading one, and reports are not uploads.
    expect((await owner.req('DELETE', `${base}/settings/logo`)).status).toBe(200);
    expect((await owner.get(`${base}/settings/look`)).status).toBe(200);
    expect((await owner.get(`${base}/reports/aged-receivables`)).status).toBe(200);
  });

  it('refuses someone not signed in as before, without counting them', async () => {
    const stranger = new Client();
    for (let i = 0; i <= UPLOADS_PER_MINUTE; i++) expect((await stranger.put(`${base}/settings/logo`, { dataUrl: PNG })).status).toBe(401);
  });

  it('comes back after a minute', async () => {
    nowMs += 61_000;
    expect((await owner.put(`${base}/settings/logo`, { dataUrl: PNG })).status).toBe(200);
  });
});

describe('reports: per person, per company, a minute', () => {
  let owner: Client;
  let accountant: Client;
  let base: string;
  let otherBase: string;
  const reports = [
    'trial-balance', 'accounts/1010', 'profit-and-loss', 'aged-receivables',
    'balance-sheet', 'cash-flow', 'vat', 'withholding',
  ];

  beforeAll(async () => {
    const a = await onboard('owner@reports.co.ke', 'Reports Ltd');
    owner = a.c;
    base = `/v1/companies/${a.companyId}`;
    accountant = await member(a.companyId, 'accountant@reports.co.ke', 'Accountant');
    const b = await onboard('owner@reports2.co.ke', 'Reports Two Ltd');
    otherBase = `/v1/companies/${b.companyId}`;
    await join(b.companyId, owner.id, 'Accountant');
  });

  it('counts every report together, then answers 429 for each of them', async () => {
    for (let i = 0; i < REPORTS_PER_MINUTE; i++) {
      const path = `${base}/reports/${reports[i % reports.length]}`;
      expect((await owner.get(path)).status, path).toBe(200);
    }
    for (const r of reports) {
      const over = await owner.get(`${base}/reports/${r}`);
      expect(over.status, r).toBe(429);
      expect(over.body.error).toEqual({ code: 'TOO_MANY_REQUESTS', message: 'You’ve opened a lot of reports in the last minute. Wait a minute and try again.' });
      // HEAD runs the same handler, so it is counted and refused too.
      expect((await owner.req('HEAD', `${base}/reports/${r}`)).status, `HEAD ${r}`).toBe(429);
    }
    expect((await owner.get(`${shouted(base)}/reports/vat`)).status).toBe(429);
  });

  it('keeps the glimpse on its own count, and doesn’t count marking an account reviewed', async () => {
    expect((await owner.get(`${base}/reports/glimpse`)).status).toBe(200);
    expect((await owner.post(`${base}/reports/reviews`, { account: '1010', periodEnd: '2026-11-30' })).status).not.toBe(429);
  });

  it('holds back only that person in that company', async () => {
    expect((await accountant.get(`${base}/reports/profit-and-loss`)).status).toBe(200);
    expect((await owner.get(`${otherBase}/reports/profit-and-loss`)).status).toBe(200);
    // Pages that aren't reports are not held back.
    expect((await owner.get(`${base}/invoices/summary`)).status).toBe(200);
    expect((await owner.get(`${base}/home`)).status).toBe(200);
  });

  it('still refuses a company the person doesn’t belong to, and someone not signed in', async () => {
    expect((await accountant.get(`${otherBase}/reports/profit-and-loss`)).status).toBe(404);
    expect((await new Client().get(`${base}/reports/profit-and-loss`)).status).toBe(401);
  });

  it('comes back after a minute', async () => {
    nowMs += 61_000;
    expect((await owner.get(`${base}/reports/balance-sheet`)).status).toBe(200);
  });
});

describe('the report glimpse keeps its own limit', () => {
  it('allows the glimpse ' + GLIMPSE_PER_MINUTE + ' times a minute, apart from the other reports', async () => {
    const { c, companyId } = await onboard('owner@glimpses.co.ke', 'Glimpses Ltd');
    const base = `/v1/companies/${companyId}`;
    for (let i = 0; i < GLIMPSE_PER_MINUTE; i++) expect((await c.get(`${base}/reports/glimpse`)).status).toBe(200);
    expect((await c.get(`${base}/reports/glimpse`)).status).toBe(429);
    expect((await c.get(`${shouted(base)}/reports/glimpse`)).status).toBe(429);
    // The other reports have their own count.
    expect((await c.get(`${base}/reports/vat`)).status).toBe(200);
  });
});
