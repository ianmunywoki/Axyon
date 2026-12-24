import { isKenyanWorkingDay, LedgerError, paystackSettlementEntry } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import type { Paged, PaystackDispute, PaystackSettled, PaystackSettlement } from '../payments/providers.js';
import type { DueItem, HandlerResult, InCompany, JobSpec, RunBudget } from '../worker.js';
import { cleanRef } from './arrivals.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { lockedThrough } from './invoicing.js';
import { moneyAccountFor } from './money-accounts.js';
import { assertCan, type Actor } from './permissions.js';
import { addDays, assertDate, isUuid, kenyaDate } from './validate.js';

// Paystack's payouts (Gate 2 design 7.4, part G2-04; migration 0046). A client's online payment sits in
// the Paystack account (1025) until Paystack pays it out, less its fees. Every hour the worker asks
// Paystack which payouts it has made and books each one from Paystack's own figures: Dr the account
// it was paid into, Dr 6320 the fees, Cr 1025 what the clients paid.
//
//   * Never a guess. A payout is booked only when every payment in it is one Axyon holds and all the
//     figures agree to the cent. Otherwise it waits (`held`) with the reason, and is looked at again
//     every hour, so it books itself once the reason is gone.
//   * Once. Paystack's id for the payout is unique, a payment is in one payout for good, and each
//     payout is booked in one transaction under the company lock. The database holds all of it again.
//   * By hand, when Paystack can't be asked: the person says which payments and what arrived; the fees
//     are still Paystack's own, kept from when each payment was confirmed.
//
// Also here: payments a client's bank is disputing. A notice only; nothing is posted.

export type SettlementState = 'pending' | 'held' | 'booked' | 'failed' | 'matched';
export type HeldReason = 'unknown_charge' | 'charge_waiting' | 'charge_differs' | 'charge_settled' | 'deduction' | 'figures' | 'currency' | 'too_many' | 'no_payout_account' | 'not_posted';

/** The most companies one run asks about, and the most pages of one list it reads. */
export const SETTLEMENT_COMPANIES = 100;
const LIST_PAGES = 20;
const CHARGE_PAGES = 50;
/** Paystack accepts dates within the last three years. */
const FURTHEST_BACK = 3 * 365 - 5;
const PAID_OUT_IN = 2;
const LATE_AFTER = 5;
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CLOSED_DISPUTE = ['resolved', 'archived'];

