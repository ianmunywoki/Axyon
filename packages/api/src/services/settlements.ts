import { isKenyanWorkingDay, LedgerError, paystackSettlementEntry } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { PaystackKeyRefused, type Paged, type PaystackDispute, type PaystackSettled, type PaystackSettlement } from '../payments/providers.js';
import type { DueItem, HandlerResult, InCompany, JobSpec, RunBudget } from '../worker.js';
import { cleanRef } from './arrivals.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { lockedThrough } from './invoicing.js';
import { moneyAccountFor, type MoneyKind } from './money-accounts.js';
import { askWith, openKeys, type PaymentKey } from './payment-keys.js';
import { chargeNotOurs, confirmPaystack } from './payments.js';
import { assertCan, type Actor } from './permissions.js';
import { addDays, assertDate, isUuid, kenyaDate, optionalText } from './validate.js';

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
//     are still Paystack's own, kept from when each payment was confirmed (paystack_figures). Nothing is
//     booked until a second person approves it. After that it is "not seen at Paystack yet" until
//     Paystack reports the same payout: the same number, figures, day and account. When something
//     differs it is shown and waits for a person; it is never matched quietly. One Paystack still
//     hasn't shown after five working days goes to the owner's Home.
//
// Also here: payments a client's bank is disputing. A notice only; nothing is posted.

export type SettlementState = 'pending' | 'held' | 'booked' | 'failed' | 'matched' | 'waiting' | 'declined';
/** What is not the same between a payout Paystack reports and the one recorded by hand. */
export type Difference = 'reference' | 'amount' | 'date' | 'account' | 'payments' | 'status';
/** Differences a person may look at and say "it is the same payout". The rest is another sum of money. */
const FORGIVABLE: readonly Difference[] = ['reference', 'date', 'account'];
export type HeldReason = 'hand_differs' | 'unknown_charge' | 'charge_waiting' | 'charge_differs' | 'charge_settled' | 'deduction' | 'figures' | 'currency' | 'too_many' | 'no_payout_account' | 'not_posted';

/** The most companies one run asks about, and the most pages of one list it reads. */
export const SETTLEMENT_COMPANIES = 100;
const LIST_PAGES = 20;
const CHARGE_PAGES = 50;
/** Paystack accepts dates within the last three years. */
const FURTHEST_BACK = 3 * 365 - 5;
const PAID_OUT_IN = 2;
const LATE_AFTER = 5;
/** How long Paystack is asked for a payout recorded by hand that it hasn't shown, and for a change to one already booked. In days. */
const LOOK_FOR_HAND = 90;
const LOOK_AGAIN = 14;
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

/** Payments in the books, so in the Paystack account: what one was for may still be unknown (`parked`), but its money is there and is paid out. */
const IN_THE_BOOKS: readonly string[] = ['confirmed', 'parked'];
const BOOKED = `a.state in ('confirmed', 'parked')`;

/** Payments in the Paystack account that no payout holds yet. */
const UNSETTLED = `${BOOKED} and m.kind = 'paystack'
  and not exists (select 1 from settlement_charges c where c.arrival_id = a.id and c.company_id = a.company_id)`;

/** The payment's Paystack attempt: its own, or that of the same payment reported twice and set aside. */
const ATTEMPT = `left join lateral (
    select p.id, f.fee_minor as fee, f.provider_id as paystack_id
      from arrival_evidence x join payment_attempts p on p.id = x.attempt_id and p.company_id = x.company_id
      left join paystack_figures f on f.attempt_id = p.id and f.company_id = p.company_id and f.amount_minor = a.amount_minor
     where x.company_id = a.company_id and x.kind = 'provider' and p.provider = 'paystack'
       and (x.arrival_id = a.id or exists (select 1 from arrivals d where d.id = x.arrival_id and d.company_id = a.company_id and d.duplicate_of = a.id))
     order by (x.arrival_id = a.id) desc, x.added_at, x.id limit 1) p on true`;

/** Payouts that wait for a person: held, or in the books and Paystack now says something else of them. */
const NEEDS_A_LOOK = `(s.state = 'held' or (s.state in ('booked', 'matched') and s.origin = 'provider' and s.provider_status <> 'success'))
  and not exists (select 1 from payout_decisions d where d.settlement_id = s.id and d.company_id = s.company_id)`;

/** Payouts recorded by hand, in the books, that nothing from Paystack has been matched to. */
const UNSEEN = `s.origin = 'hand' and s.state = 'booked'
  and not exists (select 1 from provider_settlements o where o.same_as = s.id and o.company_id = s.company_id)
  and not exists (select 1 from payout_decisions d where d.hand_id = s.id and d.company_id = s.company_id)`;

/** One of those that Paystack reports something like, and nobody has decided about yet: it is waiting there, not missing. */
const COMPARED = `exists (select 1 from provider_settlements o where o.compared_with = s.id and o.company_id = s.company_id and o.state = 'held'
  and not exists (select 1 from payout_decisions d where d.settlement_id = o.id and d.company_id = o.company_id))`;

interface Held { id: string; state: string; amount: number; fee: number | null; date: string; attemptId: string | null; settlementId: string | null; paystack: boolean }

/** The payment Axyon holds under a reference, or under Paystack's own number (never one for the other: both are kept in one list), following one set aside as the same payment to the one it repeats. */
async function heldUnder(sql: Sql, reference: string, by: 'reference' | 'number'): Promise<Held | null> {
  if (!reference) return null;
  const { rows } = await sql.query<{ id: string; state: string; amount: string; fee: string | null; date: string; attempt: string | null; settlement: string | null; paystack: boolean }>(
    `select a.id, a.state, a.amount_minor::text as amount, p.fee::text as fee, a.arrived_on::text as date, p.id as attempt, c.settlement_id as settlement, m.kind = 'paystack' as paystack
       from arrival_refs f
       join arrivals o on o.id = f.arrival_id and o.company_id = f.company_id
       join arrivals a on a.id = coalesce(o.duplicate_of, o.id) and a.company_id = o.company_id
       join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id
       ${ATTEMPT}
       left join settlement_charges c on c.arrival_id = a.id and c.company_id = a.company_id
      where f.scope = 'paystack' and f.reference = $1 and (f.kind = 'provider_id') = $2::boolean and f.released_at is null`,
    [reference, by === 'number'],
  );
  const r = rows[0];
  return r ? { id: r.id, state: r.state, amount: Number(r.amount), fee: r.fee === null ? null : Number(r.fee), date: r.date, attemptId: r.attempt, settlementId: r.settlement, paystack: r.paystack } : null;
}

