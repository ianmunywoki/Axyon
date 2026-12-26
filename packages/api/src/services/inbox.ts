import { createHash } from 'node:crypto';
import { ACCOUNTS, MAX_PLAN_INVOICES, planArrival, receiptEntry, suggestForAll, type Channel, type EntryInput, type Invoice, type MatchInvoice, type MatchLine, type PlanShare, type ReceiptMatch } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { runJobBody, type DueItem, type JobResult, type JobSpec, type RunBudget } from '../worker.js';
import { invoiceRows, postOpen, workOpen, writeAsk, type OpenOutcome, type OpenWork } from './inbox-other.js';
import { park } from './inbox-undo.js';
import { reverseEntry } from './reverse-entry.js';
import { addArrivalEvent, addEvidence, allocate, arrivalByRef, arrivalElsewhere, arrivalTimeline, cleanRef, type ArrivalOrigin } from './arrivals.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { activeLetterheadId, addEvent, issuerSnapshot, nextNumber, ruleDate } from './documents.js';
import { lockedThrough } from './invoicing.js';
import type { MoneyKind } from './money-accounts.js';
import { assertCan, type Actor } from './permissions.js';
import { isUuid, kenyaDate, optionalText } from './validate.js';

// The payments inbox, part 1 (Gate 2 design, sections 3 and 4; migration 0053). An online payment
// Axyon could not post by itself is an arrival waiting in To confirm. A person says what it was for:
// one invoice or several of one client, the client's credit, or a payment that is in the books
// already. Amounts, accounts and dates come from the arrival and the invoices, never from the
// request, and what is confirmed is what was shown: the plan carries a stamp, and a plan that would
// come out differently now is refused and shown again. The database holds every rule here too.

export const kes = (minor: number) => `KES ${Math.floor(minor / 100).toLocaleString('en-KE')}${minor % 100 ? `.${String(minor % 100).padStart(2, '0')}` : ''}`;
export const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The most waiting payments one request lists, oldest first. */
export const INBOX_LIMIT = 200;
/** Days between two reports of one payment when they share no reference. */
const SAME_PAYMENT_DAYS = 7;
export const SET_ASIDE_REASONS = ['test_payment', 'provider_says_not_paid'] as const;
/** Fewest letters where a decision has to say why. */
const WORDS = 10;
export type SetAsideReason = (typeof SET_ASIDE_REASONS)[number] | 'before_opening_date';

// ------------------------------------------------------------- making a waiting arrival

/**
 * The arrival behind an online payment held for a person: made once, whoever asks and however often.
 * Null when its amount in shillings isn't known; the payment is then listed as it is. Call with no
 * person set and before any row is locked: it takes the company's lock (0053, arrive_held_payment).
 */
export async function arriveHeldPayment(sql: Sql, deps: Deps, attemptId: string): Promise<string | null> {
  const { rows } = await sql.query<{ id: string | null }>(`select arrive_held_payment($1::uuid, $2::date) as id`, [attemptId, kenyaDate(deps.now())]);
  return rows[0]?.id ?? null;
}

/** Codes one held payment takes from late callbacks, and times Safaricom is asked again about it in an hour: a callback is only a hint. */
const LATE_CODES = 5;
const LATE_ASKS = 5;
const systemAudit = (sql: Sql, companyId: string, action: string, type: string, id: string, detail: Record<string, unknown>) =>
  sql.query(`insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, null, $2, $3, $4, $5::jsonb)`, [companyId, action, type, id, JSON.stringify(detail)]);

/**
 * Safaricom's word on a payment that was already being decided, or had been: its code came late. The
 * code goes on the arrival, so it can't be typed in as another payment. Then Safaricom is asked
 * again, and a "paid" is written down as the provider's own evidence. Nothing is posted: a person
 * decides, and money set aside as never paid comes back on the list.
 */