const inside = <T>(deps: Deps, companyId: string, fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_app', { companyId }, fn);

/** What was done with no person, in the company's audit log: ids, amounts and codes only. */
async function auditSystem(sql: Sql, action: string, targetType: string, targetId: string, detail: Record<string, unknown>) {
  await sql.query(
    `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values (app_company_id(), null, $1, $2, $3, $4::jsonb)`,
    [action, targetType, targetId, JSON.stringify(detail)],
  );
}

/** The company's Paystack key, and whether it is a live one. */
async function paystackKey(sql: Sql, deps: Deps, companyId: string): Promise<{ secret: string; live: boolean } | null> {
  const { rows } = await sql.query<{ sealed: string | null; live: boolean }>(
    `select paystack_secret_sealed as sealed, paystack_secret_live as live from payment_settings where company_id = app_company_id()`);
  const r = rows[0];
  return r?.sealed ? { secret: deps.box.open(r.sealed, `payments:${companyId}:paystack_secret`), live: r.live } : null;
}

/** The day `n` working days after `date`, or before it when `n` is negative. A year with no holiday list counts Monday to Friday. */
export function workingDaysFrom(date: string, n: number): string {
  const working = (iso: string) => {
    try {
      return isKenyanWorkingDay(iso);
    } catch (err) {
      if (!(err instanceof LedgerError)) throw err;
      const w = new Date(`${iso}T00:00:00Z`).getUTCDay();
      return w !== 0 && w !== 6;
    }
  };
  let day = date;
  for (let left = Math.abs(n); left > 0;) {
    day = addDays(day, Math.sign(n));
    if (working(day)) left -= 1;
  }
  return day;
}

// ------------------------------------------------------------ what Paystack holds

/** Payments in the Paystack account that no payout holds yet. */
const UNSETTLED = `a.state = 'confirmed' and m.kind = 'paystack'
  and not exists (select 1 from settlement_charges c where c.arrival_id = a.id and c.company_id = a.company_id)`;

/** The payment's Paystack attempt: its own, or that of the same payment reported twice and set aside. */
const ATTEMPT = `left join lateral (
    select p.id, case when p.detail->>'fees' ~ '^[0-9]{1,15}$' then (p.detail->>'fees')::bigint end as fee, p.detail->>'paystackId' as paystack_id
      from arrival_evidence x join payment_attempts p on p.id = x.attempt_id and p.company_id = x.company_id
     where x.company_id = a.company_id and p.provider = 'paystack'
       and (x.arrival_id = a.id or exists (select 1 from arrivals d where d.id = x.arrival_id and d.company_id = a.company_id and d.duplicate_of = a.id))
     order by x.added_at, x.id limit 1) p on true`;

interface Held { id: string; state: string; amount: number; attemptId: string | null; settlementId: string | null; paystack: boolean }

/** The payment Axyon holds under one of Paystack's references, following one set aside as the same payment to the one it repeats. */
async function heldUnder(sql: Sql, reference: string): Promise<Held | null> {
  if (!reference) return null;
  const { rows } = await sql.query<{ id: string; state: string; amount: string; attempt: string | null; settlement: string | null; paystack: boolean }>(
    `select a.id, a.state, a.amount_minor::text as amount, p.id as attempt, c.settlement_id as settlement, m.kind = 'paystack' as paystack
       from arrival_refs f
       join arrivals o on o.id = f.arrival_id and o.company_id = f.company_id
       join arrivals a on a.id = coalesce(o.duplicate_of, o.id) and a.company_id = o.company_id
       join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id
       ${ATTEMPT}
       left join settlement_charges c on c.arrival_id = a.id and c.company_id = a.company_id
      where f.scope = 'paystack' and f.reference = $1 and f.released_at is null`,
    [reference],
  );
  const r = rows[0];
  return r ? { id: r.id, state: r.state, amount: Number(r.amount), attemptId: r.attempt, settlementId: r.settlement, paystack: r.paystack } : null;
}

// ----------------------------------------------------------------- booking a payout

interface Part { arrivalId: string; attemptId: string | null; providerId: string | null; amount: number; fee: number }
type Verdict = { ok: true; parts: Part[] } | { ok: false; reason: HeldReason } | { ok: false; reason: 'charge_settled'; by: string };

/** Whether a payout Paystack reports can go in the books as it stands, and why not. Reads only. */
async function judge(sql: Sql, s: PaystackSettlement, charges: PaystackSettled[] | null): Promise<Verdict> {
  if (s.currency !== 'KES') return { ok: false, reason: 'currency' };
  if (!charges) return { ok: false, reason: 'too_many' };
  const { processed, fees, amount, effective, deductions } = s;
  if (processed === null || fees === null || amount === null || effective === null || deductions === null) return { ok: false, reason: 'figures' };
  const parts: Part[] = [];
  const settledBy = new Set<string | null>();
  for (const c of charges) {
    const byRef = await heldUnder(sql, cleanRef(c.reference));
    const byId = await heldUnder(sql, cleanRef(c.id));
    if (byRef && byId && byRef.id !== byId.id) return { ok: false, reason: 'charge_differs' };
    const held = byRef ?? byId;
    if (!held || !held.paystack) return { ok: false, reason: 'unknown_charge' };
    if (held.state !== 'confirmed') return { ok: false, reason: 'charge_waiting' };
    if (c.status !== 'success' || c.currency !== 'KES' || c.fees === null || c.amount !== held.amount || !PROVIDER_ID.test(c.id)) return { ok: false, reason: 'charge_differs' };
    // The same payment listed twice: Paystack's list can't be added up.
    if (parts.some((p) => p.arrivalId === held.id)) return { ok: false, reason: 'figures' };
    parts.push({ arrivalId: held.id, attemptId: held.attemptId, providerId: c.id, amount: c.amount, fee: c.fees });
    settledBy.add(held.settlementId);
  }
  const gross = parts.reduce((t, p) => t + p.amount, 0);
  const kept = parts.reduce((t, p) => t + p.fee, 0);
  if (!parts.length || gross !== processed || kept !== fees || amount !== processed - fees || effective !== amount - deductions) return { ok: false, reason: 'figures' };
  // Refunds and lost disputes taken off a payout: nothing Axyon holds explains one until refunds are built (G2-08).
  if (deductions !== 0) return { ok: false, reason: 'deduction' };
  if (effective <= 0) return { ok: false, reason: 'figures' };
  if (settledBy.size === 1 && !settledBy.has(null)) return { ok: false, reason: 'charge_settled', by: [...settledBy][0]! };
  if (settledBy.size > 1 || !settledBy.has(null)) return { ok: false, reason: 'charge_settled' };
  return { ok: true, parts };
}

async function writeParts(sql: Sql, companyId: string, settlementId: string, parts: Part[]) {
  await sql.query(
    `insert into settlement_charges (company_id, settlement_id, arrival_id, attempt_id, provider_id, amount_minor, fee_minor)
     select $1::uuid, $2::uuid, x.arrival, x.attempt, x.provider, x.amount, x.fee
       from jsonb_to_recordset($3::jsonb) as x(arrival uuid, attempt uuid, provider text, amount bigint, fee bigint)`,
    [companyId, settlementId, JSON.stringify(parts.map((p) => ({ arrival: p.arrivalId, attempt: p.attemptId, provider: p.providerId, amount: p.amount, fee: p.fee })))],
  );
}

const sentOn = (iso: string, today: string) => {
  const at = Date.parse(iso);
  const day = Number.isNaN(at) ? today : kenyaDate(new Date(at));
  return day > today ? today : day;
};

/**
 * Take in one payout as Paystack reports it, in one transaction: booked, held with its reason, or
 * noted as not paid out. `charges` is null when there were too many to read, undefined when they were
 * not asked for. Answers whether anything changed.
 */
async function takeIn(deps: Deps, companyId: string, s: PaystackSettlement, charges: PaystackSettled[] | null | undefined, refused?: HeldReason): Promise<boolean> {
  return inside(deps, companyId, async (sql) => {
    await lockCompany(sql, companyId);
    const today = kenyaDate(deps.now());
    const { rows } = await sql.query<{ id: string; state: SettlementState; held_reason: HeldReason | null }>(
      `select id, state, held_reason from provider_settlements where provider = 'paystack' and provider_id = $1 for update`, [s.id]);
    const before = rows[0];
    if (before && (before.state === 'booked' || before.state === 'matched')) return false;
    const day = sentOn(s.date, today);
    const id = before?.id ?? deps.newId();
    const waiting: SettlementState = s.status === 'failed' ? 'failed' : 'pending';
    if (!before) {
      await sql.query(
        `insert into provider_settlements (id, company_id, origin, provider_id, provider_status, state, settled_on, gross_minor, fees_minor, deductions_minor, net_minor)
         values ($1::uuid, $2::uuid, 'provider', $3, $4, $5, $6::date, $7::bigint, $8::bigint, $9::bigint, $10::bigint)`,
        [id, companyId, s.id, s.status, waiting, day, s.processed, s.fees, s.deductions, s.effective],
      );
    }
    const set = async (state: SettlementState, reason: HeldReason | null, more: { sameAs?: string; account?: string; entryId?: string; entryDate?: string } = {}) => {
      await sql.query(
        `update provider_settlements set provider_status = $2, state = $3, held_reason = $4, settled_on = $5::date, gross_minor = $6::bigint, fees_minor = $7::bigint,
                deductions_minor = $8::bigint, net_minor = $9::bigint, same_as = $10::uuid, payout_account_id = $11::uuid, journal_entry_id = $12::uuid, entry_date = $13::date, checked_at = $14::timestamptz
          where id = $1::uuid`,
        [id, s.status, state, reason, day, s.processed, s.fees, s.deductions, s.effective, more.sameAs ?? null, more.account ?? null, more.entryId ?? null, more.entryDate ?? null, deps.now().toISOString()],
      );
      const changed = !before || before.state !== state || before.held_reason !== reason;
      if (changed && state !== 'pending') {
        await auditSystem(sql, `payout.${state}`, 'provider_settlement', id, { payout: s.id, gross: s.processed, fees: s.fees, net: s.effective, ...(reason ? { reason } : {}) });
      }
      return changed;
    };
    if (s.status !== 'success') return set(waiting, null);
    if (refused) return set('held', refused);

    const verdict = await judge(sql, s, charges ?? null);
    if (!verdict.ok) {
      if ('by' in verdict) {
        // Every payment in it is in one payout already. The same figures, recorded by hand: it is that one.
        const { rows: same } = await sql.query<{ id: string }>(
          `select h.id from provider_settlements h
            where h.id = $1::uuid and h.origin = 'hand' and h.state = 'booked' and h.gross_minor = $2::bigint and h.fees_minor = $3::bigint and h.net_minor = $4::bigint
              and not exists (select 1 from provider_settlements o where o.same_as = h.id)`,
          [verdict.by, s.processed, s.fees, s.effective],
        );
        if (same[0]) return set('matched', null, { sameAs: same[0].id });
      }
      return set('held', verdict.reason);
    }
    const { rows: to } = await sql.query<{ id: string; ledger_account: string; owner: string }>(
      `select m.id, m.ledger_account, (select owner_user_id from companies where id = m.company_id) as owner
         from payment_settings p join money_accounts m on m.id = p.paystack_payout_account and m.company_id = p.company_id where m.archived_at is null`);
    if (!to[0]) return set('held', 'no_payout_account');
    // Paid out on a day the books are locked for: in the books today, in the open period, as an online payment is.
    const locked = await lockedThrough(sql);
    const entryDate = locked && day <= locked ? today : day;
    // Prepared in the owner's name with no person set, as every payment a provider confirmed is.
    const system: Actor = { userId: to[0].owner, companyId, can: () => true, granted: [], isOwner: false, canBrand: false };
    await writeParts(sql, companyId, id, verdict.parts);
    const entryId = await postEntry(sql, deps, await ledgerFor(sql, companyId), system, paystackSettlementEntry({
      id, reference: s.id, date: entryDate, gross: s.processed!, fee: s.fees!, net: s.effective!, payoutAccount: to[0].ledger_account, preparedBy: to[0].owner,
    }));
    return set('booked', null, { account: to[0].id, entryId, entryDate });
  });
}

/** Every page of a list, or null when there are more than `limit`. */
async function everyPage<T>(ask: (page: number) => Promise<Paged<T>>, limit: number): Promise<T[] | null> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const r = await ask(page);
    if (r.pages > limit) return null;
    out.push(...r.items);
    if (page >= r.pages) return out;
  }
}

