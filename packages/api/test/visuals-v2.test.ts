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

// What the round-2 visuals read from the API: each deal's age in its stage and its next step
// (Horizon and the board), and the last 30 days of money in by day and method (Arrivals).

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-17T06:00:00Z'); // 09:00 in Nairobi, 17 December
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.22.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) {
    const res = await app.inject({
      method,
      url,
      remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await registerForVat(pg, signup.body.companyId);
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  const companyId = signup.body.companyId as string;
  return { c, companyId, userId: signup.body.userId as string, base: `/v1/companies/${companyId}` };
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
  return { c, id };
}

let A: Awaited<ReturnType<typeof onboard>>;
let B: Awaited<ReturnType<typeof onboard>>;
let viewer: Awaited<ReturnType<typeof member>>;
let sales: Awaited<ReturnType<typeof member>>;
let employee: Awaited<ReturnType<typeof member>>;

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST }));
  await app.ready();
  A = await onboard('owner@visuals-a.test', 'Visuals A Ltd');
  B = await onboard('owner@visuals-b.test', 'Visuals B Ltd');
  viewer = await member(A.companyId, 'viewer@visuals-a.test', 'Viewer');
  // This company's owner lets its Viewer read the pipeline too (Settings › Roles); the standard
  // Viewer reads only the books since 17 Dec 2026.
  await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'crm', 'view' from roles where company_id = $1 and name = 'Viewer'`, [A.companyId]);
  sales = await member(A.companyId, 'sales@visuals-a.test', 'Sales');
  employee = await member(A.companyId, 'staff@visuals-a.test', 'Employee');
}, 120_000);

afterAll(async () => {
  await app.close();
  await pg.close();
});

const sinceOf = async (dealId: string) =>
  (await pg.query<{ s: string }>(`select to_json(stage_since)#>>'{}' as s from crm_deals where id = $1`, [dealId])).rows[0]!.s;
const setSince = (dealId: string, at: string) => pg.query(`update crm_deals set stage_since = $2::timestamptz where id = $1`, [dealId, at]);

