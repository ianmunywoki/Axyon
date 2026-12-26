import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, notFound } from '../errors.js';
import type { JobSpec } from '../worker.js';
import { audit, lockCompany } from './books.js';
import { PRIORITIES, weekOf, type Priority } from './desk.js';
import { DEFAULT_HOURS } from './desk-clock.js';
import { assertCan, type Actor } from './permissions.js';
import { isUuid, kenyaDate, optionalBool } from './validate.js';

// What a company promises at the help desk (migration 0045): its working hours, how soon a request is
// answered and resolved by priority, and the support plans that promise a client something of their own.
// Seeing them needs desk:view; changing any needs desk:admin. What is set here counts for requests raised,
// or given another priority or client, from then on: one already open keeps what it was promised.

/** Where every company starts, in working minutes (decision W2-D10). The database has the same (desk_promise). */
export const STARTING_TARGETS: Record<Priority, Target> = {
  urgent: { firstReply: 60, resolve: 240 }, high: { firstReply: 240, resolve: 480 }, normal: { firstReply: 480, resolve: 1440 }, low: { firstReply: 960, resolve: 2400 },
};
export interface Target { firstReply: number; resolve: number }
export type Targets = Record<Priority, Target>;

const TARGET_MIN = 5;
/** 240 working hours. */
const TARGET_MAX = 14_400;
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// ------------------------------------------------------------------ input

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

function readHours(input: unknown): { opens: (number | null)[]; closes: (number | null)[] } {
  if (!Array.isArray(input) || input.length !== 7) throw badRequest('INVALID_HOURS', 'Give the hours of all seven days, Monday first');
  const opens: (number | null)[] = [];
  const closes: (number | null)[] = [];
  let total = 0;
  input.forEach((d: unknown, i) => {
    if (d === null) {
      opens.push(null);
      closes.push(null);
      return;
    }
    const { opens: o, closes: c } = (d ?? {}) as Record<string, unknown>;
    if (!whole(o) || !whole(c) || o < 0 || c > 1440 || o >= c) throw badRequest('INVALID_HOURS', `On ${DAYS[i]}, work must end after it starts`);
    opens.push(o);
    closes.push(c);
    total += c - o;
  });
  if (total < 300) throw badRequest('INVALID_HOURS', 'A working week needs at least five hours in all, or no due time could be worked out');
  return { opens, closes };
}

function readTargets(input: unknown): Targets {
  const out = {} as Targets;
  for (const p of PRIORITIES) {
    const t = ((input ?? {}) as Record<string, unknown>)[p] as Record<string, unknown> | undefined;
    const { firstReply, resolve } = t ?? {};
    for (const v of [firstReply, resolve]) {
      if (!whole(v) || v < TARGET_MIN || v > TARGET_MAX) throw badRequest('INVALID_TARGET', `Each ${p} target is between 5 minutes and 240 working hours`);
    }
    if ((resolve as number) < (firstReply as number)) throw badRequest('INVALID_TARGET', `A request can’t be due to be resolved before its first reply is due (${p})`);
    out[p] = { firstReply: firstReply as number, resolve: resolve as number };
  }
  return out;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function readDate(v: unknown, label: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v || v < '2000-01-01' || v > '2199-12-31') {
    throw badRequest('INVALID_DATE', `${label} is not a date`);
  }
  return v;
}
const optionalId = (v: unknown, code: string, message: string): string | null => {
  if (v === undefined || v === null || v === '') return null;
  if (!isUuid(v)) throw badRequest(code, message);
  return v.toLowerCase();
};

// ---------------------------------------------------------------- reading

interface TargetRow { plan_id: string | null; priority: Priority; first_response_minutes: number; resolution_minutes: number }
const targetsFrom = (rows: TargetRow[], start: Targets): Targets => {
  const out = structuredClone(start);
  for (const r of rows) out[r.priority] = { firstReply: r.first_response_minutes, resolve: r.resolution_minutes };
  return out;
};

interface PlanRow {
  id: string; client_id: string; client: string; name: string; recurring_invoice_id: string | null; frequency: string | null; project_id: string | null; project: string | null;
  hours_included: string | null; starts_on: string; ends_on: string | null; status: 'active' | 'ended'; ended_on: string | null; created_by: string | null; version: string;
}
const PLANS = `
  select p.id, p.client_id, c.name as client, p.name, p.recurring_invoice_id, i.frequency, p.project_id, j.name as project, p.hours_included::text as hours_included,
         p.starts_on::text as starts_on, p.ends_on::text as ends_on, p.status, (p.ended_at at time zone 'Africa/Nairobi')::date::text as ended_on, u.display_name as created_by, p.updated_at::text as version
    from support_plans p join clients c on c.id = p.client_id
    left join recurring_invoices i on i.id = p.recurring_invoice_id left join projects j on j.id = p.project_id left join users u on u.id = p.created_by`;

