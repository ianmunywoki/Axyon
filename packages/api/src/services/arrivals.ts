import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { MoneyKind } from './money-accounts.js';

// Arrivals (Gate 2 design, section 2; migration 0027): one record for each real movement of money
// into one of the company's accounts. What it paid hangs under it: a receipt per invoice, the
// client's credit. Every identifier known for it (an M-Pesa code, our AXP reference, a bank
// reference) is kept in arrival_refs, unique per company within a scope, which is what stops one
// payment being counted twice whatever way it was reported.
//
// These are the writes recordReceipt (invoicing.ts), settle (payments.ts) and reversePayment
// (money-in.ts) share. Each caller holds the company lock and has checked the permission; the
// database checks both again (guard_arrival and its siblings) and, at commit, that a confirmed
// arrival's parts add up to it.

export type ArrivalOrigin = 'hand' | 'paste' | 'paystack' | 'mpesa' | 'statement' | 'wise';
export type RefKind = 'typed' | 'axyon' | 'provider_id' | 'mpesa_code' | 'checkout_id' | 'statement';

/** A reference as arrivals keep it: capitals and digits only, so spaces, dashes and case never hide a duplicate. */
export function cleanRef(value: unknown): string {
  return typeof value === 'string' ? value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 100) : '';
}

/**
 * Where a reference is unique (design 2.2). An M-Pesa code is unique across Safaricom, so it has one
 * scope whatever reported it; Paystack's and Wise's are unique within the company's own account
 * there; a bank reference is unique only within the one bank account.
 */
export function refScope(account: { id: string; kind: MoneyKind }): string {
  return account.kind === 'bank' ? `bank:${account.id}` : account.kind;
}

export interface HeldRef { arrivalId: string; origin: ArrivalOrigin; state: string; amount: number; arrivedOn: string; moneyAccountId: string }

/**
 * The live arrival holding this reference in this scope, if any. One set aside as another payment's
 * double keeps its references and stands for that payment, which is what is answered (0053).
 */
export async function arrivalByRef(sql: Sql, scope: string, reference: string): Promise<HeldRef | null> {
  if (!reference) return null;
  const { rows } = await sql.query<{ arrival_id: string; origin: ArrivalOrigin; state: string; amount: string; arrived_on: string; money_account_id: string }>(
    `select a.id as arrival_id, a.origin, a.state, a.amount_minor::text as amount, a.arrived_on::text as arrived_on, a.money_account_id
       from arrival_refs f join arrivals h on h.id = f.arrival_id join arrivals a on a.id = coalesce(h.duplicate_of, h.id)
      where f.scope = $1 and f.reference = $2 and f.released_at is null`,
    [scope, reference],
  );
  const r = rows[0];
  return r ? { arrivalId: r.arrival_id, origin: r.origin, state: r.state, amount: Number(r.amount), arrivedOn: r.arrived_on, moneyAccountId: r.money_account_id } : null;
}

/**
 * The payment holding this reference under another way of paying (0053, code_held_elsewhere): an M-Pesa
 * code typed as a bank reference is still that M-Pesa payment. `except`: the payment being decided.
 */
export async function arrivalElsewhere(sql: Sql, companyId: string, scope: string, reference: string, except: string | null = null): Promise<HeldRef | null> {
  if (!reference) return null;
  const { rows } = await sql.query<{ arrival_id: string; origin: ArrivalOrigin; state: string; amount: string; arrived_on: string; money_account_id: string }>(
    `select a.id as arrival_id, a.origin, a.state, a.amount_minor::text as amount, a.arrived_on::text as arrived_on, a.money_account_id
       from arrivals a where a.id = code_held_elsewhere($1::uuid, $2, $3, $4::uuid)`, [companyId, scope, reference, except]);
  const r = rows[0];
  return r ? { arrivalId: r.arrival_id, origin: r.origin, state: r.state, amount: Number(r.amount), arrivedOn: r.arrived_on, moneyAccountId: r.money_account_id } : null;
}

export interface NewArrival {
  companyId: string;
  moneyAccountId: string;
  amount: number;
  arrivedOn: string;
  origin: ArrivalOrigin;
  clientId: string | null;
  /** The person recording it by hand; null when a provider confirmed it to Axyon. */
  person: string | null;
  requestKey?: string | null;
  refs: { scope: string; reference: string; kind: RefKind }[];
  evidence: { kind: 'typed' | 'provider'; attemptId?: string };
  /** Whoever types it was shown a payment from a statement for the same money, and says that this is another. */
  anotherPayment?: boolean;
}

