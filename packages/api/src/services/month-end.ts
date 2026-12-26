import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, unprocessable } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { creditsAgainstBooks } from './credits.js';
import { foreignHeld } from './fx.js';
import { assertCan, type Actor } from './permissions.js';
import { lockPeriod, unlockPeriod } from './reports.js';
import { addDays, kenyaDate, MAX_AMOUNT, optionalText } from './validate.js';

// The month-end close (migration 0019): a checklist for one month. Each step shows what the books say
// where they can; a person ticks it (or skips it, saying why), and each tick records who and when.
// Closing the month locks the books through its last day with the existing period lock, and only
// once every step is ticked or skipped. Reopening uses the existing reopen, which stays owner-only.

export const STEPS = ['unpaid_invoices', 'bills_entered', 'bank_mpesa', 'petty_cash', 'payroll', 'journals', 'vat', 'withholding'] as const;
export type StepKey = (typeof STEPS)[number];

/** Steps the books answer by themselves: done when nothing is left, otherwise only a skip with a reason. */
const LIVE: ReadonlySet<StepKey> = new Set(['journals']);

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

function monthRange(month: unknown) {
  const m = typeof month === 'string' ? MONTH.exec(month) : null;
  if (!m || month! < '1990-01' || month! > '2199-12') throw badRequest('INVALID_MONTH', 'Choose a month like 2026-11');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { month: month as string, from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

interface StepRow {
  step: StepKey;
  state: 'done' | 'skipped';
  figures: { bank?: number; mpesa?: number } | null;
  note: string | null;
  who: string | null;
  done_at: string;
}

/** The checklist for a month, with what the books say for each step. */
export async function monthEnd(sql: Sql, deps: Deps, actor: Actor, month: unknown) {
  assertCan(actor, 'reports', 'view');
  const { from, to, month: ym } = monthRange(month);
  const today = kenyaDate(deps.now());
  const n = (v: string | number | null | undefined) => Number(v ?? 0);

  const { rows: lock } = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  const lockedThrough = lock[0]?.locked_through ?? null;
  const closed = lockedThrough !== null && lockedThrough >= to;

  const { rows: ticks } = await sql.query<StepRow>(
    `select s.step, s.state, s.figures, s.note, u.display_name as who, s.done_at::text as done_at
       from month_end_steps s left join users u on u.id = s.done_by where s.month = $1::date`,
    [from],
  );
  const tick = new Map(ticks.map((t) => [t.step, t]));

  // What the books say. Unpaid: invoices issued by the month end and still unpaid today.
  const { rows: unpaid } = await sql.query<{ n: number; overdue: number; v: string }>(
    `select count(*)::int as n, count(*) filter (where x.due_date <= $1::date)::int as overdue, coalesce(sum(x.outstanding), 0)::text as v
       from (select i.due_date, i.gross_minor - i.credited_minor - coalesce(sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor), 0) as outstanding
               from invoices i left join receipts r on r.invoice_id = i.id and r.reversed_at is null
              where i.status in ('issued', 'part_paid') and i.issue_date <= $1::date
              group by i.id) x
      where x.outstanding > 0`,
    [to],
  );
  const { rows: bills } = await sql.query<{ n: number; v: string }>(
    `select count(*)::int as n, coalesce(sum(gross_minor), 0)::text as v from bills where bill_date between $1::date and $2::date`,
    [from, to],
  );
  const { rows: cash } = await sql.query<{ code: string; name: string; balance: string }>(
    `select a.code, a.name, coalesce(sum(l.debit_minor - l.credit_minor) filter (where e.entry_date <= $1::date), 0)::text as balance
       from accounts a left join journal_lines l on l.account_code = a.code left join journal_entries e on e.id = l.entry_id
      where a.statement_line = 'Cash and cash equivalents' and a.is_active
      group by a.code, a.name order by a.code`,
    [to],
  );
  const held = await foreignHeld(sql, to);
  const { rows: journals } = await sql.query<{ n: number }>(
    `select count(*)::int as n from journal_requests where status = 'pending' and entry_date <= $1::date`,
    [to],
  );
  const { rows: wht } = await sql.query<{ n: number; v: string }>(
    `select count(*)::int as n, coalesce(sum(r.withheld_income_tax_minor), 0)::text as v
       from receipts r left join wht_certificates w on w.receipt_id = r.id
      where r.withheld_income_tax_minor > 0 and w.receipt_id is null and r.reversed_at is null and r.receipt_date between $1::date and $2::date`,
    [from, to],
  );

  const live: Record<StepKey, Record<string, unknown> | null> = {
    unpaid_invoices: { count: unpaid[0]!.n, overdue: unpaid[0]!.overdue, amount: n(unpaid[0]!.v) },
    bills_entered: { count: bills[0]!.n, amount: n(bills[0]!.v) },
    bank_mpesa: { accounts: cash.map((c) => ({ code: c.code, name: c.name, balance: n(c.balance), ...(held.has(c.code) ? { foreign: held.get(c.code)! } : {}) })) },
    petty_cash: null,
    payroll: null,
    journals: { waiting: journals[0]!.n },
    vat: null,
    withholding: { missing: wht[0]!.n, amount: n(wht[0]!.v) },
  };

  const steps = STEPS.map((key) => {
    const t = tick.get(key);
    let state: 'done' | 'skipped' | 'open' = t?.state ?? 'open';
    let auto = false;
    if (LIVE.has(key)) {
      // Done by the books themselves when nothing is waiting; a tick cannot say otherwise.
      if ((live.journals as { waiting: number }).waiting === 0) {
        state = 'done';
        auto = true;
      } else if (t?.state !== 'skipped') state = 'open';
    }
    return {
      key,
      state,
      auto,
      live: live[key],
      by: auto ? null : t?.who ?? null,
      at: auto ? null : t?.done_at ?? null,
      note: auto ? null : t?.note ?? null,
      figures: auto ? null : t?.figures ?? null,
    };
  });
  const open = steps.filter((s) => s.state === 'open').length;
  return {
    month: ym,
    from,
    to,
    today,
    closed,
    lockedThrough,
    /** Clients' credit now: account 2025 against the credits themselves. Null for people who may not see payments. */
    credit: await creditsAgainstBooks(sql, actor),
    monthOver: to < today,
    open,
    steps,
    canTick: actor.can('reports', 'edit') && !closed,
    canClose: actor.can('reports', 'approve') && !closed,
    canReopen: actor.can('reports', 'approve') && actor.isOwner && closed,
  };
}

function figuresFrom(input: unknown): { bank?: number; mpesa?: number } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('FIGURES_REQUIRED', 'Type in the bank and M-Pesa balances from the statements');
  const out: { bank?: number; mpesa?: number } = {};
  for (const k of ['bank', 'mpesa'] as const) {
    const v = (input as Record<string, unknown>)[k];
    if (v === undefined || v === null) continue;
    // A balance can be overdrawn, so below zero is allowed.
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || Math.abs(v) > MAX_AMOUNT) {
      throw badRequest('INVALID_AMOUNT', `The ${k === 'bank' ? 'bank' : 'M-Pesa'} balance must be a whole number of cents`);
    }
    out[k] = v;
  }
  if (out.bank === undefined && out.mpesa === undefined) throw badRequest('FIGURES_REQUIRED', 'Type in the bank and M-Pesa balances from the statements');
  return out;
}

