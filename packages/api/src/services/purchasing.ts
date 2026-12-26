import { ACCOUNTS, applyRate, fromMilli, rulesFor, startingVat, stockEntry, toMilli, vatRate, type Ledger, type StockLeg, type VatCode } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { createBill, otherOrderApprovers, ownerAlone, type BillFromOrder, type BillInput } from './bills.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { lineTotals, ruleDate, VAT_CODES } from './documents.js';
import { assertCan, type Actor } from './permissions.js';
import { assertQty, changerNames, itemById, lineValue, mainLocation, nextStockNumber, openLocation, seesStockMoney, stockConfig, StockRun } from './stock.js';
import { assertAmount, assertDate, isUuid, kenyaDate, optionalText } from './validate.js';

// Purchase orders (migration 0028): raised as a draft, approved by someone other than the raiser and
// other than anyone who has changed the draft (the owner excepted), sent to the supplier, received in
// part or in full against goods received notes, then billed. A bill made from an order is matched three ways (ordered, received, billed): a price
// or a quantity that differs is flagged, and the bill waits for approval before it can be paid.
//
// Stocked goods post when they arrive (Dr inventory, Cr goods received not invoiced, at the order's
// price); their bill clears that account, and any difference between the bill and the order's price
// goes to the item's cost of sales. Other lines post when billed, like any bill.

const GRNI = ACCOUNTS.goodsReceivedNotInvoiced;
const OPEN = ['approved', 'sent', 'part_received'];

interface OrderLine {
  line: number; itemId: string | null; stocked: boolean; description: string;
  /** Units, at most three decimal places; cents per unit before VAT. */
  quantity: number; unitPrice: number; vat: VatCode; account: string; net: number;
}
interface OrderRow {
  id: string; number: string; supplier_id: string; supplier_name: string; supplier_code: string; location_id: string; location_name: string; status: string;
  order_date: string; expected_on: string | null; lines: OrderLine[]; net_minor: string; vat_minor: string; gross_minor: string; notes: string | null;
  created_by: string; created_by_name: string | null; created_at: string; approved_by: string | null; approved_by_name: string | null; approved_at: string | null;
  /** Everyone who has changed what the draft says, kept by the database (guard_purchase_order); and the names of those other than the raiser. */
  changers: string[]; changed_by_names: string[];
  sent_at: string | null; cancel_reason: string | null;
}
const ORDER_SELECT = `select o.id, o.number, o.supplier_id, s.name as supplier_name, s.code as supplier_code, o.location_id, l.name as location_name, o.status,
    o.order_date::text as order_date, o.expected_on::text as expected_on, o.lines, o.net_minor::text as net_minor, o.vat_minor::text as vat_minor,
    o.gross_minor::text as gross_minor, o.notes, o.created_by, u.display_name as created_by_name, o.created_at::text as created_at,
    o.approved_by, a.display_name as approved_by_name, o.approved_at::text as approved_at, o.changers::text[] as changers,
    ${changerNames('o')} as changed_by_names, o.sent_at::text as sent_at, o.cancel_reason
  from purchase_orders o join suppliers s on s.id = o.supplier_id join stock_locations l on l.id = o.location_id
  left join users u on u.id = o.created_by left join users a on a.id = o.approved_by`;

/** Raised it, or changed the draft at any point: this person's approval would be of their own figures. */
const ownOrder = (r: OrderRow, actor: Actor) => r.created_by === actor.userId || r.changers.includes(actor.userId);

async function orderRow(sql: Sql, id: string, forUpdate = false): Promise<OrderRow> {
  if (!isUuid(id)) throw notFound('Purchase order');
  const { rows } = await sql.query<OrderRow>(`${ORDER_SELECT} where o.id = $1::uuid${forUpdate ? ' for update of o' : ''}`, [id]);
  if (!rows[0]) throw notFound('Purchase order');
  return rows[0];
}

/** Thousandths received and billed so far, by order line. */
async function progress(sql: Sql, orderId: string) {
  const { rows: got } = await sql.query<{ line: number; qty: string }>(
    `select (l->>'line')::int as line, sum((l->>'quantity')::numeric)::text as qty
       from goods_receipts g cross join lateral jsonb_array_elements(g.lines) l where g.order_id = $1::uuid group by 1`, [orderId]);
  const { rows: billed } = await sql.query<{ line: number; qty: string }>(
    `select (l->>'orderLine')::int as line, sum((l->>'quantity')::numeric)::text as qty
       from bills b cross join lateral jsonb_array_elements(b.match_lines) l where b.purchase_order_id = $1::uuid group by 1`, [orderId]);
  const m = (rows: { line: number; qty: string }[]) => new Map(rows.map((r) => [r.line, Math.round(Number(r.qty) * 1000)]));
  return { received: m(got), billed: m(billed) };
}

