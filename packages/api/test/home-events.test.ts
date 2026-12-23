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
import { EVENTS, type EventCode } from '../src/services/events.js';
import { SYSTEM_ROLES } from '../src/services/permissions.js';
import { NEWS, newsLine, type NewsItem } from '@/lib/news';

// The events Home sends, for every role: only of areas the role may view, and with no more than the
// page draws. The click-through of 23 Dec 2026 found asset costs in every role's answer.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-23T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let companyId: string;
let owner: string;

const get = async (cookie: string, url: string) => (await app.inject({ method: 'GET', url, headers: { cookie: `${SESSION_COOKIE}=${cookie}` } })).json();
async function post(url: string, payload: object, cookie?: string) {
  const res = await app.inject({ method: 'POST', url, payload, headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
  if (res.statusCode >= 400) throw new Error(`${url} answered ${res.statusCode}: ${res.body}`);
  return { body: res.json(), cookie: res.cookies.find((c) => c.name === SESSION_COOKIE)?.value || cookie! };
}
async function signIn(email: string, password: string) {
  const a = await post('/v1/auth/login', { email, password });
  const setup = await post('/v1/auth/mfa/setup', {}, a.cookie);
  return (await post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) }, setup.cookie)).cookie;
}
async function member(name: string, roleId: string) {
  const email = `${name.toLowerCase().replace(/\W/g, '')}@radd.co.ke`;
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $1) returning id`, [email]);
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [rows[0]!.id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [companyId, rows[0]!.id, roleId]);
  return signIn(email, 'Team password 2026!');
}

/** What the services record with each event: every private figure is a number no page should send. */
const PRIVATE = 98_765_432;
const RECORDED: Record<EventCode, Record<string, unknown>[]> = {
  'invoice.issued': [{ number: 'INV-2026-0001', gross: PRIVATE, client: 'Mto Water', clientCode: 'CL-26-0001' }],
  'payment.received': [{ invoice: 'INV-2026-0001', client: 'Mto Water', amount: 5_800_000, channel: 'mpesa', match: 'full', reference: 'SECRETREF1', number: 'RCT-2026-0001', arrival: 'x', moneyAccount: 'y' }],
  'payment.reversed': [{ invoice: 'INV-2026-0001', client: 'Mto Water', amount: 5_800_000, channel: 'mpesa', reference: 'SECRETREF1', number: 'RCT-2026-0001', reason: 'Typed twice', entry: 'z' }],
  'asset.added': [
    { tag: 'AST-0001', name: 'Dell laptop', cost: PRIVATE, accumulated: PRIVATE, asAt: '2026-12-01', posted: true, category: 'Computers' },
    { bill: 'BILL-1', line: 1, cost: PRIVATE, assets: ['AST-0002', 'AST-0003'], category: 'Computers', movedFrom: '5010', to: '1500' },
  ],
  'asset.depreciated': [{ month: '2026-11', total: PRIVATE, assets: 8, posted: true }],
  'asset.disposed': [{ tag: 'AST-0001', kind: 'sale', date: '2026-12-20', proceeds: PRIVATE, bookValue: PRIVATE, gain: PRIVATE, catchUp: PRIVATE, requestedBy: 'someone' }],
};
const MODULE: Record<string, string> = { invoice: 'invoices', payment: 'payments', asset: 'assets' };
/** The only details each event may carry, beside its code, time and record. */
const ALLOWED: Record<EventCode, string[]> = {
  'invoice.issued': ['number', 'client'],
  'payment.received': ['client', 'invoice', 'channel', 'amount', 'receipt'],
  'payment.reversed': ['invoice', 'amount'],
  'asset.added': ['tag', 'name', 'count'],
  'asset.depreciated': ['month'],
  'asset.disposed': ['tag', 'kind'],
};
const add = (type: string, payload: object, minutesAgo: number) =>
  pg.query(`insert into activity_events (company_id, type, subject_type, subject_id, payload, occurred_at) values ($1, $2, 'test', gen_random_uuid()::text, $3::jsonb, $4)`,
    [companyId, type, JSON.stringify(payload), new Date(nowMs - minutesAgo * 60_000).toISOString()]);

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST }));
  await app.ready();
  await post('/v1/signup', { companyName: 'RADD Limited', plan: 'business', ownerName: 'Ian Owner', email: 'ian@radd.co.ke', password: 'Nairobi rains in November' });
  owner = await signIn('ian@radd.co.ke', 'Nairobi rains in November');
  companyId = (await get(owner, '/v1/me')).companies[0].id;
  let minutes = 60;
  for (const [type, all] of Object.entries(RECORDED)) for (const p of all) await add(type, p, minutes--);
  // Events of a module nobody has decided about yet, and an area whose name only begins like one that is allowed.
  for (const type of ['payroll.approved', 'assets.valued', 'invoices.exported', 'asset.revalued', 'nodot', 'constructor.made']) await add(type, { cost: PRIVATE, name: 'Secret' }, 1);
});
afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('the events Home sends', () => {
  it.each(SYSTEM_ROLES.map((r) => r.name))('%s: only areas the role may view, with no private figure', async (name) => {
    const { rows } = await pg.query<{ id: string }>(`select id from roles where company_id = $1 and name = $2`, [companyId, name]);
    const cookie = name === 'Owner' ? owner : await member(name, rows[0]!.id);
    const home = await get(cookie, `/v1/companies/${companyId}/home`);
    const views = new Set(SYSTEM_ROLES.find((r) => r.name === name)!.grants.filter(([, a]) => a === 'view').map(([m]) => m as string));
    const codes = [...new Set((home.recent as NewsItem[]).map((e) => e.type))].sort();
    expect(codes).toEqual(Object.keys(RECORDED).filter((t) => views.has(MODULE[t.split('.')[0]!]!)).sort());
    for (const { type, at, subjectId, ...detail } of home.recent as NewsItem[]) {
      expect([at, subjectId].every((v) => typeof v === 'string')).toBe(true);
      expect(ALLOWED[type as EventCode], type).toEqual(expect.arrayContaining(Object.keys(detail)));
    }
    expect(JSON.stringify(home)).not.toMatch(/98765432|SECRETREF1|"(cost|accumulated|proceeds|gain|bookValue|catchUp|total_minor)"/);
  });

  it('a role that may see one area still gets eight of its events when newer ones of another area fill the list', async () => {
    for (let i = 0; i < 12; i++) await add('asset.depreciated', { month: '2026-10', total: PRIVATE }, 0);
    const { rows } = await pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, 'Sales desk') returning id`, [companyId]);
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'invoices', 'view')`, [companyId, rows[0]!.id]);
    const cookie = await member('desk', rows[0]!.id);
    const home = await get(cookie, `/v1/companies/${companyId}/home`);
    expect(home.recent.map((e: NewsItem) => e.type)).toEqual(['invoice.issued']);
  });
});

describe('the words Home shows for them', () => {
  it('there are words for every event code, and none for a code that does not exist', () => {
    expect(Object.keys(NEWS).sort()).toEqual(Object.keys(EVENTS).sort());
  });
  it('no line shows a program code, a gap or a missing value', () => {
    for (const [type, all] of Object.entries(RECORDED)) {
      for (const p of [...all, {}]) {
        const line = newsLine({ type, at: '', subjectId: 'id', ...EVENTS[type as EventCode](p) })!;
        expect(line.text, type).not.toMatch(/[a-z]\.[a-z]|undefined|null|NaN| {2}|_/);
        expect(line.text.length).toBeGreaterThan(8);
      }
    }
    expect(newsLine({ type: 'asset.revalued', at: '', subjectId: 'id' })).toBeNull();
    expect(newsLine({ type: 'constructor', at: '', subjectId: 'id' })).toBeNull();
  });
});

describe('an invoice’s own timeline', () => {
  it('tells of money received only to people who may see Money in, and sends only what the page draws', async () => {
    const client = (await post(`/v1/companies/${companyId}/clients`, { name: 'Mto Water', kraPin: 'P051234567X' }, owner)).body;
    const invoice = (await post(`/v1/companies/${companyId}/invoices`, { clientId: client.id, issueDate: '2026-12-20', termsDays: 30, lines: [{ description: 'Support', quantity: 1, unitPrice: 5_000_000, vat: 'standard', account: '4000' }] }, owner)).body;
    await post(`/v1/companies/${companyId}/invoices/${invoice.id}/receipts`, { date: '2026-12-21', channel: 'mpesa', amount: 5_800_000, reference: 'SKLHOME001', requestKey: randomUUID() }, owner);
    const full = (await get(owner, `/v1/companies/${companyId}/invoices/${invoice.id}`)).timeline;
    expect(full.map((e: { kind: string }) => e.kind)).toEqual(['issued', 'paid']);
    expect(full[1].detail).toEqual({ amount: 5_800_000 });
    const cookie = await signInAgain('desk@radd.co.ke');
    const seen = await get(cookie, `/v1/companies/${companyId}/invoices/${invoice.id}`);
    expect(seen.timeline.map((e: { kind: string }) => e.kind)).toEqual(['issued']);
    expect(JSON.stringify(seen)).not.toContain('SKLHOME001');
  });
});

/** A person who has already set up their authenticator: their secret is new each run, so the step is reset first. */
async function signInAgain(email: string) {
  await pg.query(`delete from user_mfa where user_id = (select id from users where email = $1)`, [email]).catch(() => undefined);
  return signIn(email, 'Team password 2026!');
}
