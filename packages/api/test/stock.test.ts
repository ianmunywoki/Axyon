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
import { allocate } from '../src/services/stock.js';
import { registerForVat } from './vat-kit.js';

// Products and stock, with purchase orders (services/stock.ts, services/purchasing.ts, migration
// 0028): the module switch, items and who sees prices, every posting, both valuation methods,
// negative stock, transfers, batches and serial numbers, purchase orders and their approval, goods
// received, the three-way match and its approval, sales and returns, counts and the stock adjustment
// limit, another company, and each database guard called as the app's own role.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-17T08:00:00Z');
const TODAY = '2026-12-17';
let pg: PGlite;
let app: FastifyInstance;

class Client {
  cookie?: string;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({ method, url, ...(body !== undefined ? { payload: body as object } : {}), headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {} });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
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

async function member(companyId: string, email: string, role: string) {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await signIn(c, email, 'Team password 2026!');
  return { c, id };
}

/** Runs SQL as the app's database role, as a given person in a given company. Rolls back if it throws. */
async function asApp<T>(companyId: string, userId: string, fn: (q: (t: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>) {
  return pg.transaction(async (tx) => {
    await tx.query(`set local role axyon_app`);
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return fn((t, p) => tx.query(t, p as never[]) as never);
  });
}

async function company(name: string, email: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName: name, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await registerForVat(pg, signup.body.companyId);
  await signIn(c, email, 'Nairobi rains in November');
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string, base: `/v1/companies/${signup.body.companyId}` };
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

describe('products and stock', () => {
  let o: Awaited<ReturnType<typeof company>>;
  let base: string;
  let partner: Awaited<ReturnType<typeof member>>;
  let accountant: Awaited<ReturnType<typeof member>>;
  let keeper: Awaited<ReturnType<typeof member>>;
  let buyer: Awaited<ReturnType<typeof member>>;
  let billing: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let sales: Awaited<ReturnType<typeof member>>;
  let main: string;
  let van: string;
  let paper: string;
  let supplier: string;
  let client: string;

  /** Debits less credits on an account, in cents. */
  const bal = async (code: string, companyId = o.companyId) =>
    Number((await pg.query<{ v: string }>(`select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = $2`, [companyId, code])).rows[0]!.v);
  const item = async (id: string, who: Client = o.c) => (await who.get(`${base}/stock/items/${id}`)).body;
  const etims = (n: number) => `KRAMW00420261217${String(n).padStart(5, '0')}`;
  const order = async (who: Client, lines: unknown[], extra: Record<string, unknown> = {}) => who.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: '2026-12-10', lines, ...extra });
  /** Raised by the buyer, approved by the owner, sent by the buyer. */
  const openOrder = async (lines: unknown[]) => {
    const po = await order(buyer.c, lines);
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    expect((await o.c.post(`${base}/purchase-orders/${po.body.id}/approve`)).status).toBe(200);
    expect((await buyer.c.post(`${base}/purchase-orders/${po.body.id}/send`)).status).toBe(200);
    return po.body.id as string;
  };

  beforeAll(async () => {
    o = await company('Duka Ltd', 'ian@duka.co.ke');
    base = o.base;
    partner = await member(o.companyId, 'partner@duka.co.ke', 'Owner');
    accountant = await member(o.companyId, 'books@duka.co.ke', 'Accountant');
    keeper = await member(o.companyId, 'store@duka.co.ke', 'Storekeeper');
    buyer = await member(o.companyId, 'buyer@duka.co.ke', 'Purchases');
    billing = await member(o.companyId, 'billing@duka.co.ke', 'Billing');
    viewer = await member(o.companyId, 'auditor@duka.co.ke', 'Viewer');
    sales = await member(o.companyId, 'sales@duka.co.ke', 'Sales');
    supplier = (await o.c.post(`${base}/suppliers`, { name: 'Paper Mills EA', kraPin: 'P051112223K', defaultAccount: '6900' })).body.id;
    client = (await o.c.post(`${base}/clients`, { name: 'Mto Water Services', kraPin: 'P051234567A' })).body.id;
  });

  it('is off, and shows nothing, until the company says it sells or holds goods', async () => {
    expect((await keeper.c.get(`${base}/stock/settings`)).body).toMatchObject({ enabled: false, valuation: 'average', allowNegative: false, canChange: false });
    // Even the owner's grants count for nothing while it is off.
    expect((await o.c.get(`${base}/access`)).body.permissions.filter((p: string) => /^(inventory|purchasing):/.test(p))).toEqual([]);
    for (const path of ['/stock/items', '/stock/locations', '/stock/counts', '/stock/movements', '/purchase-orders', '/stock/receiving']) {
      const refused = await o.c.get(`${base}${path}`);
      expect(refused.status, path).toBe(403);
      // The true reason, not the owner's role.
      expect(refused.body.error.message, path).toMatch(/^This company doesn’t sell or hold goods/);
    }
    expect((await o.c.get(`${base}/access`)).body.holdsGoods).toBe(false);
    expect((await o.c.post(`${base}/stock/items`, { name: 'Paper' })).status).toBe(403);
    expect((await o.c.get(`${base}/approval-limits`)).body.limits.map((l: { key: string }) => l.key)).toEqual(['journal', 'asset_capitalisation', 'petty_cash', 'bank_charge_kept']);
    // The database refuses goods too, whatever the app does.
    await expect(asApp(o.companyId, o.userId, (q) =>
      q(`insert into catalogue_items (company_id, name, unit_price_minor, created_by, kind, inventory_account, cost_account) values ($1, 'Smuggled', 0, $2, 'stocked', '1200', '5050')`, [o.companyId, o.userId]),
    )).rejects.toThrow(/stock module/);

    // Switching it on: company-settings admins only (the owner by default).
    for (const who of [accountant, keeper, viewer, sales]) expect((await who.c.put(`${base}/stock/settings`, { enabled: true })).status).toBe(403);
    expect((await o.c.put(`${base}/stock/settings`, { enabled: 'yes' })).status).toBe(400);
    expect((await o.c.put(`${base}/stock/settings`, { valuation: 'lifo' })).body.error.code).toBe('INVALID_VALUATION');
    const on = await o.c.put(`${base}/stock/settings`, { enabled: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ enabled: true, valuation: 'average', allowNegative: false, valuationFixed: false, canChange: true });
    await expect(asApp(o.companyId, accountant.id, (q) => q(`update stock_settings set allow_negative = true`))).rejects.toThrow();

    const locations = (await o.c.get(`${base}/stock/locations`)).body;
    expect(locations).toMatchObject([{ name: 'Main store', kind: 'store', main: true, active: true, itemsHeld: 0 }]);
    main = locations[0].id;
    expect((await o.c.get(`${base}/access`)).body.permissions).toEqual(expect.arrayContaining(['inventory:view', 'inventory:approve', 'purchasing:approve']));
    expect((await o.c.get(`${base}/approval-limits`)).body.limits).toEqual(expect.arrayContaining([{ key: 'stock_adjustment', amount: 1_000_000, recommended: 1_000_000 }]));
    const { rows } = await pg.query(`select 1 from audit_log where company_id = $1 and action = 'stock.settings_changed'`, [o.companyId]);
    expect(rows).toHaveLength(1);
  });

  it('offers the stock areas in the role editor only once the company holds goods', async () => {
    const other = await company('Services Only Ltd', 'boss@services.co.ke');
    const off = (await other.c.get(`${other.base}/roles`)).body;
    expect(Object.keys(off.editable)).not.toEqual(expect.arrayContaining(['inventory']));
    expect(off.conflictRules.map((c: { id: string }) => c.id)).not.toContain('approve-own-orders');
    const on = (await o.c.get(`${base}/roles`)).body;
    expect(on.editable).toMatchObject({ inventory: ['view', 'create', 'edit', 'approve'], purchasing: ['view', 'create', 'approve'] });
    expect(on.conflictRules.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(['approve-own-orders', 'approve-own-counts', 'order-and-receive']));
    expect(on.roles.find((r: { name: string }) => r.name === 'Storekeeper')).toMatchObject({ isSystem: true, grants: ['inventory:create', 'inventory:view'], conflicts: [] });
  });

  it('gives each standard role only what the job needs, and names the duties that cross', () => {
    const grants = (name: string) => SYSTEM_ROLES.find((r) => r.name === name)!.grants.map(([m, a]) => `${m}:${a}`).filter((g) => /^(inventory|purchasing):/.test(g)).sort();
    expect(grants('Storekeeper')).toEqual(['inventory:create', 'inventory:view']);
    expect(grants('Purchases')).toEqual(['inventory:view', 'purchasing:create', 'purchasing:view']);
    expect(grants('Accountant')).toEqual(['inventory:view', 'purchasing:view']);
    expect(grants('Viewer')).toEqual(['inventory:view']);
    for (const name of ['Billing', 'HR', 'Sales', 'Employee', 'Project manager']) expect(grants(name), name).toEqual([]);
    for (const r of SYSTEM_ROLES.filter((x) => x.name !== 'Owner')) {
      const ids = conflictsOf(r.grants.map(([m, a]) => `${m}:${a}`)).map((c) => c.id);
      expect(ids.filter((i) => ['approve-own-orders', 'approve-own-counts', 'order-and-receive'].includes(i)), r.name).toEqual([]);
    }
    expect(conflictsOf(['purchasing:create', 'purchasing:approve', 'inventory:create', 'inventory:approve']).map((c) => `${c.id} ${c.level}`))
      .toEqual(['approve-own-orders stopped', 'approve-own-counts watch', 'order-and-receive watch']);
  });

  it('keeps goods in the one catalogue, with a code, accounts and reorder points; prices only for those who see money', async () => {
    const made = await o.c.post(`${base}/stock/items`, { name: 'Copy paper A4', sku: 'PAPER-A4', unit: 'ream', salePrice: 60_000, purchasePrice: 40_000, reorderLevel: 20, reorderQuantity: 100 });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      name: 'Copy paper A4', sku: 'PAPER-A4', kind: 'stocked', salePrice: 60_000, purchasePrice: 40_000, vat: 'standard', incomeAccount: '4050', inventoryAccount: '1200', costAccount: '5050',
      reorderLevel: 20, reorderQuantity: 100, onHand: 0, onOrder: 0, daysLeft: null, belowReorder: true, value: 0,
    });
    paper = made.body.id;
    expect((await o.c.post(`${base}/stock/items`, { name: 'Other paper', sku: 'paper-a4' })).body.error.code).toBe('DUPLICATE_SKU');
    expect((await o.c.post(`${base}/stock/items`, { name: 'Bad', sku: 'no spaces' })).body.error.code).toBe('INVALID_SKU');
    expect((await o.c.post(`${base}/stock/items`, { name: 'Bad', inventoryAccount: '1010' })).body.error.code).toBe('INVALID_ACCOUNT');
    expect((await o.c.post(`${base}/stock/items`, { name: 'Bad', costAccount: '4000' })).body.error.code).toBe('INVALID_ACCOUNT');
    expect((await o.c.post(`${base}/stock/items`, { name: 'Bad', kind: 'service' })).body.error.code).toBe('INVALID_KIND');
    expect((await o.c.post(`${base}/stock/items`, { name: 'Bad', trackBatches: true, trackSerials: true })).body.error.code).toBe('INVALID_TRACKING');
    expect((await o.c.post(`${base}/stock/items`, { name: 'Bad', reorderLevel: -1 })).body.error.code).toBe('INVALID_QUANTITY');
    const bags = await o.c.post(`${base}/stock/items`, { name: 'Carrier bags', kind: 'non_stocked', salePrice: 1_000, costAccount: '6900' });
    expect(bags.body).toMatchObject({ kind: 'non_stocked', inventoryAccount: null, costAccount: '6900', daysLeft: null, belowReorder: false });

    // Only item managers add or change goods; the storekeeper, the buyer and the books can't.
    for (const who of [keeper, buyer, accountant, viewer]) {
      expect((await who.c.post(`${base}/stock/items`, { name: 'Mine' })).status).toBe(403);
      expect((await who.c.put(`${base}/stock/items/${paper}`, { salePrice: 1 })).status).toBe(403);
    }
    await expect(asApp(o.companyId, keeper.id, (q) => q(`update catalogue_items set reorder_level = 1 where id = $1`, [paper]))).rejects.toThrow(/inventory editing/);

    // The storekeeper sees quantities: no prices, accounts or values anywhere.
    const seen = await keeper.c.get(`${base}/stock/items`);
    expect(seen.status).toBe(200);
    expect(seen.body.seesMoney).toBe(false);
    expect(JSON.stringify(seen.body)).not.toMatch(/salePrice|purchasePrice|value|Account/i);
    expect(JSON.stringify(await item(paper, keeper.c))).not.toMatch(/salePrice|purchasePrice|"value"|Account/);
    // The Viewer and the Accountant see what it is worth; Billing and Sales have no stock pages.
    expect((await viewer.c.get(`${base}/stock/items`)).body).toMatchObject({ seesMoney: true, totalValue: 0 });
    expect((await accountant.c.get(`${base}/stock/items`)).body.items[0]).toHaveProperty('salePrice');
    for (const who of [billing, sales]) expect((await who.c.get(`${base}/stock/items`)).status).toBe(403);
    // Goods are sold from the same list as services.
    expect((await billing.c.get(`${base}/catalogue`)).body.find((i: { id: string }) => i.id === paper)).toMatchObject({ kind: 'stocked', sku: 'PAPER-A4', unitPrice: 60_000 });
  });