describe('the pipeline: how long each deal has been in its stage, and its next step', () => {
  let crm: string;
  let stage: Record<string, string>;
  let clientId: string;

  beforeAll(async () => {
    crm = `${A.base}/crm`;
    const s = (await A.c.get(`${crm}/stages`)).body as { id: string; name: string }[];
    stage = Object.fromEntries(s.map((x) => [x.name, x.id]));
    clientId = (await A.c.post(`${A.base}/clients`, { name: 'Kisima Water Engineers', kraPin: 'P052200001A' })).body.id;
  });

  const newDeal = async (title: string, stageName = 'Qualified') =>
    (await A.c.post(`${crm}/deals`, { title, clientId, value: 3_200_000_00, expectedClose: '2027-01-06', stageId: stage[stageName] })).body as { id: string };
  const inPipeline = async (id: string, c = viewer.c) =>
    ((await c.get(`${crm}/pipeline`)).body.deals as { id: string; stageSince: string; daysInStage: number; nextDue: string | null }[]).find((d) => d.id === id)!;

  it('gives each deal when it reached its stage and the days since, counted in Kenyan days, and says when a deal has gone cold', async () => {
    const deal = await newDeal('Water telemetry dashboards');
    // Reached Proposal 41 days ago, late on a Nairobi evening (still that day in Kenya, the next in UTC terms is irrelevant).
    await setSince(deal.id, '2026-11-06T20:30:00Z'); // 23:30 on 6 Nov in Nairobi
    const p = (await viewer.c.get(`${crm}/pipeline`)).body;
    expect(p.stuckDays).toBe(30);
    const d = p.deals.find((x: { id: string }) => x.id === deal.id);
    expect(d.stageSince).toBe('2026-11-06T20:30:00+00:00');
    expect(d.daysInStage).toBe(41);
    expect(d.nextDue).toBeNull();
    // 21:30 UTC on 6 Nov is already 7 Nov in Nairobi: one day fewer.
    await setSince(deal.id, '2026-11-06T21:30:00Z');
    expect((await inPipeline(deal.id)).daysInStage).toBe(40);
    // The deal's own page carries the same.
    expect((await viewer.c.get(`${crm}/deals/${deal.id}`)).body.deal).toMatchObject({ daysInStage: 40, nextDue: null });
  });

  it('names the earliest follow-up still to do as the next step; done ones and undated notes do not count', async () => {
    const deal = await newDeal('Security monitoring, 12 months');
    expect((await inPipeline(deal.id)).nextDue).toBeNull();
    await A.c.post(`${crm}/activities`, { kind: 'note', subject: 'Asked for references', dealId: deal.id });
    const later = (await A.c.post(`${crm}/activities`, { kind: 'follow_up', subject: 'Send the revised proposal', dealId: deal.id, dueDate: '2026-12-30' })).body;
    const sooner = (await A.c.post(`${crm}/activities`, { kind: 'follow_up', subject: 'Confirm the demo slot', dealId: deal.id, dueDate: '2026-12-19' })).body;
    expect((await inPipeline(deal.id)).nextDue).toBe('2026-12-19');
    expect((await A.c.put(`${crm}/activities/${sooner.id}`, { done: true })).status).toBe(200);
    expect((await inPipeline(deal.id)).nextDue).toBe('2026-12-30');
    await A.c.put(`${crm}/activities/${later.id}`, { done: true });
    expect((await inPipeline(deal.id)).nextDue).toBeNull();
    // A follow-up on another deal is not this deal's next step.
    const other = await newDeal('Another deal');
    await A.c.post(`${crm}/activities`, { kind: 'follow_up', subject: 'Call back', dealId: other.id, dueDate: '2026-12-18' });
    expect((await inPipeline(deal.id)).nextDue).toBeNull();
    expect((await inPipeline(other.id)).nextDue).toBe('2026-12-18');
  });

  it('starts the clock again only when a deal changes stage', async () => {
    const deal = await newDeal('Penetration test and fixes');
    const old = '2026-10-01T06:00:00+00:00';
    await setSince(deal.id, old);
    // Editing the deal, or moving it to the stage it is already in, leaves the clock alone.
    expect((await sales.c.put(`${crm}/deals/${deal.id}`, { title: 'Penetration test, fixes and retest', value: 1_600_000_00 })).status).toBe(200);
    expect((await sales.c.post(`${crm}/deals/${deal.id}/move`, { stageId: stage.Qualified })).status).toBe(200);
    expect(await sinceOf(deal.id)).toBe(old);
    expect((await inPipeline(deal.id)).daysInStage).toBe(77);
    // A refused move changes nothing.
    expect((await viewer.c.post(`${crm}/deals/${deal.id}/move`, { stageId: stage.Negotiation })).status).toBe(403);
    expect((await sales.c.post(`${crm}/deals/${deal.id}/move`, { stageId: stage.Lost })).status).toBe(400);
    expect(await sinceOf(deal.id)).toBe(old);
    // A real move restarts it.
    expect((await sales.c.post(`${crm}/deals/${deal.id}/move`, { stageId: stage.Negotiation })).status).toBe(200);
    expect(await sinceOf(deal.id)).not.toBe(old);
    // Lost, then lost again with a better reason: the same stage, so the clock is kept.
    await sales.c.post(`${crm}/deals/${deal.id}/move`, { stageId: stage.Lost, lostReason: 'Went quiet' });
    await setSince(deal.id, old);
    expect((await sales.c.post(`${crm}/deals/${deal.id}/move`, { stageId: stage.Lost, lostReason: 'Chose another firm' })).status).toBe(200);
    expect(await sinceOf(deal.id)).toBe(old);
  });

  it('is for crm viewers only, and keeps each company to its own deals', async () => {
    const deal = await newDeal('Only for A');
    expect((await employee.c.get(`${crm}/pipeline`)).status).toBe(403);
    expect((await employee.c.get(`${crm}/deals/${deal.id}`)).status).toBe(403);
    // B sees its own (empty) pipeline, never A's, and can't read A's through its own address.
    const b = (await B.c.get(`${B.base}/crm/pipeline`)).body;
    expect(b.deals).toEqual([]);
    expect(b.stuckDays).toBe(30);
    expect((await B.c.get(`${crm}/pipeline`)).status).toBe(404);
    expect((await B.c.get(`${B.base}/crm/deals/${deal.id}`)).status).toBe(404);
    expect((await B.c.post(`${B.base}/crm/deals/${deal.id}/move`, { stageId: stage.Negotiation })).status).toBe(404);
  });

  it('lets the app role set stage_since only through its column grant, never another company’s', async () => {
    const deal = await newDeal('Held apart');
    const asB = (text: string, params: unknown[]) =>
      pg.transaction(async (tx) => {
        await tx.query('set local role axyon_app');
        await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [B.companyId, B.userId]);
        return tx.query(text, params);
      });
    const r = await asB(`update crm_deals set stage_since = now() - interval '90 days' where id = $1`, [deal.id]);
    expect(r.affectedRows ?? 0).toBe(0);
    const { rows } = await pg.query<{ ok: boolean }>(`select has_column_privilege('axyon_app', 'crm_deals', 'stage_since', 'UPDATE') as ok`);
    expect(rows[0]!.ok).toBe(true);
  });
});

