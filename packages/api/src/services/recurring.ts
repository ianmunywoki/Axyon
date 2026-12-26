import { chargesVat, dollarTotals } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { ledgerFor, audit, lockCompany } from './books.js';
import { clientForInvoice } from './clients.js';
import { assertMayChargeVat, cleanLines, lineTotals, type CleanLine } from './documents.js';
import { currencyOn } from './fx.js';
import { assertDollarsOn, cleanCurrency } from './fx-documents.js';
import { createInvoice, type CreateInvoiceInput } from './invoicing.js';
import { assertCan, type Actor } from './permissions.js';
import { addDays, assertDate, isUuid, kenyaDate, optionalText } from './validate.js';
import { runJobBody, type JobSpec } from '../worker.js';

// Recurring invoices (migration 0019). A schedule makes a draft on each of its dates; a person checks
// the draft and issues it as an ordinary invoice. Axyon never issues one by itself: an issued invoice
// carries VAT and goes to eTIMS, so that stays a person's action.
//
// Drafts are made by the background worker inside the API process (recurringDraftsJob, worker.ts),
// which also catches up on dates missed while the API was down. It is safe with several API
// instances: the worker lets one process run the job at a time, one draft per schedule and date is a
// unique key in the database, each schedule row is locked while its drafts are made, and each company
// is taken by one instance at a time (an advisory lock).

export const FREQUENCIES = ['monthly', 'quarterly', 'yearly'] as const;
export type Frequency = (typeof FREQUENCIES)[number];
const STEP_MONTHS: Record<Frequency, number> = { monthly: 1, quarterly: 3, yearly: 12 };

/** Most drafts one schedule makes in one run, so a long outage cannot turn into an unbounded loop. */
export const MAX_CATCH_UP = 60;
/** How often the scheduler looks for dates that have come. */
export const SCHEDULER_EVERY_MS = 15 * 60_000;

export interface DayRule {
  /** 1 to 31; in a shorter month, its last day. Null with lastDay. */
  day: number | null;
  lastDay: boolean;
}

// ------------------------------------------------------------------ dates

const pad = (n: number) => String(n).padStart(2, '0');
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function dateIn(y: number, m: number, rule: DayRule): string {
  const last = daysIn(y, m);
  const d = rule.lastDay ? last : Math.min(rule.day ?? 1, last);
  return `${y}-${pad(m)}-${pad(d)}`;
}

function addMonths(date: string, n: number): [number, number] {
  const t = Number(date.slice(0, 4)) * 12 + (Number(date.slice(5, 7)) - 1) + n;
  return [Math.floor(t / 12), (t % 12) + 1];
}

/** The first date on or after `start`: in the start month if the day has not passed, else one step on. */
export function firstDate(start: string, rule: DayRule, frequency: Frequency): string {
  const [y, m] = addMonths(start, 0);
  const d = dateIn(y, m, rule);
  if (d >= start) return d;
  const [y2, m2] = addMonths(start, STEP_MONTHS[frequency]);
  return dateIn(y2, m2, rule);
}

/** The date after `date`. The day comes from the rule each time, so 31 Jan, 28 Feb, 31 Mar for day 31. */
export function nextDate(date: string, rule: DayRule, frequency: Frequency): string {
  const [y, m] = addMonths(date, STEP_MONTHS[frequency]);
  return dateIn(y, m, rule);
}

// ------------------------------------------------------------- schedules

export interface ScheduleInput {
  clientId?: unknown;
  lines?: unknown;
  termsDays?: unknown;
  poNumber?: unknown;
  notes?: unknown;
  frequency?: unknown;
  /** 1 to 31. Leave out with lastDay. */
  dayOfMonth?: unknown;
  lastDay?: unknown;
  startDate?: unknown;
  /** One of these, or neither (until ended). */
  endDate?: unknown;
  times?: unknown;
  /** The invoice this schedule repeats, if made from one. */
  fromInvoiceId?: unknown;
  /** KES unless said. A schedule in USD holds dollars alone: its shillings are worked out on the day each draft is issued. */
  currency?: unknown;
}

