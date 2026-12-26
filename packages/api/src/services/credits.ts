import { createHash } from 'node:crypto';
import { ACCOUNTS } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { cleanRef } from './arrivals.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { activeLetterheadId, addEvent, issuerSnapshot } from './documents.js';
import { day, kes } from './inbox.js';
import { lockedThrough } from './invoicing.js';
import { assertCan, type Actor } from './permissions.js';
import { reverseEntry } from './reverse-entry.js';
import { assertAmount, assertDate, isUuid, kenyaDate, optionalText } from './validate.js';

// A client's credit (G2-08, the first half; migration 0064): money they paid that no invoice has taken yet.
// It pays an invoice of theirs, or goes back to them: asked for, approved by somebody else, paid by hand from
// the company's own account, and recorded. How much is left is the database's one answer, credit_left(), and
// every rule here is held there too. Money that came through Paystack is not refunded by hand: until Axyon
// refunds through Paystack itself, it can't see a refund made on Paystack's own pages.

/** The most credits, uses or refunds one request lists. */
const LIST = 200;

function keyOf(value: unknown): string {
  if (!isUuid(value)) throw badRequest('REQUEST_KEY_REQUIRED', 'Send a one-time key with the request.');
  return value.toLowerCase();
}

function wordsOf(value: unknown, message: string): string {
  const words = optionalText(value, 500, 'Reason');
  if (!words || words.length < 3) throw badRequest('REASON_REQUIRED', message);
  return words;
}

// ------------------------------------------------------------------ what is left

interface CreditRow { id: string; amount: string; left: string; counts: boolean; date: string; channel: string; reference: string | null; arrival_id: string; by_hand: boolean; invoice: string | null }

/** A client's credits, oldest first, with what is left of each. */
async function creditsOf(sql: Sql, clientId: string, onlyLeft: boolean): Promise<CreditRow[]> {
  const { rows } = await sql.query<CreditRow>(
    `select * from (select c.id, c.amount_minor::text as amount, credit_left(c.id)::text as left, credit_counts(c.id) as counts, e.entry_date::text as date, c.channel, c.reference, c.arrival_id,
            a.origin <> 'paystack' and m.kind <> 'paystack' as by_hand, i.number as invoice, c.created_at
       from client_credits c join journal_entries e on e.id = c.journal_entry_id join arrivals a on a.id = c.arrival_id join money_accounts m on m.id = a.money_account_id left join invoices i on i.id = c.invoice_id
      where c.client_id = $1::uuid) x where not $2::boolean or x.left::bigint > 0 order by x.date, x.created_at, x.id`, [clientId, onlyLeft]);
  return rows;
}

/** What a client has in credit, for an invoice's page. */
export async function creditLeftOf(sql: Sql, clientId: string): Promise<number> {
  return (await creditsOf(sql, clientId, true)).reduce((t, c) => t + Number(c.left), 0);
}

/** One client's credit: what is left, where it came from, and where it went. */
export async function clientCredit(sql: Sql, actor: Actor, clientId: string) {
  assertCan(actor, 'payments', 'view');
  if (!isUuid(clientId)) throw notFound('Client');
  const { rows: found } = await sql.query<{ name: string }>(`select name from clients where id = $1::uuid`, [clientId]);
  if (!found[0]) throw notFound('Client');
  const credits = await creditsOf(sql, clientId, false);
  const { rows: uses } = await sql.query<{ receipt_id: string; credit_id: string; amount: string; date: string; invoice_id: string; invoice: string; reversed_at: string | null; reason: string | null; later: boolean; by: string | null }>(
    `select r.id as receipt_id, u.credit_id, u.amount_minor::text as amount, r.receipt_date::text as date, i.id as invoice_id, i.number as invoice, to_json(r.reversed_at)#>>'{}' as reversed_at, r.reversal_reason as reason, credit_used_later(r.id) as later, p.display_name as by
       from client_credit_uses u join client_credits c on c.id = u.credit_id join receipts r on r.id = u.receipt_id join invoices i on i.id = r.invoice_id left join users p on p.id = r.created_by
      where c.client_id = $1::uuid order by r.created_at desc, r.id limit $2::int`, [clientId, LIST]);
  const accounts = actor.can('payments', 'create') ? await refundAccounts(sql) : [];
  return {
    client: { id: clientId, name: found[0].name },
    left: credits.reduce((t, c) => t + Number(c.left), 0),
    credits: credits.filter((c) => c.counts).map((c) => ({
      id: c.id, amount: Number(c.amount), left: Number(c.left), date: c.date, channel: c.channel, reference: c.reference, invoice: c.invoice, arrivalId: c.arrival_id,
      /** Money that came through Paystack goes back through Paystack, which Axyon can't do yet. */
      refundable: c.by_hand,
    })),
    uses: uses.map((u) => ({
      receiptId: u.receipt_id, amount: Number(u.amount), date: u.date, by: u.by, invoice: { id: u.invoice_id, number: u.invoice }, reversed: u.reversed_at ? { at: u.reversed_at, reason: u.reason } : null,
      canTakeBack: !u.reversed_at && u.later && actor.can('payments', 'edit'),
    })),
    refunds: (await refundRows(sql, actor, { clientId })).map((r) => refundShape(actor, r)),
    accounts,
    canUse: actor.can('payments', 'create'),
  };
}