  it('adds locations, by item managers only', async () => {
    const list = await o.c.post(`${base}/stock/locations`, { name: 'Van KDA 123X', kind: 'van' });
    expect(list.status).toBe(201);
    van = list.body.find((l: { name: string }) => l.name === 'Van KDA 123X').id;
    expect((await o.c.post(`${base}/stock/locations`, { name: 'van kda 123x' })).body.error.code).toBe('DUPLICATE_LOCATION');
    expect((await o.c.post(`${base}/stock/locations`, { name: 'Moon', kind: 'rocket' })).body.error.code).toBe('INVALID_LOCATION');
    expect((await keeper.c.post(`${base}/stock/locations`, { name: 'Shed' })).status).toBe(403);
    expect((await o.c.put(`${base}/stock/locations/${main}`, { active: false })).body.error.code).toBe('MAIN_LOCATION');
    await expect(asApp(o.companyId, keeper.id, (q) => q(`insert into stock_locations (id, company_id, name, created_by) values (gen_random_uuid(), $1, 'Shed', $2)`, [o.companyId, keeper.id])))
      .rejects.toThrow(/inventory editing/);
    // The order form gets its own short lists: suppliers, goods with buying prices, and where to deliver.
    const options = await buyer.c.get(`${base}/purchase-orders/options`);
    expect(options.body).toMatchObject({ suppliers: [{ name: 'Paper Mills EA' }], locations: [{ name: 'Main store', main: true }, { name: 'Van KDA 123X' }] });
    expect(options.body.items.map((i: { name: string; purchasePrice: number | null }) => [i.name, i.purchasePrice])).toEqual([['Carrier bags', null], ['Copy paper A4', 40_000]]);
    expect((await keeper.c.get(`${base}/purchase-orders/options`)).status).toBe(403);
  });

  it('brings in opening stock: the owner alone, Dr inventory, Cr opening balance equity', async () => {
    const lines = [{ itemId: paper, locationId: main, quantity: 10, unitCost: 30_000 }];
    for (const who of [partner, keeper, accountant]) expect((await who.c.post(`${base}/stock/opening`, { date: TODAY, lines })).status).toBe(403);
    expect((await o.c.post(`${base}/stock/opening`, { date: '2026-12-18', lines })).body.error.code).toBe('INVALID_DATE');
    expect((await o.c.post(`${base}/stock/opening`, { date: TODAY, lines: [{ ...lines[0], quantity: 1.0005 }] })).body.error.code).toBe('INVALID_QUANTITY');
    const done = await o.c.post(`${base}/stock/opening`, { date: '2026-12-01', lines });
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({ lines: 1, value: 300_000 });
    expect([await bal('1200'), await bal('3400')]).toEqual([300_000, -300_000]);
    expect(await item(paper)).toMatchObject({ onHand: 10, value: 300_000, belowReorder: true, locations: [{ locationId: main, quantity: 10 }] });
    // The method is fixed once stock has moved.
    expect((await o.c.put(`${base}/stock/settings`, { valuation: 'fifo' })).body.error.code).toBe('VALUATION_FIXED');
    await expect(asApp(o.companyId, o.userId, (q) => q(`update stock_settings set valuation = 'fifo', updated_by = $1`, [o.userId]))).rejects.toThrow(/fixed once stock has moved/);
    expect((await o.c.get(`${base}/stock/settings`)).body.valuationFixed).toBe(true);
  });

