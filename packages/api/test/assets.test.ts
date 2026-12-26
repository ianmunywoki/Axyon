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
import { DEFAULT_CATEGORIES } from '../src/services/assets.js';
import { conflictsOf, SYSTEM_ROLES } from '../src/services/permissions.js';
import { registerForVat } from './vat-kit.js';

// Fixed assets, equipment and vehicles: the register, capitalising from a bill, depreciation,
// disposals, the capitalisation limit, small items, custody and the leaver check, vehicles and
// their reminders, the tax view, and the database's own guards.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-17T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.4.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method, url, remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, body: (isJson && res.body ? res.json() : undefined) as any };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

async function signIn(c: Client, email: string, password: string) {
  await c.post('/v1/auth/login', { email, password });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await registerForVat(pg, signup.body.companyId);
  await signIn(c, email, 'Nairobi rains in November');
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
}

/** A person in the company with a standard role, or one of the company's own made here with these grants. */
async function member(companyId: string, email: string, role: string, grants?: string[]) {
  if (grants) {
    await pg.query(`insert into roles (company_id, name) select $1, $2 where not exists (select 1 from roles where company_id = $1 and name = $2)`, [companyId, role]);
    for (const g of grants) {
      const [m, a] = g.split(':');
      await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, $2, $3 from roles where company_id = $1 and name = $4 on conflict do nothing`, [companyId, m, a, role]);
    }
  }
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await signIn(c, email, 'Team password 2026!');
  return { c, id };
}

/** Runs SQL as the app's database role, as a given person in a given company. Answers the error code, or '' when it went through. */
async function asApp(companyId: string, userId: string, sql: string, params: unknown[] = []): Promise<string> {
  try {
    await pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_app`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
      await tx.query(sql, params as never[]);
    });
    return '';
  } catch (err) {
    return (err as { code?: string }).code ?? 'error';
  }
}