// ------------------------------------------------------------------ using it on an invoice

interface UseInvoice { id: string; number: string; status: string; currency: string; issue_date: string; client: string; client_id: string | null; code: string | null; gross: string; settled: string }
interface UsePlan { invoice: UseInvoice; amount: number; owed: number; available: number; parts: { creditId: string; date: string; amount: number }[]; today: string; lines: string[]; stamp: string }

/** What using credit on this invoice would do now, or the refusal in words. The oldest credit goes first. */
async function workUse(sql: Sql, deps: Deps, invoiceId: string, amountIn: unknown): Promise<UsePlan> {
  if (!isUuid(invoiceId)) throw notFound('Invoice');
  const { rows } = await sql.query<UseInvoice>(
    `select i.id, i.number, i.status, i.currency, i.issue_date::text as issue_date, i.client, i.client_id, c.code, i.gross_minor::text as gross, (i.credited_minor + invoice_settled_minor(i.id))::text as settled
       from invoices i left join clients c on c.id = i.client_id where i.id = $1::uuid for update of i`, [invoiceId]);
  const invoice = rows[0];
  if (!invoice) throw notFound('Invoice');
  if (invoice.status === 'void' || invoice.status === 'credited') throw conflict('INVOICE_CREDITED', `${invoice.number} was cancelled, so nothing is owed on it. Nothing was recorded.`);
  const owed = Number(invoice.gross) - Number(invoice.settled);
  if (owed <= 0) throw conflict('ALREADY_PAID', `${invoice.number} is already paid in full. Nothing was recorded.`);
  if (invoice.currency !== 'KES') throw unprocessable('NOT_IN_KES', `${invoice.number} isn’t in Kenya shillings, and credit is. Nothing was recorded.`);
  const today = kenyaDate(deps.now());
  if (invoice.issue_date > today) throw unprocessable('NOT_ISSUED_YET', `${invoice.number} is dated ${day(invoice.issue_date)}. Use the credit from then on.`);
  const locked = await lockedThrough(sql);
  if (locked && today <= locked) throw unprocessable('PERIOD_LOCKED', `The books are locked to ${day(locked)}, and credit is used on today’s date. Nothing was recorded. The owner can reopen them first.`);
  // A credit is never used before the day its money arrived.
  const credits = invoice.client_id ? (await creditsOf(sql, invoice.client_id, true)).filter((c) => c.date <= today) : [];
  const available = credits.reduce((t, c) => t + Number(c.left), 0);
  if (available <= 0) throw conflict('NO_CREDIT', `${invoice.client} has no credit left. Nothing was recorded.`);
  const amount = amountIn === undefined || amountIn === null ? Math.min(owed, available) : assertAmount(amountIn, 'Amount');
  if (amount > owed) throw unprocessable('MORE_THAN_OWED', `${invoice.number} owes ${kes(owed)}, so no more than that can be used. Nothing was recorded.`);
  if (amount > available) throw unprocessable('MORE_THAN_CREDIT', `${invoice.client} has ${kes(available)} of credit left. Nothing was recorded.`);
  const parts: UsePlan['parts'] = [];
  for (let left = amount, n = 0; left > 0; n += 1) {
    const take = Math.min(left, Number(credits[n]!.left));
    parts.push({ creditId: credits[n]!.id, date: credits[n]!.date, amount: take });
    left -= take;
  }
  const lines = [
    `${kes(amount)} of ${invoice.client}’s credit pays ${invoice.number}, ${amount === owed ? 'in full' : `which then still owes ${kes(owed - amount)}`}.`,
    available === amount ? 'That is all of their credit.' : `They keep ${kes(available - amount)} of credit.`,
    'No new money comes in: you counted it when they paid it. So there is no receipt.',
  ];
  const stamp = createHash('sha256').update(JSON.stringify([invoice.id, invoice.status, owed, amount, today, parts.map((p) => [p.creditId, p.amount]), available])).digest('hex');
  return { invoice, amount, owed, available, parts, today, lines, stamp };
}

const useShape = (w: UsePlan) => ({
  invoice: { id: w.invoice.id, number: w.invoice.number }, amount: w.amount, owed: w.owed, available: w.available, leaves: w.owed - w.amount, date: w.today,
  from: w.parts.map((p) => ({ date: p.date, amount: p.amount })), lines: w.lines, stamp: w.stamp,
});

