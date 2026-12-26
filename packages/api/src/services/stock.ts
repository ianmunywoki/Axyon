import {
  ACCOUNTS, emptyStock, fromMilli, share, startingVat, stockEntry, stockIn, stockOut, toMilli, valueAtCost, VALUATIONS,
  type Ledger, type StockLeg, type StockState, type Valuation, type VatCode,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { VAT_CODES } from './documents.js';
import { catalogueKra, writeItemKraCodes } from './etims.js';
import { approvalLimit } from './limits.js';
import { assertCan, type Actor } from './permissions.js';
import { addDays, assertAmount, assertDate, isUuid, kenyaDate, optionalBool, optionalText } from './validate.js';

// Products and stock (migration 0028). A company switches this on in Settings › Company details ("We
// sell or hold goods"); until then the inventory and purchasing grants count for nothing (loadActor)
// and none of this shows.
//
// Goods are catalogue items of kind `stocked` (counted, valued and posted to the books) or
// `non_stocked` (bought and sold, never counted). Stock lives at locations. Every change is one or
// more immutable movement rows; each item's value for the whole company (weighted average or FIFO,
// packages/ledger/src/stock.ts) is kept beside them, and the database checks at commit that the two
// agree. Postings are perpetual: goods received Dr inventory, Cr goods received not invoiced; a sale
// Dr cost of sales, Cr inventory; counts and write-offs against stock adjustments.
//
// Who sees money: people who see the books, manage items, approve stock or see purchase orders. The
// Storekeeper's default grants (see and move stock) show quantities only: no prices, costs or values.

const OPENING_EQUITY = '3400';
const SKU = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;
const LOCATION_KINDS = ['store', 'shop', 'van', 'other'] as const;
/** The most of one thing in one movement: a million units. */
const MAX_QTY = 1_000_000_000;
/** Sales over this many days set "days of stock left". */
export const SALES_WINDOW_DAYS = 90;

export const seesStockMoney = (a: Actor) => a.can('inventory', 'edit') || a.can('inventory', 'approve') || a.can('reports', 'view') || a.can('purchasing', 'view');

/**
 * The names of everyone who has changed a draft, other than the person who started it, in the order
 * they first did: a column for a query over a table (`alias`) that keeps `changers` and `created_by`.
 */
export const changerNames = (alias: string) => `(select coalesce(array_agg(coalesce(chx.display_name, 'Someone who has left') order by chg.n), '{}')
     from unnest(${alias}.changers) with ordinality chg(id, n) left join users chx on chx.id = chg.id where chg.id <> ${alias}.created_by)`;

/** Thousandths from the database's numeric text ("2.500"). */
export const milliOf = (text: string | null | undefined): number => (text === null || text === undefined ? 0 : Math.round(Number(text) * 1000));
/** Thousandths as the database's numeric text. */
export const qtyText = (m: number): string => (m / 1000).toFixed(3);

/** A quantity typed by a person: above zero, at most three decimal places, at most a million. */
export function assertQty(value: unknown, label: string): number {
  const m = toMilli(value);
  if (m === null || m <= 0 || m > MAX_QTY) throw badRequest('INVALID_QUANTITY', `${label} must be above zero, with at most three decimal places`);
  return m;
}

/** Quantity × price per unit, in whole cents. */
export const lineValue = (qtyMilli: number, unitPriceMinor: number): number => share(unitPriceMinor, qtyMilli, 1000);

// ------------------------------------------------------------------ settings

export interface StockConfig {
  enabled: boolean; valuation: Valuation; allowNegative: boolean;
  /** What an invoice prints about its goods: their serial numbers, and the place they left from. */
  invoiceSerials: boolean; invoiceLocation: boolean;
}

export async function stockConfig(sql: Sql): Promise<StockConfig> {
  const { rows } = await sql.query<{ enabled: boolean; valuation: Valuation; allow_negative: boolean; invoice_serials: boolean; invoice_location: boolean }>(
    `select enabled, valuation, allow_negative, invoice_serials, invoice_location from stock_settings`);
  const r = rows[0];
  return r
    ? { enabled: r.enabled, valuation: r.valuation, allowNegative: r.allow_negative, invoiceSerials: r.invoice_serials, invoiceLocation: r.invoice_location }
    : { enabled: false, valuation: 'average', allowNegative: false, invoiceSerials: true, invoiceLocation: false };
}

/** Whether the company holds goods, and how it values them. Any member may read it (it decides what the app shows). */
export async function getStockSettings(sql: Sql, actor: Actor) {
  const c = await stockConfig(sql);
  const { rows } = await sql.query<{ moved: boolean }>(`select exists (select 1 from stock_movements) as moved`);
  // Letting stock go below zero is the registered owner's alone (docs/DECISIONS.md, Products and stock).
  return { ...c, valuationFixed: rows[0]!.moved, canChange: actor.can('settings', 'edit'), canAllowNegative: actor.isOwner && actor.can('settings', 'edit') };
}

export async function updateStockSettings(sql: Sql, deps: Deps, actor: Actor, input: { enabled?: unknown; valuation?: unknown; allowNegative?: unknown; invoiceSerials?: unknown; invoiceLocation?: unknown }) {
  assertCan(actor, 'settings', 'edit');
  const enabled = optionalBool(input?.enabled, 'We sell or hold goods');
  const allowNegative = optionalBool(input?.allowNegative, 'Allow stock below zero');
  const invoiceSerials = optionalBool(input?.invoiceSerials, 'Print serial numbers on invoices');
  const invoiceLocation = optionalBool(input?.invoiceLocation, 'Print where goods leave from on invoices');
  if (input?.valuation !== undefined && !(VALUATIONS as readonly unknown[]).includes(input.valuation)) {
    throw badRequest('INVALID_VALUATION', 'Value stock at weighted average cost or first in, first out');
  }
  await lockCompany(sql, actor.companyId);
  const before = await stockConfig(sql);
  const next: StockConfig = {
    enabled: enabled ?? before.enabled,
    valuation: (input?.valuation as Valuation | undefined) ?? before.valuation,
    allowNegative: allowNegative ?? before.allowNegative,
    invoiceSerials: invoiceSerials ?? before.invoiceSerials,
    invoiceLocation: invoiceLocation ?? before.invoiceLocation,
  };
  // "Stock below zero" takes away a control (an invoice refused when there isn't enough), so only the company's registered owner changes it.
  if (next.allowNegative !== before.allowNegative && !actor.isOwner) throw forbidden('Only the company owner can change whether stock may go below zero.');
  if (next.valuation !== before.valuation) {
    const { rows } = await sql.query(`select 1 from stock_movements limit 1`);
    if (rows[0]) throw conflict('VALUATION_FIXED', 'Stock has already moved, so the way it is valued can’t change now.');
  }
  if (before.enabled && !next.enabled) {
    const { rows } = await sql.query<{ held: boolean; ordered: boolean }>(
      `select exists (select 1 from stock_values where quantity <> 0 or value_minor <> 0) as held,
              exists (select 1 from purchase_orders where status in ('draft', 'approved', 'sent', 'part_received')) as ordered`,
    );
    if (rows[0]!.held) throw conflict('STOCK_HELD', 'You still hold stock. Count it down to zero before switching this off.');
    if (rows[0]!.ordered) throw conflict('ORDERS_OPEN', 'Some purchase orders are still open. Receive or cancel them before switching this off.');
  }
  await sql.query(
    `insert into stock_settings (company_id, enabled, valuation, allow_negative, invoice_serials, invoice_location, updated_by, updated_at)
     values ($1::uuid, $2, $3, $4, $6, $7, $5::uuid, now())
     on conflict (company_id) do update set enabled = excluded.enabled, valuation = excluded.valuation, allow_negative = excluded.allow_negative,
       invoice_serials = excluded.invoice_serials, invoice_location = excluded.invoice_location, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    [actor.companyId, next.enabled, next.valuation, next.allowNegative, actor.userId, next.invoiceSerials, next.invoiceLocation],
  );
  // The first time: somewhere to keep the goods.
  if (next.enabled) {
    const { rows } = await sql.query(`select 1 from stock_locations limit 1`);
    if (!rows[0]) {
      await sql.query(
        `insert into stock_locations (id, company_id, name, kind, is_default, created_by) values ($1::uuid, $2::uuid, 'Main store', 'store', true, $3::uuid)`,
        [deps.newId(), actor.companyId, actor.userId],
      );
    }
  }
  await audit(sql, actor, 'stock.settings_changed', 'company', actor.companyId, { from: before, to: next });
  return getStockSettings(sql, actor);
}

// --------------------------------------------------------------------- items

export interface StockItemInput {
  name?: unknown; sku?: unknown; description?: unknown; unit?: unknown; kind?: unknown; salePrice?: unknown; purchasePrice?: unknown; vat?: unknown;
  incomeAccount?: unknown; inventoryAccount?: unknown; costAccount?: unknown; reorderLevel?: unknown; reorderQuantity?: unknown;
  trackBatches?: unknown; trackExpiry?: unknown; trackSerials?: unknown; active?: unknown;
  /** KRA's codes for eTIMS (the `KraItemCodes` shape of services/etims.ts), or null to remove them. Left out: unchanged. */
  kra?: unknown;
}

interface ItemRow {
  id: string; name: string; sku: string | null; description: string | null; unit: string | null; kind: 'service' | 'stocked' | 'non_stocked';
  unit_price_minor: string; purchase_price_minor: string | null; vat: VatCode; revenue_account: string; inventory_account: string | null; cost_account: string | null;
  reorder_level: string | null; reorder_qty: string | null; track_batches: boolean; track_expiry: boolean; track_serials: boolean; active: boolean;
  etims_item_class: string | null; etims_item_type: string | null; etims_pkg_unit: string | null; etims_qty_unit: string | null;
  etims_tax_type: string | null; etims_origin: string | null; etims_item_code: string | null;
}
const ITEM_COLUMNS = `i.id, i.name, i.sku, i.description, i.unit, i.kind, i.unit_price_minor::text as unit_price_minor, i.purchase_price_minor::text as purchase_price_minor,
  i.vat, i.revenue_account, i.inventory_account, i.cost_account, i.reorder_level::text as reorder_level, i.reorder_qty::text as reorder_qty,
  i.track_batches, i.track_expiry, i.track_serials, i.active,
  i.etims_item_class, i.etims_item_type, i.etims_pkg_unit, i.etims_qty_unit, i.etims_tax_type, i.etims_origin, i.etims_item_code`;

export interface StockItem {
  id: string; name: string; sku: string | null; description: string | null; unit: string | null; kind: 'service' | 'stocked' | 'non_stocked';
  salePrice: number; purchasePrice: number | null; vat: VatCode; incomeAccount: string; inventoryAccount: string | null; costAccount: string | null;
  /** Thousandths. */
  reorderLevel: number | null; reorderQuantity: number | null;
  trackBatches: boolean; trackExpiry: boolean; trackSerials: boolean; active: boolean;
  /** KRA's codes for eTIMS, once set: the same columns services carry (migration 0026). */
  kra: ReturnType<typeof catalogueKra>;
}

const toItem = (r: ItemRow): StockItem => ({
  id: r.id, name: r.name, sku: r.sku, description: r.description, unit: r.unit, kind: r.kind,
  salePrice: Number(r.unit_price_minor), purchasePrice: r.purchase_price_minor === null ? null : Number(r.purchase_price_minor), vat: r.vat,
  incomeAccount: r.revenue_account, inventoryAccount: r.inventory_account, costAccount: r.cost_account,
  reorderLevel: r.reorder_level === null ? null : milliOf(r.reorder_level), reorderQuantity: r.reorder_qty === null ? null : milliOf(r.reorder_qty),
  trackBatches: r.track_batches, trackExpiry: r.track_expiry, trackSerials: r.track_serials, active: r.active,
  kra: catalogueKra(r),
});

/** An item by id, or null. For services that take an item id from a person. */
export async function itemById(sql: Sql, id: unknown): Promise<StockItem | null> {
  if (!isUuid(id)) return null;
  const { rows } = await sql.query<ItemRow>(`select ${ITEM_COLUMNS} from catalogue_items i where i.id = $1::uuid`, [id]);
  return rows[0] ? toItem(rows[0]) : null;
}

/** What an item looks like to this person: no prices or accounts for someone who only moves stock. */
function itemOut(i: StockItem, money: boolean) {
  const base = {
    id: i.id, name: i.name, sku: i.sku, description: i.description, unit: i.unit, kind: i.kind, active: i.active,
    reorderLevel: i.reorderLevel === null ? null : fromMilli(i.reorderLevel), reorderQuantity: i.reorderQuantity === null ? null : fromMilli(i.reorderQuantity),
    trackBatches: i.trackBatches, trackExpiry: i.trackExpiry, trackSerials: i.trackSerials,
    kra: i.kra,
  };
  return money
    ? { ...base, salePrice: i.salePrice, purchasePrice: i.purchasePrice, vat: i.vat, incomeAccount: i.incomeAccount, inventoryAccount: i.inventoryAccount, costAccount: i.costAccount }
    : base;
}

function account(ledger: Ledger, code: unknown, label: string, ok: (a: { type: string; contra?: boolean; statementLine: string }, code: string) => boolean, what: string): string {
  const c = String(code ?? '');
  let acc;
  try {
    acc = ledger.account(c);
  } catch {
    throw badRequest('INVALID_ACCOUNT', `${label}: account ${c || '(none)'} does not exist`);
  }
  if (acc.active === false || !ok(acc, c)) throw badRequest('INVALID_ACCOUNT', `${label}: ${c} is not ${what}`);
  return c;
}

function optionalQty(value: unknown, label: string, current: number | null): number | null {
  if (value === undefined) return current;
  if (value === null || value === '') return null;
  const m = toMilli(value);
  if (m === null || m < 0 || m > MAX_QTY) throw badRequest('INVALID_QUANTITY', `${label} must be zero or more, with at most three decimal places`);
  return m;
}

async function cleanItem(sql: Sql, actor: Actor, ledger: Ledger, input: StockItemInput, current?: StockItem) {
  const name = String(input.name ?? current?.name ?? '').trim();
  if (!name || name.length > 200) throw badRequest('INVALID_ITEM', 'Give the item a name (under 200 characters)');
  const kind = (input.kind ?? current?.kind ?? 'stocked') as StockItem['kind'];
  if (kind !== 'stocked' && kind !== 'non_stocked') throw badRequest('INVALID_KIND', 'Goods are either kept in stock or not');
  const sku = input.sku === undefined ? current?.sku ?? null : optionalText(input.sku, 40, 'Code');
  if (sku && !SKU.test(sku)) throw badRequest('INVALID_SKU', 'A code is letters and digits, with . _ / or - between them, like PAPER-A4');
  const vat = (input.vat ?? current?.vat ?? startingVat(actor.vatRegistered)) as VatCode;
  if (!VAT_CODES.includes(vat)) throw badRequest('INVALID_VAT', 'Choose the VAT treatment');
  const incomeAccount = account(ledger, input.incomeAccount ?? current?.incomeAccount ?? ACCOUNTS.salesOfGoods, 'Income account', (a) => a.type === 'revenue' && !a.contra, 'an income account');
  const costAccount = account(ledger, input.costAccount ?? current?.costAccount ?? ACCOUNTS.costOfGoodsSold, 'Cost account', (a) => a.type === 'expense' && !a.contra, 'a cost account');
  const inventoryAccount = kind === 'stocked'
    ? account(ledger, input.inventoryAccount ?? current?.inventoryAccount ?? ACCOUNTS.inventory, 'Inventory account', (a) => a.type === 'asset' && !a.contra && a.statementLine === 'Inventories', 'an inventory account')
    : null;
  const trackSerials = kind === 'stocked' && (optionalBool(input.trackSerials, 'Serial numbers') ?? current?.trackSerials ?? false);
  const trackBatches = kind === 'stocked' && (optionalBool(input.trackBatches, 'Batches') ?? current?.trackBatches ?? false);
  const trackExpiry = trackBatches && (optionalBool(input.trackExpiry, 'Expiry dates') ?? current?.trackExpiry ?? false);
  if (trackSerials && trackBatches) throw badRequest('INVALID_TRACKING', 'Track an item by batch or by serial number, not both');
  const item = {
    name, kind, sku, vat, incomeAccount, costAccount, inventoryAccount, trackSerials, trackBatches, trackExpiry,
    description: input.description === undefined ? current?.description ?? null : optionalText(input.description, 500, 'Description'),
    unit: input.unit === undefined ? current?.unit ?? null : optionalText(input.unit, 20, 'Unit'),
    salePrice: input.salePrice === undefined && current ? current.salePrice : assertAmount(input.salePrice ?? 0, 'Selling price', true),
    purchasePrice: input.purchasePrice === undefined ? current?.purchasePrice ?? null : input.purchasePrice === null ? null : assertAmount(input.purchasePrice, 'Buying price', true),
    reorderLevel: optionalQty(input.reorderLevel, 'Reorder level', current?.reorderLevel ?? null),
    reorderQuantity: optionalQty(input.reorderQuantity, 'Reorder quantity', current?.reorderQuantity ?? null),
    active: optionalBool(input.active, 'Active') ?? current?.active ?? true,
  };
  if (item.reorderQuantity === 0) item.reorderQuantity = null;
  if (current) {
    const { rows } = await sql.query(`select 1 from stock_movements where item_id = $1::uuid limit 1`, [current.id]);
    if (rows[0] && (current.kind !== item.kind || current.trackBatches !== item.trackBatches || current.trackExpiry !== item.trackExpiry
        || current.trackSerials !== item.trackSerials || current.inventoryAccount !== item.inventoryAccount)) {
      throw conflict('ITEM_HAS_MOVED', `${current.name} has stock movements, so its kind, tracking and inventory account stay as they are.`);
    }
  }
  return item;
}

const duplicateSku = (err: unknown, sku: string | null) => (pgCode(err) === '23505' ? conflict('DUPLICATE_SKU', `Another item already has the code ${sku}`) : err);

export async function createStockItem(sql: Sql, deps: Deps, actor: Actor, input: StockItemInput) {
  assertCan(actor, 'inventory', 'edit');
  const ledger = await ledgerFor(sql, actor.companyId);
  const i = await cleanItem(sql, actor, ledger, input ?? {});
  const id = deps.newId();
  try {
    await sql.query(
      `insert into catalogue_items (id, company_id, name, description, unit, unit_price_minor, vat, revenue_account, active, created_by, kind, sku,
                                    inventory_account, cost_account, purchase_price_minor, reorder_level, reorder_qty, track_batches, track_expiry, track_serials)
       values ($1::uuid, $2::uuid, $3, $4, $5, $6::bigint, $7, $8, $9, $10::uuid, $11, $12, $13, $14, $15::bigint, $16::numeric, $17::numeric, $18, $19, $20)`,
      [id, actor.companyId, i.name, i.description, i.unit, i.salePrice, i.vat, i.incomeAccount, i.active, actor.userId, i.kind, i.sku, i.inventoryAccount, i.costAccount,
        i.purchasePrice, i.reorderLevel === null ? null : qtyText(i.reorderLevel), i.reorderQuantity === null ? null : qtyText(i.reorderQuantity),
        i.trackBatches, i.trackExpiry, i.trackSerials],
    );
  } catch (err) {
    throw duplicateSku(err, i.sku);
  }
  await audit(sql, actor, 'stock.item_created', 'catalogue_item', id, { name: i.name, sku: i.sku, kind: i.kind });
  // KRA's codes, when given: checked and numbered the one way (services/etims.ts). Goods are finished products unless said otherwise.
  if (input?.kra !== undefined && input.kra !== null) await writeItemKraCodes(sql, actor, id, input.kra, 'goods');
  return getStockItem(sql, deps, actor, id);
}

export async function updateStockItem(sql: Sql, deps: Deps, actor: Actor, id: string, input: StockItemInput) {
  assertCan(actor, 'inventory', 'edit');
  const current = await itemById(sql, id);
  // Goods only, as getStockItem answers: a service belongs to the services list (`invoices:edit`), and
  // nothing here turns one into goods.
  if (!current || current.kind === 'service') throw notFound('Item');
  const ledger = await ledgerFor(sql, actor.companyId);
  const i = await cleanItem(sql, actor, ledger, input ?? {}, current);
  try {
    await sql.query(
      `update catalogue_items set name = $2, description = $3, unit = $4, unit_price_minor = $5::bigint, vat = $6, revenue_account = $7, active = $8, kind = $9, sku = $10,
              inventory_account = $11, cost_account = $12, purchase_price_minor = $13::bigint, reorder_level = $14::numeric, reorder_qty = $15::numeric,
              track_batches = $16, track_expiry = $17, track_serials = $18, updated_at = now()
        where id = $1::uuid`,
      [id, i.name, i.description, i.unit, i.salePrice, i.vat, i.incomeAccount, i.active, i.kind, i.sku, i.inventoryAccount, i.costAccount, i.purchasePrice,
        i.reorderLevel === null ? null : qtyText(i.reorderLevel), i.reorderQuantity === null ? null : qtyText(i.reorderQuantity), i.trackBatches, i.trackExpiry, i.trackSerials],
    );
  } catch (err) {
    throw duplicateSku(err, i.sku);
  }
  await audit(sql, actor, 'stock.item_updated', 'catalogue_item', id, { name: i.name, sku: i.sku, changed: Object.keys(input ?? {}) });
  if (input?.kra !== undefined && (input.kra !== null || current.kra)) await writeItemKraCodes(sql, actor, id, input.kra, 'goods');
  return getStockItem(sql, deps, actor, id);
}

/**
 * Goods with what is on hand, where, what is on order, and how long it will last: the last 90 days'
 * sales (less returns) as a daily rate. Value and prices only for people who see money.
 */
export async function listStockItems(sql: Sql, deps: Deps, actor: Actor, opts: { all?: boolean } = {}) {
  assertCan(actor, 'inventory', 'view');
  const money = seesStockMoney(actor);
  const today = kenyaDate(deps.now());
  const since = addDays(today, -SALES_WINDOW_DAYS);
  const { rows } = await sql.query<ItemRow & { on_hand: string; value_minor: string; sold: string }>(
    `select ${ITEM_COLUMNS},
            coalesce((select sum(m.quantity) from stock_movements m where m.item_id = i.id), 0)::text as on_hand,
            coalesce((select v.value_minor from stock_values v where v.item_id = i.id), 0)::text as value_minor,
            coalesce((select -sum(m.quantity) from stock_movements m where m.item_id = i.id and m.kind in ('sold', 'returned') and m.moved_on > $2::date), 0)::text as sold
       from catalogue_items i where i.kind <> 'service' and (i.active or $1::boolean) order by lower(i.name)`,
    [Boolean(opts.all), since],
  );
  const { rows: at } = await sql.query<{ item_id: string; location_id: string; qty: string }>(
    `select item_id, location_id, sum(quantity)::text as qty from stock_movements group by item_id, location_id having sum(quantity) <> 0`,
  );
  const { rows: coming } = await sql.query<{ item_id: string; qty: string }>(
    `select l->>'itemId' as item_id, sum((l->>'quantity')::numeric - coalesce(r.qty, 0))::text as qty
       from purchase_orders o cross join lateral jsonb_array_elements(o.lines) l
       left join lateral (select sum((g->>'quantity')::numeric) as qty from goods_receipts gr cross join lateral jsonb_array_elements(gr.lines) g
                           where gr.order_id = o.id and (g->>'line')::int = (l->>'line')::int) r on true
      where o.status in ('approved', 'sent', 'part_received') and l->>'itemId' is not null
      group by 1`,
  );
  const onOrder = new Map(coming.map((c) => [c.item_id, milliOf(c.qty)]));
  const items = rows.map((r) => {
    const i = toItem(r);
    const onHand = milliOf(r.on_hand);
    const sold = Math.max(0, milliOf(r.sold));
    const stocked = i.kind === 'stocked';
    return {
      ...itemOut(i, money),
      onHand: fromMilli(onHand),
      locations: at.filter((a) => a.item_id === i.id).map((a) => ({ locationId: a.location_id, quantity: fromMilli(milliOf(a.qty)) })),
      onOrder: fromMilli(Math.max(0, onOrder.get(i.id) ?? 0)),
      soldInWindow: fromMilli(sold),
      /** Days until it runs out at the last 90 days' rate of sale. Null: not stocked, or nothing sold in that time. */
      daysLeft: stocked && sold > 0 ? Math.max(0, Math.floor((onHand * SALES_WINDOW_DAYS) / sold)) : null,
      belowReorder: stocked && i.reorderLevel !== null && onHand <= i.reorderLevel,
      ...(money ? { value: Number(r.value_minor) } : {}),
    };
  });
  return {
    items,
    windowDays: SALES_WINDOW_DAYS,
    seesMoney: money,
    ...(money ? { totalValue: items.reduce((t, i) => t + ((i as { value?: number }).value ?? 0), 0) } : {}),
    can: { edit: actor.can('inventory', 'edit'), move: actor.can('inventory', 'create'), approve: actor.can('inventory', 'approve'), opening: actor.isOwner },
  };
}

interface MovementRow {
  id: string; item_id: string; item_name: string; location_id: string; location_name: string; kind: string; quantity: string; value_minor: string;
  batch: string | null; expires_on: string | null; serial: string | null; source_type: string; source_id: string; moved_on: string; by: string | null;
}
const MOVEMENT_SELECT = `select m.id, m.item_id, i.name as item_name, m.location_id, l.name as location_name, m.kind, m.quantity::text as quantity,
    m.value_minor::text as value_minor, m.batch, m.expires_on::text as expires_on, m.serial, m.source_type, m.source_id, m.moved_on::text as moved_on,
    u.display_name as by
  from stock_movements m join catalogue_items i on i.id = m.item_id join stock_locations l on l.id = m.location_id left join users u on u.id = m.created_by`;
const movementOut = (r: MovementRow, money: boolean) => ({
  id: r.id, itemId: r.item_id, item: r.item_name, locationId: r.location_id, location: r.location_name, kind: r.kind, quantity: fromMilli(milliOf(r.quantity)),
  batch: r.batch, expiresOn: r.expires_on, serial: r.serial, sourceType: r.source_type, sourceId: r.source_id, date: r.moved_on, by: r.by ?? 'Someone who has left',
  ...(money ? { value: Number(r.value_minor) } : {}),
});

/** Every movement, newest first: for one item, one location, or the whole company. */
export async function listMovements(sql: Sql, actor: Actor, opts: { itemId?: string; locationId?: string; limit?: number } = {}) {
  assertCan(actor, 'inventory', 'view');
  const money = seesStockMoney(actor);
  const limit = Number.isInteger(opts.limit) && opts.limit! > 0 ? Math.min(opts.limit!, 500) : 200;
  const { rows } = await sql.query<MovementRow>(
    `${MOVEMENT_SELECT} where ($1::uuid is null or m.item_id = $1::uuid) and ($2::uuid is null or m.location_id = $2::uuid)
      order by m.moved_on desc, m.created_at desc, m.id limit $3::int`,
    [isUuid(opts.itemId) ? opts.itemId : null, isUuid(opts.locationId) ? opts.locationId : null, limit],
  );
  return rows.map((r) => movementOut(r, money));
}

export async function getStockItem(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'inventory', 'view');
  const item = await itemById(sql, id);
  if (!item || item.kind === 'service') throw notFound('Item');
  const money = seesStockMoney(actor);
  const list = await listStockItems(sql, deps, actor, { all: true });
  const summary = list.items.find((i) => i.id === id)!;
  const { rows: lots } = await sql.query<{ location_id: string; batch: string | null; serial: string | null; expires_on: string | null; qty: string }>(
    `select location_id, batch, serial, max(expires_on)::text as expires_on, sum(quantity)::text as qty from stock_movements
      where item_id = $1::uuid and (batch is not null or serial is not null) group by location_id, batch, serial having sum(quantity) <> 0
      order by max(expires_on) nulls last, batch, serial`,
    [id],
  );
  return {
    ...summary,
    lots: lots.map((l) => ({ locationId: l.location_id, batch: l.batch, serial: l.serial, expiresOn: l.expires_on, quantity: fromMilli(milliOf(l.qty)) })),
    movements: await listMovements(sql, actor, { itemId: id, limit: 100 }),
    seesMoney: money,
    can: list.can,
  };
}

// ----------------------------------------------------------------- locations

interface LocationRow { id: string; name: string; kind: string; is_default: boolean; active: boolean; items: number }

export async function listLocations(sql: Sql, actor: Actor) {
  assertCan(actor, 'inventory', 'view');
  const { rows } = await sql.query<LocationRow>(
    `select l.id, l.name, l.kind, l.is_default, l.active,
            (select count(*)::int from (select 1 from stock_movements m where m.location_id = l.id group by m.item_id having sum(m.quantity) <> 0) x) as items
       from stock_locations l order by l.is_default desc, lower(l.name)`,
  );
  return rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, main: r.is_default, active: r.active, itemsHeld: r.items }));
}

function cleanLocation(input: { name?: unknown; kind?: unknown }, current?: { name: string; kind: string }) {
  const name = String(input?.name ?? current?.name ?? '').trim();
  if (!name || name.length > 80) throw badRequest('INVALID_LOCATION', 'Give the location a name (under 80 characters)');
  const kind = String(input?.kind ?? current?.kind ?? 'store');
  if (!(LOCATION_KINDS as readonly string[]).includes(kind)) throw badRequest('INVALID_LOCATION', 'A location is a store, a shop, a van or something else');
  return { name, kind };
}

export async function createLocation(sql: Sql, deps: Deps, actor: Actor, input: { name?: unknown; kind?: unknown }) {
  assertCan(actor, 'inventory', 'edit');
  const l = cleanLocation(input ?? {});
  const id = deps.newId();
  try {
    await sql.query(`insert into stock_locations (id, company_id, name, kind, created_by) values ($1::uuid, $2::uuid, $3, $4, $5::uuid)`, [id, actor.companyId, l.name, l.kind, actor.userId]);
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_LOCATION', `There is already a location called ${l.name}`);
    throw err;
  }
  await audit(sql, actor, 'stock.location_created', 'stock_location', id, l);
  return listLocations(sql, actor);
}

export async function updateLocation(sql: Sql, actor: Actor, id: string, input: { name?: unknown; kind?: unknown; active?: unknown }) {
  assertCan(actor, 'inventory', 'edit');
  // An invoice being issued prints the place's name: a rename waits for it.
  await lockCompany(sql, actor.companyId);
  if (!isUuid(id)) throw notFound('Location');
  const { rows } = await sql.query<LocationRow>(`select id, name, kind, is_default, active, 0 as items from stock_locations where id = $1::uuid for update`, [id]);
  const cur = rows[0];
  if (!cur) throw notFound('Location');
  const l = cleanLocation(input ?? {}, cur);
  const active = optionalBool(input?.active, 'Active') ?? cur.active;
  if (!active && cur.active) {
    if (cur.is_default) throw conflict('MAIN_LOCATION', 'The main location can’t be closed.');
    const { rows: held } = await sql.query(`select 1 from stock_movements where location_id = $1::uuid group by item_id having sum(quantity) <> 0 limit 1`, [id]);
    if (held[0]) throw conflict('LOCATION_HOLDS_STOCK', `${cur.name} still holds stock. Move it out first.`);
  }
  try {
    await sql.query(`update stock_locations set name = $2, kind = $3, active = $4 where id = $1::uuid`, [id, l.name, l.kind, active]);
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_LOCATION', `There is already a location called ${l.name}`);
    throw err;
  }
  await audit(sql, actor, 'stock.location_updated', 'stock_location', id, { ...l, active });
  return listLocations(sql, actor);
}

/** A location to put goods in or take them from: it exists, and is open. */
export async function openLocation(sql: Sql, id: unknown, label = 'Location'): Promise<{ id: string; name: string }> {
  if (!isUuid(id)) throw badRequest('LOCATION_REQUIRED', `${label}: choose where`);
  const { rows } = await sql.query<{ id: string; name: string; active: boolean }>(`select id, name, active from stock_locations where id = $1::uuid`, [id]);
  if (!rows[0]) throw badRequest('LOCATION_REQUIRED', `${label}: choose where`);
  if (!rows[0].active) throw badRequest('LOCATION_CLOSED', `${rows[0].name} is closed`);
  return rows[0];
}

export async function mainLocation(sql: Sql): Promise<{ id: string; name: string }> {
  const { rows } = await sql.query<{ id: string; name: string }>(`select id, name from stock_locations where is_default`);
  if (!rows[0]) throw conflict('NO_LOCATION', 'Add a stock location first');
  return rows[0];
}

// ------------------------------------------------------------ moving stock

interface PendingMove {
  itemId: string; locationId: string; kind: string; qty: number; value: number;
  batch: string | null; expiresOn: string | null; serial: string | null;
}

/** `total` split over `parts` in proportion, to the cent, with nothing left over. */
export function allocate(total: number, parts: number[]): number[] {
  const whole = parts.reduce((a, b) => a + b, 0);
  let done = 0;
  let cum = 0;
  return parts.map((p) => {
    cum += p;
    const upTo = share(total, cum, whole);
    const mine = upTo - done;
    done = upTo;
    return mine;
  });
}

const cleanBatch = (v: unknown) => optionalText(v, 60, 'Batch');
function cleanSerials(v: unknown, label: string): string[] | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length > 1000) throw badRequest('INVALID_SERIALS', `${label}: list the serial numbers`);
  const out = v.map((s) => {
    const t = optionalText(s, 80, 'Serial number');
    if (!t) throw badRequest('INVALID_SERIALS', `${label}: a serial number is missing`);
    return t;
  });
  if (new Set(out).size !== out.length) throw badRequest('INVALID_SERIALS', `${label}: the same serial number is listed twice`);
  return out;
}

/**
 * One piece of work that moves stock (an invoice, a goods received note, a count): the movements it
 * makes, what they cost and the one journal entry that posts them. Call with the company lock held.
 * Nothing is written until commit().
 */
export class StockRun {
  private readonly states = new Map<string, StockState>();
  private readonly moves: PendingMove[] = [];
  private readonly legs: StockLeg[] = [];
  /** Quantities this run has already moved, by item, place and (where tracked) batch. */
  private readonly delta = new Map<string, number>();
  private readonly usedSerials = new Set<string>();

  constructor(private readonly sql: Sql, private readonly deps: Deps, private readonly actor: Actor, readonly config: StockConfig) {}

  private async state(itemId: string): Promise<StockState> {
    const held = this.states.get(itemId);
    if (held) return held;
    const { rows } = await this.sql.query<{ quantity: string; value_minor: string; layers: { qty: number; value: number }[]; last_receipt: { qty: number; value: number } | null }>(
      `select quantity::text as quantity, value_minor::text as value_minor, layers, last_receipt from stock_values where item_id = $1::uuid for update`,
      [itemId],
    );
    const r = rows[0];
    const s: StockState = r ? { qty: milliOf(r.quantity), value: Number(r.value_minor), layers: r.layers, last: r.last_receipt } : emptyStock();
    this.states.set(itemId, s);
    return s;
  }

  private bump(itemId: string, locationId: string, batch: string | null, qty: number) {
    const k = `${itemId}|${locationId}`;
    this.delta.set(k, (this.delta.get(k) ?? 0) + qty);
    if (batch !== null) this.delta.set(`${k}|${batch}`, (this.delta.get(`${k}|${batch}`) ?? 0) + qty);
  }

  /** On hand at a place (in one batch, if given), counting what this run has already moved. */
  async onHand(itemId: string, locationId: string, batch?: string): Promise<number> {
    const { rows } = await this.sql.query<{ q: string }>(
      `select coalesce(sum(quantity), 0)::text as q from stock_movements where item_id = $1::uuid and location_id = $2::uuid and ($3::text is null or batch = $3)`,
      [itemId, locationId, batch ?? null],
    );
    return milliOf(rows[0]!.q) + (this.delta.get(batch === undefined ? `${itemId}|${locationId}` : `${itemId}|${locationId}|${batch}`) ?? 0);
  }

  private add(m: PendingMove) {
    this.moves.push(m);
    this.bump(m.itemId, m.locationId, m.batch, m.qty);
    if (m.serial) this.usedSerials.add(`${m.itemId}|${m.serial}`);
  }

  /** What `qty` of an item is worth at today's cost, before anything in this run moves it further. */
  async costOf(item: StockItem, qty: number): Promise<number> {
    return valueAtCost(await this.state(item.id), qty);
  }

  /**
   * Goods in, at `value`: Dr the item's inventory account, Cr `credit`. Answers what it kept of the
   * batch, expiry date and serial numbers it was given: each only where the item tracks it, checked.
   */
  async goodsIn(item: StockItem, locationId: string, qty: number, value: number, o: {
    kind: string; credit: string; receipt?: boolean; batch?: unknown; expiresOn?: unknown; serials?: unknown; memo?: string;
  }) {
    if (item.kind !== 'stocked') throw badRequest('NOT_STOCKED', `${item.name} is not kept in stock`);
    const batch = item.trackBatches ? cleanBatch(o.batch) : null;
    if (item.trackBatches && !batch) throw badRequest('BATCH_REQUIRED', `${item.name}: enter the batch number`);
    const expiresOn = item.trackExpiry ? assertDate(o.expiresOn, `${item.name} expiry date`) : null;
    let serials: string[] | null = null;
    if (item.trackSerials) {
      serials = cleanSerials(o.serials, item.name) ?? [];
      if (qty % 1000 !== 0 || serials.length !== qty / 1000) throw badRequest('SERIALS_REQUIRED', `${item.name}: give one serial number for each unit`);
      const { rows } = await this.sql.query<{ serial: string }>(
        `select serial from stock_movements where item_id = $1::uuid and serial = any($2::text[]) group by serial having sum(quantity) > 0`,
        [item.id, serials],
      );
      const clash = rows[0]?.serial ?? serials.find((s) => this.usedSerials.has(`${item.id}|${s}`));
      if (clash) throw conflict('SERIAL_IN_STOCK', `${item.name}: serial number ${clash} is already in stock`);
    }
    const r = stockIn(await this.state(item.id), this.config.valuation, qty, value, { receipt: o.receipt });
    this.states.set(item.id, r.state);
    this.legs.push({ debit: item.inventoryAccount!, credit: o.credit, amount: value, memo: o.memo ?? item.name });
    // Units that fill a gap left by selling with nothing on hand now have a real cost (ledger stock.ts).
    this.legs.push({ debit: item.costAccount!, credit: item.inventoryAccount!, amount: r.trueUp, memo: `${item.name}: cost of goods sold before they were received` });
    const total = value - r.trueUp;
    if (serials) {
      const each = allocate(total, serials.map(() => 1));
      serials.forEach((serial, n) => this.add({ itemId: item.id, locationId, kind: o.kind, qty: 1000, value: each[n]!, batch: null, expiresOn: null, serial }));
    } else {
      this.add({ itemId: item.id, locationId, kind: o.kind, qty, value: total, batch, expiresOn, serial: null });
    }
    return { value: total, batch, expiresOn, serials };
  }

  /** Goods out, at cost: Dr `debit`, Cr the item's inventory account. Batches go earliest expiry first unless one is named. */
  async goodsOut(item: StockItem, location: { id: string; name: string }, qty: number, o: { kind: string; debit: string; batch?: unknown; serials?: unknown; memo?: string }) {
    if (item.kind !== 'stocked') throw badRequest('NOT_STOCKED', `${item.name} is not kept in stock`);
    const short = (have: number, what = item.name) =>
      conflict('NOT_ENOUGH_STOCK', `There ${have === 1000 ? 'is' : 'are'} only ${fromMilli(Math.max(0, have))} of ${what} at ${location.name}`);
    const rows: { qty: number; batch: string | null; expiresOn: string | null; serial: string | null }[] = [];
    if (item.trackSerials) {
      if (qty % 1000 !== 0) throw badRequest('INVALID_QUANTITY', `${item.name} is tracked by serial number, so it moves in whole units`);
      const n = qty / 1000;
      const { rows: inStock } = await this.sql.query<{ serial: string }>(
        `select serial from stock_movements where item_id = $1::uuid and location_id = $2::uuid and serial is not null
          group by serial having sum(quantity) > 0 order by min(created_at), serial`,
        [item.id, location.id],
      );
      const free = inStock.map((s) => s.serial).filter((s) => !this.usedSerials.has(`${item.id}|${s}`));
      const named = cleanSerials(o.serials, item.name);
      if (named) {
        if (named.length !== n) throw badRequest('SERIALS_REQUIRED', `${item.name}: give one serial number for each unit`);
        const missing = named.find((s) => !free.includes(s));
        if (missing) throw conflict('SERIAL_NOT_THERE', `${item.name}: serial number ${missing} is not at ${location.name}`);
      } else if (free.length < n) {
        throw short(free.length * 1000);
      }
      for (const serial of named ?? free.slice(0, n)) rows.push({ qty: 1000, batch: null, expiresOn: null, serial });
    } else {
      const have = await this.onHand(item.id, location.id);
      if (have < qty && !this.config.allowNegative) throw short(have);
      const batch = item.trackBatches ? cleanBatch(o.batch) : null;
      if (batch) {
        const inBatch = await this.onHand(item.id, location.id, batch);
        if (inBatch < qty && !this.config.allowNegative) throw short(inBatch, `${item.name} batch ${batch}`);
        const { rows: exp } = await this.sql.query<{ d: string | null }>(
          `select max(expires_on)::text as d from stock_movements where item_id = $1::uuid and batch = $2`, [item.id, batch]);
        rows.push({ qty, batch, expiresOn: exp[0]?.d ?? null, serial: null });
      } else if (item.trackBatches) {
        const { rows: lots } = await this.sql.query<{ batch: string; expires_on: string | null; q: string }>(
          `select batch, max(expires_on)::text as expires_on, sum(quantity)::text as q from stock_movements
            where item_id = $1::uuid and location_id = $2::uuid and batch is not null group by batch
            order by max(expires_on) nulls last, min(created_at), batch`,
          [item.id, location.id],
        );
        let left = qty;
        for (const lot of lots) {
          const there = milliOf(lot.q) + (this.delta.get(`${item.id}|${location.id}|${lot.batch}`) ?? 0);
          if (there <= 0 || left === 0) continue;
          const take = Math.min(there, left);
          rows.push({ qty: take, batch: lot.batch, expiresOn: lot.expires_on, serial: null });
          left -= take;
        }
        // Only where the company allows stock below zero: the rest has no batch to come from.
        if (left > 0) rows.push({ qty: left, batch: null, expiresOn: null, serial: null });
      } else {
        rows.push({ qty, batch: null, expiresOn: null, serial: null });
      }
    }
    const r = stockOut(await this.state(item.id), this.config.valuation, qty);
    this.states.set(item.id, r.state);
    this.legs.push({ debit: o.debit, credit: item.inventoryAccount!, amount: r.cost, memo: o.memo ?? item.name });
    const each = allocate(r.cost, rows.map((x) => x.qty));
    rows.forEach((x, n) => this.add({ itemId: item.id, locationId: location.id, kind: o.kind, qty: -x.qty, value: -each[n]!, batch: x.batch, expiresOn: x.expiresOn, serial: x.serial }));
    return { cost: r.cost, serials: rows.flatMap((x) => (x.serial ? [x.serial] : [])) };
  }

  /** The same goods from one place to another: quantities only, no value moves. */
  async transfer(item: StockItem, from: { id: string; name: string }, to: { id: string; name: string }, qty: number, o: { batch?: unknown; serials?: unknown }) {
    const before = this.moves.length;
    const state = await this.state(item.id);
    await this.goodsOut(item, from, qty, { kind: 'transferred', debit: item.inventoryAccount!, ...o });
    // Undo the valuation: nothing left the company.
    this.states.set(item.id, state);
    this.legs.pop();
    for (const m of this.moves.slice(before)) {
      m.value = 0;
      this.add({ ...m, locationId: to.id, qty: -m.qty });
    }
  }

  get empty() {
    return this.moves.length === 0;
  }

  /** Post the entry (if any value moved), then write the movements and each item's new value. */
  async commit(args: { sourceType: 'opening' | 'goods_receipt' | 'invoice' | 'credit_note' | 'transfer' | 'count'; sourceId: string; date: string; memo: string }): Promise<string | null> {
    if (this.moves.length === 0) return null;
    const { sql, deps, actor } = this;
    const ledger = await ledgerFor(sql, actor.companyId);
    const locked = ledger.periodLockedThrough;
    if (locked && args.date <= locked) throw unprocessable('PERIOD_LOCKED', `The books are locked through ${locked}, so stock can’t move on ${args.date}`);
    const entry = stockEntry({ id: args.sourceId, date: args.date, memo: args.memo, legs: this.legs, preparedBy: actor.userId });
    const entryId = entry ? await postEntry(sql, deps, ledger, actor, entry) : null;
    try {
      for (const [itemId, s] of this.states) {
        await sql.query(
          `insert into stock_values (company_id, item_id, quantity, value_minor, layers, last_receipt, updated_at)
           values ($1::uuid, $2::uuid, $3::numeric, $4::bigint, $5::jsonb, $6::jsonb, now())
           on conflict (company_id, item_id) do update set quantity = excluded.quantity, value_minor = excluded.value_minor, layers = excluded.layers,
             last_receipt = excluded.last_receipt, updated_at = excluded.updated_at`,
          [actor.companyId, itemId, qtyText(s.qty), s.value, JSON.stringify(s.layers), s.last ? JSON.stringify(s.last) : null],
        );
      }
      for (const m of this.moves) {
        await sql.query(
          `insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, batch, expires_on, serial, source_type, source_id,
                                        journal_entry_id, moved_on, created_by)
           values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::numeric, $7::bigint, $8, $9::date, $10, $11, $12::uuid, $13::uuid, $14::date, $15::uuid)`,
          [deps.newId(), actor.companyId, m.itemId, m.locationId, m.kind, qtyText(m.qty), m.value, m.batch, m.expiresOn, m.serial, args.sourceType, args.sourceId,
            m.value === 0 ? null : entryId, args.date, actor.userId],
        );
      }
    } catch (err) {
      if (pgCode(err) === '23514') throw conflict('NOT_ENOUGH_STOCK', 'There isn’t enough stock there for that.');
      throw err;
    }
    return entryId;
  }
}

async function stockedItem(sql: Sql, id: unknown, label: string): Promise<StockItem> {
  const item = await itemById(sql, id);
  if (!item) throw badRequest('ITEM_REQUIRED', `${label}: choose the item`);
  if (item.kind !== 'stocked') throw badRequest('NOT_STOCKED', `${label}: ${item.name} is not kept in stock`);
  return item;
}

function moveDate(deps: Deps, value: unknown, label: string): string {
  const date = assertDate(value, label);
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', `${label} can’t be in the future`);
  return date;
}

function lineList<T>(input: unknown, max = 200): T[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > max) throw badRequest('INVALID_LINES', `Add between 1 and ${max} lines`);
  for (const [i, l] of input.entries()) if (!l || typeof l !== 'object') throw badRequest('INVALID_LINES', `Line ${i + 1} is not valid`);
  return input as T[];
}

/** Move goods between two of the company's locations. */
export async function transferStock(sql: Sql, deps: Deps, actor: Actor, input: { fromLocationId?: unknown; toLocationId?: unknown; date?: unknown; note?: unknown; lines?: unknown }) {
  assertCan(actor, 'inventory', 'create');
  const date = moveDate(deps, input?.date, 'Transfer date');
  const note = optionalText(input?.note, 300, 'Note');
  const lines = lineList<{ itemId?: unknown; quantity?: unknown; batch?: unknown; serials?: unknown }>(input?.lines);
  await lockCompany(sql, actor.companyId);
  const from = await openLocation(sql, input?.fromLocationId, 'From');
  const to = await openLocation(sql, input?.toLocationId, 'To');
  if (from.id === to.id) throw badRequest('SAME_LOCATION', 'Choose two different locations');
  const run = new StockRun(sql, deps, actor, await stockConfig(sql));
  const moved: { item: string; quantity: number }[] = [];
  for (const [i, l] of lines.entries()) {
    const item = await stockedItem(sql, l.itemId, `Line ${i + 1}`);
    const qty = assertQty(l.quantity, `Line ${i + 1} quantity`);
    await run.transfer(item, from, to, qty, { batch: l.batch, serials: l.serials });
    moved.push({ item: item.name, quantity: fromMilli(qty) });
  }
  const id = deps.newId();
  await run.commit({ sourceType: 'transfer', sourceId: id, date, memo: `Stock moved from ${from.name} to ${to.name}` });
  await audit(sql, actor, 'stock.transferred', 'stock_transfer', id, { from: from.name, to: to.name, date, note, lines: moved });
  return { id, from: from.name, to: to.name, date, lines: moved };
}

/**
 * Stock the company already held when it started using Axyon: Dr inventory, Cr opening balance
 * equity. The owner alone, as with every opening balance.
 */
export async function openingStock(sql: Sql, deps: Deps, actor: Actor, input: { date?: unknown; lines?: unknown }) {
  // Checked first, like every permission; the module must be on (the owner's inventory grants are live).
  if (!actor.isOwner || !actor.can('inventory', 'edit')) throw forbidden('Only the company owner can bring in opening stock.');
  const date = moveDate(deps, input?.date, 'Opening date');
  const lines = lineList<{ itemId?: unknown; locationId?: unknown; quantity?: unknown; unitCost?: unknown; batch?: unknown; expiresOn?: unknown; serials?: unknown }>(input?.lines);
  await lockCompany(sql, actor.companyId);
  const run = new StockRun(sql, deps, actor, await stockConfig(sql));
  let value = 0;
  for (const [i, l] of lines.entries()) {
    const item = await stockedItem(sql, l.itemId, `Line ${i + 1}`);
    const at = await openLocation(sql, l.locationId, `Line ${i + 1}`);
    const qty = assertQty(l.quantity, `Line ${i + 1} quantity`);
    const v = lineValue(qty, assertAmount(l.unitCost, `Line ${i + 1} cost`, true));
    await run.goodsIn(item, at.id, qty, v, { kind: 'opening', credit: OPENING_EQUITY, receipt: true, batch: l.batch, expiresOn: l.expiresOn, serials: l.serials });
    value += v;
  }
  const id = deps.newId();
  await run.commit({ sourceType: 'opening', sourceId: id, date, memo: 'Opening stock' });
  await audit(sql, actor, 'stock.opening_recorded', 'stock_opening', id, { date, lines: lines.length, value });
  return { id, date, lines: lines.length, value };
}

// ---------------------------------------------------------------- sales

interface SaleLine { description: string; quantity?: number; itemId?: string; locationId?: string; location?: string; serials?: string[]; detail?: string }

/** What a document prints under a line of goods, as the company chose (stock settings). Nothing chosen: nothing printed. */
export function goodsDetail(config: Pick<StockConfig, 'invoiceSerials' | 'invoiceLocation'>, goods: { serials?: string[]; location?: string }): string | undefined {
  const parts: string[] = [];
  if (config.invoiceSerials && goods.serials?.length) parts.push(`Serial number${goods.serials.length === 1 ? '' : 's'}: ${goods.serials.join(', ')}`);
  if (config.invoiceLocation && goods.location) parts.push(`From ${goods.location}`);
  return parts.length ? parts.join('\n') : undefined;
}

/**
 * Issuing an invoice takes its stocked items out of stock, at cost: Dr cost of sales, Cr inventory.
 * Each line says where its goods leave from (left out: the invoice's location, or the main one) and,
 * for items kept by serial number, which ones (left out: the oldest there). Lines without an item, and
 * items that aren't stocked, move nothing.
 *
 * Works out the movements and answers the lines as the invoice keeps them, with the place and the
 * serial numbers on each. Nothing is written until `commit`, which goes after the invoice's own row.
 * Call both inside the invoice's transaction, with the company lock held.
 */
export async function planStockForInvoice<L extends SaleLine>(
  sql: Sql, deps: Deps, actor: Actor, number: string, lines: L[], input: { stockLocationId?: unknown; serials?: unknown }[], locationId: unknown,
): Promise<{ lines: L[]; commit: (invoice: { id: string; date: string }) => Promise<void> }> {
  const chosen = (i: number) => {
    const g = input[i];
    const place = g?.stockLocationId === undefined || g.stockLocationId === null || g.stockLocationId === '' ? null : g.stockLocationId;
    const serials = g?.serials === undefined || g.serials === null || (Array.isArray(g.serials) && g.serials.length === 0) ? null : g.serials;
    return { place, serials };
  };
  const nothing = { lines, commit: async () => undefined };
  if (!lines.some((l, i) => l.itemId || chosen(i).serials)) return nothing;
  const config = await stockConfig(sql);
  const run = new StockRun(sql, deps, actor, config);
  let usual: { id: string; name: string } | null = null;
  const kept: L[] = [];
  for (const [i, l] of lines.entries()) {
    const { place, serials } = chosen(i);
    const item = l.itemId ? await itemById(sql, l.itemId) : null;
    if (l.itemId && !item) throw badRequest('INVALID_LINES', `Line ${i + 1}: that item is not in your list`);
    if (serials && !(config.enabled && item?.kind === 'stocked' && item.trackSerials)) {
      throw badRequest('INVALID_SERIALS', `Line ${i + 1}: serial numbers go with an item kept in stock by serial number`);
    }
    if (!item || item.kind !== 'stocked' || !config.enabled) {
      kept.push(l);
      continue;
    }
    const qty = toMilli(l.quantity);
    if (qty === null || qty <= 0) throw badRequest('INVALID_QUANTITY', `Line ${i + 1}: enter how many ${item.name} are being sold, with a price each`);
    const from = place !== null
      ? await openLocation(sql, place, `Line ${i + 1}, sold from`)
      : (usual ??= locationId === undefined || locationId === null ? await mainLocation(sql) : await openLocation(sql, locationId, 'Sold from'));
    const out = await run.goodsOut(item, from, qty, { kind: 'sold', debit: item.costAccount!, serials: serials ?? undefined, memo: `${item.name} on ${number}` });
    const goods = { locationId: from.id, location: from.name, ...(out.serials.length ? { serials: out.serials } : {}) };
    const detail = goodsDetail(config, goods);
    kept.push({ ...l, ...goods, ...(detail ? { detail } : {}) });
  }
  return {
    lines: kept,
    commit: async (invoice) => {
      await run.commit({ sourceType: 'invoice', sourceId: invoice.id, date: invoice.date, memo: `Cost of goods on ${number}` });
    },
  };
}

/**
 * Goods coming back on a credit note: back into stock at what they went out at (Dr inventory, Cr cost
 * of sales), to where they were sold from, in the batch or with the serial number they left with.
 * `returns` names invoice lines and quantities, and the serial numbers where the item is kept by them;
 * never more than the invoice sold and has not had back. As with a sale, nothing is written until
 * `commit`; `back` says which serial numbers come back on each invoice line, for the credit note.
 */
export async function planReturnForCreditNote(
  sql: Sql, deps: Deps, actor: Actor, number: string, invoice: { id: string; number: string; lines: SaleLine[] }, returns: unknown,
): Promise<{ config: StockConfig | null; back: Map<number, string[]>; commit: (note: { id: string; date: string }) => Promise<void> }> {
  const back = new Map<number, string[]>();
  if (returns === undefined || returns === null || (Array.isArray(returns) && returns.length === 0)) return { config: null, back, commit: async () => undefined };
  const picks = lineList<{ line?: unknown; quantity?: unknown; serials?: unknown }>(returns);
  const config = await stockConfig(sql);
  if (!config.enabled) throw badRequest('STOCK_OFF', 'This company doesn’t keep stock, so nothing can be returned to it');
  const run = new StockRun(sql, deps, actor, config);

  // What this invoice took out, and what earlier credit notes brought back, by place, batch and serial.
  interface Lot { location_id: string; batch: string | null; serial: string | null; expires_on: string | null; out: number; left: number; cost: number }
  const items = new Map<string, { item: StockItem; lots: Lot[] }>();
  const soldOf = async (itemId: string) => {
    const known = items.get(itemId);
    if (known) return known;
    const item = await stockedItem(sql, itemId, invoice.number);
    const { rows } = await sql.query<{ location_id: string; batch: string | null; serial: string | null; expires_on: string | null; out: string; back: string; cost: string }>(
      `select m.location_id, m.batch, m.serial, max(m.expires_on)::text as expires_on,
              (-sum(m.quantity) filter (where m.kind = 'sold'))::text as out,
              coalesce(sum(m.quantity) filter (where m.kind = 'returned'), 0)::text as back,
              (-sum(m.value_minor) filter (where m.kind = 'sold'))::text as cost
         from stock_movements m
        where m.item_id = $1::uuid
          and ((m.source_type = 'invoice' and m.source_id = $2::uuid)
            or (m.source_type = 'credit_note' and m.source_id in (select c.id from credit_notes c where c.invoice_id = $2::uuid)))
        group by m.location_id, m.batch, m.serial
       having sum(m.quantity) filter (where m.kind = 'sold') is not null
        order by min(m.created_at), m.batch, m.serial`,
      [itemId, invoice.id],
    );
    const sold = { item, lots: rows.map((r) => ({ ...r, out: milliOf(r.out), left: milliOf(r.out) - milliOf(r.back), cost: Number(r.cost) })) };
    items.set(itemId, sold);
    return sold;
  };

  for (const [i, p] of picks.entries()) {
    const index = Number.isInteger(p.line) ? (p.line as number) : -1;
    const line = invoice.lines[index];
    if (!line?.itemId) throw badRequest('INVALID_RETURN', `Return ${i + 1} does not match a line with goods on ${invoice.number}`);
    const qty = assertQty(p.quantity, `Return ${i + 1} quantity`);
    const { item, lots } = await soldOf(line.itemId);
    // The line's own goods: from its place, with its serial numbers. An invoice from before lines kept them has them all.
    const mine = lots.filter((l) => l.left > 0 && (!line.locationId || l.location_id === line.locationId) && (!line.serials || (l.serial !== null && line.serials.includes(l.serial))));
    const canReturn = mine.reduce((t, l) => t + l.left, 0);
    if (qty > canReturn) {
      throw badRequest('INVALID_RETURN', canReturn > 0
        ? `Only ${fromMilli(canReturn)} of ${item.name} can still come back on ${invoice.number}`
        : `${invoice.number} has no ${item.name} left to return`);
    }
    let from = mine;
    if (item.trackSerials) {
      const named = p.serials === undefined || p.serials === null ? null : cleanSerials(p.serials, item.name);
      if (named) {
        if (qty !== named.length * 1000) throw badRequest('SERIALS_REQUIRED', `${item.name}: give one serial number for each unit coming back`);
        const other = named.find((s) => !mine.some((l) => l.serial === s));
        if (other) throw conflict('SERIAL_NOT_SOLD', `${item.name}: serial number ${other} is not one ${invoice.number} still has out`);
        from = mine.filter((l) => named.includes(l.serial!));
      } else if (qty !== canReturn) {
        throw badRequest('SERIALS_REQUIRED', `${item.name}: say which serial numbers are coming back`);
      }
      back.set(index, [...(back.get(index) ?? []), ...from.map((l) => l.serial!)]);
    } else if (p.serials !== undefined && p.serials !== null && !(Array.isArray(p.serials) && p.serials.length === 0)) {
      throw badRequest('INVALID_SERIALS', `${item.name} is not kept by serial number`);
    }
    let left = qty;
    for (const lot of from) {
      if (left === 0) break;
      const take = Math.min(left, lot.left);
      await run.goodsIn(item, lot.location_id, take, share(lot.cost, take, lot.out), {
        kind: 'returned', credit: item.costAccount!, batch: lot.batch, expiresOn: lot.expires_on, serials: lot.serial ? [lot.serial] : undefined,
        memo: `${item.name} returned on ${number}`,
      });
      lot.left -= take;
      left -= take;
    }
  }
  return {
    config,
    back,
    commit: async (note) => {
      await run.commit({ sourceType: 'credit_note', sourceId: note.id, date: note.date, memo: `Goods returned on ${number}` });
    },
  };
}

/**
 * What an invoice took out of stock and how much of it credit notes have brought back: by item, by
 * the place it left from, and by serial number. Quantities only.
 */
export async function goodsOnInvoice(sql: Sql, invoiceId: string) {
  const { rows } = await sql.query<{ item_id: string; name: string; unit: string | null; location_id: string; location: string; serial: string | null; sold: string; back: string }>(
    `select m.item_id, i.name, i.unit, m.location_id, p.name as location, m.serial, (-sum(m.quantity) filter (where m.kind = 'sold'))::text as sold,
            coalesce(sum(m.quantity) filter (where m.kind = 'returned'), 0)::text as back
       from stock_movements m join catalogue_items i on i.id = m.item_id join stock_locations p on p.id = m.location_id
      where (m.source_type = 'invoice' and m.source_id = $1::uuid)
         or (m.source_type = 'credit_note' and m.source_id in (select c.id from credit_notes c where c.invoice_id = $1::uuid))
      group by m.item_id, i.name, i.unit, m.location_id, p.name, m.serial having sum(m.quantity) filter (where m.kind = 'sold') is not null
      order by i.name, p.name, m.serial`,
    [invoiceId],
  );
  interface Place { locationId: string; name: string; sold: number; returned: number; serials: { serial: string; returned: boolean }[] }
  const items = new Map<string, { itemId: string; name: string; unit: string | null; sold: number; returned: number; places: Place[] }>();
  for (const r of rows) {
    const item = items.get(r.item_id) ?? { itemId: r.item_id, name: r.name, unit: r.unit, sold: 0, returned: 0, places: [] };
    items.set(r.item_id, item);
    let place = item.places.find((p) => p.locationId === r.location_id);
    if (!place) item.places.push((place = { locationId: r.location_id, name: r.location, sold: 0, returned: 0, serials: [] }));
    // Added up in thousandths and turned into units at the end, so 0.1 and 0.2 make 0.3.
    item.sold += milliOf(r.sold);
    item.returned += milliOf(r.back);
    place.sold += milliOf(r.sold);
    place.returned += milliOf(r.back);
    if (r.serial) place.serials.push({ serial: r.serial, returned: milliOf(r.back) > 0 });
  }
  return [...items.values()].map((i) => ({
    ...i, sold: fromMilli(i.sold), returned: fromMilli(i.returned),
    places: i.places.map((p) => ({ ...p, sold: fromMilli(p.sold), returned: fromMilli(p.returned) })),
  }));
}

/** The most serial numbers one place offers in the invoice editor. */
const SERIALS_OFFERED = 500;

/**
 * For the invoice editor, for people who issue invoices: where one item can leave from, how many are
 * there, and the serial numbers there if it is kept by them. Places and quantities; no costs or values.
 */
export async function goodsForInvoice(sql: Sql, actor: Actor, itemId: unknown) {
  assertCan(actor, 'invoices', 'create');
  const config = await stockConfig(sql);
  const print = { serials: config.invoiceSerials, location: config.invoiceLocation };
  const item = config.enabled ? await itemById(sql, itemId) : null;
  if (!item || item.kind !== 'stocked') return { stocked: false, trackSerials: false, unit: null, places: [], print };
  const { rows: places } = await sql.query<{ id: string; name: string; is_default: boolean; q: string }>(
    `select l.id, l.name, l.is_default, coalesce((select sum(m.quantity) from stock_movements m where m.location_id = l.id and m.item_id = $1::uuid), 0)::text as q
       from stock_locations l where l.active order by l.is_default desc, lower(l.name)`,
    [item.id],
  );
  const { rows: serials } = item.trackSerials
    ? await sql.query<{ location_id: string; serial: string }>(
      `select location_id, serial from (
         select m.location_id, m.serial, row_number() over (partition by m.location_id order by min(m.created_at), m.serial) as n
           from stock_movements m where m.item_id = $1::uuid and m.serial is not null group by m.location_id, m.serial having sum(m.quantity) > 0) x
        where n <= $2::int order by n`,
      [item.id, SERIALS_OFFERED],
    )
    : { rows: [] };
  return {
    stocked: true, trackSerials: item.trackSerials, unit: item.unit,
    places: places.map((p) => ({
      id: p.id, name: p.name, main: p.is_default, onHand: fromMilli(milliOf(p.q)), serials: serials.filter((x) => x.location_id === p.id).map((x) => x.serial),
    })),
    print,
  };
}

// ----------------------------------------------------- counts and adjustments

interface CountLine {
  itemId: string; batch: string | null; serial: string | null; expiresOn?: string | null;
  /** Units: what Axyon held, what was counted, the difference; cents: the difference at cost. */
  expected: number | null; counted: number | null; difference: number; value: number;
}
interface CountRow {
  id: string; number: string; kind: 'count' | 'adjustment'; location_id: string; location_name: string; status: string; counted_on: string; reason: string | null;
  lines: CountLine[]; value_minor: string; net_value_minor: string; created_by: string; created_by_name: string | null; created_at: string;
  /** Everyone who has changed the draft, and who handed it in: the database keeps both (guard_stock_count). */
  changers: string[]; changed_by_names: string[]; submitted_by: string | null; submitted_by_name: string | null;
  submitted_at: string | null; decided_by: string | null; decided_by_name: string | null; decided_at: string | null; decision_note: string | null;
}
const COUNT_SELECT = `select c.id, c.number, c.kind, c.location_id, l.name as location_name, c.status, c.counted_on::text as counted_on, c.reason, c.lines,
    c.value_minor::text as value_minor, c.net_value_minor::text as net_value_minor, c.created_by, u.display_name as created_by_name, c.created_at::text as created_at,
    c.changers::text[] as changers, ${changerNames('c')} as changed_by_names, c.submitted_by, sb.display_name as submitted_by_name,
    c.submitted_at::text as submitted_at, c.decided_by, d.display_name as decided_by_name, c.decided_at::text as decided_at, c.decision_note
  from stock_counts c join stock_locations l on l.id = c.location_id left join users u on u.id = c.created_by left join users d on d.id = c.decided_by
  left join users sb on sb.id = c.submitted_by`;

/**
 * Started the count, changed the draft at any point, or handed it in: one of the people who
 * counted. Above the stock adjustment limit none of them approves it (the owner excepted).
 */
const countedBy = (r: CountRow, actor: Actor) => [r.created_by, r.submitted_by, ...r.changers].includes(actor.userId);

async function countOut(sql: Sql, actor: Actor, r: CountRow, withLines: boolean, limit: number) {
  const money = seesStockMoney(actor);
  const value = Number(r.value_minor);
  const mine = countedBy(r, actor);
  const overLimit = value > limit;
  const name = (n: string | null) => n ?? 'Someone who has left';
  let lines: unknown[] | undefined;
  if (withLines) {
    const { rows: names } = await sql.query<{ id: string; name: string; sku: string | null; unit: string | null }>(
      `select id, name, sku, unit from catalogue_items where id = any($1::uuid[])`, [[...new Set(r.lines.map((l) => l.itemId))]]);
    const byId = new Map(names.map((n) => [n.id, n]));
    lines = r.lines.map((l) => ({
      itemId: l.itemId, item: byId.get(l.itemId)?.name ?? 'An item', sku: byId.get(l.itemId)?.sku ?? null, unit: byId.get(l.itemId)?.unit ?? null,
      batch: l.batch, serial: l.serial, expiresOn: l.expiresOn ?? null, expected: l.expected, counted: l.counted, difference: l.difference,
      ...(money ? { value: l.value } : {}),
    }));
  }
  return {
    id: r.id, number: r.number, kind: r.kind, locationId: r.location_id, location: r.location_name, status: r.status, date: r.counted_on, reason: r.reason,
    countedBy: name(r.created_by_name), mine, submittedAt: r.submitted_at,
    /** Everyone other than the starter who has changed the draft; and who handed it in, when that is not the starter. */
    changedBy: r.changed_by_names,
    handedInBy: r.submitted_by === null || r.submitted_by === r.created_by ? null : name(r.submitted_by_name),
    decidedBy: r.decided_by ? (r.decided_by_name ?? 'Someone who has left') : null, decidedAt: r.decided_at, note: r.decision_note,
    differences: r.lines.filter((l) => l.difference !== 0).length, lineCount: r.lines.length,
    ...(money ? { value, netValue: Number(r.net_value_minor) } : {}),
    /** Above the company's stock adjustment limit: someone who didn't start it, change it or hand it in approves (the owner excepted). */
    overLimit,
    canEdit: r.status === 'draft' && actor.can('inventory', 'create'),
    canDecide: r.status === 'submitted' && actor.can('inventory', 'approve') && (!overLimit || !mine || actor.isOwner),
    ...(lines ? { lines } : {}),
  };
}

async function countRow(sql: Sql, id: string, forUpdate = false): Promise<CountRow> {
  if (!isUuid(id)) throw notFound('Count');
  const { rows } = await sql.query<CountRow>(`${COUNT_SELECT} where c.id = $1::uuid${forUpdate ? ' for update of c' : ''}`, [id]);
  if (!rows[0]) throw notFound('Count');
  return rows[0];
}

export async function listCounts(sql: Sql, actor: Actor) {
  assertCan(actor, 'inventory', 'view');
  const { rows } = await sql.query<CountRow>(`${COUNT_SELECT} order by c.created_at desc limit 200`);
  const limit = await approvalLimit(sql, 'stock_adjustment');
  const counts = [];
  for (const r of rows) counts.push(await countOut(sql, actor, r, false, limit));
  return { counts, limit, canStart: actor.can('inventory', 'create'), canApprove: actor.can('inventory', 'approve') };
}

export async function getCount(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'inventory', 'view');
  return countOut(sql, actor, await countRow(sql, id), true, await approvalLimit(sql, 'stock_adjustment'));
}

/** What is held at a location, by item and (where tracked) batch or serial number. */
async function heldAt(sql: Sql, locationId: string, itemIds: string[] | null) {
  const { rows } = await sql.query<{ item_id: string; batch: string | null; serial: string | null; expires_on: string | null; qty: string }>(
    `select m.item_id, m.batch, m.serial, max(m.expires_on)::text as expires_on, sum(m.quantity)::text as qty
       from stock_movements m where m.location_id = $1::uuid and ($2::uuid[] is null or m.item_id = any($2::uuid[]))
      group by m.item_id, m.batch, m.serial`,
    [locationId, itemIds],
  );
  return rows.map((r) => ({ itemId: r.item_id, batch: r.batch, serial: r.serial, expiresOn: r.expires_on, qty: milliOf(r.qty) }));
}
const lineKey = (l: { itemId: string; batch?: string | null; serial?: string | null }) => `${l.itemId}|${l.batch ?? ''}|${l.serial ?? ''}`;

/** The next number for a count, a purchase order or a goods received note: CNT-2026-0001 and so on, by year. */
export async function nextStockNumber(sql: Sql, table: 'stock_counts' | 'purchase_orders' | 'goods_receipts', prefix: 'CNT' | 'PO' | 'GRN', date: string) {
  const year = date.slice(0, 4);
  const { rows } = await sql.query<{ n: number }>(
    `select coalesce(max(substring(number from '^${prefix}-[0-9]{4}-([0-9]+)$')::int), 0)::int as n from ${table} where number like $1`,
    [`${prefix}-${year}-%`],
  );
  return `${prefix}-${year}-${String(rows[0]!.n + 1).padStart(4, '0')}`;
}

/**
 * Start a stock count at one location (every stocked item held there, or the items named), or an
 * adjustment (damage, loss, a find): a draft, to be filled in, submitted and approved.
 */
export async function startCount(sql: Sql, deps: Deps, actor: Actor, input: { kind?: unknown; locationId?: unknown; date?: unknown; reason?: unknown; itemIds?: unknown }) {
  assertCan(actor, 'inventory', 'create');
  const kind = input?.kind === 'adjustment' ? 'adjustment' : input?.kind === undefined || input?.kind === 'count' ? 'count' : null;
  if (!kind) throw badRequest('INVALID_KIND', 'Start a count or an adjustment');
  const date = moveDate(deps, input?.date ?? kenyaDate(deps.now()), 'Count date');
  const reason = optionalText(input?.reason, 300, 'Reason');
  if (kind === 'adjustment' && (!reason || reason.length < 3)) throw badRequest('REASON_REQUIRED', 'Say why the stock is being adjusted');
  let itemIds: string[] | null = null;
  if (input?.itemIds !== undefined && input.itemIds !== null) {
    if (!Array.isArray(input.itemIds) || input.itemIds.length > 500 || !input.itemIds.every(isUuid)) throw badRequest('INVALID_ITEMS', 'Choose the items to count');
    itemIds = input.itemIds as string[];
  }
  await lockCompany(sql, actor.companyId);
  const at = await openLocation(sql, input?.locationId, 'Location');
  const lines: CountLine[] = [];
  if (kind === 'count') {
    const held = (await heldAt(sql, at.id, itemIds)).filter((h) => h.qty !== 0);
    const { rows: stocked } = await sql.query<{ id: string; track_batches: boolean; track_serials: boolean }>(
      `select id, track_batches, track_serials from catalogue_items where kind = 'stocked' and active and ($1::uuid[] is null or id = any($1::uuid[])) order by lower(name)`, [itemIds]);
    for (const s of stocked) {
      const mine = held.filter((h) => h.itemId === s.id && (s.track_batches ? h.batch !== null : s.track_serials ? h.serial !== null : true));
      if (mine.length) for (const h of mine) lines.push({ itemId: s.id, batch: h.batch, serial: h.serial, expiresOn: h.expiresOn, expected: fromMilli(h.qty), counted: null, difference: 0, value: 0 });
      // Tracked items with nothing held have no batch or serial to count: a find goes in as an adjustment.
      else if (!s.track_batches && !s.track_serials) lines.push({ itemId: s.id, batch: null, serial: null, expected: 0, counted: null, difference: 0, value: 0 });
    }
    if (lines.length === 0) throw badRequest('NOTHING_TO_COUNT', 'There are no stocked items to count there yet');
    if (lines.length > 500) throw badRequest('TOO_MANY_LINES', 'That is more than 500 lines: count part of the items at a time');
  }
  const id = deps.newId();
  const number = await nextStockNumber(sql, 'stock_counts', 'CNT', date);
  await sql.query(
    `insert into stock_counts (id, company_id, number, kind, location_id, counted_on, reason, lines, created_by) values ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6::date, $7, $8::jsonb, $9::uuid)`,
    [id, actor.companyId, number, kind, at.id, date, reason, JSON.stringify(lines), actor.userId],
  );
  await audit(sql, actor, 'stock.count_started', 'stock_count', id, { number, kind, location: at.name, lines: lines.length });
  return getCount(sql, actor, id);
}

/** Fill in a draft: what was counted on each line, or (an adjustment) the items and how much more or less. */
export async function saveCount(sql: Sql, deps: Deps, actor: Actor, id: string, input: { date?: unknown; reason?: unknown; lines?: unknown }) {
  assertCan(actor, 'inventory', 'create');
  const r = await countRow(sql, id, true);
  if (r.status !== 'draft') throw conflict('COUNT_CLOSED', `${r.number} has been submitted, so it can’t change`);
  const date = input?.date === undefined ? r.counted_on : moveDate(deps, input.date, 'Count date');
  const reason = input?.reason === undefined ? r.reason : optionalText(input.reason, 300, 'Reason');
  if (r.kind === 'adjustment' && (!reason || reason.length < 3)) throw badRequest('REASON_REQUIRED', 'Say why the stock is being adjusted');
  let lines = r.lines;
  if (input?.lines !== undefined) {
    const given = lineList<{ itemId?: unknown; batch?: unknown; serial?: unknown; expiresOn?: unknown; counted?: unknown; difference?: unknown }>(input.lines, 500);
    if (r.kind === 'count') {
      const byKey = new Map(r.lines.map((l) => [lineKey(l), l]));
      const next = new Map(byKey);
      for (const [i, g] of given.entries()) {
        const key = lineKey({ itemId: String(g.itemId), batch: cleanBatch(g.batch), serial: optionalText(g.serial, 80, 'Serial number') });
        const line = byKey.get(key);
        if (!line) throw badRequest('INVALID_LINES', `Line ${i + 1} is not on this count`);
        let counted: number | null = null;
        if (g.counted !== null && g.counted !== undefined && g.counted !== '') {
          const m = toMilli(g.counted);
          if (m === null || m < 0 || m > MAX_QTY || (line.serial && m > 1000)) throw badRequest('INVALID_QUANTITY', `Line ${i + 1}: the count must be zero or more${line.serial ? ' (0 or 1 for a serial number)' : ''}`);
          counted = fromMilli(m);
        }
        next.set(key, { ...line, counted });
      }
      lines = [...next.values()];
    } else {
      const seen = new Set<string>();
      lines = [];
      for (const [i, g] of given.entries()) {
        const item = await stockedItem(sql, g.itemId, `Line ${i + 1}`);
        const d = toMilli(g.difference);
        if (d === null || d === 0 || Math.abs(d) > MAX_QTY) throw badRequest('INVALID_QUANTITY', `Line ${i + 1}: say how many more or fewer, with at most three decimal places`);
        const batch = item.trackBatches ? cleanBatch(g.batch) : null;
        if (item.trackBatches && !batch) throw badRequest('BATCH_REQUIRED', `Line ${i + 1}: enter the batch number`);
        const serial = item.trackSerials ? optionalText(g.serial, 80, 'Serial number') : null;
        if (item.trackSerials && (!serial || Math.abs(d) !== 1000)) throw badRequest('SERIALS_REQUIRED', `Line ${i + 1}: ${item.name} is adjusted one serial number at a time`);
        const expiresOn = item.trackExpiry && d > 0 ? assertDate(g.expiresOn, `Line ${i + 1} expiry date`) : null;
        const line: CountLine = { itemId: item.id, batch, serial, expiresOn, expected: null, counted: null, difference: fromMilli(d), value: 0 };
        if (seen.has(lineKey(line))) throw badRequest('INVALID_LINES', `Line ${i + 1}: ${item.name} is listed twice`);
        seen.add(lineKey(line));
        lines.push(line);
      }
    }
  }
  await sql.query(`update stock_counts set counted_on = $2::date, reason = $3, lines = $4::jsonb where id = $1::uuid`, [id, date, reason, JSON.stringify(lines)]);
  return getCount(sql, actor, id);
}

/** Hand a count in: its differences are worked out against what Axyon holds now, at today's cost. */
export async function submitCount(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'inventory', 'create');
  await lockCompany(sql, actor.companyId);
  const r = await countRow(sql, id, true);
  if (r.status !== 'draft') throw conflict('COUNT_CLOSED', `${r.number} has already been submitted`);
  const run = new StockRun(sql, deps, actor, await stockConfig(sql));
  let lines: CountLine[];
  if (r.kind === 'count') {
    const counted = r.lines.filter((l) => l.counted !== null);
    if (counted.length === 0) throw badRequest('NOTHING_COUNTED', 'Enter what you counted first');
    const held = new Map((await heldAt(sql, r.location_id, null)).map((h) => [lineKey(h), h.qty]));
    lines = counted.map((l) => {
      const expected = held.get(lineKey(l)) ?? 0;
      return { ...l, expected: fromMilli(expected), difference: fromMilli(toMilli(l.counted)! - expected), value: 0 };
    });
  } else {
    if (r.lines.length === 0) throw badRequest('NOTHING_COUNTED', 'Add what is being adjusted first');
    lines = r.lines.map((l) => ({ ...l }));
  }
  for (const l of lines) {
    const d = toMilli(l.difference)!;
    if (d === 0) continue;
    const item = (await itemById(sql, l.itemId))!;
    l.value = Math.sign(d) * (await run.costOf(item, Math.abs(d)));
  }
  const value = lines.reduce((t, l) => t + Math.abs(l.value), 0);
  const net = lines.reduce((t, l) => t + l.value, 0);
  await sql.query(
    `update stock_counts set status = 'submitted', submitted_at = now(), lines = $2::jsonb, value_minor = $3::bigint, net_value_minor = $4::bigint where id = $1::uuid`,
    [id, JSON.stringify(lines), value, net],
  );
  await audit(sql, actor, 'stock.count_submitted', 'stock_count', id, { number: r.number, kind: r.kind, differences: lines.filter((l) => l.difference !== 0).length, value });
  return getCount(sql, actor, id);
}

export async function cancelCount(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'inventory', 'create');
  const r = await countRow(sql, id, true);
  if (r.status !== 'draft') throw conflict('COUNT_CLOSED', `${r.number} has been submitted: it can be approved or rejected, not cancelled`);
  await sql.query(`update stock_counts set status = 'cancelled' where id = $1::uuid`, [id]);
  await audit(sql, actor, 'stock.count_cancelled', 'stock_count', id, { number: r.number });
  return getCount(sql, actor, id);
}

/**
 * Approve a count (its differences move stock and post against stock adjustments) or reject it
 * (nothing moves). Above the company's stock adjustment limit, never the person who counted, the
 * owner excepted, as with journals.
 */
export async function decideCount(sql: Sql, deps: Deps, actor: Actor, id: string, input: { approve?: unknown; note?: unknown }) {
  assertCan(actor, 'inventory', 'approve');
  if (typeof input?.approve !== 'boolean') throw badRequest('INVALID_DECISION', 'Approve or reject');
  const note = optionalText(input.note, 300, 'Note');
  await lockCompany(sql, actor.companyId);
  const r = await countRow(sql, id, true);
  if (r.status !== 'submitted') throw conflict('NOT_SUBMITTED', r.status === 'draft' ? `${r.number} hasn’t been submitted yet` : `${r.number} has already been decided`);
  let entryId: string | null = null;
  if (input.approve) {
    const limit = await approvalLimit(sql, 'stock_adjustment');
    if (Number(r.value_minor) > limit && countedBy(r, actor) && !actor.isOwner) {
      throw forbidden(r.created_by === actor.userId
        ? `These differences are above the stock adjustment limit, and you counted them, so someone else must approve ${r.number}.`
        : `These differences are above the stock adjustment limit, and you changed or handed in ${r.number}, so someone else must approve it.`);
    }
    const run = new StockRun(sql, deps, actor, await stockConfig(sql));
    const at = { id: r.location_id, name: r.location_name };
    const kind = r.kind === 'count' ? 'counted' : 'adjusted';
    for (const l of r.lines) {
      const d = toMilli(l.difference)!;
      if (d === 0) continue;
      const item = (await itemById(sql, l.itemId))!;
      const memo = `${item.name}: ${r.kind === 'count' ? 'count' : 'adjustment'} ${r.number}`;
      if (d > 0) {
        await run.goodsIn(item, at.id, d, await run.costOf(item, d), { kind, credit: ACCOUNTS.stockAdjustments, batch: l.batch, expiresOn: l.expiresOn, serials: l.serial ? [l.serial] : undefined, memo });
      } else {
        await run.goodsOut(item, at, -d, { kind, debit: ACCOUNTS.stockAdjustments, batch: l.batch ?? undefined, serials: l.serial ? [l.serial] : undefined, memo });
      }
    }
    entryId = await run.commit({ sourceType: 'count', sourceId: id, date: r.counted_on, memo: `${r.kind === 'count' ? 'Stock count' : 'Stock adjustment'} ${r.number} at ${r.location_name}` });
  }
  await sql.query(
    `update stock_counts set status = $2, decided_by = $3::uuid, decided_at = now(), decision_note = $4, journal_entry_id = $5::uuid where id = $1::uuid`,
    [id, input.approve ? 'approved' : 'rejected', actor.userId, note, entryId],
  );
  await audit(sql, actor, input.approve ? 'stock.count_approved' : 'stock.count_rejected', 'stock_count', id, {
    number: r.number, kind: r.kind, value: Number(r.value_minor), net: Number(r.net_value_minor), countedBy: r.created_by, changedBy: r.changers, handedInBy: r.submitted_by, note,
  });
  return getCount(sql, actor, id);
}

/** For Home: counts and adjustments waiting for this person to decide. */
export async function countsWaiting(sql: Sql, actor: Actor): Promise<number> {
  if (!actor.can('inventory', 'approve')) return 0;
  const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from stock_counts where status = 'submitted' and (($1::uuid not in (created_by, coalesce(submitted_by, created_by)) and not ($1::uuid = any(changers))) or $2::boolean)`, [actor.userId, actor.isOwner]);
  return rows[0]!.n;
}
