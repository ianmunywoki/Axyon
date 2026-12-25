import { pgCode, type Sql } from '../db.js';
import { badRequest, conflict } from '../errors.js';
import { audit } from './books.js';
import type { LineInput } from './documents.js';
import { assertCan, type Actor } from './permissions.js';
import { isUuid } from './validate.js';

// Mileage onto invoices (migration 0063). A billable trip (services/equipment.ts) carries its distance,
// its rate and its amount, set when it was logged. An invoice line charges for one or more trips on
// projects of the invoice's client: the quantity is their kilometres and the price their rate, always
// from the trips and never from the request. A trip is on one live invoice line at most; a credit note
// that takes the line back in full frees its trips, ready for another invoice.
//
// Reading trips needs assets:view, as everywhere else: billing mileage takes that and invoices:create.

/** The most trips one invoice line charges for. */
const MAX_TRIPS = 500;

interface TripRow {
  id: string; trip_date: string; km: number; rate: string; amount: string; purpose: string; asset_id: string; vehicle: string; project_id: string; project: string; project_code: string;
  client_id: string | null; billed_on: string | null;
}
const TRIPS = `select t.id, t.trip_date::text as trip_date, t.end_km - t.start_km as km, t.rate_per_km_minor::text as rate, t.amount_minor::text as amount, t.purpose,
    t.asset_id, v.registration as vehicle, p.id as project_id, p.name as project, p.code as project_code, p.client_id,
    (select i.number from invoice_trips x join invoices i on i.id = x.invoice_id where x.trip_id = t.id and x.released_at is null) as billed_on
  from vehicle_trips t join vehicles v on v.asset_id = t.asset_id join projects p on p.id = t.project_id
  where t.billable and t.amount_minor > 0`;

/** A client's billable trips not on an invoice yet, oldest first, grouped as lines: one vehicle, project and rate each. */
export async function tripsToBill(sql: Sql, actor: Actor, clientId: unknown) {
  assertCan(actor, 'invoices', 'create');
  assertCan(actor, 'assets', 'view');
  if (!isUuid(clientId)) throw badRequest('INVALID_CLIENT', 'Choose a client from your list');
  const { rows } = await sql.query<TripRow>(
    `${TRIPS} and p.client_id = $1::uuid and not exists (select 1 from invoice_trips x where x.trip_id = t.id and x.released_at is null)
      order by t.trip_date, t.start_km, t.id limit 2000`,
    [clientId],
  );
  const groups = new Map<string, { vehicle: string; projectId: string; project: string; projectCode: string; rate: number; km: number; amount: number; from: string; to: string; trips: { id: string; date: string; km: number; amount: number; purpose: string }[] }>();
  for (const r of rows) {
    const base = `${r.asset_id}|${r.project_id}|${r.rate}`;
    let key = base;
    for (let n = 2; (groups.get(key)?.trips.length ?? 0) >= MAX_TRIPS; n++) key = `${base}|${n}`;
    const g = groups.get(key) ?? { vehicle: r.vehicle, projectId: r.project_id, project: r.project, projectCode: r.project_code, rate: Number(r.rate), km: 0, amount: 0, from: r.trip_date, to: r.trip_date, trips: [] };
    groups.set(key, g);
    g.km += r.km;
    g.amount += Number(r.amount);
    g.to = r.trip_date;
    g.trips.push({ id: r.id, date: r.trip_date, km: r.km, amount: Number(r.amount), purpose: r.purpose });
  }
  return { lines: [...groups.values()] };
}

interface PickedTrip { line: number; id: string; km: number; amount: number }

/**
 * Invoice lines that name trips, with the quantity and price taken from them. Everything else is left
 * as it came, for cleanLines to check. Call with the company lock held.
 */