  it('raises a purchase order as a draft, approved by someone other than the raiser (the owner excepted)', async () => {
    expect((await keeper.c.post(`${base}/purchase-orders`, {})).status).toBe(403);
    expect((await accountant.c.post(`${base}/purchase-orders`, {})).status).toBe(403);
    expect((await order(buyer.c, [])).body.error.code).toBe('INVALID_LINES');
    expect((await order(buyer.c, [{ itemId: paper, quantity: 0 }])).body.error.code).toBe('INVALID_QUANTITY');
    expect((await order(buyer.c, [{ description: 'Delivery', quantity: 1, unitPrice: 100, account: '4000' }])).body.error.code).toBe('INVALID_ACCOUNT');
    expect((await buyer.c.post(`${base}/purchase-orders`, { supplierId: client, lines: [{ itemId: paper, quantity: 1 }] })).body.error.code).toBe('SUPPLIER_REQUIRED');

    const po = await order(buyer.c, [{ itemId: paper, quantity: 100 }, { description: 'Delivery to the store', quantity: 1, unitPrice: 250_000, vat: 'standard' }], { expectedOn: '2026-12-15' });
    expect(po.status).toBe(201);
    // The item's buying price and VAT; stocked goods clear through goods received not invoiced.
    expect(po.body).toMatchObject({
      number: 'PO-2026-0001', status: 'draft', supplier: 'Paper Mills EA', deliverTo: 'Main store', net: 4_250_000, vat: 680_000, gross: 4_930_000, raisedByYou: true,
      lines: [{ line: 1, stocked: true, quantity: 100, unitPrice: 40_000, account: '2005', net: 4_000_000, received: 0, billed: 0 }, { line: 2, stocked: false, account: '6900', net: 250_000 }],
      can: { edit: true, approve: false, send: false, receive: false },
    });
    const id = po.body.id;
    // Home tells approvers, never the raiser.
    const kinds = async (who: Client) => (await who.get(`${base}/home`)).body.attention.map((a: { kind: string }) => a.kind);
    expect(await kinds(o.c)).toContain('orders_to_approve');
    expect(await kinds(buyer.c)).not.toContain('orders_to_approve');
    const changed = await buyer.c.put(`${base}/purchase-orders/${id}`, { notes: 'Deliver before noon' });
    expect(changed.body).toMatchObject({ notes: 'Deliver before noon', gross: 4_930_000 });
    // Nothing is received, sent or billed on a draft.
    expect((await keeper.c.post(`${base}/purchase-orders/${id}/receipts`, { lines: [{ line: 1, quantity: 1 }] })).body.error.code).toBe('ORDER_NOT_OPEN');
    expect((await buyer.c.post(`${base}/purchase-orders/${id}/send`)).body.error.code).toBe('ORDER_NOT_APPROVED');
    expect((await buyer.c.post(`${base}/purchase-orders/${id}/bill`, { billDate: TODAY })).body.error.code).toBe('ORDER_NOT_OPEN');

    // The buyer can't approve at all; a partner who raised an order can't approve their own.
    expect((await buyer.c.post(`${base}/purchase-orders/${id}/approve`)).status).toBe(403);
    const theirs = await order(partner.c, [{ itemId: paper, quantity: 1 }]);
    const refused = await partner.c.post(`${base}/purchase-orders/${theirs.body.id}/approve`);
    expect([refused.status, refused.body.error.message]).toEqual([403, 'You raised this order, so someone else must approve it.']);
    // The database says the same, called as the app's own role.
    await expect(asApp(o.companyId, partner.id, (q) =>
      q(`update purchase_orders set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [theirs.body.id, partner.id]))).rejects.toThrow(/Someone else/);
    await expect(asApp(o.companyId, buyer.id, (q) =>
      q(`update purchase_orders set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [id, buyer.id]))).rejects.toThrow(/Someone else/);
    await expect(asApp(o.companyId, keeper.id, (q) =>
      q(`insert into purchase_orders (id, company_id, number, supplier_id, location_id, order_date, lines, net_minor, vat_minor, gross_minor, created_by)
         values (gen_random_uuid(), $1, 'PO-2026-0099', $2, $3, '2026-12-10', '[{}]', 0, 0, 0, $4)`, [o.companyId, supplier, main, keeper.id]))).rejects.toThrow(/raised as a draft/);
    // The partner approves the buyer's; the owner may approve their own.
    const approved = await partner.c.post(`${base}/purchase-orders/${id}/approve`);
    expect(approved.body).toMatchObject({ status: 'approved', approvedBy: 'partner', can: { edit: false, approve: false, send: true } });
    expect((await buyer.c.put(`${base}/purchase-orders/${id}`, { notes: 'Changed my mind' })).body.error.code).toBe('ORDER_NOT_DRAFT');
    await expect(asApp(o.companyId, buyer.id, (q) => q(`update purchase_orders set gross_minor = 1 where id = $1`, [id]))).rejects.toThrow(/Only a draft order changes/);
    const own = await order(o.c, [{ itemId: paper, quantity: 2 }]);
    expect((await o.c.post(`${base}/purchase-orders/${own.body.id}/approve`)).body.status).toBe('approved');
    // Cancelling needs a reason, and is refused once goods have come in (below).
    expect((await buyer.c.post(`${base}/purchase-orders/${own.body.id}/cancel`, {})).body.error.code).toBe('REASON_REQUIRED');
    expect((await buyer.c.post(`${base}/purchase-orders/${own.body.id}/cancel`, { reason: 'Ordered twice' })).body).toMatchObject({ status: 'cancelled', cancelReason: 'Ordered twice' });
    expect((await partner.c.post(`${base}/purchase-orders/${theirs.body.id}/cancel`, { reason: 'Not needed' })).body.status).toBe('cancelled');
    expect((await buyer.c.post(`${base}/purchase-orders/${id}/send`)).body).toMatchObject({ status: 'sent', can: { receive: false, bill: true } });
    expect((await o.c.get(`${base}/stock/items`)).body.items.find((i: { id: string }) => i.id === paper).onOrder).toBe(100);
  });

  it('receives goods against the order: Dr inventory, Cr goods received not invoiced, at the order’s price', async () => {
    const waiting = await keeper.c.get(`${base}/stock/receiving`);
    expect(waiting.status).toBe(200);
    expect(waiting.body).toMatchObject([{ number: 'PO-2026-0001', supplier: 'Paper Mills EA', lines: [{ line: 1, ordered: 100, received: 0, toCome: 100, stocked: true }, { line: 2, toCome: 1 }] }]);
    // No prices for the storekeeper, and no purchase orders page.
    expect(JSON.stringify(waiting.body)).not.toMatch(/unitPrice|net|gross|value/);
    expect((await keeper.c.get(`${base}/purchase-orders`)).status).toBe(403);
    expect((await buyer.c.get(`${base}/stock/receiving`)).status).toBe(403);
    const id = waiting.body[0].id;
    const receipts = `${base}/purchase-orders/${id}/receipts`;
    expect((await buyer.c.post(receipts, { lines: [{ line: 1, quantity: 1 }] })).status).toBe(403);
    expect((await keeper.c.post(receipts, { lines: [{ line: 9, quantity: 1 }] })).body.error.code).toBe('INVALID_LINES');
    expect((await keeper.c.post(receipts, { lines: [{ line: 1, quantity: 101 }] })).body.error.code).toBe('MORE_THAN_ORDERED');
    expect((await keeper.c.post(receipts, { date: '2026-12-09', lines: [{ line: 1, quantity: 1 }] })).body.error.code).toBe('INVALID_DATE');

    const before = [await bal('1200'), await bal('2005')];
    const grn = await keeper.c.post(receipts, { date: '2026-12-12', lines: [{ line: 1, quantity: 60 }], note: 'Two pallets' });
    expect(grn.status).toBe(201);
    expect(grn.body).toMatchObject({ number: 'GRN-2026-0001', order: 'PO-2026-0001', orderStatus: 'part_received', location: 'Main store', lines: [{ line: 1, quantity: 60 }] });
    expect(grn.body).not.toHaveProperty('value');
    expect([await bal('1200') - before[0]!, await bal('2005') - before[1]!]).toEqual([2_400_000, -2_400_000]);
    // Weighted average: 10 at 300.00 and 60 at 400.00.
    expect(await item(paper)).toMatchObject({ onHand: 70, value: 2_700_000, onOrder: 40, belowReorder: false });
    expect((await keeper.c.post(receipts, { lines: [{ line: 1, quantity: 41 }] })).body.error.message).toMatch(/only 40 still to come/);
    const rest = await keeper.c.post(receipts, { date: '2026-12-14', lines: [{ line: 1, quantity: 40 }, { line: 2, quantity: 1 }] });
    expect(rest.body).toMatchObject({ number: 'GRN-2026-0002', orderStatus: 'received' });
    expect(await bal('2005')).toBe(-4_000_000);
    expect((await keeper.c.post(receipts, { lines: [{ line: 1, quantity: 1 }] })).body.error.code).toBe('ORDER_NOT_OPEN');
    expect((await buyer.c.post(`${base}/purchase-orders/${id}/cancel`, { reason: 'Too late' })).body.error.code).toBe('ORDER_CLOSED');
    const got = await buyer.c.get(`${base}/purchase-orders/${id}`);
    expect(got.body).toMatchObject({ status: 'received', lines: [{ received: 100, billed: 0 }, { received: 1, billed: 0 }], receipts: [{ number: 'GRN-2026-0001', value: 2_400_000 }, { number: 'GRN-2026-0002', value: 1_600_000 }] });
    // Goods received notes and movements are never rewritten, and only receivers write them.
    await expect(asApp(o.companyId, keeper.id, (q) => q(`update goods_receipts set note = 'x'`))).rejects.toThrow(/permission denied/);
    await expect(asApp(o.companyId, o.userId, (q) => q(`update stock_movements set quantity = 1`))).rejects.toThrow(/permission denied/);
    await expect(asApp(o.companyId, o.userId, (q) => q(`delete from stock_movements`))).rejects.toThrow(/permission denied/);
    await expect(asApp(o.companyId, buyer.id, (q) =>
      q(`insert into goods_receipts (id, company_id, number, order_id, location_id, received_on, lines, value_minor, created_by)
         values (gen_random_uuid(), $1, 'GRN-2026-0099', $2, $3, '2026-12-14', '[{}]', 0, $4)`, [o.companyId, id, main, buyer.id]))).rejects.toThrow(/Goods are received/);
  });