/**
 * Ask Paystack about one company's payouts and disputes: the worker's unit of work. No transaction
 * waits on the network. One payout that can't be taken in never stops the others, and when Paystack
 * doesn't answer, the company is asked again in an hour.
 */
export async function syncPayouts(deps: Deps, companyId: string, budget?: RunBudget): Promise<{ changed: number; errors: number }> {
  const now = deps.now();
  const start = await inside(deps, companyId, async (sql) => {
    const key = await paystackKey(sql, deps, companyId);
    if (!key?.live) return null;
    await sql.query(
      `insert into settlement_syncs (company_id, asked_at) values ($1::uuid, $2::timestamptz) on conflict (company_id) do update set asked_at = excluded.asked_at`,
      [companyId, now.toISOString()]);
    // From the oldest thing still open, with a few days to spare. Nothing open: nothing to ask.
    const { rows } = await sql.query<{ payouts: string | null; disputes: string | null }>(
      `select least((select min(a.arrived_on) from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id where ${UNSETTLED}),
                    (select min(settled_on) from provider_settlements where state in ('pending', 'held')))::text as payouts,
              (select min(opened_at)::date from payment_disputes where status <> all ($1::text[]))::text as disputes`,
      [CLOSED_DISPUTE]);
    return { secret: key.secret, payoutsFrom: rows[0]!.payouts, disputesFrom: rows[0]!.disputes };
  });
  if (!start) return { changed: 0, errors: 0 };
  const today = kenyaDate(now);
  const since = (day: string) => {
    const earliest = addDays(today, -FURTHEST_BACK);
    const from = addDays(day, -3);
    return `${from < earliest ? earliest : from}T00:00:00.000Z`;
  };
  const paystack = deps.providers.paystack;
  let changed = 0;
  let errors = 0;
  let all = true;
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch {
      errors += 1;
      all = false;
    }
  };

  if (start.payoutsFrom) {
    await attempt(async () => {
      const list = await everyPage((page) => paystack.settlements(start.secret, since(start.payoutsFrom!), page), LIST_PAGES);
      if (!list) throw new Error('more payouts than one run reads');
      const mine = list.filter((s) => s.domain === 'live' && PROVIDER_ID.test(s.id));
      const done = await inside(deps, companyId, async (sql) => new Set((await sql.query<{ id: string }>(
        `select provider_id as id from provider_settlements where provider_id = any ($1::text[]) and state in ('booked', 'matched')`, [mine.map((s) => s.id)])).rows.map((r) => r.id)));
      // Oldest first, so the books fill in the order the money moved.
      for (const s of mine.filter((x) => !done.has(x.id)).reverse()) {
        if (budget?.expired()) {
          all = false;
          break;
        }
        await attempt(async () => {
          const charges = s.status === 'success' ? await everyPage((page) => paystack.settlementCharges(start.secret, s.id, page), CHARGE_PAGES) : undefined;
          try {
            if (await takeIn(deps, companyId, s, charges)) changed += 1;
          } catch (err) {
            // The books refused it (an account closed, today locked). It waits, and says so.
            if (await takeIn(deps, companyId, s, charges, 'not_posted')) changed += 1;
            if (!pgCode(err) && !(err as { status?: number }).status) throw err;
          }
        });
      }
    });
  }
  if (!budget?.expired()) {
    await attempt(async () => {
      const month = addDays(today, -30);
      const from = start.disputesFrom && start.disputesFrom < month ? start.disputesFrom : month;
      const list = await everyPage((page) => paystack.disputes(start.secret, since(from), page), LIST_PAGES);
      if (!list) throw new Error('more disputes than one run reads');
      for (const d of list) if (d.domain === 'live' && (await keepDispute(deps, companyId, d))) changed += 1;
    });
  } else all = false;
  if (all) await inside(deps, companyId, (sql) => sql.query(`update settlement_syncs set answered_at = $1::timestamptz`, [now.toISOString()]));
  return { changed, errors };
}