const summary = (r: OrderRow) => ({
  id: r.id, number: r.number, supplierId: r.supplier_id, supplier: r.supplier_name, supplierCode: r.supplier_code, locationId: r.location_id, deliverTo: r.location_name,
  status: r.status, orderDate: r.order_date, expectedOn: r.expected_on, net: Number(r.net_minor), vat: Number(r.vat_minor), gross: Number(r.gross_minor),
  raisedBy: r.created_by_name ?? 'Someone who has left', lineCount: r.lines.length,
});

export async function listOrders(sql: Sql, actor: Actor) {
  assertCan(actor, 'purchasing', 'view');
  const { rows } = await sql.query<OrderRow>(`${ORDER_SELECT} order by o.order_date desc, o.number desc limit 500`);
  return { orders: rows.map(summary), canRaise: actor.can('purchasing', 'create'), canApprove: actor.can('purchasing', 'approve') };
}

export async function getOrder(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'purchasing', 'view');
  const r = await orderRow(sql, id);
  const p = await progress(sql, r.id);
  const { rows: receipts } = await sql.query<{ id: string; number: string; received_on: string; location: string; value_minor: string; by: string | null; lines: { line: number; quantity: number }[] }>(
    `select g.id, g.number, g.received_on::text as received_on, l.name as location, g.value_minor::text as value_minor, u.display_name as by, g.lines
       from goods_receipts g join stock_locations l on l.id = g.location_id left join users u on u.id = g.created_by where g.order_id = $1::uuid order by g.created_at`, [r.id]);
  const { rows: bills } = await sql.query<{ id: string; number: string; bill_date: string; gross_minor: string; status: string; match_status: string }>(
    `select id, number, bill_date::text as bill_date, gross_minor::text as gross_minor, status, match_status from bills where purchase_order_id = $1::uuid order by created_at`, [r.id]);
  const mine = r.created_by === actor.userId;
  const nothingIn = receipts.length === 0;
  return {
    ...summary(r),
    notes: r.notes, approvedBy: r.approved_by ? (r.approved_by_name ?? 'Someone who has left') : null, approvedAt: r.approved_at, sentAt: r.sent_at, cancelReason: r.cancel_reason,
    raisedByYou: mine,
    /** Everyone other than the raiser who has changed the draft, in the order they first did; none of them can approve it either. */
    changedBy: r.changed_by_names,
    changedByYou: r.changers.includes(actor.userId),
    lines: r.lines.map((l) => ({
      ...l, received: fromMilli(p.received.get(l.line) ?? 0), billed: fromMilli(p.billed.get(l.line) ?? 0),
    })),
    receipts: receipts.map((g) => ({
      id: g.id, number: g.number, date: g.received_on, location: g.location, value: Number(g.value_minor), by: g.by ?? 'Someone who has left',
      lines: g.lines.map((l) => ({ line: l.line, quantity: l.quantity })),
    })),
    bills: actor.can('bills', 'view')
      ? bills.map((b) => ({ id: b.id, number: b.number, date: b.bill_date, gross: Number(b.gross_minor), status: b.status, matchStatus: b.match_status }))
      : [],
    can: {
      edit: r.status === 'draft' && actor.can('purchasing', 'create'),
      // Whoever raised an order, or changed it at any point, doesn't approve it, the owner excepted.
      approve: r.status === 'draft' && actor.can('purchasing', 'approve') && (!ownOrder(r, actor) || actor.isOwner),
      send: r.status === 'approved' && actor.can('purchasing', 'create'),
      cancel: ['draft', 'approved', 'sent'].includes(r.status) && nothingIn && actor.can('purchasing', 'create'),
      receive: OPEN.includes(r.status) && actor.can('inventory', 'create'),
      bill: [...OPEN, 'received'].includes(r.status) && actor.can('bills', 'create'),
    },
  };
}

/**
 * What the order form offers: suppliers, the items that can be ordered with their usual buying price,
 * where to deliver, and the accounts a line without an item can be booked to. For people who raise
 * orders, whatever else their role sees.
 */