/** Hours, targets and plans, as set now. */
export async function getDeskSetup(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'desk', 'view');
  const { rows: [s] } = await sql.query<{ opens: (number | null)[]; closes: (number | null)[]; auto_close_days: number; rating_on: boolean }>(`select to_jsonb(opens) as opens, to_jsonb(closes) as closes, auto_close_days, rating_on from desk_settings`);
  const { rows: targets } = await sql.query<TargetRow>(`select plan_id, priority, first_response_minutes, resolution_minutes from desk_targets`);
  const { rows: plans } = await sql.query<PlanRow>(`${PLANS} order by p.status, lower(c.name), p.starts_on desc, p.id limit 500`);
  const { rows: [list] } = await sql.query<{ through: number }>(`select max(extract(year from day))::int as through from kenya_holidays`);
  const today = kenyaDate(deps.now());
  const own = targetsFrom(targets.filter((t) => t.plan_id === null), STARTING_TARGETS);
  return {
    hours: s ? weekOf(s.opens, s.closes) : DEFAULT_HOURS,
    autoCloseDays: s?.auto_close_days ?? 7,
    /** Whether a client is asked how it went, once a request is closed. */
    ratingOn: s?.rating_on ?? false,
    /** The last year whose public holidays Axyon knows, and whether it is in its last quarter or past: long targets then run beyond the list. */
    holidays: { through: list!.through, runningOut: today > `${list!.through}-09-30` },
    targets: own,
    plans: plans.map((p) => {
      const mine = targets.filter((t) => t.plan_id === p.id);
      return {
        id: p.id, client: { id: p.client_id, name: p.client }, name: p.name,
        invoice: p.recurring_invoice_id ? { id: p.recurring_invoice_id, repeats: p.frequency } : null,
        project: p.project_id ? { id: p.project_id, name: p.project } : null,
        hoursIncluded: p.hours_included === null ? null : Number(p.hours_included), startsOn: p.starts_on, endsOn: p.ends_on,
        // One whose last day has passed covers nobody, though nobody ended it.
        state: p.status === 'ended' || (p.ends_on !== null && p.ends_on < today) ? ('ended' as const) : p.starts_on > today ? ('coming' as const) : ('active' as const),
        endedOn: p.ended_on ?? (p.ends_on !== null && p.ends_on < today ? p.ends_on : null),
        /** Null: the company's own targets. */
        targets: mine.length ? targetsFrom(mine, own) : null,
      };
    }),
    can: { change: actor.can('desk', 'admin') },
  };
}

/** What a plan for this client may point at: its repeating invoices and its projects, by name alone. */
export async function planChoices(sql: Sql, actor: Actor, client: unknown) {
  assertCan(actor, 'desk', 'admin');
  assertCan(actor, 'clients', 'view');
  if (!isUuid(client)) throw badRequest('INVALID_CLIENT', 'Choose a client from the list');
  const { rows: invoices } = await sql.query<{ id: string; repeats: string; next: string | null }>(
    `select id, frequency as repeats, next_date::text as next from recurring_invoices where client_id = $1::uuid and status <> 'ended' order by created_at, id limit 100`, [client]);
  const { rows: projects } = await sql.query<{ id: string; name: string }>(
    `select id, name from projects where client_id = $1::uuid and status not in ('done', 'cancelled') order by lower(name), id limit 200`, [client]);
  return { invoices, projects };
}

// ---------------------------------------------------------------- changing

/** The company's working hours, when a resolved request closes by itself, and whether clients are asked how it went (left out: as it was). */
export async function saveDeskSettings(sql: Sql, deps: Deps, actor: Actor, input: Record<string, unknown>) {
  assertCan(actor, 'desk', 'admin');
  const { opens, closes } = readHours(input.hours);
  const days = input.autoCloseDays;
  if (!whole(days) || days < 1 || days > 90) throw badRequest('INVALID_DAYS', 'A resolved request closes by itself after 1 to 90 days');
  const rating = optionalBool(input.ratingOn, 'Asking clients how it went') ?? null;
  await lockCompany(sql, actor.companyId);
  await sql.query(
    `insert into desk_settings (company_id, opens, closes, auto_close_days, rating_on) values (app_company_id(), $1::int[], $2::int[], $3::int, coalesce($4::boolean, false))
     on conflict (company_id) do update set opens = excluded.opens, closes = excluded.closes, auto_close_days = excluded.auto_close_days, rating_on = coalesce($4::boolean, desk_settings.rating_on)`, [opens, closes, days, rating]);
  await audit(sql, actor, 'desk.settings_changed', 'company', actor.companyId, { opens, closes, autoCloseDays: days, ...(rating === null ? {} : { ratingOn: rating }) });
  return getDeskSetup(sql, deps, actor);
}