/** Which companies are due: asked as axyon_worker, answered with ids alone. */
async function dueSettlementSyncs(sql: Sql, deps: Deps): Promise<DueItem[]> {
  const { rows } = await sql.query<{ company_id: string }>(`select company_id from due_settlement_syncs($1::timestamptz, $2::int)`, [deps.now().toISOString(), SETTLEMENT_COMPANIES]);
  return rows.map((r) => ({ companyId: r.company_id }));
}

/**
 * The worker's job, every hour. Like the sweep of open payments it does nothing while online payments
 * are off on this deployment (AXYON_ONLINE_PAYMENTS): Paystack is then never called.
 */
export const payoutsJob: JobSpec = {
  name: 'payments.payouts',
  everySeconds: 3600,
  leaseSeconds: 1200,
  off: (deps) => !deps.onlinePayments,
  due: dueSettlementSyncs,
  handle: async (deps: Deps, companyId: string, _items: string[], _in: InCompany, budget: RunBudget): Promise<HandlerResult> => syncPayouts(deps, companyId, budget),
};

// ------------------------------------------------------------------------- disputes

const instant = (v: string | null) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

/** Keep what Paystack says about one dispute. Answers whether anything changed. Nothing is posted. */
async function keepDispute(deps: Deps, companyId: string, d: PaystackDispute): Promise<boolean> {
  if (!PROVIDER_ID.test(d.id) || !d.status) return false;
  return inside(deps, companyId, async (sql) => {
    await lockCompany(sql, companyId);
    const { rows } = await sql.query<{ id: string; status: string }>(`select id, status from payment_disputes where provider = 'paystack' and provider_id = $1 for update`, [d.id]);
    const arrival = await heldUnder(sql, cleanRef(d.reference));
    const values = [d.reference, arrival?.id ?? null, d.amount, /^[A-Z]{3}$/.test(d.currency ?? '') ? d.currency : null, d.status, d.resolution, instant(d.dueAt), instant(d.resolvedAt), deps.now().toISOString()];
    if (rows[0]) {
      await sql.query(
        `update payment_disputes set reference = $2, arrival_id = $3::uuid, amount_minor = $4::bigint, currency = $5, status = $6, resolution = $7, due_at = $8::timestamptz, resolved_at = $9::timestamptz, checked_at = $10::timestamptz
          where id = $1::uuid`, [rows[0].id, ...values]);
      if (rows[0].status === d.status) return false;
      await auditSystem(sql, 'dispute.changed', 'payment_dispute', rows[0].id, { dispute: d.id, from: rows[0].status, to: d.status });
      return true;
    }
    const id = deps.newId();
    await sql.query(
      `insert into payment_disputes (id, company_id, provider_id, opened_at, reference, arrival_id, amount_minor, currency, status, resolution, due_at, resolved_at, checked_at)
       values ($1::uuid, $2::uuid, $3, $4::timestamptz, $5, $6::uuid, $7::bigint, $8, $9, $10, $11::timestamptz, $12::timestamptz, $13::timestamptz)`,
      [id, companyId, d.id, instant(d.createdAt) ?? deps.now().toISOString(), ...values]);
    await auditSystem(sql, 'dispute.opened', 'payment_dispute', id, { dispute: d.id, amount: d.amount, status: d.status });
    return true;
  });
}