/** What using credit on an invoice would do. Writes nothing. */
export async function planCreditUse(sql: Sql, deps: Deps, actor: Actor, invoiceId: string, input: Record<string, unknown>) {
  assertCan(actor, 'payments', 'create');
  return useShape(await workUse(sql, deps, invoiceId, input.amount));
}

async function useOutcome(sql: Sql, requestId: string, replayed: boolean) {
  const { rows } = await sql.query<{ invoice: string; status: string; receipt: string; amount: string }>(
    `select r.invoice_id as invoice, i.status, r.id as receipt, r.amount_minor::text as amount from client_credit_uses u join receipts r on r.id = u.receipt_id join invoices i on i.id = r.invoice_id join journal_entries e on e.id = u.journal_entry_id where u.request_id = $1::uuid order by e.seq`, [requestId]);
  return { invoiceId: rows[0]!.invoice, status: rows[0]!.status, amount: rows.reduce((t, r) => t + Number(r.amount), 0), receipts: rows.map((r) => r.receipt), replayed };
}

/**
 * Use a client's credit on their invoice: exactly what was shown, dated today. Dr 2025, Cr 1100, once for
 * each credit it draws on, with no tax and no receipt number. The same request sent again records nothing.
 */
export async function useCredit(sql: Sql, deps: Deps, actor: Actor, invoiceId: string, input: Record<string, unknown>) {
  assertCan(actor, 'payments', 'create');
  const key = keyOf(input.requestKey);
  if (!isUuid(invoiceId)) throw notFound('Invoice');
  const amount = assertAmount(input.amount, 'Amount');
  if (typeof input.stamp !== 'string' || !/^[0-9a-f]{64}$/.test(input.stamp)) throw badRequest('STAMP_REQUIRED', 'Send the stamp of what was shown.');
  const digest = createHash('sha256').update(JSON.stringify([invoiceId.toLowerCase(), amount])).digest('hex');
  await lockCompany(sql, actor.companyId);
  const { rows: before } = await sql.query<{ id: string; same: boolean }>(`select id, encode(digest, 'hex') = $2 and asked_by = $3::uuid as same from credit_use_requests where request_key = $1::uuid`, [key, digest, actor.userId]);
  if (before[0]) {
    if (!before[0].same) throw conflict('KEY_USED', 'This request was already used for something else. Open the invoice again. Nothing was recorded.');
    return useOutcome(sql, before[0].id, true);
  }
  const w = await workUse(sql, deps, invoiceId, amount);
  if (w.stamp !== input.stamp) throw new ApiError(409, 'CHANGED_LOOK_AGAIN', 'Something changed since you looked: a payment, a refund or the credit itself. Nothing was recorded. Look at it again.', { plan: useShape(w) });

  const request = deps.newId();
  await sql.query(`insert into credit_use_requests (id, company_id, invoice_id, request_key, digest, asked_by) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, decode($5, 'hex'), $6::uuid)`, [request, actor.companyId, w.invoice.id, key, digest, actor.userId]);
  const ledger = await ledgerFor(sql, actor.companyId);
  const issuer = JSON.stringify(await issuerSnapshot(sql));
  const letterhead = await activeLetterheadId(sql);
  const dimensions = { client: w.invoice.code! };
  let owed = w.owed;
  for (const p of w.parts) {
    const receiptId = deps.newId();
    owed -= p.amount;
    const entryId = await postEntry(sql, deps, ledger, actor, {
      date: w.today, memo: `Client’s credit used on invoice ${w.invoice.number}`, source: { type: 'credit_applied', id: receiptId, documentId: w.invoice.id }, preparedBy: actor.userId,
      lines: [{ account: ACCOUNTS.clientCredits, debit: p.amount, dimensions }, { account: ACCOUNTS.receivables, credit: p.amount, dimensions }],
    });
    await sql.query(
      `insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, number, issuer_details, letterhead_id)
       values ($1::uuid, $2::uuid, $3::uuid, $4::date, 'credit', null, $5::bigint, 0, 0, $6, $7::uuid, $8::uuid, null, $9::jsonb, $10::uuid)`,
      [receiptId, actor.companyId, w.invoice.id, w.today, p.amount, owed === 0 ? 'full' : 'partial', entryId, actor.userId, issuer, letterhead]);
    await sql.query(`insert into client_credit_uses (company_id, credit_id, kind, receipt_id, amount_minor, journal_entry_id, created_by, request_id) values ($1::uuid, $2::uuid, 'applied', $3::uuid, $4::bigint, $5::uuid, $6::uuid, $7::uuid)`,
      [actor.companyId, p.creditId, receiptId, p.amount, entryId, actor.userId, request]);
    // No news on Home: nothing was received.
    await audit(sql, actor, 'client_credit.used', 'receipt', receiptId, { invoice: w.invoice.number, client: w.invoice.client, amount: p.amount, credit: p.creditId, request });
  }
  const status = owed === 0 ? 'paid' : 'part_paid';
  await sql.query(`update invoices set status = $2 where id = $1::uuid`, [w.invoice.id, status]);
  await addEvent(sql, actor, 'invoice', w.invoice.id, status, { detail: { amount: w.amount, fromCredit: true } });
  return useOutcome(sql, request, false);
}