export async function orderOptions(sql: Sql, actor: Actor) {
  assertCan(actor, 'purchasing', 'create');
  const { rows: suppliers } = await sql.query<{ id: string; name: string; code: string; default_account: string | null }>(
    `select id, name, code, default_account from suppliers where archived_at is null order by lower(name)`);
  const { rows: items } = await sql.query<{ id: string; name: string; sku: string | null; unit: string | null; kind: string; price: string | null; vat: string; track_serials: boolean }>(
    `select id, name, sku, unit, kind, purchase_price_minor::text as price, vat, track_serials from catalogue_items where active and kind <> 'service' order by lower(name)`);
  const { rows: locations } = await sql.query<{ id: string; name: string; is_default: boolean }>(`select id, name, is_default from stock_locations where active order by is_default desc, lower(name)`);
  const { rows: accounts } = await sql.query<{ code: string; name: string }>(
    `select code, name from accounts where is_active and not is_contra and (type = 'expense' or (type = 'asset' and code ~ '^1[56]')) order by code`);
  return {
    suppliers: suppliers.map((s) => ({ id: s.id, name: s.name, code: s.code, defaultAccount: s.default_account })),
    items: items.map((i) => ({ id: i.id, name: i.name, sku: i.sku, unit: i.unit, kind: i.kind, purchasePrice: i.price === null ? null : Number(i.price), vat: i.vat, wholeUnits: i.track_serials })),
    locations: locations.map((l) => ({ id: l.id, name: l.name, main: l.is_default })),
    accounts,
  };
}

/** Accounts a line with no stocked item can be booked to, as on any bill: a cost, or equipment bought. */
function costAccount(ledger: Ledger, code: unknown, label: string): string {
  const c = String(code ?? '');
  let acc;
  try {
    acc = ledger.account(c);
  } catch {
    throw badRequest('INVALID_ACCOUNT', `${label}: choose what it is for`);
  }
  const equipment = acc.type === 'asset' && /^1[5-6]/.test(c) && !acc.contra;
  if (!(acc.type === 'expense' && !acc.contra) && !equipment) throw badRequest('INVALID_ACCOUNT', `${label}: ${c} is not a cost or equipment account`);
  return c;
}

export interface OrderInput {
  supplierId?: unknown; locationId?: unknown; orderDate?: unknown; expectedOn?: unknown; notes?: unknown;
  lines?: unknown;
}

async function cleanOrder(sql: Sql, deps: Deps, actor: Actor, input: OrderInput) {
  if (!isUuid(input?.supplierId)) throw badRequest('SUPPLIER_REQUIRED', 'Choose the supplier');
  const { rows: sup } = await sql.query<{ id: string; name: string; archived: boolean; default_account: string | null }>(
    `select id, name, archived_at is not null as archived, default_account from suppliers where id = $1::uuid`, [input.supplierId]);
  if (!sup[0]) throw badRequest('SUPPLIER_REQUIRED', 'Choose the supplier');
  if (sup[0].archived) throw badRequest('SUPPLIER_ARCHIVED', `${sup[0].name} is archived`);
  const orderDate = assertDate(input.orderDate ?? kenyaDate(deps.now()), 'Order date');
  const expectedOn = input.expectedOn === undefined || input.expectedOn === null || input.expectedOn === '' ? null : assertDate(input.expectedOn, 'Expected date');
  if (expectedOn && expectedOn < orderDate) throw badRequest('INVALID_DATE', 'Goods can’t be expected before the order date');
  const location = input.locationId === undefined || input.locationId === null ? await mainLocation(sql) : await openLocation(sql, input.locationId, 'Deliver to');
  const notes = optionalText(input.notes, 1000, 'Note');
  if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > 100) throw badRequest('INVALID_LINES', 'Add between 1 and 100 lines');
  const ledger = await ledgerFor(sql, actor.companyId);
  const lines: OrderLine[] = [];
  for (const [i, raw] of (input.lines as Record<string, unknown>[]).entries()) {
    const label = `Line ${i + 1}`;
    if (!raw || typeof raw !== 'object') throw badRequest('INVALID_LINES', `${label} is not valid`);
    const item = raw.itemId === undefined || raw.itemId === null || raw.itemId === '' ? null : await itemById(sql, raw.itemId);
    if (raw.itemId && !item) throw badRequest('INVALID_LINES', `${label}: that item is not in your list`);
    if (item && !item.active) throw badRequest('INVALID_LINES', `${label}: ${item.name} is no longer used`);
    const description = String(raw.description ?? item?.name ?? '').trim();
    if (!description || description.length > 300) throw badRequest('INVALID_LINES', `${label} needs a description`);
    const qty = assertQty(raw.quantity, `${label} quantity`);
    if (item?.trackSerials && qty % 1000 !== 0) throw badRequest('INVALID_QUANTITY', `${label}: ${item.name} is tracked by serial number, so order whole units`);
    const unitPrice = assertAmount(raw.unitPrice ?? item?.purchasePrice, `${label} price`, true);
    const vat = (raw.vat ?? (actor.vatRegistered ? item?.vat : null) ?? startingVat(actor.vatRegistered)) as VatCode;
    if (!VAT_CODES.includes(vat)) throw badRequest('INVALID_VAT', `${label}: VAT must be one of ${VAT_CODES.join(', ')}`);
    const stocked = item?.kind === 'stocked';
    const account = stocked ? GRNI : costAccount(ledger, raw.account ?? (item?.kind === 'non_stocked' ? item.costAccount : null) ?? sup[0].default_account, label);
    lines.push({ line: i + 1, itemId: item?.id ?? null, stocked, description, quantity: fromMilli(qty), unitPrice, vat, account, net: assertAmount(lineValue(qty, unitPrice), `${label} amount`, true) });
  }
  const totals = lineTotals(lines, ruleDate(orderDate));
  return { supplier: sup[0], orderDate, expectedOn, location, notes, lines, totals };
}