export async function linesWithTrips(sql: Sql, actor: Actor, clientId: string, input: unknown): Promise<{ lines: LineInput[]; trips: PickedTrip[] }> {
  const lines = input as LineInput[];
  if (!Array.isArray(input) || !input.some((l) => l && typeof l === 'object' && l.tripIds !== undefined && l.tripIds !== null)) return { lines, trips: [] };
  assertCan(actor, 'assets', 'view');
  const trips: PickedTrip[] = [];
  const seen = new Set<string>();
  const out: LineInput[] = [];
  for (const [i, l] of lines.entries()) {
    if (!l || typeof l !== 'object' || l.tripIds === undefined || l.tripIds === null) {
      out.push(l);
      continue;
    }
    const ids = l.tripIds;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_TRIPS || !ids.every(isUuid)) throw badRequest('INVALID_TRIPS', `Line ${i + 1}: choose between 1 and ${MAX_TRIPS} trips`);
    if (l.itemId) throw badRequest('INVALID_TRIPS', `Line ${i + 1} charges for trips, so it can’t sell an item too`);
    for (const id of ids) {
      const key = id.toLowerCase();
      if (seen.has(key)) throw badRequest('INVALID_TRIPS', `Line ${i + 1}: the same trip is listed twice`);
      seen.add(key);
    }
    const { rows } = await sql.query<TripRow>(`${TRIPS} and t.id = any($1::uuid[])`, [ids]);
    // Not found, not billable and another client's all read the same.
    if (rows.length !== ids.length || rows.some((r) => r.client_id !== clientId)) throw badRequest('INVALID_TRIPS', `Line ${i + 1}: those are not billable trips on a project of this client`);
    const billed = rows.find((r) => r.billed_on);
    if (billed) throw conflict('TRIP_BILLED', `The trip of ${billed.trip_date} (${billed.purpose}) is already on ${billed.billed_on}. Nothing was issued.`);
    const rate = rows[0]!.rate;
    if (rows.some((r) => r.rate !== rate)) throw badRequest('INVALID_TRIPS', `Line ${i + 1}: trips at different rates go on lines of their own`);
    const { net: _n, ...rest } = l;
    out.push({ ...rest, quantity: rows.reduce((t, r) => t + r.km, 0), rate: Number(rate), project: rest.project ?? rows[0]!.project_code });
    for (const r of rows) trips.push({ line: i, id: r.id, km: r.km, amount: Number(r.amount) });
  }
  return { lines: out, trips };
}

/** Tie the trips to the invoice just written, in its own transaction. The unique index settles a race: a trip is billed once. */
export async function recordTrips(sql: Sql, actor: Actor, invoice: { id: string; number: string }, trips: PickedTrip[]) {
  if (trips.length === 0) return;
  try {
    await sql.query(
      `insert into invoice_trips (company_id, invoice_id, line_no, trip_id, km, amount_minor, created_by)
       select $1::uuid, $2::uuid, x.line_no, x.trip_id, x.km, x.amount, $3::uuid from jsonb_to_recordset($4::jsonb) as x(line_no int, trip_id uuid, km int, amount bigint)`,
      [actor.companyId, invoice.id, actor.userId, JSON.stringify(trips.map((t) => ({ line_no: t.line + 1, trip_id: t.id, km: t.km, amount: t.amount })))],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('TRIP_BILLED', 'One of those trips has just gone on another invoice. Nothing was issued.');
    throw err;
  }
  await audit(sql, actor, 'mileage.invoiced', 'invoice', invoice.id, { number: invoice.number, trips: trips.length, km: trips.reduce((t, x) => t + x.km, 0), amount: trips.reduce((t, x) => t + x.amount, 0) });
}

/** Free the trips on the lines (counted from 0) a credit note has just brought to nothing. */
export async function freeTrips(sql: Sql, actor: Actor, invoiceId: string, note: { id: string; number: string }, lines: number[]) {
  if (lines.length === 0) return;
  const { rows } = await sql.query(
    `update invoice_trips set released_at = now(), released_by = $2::uuid, credit_note_id = $3::uuid
      where invoice_id = $1::uuid and released_at is null and line_no = any($4::int[]) returning id`,
    [invoiceId, actor.userId, note.id, lines.map((l) => l + 1)],
  );
  if (rows.length) await audit(sql, actor, 'mileage.freed', 'invoice', invoiceId, { creditNote: note.number, trips: rows.length });
}

/** The mileage on an invoice, by line: how many trips, how far, and whether a credit note has freed them. */
export async function mileageOnInvoice(sql: Sql, invoiceId: string) {
  const { rows } = await sql.query<{ line_no: number; trips: number; km: number; amount: string; freed: boolean }>(
    `select line_no, count(*)::int as trips, sum(km)::int as km, sum(amount_minor)::text as amount, bool_and(released_at is not null) as freed
       from invoice_trips where invoice_id = $1::uuid group by line_no order by line_no`,
    [invoiceId],
  );
  return rows.map((r) => ({ line: r.line_no - 1, trips: r.trips, km: r.km, amount: Number(r.amount), freed: r.freed }));
}

