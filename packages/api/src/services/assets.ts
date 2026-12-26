import {
  addMonths,
  allowanceClass,
  capitaliseEntry,
  chargesThrough,
  depreciationEntry,
  disposalEntry,
  KENYA_CAPITAL_ALLOWANCES,
  LedgerError,
  monthEnd,
  monthIndex,
  monthOf,
  openingAssetEntry,
  taxAllowanceFor,
  type DepreciableAsset,
  type DepreciationMethod,
  type Ledger,
  type VatCode,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { JobSpec } from '../worker.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { assertMayChargeVat, VAT_CODES } from './documents.js';
import { approvalLimit } from './limits.js';
import { assertCan, type Actor } from './permissions.js';
import { assertOpen, postReversal } from './pettycash.js';
import { assertAmount, assertDate, isUuid, kenyaDate, optionalBool, optionalText } from './validate.js';

// Fixed assets: the register, depreciation by month, disposals and the tax view.
//
//  * An asset costs more than the company's capitalisation limit (KES 5,000 unless a co-signed change
//    says otherwise, services/limits.ts); anything cheaper is a small item (services/equipment.ts).
//  * An asset comes from a supplier bill's line (its cost is moved to the asset account if the bill
//    put it elsewhere), from before Axyon (the owner alone brings those in), or with no bill: the
//    owners put it in, or it was paid for straight from a money account (services/asset-additions.ts).
//  * Depreciation runs month by month, in order, one journal a month. A month is never run twice.
//  * A sale or write-off is asked for by one person and approved by another, the owner excepted.
// Every posting goes through the ledger engine; the database checks the same rules again (0029).

export const ASSET_KINDS = ['computers', 'furniture', 'vehicles', 'machinery', 'office_equipment', 'other'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
export const CONDITIONS = ['new', 'good', 'fair', 'poor', 'broken'] as const;
export type Condition = (typeof CONDITIONS)[number];
const METHODS: readonly DepreciationMethod[] = ['straight_line', 'reducing_balance'];
/** A vehicle's service is "coming up" this many kilometres before it is due. */
export const SERVICE_SOON_KM = 1_000;
/** Renewals show on Home this many days before they fall due. */
export const RENEWAL_DAYS = 30;

/**
 * The categories every company starts with. The lives are common starting points for a small
 * company's books (computers three years, vehicles four, the rest eight); the company can change
 * each one. The tax class is where the tax view starts (ledger rule pack, draft-unreviewed).
 */
export const DEFAULT_CATEGORIES: { kind: AssetKind; name: string; lifeMonths: number; asset: string; accumulated: string; taxClass: string }[] = [
  { kind: 'computers', name: 'Computers', lifeMonths: 36, asset: '1500', accumulated: '1505', taxClass: 'computers' },
  { kind: 'furniture', name: 'Furniture and fittings', lifeMonths: 96, asset: '1510', accumulated: '1515', taxClass: 'furniture' },
  { kind: 'vehicles', name: 'Vehicles', lifeMonths: 48, asset: '1520', accumulated: '1525', taxClass: 'motor_vehicles' },
  { kind: 'machinery', name: 'Machinery', lifeMonths: 96, asset: '1540', accumulated: '1545', taxClass: 'other_machinery' },
  { kind: 'office_equipment', name: 'Office equipment', lifeMonths: 96, asset: '1530', accumulated: '1535', taxClass: 'other_machinery' },
];
const DEPRECIATION_EXPENSE = '6700';

// ------------------------------------------------------------------ helpers

export function ledgerCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
}

export function requiredText(value: unknown, max: number, code: string, message: string): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s || s.length > max) throw badRequest(code, message);
  return s;
}

export function reasonText(value: unknown, what: string): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length < 3 || s.length > 300) throw badRequest('REASON_REQUIRED', `Say ${what} (3 to 300 characters)`);
  return s;
}

export function conditionOf(value: unknown, fallback: Condition): Condition {
  if (value === undefined || value === null) return fallback;
  if (!(CONDITIONS as readonly unknown[]).includes(value)) throw badRequest('INVALID_CONDITION', 'The condition is new, good, fair, poor or broken');
  return value as Condition;
}

export const optionalDate = (value: unknown, label: string): string | null => (value === undefined || value === null || value === '' ? null : assertDate(value, label));

function assertMonth(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value) || value < '1990-01' || value > '2199-12') {
    throw badRequest('INVALID_MONTH', `${label} is a month like 2026-11`);
  }
  return value;
}

