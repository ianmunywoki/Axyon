import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { capitalisationLimit, conditionOf, optionalDate, reasonText, requiredText, type Condition } from './assets.js';
import { audit, lockCompany } from './books.js';
import { assertCan, type Actor } from './permissions.js';
import { assertAmount, assertDate, isUuid, kenyaDate, optionalBool, optionalText } from './validate.js';

// Small items (equipment that is tracked but not depreciated), who holds what (custody of assets
// and small items, with history), the check before someone is marked as left, and vehicles: their
// details, a fuel log and trips.
//
// Custody is read by people who see assets, by HR (on the employee's record) and by the employee it
// belongs to, and by nobody else: row-level security enforces it (0029), as these functions do.

const kes = (cents: number) => `KES ${(cents / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// -------------------------------------------------------------- small items

interface ItemRow {
  id: string; name: string; serial_number: string | null; cost: string | null; acquired_on: string | null; location: string | null; condition: Condition; notes: string | null;
  status: 'in_use' | 'retired'; holder_id: string | null; holder_employee: string | null; holder: string | null; held_since: string | null;
}
const ITEM_SELECT = `select i.id, i.name, i.serial_number, i.cost_minor::text as cost, i.acquired_on::text as acquired_on, i.location, i.condition, i.notes, i.status,
    k.id as holder_id, k.employee_id as holder_employee, n.full_name as holder, k.assigned_on::text as held_since
  from equipment_items i
  left join asset_custody k on k.item_id = i.id and k.returned_on is null
  left join employee_names n on n.employee_id = k.employee_id`;
const toItem = (r: ItemRow) => ({
  id: r.id, name: r.name, serialNumber: r.serial_number, cost: r.cost === null ? null : Number(r.cost), acquiredOn: r.acquired_on, location: r.location,
  condition: r.condition, notes: r.notes, status: r.status,
  holder: r.holder_id ? { custodyId: r.holder_id, employeeId: r.holder_employee!, name: r.holder ?? 'Someone no longer on record', since: r.held_since! } : null,
});

export async function listEquipment(sql: Sql, actor: Actor) {
  assertCan(actor, 'assets', 'view');
  const { rows } = await sql.query<ItemRow>(`${ITEM_SELECT} order by i.status = 'retired', lower(i.name), i.created_at limit 5000`);
  return {
    items: rows.map(toItem),
    limit: await capitalisationLimit(sql),
    can: { add: actor.can('assets', 'create'), edit: actor.can('assets', 'edit') },
  };
}

interface ItemInput { name?: unknown; serialNumber?: unknown; cost?: unknown; acquiredOn?: unknown; location?: unknown; condition?: unknown; notes?: unknown; retired?: unknown }

async function cleanItem(sql: Sql, deps: Deps, input: ItemInput, current?: ReturnType<typeof toItem>) {
  const pick = <K extends keyof ItemInput>(k: K, was: unknown) => (input[k] === undefined ? was : input[k]);
  const cost = pick('cost', current?.cost ?? null);
  const item = {
    name: requiredText(pick('name', current?.name), 120, 'NAME_REQUIRED', 'Give the item a name'),
    serialNumber: optionalText(pick('serialNumber', current?.serialNumber), 80, 'Serial number'),
    cost: cost === null || cost === undefined ? null : assertAmount(cost, 'Cost', true),
    acquiredOn: optionalDate(pick('acquiredOn', current?.acquiredOn), 'The date it was bought'),
    location: optionalText(pick('location', current?.location), 120, 'Location'),
    condition: conditionOf(pick('condition', current?.condition), 'good'),
    notes: optionalText(pick('notes', current?.notes), 1000, 'Notes'),
  };
  if (item.acquiredOn && item.acquiredOn > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'It can’t have been bought in the future');
  const limit = await capitalisationLimit(sql);
  if (item.cost !== null && item.cost > limit) {
    throw unprocessable('NOT_A_SMALL_ITEM', `${kes(item.cost)} is more than ${kes(limit)}, so this is an asset. Add it to the asset register from its bill instead.`);
  }
  return item;
}

export async function createEquipment(sql: Sql, deps: Deps, actor: Actor, input: ItemInput) {
  assertCan(actor, 'assets', 'create');
  const item = await cleanItem(sql, deps, input ?? {});
  const id = deps.newId();
  await sql.query(
    `insert into equipment_items (id, company_id, name, serial_number, cost_minor, acquired_on, location, condition, notes, created_by)
     values ($1::uuid, $2::uuid, $3, $4, $5::bigint, $6::date, $7, $8, $9, $10::uuid)`,
    [id, actor.companyId, item.name, item.serialNumber, item.cost, item.acquiredOn, item.location, item.condition, item.notes, actor.userId],
  );
  await audit(sql, actor, 'equipment.added', 'equipment_item', id, { name: item.name, cost: item.cost });
  return listEquipment(sql, actor);
}

export async function updateEquipment(sql: Sql, deps: Deps, actor: Actor, id: string, input: ItemInput) {
  assertCan(actor, 'assets', 'edit');
  if (!isUuid(id)) throw notFound('Item');
  const { rows } = await sql.query<ItemRow>(`${ITEM_SELECT} where i.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Item');
  const current = toItem(rows[0]);
  const item = await cleanItem(sql, deps, input ?? {}, current);
  const retired = optionalBool(input?.retired, 'Retired') ?? current.status === 'retired';
  if (retired && current.holder) throw conflict('ITEM_HELD', `${current.holder.name} still holds ${current.name}. Record it as returned first.`);
  await sql.query(
    `update equipment_items set name = $2, serial_number = $3, cost_minor = $4::bigint, acquired_on = $5::date, location = $6, condition = $7, notes = $8, status = $9, updated_at = now()
      where id = $1::uuid`,
    [id, item.name, item.serialNumber, item.cost, item.acquiredOn, item.location, item.condition, item.notes, retired ? 'retired' : 'in_use'],
  );
  await audit(sql, actor, retired && current.status !== 'retired' ? 'equipment.retired' : 'equipment.changed', 'equipment_item', id, { name: item.name, changed: Object.keys(input ?? {}) });
  return listEquipment(sql, actor);
}

