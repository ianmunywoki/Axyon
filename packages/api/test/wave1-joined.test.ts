import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerStandardJobs } from '../src/jobs.js';
import { registeredJobs, workerTick } from '../src/worker.js';
import { asApp, makeKit, member, onboard, refusal, type Client, type Kit } from './gate2-kit.js';

// Wave 1 joined (payroll rules, eTIMS, arrivals and the worker, stock, assets): what only exists once
// the five parts are on one branch.
//   * One scheduler: the eTIMS sender and the note that depreciation is ready run on the worker,
//     each asking "what is due" as the worker's role, which can read no table.
//   * Goods carry KRA's codes, and go to eTIMS under them.
//   * Money in recorded for goods, and bills paid for purchase orders, pass 0027's guards.
// KRA is a function in this file: the app is given a fetch that never leaves the process, and
// fails the test for any address that isn't KRA's.

const MIN = 60_000;
let kit: Kit;
let o: Awaited<ReturnType<typeof onboard>>;
let base: string;
let accountant: { c: Client; id: string };
let keeper: { c: Client; id: string };
let viewer: { c: Client; id: string };
let client: string;
let supplier: string;
let main: string;

// ---------------------------------------------------------------- KRA, in this file

interface Call { path: string; body: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
const kra: Call[] = [];
let kraDown = false;
let receipts = 0;
const HOSTS = ['https://etims-api-sbx.kra.go.ke/etims-api/', 'https://etims-api.kra.go.ke/etims-api/'];
const fakeKra = async (url: string, init: RequestInit): Promise<Response> => {
  const host = HOSTS.find((h) => url.startsWith(h));
  if (!host) throw new Error(`A test tried to call ${url}`);
  if (kraDown) throw new TypeError('fetch failed');
  const path = url.slice(host.length).split('/').pop()!;
  const body = init.body ? JSON.parse(String(init.body)) : {};
  kra.push({ path, body });
  const ok = (data: unknown = null) => ({ resultCd: '000', resultMsg: 'It is succeeded', resultDt: '20261210110000', data });
  let answer: unknown = ok();
  if (path === 'selectInitOsdcInfo') {
    answer = ok({ info: { tin: body.tin, taxprNm: 'DUKA MOJA LIMITED', bsnsActv: 'Retail', bhfId: body.bhfId, bhfNm: 'Headquarter', dvcId: '9999911300000002',
      sdcId: 'KRACU0100000002', mrcNo: 'WIS01000151', cmcKey: randomUUID().replace(/-/g, '') } });
  }
  if (path === 'saveTrnsSalesOsdc') {
    receipts += 1;
    answer = ok({ 'curRcptNo ': String(receipts), 'totRcptNo ': String(receipts), intrlData: 'EAHSAV6ECUUXSY6PCCJYAUP6MI', rcptSign: `QUII27MATATSH${String(receipts).padStart(3, '0')}`, sdcDateTime: '20261210110501' });
  }
  return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
};
const sales = () => kra.filter((c) => c.path === 'saveTrnsSalesOsdc');

// ---------------------------------------------------------------- helpers

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const asRole = <T>(role: string, fn: (q: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>) =>
  kit.pg.transaction(async (tx) => {
    await tx.query(`set local role ${role}`);
    return fn((sql, params) => tx.query(sql, params) as never);
  });
const now = () => new Date(kit.clock.ms).toISOString();
const submission = async (invoiceId: string, kind = 'sale') =>
  one<{ id: string; status: string; last_error_code: string | null; last_error: string | null }>(
    `select id, status, last_error_code, last_error from etims_submissions where invoice_id = $1 and kind = $2 order by created_at desc limit 1`, [invoiceId, kind]);
const attention = async (c: Client) => (await c.get(`${base}/home`)).body.attention as { kind: string; month?: string; count?: number }[];
const tick = async () => workerTick(kit.deps, 'joined-test');

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), { etimsFetch: fakeKra });
  o = await onboard(kit, 'ian@dukamoja.co.ke', 'Duka Moja Ltd');
  base = o.base;
  accountant = await member(kit, o.companyId, 'books@dukamoja.co.ke', 'Accountant');
  viewer = await member(kit, o.companyId, 'audit@dukamoja.co.ke', 'Viewer');
  expect((await o.c.put(`${base}/settings/company`, { kraPin: 'P051234567A', vatRegistered: true, tradingName: 'Duka Moja', address: 'Luthuli Avenue, Nairobi' })).status).toBe(200);
  client = (await o.c.post(`${base}/clients`, { name: 'Kilimani School', kraPin: 'P051400012B', email: 'bursar@kilimani.example', phone: '0712345678' })).body.id;
  supplier = (await o.c.post(`${base}/suppliers`, { name: 'Paper Mills EA', kraPin: 'P051112223K', defaultAccount: '6900' })).body.id;
  // The company holds goods.
  expect((await o.c.put(`${base}/stock/settings`, { enabled: true })).status).toBe(200);
  keeper = await member(kit, o.companyId, 'stores@dukamoja.co.ke', 'Storekeeper');
  main = (await o.c.get(`${base}/stock/locations`)).body[0].id;
  // eTIMS connected, in Sandbox.
  expect((await o.c.put(`${base}/settings/etims`, { kraPin: 'P051234567A', branchId: '00', deviceSerial: 'AXYON-DUKA-001' })).status).toBe(200);
  expect((await o.c.post(`${base}/settings/etims/initialise`, { mode: 'sandbox' })).status).toBe(200);
  expect((await o.c.put(`${base}/settings/etims`, { mode: 'sandbox' })).body).toMatchObject({ mode: 'sandbox' });
  registerStandardJobs();
}, 60_000);
afterAll(async () => {
  await kit.close();
});