const TAG = /^[A-Za-z0-9][A-Za-z0-9/_-]{0,23}$/;
const kes = (cents: number) => `KES ${(cents / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The capitalisation limit in cents: what costs more is an asset. */
export const capitalisationLimit = (sql: Sql) => approvalLimit(sql, 'asset_capitalisation');

// --------------------------------------------------------------- categories

interface CategoryRow {
  id: string; name: string; kind: AssetKind; method: DepreciationMethod; life_months: number | null; rate_bp: number | null;
  asset_account: string; accum_account: string; expense_account: string; tax_class: string | null; is_system: boolean; archived: boolean; assets: number;
}
const CATEGORY_SELECT = `select c.id, c.name, c.kind, c.method, c.life_months, c.rate_bp, c.asset_account, c.accum_account, c.expense_account, c.tax_class,
    c.is_system, c.archived_at is not null as archived, (select count(*)::int from fixed_assets a where a.category_id = c.id) as assets
  from asset_categories c`;
const toCategory = (r: CategoryRow) => ({
  id: r.id, name: r.name, kind: r.kind, method: r.method, lifeMonths: r.life_months, rateBp: r.rate_bp,
  assetAccount: r.asset_account, accumulatedAccount: r.accum_account, expenseAccount: r.expense_account, taxClass: r.tax_class,
  standard: r.is_system, archived: r.archived, assets: r.assets,
});
export type Category = ReturnType<typeof toCategory>;

/**
 * The company's categories. The standard ones are made the first time someone who may edit the
 * register (`assets:edit`) opens it. A category says which accounts an asset's cost and depreciation
 * post to, so someone who only sees the register makes none, here or in the database
 * (asset_categories_add): until then they see an empty list.
 */
async function categories(sql: Sql, deps: Deps, actor: Actor): Promise<Category[]> {
  const read = async () => (await sql.query<CategoryRow>(`${CATEGORY_SELECT} order by c.archived_at is not null, c.is_system desc, lower(c.name)`)).rows.map(toCategory);
  let list = await read();
  if (list.some((c) => c.standard) || !actor.can('assets', 'edit')) return list;
  await lockCompany(sql, actor.companyId);
  if ((await sql.query(`select 1 from asset_categories where is_system limit 1`)).rows[0]) return read();
  const { rows: accounts } = await sql.query<{ code: string }>(`select code from accounts`);
  const have = new Set(accounts.map((a) => a.code));
  for (const c of DEFAULT_CATEGORIES) {
    if (!have.has(c.asset) || !have.has(c.accumulated) || !have.has(DEPRECIATION_EXPENSE)) continue;
    await sql.query(
      `insert into asset_categories (id, company_id, name, kind, method, life_months, asset_account, accum_account, expense_account, tax_class, is_system, created_by)
       values ($1::uuid, $2::uuid, $3, $4, 'straight_line', $5::int, $6, $7, $8, $9, true, $10::uuid)
       on conflict do nothing`,
      [deps.newId(), actor.companyId, c.name, c.kind, c.lifeMonths, c.asset, c.accumulated, DEPRECIATION_EXPENSE, c.taxClass, actor.userId],
    );
  }
  list = await read();
  return list;
}

export async function listCategories(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'assets', 'view');
  const { rows: accounts } = await sql.query<{ code: string; name: string; type: string; is_contra: boolean }>(
    `select code, name, type, is_contra from accounts where is_active and ((type = 'asset' and code ~ '^1[56]') or (type = 'expense' and not is_contra)) order by code`,
  );
  return {
    categories: await categories(sql, deps, actor),
    accounts: {
      asset: accounts.filter((a) => a.type === 'asset' && !a.is_contra).map((a) => ({ code: a.code, name: a.name })),
      accumulated: accounts.filter((a) => a.type === 'asset' && a.is_contra).map((a) => ({ code: a.code, name: a.name })),
      expense: accounts.filter((a) => a.type === 'expense').map((a) => ({ code: a.code, name: a.name })),
    },
    taxClasses: KENYA_CAPITAL_ALLOWANCES.classes.map((c) => ({ key: c.key, name: c.name, rateBp: c.rateBp, firstYearBp: c.firstYearBp ?? null })),
    can: { edit: actor.can('assets', 'edit') },
  };
}

interface CategoryInput {
  name?: unknown; kind?: unknown; method?: unknown; lifeMonths?: unknown; ratePercent?: unknown;
  assetAccount?: unknown; accumulatedAccount?: unknown; expenseAccount?: unknown; taxClass?: unknown; archived?: unknown;
}

function accountOf(ledger: Ledger, code: unknown, want: 'asset' | 'accumulated' | 'expense', label: string): string {
  if (typeof code !== 'string' || !/^[0-9]{4}$/.test(code)) throw badRequest('INVALID_ACCOUNT', `${label}: choose an account`);
  let acc;
  try {
    acc = ledger.account(code);
  } catch {
    throw badRequest('INVALID_ACCOUNT', `${label}: account ${code} does not exist`);
  }
  const ok = want === 'expense'
    ? acc.type === 'expense' && !acc.contra
    : acc.type === 'asset' && /^1[56]/.test(code) && Boolean(acc.contra) === (want === 'accumulated');
  if (!ok || acc.active === false) {
    throw badRequest('INVALID_ACCOUNT', `${label}: ${code} is not ${want === 'expense' ? 'an expense account' : want === 'asset' ? 'an equipment (cost) account' : 'an accumulated depreciation account'}`);
  }
  return code;
}

function cleanCategory(ledger: Ledger, input: CategoryInput, current?: Category) {
  const name = requiredText(input.name ?? current?.name, 80, 'NAME_REQUIRED', 'Give the category a name');
  const kind = (input.kind ?? current?.kind ?? 'other') as AssetKind;
  if (!ASSET_KINDS.includes(kind)) throw badRequest('INVALID_KIND', 'Choose what kind of asset this is');
  const method = (input.method ?? current?.method ?? 'straight_line') as DepreciationMethod;
  if (!METHODS.includes(method)) throw badRequest('INVALID_METHOD', 'Depreciation is straight line or reducing balance');
  let lifeMonths: number | null = null;
  let rateBp: number | null = null;
  if (method === 'straight_line') {
    const v = input.lifeMonths ?? current?.lifeMonths;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1200) throw badRequest('INVALID_LIFE', 'Enter the useful life in months, from 1 to 1,200');
    lifeMonths = v;
  } else {
    const v = input.ratePercent ?? (current?.rateBp ? current.rateBp / 100 : undefined);
    const bp = typeof v === 'number' ? Math.round(v * 100) : NaN;
    if (!Number.isFinite(bp) || bp < 1 || bp > 10_000 || Math.abs((v as number) * 100 - bp) > 1e-6) throw badRequest('INVALID_RATE', 'Enter the yearly rate as a percentage, up to 100 (two decimals at most)');
    rateBp = bp;
  }
  const taxClass = optionalText(input.taxClass === undefined ? current?.taxClass : input.taxClass, 60, 'Tax class');
  if (taxClass) {
    try {
      allowanceClass(taxClass);
    } catch {
      throw badRequest('INVALID_TAX_CLASS', 'Choose a capital allowance class from the list');
    }
  }
  return {
    name, kind, method, lifeMonths, rateBp, taxClass,
    assetAccount: accountOf(ledger, input.assetAccount ?? current?.assetAccount, 'asset', 'Asset account'),
    accumulatedAccount: accountOf(ledger, input.accumulatedAccount ?? current?.accumulatedAccount, 'accumulated', 'Accumulated depreciation account'),
    expenseAccount: accountOf(ledger, input.expenseAccount ?? current?.expenseAccount ?? DEPRECIATION_EXPENSE, 'expense', 'Depreciation expense account'),
  };
}

export async function createCategory(sql: Sql, deps: Deps, actor: Actor, input: CategoryInput) {
  assertCan(actor, 'assets', 'edit');
  const ledger = await ledgerFor(sql, actor.companyId);
  const c = cleanCategory(ledger, input ?? {});
  const id = deps.newId();
  try {
    await sql.query(
      `insert into asset_categories (id, company_id, name, kind, method, life_months, rate_bp, asset_account, accum_account, expense_account, tax_class, created_by)
       values ($1::uuid, $2::uuid, $3, $4, $5, $6::int, $7::int, $8, $9, $10, $11, $12::uuid)`,
      [id, actor.companyId, c.name, c.kind, c.method, c.lifeMonths, c.rateBp, c.assetAccount, c.accumulatedAccount, c.expenseAccount, c.taxClass, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_CATEGORY', `There is already a category called ${c.name}`);
    throw err;
  }
  await audit(sql, actor, 'asset.category_created', 'asset_category', id, { name: c.name, method: c.method, lifeMonths: c.lifeMonths, rateBp: c.rateBp });
  return listCategories(sql, deps, actor);
}

export async function updateCategory(sql: Sql, deps: Deps, actor: Actor, id: string, input: CategoryInput) {
  assertCan(actor, 'assets', 'edit');
  if (!isUuid(id)) throw notFound('Category');
  await lockCompany(sql, actor.companyId);
  const current = (await categories(sql, deps, actor)).find((c) => c.id === id);
  if (!current) throw notFound('Category');
  const ledger = await ledgerFor(sql, actor.companyId);
  const c = cleanCategory(ledger, input ?? {}, current);
  if (c.kind !== current.kind && (current.standard || current.assets > 0)) throw badRequest('INVALID_KIND', 'The kind can’t change once the category holds assets, or for a standard category');
  // The accounts are where its assets already sit in the books: moving them needs a journal, not a setting.
  if (current.assets > 0 && (c.assetAccount !== current.assetAccount || c.accumulatedAccount !== current.accumulatedAccount)) {
    throw conflict('CATEGORY_IN_USE', `${current.name} already holds assets, so its asset and accumulated depreciation accounts stay. Make a new category instead.`);
  }
  const archived = optionalBool(input?.archived, 'Archived') ?? current.archived;
  if (archived && !current.archived) {
    const { rows } = await sql.query(`select 1 from fixed_assets where category_id = $1::uuid and status = 'active' limit 1`, [id]);
    if (rows[0]) throw conflict('CATEGORY_IN_USE', `${current.name} still holds assets in use`);
  }
  try {
    await sql.query(
      `update asset_categories set name = $2, method = $3, life_months = $4::int, rate_bp = $5::int, asset_account = $6, accum_account = $7,
              expense_account = $8, tax_class = $9, archived_at = case when $10::boolean then coalesce(archived_at, now()) end, updated_at = now()
        where id = $1::uuid`,
      [id, c.name, c.method, c.lifeMonths, c.rateBp, c.assetAccount, c.accumulatedAccount, c.expenseAccount, c.taxClass, archived],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_CATEGORY', `There is already a category called ${c.name}`);
    throw err;
  }
  await audit(sql, actor, 'asset.category_changed', 'asset_category', id, {
    name: c.name, from: { method: current.method, lifeMonths: current.lifeMonths, rateBp: current.rateBp, taxClass: current.taxClass },
    to: { method: c.method, lifeMonths: c.lifeMonths, rateBp: c.rateBp, taxClass: c.taxClass }, archived,
  });
  return listCategories(sql, deps, actor);
}

export async function categoryFor(sql: Sql, deps: Deps, actor: Actor, id: unknown): Promise<Category> {
  if (!isUuid(id)) throw badRequest('CATEGORY_REQUIRED', 'Choose a category');
  const c = (await categories(sql, deps, actor)).find((x) => x.id === id);
  if (!c || c.archived) throw badRequest('CATEGORY_REQUIRED', 'Choose a category');
  return c;
}

// ------------------------------------------------------------------- assets

interface AssetRow {
  id: string; tag: string; name: string; category_id: string; category: string; kind: AssetKind; method: DepreciationMethod; life_months: number | null; rate_bp: number | null;
  asset_account: string; accum_account: string; expense_account: string; tax_class: string | null;
  serial_number: string | null; cost: string; residual: string; acquired_on: string; origin: 'bill' | 'opening' | 'owner' | 'paid'; supplier_id: string | null; supplier: string | null;
  bill_id: string | null; bill_number: string | null; bill_line: number | null; location: string | null; condition: Condition; warranty_end: string | null; insurance_end: string | null;
  notes: string | null; status: 'active' | 'disposed'; disposed_on: string | null; accumulated: string; through: string | null; opening_accumulated: string;
  holder_id: string | null; holder_employee: string | null; holder: string | null; held_since: string | null;
  registration: string | null; inspection_due: string | null; service_due_on: string | null; service_due_km: number | null; odometer_km: number | null;
  disposal_pending: boolean;
}

const ASSET_SELECT = `select a.id, a.tag, a.name, a.category_id, c.name as category, c.kind, c.method, c.life_months, c.rate_bp, c.asset_account, c.accum_account,
    c.expense_account, c.tax_class, a.serial_number, a.cost_minor::text as cost, a.residual_minor::text as residual, a.acquired_on::text as acquired_on, a.origin,
    a.supplier_id, s.name as supplier, a.bill_id, b.number as bill_number, a.bill_line, a.location, a.condition, a.warranty_end::text as warranty_end,
    a.insurance_end::text as insurance_end, a.notes, a.status, a.disposed_on::text as disposed_on, a.accumulated_minor::text as accumulated,
    to_char(a.depreciated_through, 'YYYY-MM') as through, a.opening_accumulated_minor::text as opening_accumulated,
    k.id as holder_id, k.employee_id as holder_employee, n.full_name as holder, k.assigned_on::text as held_since,
    v.registration, v.inspection_due::text as inspection_due, v.service_due_on::text as service_due_on, v.service_due_km, v.odometer_km,
    exists (select 1 from asset_disposals d where d.asset_id = a.id and d.status = 'pending') as disposal_pending
  from fixed_assets a
  join asset_categories c on c.id = a.category_id
  left join suppliers s on s.id = a.supplier_id
  left join bills b on b.id = a.bill_id
  left join asset_custody k on k.asset_id = a.id and k.returned_on is null
  left join employee_names n on n.employee_id = k.employee_id
  left join vehicles v on v.asset_id = a.id`;

const depreciable = (r: Pick<AssetRow, 'cost' | 'residual' | 'method' | 'life_months' | 'rate_bp' | 'acquired_on'>): DepreciableAsset => ({
  cost: Number(r.cost), residual: Number(r.residual), method: r.method, lifeMonths: r.life_months, rateBp: r.rate_bp, firstMonth: monthOf(r.acquired_on),
});

export interface Renewal { assetId: string; tag: string; name: string; what: 'insurance' | 'inspection' | 'service' | 'warranty'; date: string | null; days: number | null; km?: number }

const DAY = 86_400_000;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

/**
 * What is coming up for one asset within `horizon` days: insurance, inspection and service (also when
 * overdue, until the date is brought up to date), a warranty about to end, and a service due by
 * mileage within SERVICE_SOON_KM.
 */
function renewalsOf(r: Pick<AssetRow, 'id' | 'tag' | 'name' | 'status' | 'warranty_end' | 'insurance_end' | 'inspection_due' | 'service_due_on' | 'service_due_km' | 'odometer_km'>, today: string, horizon: number): Renewal[] {
  if (r.status !== 'active') return [];
  const out: Renewal[] = [];
  const add = (what: Renewal['what'], date: string | null, keepOverdue: boolean) => {
    if (!date) return;
    const days = daysBetween(today, date);
    if (days <= horizon && (days >= 0 || keepOverdue)) out.push({ assetId: r.id, tag: r.tag, name: r.name, what, date, days });
  };
  add('insurance', r.insurance_end, true);
  add('inspection', r.inspection_due, true);
  add('service', r.service_due_on, true);
  add('warranty', r.warranty_end, false);
  if (r.service_due_km !== null && r.odometer_km !== null && r.service_due_km - r.odometer_km <= SERVICE_SOON_KM && !out.some((x) => x.what === 'service')) {
    out.push({ assetId: r.id, tag: r.tag, name: r.name, what: 'service', date: null, days: null, km: r.service_due_km - r.odometer_km });
  }
  return out;
}

function toAsset(r: AssetRow, today: string) {
  const cost = Number(r.cost);
  const accumulated = Number(r.accumulated);
  return {
    id: r.id, tag: r.tag, name: r.name, categoryId: r.category_id, category: r.category, kind: r.kind, serialNumber: r.serial_number,
    cost, residual: Number(r.residual), accumulated, bookValue: r.status === 'disposed' ? 0 : cost - accumulated,
    acquiredOn: r.acquired_on, origin: r.origin, location: r.location, condition: r.condition,
    warrantyEnd: r.warranty_end, insuranceEnd: r.insurance_end, status: r.status, disposedOn: r.disposed_on, depreciatedThrough: r.through,
    holder: r.holder_id ? { custodyId: r.holder_id, employeeId: r.holder_employee!, name: r.holder ?? 'Someone no longer on record', since: r.held_since! } : null,
    registration: r.registration, disposalPending: r.disposal_pending,
    renewals: renewalsOf(r, today, 90),
  };
}

async function assetRow(sql: Sql, id: string, forUpdate = false): Promise<AssetRow> {
  if (!isUuid(id)) throw notFound('Asset');
  if (forUpdate) await sql.query(`select 1 from fixed_assets where id = $1::uuid for update`, [id]);
  const { rows } = await sql.query<AssetRow>(`${ASSET_SELECT} where a.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Asset');
  return rows[0];
}