  it('matches the supplier’s bill three ways; a bill that matches clears goods received not invoiced and can be paid', async () => {
    const id = (await buyer.c.get(`${base}/purchase-orders`)).body.orders.find((p: { number: string }) => p.number === 'PO-2026-0001').id;
    expect((await keeper.c.post(`${base}/purchase-orders/${id}/bill`, { billDate: TODAY })).status).toBe(403);
    const bill = await buyer.c.post(`${base}/purchase-orders/${id}/bill`, { billDate: '2026-12-15', supplierReference: 'PM-5521', etimsInvoiceNumber: etims(1) });
    expect(bill.status).toBe(201);
    expect(bill.body).toMatchObject({ matchStatus: 'matched', matchFlags: [], net: 4_250_000, vat: 680_000, gross: 4_930_000, vatClaimed: true, purchaseOrder: { number: 'PO-2026-0001' } });
    expect(bill.body.lines.map((l: { expenseAccount: string; net: number }) => [l.expenseAccount, l.net])).toEqual([['2005', 4_000_000], ['6900', 250_000]]);
    expect(await bal('2005')).toBe(0);
    expect(await bal('5050')).toBe(0);
    expect((await buyer.c.get(`${base}/purchase-orders/${id}`)).body).toMatchObject({ status: 'billed', lines: [{ billed: 100 }, { billed: 1 }], bills: [{ number: bill.body.number, matchStatus: 'matched' }] });
    expect((await buyer.c.post(`${base}/purchase-orders/${id}/bill`, { billDate: TODAY })).body.error.code).toBe('ORDER_NOT_OPEN');
    // An ordinary bill can't be booked to goods received not invoiced by hand.
    expect((await buyer.c.post(`${base}/bills`, { supplierId: supplier, billDate: TODAY, lines: [{ description: 'x', net: 100, vat: 'exempt', account: '2005' }] })).body.error.code).toBe('INVALID_ACCOUNT');
    const paid = await o.c.post(`${base}/bills/${bill.body.id}/payment`, { date: TODAY, channel: 'bank', reference: 'FT26121701' });
    expect(paid.status).toBe(201);
  });