// ----------------------------------------------------------------- booking a payout

interface Part { arrivalId: string; attemptId: string | null; providerId: string | null; amount: number; fee: number }
type Verdict = { ok: true; parts: Part[]; newest: string } | { ok: false; reason: HeldReason };

interface Hand { id: string; reference: string; settled_on: string; account: string; gross: string; fees: string; net: string; payments: string[]; seen: boolean }

/**
 * The payout a person recorded by hand that this one of Paystack's looks like: it holds one of the
 * payments, or carries the number. And everything about the two that is not the same.
 */
async function compareWithHand(sql: Sql, s: PaystackSettlement, day: string, charges: PaystackSettled[] | null | undefined): Promise<{ hand: Hand; differs: Difference[] } | null> {
  const held: (Held | null)[] = [];
  for (const c of charges ?? []) held.push((await heldUnder(sql, cleanRef(c.id), 'number')) ?? (await heldUnder(sql, cleanRef(c.reference), 'reference')));
  const within = [...new Set(held.map((h) => h?.settlementId).filter((x): x is string => !!x))];
  const { rows } = await sql.query<Hand>(
    `select s.id, s.reference, s.settled_on::text as settled_on, s.payout_account_id as account, s.gross_minor::text as gross, s.fees_minor::text as fees, s.net_minor::text as net,
            s.payments::text[] as payments, not (${UNSEEN}) as seen
       from provider_settlements s
      where s.origin = 'hand' and s.state = 'booked' and (s.id = any ($1::uuid[]) or s.reference = $2)
      order by (s.reference = $2) desc, s.settled_on, s.id limit 1`, [within, s.id]);
  const hand = rows[0];
  if (!hand) return null;
  const { rows: to } = await sql.query<{ id: string }>(
    `select m.id from payment_settings p join money_accounts m on m.id = p.paystack_payout_account and m.company_id = p.company_id`);
  const differs: Difference[] = [];
  if (s.status !== 'success') differs.push('status');
  if (hand.reference !== s.id) differs.push('reference');
  if (s.currency !== 'KES' || s.processed !== Number(hand.gross) || s.fees !== Number(hand.fees) || s.effective !== Number(hand.net) || s.deductions !== 0) differs.push('amount');
  if (hand.settled_on !== day) differs.push('date');
  // Paystack pays into the one account the owner gave it. Until they have said which, no account agrees.
  if (to[0]?.id !== hand.account) differs.push('account');
  const ids = held.map((h) => h?.id);
  if (s.status === 'success' && (!charges || ids.length !== hand.payments.length || new Set(ids).size !== ids.length || !ids.every((x) => !!x && hand.payments.includes(x)))) differs.push('payments');
  return { hand, differs };
}

/** Whether a payout Paystack reports can go in the books as it stands, and why not. Reads only. */
async function judge(sql: Sql, s: PaystackSettlement, charges: PaystackSettled[] | null): Promise<Verdict> {
  if (s.currency !== 'KES') return { ok: false, reason: 'currency' };
  if (!charges) return { ok: false, reason: 'too_many' };
  const { processed, fees, amount, effective, deductions } = s;
  if (processed === null || fees === null || amount === null || effective === null || deductions === null) return { ok: false, reason: 'figures' };
  const parts: Part[] = [];
  let settled = false;
  let newest = '';
  for (const c of charges) {
    // Paystack's own number says which payment it is. The reference only when Axyon has no number for one (typed by hand).
    const held = (await heldUnder(sql, cleanRef(c.id), 'number')) ?? (await heldUnder(sql, cleanRef(c.reference), 'reference'));
    if (!held || !held.paystack) return { ok: false, reason: 'unknown_charge' };
    if (!IN_THE_BOOKS.includes(held.state)) return { ok: false, reason: 'charge_waiting' };
    if (c.status !== 'success' || c.currency !== 'KES' || c.fees === null || c.amount !== held.amount || (held.fee !== null && held.fee !== c.fees) || !PROVIDER_ID.test(c.id)) return { ok: false, reason: 'charge_differs' };
    // The same payment listed twice: Paystack's list can't be added up.
    if (parts.some((p) => p.arrivalId === held.id)) return { ok: false, reason: 'figures' };
    parts.push({ arrivalId: held.id, attemptId: held.attemptId, providerId: c.id, amount: c.amount, fee: c.fees });
    if (held.settlementId) settled = true;
    if (held.date > newest) newest = held.date;
  }
  const gross = parts.reduce((t, p) => t + p.amount, 0);
  const kept = parts.reduce((t, p) => t + p.fee, 0);
  if (!parts.length || gross !== processed || kept !== fees || amount !== processed - fees || effective !== amount - deductions) return { ok: false, reason: 'figures' };
  // Refunds and lost disputes taken off a payout: nothing Axyon holds explains one until refunds are built (G2-08).
  if (deductions !== 0) return { ok: false, reason: 'deduction' };
  if (effective <= 0) return { ok: false, reason: 'figures' };
  if (settled) return { ok: false, reason: 'charge_settled' };
  return { ok: true, parts, newest };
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
    const { rows } = await sql.query<{ id: string; state: SettlementState; held_reason: HeldReason | null; provider_status: string | null; decided: boolean }>(
      `select s.id, s.state, s.held_reason, s.provider_status, exists (select 1 from payout_decisions d where d.settlement_id = s.id and d.company_id = s.company_id) as decided
         from provider_settlements s where s.provider = 'paystack' and s.provider_id = $1 for update of s`, [s.id]);
    const before = rows[0];
    if (before && (before.state === 'booked' || before.state === 'matched' || before.decided)) {
      // In the books, or decided by a person: it stays. What Paystack says of it now is kept, so a payout that later failed is seen.
      if (before.provider_status === s.status || !s.status) return false;
      await sql.query(`update provider_settlements set provider_status = $2, checked_at = $3::timestamptz where id = $1::uuid`, [before.id, s.status, deps.now().toISOString()]);
      await auditSystem(sql, 'payout.status_changed', 'provider_settlement', before.id, { payout: s.id, from: before.provider_status, to: s.status });
      return true;
    }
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
    const set = async (state: SettlementState, reason: HeldReason | null, more: { sameAs?: string; account?: string; entryId?: string; entryDate?: string; comparedWith?: string; differs?: Difference[] } = {}) => {
      await sql.query(
        `update provider_settlements set provider_status = $2, state = $3, held_reason = $4, settled_on = $5::date, gross_minor = $6::bigint, fees_minor = $7::bigint,
                deductions_minor = $8::bigint, net_minor = $9::bigint, same_as = $10::uuid, payout_account_id = $11::uuid, journal_entry_id = $12::uuid, entry_date = $13::date, checked_at = $14::timestamptz, compared_with = $15::uuid, differs = $16::text[]
          where id = $1::uuid`,
        [id, s.status, state, reason, day, s.processed, s.fees, s.deductions, s.effective, more.sameAs ?? null, more.account ?? null, more.entryId ?? null, more.entryDate ?? null, deps.now().toISOString(), more.comparedWith ?? null, more.differs ?? null],
      );
      const changed = !before || before.state !== state || before.held_reason !== reason;
      if (changed && state !== 'pending') {
        await auditSystem(sql, `payout.${state}`, 'provider_settlement', id, { payout: s.id, gross: s.processed, fees: s.fees, net: s.effective, ...(reason ? { reason } : {}), ...(more.differs ? { comparedWith: more.comparedWith, differs: more.differs } : {}), ...(more.sameAs ? { sameAs: more.sameAs } : {}) });
      }
      return changed;
    };
    // A payout a person recorded by hand comes first: this is that one, exactly, or it waits for a
    // person with what differs. Never a second entry, and never matched quietly.
    const like = s.status === 'success' || s.status === 'failed' ? await compareWithHand(sql, s, day, charges) : null;
    if (like && !like.hand.seen) {
      return like.differs.length === 0 ? set('matched', null, { sameAs: like.hand.id }) : set('held', 'hand_differs', { comparedWith: like.hand.id, differs: like.differs });
    }
    if (s.status !== 'success') return set(waiting, null);
    if (refused) return set('held', refused);
    const verdict = await judge(sql, s, charges ?? null);
    if (!verdict.ok) return set('held', verdict.reason);
    const { rows: to } = await sql.query<{ id: string; ledger_account: string; owner: string }>(
      `select m.id, m.ledger_account, (select owner_user_id from companies where id = m.company_id) as owner
         from payment_settings p join money_accounts m on m.id = p.paystack_payout_account and m.company_id = p.company_id where m.archived_at is null`);
    if (!to[0]) return set('held', 'no_payout_account');
    // Paid out on a day the books are locked for, or dated before one of its own payments: in the books today, in the open period, as an online payment is.
    const locked = await lockedThrough(sql);
    const entryDate = (locked && day <= locked) || day < verdict.newest ? today : day;
    // Prepared in the owner's name with no person set, as every payment a provider confirmed is.
    const system: Actor = { userId: to[0].owner, companyId, can: () => true, granted: [], isOwner: false, canBrand: false, holdsGoods: false, vatRegistered: false };
    await writeParts(sql, companyId, id, verdict.parts);
    const entryId = await postEntry(sql, deps, await ledgerFor(sql, companyId), system, paystackSettlementEntry({
      id, reference: s.id, date: entryDate, gross: s.processed!, fee: s.fees!, net: s.effective!, payoutAccount: to[0].ledger_account, preparedBy: to[0].owner,
    }));
    const booked = await set('booked', null, { account: to[0].id, entryId, entryDate });
    // The same payments, recorded by hand and still waiting for a second person: Paystack's own word came first.
    const { rows: overtaken } = await sql.query<{ id: string }>(
      `update provider_settlements set state = 'declined', decided_at = now(), decision_note = 'Paystack reported this payout first'
        where origin = 'hand' and state = 'waiting' and payments && $1::uuid[] returning id`, [verdict.parts.map((p) => p.arrivalId)]);
    for (const o of overtaken) await auditSystem(sql, 'payout.overtaken', 'provider_settlement', o.id, { by: id, payout: s.id });
    return booked;
  });
}