async function assertOpenMonth(sql: Sql, to: string) {
  const { rows } = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  if (rows[0] && rows[0].locked_through >= to) throw conflict('MONTH_CLOSED', 'This month is closed. Reopen it to change the checklist.');
}

/** Tick a step (done) or skip it with a reason. Each records who and when. */
export async function setStep(sql: Sql, deps: Deps, actor: Actor, month: unknown, step: unknown, input: { state?: unknown; note?: unknown; figures?: unknown }) {
  assertCan(actor, 'reports', 'edit');
  const { from, to } = monthRange(month);
  if (!STEPS.includes(step as StepKey)) throw badRequest('INVALID_STEP', 'There is no such step');
  const key = step as StepKey;
  const today = kenyaDate(deps.now());
  if (from > today) throw badRequest('INVALID_MONTH', 'That month has not started yet');
  const state = input?.state;
  if (state !== 'done' && state !== 'skipped') throw badRequest('INVALID_STATE', 'Mark the step done, or skip it');
  const note = optionalText(input?.note, 300, state === 'skipped' ? 'Reason' : 'Note');
  if (state === 'skipped' && (!note || note.length < 3)) throw badRequest('REASON_REQUIRED', 'Say why this step is being skipped');
  if (state === 'done' && LIVE.has(key)) throw badRequest('LIVE_STEP', 'This step is done when no journals are left waiting. Approve or reject them, or skip the step and say why.');
  const figures = state === 'done' && key === 'bank_mpesa' ? figuresFrom(input?.figures) : null;

  // The same lock as posting and closing, so a tick never lands on a month being closed.
  await lockCompany(sql, actor.companyId);
  await assertOpenMonth(sql, to);
  await sql.query(
    `insert into month_end_steps (company_id, month, step, state, figures, note, done_by)
     values ($1::uuid, $2::date, $3, $4, $5::jsonb, $6, $7::uuid)
     on conflict (company_id, month, step) do update set state = excluded.state, figures = excluded.figures, note = excluded.note, done_by = excluded.done_by, done_at = now()`,
    [actor.companyId, from, key, state, figures ? JSON.stringify(figures) : null, note, actor.userId],
  );
  await audit(sql, actor, `month_end.${state === 'done' ? 'ticked' : 'skipped'}`, 'month_end', from.slice(0, 7), { step: key, note, figures });
  return monthEnd(sql, deps, actor, month);
}