async function writeTargets(sql: Sql, plan: string | null, t: Targets) {
  for (const p of PRIORITIES) {
    await sql.query(
      `insert into desk_targets (company_id, plan_id, priority, first_response_minutes, resolution_minutes) values (app_company_id(), $1::uuid, $2, $3::int, $4::int)
       on conflict (company_id, plan_id, priority) do update set first_response_minutes = excluded.first_response_minutes, resolution_minutes = excluded.resolution_minutes`,
      [plan, p, t[p].firstReply, t[p].resolve]);
  }
}

/** The company's own targets: what applies where no plan says otherwise. */
export async function saveDeskTargets(sql: Sql, deps: Deps, actor: Actor, input: Record<string, unknown>) {
  assertCan(actor, 'desk', 'admin');
  const targets = readTargets(input.targets);
  await lockCompany(sql, actor.companyId);
  await writeTargets(sql, null, targets);
  await audit(sql, actor, 'desk.targets_changed', 'company', actor.companyId, { targets });
  return getDeskSetup(sql, deps, actor);
}

function readPlan(input: Record<string, unknown>) {
  const name = typeof input.name === 'string' ? input.name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim() : '';
  if (!name || name.length > 120) throw badRequest('INVALID_NAME', 'Give the plan a name of up to 120 characters');
  const startsOn = readDate(input.startsOn, 'The first day');
  if (!startsOn) throw badRequest('INVALID_DATE', 'Say when the plan starts');
  const endsOn = readDate(input.endsOn, 'The last day');
  if (endsOn && endsOn < startsOn) throw badRequest('INVALID_DATE', 'The last day can’t be before the first');
  const h = input.hoursIncluded ?? null;
  if (h !== null && !(typeof h === 'number' && h > 0 && h <= 1000 && Math.abs(h * 100 - Math.round(h * 100)) < 1e-6)) throw badRequest('INVALID_HOURS_INCLUDED', 'Hours included are more than 0 and at most 1,000 a month');
  return {
    name, startsOn, endsOn, hours: h as number | null,
    invoice: optionalId(input.recurringInvoiceId, 'INVALID_INVOICE', 'Choose one of this client’s repeating invoices'),
    project: optionalId(input.projectId, 'INVALID_PROJECT', 'Choose one of this client’s projects'),
    targets: input.targets === undefined || input.targets === null ? null : readTargets(input.targets),
  };
}
type PlanInput = ReturnType<typeof readPlan>;

async function checkLinks(sql: Sql, client: string, p: PlanInput, was?: { invoice: string | null; project: string | null }) {
  if (p.invoice && p.invoice !== was?.invoice) {
    const { rows } = await sql.query(`select 1 from recurring_invoices where id = $1::uuid and client_id = $2::uuid and status <> 'ended'`, [p.invoice, client]);
    if (!rows[0]) throw badRequest('INVALID_INVOICE', 'Choose one of this client’s repeating invoices');
  }
  if (p.project && p.project !== was?.project) {
    const { rows } = await sql.query(`select 1 from projects where id = $1::uuid and client_id = $2::uuid`, [p.project, client]);
    if (!rows[0]) throw badRequest('INVALID_PROJECT', 'Choose one of this client’s projects');
  }
}

/** Promise a client something of their own. One active plan at a time. */
export async function createPlan(sql: Sql, deps: Deps, actor: Actor, input: Record<string, unknown>) {
  assertCan(actor, 'desk', 'admin');
  assertCan(actor, 'clients', 'view');
  const client = input.clientId;
  if (!isUuid(client)) throw badRequest('INVALID_CLIENT', 'Choose a client from the list');
  const p = readPlan(input);
  await lockCompany(sql, actor.companyId);
  const { rows: [c] } = await sql.query(`select 1 from clients where id = $1::uuid and archived_at is null`, [client]);
  if (!c) throw badRequest('INVALID_CLIENT', 'Choose a client from the list');
  await checkLinks(sql, client, p);
  // One whose last day has passed makes room by itself.
  await sql.query(`update support_plans set status = 'ended' where client_id = $1::uuid and status = 'active' and ends_on < $2::date`, [client, kenyaDate(deps.now())]);
  const { rows: held } = await sql.query<{ name: string }>(`select name from support_plans where client_id = $1::uuid and status = 'active'`, [client]);
  if (held[0]) throw conflict('PLAN_EXISTS', `This client already has “${held[0].name}”. End it first, or change it.`);
  const { rows: [made] } = await sql.query<{ id: string }>(
    `insert into support_plans (company_id, client_id, name, recurring_invoice_id, project_id, hours_included, starts_on, ends_on, created_by)
     values (app_company_id(), $1::uuid, $2, $3::uuid, $4::uuid, $5::numeric, $6::date, $7::date, $8::uuid) returning id`,
    [client, p.name, p.invoice, p.project, p.hours, p.startsOn, p.endsOn, actor.userId]);
  if (p.targets) await writeTargets(sql, made!.id, p.targets);
  await audit(sql, actor, 'support_plan.added', 'support_plan', made!.id, { clientId: client, ...p });
  return getDeskSetup(sql, deps, actor);
}