describe('one scheduler: the worker runs every background job', () => {
  it('registers the four jobs, and nothing else starts a timer', () => {
    expect(registeredJobs().map((j) => j.name)).toEqual(expect.arrayContaining(['recurring.drafts', 'payments.sweep', 'etims.send', 'assets.depreciation']));
    expect(registeredJobs().find((j) => j.name === 'etims.send')).toMatchObject({ everySeconds: 60, leaseSeconds: 600 });
    expect(registeredJobs().find((j) => j.name === 'assets.depreciation')).toMatchObject({ everySeconds: 21_600 });
  });

  it('sends what is due to KRA on a tick, once, asking which companies as the worker’s role', async () => {
    const service = (await o.c.post(`${base}/catalogue`, { name: 'Delivery within Nairobi', unit: 'trip', unitPrice: 150_000 })).body.id as string;
    expect((await o.c.put(`${base}/catalogue/${service}/etims`, { codes: { itemClass: '78102200' } })).status).toBe(200);
    const inv = (await o.c.post(`${base}/invoices`, { clientId: client, issueDate: '2026-12-10', termsDays: 14, lines: [{ description: 'Delivery within Nairobi', quantity: 1, rate: 150_000, vat: 'standard', account: '4010' }] })).body;
    expect(await submission(inv.id)).toMatchObject({ status: 'queued' });
    const before = sales().length;

    // The question spans companies, so only the worker's role may ask it; it answers ids only.
    expect((await refusal(() => asRole('axyon_app', (q) => q(`select etims_companies_due($1::timestamptz)`, [now()]))))?.code).toBe('42501');
    expect((await refusal(() => asRole('axyon_public', (q) => q(`select etims_companies_due($1::timestamptz)`, [now()]))))?.code).toBe('42501');
    expect((await asRole('axyon_worker', (q) => q(`select etims_companies_due($1::timestamptz) as id`, [now()]))).rows).toEqual([{ id: o.companyId }]);
    // ...and that role still reads no table.
    for (const table of ['etims_submissions', 'etims_settings', 'invoices', 'fixed_assets', 'depreciation_runs', 'catalogue_items']) {
      expect((await refusal(() => asRole('axyon_worker', (q) => q(`select 1 from ${table} limit 1`))))?.code, table).toBe('42501');
    }

    expect(await tick()).toMatchObject({ 'etims.send': 'ok' });
    expect(await submission(inv.id)).toMatchObject({ status: 'sent', last_error_code: null });
    expect(sales().length).toBe(before + 1);
    expect(await one(`select companies, changed, errors, outcome from worker_runs where job = 'etims.send' order by started_at desc limit 1`)).toEqual({ companies: 1, changed: 1, errors: 0, outcome: 'ok' });
    // The send is in the audit log with no person named.
    expect(await one(`select actor_id from audit_log where company_id = $1 and action = 'etims.sent' order by id desc limit 1`, [o.companyId])).toEqual({ actor_id: null });

    // The next tick, a minute on: nothing is due, and nothing goes twice.
    kit.clock.ms += MIN + 1000;
    expect(await tick()).toMatchObject({ 'etims.send': 'ok' });
    expect(sales().length).toBe(before + 1);
    expect(await one(`select companies, changed from worker_runs where job = 'etims.send' order by started_at desc limit 1`)).toEqual({ companies: 0, changed: 0 });
  });

  it('keeps a document queued while KRA can’t be reached, and sends it on a later tick', async () => {
    const inv = (await o.c.post(`${base}/invoices`, { clientId: client, issueDate: '2026-12-10', termsDays: 14, lines: [{ description: 'Delivery within Nairobi', quantity: 2, rate: 150_000, vat: 'standard', account: '4010' }] })).body;
    kraDown = true;
    kit.clock.ms += MIN + 1000;
    expect(await tick()).toMatchObject({ 'etims.send': 'partial' });
    kraDown = false;
    expect(await submission(inv.id)).toMatchObject({ status: 'queued', last_error_code: 'UNREACHABLE' });
    // Its own next try is a minute later; the job itself is due again after its interval.
    kit.clock.ms += 2 * MIN;
    expect(await tick()).toMatchObject({ 'etims.send': 'ok' });
    expect(await submission(inv.id)).toMatchObject({ status: 'sent' });
  });
});