/** Take back credit used on an invoice after it was made: the invoice owes it again, and the client has it again. */
export async function takeBackUse(sql: Sql, deps: Deps, actor: Actor, receiptId: string, input: Record<string, unknown>) {
  assertCan(actor, 'payments', 'edit');
  const reason = wordsOf(input.reason, 'Say why, for example “used on the wrong invoice”.');
  if (!isUuid(receiptId)) throw notFound('Credit');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ id: string; amount: string; date: string; entry: string; invoice_id: string; invoice: string; reversed: boolean; later: boolean }>(
    `select r.id, r.amount_minor::text as amount, r.receipt_date::text as date, r.journal_entry_id as entry, i.id as invoice_id, i.number as invoice, r.reversed_at is not null as reversed, credit_used_later(r.id) as later
       from receipts r join invoices i on i.id = r.invoice_id where r.id = $1::uuid and r.channel = 'credit' for update of r`, [receiptId]);
  const r = rows[0];
  if (!r) throw notFound('Credit');
  if (r.reversed) throw conflict('ALREADY_REVERSED', 'This credit has already been taken back.');
  if (!r.later) throw conflict('WITH_ITS_PAYMENT', 'This credit was used as its payment was recorded, so it goes back with the payment. Undo the payment instead.');
  const locked = await lockedThrough(sql);
  if (locked && r.date <= locked) throw unprocessable('PERIOD_LOCKED', `The books are locked to ${day(locked)}, and this was recorded on ${day(r.date)}. Nothing was changed. The owner can reopen them first.`);
  const entry = await reverseEntry(sql, deps, actor, await ledgerFor(sql, actor.companyId), { entryId: r.entry, date: r.date, sourceId: r.id, documentId: r.invoice_id, memo: `Reversal of credit used on invoice ${r.invoice}: ${reason}` });
  await sql.query(`update receipts set reversed_at = $2::timestamptz, reversed_by = $3::uuid, reversal_reason = $4, reversal_entry_id = $5::uuid where id = $1::uuid`, [r.id, deps.now().toISOString(), actor.userId, reason, entry]);
  await sql.query(
    `update invoices i set status = case when i.gross_minor - i.credited_minor - invoice_settled_minor(i.id) <= 0 then 'paid' when invoice_settled_minor(i.id) > 0 then 'part_paid' else 'issued' end
      where i.id = $1::uuid and i.status not in ('void', 'credited')`, [r.invoice_id]);
  const amount = Number(r.amount);
  await addEvent(sql, actor, 'invoice', r.invoice_id, 'payment_reversed', { detail: { amount, fromCredit: true, reason } });
  await audit(sql, actor, 'client_credit.taken_back', 'receipt', r.id, { invoice: r.invoice, amount, reason, entry });
  return { receiptId: r.id, invoiceId: r.invoice_id, amount };
}

// ------------------------------------------------------------------ refunds

/** The accounts a refund can be paid from: the company's own, in shillings, in use. Paystack's isn't one. */
async function refundAccounts(sql: Sql) {
  const { rows } = await sql.query<{ id: string; kind: string; name: string }>(`select id, kind, name from money_accounts where kind in ('bank', 'mpesa', 'wise') and currency = 'KES' and archived_at is null order by kind, created_at, id`);
  return rows;
}

type RefundState = 'asked' | 'approved' | 'paid' | 'reversed' | 'declined' | 'withdrawn';
interface RefundRow {
  id: string; state: RefundState; amount: string; reason: string; credit_id: string; credit_date: string; client_id: string; client: string; account_id: string; account: string; account_kind: string;
  asked_by: string; asked_name: string | null; asked_at: string; approved_by: string | null; approved_name: string | null; approved_at: string | null; approval_note: string | null; sole_signer: boolean;
  ended_name: string | null; ended_at: string | null; end_note: string | null; paid_by: string | null; paid_name: string | null; paid_on: string | null; reference: string | null; entry: string | null;
  reversed_name: string | null; reversed_at: string | null; reversal_reason: string | null; signature: 'plain' | 'sole' | null; earliest: string | null; lapsed: boolean;
}