/** The register, with what it adds up to and whether it agrees with the books, account by account. */
export async function listAssets(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'assets', 'view');
  const today = kenyaDate(deps.now());
  const cats = await categories(sql, deps, actor);
  const { rows } = await sql.query<AssetRow>(`${ASSET_SELECT} order by a.status = 'disposed', a.tag limit 5000`);
  const assets = rows.map((r) => toAsset(r, today));
  const active = rows.filter((r) => r.status === 'active');
  // The register against the ledger: cost by asset account, depreciation by accumulated account.
  const inRegister = new Map<string, number>();
  for (const r of active) {
    inRegister.set(r.asset_account, (inRegister.get(r.asset_account) ?? 0) + Number(r.cost));
    inRegister.set(r.accum_account, (inRegister.get(r.accum_account) ?? 0) - Number(r.accumulated));
  }
  const codes = [...new Set(cats.flatMap((c) => [c.assetAccount, c.accumulatedAccount]))];
  const { rows: balances } = await sql.query<{ code: string; name: string; v: string }>(
    `select a.code, a.name, coalesce((select sum(l.debit_minor - l.credit_minor) from journal_lines l where l.account_code = a.code), 0)::text as v
       from accounts a where a.code = any($1::text[]) order by a.code`,
    [codes],
  );
  const books = balances
    .map((b) => ({ account: b.code, name: b.name, register: inRegister.get(b.code) ?? 0, ledger: Number(b.v) }))
    .filter((b) => b.register !== 0 || b.ledger !== 0)
    .map((b) => ({ ...b, agrees: b.register === b.ledger }));
  const { rows: waiting } = await sql.query<{ n: number }>(
    `select count(*)::int as n from asset_disposals where status = 'pending' and (requested_by <> $1::uuid or $2::boolean)`,
    [actor.userId, actor.isOwner],
  );
  return {
    today,
    assets,
    categories: cats,
    totals: {
      count: active.length,
      cost: active.reduce((t, r) => t + Number(r.cost), 0),
      accumulated: active.reduce((t, r) => t + Number(r.accumulated), 0),
      bookValue: active.reduce((t, r) => t + Number(r.cost) - Number(r.accumulated), 0),
    },
    books,
    limit: await capitalisationLimit(sql),
    toRegister: actor.can('assets', 'create') && actor.can('bills', 'view') ? await billLinesToRegister(sql) : [],
    disposalsWaiting: actor.can('assets', 'approve') ? waiting[0]!.n : 0,
    can: {
      add: actor.can('assets', 'create') && actor.can('bills', 'view'), addOpening: actor.can('assets', 'create') && actor.isOwner,
      edit: actor.can('assets', 'edit'), approve: actor.can('assets', 'approve'),
    },
  };
}

interface StoredLine { description: string; net: number; expenseAccount: string }

/** Bill lines already booked to an equipment account that no asset stands behind yet. */
async function billLinesToRegister(sql: Sql) {
  const { rows } = await sql.query<{ id: string; number: string; bill_date: string; supplier: string; line_no: number; description: string; account: string; cost: string }>(
    `select b.id, b.number, b.bill_date::text as bill_date, b.supplier_details->>'name' as supplier, l.ord::int as line_no,
            l.line->>'description' as description, l.line->>'expenseAccount' as account, jl.debit_minor::text as cost
       from bills b
       cross join lateral jsonb_array_elements(b.lines) with ordinality as l(line, ord)
       join journal_lines jl on jl.entry_id = b.journal_entry_id and jl.line_no = l.ord and jl.account_code = l.line->>'expenseAccount'
      where l.line->>'expenseAccount' ~ '^1[56]'
        and not exists (select 1 from capitalised_bill_lines c where c.bill_id = b.id and c.line_no = l.ord)
      order by b.bill_date desc, b.number, l.ord limit 50`,
  );
  return rows.map((r) => ({ billId: r.id, billNumber: r.number, billDate: r.bill_date, supplier: r.supplier, line: r.line_no, description: r.description, account: r.account, cost: Number(r.cost) }));
}

/** One bill line as the "make this an asset" form needs it: what it cost in the books, and whether it is already an asset. */
export async function billLineForAsset(sql: Sql, actor: Actor, billId: string, lineNo: number) {
  assertCan(actor, 'assets', 'create');
  assertCan(actor, 'bills', 'view');
  const line = await billLine(sql, billId, lineNo);
  return { ...line, limit: await capitalisationLimit(sql) };
}

async function billLine(sql: Sql, billId: unknown, lineNo: unknown) {
  if (!isUuid(billId)) throw badRequest('BILL_REQUIRED', 'Choose the bill');
  if (typeof lineNo !== 'number' || !Number.isInteger(lineNo) || lineNo < 1 || lineNo > 100) throw badRequest('INVALID_LINE', 'Choose the bill line');
  const { rows } = await sql.query<{ id: string; number: string; bill_date: string; supplier_id: string; supplier: string; lines: StoredLine[]; journal_entry_id: string }>(
    `select id, number, bill_date::text as bill_date, supplier_id, supplier_details->>'name' as supplier, lines, journal_entry_id from bills where id = $1::uuid`,
    [billId],
  );
  const bill = rows[0];
  if (!bill) throw notFound('Bill');
  const line = bill.lines[lineNo - 1];
  if (!line) throw badRequest('INVALID_LINE', `${bill.number} has no line ${lineNo}`);
  // What the line cost in the books: its amount before VAT, or with it where the VAT was not claimed.
  const { rows: posted } = await sql.query<{ debit: string }>(
    `select debit_minor::text as debit from journal_lines where entry_id = $1::uuid and line_no = $2::int and account_code = $3`,
    [bill.journal_entry_id, lineNo, line.expenseAccount],
  );
  if (!posted[0]) throw unprocessable('LINE_NOT_IN_BOOKS', `Line ${lineNo} of ${bill.number} can’t be matched to its journal`);
  const { rows: done } = await sql.query(`select 1 from capitalised_bill_lines where bill_id = $1::uuid and line_no = $2::int`, [billId, lineNo]);
  return {
    billId: bill.id, billNumber: bill.number, billDate: bill.bill_date, supplierId: bill.supplier_id, supplier: bill.supplier, line: lineNo,
    description: line.description, account: line.expenseAccount, cost: Number(posted[0].debit), alreadyAsset: Boolean(done[0]),
  };
}

export async function nextTags(sql: Sql, count: number): Promise<string[]> {
  const { rows } = await sql.query<{ n: number }>(`select coalesce(max(substring(tag from '^AST-([0-9]{1,9})$')::int), 0) as n from fixed_assets`);
  return Array.from({ length: count }, (_, i) => `AST-${String(rows[0]!.n + 1 + i).padStart(4, '0')}`);
}

export interface AssetDetailsInput {
  name?: unknown; tag?: unknown; serialNumber?: unknown; location?: unknown; condition?: unknown; warrantyEnd?: unknown; insuranceEnd?: unknown; notes?: unknown; residual?: unknown;
}