export async function createOrder(sql: Sql, deps: Deps, actor: Actor, input: OrderInput) {
  assertCan(actor, 'purchasing', 'create');
  await lockCompany(sql, actor.companyId);
  const o = await cleanOrder(sql, deps, actor, input ?? {});
  const id = deps.newId();
  const number = await nextStockNumber(sql, 'purchase_orders', 'PO', o.orderDate);
  await sql.query(
    `insert into purchase_orders (id, company_id, number, supplier_id, location_id, order_date, expected_on, lines, net_minor, vat_minor, gross_minor, notes, created_by)
     values ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6::date, $7::date, $8::jsonb, $9::bigint, $10::bigint, $11::bigint, $12, $13::uuid)`,
    [id, actor.companyId, number, o.supplier.id, o.location.id, o.orderDate, o.expectedOn, JSON.stringify(o.lines), o.totals.net, o.totals.vat, o.totals.gross, o.notes, actor.userId],
  );
  await audit(sql, actor, 'purchase_order.raised', 'purchase_order', id, { number, supplier: o.supplier.name, gross: o.totals.gross });
  return getOrder(sql, actor, id);
}

export async function updateOrder(sql: Sql, deps: Deps, actor: Actor, id: string, input: OrderInput) {
  assertCan(actor, 'purchasing', 'create');
  const r = await orderRow(sql, id, true);
  if (r.status !== 'draft') throw conflict('ORDER_NOT_DRAFT', `${r.number} is no longer a draft, so it can’t change. Cancel it and raise a new one.`);
  const o = await cleanOrder(sql, deps, actor, { supplierId: r.supplier_id, locationId: r.location_id, orderDate: r.order_date, expectedOn: r.expected_on, notes: r.notes, lines: r.lines, ...(input ?? {}) });
  await sql.query(
    `update purchase_orders set supplier_id = $2::uuid, location_id = $3::uuid, order_date = $4::date, expected_on = $5::date, lines = $6::jsonb,
            net_minor = $7::bigint, vat_minor = $8::bigint, gross_minor = $9::bigint, notes = $10, updated_at = now() where id = $1::uuid`,
    [id, o.supplier.id, o.location.id, o.orderDate, o.expectedOn, JSON.stringify(o.lines), o.totals.net, o.totals.vat, o.totals.gross, o.notes],
  );
  await audit(sql, actor, 'purchase_order.changed', 'purchase_order', id, { number: r.number, gross: o.totals.gross });
  return getOrder(sql, actor, id);
}

/** Approve a draft order. Never the person who raised it, nor anyone who has changed it, the owner excepted. */
export async function approveOrder(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'purchasing', 'approve');
  const r = await orderRow(sql, id, true);
  if (r.status !== 'draft') throw conflict('ORDER_NOT_DRAFT', `${r.number} has already been ${r.status === 'cancelled' ? 'cancelled' : 'approved'}`);
  if (ownOrder(r, actor) && !actor.isOwner) {
    throw forbidden(r.created_by === actor.userId ? 'You raised this order, so someone else must approve it.' : 'You changed this order, so someone else must approve it.');
  }
  await sql.query(`update purchase_orders set status = 'approved', approved_by = $2::uuid, approved_at = now(), updated_at = now() where id = $1::uuid`, [id, actor.userId]);
  await audit(sql, actor, 'purchase_order.approved', 'purchase_order', id, { number: r.number, supplier: r.supplier_name, gross: Number(r.gross_minor), raisedBy: r.created_by, changedBy: r.changers });
  return getOrder(sql, actor, id);
}

/** Record that an approved order has gone to the supplier. */
export async function sendOrder(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'purchasing', 'create');
  const r = await orderRow(sql, id, true);
  if (r.status !== 'approved') throw conflict('ORDER_NOT_APPROVED', r.status === 'draft' ? `${r.number} must be approved before it is sent` : `${r.number} has already been sent`);
  await sql.query(`update purchase_orders set status = 'sent', sent_at = now(), updated_at = now() where id = $1::uuid`, [id]);
  await audit(sql, actor, 'purchase_order.sent', 'purchase_order', id, { number: r.number, supplier: r.supplier_name });
  return getOrder(sql, actor, id);
}