/** Take a tick or skip back, while the month is open. */
export async function clearStep(sql: Sql, deps: Deps, actor: Actor, month: unknown, step: unknown) {
  assertCan(actor, 'reports', 'edit');
  const { from, to } = monthRange(month);
  if (!STEPS.includes(step as StepKey)) throw badRequest('INVALID_STEP', 'There is no such step');
  await lockCompany(sql, actor.companyId);
  await assertOpenMonth(sql, to);
  const { rows } = await sql.query<{ step: string }>(`delete from month_end_steps where month = $1::date and step = $2 returning step`, [from, step]);
  if (rows[0]) await audit(sql, actor, 'month_end.cleared', 'month_end', from.slice(0, 7), { step });
  return monthEnd(sql, deps, actor, month);
}

/**
 * Close the month: lock the books through its last day, with the existing lock (lockPeriod, which
 * needs reports:approve, and the owner for the current month). Refused while any step is open.
 */
export async function closeMonth(sql: Sql, deps: Deps, actor: Actor, month: unknown) {
  assertCan(actor, 'reports', 'approve');
  const { to } = monthRange(month);
  await lockCompany(sql, actor.companyId);
  const state = await monthEnd(sql, deps, actor, month);
  if (state.closed) throw conflict('MONTH_CLOSED', 'This month is already closed');
  const open = state.steps.filter((s) => s.state === 'open');
  if (open.length > 0) {
    throw unprocessable('STEPS_OPEN', `${open.length} step${open.length === 1 ? ' is' : 's are'} still open. Tick each one, or skip it and say why, before closing the month.`);
  }
  await lockPeriod(sql, deps, actor, { through: to });
  await audit(sql, actor, 'month_end.closed', 'month_end', state.month, {
    through: to,
    skipped: state.steps.filter((s) => s.state === 'skipped').map((s) => ({ step: s.key, reason: s.note })),
  });
  return monthEnd(sql, deps, actor, month);
}

/**
 * Reopen a closed month: the lock moves back to the end of the month before. Uses the existing
 * reopen (unlockPeriod), which stays owner-only under the standing rules; reports:approve is
 * needed as well. Later months that were closed reopen with it.
 */
export async function reopenMonth(sql: Sql, deps: Deps, actor: Actor, month: unknown, input: { reason?: unknown }) {
  assertCan(actor, 'reports', 'approve');
  // Reopening books is the owner's alone (standing rules): refused before anything is read or checked.
  if (!actor.isOwner) throw forbidden('Only the company owner can reopen a closed month.');
  const { from, to, month: ym } = monthRange(month);
  const reason = optionalText(input?.reason, 300, 'Reason');
  if (!reason || reason.length < 3) throw badRequest('REASON_REQUIRED', 'Say why the month is being reopened');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  const before = rows[0]?.locked_through ?? null;
  if (!before || before < to) throw badRequest('NOT_CLOSED', 'This month is not closed');
  await unlockPeriod(sql, actor, { through: addDays(from, -1), reason });
  await audit(sql, actor, 'month_end.reopened', 'month_end', ym, { reason, lockedThroughBefore: before, lockedThroughNow: addDays(from, -1) });
  return monthEnd(sql, deps, actor, month);
}
