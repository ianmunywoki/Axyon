import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
import { phoneKey } from '../src/services/crm.js';
import { registerForVat } from './vat-kit.js';

// CRM: leads, deals and stages, activities, converting a lead to a client and a won deal to a quote.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-10T06:00:00Z'); // 09:00 in Nairobi, 10 December
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.7.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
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
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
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
let sales: Awaited<ReturnType<typeof member>>;
let accountant: Awaited<ReturnType<typeof member>>;
let viewer: Awaited<ReturnType<typeof member>>;
let nobody: Awaited<ReturnType<typeof member>>;
let crm: string;
let crmB: string;

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST }));
  await app.ready();
  A = await onboard('owner@crm-a.test', 'Pipeline A Ltd');
  B = await onboard('owner@crm-b.test', 'Pipeline B Ltd');
  crm = `/v1/companies/${A.companyId}/crm`;
  crmB = `/v1/companies/${B.companyId}/crm`;
  sales = await member(A.companyId, 'sales@crm-a.test', 'Sales');
  accountant = await member(A.companyId, 'accounts@crm-a.test', 'Accountant');
  viewer = await member(A.companyId, 'viewer@crm-a.test', 'Viewer');
  // This company's owner lets its Accountant and Viewer read the pipeline (Settings › Roles). Neither
  // standard role reads it by default since 17 Dec 2026; the Project manager does.
  await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'crm', 'view' from roles where company_id = $1 and name in ('Accountant', 'Viewer')`, [A.companyId]);
  // A custom role with no permissions at all.
  await pg.query(`insert into roles (company_id, name) values ($1, 'Visitor')`, [A.companyId]);
  nobody = await member(A.companyId, 'nobody@crm-a.test', 'Visitor');
}, 120_000);

afterAll(async () => {
  await app.close();
  await pg.close();
});

const stageId = async (name: string, base = crm, c = A.c) => {
  const s = (await c.get(`${base}/stages`)).body as { id: string; name: string }[];
  return s.find((x) => x.name === name)!.id;
};

describe('permissions', () => {
  it('gives the standard roles crm, and adds the Sales role', async () => {
    const access = async (c: Client) => ((await c.get(`/v1/companies/${A.companyId}/access`)).body.permissions as string[]).filter((p) => p.startsWith('crm:') || p.startsWith('clients:'));
    expect(await access(A.c)).toEqual(expect.arrayContaining(['crm:view', 'crm:create', 'crm:edit', 'crm:admin']));
    expect(await access(sales.c)).toEqual(['clients:create', 'clients:view', 'crm:create', 'crm:edit', 'crm:view']);
    expect((await access(accountant.c)).filter((p) => p.startsWith('crm:'))).toEqual(['crm:view']);
    expect((await access(viewer.c)).filter((p) => p.startsWith('crm:'))).toEqual(['crm:view']);
    const { rows } = await pg.query<{ is_system: boolean }>(`select is_system from roles where company_id = $1 and name = 'Sales'`, [A.companyId]);
    expect(rows[0]!.is_system).toBe(true);
  });

  it('refuses everything to a role without crm', async () => {
    for (const url of ['/pipeline', '/leads', '/stages', '/people', '/activities/due', '/leads/duplicates?email=a@b.co']) {
      expect((await nobody.c.get(`${crm}${url}`)).status, url).toBe(403);
    }
    expect((await nobody.c.post(`${crm}/leads`, { personName: 'X', source: 'other' })).status).toBe(403);
    expect((await nobody.c.post(`${crm}/deals`, { title: 'X', clientId: A.companyId })).status).toBe(403);
  });

  it('lets viewers and accountants look but not change', async () => {
    for (const who of [viewer, accountant]) {
      expect((await who.c.get(`${crm}/pipeline`)).status).toBe(200);
      expect((await who.c.get(`${crm}/leads`)).status).toBe(200);
      expect((await who.c.post(`${crm}/leads`, { personName: 'Looker', source: 'other' })).status).toBe(403);
      expect((await who.c.post(`${crm}/stages`, { name: 'Pilot', probability: 60 })).status).toBe(403);
    }
  });

  it('keeps stage editing for the owner', async () => {
    expect((await sales.c.post(`${crm}/stages`, { name: 'Pilot', probability: 60 })).status).toBe(403);
    expect((await sales.c.put(`${crm}/stages/${await stageId('New')}`, { name: 'Fresh' })).status).toBe(403);
  });

  it('needs a full sign-in', async () => {
    expect((await new Client().get(`${crm}/pipeline`)).status).toBe(401);
  });
});

describe('leads', () => {
  it('adds a lead with every field and lists it', async () => {
    const r = await sales.c.post(`${crm}/leads`, {
      personName: 'Akinyi Otieno', companyName: 'Lakeside Clinics', email: 'Akinyi@Lakeside.example', phone: '0712 345 678',
      source: 'referral', division: 'Cybersecurity', notes: 'Met at the CIO breakfast',
    });
    expect(r.status).toBe(201);
    expect(r.body.lead).toMatchObject({ name: 'Lakeside Clinics', email: 'akinyi@lakeside.example', source: 'referral', status: 'new', ownerId: sales.id, division: 'Cybersecurity' });
    expect(r.body.duplicates).toEqual([]);
    const list = await viewer.c.get(`${crm}/leads`);
    expect(list.body.map((l: { name: string }) => l.name)).toContain('Lakeside Clinics');
    expect((await viewer.c.get(`${crm}/leads?status=qualified`)).body).toEqual([]);
    expect((await viewer.c.get(`${crm}/leads?q=lakeside`)).body).toHaveLength(1);
  });

  it('warns about the same email or phone, and adds it when told to', async () => {
    const same = await sales.c.post(`${crm}/leads`, { personName: 'Someone else', email: 'akinyi@lakeside.example', source: 'website' });
    expect(same.status).toBe(409);
    expect(same.body.error.code).toBe('POSSIBLE_DUPLICATE');
    expect(same.body.error.details.duplicates[0]).toMatchObject({ kind: 'lead', name: 'Lakeside Clinics', match: 'email' });
    // The same number written another way.
    const phone = await sales.c.post(`${crm}/leads`, { personName: 'Front desk', phone: '+254 712-345-678', source: 'event' });
    expect(phone.status).toBe(409);
    expect(phone.body.error.details.duplicates[0].match).toBe('phone');
    const anyway = await sales.c.post(`${crm}/leads`, { personName: 'Front desk', phone: '+254 712-345-678', source: 'event', allowDuplicate: true });
    expect(anyway.status).toBe(201);
    expect(anyway.body.duplicates).toHaveLength(1);
    // Asked on its own, as the form does while typing.
    const check = await viewer.c.get(`${crm}/leads/duplicates?email=AKINYI@lakeside.example`);
    expect(check.body.duplicates[0]).toMatchObject({ kind: 'lead', match: 'email' });
    expect((await viewer.c.get(`${crm}/leads/duplicates?email=new@else.example`)).body.duplicates).toEqual([]);
    expect(phoneKey('0712 345 678')).toBe(phoneKey('+254712345678'));
    expect(phoneKey('12')).toBeNull();
  });

  it('warns when the email belongs to a client too', async () => {
    const cl = await A.c.post(`/v1/companies/${A.companyId}/clients`, { name: 'Savannah Foods', kraPin: 'P051111111A', email: 'buyer@savannah.example' });
    expect(cl.status).toBe(201);
    const r = await sales.c.post(`${crm}/leads`, { personName: 'Buyer', email: 'buyer@savannah.example', source: 'linkedin' });
    expect(r.status).toBe(409);
    expect(r.body.error.details.duplicates[0]).toMatchObject({ kind: 'client', code: cl.body.code, match: 'email' });
  });

  it('refuses bad input', async () => {
    const bad = async (body: object, code: string) => {
      const r = await sales.c.post(`${crm}/leads`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.code).toBe(code);
    };
    await bad({ source: 'website' }, 'INVALID_LEAD_NAME');
    await bad({ personName: 'A', source: 'billboard' }, 'INVALID_SOURCE');
    await bad({ personName: 'A', source: 'website', email: 'not-an-email' }, 'INVALID_EMAIL');
    await bad({ personName: 'A', source: 'website', phone: 'call me' }, 'INVALID_PHONE');
    await bad({ personName: 'A', source: 'website', status: 'won' }, 'INVALID_STATUS');
    await bad({ personName: 'A', source: 'website', status: 'disqualified', disqualifiedReason: 'x' }, 'INVALID_STATUS');
    await bad({ personName: 'A', source: 'website', ownerId: 'nope' }, 'INVALID_OWNER');
    await bad({ personName: 'A', source: 'website', ownerId: B.userId }, 'INVALID_OWNER');
    await bad({ personName: 'x'.repeat(121), source: 'website' }, 'TOO_LONG');
  });

  it('moves through the statuses; disqualifying needs a reason', async () => {
    const lead = (await sales.c.post(`${crm}/leads`, { personName: 'Brian Kip', source: 'website' })).body.lead;
    expect((await sales.c.put(`${crm}/leads/${lead.id}`, { status: 'contacted' })).body.lead.status).toBe('contacted');
    const noReason = await sales.c.put(`${crm}/leads/${lead.id}`, { status: 'disqualified' });
    expect(noReason.status).toBe(400);
    expect(noReason.body.error.code).toBe('REASON_REQUIRED');
    const dq = await sales.c.put(`${crm}/leads/${lead.id}`, { status: 'disqualified', disqualifiedReason: 'No budget this year' });
    expect(dq.body.lead).toMatchObject({ status: 'disqualified', disqualifiedReason: 'No budget this year' });
    // Back to qualified clears the reason.
    expect((await sales.c.put(`${crm}/leads/${lead.id}`, { status: 'qualified' })).body.lead.disqualifiedReason).toBeNull();
    expect((await viewer.c.put(`${crm}/leads/${lead.id}`, { status: 'new' })).status).toBe(403);
    expect((await sales.c.get(`${crm}/leads/not-a-uuid`)).status).toBe(404);
  });
});

describe('another company', () => {
  it('cannot see or touch company A', async () => {
    const lead = (await sales.c.post(`${crm}/leads`, { personName: 'Secret Lead', source: 'other', email: 'secret@a.example' })).body.lead;
    const deal = (await sales.c.post(`${crm}/deals`, { title: 'Secret deal', leadId: lead.id, value: 100_000 })).body;
    const act = (await sales.c.post(`${crm}/activities`, { kind: 'follow_up', subject: 'Ring back', leadId: lead.id, dueDate: '2026-12-10' })).body;
    // B's owner, in B's company, with A's ids.
    expect((await B.c.get(`${crmB}/leads/${lead.id}`)).status).toBe(404);
    expect((await B.c.put(`${crmB}/leads/${lead.id}`, { status: 'contacted' })).status).toBe(404);
    expect((await B.c.post(`${crmB}/leads/${lead.id}/convert`, { kraPin: 'P052222222B' })).status).toBe(404);
    expect((await B.c.get(`${crmB}/deals/${deal.id}`)).status).toBe(404);
    expect((await B.c.post(`${crmB}/deals/${deal.id}/move`, { stageId: await stageId('Won') })).status).toBe(404);
    expect((await B.c.post(`${crmB}/deals/${deal.id}/move`, { stageId: await stageId('Won', crmB, B.c) })).status).toBe(404);
    expect((await B.c.put(`${crmB}/activities/${act.id}`, { done: true })).status).toBe(404);
    expect((await B.c.post(`${crmB}/deals`, { title: 'Steal', leadId: lead.id })).body.error.code).toBe('INVALID_LEAD');
    expect((await B.c.post(`${crmB}/activities`, { kind: 'note', subject: 'x', dealId: deal.id })).body.error.code).toBe('ACTIVITY_TARGET');
    expect((await B.c.get(`${crmB}/leads/duplicates?email=secret@a.example`)).body.duplicates).toEqual([]);
    expect((await B.c.get(`${crmB}/pipeline`)).body.deals).toEqual([]);
    // B's owner asking for company A directly: not a member, so not found.
    expect((await B.c.get(`${crm}/pipeline`)).status).toBe(404);
    // A's stage used in B: refused.
    const r = await B.c.post(`${crmB}/deals`, { title: 'Mine', clientId: (await B.c.post(`/v1/companies/${B.companyId}/clients`, { name: 'B Client', kraPin: 'P053333333C' })).body.id, stageId: await stageId('New') });
    expect(r.body.error.code).toBe('INVALID_STAGE');
  });

  it('is held apart by the database too', async () => {
    const asA = (q: string, params: unknown[] = []) =>
      pg.transaction(async (tx) => {
        await tx.query('set local role axyon_app');
        await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [A.companyId, A.userId]);
        return tx.query(q, params);
      });
    const { rows: before } = await pg.query<{ n: number }>(`select count(*)::int as n from crm_leads where company_id = $1`, [B.companyId]);
    await pg.query(`insert into crm_leads (company_id, person_name, source, owner_id, created_by) values ($1, 'B only', 'other', $2, $2)`, [B.companyId, B.userId]);
    for (const t of ['crm_leads', 'crm_deals', 'crm_stages', 'crm_activities']) {
      const { rows } = await asA(`select count(*)::int as n from ${t} where company_id = $1`, [B.companyId]);
      expect((rows[0] as { n: number }).n, t).toBe(0);
    }
    expect(before[0]!.n).toBe(0);
    await expect(asA(`insert into crm_leads (company_id, person_name, source, owner_id, created_by) values ($1, 'Into B', 'other', $2, $2)`, [B.companyId, B.userId]))
      .rejects.toThrow(/row-level security/);
    await expect(asA(`delete from crm_leads`)).rejects.toThrow(/permission denied/);
    await expect(asA(`update crm_deals set created_by = $1`, [A.userId])).rejects.toThrow(/permission denied/);
  });
});

describe('deals and stages', () => {
  let client: { id: string; code: string };
  let dealId: string;

  it('starts every company with the six default stages', async () => {
    const s = (await viewer.c.get(`${crm}/stages`)).body;
    expect(s.map((x: { name: string; probability: number }) => [x.name, x.probability])).toEqual([
      ['New', 10], ['Qualified', 25], ['Proposal sent', 50], ['Negotiation', 75], ['Won', 100], ['Lost', 0],
    ]);
  });

  it('adds a deal for a client in the first stage, and refuses bad input', async () => {
    client = (await A.c.post(`/v1/companies/${A.companyId}/clients`, { name: 'Coastline Shipping', kraPin: 'P054444444D' })).body;
    const r = await sales.c.post(`${crm}/deals`, { title: 'Managed SOC, year one', clientId: client.id, value: 1_200_000_00, expectedClose: '2027-01-31', division: 'Cybersecurity' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ title: 'Managed SOC, year one', value: 1_200_000_00, weighted: 120_000_00, stage: { name: 'New' }, with: 'Coastline Shipping', ownerId: sales.id });
    dealId = r.body.id;
    const bad = async (body: object, code: string) => {
      const x = await sales.c.post(`${crm}/deals`, body);
      expect(x.status, JSON.stringify(body)).toBe(400);
      expect(x.body.error.code).toBe(code);
    };
    await bad({ clientId: client.id }, 'INVALID_TITLE');
    await bad({ title: 'No one' }, 'DEAL_PARTY_REQUIRED');
    await bad({ title: 'Minus', clientId: client.id, value: -5 }, 'INVALID_AMOUNT');
    await bad({ title: 'Cents', clientId: client.id, value: 10.5 }, 'INVALID_AMOUNT');
    await bad({ title: 'Text', clientId: client.id, value: '100' }, 'INVALID_AMOUNT');
    await bad({ title: 'Date', clientId: client.id, expectedClose: '2027-02-30' }, 'INVALID_DATE');
    await bad({ title: 'Stage', clientId: client.id, stageId: '00000000-0000-4000-8000-000000000000' }, 'INVALID_STAGE');
    await bad({ title: 'Client', clientId: 'x' }, 'INVALID_CLIENT');
    await bad({ title: 'Lost', clientId: client.id, stageId: await stageId('Lost') }, 'REASON_REQUIRED');
    await bad({ title: 'Owner', clientId: client.id, ownerId: B.userId }, 'INVALID_OWNER');
  });

  it('moves between stages, with totals per stage and a weighted total', async () => {
    const proposal = await stageId('Proposal sent');
    const m = await sales.c.post(`${crm}/deals/${dealId}/move`, { stageId: proposal });
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ stage: { name: 'Proposal sent', probability: 50 }, weighted: 600_000_00, closedAt: null });
    await sales.c.post(`${crm}/deals`, { title: 'Pen test', clientId: client.id, value: 300_000_00, stageId: proposal });
    const p = (await viewer.c.get(`${crm}/pipeline`)).body;
    const t = p.totals.find((x: { stageId: string }) => x.stageId === proposal);
    expect(t).toMatchObject({ count: 2, value: 1_500_000_00, weighted: 750_000_00 });
    expect(p.open.weighted).toBeGreaterThanOrEqual(750_000_00);
    expect((await viewer.c.post(`${crm}/deals/${dealId}/move`, { stageId: proposal })).status).toBe(403);
    expect((await sales.c.post(`${crm}/deals/${dealId}/move`, { stageId: 'nope' })).body.error.code).toBe('INVALID_STAGE');
  });

  it('records won and lost; lost needs a reason; reopening clears both', async () => {
    const lost = await stageId('Lost');
    const noReason = await sales.c.post(`${crm}/deals/${dealId}/move`, { stageId: lost });
    expect(noReason.status).toBe(400);
    expect(noReason.body.error.code).toBe('REASON_REQUIRED');
    const l = await sales.c.post(`${crm}/deals/${dealId}/move`, { stageId: lost, lostReason: 'Went with the incumbent' });
    expect(l.body).toMatchObject({ stage: { outcome: 'lost' }, lostReason: 'Went with the incumbent', weighted: 0 });
    expect(l.body.closedAt).toBeTruthy();
    const reopened = await sales.c.post(`${crm}/deals/${dealId}/move`, { stageId: await stageId('Negotiation') });
    expect(reopened.body).toMatchObject({ lostReason: null, closedAt: null });
    const won = await sales.c.post(`${crm}/deals/${dealId}/move`, { stageId: await stageId('Won') });
    expect(won.body).toMatchObject({ stage: { outcome: 'won' }, weighted: 1_200_000_00 });
    expect(won.body.closedAt).toBeTruthy();
    const { rows } = await pg.query<{ action: string }>(`select action from audit_log where target_id = $1 order by id`, [dealId]);
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['crm.deal_created', 'crm.deal_moved', 'crm.deal_lost', 'crm.deal_won']));
  });

  it('edits a deal, but its stage only through Move', async () => {
    const r = await sales.c.put(`${crm}/deals/${dealId}`, { value: 1_250_000_00, notes: 'Signed scope' });
    expect(r.body).toMatchObject({ value: 1_250_000_00, notes: 'Signed scope' });
    expect((await sales.c.put(`${crm}/deals/${dealId}`, { stageId: await stageId('New') })).body.error.code).toBe('USE_MOVE');
    expect((await sales.c.put(`${crm}/deals/${dealId}`, { value: -1 })).status).toBe(400);
    expect((await accountant.c.put(`${crm}/deals/${dealId}`, { value: 1 })).status).toBe(403);
  });

  it('lets the owner edit, add, order and archive stages', async () => {
    const neg = await stageId('Negotiation');
    let s = (await A.c.put(`${crm}/stages/${neg}`, { name: 'Contract', probability: 80 })).body;
    expect(s.find((x: { id: string }) => x.id === neg)).toMatchObject({ name: 'Contract', probability: 80 });
    // Won and Lost keep their probability and can't be archived, but can be renamed.
    const won = await stageId('Won');
    expect((await A.c.put(`${crm}/stages/${won}`, { probability: 90 })).body.error.code).toBe('FIXED_PROBABILITY');
    expect((await A.c.put(`${crm}/stages/${won}`, { archived: true })).body.error.code).toBe('STAGE_REQUIRED');
    expect((await A.c.put(`${crm}/stages/${won}`, { name: 'Signed' })).status).toBe(200);
    expect((await A.c.put(`${crm}/stages/${won}`, { name: 'Won' })).status).toBe(200);
    // A new stage goes before Won.
    s = (await A.c.post(`${crm}/stages`, { name: 'Pilot', probability: 60 })).body;
    expect(s.filter((x: { archived: boolean }) => !x.archived).map((x: { name: string }) => x.name)).toEqual(['New', 'Qualified', 'Proposal sent', 'Contract', 'Pilot', 'Won', 'Lost']);
    expect((await A.c.post(`${crm}/stages`, { name: 'pilot', probability: 60 })).body.error.code).toBe('DUPLICATE_STAGE');
    expect((await A.c.post(`${crm}/stages`, { name: 'Bad', probability: 101 })).body.error.code).toBe('INVALID_PROBABILITY');
    expect((await A.c.post(`${crm}/stages`, { name: '', probability: 5 })).body.error.code).toBe('INVALID_STAGE');
    // Reorder the open stages.
    const open = s.filter((x: { outcome: string; archived: boolean }) => x.outcome === 'open' && !x.archived).map((x: { id: string }) => x.id);
    const reordered = [open[4], ...open.slice(0, 4)];
    s = (await A.c.put(`${crm}/stages/order`, { ids: reordered })).body;
    expect(s.filter((x: { archived: boolean }) => !x.archived).map((x: { name: string }) => x.name)).toEqual(['Pilot', 'New', 'Qualified', 'Proposal sent', 'Contract', 'Won', 'Lost']);
    expect((await A.c.put(`${crm}/stages/order`, { ids: open.slice(1) })).body.error.code).toBe('INVALID_ORDER');
    // A stage with deals in it can't be archived; an empty one can.
    const proposal = await stageId('Proposal sent');
    expect((await A.c.put(`${crm}/stages/${proposal}`, { archived: true })).body.error.code).toBe('STAGE_HAS_DEALS');
    const pilot = await stageId('Pilot');
    const arch = (await A.c.put(`${crm}/stages/${pilot}`, { archived: true })).body;
    expect(arch.find((x: { id: string }) => x.id === pilot).archived).toBe(true);
    expect((await viewer.c.get(`${crm}/pipeline`)).body.stages.map((x: { name: string }) => x.name)).not.toContain('Pilot');
    expect((await sales.c.post(`${crm}/deals`, { title: 'Into archived', clientId: client.id, stageId: pilot })).body.error.code).toBe('INVALID_STAGE');
  });

  it('starts a quote from a won deal, linked, with the deal client and value', async () => {
    const draftForSales = await sales.c.get(`${crm}/deals/${dealId}/quote-draft`);
    expect(draftForSales.status).toBe(403); // Sales can't make quotes: invoices create is not theirs.
    // Accountants can make quotes but not change deals.
    expect((await accountant.c.get(`${crm}/deals/${dealId}/quote-draft`)).status).toBe(403);
    expect((await accountant.c.post(`${crm}/deals/${dealId}/quote`, { issueDate: '2026-12-10', lines: [] })).status).toBe(403);
    const draft = await A.c.get(`${crm}/deals/${dealId}/quote-draft`);
    expect(draft.body).toMatchObject({ clientId: client.id, lines: [{ description: 'Managed SOC, year one', quantity: 1, rate: 1_250_000_00, vat: 'standard', division: 'Cybersecurity' }] });
    const other = (await A.c.post(`/v1/companies/${A.companyId}/clients`, { name: 'Someone Else', kraPin: 'P055555555E' })).body;
    const q = await A.c.post(`${crm}/deals/${dealId}/quote`, { clientId: other.id, issueDate: '2026-12-10', lines: draft.body.lines.map((l: object) => ({ ...l, account: '4010' })) });
    expect(q.status).toBe(201);
    expect(q.body.clientDetails.name).toBe('Coastline Shipping'); // always the deal's client
    expect(q.body.net).toBe(1_250_000_00);
    const deal = (await viewer.c.get(`${crm}/deals/${dealId}`)).body.deal;
    expect(deal.quote).toEqual({ id: q.body.id, number: q.body.number });
    // One quote per deal, and the deal stays won.
    expect((await A.c.post(`${crm}/deals/${dealId}/quote`, { issueDate: '2026-12-10', lines: draft.body.lines })).body.error.code).toBe('DEAL_HAS_QUOTE');
    expect((await A.c.post(`${crm}/deals/${dealId}/move`, { stageId: await stageId('New') })).body.error.code).toBe('DEAL_HAS_QUOTE');
    // A deal not won can't start a quote; nor can a viewer.
    const open = (await sales.c.post(`${crm}/deals`, { title: 'Open one', clientId: client.id })).body;
    expect((await A.c.get(`${crm}/deals/${open.id}/quote-draft`)).body.error.code).toBe('DEAL_NOT_WON');
    expect((await viewer.c.post(`${crm}/deals/${open.id}/quote`, {})).status).toBe(403);
    // Bad quote input is refused by the quote's own checks, and nothing is linked.
    await sales.c.post(`${crm}/deals/${open.id}/move`, { stageId: await stageId('Won') });
    expect((await A.c.post(`${crm}/deals/${open.id}/quote`, { issueDate: '2026-12-10', lines: [] })).body.error.code).toBe('INVALID_LINES');
    expect((await viewer.c.get(`${crm}/deals/${open.id}`)).body.deal.quote).toBeNull();
  });
});

describe('converting a lead to a client', () => {
  it('needs a qualified lead and the client rules, then links lead, client and deals', async () => {
    const lead = (await sales.c.post(`${crm}/leads`, { personName: 'Wanjiru Kamau', companyName: 'Highland Dairies', email: 'wk@highland.example', source: 'linkedin', division: 'Digital' })).body.lead;
    const deal = (await sales.c.post(`${crm}/deals`, { title: 'New website', leadId: lead.id, value: 450_000_00 })).body;
    expect(deal).toMatchObject({ client: null, with: 'Highland Dairies' });
    // A deal for a lead with no client can't start a quote.
    await sales.c.post(`${crm}/deals/${deal.id}/move`, { stageId: await stageId('Won') });
    expect((await A.c.get(`${crm}/deals/${deal.id}/quote-draft`)).body.error.code).toBe('CLIENT_REQUIRED');

    const notYet = await sales.c.post(`${crm}/leads/${lead.id}/convert`, { kraPin: 'P056666666F' });
    expect(notYet.status).toBe(409);
    expect(notYet.body.error.code).toBe('LEAD_NOT_QUALIFIED');
    await sales.c.put(`${crm}/leads/${lead.id}`, { status: 'qualified' });

    expect((await sales.c.post(`${crm}/leads/${lead.id}/convert`, {})).body.error.code).toBe('KRA_PIN_REQUIRED');
    expect((await sales.c.post(`${crm}/leads/${lead.id}/convert`, { kraPin: '12345' })).body.error.code).toBe('INVALID_KRA_PIN');
    expect((await sales.c.post(`${crm}/leads/${lead.id}/convert`, { kraPin: 'P051111111A' })).body.error.code).toBe('DUPLICATE_KRA_PIN');
    expect((await sales.c.post(`${crm}/leads/${lead.id}/convert`, { country: 'UG' })).body.error.code).toBe('TAX_ID_REQUIRED');
    expect((await viewer.c.post(`${crm}/leads/${lead.id}/convert`, { kraPin: 'P056666666F' })).status).toBe(403);
    // Accountants can create clients but not edit leads.
    expect((await accountant.c.post(`${crm}/leads/${lead.id}/convert`, { kraPin: 'P056666666F' })).status).toBe(403);

    const ok = await sales.c.post(`${crm}/leads/${lead.id}/convert`, { kraPin: 'p056666666f', paymentTermsDays: 14 });
    expect(ok.status).toBe(201);
    expect(ok.body.client).toMatchObject({ name: 'Highland Dairies', contactName: 'Wanjiru Kamau', email: 'wk@highland.example', kraPin: 'P056666666F', defaultDivision: 'Digital', paymentTermsDays: 14 });
    expect(ok.body.client.code).toMatch(/^CL-26-\d{4}$/);
    expect(ok.body.lead.client).toMatchObject({ id: ok.body.client.id, code: ok.body.client.code });
    expect((await viewer.c.get(`${crm}/deals/${deal.id}`)).body.deal.client.id).toBe(ok.body.client.id);
    // Now the won deal can start a quote.
    expect((await A.c.get(`${crm}/deals/${deal.id}/quote-draft`)).body.clientId).toBe(ok.body.client.id);

    expect((await sales.c.post(`${crm}/leads/${lead.id}/convert`, { kraPin: 'P057777777G' })).body.error.code).toBe('LEAD_CONVERTED');
    expect((await sales.c.put(`${crm}/leads/${lead.id}`, { status: 'disqualified', disqualifiedReason: 'x' })).body.error.code).toBe('LEAD_CONVERTED');
  });

  it('refuses a disqualified lead for new deals', async () => {
    const lead = (await sales.c.post(`${crm}/leads`, { personName: 'Cold Lead', source: 'other' })).body.lead;
    await sales.c.put(`${crm}/leads/${lead.id}`, { status: 'disqualified', disqualifiedReason: 'Out of scope' });
    expect((await sales.c.post(`${crm}/deals`, { title: 'Nope', leadId: lead.id })).body.error.code).toBe('LEAD_DISQUALIFIED');
    expect((await sales.c.post(`${crm}/leads/${lead.id}/convert`, { kraPin: 'P058888888H' })).body.error.code).toBe('LEAD_NOT_QUALIFIED');
  });
});

describe('activities', () => {
  it('logs calls and follow-ups on a lead or deal, and puts today’s on Home', async () => {
    const lead = (await sales.c.post(`${crm}/leads`, { personName: 'Otieno Juma', source: 'event' })).body.lead;
    const call = await sales.c.post(`${crm}/activities`, { kind: 'call', subject: 'Intro call', leadId: lead.id });
    expect(call.status).toBe(201);
    expect(call.body).toMatchObject({ kind: 'call', done: true, on: 'Otieno Juma' });
    const fu = await sales.c.post(`${crm}/activities`, { kind: 'follow_up', subject: 'Send case study', leadId: lead.id, dueDate: '2026-12-10' });
    expect(fu.body).toMatchObject({ done: false, dueDate: '2026-12-10', ownerId: sales.id });

    const bad = async (body: object, code: string) => {
      const r = await sales.c.post(`${crm}/activities`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.code).toBe(code);
    };
    await bad({ kind: 'email', subject: 'x', leadId: lead.id }, 'INVALID_KIND');
    await bad({ kind: 'note', subject: '', leadId: lead.id }, 'INVALID_SUBJECT');
    await bad({ kind: 'note', subject: 'x' }, 'ACTIVITY_TARGET');
    await bad({ kind: 'note', subject: 'x', leadId: lead.id, dealId: lead.id }, 'ACTIVITY_TARGET');
    await bad({ kind: 'follow_up', subject: 'x', leadId: lead.id }, 'DUE_DATE_REQUIRED');
    await bad({ kind: 'meeting', subject: 'x', leadId: lead.id, dueDate: 'tomorrow' }, 'INVALID_DATE');
    expect((await viewer.c.post(`${crm}/activities`, { kind: 'note', subject: 'x', leadId: lead.id })).status).toBe(403);

    const home = (await sales.c.get(`/v1/companies/${A.companyId}/home`)).body;
    expect(home.attention.find((a: { kind: string }) => a.kind === 'crm_followups')).toMatchObject({ count: 2, overdue: 0, tone: 'warning' }); // and the one from "another company"
    // Someone else's follow-ups are not on your Home.
    const ownerHome = (await A.c.get(`/v1/companies/${A.companyId}/home`)).body;
    expect(ownerHome.attention.find((a: { kind: string }) => a.kind === 'crm_followups')).toBeUndefined();
    // Nor for a role without crm.
    expect((await nobody.c.get(`/v1/companies/${A.companyId}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'crm_followups')).toBeUndefined();

    const due = (await sales.c.get(`${crm}/activities/due?mine=1`)).body;
    expect(due.map((a: { subject: string }) => a.subject)).toContain('Send case study');
    const done = await sales.c.put(`${crm}/activities/${fu.body.id}`, { done: true });
    expect(done.body.done).toBe(true);
    expect((await sales.c.put(`${crm}/activities/${fu.body.id}`, {})).body.error.code).toBe('INVALID_FIELD');
    expect((await viewer.c.put(`${crm}/activities/${fu.body.id}`, { done: false })).status).toBe(403);
    expect((await sales.c.get(`${crm}/leads/${lead.id}`)).body.activities).toHaveLength(2);
  });
});