async function countAs(companyId: string, userId: string, table: string): Promise<number> {
  return pg.transaction(async (tx) => {
    await tx.query(`set local role axyon_app`);
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return (await tx.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;
  });
}

async function balance(companyId: string, code: string): Promise<number> {
  const { rows } = await pg.query<{ v: string }>(`select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = $2`, [companyId, code]);
  return Number(rows[0]!.v);
}

async function entry(companyId: string, where: string, params: unknown[] = []) {
  const { rows } = await pg.query<{ id: string; entry_date: string; source_type: string; prepared_by: string; approved_by: string | null }>(
    `select id, entry_date::text as entry_date, source_type, prepared_by, approved_by from journal_entries e where company_id = $1 and ${where} order by seq desc limit 1`, [companyId, ...params]);
  const e = rows[0]!;
  const { rows: lines } = await pg.query<{ account_code: string; debit_minor: string; credit_minor: string }>(`select account_code, debit_minor::text, credit_minor::text from journal_lines where entry_id = $1 order by line_no`, [e.id]);
  const net: Record<string, number> = {};
  for (const l of lines) net[l.account_code] = (net[l.account_code] ?? 0) + Number(l.debit_minor) - Number(l.credit_minor);
  return { ...e, net };
}

const journals = async (companyId: string) => (await pg.query<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1`, [companyId])).rows[0]!.n;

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

describe('assets, equipment and vehicles', () => {
  let owner: Client;
  let companyId: string;
  let ownerId: string;
  let base: string;
  let accountant: { c: Client; id: string };
  let viewer: { c: Client; id: string };
  let hr: { c: Client; id: string };
  let partner: { c: Client; id: string };
  let lead: { c: Client; id: string };
  let mercy: { c: Client; id: string };
  let otieno: { c: Client; id: string };
  let other: { c: Client; companyId: string; userId: string };
  let supplier: string;
  const cat: Record<string, string> = {};
  const A: Record<string, string> = {};
  const E: Record<string, string> = {};

  const bill = (reference: string, billDate: string, lines: { description: string; net: number; account: string }[]) =>
    owner.post(`${base}/bills`, { supplierId: supplier, billDate, supplierReference: reference, lines: lines.map((l) => ({ ...l, vat: 'exempt' })) });

  beforeAll(async () => {
    const o = await onboard('ian@mali.co.ke', 'Mali Ltd');
    owner = o.c;
    companyId = o.companyId;
    ownerId = o.userId;
    base = `/v1/companies/${companyId}`;
    accountant = await member(companyId, 'books@mali.co.ke', 'Accountant');
    viewer = await member(companyId, 'audit@mali.co.ke', 'Viewer');
    hr = await member(companyId, 'hr@mali.co.ke', 'HR');
    partner = await member(companyId, 'partner@mali.co.ke', 'Owner');
    lead = await member(companyId, 'lead@mali.co.ke', 'Asset lead', ['assets:view', 'assets:create', 'assets:edit', 'assets:approve', 'bills:view']);
    mercy = await member(companyId, 'mercy@mali.co.ke', 'Employee');
    otieno = await member(companyId, 'otieno@mali.co.ke', 'Employee');
    other = await onboard('owner@jirani.co.ke', 'Jirani Ltd');
    supplier = (await owner.post(`${base}/suppliers`, { name: 'Tech Hub Nairobi', kraPin: 'P051112224K', defaultAccount: '6130' })).body.id;
    for (const [who, name, pin] of [[mercy, 'Mercy Chebet', 'A000000009Z'], [otieno, 'Otieno Odhiambo', 'A000000010Z']] as const) {
      const e = await owner.post(`${base}/people/employees`, { name, startDate: '2026-01-05', kraPin: pin });
      expect(e.status).toBe(201);
      E[name.split(' ')[0]!] = e.body.employee.id;
      expect((await owner.put(`${base}/people/employees/${e.body.employee.id}/account`, { userId: who.id })).status).toBe(200);
    }
  });

  it('gives the standard roles the new area: owner everything, accountant view to edit, viewer view, HR nothing', async () => {
    const access = async (c: Client) => ((await c.get(`${base}/access`)).body.permissions as string[]).filter((p) => p.startsWith('assets:')).sort();
    expect(await access(owner)).toEqual(['assets:admin', 'assets:approve', 'assets:create', 'assets:delete', 'assets:edit', 'assets:export', 'assets:view']);
    expect(await access(accountant.c)).toEqual(['assets:create', 'assets:edit', 'assets:view']);
    expect(await access(viewer.c)).toEqual(['assets:view']);
    expect(await access(hr.c)).toEqual([]);
    expect(await access(mercy.c)).toEqual([]);
    // Asking to dispose and approving it is a duty pair Axyon guards record by record.
    expect(conflictsOf(['assets:edit', 'assets:approve']).map((c) => c.id)).toContain('dispose-own-assets');
    expect(conflictsOf(SYSTEM_ROLES.find((r) => r.name === 'Accountant')!.grants.map(([m, a]) => `${m}:${a}`)).map((c) => c.id)).not.toContain('dispose-own-assets');
    for (const c of [hr.c, mercy.c]) {
      for (const path of ['/assets', '/assets/categories', '/equipment', '/assets/depreciation', '/assets/tax', '/assets/vehicles', '/custody/people']) {
        expect((await c.get(`${base}${path}`)).status, path).toBe(403);
      }
    }
  });

  it('starts every company with the standard categories, and lets people who edit assets add and change them', async () => {
    // Someone who only sees the register makes no category (review of pull request 52, L1); the first person who may edit it does.
    expect((await viewer.c.get(`${base}/assets/categories`)).body.categories).toEqual([]);
    const first = await owner.get(`${base}/assets/categories`);
    expect(first.status).toBe(200);
    expect((await viewer.c.get(`${base}/assets/categories`)).body.categories).toHaveLength(5);
    expect(first.body.categories.map((c: { name: string }) => c.name).sort()).toEqual(DEFAULT_CATEGORIES.map((c) => c.name).sort());
    for (const c of first.body.categories) cat[c.kind] = c.id;
    expect(first.body.categories.find((c: { kind: string }) => c.kind === 'computers')).toMatchObject({
      method: 'straight_line', lifeMonths: 36, assetAccount: '1500', accumulatedAccount: '1505', expenseAccount: '6700', taxClass: 'computers', standard: true,
    });
    // Opening the register twice makes them once.
    await owner.get(`${base}/assets`);
    expect((await pg.query(`select 1 from asset_categories where company_id = $1`, [companyId])).rows).toHaveLength(5);

    const servers = { name: 'Servers', kind: 'computers', method: 'reducing_balance', ratePercent: 30, assetAccount: '1500', accumulatedAccount: '1505', taxClass: 'computers' };
    expect((await viewer.c.post(`${base}/assets/categories`, servers)).status).toBe(403);
    const made = await accountant.c.post(`${base}/assets/categories`, servers);
    expect(made.status).toBe(201);
    cat.servers = made.body.categories.find((c: { name: string }) => c.name === 'Servers').id;
    expect((await accountant.c.post(`${base}/assets/categories`, servers)).body.error.code).toBe('DUPLICATE_CATEGORY');
    const bad = async (patch: object) => (await accountant.c.post(`${base}/assets/categories`, { ...servers, name: 'Other', ...patch })).body.error?.code;
    expect(await bad({ assetAccount: '6700' })).toBe('INVALID_ACCOUNT');
    expect(await bad({ accumulatedAccount: '1500' })).toBe('INVALID_ACCOUNT');
    expect(await bad({ expenseAccount: '1010' })).toBe('INVALID_ACCOUNT');
    expect(await bad({ ratePercent: 0 })).toBe('INVALID_RATE');
    expect(await bad({ method: 'straight_line', lifeMonths: 0 })).toBe('INVALID_LIFE');
    expect(await bad({ method: 'sum_of_digits' })).toBe('INVALID_METHOD');
    expect(await bad({ taxClass: 'yachts' })).toBe('INVALID_TAX_CLASS');
    const changed = await accountant.c.put(`${base}/assets/categories/${cat.office_equipment}`, { lifeMonths: 96, taxClass: 'telecoms' });
    expect(changed.body.categories.find((c: { id: string }) => c.id === cat.office_equipment).taxClass).toBe('telecoms');
    // Another company can't reach it.
    expect((await other.c.put(`${base}/assets/categories/${cat.servers}`, { name: 'Mine' })).status).toBe(404);
  });

  it('makes a bill line an asset: the cost moves to the asset account, once, and only above the limit', async () => {
    const b = await bill('TH-001', '2026-09-10', [
      { description: 'Dell Latitude laptop', net: 120_000_00, account: '6130' },
      { description: 'Wireless mouse', net: 3_000_00, account: '6130' },
      { description: 'Three monitors', net: 60_000_00, account: '1500' },
    ]);
    expect(b.status).toBe(201);
    A.bill = b.body.id;
    // The line booked to an equipment account is waiting to be registered.
    expect((await accountant.c.get(`${base}/assets`)).body.toRegister).toEqual([
      { billId: A.bill, billNumber: b.body.number, billDate: '2026-09-10', supplier: 'Tech Hub Nairobi', line: 3, description: 'Three monitors', account: '1500', cost: 60_000_00 },
    ]);
    expect((await accountant.c.get(`${base}/assets/bill-lines/${A.bill}/1`)).body).toMatchObject({ cost: 120_000_00, account: '6130', alreadyAsset: false, limit: 500_000 });
    expect((await viewer.c.get(`${base}/assets/bill-lines/${A.bill}/1`)).status).toBe(403);

    const before = await journals(companyId);
    const laptop = await accountant.c.post(`${base}/assets`, { billId: A.bill, line: 1, categoryId: cat.computers, name: 'Dell Latitude 7450', serialNumber: 'DL-7450-0091', location: 'Head office' });
    expect(laptop.status).toBe(201);
    A.laptop = laptop.body.assets[0];
    expect(laptop.body.asset.asset).toMatchObject({ tag: 'AST-0001', cost: 120_000_00, accumulated: 0, bookValue: 120_000_00, acquiredOn: '2026-09-10', origin: 'bill', status: 'active' });
    const moved = await entry(companyId, `source_type = 'asset'`);
    expect(moved).toMatchObject({ entry_date: '2026-09-10', net: { '1500': 120_000_00, '6130': -120_000_00 }, prepared_by: accountant.id });
    expect(await journals(companyId)).toBe(before + 1);

    // Once only.
    expect((await accountant.c.post(`${base}/assets`, { billId: A.bill, line: 1, categoryId: cat.computers })).body.error.code).toBe('ALREADY_ASSET');
    // KES 3,000 is a small item.
    const mouse = await accountant.c.post(`${base}/assets`, { billId: A.bill, line: 2, categoryId: cat.computers });
    expect(mouse.status).toBe(422);
    expect(mouse.body.error.code).toBe('SMALL_ITEM');
    // Coded to 1500 from the start: three assets, the cost shared, and nothing posted.
    const monitors = await accountant.c.post(`${base}/assets`, { billId: A.bill, line: 3, categoryId: cat.computers, name: 'Dell 27" monitor', count: 3 });
    expect(monitors.status).toBe(201);
    [A.mon1, A.mon2, A.mon3] = monitors.body.assets;
    expect(await journals(companyId)).toBe(before + 1);
    expect((await accountant.c.post(`${base}/assets`, { billId: A.bill, line: 3, categoryId: cat.computers, count: 2, tag: 'X-1' })).body.error.code).toBe('ALREADY_ASSET');

    const list = (await viewer.c.get(`${base}/assets`)).body;
    expect(list.assets.map((a: { tag: string; cost: number }) => [a.tag, a.cost])).toEqual([['AST-0001', 120_000_00], ['AST-0002', 20_000_00], ['AST-0003', 20_000_00], ['AST-0004', 20_000_00]]);
    expect(list.totals).toEqual({ count: 4, cost: 180_000_00, accumulated: 0, bookValue: 180_000_00 });
    // The register agrees with the books.
    expect(list.books).toEqual([{ account: '1500', name: 'Computer equipment, cost', register: 180_000_00, ledger: 180_000_00, agrees: true }]);
    expect(list.toRegister).toEqual([]);
    expect(await balance(companyId, '1500')).toBe(180_000_00);

    // Refusals: no permission, a bill that isn't this company's, a bad line, a bad category, too many.
    expect((await viewer.c.post(`${base}/assets`, { billId: A.bill, line: 2, categoryId: cat.computers })).status).toBe(403);
    expect((await hr.c.post(`${base}/assets`, {})).status).toBe(403);
    expect((await other.c.post(`/v1/companies/${other.companyId}/assets`, { billId: A.bill, line: 2, categoryId: cat.computers })).status).toBe(404);
    expect((await accountant.c.post(`${base}/assets`, { billId: A.bill, line: 9, categoryId: cat.computers })).body.error.code).toBe('INVALID_LINE');
    expect((await accountant.c.post(`${base}/assets`, { billId: A.bill, line: 2, categoryId: A.bill })).body.error.code).toBe('CATEGORY_REQUIRED');
    expect((await accountant.c.post(`${base}/assets`, { billId: A.bill, line: 2, categoryId: cat.computers, count: 51 })).body.error.code).toBe('INVALID_COUNT');
    // Another company sees none of it.
    expect((await other.c.get(`/v1/companies/${other.companyId}/assets`)).body.assets).toEqual([]);
    expect((await other.c.get(`/v1/companies/${other.companyId}/assets/${A.laptop}`)).status).toBe(404);
    expect((await other.c.get(`${base}/assets/${A.laptop}`)).status).toBe(404);
  });

  it('the database refuses an asset under the limit, a line capitalised twice, and anyone without the permission', async () => {
    const add = `insert into fixed_assets (company_id, tag, name, category_id, cost_minor, acquired_on, origin, bill_id, bill_line, created_by)
                 values ($1, $2, 'Slipped in', $3, $4, '2026-09-10', 'bill', $5, 1, $6)`;
    expect(await asApp(companyId, accountant.id, add, [companyId, 'SLIP-1', cat.computers, 400_000, A.bill, accountant.id])).toBe('23514');
    // As someone else, or without assets:create.
    expect(await asApp(companyId, accountant.id, add, [companyId, 'SLIP-2', cat.computers, 9_000_000, A.bill, ownerId])).toBe('42501');
    expect(await asApp(companyId, viewer.id, add, [companyId, 'SLIP-3', cat.computers, 9_000_000, A.bill, viewer.id])).toBe('42501');
    expect(await asApp(companyId, accountant.id, `insert into capitalised_bill_lines (company_id, bill_id, line_no, cost_minor, created_by) values ($1, $2, 1, 1, $3)`, [companyId, A.bill, accountant.id])).toBe('23505');
    // An opening asset is the owner's alone, in the database too.
    const opening = `insert into fixed_assets (company_id, tag, name, category_id, cost_minor, acquired_on, origin, created_by) values ($1, 'SLIP-4', 'Old van', $2, 90000000, '2024-01-01', 'opening', $3)`;
    expect(await asApp(companyId, accountant.id, opening, [companyId, cat.vehicles, accountant.id])).toBe('42501');
    expect(await asApp(companyId, partner.id, opening, [companyId, cat.vehicles, partner.id])).toBe('42501');
    // Cost and category never change; nothing is ever deleted.
    expect(await asApp(companyId, accountant.id, `update fixed_assets set cost_minor = 1 where id = $1`, [A.laptop])).toBe('42501');
    expect(await asApp(companyId, ownerId, `delete from fixed_assets where id = $1`, [A.laptop])).toBe('42501');
    // HR and employees read nothing of the register.
    for (const who of [hr.id, mercy.id]) {
      expect(await countAs(companyId, who, 'fixed_assets')).toBe(0);
      expect(await countAs(companyId, who, 'asset_categories')).toBe(0);
    }
    expect(await countAs(companyId, viewer.id, 'fixed_assets')).toBe(4);
    expect(await countAs(other.companyId, other.userId, 'fixed_assets')).toBe(0);
  });

  it('lets the owner alone bring in assets from before Axyon, with their depreciation to date', async () => {
    const probox = { categoryId: cat.vehicles, name: 'Toyota Probox', cost: 1_800_000_00, acquiredOn: '2024-07-01', accumulated: 675_000_00, asAt: '2026-08-31' };
    expect((await accountant.c.post(`${base}/assets/opening`, probox)).status).toBe(403);
    expect((await partner.c.post(`${base}/assets/opening`, probox)).status).toBe(403);
    const made = await owner.post(`${base}/assets/opening`, probox);
    expect(made.status).toBe(201);
    A.probox = made.body.asset.id;
    expect(made.body.asset).toMatchObject({ origin: 'opening', accumulated: 675_000_00, bookValue: 1_125_000_00, depreciatedThrough: '2026-08', openingAccumulated: 675_000_00 });
    expect(await entry(companyId, `source_type = 'asset' and source_id = $2`, [A.probox])).toMatchObject({
      entry_date: '2026-08-31', net: { '1520': 1_800_000_00, '1525': -675_000_00, '3400': -1_125_000_00 },
    });
    const hilux = await owner.post(`${base}/assets/opening`, { categoryId: cat.vehicles, name: 'Toyota Hilux', cost: 3_000_000_00, acquiredOn: '2025-01-10', accumulated: 1_000_000_00, asAt: '2026-08-31' });
    A.hilux = hilux.body.asset.id;

    // Already in the opening balances: registered, nothing posted, and the register now disagrees with the books until they hold it.
    const before = await journals(companyId);
    const desk = await owner.post(`${base}/assets/opening`, { categoryId: cat.furniture, name: 'Boardroom table', cost: 40_000_00, acquiredOn: '2025-01-15', accumulated: 8_000_00, asAt: '2026-08-31', inBooks: true });
    expect(desk.status).toBe(201);
    A.desk = desk.body.asset.id;
    expect(await journals(companyId)).toBe(before);
    const books = (await owner.get(`${base}/assets`)).body.books as { account: string; agrees: boolean }[];
    expect(books.filter((b) => !b.agrees).map((b) => b.account)).toEqual(['1510', '1515']);
    expect(books.filter((b) => b.agrees).map((b) => b.account)).toEqual(['1500', '1520', '1525']);

    const bad = async (patch: object) => (await owner.post(`${base}/assets/opening`, { ...probox, name: 'Bad', ...patch })).body.error?.code;
    expect(await bad({ accumulated: 1_800_000_01 })).toBe('INVALID_AMOUNT');
    expect(await bad({ asAt: '2024-06-30' })).toBe('INVALID_DATE');
    expect(await bad({ asAt: '2027-01-31' })).toBe('INVALID_DATE');
    expect(await bad({ cost: 4_000_00, accumulated: 0 })).toBe('SMALL_ITEM');
    expect(await bad({ acquiredOn: '2026-08-20', asAt: '2026-08-25', accumulated: 5 })).toBe('INVALID_AMOUNT');
    expect(await bad({ tag: 'AST-0001' })).toBe('DUPLICATE_TAG');
  });

  it('runs depreciation a month at a time: one journal on the month’s last day, a full month from the month of acquisition', async () => {
    const over = (await viewer.c.get(`${base}/assets/depreciation`)).body;
    expect(over).toMatchObject({ thisMonth: '2026-12', latest: null, next: '2026-11', can: { run: false } });
    expect((await viewer.c.post(`${base}/assets/depreciation/runs`, { month: '2026-09' })).status).toBe(403);
    expect((await accountant.c.post(`${base}/assets/depreciation/runs`, { month: '2026-12' })).body.error.code).toBe('INVALID_MONTH');
    expect((await accountant.c.post(`${base}/assets/depreciation/runs`, { month: 'September' })).body.error.code).toBe('INVALID_MONTH');

    const before = await journals(companyId);
    const sep = await accountant.c.post(`${base}/assets/depreciation/runs`, { month: '2026-09' });
    expect(sep.status).toBe(201);
    expect(sep.body.ran).toEqual([{ id: expect.any(String), month: '2026-09', total: 12_798_599, assets: 7 }]);
    A.runSep = sep.body.ran[0].id;
    expect(await journals(companyId)).toBe(before + 1);
    // Laptop 120,000 over 36 months; three monitors at 20,000; the Probox and Hilux over what is left of four years; the table over what is left of eight.
    expect(await entry(companyId, `source_type = 'depreciation'`)).toMatchObject({
      entry_date: '2026-09-30', net: { '6700': 12_798_599, '1505': -(333_333 + 3 * 55_556), '1515': -42_105, '1525': -(5_113_636 + 7_142_857) },
    });
    const laptop = (await viewer.c.get(`${base}/assets/${A.laptop}`)).body;
    expect(laptop.asset).toMatchObject({ accumulated: 333_333, bookValue: 11_666_667, depreciatedThrough: '2026-09', fullyDepreciatedIn: '2029-08' });
    expect(laptop.charged).toEqual([{ month: '2026-09', amount: 333_333, postedOn: '2026-09-30', atDisposal: false }]);
    // The bill and the supplier are named only to someone who may see bills (the viewer may; the lead's role too).
    expect(laptop.asset).toMatchObject({ supplier: 'Tech Hub Nairobi', bill: { id: A.bill, line: 1 } });
    await pg.query(`delete from role_permissions where company_id = $1 and module = 'bills' and role_id = (select id from roles where company_id = $1 and name = 'Asset lead')`, [companyId]);
    expect((await lead.c.get(`${base}/assets/${A.laptop}`)).body.asset).toMatchObject({ supplier: null, bill: null, origin: 'bill' });
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'bills', 'view' from roles where company_id = $1 and name = 'Asset lead'`, [companyId]);
    expect(laptop.upcoming[0]).toEqual({ month: '2026-10', amount: 333_333, bookValue: 11_333_334 });

    // The same month again changes nothing.
    const again = await accountant.c.post(`${base}/assets/depreciation/runs`, { month: '2026-09' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ alreadyRun: true, ran: [], latest: '2026-09', next: '2026-10' });
    expect(await journals(companyId)).toBe(before + 1);
    expect((await viewer.c.get(`${base}/assets/${A.laptop}`)).body.asset.accumulated).toBe(333_333);
  });

  it('catches an asset up for the months it missed, and runs skipped months in order; reducing balance works on the book value', async () => {
    // Bought 20 September, registered after September's run: October's run charges both months.
    const b = await bill('TH-002', '2026-09-20', [{ description: 'Rack server', net: 600_000_00, account: '6130' }]);
    const server = await accountant.c.post(`${base}/assets`, { billId: b.body.id, line: 1, categoryId: cat.servers, name: 'Dell PowerEdge' });
    expect(server.status).toBe(201);
    A.server = server.body.assets[0];
    const preview = (await accountant.c.get(`${base}/assets/depreciation`)).body.preview;
    expect(preview.month).toBe('2026-10');
    expect(preview.assets.find((a: { id: string }) => a.id === A.server)).toMatchObject({ amount: 1_500_000 + 1_462_500, months: 2 });

    const before = await journals(companyId);
    const nov = await accountant.c.post(`${base}/assets/depreciation/runs`, { month: '2026-11' });
    expect(nov.status).toBe(201);
    expect(nov.body.ran.map((r: { month: string }) => r.month)).toEqual(['2026-10', '2026-11']);
    [A.runOct, A.runNov] = nov.body.ran.map((r: { id: string }) => r.id);
    expect(await journals(companyId)).toBe(before + 2);
    // 30% a year on the book value: 15,000, then 14,625, then 14,259.38.
    expect((await accountant.c.get(`${base}/assets/${A.server}`)).body.charged).toEqual([
      { month: '2026-09', amount: 1_500_000, postedOn: '2026-10-31', atDisposal: false },
      { month: '2026-10', amount: 1_462_500, postedOn: '2026-10-31', atDisposal: false },
      { month: '2026-11', amount: 1_425_938, postedOn: '2026-11-30', atDisposal: false },
    ]);
    expect((await accountant.c.get(`${base}/assets/${A.laptop}`)).body.asset.accumulated).toBe(999_999);
    // Accumulated depreciation in the books is what the register says.
    const list = (await accountant.c.get(`${base}/assets`)).body;
    expect(list.books.find((x: { account: string }) => x.account === '1505')).toMatchObject({ agrees: true, register: -(999_999 + 3 * 166_668 + 4_388_438) });
    expect(await balance(companyId, '6700')).toBe(-(await balance(companyId, '1505')) - (await balance(companyId, '1525')) - 675_000_00 - 1_000_000_00 - (await balance(companyId, '1515')));
  });

  it('undoes only the latest run, by reversing it, and the month can then be run again', async () => {
    expect((await viewer.c.post(`${base}/assets/depreciation/runs/${A.runNov}/undo`, { reason: 'Wrong life' })).status).toBe(403);
    expect((await accountant.c.post(`${base}/assets/depreciation/runs/${A.runOct}/undo`, { reason: 'Wrong life' })).body.error.code).toBe('NOT_LATEST_RUN');
    expect((await accountant.c.post(`${base}/assets/depreciation/runs/${A.runNov}/undo`, {})).body.error.code).toBe('REASON_REQUIRED');
    expect((await other.c.post(`/v1/companies/${other.companyId}/assets/depreciation/runs/${A.runNov}/undo`, { reason: 'Not mine' })).status).toBe(404);
    const dep = await balance(companyId, '6700');
    const undone = await accountant.c.post(`${base}/assets/depreciation/runs/${A.runNov}/undo`, { reason: 'Server life was wrong' });
    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({ latest: '2026-10', next: '2026-11' });
    expect(undone.body.runs[0]).toMatchObject({ month: '2026-11', status: 'undone', undoReason: 'Server life was wrong', canUndo: false });
    expect((await accountant.c.get(`${base}/assets/${A.server}`)).body.asset).toMatchObject({ accumulated: 2_962_500, depreciatedThrough: '2026-10' });
    expect((await accountant.c.get(`${base}/assets/${A.laptop}`)).body.asset).toMatchObject({ accumulated: 666_666, depreciatedThrough: '2026-10' });
    expect(await balance(companyId, '6700')).toBeLessThan(dep);
    expect((await accountant.c.post(`${base}/assets/depreciation/runs/${A.runNov}/undo`, { reason: 'Twice' })).body.error.code).toBe('ALREADY_UNDONE');
    const again = await accountant.c.post(`${base}/assets/depreciation/runs`, { month: '2026-11' });
    expect(again.status).toBe(201);
    A.runNov = again.body.ran[0].id;
    expect(await balance(companyId, '6700')).toBe(dep);
    expect((await accountant.c.get(`${base}/assets/${A.laptop}`)).body.asset.accumulated).toBe(999_999);
  });

  it('the database keeps runs in order and once a month, and never charges an asset twice for a month', async () => {
    const run = `insert into depreciation_runs (company_id, month, total_minor, asset_count, created_by) values ($1, $2, 0, 0, $3)`;
    // The same month again, a month skipped, as someone else, without the permission.
    expect(await asApp(companyId, accountant.id, run, [companyId, '2026-11-01', accountant.id])).toBe('23514');
    expect(await asApp(companyId, accountant.id, run, [companyId, '2027-02-01', accountant.id])).toBe('23514');
    expect(await asApp(companyId, accountant.id, run, [companyId, '2026-12-01', ownerId])).toBe('42501');
    expect(await asApp(companyId, viewer.id, run, [companyId, '2026-12-01', viewer.id])).toBe('42501');
    expect(await asApp(companyId, accountant.id,
      `insert into asset_depreciation (company_id, asset_id, month, amount_minor, entry_date, run_id) values ($1, $2, '2026-11-01', 5, '2026-11-30', $3)`, [companyId, A.laptop, A.runNov])).toBe('23505');
    // An earlier run can't be undone behind the later one, and a run is never rewritten.
    expect(await asApp(companyId, accountant.id, `update depreciation_runs set status = 'undone', undone_by = $2, undone_at = now() where id = $1`, [A.runOct, accountant.id])).toBe('23514');
    expect(await asApp(companyId, accountant.id, `update depreciation_runs set status = 'undone', undone_by = $2, undone_at = now() where id = $1`, [A.runNov, ownerId])).toBe('42501');
    // Accumulated depreciation never passes the cost.
    expect(await asApp(companyId, accountant.id, `update fixed_assets set accumulated_minor = cost_minor + 1 where id = $1`, [A.laptop])).toBe('23514');
  });

  it('refuses a run, and an undo, in a locked period', async () => {
    const o = `/v1/companies/${other.companyId}`;
    const sup = (await other.c.post(`${o}/suppliers`, { name: 'Jirani Supplies', kraPin: 'P051112225K', defaultAccount: '6130' })).body.id;
    const b = await other.c.post(`${o}/bills`, { supplierId: sup, billDate: '2026-10-02', supplierReference: 'JS-1', lines: [{ description: 'Projector', net: 80_000_00, vat: 'exempt', account: '6130' }] });
    const cats = (await other.c.get(`${o}/assets/categories`)).body.categories as { kind: string; id: string }[];
    const projector = await other.c.post(`${o}/assets`, { billId: b.body.id, line: 1, categoryId: cats.find((c) => c.kind === 'office_equipment')!.id });
    expect(projector.status).toBe(201);
    const oct = await other.c.post(`${o}/assets/depreciation/runs`, { month: '2026-10' });
    expect(oct.status).toBe(201);
    expect((await other.c.post(`${o}/books/lock`, { through: '2026-11-30' })).status).toBe(200);
    const before = await journals(other.companyId);
    const nov = await other.c.post(`${o}/assets/depreciation/runs`, { month: '2026-11' });
    expect(nov.status).toBe(422);
    expect(nov.body.error.code).toBe('PERIOD_LOCKED');
    const undo = await other.c.post(`${o}/assets/depreciation/runs/${oct.body.ran[0].id}/undo`, { reason: 'Locked already' });
    expect(undo.body.error.code).toBe('PERIOD_LOCKED');
    expect(await journals(other.companyId)).toBe(before);
    expect((await other.c.get(`${o}/assets/depreciation`)).body).toMatchObject({ latest: '2026-10', preview: { month: '2026-11', locked: true } });
    // Capitalising into the locked period is refused too, unless the move is dated after the lock.
    const b2 = await other.c.post(`${o}/bills`, { supplierId: sup, billDate: '2026-12-01', supplierReference: 'JS-2', lines: [{ description: 'Screen', net: 30_000_00, vat: 'exempt', account: '6130' }] });
    expect(b2.status).toBe(201);
    await pg.query(`update period_locks set locked_through = '2026-12-05' where company_id = $1`, [other.companyId]);
    const cid = cats.find((c) => c.kind === 'office_equipment')!.id;
    expect((await other.c.post(`${o}/assets`, { billId: b2.body.id, line: 1, categoryId: cid })).body.error.code).toBe('PERIOD_LOCKED');
    expect((await other.c.post(`${o}/assets`, { billId: b2.body.id, line: 1, categoryId: cid, date: '2026-11-30' })).body.error.code).toBe('INVALID_DATE');
    expect((await other.c.post(`${o}/assets`, { billId: b2.body.id, line: 1, categoryId: cid, date: '2026-12-10' })).status).toBe(201);
  });

  it('hands equipment to employees one holder at a time, with history; employees see only their own', async () => {
    // Names only, for someone who sees assets but not people's records.
    const people = (await accountant.c.get(`${base}/custody/people`)).body;
    expect(people).toEqual([{ id: E.Mercy, name: 'Mercy Chebet' }, { id: E.Otieno, name: 'Otieno Odhiambo' }]);
    expect((await accountant.c.get(`${base}/people/employees`)).status).toBe(403);

    expect((await viewer.c.post(`${base}/custody`, { assetId: A.mon1, employeeId: E.Mercy })).status).toBe(403);
    expect((await hr.c.post(`${base}/custody`, { assetId: A.mon1, employeeId: E.Mercy })).status).toBe(403);
    const given = await accountant.c.post(`${base}/custody`, { assetId: A.mon1, employeeId: E.Mercy, date: '2026-12-01', note: 'For the home office' });
    expect(given.status).toBe(201);
    A.custodyMon1 = given.body.id;
    expect((await accountant.c.post(`${base}/custody`, { assetId: A.mon1, employeeId: E.Otieno })).body.error.code).toBe('ALREADY_HELD');
    expect((await accountant.c.post(`${base}/custody`, { assetId: A.mon1, itemId: A.mon2, employeeId: E.Otieno })).body.error.code).toBe('INVALID_CUSTODY');
    expect((await accountant.c.post(`${base}/custody`, { assetId: A.mon2, employeeId: ownerId })).body.error.code).toBe('EMPLOYEE_REQUIRED');
    expect((await accountant.c.post(`${base}/custody`, { assetId: A.mon2, employeeId: E.Otieno, date: '2027-01-01' })).body.error.code).toBe('INVALID_DATE');
    expect((await other.c.post(`/v1/companies/${other.companyId}/custody`, { assetId: A.mon2, employeeId: E.Otieno })).body.error.code).toBe('EMPLOYEE_REQUIRED');

    // A small item, and it too goes to Mercy; a monitor goes to Otieno.
    const item = await accountant.c.post(`${base}/equipment`, { name: 'Logitech headset', serialNumber: 'LG-22', cost: 4_500_00, acquiredOn: '2026-11-03' });
    expect(item.status).toBe(201);
    A.headset = item.body.items[0].id;
    expect((await accountant.c.post(`${base}/custody`, { itemId: A.headset, employeeId: E.Mercy })).status).toBe(201);
    const toOtieno = await accountant.c.post(`${base}/custody`, { assetId: A.mon2, employeeId: E.Otieno });
    A.custodyMon2 = toOtieno.body.id;

    expect((await accountant.c.get(`${base}/assets/${A.mon1}`)).body.asset.holder).toMatchObject({ employeeId: E.Mercy, name: 'Mercy Chebet', since: '2026-12-01' });
    // Their own, and nobody else's.
    const mine = (await mercy.c.get(`${base}/custody/mine`)).body;
    expect(mine.linked).toBe(true);
    expect(mine.holding.map((h: { name: string; tag: string | null }) => [h.tag, h.name])).toEqual([[null, 'Logitech headset'], ['AST-0002', 'Dell 27" monitor']]);
    expect(JSON.stringify(mine)).not.toContain('cost');
    expect((await otieno.c.get(`${base}/custody/mine`)).body.holding.map((h: { tag: string }) => h.tag)).toEqual(['AST-0003']);
    expect((await accountant.c.get(`${base}/custody/mine`)).body).toEqual({ linked: false, holding: [] });
    expect((await mercy.c.get(`${base}/custody/employees/${E.Mercy}`)).status).toBe(403);
    expect((await mercy.c.get(`${base}/assets/${A.mon1}`)).status).toBe(403);
    // HR sees custody on the employee's record, and nothing of the register.
    const forHr = await hr.c.get(`${base}/custody/employees/${E.Mercy}`);
    expect(forHr.status).toBe(200);
    expect(forHr.body.holding).toHaveLength(2);
    expect(forHr.body.canManage).toBe(false);
    expect((await hr.c.get(`${base}/assets`)).status).toBe(403);
    // Row-level security says the same.
    expect(await countAs(companyId, mercy.id, 'asset_custody')).toBe(2);
    expect(await countAs(companyId, otieno.id, 'asset_custody')).toBe(1);
    expect(await countAs(companyId, hr.id, 'asset_custody')).toBe(3);
    expect(await countAs(companyId, mercy.id, 'employee_names')).toBe(0);
    expect(await countAs(companyId, accountant.id, 'employee_names')).toBe(2);
    expect(await countAs(companyId, accountant.id, 'employees')).toBe(0);
    expect(await countAs(other.companyId, other.userId, 'asset_custody')).toBe(0);
    // Nobody writes the names table but the trigger; a custody record changes only by its return, by the person recording it.
    expect(await asApp(companyId, ownerId, `update employee_names set full_name = 'X' where employee_id = $1`, [E.Mercy])).toBe('42501');
    expect(await asApp(companyId, mercy.id, `update asset_custody set returned_on = current_date, returned_by = $2, condition_in = 'good' where id = $1`, [A.custodyMon1, mercy.id])).toBe('');
    expect((await pg.query(`select 1 from asset_custody where id = $1 and returned_on is null`, [A.custodyMon1])).rows).toHaveLength(1);
    expect(await asApp(companyId, accountant.id, `update asset_custody set employee_id = $2 where id = $1`, [A.custodyMon1, E.Otieno])).toBe('42501');
    expect(await asApp(companyId, accountant.id, `update asset_custody set returned_on = current_date, returned_by = $2, condition_in = 'good' where id = $1`, [A.custodyMon1, ownerId])).toBe('42501');

    // A return records the state it came back in; the history stays.
    expect((await viewer.c.post(`${base}/custody/${A.custodyMon1}/return`, { condition: 'fair' })).status).toBe(403);
    expect((await accountant.c.post(`${base}/custody/${A.custodyMon1}/return`, { date: '2026-11-30' })).body.error.code).toBe('INVALID_DATE');
    const back = await accountant.c.post(`${base}/custody/${A.custodyMon1}/return`, { date: '2026-12-15', condition: 'fair', note: 'Stand is loose' });
    expect(back.status).toBe(200);
    expect((await accountant.c.post(`${base}/custody/${A.custodyMon1}/return`, {})).body.error.code).toBe('ALREADY_RETURNED');
    const mon = (await accountant.c.get(`${base}/assets/${A.mon1}`)).body;
    expect(mon.asset).toMatchObject({ holder: null, condition: 'fair' });
    expect(mon.custody).toEqual([expect.objectContaining({ name: 'Mercy Chebet', assignedOn: '2026-12-01', returnedOn: '2026-12-15', conditionIn: 'fair', returnNote: 'Stand is loose' })]);
    expect((await accountant.c.post(`${base}/custody`, { assetId: A.mon1, employeeId: E.Otieno })).status).toBe(201);
  });

  it('won’t mark someone as left while they hold company equipment, unless the owner overrides it with a reason', async () => {
    const leaving = { name: 'Otieno Odhiambo', startDate: '2026-01-05', kraPin: 'A000000010Z', status: 'left', leftOn: '2026-12-16', leftReason: 'Resigned' };
    const byHr = await hr.c.put(`${base}/people/employees/${E.Otieno}`, leaving);
    expect(byHr.status).toBe(409);
    expect(byHr.body.error.code).toBe('HOLDS_EQUIPMENT');
    expect(byHr.body.error.message).toContain('AST-0002');
    // HR can't override; the owner must give a reason.
    expect((await hr.c.put(`${base}/people/employees/${E.Otieno}`, { ...leaving, equipmentOverride: { reason: 'He bought them' } })).status).toBe(403);
    expect((await owner.put(`${base}/people/employees/${E.Otieno}`, leaving)).body.error.code).toBe('HOLDS_EQUIPMENT');
    expect((await owner.put(`${base}/people/employees/${E.Otieno}`, { ...leaving, equipmentOverride: { reason: 'x' } })).body.error.code).toBe('REASON_REQUIRED');
    // The database refuses it too, whoever asks, without the owner's override in the same step.
    const left = `update employees set status = 'left', left_on = '2026-12-16', left_reason = 'Resigned' where id = $1`;
    expect(await asApp(companyId, hr.id, left, [E.Otieno])).toBe('23514');
    expect(await asApp(companyId, ownerId, left, [E.Otieno])).toBe('23514');
    expect(await asApp(companyId, hr.id, `insert into custody_leaver_overrides (company_id, employee_id, reason, holding, created_by) values ($1, $2, 'Slipped in', 'x', $3)`, [companyId, E.Otieno, hr.id])).toBe('42501');
    expect((await owner.get(`${base}/people/employees/${E.Otieno}`)).body.employee.status).toBe('active');

    const done = await owner.put(`${base}/people/employees/${E.Otieno}`, { ...leaving, equipmentOverride: { reason: 'He is buying both monitors; invoice to follow' } });
    expect(done.status).toBe(200);
    expect(done.body.employee.status).toBe('left');
    const { rows } = await pg.query<{ reason: string; holding: string }>(`select reason, holding from custody_leaver_overrides where company_id = $1`, [companyId]);
    expect(rows).toEqual([{ reason: 'He is buying both monitors; invoice to follow', holding: 'AST-0003 Dell 27" monitor; AST-0002 Dell 27" monitor' }]);
    expect((await pg.query(`select 1 from audit_log where company_id = $1 and action = 'custody.leaver_override'`, [companyId])).rows).toHaveLength(1);
    // Someone who has left is given nothing more, and is no longer offered.
    expect((await accountant.c.get(`${base}/custody/people`)).body).toEqual([{ id: E.Mercy, name: 'Mercy Chebet' }]);
    expect((await accountant.c.post(`${base}/custody`, { assetId: A.mon3, employeeId: E.Otieno })).body.error.code).toBe('EMPLOYEE_LEFT');
    expect(await asApp(companyId, accountant.id,
      `insert into asset_custody (company_id, asset_id, employee_id, name, assigned_on, assigned_by, condition_out) values ($1, $2, $3, 'Monitor', current_date, $4, 'good')`, [companyId, A.mon3, E.Otieno, accountant.id])).toBe('23514');
    // Someone holding nothing leaves without any of this. Mercy returns the headset first.
    const held = (await hr.c.get(`${base}/custody/employees/${E.Mercy}`)).body.holding as { id: string }[];
    for (const h of held) expect((await accountant.c.post(`${base}/custody/${h.id}/return`, {})).status).toBe(200);
    const mercyLeaves = await hr.c.put(`${base}/people/employees/${E.Mercy}`, { name: 'Mercy Chebet', startDate: '2026-01-05', kraPin: 'A000000009Z', status: 'left', leftOn: '2026-12-16', leftReason: 'Contract ended' });
    expect(mercyLeaves.status).toBe(200);
  });

  it('keeps small items at or under the limit, and the limit changes only when a second person co-signs', async () => {
    expect((await viewer.c.post(`${base}/equipment`, { name: 'Stapler' })).status).toBe(403);
    expect((await accountant.c.post(`${base}/equipment`, { name: '' })).body.error.code).toBe('NAME_REQUIRED');
    const big = await accountant.c.post(`${base}/equipment`, { name: 'Office chair', cost: 8_000_00 });
    expect(big.status).toBe(422);
    expect(big.body.error.code).toBe('NOT_A_SMALL_ITEM');
    expect(await asApp(companyId, accountant.id, `insert into equipment_items (company_id, name, cost_minor, created_by) values ($1, 'Chair', 800000, $2)`, [companyId, accountant.id])).toBe('23514');
    expect(await asApp(companyId, viewer.id, `insert into equipment_items (company_id, name, created_by) values ($1, 'Chair', $2)`, [companyId, viewer.id])).toBe('42501');
    const list = (await viewer.c.get(`${base}/equipment`)).body;
    expect(list).toMatchObject({ limit: 500_000, can: { add: false, edit: false } });
    expect(list.items).toEqual([expect.objectContaining({ name: 'Logitech headset', cost: 4_500_00, condition: 'good', status: 'in_use', holder: null })]);
    const changed = await accountant.c.put(`${base}/equipment/${A.headset}`, { condition: 'poor', retired: true });
    expect(changed.body.items[0]).toMatchObject({ condition: 'poor', status: 'retired', name: 'Logitech headset', serialNumber: 'LG-22' });
    expect((await accountant.c.post(`${base}/custody`, { itemId: A.headset, employeeId: E.Mercy })).body.error.code).toBe('EMPLOYEE_LEFT');
    expect((await other.c.put(`${base}/equipment/${A.headset}`, { name: 'Mine' })).status).toBe(404);

    // The limit: KES 5,000 to start. The accountant proposes KES 10,000; it waits for the owner.
    const limits = (await accountant.c.get(`${base}/approval-limits`)).body;
    expect(limits.limits.find((l: { key: string }) => l.key === 'asset_capitalisation')).toEqual({ key: 'asset_capitalisation', amount: 500_000, recommended: 500_000 });
    expect((await viewer.c.post(`${base}/approval-limits/asset_capitalisation/changes`, { amount: 1_000_000, reason: 'Fewer small assets' })).status).toBe(403);
    const proposed = await accountant.c.post(`${base}/approval-limits/asset_capitalisation/changes`, { amount: 1_000_000, reason: 'Chairs and screens are small items for us' });
    expect(proposed.status).toBe(201);
    const change = proposed.body.pending[0];
    expect(change).toMatchObject({ key: 'asset_capitalisation', from: 500_000, to: 1_000_000, status: 'pending' });
    // Still KES 5,000 until co-signed; nobody co-signs their own, and the database holds the limit too.
    expect((await accountant.c.post(`${base}/equipment`, { name: 'Office chair', cost: 8_000_00 })).status).toBe(422);
    expect((await accountant.c.post(`${base}/approval-limits/changes/${change.id}/decision`, { approve: true })).status).toBe(403);
    expect(await asApp(companyId, accountant.id, `insert into approval_limits (company_id, key, amount_minor) values ($1, 'asset_capitalisation', 100000000)`, [companyId])).toBe('42501');
    expect(await asApp(companyId, ownerId, `insert into approval_limits (company_id, key, amount_minor) values ($1, 'asset_capitalisation', 100000000)`, [companyId])).toBe('42501');
    const signed = await owner.post(`${base}/approval-limits/changes/${change.id}/decision`, { approve: true });
    expect(signed.status).toBe(200);
    expect(signed.body.limits.find((l: { key: string }) => l.key === 'asset_capitalisation').amount).toBe(1_000_000);

    // Now KES 8,000 is a small item, in the API and the database; and a bill line of KES 9,000 is no longer an asset.
    expect((await accountant.c.post(`${base}/equipment`, { name: 'Office chair', cost: 8_000_00 })).status).toBe(201);
    expect(await asApp(companyId, accountant.id, `insert into equipment_items (company_id, name, cost_minor, created_by) values ($1, 'Chair', 800000, $2)`, [companyId, accountant.id])).toBe('');
    const b = await bill('TH-003', '2026-12-02', [{ description: 'Label printer', net: 9_000_00, account: '6130' }]);
    A.bill3 = b.body.id;
    expect((await accountant.c.post(`${base}/assets`, { billId: A.bill3, line: 1, categoryId: cat.office_equipment })).body.error.code).toBe('SMALL_ITEM');
    expect(await asApp(companyId, accountant.id,
      `insert into fixed_assets (company_id, tag, name, category_id, cost_minor, acquired_on, origin, bill_id, bill_line, created_by) values ($1, 'SLIP-9', 'x', $2, 900000, '2026-12-02', 'bill', $3, 1, $4)`,
      [companyId, cat.office_equipment, A.bill, accountant.id])).toBe('23514');
    expect((await accountant.c.get(`${base}/assets`)).body.limit).toBe(1_000_000);
  });

  it('disposes of an asset only when someone other than the requester approves, and posts the gain or loss', async () => {
    // The Probox is with nobody yet; hand it to a new driver so the sale ends the custody.
    const driver = await owner.post(`${base}/people/employees`, { name: 'Wanjiru Kamau', startDate: '2026-06-01', kraPin: 'A000000011Z' });
    E.Wanjiru = driver.body.employee.id;
    expect((await accountant.c.post(`${base}/custody`, { assetId: A.probox, employeeId: E.Wanjiru, date: '2026-10-01' })).status).toBe(201);

    const sale = { kind: 'sale', date: '2026-12-05', proceeds: 1_200_000_00, vat: 'standard', channel: 'bank', reason: 'Replaced by the Hilux' };
    expect((await viewer.c.post(`${base}/assets/${A.probox}/disposals`, sale)).status).toBe(403);
    const bad = async (patch: object) => (await accountant.c.post(`${base}/assets/${A.probox}/disposals`, { ...sale, ...patch })).body.error?.code;
    expect(await bad({ kind: 'gift' })).toBe('INVALID_DISPOSAL');
    expect(await bad({ date: '2026-12-25' })).toBe('INVALID_DATE');
    expect(await bad({ date: '2024-06-30' })).toBe('INVALID_DATE');
    expect(await bad({ proceeds: 0 })).toBe('INVALID_AMOUNT');
    expect(await bad({ channel: 'cash' })).toBe('INVALID_CHANNEL');
    expect(await bad({ vat: 'luxury' })).toBe('INVALID_VAT');
    expect(await bad({ reason: '' })).toBe('REASON_REQUIRED');

    const before = await journals(companyId);
    const asked = await accountant.c.post(`${base}/assets/${A.probox}/disposals`, sale);
    expect(asked.status).toBe(201);
    const d = asked.body.disposals[0];
    expect(d).toMatchObject({ kind: 'sale', status: 'pending', mine: true, canDecide: false, canWithdraw: true });
    expect(await bad({})).toBe('DISPOSAL_WAITING');
    // Nothing is posted, and the asset is still in use.
    expect(await journals(companyId)).toBe(before);
    expect(asked.body.asset).toMatchObject({ status: 'active', disposalPending: true });
    // Home tells the owner; the accountant can't decide it (no approval right), nor can another company.
    expect((await owner.get(`${base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'asset_disposals_waiting')).toMatchObject({ count: 1 });
    expect((await accountant.c.get(`${base}/home`)).body.attention.some((a: { kind: string }) => a.kind === 'asset_disposals_waiting')).toBe(false);
    expect((await accountant.c.post(`${base}/asset-disposals/${d.id}/decision`, { approve: true })).status).toBe(403);
    expect((await other.c.post(`/v1/companies/${other.companyId}/asset-disposals/${d.id}/decision`, { approve: true })).status).toBe(404);
    expect((await lead.c.post(`${base}/asset-disposals/${d.id}/withdraw`)).status).toBe(403);

    const approved = await owner.post(`${base}/asset-disposals/${d.id}/decision`, { approve: true, note: 'Agreed with the buyer' });
    expect(approved.status).toBe(200);
    // Cost 1.8m, depreciation 675,000 brought in plus three months: book value 971,590.92, so a gain of 228,409.08; VAT 192,000.
    expect(approved.body.asset).toMatchObject({ status: 'disposed', disposedOn: '2026-12-05', bookValue: 0, holder: null });
    expect(approved.body.disposals[0]).toMatchObject({ status: 'approved', bookValue: 97_159_092, gain: 22_840_908, vatAmount: 19_200_000, decidedBy: 'Ian Owner' });
    expect(await entry(companyId, `source_type = 'asset' and source_id = $2`, [d.id])).toMatchObject({
      entry_date: '2026-12-05', prepared_by: accountant.id, approved_by: ownerId,
      net: { '1525': 82_840_908, '1010': 139_200_000, '1520': -180_000_000, '2100': -19_200_000, '4520': -22_840_908 },
    });
    expect(approved.body.custody[0]).toMatchObject({ returnedOn: '2026-12-05', returnNote: 'Sold' });
    expect((await owner.post(`${base}/asset-disposals/${d.id}/decision`, { approve: true })).body.error.code).toBe('ALREADY_DECIDED');
    // The approval wrote its one line of news. By SQL nobody writes another, of this asset or of one still here (go_live_lows).
    const told = (await pg.query<{ n: number }>(`select count(*)::int as n from activity_events where type = 'asset.disposed' and subject_id = $1`, [A.probox])).rows[0]!.n;
    expect(told).toBe(1);
    for (const about of [A.probox, A.printer]) {
      expect(await asApp(companyId, ownerId, `insert into activity_events (company_id, type, subject_type, subject_id, payload) values ($1, 'asset.disposed', 'asset', $2, '{}')`, [companyId, about])).toBe('42501');
    }
    // A disposed asset no longer changes, is handed to nobody, and is not depreciated again.
    expect((await accountant.c.put(`${base}/assets/${A.probox}`, { name: 'Back again' })).body.error.code).toBe('ASSET_DISPOSED');
    expect((await accountant.c.post(`${base}/custody`, { assetId: A.probox, employeeId: E.Wanjiru })).body.error.code).toBe('ASSET_DISPOSED');
    expect((await accountant.c.post(`${base}/assets/${A.probox}/disposals`, sale)).body.error.code).toBe('ASSET_DISPOSED');
    expect(await asApp(companyId, accountant.id, `update fixed_assets set status = 'active', disposed_on = null where id = $1`, [A.probox])).toBe('42501');
  });

  it('never lets anyone but the owner approve their own request, in the API or the database; catches depreciation up at the disposal', async () => {
    // A printer bought in October and registered after November's run: nothing charged yet.
    const b = await bill('TH-004', '2026-10-20', [{ description: 'Laser printer', net: 48_000_00, account: '6130' }]);
    const made = await accountant.c.post(`${base}/assets`, { billId: b.body.id, line: 1, categoryId: cat.office_equipment, name: 'HP LaserJet' });
    expect(made.status).toBe(201);
    A.printer = made.body.assets[0];
    const off = { kind: 'write_off', date: '2026-12-05', reason: 'Dropped in the move' };
    const asked = await lead.c.post(`${base}/assets/${A.printer}/disposals`, off);
    expect(asked.status).toBe(201);
    const d = asked.body.disposals[0];
    // The lead may approve disposals, but not their own.
    expect(d.canDecide).toBe(false);
    const own = await lead.c.post(`${base}/asset-disposals/${d.id}/decision`, { approve: true });
    expect(own.status).toBe(403);
    expect(own.body.error.message).toContain('someone else');
    const decide = `update asset_disposals set status = 'approved', decided_by = $2, decided_at = now(), journal_entry_id = (select journal_entry_id from depreciation_runs where id = $3) where id = $1`;
    expect(await asApp(companyId, lead.id, decide, [d.id, lead.id, A.runSep])).toBe('42501');
    // Nor as someone else, nor without the right to approve, nor by rewriting what was asked.
    expect(await asApp(companyId, lead.id, decide, [d.id, ownerId, A.runSep])).toBe('42501');
    expect(await asApp(companyId, accountant.id, decide, [d.id, accountant.id, A.runSep])).toBe('42501');
    expect(await asApp(companyId, ownerId, `update asset_disposals set proceeds_minor = 5 where id = $1`, [d.id])).toBe('42501');
    // And the asset can't be marked disposed without an approved disposal.
    expect(await asApp(companyId, lead.id, `update fixed_assets set status = 'disposed', disposed_on = '2026-12-05' where id = $1`, [A.printer])).toBe('42501');
    expect(await asApp(companyId, lead.id, `insert into asset_disposals (company_id, asset_id, kind, disposal_date, reason, requested_by, status, decided_by, decided_at) values ($1, $2, 'write_off', '2026-12-05', 'Slipped', $3, 'declined', $3, now())`, [companyId, A.mon3, lead.id])).toBe('42501');
    expect(await asApp(companyId, viewer.id, `insert into asset_disposals (company_id, asset_id, kind, disposal_date, reason, requested_by) values ($1, $2, 'write_off', '2026-12-05', 'Slipped', $3)`, [companyId, A.mon3, viewer.id])).toBe('42501');

    // Declining needs a reason; then the lead asks again and withdraws; then asks once more and the owner approves.
    expect((await owner.post(`${base}/asset-disposals/${d.id}/decision`, { approve: false })).body.error.code).toBe('REASON_REQUIRED');
    expect((await owner.post(`${base}/asset-disposals/${d.id}/decision`, { approve: false, note: 'Try the repair shop first' })).body.disposals[0].status).toBe('declined');
    const second = (await lead.c.post(`${base}/assets/${A.printer}/disposals`, off)).body.disposals[0];
    expect((await accountant.c.post(`${base}/asset-disposals/${second.id}/withdraw`)).status).toBe(403);
    expect((await lead.c.post(`${base}/asset-disposals/${second.id}/withdraw`)).body.disposals[0].status).toBe('withdrawn');
    const third = (await lead.c.post(`${base}/assets/${A.printer}/disposals`, off)).body.disposals[0];
    const done = await owner.post(`${base}/asset-disposals/${third.id}/decision`, { approve: true });
    expect(done.status).toBe(200);
    // 48,000 over eight years is 500 a month: October and November are charged at the disposal, none for December.
    expect(done.body.charged).toEqual([
      { month: '2026-10', amount: 500_00, postedOn: '2026-12-05', atDisposal: true },
      { month: '2026-11', amount: 500_00, postedOn: '2026-12-05', atDisposal: true },
    ]);
    expect(done.body.disposals[0]).toMatchObject({ status: 'approved', bookValue: 47_000_00, gain: -47_000_00 });
    expect(await entry(companyId, `source_type = 'asset' and source_id = $2`, [third.id])).toMatchObject({ net: { '6700': 1_000_00, '7020': 47_000_00, '1530': -48_000_00 } });

    // The owner may approve their own. A monitor sold for more than its book value, before any run has reached December.
    const mine = (await owner.post(`${base}/assets/${A.mon3}/disposals`, { kind: 'sale', date: '2026-12-10', proceeds: 19_000_00, channel: 'mpesa', reason: 'Sold to a member of staff' })).body.disposals[0];
    expect(mine.canDecide).toBe(true);
    const sold = await owner.post(`${base}/asset-disposals/${mine.id}/decision`, { approve: true });
    expect(sold.body.disposals[0]).toMatchObject({ bookValue: 2_000_000 - 3 * 55_556, gain: 1_900_000 - (2_000_000 - 3 * 55_556), vatAmount: 0 });
    expect(await entry(companyId, `source_type = 'asset' and source_id = $2`, [mine.id])).toMatchObject({ prepared_by: ownerId, approved_by: null, net: { '1020': 19_000_00, '1505': 166_668, '1500': -20_000_00, '4520': -66_668 } });

    // A disposal dated in a month depreciation has already been run for waits for that run to be undone.
    const late = (await accountant.c.post(`${base}/assets/${A.mon1}/disposals`, { kind: 'write_off', date: '2026-11-15', reason: 'Cracked screen' })).body.disposals[0];
    const refused = await owner.post(`${base}/asset-disposals/${late.id}/decision`, { approve: true });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('DEPRECIATION_AHEAD');
    expect((await accountant.c.get(`${base}/assets/${A.mon1}`)).body.asset.status).toBe('active');
    // And a run can't be undone once one of its assets has gone.
    expect((await accountant.c.post(`${base}/assets/depreciation/runs/${A.runNov}/undo`, { reason: 'For the monitor' })).body.error.code).toBe('ASSET_DISPOSED');
    expect((await owner.post(`${base}/asset-disposals/${late.id}/decision`, { approve: false, note: 'Date it in December' })).status).toBe(200);
    // The register still agrees with the books, account by account, after all of it.
    const books = (await owner.get(`${base}/assets`)).body.books as { account: string; agrees: boolean }[];
    expect(books.filter((x) => !x.agrees).map((x) => x.account)).toEqual(['1510', '1515']);
  });

  it('keeps a vehicle’s details, fuel and trips, and reminds Home of what falls due within 30 days', async () => {
    expect((await accountant.c.put(`${base}/assets/${A.laptop}/vehicle`, { registration: 'KDA 123A' })).body.error.code).toBe('NOT_A_VEHICLE');
    expect((await viewer.c.put(`${base}/assets/${A.hilux}/vehicle`, { registration: 'KDA 123A' })).status).toBe(403);
    expect((await accountant.c.put(`${base}/assets/${A.hilux}/vehicle`, { registration: '!' })).body.error.code).toBe('INVALID_REGISTRATION');
    expect((await accountant.c.post(`${base}/assets/${A.hilux}/fuel`, { date: '2026-12-01', litres: 40, amount: 7_200_00 })).body.error.code).toBe('VEHICLE_DETAILS_NEEDED');
    const saved = await accountant.c.put(`${base}/assets/${A.hilux}/vehicle`, {
      registration: 'kda  123a', logbookNumber: 'K1234567X', makeModel: 'Toyota Hilux 2.4', inspectionDue: '2026-12-10', serviceDueOn: '2027-01-05', serviceDueKm: 60_000, odometerKm: 58_000, ratePerKm: 60_00,
    });
    expect(saved.body).toEqual({ assetId: A.hilux, registration: 'KDA 123A' });
    expect((await accountant.c.put(`${base}/assets/${A.hilux}`, { insuranceEnd: '2026-12-30' })).status).toBe(200);
    expect((await accountant.c.put(`${base}/assets/${A.laptop}`, { warrantyEnd: '2027-01-10', insuranceEnd: '2027-06-30' })).status).toBe(200);

    const project = (await owner.post(`${base}/projects`, { name: 'Kisumu site survey', status: 'active' })).body.id;
    const fuel = await accountant.c.post(`${base}/assets/${A.hilux}/fuel`, { date: '2026-12-12', litres: 45.5, amount: 8_190_00, odometerKm: 59_200, note: 'Shell Westlands' });
    expect(fuel.status).toBe(201);
    const badFuel = async (patch: object) => (await accountant.c.post(`${base}/assets/${A.hilux}/fuel`, { date: '2026-12-12', litres: 40, amount: 7_200_00, ...patch })).body.error?.code;
    expect(await badFuel({ litres: 0 })).toBe('INVALID_LITRES');
    expect(await badFuel({ litres: 1.234 })).toBe('INVALID_LITRES');
    expect(await badFuel({ date: '2026-12-20' })).toBe('INVALID_DATE');
    expect(await badFuel({ amount: 0 })).toBe('INVALID_AMOUNT');
    expect(await badFuel({ claimId: project })).toBe('INVALID_LINK');
    expect(await badFuel({ odometerKm: -1 })).toBe('INVALID_ODOMETER');
    expect((await viewer.c.post(`${base}/assets/${A.hilux}/fuel`, { date: '2026-12-12', litres: 40, amount: 7_200_00 })).status).toBe(403);
    // Fuel paid by an expense claim of one's own links to it; someone else's private claim does not.
    const claim = (await accountant.c.post(`${base}/claims`, { title: 'Fuel', lines: [{ date: '2026-12-13', description: 'Diesel', account: '6400', amount: 5_000_00 }] })).body.id;
    expect((await accountant.c.post(`${base}/assets/${A.hilux}/fuel`, { date: '2026-12-13', litres: 28, amount: 5_000_00, claimId: claim })).status).toBe(201);
    expect((await lead.c.post(`${base}/assets/${A.hilux}/fuel`, { date: '2026-12-13', litres: 28, amount: 5_000_00, claimId: claim })).body.error.code).toBe('INVALID_LINK');

    const trip = await accountant.c.post(`${base}/assets/${A.hilux}/trips`, { date: '2026-12-14', startKm: 59_200, endKm: 59_320, purpose: 'Site visit, Kisumu road', driver: 'Wanjiru', projectId: project, billable: true });
    expect(trip.status).toBe(201);
    // 120 km at the vehicle's KES 60 a kilometre.
    expect(trip.body).toMatchObject({ km: 120, amount: 7_200_00 });
    expect((await accountant.c.post(`${base}/assets/${A.hilux}/trips`, { date: '2026-12-15', startKm: 59_320, endKm: 59_350, purpose: 'Bank run' })).body.amount).toBe(0);
    const badTrip = async (patch: object) => (await accountant.c.post(`${base}/assets/${A.hilux}/trips`, { date: '2026-12-15', startKm: 59_350, endKm: 59_400, purpose: 'Errand', ...patch })).body.error?.code;
    expect(await badTrip({ endKm: 59_350 })).toBe('INVALID_ODOMETER');
    expect(await badTrip({ purpose: '' })).toBe('PURPOSE_REQUIRED');
    expect(await badTrip({ billable: true })).toBe('PROJECT_REQUIRED');
    expect(await badTrip({ projectId: A.hilux })).toBe('INVALID_PROJECT');
    expect(await badTrip({ startKm: 1.5 })).toBe('INVALID_ODOMETER');
    expect(await asApp(companyId, accountant.id,
      `insert into vehicle_trips (company_id, asset_id, trip_date, start_km, end_km, purpose, project_id, billable, rate_per_km_minor, amount_minor, created_by) values ($1, $2, '2026-12-15', 10, 20, 'x', $3, true, 6000, 1, $4)`,
      [companyId, A.hilux, project, accountant.id])).toBe('23514');

    // The project's name shows only to someone who sees projects (the viewer doesn't).
    expect((await viewer.c.get(`${base}/assets/${A.hilux}`)).body.vehicle.trips.map((t: { project: string | null }) => t.project)).toEqual([null, null]);
    const detail = (await accountant.c.get(`${base}/assets/${A.hilux}`)).body;
    expect(detail.vehicle.details).toMatchObject({ registration: 'KDA 123A', odometerKm: 59_350, serviceDueKm: 60_000, ratePerKm: 60_00 });
    expect(detail.vehicle.fuel).toHaveLength(2);
    expect(detail.vehicle.trips.map((t: { km: number; project: string | null; amount: number }) => [t.km, t.project, t.amount])).toEqual([[30, null, 0], [120, 'Kisumu site survey', 7_200_00]]);
    const fleet = (await viewer.c.get(`${base}/assets/vehicles`)).body.vehicles;
    expect(fleet.find((v: { id: string }) => v.id === A.hilux)).toMatchObject({ registration: 'KDA 123A', fuelThisYear: 13_190_00, litresThisYear: 73.5, kmThisYear: 150, billableThisYear: 7_200_00 });
    expect(fleet.find((v: { id: string }) => v.id === A.probox)).toMatchObject({ status: 'disposed', registration: null });

    // Home: the inspection is overdue (red), insurance in 13 days, service in 19, the laptop's warranty in 24.
    const renewals = (await viewer.c.get(`${base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'asset_renewals');
    expect(renewals).toMatchObject({ tone: 'critical', count: 4, overdue: 1 });
    expect(renewals.renewals.map((r: { what: string; days: number; tag: string }) => [r.what, r.days])).toEqual([['inspection', -7], ['insurance', 13], ['service', 19], ['warranty', 24]]);
    // Not for people who don't see assets.
    for (const c of [hr.c, mercy.c]) expect((await c.get(`${base}/home`)).body.attention.some((a: { kind: string }) => a.kind.startsWith('asset_'))).toBe(false);
    // Brought up to date, only what is within 30 days remains; a service within 1,000 km counts even with no date.
    await accountant.c.put(`${base}/assets/${A.hilux}/vehicle`, { registration: 'KDA 123A', inspectionDue: '2027-12-10', serviceDueKm: 60_000, odometerKm: 59_350, ratePerKm: 60_00 });
    await accountant.c.put(`${base}/assets/${A.laptop}`, { warrantyEnd: '2027-03-01' });
    const after = (await owner.get(`${base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'asset_renewals');
    expect(after).toMatchObject({ tone: 'warning', count: 2, overdue: 0 });
    expect(after.renewals.map((r: { what: string; km?: number }) => [r.what, r.km ?? null])).toEqual([['service', 650], ['insurance', null]]);
    expect((await viewer.c.get(`${base}/assets`)).body.assets.find((a: { id: string }) => a.id === A.hilux).renewals.map((r: { what: string }) => r.what)).toEqual(['insurance', 'service']);
  });

  it('sets book depreciation beside the capital allowances for the year, marked as a draft', async () => {
    expect((await hr.c.get(`${base}/assets/tax`)).status).toBe(403);
    expect((await viewer.c.get(`${base}/assets/tax?year=1066`)).body.error.code).toBe('INVALID_YEAR');
    const tax = (await viewer.c.get(`${base}/assets/tax?year=2026`)).body;
    expect(tax.rules).toMatchObject({ id: 'KE-CAPITAL-ALLOWANCES-2026.07', status: 'draft-unreviewed' });
    expect(tax.rules.sources.length).toBeGreaterThan(1);
    const line = (id: string) => tax.lines.find((l: { id: string }) => l.id === id);
    // Computers: 25% of cost a year, in full for the year of first use.
    expect(line(A.laptop)).toMatchObject({ cost: 120_000_00, bookDepreciation: 999_999, writtenDownStart: 120_000_00, allowance: 30_000_00, writtenDownEnd: 90_000_00, balancing: null, taxClass: { key: 'computers', rateBp: 2500 } });
    // The Hilux, first used in 2025: 25% already taken for that year.
    expect(line(A.hilux)).toMatchObject({ writtenDownStart: 2_250_000_00, allowance: 750_000_00, writtenDownEnd: 1_500_000_00, bookDepreciation: 3 * 7_142_857 });
    // Sold this year: no allowance, and the sale price against the written-down value; the gain in the books beside it.
    expect(line(A.probox)).toMatchObject({ disposedOn: '2026-12-05', allowance: 0, writtenDownStart: 900_000_00, balancing: 300_000_00, bookGain: 22_840_908 });
    expect(line(A.printer)).toMatchObject({ balancing: -48_000_00, bookDepreciation: 1_000_00, bookGain: -47_000_00 });
    expect(tax.totals.bookDepreciation).toBe(tax.lines.reduce((t: number, l: { bookDepreciation: number }) => t + l.bookDepreciation, 0));
    expect(tax.totals.difference).toBe(tax.totals.bookDepreciation - tax.totals.allowance);
    // Small items bought in the year, for the 100% deduction an accountant must confirm.
    expect(tax.smallItems).toEqual({ count: 1, cost: 4_500_00, rateBp: 10_000 });
    // Next year the laptop has three instalments left and the sold assets are gone.
    const next = (await viewer.c.get(`${base}/assets/tax?year=2027`)).body;
    expect(next.lines.find((l: { id: string }) => l.id === A.laptop)).toMatchObject({ writtenDownStart: 90_000_00, allowance: 30_000_00, bookDepreciation: 0 });
    expect(next.lines.some((l: { id: string }) => l.id === A.probox)).toBe(false);
  });

  it('changes an asset’s details but never its cost; a new residual value applies from the next month', async () => {
    expect((await viewer.c.put(`${base}/assets/${A.laptop}`, { name: 'Mine' })).status).toBe(403);
    expect((await other.c.put(`${base}/assets/${A.laptop}`, { name: 'Mine' })).status).toBe(404);
    expect((await accountant.c.put(`${base}/assets/${A.laptop}`, { tag: 'AST-0002' })).body.error.code).toBe('DUPLICATE_TAG');
    expect((await accountant.c.put(`${base}/assets/${A.laptop}`, { condition: 'shiny' })).body.error.code).toBe('INVALID_CONDITION');
    expect((await accountant.c.put(`${base}/assets/${A.laptop}`, { residual: 120_000_00 })).body.error.code).toBe('INVALID_AMOUNT');
    const changed = await accountant.c.put(`${base}/assets/${A.laptop}`, { tag: 'LAP-01', location: 'Mombasa office', residual: 12_000_00, cost: 1 });
    expect(changed.status).toBe(200);
    expect(changed.body.asset).toMatchObject({ tag: 'LAP-01', location: 'Mombasa office', residual: 12_000_00, cost: 120_000_00, serialNumber: 'DL-7450-0091', warrantyEnd: '2027-03-01' });
    // What is left to charge, over the 33 months left.
    expect(changed.body.upcoming[0]).toEqual({ month: '2026-12', amount: Math.round((12_000_000 - 1_200_000 - 999_999) / 33), bookValue: 12_000_000 - 999_999 - Math.round((12_000_000 - 1_200_000 - 999_999) / 33) });
    expect((await pg.query(`select 1 from audit_log where company_id = $1 and action = 'asset.changed'`, [companyId])).rows.length).toBeGreaterThan(0);
  });

  it('the migration gives companies made before it the same grants, the machinery accounts and the names of their people', async () => {
    const o = await onboard('owner@zamani.co.ke', 'Zamani Ltd');
    const emp = await o.c.post(`/v1/companies/${o.companyId}/people/employees`, { name: 'Baraka Mwangi', startDate: '2026-02-02', kraPin: 'A000000012Z' });
    expect(emp.status).toBe(201);
    // As if made before 0029.
    await pg.query(`delete from role_permissions where company_id = $1 and module = 'assets'`, [o.companyId]);
    await pg.query(`delete from accounts where company_id = $1 and code in ('1540', '1545')`, [o.companyId]);
    await pg.query(`delete from employee_names where company_id = $1`, [o.companyId]);
    const sql = migrations().find((m) => m.name === '0029_assets.sql')!.sql;
    const backfill = sql.slice(sql.indexOf('-- --------------------------------------------- existing companies catch up'), sql.lastIndexOf('commit;'));
    await pg.exec(backfill);
    const grants = async () => (await pg.query<{ g: string }>(
      `select r.name || ' ' || rp.action as g from role_permissions rp join roles r on r.id = rp.role_id where rp.company_id = $1 and rp.module = 'assets' order by 1`, [o.companyId])).rows.map((r) => r.g);
    const expected = SYSTEM_ROLES.flatMap((r) => r.grants.filter(([m]) => m === 'assets').map(([, a]) => `${r.name} ${a}`)).sort();
    expect(await grants()).toEqual(expected);
    expect(expected).toHaveLength(7 + 3 + 1);
    expect((await pg.query(`select code, is_contra from accounts where company_id = $1 and code in ('1540', '1545') order by code`, [o.companyId])).rows).toEqual([{ code: '1540', is_contra: false }, { code: '1545', is_contra: true }]);
    expect((await pg.query(`select full_name, status from employee_names where company_id = $1`, [o.companyId])).rows).toEqual([{ full_name: 'Baraka Mwangi', status: 'active' }]);
    // Running it again adds nothing; every table is forced again.
    await pg.exec(backfill);
    expect(await grants()).toEqual(expected);
    const { rows: loose } = await pg.query(`select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity`);
    expect(loose).toEqual([]);
    // A change of name or status reaches the names table by itself.
    await o.c.put(`/v1/companies/${o.companyId}/people/employees/${emp.body.employee.id}`, { name: 'Baraka M. Mwangi', startDate: '2026-02-02', kraPin: 'A000000012Z', status: 'on_leave' });
    expect((await pg.query(`select full_name, status from employee_names where company_id = $1`, [o.companyId])).rows).toEqual([{ full_name: 'Baraka M. Mwangi', status: 'on_leave' }]);
    // Machinery works for a new company and an old one alike.
    expect((await o.c.get(`/v1/companies/${o.companyId}/assets/categories`)).body.categories.find((c: { kind: string }) => c.kind === 'machinery')).toMatchObject({ assetAccount: '1540', accumulatedAccount: '1545' });
  });
});