/** A line of a repeating invoice in dollars: no shillings on it, and no VAT until its day. */
type RepeatingLine = CleanLine & { fx?: { rate?: number; net: number } };

interface ScheduleRow {
  id: string;
  client_id: string;
  client_name: string;
  lines: RepeatingLine[];
  currency: string;
  terms_days: number;
  po_number: string | null;
  notes: string | null;
  frequency: Frequency;
  day_of_month: number | null;
  last_day: boolean;
  start_date: string;
  end_date: string | null;
  max_count: number | null;
  next_date: string | null;
  made_count: number;
  status: 'active' | 'paused' | 'ended';
  source_invoice_id: string | null;
  created_at: string;
  creator: string | null;
  ready: number;
}

const SCHEDULE_COLUMNS = `r.id, r.client_id, c.name as client_name, r.lines, r.currency, r.terms_days, r.po_number, r.notes, r.frequency, r.day_of_month, r.last_day,
  r.start_date::text as start_date, r.end_date::text as end_date, r.max_count, r.next_date::text as next_date, r.made_count, r.status,
  r.source_invoice_id, r.created_at::text as created_at, u.display_name as creator,
  (select count(*)::int from recurring_invoice_drafts d where d.schedule_id = r.id and d.status = 'ready') as ready`;
const SCHEDULE_FROM = `from recurring_invoices r join clients c on c.id = r.client_id left join users u on u.id = r.created_by`;

/** It charges VAT and the company isn't registered: the schedule makes no draft, and a draft made before can't be issued as it is. The pages say so. */
const waitsForVat = (actor: Actor, lines: CleanLine[]) => !actor.vatRegistered && lines.some((l) => chargesVat(l.vat));

/** What the lines come to in their own currency. For dollars that is all there is: `net`, `vat` and `gross` say nothing of shillings, and `foreign` has them. */
function repeatingTotals(r: { lines: RepeatingLine[]; currency: string }, date: string) {
  if (r.currency === 'KES') return lineTotals(r.lines, date);
  return { net: null, vat: null, gross: null, currency: 'USD' as const, foreign: dollarTotals(r.lines, date) };
}

function scheduleView(actor: Actor, r: ScheduleRow, today: string, dollarsOn: boolean) {
  const totals = repeatingTotals(r, r.next_date ?? today);
  return {
    id: r.id,
    clientId: r.client_id,
    client: r.client_name,
    frequency: r.frequency,
    dayOfMonth: r.day_of_month,
    lastDay: r.last_day,
    startDate: r.start_date,
    endDate: r.end_date,
    times: r.max_count,
    nextDate: r.next_date,
    made: r.made_count,
    status: r.status,
    ready: r.ready,
    termsDays: r.terms_days,
    poNumber: r.po_number,
    notes: r.notes,
    lines: r.lines,
    ...totals,
    fromInvoiceId: r.source_invoice_id,
    createdBy: r.creator,
    createdAt: r.created_at,
    waitsForVat: r.status !== 'ended' && waitsForVat(actor, r.lines),
    /** Dollars are off: it makes no draft and keeps its date, until they are on again. */
    ...(r.currency !== 'KES' && r.status !== 'ended' && !dollarsOn ? { waitsForDollars: true } : {}),
  };
}

function dayRuleFrom(input: ScheduleInput): DayRule {
  if (input.lastDay === true) {
    if (input.dayOfMonth !== undefined && input.dayOfMonth !== null) throw badRequest('INVALID_DAY', 'Choose a day of the month or the last day, not both');
    return { day: null, lastDay: true };
  }
  if (input.lastDay !== undefined && input.lastDay !== false) throw badRequest('INVALID_FIELD', 'Last day must be true or false');
  const d = input.dayOfMonth;
  if (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > 31) throw badRequest('INVALID_DAY', 'Choose a day of the month from 1 to 31, or the last day');
  return { day: d, lastDay: false };
}