// ------------------------------------------------------------------ custody

/** Who equipment can be handed to: the names of people still working here (names only, never their records). */
export async function custodyPeople(sql: Sql, actor: Actor) {
  assertCan(actor, 'assets', 'view');
  const { rows } = await sql.query<{ id: string; name: string }>(`select employee_id as id, full_name as name from employee_names where status <> 'left' order by lower(full_name) limit 2000`);
  return rows;
}

interface CustodyRow {
  id: string; asset_id: string | null; item_id: string | null; employee_id: string; tag: string | null; name: string; serial_number: string | null;
  assigned_on: string; condition_out: string; note: string | null; returned_on: string | null; condition_in: string | null; return_note: string | null;
}
const CUSTODY_SELECT = `select k.id, k.asset_id, k.item_id, k.employee_id, k.tag, k.name, k.serial_number, k.assigned_on::text as assigned_on, k.condition_out, k.note,
    k.returned_on::text as returned_on, k.condition_in, k.return_note from asset_custody k`;
const toCustody = (k: CustodyRow) => ({
  id: k.id, kind: k.asset_id ? ('asset' as const) : ('item' as const), assetId: k.asset_id, itemId: k.item_id, tag: k.tag, name: k.name, serialNumber: k.serial_number,
  assignedOn: k.assigned_on, conditionOut: k.condition_out, note: k.note, returnedOn: k.returned_on, conditionIn: k.condition_in, returnNote: k.return_note,
});

