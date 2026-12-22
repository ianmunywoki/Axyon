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
let supplier: string;
let main: string;
let paper: string;
let service: string;

/** A role of the company's own, with exactly these grants. */
async function customRole(companyId: string, name: string, grants: string[]) {
  const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [companyId, name]);
  for (const g of grants) {
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [companyId, rows[0]!.id, g.split(':')[0], g.split(':')[1]]);
  }
}

beforeAll(async () => {
  kit = await makeKit(nowMs);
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
});