/** Make a schedule. Drafts for any date already come (today included) are made straight away. */
export async function createSchedule(sql: Sql, deps: Deps, actor: Actor, input: ScheduleInput) {
  assertCan(actor, 'invoices', 'create');
  if (!input || typeof input !== 'object') throw badRequest('INVALID_FIELD', 'Send the schedule');
  const client = await clientForInvoice(sql, input.clientId);
  const ledger = await ledgerFor(sql, actor.companyId);
  const cleaned = cleanLines(ledger, input.lines);
  assertMayChargeVat(actor, cleaned);
  const currency = cleanCurrency(input.currency);
  if (currency !== 'KES') await assertDollarsOn(sql);
  const lines = currency === 'KES' ? cleaned : cleaned.map(({ net, rate, ...l }) => ({ ...l, fx: { ...(rate === undefined ? {} : { rate }), net } }));
  const termsDays = input.termsDays ?? client.paymentTermsDays;
  if (typeof termsDays !== 'number' || !Number.isInteger(termsDays) || termsDays < 0 || termsDays > 365) {
    throw badRequest('INVALID_TERMS', 'Payment terms are between 0 and 365 days');
  }
  const poNumber = optionalText(input.poNumber, 60, 'Purchase order number');
  const notes = optionalText(input.notes, 1000, 'Note');
  if (!FREQUENCIES.includes(input.frequency as Frequency)) throw badRequest('INVALID_FREQUENCY', 'Choose monthly, quarterly or yearly');
  const frequency = input.frequency as Frequency;
  const rule = dayRuleFrom(input);

  const today = kenyaDate(deps.now());
  const startDate = assertDate(input.startDate, 'Start date');
  if (startDate < addDays(today, -31)) throw badRequest('INVALID_DATE', 'The start date can be at most a month ago');
  if (startDate > addDays(today, 731)) throw badRequest('INVALID_DATE', 'The start date can be at most two years ahead');

  const hasEnd = input.endDate !== undefined && input.endDate !== null && input.endDate !== '';
  const hasTimes = input.times !== undefined && input.times !== null;
  if (hasEnd && hasTimes) throw badRequest('INVALID_END', 'Choose an end date or a number of times, not both');
  const endDate = hasEnd ? assertDate(input.endDate, 'End date') : null;
  let times: number | null = null;
  if (hasTimes) {
    if (typeof input.times !== 'number' || !Number.isInteger(input.times) || input.times < 1 || input.times > 1000) {
      throw badRequest('INVALID_TIMES', 'The number of times is between 1 and 1,000');
    }
    times = input.times;
  }
  const first = firstDate(startDate, rule, frequency);
  if (endDate && endDate < first) throw badRequest('INVALID_END', `The end date is before the first invoice date, ${first}`);

  let fromInvoiceId: string | null = null;
  if (input.fromInvoiceId !== undefined && input.fromInvoiceId !== null) {
    if (!isUuid(input.fromInvoiceId)) throw notFound('Invoice');
    const { rows } = await sql.query<{ id: string }>(`select id from invoices where id = $1::uuid`, [input.fromInvoiceId]);
    if (!rows[0]) throw notFound('Invoice');
    fromInvoiceId = rows[0].id;
  }

  const id = deps.newId();
  await sql.query(
    `insert into recurring_invoices (id, company_id, client_id, lines, terms_days, po_number, notes, frequency, day_of_month, last_day,
                                     start_date, end_date, max_count, next_date, source_invoice_id, created_by, currency)
     values ($1::uuid, $2::uuid, $3::uuid, $4::jsonb, $5::int, $6, $7, $8, $9::smallint, $10, $11::date, $12::date, $13::int, $14::date, $15::uuid, $16::uuid, $17)`,
    [id, actor.companyId, client.id, JSON.stringify(lines), termsDays, poNumber, notes, frequency, rule.day, rule.lastDay,
      startDate, endDate, times, first, fromInvoiceId, actor.userId, currency],
  );
  await audit(sql, actor, 'recurring.created', 'recurring_invoice', id, { client: client.name, frequency, first, endDate, times, fromInvoiceId });
  await makeDueDrafts(sql, today, id);
  return getSchedule(sql, deps, actor, id);
}