async function refundRows(sql: Sql, actor: Actor, o: { id?: string; clientId?: string; state?: 'open' | 'done' }): Promise<RefundRow[]> {
  const { rows } = await sql.query<RefundRow>(
    `select r.id, r.state, r.amount_minor::text as amount, r.reason, r.credit_id, ce.entry_date::text as credit_date, r.client_id, k.name as client, r.money_account_id as account_id, m.name as account, m.kind as account_kind,
            r.asked_by, ua.display_name as asked_name, to_json(r.asked_at)#>>'{}' as asked_at, r.approved_by, up.display_name as approved_name, to_json(r.approved_at)#>>'{}' as approved_at, r.approval_note, r.sole_signer,
            ue.display_name as ended_name, to_json(r.ended_at)#>>'{}' as ended_at, r.end_note, r.paid_by, ud.display_name as paid_name, r.paid_on::text as paid_on, r.reference, r.journal_entry_id as entry,
            ur.display_name as reversed_name, to_json(r.reversed_at)#>>'{}' as reversed_at, r.reversal_reason,
            case when r.state = 'asked' and $1::boolean then refund_signature(r, app_user_id()) end as signature, ((r.approved_at at time zone 'UTC') + interval '3 hours')::date::text as earliest,
            r.state = 'approved' and refund_signature(r, r.approved_by) is distinct from (case when r.sole_signer then 'sole' else 'plain' end) as lapsed
       from refunds r join clients k on k.id = r.client_id join money_accounts m on m.id = r.money_account_id join client_credits c on c.id = r.credit_id join journal_entries ce on ce.id = c.journal_entry_id
       left join users ua on ua.id = r.asked_by left join users up on up.id = r.approved_by left join users ue on ue.id = r.ended_by left join users ud on ud.id = r.paid_by left join users ur on ur.id = r.reversed_by
      where ($2::uuid is null or r.id = $2::uuid) and ($3::uuid is null or r.client_id = $3::uuid)
        and ($4::text is null or ($4 = 'open') = (r.state in ('asked', 'approved')))
      order by case when r.state in ('asked', 'approved') then 0 else 1 end, coalesce(r.reversed_at, r.paid_at, r.ended_at, r.approved_at, r.asked_at) desc, r.id limit ${LIST}`,
    [actor.can('payments', 'approve'), o.id ?? null, o.clientId ?? null, o.state ?? null]);
  return rows;
}

const someone = (name: string | null) => name ?? 'Someone who has left';

/** A refund as the pages draw it, with what this person may do about it now. */
function refundShape(actor: Actor, r: RefundRow) {
  const mine = r.asked_by === actor.userId;
  return {
    id: r.id, state: r.state, amount: Number(r.amount), reason: r.reason, client: { id: r.client_id, name: r.client }, creditDate: r.credit_date, account: { id: r.account_id, name: r.account, kind: r.account_kind },
    asked: { by: someone(r.asked_name), mine, at: r.asked_at },
    approved: r.approved_at ? { by: someone(r.approved_name), at: r.approved_at, note: r.approval_note, alone: r.sole_signer } : null,
    ended: r.ended_at ? { by: someone(r.ended_name), at: r.ended_at, note: r.end_note } : null,
    paid: r.paid_on ? { by: someone(r.paid_name), on: r.paid_on, reference: r.reference, entryId: r.entry } : null,
    reversed: r.reversed_at ? { by: someone(r.reversed_name), at: r.reversed_at, reason: r.reversal_reason } : null,
    /** Whoever approved it may not any more, so it needs approving again before it is paid. */
    lapsed: r.lapsed,
    /** The first day it can be dated: the day it was approved. */
    earliest: r.earliest,
    can: {
      approve: r.signature !== null, /** Approving one's own, because nobody else could: with a reason. */ alone: r.signature === 'sole',
      decline: r.state === 'asked' && !mine && actor.can('payments', 'approve'),
      withdraw: (r.state === 'asked' || r.state === 'approved') && (mine || r.approved_by === actor.userId),
      pay: r.state === 'approved' && actor.can('payments', 'create'),
      takeBack: r.state === 'paid' && actor.can('payments', 'edit') && (r.paid_by !== actor.userId || actor.isOwner),
    },
  };
}

/** Refunds: those that wait (`open`), or those that ended (`done`), newest first. */
export async function listRefunds(sql: Sql, actor: Actor, state: unknown) {
  // Someone who may only approve sees what waits. Asked before anything is said about the request itself.
  if (!(state !== 'done' && actor.can('payments', 'approve'))) assertCan(actor, 'payments', 'view');
  if (state !== 'open' && state !== 'done') throw badRequest('INVALID_STATE', 'state must be open or done');
  return { items: (await refundRows(sql, actor, { state })).map((r) => refundShape(actor, r)) };
}

/** One refund, with the company's lock held and its row for this change alone. */
async function heldRefund(sql: Sql, actor: Actor, id: string): Promise<RefundRow> {
  if (!isUuid(id)) throw notFound('Refund');
  await lockCompany(sql, actor.companyId);
  const row = (await refundRows(sql, actor, { id }))[0];
  if (!row) throw notFound('Refund');
  return row;
}

const answer = async (sql: Sql, actor: Actor, id: string) => refundShape(actor, (await refundRows(sql, actor, { id }))[0]!);
const MOVED: Record<RefundState, string> = {
  asked: 'This refund is waiting to be approved.', approved: 'This refund has been approved, and waits to be paid.', paid: 'This refund has been paid.',
  reversed: 'This refund has been undone.', declined: 'This refund was declined.', withdrawn: 'This refund was withdrawn.',
};
const movedOn = (r: RefundRow) => conflict('MOVED_ON', `${MOVED[r.state]} Nothing was changed.`);