/** The run has used its time: the rest is left for the next one. Not an error. */
class OutOfTime extends Error {}

/** Every page of a list, or null when there are more than `limit`. The run's time is looked at before each page. */
async function everyPage<T>(ask: (page: number) => Promise<Paged<T>>, limit: number, budget?: RunBudget): Promise<T[] | null> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    if (budget?.expired()) throw new OutOfTime();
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
  const keys = await inside(deps, companyId, (sql) => openKeys(sql, deps, companyId, { mode: 'live' }));
  let changed = 0;
  let errors = 0;
  let all = keys.length > 0;
  // Each live key that still has work to do: a replaced one may be another Paystack account's, and only it can ask there.
  for (const key of keys) {
    const r = await syncWith(deps, companyId, key, budget);
    changed += r.changed;
    errors += r.errors;
    all &&= r.all;
  }
  await inside(deps, companyId, async (sql) => {
    if (all) await sql.query(`update settlement_syncs set answered_at = $1::timestamptz`, [deps.now().toISOString()]);
    // Nothing left to ask with a replaced key: its secret goes.
    const { rows } = await sql.query<{ id: string }>(`update payment_keys k set secret_sealed = null, emptied_at = now() where k.company_id = app_company_id() and k.retired_at is not null and k.secret_sealed is not null and not payment_key_needed(k.id) returning k.id`);
    for (const k of rows) await auditSystem(sql, 'payments.key_emptied', 'payment_key', k.id, {});
  });
  return { changed, errors };
}

/**
 * Paid payments at Paystack since it was last asked, for those Axyon doesn't hold: the message about one may be lost
 * for good (sent too late, or while Axyon was off). Each is looked at again by its number before anything is kept.
 */
async function listPayments(deps: Deps, companyId: string, key: PaymentKey, budget?: RunBudget): Promise<number> {
  const until = deps.now().toISOString();
  // A day of overlap, for one that was paid while the last list was read. Never before the key was put in: those are not Axyon's to find.
  const back = key.listedThrough ? new Date(Date.parse(key.listedThrough) - 86_400_000).toISOString() : key.addedAt;
  const from = back < key.addedAt ? key.addedAt : back;
  const list = await everyPage((page) => askWith(deps, companyId, key, (secret) => deps.providers.paystack.transactions(secret, from, page)), CHARGE_PAGES, budget);
  if (!list) throw new Error('more payments than one run reads');
  let changed = 0;
  for (const tx of list) {
    if (budget?.expired()) throw new OutOfTime();
    if (!tx) throw new Error('a payment that could not be read');
    if (tx.status !== 'success' || tx.domain !== 'live') continue;
    const known = await inside(deps, companyId, async (sql) => (await sql.query<{ held: boolean; attempt: string | null; open: boolean }>(
      `select exists (select 1 from arrival_refs l where l.scope = 'paystack' and l.kind = 'provider_id' and l.reference = $1 and l.released_at is null)
              or exists (select 1 from paystack_charges c where c.provider_id = $1) as held,
              (select a.id from payment_attempts a where a.provider = 'paystack' and a.reference = $2) as attempt,
              exists (select 1 from payment_attempts a where a.provider = 'paystack' and a.reference = $2 and a.status in ('created', 'pending', 'unsure', 'failed', 'expired')) as open`, [String(tx.id), tx.reference])).rows[0]!);
    if (known.attempt) {
      if (known.open && ['succeeded', 'needs_review'].includes(await confirmPaystack(deps, companyId, known.attempt))) changed += 1;
    } else if (!known.held) {
      const r = await chargeNotOurs(deps, companyId, key, String(tx.id), tx.reference, null);
      if (!r.final) throw new Error('a payment that could not be confirmed yet');
      if (r.outcome === 'waits for a person') changed += 1;
    }
  }
  await inside(deps, companyId, (sql) => sql.query(`update payment_keys set listed_through = $2::timestamptz where id = $1::uuid`, [key.id, until]));
  return changed;
}