export function cleanDetails(input: AssetDetailsInput, fallback: { name?: string; condition?: Condition } = {}) {
  const tag = optionalText(input.tag, 24, 'Tag number');
  if (tag && !TAG.test(tag)) throw badRequest('INVALID_TAG', 'A tag number uses letters, digits, dashes and slashes, like AST-0042');
  return {
    name: requiredText(input.name ?? fallback.name, 120, 'NAME_REQUIRED', 'Give the asset a name'),
    tag,
    serialNumber: optionalText(input.serialNumber, 80, 'Serial number'),
    location: optionalText(input.location, 120, 'Location'),
    condition: conditionOf(input.condition, fallback.condition ?? 'good'),
    warrantyEnd: optionalDate(input.warrantyEnd, 'Warranty end'),
    insuranceEnd: optionalDate(input.insuranceEnd, 'Insurance end'),
    notes: optionalText(input.notes, 1000, 'Notes'),
    residual: input.residual === undefined || input.residual === null ? 0 : assertAmount(input.residual, 'Residual value', true),
  };
}

export const tooSmall = (cost: number, limit: number) =>
  unprocessable('SMALL_ITEM', `${kes(cost)} is not more than ${kes(limit)}, so this is a small item, not an asset. Add it under Equipment instead.`);

/**
 * Make a supplier bill's line an asset (or several of the same, the cost shared equally). If the
 * bill booked the line anywhere but the category's asset account, its cost is moved there.
 */
export async function createAssetFromBill(sql: Sql, deps: Deps, actor: Actor, input: AssetDetailsInput & { billId?: unknown; line?: unknown; categoryId?: unknown; count?: unknown; date?: unknown }) {
  assertCan(actor, 'assets', 'create');
  assertCan(actor, 'bills', 'view');
  const count = input?.count === undefined || input.count === null ? 1 : input.count;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 50) throw badRequest('INVALID_COUNT', 'Make between 1 and 50 assets from one line');
  await lockCompany(sql, actor.companyId);
  const line = await billLine(sql, input?.billId, input?.line);
  if (line.alreadyAsset) throw conflict('ALREADY_ASSET', `Line ${line.line} of ${line.billNumber} is already an asset`);
  const category = await categoryFor(sql, deps, actor, input.categoryId);
  const d = cleanDetails(input, { name: line.description.slice(0, 120) });
  if (count > 1 && (d.tag || d.serialNumber)) throw badRequest('INVALID_COUNT', 'Tag and serial numbers are one to an asset. Leave them out when making several, and add them afterwards.');
  const today = kenyaDate(deps.now());
  const unit = Math.floor(line.cost / count);
  const limit = await capitalisationLimit(sql);
  if (unit <= limit) throw tooSmall(unit, limit);
  if (d.residual >= unit) throw badRequest('INVALID_AMOUNT', 'The residual value is less than the cost');

  let entryId: string | null = null;
  if (line.account !== category.assetAccount) {
    const date = input.date === undefined || input.date === null ? line.billDate : assertDate(input.date, 'The date of the move');
    if (date < line.billDate) throw badRequest('INVALID_DATE', 'The cost can’t move before the bill’s date');
    if (date > today) throw badRequest('INVALID_DATE', 'The date can’t be in the future');
    const ledger = await ledgerFor(sql, actor.companyId);
    assertOpen(ledger, date);
    const entry = ledgerCall(() => capitaliseEntry({
      id: deps.newId(), date, name: d.name, amount: line.cost, toAccount: category.assetAccount, fromAccount: line.account, billId: line.billId, preparedBy: actor.userId,
    }));
    entryId = await postEntry(sql, deps, ledger, actor, entry);
  }
  try {
    await sql.query(
      `insert into capitalised_bill_lines (company_id, bill_id, line_no, cost_minor, journal_entry_id, created_by) values ($1::uuid, $2::uuid, $3::int, $4::bigint, $5::uuid, $6::uuid)`,
      [actor.companyId, line.billId, line.line, line.cost, entryId, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('ALREADY_ASSET', `Line ${line.line} of ${line.billNumber} is already an asset`);
    throw err;
  }
  const tags = d.tag ? [d.tag] : await nextTags(sql, count);
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = deps.newId();
    ids.push(id);
    // Any odd cents go to the first, so the assets add up to the line exactly.
    const cost = unit + (i === 0 ? line.cost - unit * count : 0);
    await insertAsset(sql, actor, {
      id, tag: tags[i]!, categoryId: category.id, cost, acquiredOn: line.billDate, origin: 'bill', supplierId: line.supplierId, billId: line.billId, billLine: line.line,
      accumulated: 0, through: null, entryId, details: d,
    });
  }
  await audit(sql, actor, 'asset.capitalised', 'bill', line.billId, {
    bill: line.billNumber, line: line.line, cost: line.cost, assets: tags, category: category.name, movedFrom: entryId ? line.account : null, to: category.assetAccount,
  }, 'asset.added');
  return { assets: ids, asset: await getAsset(sql, deps, actor, ids[0]!) };
}