/** A signed webhook said something about a dispute. It is only a hint: Paystack is asked, and its answer kept. */
export async function disputeFromPaystack(deps: Deps, companyId: string, id: unknown): Promise<string> {
  const disputeId = typeof id === 'number' || typeof id === 'string' ? String(id) : '';
  if (!PROVIDER_ID.test(disputeId)) return 'dispute without an id';
  const key = await inside(deps, companyId, (sql) => paystackKey(sql, deps, companyId));
  if (!key) return 'no key';
  let d: PaystackDispute | null;
  try {
    d = await deps.providers.paystack.dispute(key.secret, disputeId);
  } catch {
    return 'dispute not confirmed yet';
  }
  if (!d || d.id !== disputeId || d.domain !== (key.live ? 'live' : 'test')) return 'no such dispute';
  await keepDispute(deps, companyId, d);
  return `dispute ${d.status}`.slice(0, 200);
}

// ------------------------------------------------------------------- what people see

/** Payouts listed, newest first. */
export const PAYOUT_LIST_LIMIT = 200;
/** Payments with Paystack listed; the figures count every one. */
const HOLDING_LIST_LIMIT = 2000;

interface ChargeRow { id: string; date: string; amount: string; fee: string | null; reference: string | null; settlement: string | null; client: string | null; receipt: string | null; invoice: string | null }
const chargeRows = (where: string, limit: number) => `
  select a.id, a.arrived_on::text as date, a.amount_minor::text as amount, coalesce(c.fee_minor, p.fee)::text as fee, c.settlement_id as settlement,
         (select f.reference from arrival_refs f where f.arrival_id = a.id and f.company_id = a.company_id and f.released_at is null order by (f.kind = 'axyon') desc, f.added_at, f.id limit 1) as reference,
         coalesce((select cl.name from clients cl where cl.id = a.client_id and cl.company_id = a.company_id), r.client) as client, r.id as receipt, r.number as invoice
    from arrivals a
    join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id
    ${ATTEMPT}
    left join settlement_charges c on c.arrival_id = a.id and c.company_id = a.company_id
    left join lateral (select x.id, i.number, i.client from receipts x join invoices i on i.id = x.invoice_id and i.company_id = x.company_id
                        where x.arrival_id = a.id and x.company_id = a.company_id and x.reversed_at is null order by x.created_at, x.id limit 1) r on true
   where ${where}
   order by a.arrived_on desc, a.created_at desc, a.id limit ${limit}`;
const charge = (r: ChargeRow) => ({
  id: r.id, date: r.date, amount: Number(r.amount), fee: r.fee === null ? null : Number(r.fee), reference: r.reference, client: r.client,
  receiptId: r.receipt, invoice: r.invoice, payoutId: r.settlement,
});

/** Disputes still open, soonest answer first. */
export async function openDisputes(sql: Sql, actor: Actor) {
  assertCan(actor, 'payments', 'view');
  const { rows } = await sql.query<{ id: string; amount: string | null; currency: string | null; status: string; due_at: string | null; opened_at: string; reference: string | null; paid_on: string | null; receipt: string | null; client: string | null }>(
    `select d.id, d.amount_minor::text as amount, d.currency, d.status, to_json(d.due_at)#>>'{}' as due_at, to_json(d.opened_at)#>>'{}' as opened_at, d.reference,
            a.arrived_on::text as paid_on, r.id as receipt, r.client
       from payment_disputes d
       left join arrivals a on a.id = d.arrival_id and a.company_id = d.company_id
       left join lateral (select x.id, i.client from receipts x join invoices i on i.id = x.invoice_id and i.company_id = x.company_id
                           where x.arrival_id = a.id and x.company_id = d.company_id order by x.created_at, x.id limit 1) r on true
      where d.status <> all ($1::text[]) order by d.due_at nulls last, d.opened_at, d.id limit 50`, [CLOSED_DISPUTE]);
  return rows.map((r) => ({
    id: r.id, amount: r.amount === null ? null : Number(r.amount), currency: r.currency, waitingForYou: r.status === 'awaiting-merchant-feedback',
    dueAt: r.due_at, openedAt: r.opened_at, reference: r.reference, paidOn: r.paid_on, receiptId: r.receipt, client: r.client,
  }));
}