async function syncWith(deps: Deps, companyId: string, key: PaymentKey, budget?: RunBudget): Promise<{ changed: number; errors: number; all: boolean }> {
  const now = deps.now();
  const start = await inside(deps, companyId, async (sql) => {
    await sql.query(
      `insert into settlement_syncs (company_id, asked_at) values ($1::uuid, $2::timestamptz) on conflict (company_id) do update set asked_at = excluded.asked_at`,
      [companyId, now.toISOString()]);
    // From the oldest thing still open, with a few days to spare: a payment no payout holds, a payout
    // that waits, one recorded by hand that Paystack hasn't shown (for 90 days), and what was booked in
    // the last two weeks, in case Paystack now says otherwise. Nothing open: nothing to ask.
    const { rows } = await sql.query<{ payouts: string | null; disputes: string | null }>(
      `select least((select min(a.arrived_on) from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id where ${UNSETTLED}),
                    (select min(s.settled_on) from provider_settlements s where s.state in ('pending', 'held') and not exists (select 1 from payout_decisions d where d.settlement_id = s.id and d.company_id = s.company_id)),
                    (select min(s.settled_on) from provider_settlements s where ${UNSEEN} and s.settled_on >= $2::date),
                    (select min(s.settled_on) from provider_settlements s where s.origin = 'provider' and s.state in ('booked', 'matched') and s.settled_on >= $3::date))::text as payouts,
              (select min(opened_at)::date from payment_disputes where status <> all ($1::text[]))::text as disputes`,
      [CLOSED_DISPUTE, addDays(kenyaDate(now), -LOOK_FOR_HAND), addDays(kenyaDate(now), -LOOK_AGAIN)]);
    return { payoutsFrom: rows[0]!.payouts, disputesFrom: rows[0]!.disputes };
  });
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
    } catch (err) {
      // A replaced key that Paystack no longer takes has nothing more to tell; the present one answers for the account.
      if (err instanceof PaystackKeyRefused && key.retired) return;
      if (!(err instanceof OutOfTime)) errors += 1;
      all = false;
    }
  };

  await attempt(async () => { changed += await listPayments(deps, companyId, key, budget); });
  if (start.payoutsFrom) {
    await attempt(async () => {
      const list = await everyPage((page) => askWith(deps, companyId, key, (secret) => paystack.settlements(secret, since(start.payoutsFrom!), page)), LIST_PAGES, budget);
      if (!list) throw new Error('more payouts than one run reads');
      const mine = list.filter((s) => s.domain === 'live' && PROVIDER_ID.test(s.id));
      // In the books or decided, and Paystack says of it what it said then: nothing to do.
      const done = await inside(deps, companyId, async (sql) => new Map((await sql.query<{ id: string; status: string | null }>(
        `select s.provider_id as id, s.provider_status as status from provider_settlements s where s.provider_id = any ($1::text[])
            and (s.state in ('booked', 'matched') or exists (select 1 from payout_decisions d where d.settlement_id = s.id and d.company_id = s.company_id))`, [mine.map((s) => s.id)])).rows.map((r) => [r.id, r.status])));
      // Oldest first, so the books fill in the order the money moved.
      for (const s of mine.filter((x) => !done.has(x.id) || done.get(x.id) !== x.status).reverse()) {
        if (budget?.expired()) {
          all = false;
          break;
        }
        await attempt(async () => {
          const charges = s.status === 'success' && !done.has(s.id) ? await everyPage((page) => askWith(deps, companyId, key, (secret) => paystack.settlementCharges(secret, s.id, page)), CHARGE_PAGES, budget) : undefined;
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
      const list = await everyPage((page) => askWith(deps, companyId, key, (secret) => paystack.disputes(secret, since(from), page)), LIST_PAGES, budget);
      if (!list) throw new Error('more disputes than one run reads');
      for (const d of list) if (d.domain === 'live' && (await keepDispute(deps, companyId, d))) changed += 1;
    });
  } else all = false;
  return { changed, errors, all };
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
    const arrival = await heldUnder(sql, cleanRef(d.reference), 'reference');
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
export async function disputeFromPaystack(deps: Deps, companyId: string, id: unknown, key: PaymentKey | null): Promise<string> {
  const disputeId = typeof id === 'number' || typeof id === 'string' ? String(id) : '';
  if (!PROVIDER_ID.test(disputeId)) return 'dispute without an id';
  if (!key) return 'no key';
  let d: PaystackDispute | null;
  try {
    d = await askWith(deps, companyId, key, (secret) => deps.providers.paystack.dispute(secret, disputeId));
  } catch {
    return 'dispute not confirmed yet';
  }
  if (!d || d.id !== disputeId || d.domain !== key.mode) return 'no such dispute';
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

/** Paystack is asked for this company: online payments are on here, and its live key is in. */
async function connected(sql: Sql, deps: Deps): Promise<boolean> {
  if (!deps.onlinePayments) return false;
  return !!(await sql.query<{ yes: boolean }>(`select paystack_connected() as yes`)).rows[0]?.yes;
}

/** Whether nobody else could approve a payout: active people (AI agents can't sign in), other than this one, whose role holds banking:approve. */
async function approvesAlone(sql: Sql, actor: Actor): Promise<boolean> {
  if (!actor.isOwner || !actor.can('banking', 'approve')) return false;
  const { rows } = await sql.query<{ n: number }>(
    `select count(distinct m.user_id)::int as n
       from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.scope = 'all' join users u on u.id = m.user_id
      where m.status = 'active' and m.user_id <> $1::uuid and not u.is_agent and rp.module = 'banking' and rp.action in ('approve', 'admin')`, [actor.userId]);
  return rows[0]!.n === 0;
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
    gross: string | null; fees: string | null; deductions: string | null; net: string | null; account: string | null; n: number; by: string | null; created_by: string | null; paystack_id: string | null;
    origin: 'provider' | 'hand'; reference: string | null; look: boolean; unseen: boolean; compared: boolean; holds: string[] | null; decided: string | null; sole: boolean; note: string | null; differs: Difference[] | null;
    like_id: string | null; like_date: string; like_net: string; like_account: string; like_reference: string; like_by: string | null; like_created_by: string | null;
    word: 'same' | 'closed' | 'looked_into' | null; word_note: string; word_by: string | null; word_on: string;
  }>(
    `select s.id, s.provider_id, s.state, s.held_reason, s.settled_on::text as settled_on, s.entry_date::text as entry_date, s.gross_minor::text as gross, s.fees_minor::text as fees,
            s.deductions_minor::text as deductions, s.net_minor::text as net, m.name as account, u.display_name as by, s.created_by, s.origin, s.reference,
            case when s.state in ('waiting', 'declined') then cardinality(s.payments) else (select count(*)::int from settlement_charges c where c.settlement_id = s.id and c.company_id = s.company_id) end as n,
            (select o.provider_id from provider_settlements o where o.same_as = s.id and o.company_id = s.company_id limit 1) as paystack_id,
            ${NEEDS_A_LOOK} as look, ${UNSEEN} as unseen, ${COMPARED} as compared, case when s.state = 'waiting' then s.payments::text[] end as holds,
            du.display_name as decided, s.sole_signer as sole, s.decision_note as note, s.differs,
            h.id as like_id, h.settled_on::text as like_date, h.net_minor::text as like_net, hm.name as like_account, h.reference as like_reference, hu.display_name as like_by, h.created_by as like_created_by,
            w.kind as word, w.note as word_note, wu.display_name as word_by, ((w.decided_at at time zone 'UTC') + interval '3 hours')::date::text as word_on
       from provider_settlements s
       left join money_accounts m on m.id = s.payout_account_id and m.company_id = s.company_id
       left join users u on u.id = s.created_by left join users du on du.id = s.decided_by
       left join provider_settlements h on h.id = s.compared_with and h.company_id = s.company_id
       left join money_accounts hm on hm.id = h.payout_account_id and hm.company_id = h.company_id left join users hu on hu.id = h.created_by
       left join payout_decisions w on w.settlement_id = s.id and w.company_id = s.company_id left join users wu on wu.id = w.decided_by
      where s.state <> 'matched' or (${NEEDS_A_LOOK}) order by s.settled_on desc, s.created_at desc, s.id limit $1::int`, [PAYOUT_LIST_LIMIT + 1]);
  const truncated = payouts.length > PAYOUT_LIST_LIMIT;
  if (truncated) payouts.length = PAYOUT_LIST_LIMIT;
  // The payments inside the payouts listed, so each payout can be opened up and the picture can join the two.
  const { rows: inside } = await sql.query<ChargeRow>(chargeRows(`c.settlement_id = any ($1::uuid[])`, 10_000), [payouts.map((p) => p.id)]);
  const { rows: about } = await sql.query<{ asked: string | null; answered: string | null; account_id: string | null; account: string | null }>(
    `select to_json(y.asked_at)#>>'{}' as asked, to_json(y.answered_at)#>>'{}' as answered, m.id as account_id, m.name as account
       from companies c left join settlement_syncs y on y.company_id = c.id left join payment_settings p on p.company_id = c.id
       left join money_accounts m on m.id = p.paystack_payout_account and m.company_id = p.company_id and m.archived_at is null`);
  const { rows: accounts } = await sql.query<{ id: string; name: string }>(`select id, name from money_accounts where kind in ('bank', 'mpesa') and currency = 'KES' and archived_at is null order by ledger_account`);
  const asks = await connected(sql, deps);
  const lateBefore = workingDaysFrom(today, -LATE_AFTER);
  const approver = actor.can('banking', 'approve');
  const alone = await approvesAlone(sql, actor);
  // Who may decide: anyone with the grant but the person who recorded it, unless they are the owner and nobody else could.
  const decides = (recordedBy: string | null) => approver && (recordedBy !== actor.userId || alone);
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
      id: p.id, reference: p.provider_id ?? p.paystack_id ?? p.reference, state: p.state,
      reason: !p.look ? null : p.state === 'held' ? p.held_reason : ('changed_since' as const), date: p.settled_on, entryDate: p.entry_date,
      gross: p.gross === null ? null : Number(p.gross), fees: p.fees === null ? null : Number(p.fees), deductions: p.deductions === null ? null : Number(p.deductions), net: p.net === null ? null : Number(p.net),
      account: p.account, payments: p.n, byHand: p.by,
      /** Recorded by hand and still waiting: the payments it would hold. */
      holds: p.holds,
      approvedBy: p.state === 'booked' && p.origin === 'hand' ? (p.decided ?? 'Someone who has left') : null, soleSigner: p.sole,
      declined: p.state === 'declined' ? { by: p.decided, note: p.note } : null,
      /** Recorded by hand and not shown by Paystack yet; `compared` while something like it waits for a person; `late` once that has gone on for five working days while Paystack is asked. */
      unseen: p.unseen, compared: p.unseen && p.compared, late: p.unseen && !p.compared && asks && p.word === null && p.settled_on < lateBefore,
      differs: p.look ? p.differs : null,
      like: p.like_id ? { id: p.like_id, date: p.like_date, net: Number(p.like_net), account: p.like_account, reference: p.like_reference, byHand: p.like_by } : null,
      /** What a person decided about it. */
      word: p.word ? { kind: p.word, note: p.word_note, by: p.word_by ?? 'Someone who has left', on: p.word_on } : null,
      canApprove: p.state === 'waiting' && decides(p.created_by), approvesOwn: p.state === 'waiting' && p.created_by === actor.userId && alone,
      canTakeBack: p.state === 'waiting' && p.created_by === actor.userId && actor.can('payouts', 'create'),
      canSaySame: p.look && p.state === 'held' && !!p.differs && p.differs.every((d) => FORGIVABLE.includes(d)) && decides(p.like_created_by),
      canClose: p.look && decides(p.like_created_by),
      canSayLookedInto: p.unseen && p.word === null && actor.isOwner && approver,
    })),
    truncated,
    charges: inside.map(charge),
    disputes: await openDisputes(sql, actor),
    connected: asks,
    /** Paystack is asked every hour while online payments are on and its live keys are in. */
    asked: deps.onlinePayments && about[0]?.asked ? { at: about[0].asked, answeredAt: about[0].answered } : null,
    payoutAccount: about[0]?.account_id ? { id: about[0].account_id, name: about[0].account! } : null,
    canRecord: actor.can('payouts', 'create'),
    accounts: actor.can('payouts', 'create') ? accounts : [],
  };
}

