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
let supplier: string;
let main: string;
let paper: string;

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
  buyer = await member(kit, A.companyId, 'buyer@duka.example', 'Purchases');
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
});