/** Ask for a client's credit, or part of it, to be paid back. It is held from now on, and nothing is in the books. */
export async function askRefund(sql: Sql, deps: Deps, actor: Actor, input: Record<string, unknown>) {
  assertCan(actor, 'payments', 'create');
  const key = keyOf(input.requestKey);
  const amount = assertAmount(input.amount, 'Amount');
  const reason = wordsOf(input.reason, 'Say why the client gets this back, for example “paid the same invoice twice”.');
  if (!isUuid(input.creditId)) throw badRequest('CREDIT_REQUIRED', 'Choose the credit to refund.');
  if (!isUuid(input.accountId)) throw badRequest('ACCOUNT_REQUIRED', 'Choose the account the refund is paid from.');
  await lockCompany(sql, actor.companyId);
  const { rows: before } = await sql.query<{ id: string; same: boolean }>(
    `select id, asked_by = $2::uuid and credit_id = $3::uuid and money_account_id = $4::uuid and amount_minor = $5::bigint and reason = $6 as same from refunds where request_key = $1::uuid`,
    [key, actor.userId, input.creditId, input.accountId, amount, reason]);
  if (before[0]) {
    if (!before[0].same) throw conflict('KEY_USED', 'This request was already used for something else. Open the client again. Nothing was recorded.');
    return { ...(await answer(sql, actor, before[0].id)), replayed: true };
  }
  const { rows } = await sql.query<{ client: string | null; client_id: string | null; left: string; paystack: boolean }>(
    `select k.name as client, c.client_id, credit_left(c.id)::text as left, a.origin = 'paystack' or m.kind = 'paystack' as paystack
       from client_credits c join arrivals a on a.id = c.arrival_id join money_accounts m on m.id = a.money_account_id left join clients k on k.id = c.client_id where c.id = $1::uuid`, [input.creditId]);
  const c = rows[0];
  if (!c || !c.client_id) throw notFound('Credit');
  if (c.paystack) throw conflict('CAME_THROUGH_PAYSTACK', 'This money came through Paystack, so it isn’t paid back by hand: Paystack may have given it back already, and Axyon can’t see that yet. You can still use it on an invoice. Nothing was recorded.');
  if (!(await refundAccounts(sql)).some((x) => x.id === input.accountId)) throw badRequest('INVALID_MONEY_ACCOUNT', 'Choose one of your bank, M-Pesa or Wise accounts in shillings.');
  if (amount > Number(c.left)) throw unprocessable('MORE_THAN_CREDIT', Number(c.left) > 0 ? `${kes(Number(c.left))} of this credit is left. Nothing was recorded.` : 'Nothing is left of this credit. Nothing was recorded.');
  const id = deps.newId();
  await sql.query(`insert into refunds (id, company_id, credit_id, client_id, money_account_id, amount_minor, reason, request_key, asked_by) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::bigint, $7, $8::uuid, $9::uuid)`,
    [id, actor.companyId, input.creditId, c.client_id, input.accountId, amount, reason, key, actor.userId]);
  await audit(sql, actor, 'refund.asked', 'refund', id, { client: c.client, amount, credit: input.creditId, account: input.accountId, reason });
  return { ...(await answer(sql, actor, id)), replayed: false };
}

/** Approve a refund somebody else asked for, or decline it saying why. */
export async function decideRefund(sql: Sql, actor: Actor, id: string, input: Record<string, unknown>) {
  assertCan(actor, 'payments', 'approve');
  if (input.decision !== 'approve' && input.decision !== 'decline') throw badRequest('INVALID_DECISION', 'decision must be approve or decline');
  const note = optionalText(input.note, 500, 'Note');
  const r = await heldRefund(sql, actor, id);
  if (r.state !== 'asked') throw movedOn(r);
  if (input.decision === 'decline') {
    if (r.asked_by === actor.userId) throw forbidden('You asked for this refund. Withdraw it instead.');
    if (!note || note.length < 3) throw badRequest('REASON_REQUIRED', 'Say why it is declined, so whoever asked knows.');
    await sql.query(`update refunds set state = 'declined', end_note = $2 where id = $1::uuid`, [id, note]);
  } else {
    if (!r.signature) {
      throw forbidden(r.asked_by === actor.userId ? 'You asked for this refund, so someone else must approve it.'
        : 'You recorded or decided the payment behind this credit, or it was typed in by hand and the owner approves its refund. Someone else must approve it.');
    }
    if (r.signature === 'sole' && (!note || note.length < 3)) throw badRequest('NOTE_REQUIRED', 'You had a hand in this and nobody else can approve it, so you are approving it alone. Say how you know the client is owed it.');
    await sql.query(`update refunds set state = 'approved', approval_note = $2 where id = $1::uuid`, [id, note]);
  }
  await audit(sql, actor, input.decision === 'approve' ? 'refund.approved' : 'refund.declined', 'refund', id, { client: r.client, amount: Number(r.amount), note, ...(r.signature === 'sole' && input.decision === 'approve' ? { alone: true } : {}) });
  return answer(sql, actor, id);
}