export async function cancelOrder(sql: Sql, actor: Actor, id: string, input: { reason?: unknown }) {
  assertCan(actor, 'purchasing', 'create');
  const reason = optionalText(input?.reason, 300, 'Reason');
  if (!reason || reason.length < 3) throw badRequest('REASON_REQUIRED', 'Say why the order is being cancelled');
  const r = await orderRow(sql, id, true);
  if (!['draft', 'approved', 'sent'].includes(r.status)) throw conflict('ORDER_CLOSED', r.status === 'cancelled' ? `${r.number} is already cancelled` : `Goods have been received on ${r.number}, so it can’t be cancelled`);
  const { rows } = await sql.query(`select 1 from bills where purchase_order_id = $1::uuid limit 1`, [id]);
  if (rows[0]) throw conflict('ORDER_BILLED', `A bill has been recorded against ${r.number}, so it can’t be cancelled`);
  await sql.query(`update purchase_orders set status = 'cancelled', cancelled_by = $2::uuid, cancelled_at = now(), cancel_reason = $3, updated_at = now() where id = $1::uuid`, [id, actor.userId, reason]);
  await audit(sql, actor, 'purchase_order.cancelled', 'purchase_order', id, { number: r.number, reason });
  return getOrder(sql, actor, id);
}

/** After goods arrive or a bill is recorded: part received, received, or (all in and all billed) billed. */
async function settle(sql: Sql, r: OrderRow) {
  const p = await progress(sql, r.id);
  const ordered = (l: OrderLine) => toMilli(l.quantity)!;
  const allIn = r.lines.every((l) => (p.received.get(l.line) ?? 0) >= ordered(l));
  const someIn = r.lines.some((l) => (p.received.get(l.line) ?? 0) > 0);
  const allBilled = r.lines.every((l) => (p.billed.get(l.line) ?? 0) >= ordered(l));
  const target = allIn && allBilled ? 'billed' : allIn ? 'received' : someIn ? 'part_received' : r.status;
  if (target !== r.status) await sql.query(`update purchase_orders set status = $2, updated_at = now() where id = $1::uuid`, [r.id, target]);
}

// --------------------------------------------------------------- receiving

/**
 * Orders waiting for goods, for whoever receives them: what was ordered and what is still to come.
 * Quantities only: the storekeeper sees no prices.
 */
export async function receivingList(sql: Sql, actor: Actor) {
  assertCan(actor, 'inventory', 'create');
  const { rows } = await sql.query<OrderRow>(`${ORDER_SELECT} where o.status in ('approved', 'sent', 'part_received') order by o.expected_on nulls last, o.order_date, o.number`);
  const out = [];
  for (const r of rows) {
    const p = await progress(sql, r.id);
    const ids = r.lines.map((l) => l.itemId).filter((x): x is string => !!x);
    const { rows: items } = await sql.query<{ id: string; sku: string | null; unit: string | null; track_batches: boolean; track_expiry: boolean; track_serials: boolean }>(
      `select id, sku, unit, track_batches, track_expiry, track_serials from catalogue_items where id = any($1::uuid[])`, [ids]);
    const byId = new Map(items.map((i) => [i.id, i]));
    out.push({
      id: r.id, number: r.number, supplier: r.supplier_name, status: r.status, orderDate: r.order_date, expectedOn: r.expected_on, locationId: r.location_id, deliverTo: r.location_name,
      lines: r.lines.map((l) => {
        const item = l.itemId ? byId.get(l.itemId) : undefined;
        const received = p.received.get(l.line) ?? 0;
        return {
          line: l.line, itemId: l.itemId, description: l.description, sku: item?.sku ?? null, unit: item?.unit ?? null, stocked: l.stocked,
          ordered: l.quantity, received: fromMilli(received), toCome: fromMilli(Math.max(0, toMilli(l.quantity)! - received)),
          trackBatches: item?.track_batches ?? false, trackExpiry: item?.track_expiry ?? false, trackSerials: item?.track_serials ?? false,
        };
      }),
    });
  }
  return out;
}

/**
 * A goods received note: quantities against an order, into one location. Stocked goods go into
 * stock at the order's price (Dr inventory, Cr goods received not invoiced). Never more than was
 * ordered: extra goods need an order of their own.
 */