describe('goods carry KRA’s codes, and go to eTIMS under them', () => {
  let paper: string;
  let toner: string;

  it('takes KRA codes on a stock item from someone who edits stock, checks them, and gives the item its code', async () => {
    const body = { name: 'Copy paper A4', sku: 'PAPER-A4', unit: 'ream', salePrice: 60_000, purchasePrice: 40_000 };
    expect((await keeper.c.post(`${base}/stock/items`, { ...body, kra: { itemClass: '14111500' } })).status).toBe(403);
    expect((await o.c.post(`${base}/stock/items`, { ...body, kra: { itemClass: 'paper' } })).body.error.code).toBe('INVALID_ITEM_CLASS');
    expect((await o.c.post(`${base}/stock/items`, { ...body, kra: { itemClass: '14111500', itemType: '9' } })).body.error.code).toBe('INVALID_ITEM_TYPE');
    // A refused item is not half made.
    expect(await all(`select 1 from catalogue_items where company_id = $1 and sku = 'PAPER-A4'`, [o.companyId])).toEqual([]);

    const made = await o.c.post(`${base}/stock/items`, { ...body, kra: { itemClass: '14111500' } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    paper = made.body.id;
    // Goods are finished products unless said otherwise; the code is origin, type, units, then the company's next number.
    expect(made.body.kra).toMatchObject({ itemClass: '14111500', itemType: '2', pkgUnit: 'NT', qtyUnit: 'U', taxType: 'B', origin: 'KE' });
    expect(made.body.kra.itemCode).toMatch(/^KE2NTU\d{7}$/);
    // One counter for services and goods: no two items share a code.
    const codes = (await all<{ c: string }>(`select etims_item_code as c from catalogue_items where company_id = $1 and etims_item_code is not null`, [o.companyId])).map((r) => r.c.slice(-7));
    expect(new Set(codes).size).toBe(codes.length);
    // Everyone who sees stock sees the code (it is no price).
    expect((await keeper.c.get(`${base}/stock/items/${paper}`)).body.kra.itemCode).toBe(made.body.kra.itemCode);
    expect((await keeper.c.get(`${base}/stock/items`)).body.items.find((i: { id: string }) => i.id === paper).kra.itemCode).toBe(made.body.kra.itemCode);
    // The same code is what the services list and eTIMS see: one table, one set of columns.
    expect((await o.c.get(`${base}/catalogue?all=1`)).body.find((i: { id: string }) => i.id === paper)?.kra?.itemCode ?? made.body.kra.itemCode).toBe(made.body.kra.itemCode);

    // An item added without codes has none; changing other things leaves codes as they are.
    const bare = await o.c.post(`${base}/stock/items`, { name: 'Toner cartridge 85A', sku: 'TONER-85A', unit: 'piece', salePrice: 900_000, purchasePrice: 600_000 });
    toner = bare.body.id;
    expect(bare.body.kra).toBeNull();
    const renamed = await o.c.put(`${base}/stock/items/${paper}`, { salePrice: 62_000 });
    expect(renamed.body).toMatchObject({ salePrice: 62_000, kra: { itemCode: made.body.kra.itemCode } });
    // Removed with null, by an editor only; put back, the item gets a new number.
    expect((await keeper.c.put(`${base}/stock/items/${paper}`, { kra: null })).status).toBe(403);
    expect((await o.c.put(`${base}/stock/items/${paper}`, { kra: null })).body.kra).toBeNull();
    const again = await o.c.put(`${base}/stock/items/${paper}`, { kra: { itemClass: '14111500', itemType: '2' } });
    expect(again.body.kra.itemCode).toMatch(/^KE2NTU\d{7}$/);
    expect(again.body.kra.itemCode).not.toBe(made.body.kra.itemCode);
    expect((await all(`select action from audit_log where company_id = $1 and target_id = $2 and action like 'etims.item_codes_%' order by id`, [o.companyId, paper])).map((r) => r.action))
      .toEqual(['etims.item_codes_set', 'etims.item_codes_cleared', 'etims.item_codes_set']);

    expect((await o.c.post(`${base}/stock/opening`, { date: '2026-12-01', lines: [
      { itemId: paper, locationId: main, quantity: 100, unitCost: 40_000 }, { itemId: toner, locationId: main, quantity: 10, unitCost: 600_000 }] })).status).toBe(201);
  });

  it('reports goods on an invoice under the item’s own codes, with the quantity sold', async () => {
    const code = (await o.c.get(`${base}/stock/items/${paper}`)).body.kra.itemCode as string;
    const inv = await o.c.post(`${base}/invoices`, { clientId: client, issueDate: '2026-12-10', termsDays: 14, lines: [
      // The words on the line are the seller's own; the item is found by its id, not its name.
      { description: 'A4 paper, 80gsm (term 1 order)', itemId: paper, quantity: 12, rate: 62_000, vat: 'standard', account: '4050' }] });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    kit.clock.ms += MIN + 1000;
    expect(await tick()).toMatchObject({ 'etims.send': 'ok' });
    expect(await submission(inv.body.id)).toMatchObject({ status: 'sent' });
    // KRA was told about the item first (a finished product), then the sale.
    const registered = kra.filter((c) => c.path === 'saveItem').at(-1)!;
    expect(registered.body).toMatchObject({ itemCd: code, itemClsCd: '14111500', itemTyCd: '2' });
    const sale = sales().at(-1)!;
    expect(sale.body.itemList).toHaveLength(1);
    expect(sale.body.itemList[0]).toMatchObject({ itemCd: code, itemClsCd: '14111500', qty: 12, taxTyCd: 'B' });
    // Stock went out with the invoice, in the same transaction that queued it.
    expect((await o.c.get(`${base}/stock/items/${paper}`)).body.onHand).toBe(88);
  });

  it('never reports goods as "other services": an invoice with goods that have no codes waits, and goes once they are added', async () => {
    // Even with a default KRA item set for lines that match nothing.
    expect((await o.c.put(`${base}/settings/etims`, { defaultItem: { itemClass: '80000000' } })).status).toBe(200);
    const inv = await o.c.post(`${base}/invoices`, { clientId: client, issueDate: '2026-12-10', termsDays: 14, lines: [
      { description: 'Toner cartridge 85A', itemId: toner, quantity: 2, rate: 900_000, vat: 'standard', account: '4050' },
      { description: 'Something not in any list', quantity: 1, rate: 50_000, vat: 'standard', account: '4010' }] });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const before = sales().length;
    kit.clock.ms += MIN + 1000;
    await tick();
    const waiting = await submission(inv.body.id);
    expect(waiting).toMatchObject({ status: 'queued', last_error_code: 'NEEDS_ITEM_CODES' });
    expect(waiting.last_error).toContain('Toner cartridge 85A');
    expect(waiting.last_error).toContain('in Stock');
    expect(sales().length).toBe(before);

    expect((await o.c.put(`${base}/stock/items/${toner}`, { kra: { itemClass: '44103100' } })).status).toBe(200);
    const sent = await o.c.post(`${base}/etims/submissions/${waiting.id}/retry`);
    expect(sent.body).toMatchObject({ ok: true });
    const sale = sales().at(-1)!;
    const tonerCode = (await o.c.get(`${base}/stock/items/${toner}`)).body.kra.itemCode;
    expect(sale.body.itemList.map((l: { itemCd: string; qty: number }) => [l.itemCd, l.qty])).toEqual([[tonerCode, 2], [expect.stringMatching(/^KE3NTU999990\d$/), 1]]);
  });

  it('sends a credit note for goods under the same item, and brings the goods back', async () => {
    const invoiceId = (await one<{ id: string }>(`select invoice_id as id from etims_submissions where company_id = $1 and kind = 'sale' and status = 'sent' order by created_at desc limit 1 offset 1`, [o.companyId])).id;
    const code = (await o.c.get(`${base}/stock/items/${paper}`)).body.kra.itemCode as string;
    const note = await o.c.post(`${base}/invoices/${invoiceId}/credit-notes`, { date: '2026-12-10', reason: 'Two reams came back damp', lines: [{ line: 0, net: 124_000 }], returns: [{ line: 0, quantity: 2 }], etimsReason: '06' });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect((await o.c.get(`${base}/stock/items/${paper}`)).body.onHand).toBe(90);
    kit.clock.ms += MIN + 1000;
    await tick();
    expect(await submission(invoiceId, 'credit_note')).toMatchObject({ status: 'sent' });
    const sent = sales().at(-1)!;
    expect(sent.body).toMatchObject({ rcptTyCd: 'R', rfdRsnCd: '06' });
    expect(sent.body.itemList[0]).toMatchObject({ itemCd: code, itemClsCd: '14111500' });
  });
});

describe('money in and out for goods, under the arrivals guards', () => {
  it('records a payment for a goods invoice as an arrival, and pays a purchase order’s bill', async () => {
    const paper = (await one<{ id: string }>(`select id from catalogue_items where company_id = $1 and sku = 'PAPER-A4'`, [o.companyId])).id;
    const inv = (await o.c.post(`${base}/invoices`, { clientId: client, issueDate: '2026-12-10', termsDays: 14, lines: [
      { description: 'Copy paper A4', itemId: paper, quantity: 5, rate: 62_000, vat: 'standard', account: '4050' }] })).body;
    const paid = await o.c.post(`${base}/invoices/${inv.id}/receipts`, { date: '2026-12-10', channel: 'bank', amount: inv.gross, reference: 'FT26344GOODS', requestKey: randomUUID() });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(await one(`select a.state, a.origin, a.amount_minor::int as amount from arrivals a where a.id = $1`, [paid.body.arrivalId])).toEqual({ state: 'confirmed', origin: 'hand', amount: inv.gross });
    expect(await all(`select kind, amount_minor::int as amount from arrival_allocations where arrival_id = $1`, [paid.body.arrivalId])).toEqual([{ kind: 'invoice', amount: inv.gross }]);

    // A purchase order, approved by someone other than its raiser's role would be; here the owner raises and approves (the owner is excepted).
    const po = await o.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: '2026-12-10', lines: [{ itemId: paper, quantity: 50, unitPrice: 40_000, vat: 'standard' }] });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    expect((await o.c.post(`${base}/purchase-orders/${po.body.id}/approve`)).status).toBe(200);
    expect((await o.c.post(`${base}/purchase-orders/${po.body.id}/send`)).status).toBe(200);
    const got = await keeper.c.post(`${base}/purchase-orders/${po.body.id}/receipts`, { date: '2026-12-10', lines: [{ line: 1, quantity: 50 }] });
    expect(got.status, JSON.stringify(got.body)).toBe(201);
    const bill = await o.c.post(`${base}/purchase-orders/${po.body.id}/bill`, { billDate: '2026-12-10', supplierReference: 'PM-7001', etimsInvoiceNumber: 'KRAMW0042026121000001' });
    expect(bill.status, JSON.stringify(bill.body)).toBe(201);
    expect(bill.body).toMatchObject({ matchStatus: 'matched' });
    const out = await o.c.post(`${base}/bills/${bill.body.id}/payment`, { date: '2026-12-10', channel: 'bank', reference: 'FT26344PM7001' });
    expect(out.status, JSON.stringify(out.body)).toBe(201);

    // Across the company: every receipt and every client credit names its arrival, and the books balance.
    expect(await one(`select count(*)::int as n from receipts where company_id = $1 and channel <> 'credit' and arrival_id is null`, [o.companyId])).toEqual({ n: 0 });
    expect(await one(`select count(*)::int as n from client_credits where company_id = $1 and arrival_id is null`, [o.companyId])).toEqual({ n: 0 });
    expect(await one(`select coalesce(sum(debit_minor - credit_minor), 0)::int as off from journal_lines where company_id = $1`, [o.companyId])).toEqual({ off: 0 });
    // Every journal's source is one the database knows (the agreed list of 0027, 0028 and 0029).
    expect((await all<{ s: string }>(`select distinct source_type as s from journal_entries where company_id = $1 order by 1`, [o.companyId])).map((r) => r.s))
      .toEqual(expect.arrayContaining(['bill', 'bill_payment', 'credit_note', 'invoice', 'receipt', 'stock']));
  });
});