export async function lateWord(deps: Deps, companyId: string, attemptId: string, code: string, ask: () => Promise<string | null>): Promise<void> {
  const inCompany = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_app', { companyId }, fn);
  const arrivalId = await inCompany(async (sql) => {
    await lockCompany(sql, companyId);
    await arriveHeldPayment(sql, deps, attemptId);
    const { rows } = await sql.query<{ id: string }>(`select id from arrivals where attempt_id = $1::uuid`, [attemptId]);
    const id = rows[0]?.id;
    if (!id) return null;
    const cleaned = cleanRef(code);
    // A code somebody has typed already, whatever way: this payment then waits naming the one that holds it.
    const other = (await arrivalByRef(sql, 'mpesa', cleaned)) ?? (await arrivalElsewhere(sql, companyId, 'mpesa', cleaned, id));
    if (other) {
      const { rows: own } = await sql.query(`select 1 from arrivals where id = $1::uuid and (id = $2::uuid or duplicate_of = $2::uuid)`, [id, other.arrivalId]);
      if (!own[0]) {
        const { rows: named } = await sql.query(`update arrivals set clash_arrival_id = $2::uuid, updated_at = $3::timestamptz where id = $1::uuid and state = 'to_confirm' and clash_arrival_id is null returning id`, [id, other.arrivalId, deps.now().toISOString()]);
        // Decided already: nothing is undone by itself, so it is written down for the owner.
        if (!named[0]) await systemAudit(sql, companyId, 'payment.possible_duplicate', 'arrival', id, { otherArrival: other.arrivalId, attempt: attemptId });
      }
    } else if (cleaned) {
      const { rows: codes } = await sql.query<{ n: number }>(`select count(*)::int as n from arrival_refs where arrival_id = $1::uuid and kind = 'mpesa_code'`, [id]);
      if (codes[0]!.n < LATE_CODES) {
        await sql.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1::uuid, $2::uuid, 'mpesa', $3, 'mpesa_code')`, [companyId, id, cleaned]);
        await addArrivalEvent(sql, id, 'evidence_added', null, { kind: 'mpesa_code' });
      }
    }
    const { rows: asked } = await sql.query<{ n: number }>(
      `select count(*)::int as n from audit_log where target_type = 'payment_attempt' and target_id = $1 and action = 'payment.asked_again' and at > now() - interval '1 hour'`, [attemptId]);
    if (asked[0]!.n >= LATE_ASKS) return null;
    await systemAudit(sql, companyId, 'payment.asked_again', 'payment_attempt', attemptId, {});
    return id;
  });
  if (!arrivalId || (await ask().catch(() => null)) !== '0') return;
  await inCompany(async (sql) => {
    await lockCompany(sql, companyId);
    const { rows } = await sql.query(`select 1 from arrival_evidence where arrival_id = $1::uuid and rank = 1`, [arrivalId]);
    if (rows[0]) return;
    await addEvidence(sql, companyId, arrivalId, 'provider', null, deps.now().toISOString(), attemptId);
    await addArrivalEvent(sql, arrivalId, 'evidence_added', null, { kind: 'provider_confirmed' });
    await systemAudit(sql, companyId, 'arrival.provider_confirmed', 'arrival', arrivalId, {});
  });
}

/** Most held payments one run gives an arrival, in all and for any one company. */
const HELD_LIMIT = 100;
const HELD_PER_COMPANY = 20;

/**
 * Held payments that have no arrival though their amount is known (making it failed, or an older API
 * held them), every 5 minutes. No provider is asked, so it runs whether or not online payments are on.
 */
export const heldPaymentsJob: JobSpec = {
  name: 'payments.held',
  everySeconds: 300,
  due: async (sql): Promise<DueItem[]> => {
    const { rows } = await sql.query<{ company_id: string; attempt_id: string }>(`select company_id, attempt_id from due_held_payments($1::int, $2::int)`, [HELD_LIMIT, HELD_PER_COMPANY]);
    return rows.map((r) => ({ companyId: r.company_id, item: r.attempt_id }));
  },
  handle: async (deps, _companyId, items, inCompany, budget?: RunBudget) => {
    let changed = 0;
    let errors = 0;
    for (const id of items) {
      if (budget?.expired()) break;
      try {
        if (await inCompany((sql) => arriveHeldPayment(sql, deps, id))) changed += 1;
      } catch {
        errors += 1;
      }
    }
    return { changed, errors };
  },
};
/** One pass, without the worker's claim (tests). */
export const holdLeftOver = (deps: Deps): Promise<JobResult> => runJobBody(deps, heldPaymentsJob);

// ------------------------------------------------------------- reading arrivals

export interface ArrivalRow {
  id: string; amount: string; arrived_on: string; state: string; origin: ArrivalOrigin; review_case: string | null; client_id: string | null; created_at: string;
  account_id: string; account_kind: MoneyKind; account_name: string; ledger_account: string;
  attempt_id: string | null; reference: string | null; asked: string | null;
  invoice_id: string | null; invoice_number: string | null; payer_id: string | null; payer: string | null;
  clash_id: string | null; clash_state: string | null; clash_amount: string | null; clash_on: string | null; clash_account: string | null; clash_typed: boolean; clash_receipt: string | null; clash_receipt_number: string | null;
  confirmed_by: string | null; decided_by: string | null; decided_at: string | null; set_aside_reason: string | null; duplicate_of: string | null;
  confirm_key: string | null; confirm_digest: Buffer | null; provider_confirmed: boolean;
  /** It came through no client's payment link, so it can be the company's own money, a transfer, or short by a bank charge. */
  open_money: boolean;
  /** Parked: the entry that holds it in 2030, its share and its day. And whether an ask is waiting. */
  park_entry: string | null; park_share: string | null; park_day: string | null; asked_by: string | null;
}

// The payment that holds this one's reference now: the clash, or whoever has the reference since.
const ARRIVAL = `
  select a.id, a.amount_minor::text as amount, a.arrived_on::text as arrived_on, a.state, a.origin, a.review_case, a.client_id, to_json(a.created_at)#>>'{}' as created_at,
         m.id as account_id, m.kind as account_kind, m.name as account_name, m.ledger_account,
         p.id as attempt_id, coalesce(p.provider_reference, p.reference, (select f.reference from arrival_refs f where f.arrival_id = a.id and f.released_at is null and f.reference !~ '^STM[0-9A-F]{32}$' order by f.added_at, f.id limit 1)) as reference, p.amount_minor::text as asked,
         i.id as invoice_id, i.number as invoice_number, i.client_id as payer_id, i.client as payer,
         c.id as clash_id, c.state as clash_state, c.amount_minor::text as clash_amount, c.arrived_on::text as clash_on, c.money_account_id as clash_account,
         coalesce(c.origin in ('hand', 'paste') and not arrival_is_evidenced(c.id, c.company_id), false) as clash_typed,
         (select r.id from receipts r where r.arrival_id = c.id and r.reversed_at is null order by r.created_at, r.id limit 1) as clash_receipt,
         (select r.number from receipts r where r.arrival_id = c.id and r.reversed_at is null order by r.created_at, r.id limit 1) as clash_receipt_number,
         a.confirmed_by, coalesce(uc.display_name, us.display_name) as decided_by, to_json(coalesce(a.confirmed_at, a.set_aside_at))#>>'{}' as decided_at, a.set_aside_reason, a.duplicate_of,
         a.confirm_key, a.confirm_digest, exists (select 1 from arrival_evidence e where e.arrival_id = a.id and e.rank = 1) as provider_confirmed,
         arrival_is_open_money(a) as open_money, k.journal_entry_id as park_entry, k.id as park_share, k.day as park_day, (open_ask(a.id, a.company_id)).decided_by as asked_by
    from arrivals a
    left join lateral (select l.id, l.journal_entry_id, e.entry_date::text as day from arrival_allocations l join journal_entries e on e.id = l.journal_entry_id
                        where l.arrival_id = a.id and l.kind = 'unidentified' and l.reversed_at is null) k on true
    join money_accounts m on m.id = a.money_account_id
    -- The online payment behind it, its own or that of a payment set aside as its double: whose link was opened.
    left join payment_attempts p on p.id = coalesce(a.attempt_id, (select d.attempt_id from arrivals d where d.duplicate_of = a.id and d.attempt_id is not null order by d.created_at, d.id limit 1))
    left join invoices i on i.id = p.invoice_id
    left join arrivals c on c.id = (
      select x.id from arrivals x where x.state <> 'reversed' and x.id <> a.id and x.duplicate_of is distinct from a.id and a.clash_arrival_id is not null
         and (x.id = a.clash_arrival_id or (x.duplicate_of is null and arrival_shares_ref(a.clash_arrival_id, x.id, a.company_id)))
       order by x.id = a.clash_arrival_id desc, x.id limit 1)
    left join users uc on uc.id = a.confirmed_by
    left join users us on us.id = a.set_aside_by`;

/**
 * What a person can do with a waiting payment, in the order to offer it:
 *   record        to invoices or the client's credit
 *   same_payment  it is the payment that holds its reference
 *   reverse_first that payment was typed with another amount or on another account: take it back first
 *   owner         held for the owner until a later part gives it a way out
 */
export type InboxAction = 'record' | 'same_payment' | 'reverse_first' | 'owner' | SetAsideReason;

function actionsFor(a: ArrivalRow): InboxAction[] {
  if (a.review_case === 'test_payment') return ['test_payment'];
  const out: InboxAction[] = [];
  if (a.clash_id) {
    const same = a.clash_state === 'confirmed' && a.clash_amount === a.amount && a.clash_account === a.account_id;
    if (same) out.push('same_payment');
    else out.push(a.clash_state === 'confirmed' && a.clash_typed ? 'reverse_first' : 'owner');
  } else out.push('record');
  if ((a.review_case === 'provider_disagrees' || a.review_case === 'not_confirmed') && !a.provider_confirmed) out.push('provider_says_not_paid');
  return out;
}

const shape = (a: ArrivalRow) => ({
  id: a.id,
  amount: Number(a.amount),
  arrivedOn: a.arrived_on,
  state: a.state,
  origin: a.origin,
  case: a.review_case,
  account: { id: a.account_id, kind: a.account_kind, name: a.account_name },
  reference: a.reference,
  attemptId: a.attempt_id,
  /** The invoice whose payment link was used, what was asked, and so whose money it is. */
  asked: a.invoice_id ? { invoice: { id: a.invoice_id, number: a.invoice_number! }, amount: Number(a.asked), client: a.payer!, clientId: a.payer_id } : null,
  holder: a.clash_id
    ? { arrivalId: a.clash_id, state: a.clash_state!, amount: Number(a.clash_amount), date: a.clash_on!, receipt: a.clash_receipt ? { id: a.clash_receipt, number: a.clash_receipt_number } : null }
    : null,
  providerConfirmed: a.provider_confirmed,
});

/** Online payments held with no arrival: their amount in shillings isn't known, or making the arrival failed. */
async function heldWithout(sql: Sql) {
  const { rows } = await sql.query<{ id: string; status: string; held_case: string | null; held_amount: string | null; held_rank: number; provider: string; reference: string; code: string | null; asked: string; detail: Record<string, unknown>; at: string; invoice_id: string; number: string; client: string; client_id: string | null }>(
    `select p.id, p.status, f.held_case, f.held_amount::text as held_amount, f.held_rank, p.provider, p.reference, p.provider_reference as code, p.amount_minor::text as asked, p.detail, to_json(p.updated_at)#>>'{}' as at, i.id as invoice_id, i.number, i.client, i.client_id
       from payment_attempts p join invoices i on i.id = p.invoice_id cross join lateral held_payment_facts(p) f
      where p.status in ('needs_review', 'resolved') and held_without_arrival(p) order by p.updated_at, p.id`);
  return rows;
}

/** Why a held payment with no arrival could be closed with nothing to record: what guard_payment_attempt (0053) allows. */
function heldReasons(h: { status: string; held_case: string | null; held_amount: string | null; held_rank: number }): SetAsideReason[] {
  if (h.status !== 'needs_review' || h.held_amount !== null) return [];
  if (h.held_case === 'test_payment') return ['test_payment'];
  return h.held_case === null || h.held_rank > 1 ? ['provider_says_not_paid'] : [];
}

const currencyOf = (detail: Record<string, unknown>): string | null => {
  const c = (detail.paystack as { currency?: unknown } | undefined)?.currency;
  return typeof c === 'string' && /^[A-Z]{3}$/.test(c) && c !== 'KES' ? c : null;
};

/** Open invoices of the clients these payments are for, oldest first. */
async function openInvoices(sql: Sql, clientIds: string[]) {
  if (!clientIds.length) return [];
  const { rows } = await sql.query<{ id: string; number: string; client_id: string; client: string; issue_date: string; due_date: string; net: string; vat: string; gross: string; settled: string }>(
    `select i.id, i.number, i.client_id, i.client, i.issue_date::text as issue_date, i.due_date::text as due_date, i.net_minor::text as net, i.vat_minor::text as vat, i.gross_minor::text as gross,
            (i.credited_minor + coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id and r.reversed_at is null), 0))::text as settled
       from invoices i where i.client_id = any($1::uuid[]) and i.status in ('issued', 'part_paid') and i.currency = 'KES' order by i.issue_date, i.number limit 5000`,
    [clientIds],
  );
  return rows.map((r) => ({ id: r.id, number: r.number, clientId: r.client_id, client: r.client, issueDate: r.issue_date, dueDate: r.due_date, net: Number(r.net), vat: Number(r.vat), gross: Number(r.gross), outstanding: Number(r.gross) - Number(r.settled) }))
    .filter((r) => r.outstanding > 0);
}

/**
 * To confirm: every payment waiting for a person, oldest first, with what can be done about each;
 * held payments with no amount; and money set aside as never paid that the provider has confirmed
 * since. What Axyon thinks a payment is for comes from the matching engine and only ever suggests:
 * nothing here writes anything, whatever its level.
 */
export async function listToConfirm(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'payments', 'view');
  const { rows } = await sql.query<ArrivalRow>(`${ARRIVAL} where a.state = 'to_confirm' order by a.arrived_on, a.created_at, a.id limit ${INBOX_LIMIT}`);
  const { rows: sums } = await sql.query<{ n: number; v: string }>(`select count(*)::int as n, coalesce(sum(amount_minor), 0)::text as v from arrivals where state = 'to_confirm'`);
  const { rows: since } = await sql.query<ArrivalRow>(
    `${ARRIVAL} where a.state = 'set_aside' and a.set_aside_reason = 'provider_says_not_paid' and exists (select 1 from arrival_evidence e where e.arrival_id = a.id and e.rank = 1) order by a.arrived_on, a.id limit ${INBOX_LIMIT}`);
  // A payment typed by hand that this could be, when they share no reference: the same rule the database holds.
  const { rows: twins } = await sql.query<{ id: string; twin: string; date: string; receipt: string | null; number: string | null }>(
    `select a.id, t.id as twin, t.arrived_on::text as date, r.id as receipt, r.number
       from arrivals a join payment_attempts p on p.id = a.attempt_id join invoices i on i.id = p.invoice_id
       join arrivals t on t.state = 'confirmed' and t.origin in ('hand', 'paste') and t.money_account_id = a.money_account_id and t.amount_minor = a.amount_minor
            and t.client_id = i.client_id and abs(t.arrived_on - a.arrived_on) <= ${SAME_PAYMENT_DAYS} and not arrival_is_evidenced(t.id, t.company_id)
       left join lateral (select x.id, x.number from receipts x where x.arrival_id = t.id and x.reversed_at is null order by x.created_at, x.id limit 1) r on true
      where a.state = 'to_confirm' and a.clash_arrival_id is null and a.review_case is distinct from 'test_payment'
      order by a.id, abs(t.arrived_on - a.arrived_on), t.id`);
  const canConfirm = actor.can('payments', 'create');
  const seesInvoices = actor.can('invoices', 'view');
  const open = seesInvoices ? await openInvoices(sql, [...new Set(rows.flatMap((r) => (r.payer_id ? [r.payer_id] : [])))]) : [];
  const suggestions = seesInvoices ? suggest(rows, open) : new Map<string, ReturnType<typeof brief>>();
  const held = await heldWithout(sql);
  const opened = rows.some((r) => r.origin === 'statement') ? await openingDate(sql) : null;
  return {
    canConfirm,
    canSetAside: canConfirm && actor.can('banking', 'edit'),
    count: sums[0]!.n,
    amount: Number(sums[0]!.v),
    truncated: sums[0]!.n > rows.length,
    items: rows.map((r) => {
      const couldBe = twins.filter((t) => t.id === r.id).slice(0, 5).map((t) => ({ arrivalId: t.twin, date: t.date, receipt: t.receipt ? { id: t.receipt, number: t.number } : null }));
      const s = suggestions.get(r.id) ?? null;
      return {
        ...shape(r),
        actions: actionsFor(r),
        /** The bank's or the provider's word alone: it can be the company's own money too. */
        open: r.open_money,
        /** On a statement, from before the opening balances, which hold it: it is only set aside. */
        beforeOpening: r.origin === 'statement' && opened !== null && r.arrived_on < opened,
        /** One reference, two amounts: the owner may say which stands. */
        ownerSays: actor.isOwner && actionsFor(r).includes('owner') && (r.clash_state === 'confirmed' || r.clash_state === 'to_confirm'),
        couldBe,
        ...(seesInvoices ? {
          openInvoices: open.filter((i) => i.clientId === r.payer_id).slice(0, 100).map(({ id, number, issueDate, dueDate, outstanding }) => ({ id, number, issueDate, dueDate, outstanding })),
          // Never chosen for the person when a payment already typed could be this one.
          suggestion: s && { ...s, preselect: s.preselect && couldBe.length === 0 },
        } : {}),
      };
    }),
    held: held.map((h) => ({
      attemptId: h.id, provider: h.provider, reference: h.code ?? h.reference, asked: Number(h.asked), currency: currencyOf(h.detail), at: h.at, reasons: heldReasons(h),
      invoice: { id: h.invoice_id, number: h.number }, client: h.client,
    })),
    confirmedSince: since.map((r) => ({ ...shape(r), decidedBy: r.decided_by, decidedAt: r.decided_at })),
  };
}

const brief = (level: 'strong' | 'likely' | 'possible', invoiceIds: string[], reasons: unknown[], preselect: boolean) => ({ level, invoiceIds, reasons, preselect });

/** The engine's best answer about invoices for each waiting payment, when it has one. A suggestion that fails leaves the list whole. */
function suggest(rows: ArrivalRow[], open: Awaited<ReturnType<typeof openInvoices>>): Map<string, ReturnType<typeof brief>> {
  const out = new Map<string, ReturnType<typeof brief>>();
  try {
    const accounts = new Map(rows.map((r) => [r.account_id, { id: r.account_id, kind: r.account_kind, currency: 'KES' }]));
    const invoices: MatchInvoice[] = open.map((i) => ({ id: i.id, number: i.number, clientId: i.clientId, clientName: i.client, currency: 'KES', issueDate: i.issueDate, dueDate: i.dueDate, net: i.net, vat: i.vat, outstanding: i.outstanding }));
    const waiting = rows.filter((r) => actionsFor(r).includes('record') && r.invoice_number);
    const lines: MatchLine[] = waiting.map((r) => ({
      id: r.id, moneyAccountId: r.account_id, amount: Number(r.amount), currency: 'KES', date: r.arrived_on,
      // The payer opened this invoice's link: its number is a fact about the payment.
      description: r.invoice_number!, payerText: r.payer,
    }));
    const payerOf = new Map(waiting.map((r) => [r.id, r.payer_id]));
    for (const result of suggestForAll(lines, { accounts: [...accounts.values()], invoices, bankChargeCap: { KES: 0 } })) {
      for (const s of result.suggestions) {
        const payments = s.target.kind === 'invoice' ? (s.target.payment ? [s.target.payment] : []) : s.target.kind === 'invoices' ? s.target.payments : [];
        if (!payments.length || payments.some((p) => p.charge > 0 || p.clientId !== payerOf.get(result.lineId))) continue;
        const ids = payments.map((p) => p.invoiceId);
        // The plan decides. If it explains the money another way, nothing is chosen for the person.
        const line = lines.find((l) => l.id === result.lineId)!;
        const plan = planArrival({ amount: line.amount, arrivedOn: line.date, invoices: ids.map((id) => ({ ...open.find((o) => o.id === id)!, ruleDate: ruleDate(open.find((o) => o.id === id)!.issueDate) })) });
        const agrees = plan.ok && plan.shares.every((x) => payments.some((p) => p.invoiceId === x.invoiceId && p.withheldIncomeTax === x.withheldIncomeTax && p.withheldVat === x.withheldVat));
        // Certain never acts here: nothing is linked without a person in this part.
        const level = s.level === 'certain' ? 'strong' : s.level;
        out.set(result.lineId, brief(level, ids, s.reasons, level === 'strong' && agrees));
        break;
      }
    }
  } catch {
    return new Map();
  }
  return out;
}

export async function arrivalRow(sql: Sql, id: string): Promise<ArrivalRow> {
  if (!isUuid(id)) throw notFound('Payment');
  const { rows } = await sql.query<ArrivalRow>(`${ARRIVAL} where a.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Payment');
  return rows[0];
}

/** One arrival in any state, what it was for, and its timeline. */
export async function getArrival(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'payments', 'view');
  const a = await arrivalRow(sql, id);
  const { rows: parts } = await sql.query<{ kind: string; amount: string; receipt_id: string | null; receipt_number: string | null; invoice_id: string | null; number: string | null; client: string | null }>(
    `select l.kind, l.amount_minor::text as amount, l.receipt_id, r.number as receipt_number, i.id as invoice_id, i.number, coalesce(i.client, k.name) as client
       from arrival_allocations l left join receipts r on r.id = l.receipt_id left join invoices i on i.id = r.invoice_id
       left join client_credits c on c.id = l.credit_id left join clients k on k.id = c.client_id
      where l.arrival_id = $1::uuid and l.reversed_at is null order by l.created_at, l.id`, [a.id]);
  return {
    ...shape(a),
    actions: a.state === 'to_confirm' ? actionsFor(a) : [],
    canConfirm: actor.can('payments', 'create'),
    decided: a.decided_at ? { at: a.decided_at, by: a.decided_by, reason: a.set_aside_reason, sameAs: a.duplicate_of } : null,
    parts: parts.map((p) => ({ kind: p.kind, amount: Number(p.amount), client: p.client, receipt: p.receipt_id ? { id: p.receipt_id, number: p.receipt_number } : null, invoice: p.invoice_id ? { id: p.invoice_id, number: p.number! } : null })),
    timeline: await arrivalTimeline(sql, a.id),
  };
}