export async function receiveGoods(sql: Sql, deps: Deps, actor: Actor, orderId: string, input: { date?: unknown; locationId?: unknown; note?: unknown; lines?: unknown }) {
  assertCan(actor, 'inventory', 'create');
  const date = assertDate(input?.date ?? kenyaDate(deps.now()), 'Date received');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'Goods can’t be received in the future');
  const note = optionalText(input?.note, 500, 'Note');
  if (!Array.isArray(input?.lines) || input.lines.length === 0 || input.lines.length > 100) throw badRequest('INVALID_LINES', 'Say what arrived');
  await lockCompany(sql, actor.companyId);
  const r = await orderRow(sql, orderId, true);
  if (!OPEN.includes(r.status)) {
    throw conflict('ORDER_NOT_OPEN', r.status === 'draft' ? `${r.number} hasn’t been approved yet, so nothing can be received on it` : `${r.number} is ${r.status === 'cancelled' ? 'cancelled' : 'already fully received'}`);
  }
  if (date < r.order_date) throw badRequest('INVALID_DATE', 'Goods can’t be received before the order date');
  const at = input.locationId === undefined || input.locationId === null ? await openLocation(sql, r.location_id, 'Received at') : await openLocation(sql, input.locationId, 'Received at');
  const p = await progress(sql, r.id);
  const run = new StockRun(sql, deps, actor, await stockConfig(sql));
  const id = deps.newId();
  const number = await nextStockNumber(sql, 'goods_receipts', 'GRN', date);
  const lines: { line: number; itemId: string | null; quantity: number; value: number; batch: string | null; expiresOn: string | null; serials: string[] | null }[] = [];
  const seen = new Map<number, number>();
  for (const [i, raw] of (input.lines as Record<string, unknown>[]).entries()) {
    const ol = raw && typeof raw === 'object' ? r.lines.find((l) => l.line === raw.line) : undefined;
    if (!ol) throw badRequest('INVALID_LINES', `Line ${i + 1} is not on ${r.number}`);
    const qty = assertQty(raw.quantity, `${ol.description} quantity`);
    const already = (p.received.get(ol.line) ?? 0) + (seen.get(ol.line) ?? 0);
    const toCome = toMilli(ol.quantity)! - already;
    if (qty > toCome) {
      throw badRequest('MORE_THAN_ORDERED', toCome > 0
        ? `${ol.description}: only ${fromMilli(toCome)} still to come on ${r.number}. Extra goods need their own order.`
        : `${ol.description} has been received in full on ${r.number}`);
    }
    seen.set(ol.line, (seen.get(ol.line) ?? 0) + qty);
    let value = 0;
    // The note keeps the batch, expiry date and serial numbers as stock took them: checked, and only
    // where the item tracks them. Anything else sent with the line is not stored.
    let kept: { batch: string | null; expiresOn: string | null; serials: string[] | null } = { batch: null, expiresOn: null, serials: null };
    if (ol.stocked) {
      const item = (await itemById(sql, ol.itemId))!;
      value = lineValue(qty, ol.unitPrice);
      kept = await run.goodsIn(item, at.id, qty, value, { kind: 'received', credit: GRNI, receipt: true, batch: raw.batch, expiresOn: raw.expiresOn, serials: raw.serials, memo: `${item.name} on ${r.number}` });
    }
    lines.push({ line: ol.line, itemId: ol.itemId, quantity: fromMilli(qty), value, batch: kept.batch, expiresOn: kept.expiresOn, serials: kept.serials });
  }
  const entryId = await run.commit({ sourceType: 'goods_receipt', sourceId: id, date, memo: `Goods received ${number} on ${r.number} from ${r.supplier_name}` });
  const total = lines.reduce((t, l) => t + l.value, 0);
  await sql.query(
    `insert into goods_receipts (id, company_id, number, order_id, location_id, received_on, note, lines, value_minor, journal_entry_id, created_by)
     values ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6::date, $7, $8::jsonb, $9::bigint, $10::uuid, $11::uuid)`,
    [id, actor.companyId, number, r.id, at.id, date, note, JSON.stringify(lines), total, entryId, actor.userId],
  );
  await settle(sql, r);
  await audit(sql, actor, 'stock.goods_received', 'goods_receipt', id, { number, order: r.number, supplier: r.supplier_name, location: at.name, lines: lines.map((l) => ({ line: l.line, quantity: l.quantity })) });
  const after = await orderRow(sql, r.id);
  return {
    id, number, order: r.number, orderStatus: after.status, date, location: at.name,
    lines: lines.map((l) => ({ line: l.line, quantity: l.quantity, batch: l.batch, serials: l.serials })),
    ...(seesStockMoney(actor) ? { value: total } : {}),
  };
}

// ------------------------------------------------------------------ billing