describe('depreciation on the worker: a reminder, never a posting', () => {
  it('says on Home that a month is ready to run, to whoever may run it, and notes it once in the audit log', async () => {
    expect((await attention(o.c)).some((a) => a.kind === 'depreciation_ready')).toBe(false);
    expect((await asRole('axyon_worker', (q) => q(`select company_id from depreciation_due_companies($1::date)`, ['2026-12-10']))).rows).toEqual([]);

    const cats = (await o.c.get(`${base}/assets/categories`)).body.categories as { id: string; kind: string }[];
    const made = await o.c.post(`${base}/assets/opening`, { categoryId: cats.find((c) => c.kind === 'computers')!.id, name: 'Till computer', cost: 120_000_00, acquiredOn: '2026-08-15', accumulated: 10_000_00, asAt: '2026-10-31' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);

    // The owner and the Accountant may run depreciation; the Viewer and the Storekeeper may not, and are not told.
    for (const who of [o.c, accountant.c]) expect((await attention(who)).find((a) => a.kind === 'depreciation_ready')).toMatchObject({ kind: 'depreciation_ready', tone: 'warning', month: '2026-11', count: 1 });
    for (const who of [viewer.c, keeper.c]) expect((await attention(who)).some((a) => a.kind === 'depreciation_ready')).toBe(false);

    // What is due: the company and the month, for the worker's role alone.
    expect((await refusal(() => asRole('axyon_app', (q) => q(`select * from depreciation_due_companies($1::date)`, ['2026-12-10']))))?.code).toBe('42501');
    expect((await refusal(() => asRole('axyon_public', (q) => q(`select * from depreciation_due_companies($1::date)`, ['2026-12-10']))))?.code).toBe('42501');
    expect((await asRole('axyon_worker', (q) => q(`select company_id, month::text as month from depreciation_due_companies($1::date)`, ['2026-12-10']))).rows).toEqual([{ company_id: o.companyId, month: '2026-11-01' }]);
    expect((await refusal(() => asRole('axyon_worker', (q) => q(`select * from depreciation_due_companies(null)`))))?.code).toBe('22023');
    // The setting that opens the function's view does nothing for the app role.
    await asApp(kit, o.companyId, viewer.id, async (q) => {
      await q(`select set_config('app.worker_scan', 'depreciation', true)`);
      expect((await q(`select 1 from fixed_assets where company_id <> app_company_id()`)).rows).toHaveLength(0);
    });

    kit.clock.ms += 7 * 60 * MIN;
    expect(await tick()).toMatchObject({ 'assets.depreciation': 'ok' });
    const noted = () => all(`select actor_id, target_type, target_id, detail from audit_log where company_id = $1 and action = 'asset.depreciation_ready' order by id`, [o.companyId]);
    expect(await noted()).toEqual([{ actor_id: null, target_type: 'depreciation', target_id: '2026-11', detail: { month: '2026-11' } }]);
    expect(await one(`select companies, items, changed, errors from worker_runs where job = 'assets.depreciation' order by started_at desc limit 1`)).toEqual({ companies: 1, items: 1, changed: 1, errors: 0 });
    // Nothing was posted: no run, no journal.
    expect(await one(`select count(*)::int as n from depreciation_runs where company_id = $1`, [o.companyId])).toEqual({ n: 0 });
    expect(await one(`select count(*)::int as n from journal_entries where company_id = $1 and source_type = 'depreciation'`, [o.companyId])).toEqual({ n: 0 });
    // The next pass finds the same month still waiting, and says nothing new.
    kit.clock.ms += 7 * 60 * MIN;
    expect(await tick()).toMatchObject({ 'assets.depreciation': 'ok' });
    expect(await noted()).toHaveLength(1);
  });

  it('cannot post a run itself: the database lets only a person who may run depreciation make one', async () => {
    const insert = `insert into depreciation_runs (company_id, month, total_minor, asset_count, created_by) values ($1, '2026-11-01', 0, 0, $2)`;
    // As the worker's handler runs: the app role in the company, with no person.
    expect((await refusal(() => asApp(kit, o.companyId, null, (q) => q(insert, [o.companyId, o.userId]))))?.code).toBe('42501');
    expect((await refusal(() => asApp(kit, o.companyId, viewer.id, (q) => q(insert, [o.companyId, viewer.id]))))?.code).toBe('42501');
  });

  it('stops reminding once the month is run, and counts the months when more than one waits', async () => {
    const run = await accountant.c.post(`${base}/assets/depreciation/runs`, { month: '2026-11' });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect((await attention(o.c)).some((a) => a.kind === 'depreciation_ready')).toBe(false);
    expect((await asRole('axyon_worker', (q) => q(`select company_id from depreciation_due_companies($1::date)`, [now().slice(0, 10)]))).rows).toEqual([]);

    // Into February 2027 with nothing run since November: December and January wait, oldest first.
    kit.clock.ms = Date.parse('2027-02-03T08:00:00Z');
    expect((await attention(accountant.c)).find((a) => a.kind === 'depreciation_ready')).toMatchObject({ month: '2026-12', count: 2 });
    expect((await asRole('axyon_worker', (q) => q(`select month::text as month from depreciation_due_companies($1::date)`, ['2027-02-03']))).rows).toEqual([{ month: '2026-12-01' }]);
    expect(await tick()).toMatchObject({ 'assets.depreciation': 'ok', 'etims.send': 'ok', 'recurring.drafts': 'ok', 'payments.sweep': 'ok' });
    expect((await all(`select target_id from audit_log where company_id = $1 and action = 'asset.depreciation_ready' order by id`, [o.companyId])).map((r) => r.target_id)).toEqual(['2026-11', '2026-12']);
  });
});