async function holdPlan(sql: Sql, id: string) {
  if (!isUuid(id)) throw notFound('Plan');
  const { rows } = await sql.query<{ id: string; client_id: string; name: string; status: string; recurring_invoice_id: string | null; project_id: string | null }>(
    `select id, client_id, name, status, recurring_invoice_id, project_id from support_plans where id = $1::uuid for update`, [id]);
  if (!rows[0]) throw notFound('Plan');
  if (rows[0].status === 'ended') throw conflict('PLAN_ENDED', 'That plan has ended and stays as it was. Add a new one instead.');
  return rows[0];
}

/** Change a plan. Whose it is never changes. */
export async function updatePlan(sql: Sql, deps: Deps, actor: Actor, id: string, input: Record<string, unknown>) {
  assertCan(actor, 'desk', 'admin');
  const p = readPlan(input);
  await lockCompany(sql, actor.companyId);
  const was = await holdPlan(sql, id);
  await checkLinks(sql, was.client_id, p, { invoice: was.recurring_invoice_id, project: was.project_id });
  await sql.query(
    `update support_plans set name = $2, recurring_invoice_id = $3::uuid, project_id = $4::uuid, hours_included = $5::numeric, starts_on = $6::date, ends_on = $7::date where id = $1::uuid`,
    [was.id, p.name, p.invoice, p.project, p.hours, p.startsOn, p.endsOn]);
  if (p.targets) await writeTargets(sql, was.id, p.targets);
  else await sql.query(`delete from desk_targets where plan_id = $1::uuid`, [was.id]);
  await audit(sql, actor, 'support_plan.changed', 'support_plan', was.id, { ...p });
  return getDeskSetup(sql, deps, actor);
}

/** End a plan today. It is kept, and never comes back. */
export async function endPlan(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'desk', 'admin');
  await lockCompany(sql, actor.companyId);
  const was = await holdPlan(sql, id);
  await sql.query(`update support_plans set status = 'ended' where id = $1::uuid`, [was.id]);
  await audit(sql, actor, 'support_plan.ended', 'support_plan', was.id, { name: was.name });
  return getDeskSetup(sql, deps, actor);
}

// ----------------------------------------------------------------- Home

/** Requests past their target: every one for people who run the help desk, their own for everyone else. Null when there is none. */
export async function lateRequests(sql: Sql, actor: Actor) {
  const mine = !actor.can('desk', 'edit');
  const { rows } = await sql.query<{ id: string; number: string }>(
    `select id, number from tickets
      where status <> 'closed' and ((first_responded_at is null and first_response_due < now()) or (paused_since is null and resolution_due < now()))
        and ($1::uuid is null or assignee_id = $1::uuid) order by least(first_response_due, resolution_due), id`, [mine ? actor.userId : null]);
  if (!rows[0]) return null;
  return { kind: 'requests_late' as const, tone: 'critical' as const, count: rows.length, mine, request: { id: rows[0].id, number: rows[0].number } };
}

// ------------------------------------------------------------- the worker

const WATCH_BATCH = 100;

/**
 * Every five minutes: warns whoever has a request at 75% of a target, marks a target missed and tells the
 * people who run the help desk, says when a request has lain unassigned for 30 working minutes, and closes
 * what has stayed resolved. All of it, and that each is done once, is the database's (desk_watch, 0045).
 */
export const deskWatchJob: JobSpec = {
  name: 'desk.watch',
  whileClosed: 'run',
  everySeconds: 300,
  due: async (sql, deps) => (await sql.query<{ id: string }>(`select desk_watch_companies($1::timestamptz) as id`, [deps.now().toISOString()])).rows.map((r) => ({ companyId: r.id })),
  handle: async (deps, companyId, _items, _inCompany, budget) => {
    let changed = 0;
    do {
      const n = await deps.db.run('axyon_worker', { companyId }, async (sql) => (await sql.query<{ n: number }>(`select desk_watch($1::timestamptz, $2::int) as n`, [deps.now().toISOString(), WATCH_BATCH])).rows[0]!.n);
      changed += n;
      if (n < WATCH_BATCH) break;
    } while (!budget.expired());
    return { changed };
  },
};