export interface OrderBillInput extends Omit<BillInput, 'supplierId' | 'lines'> {
  /** What the supplier's invoice bills, by order line. Left out: everything received and not yet billed, at the order's prices. */
  lines?: unknown;
}

/**
 * Record the supplier's bill against an order, and match it three ways. A line billed at another
 * price than ordered, for more than was received, or for more than was ordered is flagged; a flagged
 * bill can't be paid until someone allowed to approve orders, other than whoever recorded it,
 * approves it (the owner alone only where nobody else could: approveBillMatch).
 */
export async function billFromOrder(sql: Sql, deps: Deps, actor: Actor, orderId: string, input: OrderBillInput) {
  assertCan(actor, 'bills', 'create');
  assertCan(actor, 'purchasing', 'view');
  await lockCompany(sql, actor.companyId);
  const r = await orderRow(sql, orderId, true);
  if (![...OPEN, 'received'].includes(r.status)) {
    throw conflict('ORDER_NOT_OPEN', r.status === 'draft' ? `${r.number} hasn’t been approved yet` : r.status === 'billed' ? `${r.number} has been billed in full` : `${r.number} is cancelled`);
  }
  const p = await progress(sql, r.id);
  const ordered = (l: OrderLine) => toMilli(l.quantity)!;
  let picks: { ol: OrderLine; qty: number; unitPrice: number }[];
  if (input?.lines === undefined || input.lines === null) {
    picks = r.lines
      .map((ol) => ({ ol, qty: (p.received.get(ol.line) ?? 0) - (p.billed.get(ol.line) ?? 0), unitPrice: ol.unitPrice }))
      .filter((x) => x.qty > 0);
    if (picks.length === 0) throw badRequest('NOTHING_TO_BILL', `Nothing received on ${r.number} is waiting for a bill. Enter what the supplier’s invoice bills.`);
  } else {
    if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > 100) throw badRequest('INVALID_LINES', 'Say what the supplier’s invoice bills');
    const used = new Set<number>();
    picks = (input.lines as Record<string, unknown>[]).map((raw, i) => {
      const ol = raw && typeof raw === 'object' ? r.lines.find((l) => l.line === raw.orderLine) : undefined;
      if (!ol) throw badRequest('INVALID_LINES', `Line ${i + 1} is not on ${r.number}`);
      if (used.has(ol.line)) throw badRequest('INVALID_LINES', `${ol.description} is listed twice`);
      used.add(ol.line);
      return { ol, qty: assertQty(raw.quantity, `${ol.description} quantity`), unitPrice: assertAmount(raw.unitPrice ?? ol.unitPrice, `${ol.description} price`, true) };
    });
  }
  const money = (c: number) => `KES ${(c / 100).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
  const flags: BillFromOrder['matchFlags'] = [];
  const matchLines: BillFromOrder['matchLines'] = [];
  const clearing = new Set<number>();
  const billLines = picks.map(({ ol, qty, unitPrice }, i) => {
    const before = p.billed.get(ol.line) ?? 0;
    const received = p.received.get(ol.line) ?? 0;
    if (unitPrice !== ol.unitPrice) flags.push({ code: 'PRICE_DIFFERS', line: i, message: `${ol.description}: billed at ${money(unitPrice)} each, ordered at ${money(ol.unitPrice)}` });
    if (before + qty > ordered(ol)) flags.push({ code: 'MORE_THAN_ORDERED', line: i, message: `${ol.description}: ${fromMilli(before + qty)} billed, ${ol.quantity} ordered` });
    else if (before + qty > received) flags.push({ code: 'MORE_THAN_RECEIVED', line: i, message: `${ol.description}: ${fromMilli(before + qty)} billed, ${fromMilli(received)} received` });
    matchLines.push({ line: i, orderLine: ol.line, quantity: fromMilli(qty), unitPrice });
    if (ol.stocked) clearing.add(i);
    return { description: `${ol.description} (${fromMilli(qty)} × ${money(unitPrice)})`, net: lineValue(qty, unitPrice), vat: ol.vat, account: ol.account };
  });
  const from: BillFromOrder = { orderId: r.id, matchStatus: flags.length ? 'needs_approval' : 'matched', matchLines, matchFlags: flags, clearingLines: clearing };
  const bill = await createBill(sql, deps, actor, {
    supplierId: r.supplier_id, billDate: input?.billDate, dueDate: input?.dueDate, supplierReference: input?.supplierReference, etimsInvoiceNumber: input?.etimsInvoiceNumber,
    etimsExclusion: input?.etimsExclusion, notes: input?.notes, lines: billLines,
  }, from);

  // Goods went into stock at the order's price. What the bill put through goods received not
  // invoiced beyond that (another price, or VAT that can't be claimed) is a cost of the goods.
  const pack = rulesFor(ruleDate(bill.billDate));
  const legs: StockLeg[] = [];
  for (const [i, pick] of picks.entries()) {
    if (!pick.ol.stocked) continue;
    const item = (await itemById(sql, pick.ol.itemId))!;
    const net = billLines[i]!.net;
    const cleared = bill.vatClaimed ? net : net + applyRate(net, vatRate(pack, pick.ol.vat));
    legs.push({ debit: item.costAccount!, credit: GRNI, amount: cleared - lineValue(pick.qty, pick.ol.unitPrice), memo: `${item.name}: bill against order price` });
  }
  const entry = stockEntry({ id: bill.id, date: bill.billDate, memo: `Price differences on ${bill.number} against ${r.number}`, legs, preparedBy: actor.userId });
  if (entry) await postEntry(sql, deps, await ledgerFor(sql, actor.companyId), actor, entry);
  await settle(sql, r);
  await audit(sql, actor, 'purchase_order.billed', 'purchase_order', r.id, { number: r.number, bill: bill.number, match: from.matchStatus, flags: flags.map((f) => f.code) });
  return { ...bill, matchStatus: from.matchStatus, matchFlags: flags, purchaseOrder: { id: r.id, number: r.number } };
}

/**
 * Approve, for payment, a bill that doesn't match its order. Never the person who recorded the
 * bill ("other than the person who entered it", DECISIONS), with one way out so a company with
 * nobody else is not left with a bill it can never pay (Ian, 23 Dec 2026, approval AP-020, the
 * rule approval limits follow): the company's registered owner may approve the match of a bill
 * they recorded themselves only while no other active person may approve orders. A note is then
 * required, and the approval is recorded and shown as made by one signer. Where another approver
 * exists the owner is refused like anyone. The database guard says the same (guard_bill_match).
 */
export async function approveBillMatch(sql: Sql, actor: Actor, billId: string, input: { note?: unknown }) {
  assertCan(actor, 'purchasing', 'approve');
  const note = optionalText(input?.note, 300, 'Note');
  if (!isUuid(billId)) throw notFound('Bill');
  const { rows } = await sql.query<{ number: string; match_status: string | null; created_by: string; match_flags: { code: string }[] }>(
    `select number, match_status, created_by, match_flags from bills where id = $1::uuid for update`, [billId]);
  const b = rows[0];
  if (!b) throw notFound('Bill');
  if (b.match_status !== 'needs_approval') throw conflict('NOTHING_TO_APPROVE', b.match_status === 'approved' ? `${b.number} has already been approved` : `${b.number} isn’t waiting for approval`);
  let soleSigner = false;
  if (b.created_by === actor.userId) {
    if (!(await ownerAlone(sql, actor, b.created_by))) throw forbidden('You recorded this bill, so someone else must approve it.');
    if (!note || note.length < 3) {
      throw badRequest('NOTE_REQUIRED', 'You recorded this bill and nobody else can approve it, so you are approving it alone. Say why it is right to pay although it differs from the order.');
    }
    soleSigner = true;
  }
  await sql.query(
    `update bills set match_status = 'approved', match_decided_by = $2::uuid, match_decided_at = now(), match_note = $3, match_sole_signer = $4 where id = $1::uuid`,
    [billId, actor.userId, note, soleSigner],
  );
  await audit(sql, actor, 'bill.match_approved', 'bill', billId, { number: b.number, flags: b.match_flags.map((f) => f.code), recordedBy: b.created_by, note, ...(soleSigner ? { soleSigner: true } : {}) });
  return { id: billId, number: b.number, matchStatus: 'approved' as const, soleSigner };
}

/** For Home: orders waiting for this person's approval, and bills waiting for their match approval. */
export async function purchasingWaiting(sql: Sql, actor: Actor): Promise<{ orders: number; bills: number }> {
  if (!actor.can('purchasing', 'approve')) return { orders: 0, bills: 0 };
  // Their own bills count for the owner only while nobody else could approve them (approveBillMatch).
  const alone = actor.isOwner && (await otherOrderApprovers(sql, actor.userId)) === 0;
  const { rows } = await sql.query<{ orders: number; bills: number }>(
    `select (select count(*)::int from purchase_orders where status = 'draft' and ((created_by <> $1::uuid and not ($1::uuid = any(changers))) or $2::boolean)) as orders,
            (select count(*)::int from bills where match_status = 'needs_approval' and (created_by <> $1::uuid or $3::boolean)) as bills`,
    [actor.userId, actor.isOwner, alone],
  );
  return rows[0]!;
}
