import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { etimsSenderJob, sendEtimsQueue } from '../src/services/etims.js';
import { modesApart } from '../src/services/etims-oscu.js';
import { budgetSecondsOf, createWorker, runJob, type WorkerJob } from '../src/worker.js';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// The fixes from the security review of pull request 52 (wave 1 joined, 369a877). One test for each
// finding, named by its id: the path the reviewer proved, now refused, in the API and (called as the
// app's own database role) in the database. docs/DECISIONS.md, "Wave 1 joined", Review and fixes.

const nowMs = Date.parse('2026-12-17T08:00:00Z');
const TODAY = '2026-12-17';

let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
let A: Co;
let base: string;
let buyer: Mem;
let keeper: Mem;
let lead: Mem;
let partner: Mem;
let accountant: Mem;
let itemKeeper: Mem;
let viewer: Mem;
let billing: Mem;
let employee: Mem;
let client: string;
let supplier: string;
let main: string;
let paper: string;
let service: string;

// KRA, in this file: nothing here reaches the network. Each call can be made to take time on the
// test's own clock (no real waiting) and to fail the way an unreachable or slow KRA does.
const kra = {
  calls: [] as { path: string; body: Record<string, unknown> }[], down: false, takesMs: 0, receipts: 0,
  /** Sales KRA treats badly every time, by its invoice number: it answers 999 ("try again"), or never answers at all. */
  bad: new Map<number, 'answers-999' | 'silent'>(),
};
const fakeKra = async (url: string, init: RequestInit): Promise<Response> => {
  if (!/^https:\/\/etims-api(-sbx)?\.kra\.go\.ke\/etims-api\//.test(url)) throw new Error(`A test tried to call ${url}`);
  const path = url.split('/').pop()!;
  const body = init.body ? JSON.parse(String(init.body)) : {};
  kra.calls.push({ path, body });
  const bad = path === 'saveTrnsSalesOsdc' ? kra.bad.get(Number(body.invcNo)) : undefined;
  kit.clock.ms += bad === 'silent' ? 20_000 : kra.takesMs;
  if (kra.down || bad === 'silent') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  if (bad === 'answers-999') return new Response(JSON.stringify({ resultCd: '999', resultMsg: 'Unknown error', resultDt: '20261217110000', data: null }), { status: 200, headers: { 'content-type': 'application/json' } });
  const ok = (data: unknown = null) => ({ resultCd: '000', resultMsg: 'It is succeeded', resultDt: '20261217110000', data });
  let answer: unknown = ok();
  if (path === 'selectInitOsdcInfo') {
    answer = ok({ info: { tin: body.tin, taxprNm: 'DUKA LIMITED', bsnsActv: 'Retail', bhfId: body.bhfId, bhfNm: 'Headquarter', dvcId: '9999911300000052',
      sdcId: 'KRACU0100000052', mrcNo: 'WIS01000152', cmcKey: randomUUID().replace(/-/g, '') } });
  }
  if (path === 'saveTrnsSalesOsdc') {
    kra.receipts += 1;
    answer = ok({ 'curRcptNo ': String(kra.receipts), 'totRcptNo ': String(kra.receipts), intrlData: 'EAHSAV6ECUUXSY6PCCJYAUP6MI', rcptSign: `QUII27MATATSH${String(kra.receipts).padStart(3, '0')}`, sdcDateTime: '20261217110501' });
  }
  return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
};
const sales = () => kra.calls.filter((c) => c.path === 'saveTrnsSalesOsdc').length;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;

/** A role of the company's own, with exactly these grants. */
async function customRole(companyId: string, name: string, grants: string[]) {
  const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [companyId, name]);
  for (const g of grants) {
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [companyId, rows[0]!.id, g.split(':')[0], g.split(':')[1]]);
  }
}

beforeAll(async () => {
  kit = await makeKit(nowMs, { etimsFetch: fakeKra });
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  base = A.base;
  expect((await A.c.put(`${base}/stock/settings`, { enabled: true })).status).toBe(200);
  // The pair Settings › Roles calls "stopped": raising and approving, for orders and for stock.
  await customRole(A.companyId, 'Stock lead', ['inventory:view', 'inventory:create', 'inventory:approve', 'purchasing:view', 'purchasing:create', 'purchasing:approve']);
  await customRole(A.companyId, 'Item keeper', ['inventory:view', 'inventory:edit']);
  buyer = await member(kit, A.companyId, 'buyer@duka.example', 'Purchases');
  // The standard Accountant keeps the services list (`invoices:edit`) and only sees stock.
  accountant = await member(kit, A.companyId, 'books@duka.example', 'Accountant');
  itemKeeper = await member(kit, A.companyId, 'items@duka.example', 'Item keeper');
  viewer = await member(kit, A.companyId, 'audit@duka.example', 'Viewer');
  billing = await member(kit, A.companyId, 'billing@duka.example', 'Billing');
  employee = await member(kit, A.companyId, 'staff@duka.example', 'Employee');
  client = (await A.c.post(`${base}/clients`, { name: 'Mto Water Services', kraPin: 'P051234567A' })).body.id;
  keeper = await member(kit, A.companyId, 'store@duka.example', 'Storekeeper');
  lead = await member(kit, A.companyId, 'lead@duka.example', 'Stock lead');
  // A partner holds the standard Owner role, but is not the company's registered owner.
  partner = await member(kit, A.companyId, 'partner@duka.example', 'Owner');
  supplier = (await A.c.post(`${base}/suppliers`, { name: 'Paper Mills EA', kraPin: 'P051112223K', defaultAccount: '6900' })).body.id;
  main = (await A.c.get(`${base}/stock/locations`)).body[0].id;
  const made = await A.c.post(`${base}/stock/items`, { name: 'Copy paper A4', sku: 'PAPER-A4', unit: 'ream', salePrice: 65_000, purchasePrice: 48_000 });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  paper = made.body.id;
  const open = await A.c.post(`${base}/stock/opening`, { date: TODAY, lines: [{ itemId: paper, locationId: main, quantity: 100, unitCost: 47_000 }] });
  expect(open.status, JSON.stringify(open.body)).toBe(201);
  const svc = await A.c.post(`${base}/catalogue`, { name: 'IT Care, per user per month', unit: 'user', unitPrice: 450_000 });
  expect(svc.status, JSON.stringify(svc.body)).toBe(201);
  service = svc.body.id;
}, 120_000);

afterAll(async () => {
  await kit?.close();
});