/** Hand an asset or a small item to an employee. One holder at a time. */
export async function assignCustody(sql: Sql, deps: Deps, actor: Actor, input: { assetId?: unknown; itemId?: unknown; employeeId?: unknown; date?: unknown; condition?: unknown; note?: unknown }) {
  assertCan(actor, 'assets', 'edit');
  const hasAsset = input?.assetId !== undefined && input.assetId !== null;
  const hasItem = input?.itemId !== undefined && input.itemId !== null;
  if (hasAsset === hasItem) throw badRequest('INVALID_CUSTODY', 'Choose one asset or one small item');
  const targetId = hasAsset ? input.assetId : input.itemId;
  if (!isUuid(targetId)) throw badRequest('INVALID_CUSTODY', 'Choose what is being handed over');
  if (!isUuid(input.employeeId)) throw badRequest('EMPLOYEE_REQUIRED', 'Choose who it goes to');
  const today = kenyaDate(deps.now());
  const date = input.date === undefined || input.date === null ? today : assertDate(input.date, 'The date');
  if (date > today) throw badRequest('INVALID_DATE', 'The hand-over can’t be in the future');
  const note = optionalText(input.note, 300, 'Note');
  await lockCompany(sql, actor.companyId);
  const { rows: who } = await sql.query<{ name: string; status: string }>(`select full_name as name, status from employee_names where employee_id = $1::uuid`, [input.employeeId]);
  if (!who[0]) throw badRequest('EMPLOYEE_REQUIRED', 'Choose who it goes to');
  if (who[0].status === 'left') throw conflict('EMPLOYEE_LEFT', `${who[0].name} has left the company`);
  let thing: { tag: string | null; name: string; serial: string | null; condition: Condition };
  if (hasAsset) {
    const { rows } = await sql.query<{ tag: string; name: string; serial_number: string | null; condition: Condition; status: string }>(
      `select tag, name, serial_number, condition, status from fixed_assets where id = $1::uuid`, [targetId]);
    if (!rows[0]) throw notFound('Asset');
    if (rows[0].status !== 'active') throw conflict('ASSET_DISPOSED', `${rows[0].tag} has been disposed of`);
    thing = { tag: rows[0].tag, name: rows[0].name, serial: rows[0].serial_number, condition: rows[0].condition };
  } else {
    const { rows } = await sql.query<{ name: string; serial_number: string | null; condition: Condition; status: string }>(
      `select name, serial_number, condition, status from equipment_items where id = $1::uuid`, [targetId]);
    if (!rows[0]) throw notFound('Item');
    if (rows[0].status !== 'in_use') throw conflict('ITEM_RETIRED', `${rows[0].name} is retired`);
    thing = { tag: null, name: rows[0].name, serial: rows[0].serial_number, condition: rows[0].condition };
  }
  const condition = conditionOf(input.condition, thing.condition);
  const id = deps.newId();
  try {
    await sql.query(
      `insert into asset_custody (id, company_id, asset_id, item_id, employee_id, tag, name, serial_number, assigned_on, assigned_by, condition_out, note)
       values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, $8, $9::date, $10::uuid, $11, $12)`,
      [id, actor.companyId, hasAsset ? targetId : null, hasAsset ? null : targetId, input.employeeId, thing.tag, thing.name, thing.serial, date, actor.userId, condition, note],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('ALREADY_HELD', `Someone already holds ${thing.tag ?? thing.name}. Record it as returned first.`);
    throw err;
  }
  await audit(sql, actor, 'custody.assigned', hasAsset ? 'asset' : 'equipment_item', String(targetId), { what: thing.tag ?? thing.name, employeeId: input.employeeId, date, condition });
  return { id, name: thing.name, holder: who[0].name };
}

/** Record that equipment came back, and the state it came back in. */
export async function returnCustody(sql: Sql, deps: Deps, actor: Actor, id: string, input: { date?: unknown; condition?: unknown; note?: unknown }) {
  assertCan(actor, 'assets', 'edit');
  if (!isUuid(id)) throw notFound('That hand-over');
  const today = kenyaDate(deps.now());
  const date = input?.date === undefined || input.date === null ? today : assertDate(input.date, 'The date');
  if (date > today) throw badRequest('INVALID_DATE', 'The return can’t be in the future');
  const note = optionalText(input?.note, 300, 'Note');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<CustodyRow>(`${CUSTODY_SELECT} where k.id = $1::uuid for update of k`, [id]);
  const k = rows[0];
  if (!k) throw notFound('That hand-over');
  if (k.returned_on) throw conflict('ALREADY_RETURNED', `${k.tag ?? k.name} was already returned on ${k.returned_on}`);
  if (date < k.assigned_on) throw badRequest('INVALID_DATE', 'It can’t come back before it was handed over');
  const condition = conditionOf(input?.condition, k.condition_out as Condition);
  await sql.query(`update asset_custody set returned_on = $2::date, returned_by = $3::uuid, condition_in = $4, return_note = $5 where id = $1::uuid`, [id, date, actor.userId, condition, note]);
  // It is now in the state it came back in.
  if (k.asset_id) await sql.query(`update fixed_assets set condition = $2, updated_at = now() where id = $1::uuid and status = 'active'`, [k.asset_id, condition]);
  else await sql.query(`update equipment_items set condition = $2, updated_at = now() where id = $1::uuid`, [k.item_id, condition]);
  await audit(sql, actor, 'custody.returned', k.asset_id ? 'asset' : 'equipment_item', (k.asset_id ?? k.item_id)!, { what: k.tag ?? k.name, employeeId: k.employee_id, date, condition });
  return { id, returnedOn: date };
}

/** What one employee holds and has held: for HR on the employee's record, and for people who see assets. */
export async function employeeCustody(sql: Sql, actor: Actor, employeeId: string) {
  if (!actor.can('hr', 'view') && !actor.can('assets', 'view')) throw forbidden('Your role does not allow you to see who holds company equipment. Ask your company admin.');
  if (!isUuid(employeeId)) throw notFound('Employee');
  const { rows } = await sql.query<CustodyRow>(`${CUSTODY_SELECT} where k.employee_id = $1::uuid order by k.returned_on is not null, k.assigned_on desc limit 500`, [employeeId]);
  return { holding: rows.filter((k) => !k.returned_on).map(toCustody), returned: rows.filter((k) => k.returned_on).map(toCustody), canManage: actor.can('assets', 'edit') };
}

/** The company equipment you hold yourself, through your own employee record. Anyone may ask; row-level security shows only your own. */
export async function myEquipment(sql: Sql, actor: Actor) {
  const { rows: me } = await sql.query<{ id: string }>(`select id from employees where user_id = $1::uuid`, [actor.userId]);
  if (!me[0]) return { linked: false, holding: [] };
  const { rows } = await sql.query<CustodyRow>(`${CUSTODY_SELECT} where k.employee_id = $1::uuid and k.returned_on is null order by k.assigned_on desc limit 200`, [me[0].id]);
  return { linked: true, holding: rows.map(toCustody) };
}

/**
 * Before an employee is marked as left: they hold no company equipment, or the company's owner says
 * to go ahead anyway and why. Called by services/people.ts in the same transaction as the change;
 * the database refuses the change again without the override (0029).
 */
export async function assertLeaverClear(sql: Sql, actor: Actor, employeeId: string, override: unknown): Promise<void> {
  const { rows } = await sql.query<{ tag: string | null; name: string }>(`select tag, name from asset_custody where employee_id = $1::uuid and returned_on is null order by assigned_on, created_at`, [employeeId]);
  if (rows.length === 0) return;
  const holding = rows.map((r) => (r.tag ? `${r.tag} ${r.name}` : r.name));
  const list = holding.length <= 3 ? holding.join(', ') : `${holding.slice(0, 3).join(', ')} and ${holding.length - 3} more`;
  const reason = override && typeof override === 'object' ? (override as { reason?: unknown }).reason : undefined;
  if (reason === undefined || reason === null || reason === '') {
    throw conflict('HOLDS_EQUIPMENT', `They still hold company equipment: ${list}. Record it as returned first${actor.isOwner ? ', or go ahead anyway and say why' : '. Only the owner can go ahead without it'}.`);
  }
  if (!actor.isOwner) throw forbidden('Only the company owner can mark someone as left while they still hold company equipment.');
  const why = reasonText(reason, 'why they leave with the equipment');
  await sql.query(
    `insert into custody_leaver_overrides (company_id, employee_id, reason, holding, created_by, created_at) values ($1::uuid, $2::uuid, $3, $4, $5::uuid, now())`,
    [actor.companyId, employeeId, why, holding.join('; ').slice(0, 2000), actor.userId],
  );
  await audit(sql, actor, 'custody.leaver_override', 'employee', employeeId, { holding, reason: why });
}

// ----------------------------------------------------------------- vehicles

const REGISTRATION = /^[A-Z0-9][A-Z0-9 -]{1,14}$/;

function km(value: unknown, label: string, required: boolean): number | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest('INVALID_ODOMETER', `${label}: enter the odometer reading in kilometres`);
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 5_000_000) throw badRequest('INVALID_ODOMETER', `${label} is a whole number of kilometres`);
  return value;
}