/** What Paystack holds for the company, and every payout. */
export async function listPayouts(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'payments', 'view');
  const today = kenyaDate(deps.now());
  const from = addDays(today, -29);
  const { rows: sums } = await sql.query<{ n: number; amount: string; fees: string; unknown: number; newest: string | null; late: number; late_amount: string }>(
    `select count(*)::int as n, coalesce(sum(a.amount_minor), 0)::text as amount, coalesce(sum(p.fee), 0)::text as fees, count(*) filter (where p.fee is null)::int as unknown,
            max(a.arrived_on)::text as newest, count(*) filter (where a.arrived_on < $1::date)::int as late, coalesce(sum(a.amount_minor) filter (where a.arrived_on < $1::date), 0)::text as late_amount
       from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id ${ATTEMPT} where ${UNSETTLED}`,
    [workingDaysFrom(today, -LATE_AFTER)]);
  const h = sums[0]!;
  const { rows: waiting } = await sql.query<ChargeRow>(chargeRows(UNSETTLED, HOLDING_LIST_LIMIT));
  const { rows: payouts } = await sql.query<{
    id: string; provider_id: string | null; state: SettlementState; held_reason: HeldReason | null; settled_on: string; entry_date: string | null;
    gross: string | null; fees: string | null; deductions: string | null; net: string | null; account: string | null; n: number; by: string | null; paystack_id: string | null;
  }>(
    `select s.id, s.provider_id, s.state, s.held_reason, s.settled_on::text as settled_on, s.entry_date::text as entry_date, s.gross_minor::text as gross, s.fees_minor::text as fees,
            s.deductions_minor::text as deductions, s.net_minor::text as net, m.name as account, u.display_name as by,
            (select count(*)::int from settlement_charges c where c.settlement_id = s.id and c.company_id = s.company_id) as n,
            (select o.provider_id from provider_settlements o where o.same_as = s.id and o.company_id = s.company_id limit 1) as paystack_id
       from provider_settlements s
       left join money_accounts m on m.id = s.payout_account_id and m.company_id = s.company_id
       left join users u on u.id = s.created_by
      where s.state <> 'matched' order by s.settled_on desc, s.created_at desc, s.id limit $1::int`, [PAYOUT_LIST_LIMIT + 1]);
  const truncated = payouts.length > PAYOUT_LIST_LIMIT;
  if (truncated) payouts.length = PAYOUT_LIST_LIMIT;
  // The payments inside the payouts listed, so each payout can be opened up and the picture can join the two.
  const { rows: inside } = await sql.query<ChargeRow>(chargeRows(`c.settlement_id = any ($1::uuid[])`, 10_000), [payouts.map((p) => p.id)]);
  const { rows: about } = await sql.query<{ asked: string | null; answered: string | null; account_id: string | null; account: string | null }>(
    `select to_json(y.asked_at)#>>'{}' as asked, to_json(y.answered_at)#>>'{}' as answered, m.id as account_id, m.name as account
       from companies c left join settlement_syncs y on y.company_id = c.id left join payment_settings p on p.company_id = c.id
       left join money_accounts m on m.id = p.paystack_payout_account and m.company_id = p.company_id and m.archived_at is null`);
  const { rows: accounts } = await sql.query<{ id: string; name: string }>(`select id, name from money_accounts where kind in ('bank', 'mpesa') and archived_at is null order by ledger_account`);
  return {
    asOf: today,
    from,
    holding: {
      count: h.n, amount: Number(h.amount),
      // What should reach the bank, when Paystack's fee is known for every payment.
      net: h.unknown === 0 ? Number(h.amount) - Number(h.fees) : null,
      expectedBy: h.newest ? workingDaysFrom(h.newest, PAID_OUT_IN) : null,
      late: { count: h.late, amount: Number(h.late_amount) },
      items: waiting.map(charge),
    },
    payouts: payouts.map((p) => ({
      id: p.id, reference: p.provider_id ?? p.paystack_id, state: p.state, reason: p.held_reason, date: p.settled_on, entryDate: p.entry_date,
      gross: p.gross === null ? null : Number(p.gross), fees: p.fees === null ? null : Number(p.fees), deductions: p.deductions === null ? null : Number(p.deductions), net: p.net === null ? null : Number(p.net),
      account: p.account, payments: p.n, byHand: p.by,
    })),
    truncated,
    charges: inside.map(charge),
    disputes: await openDisputes(sql, actor),
    /** Paystack is asked every hour while online payments are on and its live keys are in. */
    asked: deps.onlinePayments && about[0]?.asked ? { at: about[0].asked, answeredAt: about[0].answered } : null,
    payoutAccount: about[0]?.account_id ? { id: about[0].account_id, name: about[0].account! } : null,
    canRecord: actor.can('banking', 'edit'),
    accounts: actor.can('banking', 'edit') ? accounts : [],
  };
}