describe('review of pull request 52: fixes', () => {
  it('H1: whoever last changed a draft order can’t approve it, in the API or in the database', async () => {
    const draft = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 1, unitPrice: 48_000 }] });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.id as string;
    expect(draft.body).toMatchObject({ changedBy: [], changedByYou: false });
    // Before anyone changes it, the lead may approve it: they did not raise it. (Looked at, not done.)
    expect((await lead.c.get(`${base}/purchase-orders/${id}`)).body.can.approve).toBe(true);

    // The reviewer's path: the lead rewrites the buyer's draft (another supplier, 5,000 at KES 4,800) and approves it.
    const second = (await A.c.post(`${base}/suppliers`, { name: 'Lead Cousin Traders', kraPin: 'P051112224L', defaultAccount: '6900' })).body.id;
    const rewritten = await lead.c.put(`${base}/purchase-orders/${id}`, { supplierId: second, lines: [{ itemId: paper, quantity: 5000, unitPrice: 480_000 }] });
    expect(rewritten.status).toBe(200);
    expect(rewritten.body).toMatchObject({ gross: 2_784_000_000, raisedBy: 'buyer', changedBy: ['lead'], changedByYou: true, can: { approve: false } });
    const approved = await lead.c.post(`${base}/purchase-orders/${id}/approve`);
    expect([approved.status, approved.body.error?.message]).toEqual([403, 'You changed this order, so someone else must approve it.']);
    // Home no longer counts it as theirs to approve.
    const waiting = async (who: Mem) => (await who.c.get(`${base}/home`)).body.attention.filter((a: { kind: string }) => a.kind === 'orders_to_approve').length;
    expect(await waiting(lead)).toBe(0);

    // The database refuses it too, called as the app's own role; and nobody writes "who changed it" by hand.
    const changers = async (where: string, params: unknown[]) => (await kit.pg.query<{ c: string[] }>(`select changers::text[] as c from purchase_orders where ${where}`, params)).rows[0]!.c;
    const sql = (who: Mem, text: string, params: unknown[]) => refusal(() => asApp(kit, A.companyId, who.id, (q) => q(text, params)));
    expect((await sql(lead, `update purchase_orders set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [id, lead.id]))?.message).toMatch(/Someone else/);
    expect((await sql(lead, `update purchase_orders set changers = '{}' where id = $1`, [id]))?.code).toBe('42501');
    expect((await sql(lead, `update purchase_orders set changers = array[$2::uuid], notes = 'x' where id = $1`, [id, buyer.id]))?.code).toBe('42501');
    // Rewriting by SQL adds the writer to the list, whatever the statement says about it; nobody is ever taken off it.
    await asApp(kit, A.companyId, buyer.id, (q) => q(`update purchase_orders set notes = 'Deliver before noon' where id = $1`, [id]));
    expect(await changers('id = $1', [id])).toEqual([lead.id, buyer.id]);
    await asApp(kit, A.companyId, lead.id, (q) => q(`update purchase_orders set gross_minor = gross_minor + 1 where id = $1`, [id]));
    expect(await changers('id = $1', [id])).toEqual([lead.id, buyer.id]);
    expect((await sql(lead, `update purchase_orders set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [id, lead.id]))?.message).toMatch(/Someone else/);
    // A new order by SQL starts with nobody on the list, whatever it says.
    await asApp(kit, A.companyId, lead.id, (q) => q(
      `insert into purchase_orders (id, company_id, number, supplier_id, location_id, order_date, lines, net_minor, vat_minor, gross_minor, created_by, changers)
       values (gen_random_uuid(), $1, 'PO-2026-0900', $2, $3, '2026-12-10', '[{}]', 0, 0, 0, $4, array[$5::uuid])`, [A.companyId, supplier, main, lead.id, buyer.id]));
    expect(await changers(`number = 'PO-2026-0900'`, [])).toEqual([]);

    // Someone who neither raised nor changed it approves it: a partner here. The registered owner keeps the exemption DECISIONS gives.
    const byPartner = await partner.c.post(`${base}/purchase-orders/${id}/approve`);
    expect([byPartner.status, byPartner.body.status, byPartner.body.approvedBy]).toEqual([200, 'approved', 'partner']);
    const own = await A.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 2, unitPrice: 48_000 }] });
    expect((await A.c.put(`${base}/purchase-orders/${own.body.id}`, { notes: 'Mine' })).status).toBe(200);
    expect((await A.c.post(`${base}/purchase-orders/${own.body.id}/approve`)).body.status).toBe('approved');
    // A partner is not the registered owner: changing someone's draft stops their approval like anyone's.
    const third = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 1, unitPrice: 48_000 }] });
    expect((await partner.c.put(`${base}/purchase-orders/${third.body.id}`, { lines: [{ itemId: paper, quantity: 3, unitPrice: 48_000 }] })).status).toBe(200);
    expect((await partner.c.post(`${base}/purchase-orders/${third.body.id}/approve`)).status).toBe(403);
    // A save that changes nothing adds nobody, so the buyer's untouched draft stays approvable.
    const fourth = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 1, unitPrice: 48_000 }] });
    expect((await lead.c.put(`${base}/purchase-orders/${fourth.body.id}`, {})).body).toMatchObject({ changedBy: [], changedByYou: false, can: { approve: true } });
    expect((await lead.c.post(`${base}/purchase-orders/${fourth.body.id}/approve`)).body.status).toBe('approved');
  });

  it('H2: above the stock limit, whoever changed or handed in an adjustment can’t approve it, in the API or in the database', async () => {
    const adjustment = (who: Mem, reason: string) => who.c.post(`${base}/stock/counts`, { kind: 'adjustment', locationId: main, reason });
    const fill = (who: Mem, id: string, difference: number) => who.c.put(`${base}/stock/counts/${id}`, { lines: [{ itemId: paper, difference }] });
    const submit = (who: Mem, id: string) => who.c.post(`${base}/stock/counts/${id}/submit`);
    const approve = (who: Mem, id: string) => who.c.post(`${base}/stock/counts/${id}/decision`, { approve: true });
    const approveBySql = (who: Mem, id: string) => refusal(() => asApp(kit, A.companyId, who.id, (q) =>
      q(`update stock_counts set status = 'approved', decided_by = $2, decided_at = now() where id = $1`, [id, who.id])));
    const stamps = async (id: string) => (await kit.pg.query(`select created_by, changers::text[] as changers, submitted_by from stock_counts where id = $1`, [id])).rows[0];
    const onHand = async () => (await A.c.get(`${base}/stock/items/${paper}`)).body.onHand;

    // The reviewer's path: the storekeeper starts an adjustment and leaves it; the lead fills it in
    // (40 reams, KES 18,800 against a limit of KES 10,000), hands it in and approves it.
    const draft = await adjustment(keeper, 'Two reams torn');
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.id as string;
    expect((await fill(lead, id, -40)).body).toMatchObject({ countedBy: 'store', changedBy: ['lead'], mine: true });
    const handed = await submit(lead, id);
    expect(handed.body).toMatchObject({ status: 'submitted', overLimit: true, value: 1_880_000, handedInBy: 'lead', mine: true, canDecide: false });
    expect(await stamps(id)).toEqual({ created_by: keeper.id, changers: [lead.id], submitted_by: lead.id });
    const done = await approve(lead, id);
    expect([done.status, done.body.error?.message]).toEqual([403, `These differences are above the stock adjustment limit, and you changed or handed in ${draft.body.number}, so someone else must approve it.`]);
    expect((await approveBySql(lead, id))?.message).toMatch(/someone other than the counter/);
    expect((await lead.c.get(`${base}/home`)).body.attention.map((a: { kind: string }) => a.kind)).not.toContain('stock_counts_waiting');
    expect(await onHand()).toBe(100);
    // Someone who had no hand in it approves it.
    expect((await approve(partner, id)).body).toMatchObject({ status: 'approved', decidedBy: 'partner' });
    expect(await onHand()).toBe(60);

    // Filled in by the lead, handed in by the storekeeper: the lead still can't approve what they wrote.
    const second = (await adjustment(keeper, 'Damp in the store')).body.id as string;
    await fill(lead, second, -30);
    expect((await submit(keeper, second)).body).toMatchObject({ status: 'submitted', overLimit: true });
    expect(await stamps(second)).toEqual({ created_by: keeper.id, changers: [lead.id], submitted_by: keeper.id });
    expect((await approve(lead, second)).status).toBe(403);
    expect((await approveBySql(lead, second))?.message).toMatch(/someone other than the counter/);
    // Filled in by the storekeeper, handed in by the lead: the same.
    const third = (await adjustment(keeper, 'Mice')).body.id as string;
    await fill(keeper, third, -25);
    expect((await submit(lead, third)).body).toMatchObject({ handedInBy: 'lead', changedBy: [] });
    expect(await stamps(third)).toEqual({ created_by: keeper.id, changers: [keeper.id], submitted_by: lead.id });
    expect((await approve(lead, third)).status).toBe(403);
    expect((await approveBySql(lead, third))?.message).toMatch(/someone other than the counter/);

    // By SQL as the app's role: the stamps can't be written by hand, and a rewrite names its writer.
    const sql = (who: Mem, text: string, params: unknown[]) => refusal(() => asApp(kit, A.companyId, who.id, (q) => q(text, params)));
    expect((await sql(lead, `update stock_counts set changers = '{}' where id = $1`, [third]))?.code).toBe('42501');
    expect((await sql(lead, `update stock_counts set submitted_by = $2 where id = $1`, [third, keeper.id]))?.code).toBe('42501');
    const fourth = (await adjustment(keeper, 'Leak')).body.id as string;
    await asApp(kit, A.companyId, lead.id, (q) => q(
      `update stock_counts set lines = $2::jsonb where id = $1`, [fourth, JSON.stringify([{ itemId: paper, batch: null, serial: null, expected: null, counted: null, difference: -30, value: 0 }])]));
    await asApp(kit, A.companyId, lead.id, (q) => q(
      `update stock_counts set status = 'submitted', submitted_at = now(), value_minor = 1410000, net_value_minor = -1410000, lines = $2::jsonb where id = $1`,
      [fourth, JSON.stringify([{ itemId: paper, batch: null, serial: null, expected: null, counted: null, difference: -30, value: -1_410_000 }])]));
    expect(await stamps(fourth)).toEqual({ created_by: keeper.id, changers: [lead.id], submitted_by: lead.id });
    expect((await approveBySql(lead, fourth))?.message).toMatch(/someone other than the counter/);

    // Under the limit, as before: the limit decides, so a person may approve what they handed in.
    const small = (await adjustment(keeper, 'One ream torn')).body.id as string;
    await fill(lead, small, -1);
    expect((await submit(lead, small)).body).toMatchObject({ overLimit: false, canDecide: true });
    expect((await approve(lead, small)).body.status).toBe('approved');
    // The registered owner keeps the exemption DECISIONS gives, above the limit too.
    const own = (await adjustment(keeper, 'Flood')).body.id as string;
    await fill(A as unknown as Mem, own, -25);
    expect((await submit(A as unknown as Mem, own)).body).toMatchObject({ overLimit: true, canDecide: true });
    expect((await approve(A as unknown as Mem, own)).body.status).toBe('approved');
  });

  it('M1: stock routes don’t reach services, and the services list’s routes don’t reach goods', async () => {
    const catalogue = async (id: string) => (await A.c.get(`${base}/catalogue?all=true`)).body.find((i: { id: string }) => i.id === id);
    const goods = async () => (await A.c.get(`${base}/stock/items/${paper}`)).body;
    const kra = { itemClass: '81111500', itemType: '2' };

    // Path 1: stock editing alone (no invoice right) rewrote a service and made it a stocked item.
    const asGoods = await itemKeeper.c.put(`${base}/stock/items/${service}`, { name: 'IT Care (renamed by stock)', salePrice: 1, vat: 'exempt', kra });
    expect(asGoods.status).toBe(404);
    expect((await itemKeeper.c.put(`${base}/stock/items/${service}`, { kind: 'stocked' })).status).toBe(404);
    expect((await itemKeeper.c.put(`${base}/stock/items/${service}`, { kra })).status).toBe(404);
    // Not the registered owner either: no route turns a service into goods.
    expect((await A.c.put(`${base}/stock/items/${service}`, { kind: 'stocked' })).status).toBe(404);
    expect(await catalogue(service)).toMatchObject({ name: 'IT Care, per user per month', kind: 'service', unitPrice: 450_000, vat: 'standard', kra: null });

    // Path 2: the Accountant (the services list, and stock to look at) cleared the KRA codes on goods and changed their price.
    expect((await A.c.put(`${base}/stock/items/${paper}`, { kra: { itemClass: '14111507', itemType: '2' } })).status).toBe(200);
    const coded = (await goods()).kra;
    expect(coded).toMatchObject({ itemClass: '14111507' });
    expect((await accountant.c.put(`${base}/catalogue/${paper}/etims`, { codes: null })).status).toBe(404);
    expect((await accountant.c.put(`${base}/catalogue/${paper}/etims`, { codes: { itemClass: '81111500' } })).status).toBe(404);
    expect((await accountant.c.put(`${base}/catalogue/${paper}`, { name: 'Copy paper A4', unitPrice: 1 })).status).toBe(404);
    // "Register with KRA" is the services list's too. (eTIMS is switched on for this by the owner's own session; nothing is sent anywhere.)
    await asApp(kit, A.companyId, A.userId, (q) => q(`insert into etims_settings (company_id, mode, kra_pin, device_serial, updated_by) values ($1, 'sandbox', 'P051234567A', 'REVIEW-001', $2)`, [A.companyId, A.userId]));
    expect((await accountant.c.post(`${base}/catalogue/${paper}/etims/register`)).status).toBe(404);
    await asApp(kit, A.companyId, A.userId, (q) => q(`update etims_settings set mode = 'off', updated_by = $2 where company_id = $1`, [A.companyId, A.userId]));
    expect(await goods()).toMatchObject({ kra: coded, salePrice: 65_000 });

    // Each keeper still keeps their own half.
    expect((await accountant.c.put(`${base}/catalogue/${service}`, { unitPrice: 460_000 })).status).toBe(200);
    expect((await accountant.c.put(`${base}/catalogue/${service}/etims`, { codes: { itemClass: '81111500' } })).body.kra).toMatchObject({ itemClass: '81111500', itemType: '3' });
    expect((await itemKeeper.c.put(`${base}/catalogue/${service}/etims`, { codes: null })).status).toBe(403);
    expect((await itemKeeper.c.put(`${base}/stock/items/${paper}`, { salePrice: 66_000, kra: { itemClass: '14111507', itemType: '2' } })).body).toMatchObject({ salePrice: 66_000, kra: coded });
    expect((await accountant.c.put(`${base}/stock/items/${paper}`, { kra: null })).status).toBe(403);

    // The database says the same, called as the app's own role.
    const sql = (who: { id: string }, text: string, params: unknown[] = []) => refusal(() => asApp(kit, A.companyId, who.id, (q) => q(text, params)));
    expect((await sql(itemKeeper, `update catalogue_items set unit_price_minor = 1, vat = 'exempt' where id = $1`, [service]))?.message).toMatch(/Changing a service needs invoice editing/);
    expect((await sql(itemKeeper, `update catalogue_items set kind = 'stocked', inventory_account = '1200', cost_account = '5050' where id = $1`, [service]))?.message).toMatch(/Changing a service needs invoice editing/);
    expect((await sql(itemKeeper, `update catalogue_items set etims_item_code = null, etims_item_class = null, etims_item_type = null, etims_pkg_unit = null, etims_qty_unit = null, etims_tax_type = null, etims_origin = null where id = $1`, [service]))?.message)
      .toMatch(/Changing a service needs invoice editing/);
    expect((await sql(accountant, `update catalogue_items set unit_price_minor = 1 where id = $1`, [paper]))?.message).toMatch(/Changing goods needs the stock module and inventory editing/);
    expect((await sql(accountant, `update catalogue_items set etims_item_code = null, etims_item_class = null, etims_item_type = null, etims_pkg_unit = null, etims_qty_unit = null, etims_tax_type = null, etims_origin = null where id = $1`, [paper]))?.message)
      .toMatch(/Changing goods needs the stock module and inventory editing/);
    // The Accountant can't make a service into goods by SQL, nor goods into a service; and a service carries no stock details, whoever writes.
    expect((await sql(accountant, `update catalogue_items set kind = 'non_stocked', cost_account = '5050' where id = $1`, [service]))?.message).toMatch(/Changing goods needs/);
    expect((await sql(itemKeeper, `update catalogue_items set kind = 'service' where id = $1`, [(await A.c.post(`${base}/stock/items`, { name: 'Courier bags', kind: 'non_stocked' })).body.id]))?.message)
      .toMatch(/Changing a service needs invoice editing/);
    expect((await sql({ id: A.userId }, `update catalogue_items set sku = 'SVC-1' where id = $1`, [service]))?.message).toMatch(/A service carries no stock details/);
    expect(await catalogue(service)).toMatchObject({ kind: 'service', unitPrice: 460_000, vat: 'standard' });
  });

  it('M3: only the sender records what KRA returned; nobody marks a submission sent, or parks it, by SQL', async () => {
    // eTIMS connected in Sandbox, against the KRA in this file.
    expect((await A.c.put(`${base}/settings/company`, { kraPin: 'P051234567A', vatRegistered: true, tradingName: 'Duka', address: 'Luthuli Avenue, Nairobi' })).status).toBe(200);
    expect((await A.c.put(`${base}/settings/etims`, { kraPin: 'P051234567A', branchId: '00', deviceSerial: 'AXYON-DUKA-052', defaultItem: { itemClass: '81111500' } })).status).toBe(200);
    expect((await A.c.post(`${base}/settings/etims/initialise`, { mode: 'sandbox' })).status).toBe(200);
    expect((await A.c.put(`${base}/settings/etims`, { mode: 'sandbox' })).body).toMatchObject({ mode: 'sandbox' });
    const invoice = async () => {
      const r = await A.c.post(`${base}/invoices`, { clientId: client, issueDate: TODAY, lines: [{ description: 'Advice', quantity: 1, rate: 100_000, vat: 'standard', account: '4000' }] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.id as string;
    };
    const row = (invoiceId: string) => one<{ id: string; status: string; signature: string | null; attempts: number; claimed_until: string | null; sent_by: string | null }>(
      `select id, status, signature, attempts, claimed_until::text as claimed_until, sent_by from etims_submissions where invoice_id = $1`, [invoiceId]);
    const sql = (who: { id: string } | null, text: string, params: unknown[] = []) => refusal(() => asApp(kit, A.companyId, who?.id ?? null, (q) => q(text, params)));
    const inv = await invoice();
    const sub = await row(inv);
    expect(sub).toMatchObject({ status: 'queued', signature: null });

    // The reviewer's path: a Viewer marks it sent with a receipt KRA never issued.
    const forge = `update etims_submissions set status = 'sent', rcpt_no = 1, internal_data = 'FORGED', signature = 'FORGED', sdc_id = 'KRACU0', sdc_time = now(), sent_at = now(),
                          qr_url = 'https://etims.kra.go.ke/forged', reported = '{}'::jsonb, next_attempt_at = null where id = $1`;
    for (const who of [viewer, employee, billing, accountant, partner, { id: A.userId }]) {
      expect((await sql(who, forge, [sub.id]))?.code, who.id).toBe('42501');
      expect((await sql(who, `update etims_submissions set status = 'sent' where id = $1`, [sub.id]))?.code).toBe('42501');
      expect((await sql(who, `update etims_submissions set signature = 'FORGED' where id = $1`, [sub.id]))?.code).toBe('42501');
      // Nor may the app's role, whoever the person, call the one function that records KRA's answer.
      expect((await sql(who, `select etims_record_sent($1::uuid, 1, 1, 'FORGED', 'FORGED', 'KRACU0', null, now(), 'https://etims.kra.go.ke/forged', '{}'::jsonb, now())`, [sub.id]))?.code).toBe('42501');
    }
    // System work under the app's role (no person set) can't either.
    expect((await sql(null, forge, [sub.id]))?.code).toBe('42501');
    expect(await row(inv)).toMatchObject({ status: 'queued', signature: null });
    expect((await A.c.get(`${base}/invoices/${inv}`)).body.etims.submission.control ?? null).toBeNull();

    // Parking it: an Employee with no grants pushed the claim ten years out, so it never went.
    const park = `update etims_submissions set next_attempt_at = null, claimed_until = now() + interval '10 years' where id = $1`;
    expect((await sql(employee, park, [sub.id]))?.message).toMatch(/Only someone who issues invoices/);
    expect((await sql(viewer, `update etims_submissions set claimed_until = now() + interval '1 minute' where id = $1`, [sub.id]))?.message).toMatch(/Only someone who issues invoices/);
    expect((await sql(viewer, `update etims_submissions set last_error = 'Not for KRA' where id = $1`, [sub.id]))?.message).toMatch(/Only someone who issues invoices/);
    // Someone who does issue invoices holds a row for one try, never for years, and counts a try once.
    expect((await sql(billing, park, [sub.id]))?.message).toMatch(/held for a few minutes at most/);
    expect((await sql(billing, `update etims_submissions set claimed_until = now() + interval '6 minutes' where id = $1`, [sub.id]))?.message).toMatch(/held for a few minutes at most/);
    expect((await sql(billing, `update etims_submissions set attempts = attempts + 2 where id = $1`, [sub.id]))?.message).toMatch(/A try is counted once/);
    expect(await sql(billing, `update etims_submissions set claimed_until = now() + interval '2 minutes', attempts = attempts + 1 where id = $1`, [sub.id])).toBeNull();
    expect((await sql(billing, `update etims_submissions set attempts = 0 where id = $1`, [sub.id]))?.message).toMatch(/A try is counted once/);
    expect(await sql(billing, `update etims_submissions set claimed_until = null where id = $1`, [sub.id])).toBeNull();
    expect((await sql(billing, `update etims_submissions set invc_no = 999 where id = $1`, [sub.id]))?.code).toBe('42501');

    // The sender still records KRA's own answer: "Send now" by someone who issues invoices, who is named as the sender…
    const before = sales();
    const sent = await billing.c.post(`${base}/etims/send`);
    expect([sent.status, sent.body.sent, sent.body.failed]).toEqual([200, 1, 0]);
    expect(sales()).toBe(before + 1);
    expect(await row(inv)).toMatchObject({ status: 'sent', signature: `QUII27MATATSH${String(kra.receipts).padStart(3, '0')}`, sent_by: billing.id });
    expect((await A.c.get(`${base}/invoices/${inv}`)).body.etims.submission.control).toMatchObject({ receiptNo: kra.receipts, signature: `QUII27MATATSH${String(kra.receipts).padStart(3, '0')}` });
    expect(await one(`select actor_id, detail->>'receiptNo' as receipt, detail->>'document' as document from audit_log where company_id = $1 and action = 'etims.sent' order by id desc limit 1`, [A.companyId]))
      .toMatchObject({ actor_id: billing.id, receipt: String(kra.receipts), document: (await A.c.get(`${base}/invoices/${inv}`)).body.number });
    // …and what KRA accepted never changes, by the sender's function either.
    const again = await kit.pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_worker`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', '', true)`, [A.companyId]);
      return (await tx.query<{ ok: boolean }>(`select etims_record_sent($1::uuid, 9, 9, 'AGAIN', 'AGAIN', 'KRACU0', null, now(), 'https://etims.kra.go.ke/again', '{}'::jsonb, now()) as ok`, [sub.id])).rows[0]!.ok;
    });
    expect(again).toBe(false);
    expect((await row(inv)).signature).not.toBe('AGAIN');

    // The sender's function works inside the company it is called for. (Each try here is rolled back.)
    const second = await row(await invoice());
    const record = (companyId: string, userId: string) => refusal(() => kit.pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_worker`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
      const { rows } = await tx.query<{ ok: boolean }>(`select etims_record_sent($1::uuid, 9, 9, 'OTHER', 'OTHER', 'KRACU0', null, now(), 'https://etims.kra.go.ke/other', '{}'::jsonb, now()) as ok`, [second.id]);
      if (rows[0]!.ok) throw new Error('recorded');
    }));
    // By the time it is called KRA has accepted the document, so it refuses nobody (second review, N6): who may send is checked before anything is sent.
    expect((await record(A.companyId, viewer.id))?.message).toBe('recorded');
    expect(await record('00000000-0000-4000-8000-000000000052', '')).toBeNull(); // another company: no such row, nothing recorded
    expect((await record('', ''))?.message).toMatch(/no company is set/);
    expect(await row((await one<{ invoice_id: string }>(`select invoice_id from etims_submissions where id = $1`, [second.id])).invoice_id)).toMatchObject({ status: 'queued', signature: null });
  });

  it('M4 (stock): a transfer nets to zero, and a movement names a document that exists', async () => {
    const id = () => randomUUID();
    const held = async () => one<{ q: string; moved: string }>(
      `select (select quantity::text from stock_values where item_id = $1) as q, (select coalesce(sum(quantity), 0)::text from stock_movements where item_id = $1) as moved`, [paper]);
    const before = await held();
    const move = `insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, source_type, source_id, moved_on, created_by)
                  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, current_date, $10)`;
    const lower = `update stock_values set quantity = quantity - $2::numeric, value_minor = value_minor + $3::bigint where item_id = $1`;

    // The reviewer's path: the Storekeeper removes 20 with a one-sided "transfer" and lowers the item's value row to match. No count, no approval.
    const oneSided = (immediate: boolean) => refusal(() => asApp(kit, A.companyId, keeper.id, async (q) => {
      const m = id();
      await q(move, [m, A.companyId, paper, main, 'transferred', -20, 0, 'transfer', m, keeper.id]);
      await q(lower, [paper, 20, 0]);
      if (immediate) await q(`set constraints all immediate`);
    }));
    expect((await oneSided(true))?.message).toMatch(/A transfer puts down what it picks up/);
    // Left to the end of the transaction, the commit is what fails.
    expect(await oneSided(false)).toMatchObject({ code: '23514' });
    // More out than in, under one transfer, is refused the same way.
    const van = ((await A.c.post(`${base}/stock/locations`, { name: 'Delivery van', kind: 'van' })).body as { id: string; name: string }[]).find((l) => l.name === 'Delivery van')!.id;
    expect((await refusal(() => asApp(kit, A.companyId, keeper.id, async (q) => {
      const t = id();
      await q(move, [id(), A.companyId, paper, main, 'transferred', -20, 0, 'transfer', t, keeper.id]);
      await q(move, [id(), A.companyId, paper, van, 'transferred', 5, 0, 'transfer', t, keeper.id]);
      await q(lower, [paper, 15, 0]);
    })))?.message).toMatch(/A transfer puts down what it picks up/);

    // Billing writes goods out against an invoice that does not exist; the same for the other documents.
    const ghost = (who: Mem, kind: string, qty: number, value: number, sourceType: string, sourceId: string) => refusal(() => asApp(kit, A.companyId, who.id, async (q) => {
      await q(move, [id(), A.companyId, paper, main, kind, qty, value, sourceType, sourceId, who.id]);
      await q(lower, [paper, -qty, value]);
    }));
    expect((await ghost(billing, 'sold', -5, -1, 'invoice', id()))?.message).toMatch(/no such invoice exists/);
    expect((await ghost(keeper, 'received', 5, 1, 'goods_receipt', id()))?.message).toMatch(/no such goods receipt exists/);
    expect((await ghost(accountant, 'returned', 5, 1, 'credit_note', id()))?.message).toMatch(/no such credit note exists/);
    expect((await ghost(lead, 'adjusted', -5, -1, 'count', id()))?.message).toMatch(/no such count exists/);
    // A count that is only a draft moves nothing either: approval is what moves stock.
    const draft = (await keeper.c.post(`${base}/stock/counts`, { kind: 'adjustment', locationId: main, reason: 'Not handed in' })).body.id as string;
    expect((await ghost(lead, 'adjusted', -5, -1, 'count', draft))?.message).toMatch(/no such count exists/);
    // Another company's document is no document here.
    const B = await onboard(kit, 'boss@other.example', 'Other Ltd');
    const theirClient = await B.c.post(`${B.base}/clients`, { name: 'Their client', kraPin: 'P051234567B' });
    expect(theirClient.status, JSON.stringify(theirClient.body)).toBe(201);
    const theirInvoice = await B.c.post(`${B.base}/invoices`, { clientId: theirClient.body.id, issueDate: TODAY, lines: [{ description: 'Advice', quantity: 1, rate: 100_000, vat: 'standard', account: '4000' }] });
    expect(theirInvoice.status, JSON.stringify(theirInvoice.body)).toBe(201);
    const theirs = theirInvoice.body.id as string;
    expect((await ghost(billing, 'sold', -5, -1, 'invoice', theirs))?.message).toMatch(/no such invoice exists/);
    expect(await held()).toEqual(before);

    // What the app itself does still commits: a transfer, goods received against an order, a sale, and an approved adjustment (H2 above).
    const moved = await keeper.c.post(`${base}/stock/transfers`, { fromLocationId: main, toLocationId: van, date: TODAY, lines: [{ itemId: paper, quantity: 4 }] });
    expect(moved.status, JSON.stringify(moved.body)).toBe(201);
    const po = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 10, unitPrice: 48_000 }] });
    expect((await A.c.post(`${base}/purchase-orders/${po.body.id}/approve`)).status).toBe(200);
    const grn = await keeper.c.post(`${base}/purchase-orders/${po.body.id}/receipts`, { date: TODAY, lines: [{ line: 1, quantity: 10 }] });
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    const sale = await A.c.post(`${base}/invoices`, { clientId: client, issueDate: TODAY, lines: [{ itemId: paper, description: 'Copy paper A4', quantity: 2, rate: 65_000, vat: 'standard', account: '4050' }] });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    const after = await held();
    expect([Number(after.q), Number(after.moved)]).toEqual([Number(before.q) + 8, Number(before.moved) + 8]);
  });

  // M2 runs on the test's own clock: a "slow" provider moves that clock forward, and nothing here waits for real.
  it('M2: no job waits for another, and a run never overlaps itself in one process', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ran = { slow: 0, fast: 0 };
    const due = async () => [{ companyId: A.companyId }];
    // A provider that doesn't answer (the slow job hangs until the test lets it go), beside a job that has nothing to do with it.
    const slow: WorkerJob = { name: 'review.slow', everySeconds: 60, leaseSeconds: 600, due, handle: async () => { ran.slow += 1; await gate; } };
    const fast: WorkerJob = { name: 'review.fast', everySeconds: 60, leaseSeconds: 48, due, handle: async () => { ran.fast += 1; } };
    const worker = createWorker(kit.deps, 'review-52', undefined, () => [slow, fast]);

    const first = worker.pass();
    expect(Object.keys(first)).toEqual(['review.slow', 'review.fast']);
    // The other job finishes while the slow one is still held up.
    expect(await first['review.fast']).toBe('ok');
    expect([ran, worker.running()]).toEqual([{ slow: 1, fast: 1 }, ['review.slow']]);
    // Passes go on: the other job gets every turn, and the slow one is not started a second time on top of itself.
    for (const n of [2, 3]) {
      kit.clock.ms += 61_000;
      const next = worker.pass();
      expect(Object.keys(next)).toEqual(['review.fast']);
      expect(await next['review.fast']).toBe('ok');
      expect(ran).toEqual({ slow: 1, fast: n });
    }
    expect(await one(`select count(*)::int as n from worker_runs where job = 'review.slow'`)).toEqual({ n: 1 });
    // When the provider answers at last the run ends, and the job takes its next turn like any other.
    release();
    expect(await first['review.slow']).toBe('ok');
    expect(worker.running()).toEqual([]);
    kit.clock.ms += 61_000;
    const after = worker.pass();
    expect(Object.keys(after)).toEqual(['review.slow', 'review.fast']);
    expect([await after['review.slow'], await after['review.fast']]).toEqual(['ok', 'ok']);
    expect(ran).toEqual({ slow: 2, fast: 4 });
  });

  it('M2: a run has a time budget, and leaves what it didn’t reach for the next run', async () => {
    const companies = [1, 2, 3, 4, 5].map((n) => `00000000-0000-4000-8000-00000000520${n}`);
    const reached: string[] = [];
    // Each company costs 20 seconds of a provider not answering; the run may hand out work for 40.
    const job: WorkerJob = {
      name: 'review.budget', everySeconds: 60, leaseSeconds: 600, budgetSeconds: 40,
      due: async () => companies.map((companyId) => ({ companyId })),
      handle: async (_deps, companyId) => { reached.push(companyId); kit.clock.ms += 20_000; return { changed: 1 }; },
    };
    const start = kit.clock.ms;
    const logged: string[] = [];
    const run = await runJob(kit.deps, job, 'review-52', { info: () => undefined, error: (m) => logged.push(m) });
    expect(run).toEqual({ outcome: 'partial', result: { companies: 5, items: 5, changed: 2, errors: 0, leftOver: 3 } });
    expect([reached, kit.clock.ms - start]).toEqual([companies.slice(0, 2), 40_000]);
    expect(await one(`select outcome, companies, changed, errors, error_text from worker_runs where job = 'review.budget'`))
      .toEqual({ outcome: 'partial', companies: 5, changed: 2, errors: 0, error_text: 'out of time, 3 left for the next run' });
    expect(logged).toEqual(['Worker: review.budget finished with out of time, 3 left for the next run']);
    // Every job has one: its own, or half its lease, so a run always ends well inside the lease.
    expect([budgetSecondsOf(etimsSenderJob), budgetSecondsOf({ ...job, budgetSeconds: undefined }), budgetSecondsOf({ ...job, budgetSeconds: undefined, leaseSeconds: undefined })]).toEqual([40, 300, 24]);
    // The handler is given the budget too, to stop between its own items.
    let asked: boolean[] = [];
    await runJob(kit.deps, { ...job, name: 'review.budget2', due: async () => [{ companyId: companies[0]! }],
      handle: async (_d, _c, _i, _in, budget) => { asked = [budget.expired()]; kit.clock.ms += 40_000; asked.push(budget.expired()); } }, 'review-52');
    expect(asked).toEqual([false, true]);
  });

  // The eTIMS queue, as the second review left it (N2, N3, N6): a failure is its own document's, and holds nobody else back.
  const etimsKit = () => {
    const at = () => new Date(kit.clock.ms).toISOString();
    const dueNow = async () => (await kit.pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_worker`);
      return tx.query<{ id: string }>(`select etims_companies_due($1::timestamptz) as id`, [at()]);
    })).rows.map((r) => r.id);
    /** What is still queued for a company, in number order: tries, the worker's own tries, seconds to the next try, and the last error. */
    const queued = async (companyId = A.companyId) => (await kit.pg.query<{ no: number; tries: number; own: number; wait: number | null; code: string | null }>(
      `select invc_no::int as no, attempts as tries, worker_tries as own, round(extract(epoch from next_attempt_at - $2::timestamptz))::int as wait, last_error_code as code
         from etims_submissions where company_id = $1 and status = 'queued' order by invc_no`, [companyId, at()])).rows;
    const sender: WorkerJob = { ...etimsSenderJob, name: 'review.etims', leaseSeconds: 600 };
    const run = async () => { const r = await runJob(kit.deps, sender, 'review-52'); kit.clock.ms += 61_000; return { outcome: r.outcome, ...r.result }; };
    const invoice = async (who: Co = A, to = client) => {
      const r = await who.c.post(`${who.base}/invoices`, { clientId: to, issueDate: TODAY, lines: [{ description: 'Advice', quantity: 1, rate: 100_000, vat: 'standard', account: '4000' }] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return (await one<{ no: number }>(`select invc_no::int as no from etims_submissions where invoice_id = $1`, [r.body.id])).no;
    };
    /** An empty queue to start from: KRA answering at once, everything sent. */
    const drain = async () => {
      Object.assign(kra, { down: false, takesMs: 0 });
      kra.bad.clear();
      await sendEtimsQueue(kit.deps, A.companyId, { manual: true, limit: 100 });
      expect(await queued()).toEqual([]);
    };
    return { dueNow, queued, run, invoice, drain };
  };

  it('N2: a document KRA keeps answering "try again" to waits by itself; the rest of the queue goes', async () => {
    const { queued, run, invoice, drain } = etimsKit();
    await drain();
    // Three documents. KRA answers 999 to the first every time, and would accept the other two.
    const [first, second, third] = [await invoice(), await invoice(), await invoice()];
    kra.bad.set(first, 'answers-999');
    kit.clock.ms += 1000;
    // The reviewer's proof: over five runs the other two were never tried, and "Send now" put all three off by a day.
    let calls = kra.calls.length;
    expect(await run()).toEqual({ outcome: 'partial', companies: 1, items: 1, changed: 2, errors: 1 });
    expect(kra.calls.length - calls).toBe(3);
    expect(await queued()).toEqual([{ no: first, tries: 1, own: 1, wait: 60 - 61, code: 'KRA_999' }]);
    expect([second, third].length).toBe(2);
    // It keeps its own back-off (1, 5, 15 minutes), and new documents behind it go on the run they are due.
    for (const wait of [300, 900]) {
      const later = await invoice();
      kit.clock.ms += 1000;
      expect(await run()).toMatchObject({ changed: 1, errors: 1 });
      expect(await queued()).toEqual([{ no: first, tries: expect.any(Number), own: expect.any(Number), wait: wait - 61, code: 'KRA_999' }]);
      expect(later).toBeGreaterThan(first);
      kit.clock.ms += wait * 1000;
    }
    // "Send now" tries every queued document once, counts as a try, and lengthens nobody's wait: the worker's own count, which sets the wait, stays.
    const mine = await invoice();
    kit.clock.ms += 1000;
    expect(await run()).toMatchObject({ changed: 1, errors: 1 });
    const before = (await queued())[0]!;
    expect(before).toMatchObject({ no: first, own: 4, wait: 3600 - 61 });
    for (let press = 1; press <= 6; press++) {
      const pressed = await billing.c.post(`${base}/etims/send`);
      expect([pressed.status, pressed.body.sent, pressed.body.failed, pressed.body.stopped ?? false]).toEqual([200, 0, 1, false]);
    }
    expect(await queued()).toEqual([{ ...before, tries: before.tries + 6 }]);
    expect(mine).toBeGreaterThan(first);
    // KRA takes it at last.
    kra.bad.clear();
    expect((await billing.c.post(`${base}/etims/send`)).body).toMatchObject({ sent: 1, failed: 0 });
    expect(await queued()).toEqual([]);
  });

  it('N2: when KRA gives no answer the pass ends for that run only, and a document that never gets one is stepped past', async () => {
    const { dueNow, queued, run, invoice, drain } = etimsKit();
    await drain();
    const numbers = [await invoice(), await invoice(), await invoice(), await invoice()];
    kit.clock.ms += 1000;

    // KRA is down: every call takes its full 20 seconds and fails.
    Object.assign(kra, { down: true, takesMs: 20_000 });
    let calls = kra.calls.length;
    let start = kit.clock.ms;
    expect(await run()).toEqual({ outcome: 'partial', companies: 1, items: 1, changed: 0, errors: 1 });
    // One call, one wait: not four. Only the document that was tried is put off; nothing is done to the others.
    expect([kra.calls.length - calls, kit.clock.ms - start - 61_000]).toEqual([1, 20_000]);
    expect((await queued()).map((q) => [q.no, q.tries, q.code])).toEqual([[numbers[0], 1, 'TIMEOUT'], [numbers[1], 0, null], [numbers[2], 0, null], [numbers[3], 0, null]]);
    expect((await queued()).slice(1).every((q) => q.wait! <= 0)).toBe(true);
    expect(await dueNow()).toEqual([A.companyId]);
    // A person pressing "Send now" during the outage: two waits at most, then it stops and says so. Nobody waits longer for it.
    const waits = (await queued()).map((q) => q.wait);
    calls = kra.calls.length;
    start = kit.clock.ms;
    const pressed = await billing.c.post(`${base}/etims/send`);
    expect([pressed.status, pressed.body.sent, pressed.body.failed, pressed.body.stopped, kra.calls.length - calls]).toEqual([200, 0, 2, true, 2]);
    const elapsed = Math.round((kit.clock.ms - start) / 1000);
    expect((await queued()).map((q) => q.wait).every((w, n) => w! <= Math.max(waits[n]! - elapsed, 60))).toBe(true);
    expect((await queued()).map((q) => q.own)).toEqual([1, 0, 0, 0]);

    // KRA is back, except for the first document, which never gets an answer. It no longer stands at the head of the queue.
    Object.assign(kra, { down: false, takesMs: 0 });
    kra.bad.set(numbers[0]!, 'silent');
    kit.clock.ms += 120_000;
    calls = kra.calls.length;
    expect(await run()).toEqual({ outcome: 'partial', companies: 1, items: 1, changed: 3, errors: 1 });
    // The one never tried goes first, then those that went unanswered, the one the worker has tried most last.
    expect(kra.calls.slice(calls).map((c) => Number(c.body.invcNo))).toEqual([numbers[3], numbers[1], numbers[2], numbers[0]]);
    expect((await queued()).map((q) => [q.no, q.code])).toEqual([[numbers[0], 'TIMEOUT']]);
    // New documents never wait behind it.
    const later = await invoice();
    kit.clock.ms += 5 * 60_000;
    calls = kra.calls.length;
    expect(await run()).toMatchObject({ changed: 1, errors: 1 });
    expect(kra.calls.slice(calls).map((c) => Number(c.body.invcNo))).toEqual([later, numbers[0]]);
    await drain();
  });

  it('N3: companies take turns: one with a long queue leaves the others their share of a run', async () => {
    const { queued, run, invoice, drain } = etimsKit();
    await drain();
    // A second company on eTIMS with one document; the first has thirty, all due before it. KRA takes two seconds a call.
    const B = await onboard(kit, 'boss@turns.example', 'Turns Ltd');
    expect((await B.c.put(`${B.base}/settings/company`, { kraPin: 'P051234568B', vatRegistered: true, tradingName: 'Turns', address: 'Moi Avenue, Mombasa' })).status).toBe(200);
    expect((await B.c.put(`${B.base}/settings/etims`, { kraPin: 'P051234568B', branchId: '00', deviceSerial: 'AXYON-TURNS-001', defaultItem: { itemClass: '81111500' } })).status).toBe(200);
    expect((await B.c.post(`${B.base}/settings/etims/initialise`, { mode: 'sandbox' })).status).toBe(200);
    expect((await B.c.put(`${B.base}/settings/etims`, { mode: 'sandbox' })).body).toMatchObject({ mode: 'sandbox' });
    const theirClient = (await B.c.post(`${B.base}/clients`, { name: 'Pwani Traders', kraPin: 'P051234569C' })).body.id as string;
    for (let n = 0; n < 30; n++) await invoice();
    // (A second later, so the long queue is the one that has been due longest and is asked first.)
    kit.clock.ms += 1000;
    await invoice(B, theirClient);
    kit.clock.ms += 1000;
    kra.takesMs = 2000;

    // Run 1: the reviewer saw the long queue take the whole 40 seconds, and the small company left over for two runs.
    let start = kit.clock.ms;
    expect(await run()).toEqual({ outcome: 'ok', companies: 2, items: 2, changed: 11, errors: 0 });
    // Half the run each: ten of the thirty, then the other company's one (its item first, then its sale). What it didn't use is not spent.
    expect([(await queued()).length, (await queued(B.companyId)).length, kit.clock.ms - start - 61_000]).toEqual([20, 0, 24_000]);
    // Run 2: only the long queue is due, so the whole run is its own.
    start = kit.clock.ms;
    expect(await run()).toEqual({ outcome: 'ok', companies: 1, items: 1, changed: 20, errors: 0 });
    expect([(await queued()).length, kit.clock.ms - start - 61_000]).toEqual([0, 40_000]);
    // The company whose document has been due longest is asked first.
    kra.takesMs = 0;
    await invoice(B, theirClient);
    kit.clock.ms += 5000;
    await invoice();
    kit.clock.ms += 1000;
    const calls = kra.calls.length;
    expect(await run()).toMatchObject({ companies: 2, changed: 2 });
    expect(kra.calls.slice(calls).map((c) => c.body.tin)).toEqual(['P051234568B', 'P051234567A']);
    await drain();
  });

  it('N6: a claim is never refused for a clock that runs ahead, and a receipt KRA gave is never refused', async () => {
    const { queued, run, invoice, drain } = etimsKit();
    await drain();
    await invoice();
    // The API's clock is ten minutes ahead of the database's. The claim was refused ("held for a few minutes at most"), so nothing was ever sent.
    const was = kit.clock.ms;
    kit.clock.ms = Date.now() + 10 * 60_000;
    expect(await run()).toMatchObject({ outcome: 'ok', changed: 1, errors: 0 });
    expect(await queued()).toEqual([]);
    const second = await invoice();
    const pressed = await billing.c.post(`${base}/etims/send`);
    expect([pressed.status, pressed.body.sent, pressed.body.failed]).toEqual([200, 1, 0]);
    // The guard itself still holds a claim to five minutes by the database's clock.
    const third = await invoice();
    expect((await refusal(() => asApp(kit, A.companyId, billing.id, (q) => q(`update etims_submissions set claimed_until = now() + interval '6 minutes' where company_id = $1 and invc_no = $2`, [A.companyId, third]))))?.message)
      .toMatch(/held for a few minutes at most/);
    kit.clock.ms = was;
    expect(second).toBeLessThan(third);

    // KRA has accepted: recording it is refused for nothing. Not for a claim that ran out long ago, nor because the person lost the right meanwhile.
    const id = (await one<{ id: string }>(`select id from etims_submissions where company_id = $1 and invc_no = $2`, [A.companyId, third])).id;
    const record = (userId: string) => kit.pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_worker`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [A.companyId, userId]);
      return (await tx.query<{ ok: boolean }>(`select etims_record_sent($1::uuid, 7, 7, 'LATE', 'LATE', 'KRACU0', null, now(), 'https://etims.kra.go.ke/late', '{}'::jsonb, now()) as ok`, [id])).rows[0]!.ok;
    });
    await kit.pg.query(`update etims_submissions set claimed_until = now() - interval '3 hours', attempts = 1, last_attempt_at = now() - interval '3 hours' where id = $1`, [id]);
    // Billing pressed "Send now", and is moved to a role with no invoice rights while KRA answers.
    await kit.pg.query(`update memberships set role_id = (select id from roles where company_id = $1 and name = 'Employee') where company_id = $1 and user_id = $2`, [A.companyId, billing.id]);
    expect(await record(billing.id)).toBe(true);
    await kit.pg.query(`update memberships set role_id = (select id from roles where company_id = $1 and name = 'Billing') where company_id = $1 and user_id = $2`, [A.companyId, billing.id]);
    expect(await one(`select status, signature, sent_by, claimed_until from etims_submissions where id = $1`, [id])).toEqual({ status: 'sent', signature: 'LATE', sent_by: billing.id, claimed_until: null });
    // The app's role still can't count the worker's own tries, which set the back-off.
    const fourth = await invoice();
    expect((await refusal(() => asApp(kit, A.companyId, billing.id, (q) => q(`update etims_submissions set attempts = attempts + 1, worker_tries = worker_tries + 1 where company_id = $1 and invc_no = $2`, [A.companyId, fourth]))))?.message)
      .toMatch(/Only the background worker counts its own tries/);
    expect((await refusal(() => asApp(kit, A.companyId, null, (q) => q(`update etims_submissions set worker_tries = 5 where company_id = $1 and invc_no = $2`, [A.companyId, fourth]))))?.message)
      .toMatch(/Only the background worker counts its own tries/);
    await drain();
  });

  it('L2: the database refuses a first depreciation run for a month that hasn’t ended', async () => {
    // The database goes by its own clock, in Kenya's time: months are worked out from it here, whatever day the suite runs.
    const kenya = new Date(Date.now() + 3 * 3_600_000);
    const month = (offset: number) => new Date(Date.UTC(kenya.getUTCFullYear(), kenya.getUTCMonth() + offset, 1)).toISOString().slice(0, 10);
    const first = (who: { id: string }, m: string) => refusal(() => asApp(kit, A.companyId, who.id, (q) =>
      q(`insert into depreciation_runs (company_id, month, total_minor, asset_count, created_by) values ($1, $2::date, 0, 0, $3)`, [A.companyId, m, who.id])));
    // The reviewer's statement (someone with assets:edit, a first run for January 2031), then next month and this one.
    expect(await first(accountant, '2031-01-01')).toMatchObject({ code: '23514', message: expect.stringMatching(/A month is run only once it has ended/) });
    expect((await first(accountant, month(1)))?.message).toMatch(/A month is run only once it has ended/);
    expect((await first(accountant, month(0)))?.message).toMatch(/A month is run only once it has ended/);
    expect((await first({ id: A.userId }, month(0)))?.message).toMatch(/A month is run only once it has ended/);
    expect(await one(`select count(*)::int as n from depreciation_runs where company_id = $1`, [A.companyId])).toEqual({ n: 0 });
    // A month that has ended is run as before; the next one still has to wait its turn.
    expect(await first(accountant, month(-1))).toBeNull();
    expect((await first(accountant, month(0)))?.message).toMatch(/A month is run only once it has ended/);
  });

  it('L1: someone who only sees the asset register makes no category, standard or not', async () => {
    const count = async () => (await one<{ n: number }>(`select count(*)::int as n from asset_categories where company_id = $1`, [A.companyId])).n;
    const add = (who: { id: string }, as: string, system: boolean, name = 'Ghost') => refusal(() => asApp(kit, A.companyId, who.id, (q) => q(
      `insert into asset_categories (company_id, name, kind, method, life_months, asset_account, accum_account, expense_account, is_system, created_by)
       values ($1, $2, 'other', 'straight_line', 1, '1500', '1505', '6900', $3, $4)`, [A.companyId, name, system, as])));
    expect(await count()).toBe(0);
    // The reviewer's statement: a Viewer, before the register is first opened, adds a "standard" category with accounts of their choosing (and in the owner's name).
    expect((await add(viewer, A.userId, true))?.code).toBe('42501');
    expect((await add(viewer, viewer.id, true))?.code).toBe('42501');
    expect((await add(viewer, viewer.id, false))?.code).toBe('42501');
    // Opening the register as a Viewer makes nothing either: they see an empty list until someone who keeps the register opens it.
    const seen = await viewer.c.get(`${base}/assets/categories`);
    expect([seen.status, seen.body.categories]).toEqual([200, []]);
    expect(await count()).toBe(0);
    // Someone who may edit the register adds a category as themselves, never in another's name…
    expect((await add(accountant, A.userId, false))?.code).toBe('42501');
    // …and the standard ones are made when such a person first opens it.
    const opened = await accountant.c.get(`${base}/assets/categories`);
    expect(opened.body.categories.filter((c: { standard: boolean }) => c.standard).map((c: { kind: string }) => c.kind).sort())
      .toEqual(['computers', 'furniture', 'machinery', 'office_equipment', 'vehicles']);
    expect((await viewer.c.get(`${base}/assets/categories`)).body.categories).toHaveLength(5);
    expect(await add(accountant, accountant.id, false, 'Signage')).toBeNull();
    expect(await count()).toBe(6);
  });

  it('L3: only the company’s registered owner lets stock go below zero, in the API and in the database', async () => {
    // A partner holds the standard Owner role, so they may edit company settings; they are not the registered owner.
    const settings = async (who: { c: Mem['c'] }) => (await who.c.get(`${base}/stock/settings`)).body;
    expect(await settings(partner)).toMatchObject({ enabled: true, allowNegative: false, canChange: true, canAllowNegative: false });
    expect(await settings(A)).toMatchObject({ canChange: true, canAllowNegative: true });
    const refused = await partner.c.put(`${base}/stock/settings`, { allowNegative: true });
    expect([refused.status, refused.body.error.message]).toEqual([403, 'Only the company owner can change whether stock may go below zero.']);
    // The rest of the card is still theirs to save (the form sends the value it was shown).
    expect((await partner.c.put(`${base}/stock/settings`, { enabled: true, valuation: 'average', allowNegative: false })).status).toBe(200);
    const sql = (who: { id: string }, value: boolean) => refusal(() => asApp(kit, A.companyId, who.id, (q) =>
      q(`update stock_settings set allow_negative = $2, updated_by = $3 where company_id = $1`, [A.companyId, value, who.id])));
    expect((await sql(partner, true))?.message).toMatch(/Only the company owner changes whether stock may go below zero/);
    expect((await one<{ allow_negative: boolean }>(`select allow_negative from stock_settings where company_id = $1`, [A.companyId])).allow_negative).toBe(false);

    // The owner allows it; then nobody else switches it back either.
    expect((await A.c.put(`${base}/stock/settings`, { allowNegative: true })).body).toMatchObject({ allowNegative: true });
    expect((await partner.c.put(`${base}/stock/settings`, { allowNegative: false })).status).toBe(403);
    expect((await sql(partner, false))?.message).toMatch(/Only the company owner/);
    expect(await sql({ id: A.userId }, false)).toBeNull();
    expect(await settings(A)).toMatchObject({ allowNegative: false });
    // A new company's settings row can't be born with it on by anyone but its owner.
    const C = await onboard(kit, 'boss@third.example', 'Third Ltd');
    const cPartner = await member(kit, C.companyId, 'partner@third.example', 'Owner');
    const born = (who: { id: string }) => refusal(() => asApp(kit, C.companyId, who.id, (q) =>
      q(`insert into stock_settings (company_id, enabled, allow_negative, updated_by) values ($1, true, true, $2)`, [C.companyId, who.id])));
    expect((await born(cPartner))?.message).toMatch(/Only the company owner/);
    expect(await born({ id: C.userId })).toBeNull();
  });

  it('L4: the Sandbox and Production addresses are held apart', async () => {
    const SBX = 'https://etims-api-sbx.kra.go.ke/etims-api/';
    const LIVE = 'https://etims-api.kra.go.ke/etims-api/';
    const put = async (urls: Record<string, string | null>) => { const r = await A.c.put(`${base}/settings/etims`, { urls }); return r.status === 200 ? 200 : r.body.error.code; };
    const stored = () => one<{ sandbox_url: string; production_url: string }>(`select sandbox_url, production_url from etims_settings where company_id = $1`, [A.companyId]);
    expect(await stored()).toEqual({ sandbox_url: SBX, production_url: LIVE });
    // Sandbox pointed at KRA's live service (test documents would go to it), and the other way round.
    expect(await put({ sandbox: LIVE })).toBe('INVALID_URL');
    expect(await put({ sandbox: 'https://etims-api.kra.go.ke/another-path/' })).toBe('INVALID_URL');
    expect(await put({ production: SBX })).toBe('INVALID_URL');
    expect(await put({ sandbox: LIVE, production: SBX })).toBe('INVALID_URL');
    // Any one host for both modes, wherever on kra.go.ke.
    expect(await put({ sandbox: 'https://etims-new.kra.go.ke/a/', production: 'https://etims-new.kra.go.ke/b/' })).toBe('INVALID_URL');
    expect(await stored()).toEqual({ sandbox_url: SBX, production_url: LIVE });
    // The table says the same, to the owner's own SQL.
    const sql = (text: string) => refusal(() => asApp(kit, A.companyId, A.userId, (q) => q(`${text} where company_id = $1`, [A.companyId])));
    expect((await sql(`update etims_settings set sandbox_url = production_url, updated_by = '${A.userId}'`))?.code).toBe('23514');
    expect((await sql(`update etims_settings set production_url = '${SBX}', sandbox_url = 'https://etims-new.kra.go.ke/a/', updated_by = '${A.userId}'`))?.code).toBe('23514');
    expect((await sql(`update etims_settings set sandbox_url = 'https://etims-new.kra.go.ke/a/', production_url = 'https://etims-new.kra.go.ke/b/', updated_by = '${A.userId}'`))?.code).toBe('23514');
    // Two different hosts are still the owner's to set, and null goes back to KRA's published ones.
    expect(await put({ sandbox: 'https://etims-test.kra.go.ke/etims-api/', production: 'https://etims-live.kra.go.ke/etims-api/' })).toBe(200);
    expect(await put({ sandbox: null, production: null })).toBe(200);
    expect(await stored()).toEqual({ sandbox_url: SBX, production_url: LIVE });
    // The rule itself, as the sender checks it again before a call.
    expect([modesApart(SBX, LIVE), modesApart(LIVE, LIVE), modesApart(SBX, SBX), modesApart(LIVE, SBX), modesApart('https://a.kra.go.ke/', 'https://A.kra.go.ke/x/'), modesApart('nonsense', LIVE)])
      .toEqual([true, false, false, false, false, false]);
  });

  it('L5: a goods received note keeps batch, expiry and serial numbers only where the item tracks them', async () => {
    // Copy paper tracks none of them; the note used to store whatever text came with the line.
    const tracked = await A.c.post(`${base}/stock/items`, { name: 'Printer ink', sku: 'INK-1', unit: 'bottle', purchasePrice: 90_000, trackBatches: true, trackExpiry: true });
    expect(tracked.status, JSON.stringify(tracked.body)).toBe(201);
    const po = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [
      { itemId: paper, quantity: 3, unitPrice: 48_000 }, { itemId: tracked.body.id, quantity: 2, unitPrice: 90_000 }, { description: 'Delivery', quantity: 1, unitPrice: 50_000 }] });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    expect((await A.c.post(`${base}/purchase-orders/${po.body.id}/approve`)).status).toBe(200);
    const junk = 'x'.repeat(5000);
    const grn = await keeper.c.post(`${base}/purchase-orders/${po.body.id}/receipts`, { date: TODAY, lines: [
      { line: 1, quantity: 3, batch: junk, expiresOn: junk, serials: [junk, { nested: junk }] },
      { line: 2, quantity: 2, batch: '  LOT-7  ', expiresOn: '2027-06-30', serials: [junk] },
      { line: 3, quantity: 1, batch: junk, expiresOn: '<script>', serials: [junk] },
    ] });
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    const { lines } = await one<{ lines: Record<string, unknown>[] }>(`select lines from goods_receipts where id = $1`, [grn.body.id]);
    expect(lines.map((l) => [l.line, l.batch, l.expiresOn, l.serials])).toEqual([[1, null, null, null], [2, 'LOT-7', '2027-06-30', null], [3, null, null, null]]);
    expect(JSON.stringify(lines)).not.toContain('xxxx');
    expect(grn.body.lines).toEqual([{ line: 1, quantity: 3, batch: null, serials: null }, { line: 2, quantity: 2, batch: 'LOT-7', serials: null }, { line: 3, quantity: 1, batch: null, serials: null }]);
    expect(JSON.stringify((await A.c.get(`${base}/purchase-orders/${po.body.id}`)).body)).not.toContain('xxxx');
    // A tracked item's own values are still checked, as before.
    const again = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: tracked.body.id, quantity: 1, unitPrice: 90_000 }] });
    expect((await A.c.post(`${base}/purchase-orders/${again.body.id}/approve`)).status).toBe(200);
    expect((await keeper.c.post(`${base}/purchase-orders/${again.body.id}/receipts`, { date: TODAY, lines: [{ line: 1, quantity: 1, batch: junk, expiresOn: '2027-06-30' }] })).status).toBe(400);
  });

  it('L6: nobody approves the match of a bill they recorded, the owner included', async () => {
    // The owner records a supplier's bill that differs from the order (dearer than ordered, and nothing received yet).
    const po = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 5, unitPrice: 48_000 }] });
    expect((await A.c.post(`${base}/purchase-orders/${po.body.id}/approve`)).status).toBe(200);
    const bill = await A.c.post(`${base}/purchase-orders/${po.body.id}/bill`, { billDate: TODAY, supplierReference: 'PM-9001', lines: [{ orderLine: 1, quantity: 5, unitPrice: 52_000 }] });
    expect(bill.status, JSON.stringify(bill.body)).toBe(201);
    expect(bill.body.matchStatus).toBe('needs_approval');
    const id = bill.body.id as string;
    // The owner had an exemption DECISIONS does not list ("other than the person who entered it").
    expect((await A.c.get(`${base}/bills/${id}`)).body).toMatchObject({ matchStatus: 'needs_approval', canApproveMatch: false });
    const own = await A.c.post(`${base}/bills/${id}/match-approval`, { note: 'Mine' });
    expect([own.status, own.body.error.message]).toEqual([403, 'You recorded this bill, so someone else must approve it.']);
    expect((await refusal(() => asApp(kit, A.companyId, A.userId, (q) =>
      q(`update bills set match_status = 'approved', match_decided_by = $2, match_decided_at = now() where id = $1`, [id, A.userId]))))?.message).toMatch(/Someone else, allowed to approve orders/);
    // Home doesn't offer it to them; it does to another approver, who approves it.
    const waiting = async (who: { c: Mem['c'] }) => (await who.c.get(`${base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'bills_to_match')?.count ?? 0;
    expect([await waiting(A), await waiting(partner)]).toEqual([0, 1]);
    expect((await partner.c.post(`${base}/bills/${id}/match-approval`, { note: 'Price rise agreed' })).body).toMatchObject({ matchStatus: 'approved' });
    // The owner still approves the match of a bill someone else recorded.
    const second = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 5, unitPrice: 48_000 }] });
    expect((await A.c.post(`${base}/purchase-orders/${second.body.id}/approve`)).status).toBe(200);
    const theirs = await partner.c.post(`${base}/purchase-orders/${second.body.id}/bill`, { billDate: TODAY, supplierReference: 'PM-9002', lines: [{ orderLine: 1, quantity: 5, unitPrice: 52_000 }] });
    expect(theirs.body.matchStatus).toBe('needs_approval');
    expect((await A.c.post(`${base}/bills/${theirs.body.id}/match-approval`, {})).body).toMatchObject({ matchStatus: 'approved' });
  });

  // Second review (of the fix round), N1: only the last changer was kept, so somebody else's later save cleared the person who rewrote the draft.
  it('N1: everyone who changed a draft is kept, so a later save by someone else clears nobody', async () => {
    const sql = (who: { id: string }, text: string, params: unknown[] = []) => refusal(() => asApp(kit, A.companyId, who.id, (q) => q(text, params)));
    const approveOrderBySql = (who: Mem, id: string) => sql(who, `update purchase_orders set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [id, who.id]);
    const approveCountBySql = (who: Mem, id: string) => sql(who, `update stock_counts set status = 'approved', decided_by = $2, decided_at = now() where id = $1`, [id, who.id]);
    const orderChangers = async (id: string) => (await one<{ c: string[] }>(`select changers::text[] as c from purchase_orders where id = $1`, [id])).c;
    const countChangers = async (id: string) => (await one<{ c: string[] }>(`select changers::text[] as c from stock_counts where id = $1`, [id])).c;

    // 1. An order. The buyer raises 1 ream; the lead rewrites it to 5,000 at KES 4,800; the buyer later adds a delivery note. The lead approved it.
    const second = (await A.c.post(`${base}/suppliers`, { name: 'Lead Uncle Traders', kraPin: 'P051112225M', defaultAccount: '6900' })).body.id;
    const order = (await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 1, unitPrice: 48_000 }] })).body.id as string;
    expect((await lead.c.put(`${base}/purchase-orders/${order}`, { supplierId: second, lines: [{ itemId: paper, quantity: 5000, unitPrice: 480_000 }] })).status).toBe(200);
    const noted = await buyer.c.put(`${base}/purchase-orders/${order}`, { notes: 'Deliver before noon' });
    expect(noted.body).toMatchObject({ gross: 2_784_000_000, notes: 'Deliver before noon', raisedBy: 'buyer', changedBy: ['lead'] });
    // The approver's screen names everyone who touched it; the lead is still on the list and still refused, in both layers.
    expect((await partner.c.get(`${base}/purchase-orders/${order}`)).body).toMatchObject({ changedBy: ['lead'], changedByYou: false, can: { approve: true } });
    expect((await lead.c.get(`${base}/purchase-orders/${order}`)).body).toMatchObject({ changedByYou: true, can: { approve: false } });
    const refused = await lead.c.post(`${base}/purchase-orders/${order}/approve`);
    expect([refused.status, refused.body.error?.message]).toEqual([403, 'You changed this order, so someone else must approve it.']);
    expect((await approveOrderBySql(lead, order))?.message).toMatch(/Someone else/);
    expect(await orderChangers(order)).toEqual([lead.id, buyer.id]);
    // Two more people change it: all are kept, in the order they first did, and none of them approves it.
    expect((await partner.c.put(`${base}/purchase-orders/${order}`, { expectedOn: '2026-12-24' })).body.changedBy).toEqual(['lead', 'partner']);
    expect((await partner.c.post(`${base}/purchase-orders/${order}/approve`)).status).toBe(403);
    expect((await approveOrderBySql(partner, order))?.message).toMatch(/Someone else/);
    expect(await orderChangers(order)).toEqual([lead.id, buyer.id, partner.id]);
    // The same by SQL from the start (the lead changes the amounts, the buyer the notes, the lead approves); and the list is never shortened.
    const bySql = (await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 1, unitPrice: 48_000 }] })).body.id as string;
    expect(await sql(lead, `update purchase_orders set gross_minor = gross_minor + 100, net_minor = net_minor + 100 where id = $1`, [bySql])).toBeNull();
    expect(await sql(buyer, `update purchase_orders set notes = 'Deliver before noon' where id = $1`, [bySql])).toBeNull();
    expect((await approveOrderBySql(lead, bySql))?.message).toMatch(/Someone else/);
    expect((await sql(lead, `update purchase_orders set changers = array_remove(changers, $2::uuid) where id = $1`, [bySql, lead.id]))?.code).toBe('42501');
    expect((await sql(buyer, `update purchase_orders set changers = '{}', notes = 'Mine again' where id = $1`, [bySql]))?.code).toBe('42501');
    expect(await orderChangers(bySql)).toEqual([lead.id, buyer.id]);
    // The registered owner keeps the exemption DECISIONS lists, changer or not; someone who changed nothing approves like before.
    expect((await A.c.put(`${base}/purchase-orders/${order}`, { notes: 'Checked with the buyer: one ream' , lines: [{ itemId: paper, quantity: 1, unitPrice: 48_000 }] })).status).toBe(200);
    expect((await A.c.post(`${base}/purchase-orders/${order}/approve`)).body).toMatchObject({ status: 'approved', changedBy: ['lead', 'partner', 'Ian Owner'] });
    expect((await partner.c.post(`${base}/purchase-orders/${bySql}/approve`)).body.status).toBe('approved');
    expect(await one(`select detail->'changedBy' as changed from audit_log where company_id = $1 and action = 'purchase_order.approved' and target_id = $2`, [A.companyId, bySql])).toEqual({ changed: [lead.id, buyer.id] });

    // 2. An adjustment. The lead writes 25 reams off in the storekeeper's draft (over the limit); the storekeeper corrects only the reason and hands it in. The lead approved it.
    const adj = (await keeper.c.post(`${base}/stock/counts`, { kind: 'adjustment', locationId: main, reason: 'Two reams torn' })).body.id as string;
    expect((await lead.c.put(`${base}/stock/counts/${adj}`, { lines: [{ itemId: paper, difference: -25 }] })).status).toBe(200);
    expect((await keeper.c.put(`${base}/stock/counts/${adj}`, { reason: 'Two reams torn in the store' })).body).toMatchObject({ changedBy: ['lead'] });
    expect((await keeper.c.post(`${base}/stock/counts/${adj}/submit`)).body).toMatchObject({ status: 'submitted', overLimit: true, changedBy: ['lead'], handedInBy: null });
    expect(await countChangers(adj)).toEqual([lead.id, keeper.id]);
    expect((await lead.c.get(`${base}/stock/counts/${adj}`)).body).toMatchObject({ mine: true, canDecide: false });
    const mine = await lead.c.post(`${base}/stock/counts/${adj}/decision`, { approve: true });
    expect(`${mine.status} ${mine.body.error?.message}`).toMatch(/^403 These differences are above the stock adjustment limit, and you changed or handed in/);
    expect((await approveCountBySql(lead, adj))?.message).toMatch(/someone other than the counter/);
    expect((await partner.c.get(`${base}/stock/counts/${adj}`)).body).toMatchObject({ changedBy: ['lead'], mine: false, canDecide: true });

    // 3. A count two people fill in, the ordinary way of working: the lead enters paper as 25 short, the storekeeper then enters toner as it is and hands the count in. The lead approved it.
    const toner = (await A.c.post(`${base}/stock/items`, { name: 'Toner cartridge', sku: 'TONER-1', unit: 'piece', purchasePrice: 800_000 })).body.id as string;
    expect((await A.c.post(`${base}/stock/opening`, { date: TODAY, lines: [{ itemId: toner, locationId: main, quantity: 4, unitCost: 800_000 }] })).status).toBe(201);
    const count = await keeper.c.post(`${base}/stock/counts`, { locationId: main, itemIds: [paper, toner] });
    expect(count.status, JSON.stringify(count.body)).toBe(201);
    const held = count.body.lines.find((l: { itemId: string }) => l.itemId === paper).expected as number;
    expect(held).toBeGreaterThan(25);
    expect((await lead.c.put(`${base}/stock/counts/${count.body.id}`, { lines: [{ itemId: paper, counted: held - 25 }] })).status).toBe(200);
    expect((await keeper.c.put(`${base}/stock/counts/${count.body.id}`, { lines: [{ itemId: toner, counted: 4 }] })).status).toBe(200);
    expect((await keeper.c.post(`${base}/stock/counts/${count.body.id}/submit`)).body).toMatchObject({ status: 'submitted', overLimit: true, differences: 1, changedBy: ['lead'] });
    expect((await lead.c.post(`${base}/stock/counts/${count.body.id}/decision`, { approve: true })).status).toBe(403);
    expect((await approveCountBySql(lead, count.body.id))?.message).toMatch(/someone other than the counter/);
    expect((await lead.c.get(`${base}/home`)).body.attention.map((a: { kind: string }) => a.kind)).not.toContain('stock_counts_waiting');
    // By SQL the list can't be emptied, and someone who had no hand in it decides both.
    expect((await sql(lead, `update stock_counts set changers = '{}' where id = $1`, [count.body.id]))?.code).toBe('42501');
    const before = (await A.c.get(`${base}/stock/items/${paper}`)).body.onHand as number;
    expect((await partner.c.post(`${base}/stock/counts/${count.body.id}/decision`, { approve: true })).body).toMatchObject({ status: 'approved', decidedBy: 'partner' });
    expect((await partner.c.post(`${base}/stock/counts/${adj}/decision`, { approve: false, note: 'Count again' })).body.status).toBe('rejected');
    expect((await A.c.get(`${base}/stock/items/${paper}`)).body.onHand).toBe(before - 25);
    expect(await one(`select detail->'changedBy' as changed from audit_log where company_id = $1 and action = 'stock.count_approved' and target_id = $2`, [A.companyId, count.body.id])).toEqual({ changed: [lead.id, keeper.id] });
  });

  // Second review, N4, as Ian approved it on 23 Dec 2026 (AP-020): the owner clears a mismatched bill alone only when nobody else could approve it.
  it('N4 (AP-020): the owner approves the match of a bill they recorded only while nobody else can, with a note, as one signer', async () => {
    // A company of one. The owner raises and approves an order (exempt, as DECISIONS lists), receives the goods, and records three bills at a dearer price.
    const S = await onboard(kit, 'pekee@pekee.example', 'Pekee Ltd');
    expect((await S.c.put(`${S.base}/stock/settings`, { enabled: true })).status).toBe(200);
    const from = (await S.c.post(`${S.base}/suppliers`, { name: 'Paper Mills EA', kraPin: 'P051112223K', defaultAccount: '6900' })).body.id;
    const item = (await S.c.post(`${S.base}/stock/items`, { name: 'Copy paper A4', sku: 'PAPER-A4', unit: 'ream', salePrice: 65_000, purchasePrice: 48_000 })).body.id;
    const po = await S.c.post(`${S.base}/purchase-orders`, { supplierId: from, orderDate: TODAY, lines: [{ itemId: item, quantity: 30, unitPrice: 48_000 }] });
    expect((await S.c.post(`${S.base}/purchase-orders/${po.body.id}/approve`)).status).toBe(200);
    expect((await S.c.post(`${S.base}/purchase-orders/${po.body.id}/receipts`, { date: TODAY, lines: [{ line: 1, quantity: 30 }] })).status).toBe(201);
    const dearer = async (n: number) => {
      const bill = await S.c.post(`${S.base}/purchase-orders/${po.body.id}/bill`, { billDate: TODAY, supplierReference: `PM-77${n}`, lines: [{ orderLine: 1, quantity: 5, unitPrice: 52_000 }] });
      expect([bill.status, bill.body.matchStatus], JSON.stringify(bill.body)).toEqual([201, 'needs_approval']);
      return bill.body.id as string;
    };
    const [first, second, third, fourth] = [await dearer(1), await dearer(2), await dearer(3), await dearer(4)];
    const approve = (id: string, note?: string) => S.c.post(`${S.base}/bills/${id}/match-approval`, note === undefined ? {} : { note });
    const bySql = (id: string, note: string | null, sole: boolean) => refusal(() => asApp(kit, S.companyId, S.userId, (q) =>
      q(`update bills set match_status = 'approved', match_decided_by = $2, match_decided_at = now(), match_note = $3, match_sole_signer = $4 where id = $1`, [id, S.userId, note, sole])));
    const stored = (id: string) => one(`select match_status, match_sole_signer, match_note from bills where id = $1`, [id]);
    const offered = async () => (await S.c.get(`${S.base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'bills_to_match')?.count ?? 0;

    // Nobody else could approve it, so the owner may, alone: with a note, and recorded as one signer.
    expect((await S.c.get(`${S.base}/bills/${first}`)).body).toMatchObject({ canApproveMatch: true, matchApprovalAlone: true, canPay: false });
    expect(await offered()).toBe(4);
    for (const note of [undefined, '', '  ', 'ok']) {
      const refused = await approve(first, note);
      expect([refused.status, refused.body.error?.code], String(note)).toEqual([400, 'NOTE_REQUIRED']);
    }
    const alone = await approve(first, 'Price rise agreed with the supplier by phone');
    expect([alone.status, alone.body]).toEqual([200, expect.objectContaining({ matchStatus: 'approved', soleSigner: true })]);
    expect(await stored(first)).toEqual({ match_status: 'approved', match_sole_signer: true, match_note: 'Price rise agreed with the supplier by phone' });
    expect((await S.c.get(`${S.base}/bills/${first}`)).body).toMatchObject({ matchStatus: 'approved', matchSoleSigner: true, matchApprovedBy: 'Ian Owner', matchApprovalAlone: false, canPay: true });
    expect(await one(`select detail->>'soleSigner' as sole, detail->>'note' as note from audit_log where company_id = $1 and action = 'bill.match_approved' and target_id = $2`, [S.companyId, first]))
      .toEqual({ sole: 'true', note: 'Price rise agreed with the supplier by phone' });
    // By SQL as the app's role: the same rule. No note, or not marked as one signer, is refused; marked and with a note it goes.
    expect((await bySql(second, null, true))?.message).toMatch(/Someone else, allowed to approve orders|bills_match_sole_signer/);
    expect((await bySql(second, 'ok', true))?.message).toMatch(/Someone else, allowed to approve orders|bills_match_sole_signer/);
    expect((await bySql(second, 'Agreed with the supplier', false))?.message).toMatch(/Someone else, allowed to approve orders/);
    expect(await bySql(second, 'Agreed with the supplier', true)).toBeNull();
    expect(await stored(second)).toMatchObject({ match_status: 'approved', match_sole_signer: true });

    // A second person who may approve orders joins: the owner is refused again, in both layers, like anyone.
    const other = await member(kit, S.companyId, 'mwenza@pekee.example', 'Owner');
    expect((await S.c.get(`${S.base}/bills/${third}`)).body).toMatchObject({ canApproveMatch: false, matchApprovalAlone: false });
    const refused = await approve(third, 'Agreed with the supplier');
    expect([refused.status, refused.body.error?.message]).toEqual([403, 'You recorded this bill, so someone else must approve it.']);
    expect((await bySql(third, 'Agreed with the supplier', true))?.message).toMatch(/Someone else, allowed to approve orders/);
    expect((await bySql(third, 'Agreed with the supplier', false))?.message).toMatch(/Someone else, allowed to approve orders/);
    expect(await offered()).toBe(0);
    // The second approver's approval is an ordinary one, never "one signer"; and they can't mark it so by SQL.
    expect((await refusal(() => asApp(kit, S.companyId, other.id, (q) =>
      q(`update bills set match_status = 'approved', match_decided_by = $2, match_decided_at = now(), match_note = 'Fine', match_sole_signer = true where id = $1`, [third, other.id]))))?.message)
      .toMatch(/Someone else, allowed to approve orders/);
    expect((await other.c.post(`${S.base}/bills/${third}/match-approval`, {})).body).toMatchObject({ matchStatus: 'approved', soleSigner: false });
    expect(await stored(third)).toMatchObject({ match_sole_signer: false });

    // People who don't count as a second approver: one whose role can't approve orders, one not yet active, an AI agent, and one removed.
    const roleOf = async (name: string) => (await one<{ id: string }>(`select id from roles where company_id = $1 and name = $2`, [S.companyId, name])).id;
    const set = (sql: string, params: unknown[]) => kit.pg.query(sql, params);
    await set(`update memberships set role_id = $3 where company_id = $1 and user_id = $2`, [S.companyId, other.id, await roleOf('Accountant')]);
    expect((await S.c.get(`${S.base}/bills/${fourth}`)).body.matchApprovalAlone).toBe(true);
    await set(`update memberships set role_id = $3, status = 'invited' where company_id = $1 and user_id = $2`, [S.companyId, other.id, await roleOf('Owner')]);
    expect((await S.c.get(`${S.base}/bills/${fourth}`)).body.matchApprovalAlone).toBe(true);
    await set(`update memberships set status = 'active' where company_id = $1 and user_id = $2`, [S.companyId, other.id]);
    expect((await S.c.get(`${S.base}/bills/${fourth}`)).body.matchApprovalAlone).toBe(false);
    await set(`update users set is_agent = true, email = replace(email, '@', '+') || '@agents.invalid' where id = $1`, [other.id]);
    expect((await S.c.get(`${S.base}/bills/${fourth}`)).body.matchApprovalAlone).toBe(true);
    await set(`update users set is_agent = false, email = replace(replace(email, '@agents.invalid', ''), '+', '@') where id = $1`, [other.id]);
    expect((await bySql(fourth, 'Agreed with the supplier', true))?.message).toMatch(/Someone else, allowed to approve orders/);
    // The owner removes them from the company: alone again, and allowed again, in both layers.
    expect((await S.c.req('DELETE', `${S.base}/team/members/${other.id}`)).status).toBe(200);
    expect(await offered()).toBe(1);
    expect((await approve(fourth)).body.error?.code).toBe('NOTE_REQUIRED');
    expect(await bySql(fourth, 'Agreed with the supplier', true)).toBeNull();
    expect(await stored(fourth)).toMatchObject({ match_status: 'approved', match_sole_signer: true });

    // In a company with other approvers nothing changed: the owner of the first company is still refused on a bill they recorded (L6 above).
    const mine = await A.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 5, unitPrice: 48_000 }] });
    expect((await A.c.post(`${base}/purchase-orders/${mine.body.id}/approve`)).status).toBe(200);
    const theirs = await A.c.post(`${base}/purchase-orders/${mine.body.id}/bill`, { billDate: TODAY, supplierReference: 'PM-9003', lines: [{ orderLine: 1, quantity: 5, unitPrice: 52_000 }] });
    expect((await A.c.get(`${base}/bills/${theirs.body.id}`)).body).toMatchObject({ canApproveMatch: false, matchApprovalAlone: false });
    expect((await A.c.post(`${base}/bills/${theirs.body.id}/match-approval`, { note: 'Agreed with the supplier' })).status).toBe(403);
    // And "one signer" can't be written onto a bill by itself.
    expect((await refusal(() => asApp(kit, A.companyId, A.userId, (q) => q(`update bills set match_sole_signer = true where id = $1`, [theirs.body.id]))))?.code).toBeTruthy();
  });
});