async function scheduleRow(sql: Sql, id: string): Promise<ScheduleRow> {
  if (!isUuid(id)) throw notFound('Recurring invoice');
  const { rows } = await sql.query<ScheduleRow>(`select ${SCHEDULE_COLUMNS} ${SCHEDULE_FROM} where r.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Recurring invoice');
  return rows[0];
}

export async function listSchedules(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'invoices', 'view');
  const today = kenyaDate(deps.now());
  const { rows } = await sql.query<ScheduleRow>(
    `select ${SCHEDULE_COLUMNS} ${SCHEDULE_FROM}
      order by (r.status = 'ended'), r.next_date nulls last, c.name limit 500`,
  );
  const on = await currencyOn(sql);
  return rows.map((r) => scheduleView(actor, r, today, on));
}

/** One schedule and its history: every draft it made, and the invoice each became. */
export async function getSchedule(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'view');
  const r = await scheduleRow(sql, id);
  const { rows } = await sql.query<{ id: string; run_date: string; status: string; invoice_id: string | null; number: string | null; made_at: string; decider: string | null; decided_at: string | null }>(
    `select d.id, d.run_date::text as run_date, d.status, d.invoice_id, i.number, d.made_at::text as made_at, u.display_name as decider, d.decided_at::text as decided_at
       from recurring_invoice_drafts d left join invoices i on i.id = d.invoice_id left join users u on u.id = d.decided_by
      where d.schedule_id = $1::uuid order by d.run_date desc limit 500`,
    [r.id],
  );
  return {
    ...scheduleView(actor, r, kenyaDate(deps.now()), await currencyOn(sql)),
    history: rows.map((d) => ({ id: d.id, date: d.run_date, status: d.status, invoiceId: d.invoice_id, invoiceNumber: d.number, madeAt: d.made_at, decidedBy: d.decider, decidedAt: d.decided_at })),
  };
}

async function lockedSchedule(sql: Sql, id: string) {
  if (!isUuid(id)) throw notFound('Recurring invoice');
  const { rows } = await sql.query<{ id: string; status: string; next_date: string | null; frequency: Frequency; day_of_month: number | null; last_day: boolean; end_date: string | null; max_count: number | null; made_count: number }>(
    `select id, status, next_date::text as next_date, frequency, day_of_month, last_day, end_date::text as end_date, max_count, made_count
       from recurring_invoices where id = $1::uuid for update`,
    [id],
  );
  if (!rows[0]) throw notFound('Recurring invoice');
  return rows[0];
}

/** Stop making drafts until resumed. Drafts already made stay. */
export async function pauseSchedule(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'edit');
  const r = await lockedSchedule(sql, id);
  if (r.status !== 'active') throw conflict('NOT_ACTIVE', r.status === 'paused' ? 'This schedule is already paused' : 'This schedule has ended');
  await sql.query(`update recurring_invoices set status = 'paused', updated_at = now() where id = $1::uuid`, [r.id]);
  await audit(sql, actor, 'recurring.paused', 'recurring_invoice', r.id, {});
  return getSchedule(sql, deps, actor, r.id);
}

/** Start again from the next date still to come: dates passed while paused are not made. */
export async function resumeSchedule(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'edit');
  const r = await lockedSchedule(sql, id);
  if (r.status !== 'paused') throw conflict('NOT_PAUSED', r.status === 'active' ? 'This schedule is already running' : 'This schedule has ended');
  const today = kenyaDate(deps.now());
  const rule = { day: r.day_of_month, lastDay: r.last_day };
  let next = r.next_date!;
  for (let i = 0; next < today && i < 10_000; i++) next = nextDate(next, rule, r.frequency);
  const finished = (r.end_date !== null && next > r.end_date) || (r.max_count !== null && r.made_count >= r.max_count);
  await sql.query(
    `update recurring_invoices set status = $2, next_date = $3::date, updated_at = now(), ended_at = case when $2 = 'ended' then now() else null end where id = $1::uuid`,
    [r.id, finished ? 'ended' : 'active', finished ? null : next],
  );
  await audit(sql, actor, 'recurring.resumed', 'recurring_invoice', r.id, { next: finished ? null : next });
  if (!finished) await makeDueDrafts(sql, today, r.id);
  return getSchedule(sql, deps, actor, r.id);
}

/** End for good. Drafts already made stay, to issue or skip. */
export async function endSchedule(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'edit');
  const r = await lockedSchedule(sql, id);
  if (r.status === 'ended') throw conflict('ALREADY_ENDED', 'This schedule has already ended');
  await sql.query(
    `update recurring_invoices set status = 'ended', next_date = null, ended_by = $2::uuid, ended_at = now(), updated_at = now() where id = $1::uuid`,
    [r.id, actor.userId],
  );
  await audit(sql, actor, 'recurring.ended', 'recurring_invoice', r.id, {});
  return getSchedule(sql, deps, actor, r.id);
}

// ------------------------------------------------------------ the drafts

/**
 * Make the drafts that are due by `today`, in the current company (row-level security set), for every
 * active schedule or just one. Each schedule row is locked first, so a second run waits and then finds
 * nothing left; the unique key (schedule, date) is the last word if anything still overlaps. Returns
 * how many drafts were made.
 *
 * A schedule that charges VAT makes none while the company isn't registered for it: it stays due, and Home and the Repeating page say so.
 */
export async function makeDueDrafts(sql: Sql, today: string, scheduleId?: string): Promise<number> {
  const { rows } = await sql.query<{ id: string; client_id: string; lines: unknown; currency: string; terms_days: number; po_number: string | null; notes: string | null; frequency: Frequency; day_of_month: number | null; last_day: boolean; end_date: string | null; max_count: number | null; made_count: number; next_date: string }>(
    `select id, client_id, lines, currency, terms_days, po_number, notes, frequency, day_of_month, last_day, end_date::text as end_date, max_count, made_count, next_date::text as next_date
       from recurring_invoices
      where status = 'active' and next_date <= $1::date and ($2::uuid is null or id = $2::uuid)
        and (app_vat_registered() or not lines_charge_vat(lines))
        -- One in dollars while dollars are off waits and keeps its date; the others carry on.
        and currency_is_on(currency)
      order by next_date, id
      for update`,
    [today, scheduleId ?? null],
  );
  let made = 0;
  for (const r of rows) {
    const rule = { day: r.day_of_month, lastDay: r.last_day };
    let next = r.next_date;
    let count = r.made_count;
    for (let i = 0; i < MAX_CATCH_UP && next <= today; i++) {
      if (r.end_date !== null && next > r.end_date) break;
      if (r.max_count !== null && count >= r.max_count) break;
      const ins = await sql.query<{ id: string }>(
        `insert into recurring_invoice_drafts (company_id, schedule_id, run_date, client_id, lines, terms_days, po_number, notes, currency)
         values (app_company_id(), $1::uuid, $2::date, $3::uuid, $4::jsonb, $5::int, $6, $7, $8)
         on conflict (company_id, schedule_id, run_date) do nothing
         returning id`,
        [r.id, next, r.client_id, JSON.stringify(r.lines), r.terms_days, r.po_number, r.notes, r.currency],
      );
      count += 1;
      if (ins.rows[0]) {
        made += 1;
        await sql.query(
          `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
           values (app_company_id(), null, 'recurring.draft_made', 'recurring_invoice', $1, $2::jsonb)`,
          [r.id, JSON.stringify({ date: next, draftId: ins.rows[0].id })],
        );
      }
      next = nextDate(next, rule, r.frequency);
    }
    const { rows: c } = await sql.query<{ n: number }>(`select count(*)::int as n from recurring_invoice_drafts where schedule_id = $1::uuid`, [r.id]);
    const total = c[0]!.n;
    const finished = (r.end_date !== null && next > r.end_date) || (r.max_count !== null && total >= r.max_count);
    await sql.query(
      `update recurring_invoices
          set next_date = $2::date, made_count = $3::int, updated_at = now(),
              status = case when $4 then 'ended' else status end, ended_at = case when $4 then now() else ended_at end
        where id = $1::uuid`,
      [r.id, finished ? null : next, total, finished],
    );
  }
  return made;
}

interface DraftRow {
  id: string;
  schedule_id: string;
  run_date: string;
  client_id: string;
  client_name: string;
  lines: RepeatingLine[];
  currency: string;
  terms_days: number;
  po_number: string | null;
  notes: string | null;
  status: string;
  invoice_id: string | null;
  frequency: Frequency;
}

const DRAFT_SELECT = `select d.id, d.schedule_id, d.run_date::text as run_date, d.client_id, c.name as client_name, d.lines, d.currency, d.terms_days, d.po_number, d.notes,
       d.status, d.invoice_id, r.frequency
  from recurring_invoice_drafts d join clients c on c.id = d.client_id join recurring_invoices r on r.id = d.schedule_id`;

function draftView(actor: Actor, d: DraftRow) {
  const t = repeatingTotals(d, d.run_date);
  return {
    id: d.id, scheduleId: d.schedule_id, date: d.run_date, clientId: d.client_id, client: d.client_name, frequency: d.frequency,
    lines: d.lines, termsDays: d.terms_days, poNumber: d.po_number, notes: d.notes, status: d.status, invoiceId: d.invoice_id,
    ...t, waitsForVat: d.status === 'ready' && waitsForVat(actor, d.lines),
  };
}

/** Drafts waiting for someone to check and issue them, oldest first. */
export async function listReadyDrafts(sql: Sql, actor: Actor) {
  assertCan(actor, 'invoices', 'view');
  const { rows } = await sql.query<DraftRow>(`${DRAFT_SELECT} where d.status = 'ready' order by d.run_date, c.name limit 500`);
  return rows.map((d) => draftView(actor, d));
}

export async function getDraft(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'view');
  if (!isUuid(id)) throw notFound('Draft');
  const { rows } = await sql.query<DraftRow>(`${DRAFT_SELECT} where d.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Draft');
  return draftView(actor, rows[0]);
}

async function readyDraft(sql: Sql, id: string) {
  if (!isUuid(id)) throw notFound('Draft');
  const { rows } = await sql.query<{ id: string; schedule_id: string; run_date: string; status: string; currency: string }>(
    `select id, schedule_id, run_date::text as run_date, status, currency from recurring_invoice_drafts where id = $1::uuid for update`,
    [id],
  );
  if (!rows[0]) throw notFound('Draft');
  if (rows[0].status !== 'ready') throw conflict('DRAFT_DONE', rows[0].status === 'issued' ? 'This draft has already been issued' : 'This draft was skipped');
  return rows[0];
}

/**
 * Issue a draft as an invoice: the person sends the invoice as checked in the editor (the same body
 * as a new invoice). The invoice is made exactly as any other, and the draft is marked issued.
 */
export async function issueDraft(sql: Sql, deps: Deps, actor: Actor, id: string, input: CreateInvoiceInput) {
  assertCan(actor, 'invoices', 'create');
  await lockCompany(sql, actor.companyId);
  const d = await readyDraft(sql, id);
  if (input?.currency !== undefined && cleanCurrency(input.currency) !== d.currency) throw badRequest('INVALID_CURRENCY', `This draft is in ${d.currency}, and is issued in it. For another currency, skip it and make an invoice.`);
  const invoice = await createInvoice(sql, deps, actor, { ...input, currency: d.currency });
  await sql.query(
    `update recurring_invoice_drafts set status = 'issued', invoice_id = $2::uuid, decided_by = $3::uuid, decided_at = now() where id = $1::uuid`,
    [d.id, invoice.id, actor.userId],
  );
  await audit(sql, actor, 'recurring.draft_issued', 'recurring_invoice', d.schedule_id, { date: d.run_date, draftId: d.id, invoice: invoice.number });
  return invoice;
}

/** Leave a draft unissued (this time only). The schedule carries on. */
export async function skipDraft(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'edit');
  const d = await readyDraft(sql, id);
  await sql.query(`update recurring_invoice_drafts set status = 'skipped', decided_by = $2::uuid, decided_at = now() where id = $1::uuid`, [d.id, actor.userId]);
  await audit(sql, actor, 'recurring.draft_skipped', 'recurring_invoice', d.schedule_id, { date: d.run_date, draftId: d.id });
  return { id: d.id, status: 'skipped' };
}