/**
 * A confirmed arrival with its references and its evidence. The caller writes its allocations in
 * the same transaction; the database refuses the commit if they don't add up to the amount. A
 * reference another live arrival already holds fails with a unique violation (23505): the caller
 * turns that into "already recorded".
 */
export async function createArrival(sql: Sql, deps: Deps, a: NewArrival): Promise<string> {
  const id = deps.newId();
  const now = deps.now().toISOString();
  await sql.query(
    `insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, client_id, prepared_by, confirmed_by, confirmed_at, request_key, created_at, updated_at, another_payment)
     values ($1::uuid, $2::uuid, $3::uuid, $4::bigint, $5::date, 'confirmed', $6, $7::uuid, $8::uuid, $8::uuid, $9::timestamptz, $10::uuid, $9::timestamptz, $9::timestamptz, $11::boolean)`,
    [id, a.companyId, a.moneyAccountId, a.amount, a.arrivedOn, a.origin, a.clientId, a.person, now, a.requestKey ?? null, a.anotherPayment === true],
  );
  const seen = new Set<string>();
  for (const r of a.refs) {
    if (!r.reference || seen.has(`${r.scope}:${r.reference}`)) continue;
    seen.add(`${r.scope}:${r.reference}`);
    await sql.query(
      `insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by, added_at) values ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7::timestamptz)`,
      [a.companyId, id, r.scope, r.reference, r.kind, a.person, now],
    );
  }
  await addEvidence(sql, a.companyId, id, a.evidence.kind, a.person, now, a.evidence.attemptId);
  return id;
}

export async function addEvidence(sql: Sql, companyId: string, arrivalId: string, kind: 'typed' | 'provider', person: string | null, at: string, attemptId?: string): Promise<void> {
  await sql.query(
    `insert into arrival_evidence (company_id, arrival_id, kind, rank, attempt_id, added_by, added_at) values ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6::uuid, $7::timestamptz)`,
    [companyId, arrivalId, kind, kind === 'provider' ? 1 : 4, attemptId ?? null, person, at],
  );
}

/** One part of what an arrival was for: an invoice (through its receipt) or the client's credit, with the entry that posted it. */
export async function allocate(
  sql: Sql,
  companyId: string,
  arrivalId: string,
  part: { kind: 'invoice'; receiptId: string; amount: number; entryId: string } | { kind: 'client_credit'; creditId: string; amount: number; entryId: string }
    // Its entry names the share, so its id is chosen before either is written.
    | { kind: 'other' | 'transfer' | 'unidentified' | 'charge'; id: string; account: string; amount: number; entryId: string },
): Promise<void> {
  await sql.query(
    `insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, receipt_id, credit_id, account_code, journal_entry_id, id)
     values ($1::uuid, $2::uuid, $3, $4::bigint, $5::uuid, $6::uuid, $7, $8::uuid, coalesce($9::uuid, gen_random_uuid()))`,
    [companyId, arrivalId, part.kind, part.amount, part.kind === 'invoice' ? part.receiptId : null, part.kind === 'client_credit' ? part.creditId : null,
      part.kind === 'invoice' ? '1100' : part.kind === 'client_credit' ? '2025' : part.account, part.entryId, 'id' in part ? part.id : null],
  );
}

/**
 * A hand-typed payment taken back (Gate 1's reversal): its allocation is marked reversed by the
 * reversing entry. If the arrival paid other invoices too, it shrinks by this part; if nothing is
 * left, it is reversed and its references are released, so the corrected payment can be recorded
 * with them. Only for hand-typed arrivals: the database refuses it for anything else.
 */
export async function reverseReceiptAllocation(sql: Sql, deps: Deps, person: string, receiptId: string, amount: number, reversalEntryId: string): Promise<{ arrivalId: string | null; reversed: boolean }> {
  const now = deps.now().toISOString();
  const { rows } = await sql.query<{ arrival_id: string }>(
    `update arrival_allocations set reversed_at = $2::timestamptz, reversed_by_entry = $3::uuid where receipt_id = $1::uuid and reversed_at is null returning arrival_id`,
    [receiptId, now, reversalEntryId],
  );
  const arrivalId = rows[0]?.arrival_id ?? null;
  if (!arrivalId) return { arrivalId: null, reversed: false };
  const { rows: left } = await sql.query<{ n: number }>(`select count(*)::int as n from arrival_allocations where arrival_id = $1::uuid and reversed_at is null`, [arrivalId]);
  if (left[0]!.n > 0) {
    await sql.query(`update arrivals set amount_minor = amount_minor - $2::bigint, updated_at = $3::timestamptz where id = $1::uuid`, [arrivalId, amount, now]);
    return { arrivalId, reversed: false };
  }
  await sql.query(`update arrivals set state = 'reversed', reversed_by = $2::uuid, reversed_at = $3::timestamptz, updated_at = $3::timestamptz where id = $1::uuid`, [arrivalId, person, now]);
  await releaseRefs(sql, arrivalId, person, now);
  return { arrivalId, reversed: true };
}

