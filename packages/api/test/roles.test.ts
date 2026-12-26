import { randomBytes } from 'node:crypto';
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
import { conflictsOf, SYSTEM_ROLES } from '../src/services/permissions.js';

// Settings › Roles (services/roles.ts, migration 0024): the company's owner alone changes what each
// role can do; the database refuses everyone else and any change to the Owner role; changes apply on
// the holder's next request; standard roles reset to the recommended setting; a role once held stays
// on record; the owner reviews access every 90 days. Also the separation-of-duties rule for paying a
// bill you recorded, and the owner's daily share of space for files.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-17T08:00:00Z');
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
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
  del = (url: string) => this.req('DELETE', url);
}

async function signIn(c: Client, email: string, password: string) {
  await c.post('/v1/auth/login', { email, password });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
}

async function member(companyId: string, email: string, role: string) {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await signIn(c, email, 'Team password 2026!');
  return { c, id };
}

/** Runs SQL as the app's database role, as a given person in a given company. */
async function asApp<T>(companyId: string, userId: string, fn: (q: (t: string, p?: unknown[]) => Promise<unknown>) => Promise<T>) {
  return pg.transaction(async (tx) => {
    await tx.query(`set local role axyon_app`);
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return fn((t, p) => tx.query(t, p as never[]));
  });
}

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