describe('money in: the last 30 days by day and method', () => {
  let mfano: string;
  const line = (rate: number) => ({ description: 'Managed IT support', quantity: 1, rate, vat: 'standard', account: '4010' });
  const invoice = async (c: Client, base: string, clientId: string, rate: number, issueDate = '2026-11-01') =>
    (await c.post(`${base}/invoices`, { clientId, issueDate, termsDays: 30, lines: [line(rate)] })).body as { id: string; gross: number };
  const pay = (c: Client, base: string, invoiceId: string, date: string, channel: string, amount: number, reference = randomUUID().slice(0, 12).toUpperCase().replace(/-/g, 'X')) =>
    c.post(`${base}/invoices/${invoiceId}/receipts`, { date, channel, amount, reference, requestKey: randomUUID() });

  beforeAll(async () => {
    mfano = (await A.c.post(`${A.base}/clients`, { name: 'Mfano Logistics', kraPin: 'P052200002B' })).body.id;
  });

  it('adds up, day by day and method by method, to what came in over the last 30 days', async () => {
    const big = await invoice(A.c, A.base, mfano, 10_000_000_00, '2026-10-01');
    // Inside the window (18 Nov to 17 Dec, both counted): two on one day by different methods, two on another by M-Pesa.
    expect((await pay(A.c, A.base, big.id, '2026-12-09', 'bank', 203_000_00)).status).toBe(201);
    expect((await pay(A.c, A.base, big.id, '2026-12-09', 'mpesa', 115_000_00)).status).toBe(201);
    expect((await pay(A.c, A.base, big.id, '2026-12-15', 'mpesa', 40_000_00)).status).toBe(201);
    expect((await pay(A.c, A.base, big.id, '2026-12-15', 'mpesa', 20_000_00)).status).toBe(201);
    expect((await pay(A.c, A.base, big.id, '2026-11-18', 'wise', 60_000_00)).status).toBe(201);
    // Outside it: 31 days back.
    expect((await pay(A.c, A.base, big.id, '2026-11-17', 'bank', 99_000_00)).status).toBe(201);
    // Reversed: never counted.
    const wrong = await pay(A.c, A.base, big.id, '2026-12-16', 'bank', 7_000_00);
    expect((await A.c.post(`${A.base}/receipts/${wrong.body.receiptId}/reversal`, { reason: 'Typed against the wrong invoice' })).status).toBe(201);

    const list = (await viewer.c.get(`${A.base}/payments`)).body;
    expect(list.arrivals.from).toBe('2026-11-18');
    expect(list.arrivals.to).toBe('2026-12-17');
    expect(list.arrivals.byDay).toEqual([
      { date: '2026-11-18', channel: 'wise', amount: 60_000_00, count: 1 },
      { date: '2026-12-09', channel: 'bank', amount: 203_000_00, count: 1 },
      { date: '2026-12-09', channel: 'mpesa', amount: 115_000_00, count: 1 },
      { date: '2026-12-15', channel: 'mpesa', amount: 60_000_00, count: 2 },
    ]);
    const sum = list.arrivals.byDay.reduce((t: number, d: { amount: number }) => t + d.amount, 0);
    expect(sum).toBe(list.last30);
    expect(list.last30).toBe(438_000_00);
  });

  it('counts every payment, not only the ones a cut list shows', async () => {
    const list = (await A.c.get(`${A.base}/payments?limit=2`)).body;
    expect(list.items).toHaveLength(2);
    expect(list.truncated).toBe(true);
    expect(list.arrivals.byDay.reduce((t: number, d: { count: number }) => t + d.count, 0)).toBe(5);
    expect(list.arrivals.byDay.reduce((t: number, d: { amount: number }) => t + d.amount, 0)).toBe(list.last30);
  });

  it('is refused without payments view, and keeps each company to its own payments', async () => {
    expect((await sales.c.get(`${A.base}/payments`)).status).toBe(403);
    expect((await employee.c.get(`${A.base}/payments`)).status).toBe(403);
    expect((await B.c.get(`${A.base}/payments`)).status).toBe(404);
    const b = (await B.c.get(`${B.base}/payments`)).body;
    expect(b.arrivals).toEqual({ from: '2026-11-18', to: '2026-12-17', byDay: [] });
    expect(b.last30).toBe(0);
    // B's own payment shows in B's picture only.
    const bClient = (await B.c.post(`${B.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P052200003C' })).body.id;
    const inv = await invoice(B.c, B.base, bClient, 1_000_000_00);
    expect((await pay(B.c, B.base, inv.id, '2026-12-10', 'mpesa', 50_000_00)).status).toBe(201);
    expect((await B.c.get(`${B.base}/payments`)).body.arrivals.byDay).toEqual([{ date: '2026-12-10', channel: 'mpesa', amount: 50_000_00, count: 1 }]);
    expect((await A.c.get(`${A.base}/payments`)).body.arrivals.byDay.some((d: { date: string }) => d.date === '2026-12-10')).toBe(false);
  });
});

describe('claims waiting: the Waiting Line reads only what approvers may', () => {
  it('answers the waiting list to approvers only', async () => {
    expect((await viewer.c.get(`${A.base}/claims?scope=waiting`)).status).toBe(403);
    expect((await employee.c.get(`${A.base}/claims?scope=waiting`)).status).toBe(403);
    expect((await A.c.get(`${A.base}/claims?scope=waiting`)).status).toBe(200);
    expect((await B.c.get(`${A.base}/claims?scope=waiting`)).status).toBe(404);
  });
});