export async function insertAsset(sql: Sql, actor: Actor, a: {
  id: string; tag: string; categoryId: string; cost: number; acquiredOn: string; origin: 'bill' | 'opening' | 'owner' | 'paid'; supplierId: string | null; billId: string | null; billLine: number | null;
  accumulated: number; through: string | null; entryId: string | null; details: ReturnType<typeof cleanDetails>;
}) {
  const d = a.details;
  try {
    await sql.query(
      `insert into fixed_assets (id, company_id, tag, name, category_id, serial_number, cost_minor, residual_minor, acquired_on, origin, supplier_id, bill_id, bill_line,
                                 location, condition, warranty_end, insurance_end, notes, accumulated_minor, opening_accumulated_minor, depreciated_through, opening_through,
                                 journal_entry_id, created_by)
       values ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6, $7::bigint, $8::bigint, $9::date, $10, $11::uuid, $12::uuid, $13::int, $14, $15, $16::date, $17::date, $18,
               $19::bigint, $19::bigint, $20::date, $20::date, $21::uuid, $22::uuid)`,
      [a.id, actor.companyId, a.tag, d.name, a.categoryId, d.serialNumber, a.cost, d.residual, a.acquiredOn, a.origin, a.supplierId, a.billId, a.billLine,
        d.location, d.condition, d.warrantyEnd, d.insuranceEnd, d.notes, a.accumulated, a.through ? `${a.through}-01` : null, a.entryId, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_TAG', `Another asset already has the tag number ${a.tag}`);
    throw err;
  }
}

/**
 * An asset the company owned before Axyon, with the depreciation already charged on it. The owner
 * alone brings these in. Unless the opening balances already hold it (`inBooks`), it is posted
 * against opening balance equity on the "as at" date.
 */
export async function createOpeningAsset(sql: Sql, deps: Deps, actor: Actor, input: AssetDetailsInput & { categoryId?: unknown; cost?: unknown; acquiredOn?: unknown; accumulated?: unknown; asAt?: unknown; inBooks?: unknown }) {
  assertCan(actor, 'assets', 'create');
  if (!actor.isOwner) throw forbidden('Only the company owner brings in assets from before Axyon. Assets that came since come from their bills, or are added without one.');
  const d = cleanDetails(input ?? {});
  const cost = assertAmount(input.cost, 'Cost');
  const accumulated = input.accumulated === undefined || input.accumulated === null ? 0 : assertAmount(input.accumulated, 'Depreciation already charged', true);
  const acquiredOn = assertDate(input.acquiredOn, 'The date it was bought');
  const asAt = assertDate(input.asAt, 'The "as at" date');
  const today = kenyaDate(deps.now());
  if (acquiredOn > asAt) throw badRequest('INVALID_DATE', 'The "as at" date can’t be before the asset was bought');
  if (asAt > today) throw badRequest('INVALID_DATE', 'The "as at" date can’t be in the future');
  if (d.residual >= cost) throw badRequest('INVALID_AMOUNT', 'The residual value is less than the cost');
  if (accumulated > cost - d.residual) throw badRequest('INVALID_AMOUNT', 'Depreciation already charged can’t be more than the cost less the residual value');
  const inBooks = optionalBool(input.inBooks, 'Already in the books') ?? false;
  // Depreciation to date covers every whole month up to the "as at" date.
  let through: string | null = asAt === monthEnd(monthOf(asAt)) ? monthOf(asAt) : addMonths(monthOf(asAt), -1);
  if (monthIndex(through) < monthIndex(monthOf(acquiredOn))) through = null;
  if (!through && accumulated > 0) throw badRequest('INVALID_AMOUNT', 'An asset bought in the "as at" month has no depreciation charged yet');

  await lockCompany(sql, actor.companyId);
  const category = await categoryFor(sql, deps, actor, input.categoryId);
  const limit = await capitalisationLimit(sql);
  if (cost <= limit) throw tooSmall(cost, limit);
  const id = deps.newId();
  let entryId: string | null = null;
  if (!inBooks) {
    const ledger = await ledgerFor(sql, actor.companyId);
    assertOpen(ledger, asAt);
    const entry = ledgerCall(() => openingAssetEntry({
      id, date: asAt, name: d.name, cost, accumulated,
      accounts: { asset: category.assetAccount, accumulated: category.accumulatedAccount, expense: category.expenseAccount }, preparedBy: actor.userId,
    }));
    entryId = await postEntry(sql, deps, ledger, actor, entry);
  }
  const tag = d.tag ?? (await nextTags(sql, 1))[0]!;
  await insertAsset(sql, actor, { id, tag, categoryId: category.id, cost, acquiredOn, origin: 'opening', supplierId: null, billId: null, billLine: null, accumulated, through, entryId, details: d });
  await audit(sql, actor, 'asset.brought_in', 'asset', id, { tag, name: d.name, cost, accumulated, asAt, posted: Boolean(entryId), category: category.name }, 'asset.added');
  return getAsset(sql, deps, actor, id);
}

export async function updateAsset(sql: Sql, deps: Deps, actor: Actor, id: string, input: AssetDetailsInput) {
  assertCan(actor, 'assets', 'edit');
  const r = await assetRow(sql, id, true);
  if (r.status === 'disposed') throw conflict('ASSET_DISPOSED', `${r.tag} has been disposed of and no longer changes`);
  const d = cleanDetails({ ...input, tag: input?.tag ?? r.tag, residual: input?.residual ?? Number(r.residual) }, { name: r.name, condition: r.condition });
  const merged = {
    ...d,
    serialNumber: input?.serialNumber === undefined ? r.serial_number : d.serialNumber,
    location: input?.location === undefined ? r.location : d.location,
    warrantyEnd: input?.warrantyEnd === undefined ? r.warranty_end : d.warrantyEnd,
    insuranceEnd: input?.insuranceEnd === undefined ? r.insurance_end : d.insuranceEnd,
    notes: input?.notes === undefined ? r.notes : d.notes,
  };
  // A new residual value changes what is left to charge, from now on. It can't undo what is charged.
  if (merged.residual > Number(r.cost) - Number(r.accumulated) || merged.residual >= Number(r.cost)) {
    throw badRequest('INVALID_AMOUNT', 'The residual value can’t be more than the book value today');
  }
  try {
    await sql.query(
      `update fixed_assets set tag = $2, name = $3, serial_number = $4, residual_minor = $5::bigint, location = $6, condition = $7, warranty_end = $8::date,
              insurance_end = $9::date, notes = $10, updated_at = now() where id = $1::uuid`,
      [id, merged.tag, merged.name, merged.serialNumber, merged.residual, merged.location, merged.condition, merged.warrantyEnd, merged.insuranceEnd, merged.notes],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_TAG', `Another asset already has the tag number ${merged.tag}`);
    throw err;
  }
  await audit(sql, actor, 'asset.changed', 'asset', id, { tag: r.tag, changed: Object.keys(input ?? {}), residualFrom: Number(r.residual), residualTo: merged.residual });
  return getAsset(sql, deps, actor, id);
}

interface DisposalRow {
  id: string; asset_id: string; kind: 'sale' | 'write_off'; disposal_date: string; proceeds: string; vat_code: VatCode; channel: 'bank' | 'mpesa' | null; reason: string;
  status: 'pending' | 'approved' | 'declined' | 'withdrawn'; requested_by: string; requested_by_name: string | null; requested_at: string;
  decided_by_name: string | null; decided_at: string | null; decision_note: string | null; book_value: string | null; gain: string | null; vat: string | null;
}
const DISPOSAL_SELECT = `select d.id, d.asset_id, d.kind, d.disposal_date::text as disposal_date, d.proceeds_minor::text as proceeds, d.vat_code, d.channel, d.reason, d.status,
    d.requested_by, p.display_name as requested_by_name, d.requested_at::text as requested_at, q.display_name as decided_by_name, d.decided_at::text as decided_at,
    d.decision_note, d.book_value_minor::text as book_value, d.gain_minor::text as gain, d.vat_minor::text as vat
  from asset_disposals d left join users p on p.id = d.requested_by left join users q on q.id = d.decided_by`;

function toDisposal(d: DisposalRow, actor: Actor) {
  const mine = d.requested_by === actor.userId;
  return {
    id: d.id, assetId: d.asset_id, kind: d.kind, date: d.disposal_date, proceeds: Number(d.proceeds), vat: d.vat_code, channel: d.channel, reason: d.reason, status: d.status,
    requestedBy: d.requested_by_name ?? 'Someone who has left', requestedAt: d.requested_at, decidedBy: d.decided_by_name, decidedAt: d.decided_at, note: d.decision_note,
    bookValue: d.book_value === null ? null : Number(d.book_value), gain: d.gain === null ? null : Number(d.gain), vatAmount: d.vat === null ? null : Number(d.vat),
    mine,
    // Someone else decides, unless you are the company's owner.
    canDecide: d.status === 'pending' && actor.can('assets', 'approve') && (!mine || actor.isOwner),
    canWithdraw: d.status === 'pending' && mine,
  };
}

export async function getAsset(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'assets', 'view');
  const today = kenyaDate(deps.now());
  const r = await assetRow(sql, id);
  const { rows: charged } = await sql.query<{ month: string; amount: string; entry_date: string; by_disposal: boolean }>(
    `select to_char(month, 'YYYY-MM') as month, amount_minor::text as amount, entry_date::text as entry_date, disposal_id is not null as by_disposal
       from asset_depreciation where asset_id = $1::uuid and undone_at is null order by month`,
    [id],
  );
  const { rows: custody } = await sql.query<{ id: string; employee_id: string; name: string | null; assigned_on: string; condition_out: string; note: string | null; returned_on: string | null; condition_in: string | null; return_note: string | null }>(
    `select k.id, k.employee_id, n.full_name as name, k.assigned_on::text as assigned_on, k.condition_out, k.note, k.returned_on::text as returned_on, k.condition_in, k.return_note
       from asset_custody k left join employee_names n on n.employee_id = k.employee_id where k.asset_id = $1::uuid order by k.assigned_on desc, k.created_at desc`,
    [id],
  );
  const { rows: disposals } = await sql.query<DisposalRow>(`${DISPOSAL_SELECT} where d.asset_id = $1::uuid order by d.requested_at desc`, [id]);
  const dep = depreciable(r);
  // What is still to come, from the month after the last one charged, as the category stands today.
  const accumulated = Number(r.accumulated);
  const from = r.through ? addMonths(r.through, 1) : dep.firstMonth;
  const plan = r.status === 'active' ? ledgerCall(() => chargesThrough(dep, accumulated, r.through, addMonths(from, 599))) : [];
  let running = accumulated;
  const upcoming = plan.slice(0, 12).map((p) => ({ month: p.month, amount: p.amount, bookValue: Number(r.cost) - (running += p.amount) }));
  return {
    asset: {
      ...toAsset(r, today),
      // The supplier and the bill are Spend's: named only to someone who may see bills.
      notes: r.notes, supplier: actor.can('bills', 'view') ? r.supplier : null,
      bill: r.bill_id && actor.can('bills', 'view') ? { id: r.bill_id, number: r.bill_number, line: r.bill_line } : null,
      method: r.method, lifeMonths: r.life_months, rateBp: r.rate_bp, openingAccumulated: Number(r.opening_accumulated),
      fullyDepreciatedIn: plan.length ? plan.at(-1)!.month : null,
    },
    charged: charged.map((c) => ({ month: c.month, amount: Number(c.amount), postedOn: c.entry_date, atDisposal: c.by_disposal })),
    upcoming,
    custody: custody.map((k) => ({
      id: k.id, employeeId: k.employee_id, name: k.name ?? 'Someone no longer on record', assignedOn: k.assigned_on, conditionOut: k.condition_out, note: k.note,
      returnedOn: k.returned_on, conditionIn: k.condition_in, returnNote: k.return_note,
    })),
    disposals: disposals.map((d) => toDisposal(d, actor)),
    vehicle: r.kind === 'vehicles' ? await vehicleDetail(sql, id, actor.can('invoices', 'view')) : null,
    isVehicle: r.kind === 'vehicles',
    can: {
      edit: actor.can('assets', 'edit') && r.status === 'active', log: actor.can('assets', 'create') && r.status === 'active',
      seeBill: actor.can('bills', 'view'), seeProjects: actor.can('projects', 'view'), billMileage: actor.can('invoices', 'create'),
    },
  };
}

async function vehicleDetail(sql: Sql, assetId: string, seesInvoices: boolean) {
  const { rows } = await sql.query<{ registration: string; logbook_number: string | null; make_model: string | null; inspection_due: string | null; service_due_on: string | null; service_due_km: number | null; odometer_km: number | null; rate: string | null }>(
    `select registration, logbook_number, make_model, inspection_due::text as inspection_due, service_due_on::text as service_due_on, service_due_km, odometer_km,
            rate_per_km_minor::text as rate from vehicles where asset_id = $1::uuid`,
    [assetId],
  );
  const v = rows[0];
  if (!v) return { details: null, fuel: [], trips: [] };
  const { rows: fuel } = await sql.query<{ id: string; filled_on: string; litres: string; amount: string; odometer_km: number | null; claim_id: string | null; voucher_id: string | null; note: string | null }>(
    `select id, filled_on::text as filled_on, litres::text as litres, amount_minor::text as amount, odometer_km, claim_id, voucher_id, note
       from vehicle_fuel where asset_id = $1::uuid order by filled_on desc, created_at desc limit 200`,
    [assetId],
  );
  const { rows: trips } = await sql.query<{ id: string; trip_date: string; start_km: number; end_km: number; purpose: string; driver: string | null; project_id: string | null; project: string | null; billable: boolean; rate: string | null; amount: string; client_id: string | null; invoice_id: string | null; invoice_number: string | null }>(
    `select t.id, t.trip_date::text as trip_date, t.start_km, t.end_km, t.purpose, t.driver, t.project_id, p.name as project, t.billable,
            t.rate_per_km_minor::text as rate, t.amount_minor::text as amount, p.client_id, x.invoice_id, i.number as invoice_number
       from vehicle_trips t left join projects p on p.id = t.project_id
       left join invoice_trips x on x.trip_id = t.id and x.released_at is null left join invoices i on i.id = x.invoice_id where t.asset_id = $1::uuid order by t.trip_date desc, t.created_at desc limit 200`,
    [assetId],
  );
  return {
    details: {
      registration: v.registration, logbookNumber: v.logbook_number, makeModel: v.make_model, inspectionDue: v.inspection_due, serviceDueOn: v.service_due_on,
      serviceDueKm: v.service_due_km, odometerKm: v.odometer_km, ratePerKm: v.rate === null ? null : Number(v.rate),
    },
    fuel: fuel.map((f) => ({ id: f.id, date: f.filled_on, litres: Number(f.litres), amount: Number(f.amount), odometerKm: f.odometer_km, claimId: f.claim_id, voucherId: f.voucher_id, note: f.note })),
    trips: trips.map((t) => ({
      id: t.id, date: t.trip_date, startKm: t.start_km, endKm: t.end_km, km: t.end_km - t.start_km, purpose: t.purpose, driver: t.driver,
      projectId: t.project_id, project: t.project, billable: t.billable, ratePerKm: t.rate === null ? null : Number(t.rate), amount: Number(t.amount),
      // On an invoice already; which one is for people who see invoices.
      billed: t.invoice_id !== null, invoice: t.invoice_id && seesInvoices ? { id: t.invoice_id, number: t.invoice_number! } : null, clientId: t.client_id,
    })),
  };
}

// ------------------------------------------------------------ depreciation

interface RunRow { id: string; month: string; status: 'posted' | 'undone'; total: string; asset_count: number; by: string | null; created_at: string; undone_by: string | null; undone_at: string | null; undo_reason: string | null; journal_entry_id: string | null }
const RUN_SELECT = `select r.id, to_char(r.month, 'YYYY-MM') as month, r.status, r.total_minor::text as total, r.asset_count, u.display_name as by, r.created_at::text as created_at,
    x.display_name as undone_by, r.undone_at::text as undone_at, r.undo_reason, r.journal_entry_id
  from depreciation_runs r left join users u on u.id = r.created_by left join users x on x.id = r.undone_by`;

async function latestRun(sql: Sql): Promise<string | null> {
  const { rows } = await sql.query<{ m: string | null }>(`select to_char(max(month), 'YYYY-MM') as m from depreciation_runs where status = 'posted'`);
  return rows[0]?.m ?? null;
}

interface Due { id: string; tag: string; name: string; category: string; accounts: { asset: string; accumulated: string; expense: string }; accumulated: number; charges: { month: string; amount: number }[]; total: number }

/** What a run for `month` would charge, asset by asset: every month not yet charged, up to it. */
async function dueFor(sql: Sql, month: string, lock: boolean): Promise<Due[]> {
  const { rows } = await sql.query<AssetRow>(
    `${ASSET_SELECT} where a.status = 'active' and a.acquired_on <= $1::date order by a.tag${lock ? ' for update of a' : ''}`,
    [monthEnd(month)],
  );
  return rows.map((r) => {
    const charges = ledgerCall(() => chargesThrough(depreciable(r), Number(r.accumulated), r.through, month));
    return {
      id: r.id, tag: r.tag, name: r.name, category: r.category, accumulated: Number(r.accumulated),
      accounts: { asset: r.asset_account, accumulated: r.accum_account, expense: r.expense_account },
      charges, total: charges.reduce((t, c) => t + c.amount, 0),
    };
  });
}

/** The runs so far, the month to run next, and what it would charge. */
export async function depreciationOverview(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'assets', 'view');
  const thisMonth = monthOf(kenyaDate(deps.now()));
  const latest = await latestRun(sql);
  const { rows: first } = await sql.query<{ m: string | null }>(`select to_char(min(acquired_on), 'YYYY-MM') as m from fixed_assets where status = 'active'`);
  // After the first run, the month after the last. Before it, last month (the usual month-end job).
  // A month is run once it has ended.
  let next: string | null = null;
  if (latest) next = addMonths(latest, 1);
  else if (first[0]?.m && first[0].m < thisMonth) next = addMonths(thisMonth, -1);
  const { rows: runs } = await sql.query<RunRow>(`${RUN_SELECT} order by r.month desc, r.created_at desc limit 60`);
  const { rows: lock } = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  let preview = null;
  if (next && next < thisMonth) {
    const due = (await dueFor(sql, next, false)).filter((d) => d.total > 0);
    preview = {
      month: next, total: due.reduce((t, d) => t + d.total, 0),
      assets: due.map((d) => ({ id: d.id, tag: d.tag, name: d.name, category: d.category, amount: d.total, months: d.charges.length })),
      locked: Boolean(lock[0] && monthEnd(next) <= lock[0].locked_through),
    };
  }
  return {
    thisMonth,
    latest,
    next,
    preview,
    lockedThrough: lock[0]?.locked_through ?? null,
    runs: runs.map((r, i) => ({
      id: r.id, month: r.month, status: r.status, total: Number(r.total), assets: r.asset_count, by: r.by ?? 'Someone who has left', at: r.created_at,
      undoneBy: r.undone_by, undoneAt: r.undone_at, undoReason: r.undo_reason, posted: Boolean(r.journal_entry_id),
      canUndo: actor.can('assets', 'edit') && r.status === 'posted' && r.month === latest && i === runs.findIndex((x) => x.status === 'posted'),
    })),
    can: { run: actor.can('assets', 'edit') },
  };
}

/** One month, with the company lock held: one journal (if there is anything to charge), one run, a row per asset-month. */
async function postRun(sql: Sql, deps: Deps, actor: Actor, ledger: Ledger, month: string) {
  const date = monthEnd(month);
  assertOpen(ledger, date);
  const due = await dueFor(sql, month, true);
  const charged = due.filter((d) => d.total > 0);
  const total = charged.reduce((t, d) => t + d.total, 0);
  const runId = deps.newId();
  const entry = ledgerCall(() => depreciationEntry({ id: runId, month, charges: charged.map((d) => ({ accounts: d.accounts, amount: d.total })), preparedBy: actor.userId }));
  const entryId = entry ? await postEntry(sql, deps, ledger, actor, entry) : null;
  try {
    await sql.query(
      `insert into depreciation_runs (id, company_id, month, total_minor, asset_count, journal_entry_id, created_by) values ($1::uuid, $2::uuid, $3::date, $4::bigint, $5::int, $6::uuid, $7::uuid)`,
      [runId, actor.companyId, `${month}-01`, total, charged.length, entryId, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('ALREADY_RUN', `Depreciation for ${monthName(month)} has already been run`);
    throw err;
  }
  const rows = charged.flatMap((d) => d.charges.map((c) => ({ asset_id: d.id, month: `${c.month}-01`, amount_minor: c.amount })));
  if (rows.length) {
    await sql.query(
      `insert into asset_depreciation (company_id, asset_id, month, amount_minor, entry_date, run_id)
       select $2::uuid, x.asset_id, x.month, x.amount_minor, $3::date, $4::uuid from jsonb_to_recordset($1::jsonb) as x(asset_id uuid, month date, amount_minor bigint)`,
      [JSON.stringify(rows), actor.companyId, date, runId],
    );
    await sql.query(
      `update fixed_assets a set accumulated_minor = a.accumulated_minor + x.total, updated_at = now()
         from jsonb_to_recordset($1::jsonb) as x(id uuid, total bigint) where a.id = x.id`,
      [JSON.stringify(charged.map((d) => ({ id: d.id, total: d.total })))],
    );
  }
  // Every asset in use by then is now up to date through this month, charged or not.
  if (due.length) {
    await sql.query(`update fixed_assets set depreciated_through = $2::date where id = any($1::uuid[]) and (depreciated_through is null or depreciated_through < $2::date)`, [due.map((d) => d.id), `${month}-01`]);
  }
  await audit(sql, actor, 'asset.depreciation_run', 'depreciation_run', runId, { month, total, assets: charged.length, posted: Boolean(entryId) }, total > 0 ? 'asset.depreciated' : undefined);
  return { id: runId, month, total, assets: charged.length };
}

/**
 * Run depreciation up to and including `month`. Months go in order: after the first run, every
 * month from the one after the last is run in turn, each with its own journal. A month already run
 * is never run again: asking for it changes nothing. A background job can call this too.
 */
export async function runDepreciation(sql: Sql, deps: Deps, actor: Actor, input: { month?: unknown }) {
  assertCan(actor, 'assets', 'edit');
  const month = assertMonth(input?.month, 'The month');
  const thisMonth = monthOf(kenyaDate(deps.now()));
  // The journal is dated the month's last day, and nothing is posted to a date still to come.
  if (month >= thisMonth) throw badRequest('INVALID_MONTH', `${monthName(month)} hasn’t ended yet. Run it once the month is over.`);
  await lockCompany(sql, actor.companyId);
  const latest = await latestRun(sql);
  const ran: { id: string; month: string; total: number; assets: number }[] = [];
  if (!latest || month > latest) {
    const from = latest ? addMonths(latest, 1) : month;
    if (monthIndex(month) - monthIndex(from) > 35) throw badRequest('INVALID_MONTH', 'Run at most three years at a time');
    const ledger = await ledgerFor(sql, actor.companyId);
    for (let m = from; m <= month; m = addMonths(m, 1)) ran.push(await postRun(sql, deps, actor, ledger, m));
  }
  return { ran, alreadyRun: ran.length === 0, ...(await depreciationOverview(sql, deps, actor)) };
}

/**
 * Undo the latest run: its journal is reversed on the same date (which must still be open) and its
 * assets go back to where they stood. Needed before an asset can be disposed of in a month already run.
 */
export async function undoDepreciationRun(sql: Sql, deps: Deps, actor: Actor, id: string, input: { reason?: unknown }) {
  assertCan(actor, 'assets', 'edit');
  const reason = reasonText(input?.reason, 'why the run is undone');
  if (!isUuid(id)) throw notFound('Run');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<RunRow>(`${RUN_SELECT} where r.id = $1::uuid for update of r`, [id]);
  const run = rows[0];
  if (!run) throw notFound('Run');
  if (run.status !== 'posted') throw conflict('ALREADY_UNDONE', `The run for ${monthName(run.month)} was already undone`);
  if ((await latestRun(sql)) !== run.month) throw conflict('NOT_LATEST_RUN', 'Only the latest run can be undone. Undo the later months first.');
  const { rows: gone } = await sql.query<{ tag: string }>(
    `select a.tag from asset_depreciation d join fixed_assets a on a.id = d.asset_id where d.run_id = $1::uuid and a.status = 'disposed' limit 1`,
    [id],
  );
  if (gone[0]) throw conflict('ASSET_DISPOSED', `${gone[0].tag} was sold or written off after this run, so the run stays`);
  let reversal: string | null = null;
  if (run.journal_entry_id) {
    const ledger = await ledgerFor(sql, actor.companyId);
    assertOpen(ledger, monthEnd(run.month));
    reversal = await postReversal(sql, deps, ledger, actor, run.journal_entry_id, monthEnd(run.month), reason);
  }
  await sql.query(`update depreciation_runs set status = 'undone', undone_by = $2::uuid, undone_at = now(), undo_reason = $3, undo_entry_id = $4::uuid where id = $1::uuid`, [id, actor.userId, reason, reversal]);
  await sql.query(
    `update fixed_assets a set accumulated_minor = a.accumulated_minor - x.total, updated_at = now()
       from (select asset_id, sum(amount_minor) as total from asset_depreciation where run_id = $1::uuid and undone_at is null group by asset_id) x
      where a.id = x.asset_id`,
    [id],
  );
  await sql.query(`update asset_depreciation set undone_at = now() where run_id = $1::uuid and undone_at is null`, [id]);
  // Back to the last month still charged (or the month an opening asset came in at).
  await sql.query(
    `update fixed_assets a set depreciated_through = (
         select nullif(greatest(coalesce(max(d.month), '0001-01-01'), coalesce(a.opening_through, '0001-01-01')), '0001-01-01')
           from asset_depreciation d where d.asset_id = a.id and d.undone_at is null)
      where a.status = 'active' and a.depreciated_through = $1::date`,
    [`${run.month}-01`],
  );
  await audit(sql, actor, 'asset.depreciation_undone', 'depreciation_run', id, { month: run.month, total: Number(run.total), reason, reversed: Boolean(reversal) });
  return depreciationOverview(sql, deps, actor);
}

// ---------------------------------------------------------------- disposals

/** Ask to sell or write off an asset. Nothing is posted until someone else approves it. */
export async function requestDisposal(sql: Sql, deps: Deps, actor: Actor, assetId: string, input: { kind?: unknown; date?: unknown; proceeds?: unknown; vat?: unknown; channel?: unknown; reason?: unknown }) {
  assertCan(actor, 'assets', 'edit');
  const kind = input?.kind;
  if (kind !== 'sale' && kind !== 'write_off') throw badRequest('INVALID_DISPOSAL', 'Is it sold, or written off?');
  const date = assertDate(input.date, 'The date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'A disposal can’t be dated in the future');
  const reason = reasonText(input.reason, 'why it is going');
  let proceeds = 0;
  let channel: 'bank' | 'mpesa' | null = null;
  let vat: VatCode = 'exempt';
  if (kind === 'sale') {
    proceeds = assertAmount(input.proceeds, 'The sale price');
    if (input.channel !== 'bank' && input.channel !== 'mpesa') throw badRequest('INVALID_CHANNEL', 'Say where the money went: the bank or M-Pesa');
    channel = input.channel;
    vat = (input.vat ?? 'exempt') as VatCode;
    if (!VAT_CODES.includes(vat)) throw badRequest('INVALID_VAT', `VAT must be one of ${VAT_CODES.join(', ')}`);
    assertMayChargeVat(actor, [{ vat }]);
  }
  await lockCompany(sql, actor.companyId);
  const r = await assetRow(sql, assetId, true);
  if (r.status === 'disposed') throw conflict('ASSET_DISPOSED', `${r.tag} has already been disposed of`);
  if (date < r.acquired_on) throw badRequest('INVALID_DATE', 'It can’t go before it was bought');
  const id = deps.newId();
  try {
    await sql.query(
      `insert into asset_disposals (id, company_id, asset_id, kind, disposal_date, proceeds_minor, vat_code, channel, reason, requested_by)
       values ($1::uuid, $2::uuid, $3::uuid, $4, $5::date, $6::bigint, $7, $8, $9, $10::uuid)`,
      [id, actor.companyId, assetId, kind, date, proceeds, vat, channel, reason, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DISPOSAL_WAITING', `A disposal of ${r.tag} is already waiting for approval`);
    throw err;
  }
  await audit(sql, actor, 'asset.disposal_requested', 'asset', assetId, { tag: r.tag, kind, date, proceeds, reason });
  return getAsset(sql, deps, actor, assetId);
}

async function disposalRow(sql: Sql, id: string): Promise<DisposalRow> {
  if (!isUuid(id)) throw notFound('Disposal');
  const { rows } = await sql.query<DisposalRow>(`${DISPOSAL_SELECT} where d.id = $1::uuid for update of d`, [id]);
  if (!rows[0]) throw notFound('Disposal');
  return rows[0];
}

/**
 * Approve or decline a disposal. Never your own, unless you are the company's owner. Approving
 * charges any depreciation still due up to the month before, then takes the asset out of the books
 * with its gain or loss.
 */
export async function decideDisposal(sql: Sql, deps: Deps, actor: Actor, id: string, input: { approve?: unknown; note?: unknown }) {
  assertCan(actor, 'assets', 'approve');
  if (typeof input?.approve !== 'boolean') throw badRequest('INVALID_DECISION', 'Approve or decline');
  const note = optionalText(input.note, 300, 'Note');
  await lockCompany(sql, actor.companyId);
  const d = await disposalRow(sql, id);
  if (d.status !== 'pending') throw conflict('ALREADY_DECIDED', 'This disposal has already been decided');
  if (d.requested_by === actor.userId && !actor.isOwner) throw forbidden('You asked for this disposal, so someone else must approve it.');
  const r = await assetRow(sql, d.asset_id, true);
  if (!input.approve) {
    if (!note || note.length < 3) throw badRequest('REASON_REQUIRED', 'Say why it is declined');
    await sql.query(`update asset_disposals set status = 'declined', decided_by = $2::uuid, decided_at = now(), decision_note = $3 where id = $1::uuid`, [id, actor.userId, note]);
    await audit(sql, actor, 'asset.disposal_declined', 'asset', d.asset_id, { tag: r.tag, note, requestedBy: d.requested_by });
    return getAsset(sql, deps, actor, d.asset_id);
  }
  if (r.status === 'disposed') throw conflict('ASSET_DISPOSED', `${r.tag} has already been disposed of`);
  // Asked again: the company may have left the register since.
  assertMayChargeVat(actor, [{ vat: d.vat_code }]);
  const month = monthOf(d.disposal_date);
  // No depreciation in the month an asset goes. A run that already charged that month has to be undone first.
  const { rows: ahead } = await sql.query<{ m: string }>(
    `select to_char(max(month), 'YYYY-MM') as m from asset_depreciation where asset_id = $1::uuid and undone_at is null and month >= $2::date`,
    [d.asset_id, `${month}-01`],
  );
  if (ahead[0]?.m) {
    throw conflict('DEPRECIATION_AHEAD', `Depreciation for ${monthName(ahead[0].m)} is already in the books for ${r.tag}. Undo that run first, or decline this and ask again with a date after ${monthName(ahead[0].m)}.`);
  }
  const ledger = await ledgerFor(sql, actor.companyId);
  assertOpen(ledger, d.disposal_date);
  const accumulated = Number(r.accumulated);
  const charges = ledgerCall(() => chargesThrough(depreciable(r), accumulated, r.through, addMonths(month, -1)));
  const catchUp = charges.reduce((t, c) => t + c.amount, 0);
  const posted = ledgerCall(() => disposalEntry({
    id, date: d.disposal_date, name: `${r.tag} ${r.name}`, cost: Number(r.cost), accumulated, catchUp,
    accounts: { asset: r.asset_account, accumulated: r.accum_account, expense: r.expense_account },
    proceeds: Number(d.proceeds), vat: d.vat_code, channel: d.channel, preparedBy: d.requested_by,
    ...(d.requested_by !== actor.userId ? { approvedBy: actor.userId } : {}),
  }));
  const entryId = await postEntry(sql, deps, ledger, actor, posted.entry);
  await sql.query(
    `update asset_disposals set status = 'approved', decided_by = $2::uuid, decided_at = now(), decision_note = $3, book_value_minor = $4::bigint,
            catch_up_minor = $5::bigint, gain_minor = $6::bigint, vat_minor = $7::bigint, journal_entry_id = $8::uuid where id = $1::uuid`,
    [id, actor.userId, note, posted.bookValue, catchUp, posted.gain, posted.vat, entryId],
  );
  if (charges.length) {
    await sql.query(
      `insert into asset_depreciation (company_id, asset_id, month, amount_minor, entry_date, disposal_id)
       select $2::uuid, $3::uuid, x.month, x.amount_minor, $4::date, $5::uuid from jsonb_to_recordset($1::jsonb) as x(month date, amount_minor bigint)`,
      [JSON.stringify(charges.map((c) => ({ month: `${c.month}-01`, amount_minor: c.amount }))), actor.companyId, d.asset_id, d.disposal_date, id],
    );
  }
  await sql.query(
    `update fixed_assets set status = 'disposed', disposed_on = $2::date, accumulated_minor = accumulated_minor + $3::bigint,
            depreciated_through = case when $4::date is null then depreciated_through else $4::date end, updated_at = now() where id = $1::uuid`,
    [d.asset_id, d.disposal_date, catchUp, charges.length ? `${charges.at(-1)!.month}-01` : null],
  );
  // Whoever held it no longer does.
  await sql.query(
    `update asset_custody set returned_on = greatest($2::date, assigned_on), returned_by = $3::uuid, condition_in = $4, return_note = $5 where asset_id = $1::uuid and returned_on is null`,
    [d.asset_id, d.disposal_date, actor.userId, r.condition, d.kind === 'sale' ? 'Sold' : 'Written off'],
  );
  await audit(sql, actor, 'asset.disposed', 'asset', d.asset_id, {
    tag: r.tag, kind: d.kind, date: d.disposal_date, proceeds: Number(d.proceeds), bookValue: posted.bookValue, gain: posted.gain, catchUp, requestedBy: d.requested_by,
  }, 'asset.disposed');
  return getAsset(sql, deps, actor, d.asset_id);
}

/** The person who asked takes the request back before anyone decides. */
export async function withdrawDisposal(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'assets', 'edit');
  await lockCompany(sql, actor.companyId);
  const d = await disposalRow(sql, id);
  if (d.requested_by !== actor.userId) throw forbidden('Only the person who asked for a disposal can withdraw it.');
  if (d.status !== 'pending') throw conflict('ALREADY_DECIDED', 'This disposal has already been decided');
  await sql.query(`update asset_disposals set status = 'withdrawn', decided_by = $2::uuid, decided_at = now() where id = $1::uuid`, [id, actor.userId]);
  await audit(sql, actor, 'asset.disposal_withdrawn', 'asset', d.asset_id, { kind: d.kind });
  return getAsset(sql, deps, actor, d.asset_id);
}

// ----------------------------------------------------------------- tax view

/**
 * Book depreciation beside the capital allowances of the Income Tax Act's Second Schedule, for one
 * calendar year. The rates are a draft no accountant has reviewed, and no tax position is taken: this
 * is a working paper for whoever prepares the return.
 */
export async function taxView(sql: Sql, deps: Deps, actor: Actor, yearText: string | undefined) {
  assertCan(actor, 'assets', 'view');
  const thisYear = Number(kenyaDate(deps.now()).slice(0, 4));
  const year = yearText === undefined ? thisYear : Number(yearText);
  if (!Number.isInteger(year) || year < 1990 || year > thisYear + 1) throw badRequest('INVALID_YEAR', 'Choose a year');
  await categories(sql, deps, actor);
  const { rows } = await sql.query<AssetRow & { book: string; proceeds: string | null; gain: string | null }>(
    `select x.*, coalesce((select sum(d.amount_minor) from asset_depreciation d where d.asset_id = x.id and d.undone_at is null
                              and d.entry_date between $1::date and $2::date), 0)::text as book,
            (select s.proceeds_minor::text from asset_disposals s where s.asset_id = x.id and s.status = 'approved') as proceeds,
            (select s.gain_minor::text from asset_disposals s where s.asset_id = x.id and s.status = 'approved') as gain
       from (${ASSET_SELECT}) x
      where x.acquired_on::date <= $2::date and (x.disposed_on is null or x.disposed_on::date >= $1::date)
      order by x.category, x.tag`,
    [`${year}-01-01`, `${year}-12-31`],
  );
  const lines = rows.map((r) => {
    const cls = r.tax_class ? allowanceClass(r.tax_class) : null;
    const disposedThisYear = r.disposed_on !== null && Number(r.disposed_on.slice(0, 4)) === year;
    const tax = cls
      ? taxAllowanceFor({ cost: Number(r.cost), firstYear: Number(r.acquired_on.slice(0, 4)), year, cls, disposal: disposedThisYear ? { year, proceeds: Number(r.proceeds ?? 0) } : null })
      : null;
    return {
      id: r.id, tag: r.tag, name: r.name, category: r.category, acquiredOn: r.acquired_on, cost: Number(r.cost), disposedOn: disposedThisYear ? r.disposed_on : null,
      taxClass: cls ? { key: cls.key, name: cls.name, rateBp: cls.rateBp, firstYearBp: cls.firstYearBp ?? null } : null,
      bookDepreciation: Number(r.book), bookGain: disposedThisYear && r.gain !== null ? Number(r.gain) : null,
      writtenDownStart: tax?.writtenDownStart ?? null, allowance: tax?.allowance ?? null, writtenDownEnd: tax?.writtenDownEnd ?? null, balancing: tax?.balancing ?? null,
    };
  });
  const sum = (f: (l: (typeof lines)[number]) => number | null) => lines.reduce((t, l) => t + (f(l) ?? 0), 0);
  const { rows: small } = await sql.query<{ n: number; v: string }>(
    `select count(*)::int as n, coalesce(sum(cost_minor), 0)::text as v from equipment_items where acquired_on between $1::date and $2::date and cost_minor is not null`,
    [`${year}-01-01`, `${year}-12-31`],
  );
  const pack = KENYA_CAPITAL_ALLOWANCES;
  return {
    year,
    years: Array.from({ length: 6 }, (_, i) => thisYear - i),
    lines,
    totals: {
      bookDepreciation: sum((l) => l.bookDepreciation), allowance: sum((l) => l.allowance), balancing: sum((l) => l.balancing), bookGain: sum((l) => l.bookGain),
      // Positive: the books charged more than the allowances give.
      difference: sum((l) => l.bookDepreciation) - sum((l) => l.allowance),
    },
    unclassified: lines.filter((l) => !l.taxClass).length,
    smallItems: { count: small[0]!.n, cost: Number(small[0]!.v), rateBp: pack.smallItemsRateBp },
    rules: { id: pack.id, status: pack.status, effectiveFrom: pack.effectiveFrom, sources: pack.sources, openQuestions: pack.openQuestions },
  };
}

// ------------------------------------------------- depreciation, when it is due

/**
 * The month depreciation is ready to be run for, if any: there are assets in use bought before
 * this month, and last month has not been run. Runs go in order, so it is the first month not yet
 * run; `months` counts the ended months waiting. The same rule as the worker's question
 * (depreciation_due_companies, migration 0029).
 */
export async function depreciationReady(sql: Sql, today: string): Promise<{ month: string; months: number } | null> {
  const thisMonth = monthOf(today);
  const lastMonth = addMonths(thisMonth, -1);
  const { rows } = await sql.query<{ assets: boolean; latest: string | null }>(
    `select exists (select 1 from fixed_assets where status = 'active' and acquired_on < $1::date) as assets,
            (select to_char(max(month), 'YYYY-MM') from depreciation_runs where status = 'posted') as latest`,
    [`${thisMonth}-01`],
  );
  const r = rows[0]!;
  if (!r.assets || (r.latest !== null && r.latest >= lastMonth)) return null;
  const month = r.latest ? addMonths(r.latest, 1) : lastMonth;
  return { month, months: monthIndex(lastMonth) - monthIndex(month) + 1 };
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Depreciation on the background worker (worker.ts, jobs.ts). A run posts a journal, and the
 * database lets only a person who may run depreciation make one (guard_depreciation_run), so the
 * worker never posts. It asks, four times a day, which companies have a month ready, and notes
 * each such month once in the company's audit log, with no person named. Home shows "Depreciation
 * for <month> is ready to run" to whoever may run it, from the books themselves (assetAttention),
 * so the reminder is right even while the worker is off.
 */
export const depreciationReminderJob: JobSpec = {
  name: 'assets.depreciation',
  whileClosed: 'stop',
  everySeconds: 21_600,
  due: async (sql, deps) =>
    (await sql.query<{ company_id: string; month: string }>(
      `select company_id, to_char(month, 'YYYY-MM') as month from depreciation_due_companies($1::date)`, [kenyaDate(deps.now())],
    )).rows.map((r) => ({ companyId: r.company_id, item: r.month })),
  handle: async (_deps, _companyId, items, inCompany) => {
    const month = items[0];
    if (!month || !MONTH.test(month)) return { changed: 0 };
    const noted = await inCompany(async (sql) =>
      (await sql.query(
        `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
         select app_company_id(), null, 'asset.depreciation_ready', 'depreciation', $1::text, jsonb_build_object('month', $1::text)
          where not exists (select 1 from audit_log where company_id = app_company_id() and action = 'asset.depreciation_ready'
                                                      and target_type = 'depreciation' and target_id = $1::text)
         returning id`,
        [month],
      )).rows.length);
    return { changed: noted };
  },
};

// --------------------------------------------------------------------- home

/** For Home: renewals coming up within 30 days (or overdue), and disposals waiting for this person's approval. */
export async function assetAttention(sql: Sql, actor: Actor, today: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  if (actor.can('assets', 'view')) {
    const { rows } = await sql.query<AssetRow>(
      `${ASSET_SELECT} where a.status = 'active' and (a.insurance_end is not null or a.warranty_end is not null or v.asset_id is not null) order by a.tag limit 2000`,
    );
    const due = rows.flatMap((r) => renewalsOf(r, today, RENEWAL_DAYS)).sort((a, b) => (a.days ?? 0) - (b.days ?? 0));
    if (due.length) {
      const overdue = due.filter((d) => d.days !== null && d.days < 0).length;
      out.push({ kind: 'asset_renewals', tone: overdue ? 'critical' : 'warning', count: due.length, overdue, renewals: due.slice(0, 5) });
    }
  }
  if (actor.can('assets', 'approve')) {
    const { rows } = await sql.query<{ n: number }>(
      `select count(*)::int as n from asset_disposals where status = 'pending' and (requested_by <> $1::uuid or $2::boolean)`,
      [actor.userId, actor.isOwner],
    );
    if (rows[0]!.n > 0) out.push({ kind: 'asset_disposals_waiting', tone: 'warning', count: rows[0]!.n });
    const { rows: asked } = await sql.query<{ n: number }>(`select count(*)::int as n from asset_additions where status = 'pending' and (requested_by <> $1::uuid or $2::boolean)`, [actor.userId, actor.isOwner]);
    if (asked[0]!.n > 0) out.push({ kind: 'asset_additions_waiting', tone: 'warning', count: asked[0]!.n });
  }
  // A month that has ended and not been run, for whoever may run it. Nothing is posted until they do.
  if (actor.can('assets', 'edit')) {
    const ready = await depreciationReady(sql, today);
    if (ready) out.push({ kind: 'depreciation_ready', tone: 'warning', month: ready.month, count: ready.months });
  }
  return out;
}
