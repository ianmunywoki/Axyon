import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
const kra = { calls: [] as { path: string; body: Record<string, unknown> }[], down: false, takesMs: 0, receipts: 0 };
const fakeKra = async (url: string, init: RequestInit): Promise<Response> => {
  if (!/^https:\/\/etims-api(-sbx)?\.kra\.go\.ke\/etims-api\//.test(url)) throw new Error(`A test tried to call ${url}`);
  const path = url.split('/').pop()!;
  const body = init.body ? JSON.parse(String(init.body)) : {};
  kra.calls.push({ path, body });
  kit.clock.ms += kra.takesMs;
  if (kra.down) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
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
    expect(draft.body).toMatchObject({ lastChangedBy: null, lastChangedByYou: true });
    // Before anyone changes it, the lead may approve it: they did not raise it. (Looked at, not done.)
    expect((await lead.c.get(`${base}/purchase-orders/${id}`)).body.can.approve).toBe(true);

    // The reviewer's path: the lead rewrites the buyer's draft (another supplier, 5,000 at KES 4,800) and approves it.
    const second = (await A.c.post(`${base}/suppliers`, { name: 'Lead Cousin Traders', kraPin: 'P051112224L', defaultAccount: '6900' })).body.id;
    const rewritten = await lead.c.put(`${base}/purchase-orders/${id}`, { supplierId: second, lines: [{ itemId: paper, quantity: 5000, unitPrice: 480_000 }] });
    expect(rewritten.status).toBe(200);
    expect(rewritten.body).toMatchObject({ gross: 2_784_000_000, raisedBy: 'buyer', lastChangedBy: 'lead', lastChangedByYou: true, can: { approve: false } });
    const approved = await lead.c.post(`${base}/purchase-orders/${id}/approve`);
    expect([approved.status, approved.body.error?.message]).toEqual([403, 'You were the last to change this order, so someone else must approve it.']);
    // Home no longer counts it as theirs to approve.
    const waiting = async (who: Mem) => (await who.c.get(`${base}/home`)).body.attention.filter((a: { kind: string }) => a.kind === 'orders_to_approve').length;
    expect(await waiting(lead)).toBe(0);

    // The database refuses it too, called as the app's own role; and nobody writes "who changed it" by hand.
    const sql = (who: Mem, text: string, params: unknown[]) => refusal(() => asApp(kit, A.companyId, who.id, (q) => q(text, params)));
    expect((await sql(lead, `update purchase_orders set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [id, lead.id]))?.message).toMatch(/Someone else/);
    expect((await sql(lead, `update purchase_orders set changed_by = $2 where id = $1`, [id, buyer.id]))?.code).toBe('42501');
    // Rewriting by SQL stamps the writer, whatever the statement says about it.
    await asApp(kit, A.companyId, buyer.id, (q) => q(`update purchase_orders set notes = 'Deliver before noon' where id = $1`, [id]));
    expect((await kit.pg.query(`select changed_by from purchase_orders where id = $1`, [id])).rows[0]).toEqual({ changed_by: buyer.id });
    await asApp(kit, A.companyId, lead.id, (q) => q(`update purchase_orders set gross_minor = gross_minor + 1 where id = $1`, [id]));
    expect((await kit.pg.query(`select changed_by from purchase_orders where id = $1`, [id])).rows[0]).toEqual({ changed_by: lead.id });
    expect((await sql(lead, `update purchase_orders set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [id, lead.id]))?.message).toMatch(/Someone else/);
    // A new order by SQL can't name someone else as its last changer.
    await asApp(kit, A.companyId, lead.id, (q) => q(
      `insert into purchase_orders (id, company_id, number, supplier_id, location_id, order_date, lines, net_minor, vat_minor, gross_minor, created_by, changed_by)
       values (gen_random_uuid(), $1, 'PO-2026-0900', $2, $3, '2026-12-10', '[{}]', 0, 0, 0, $4, $5)`, [A.companyId, supplier, main, lead.id, buyer.id]));
    expect((await kit.pg.query(`select changed_by from purchase_orders where number = 'PO-2026-0900'`)).rows[0]).toEqual({ changed_by: lead.id });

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
    // A save that changes nothing leaves the last changer as it was, so the buyer's untouched draft stays approvable.
    const fourth = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 1, unitPrice: 48_000 }] });
    expect((await lead.c.put(`${base}/purchase-orders/${fourth.body.id}`, {})).body).toMatchObject({ lastChangedBy: null, can: { approve: true } });
    expect((await lead.c.post(`${base}/purchase-orders/${fourth.body.id}/approve`)).body.status).toBe('approved');
  });

  it('H2: above the stock limit, whoever filled in or handed in an adjustment can’t approve it, in the API or in the database', async () => {
    const adjustment = (who: Mem, reason: string) => who.c.post(`${base}/stock/counts`, { kind: 'adjustment', locationId: main, reason });
    const fill = (who: Mem, id: string, difference: number) => who.c.put(`${base}/stock/counts/${id}`, { lines: [{ itemId: paper, difference }] });
    const submit = (who: Mem, id: string) => who.c.post(`${base}/stock/counts/${id}/submit`);
    const approve = (who: Mem, id: string) => who.c.post(`${base}/stock/counts/${id}/decision`, { approve: true });
    const approveBySql = (who: Mem, id: string) => refusal(() => asApp(kit, A.companyId, who.id, (q) =>
      q(`update stock_counts set status = 'approved', decided_by = $2, decided_at = now() where id = $1`, [id, who.id])));
    const stamps = async (id: string) => (await kit.pg.query(`select created_by, changed_by, submitted_by from stock_counts where id = $1`, [id])).rows[0];
    const onHand = async () => (await A.c.get(`${base}/stock/items/${paper}`)).body.onHand;

    // The reviewer's path: the storekeeper starts an adjustment and leaves it; the lead fills it in
    // (40 reams, KES 18,800 against a limit of KES 10,000), hands it in and approves it.
    const draft = await adjustment(keeper, 'Two reams torn');
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.id as string;
    expect((await fill(lead, id, -40)).body).toMatchObject({ countedBy: 'store', lastChangedBy: 'lead', mine: true });
    const handed = await submit(lead, id);
    expect(handed.body).toMatchObject({ status: 'submitted', overLimit: true, value: 1_880_000, handedInBy: 'lead', mine: true, canDecide: false });
    expect(await stamps(id)).toEqual({ created_by: keeper.id, changed_by: lead.id, submitted_by: lead.id });
    const done = await approve(lead, id);
    expect([done.status, done.body.error?.message]).toEqual([403, `These differences are above the stock adjustment limit, and you filled in or handed in ${draft.body.number}, so someone else must approve it.`]);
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
    expect(await stamps(second)).toEqual({ created_by: keeper.id, changed_by: lead.id, submitted_by: keeper.id });
    expect((await approve(lead, second)).status).toBe(403);
    expect((await approveBySql(lead, second))?.message).toMatch(/someone other than the counter/);
    // Filled in by the storekeeper, handed in by the lead: the same.
    const third = (await adjustment(keeper, 'Mice')).body.id as string;
    await fill(keeper, third, -25);
    expect((await submit(lead, third)).body).toMatchObject({ handedInBy: 'lead', lastChangedBy: null });
    expect(await stamps(third)).toEqual({ created_by: keeper.id, changed_by: keeper.id, submitted_by: lead.id });
    expect((await approve(lead, third)).status).toBe(403);
    expect((await approveBySql(lead, third))?.message).toMatch(/someone other than the counter/);

    // By SQL as the app's role: the stamps can't be written by hand, and a rewrite names its writer.
    const sql = (who: Mem, text: string, params: unknown[]) => refusal(() => asApp(kit, A.companyId, who.id, (q) => q(text, params)));
    expect((await sql(lead, `update stock_counts set changed_by = $2 where id = $1`, [third, keeper.id]))?.code).toBe('42501');
    expect((await sql(lead, `update stock_counts set submitted_by = $2 where id = $1`, [third, keeper.id]))?.code).toBe('42501');
    const fourth = (await adjustment(keeper, 'Leak')).body.id as string;
    await asApp(kit, A.companyId, lead.id, (q) => q(
      `update stock_counts set lines = $2::jsonb where id = $1`, [fourth, JSON.stringify([{ itemId: paper, batch: null, serial: null, expected: null, counted: null, difference: -30, value: 0 }])]));
    await asApp(kit, A.companyId, lead.id, (q) => q(
      `update stock_counts set status = 'submitted', submitted_at = now(), value_minor = 1410000, net_value_minor = -1410000, lines = $2::jsonb where id = $1`,
      [fourth, JSON.stringify([{ itemId: paper, batch: null, serial: null, expected: null, counted: null, difference: -30, value: -1_410_000 }])]));
    expect(await stamps(fourth)).toEqual({ created_by: keeper.id, changed_by: lead.id, submitted_by: lead.id });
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

    // The sender's function works inside the company it is called for, and for a person only if they may issue invoices.
    const second = await row(await invoice());
    const record = (companyId: string, userId: string) => refusal(() => kit.pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_worker`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
      const { rows } = await tx.query<{ ok: boolean }>(`select etims_record_sent($1::uuid, 9, 9, 'OTHER', 'OTHER', 'KRACU0', null, now(), 'https://etims.kra.go.ke/other', '{}'::jsonb, now()) as ok`, [second.id]);
      if (rows[0]!.ok) throw new Error('recorded');
    }));
    expect((await record(A.companyId, viewer.id))?.message).toMatch(/Only someone who issues invoices sends a submission/);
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
});