/** Withdraw a refund that isn't paid: whoever asked, or whoever approved it. The credit is free again. */
export async function withdrawRefund(sql: Sql, actor: Actor, id: string, input: Record<string, unknown>) {
  if (!actor.can('payments', 'approve')) assertCan(actor, 'payments', 'create');
  const note = optionalText(input.note, 500, 'Note');
  const r = await heldRefund(sql, actor, id);
  if (r.state !== 'asked' && r.state !== 'approved') throw movedOn(r);
  if (r.asked_by !== actor.userId && r.approved_by !== actor.userId) throw forbidden('Whoever asked for this refund withdraws it, or whoever approved it.');
  await sql.query(`update refunds set state = 'withdrawn', end_note = $2 where id = $1::uuid`, [id, note]);
  await audit(sql, actor, 'refund.withdrawn', 'refund', id, { client: r.client, amount: Number(r.amount), note });
  return answer(sql, actor, id);
}

/**
 * The refund has been paid, from the company's own bank or phone: Dr 2025, Cr the account. If whoever
 * approved it may not any more, it goes back to be approved and nothing is recorded; the answer says so
 * (`lapsed`) rather than failing, because that step is kept.
 */
export async function payRefund(sql: Sql, deps: Deps, actor: Actor, id: string, input: Record<string, unknown>) {
  assertCan(actor, 'payments', 'create');
  const date = assertDate(input.paidOn, 'Date paid');
  const reference = cleanRef(input.reference);
  if (reference.length < 3) throw badRequest('REFERENCE_REQUIRED', 'Enter the bank’s or M-Pesa’s reference for the money you sent.');
  const r = await heldRefund(sql, actor, id);
  if (r.state !== 'approved') throw movedOn(r);
  if (r.lapsed) {
    await sql.query(`update refunds set state = 'asked', approval_note = null where id = $1::uuid`, [id]);
    await audit(sql, actor, 'refund.lapsed', 'refund', id, { client: r.client, amount: Number(r.amount), approvedBy: r.approved_by });
    return { lapsed: true as const, refund: await answer(sql, actor, id) };
  }
  const today = kenyaDate(deps.now());
  if (date > today) throw badRequest('IN_THE_FUTURE', 'That day is still to come. Give the day the money was sent.');
  if (date < r.earliest!) throw unprocessable('BEFORE_APPROVAL', `This refund was approved on ${day(r.earliest!)}, so it can’t have been paid before that day. Nothing was recorded.`);
  const locked = await lockedThrough(sql);
  if (locked && date <= locked) throw unprocessable('PERIOD_LOCKED', `The books are locked to ${day(locked)}. Nothing was recorded. The owner can reopen them first.`);
  const { rows } = await sql.query<{ ledger_account: string; usable: boolean; code: string; used: boolean }>(
    `select m.ledger_account, m.archived_at is null as usable, k.code, exists (select 1 from refunds x where x.money_account_id = r.money_account_id and x.reference = $2 and x.state = 'paid') as used
       from refunds r join money_accounts m on m.id = r.money_account_id join clients k on k.id = r.client_id where r.id = $1::uuid`, [id, reference]);
  const a = rows[0]!;
  if (!a.usable) throw conflict('ACCOUNT_ARCHIVED', `${r.account} is archived, so nothing can go through it. Withdraw this refund and ask again from another account. Nothing was recorded.`);
  if (a.used) throw conflict('REFERENCE_USED', `Reference ${reference} is already on another refund from ${r.account}. Nothing was recorded.`);
  const amount = Number(r.amount);
  const dimensions = { client: a.code };
  const entryId = await postEntry(sql, deps, await ledgerFor(sql, actor.companyId), actor, {
    date, memo: `Refund of a client’s credit, ${reference}`, source: { type: 'refund', id }, preparedBy: actor.userId, ...(r.approved_by !== actor.userId ? { approvedBy: r.approved_by! } : {}),
    lines: [{ account: ACCOUNTS.clientCredits, debit: amount, dimensions }, { account: a.ledger_account, credit: amount, dimensions }],
  });
  await sql.query(`update refunds set state = 'paid', paid_on = $2::date, reference = $3, journal_entry_id = $4::uuid where id = $1::uuid`, [id, date, reference, entryId]);
  await audit(sql, actor, 'refund.paid', 'refund', id, { client: r.client, amount, date, reference, entry: entryId });
  return { lapsed: false as const, refund: await answer(sql, actor, id) };
}