/** A payment typed by hand that is taken back lets go of its references, in the same transaction. */
export async function releaseRefs(sql: Sql, arrivalId: string, person: string, now: string): Promise<void> {
  const { rows: freed } = await sql.query<{ scope: string; reference: string }>(
    `update arrival_refs set released_at = $2::timestamptz, released_by = $3::uuid where arrival_id = $1::uuid and released_at is null returning scope, reference`, [arrivalId, now, person]);
  // An online payment that came with the same reference has been waiting for this one to go: the
  // reference is handed to it here and now, so it can't be typed in again in between (0053 checks it).
  const { rows: waiting } = await sql.query<{ id: string }>(`select id from arrivals where clash_arrival_id = $1::uuid and state = 'to_confirm' order by created_at, id limit 1`, [arrivalId]);
  if (waiting[0]) {
    // Not Axyon's own reference for a statement line: that one is that line's alone.
    for (const f of freed.filter((x) => !/^STM[0-9A-F]{32}$/.test(x.reference))) {
      await sql.query(
        `insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by, added_at) values (app_company_id(), $1::uuid, $2, $3, 'typed', $4::uuid, $5::timestamptz)
         on conflict (company_id, scope, reference) where released_at is null do nothing`, [waiting[0].id, f.scope, f.reference, person, now]);
    }
  }
}

/**
 * A line on an arrival's own timeline (document_events with doc_type 'arrival'): ids, amounts and
 * codes only, never a payer's name. `person` is null for system work.
 */
export async function addArrivalEvent(sql: Sql, arrivalId: string, kind: 'arrived' | 'confirmed' | 'reversed' | 'evidence_added' | 'set_aside' | 'undone' | 'parked' | 'approved' | 'declined', person: string | null, detail: Record<string, unknown>): Promise<void> {
  await sql.query(
    `insert into document_events (company_id, doc_type, doc_id, kind, detail, actor_id) values (app_company_id(), 'arrival', $1::uuid, $2, $3::jsonb, $4::uuid)`,
    [arrivalId, kind, JSON.stringify(detail), person],
  );
}

/** The details of each line that are sent; nothing outside this list is, as on a document's own timeline (documents.ts). */
const ARRIVAL_DETAIL: Record<string, readonly string[]> = {
  arrived: ['amount', 'channel', 'case'],
  confirmed: ['amount', 'channel', 'invoice', 'invoices', 'receipt', 'credit', 'via', 'outcome'],
  reversed: ['amount', 'receipt', 'whole', 'goes'],
  evidence_added: ['kind', 'channel'],
  set_aside: ['reason', 'sameAs'],
  // Part 2 (0060).
  undone: ['amount', 'goes', 'reopened'],
  parked: ['amount'],
  approved: ['outcome', 'amount'],
  declined: ['outcome'],
};

/** What happened to an arrival, oldest first. For people who may see Money in: the caller asks. */
export async function arrivalTimeline(sql: Sql, arrivalId: string) {
  const { rows } = await sql.query<{ kind: string; channel: string | null; detail: Record<string, unknown>; at: string; who: string | null }>(
    `select e.kind, e.channel, e.detail, e.at::text as at, u.display_name as who
       from document_events e left join users u on u.id = e.actor_id
      where e.doc_type = 'arrival' and e.doc_id = $1::uuid and e.kind = any($2::text[]) order by e.at, e.id`,
    [arrivalId, Object.keys(ARRIVAL_DETAIL)],
  );
  return rows.map((r) => ({
    kind: r.kind, channel: r.channel, at: r.at, by: r.who,
    detail: Object.fromEntries(ARRIVAL_DETAIL[r.kind]!.filter((k) => r.detail[k] !== undefined).map((k) => [k, r.detail[k]])),
  }));
}