// ------------------------------------------------------------- the plan

export interface DecisionInput {
  outcome?: unknown;
  /** Up to 50 invoices of one client, in the order to fill them when the money doesn't add up. */
  invoiceIds?: unknown;
  /** `part`: what is short stays owed, and no tax is found in it. */
  treat?: unknown;
  clientId?: unknown;
  /** The payment already in the books. Left out: the one that holds this payment's reference. */
  sameAs?: unknown;
  stamp?: unknown;
  requestKey?: unknown;
  /** Other money in: a reason from the list, and the account where the reason leaves a choice. A transfer: the account it came from. */
  reason?: unknown;
  account?: unknown;
  otherAccountId?: unknown;
  /** Why, in the person's own words: where a decision needs them. */
  words?: unknown;
  /** The provider didn't confirm this money: the person says they found it in the account. */
  checked?: unknown;
}
const OUTCOMES = ['invoices', 'client_credit', 'same_payment', 'park', 'other', 'transfer', 'bank_charge'] as const;
interface Decision { outcome: (typeof OUTCOMES)[number]; invoiceIds: string[]; part: boolean; clientId: string | null; sameAs: string | null; words?: string; open?: { reason: string | null; account: string | null; otherAccountId: string | null } }
const isOpen = (o: Decision['outcome']): o is OpenOutcome => o === 'other' || o === 'transfer' || o === 'bank_charge';