/** Take back a refund that was never paid, or typed wrongly: the client has the credit again. */
export async function takeBackRefund(sql: Sql, deps: Deps, actor: Actor, id: string, input: Record<string, unknown>) {
  assertCan(actor, 'payments', 'edit');
  const reason = wordsOf(input.reason, 'Say why, for example “the bank sent it back”.');
  const r = await heldRefund(sql, actor, id);
  if (r.state !== 'paid') throw movedOn(r);
  if (r.paid_by === actor.userId && !actor.isOwner) throw forbidden('You recorded this refund as paid, so someone else must take it back.');
  const locked = await lockedThrough(sql);
  if (locked && r.paid_on! <= locked) throw unprocessable('PERIOD_LOCKED', `The books are locked to ${day(locked)}, and this refund is dated ${day(r.paid_on!)}. Nothing was changed. The owner can reopen them first.`);
  const entry = await reverseEntry(sql, deps, actor, await ledgerFor(sql, actor.companyId), { entryId: r.entry!, date: r.paid_on!, sourceId: id, memo: `Reversal of refund ${r.reference}: ${reason}` });
  await sql.query(`update refunds set state = 'reversed', reversal_reason = $2, reversal_entry_id = $3::uuid where id = $1::uuid`, [id, reason, entry]);
  await audit(sql, actor, 'refund.taken_back', 'refund', id, { client: r.client, amount: Number(r.amount), reason, entry });
  return answer(sql, actor, id);
}

/** For Home: refunds this person could approve now, those that wait to be paid, and ones they approved that somebody took back this week. */
export async function refundAttention(sql: Sql, actor: Actor): Promise<Record<string, unknown>[]> {
  const approves = actor.can('payments', 'approve');
  const pays = actor.can('payments', 'create');
  if (!approves && !pays) return [];
  const { rows } = await sql.query<{ asks: number; asked: string; pay: number; topay: string; back: number; taken: string }>(
    `select count(*) filter (where x.sign)::int as asks, coalesce(sum(x.amount_minor) filter (where x.sign), 0)::text as asked,
            count(*) filter (where x.state = 'approved')::int as pay, coalesce(sum(x.amount_minor) filter (where x.state = 'approved'), 0)::text as topay,
            count(*) filter (where x.state = 'reversed')::int as back, coalesce(sum(x.amount_minor) filter (where x.state = 'reversed'), 0)::text as taken
       from (select r.state, r.amount_minor, $2::boolean and r.state = 'asked' and refund_signature(r, $1::uuid) is not null as sign from refunds r
              where r.state in ('asked', 'approved') or (r.state = 'reversed' and r.approved_by = $1::uuid and r.reversed_by <> $1::uuid and r.reversed_at > now() - interval '7 days')) x`, [actor.userId, approves]);
  const r = rows[0]!;
  return [
    ...(r.asks > 0 ? [{ kind: 'refunds_to_approve', tone: 'warning', count: r.asks, amount: Number(r.asked) }] : []),
    ...(pays && r.pay > 0 ? [{ kind: 'refunds_to_pay', tone: 'warning', count: r.pay, amount: Number(r.topay) }] : []),
    ...(r.back > 0 ? [{ kind: 'refund_taken_back', tone: 'warning', count: r.back, amount: Number(r.taken) }] : []),
  ];
}

/**
 * Do the books and the credits agree? For each client, what account 2025 holds is what is left of their
 * credits, with what is held for refunds not paid yet. Only for people who see refunds, or it would count too few.
 */
export async function creditsAgainstBooks(sql: Sql, actor: Actor): Promise<{ books: number; credits: number; agree: boolean; clients: string[] } | null> {
  if (!actor.can('payments', 'view')) return null;
  const { rows } = await sql.query<{ client: string; books: string; held: string }>(
    `with books as (
       select coalesce(l.client, '') as client, sum(l.credit_minor - l.debit_minor) as v from journal_lines l join journal_entries e on e.id = l.entry_id
        where l.account_code = '2025' and e.source_type <> 'opening' and (e.reversal_of is null or not exists (select 1 from journal_entries o where o.id = e.reversal_of and o.source_type = 'opening')) group by 1),
     held as (
       select coalesce(k.code, i.client_details->>'code', i.client, '') as client,
              sum(credit_left(c.id) + coalesce((select sum(r.amount_minor) from refunds r where r.credit_id = c.id and r.state in ('asked', 'approved')), 0)) as v
         from client_credits c left join clients k on k.id = c.client_id left join invoices i on i.id = c.invoice_id group by 1)
     select client, coalesce(b.v, 0)::text as books, coalesce(h.v, 0)::text as held from books b full join held h using (client) order by client`);
  const sum = (k: 'books' | 'held') => rows.reduce((t, r) => t + Number(r[k]), 0);
  const differ = rows.filter((r) => r.books !== r.held).map((r) => r.client);
  return { books: sum('books'), credits: sum('held'), agree: differ.length === 0, clients: differ };
}