describe('the migration, for companies already there', () => {
  it('adds crm to the standard roles and a Sales role, leaving a custom "Sales" role alone', async () => {
    const db = new PGlite();
    const all = migrations();
    for (const m of all.filter((x) => x.name < '0017')) await db.exec(m.sql);
    const mk = async (name: string) => {
      const { rows: w } = await db.query<{ id: string }>(`insert into workspaces (name) values ($1) returning id`, [name]);
      const { rows: s } = await db.query<{ id: string }>(`insert into subscriptions (workspace_id, plan, status, billing_email) values ($1, 'business', 'active', 'a@b.example') returning id`, [w[0]!.id]);
      const { rows: u } = await db.query<{ id: string }>(`insert into users (email, display_name) values ($1, 'Owner') returning id`, [`owner@${name.split(' ')[0]!.toLowerCase()}.example`]);
      const { rows: c } = await db.query<{ id: string }>(`insert into companies (workspace_id, subscription_id, legal_name, owner_user_id) values ($1, $2, $3, $4) returning id`, [w[0]!.id, s[0]!.id, name, u[0]!.id]);
      for (const r of ['Owner', 'Accountant', 'Viewer']) await db.query(`insert into roles (company_id, name, is_system) values ($1, $2, true)`, [c[0]!.id, r]);
      return c[0]!.id;
    };
    const one = await mk('One Ltd');
    const two = await mk('Two Ltd');
    await db.query(`insert into roles (company_id, name, is_system) values ($1, 'Sales', false)`, [two]);
    await db.exec(readFileSync(new URL('../../db/migrations/0017_crm.sql', import.meta.url), 'utf8'));
    const grants = async (company: string, role: string) =>
      (await db.query<{ g: string }>(`select rp.module || ':' || rp.action as g from role_permissions rp join roles r on r.id = rp.role_id where r.company_id = $1 and r.name = $2 order by 1`, [company, role])).rows.map((r) => r.g);
    expect((await grants(one, 'Owner')).filter((g) => g.startsWith('crm:'))).toHaveLength(7);
    expect(await grants(one, 'Accountant')).toEqual(['crm:view']);
    expect(await grants(one, 'Viewer')).toEqual(['crm:view']);
    expect(await grants(one, 'Sales')).toEqual(['clients:create', 'clients:view', 'crm:create', 'crm:edit', 'crm:view']);
    expect(await grants(two, 'Sales')).toEqual([]);
    const { rows } = await db.query<{ forced: boolean }>(`select relforcerowsecurity as forced from pg_class where relname = 'companies'`);
    expect(rows[0]!.forced).toBe(true);
    await db.close();
  });
});