function readDecision(input: DecisionInput): Decision {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('INVALID_DECISION', 'Send the decision as JSON');
  const outcome = input.outcome as Decision['outcome'];
  if (!OUTCOMES.includes(outcome)) throw badRequest('INVALID_OUTCOME', 'Choose what this payment was for.');
  const uuid = (v: unknown, what: string) => {
    if (v === undefined || v === null) return null;
    if (!isUuid(v)) throw badRequest('INVALID_FIELD', `${what} is not one of yours.`);
    return v.toLowerCase();
  };
  let invoiceIds: string[] = [];
  if (outcome === 'invoices' || outcome === 'bank_charge') {
    if (!Array.isArray(input.invoiceIds) || input.invoiceIds.length === 0 || !input.invoiceIds.every(isUuid)) throw badRequest('INVOICES_REQUIRED', 'Choose at least one invoice.');
    invoiceIds = [...new Set(input.invoiceIds.map((x: string) => x.toLowerCase()))];
    if (invoiceIds.length > MAX_PLAN_INVOICES) throw badRequest('TOO_MANY_INVOICES', `One payment can be put against ${MAX_PLAN_INVOICES} invoices at most.`);
  }
  if (input.treat !== undefined && input.treat !== 'as_computed' && input.treat !== 'part') throw badRequest('INVALID_FIELD', 'treat must be as_computed or part');
  const words = input.words === undefined || input.words === null ? '' : optionalText(input.words, 500, 'The reason') ?? '';
  return { outcome, invoiceIds, part: input.treat === 'part', clientId: uuid(input.clientId, 'That client'), sameAs: uuid(input.sameAs, 'That payment'), ...(words ? { words } : {}),
    ...(isOpen(outcome) ? { open: { reason: typeof input.reason === 'string' ? input.reason.slice(0, 40) : null, account: typeof input.account === 'string' ? input.account.slice(0, 10) : null, otherAccountId: uuid(input.otherAccountId, 'That account') } } : {}) };
}

export interface InvoiceRow { id: string; number: string; status: string; currency: string; issue_date: string; client: string; client_id: string | null; code: string; created_by: string; lines: Invoice['lines']; net: string; vat: string; gross: string; credited: string; settled: string }

interface Worked {
  decision: Decision;
  client: { id: string | null; name: string; code: string } | null;
  shares: (PlanShare & { invoice: InvoiceRow; postedOn: string })[];
  /** What goes to the client's credit: the rest, and first the part of invoices the money came before. */
  rest: number;
  credit: number;
  postedOn: string;
  same: { id: string; date: string; receipt: string | null } | null;
  stamp: string;
  lines: string[];
  /** The person has to say why, in a few words. */
  needsWords?: boolean;
  /** Not a client's money: what it is, and whether somebody else has to approve it. */
  open?: OpenWork;
  waits?: boolean;
}

/** Work out, from Axyon's own records alone, what this decision would do now. `lock`: the invoices are held until the transaction ends. */
async function work(sql: Sql, deps: Deps, actor: Actor, a: ArrivalRow, d: Decision, lock: boolean): Promise<Worked> {
  const amount = Number(a.amount);
  if (a.review_case === 'test_payment') throw conflict('TEST_PAYMENT', 'This was a test payment: no money moved. Set it aside instead.');

  if (a.state === 'parked' && (d.outcome === 'same_payment' || d.outcome === 'park')) throw conflict('PARKED', 'This payment is parked in the books already. Say what it was for.');
  if (d.outcome === 'same_payment') {
    const target = d.sameAs ?? a.clash_id;
    if (!target) throw badRequest('PAYMENT_REQUIRED', 'Choose the payment this one is.');
    const { rows } = await sql.query<{ id: string; state: string; amount: string; account: string; date: string; typed: boolean; client_id: string | null; shared: boolean; waits_with: boolean; receipt: string | null }>(
      `select t.id, t.state, t.state = 'to_confirm' and t.clash_arrival_id = s.id as waits_with, t.amount_minor::text as amount, t.money_account_id as account, t.arrived_on::text as date, t.client_id,
              t.origin in ('hand', 'paste') and not arrival_is_evidenced(t.id, t.company_id) as typed,
              (t.id is not distinct from s.clash_arrival_id or arrival_shares_ref(s.clash_arrival_id, t.id, s.company_id)) as shared,
              (select r.number from receipts r where r.arrival_id = t.id and r.reversed_at is null order by r.created_at, r.id limit 1) as receipt
         from arrivals t join arrivals s on s.id = $2::uuid where t.id = $1::uuid and t.id <> s.id`, [target, a.id]);
    const t = rows[0];
    if (!t) throw notFound('That payment');
    if (t.state !== 'confirmed' && !t.waits_with) throw conflict('NOT_THE_SAME', 'That payment isn’t in the books. Nothing was changed.');
    const differs = t.account !== a.account_id || Number(t.amount) !== amount;
    // One reference, reported by a provider twice with two amounts (or on two accounts): the owner says
    // which stands. The other way round, the one in the books was undone and gives way to the waiting one.
    if (t.waits_with || (differs && t.shared && !t.typed)) {
      if (!actor.isOwner) throw new ApiError(403, 'OWNER_DECIDES', 'These two have one reference and different amounts, so only the owner can say they are one payment.');
      return {
        decision: d, client: null, shares: [], rest: 0, credit: 0, postedOn: t.date, same: { id: t.id, date: t.date, receipt: t.receipt }, needsWords: true,
        lines: [`Nothing new is recorded. ${kes(amount)} of ${day(a.arrived_on)} and ${kes(Number(t.amount))} of ${day(t.date)} carry one reference, so they are one payment.`,
          t.waits_with ? `${kes(Number(t.amount))} stands, and can then be recorded.` : `${kes(Number(t.amount))}${t.receipt ? `, receipt ${t.receipt},` : ''} stands as it is in the books.`],
        stamp: stampOf([a.id, amount, a.account_id, a.arrived_on, 'same_payment_other', t.id, t.state, t.amount]),
      };
    }
    if (differs) throw conflict('NOT_THE_SAME', `That payment is ${kes(Number(t.amount))}${t.account === a.account_id ? '' : ' into another account'}, and this one is ${kes(amount)}. They can’t be the same payment.`);
    if (!t.shared) {
      if (a.clash_id) throw conflict('NOT_THE_SAME', 'Another payment holds this one’s reference, so it can only be that one.');
      const apart = Math.abs(Date.parse(t.date) - Date.parse(a.arrived_on)) / 86_400_000;
      if (!t.typed) throw conflict('NOT_THE_SAME', 'That payment has already been confirmed on its own, so this is a second one.');
      if (apart > SAME_PAYMENT_DAYS) throw conflict('NOT_THE_SAME', `They are ${apart} days apart. Without the same reference, Axyon takes payments more than ${SAME_PAYMENT_DAYS} days apart as two.`);
      if (a.attempt_id && (!a.payer_id || t.client_id !== a.payer_id)) throw conflict('NOT_THE_SAME', `That payment is another client’s. This one came from ${a.payer}.`);
    }
    const lines = [`Nothing new is recorded: this is the payment of ${day(t.date)}${t.receipt ? `, receipt ${t.receipt}` : ''}.`, `${kes(amount)} is then confirmed by ${a.account_kind === 'mpesa' ? 'M-Pesa' : 'Paystack'} too, and stays in the books once.`];
    return { decision: d, client: null, shares: [], rest: 0, credit: 0, postedOn: t.date, same: { id: t.id, date: t.date, receipt: t.receipt }, lines, stamp: stampOf([a.id, amount, a.account_id, a.arrived_on, 'same_payment', t.id, t.state]) };
  }

  if (a.clash_id) {
    throw new ApiError(409, 'ALREADY_IN_BOOKS',
      `Nothing was recorded. This payment’s reference is already held by ${a.clash_receipt_number ? `receipt ${a.clash_receipt_number}` : 'another payment'} of ${kes(Number(a.clash_amount))} on ${day(a.clash_on!)}. If that one was typed wrongly, it has to be reversed first.`,
      { arrivalId: a.clash_id });
  }
  await assertNotInBooks(sql, a);
  if (isOpen(d.outcome)) {
    const open = await workOpen(sql, deps, a, d.outcome, { reason: d.open?.reason ?? null, account: d.open?.account ?? null, otherAccountId: d.open?.otherAccountId ?? null, invoiceIds: d.invoiceIds }, lock, (ids, l) => invoiceRows(sql, ids, l));
    const waits = await waitsForSecond(sql, actor, a, open);
    return { decision: d, client: null, shares: [], rest: 0, credit: 0, postedOn: open.postedOn, same: null, stamp: open.stamp, open, waits, needsWords: d.outcome === 'other',
      lines: waits ? [...open.lines, 'This waits for a second person. Nothing is recorded until they approve it.'] : open.lines };
  }
  const today = kenyaDate(deps.now());
  const postedOn = await dayToPost(sql, deps, a);
  if (d.outcome === 'park') {
    return { decision: d, client: null, shares: [], rest: 0, credit: 0, postedOn, same: null, stamp: stampOf([a.id, amount, a.account_id, a.arrived_on, 'park', postedOn]),
      lines: [`${kes(amount)} arrived ${ARRIVES[a.account_kind]} on ${day(a.arrived_on)}, and nobody knows yet what it was for.`, 'It is recorded as money not yet identified, so the account agrees with the bank. It isn’t income, and it isn’t any client’s, until somebody says what it was.'] };
  }

  // Whose money it is: the payer opened one client's invoice to pay.
  const bound = a.attempt_id !== null;
  const otherClient = () => unprocessable('OTHER_CLIENT', `This money came from ${a.payer}, through the payment link of ${a.invoice_number}. It can’t be put against another client yet.`);
  let shares: Worked['shares'] = [];
  let rest = amount;
  let client: Worked['client'] = null;
  if (d.outcome === 'invoices') {
    const rows = await invoiceRows(sql, d.invoiceIds, lock);
    if (rows.length !== d.invoiceIds.length) throw notFound('Invoice');
    const invoices = d.invoiceIds.map((id) => rows.find((r) => r.id === id)!);
    for (const i of invoices) {
      if (i.status === 'void') throw conflict('INVOICE_VOID', `${i.number} was voided. Nothing was recorded.`);
      if (i.status === 'credited') throw conflict('INVOICE_CREDITED', `${i.number} was cancelled with a credit note. Nothing was recorded.`);
      if (i.currency !== 'KES') throw unprocessable('NOT_KES', `${i.number} is not in Kenya shillings, so it can’t be paid here yet.`);
      if (i.issue_date > today) throw unprocessable('NOT_ISSUED_YET', `${i.number} is dated ${day(i.issue_date)}. Keep the money as the client’s credit until then.`);
      if (bound && (a.payer_id ? i.client_id !== a.payer_id : i.id !== a.invoice_id)) throw otherClient();
    }
    const first = invoices[0]!;
    if (invoices.some((i) => i.client_id !== first.client_id || (!first.client_id && i.client !== first.client))) throw unprocessable('MIXED_CLIENTS', 'Choose invoices of one client.');
    const plan = planArrival({
      amount, arrivedOn: a.arrived_on, part: d.part,
      invoices: invoices.map((i) => ({ id: i.id, number: i.number, issueDate: i.issue_date, ruleDate: ruleDate(i.issue_date), net: Number(i.net), vat: Number(i.vat), gross: Number(i.gross), outstanding: Number(i.gross) - Number(i.settled) })),
    });
    if (!plan.ok) {
      throw plan.code === 'NOTHING_OWED'
        ? conflict('ALREADY_PAID', `${plan.number} is already paid in full. Nothing was recorded. Choose another invoice, or keep the money as the client’s credit.`)
        : unprocessable('NOT_ENOUGH', `${kes(amount)} runs out before ${plan.number}. Take that invoice out. Nothing was recorded.`);
    }
    shares = plan.shares.map((s) => ({ ...s, invoice: invoices.find((i) => i.id === s.invoiceId)!, postedOn: s.creditFirst && invoices.find((i) => i.id === s.invoiceId)!.issue_date > postedOn ? invoices.find((i) => i.id === s.invoiceId)!.issue_date : postedOn }));
    rest = plan.rest;
    client = { id: first.client_id, name: first.client, code: first.code };
  } else {
    const id = bound ? a.payer_id : d.clientId;
    if (bound && d.clientId && d.clientId !== a.payer_id) throw otherClient();
    if (!id) throw badRequest('CLIENT_REQUIRED', bound ? `${a.invoice_number} isn’t linked to a client, so its money can’t be kept as credit. Put it against that invoice.` : 'Choose the client.');
    const { rows } = await sql.query<{ id: string; name: string; code: string }>(`select id, name, code from clients where id = $1::uuid`, [id]);
    if (!rows[0]) throw notFound('Client');
    client = rows[0];
  }
  const credit = rest + shares.filter((s) => s.creditFirst).reduce((t, s) => t + s.cash, 0);
  if (credit > 0 && !client.id) throw unprocessable('NO_CLIENT', `${shares[0]!.number} isn’t linked to a client, so nothing can be kept as their credit. Nothing was recorded.`);
  return {
    decision: d, client, shares, rest, credit, postedOn, same: null, lines: words(a, amount, shares, rest, client.name, postedOn),
    stamp: stampOf([a.id, amount, a.account_id, a.arrived_on, d.outcome, d.part, client.id, client.code,
      shares.map((s) => [s.invoiceId, s.invoice.status, s.invoice.gross, s.invoice.credited, s.invoice.settled, s.cash, s.withheldIncomeTax, s.withheldVat, s.kind, s.creditFirst, s.postedOn]), rest, credit, postedOn]),
  };
}