/** For Home's Needs attention: drafts ready to check, and what they come to. */
export async function readyDraftsSummary(sql: Sql): Promise<{ count: number; amount: number; foreignAmount?: number }> {
  const { rows } = await sql.query<{ lines: RepeatingLine[]; run_date: string; currency: string }>(
    `select lines, currency, run_date::text as run_date from recurring_invoice_drafts where status = 'ready' limit 500`,
  );
  const inKes = rows.filter((r) => r.currency === 'KES');
  const foreignAmount = rows.filter((r) => r.currency !== 'KES').reduce((t, r) => t + dollarTotals(r.lines, r.run_date).gross, 0);
  return { count: rows.length, amount: inKes.reduce((t, r) => t + lineTotals(r.lines, r.run_date).gross, 0), ...(foreignAmount > 0 ? { foreignAmount } : {}) };
}

// ------------------------------------------------------------- scheduler

/**
 * Drafts on their dates, made by the background worker (worker.ts) every 15 minutes, with a catch-up
 * pass when the API starts. Which companies have a date come is the only question asked across
 * companies (as axyon_worker, answered with company ids alone); each company's drafts are then made
 * in its own transaction and its own row-level security. The worker's lease keeps this to one
 * runner; the advisory lock stays as a second guard, so a company another process is somehow
 * working on is left to it.
 */
export const recurringDraftsJob: JobSpec = {
  name: 'recurring.drafts',
  everySeconds: SCHEDULER_EVERY_MS / 1000,
  due: async (sql, deps) =>
    (await sql.query<{ company_id: string }>(`select company_id from recurring_due_companies($1::date)`, [kenyaDate(deps.now())])).rows.map((r) => ({ companyId: r.company_id })),
  handle: async (deps, companyId, _items, inCompany) => {
    const today = kenyaDate(deps.now());
    const made = await inCompany(async (sql) => {
      const { rows } = await sql.query<{ ok: boolean }>(`select pg_try_advisory_xact_lock(hashtextextended('recurring:' || $1::text, 0)) as ok`, [companyId]);
      if (!rows[0]?.ok) return 0;
      return makeDueDrafts(sql, today);
    });
    return { changed: made };
  },
};

/** One pass over every company with a date come, without the worker's claim. Tests run it on a chosen day. */
export async function runDueRecurring(deps: Deps, onError?: (companyId: string, err: unknown) => void): Promise<{ companies: number; drafts: number }> {
  const r = await runJobBody(deps, recurringDraftsJob, onError);
  return { companies: r.companies, drafts: r.changed };
}