function rate(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 100_000) throw badRequest('INVALID_RATE', 'The rate per kilometre is in cents, up to KES 1,000');
  return value;
}

async function vehicleAsset(sql: Sql, assetId: string) {
  if (!isUuid(assetId)) throw notFound('Asset');
  const { rows } = await sql.query<{ tag: string; name: string; status: string; kind: string; has: boolean; rate: string | null; odometer_km: number | null }>(
    `select a.tag, a.name, a.status, c.kind, v.asset_id is not null as has, v.rate_per_km_minor::text as rate, v.odometer_km
       from fixed_assets a join asset_categories c on c.id = a.category_id left join vehicles v on v.asset_id = a.id where a.id = $1::uuid`,
    [assetId],
  );
  if (!rows[0]) throw notFound('Asset');
  if (rows[0].kind !== 'vehicles') throw badRequest('NOT_A_VEHICLE', `${rows[0].tag} is not in a vehicles category`);
  if (rows[0].status !== 'active') throw conflict('ASSET_DISPOSED', `${rows[0].tag} has been disposed of`);
  return rows[0];
}

/** A vehicle's registration, logbook, inspection and service dates, odometer and rate per kilometre. */
export async function saveVehicle(sql: Sql, actor: Actor, assetId: string, input: {
  registration?: unknown; logbookNumber?: unknown; makeModel?: unknown; inspectionDue?: unknown; serviceDueOn?: unknown; serviceDueKm?: unknown; odometerKm?: unknown; ratePerKm?: unknown;
}) {
  assertCan(actor, 'assets', 'edit');
  const v = await vehicleAsset(sql, assetId);
  const registration = String(input?.registration ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!REGISTRATION.test(registration)) throw badRequest('INVALID_REGISTRATION', 'Enter the registration number, like KDA 123A');
  const d = {
    logbook: optionalText(input.logbookNumber, 40, 'Logbook number'), makeModel: optionalText(input.makeModel, 80, 'Make and model'),
    inspection: optionalDate(input.inspectionDue, 'Inspection due'), service: optionalDate(input.serviceDueOn, 'Service due'),
    serviceKm: km(input.serviceDueKm, 'Service due at', false), odometer: km(input.odometerKm, 'Odometer', false), rate: rate(input.ratePerKm),
  };
  try {
    await sql.query(
      `insert into vehicles (asset_id, company_id, registration, logbook_number, make_model, inspection_due, service_due_on, service_due_km, odometer_km, rate_per_km_minor, updated_by)
       values ($1::uuid, $2::uuid, $3, $4, $5, $6::date, $7::date, $8::int, $9::int, $10::bigint, $11::uuid)
       on conflict (asset_id) do update set registration = excluded.registration, logbook_number = excluded.logbook_number, make_model = excluded.make_model,
         inspection_due = excluded.inspection_due, service_due_on = excluded.service_due_on, service_due_km = excluded.service_due_km,
         odometer_km = excluded.odometer_km, rate_per_km_minor = excluded.rate_per_km_minor, updated_by = excluded.updated_by, updated_at = now()`,
      [assetId, actor.companyId, registration, d.logbook, d.makeModel, d.inspection, d.service, d.serviceKm, d.odometer, d.rate, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_REGISTRATION', `Another vehicle already has the registration ${registration}`);
    throw err;
  }
  await audit(sql, actor, v.has ? 'vehicle.changed' : 'vehicle.added', 'asset', assetId, { tag: v.tag, registration, inspectionDue: d.inspection, serviceDueOn: d.service, serviceDueKm: d.serviceKm });
  return { assetId, registration };
}

async function needVehicle(sql: Sql, assetId: string) {
  const v = await vehicleAsset(sql, assetId);
  if (!v.has) throw unprocessable('VEHICLE_DETAILS_NEEDED', `Add ${v.tag}’s registration first`);
  return v;
}

/** The latest reading wins: the odometer never goes back. */
async function bumpOdometer(sql: Sql, actor: Actor, assetId: string, reading: number | null) {
  if (reading === null) return;
  await sql.query(
    `update vehicles set odometer_km = $2::int, updated_by = $3::uuid, updated_at = now() where asset_id = $1::uuid and (odometer_km is null or odometer_km < $2::int)`,
    [assetId, reading, actor.userId],
  );
}

/** Fuel bought for a vehicle. The money itself is in the books through the claim or petty cash voucher it is linked to, if any. */
export async function addFuel(sql: Sql, deps: Deps, actor: Actor, assetId: string, input: { date?: unknown; litres?: unknown; amount?: unknown; odometerKm?: unknown; claimId?: unknown; voucherId?: unknown; note?: unknown }) {
  assertCan(actor, 'assets', 'create');
  const date = assertDate(input?.date, 'The date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'Fuel can’t be logged for the future');
  const litres = input.litres;
  if (typeof litres !== 'number' || !Number.isFinite(litres) || litres <= 0 || litres > 5000 || Math.abs(litres * 100 - Math.round(litres * 100)) > 1e-6) {
    throw badRequest('INVALID_LITRES', 'Enter the litres, up to 5,000 (two decimals at most)');
  }
  const amount = assertAmount(input.amount, 'The amount');
  const odometer = km(input.odometerKm, 'Odometer', false);
  const note = optionalText(input.note, 300, 'Note');
  const claimId = input.claimId === undefined || input.claimId === null || input.claimId === '' ? null : input.claimId;
  const voucherId = input.voucherId === undefined || input.voucherId === null || input.voucherId === '' ? null : input.voucherId;
  if (claimId && voucherId) throw badRequest('INVALID_LINK', 'Link the fuel to a claim or to a petty cash voucher, not both');
  await needVehicle(sql, assetId);
  // Only a claim or voucher this person may see can be linked (claims are private to their claimant).
  if (claimId) {
    if (!isUuid(claimId) || !(await sql.query(`select 1 from expense_claims where id = $1::uuid`, [claimId])).rows[0]) throw badRequest('INVALID_LINK', 'That expense claim was not found');
  }
  if (voucherId) {
    if (!actor.can('pettycash', 'view') || !isUuid(voucherId) || !(await sql.query(`select 1 from petty_cash_vouchers where id = $1::uuid`, [voucherId])).rows[0]) {
      throw badRequest('INVALID_LINK', 'That petty cash voucher was not found');
    }
  }
  const id = deps.newId();
  await sql.query(
    `insert into vehicle_fuel (id, company_id, asset_id, filled_on, litres, amount_minor, odometer_km, claim_id, voucher_id, note, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5::numeric, $6::bigint, $7::int, $8::uuid, $9::uuid, $10, $11::uuid)`,
    [id, actor.companyId, assetId, date, litres, amount, odometer, claimId, voucherId, note, actor.userId],
  );
  await bumpOdometer(sql, actor, assetId, odometer);
  await audit(sql, actor, 'vehicle.fuel_logged', 'asset', assetId, { date, litres, amount });
  return { id };
}

/** A trip, by odometer readings. A billable trip belongs to a project and is charged by the kilometre. */
export async function addTrip(sql: Sql, deps: Deps, actor: Actor, assetId: string, input: { date?: unknown; startKm?: unknown; endKm?: unknown; purpose?: unknown; driver?: unknown; projectId?: unknown; billable?: unknown; ratePerKm?: unknown }) {
  assertCan(actor, 'assets', 'create');
  const date = assertDate(input?.date, 'The date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'A trip can’t be logged for the future');
  const startKm = km(input.startKm, 'Start', true)!;
  const endKm = km(input.endKm, 'End', true)!;
  if (endKm <= startKm) throw badRequest('INVALID_ODOMETER', 'The end reading is more than the start reading');
  const purpose = requiredText(input.purpose, 200, 'PURPOSE_REQUIRED', 'Say what the trip was for');
  const driver = optionalText(input.driver, 120, 'Driver');
  const billable = optionalBool(input.billable, 'Billable') ?? false;
  const projectId = input.projectId === undefined || input.projectId === null || input.projectId === '' ? null : input.projectId;
  const v = await needVehicle(sql, assetId);
  if (projectId && (!isUuid(projectId) || !(await sql.query(`select 1 from projects where id = $1::uuid`, [projectId])).rows[0])) throw badRequest('INVALID_PROJECT', 'That project was not found');
  let perKm = rate(input.ratePerKm);
  if (billable) {
    if (!projectId) throw badRequest('PROJECT_REQUIRED', 'A billable trip belongs to a project');
    perKm ??= v.rate === null ? null : Number(v.rate);
    if (perKm === null) throw badRequest('RATE_REQUIRED', 'Enter the rate per kilometre, or set one on the vehicle');
  } else {
    perKm = null;
  }
  const amount = billable ? (endKm - startKm) * perKm! : 0;
  const id = deps.newId();
  await sql.query(
    `insert into vehicle_trips (id, company_id, asset_id, trip_date, start_km, end_km, purpose, driver, project_id, billable, rate_per_km_minor, amount_minor, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5::int, $6::int, $7, $8, $9::uuid, $10, $11::bigint, $12::bigint, $13::uuid)`,
    [id, actor.companyId, assetId, date, startKm, endKm, purpose, driver, projectId, billable, perKm, amount, actor.userId],
  );
  await bumpOdometer(sql, actor, assetId, endKm);
  await audit(sql, actor, 'vehicle.trip_logged', 'asset', assetId, { date, km: endKm - startKm, billable, amount, projectId });
  return { id, km: endKm - startKm, amount };
}

/** Every vehicle with what it has used this year: fuel, kilometres, and mileage to bill. */
export async function listVehicles(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'assets', 'view');
  const today = kenyaDate(deps.now());
  const yearStart = `${today.slice(0, 4)}-01-01`;
  const { rows } = await sql.query<{
    id: string; tag: string; name: string; status: string; insurance_end: string | null; registration: string | null; make_model: string | null; inspection_due: string | null;
    service_due_on: string | null; service_due_km: number | null; odometer_km: number | null; holder: string | null; fuel: string; litres: string; km: string; billable: string; to_bill: string;
  }>(
    `select a.id, a.tag, a.name, a.status, a.insurance_end::text as insurance_end, v.registration, v.make_model, v.inspection_due::text as inspection_due,
            v.service_due_on::text as service_due_on, v.service_due_km, v.odometer_km, n.full_name as holder,
            coalesce((select sum(f.amount_minor) from vehicle_fuel f where f.asset_id = a.id and f.filled_on >= $1::date), 0)::text as fuel,
            coalesce((select sum(f.litres) from vehicle_fuel f where f.asset_id = a.id and f.filled_on >= $1::date), 0)::text as litres,
            coalesce((select sum(t.end_km - t.start_km) from vehicle_trips t where t.asset_id = a.id and t.trip_date >= $1::date), 0)::text as km,
            coalesce((select sum(t.amount_minor) from vehicle_trips t where t.asset_id = a.id and t.trip_date >= $1::date), 0)::text as billable,
            coalesce((select sum(t.amount_minor) from vehicle_trips t where t.asset_id = a.id and t.billable
                        and not exists (select 1 from invoice_trips x where x.trip_id = t.id and x.released_at is null)), 0)::text as to_bill
       from fixed_assets a join asset_categories c on c.id = a.category_id
       left join vehicles v on v.asset_id = a.id
       left join asset_custody k on k.asset_id = a.id and k.returned_on is null
       left join employee_names n on n.employee_id = k.employee_id
      where c.kind = 'vehicles' order by a.status = 'disposed', a.tag limit 1000`,
    [yearStart],
  );
  return {
    today,
    vehicles: rows.map((r) => ({
      id: r.id, tag: r.tag, name: r.name, status: r.status, registration: r.registration, makeModel: r.make_model, insuranceEnd: r.insurance_end, inspectionDue: r.inspection_due,
      serviceDueOn: r.service_due_on, serviceDueKm: r.service_due_km, odometerKm: r.odometer_km, holder: r.holder,
      fuelThisYear: Number(r.fuel), litresThisYear: Number(r.litres), kmThisYear: Number(r.km), billableThisYear: Number(r.billable),
      // Whatever the year: billable trips not on an invoice yet.
      toBill: Number(r.to_bill),
    })),
    can: { edit: actor.can('assets', 'edit'), log: actor.can('assets', 'create') },
  };
}