/**
 * Whether what was said of this money waits for a second person. The company's owner is one alone by the
 * inbox's own rule; but other money in that only a statement they imported themselves shows is theirs alone
 * only while nobody else could approve it, because a file can be made up. (0068 asks the same again.)
 */
async function waitsForSecond(sql: Sql, actor: Actor, a: ArrivalRow, open: OpenWork): Promise<boolean> {
  if (open.second && !actor.isOwner) return true;
  if (open.outcome !== 'other') return false;
  const { rows } = await sql.query<{ own: boolean; others: number }>(`select arrival_from_own_import($1::uuid, $2::uuid, app_company_id()) as own, app_other_money_in_approvers() as others`, [a.id, actor.userId]);
  return rows[0]!.own && !(actor.isOwner && rows[0]!.others === 0);
}

/**
 * Money on a statement that the books may hold already isn't recorded a second time: the same amount is
 * there, near that day, with no statement line of its own. Somebody who sees the statement matches the
 * line to it, or says it is another payment. (0068 refuses it too.)
 */
export async function assertNotInBooks(sql: Sql, a: ArrivalRow): Promise<void> {
  if (a.origin !== 'statement') return;
  // Parked money is in the books by now, and can still be identified.
  const opened = a.state === 'parked' ? null : await openingDate(sql);
  if (opened && a.arrived_on < opened) {
    throw new ApiError(409, 'BEFORE_OPENING', `Your opening balances are of ${day(opened)}, and this money came on ${day(a.arrived_on)}, so they hold it already. Set it aside as in the opening balances. Nothing was recorded.`);
  }
  const { rows } = await sql.query<{ on_day: string; kind: string }>(
    `select t.on_day::text as on_day, t.kind from statement_twins($1::uuid, $2::date, $3::bigint, $4::uuid) t
      where not exists (select 1 from statement_match_moves m where m.arrival_id = $4::uuid and m.live and m.cleared) order by abs(t.on_day - $2::date), t.on_day limit 1`, [a.account_id, a.arrived_on, a.amount, a.id]);
  if (rows[0]) {
    throw new ApiError(409, 'MAY_BE_RECORDED', `${kes(Number(a.amount))} of ${day(rows[0].on_day)} ${rows[0].kind === 'payout' ? `is on its way to ${a.account_name} from Paystack` : `is already in your books on ${a.account_name}`}, and not yet matched to a statement. Match this line to it, or say it is another payment. Somebody who can match statement lines does that, under Statements.`, { accountId: a.account_id });
  }
}

/** The day a decision about a payment is recorded: the day it came, or today when that day is locked. Parked money: the day it was parked, by the same rule, so its account moves once. */
export async function dayToPost(sql: Sql, deps: Deps, a: ArrivalRow): Promise<string> {
  const locked = await lockedThrough(sql);
  const from = a.park_day ?? a.arrived_on;
  const on = locked && from <= locked ? kenyaDate(deps.now()) : from;
  if (locked && on <= locked) throw unprocessable('PERIOD_LOCKED', `The books are locked to ${day(locked)}. Nothing was recorded. Ask the owner to reopen them.`);
  return on;
}