/** The line on Money in: what Paystack holds, whether a payout waits, and disputes. Null when there is nothing to say. */
export async function payoutsGlance(sql: Sql, actor: Actor) {
  assertCan(actor, 'payments', 'view');
  const { rows } = await sql.query<{ n: number; amount: string; newest: string | null; held: number; any: boolean }>(
    `select h.n, h.amount, h.newest, (select count(*)::int from provider_settlements where state = 'held') as held, exists (select 1 from provider_settlements) as any
       from (select count(*)::int as n, coalesce(sum(a.amount_minor), 0)::text as amount, max(a.arrived_on)::text as newest
               from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id where ${UNSETTLED}) h`);
  const r = rows[0]!;
  return {
    show: r.any || r.n > 0,
    holding: { count: r.n, amount: Number(r.amount), expectedBy: r.newest ? workingDaysFrom(r.newest, PAID_OUT_IN) : null },
    held: r.held,
    disputes: await openDisputes(sql, actor),
  };
}

/** For Home: payouts that arrived and could not be booked, and disputes waiting for the company's answer. */
export async function payoutAttention(sql: Sql, actor: Actor): Promise<Record<string, unknown>[]> {
  if (!actor.can('payments', 'view')) return [];
  const out: Record<string, unknown>[] = [];
  const { rows } = await sql.query<{ held: number; amount: string; disputes: number; disputed: string; due: string | null }>(
    `select (select count(*)::int from provider_settlements where state = 'held') as held, (select coalesce(sum(net_minor), 0)::text from provider_settlements where state = 'held') as amount,
            count(*)::int as disputes, coalesce(sum(amount_minor), 0)::text as disputed, to_json(min(due_at))#>>'{}' as due from payment_disputes where status = 'awaiting-merchant-feedback'`);
  const r = rows[0]!;
  if (r.disputes > 0) out.push({ kind: 'payment_disputed', tone: 'critical', count: r.disputes, amount: Number(r.disputed), dueAt: r.due });
  if (r.held > 0) out.push({ kind: 'settlement_held', tone: 'warning', count: r.held, amount: Number(r.amount) });
  return out;
}

// ------------------------------------------------------------------ recorded by hand