describe('roles', () => {
  const owner = new Client();
  let companyId: string;
  let ownerId: string;
  let base: string;
  let partner: Awaited<ReturnType<typeof member>>;
  let accountant: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  const roleId = async (name: string) => (await owner.get(`${base}/roles`)).body.roles.find((r: { name: string }) => r.name === name).id as string;

  beforeAll(async () => {
    const signup = await owner.post('/v1/signup', { companyName: 'Roles Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@roles.co.ke', password: 'Nairobi rains in November' });
    companyId = signup.body.companyId;
    ownerId = signup.body.userId;
    base = `/v1/companies/${companyId}`;
    await signIn(owner, 'ian@roles.co.ke', 'Nairobi rains in November');
    partner = await member(companyId, 'partner@roles.co.ke', 'Owner');
    accountant = await member(companyId, 'books@roles.co.ke', 'Accountant');
    viewer = await member(companyId, 'auditor@roles.co.ke', 'Viewer');
  });

  it('starts every company with the recommended roles, and shows them to the company owner alone', async () => {
    const list = await owner.get(`${base}/roles`);
    expect(list.status).toBe(200);
    expect(list.body.roles.map((r: { name: string }) => r.name).sort()).toEqual(SYSTEM_ROLES.map((r) => r.name).sort());
    for (const r of list.body.roles) {
      const rec = SYSTEM_ROLES.find((s) => s.name === r.name)!.grants.map(([m, a]) => `${m}:${a}`).sort();
      expect([...r.grants].sort(), r.name).toEqual(rec);
      expect(r.changed, r.name).toBe(false);
    }
    const ownerRole = list.body.roles.find((r: { name: string }) => r.name === 'Owner');
    expect(ownerRole).toMatchObject({ locked: true, conflicts: [], members: 2 });
    // The Accountant writes and approves vouchers (Axyon stops their own), and imports statements
    // and confirms payments, and credits invoices and records money in (two to watch).
    expect(list.body.roles.find((r: { name: string }) => r.name === 'Accountant').conflicts.map((c: { id: string; level: string }) => `${c.id} ${c.level}`))
      .toEqual(['approve-own-vouchers stopped', 'import-and-confirm watch', 'credit-and-receive watch']);
    expect(list.body.lastReview).toBeNull();
    // A partner holding the Owner role is not the company's owner; nor is anyone else.
    for (const who of [partner, accountant, viewer]) expect((await who.c.get(`${base}/roles`)).status).toBe(403);
    expect((await partner.c.put(`${base}/roles/${await roleId('Viewer')}`, { grants: ['crm:view'] })).status).toBe(403);
    expect((await partner.c.get(`${base}/access`)).body.permissions).not.toContain('roles:edit');
    expect((await owner.get(`${base}/access`)).body.permissions).toContain('roles:edit');
  });

  it('applies a change on the holder’s next request, and audits what was added and removed', async () => {
    const id = await roleId('Viewer');
    expect((await viewer.c.get(`${base}/crm/pipeline`)).status).toBe(403);
    const grants = [...SYSTEM_ROLES.find((r) => r.name === 'Viewer')!.grants.map(([m, a]) => `${m}:${a}`).filter((g) => g !== 'claims:view'), 'crm:view'];
    const saved = await owner.put(`${base}/roles/${id}`, { grants });
    expect(saved.status).toBe(200);
    expect(saved.body.changed).toBe(true);
    expect((await viewer.c.get(`${base}/crm/pipeline`)).status).toBe(200);
    expect((await viewer.c.get(`${base}/claims?scope=all`)).status).toBe(403);
    const { rows } = await pg.query<{ detail: { added: string[]; removed: string[] }; actor_id: string }>(
      `select detail, actor_id from audit_log where action = 'role.changed' and target_id = $1`, [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toMatchObject({ added: ['crm:view'], removed: ['claims:view'] });
    expect(rows[0]!.actor_id).toBe(ownerId);

    // Reset puts the recommended grants back.
    const reset = await owner.post(`${base}/roles/${id}/reset`);
    expect(reset.status).toBe(200);
    expect(reset.body.changed).toBe(false);
    expect((await viewer.c.get(`${base}/crm/pipeline`)).status).toBe(403);
  });

  it('refuses grants Axyon doesn’t offer, actions without seeing the area, and any change to Owner', async () => {
    const id = await roleId('Viewer');
    for (const grants of [['invoices:fly'], ['nothing:view'], ['invoices:view:all'], [42], 'invoices:view', ['users:admin'], ['invoices:export']]) {
      const r = await owner.put(`${base}/roles/${id}`, { grants });
      expect(r.status, JSON.stringify(grants)).toBe(400);
    }
    expect((await owner.put(`${base}/roles/${id}`, { grants: ['bills:approve'] })).body.error.code).toBe('INVALID_GRANTS');
    // The help desk, all five as the design has them, and the pair to watch: writing and publishing articles.
    expect((await owner.put(`${base}/roles/${id}`, { grants: ['desk:create'] })).body.error.message).toBe('A role that can do things in Help desk must also be able to see it');
    const desk = ['desk:admin', 'desk:approve', 'desk:create', 'desk:edit', 'desk:view'];
    const given = await owner.put(`${base}/roles/${id}`, { grants: desk });
    expect([given.status, given.body.grants, given.body.conflicts.map((c: { id: string; level: string }) => `${c.id} ${c.level}`)]).toEqual([200, desk, ['publish-own-articles watch']]);
    expect((await owner.put(`${base}/roles/${id}`, { grants: ['settings:edit'] })).status).toBe(200);
    await owner.post(`${base}/roles/${id}/reset`);

    const ownerRole = await roleId('Owner');
    expect((await owner.put(`${base}/roles/${ownerRole}`, { grants: ['invoices:view'] })).status).toBe(403);
    expect((await owner.post(`${base}/roles/${ownerRole}/reset`)).status).toBe(403);
    expect((await owner.del(`${base}/roles/${ownerRole}`)).status).toBe(400);
    // Standard roles keep their names and stay.
    expect((await owner.put(`${base}/roles/${id}`, { name: 'Auditor' })).body.error.code).toBe('INVALID_NAME');
    expect((await owner.del(`${base}/roles/${id}`)).body.error.code).toBe('STANDARD_ROLE');
  });

  it('keeps reserved grants a standard role holds when the owner edits it', async () => {
    const id = await roleId('Accountant');
    const editable = SYSTEM_ROLES.find((r) => r.name === 'Accountant')!.grants.map(([m, a]) => `${m}:${a}`)
      .filter((g) => !['invoices:export', 'bills:export', 'reports:export', 'claims:create', 'claims:edit'].includes(g));
    const r = await owner.put(`${base}/roles/${id}`, { grants: editable.filter((g) => g !== 'projects:view') });
    expect(r.body.grants).toEqual(expect.arrayContaining(['invoices:export', 'bills:export', 'reports:export']));
    expect(r.body.grants).not.toContain('projects:view');
    await owner.post(`${base}/roles/${id}/reset`);
  });

  it('adds the owner’s own roles, names them, and deletes one only if nobody ever held it', async () => {
    expect((await owner.post(`${base}/roles`, { name: 'owner' })).body.error.code).toBe('INVALID_NAME');
    expect((await owner.post(`${base}/roles`, { name: 'x' })).body.error.code).toBe('INVALID_NAME');
    expect((await owner.post(`${base}/roles`, { name: '<b>Boss</b>' })).body.error.code).toBe('INVALID_NAME');
    // Standard names, look-alikes and invisible characters are refused (review of PR 38, L2).
    for (const name of ['Viewer', 'accountant', '\u039fwner', 'Owner\u200b', 'Pay\u200broll', 'Caf\u00e9 staff']) {
      expect((await owner.post(`${base}/roles`, { name })).body.error.code, JSON.stringify(name)).toBe('INVALID_NAME');
    }
    expect((await accountant.c.post(`${base}/roles`, { name: 'Office manager' })).status).toBe(403);

    const made = await owner.post(`${base}/roles`, { name: 'Office  manager', copyFrom: await roleId('Purchases') });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ name: 'Office manager', isSystem: false, grants: ['bills:create', 'bills:view', 'inventory:view', 'purchasing:create', 'purchasing:view'], members: 0 });
    expect((await owner.post(`${base}/roles`, { name: 'Copy owner', copyFrom: await roleId('Owner') })).status).toBe(400);
    const renamed = await owner.put(`${base}/roles/${made.body.id}`, { name: 'Office admin', grants: ['bills:view', 'bills:create', 'pettycash:view', 'pettycash:create'] });
    expect(renamed.body).toMatchObject({ name: 'Office admin', grants: ['bills:create', 'bills:view', 'pettycash:create', 'pettycash:view'] });
    // One name per company, whatever the case.
    expect((await owner.post(`${base}/roles`, { name: 'office ADMIN' })).status).toBe(409);
    // Custom roles have no recommended setting.
    expect((await owner.post(`${base}/roles/${made.body.id}/reset`)).body.error.code).toBe('NOT_STANDARD');

    // Held now: refused. Held before (removed): stays on record.
    const clerk = await member(companyId, 'clerk@roles.co.ke', 'Office admin');
    expect((await owner.del(`${base}/roles/${made.body.id}`)).body.error.code).toBe('ROLE_IN_USE');
    expect((await clerk.c.get(`${base}/bills`)).status).toBe(200);
    expect((await owner.req('DELETE', `${base}/team/members/${clerk.id}`)).status).toBe(200);
    expect((await owner.del(`${base}/roles/${made.body.id}`)).body.error.code).toBe('ROLE_HAS_HISTORY');

    const spare = await owner.post(`${base}/roles`, { name: 'Spare' });
    expect(spare.body.grants).toEqual([]);
    const gone = await owner.del(`${base}/roles/${spare.body.id}`);
    expect(gone.body).toEqual({ id: spare.body.id, deleted: true });
    const { rows } = await pg.query(`select action from audit_log where target_id = $1 order by id`, [spare.body.id]);
    expect(rows.map((r) => (r as { action: string }).action)).toEqual(['role.created', 'role.deleted']);
  });

  it('is guarded by the database too: only the owner, and never the Owner role', async () => {
    const viewerRole = await roleId('Viewer');
    const ownerRole = await roleId('Owner');
    const refused = async (userId: string, sql: string, params: unknown[]) => {
      let code = '';
      try {
        await asApp(companyId, userId, (q) => q(sql, params));
      } catch (err) {
        code = (err as { code?: string }).code ?? 'error';
      }
      return code;
    };
    const add = `insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'crm', 'view')`;
    // The partner holds the Owner role and users:admin, but isn't the company's owner.
    expect(await refused(partner.id, add, [companyId, viewerRole])).toBe('42501');
    expect(await refused(accountant.id, `delete from role_permissions where role_id = $1`, [viewerRole])).toBe('42501');
    expect(await refused(accountant.id, `update roles set name = 'Anything' where id = $1`, [viewerRole])).toBe('42501');
    // The owner, straight to the database: not the Owner role, not a new "standard" role, not a standard name.
    expect(await refused(ownerId, `delete from role_permissions where role_id = $1 and module = 'invoices' and action = 'view'`, [ownerRole])).toBe('42501');
    expect(await refused(ownerId, `insert into roles (company_id, name, is_system) values ($1, 'Fake', true)`, [companyId])).toBe('42501');
    expect(await refused(ownerId, `insert into roles (company_id, name) values ($1, 'OWNER ')`, [companyId])).toBe('42501');
    expect(await refused(ownerId, `update roles set name = 'Auditor' where id = $1`, [viewerRole])).toBe('42501');
    expect(await refused(ownerId, `delete from roles where id = $1`, [viewerRole])).toBe('42501');
    // What the owner may do, the database allows.
    expect(await refused(ownerId, add, [companyId, viewerRole])).toBe('');
    await owner.post(`${base}/roles/${viewerRole}/reset`);

    // Who holds a role is guarded too (review of PR 38, M1): nobody takes the Owner role for
    // themselves, removes the owner, adds a membership, or gives a role beyond their own.
    const accRole = await roleId('Accountant');
    expect(await refused(accountant.id, `update memberships set role_id = $1 where user_id = $2`, [ownerRole, accountant.id])).toBe('42501');
    expect(await refused(partner.id, `update memberships set status = 'removed' where user_id = $1`, [ownerId])).toBe('42501');
    expect(await refused(partner.id, `insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [companyId, partner.id, accRole])).toBe('42501');
    expect(await refused(accountant.id, `update memberships set role_id = $1 where user_id = $2`, [accRole, viewer.id])).toBe('42501');
    // The partner holds users:edit and every grant, but only the company's owner gives the Owner role.
    expect(await refused(partner.id, `update memberships set role_id = $1 where user_id = $2`, [ownerRole, viewer.id])).toBe('42501');
    expect(await refused(partner.id, `update memberships set role_id = $1 where user_id = $2`, [accRole, viewer.id])).toBe('');
    expect(await refused(ownerId, `update memberships set role_id = $1 where user_id = $2`, [await roleId('Viewer'), viewer.id])).toBe('');
  });

  it('asks the owner to review access every 90 days once there is a team, and records the review', async () => {
    const attention = async () => ((await owner.get(`${base}/home`)).body.attention as { kind: string }[]).map((a) => a.kind);
    expect(await attention()).toContain('roles_review');
    expect((await accountant.c.get(`${base}/home`)).body.attention.map((a: { kind: string }) => a.kind)).not.toContain('roles_review');
    expect((await owner.post(`${base}/roles/review`, {})).body.error.code).toBe('CONFIRM');
    expect((await partner.c.post(`${base}/roles/review`, { confirm: true })).status).toBe(403);
    const done = await owner.post(`${base}/roles/review`, { confirm: true });
    expect(done.status).toBe(200);
    expect(done.body.lastReview).toMatchObject({ by: 'Ian Owner' });
    expect(await attention()).not.toContain('roles_review');
  });

  it('names the duties a set of grants joins', () => {
    expect(conflictsOf(['bills:create', 'bills:approve']).map((c) => c.id)).toEqual(['pay-own-bills']);
    expect(conflictsOf(['pettycash:admin']).map((c) => c.id)).toEqual(['approve-own-vouchers']);
    expect(conflictsOf(['payroll:create', 'payroll:approve', 'users:edit']).map((c) => c.level)).toEqual(['watch', 'privileged']);
    for (const r of SYSTEM_ROLES.filter((x) => !['Owner', 'Accountant'].includes(x.name))) {
      expect(conflictsOf(r.grants.map(([m, a]) => `${m}:${a}`)), r.name).toEqual([]);
    }
  });
});

describe('separation of duties on bills, and the daily share of space for files', () => {
  const owner = new Client();
  let base: string;
  let companyId: string;
  let ownerId: string;

  beforeAll(async () => {
    const signup = await owner.post('/v1/signup', { companyName: 'Duties Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@duties.co.ke', password: 'Nairobi rains in November' });
    companyId = signup.body.companyId;
    ownerId = signup.body.userId;
    base = `/v1/companies/${companyId}`;
    await signIn(owner, 'ian@duties.co.ke', 'Nairobi rains in November');
  });

  it('never lets whoever recorded a bill record paying it, unless they are the owner', async () => {
    const roles = (await owner.get(`${base}/roles`)).body.roles as { id: string; name: string; grants: string[] }[];
    const acc = roles.find((r) => r.name === 'Accountant')!;
    // The owner gives the Accountant payment approval.
    const editable = acc.grants.filter((g) => !['invoices:export', 'bills:export', 'reports:export', 'claims:create', 'claims:edit'].includes(g));
    expect((await owner.put(`${base}/roles/${acc.id}`, { grants: [...editable, 'bills:approve'] })).body.conflicts.map((c: { id: string }) => c.id))
      .toContain('pay-own-bills');
    const books = await member(companyId, 'books@duties.co.ke', 'Accountant');
    const supplier = (await owner.post(`${base}/suppliers`, { name: 'Westlands Towers', kraPin: 'P051112224K', defaultAccount: '6100' })).body.id;
    const bill = (lines: string) => ({ supplierId: supplier, billDate: '2026-11-01', supplierReference: lines, lines: [{ description: 'Rent', net: 1_000_000, vat: 'exempt' }] });
    const theirs = (await books.c.post(`${base}/bills`, bill('WT-1'))).body;
    const ours = (await owner.post(`${base}/bills`, bill('WT-2'))).body;
    const mine = (await owner.post(`${base}/bills`, bill('WT-3'))).body;

    const detail = await books.c.get(`${base}/bills/${theirs.id}`);
    expect(detail.body).toMatchObject({ canPay: false, recordedByYou: true });
    const refused = await books.c.post(`${base}/bills/${theirs.id}/payment`, { date: '2026-11-20', channel: 'bank' });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toContain('someone else');
    expect((await books.c.get(`${base}/bills/${ours.id}`)).body.canPay).toBe(true);
    expect((await books.c.post(`${base}/bills/${ours.id}/payment`, { date: '2026-11-20', channel: 'bank' })).status).toBe(201);
    // Someone else pays theirs; the owner may pay their own.
    expect((await owner.post(`${base}/bills/${theirs.id}/payment`, { date: '2026-11-20', channel: 'bank' })).status).toBe(201);
    expect((await owner.post(`${base}/bills/${mine.id}/payment`, { date: '2026-11-20', channel: 'bank' })).status).toBe(201);
    // The database says the same (review of PR 38, L5).
    const fourth = (await books.c.post(`${base}/bills`, bill('WT-4'))).body;
    const err = await asApp(companyId, books.id, (q) => q(
      `insert into bill_payments (id, company_id, bill_id, payment_date, channel, amount_minor, wht_minor, journal_entry_id, created_by)
       select gen_random_uuid(), $1, $2, '2026-11-20', 'bank', 1, 0, journal_entry_id, $3 from bill_payments limit 1`, [companyId, fourth.id, books.id]))
      .then(() => '', (e: { code?: string }) => e.code ?? 'error');
    expect(err).toBe('42501');
  });

  it('lets the owner alone set each person’s daily share, within 10 MB and the company’s space', async () => {
    const MB = 1024 * 1024;
    const space = await owner.get(`${base}/attachments/space`);
    expect(space.body).toMatchObject({ perPersonPerDay: 250 * MB, perPersonPerDayLimits: { min: 10 * MB, max: 2048 * MB, recommended: 250 * MB } });
    const books = await member(companyId, 'clerk@duties.co.ke', 'Accountant');
    expect((await books.c.put(`${base}/attachments/space/daily-share`, { bytes: 50 * MB })).status).toBe(403);
    for (const bytes of [5 * MB, 3000 * MB, '50', 20 * MB + 0.5, null]) {
      expect((await owner.put(`${base}/attachments/space/daily-share`, { bytes })).status, String(bytes)).toBe(400);
    }
    const set = await owner.put(`${base}/attachments/space/daily-share`, { bytes: 50 * MB });
    expect(set.body.perPersonPerDay).toBe(50 * MB);
    const { rows } = await pg.query(`select detail from audit_log where action = 'attachment.daily_share_changed'`);
    expect(rows).toEqual([{ detail: { from: 250 * MB, to: 50 * MB } }]);
    // The database: everyone reads it, only the owner writes it.
    const err = await asApp(companyId, books.id, (q) => q(`update file_space_policy set person_daily_bytes = 2147483648`))
      .then(() => 'none', (e: { code?: string }) => e.code ?? 'error');
    const { rows: after } = await pg.query<{ b: string }>(`select person_daily_bytes::text as b from file_space_policy where company_id = $1`, [companyId]);
    expect(err).toBe('42501');
    expect(after[0]!.b).toBe(String(50 * MB));
    expect(ownerId).toBeTruthy();
  });
});

describe('approval limits: proposed by one person, co-signed by another', () => {
  const owner = new Client();
  let base: string;
  let companyId: string;
  let ownerId: string;
  let books: Awaited<ReturnType<typeof member>>;
  let sales: Awaited<ReturnType<typeof member>>;
  const journal = (amount: number) => ({ date: '2026-12-10', memo: 'Year-end accrual', lines: [{ account: '6100', debit: amount }, { account: '6300', credit: amount }] });
  const audits = async (action: string) => (await pg.query(`select detail from audit_log where company_id = $1 and action = $2 order by id`, [companyId, action])).rows.map((r) => (r as { detail: Record<string, unknown> }).detail);

  beforeAll(async () => {
    const signup = await owner.post('/v1/signup', { companyName: 'Limits Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@limits.co.ke', password: 'Nairobi rains in November' });
    companyId = signup.body.companyId;
    ownerId = signup.body.userId;
    base = `/v1/companies/${companyId}`;
    await signIn(owner, 'ian@limits.co.ke', 'Nairobi rains in November');
    books = await member(companyId, 'books@limits.co.ke', 'Accountant');
    sales = await member(companyId, 'sales@limits.co.ke', 'Sales');
  });

  it('starts at KES 250,000, shown to whoever works with journals or limits', async () => {
    const l = await books.c.get(`${base}/approval-limits`);
    expect(l.body).toMatchObject({ limits: [{ key: 'journal', amount: 25_000_000, recommended: 25_000_000 }, { key: 'asset_capitalisation', amount: 500_000, recommended: 500_000 }, { key: 'petty_cash', amount: 500_000, recommended: 500_000 }, { key: 'bank_charge_kept', amount: 50_000, recommended: 50_000 }], pending: [], history: [], canPropose: true, canCosign: false });
    expect((await sales.c.get(`${base}/approval-limits`)).status).toBe(403);
    expect((await books.c.post(`${base}/journals`, journal(30_000_000))).status).toBe(202);
  });

  it('refuses bad proposals', async () => {
    const p = (body: unknown, key = 'journal') => books.c.post(`${base}/approval-limits/${key}/changes`, body);
    expect((await p({ amount: -1, reason: 'Lower' })).status).toBe(400);
    expect((await p({ amount: 10_000_000_001, reason: 'Higher' })).body.error.code).toBe('INVALID_AMOUNT');
    expect((await p({ amount: 25_000_000, reason: 'Same' })).body.error.code).toBe('NO_CHANGE');
    expect((await p({ amount: 30_000_000 })).body.error.code).toBe('INVALID_REASON');
    expect((await p({ amount: 30_000_000, reason: 'x' }, 'bills')).status).toBe(404);
    expect((await sales.c.post(`${base}/approval-limits/journal/changes`, { amount: 30_000_000, reason: 'More room' })).status).toBe(403);
  });

  it('waits for a second person: never the proposer; the proposer may withdraw, nobody else', async () => {
    const proposed = await books.c.post(`${base}/approval-limits/journal/changes`, { amount: 10_000_000, reason: 'Tighter control over December' });
    expect(proposed.status).toBe(201);
    const change = proposed.body.pending[0];
    expect(change).toMatchObject({ from: 25_000_000, to: 10_000_000, status: 'pending', mine: true, canDecide: false, canWithdraw: true });
    expect((await books.c.post(`${base}/approval-limits/journal/changes`, { amount: 5_000_000, reason: 'Even tighter' })).body.error.code).toBe('CHANGE_WAITING');
    // The Accountant can't co-sign; the owner can, but not withdraw someone else's.
    expect((await books.c.post(`${base}/approval-limits/changes/${change.id}/decision`, { approve: true })).status).toBe(403);
    expect((await owner.post(`${base}/approval-limits/changes/${change.id}/withdraw`)).status).toBe(403);
    // The owner is asked on Home; the proposer isn't.
    expect((await owner.get(`${base}/home`)).body.attention.map((a: { kind: string }) => a.kind)).toContain('limit_change_waiting');
    expect((await books.c.get(`${base}/home`)).body.attention.map((a: { kind: string }) => a.kind)).not.toContain('limit_change_waiting');
    expect((await books.c.post(`${base}/approval-limits/changes/${change.id}/withdraw`)).body.history[0]).toMatchObject({ status: 'withdrawn' });
    expect((await books.c.get(`${base}/approval-limits`)).body.limits[0].amount).toBe(25_000_000);

    // Declined: nothing changes.
    const again = (await books.c.post(`${base}/approval-limits/journal/changes`, { amount: 10_000_000, reason: 'Tighter control over December' })).body.pending[0];
    const declined = await owner.post(`${base}/approval-limits/changes/${again.id}/decision`, { approve: false, note: 'Not now' });
    expect(declined.body.history[0]).toMatchObject({ status: 'declined', decidedBy: 'Ian Owner', note: 'Not now' });
    expect(declined.body.limits[0].amount).toBe(25_000_000);
    expect((await owner.post(`${base}/approval-limits/changes/${again.id}/decision`, { approve: true })).body.error.code).toBe('ALREADY_DECIDED');
  });

  it('takes effect when co-signed, and journals follow the new limit at once', async () => {
    const id = (await books.c.post(`${base}/approval-limits/journal/changes`, { amount: 50_000_000, reason: 'Year-end accruals are larger' })).body.pending[0].id;
    const signed = await owner.post(`${base}/approval-limits/changes/${id}/decision`, { approve: true });
    expect(signed.status).toBe(200);
    expect(signed.body.limits[0].amount).toBe(50_000_000);
    expect(signed.body.history[0]).toMatchObject({ status: 'applied', proposedBy: 'books', decidedBy: 'Ian Owner', soleSigner: false });
    expect((await books.c.post(`${base}/journals`, journal(40_000_000))).status).toBe(201);
    expect((await books.c.post(`${base}/journals`, journal(50_000_000))).status).toBe(202);
    expect((await audits('limit.change_applied')).at(-1)).toMatchObject({ key: 'journal', from: 25_000_000, to: 50_000_000, proposedBy: books.id });
  });

  it('lets the owner change it alone only while nobody else can co-sign, and says so', async () => {
    // An AI agent holding the Owner role can't sign in, so it doesn't count as a co-signer (review L3).
    const { rows: agent } = await pg.query<{ id: string }>(`insert into users (email, display_name, is_agent) values ('bea@limits.co.ke', 'Bea', true) returning id`);
    await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = 'Owner'`, [companyId, agent[0]!.id]);
    const alone = await owner.post(`${base}/approval-limits/journal/changes`, { amount: 40_000_000, reason: 'Back down a little' });
    expect(alone.body.pending).toEqual([]);
    expect(alone.body.history[0]).toMatchObject({ status: 'applied', soleSigner: true, decidedBy: 'Ian Owner' });
    expect(alone.body.limits[0].amount).toBe(40_000_000);
    // A partner who can co-sign joins: now the owner's change waits for them.
    const partner = await member(companyId, 'partner@limits.co.ke', 'Owner');
    const waits = await owner.post(`${base}/approval-limits/journal/changes`, { amount: 45_000_000, reason: 'Round figure' });
    expect(waits.body.pending[0]).toMatchObject({ mine: true, status: 'pending' });
    expect((await owner.post(`${base}/approval-limits/changes/${waits.body.pending[0].id}/decision`, { approve: true })).status).toBe(403);
    expect((await partner.c.post(`${base}/approval-limits/changes/${waits.body.pending[0].id}/decision`, { approve: true })).body.limits[0].amount).toBe(45_000_000);
  });

  it('is guarded by the database: no limit without a co-signed change, no self-approval, no rewriting', async () => {
    const code = (userId: string, sql: string, params: unknown[] = []) =>
      asApp(companyId, userId, (q) => q(sql, params)).then(() => '', (e: { code?: string }) => e.code ?? 'error');
    expect(await code(ownerId, `update approval_limits set amount_minor = 1`)).toBe('42501');
    expect(await code(books.id, `insert into approval_limit_changes (id, company_id, key, from_minor, to_minor, reason, proposed_by, status, sole_signer, decided_by, decided_at)
      values (gen_random_uuid(), $1, 'journal', 1, 2, 'sneaky', $2, 'applied', true, $2, now())`, [companyId, books.id])).toBe('42501');
    const { rows } = await pg.query<{ id: string }>(`select id from approval_limit_changes where company_id = $1 and status = 'applied' limit 1`, [companyId]);
    expect(await code(ownerId, `update approval_limit_changes set to_minor = 1 where id = $1`, [rows[0]!.id])).toBe('42501');
    const id = (await books.c.post(`${base}/approval-limits/journal/changes`, { amount: 30_000_000, reason: 'Testing the guard' })).body.pending[0].id;
    expect(await code(books.id, `update approval_limit_changes set status = 'applied', decided_by = $2, decided_at = now() where id = $1`, [id, books.id])).not.toBe('');
    expect(await code(sales.id, `update approval_limit_changes set status = 'declined', decided_by = $2, decided_at = now() where id = $1`, [id, sales.id])).toBe('42501');
  });
});