/** Take parked money out of 2030, as somebody says what it was: its entry is reversed on the day the real one is posted. */
export async function leaveParked(sql: Sql, deps: Deps, actor: Actor, a: ArrivalRow, on: string): Promise<void> {
  if (!a.park_entry) return;
  const entry = await reverseEntry(sql, deps, actor, await ledgerFor(sql, actor.companyId), { entryId: a.park_entry, date: on, sourceId: a.park_share!, memo: 'Parked money identified' });
  await sql.query(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2::uuid where id = $1::uuid`, [a.park_share, entry]);
}

/** Proves what was shown. Not a secret and never a permission: anyone who may confirm can ask for one. */
export const stampOf = (parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const ARRIVES: Record<MoneyKind, string> = { bank: 'in the bank', mpesa: 'on M-Pesa', wise: 'in Wise', paystack: 'through Paystack' };
function words(a: ArrivalRow, amount: number, shares: Worked['shares'], rest: number, client: string, postedOn: string): string[] {
  const out = [`${kes(amount)} arrived ${ARRIVES[a.account_kind]} on ${day(a.arrived_on)}.${postedOn === a.arrived_on ? '' : ` That day’s books are locked, so it is recorded on ${day(postedOn)}.`}`];
  for (const s of shares) {
    const tax = [s.withheldIncomeTax ? `${kes(s.withheldIncomeTax)} withholding tax` : '', s.withheldVat ? `${kes(s.withheldVat)} withholding VAT` : ''].filter(Boolean).join(' and ');
    const left = s.leaves > 0 ? `${s.number} then still has ${kes(s.leaves)} to pay` : `${s.number} is then paid in full`;
    out.push(`${kes(s.cash)} goes to ${s.number}${tax ? `, with ${tax} the client kept back` : ''}. ${left}.`);
    if (s.creditFirst) out.push(`It arrived before ${s.number} was issued, so it is held as ${client}’s credit and used on ${day(s.postedOn)}.`);
  }
  if (rest > 0) out.push(`${kes(rest)} is kept as ${client}’s credit.`);
  return out;
}

const planShape = (a: ArrivalRow, w: Worked) => ({
  arrivalId: a.id,
  outcome: w.decision.outcome,
  amount: Number(a.amount),
  client: w.client && { id: w.client.id, name: w.client.name },
  shares: w.shares.map((s) => ({ invoice: { id: s.invoiceId, number: s.number }, cash: s.cash, withheldIncomeTax: s.withheldIncomeTax, withheldVat: s.withheldVat, kind: s.kind, creditFirst: s.creditFirst, leaves: s.leaves, postedOn: s.postedOn })),
  rest: w.rest,
  sameAs: w.same,
  postedOn: w.postedOn,
  needsCheck: needsCheck(a),
  needsWords: w.needsWords === true,
  /** It would wait for a second person: this person can't do it alone. */
  waits: w.waits === true,
  lines: w.lines,
  stamp: w.stamp,
});

/** The provider never confirmed it: whoever confirms says they found the money themselves. */
const needsCheck = (a: ArrivalRow) => (a.review_case === 'provider_disagrees' || a.review_case === 'not_confirmed') && !a.provider_confirmed;

function assertWaiting(a: ArrivalRow): void {
  if (a.asked_by) throw conflict('WAITING_FOR_APPROVAL', 'This payment is waiting for a second person. It can be decided again once they have answered, or the ask is withdrawn.');
  if (a.state !== 'to_confirm' && a.state !== 'parked') {
    throw conflict('ALREADY_DECIDED', a.decided_at
      ? `This payment was already ${a.state === 'set_aside' ? 'set aside' : 'confirmed'}${a.decided_by ? ` by ${a.decided_by}` : ''} on ${day(kenyaDate(new Date(a.decided_at)))}.`
      : 'This payment has already been dealt with.');
  }
}

/** What a decision would do, and its stamp. Writes nothing. */
export async function planConfirmation(sql: Sql, deps: Deps, actor: Actor, id: string, input: DecisionInput) {
  assertCan(actor, 'payments', 'create');
  const d = readDecision(input);
  const a = await arrivalRow(sql, id);
  assertWaiting(a);
  return planShape(a, await work(sql, deps, actor, a, d, false));
}

// ------------------------------------------------------------- confirming

const digestOf = (actor: Actor, id: string, d: Decision, stamp: string | null, checked: boolean): Buffer =>
  createHash('sha256').update(JSON.stringify([actor.userId, id, d.outcome, d.invoiceIds, d.part, d.clientId, d.sameAs, stamp, checked, ...(d.words ? [d.words] : []), ...(d.open ? [d.open.reason, d.open.account, d.open.otherAccountId] : [])])).digest();

/**
 * Confirm what a waiting payment was for. One transaction: the company's lock, the arrival's row,
 * everything worked out again, the entries, and the decision, all or nothing. The same key sent
 * again answers as the first time did.
 */
export async function confirmArrival(sql: Sql, deps: Deps, actor: Actor, id: string, input: DecisionInput) {
  assertCan(actor, 'payments', 'create');
  const d = readDecision(input);
  if (!isUuid(input.requestKey)) throw badRequest('REQUEST_KEY_REQUIRED', 'Each decision needs a one-time key (requestKey, a UUID), so sending it twice records it once.');
  if (typeof input.stamp !== 'string' || !/^[0-9a-f]{64}$/.test(input.stamp)) throw badRequest('STAMP_REQUIRED', 'Send the stamp of the plan that was shown.');
  if (input.checked !== undefined && typeof input.checked !== 'boolean') throw badRequest('INVALID_FIELD', 'checked must be true or false');
  return decide(sql, deps, actor, id, d, { key: input.requestKey.toLowerCase(), stamp: input.stamp, checked: input.checked === true });
}

async function decide(sql: Sql, deps: Deps, actor: Actor, id: string, d: Decision, o: { key: string; stamp: string | null; checked: boolean }) {
  if (!isUuid(id)) throw notFound('Payment');
  await lockCompany(sql, actor.companyId);
  const { rows: held } = await sql.query(`select id from arrivals where id = $1::uuid for update`, [id]);
  if (!held[0]) throw notFound('Payment');
  const digest = digestOf(actor, id.toLowerCase(), d, o.stamp, o.checked);
  const { rows: used } = await sql.query<{ id: string; confirm_digest: Buffer; undone: boolean }>(`select arrival_id as id, digest as confirm_digest, exists (select 1 from arrival_decisions u where u.about = d.id and u.kind in ('undone', 'reopened')) as undone from arrival_decisions d where key = $1::uuid`, [o.key]);
  if (used[0]) {
    if (!Buffer.from(used[0].confirm_digest).equals(digest)) throw conflict('REQUEST_KEY_USED', 'This form was already used to decide another payment. Nothing was changed. Close it and start again.');
    if (used[0].undone) throw conflict('UNDONE_SINCE', 'This was done, and has been undone since. Nothing was changed. Look at the payment again.');
    return { ...(await outcomeOf(sql, used[0].id)), replayed: true };
  }
  const a = await arrivalRow(sql, id);
  assertWaiting(a);
  const w = await work(sql, deps, actor, a, d, true);
  if (o.stamp !== null && w.stamp !== o.stamp) {
    throw new ApiError(409, 'CHANGED_LOOK_AGAIN', 'Something changed since you looked: another payment, a credit note or the books’ lock. Nothing was recorded. Look at it again.', { plan: planShape(a, w) });
  }
  if (w.decision.outcome !== 'same_payment' && a.state !== 'parked' && needsCheck(a) && !o.checked) {
    throw unprocessable('CHECK_REQUIRED', `${a.account_kind === 'mpesa' ? 'M-Pesa' : 'Paystack'} hasn’t confirmed this payment. Find it in your account first, then say so.`);
  }
  const now = deps.now().toISOString();
  if (w.needsWords && (d.words ?? '').length < WORDS) throw badRequest('WORDS_REQUIRED', `Say why, in at least ${WORDS} letters. It stays on the record.`);

  if (w.same) {
    if (w.needsWords) {
      await sql.query(`insert into arrival_decisions (company_id, arrival_id, kind, outcome, words, decided_by) values ($1::uuid, $2::uuid, 'asked', 'same_payment_other', $3, $4::uuid)`, [actor.companyId, a.id, d.words, actor.userId]);
    }
    await sql.query(
      `update arrivals set state = 'set_aside', set_aside_reason = 'duplicate_of', duplicate_of = $2::uuid, set_aside_by = $3::uuid, set_aside_at = now(), confirm_key = $4::uuid, confirm_digest = $5::bytea, updated_at = $6::timestamptz where id = $1::uuid`,
      [a.id, w.same.id, actor.userId, o.key, digest, now]);
    await closeAttempt(sql, a.attempt_id, 'resolved', null, { resolved: 'same payment', arrival: w.same.id });
    await addArrivalEvent(sql, a.id, 'set_aside', actor.userId, { reason: 'duplicate_of', sameAs: w.same.id });
    await addArrivalEvent(sql, w.same.id, 'evidence_added', actor.userId, { kind: 'same_payment', from: a.id, channel: a.origin });
    await audit(sql, actor, 'arrival.same_payment', 'arrival', a.id, { sameAs: w.same.id, amount: Number(a.amount), channel: a.origin });
    return { ...(await outcomeOf(sql, a.id)), replayed: false };
  }

  if (d.outcome === 'park') {
    await sql.query(
      `update arrivals set state = 'parked', confirmed_by = $2::uuid, confirmed_at = now(), confirm_key = $3::uuid, confirm_digest = $4::bytea, updated_at = $5::timestamptz where id = $1::uuid`, [a.id, actor.userId, o.key, digest, now]);
    if (needsCheck(a)) await addEvidence(sql, actor.companyId, a.id, 'typed', actor.userId, now);
    await park(sql, deps, actor, await ledgerFor(sql, actor.companyId), { arrivalId: a.id, amount: Number(a.amount), date: w.postedOn, ledgerAccount: a.ledger_account });
    await closeAttempt(sql, a.attempt_id, 'resolved', null, { resolved: 'parked', arrival: a.id });
    await addArrivalEvent(sql, a.id, 'parked', actor.userId, { amount: Number(a.amount) });
    await audit(sql, actor, 'arrival.parked', 'arrival', a.id, { amount: Number(a.amount), channel: a.account_kind, case: a.review_case });
    return { ...(await outcomeOf(sql, a.id)), replayed: false };
  }
  if (w.open) {
    const waits = w.waits === true;
    await writeAsk(sql, actor, a, w.open, { words: d.words ?? null, key: o.key, digest, waits });
    if (waits) {
      if (a.state === 'to_confirm') await sql.query(`update arrivals set state = 'awaiting_approval', updated_at = $2::timestamptz where id = $1::uuid`, [a.id, now]);
      await audit(sql, actor, 'arrival.asked', 'arrival', a.id, { outcome: d.outcome, amount: Number(a.amount), reason: w.open.reason, account: w.open.account, charge: w.open.charge });
      return { ...(await outcomeOf(sql, a.id)), waiting: true, replayed: false };
    }
    await sql.query(
      `update arrivals set state = 'confirmed', client_id = $2::uuid, confirmed_by = $3::uuid, confirmed_at = now(), confirm_key = $4::uuid, confirm_digest = $5::bytea, updated_at = $6::timestamptz where id = $1::uuid`,
      [a.id, w.open.invoice?.client_id ?? null, actor.userId, o.key, digest, now]);
    await leaveParked(sql, deps, actor, a, w.postedOn);
    await postOpen(sql, deps, actor, a, w.open, actor.userId);
    await addArrivalEvent(sql, a.id, 'confirmed', actor.userId, { amount: Number(a.amount), outcome: d.outcome });
    await audit(sql, actor, 'arrival.confirmed', 'arrival', a.id, { outcome: d.outcome, amount: Number(a.amount), reason: w.open.reason, account: w.open.account, charge: w.open.charge });
    return { ...(await outcomeOf(sql, a.id)), replayed: false };
  }

  await sql.query(
    `update arrivals set state = 'confirmed', client_id = $2::uuid, confirmed_by = $3::uuid, confirmed_at = now(), confirm_key = $4::uuid, confirm_digest = $5::bytea, updated_at = $6::timestamptz where id = $1::uuid`,
    [a.id, w.client!.id, actor.userId, o.key, digest, now]);
  if (needsCheck(a)) await addEvidence(sql, actor.companyId, a.id, 'typed', actor.userId, now);
  await leaveParked(sql, deps, actor, a, w.postedOn);
  const ledger = await ledgerFor(sql, actor.companyId);
  const channel = a.account_kind as Channel;
  const reference = a.reference?.toUpperCase() ?? null;
  const issuer = JSON.stringify(await issuerSnapshot(sql));
  const letterhead = await activeLetterheadId(sql);
  const receipts: { id: string; number: string | null; invoiceId: string }[] = [];
  const settle = async (s: Worked['shares'][number], receiptId: string, number: string | null, entryId: string) => {
    await sql.query(
      `insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind,
                             journal_entry_id, created_by, number, issuer_details, letterhead_id, arrival_id)
       values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, $6, $7::bigint, $8::bigint, $9::bigint, $10, $11::uuid, $12::uuid, $13, $14::jsonb, $15::uuid, $16::uuid)`,
      [receiptId, actor.companyId, s.invoiceId, s.postedOn, s.creditFirst ? 'credit' : channel, s.creditFirst ? null : reference, s.cash, s.withheldIncomeTax, s.withheldVat, s.kind,
        entryId, actor.userId, number, issuer, letterhead, s.creditFirst ? null : a.id]);
    receipts.push({ id: receiptId, number, invoiceId: s.invoiceId });
    const status = s.leaves <= 0 ? 'paid' : 'part_paid';
    await sql.query(`update invoices set status = $2 where id = $1::uuid`, [s.invoiceId, status]);
    await addEvent(sql, actor, 'invoice', s.invoiceId, status, { detail: { amount: s.cash, channel, reference, receiptId, receipt: number, ...(s.creditFirst ? { fromCredit: true } : {}) } });
    await audit(sql, actor, 'payment.recorded', 'receipt', receiptId,
      { invoice: s.number, client: w.client!.name, amount: s.cash, channel, match: s.kind, reference, number, arrival: a.id, ...(s.creditFirst ? { fromCredit: true } : {}) }, 'payment.received');
  };

  for (const s of w.shares.filter((x) => !x.creditFirst)) {
    const receiptId = deps.newId();
    const invoice: Invoice = { id: s.invoiceId, number: s.number, date: ruleDate(s.invoice.issue_date), client: s.invoice.code, lines: s.invoice.lines, preparedBy: s.invoice.created_by };
    const entryId = await postEntry(sql, deps, ledger, actor, receiptEntry(
      { id: receiptId, date: s.postedOn, channel, amount: s.cash, cashAccount: a.ledger_account, preparedBy: actor.userId }, invoice, { kind: s.kind, withheldIncomeTax: s.withheldIncomeTax, withheldVat: s.withheldVat } as ReceiptMatch));
    await settle(s, receiptId, await nextNumber(sql, 'receipts', 'RCT', s.postedOn), entryId);
    await allocate(sql, actor.companyId, a.id, { kind: 'invoice', receiptId, amount: s.cash, entryId });
  }
  if (w.credit > 0) {
    const creditId = await holdAsCredit(sql, deps, actor, ledger, {
      arrivalId: a.id, amount: w.credit, date: w.postedOn, channel, reference, ledgerAccount: a.ledger_account, client: { id: w.client!.id!, code: w.client!.code },
      invoiceId: w.shares.length === 1 ? w.shares[0]!.invoiceId : null,
    });
    for (const s of w.shares.filter((x) => x.creditFirst)) {
      const receiptId = deps.newId();
      const entryId = await postEntry(sql, deps, ledger, actor, creditAppliedEntry(receiptId, s, w.client!.code, actor.userId));
      await settle(s, receiptId, null, entryId);
      await sql.query(
        `insert into client_credit_uses (company_id, credit_id, kind, receipt_id, amount_minor, journal_entry_id, created_by) values ($1::uuid, $2::uuid, 'applied', $3::uuid, $4::bigint, $5::uuid, $6::uuid)`,
        [actor.companyId, creditId, receiptId, s.cash, entryId, actor.userId]);
    }
  }
  await closeAttempt(sql, a.attempt_id, 'resolved', receipts.find((r) => r.invoiceId === a.invoice_id)?.id ?? null, { resolved: 'confirmed', arrival: a.id });
  await addArrivalEvent(sql, a.id, 'confirmed', actor.userId, { channel, amount: Number(a.amount), invoices: w.shares.map((s) => s.number), credit: w.credit });
  await audit(sql, actor, 'arrival.confirmed', 'arrival', a.id, { outcome: d.outcome, amount: Number(a.amount), channel, invoices: w.shares.map((s) => s.number), credit: w.credit, case: a.review_case, ...(needsCheck(a) ? { checkedByHand: true } : {}) });
  return { ...(await outcomeOf(sql, a.id)), replayed: false };
}

/** Dr the account the money arrived in, Cr what is held for the client. */
export async function holdAsCredit(sql: Sql, deps: Deps, actor: Actor, ledger: Awaited<ReturnType<typeof ledgerFor>>, c: {
  arrivalId: string; amount: number; date: string; channel: Channel; reference: string | null; ledgerAccount: string; client: { id: string; code: string }; invoiceId: string | null;
}): Promise<string> {
  const id = deps.newId();
  const dimensions = { client: c.client.code };
  const entry: EntryInput = {
    date: c.date, memo: 'Payment held as the client’s credit', source: { type: 'other_receipt', id }, preparedBy: actor.userId,
    lines: [{ account: c.ledgerAccount, debit: c.amount, dimensions }, { account: ACCOUNTS.clientCredits, credit: c.amount, dimensions }],
  };
  const entryId = await postEntry(sql, deps, ledger, actor, entry);
  await sql.query(
    `insert into client_credits (id, company_id, client_id, invoice_id, channel, reference, amount_minor, journal_entry_id, arrival_id, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7::bigint, $8::uuid, $9::uuid, $10::uuid)`,
    [id, actor.companyId, c.client.id, c.invoiceId, c.channel, c.reference, c.amount, entryId, c.arrivalId, actor.userId]);
  await allocate(sql, actor.companyId, c.arrivalId, { kind: 'client_credit', creditId: id, amount: c.amount, entryId });
  await audit(sql, actor, 'client_credit.held', 'client_credit', id, { client: c.client.code, amount: c.amount, channel: c.channel, arrival: c.arrivalId });
  return id;
}

function creditAppliedEntry(receiptId: string, s: Worked['shares'][number], client: string, preparedBy: string): EntryInput {
  const dimensions = { client };
  return {
    date: s.postedOn, memo: `Client’s credit used on invoice ${s.number}`, source: { type: 'credit_applied', id: receiptId, documentId: s.invoiceId }, preparedBy,
    lines: [
      { account: ACCOUNTS.clientCredits, debit: s.cash, dimensions },
      ...(s.withheldIncomeTax ? [{ account: ACCOUNTS.whtRecoverablePending, debit: s.withheldIncomeTax, dimensions, memo: 'Withholding tax certificate to collect' }] : []),
      ...(s.withheldVat ? [{ account: ACCOUNTS.vatWithheldByAgents, debit: s.withheldVat, dimensions }] : []),
      { account: ACCOUNTS.receivables, credit: s.cash + s.withheldIncomeTax + s.withheldVat, dimensions },
    ],
  };
}

async function closeAttempt(sql: Sql, attemptId: string | null, status: 'resolved' | 'dismissed', receiptId: string | null, detail: Record<string, unknown>) {
  if (!attemptId) return;
  await sql.query(
    `update payment_attempts set status = $2, receipt_id = $3::uuid, detail = detail || $4::jsonb, updated_at = now() where id = $1::uuid and status = 'needs_review'`, [attemptId, status, receiptId, JSON.stringify(detail)]);
}

async function outcomeOf(sql: Sql, id: string) {
  const { rows } = await sql.query<{ state: string; duplicate_of: string | null; credit: string | null }>(
    `select a.state, a.duplicate_of, (select sum(l.amount_minor) from arrival_allocations l where l.arrival_id = a.id and l.kind = 'client_credit' and l.reversed_at is null)::text as credit from arrivals a where a.id = $1::uuid`, [id]);
  const { rows: receipts } = await sql.query<{ id: string; number: string | null; amount: string; from_credit: boolean; invoice_id: string; invoice: string }>(
    `select r.id, r.number, r.amount_minor::text as amount, r.channel = 'credit' as from_credit, i.id as invoice_id, i.number as invoice
       from receipts r join invoices i on i.id = r.invoice_id
      where r.arrival_id = $1::uuid or r.id in (select u.receipt_id from client_credit_uses u join client_credits c on c.id = u.credit_id where c.arrival_id = $1::uuid)
      order by r.created_at, i.number`, [id]);
  const r = rows[0]!;
  const used = receipts.filter((x) => x.from_credit).reduce((t, x) => t + Number(x.amount), 0);
  return {
    arrivalId: id,
    state: r.state,
    sameAs: r.duplicate_of,
    receipts: receipts.map((x) => ({ id: x.id, number: x.number, amount: Number(x.amount), fromCredit: x.from_credit, invoice: { id: x.invoice_id, number: x.invoice } })),
    /** What is left with the client as credit. */
    credit: Number(r.credit ?? 0) - used,
  };
}

/**
 * The payment sheet, given the code of a payment that is waiting here: the same decision, for the one
 * invoice it was opened on. What was typed must be what arrived; it is never used in its place.
 */
export async function confirmTyped(sql: Sql, deps: Deps, actor: Actor, w: { arrivalId: string; amount: number; arrivedOn: string; origin: string }, t: { invoiceId: string; amount: number; date: string; reference: string; requestKey: string }) {
  if (t.amount !== w.amount || t.date !== w.arrivedOn) {
    const sees = actor.can('payments', 'view');
    throw new ApiError(409, 'WAITING_TO_CONFIRM',
      sees
        ? `Nothing was recorded. Payment ${t.reference} ${w.origin === 'statement' ? 'is on your statement' : 'arrived online'} and is waiting for you: ${kes(w.amount)} on ${day(w.arrivedOn)}. Record it with that amount and date.`
        : `Nothing was recorded. Payment ${t.reference} ${w.origin === 'statement' ? 'is on your statement' : 'arrived online'} and is waiting to be confirmed.`,
      { arrivalId: w.arrivalId, ...(sees ? { amount: w.amount, date: w.arrivedOn } : {}) });
  }
  // Whoever types the code of a payment has found it in the account.
  const done = await decide(sql, deps, actor, w.arrivalId, { outcome: 'invoices', invoiceIds: [t.invoiceId], part: false, clientId: null, sameAs: null }, { key: t.requestKey, stamp: null, checked: true });
  return done.receipts.find((r) => r.invoice.id === t.invoiceId)!;
}

/** The arrival a payment sheet's key already decided, if any: the sheet sent twice answers as the first time did. */
export async function decidedByKey(sql: Sql, actor: Actor, key: string, invoiceId: string): Promise<{ arrivalId: string; receiptId: string } | null> {
  const { rows } = await sql.query<{ id: string; confirm_digest: Buffer; undone: boolean }>(
    `select arrival_id as id, digest as confirm_digest, exists (select 1 from arrival_decisions u where u.about = d.id and u.kind in ('undone', 'reopened')) as undone from arrival_decisions d where key = $1::uuid`, [key]);
  if (!rows[0]) return null;
  if (rows[0].undone) throw conflict('UNDONE_SINCE', 'This payment was recorded, and has been undone since. Nothing was recorded now. Close this and start again.');
  const same = Buffer.from(rows[0].confirm_digest).equals(digestOf(actor, rows[0].id, { outcome: 'invoices', invoiceIds: [invoiceId], part: false, clientId: null, sameAs: null }, null, true));
  const receipt = same ? (await outcomeOf(sql, rows[0].id)).receipts.find((r) => r.invoice.id === invoiceId) : undefined;
  if (!receipt) throw conflict('REQUEST_KEY_USED', 'This form was already used to record another payment. Nothing was recorded. Close it and start again.');
  return { arrivalId: rows[0].id, receiptId: receipt.id };
}

// ------------------------------------------------------------- setting aside, and the two old routes

/**
 * A held payment gets its arrival before a person closes it, so its own rules decide. Asked first, by the
 * route, in a transaction of its own: only system work makes one. True when there is one to make.
 */
export async function needsArrival(sql: Sql, actor: Actor, attemptId: string): Promise<boolean> {
  assertCan(actor, 'payments', 'create');
  assertCan(actor, 'banking', 'edit');
  if (!isUuid(attemptId)) throw notFound('Payment to check');
  const { rows } = await sql.query(
    `select 1 from payment_attempts p cross join lateral held_payment_facts(p) f
      where p.id = $1::uuid and p.status = 'needs_review' and f.held_amount is not null and not exists (select 1 from arrivals a where a.attempt_id = p.id)`, [attemptId]);
  return !!rows[0];
}
/** Makes it, with no person set. */
export const makeArrival = (deps: Deps, companyId: string, attemptId: string) => deps.db.run('axyon_app', { companyId }, (sql) => arriveHeldPayment(sql, deps, attemptId));

/**
 * "Nothing to record": a test, or money the provider says never came. For one online payment held for
 * a person, whether or not it has an arrival. The database holds each reason to the facts.
 */
export async function setAside(sql: Sql, deps: Deps, actor: Actor, attemptId: string, input: { reason?: unknown }) {
  assertCan(actor, 'payments', 'create');
  assertCan(actor, 'banking', 'edit');
  if (!isUuid(attemptId)) throw notFound('Payment to check');
  const reason = input?.reason as (typeof SET_ASIDE_REASONS)[number];
  if (!SET_ASIDE_REASONS.includes(reason)) throw badRequest('REASON_REQUIRED', 'Say which it is: a test payment, or money that never reached your account.');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ id: string; status: string }>(`select id, status from payment_attempts where id = $1::uuid for update`, [attemptId]);
  if (!rows[0]) throw notFound('Payment to check');
  if (rows[0].status !== 'needs_review') throw conflict('NOT_WAITING', 'This payment has already been dealt with.');
  const { rows: arr } = await sql.query<{ id: string }>(`select id from arrivals where attempt_id = $1::uuid for update`, [attemptId]);
  if (arr[0]) {
    await asideOne(sql, deps, actor, arr[0].id, reason);
  } else {
    const h = (await heldWithout(sql)).find((x) => x.id === attemptId.toLowerCase())!;
    if (!heldReasons(h).includes(reason)) {
      throw conflict('REASON_DOES_NOT_FIT', h.held_amount === null && h.held_case !== 'test_payment' && reason === 'provider_says_not_paid'
        ? `${h.provider === 'mpesa' ? 'M-Pesa' : 'Paystack'} confirmed this payment, so it can’t be set aside as not paid. Record what reached your account instead.`
        : h.held_amount !== null ? 'This payment isn’t ready to be decided yet. Check that its account is in use under Money accounts, then look again.' : 'That isn’t what the provider said about this payment.');
    }
  }
  await closeAttempt(sql, attemptId, 'dismissed', null, { dismissed: reason, dismissedBy: actor.userId });
  await audit(sql, actor, 'payment.review_dismissed', 'payment_attempt', attemptId, { reason, ...(arr[0] ? { arrival: arr[0].id } : {}) });
  return { ok: true };
}

/** Set a waiting payment aside for one of the reasons; the database holds each to the facts. */
async function asideOne(sql: Sql, deps: Deps, actor: Actor, id: string, reason: SetAsideReason): Promise<void> {
  const a = await arrivalRow(sql, id);
  assertWaiting(a);
  const before = reason === 'before_opening_date' ? await openingDate(sql) : null;
  if (reason === 'before_opening_date' ? !before || a.arrived_on >= before : !actionsFor(a).includes(reason)) {
    throw conflict('REASON_DOES_NOT_FIT', reason === 'before_opening_date'
      ? (before ? `Your opening balances are of ${day(before)}, and this money came on ${day(a.arrived_on)}, so they don’t hold it. Say what it was for instead.` : 'You have no opening balances in Axyon, so nothing holds this money yet. Say what it was for instead.')
      : reason === 'test_payment' ? 'This wasn’t a test payment. Say what it was for instead.'
        : `${a.account_kind === 'mpesa' ? 'M-Pesa' : 'Paystack'} confirmed ${kes(Number(a.amount))} arrived, so it can’t be set aside as not paid. Say what it was for instead.`);
  }
  const { rows: twin } = await sql.query(`select 1 from arrivals where duplicate_of = $1::uuid limit 1`, [id]);
  if (twin[0]) throw conflict('HAS_A_DOUBLE', 'Another payment was set aside as the same as this one. Open that one again first.');
  // It was in the books once, on somebody's word that they found it: hiding it now is the owner's to say.
  const { rows: once } = await sql.query(`select 1 from arrival_decisions where arrival_id = $1::uuid and kind in ('confirmed', 'approved', 'parked') limit 1`, [id]);
  if (reason === 'provider_says_not_paid' && once[0] && !actor.isOwner) throw new ApiError(403, 'OWNER_DECIDES', 'This payment was in the books before, so only the owner can say it never came.');
  await sql.query(
    `update arrivals set state = 'set_aside', set_aside_reason = $2, set_aside_by = $3::uuid, set_aside_at = now(), confirm_key = $4::uuid, confirm_digest = $5::bytea, updated_at = $6::timestamptz where id = $1::uuid`,
    [a.id, reason, actor.userId, deps.newId(), createHash('sha256').update(`${a.id}:${reason}`).digest(), deps.now().toISOString()]);
  await addArrivalEvent(sql, a.id, 'set_aside', actor.userId, { reason });
}

/** The date of the opening balances that stand (brought in with their entry, and not reversed since). */
async function openingDate(sql: Sql): Promise<string | null> {
  const { rows } = await sql.query<{ d: string }>(`select opening_date::text as d from import_batches where kind = 'opening_balances' and journal_entry_id is not null and reversed_at is null order by created_at desc limit 1`);
  return rows[0]?.d ?? null;
}

/** Set aside a payment that waits in To confirm, by itself: also one whose online attempt is long closed. */
export async function setArrivalAside(sql: Sql, deps: Deps, actor: Actor, id: string, input: { reason?: unknown }) {
  assertCan(actor, 'payments', 'create');
  assertCan(actor, 'banking', 'edit');
  const reason = input?.reason as SetAsideReason;
  if (reason !== 'before_opening_date' && !(SET_ASIDE_REASONS as readonly unknown[]).includes(reason)) throw badRequest('REASON_REQUIRED', 'Say why nothing is recorded: a test, money that never came, or money your opening balances hold already.');
  if (!isUuid(id)) throw notFound('Payment');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ id: string; attempt_id: string | null }>(`select id, attempt_id from arrivals where id = $1::uuid for update`, [id]);
  if (!rows[0]) throw notFound('Payment');
  await asideOne(sql, deps, actor, rows[0].id, reason);
  await closeAttempt(sql, rows[0].attempt_id, 'dismissed', null, { dismissed: reason, dismissedBy: actor.userId });
  await audit(sql, actor, 'arrival.set_aside', 'arrival', rows[0].id, { reason });
  return { ok: true };
}

/** What waits, for Home: arrivals, held payments with none, and money set aside that was paid after all. */
export async function waitingCount(sql: Sql): Promise<{ count: number; amount: number }> {
  const { rows } = await sql.query<{ n: number; v: string }>(
    `select (count(*) + (select count(*) from payment_attempts p where p.status in ('needs_review', 'resolved') and held_without_arrival(p)))::int as n, coalesce(sum(a.amount_minor), 0)::text as v
       from arrivals a
      where a.state = 'to_confirm' or (a.state = 'set_aside' and a.set_aside_reason = 'provider_says_not_paid' and exists (select 1 from arrival_evidence e where e.arrival_id = a.id and e.rank = 1))`);
  return { count: rows[0]!.n, amount: Number(rows[0]!.v) };
}