/** The line on Money in: what Paystack holds, whether a payout waits, and disputes. Null when there is nothing to say. */
export async function payoutsGlance(sql: Sql, actor: Actor) {
  assertCan(actor, 'payments', 'view');
  const { rows } = await sql.query<{ n: number; amount: string; newest: string | null; held: number; any: boolean }>(
    `select h.n, h.amount, h.newest, (select count(*)::int from provider_settlements s where ${NEEDS_A_LOOK}) as held, exists (select 1 from provider_settlements) as any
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

/**
 * For Home: payouts that wait for a person, and disputes waiting for the company's answer; to whoever
 * may approve, payouts recorded by hand (never their own, but for the owner when nobody else could); and
 * to the owner, those Paystack hasn't shown after five working days.
 */
export async function payoutAttention(sql: Sql, deps: Deps, actor: Actor): Promise<Record<string, unknown>[]> {
  if (!actor.can('payments', 'view')) return [];
  const out: Record<string, unknown>[] = [];
  const count = async (where: string, params: unknown[] = []) => {
    const { rows } = await sql.query<{ n: number; amount: string }>(`select count(*)::int as n, coalesce(sum(s.net_minor), 0)::text as amount from provider_settlements s where ${where}`, params);
    return { count: rows[0]!.n, amount: Number(rows[0]!.amount) };
  };
  const { rows } = await sql.query<{ disputes: number; disputed: string; due: string | null }>(
    `select count(*)::int as disputes, coalesce(sum(amount_minor), 0)::text as disputed, to_json(min(due_at))#>>'{}' as due from payment_disputes where status = 'awaiting-merchant-feedback'`);
  const r = rows[0]!;
  if (r.disputes > 0) out.push({ kind: 'payment_disputed', tone: 'critical', count: r.disputes, amount: Number(r.disputed), dueAt: r.due });
  const held = await count(NEEDS_A_LOOK);
  if (held.count > 0) out.push({ kind: 'settlement_held', tone: 'warning', ...held });
  if (actor.can('banking', 'approve')) {
    const waiting = await count(`s.state = 'waiting' and (s.created_by <> $1::uuid or $2::boolean)`, [actor.userId, await approvesAlone(sql, actor)]);
    if (waiting.count > 0) out.push({ kind: 'payouts_to_approve', tone: 'warning', ...waiting });
  }
  if (actor.isOwner && (await connected(sql, deps))) {
    const unseen = await count(`${UNSEEN} and not ${COMPARED} and s.settled_on < $1::date and not exists (select 1 from payout_decisions w where w.settlement_id = s.id and w.company_id = s.company_id)`,
      [workingDaysFrom(kenyaDate(deps.now()), -LATE_AFTER)]);
    if (unseen.count > 0) out.push({ kind: 'payout_unseen', tone: 'warning', ...unseen });
  }
  return out;
}

// ------------------------------------------------------------------ recorded by hand

const dayName = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const kes = (minor: number) => `KES ${(minor / 100).toLocaleString('en-KE', { minimumFractionDigits: minor % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

/** The day and the account of a payout recorded by hand, checked as it is recorded and again as it is approved. */
async function openDay(sql: Sql, date: string, newest: string, done: string) {
  if (date < newest) throw badRequest('BEFORE_PAYMENT', `One of these payments came in on ${dayName(newest)}, after this payout. Check the date and the payments. ${done}`);
  const locked = await lockedThrough(sql);
  if (locked && date <= locked) throw unprocessable('PERIOD_LOCKED', `The books are locked to ${dayName(locked)}. The owner can reopen them first. ${done}`);
}

/**
 * Record a payout by hand, for when Paystack can't be asked. The person gives Paystack's number for it,
 * which payments it holds, where it landed and what arrived. The payments' amounts and Paystack's fees
 * are Axyon's, and what arrived must be exactly the one less the other. Nothing is booked: it waits for
 * someone else to approve it (approvePayout). The same key sent again answers the first result.
 */
export async function recordPayout(sql: Sql, deps: Deps, actor: Actor, input: Record<string, unknown>) {
  assertCan(actor, 'payouts', 'create');
  assertCan(actor, 'payments', 'view');
  const date = assertDate(input.date, 'Date');
  const today = kenyaDate(deps.now());
  if (date > today) throw badRequest('FUTURE_DATE', 'A payout can’t be dated in the future.');
  const amount = input.amount;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) throw badRequest('INVALID_AMOUNT', 'Enter what arrived in your account.');
  const reference = typeof input.reference === 'string' ? input.reference.trim() : '';
  if (!PROVIDER_ID.test(reference)) throw badRequest('INVALID_REFERENCE', 'Enter Paystack’s number for the payout. It is in Paystack, under Payouts.');
  if (typeof input.requestKey !== 'string' || !isUuid(input.requestKey)) throw badRequest('REQUEST_KEY', 'Send a one-time key with the payout.');
  const ids = input.payments;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 2000 || !ids.every((x): x is string => typeof x === 'string' && isUuid(x)) || new Set(ids).size !== ids.length) {
    throw badRequest('INVALID_PAYMENTS', 'Choose the payments this payout holds.');
  }
  if (typeof input.moneyAccountId !== 'string' || !isUuid(input.moneyAccountId)) throw badRequest('INVALID_MONEY_ACCOUNT', 'Choose the account the money arrived in.');

  await lockCompany(sql, actor.companyId);
  const { rows: again } = await sql.query<{ id: string; net: string; settled_on: string; account: string; created_by: string; reference: string; ids: string[] }>(
    `select s.id, s.net_minor::text as net, s.settled_on::text as settled_on, s.payout_account_id as account, s.created_by, s.reference, s.payments::text[] as ids
       from provider_settlements s where s.request_key = $1::uuid`, [input.requestKey]);
  if (again[0]) {
    const a = again[0];
    const same = a.created_by === actor.userId && Number(a.net) === amount && a.settled_on === date && a.reference === reference && a.account === input.moneyAccountId.toLowerCase()
      && a.ids.length === ids.length && ids.every((x) => a.ids.includes(x.toLowerCase()));
    if (!same) throw conflict('REQUEST_KEY_USED', 'That key was used for another payout. Nothing was recorded.');
    return { id: a.id, replayed: true };
  }
  const { rows: known } = await sql.query<{ origin: string }>(
    `select origin from provider_settlements where (provider_id = $1 and state in ('booked', 'matched')) or (reference = $1 and state in ('waiting', 'booked')) limit 1`, [reference]);
  if (known[0]) {
    throw conflict('PAYOUT_KNOWN', known[0].origin === 'hand' ? `Payout ${reference} has already been recorded by hand. Nothing was recorded.` : `Paystack has already reported payout ${reference}, and it is in the books. Nothing was recorded.`);
  }
  const { rows: kind } = await sql.query<{ kind: string }>(`select kind from money_accounts where id = $1::uuid`, [input.moneyAccountId]);
  if (kind[0]?.kind !== 'bank' && kind[0]?.kind !== 'mpesa') throw badRequest('INVALID_MONEY_ACCOUNT', 'Choose one of your bank or M-Pesa accounts.');
  const account = await moneyAccountFor(sql, kind[0].kind, input.moneyAccountId);

  const { rows } = await sql.query<ChargeRow & { attempt: string | null; paystack_id: string | null; ours: boolean }>(
    `select a.id, a.arrived_on::text as date, a.amount_minor::text as amount, p.fee::text as fee, p.id as attempt, p.paystack_id, c.settlement_id as settlement, ${BOOKED} and m.kind = 'paystack' as ours
       from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id ${ATTEMPT}
       left join settlement_charges c on c.arrival_id = a.id and c.company_id = a.company_id
      where a.id = any ($1::uuid[]) order by a.arrived_on, a.id for update of a`, [ids]);
  if (rows.length !== ids.length || rows.some((r) => !r.ours)) throw notFound('Payment');
  if (rows.some((r) => r.settlement)) throw conflict('ALREADY_PAID_OUT', 'One of these payments is already in another payout. Open the list again. Nothing was recorded.');
  const { rows: taken } = await sql.query<{ reference: string }>(`select reference from provider_settlements where state = 'waiting' and payments && $1::uuid[] limit 1`, [ids]);
  if (taken[0]) throw conflict('WAITING_ALREADY', `One of these payments is in payout ${taken[0].reference}, which is waiting for approval. Nothing was recorded.`);
  if (rows.some((r) => r.fee === null)) {
    throw unprocessable('FEE_UNKNOWN', 'Axyon doesn’t have Paystack’s fee for one of these payments, because it was typed in by hand. Axyon books this payout itself the next time it can ask Paystack. Nothing was recorded.');
  }
  await openDay(sql, date, rows[rows.length - 1]!.date, 'Nothing was recorded.');
  const gross = rows.reduce((t, r) => t + Number(r.amount), 0);
  const fees = rows.reduce((t, r) => t + Number(r.fee), 0);
  if (gross - fees !== amount) {
    throw unprocessable('FIGURES_DIFFER', `These payments come to ${kes(gross)}, less ${kes(fees)} of Paystack’s fees: ${kes(gross - fees)}, not ${kes(amount)}. Check which payments are in the payout. Nothing was recorded.`);
  }
  const id = deps.newId();
  await sql.query(
    `insert into provider_settlements (id, company_id, origin, state, settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor, payout_account_id, reference, payments, request_key, created_by, checked_at)
     values ($1::uuid, $2::uuid, 'hand', 'waiting', $3::date, $3::date, $4::bigint, $5::bigint, 0, $6::bigint, $7::uuid, $8, $9::uuid[], $10::uuid, $11::uuid, $12::timestamptz)`,
    [id, actor.companyId, date, gross, fees, amount, account.id, reference, rows.map((r) => r.id), input.requestKey, actor.userId, deps.now().toISOString()]);
  await audit(sql, actor, 'payout.recorded', 'provider_settlement', id, { reference, gross, fees, net: amount, payments: rows.length, account: account.ledgerAccount, date });
  return { id, replayed: false };
}

interface Waiting { id: string; origin: string; state: SettlementState; reference: string; date: string; gross: string; fees: string; net: string; account: string; kind: MoneyKind; payments: string[]; created_by: string }

/** A payout recorded by hand that still waits, with the company's lock held. */
async function waitingPayout(sql: Sql, actor: Actor, id: string): Promise<Waiting> {
  if (!isUuid(id)) throw notFound('Payout');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<Waiting>(
    `select s.id, s.origin, s.state, s.reference, s.settled_on::text as date, s.gross_minor::text as gross, s.fees_minor::text as fees, s.net_minor::text as net, s.payout_account_id as account, m.kind,
            s.payments::text[] as payments, s.created_by
       from provider_settlements s left join money_accounts m on m.id = s.payout_account_id and m.company_id = s.company_id where s.id = $1::uuid for update of s`, [id]);
  const p = rows[0];
  if (!p || p.origin !== 'hand') throw notFound('Payout');
  if (p.state !== 'waiting') throw conflict('NOT_WAITING', p.state === 'booked' ? 'This payout has already been approved.' : 'This payout is no longer waiting. Open the list again.');
  return p;
}

const noteOf = (input: Record<string, unknown>) => optionalText(input.note, 300, 'Note');

/**
 * Approve a payout recorded by hand, and book it: Dr the account, Dr 6320 the fees, Cr 1025. Never the
 * person who recorded it, with the one way out the rest of Axyon has (approveBillMatch): the registered
 * owner may approve their own only while no other active person could, with a note, and it is marked so.
 */
export async function approvePayout(sql: Sql, deps: Deps, actor: Actor, id: string, input: Record<string, unknown>) {
  assertCan(actor, 'banking', 'approve');
  assertCan(actor, 'payments', 'view');
  const note = noteOf(input);
  const p = await waitingPayout(sql, actor, id);
  const soleSigner = p.created_by === actor.userId;
  if (soleSigner) {
    if (!(await approvesAlone(sql, actor))) throw forbidden('You recorded this payout, so someone else must approve it.');
    if (!note || note.length < 3) throw badRequest('NOTE_REQUIRED', 'You recorded this payout and nobody else can approve it, so you are approving it alone. Say how you know the money arrived.');
  }
  const account = await moneyAccountFor(sql, p.kind, p.account);
  const { rows } = await sql.query<ChargeRow & { attempt: string | null; paystack_id: string | null; ours: boolean }>(
    `select a.id, a.arrived_on::text as date, a.amount_minor::text as amount, p.fee::text as fee, p.id as attempt, p.paystack_id, c.settlement_id as settlement, ${BOOKED} and m.kind = 'paystack' as ours
       from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id ${ATTEMPT}
       left join settlement_charges c on c.arrival_id = a.id and c.company_id = a.company_id
      where a.id = any ($1::uuid[]) order by a.arrived_on, a.id for update of a`, [p.payments]);
  if (rows.length !== p.payments.length || rows.some((r) => !r.ours || r.settlement || r.fee === null)) {
    throw conflict('PAYMENTS_CHANGED', 'One of its payments has been reversed or paid out since this was recorded. Turn it down, and record it again. Nothing was approved.');
  }
  await openDay(sql, p.date, rows[rows.length - 1]!.date, 'Nothing was approved.');
  await writeParts(sql, actor.companyId, p.id, rows.map((r) => ({
    arrivalId: r.id, attemptId: r.attempt, providerId: r.paystack_id && PROVIDER_ID.test(r.paystack_id) ? r.paystack_id : null, amount: Number(r.amount), fee: Number(r.fee),
  })));
  const [gross, fee, net] = [Number(p.gross), Number(p.fees), Number(p.net)];
  // Prepared by whoever recorded it, approved by this person; an owner who signs alone is marked on the payout.
  const entryId = await postEntry(sql, deps, await ledgerFor(sql, actor.companyId), actor, {
    ...paystackSettlementEntry({ id: p.id, reference: `${p.reference}, recorded by hand`, date: p.date, gross, fee, net, payoutAccount: account.ledgerAccount, preparedBy: p.created_by }),
    ...(soleSigner ? {} : { approvedBy: actor.userId }),
  });
  await sql.query(
    `update provider_settlements set state = 'booked', journal_entry_id = $2::uuid, decided_by = $3::uuid, decided_at = now(), decision_note = $4, sole_signer = $5 where id = $1::uuid`,
    [p.id, entryId, actor.userId, note, soleSigner]);
  await audit(sql, actor, 'payout.approved', 'provider_settlement', p.id, { reference: p.reference, gross, fees: fee, net, recordedBy: p.created_by, note, ...(soleSigner ? { soleSigner: true } : {}) });
  return { id: p.id, state: 'booked' as const, soleSigner };
}

/** Turn down a payout recorded by hand, or take back one's own. Nothing was in the books, so nothing leaves them. */
export async function declinePayout(sql: Sql, actor: Actor, id: string, input: Record<string, unknown>) {
  if (!actor.can('banking', 'approve')) assertCan(actor, 'payouts', 'create');
  const note = noteOf(input);
  const p = await waitingPayout(sql, actor, id);
  const own = p.created_by === actor.userId;
  if (!own && !actor.can('banking', 'approve')) throw forbidden('Only the person who recorded this payout, or someone who may approve it, can take it back.');
  if (!own && (!note || note.length < 3)) throw badRequest('NOTE_REQUIRED', 'Say why, so the person who recorded it knows what to change.');
  await sql.query(`update provider_settlements set state = 'declined', decided_by = $2::uuid, decided_at = now(), decision_note = $3 where id = $1::uuid`, [p.id, actor.userId, note]);
  await audit(sql, actor, own ? 'payout.taken_back' : 'payout.declined', 'provider_settlement', p.id, { reference: p.reference, net: Number(p.net), note });
  return { id: p.id, state: 'declined' as const };
}

/**
 * A person's word on a payout that waits for one, with a note. `same`: Paystack's payout is the one
 * recorded by hand, though its number, day or account differs. `closed`: it needs nothing more from
 * Axyon, which will never book it. `looked_into`: the owner has looked for one Paystack never showed.
 * Posts nothing. Never the person who recorded the payout in question, as with approving.
 */
export async function decidePayout(sql: Sql, actor: Actor, id: string, input: Record<string, unknown>) {
  assertCan(actor, 'banking', 'approve');
  assertCan(actor, 'payments', 'view');
  const kind = input.decision;
  if (kind !== 'same' && kind !== 'closed' && kind !== 'looked_into') throw badRequest('INVALID_DECISION', 'Choose what to do with this payout.');
  const note = noteOf(input);
  if (!note || note.length < 3) throw badRequest('NOTE_REQUIRED', 'Say what you found, so it is clear later why this was closed.');
  if (!isUuid(id)) throw notFound('Payout');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ look: boolean; unseen: boolean; decided: boolean; state: string; differs: Difference[] | null; hand: string | null; recorded_by: string | null; ref: string }>(
    `select ${NEEDS_A_LOOK} as look, ${UNSEEN} as unseen, exists (select 1 from payout_decisions d where d.settlement_id = s.id and d.company_id = s.company_id) as decided, s.state, s.differs,
            s.compared_with as hand, h.created_by as recorded_by, coalesce(s.provider_id, s.reference) as ref
       from provider_settlements s left join provider_settlements h on h.id = s.compared_with and h.company_id = s.company_id where s.id = $1::uuid`, [id]);
  const p = rows[0];
  if (!p) throw notFound('Payout');
  let soleSigner = false;
  if (kind === 'looked_into') {
    if (!actor.isOwner) throw forbidden('Only the company’s owner can say this was looked into.');
    if (!p.unseen || p.decided) throw conflict('NOT_WAITING', 'This payout isn’t waiting to be seen at Paystack.');
  } else {
    if (!p.look) throw conflict('NOT_WAITING', 'This payout isn’t waiting for anyone. Open the list again.');
    if (kind === 'same' && !(p.state === 'held' && p.differs?.every((d) => FORGIVABLE.includes(d)))) {
      throw unprocessable('NOT_THE_SAME', 'The payments or the figures differ, so these can’t be the same payout. Compare both with Paystack.');
    }
    if (p.recorded_by === actor.userId) {
      if (!(await approvesAlone(sql, actor))) throw forbidden('You recorded the payout this one is compared with, so someone else must decide.');
      soleSigner = true;
    }
  }
  await sql.query(
    `insert into payout_decisions (company_id, settlement_id, kind, hand_id, note, decided_by, sole_signer) values ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6::uuid, $7)`,
    [actor.companyId, id, kind, kind === 'same' ? p.hand : null, note, actor.userId, soleSigner]);
  await audit(sql, actor, `payout.${kind}`, 'provider_settlement', id, { reference: p.ref, note, ...(p.differs ? { differs: p.differs } : {}), ...(p.hand ? { recordedByHand: p.hand } : {}), ...(soleSigner ? { soleSigner: true } : {}) });
  return { id, decision: kind };
}