const dayName = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const kes = (minor: number) => `KES ${(minor / 100).toLocaleString('en-KE', { minimumFractionDigits: minor % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

/**
 * Record a payout by hand, for when Paystack can't be asked. The person says which payments it holds,
 * where it landed and what arrived. The payments' amounts and Paystack's fees come from the books, and
 * what arrived must be exactly the one less the other. The same key sent again answers the first result.
 */
export async function recordPayout(sql: Sql, deps: Deps, actor: Actor, input: Record<string, unknown>) {
  assertCan(actor, 'banking', 'edit');
  assertCan(actor, 'payments', 'view');
  const date = assertDate(input.date, 'Date');
  const today = kenyaDate(deps.now());
  if (date > today) throw badRequest('FUTURE_DATE', 'A payout can’t be dated in the future.');
  const amount = input.amount;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) throw badRequest('INVALID_AMOUNT', 'Enter what arrived in your account.');
  if (typeof input.requestKey !== 'string' || !isUuid(input.requestKey)) throw badRequest('REQUEST_KEY', 'Send a one-time key with the payout.');
  const ids = input.payments;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 2000 || !ids.every((x): x is string => typeof x === 'string' && isUuid(x)) || new Set(ids).size !== ids.length) {
    throw badRequest('INVALID_PAYMENTS', 'Choose the payments this payout holds.');
  }
  if (typeof input.moneyAccountId !== 'string' || !isUuid(input.moneyAccountId)) throw badRequest('INVALID_MONEY_ACCOUNT', 'Choose the account the money arrived in.');

  await lockCompany(sql, actor.companyId);
  const { rows: again } = await sql.query<{ id: string; net: string; settled_on: string; account: string; created_by: string; ids: string[] }>(
    `select s.id, s.net_minor::text as net, s.settled_on::text as settled_on, s.payout_account_id as account, s.created_by,
            array(select c.arrival_id::text from settlement_charges c where c.settlement_id = s.id and c.company_id = s.company_id) as ids
       from provider_settlements s where s.request_key = $1::uuid`, [input.requestKey]);
  if (again[0]) {
    const a = again[0];
    const same = a.created_by === actor.userId && Number(a.net) === amount && a.settled_on === date && a.account === input.moneyAccountId.toLowerCase()
      && a.ids.length === ids.length && ids.every((x) => a.ids.includes(x.toLowerCase()));
    if (!same) throw conflict('REQUEST_KEY_USED', 'That key was used for another payout. Nothing was recorded.');
    return { id: a.id, replayed: true };
  }
  const { rows: kind } = await sql.query<{ kind: string }>(`select kind from money_accounts where id = $1::uuid`, [input.moneyAccountId]);
  if (kind[0]?.kind !== 'bank' && kind[0]?.kind !== 'mpesa') throw badRequest('INVALID_MONEY_ACCOUNT', 'Choose one of your bank or M-Pesa accounts.');
  const account = await moneyAccountFor(sql, kind[0].kind, input.moneyAccountId);

  const { rows } = await sql.query<ChargeRow & { attempt: string | null; paystack_id: string | null; ours: boolean }>(
    `select a.id, a.arrived_on::text as date, a.amount_minor::text as amount, p.fee::text as fee, p.id as attempt, p.paystack_id, c.settlement_id as settlement, a.state = 'confirmed' and m.kind = 'paystack' as ours
       from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id ${ATTEMPT}
       left join settlement_charges c on c.arrival_id = a.id and c.company_id = a.company_id
      where a.id = any ($1::uuid[]) order by a.arrived_on, a.id for update of a`, [ids]);
  if (rows.length !== ids.length || rows.some((r) => !r.ours)) throw notFound('Payment');
  if (rows.some((r) => r.settlement)) throw conflict('ALREADY_PAID_OUT', 'One of these payments is already in another payout. Open the list again. Nothing was recorded.');
  if (rows.some((r) => r.fee === null)) {
    throw unprocessable('FEE_UNKNOWN', 'Axyon doesn’t have Paystack’s fee for one of these payments, because it was typed in by hand. Axyon books this payout itself the next time it can ask Paystack. Nothing was recorded.');
  }
  const newest = rows[rows.length - 1]!.date;
  if (date < newest) throw badRequest('BEFORE_PAYMENT', `One of these payments came in on ${dayName(newest)}, after this payout. Check the date and the payments. Nothing was recorded.`);
  const locked = await lockedThrough(sql);
  if (locked && date <= locked) throw unprocessable('PERIOD_LOCKED', `The books are locked to ${dayName(locked)}. The owner can reopen them first. Nothing was recorded.`);
  const gross = rows.reduce((t, r) => t + Number(r.amount), 0);
  const fees = rows.reduce((t, r) => t + Number(r.fee), 0);
  if (gross - fees !== amount) {
    throw unprocessable('FIGURES_DIFFER', `These payments come to ${kes(gross)}, less ${kes(fees)} of Paystack’s fees: ${kes(gross - fees)}, not ${kes(amount)}. Check which payments are in the payout. Nothing was recorded.`);
  }
  const id = deps.newId();
  await sql.query(
    `insert into provider_settlements (id, company_id, origin, state, settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor, payout_account_id, request_key, created_by, checked_at)
     values ($1::uuid, $2::uuid, 'hand', 'pending', $3::date, $3::date, $4::bigint, $5::bigint, 0, $6::bigint, $7::uuid, $8::uuid, $9::uuid, $10::timestamptz)`,
    [id, actor.companyId, date, gross, fees, amount, account.id, input.requestKey, actor.userId, deps.now().toISOString()]);
  await writeParts(sql, actor.companyId, id, rows.map((r) => ({
    arrivalId: r.id, attemptId: r.attempt, providerId: r.paystack_id && PROVIDER_ID.test(r.paystack_id) ? r.paystack_id : null, amount: Number(r.amount), fee: Number(r.fee),
  })));
  const entryId = await postEntry(sql, deps, await ledgerFor(sql, actor.companyId), actor, paystackSettlementEntry({
    id, reference: `of ${dayName(date)}, recorded by hand`, date, gross, fee: fees, net: amount, payoutAccount: account.ledgerAccount, preparedBy: actor.userId,
  }));
  await sql.query(`update provider_settlements set state = 'booked', journal_entry_id = $2::uuid where id = $1::uuid`, [id, entryId]);
  await audit(sql, actor, 'payout.recorded', 'provider_settlement', id, { gross, fees, net: amount, payments: rows.length, account: account.ledgerAccount, date });
  return { id, replayed: false };
}

// ------------------------------------------------------------ where Paystack pays out

/** Choose the bank or M-Pesa account Paystack pays into. The company's owner alone, as the rest of the Paystack settings. */
export async function choosePayoutAccount(sql: Sql, deps: Deps, actor: Actor, input: { moneyAccountId?: unknown }) {
  if (!actor.isOwner) throw forbidden('Only the company owner chooses where Paystack pays out.');
  if (!deps.onlinePayments) throw conflict('ONLINE_PAYMENTS_OFF', 'Online payments are switched off for this Axyon. Nothing was saved.');
  if (typeof input.moneyAccountId !== 'string' || !isUuid(input.moneyAccountId)) throw badRequest('INVALID_MONEY_ACCOUNT', 'Choose one of your bank or M-Pesa accounts.');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ kind: string }>(`select kind from money_accounts where id = $1::uuid`, [input.moneyAccountId]);
  if (rows[0]?.kind !== 'bank' && rows[0]?.kind !== 'mpesa') throw badRequest('INVALID_MONEY_ACCOUNT', 'Choose one of your bank or M-Pesa accounts.');
  const account = await moneyAccountFor(sql, rows[0].kind, input.moneyAccountId);
  const { rows: saved } = await sql.query<{ id: string }>(
    `update payment_settings set paystack_payout_account = $1::uuid, updated_by = $2::uuid, updated_at = now() where company_id = app_company_id() returning company_id as id`, [account.id, actor.userId]);
  if (!saved[0]) throw conflict('CONNECT_FIRST', 'Connect Paystack first, then choose where it pays out.');
  await audit(sql, actor, 'payments.payout_account_chosen', 'money_account', account.id, { ledgerAccount: account.ledgerAccount });
  return { id: account.id, name: account.name };
}