  it('flags a bill that differs in price or quantity, and holds payment until someone else approves it', async () => {
    const id = await openOrder([{ itemId: paper, quantity: 10 }]);
    expect((await keeper.c.post(`${base}/purchase-orders/${id}/receipts`, { date: '2026-12-16', lines: [{ line: 1, quantity: 8 }] })).status).toBe(201);
    const before = [await bal('2005'), await bal('5050')];
    // The partner records the supplier's invoice: 10 at 450.00, though 8 came, ordered at 400.00.
    const bill = await partner.c.post(`${base}/purchase-orders/${id}/bill`, {
      billDate: '2026-12-16', supplierReference: 'PM-5530', etimsInvoiceNumber: etims(2), lines: [{ orderLine: 1, quantity: 10, unitPrice: 45_000 }],
    });
    expect(bill.status).toBe(201);
    expect(bill.body.matchStatus).toBe('needs_approval');
    expect(bill.body.matchFlags.map((f: { code: string }) => f.code)).toEqual(['PRICE_DIFFERS', 'MORE_THAN_RECEIVED']);
    expect(bill.body.matchFlags[0].message).toBe('Copy paper A4: billed at KES 450.00 each, ordered at KES 400.00');
    // 4,500.00 through goods received not invoiced; 4,000.00 of it is the goods at the order's price,
    // the other 500.00 is a cost. Two reams still to come sit as a debit until they arrive.
    expect([await bal('2005') - before[0]!, await bal('5050') - before[1]!]).toEqual([400_000, 50_000]);
    expect(await bal('2005')).toBe(80_000);
    // A second invoice for an eleventh ream, with no eTIMS number: flagged, and its VAT can't be
    // claimed, so the VAT (64.00) is a cost of the goods rather than left in the clearing account.
    const extra = await buyer.c.post(`${base}/purchase-orders/${id}/bill`, { billDate: TODAY, lines: [{ orderLine: 1, quantity: 1 }] });
    expect(extra.body.matchFlags.map((f: { code: string }) => f.code)).toEqual(['MORE_THAN_ORDERED']);
    expect(extra.body.vatClaimed).toBe(false);
    expect([await bal('2005') - before[0]!, await bal('5050') - before[1]!]).toEqual([440_000, 56_400]);

    // Not payable: by the API, and by the database called as the owner.
    const pay = await o.c.post(`${base}/bills/${bill.body.id}/payment`, { date: TODAY, channel: 'bank' });
    expect([pay.status, pay.body.error.code]).toEqual([409, 'MATCH_NEEDS_APPROVAL']);
    await expect(asApp(o.companyId, o.userId, (q) =>
      q(`insert into bill_payments (id, company_id, bill_id, payment_date, channel, amount_minor, wht_minor, journal_entry_id, created_by)
         select gen_random_uuid(), $1, $2, '2026-12-17', 'bank', 1, 0, journal_entry_id, $3 from bills where id = $2`, [o.companyId, bill.body.id, o.userId]))).rejects.toThrow(/waits for approval/);
    expect((await o.c.get(`${base}/bills/${bill.body.id}`)).body).toMatchObject({ matchStatus: 'needs_approval', canPay: false, canApproveMatch: true, purchaseOrder: { number: 'PO-2026-0004' } });
    expect((await partner.c.get(`${base}/bills/${bill.body.id}`)).body.canApproveMatch).toBe(false);

    const attention = (await o.c.get(`${base}/home`)).body.attention;
    expect(attention.find((a: { kind: string }) => a.kind === 'bills_to_match')).toMatchObject({ count: 2, tone: 'warning' });
    expect((await partner.c.get(`${base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'bills_to_match')).toMatchObject({ count: 1 });
    // Approving: order approvers only, never whoever recorded the bill (the owner has no exception here: review of pull request 52, L6).
    const approval = `${base}/bills/${bill.body.id}/match-approval`;
    for (const who of [buyer, accountant, keeper]) expect((await who.c.post(approval, {})).status).toBe(403);
    const own = await partner.c.post(approval, {});
    expect([own.status, own.body.error.message]).toEqual([403, 'You recorded this bill, so someone else must approve it.']);
    await expect(asApp(o.companyId, partner.id, (q) =>
      q(`update bills set match_status = 'approved', match_decided_by = $2, match_decided_at = now() where id = $1`, [bill.body.id, partner.id]))).rejects.toThrow(/Someone else/);
    await expect(asApp(o.companyId, buyer.id, (q) =>
      q(`update bills set match_status = 'approved', match_decided_by = $2, match_decided_at = now() where id = $1`, [bill.body.id, buyer.id]))).rejects.toThrow(/Someone else/);
    await expect(asApp(o.companyId, o.userId, (q) => q(`update bills set match_status = 'matched' where id = $1`, [bill.body.id]))).rejects.toThrow();
    const ok = await o.c.post(approval, { note: 'Price rise agreed by phone; two reams follow' });
    expect(ok.body).toMatchObject({ matchStatus: 'approved' });
    expect((await o.c.post(approval, {})).body.error.code).toBe('NOTHING_TO_APPROVE');
    expect((await o.c.get(`${base}/bills/${bill.body.id}`)).body).toMatchObject({ matchStatus: 'approved', matchApprovedBy: 'Ian Owner', matchNote: 'Price rise agreed by phone; two reams follow', canPay: true });
    expect((await o.c.post(`${base}/bills/${bill.body.id}/payment`, { date: TODAY, channel: 'bank', reference: 'FT26121702' })).status).toBe(201);
    // The last two reams arrive: goods received not invoiced is square again for this order.
    await keeper.c.post(`${base}/purchase-orders/${id}/receipts`, { date: TODAY, lines: [{ line: 1, quantity: 2 }] });
    // Only the eleventh ream, billed beyond the order above, is left there as a debit.
    expect(await bal('2005')).toBe(40_000);
    const { rows } = await pg.query(`select 1 from audit_log where company_id = $1 and action = 'bill.match_approved'`, [o.companyId]);
    expect(rows).toHaveLength(1);
  });

  it('takes stocked items out of stock when an invoice is issued, at weighted average cost', async () => {
    const before = await item(paper);
    expect(before).toMatchObject({ onHand: 120, value: 4_700_000 });
    const sale = { clientId: client, issueDate: '2026-12-16', lines: [{ description: 'Copy paper A4', itemId: paper, quantity: 12, rate: 60_000, vat: 'standard', account: '4050' }] };
    const cogs = await bal('5050');
    const inv = await billing.c.post(`${base}/invoices`, sale);
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    // 12 of 120 at an average of 391.67: 4,700.00.
    expect(await item(paper)).toMatchObject({ onHand: 108, value: 4_230_000, soldInWindow: 12 });
    expect(await bal('5050') - cogs).toBe(470_000);
    expect(await bal('4050')).toBe(-720_000);
    const moves = (await viewer.c.get(`${base}/stock/movements?itemId=${paper}`)).body;
    expect(moves.find((m: { kind: string }) => m.kind === 'sold')).toMatchObject({ kind: 'sold', quantity: -12, value: -470_000, sourceType: 'invoice', sourceId: inv.body.id, location: 'Main store' });
    expect(moves.every((m: { value?: number }) => typeof m.value === 'number')).toBe(true);
    expect((await keeper.c.get(`${base}/stock/movements?itemId=${paper}`)).body.some((m: object) => 'value' in m)).toBe(false);
    // The invoice says what it took out of stock (quantities only).
    expect((await billing.c.get(`${base}/invoices/${inv.body.id}`)).body.goods).toEqual([{ itemId: paper, name: 'Copy paper A4', unit: 'ream', sold: 12, returned: 0, places: [{ locationId: main, name: 'Main store', sold: 12, returned: 0, serials: [] }] }]);
    // Days left: 108 on hand at 12 sold in 90 days.
    expect((await o.c.get(`${base}/stock/items`)).body.items.find((i: { id: string }) => i.id === paper)).toMatchObject({ daysLeft: 810, belowReorder: false });

    // More than there is: refused, and no invoice is made.
    const count = async () => (await pg.query<{ n: number }>(`select count(*)::int as n from invoices where company_id = $1`, [o.companyId])).rows[0]!.n;
    const n = await count();
    const tooMany = await billing.c.post(`${base}/invoices`, { ...sale, lines: [{ ...sale.lines[0], quantity: 109 }] });
    expect([tooMany.status, tooMany.body.error.code, tooMany.body.error.message]).toEqual([409, 'NOT_ENOUGH_STOCK', 'There are only 108 of Copy paper A4 at Main store']);
    expect(await count()).toBe(n);
    expect((await billing.c.post(`${base}/invoices`, { ...sale, lines: [{ ...sale.lines[0], itemId: 'nope' }] })).body.error.code).toBe('INVALID_LINES');
    expect((await billing.c.post(`${base}/invoices`, { ...sale, lines: [{ description: 'Paper', itemId: paper, net: 100, vat: 'standard' }] })).body.error.code).toBe('INVALID_QUANTITY');
    expect((await billing.c.post(`${base}/invoices`, { ...sale, stockLocationId: van })).body.error.message).toBe('There are only 0 of Copy paper A4 at Van KDA 123X');
    // The database holds the line too: nothing below zero, called as the app's own role.
    await expect(asApp(o.companyId, billing.id, (q) =>
      q(`insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, source_type, source_id, moved_on, created_by)
         values (gen_random_uuid(), $1, $2, $3, 'sold', -500, 0, 'invoice', gen_random_uuid(), '2026-12-16', $4)`, [o.companyId, paper, main, billing.id]))).rejects.toThrow(/Not enough stock/);
    // ...and nobody moves stock their role doesn't let them, or under someone else's name.
    await expect(asApp(o.companyId, sales.id, (q) =>
      q(`insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, source_type, source_id, moved_on, created_by)
         values (gen_random_uuid(), $1, $2, $3, 'sold', -1, 0, 'invoice', gen_random_uuid(), '2026-12-16', $4)`, [o.companyId, paper, main, sales.id]))).rejects.toThrow(/does not allow this stock movement/);
    await expect(asApp(o.companyId, keeper.id, (q) =>
      q(`insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, source_type, source_id, moved_on, created_by)
         values (gen_random_uuid(), $1, $2, $3, 'received', 1, 0, 'goods_receipt', gen_random_uuid(), '2026-12-16', $4)`, [o.companyId, paper, main, o.userId]))).rejects.toThrow(/as the person recording it/);
    // A movement the value doesn't follow is refused when the transaction ends.
    await expect(asApp(o.companyId, keeper.id, (q) =>
      q(`insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, source_type, source_id, moved_on, created_by)
         values (gen_random_uuid(), $1, $2, $3, 'received', 5, 1, 'goods_receipt', gen_random_uuid(), '2026-12-16', $4)`, [o.companyId, paper, main, keeper.id]))).rejects.toThrow(/out of step/);
    await expect(asApp(o.companyId, keeper.id, (q) => q(`update stock_values set value_minor = value_minor + 100000 where item_id = $1`, [paper]))).rejects.toThrow(/out of step/);
    await expect(asApp(o.companyId, sales.id, (q) => q(`update stock_values set updated_at = now() where item_id = $1`, [paper]))).rejects.toThrow(/does not move stock/);
    // Items that aren't stocked, and lines with no item, move nothing.
    const bags = (await o.c.get(`${base}/stock/items`)).body.items.find((i: { name: string }) => i.name === 'Carrier bags').id;
    const other = await billing.c.post(`${base}/invoices`, { clientId: client, issueDate: '2026-12-16', lines: [{ description: 'Bags', itemId: bags, quantity: 50, rate: 1_000, vat: 'standard' }, { description: 'Delivery', net: 50_000, vat: 'standard' }] });
    expect(other.status).toBe(201);
    expect((await pg.query(`select 1 from stock_movements where source_id = $1`, [other.body.id])).rows).toHaveLength(0);
  });

  it('puts goods back when a credit note returns them, at what they went out at', async () => {
    const inv = (await billing.c.get(`${base}/invoices`)).body.find((i: { gross: number }) => i.gross === 835_200);
    const credit = (body: Record<string, unknown>) => accountant.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: TODAY, reason: 'Two reams came back damp', ...body });
    expect((await credit({ lines: [{ line: 0, net: 120_000 }], returns: [{ line: 0, quantity: 13 }] })).body.error.message).toBe(`Only 12 of Copy paper A4 can still come back on ${inv.number}`);
    expect((await credit({ lines: [{ line: 0, net: 120_000 }], returns: [{ line: 3, quantity: 1 }] })).body.error.code).toBe('INVALID_RETURN');
    const cogs = await bal('5050');
    const note = await credit({ lines: [{ line: 0, net: 120_000 }], returns: [{ line: 0, quantity: 2 }] });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    // 2 of the 12 sold at 4,700.00: 783.33 back into stock and out of cost of sales.
    expect(await bal('5050') - cogs).toBe(-78_333);
    expect(await item(paper)).toMatchObject({ onHand: 110, value: 4_308_333, soldInWindow: 10 });
    expect((await viewer.c.get(`${base}/stock/movements?itemId=${paper}`)).body[0]).toMatchObject({ kind: 'returned', quantity: 2, value: 78_333, sourceType: 'credit_note' });
    expect((await billing.c.get(`${base}/invoices/${inv.id}`)).body.goods).toMatchObject([{ itemId: paper, name: 'Copy paper A4', unit: 'ream', sold: 12, returned: 2 }]);
    // A credit with no return (a price allowance) moves nothing; and never more comes back than went out.
    const allowance = await credit({ lines: [{ line: 0, net: 10_000 }] });
    expect(allowance.status).toBe(201);
    expect((await item(paper)).onHand).toBe(110);
    expect((await credit({ lines: [{ line: 0, net: 1_000 }], returns: [{ line: 0, quantity: 11 }] })).body.error.message).toMatch(/Only 10 of Copy paper A4/);
  });

  it('moves stock between locations without touching its value', async () => {
    const lines = [{ itemId: paper, quantity: 30 }];
    expect((await buyer.c.post(`${base}/stock/transfers`, { fromLocationId: main, toLocationId: van, date: TODAY, lines })).status).toBe(403);
    expect((await keeper.c.post(`${base}/stock/transfers`, { fromLocationId: main, toLocationId: main, date: TODAY, lines })).body.error.code).toBe('SAME_LOCATION');
    expect((await keeper.c.post(`${base}/stock/transfers`, { fromLocationId: van, toLocationId: main, date: TODAY, lines })).body.error.code).toBe('NOT_ENOUGH_STOCK');
    const entries = async () => (await pg.query<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1`, [o.companyId])).rows[0]!.n;
    const n = await entries();
    const moved = await keeper.c.post(`${base}/stock/transfers`, { fromLocationId: main, toLocationId: van, date: TODAY, lines, note: 'Thursday round' });
    expect(moved.status).toBe(201);
    expect(await entries()).toBe(n);
    const after = await item(paper);
    expect(after).toMatchObject({ onHand: 110, value: 4_308_333 });
    expect(after.locations.map((l: { locationId: string; quantity: number }) => [l.locationId === main ? 'main' : 'van', l.quantity]).sort()).toEqual([['main', 80], ['van', 30]]);
    expect((await o.c.put(`${base}/stock/locations/${van}`, { active: false })).body.error.code).toBe('LOCATION_HOLDS_STOCK');
    // Sold from the van.
    const inv = await billing.c.post(`${base}/invoices`, { clientId: client, issueDate: TODAY, stockLocationId: van, lines: [{ description: 'Copy paper A4', itemId: paper, quantity: 5, rate: 60_000, vat: 'standard' }] });
    expect(inv.status).toBe(201);
    expect((await item(paper)).locations.find((l: { locationId: string }) => l.locationId === van).quantity).toBe(25);
  });

  it('counts stock: differences wait for approval, and above the stock adjustment limit someone other than the counter approves', async () => {
    expect((await buyer.c.post(`${base}/stock/counts`, { locationId: main })).status).toBe(403);
    expect((await keeper.c.post(`${base}/stock/counts`, { locationId: main, kind: 'guess' })).body.error.code).toBe('INVALID_KIND');
    const started = await keeper.c.post(`${base}/stock/counts`, { locationId: main });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ number: 'CNT-2026-0001', kind: 'count', status: 'draft', location: 'Main store', lines: [{ item: 'Copy paper A4', expected: 80, counted: null }], canEdit: true, canDecide: false });
    const id = started.body.id;
    expect((await keeper.c.post(`${base}/stock/counts/${id}/submit`)).body.error.code).toBe('NOTHING_COUNTED');
    expect((await keeper.c.put(`${base}/stock/counts/${id}`, { lines: [{ itemId: paper, counted: -1 }] })).body.error.code).toBe('INVALID_QUANTITY');
    expect((await keeper.c.put(`${base}/stock/counts/${id}`, { lines: [{ itemId: o.companyId, counted: 1 }] })).body.error.code).toBe('INVALID_LINES');
    expect((await keeper.c.put(`${base}/stock/counts/${id}`, { lines: [{ itemId: paper, counted: 78 }] })).body.lines[0].counted).toBe(78);
    const two = Math.round(((await item(paper)).value * 2) / 105);
    const sent = await keeper.c.post(`${base}/stock/counts/${id}/submit`);
    expect(sent.body).toMatchObject({ status: 'submitted', differences: 1, overLimit: false, canEdit: false, lines: [{ expected: 80, counted: 78, difference: -2 }] });
    // No values for the storekeeper, who can't decide either.
    expect(JSON.stringify(sent.body)).not.toMatch(/"value"|netValue/);
    expect((await keeper.c.post(`${base}/stock/counts/${id}/decision`, { approve: true })).status).toBe(403);
    expect((await keeper.c.put(`${base}/stock/counts/${id}`, { lines: [{ itemId: paper, counted: 80 }] })).body.error.code).toBe('COUNT_CLOSED');
    await expect(asApp(o.companyId, keeper.id, (q) => q(`update stock_counts set status = 'approved', decided_by = $2, decided_at = now() where id = $1`, [id, keeper.id]))).rejects.toThrow(/allowed to approve stock/);
    await expect(asApp(o.companyId, keeper.id, (q) => q(`update stock_counts set lines = '[]', value_minor = 0, net_value_minor = 0 where id = $1`, [id]))).rejects.toThrow(/Only a draft count changes/);
    await expect(asApp(o.companyId, partner.id, (q) => q(`update stock_counts set value_minor = 0 where id = $1`, [id]))).rejects.toThrow(/sum of its lines/);
    expect((await o.c.get(`${base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'stock_counts_waiting')).toMatchObject({ count: 1 });
    expect((await keeper.c.get(`${base}/home`)).body.attention.map((a: { kind: string }) => a.kind)).not.toContain('stock_counts_waiting');
    const seen = await o.c.get(`${base}/stock/counts/${id}`);
    expect(seen.body).toMatchObject({ value: two, netValue: -two, canDecide: true });
    expect((await o.c.post(`${base}/stock/counts/${id}/decision`, {})).body.error.code).toBe('INVALID_DECISION');
    const [inv, adj] = [await bal('1200'), await bal('5060')];
    const done = await partner.c.post(`${base}/stock/counts/${id}/decision`, { approve: true, note: 'Two reams water damaged' });
    expect(done.body).toMatchObject({ status: 'approved', decidedBy: 'partner', note: 'Two reams water damaged' });
    expect([await bal('1200') - inv, await bal('5060') - adj]).toEqual([-two, two]);
    expect((await item(paper)).onHand).toBe(103);
    expect((await viewer.c.get(`${base}/stock/movements?itemId=${paper}`)).body[0]).toMatchObject({ kind: 'counted', quantity: -2, sourceType: 'count', sourceId: id });
    expect((await partner.c.post(`${base}/stock/counts/${id}/decision`, { approve: false })).body.error.code).toBe('NOT_SUBMITTED');

    // Above KES 10,000: the partner counts 40 missing (about 15,700.00) and can't approve their own.
    const big = await partner.c.post(`${base}/stock/counts`, { locationId: main, itemIds: [paper] });
    await partner.c.put(`${base}/stock/counts/${big.body.id}`, { lines: [{ itemId: paper, counted: 38 }] });
    const bigSent = await partner.c.post(`${base}/stock/counts/${big.body.id}/submit`);
    expect(bigSent.body).toMatchObject({ overLimit: true, canDecide: false, mine: true });
    expect(bigSent.body.value).toBeGreaterThan(1_000_000);
    const refused = await partner.c.post(`${base}/stock/counts/${big.body.id}/decision`, { approve: true });
    expect([refused.status, refused.body.error.message]).toEqual([403, `These differences are above the stock adjustment limit, and you counted them, so someone else must approve ${big.body.number}.`]);
    await expect(asApp(o.companyId, partner.id, (q) =>
      q(`update stock_counts set status = 'approved', decided_by = $2, decided_at = now() where id = $1`, [big.body.id, partner.id]))).rejects.toThrow(/someone other than the counter/);
    // Rejected: nothing moves.
    expect((await o.c.post(`${base}/stock/counts/${big.body.id}/decision`, { approve: false, note: 'Count again: the van was out' })).body.status).toBe('rejected');
    expect((await item(paper)).onHand).toBe(103);

    // Below the limit the counter, if allowed to approve, may approve their own; the owner always may.
    const small = await partner.c.post(`${base}/stock/counts`, { locationId: main, itemIds: [paper] });
    await partner.c.put(`${base}/stock/counts/${small.body.id}`, { lines: [{ itemId: paper, counted: 79 }] });
    await partner.c.post(`${base}/stock/counts/${small.body.id}/submit`);
    expect((await partner.c.post(`${base}/stock/counts/${small.body.id}/decision`, { approve: true })).body).toMatchObject({ status: 'approved', overLimit: false });
    expect((await item(paper)).onHand).toBe(104);
    const mine = await o.c.post(`${base}/stock/counts`, { locationId: main, itemIds: [paper] });
    await o.c.put(`${base}/stock/counts/${mine.body.id}`, { lines: [{ itemId: paper, counted: 39 }] });
    expect((await o.c.post(`${base}/stock/counts/${mine.body.id}/submit`)).body).toMatchObject({ overLimit: true, canDecide: true });
    expect((await o.c.post(`${base}/stock/counts/${mine.body.id}/decision`, { approve: true })).body.status).toBe('approved');
    expect((await item(paper)).onHand).toBe(64);

    // The limit is the company's own, changed only by co-signing: the Accountant proposes, the owner co-signs.
    const change = await accountant.c.post(`${base}/approval-limits/stock_adjustment/changes`, { amount: 5_000_000, reason: 'Stock is counted weekly now' });
    expect(change.status).toBe(201);
    expect((await o.c.post(`${base}/approval-limits/changes/${change.body.pending[0].id}/decision`, { approve: true })).body.limits.find((l: { key: string }) => l.key === 'stock_adjustment').amount).toBe(5_000_000);
    expect((await o.c.get(`${base}/stock/counts`)).body).toMatchObject({ limit: 5_000_000, canStart: true, canApprove: true });
  });

  it('adjusts stock for damage or a find, with a reason, through the same approval', async () => {
    expect((await keeper.c.post(`${base}/stock/counts`, { kind: 'adjustment', locationId: van })).body.error.code).toBe('REASON_REQUIRED');
    const adj = await keeper.c.post(`${base}/stock/counts`, { kind: 'adjustment', locationId: van, reason: 'Rained on in the van' });
    expect(adj.body).toMatchObject({ kind: 'adjustment', status: 'draft', lines: [] });
    expect((await keeper.c.post(`${base}/stock/counts/${adj.body.id}/submit`)).body.error.code).toBe('NOTHING_COUNTED');
    expect((await keeper.c.put(`${base}/stock/counts/${adj.body.id}`, { lines: [{ itemId: paper, difference: 0 }] })).body.error.code).toBe('INVALID_QUANTITY');
    await keeper.c.put(`${base}/stock/counts/${adj.body.id}`, { lines: [{ itemId: paper, difference: -3 }] });
    await keeper.c.post(`${base}/stock/counts/${adj.body.id}/submit`);
    const before = await bal('5060');
    expect((await o.c.post(`${base}/stock/counts/${adj.body.id}/decision`, { approve: true })).body.status).toBe('approved');
    expect(await bal('5060')).toBeGreaterThan(before);
    expect((await item(paper)).locations.find((l: { locationId: string }) => l.locationId === van).quantity).toBe(22);
    expect((await viewer.c.get(`${base}/stock/movements?locationId=${van}`)).body[0]).toMatchObject({ kind: 'adjusted', quantity: -3 });
    // More than is there can't be written off; a draft can be dropped.
    const tooMuch = await keeper.c.post(`${base}/stock/counts`, { kind: 'adjustment', locationId: van, reason: 'Lost' });
    await keeper.c.put(`${base}/stock/counts/${tooMuch.body.id}`, { lines: [{ itemId: paper, difference: -500 }] });
    await keeper.c.post(`${base}/stock/counts/${tooMuch.body.id}/submit`);
    expect((await o.c.post(`${base}/stock/counts/${tooMuch.body.id}/decision`, { approve: true })).body.error.code).toBe('NOT_ENOUGH_STOCK');
    expect((await o.c.get(`${base}/stock/counts/${tooMuch.body.id}`)).body.status).toBe('submitted');
    const dropped = await keeper.c.post(`${base}/stock/counts`, { kind: 'adjustment', locationId: van, reason: 'Started by mistake' });
    expect((await keeper.c.post(`${base}/stock/counts/${dropped.body.id}/cancel`)).body.status).toBe('cancelled');
    expect((await keeper.c.post(`${base}/stock/counts/${tooMuch.body.id}/cancel`)).body.error.code).toBe('COUNT_CLOSED');
  });

  it('tracks batches with expiry (earliest out first) and serial numbers (one unit, one place)', async () => {
    const milk = (await o.c.post(`${base}/stock/items`, { name: 'Long-life milk', sku: 'MILK-1L', unit: 'carton', salePrice: 15_000, trackBatches: true, trackExpiry: true })).body.id;
    const opening = (lines: unknown[]) => o.c.post(`${base}/stock/opening`, { date: TODAY, lines });
    expect((await opening([{ itemId: milk, locationId: main, quantity: 10, unitCost: 10_000 }])).body.error.code).toBe('BATCH_REQUIRED');
    expect((await opening([{ itemId: milk, locationId: main, quantity: 10, unitCost: 10_000, batch: 'B1' }])).body.error.code).toBe('INVALID_DATE');
    expect((await opening([
      { itemId: milk, locationId: main, quantity: 10, unitCost: 10_000, batch: 'B1', expiresOn: '2027-03-31' },
      { itemId: milk, locationId: main, quantity: 4, unitCost: 10_000, batch: 'B0', expiresOn: '2027-01-15' },
    ])).status).toBe(201);
    const sell = (itemId: string, quantity: number) => billing.c.post(`${base}/invoices`, { clientId: client, issueDate: TODAY, lines: [{ description: 'Goods', itemId, quantity, rate: 15_000, vat: 'zero' }] });
    const sold = await sell(milk, 6);
    expect(sold.status).toBe(201);
    // Four from the batch that expires first, then two from the next.
    const out = (await viewer.c.get(`${base}/stock/movements?itemId=${milk}`)).body.filter((m: { kind: string }) => m.kind === 'sold');
    expect(out.map((m: { batch: string; quantity: number; expiresOn: string; value: number }) => [m.batch, m.quantity, m.expiresOn, m.value]).sort())
      .toEqual([['B0', -4, '2027-01-15', -40_000], ['B1', -2, '2027-03-31', -20_000]]);
    expect((await item(milk)).lots).toEqual([{ locationId: main, batch: 'B1', serial: null, expiresOn: '2027-03-31', quantity: 8 }]);
    // Three come back: into the batches they left, the first sold first.
    const note = await accountant.c.post(`${base}/invoices/${sold.body.id}/credit-notes`, { date: TODAY, reason: 'Client over-ordered', lines: [{ line: 0, net: 45_000 }], returns: [{ line: 0, quantity: 3 }] });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect((await item(milk)).lots.map((l: { batch: string; quantity: number }) => [l.batch, l.quantity])).toEqual([['B0', 3], ['B1', 8]]);
    // A count lists each batch.
    const count = await keeper.c.post(`${base}/stock/counts`, { locationId: main, itemIds: [milk] });
    expect(count.body.lines.map((l: { batch: string; expected: number }) => [l.batch, l.expected]).sort()).toEqual([['B0', 3], ['B1', 8]]);

    const laptop = (await o.c.post(`${base}/stock/items`, { name: 'Laptop 14"', sku: 'LAP-14', salePrice: 9_000_000, trackSerials: true })).body.id;
    expect((await opening([{ itemId: laptop, locationId: main, quantity: 2, unitCost: 6_000_000, serials: ['SN-1'] }])).body.error.code).toBe('SERIALS_REQUIRED');
    expect((await opening([{ itemId: laptop, locationId: main, quantity: 1.5, unitCost: 6_000_000, serials: ['SN-1'] }])).body.error.code).toBe('SERIALS_REQUIRED');
    expect((await opening([{ itemId: laptop, locationId: main, quantity: 2, unitCost: 6_000_000, serials: ['SN-1', 'SN-1'] }])).body.error.code).toBe('INVALID_SERIALS');
    expect((await opening([{ itemId: laptop, locationId: main, quantity: 2, unitCost: 6_000_000, serials: ['SN-1', 'SN-2'] }])).status).toBe(201);
    expect((await opening([{ itemId: laptop, locationId: main, quantity: 1, unitCost: 6_000_000, serials: ['SN-2'] }])).body.error.code).toBe('SERIAL_IN_STOCK');
    await expect(asApp(o.companyId, o.userId, (q) =>
      q(`insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, serial, source_type, source_id, moved_on, created_by)
         values (gen_random_uuid(), $1, $2, $3, 'opening', 1, 0, 'SN-2', 'opening', gen_random_uuid(), '2026-12-17', $4)`, [o.companyId, laptop, main, o.userId]))).rejects.toThrow(/Serial number SN-2/);
    expect((await keeper.c.post(`${base}/stock/transfers`, { fromLocationId: main, toLocationId: van, date: TODAY, lines: [{ itemId: laptop, quantity: 1, serials: ['SN-9'] }] })).body.error.code).toBe('SERIAL_NOT_THERE');
    expect((await keeper.c.post(`${base}/stock/transfers`, { fromLocationId: main, toLocationId: van, date: TODAY, lines: [{ itemId: laptop, quantity: 1, serials: ['SN-2'] }] })).status).toBe(201);
    expect((await item(laptop)).lots.map((l: { serial: string; locationId: string }) => [l.serial, l.locationId === van ? 'van' : 'main'])).toEqual([['SN-1', 'main'], ['SN-2', 'van']]);
    // Sold from the main store: the one serial number there goes; a second isn't there to sell.
    expect((await sell(laptop, 1)).status).toBe(201);
    expect((await sell(laptop, 1)).body.error.code).toBe('NOT_ENOUGH_STOCK');
    expect(await item(laptop)).toMatchObject({ onHand: 1, value: 6_000_000, lots: [{ serial: 'SN-2' }] });
    // Kind and tracking stay once an item has moved.
    expect((await o.c.put(`${base}/stock/items/${laptop}`, { trackSerials: false })).body.error.code).toBe('ITEM_HAS_MOVED');
    await expect(asApp(o.companyId, o.userId, (q) => q(`update catalogue_items set kind = 'non_stocked', inventory_account = null where id = $1`, [laptop]))).rejects.toThrow(/keeps its kind/);
    expect((await o.c.put(`${base}/stock/items/${laptop}`, { salePrice: 9_500_000, reorderLevel: 1 })).body).toMatchObject({ salePrice: 9_500_000, belowReorder: true });
  });

  it('refuses stock movements in a locked period, and keeps the books and the stock ledger in step', async () => {
    expect((await o.c.post(`${base}/books/lock`, { through: '2026-11-30' })).status).toBe(200);
    const late = await o.c.post(`${base}/stock/opening`, { date: '2026-11-15', lines: [{ itemId: paper, locationId: main, quantity: 1, unitCost: 100 }] });
    expect([late.status, late.body.error.code]).toEqual([422, 'PERIOD_LOCKED']);
    const move = await keeper.c.post(`${base}/stock/transfers`, { fromLocationId: main, toLocationId: van, date: '2026-11-15', lines: [{ itemId: paper, quantity: 1 }] });
    expect(move.body.error.code).toBe('PERIOD_LOCKED');
    // Inventory in the books is what the stock ledger says the goods are worth.
    const total = (await viewer.c.get(`${base}/stock/items`)).body.totalValue;
    expect(await bal('1200')).toBe(total);
    const { rows } = await pg.query<{ v: string }>(`select coalesce(sum(value_minor), 0)::text as v from stock_movements where company_id = $1`, [o.companyId]);
    expect(Number(rows[0]!.v)).toBe(total);
    // Every stock entry balances and carries the stock source.
    const { rows: off } = await pg.query(
      `select e.id from journal_entries e join journal_lines l on l.entry_id = e.id where e.company_id = $1 and e.source_type = 'stock' group by e.id having sum(l.debit_minor) <> sum(l.credit_minor)`, [o.companyId]);
    expect(off).toHaveLength(0);
  });

  it('can’t be switched off while stock is held or orders are open', async () => {
    const off = await o.c.put(`${base}/stock/settings`, { enabled: false });
    expect([off.status, off.body.error.code]).toEqual([409, 'STOCK_HELD']);
    await expect(asApp(o.companyId, o.userId, (q) => q(`update stock_settings set enabled = false, updated_by = $1`, [o.userId]))).rejects.toThrow(/still held or ordered/);
  });

  it('keeps one company’s stock from another', async () => {
    const other = await company('Other Traders Ltd', 'boss@other.co.ke');
    expect((await other.c.put(`${other.base}/stock/settings`, { enabled: true })).status).toBe(200);
    expect((await other.c.get(`${other.base}/stock/items`)).body.items).toEqual([]);
    expect((await other.c.get(`${other.base}/stock/items/${paper}`)).status).toBe(404);
    expect((await other.c.get(`${other.base}/stock/movements`)).body).toEqual([]);
    const po = (await buyer.c.get(`${base}/purchase-orders`)).body.orders[0].id;
    expect((await other.c.get(`${other.base}/purchase-orders/${po}`)).status).toBe(404);
    expect((await other.c.post(`${other.base}/purchase-orders/${po}/approve`)).status).toBe(404);
    const theirMain = (await other.c.get(`${other.base}/stock/locations`)).body[0].id;
    // Another company's item or location is not theirs to use.
    expect((await other.c.post(`${other.base}/stock/opening`, { date: TODAY, lines: [{ itemId: paper, locationId: theirMain, quantity: 1, unitCost: 1 }] })).body.error.code).toBe('ITEM_REQUIRED');
    const own = (await other.c.post(`${other.base}/stock/items`, { name: 'Their widget' })).body.id;
    expect((await other.c.post(`${other.base}/stock/opening`, { date: TODAY, lines: [{ itemId: own, locationId: main, quantity: 1, unitCost: 1 }] })).body.error.code).toBe('LOCATION_REQUIRED');
    // Someone from the first company can't reach in either, and the database shows each only its own.
    expect((await o.c.get(`${other.base}/stock/items`)).status).toBe(404);
    const seen = await asApp(other.companyId, other.userId, async (q) => ({
      moves: (await q(`select count(*)::int as n from stock_movements`)).rows[0]!.n,
      orders: (await q(`select count(*)::int as n from purchase_orders`)).rows[0]!.n,
      counts: (await q(`select count(*)::int as n from stock_counts`)).rows[0]!.n,
      values: (await q(`select count(*)::int as n from stock_values`)).rows[0]!.n,
    }));
    expect(seen).toEqual({ moves: 0, orders: 0, counts: 0, values: 0 });
    await expect(asApp(other.companyId, other.userId, (q) =>
      q(`insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, source_type, source_id, moved_on, created_by)
         values (gen_random_uuid(), $1, $2, $3, 'opening', 1, 0, 'opening', gen_random_uuid(), '2026-12-17', $4)`, [other.companyId, paper, theirMain, other.userId]))).rejects.toThrow();
  });
});

describe('first in, first out, and stock below zero', () => {
  let f: Awaited<ReturnType<typeof company>>;
  let main: string;
  let widget: string;
  let client: string;
  const bal = async (code: string) =>
    Number((await pg.query<{ v: string }>(`select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = $2`, [f.companyId, code])).rows[0]!.v);
  const sell = (quantity: number) => f.c.post(`${f.base}/invoices`, { clientId: client, issueDate: TODAY, lines: [{ description: 'Widget', itemId: widget, quantity, rate: 20_000, vat: 'exempt' }] });
  const opening = (quantity: number, unitCost: number) => f.c.post(`${f.base}/stock/opening`, { date: TODAY, lines: [{ itemId: widget, locationId: main, quantity, unitCost }] });

  beforeAll(async () => {
    f = await company('Fifo Stores Ltd', 'owner@fifo.co.ke');
    client = (await f.c.post(`${f.base}/clients`, { name: 'Walk-in Traders', kraPin: 'A001234567B' })).body.id;
  });

  it('chooses the method before the first movement, and never LIFO', async () => {
    const on = await f.c.put(`${f.base}/stock/settings`, { enabled: true, valuation: 'fifo' });
    expect(on.body).toMatchObject({ enabled: true, valuation: 'fifo', valuationFixed: false });
    await expect(pg.query(`update stock_settings set valuation = 'lifo' where company_id = $1`, [f.companyId])).rejects.toThrow();
    main = (await f.c.get(`${f.base}/stock/locations`)).body[0].id;
    widget = (await f.c.post(`${f.base}/stock/items`, { name: 'Widget', salePrice: 20_000 })).body.id;
  });

  it('costs each sale from the oldest goods first', async () => {
    await opening(10, 10_000);
    await opening(10, 13_000);
    const first = await sell(12);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    // Ten at 100.00 and two at 130.00.
    expect(await bal('5050')).toBe(126_000);
    expect((await f.c.get(`${f.base}/stock/items/${widget}`)).body).toMatchObject({ onHand: 8, value: 104_000 });
    expect((await sell(3)).status).toBe(201);
    expect(await bal('5050')).toBe(165_000);
    expect(await bal('1200')).toBe(65_000);
  });

  it('goes below zero only where the company allows it, and trues the cost up when the goods arrive', async () => {
    expect((await sell(6)).body.error.code).toBe('NOT_ENOUGH_STOCK');
    expect((await f.c.put(`${f.base}/stock/settings`, { allowNegative: true })).body.allowNegative).toBe(true);
    const cogs = await bal('5050');
    expect((await sell(8)).status).toBe(201);
    // Five at 130.00, and three more at the last cost known (130.00) with nothing on hand.
    expect(await bal('5050') - cogs).toBe(104_000);
    expect((await f.c.get(`${f.base}/stock/items/${widget}`)).body).toMatchObject({ onHand: -3, value: -39_000, belowReorder: false });
    // Ten arrive at 150.00: three fill the gap, and the 60.00 they were under-costed by goes to cost of sales.
    await opening(10, 15_000);
    expect(await bal('5050') - cogs).toBe(104_000 + 6_000);
    expect((await f.c.get(`${f.base}/stock/items/${widget}`)).body).toMatchObject({ onHand: 7, value: 105_000 });
    expect(await bal('1200')).toBe(105_000);
  });

  it('splits a value over parts to the cent, with nothing left over', () => {
    expect(allocate(100, [1, 1, 1])).toEqual([33, 34, 33]);
    expect(allocate(-100, [1, 1, 1])).toEqual([-33, -34, -33]);
    expect(allocate(0, [5, 5])).toEqual([0, 0]);
    expect(allocate(999, [2, 1]).reduce((a, b) => a + b, 0)).toBe(999);
  });
});
