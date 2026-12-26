import { createHash } from 'node:crypto';
import { ACCOUNTS } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { addArrivalEvent, allocate, releaseRefs } from './arrivals.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { addEvent } from './documents.js';
import { lockedThrough } from './invoicing.js';
import { assertCan, type Actor } from './permissions.js';
import { OTHER_REASONS, type OtherReason } from './inbox-other.js';
import { reverseEntry } from './reverse-entry.js';
import { isUuid, optionalText } from './validate.js';

// The payments inbox, part 2 (G2-06, migration 0060): taking a decision about a payment back. Nothing is
// deleted. Each entry the decision made is reversed, once, on its own day; a day whose books are locked
// refuses the whole of it. Money a provider or a statement reported goes back to waiting, and is decided
// again; money typed by hand that nobody else reported is reversed, as it always was. Once Paystack has
// paid a payment out, its money has left the Paystack account, so it is parked in 2030 and not put back.
// The database holds every rule here too (guard_arrival, check_decision_whole and the checks beside them).

const kes = (minor: number) => `KES ${Math.floor(minor / 100).toLocaleString('en-KE')}${minor % 100 ? `.${String(minor % 100).padStart(2, '0')}` : ''}`;
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/**
 * The day an entry is taken back: its own, or null when that day's books are locked and it can't be.
 * The one place that decides it. (Open for Ian: "today, by the owner alone" when the day is locked.)
 */
export const undoDate = (entryDate: string, locked: string | null): string | null => (locked && entryDate <= locked ? null : entryDate);

type Goes = 'to_confirm' | 'parked' | 'reversed';
interface Standing {
  id: string; amount: string; state: string; origin: string; ledger_account: string; confirmed_by: string | null; evidenced: boolean; paid_out: boolean;
  decision: string | null; decision_kind: string | null; asker: string | null; waiting: boolean;
}
interface Part { what: 'receipt' | 'credit' | 'share'; id: string; allocation: string | null; kind: string; entry_id: string; entry_date: string; amount: string; tax: string; number: string | null; channel: string | null; reference: string | null; invoice_id: string | null; invoice: string | null; invoice_status: string | null; certificate: boolean; from_credit: boolean; sent: boolean }

async function standing(sql: Sql, id: string): Promise<Standing> {
  if (!isUuid(id)) throw notFound('Payment');
  const { rows } = await sql.query<Standing>(
    `select a.id, a.amount_minor::text as amount, a.state, a.origin, m.ledger_account, a.confirmed_by, arrival_is_evidenced(a.id, a.company_id) as evidenced, arrival_paid_out(a.id, a.company_id) as paid_out,
            d.id as decision, d.kind as decision_kind, (select x.decided_by from arrival_decisions x where x.id = d.about) as asker, (open_ask(a.id, a.company_id)).id is not null as waiting
       from arrivals a join money_accounts m on m.id = a.money_account_id left join lateral standing_decision(a) d on d.id is not null where a.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Payment');
  return rows[0];
}

/** Everything the decision put in the books, in the order it is taken back: credit used on an invoice before the credit itself. */
async function partsOf(sql: Sql, id: string): Promise<Part[]> {
  const { rows } = await sql.query<Part>(
    `with used as (select u.receipt_id from client_credit_uses u join client_credits c on c.id = u.credit_id where c.arrival_id = $1::uuid)
     select 'receipt' as what, r.id, l.id as allocation, 'invoice' as kind, r.journal_entry_id as entry_id, e.entry_date::text as entry_date, r.amount_minor::text as amount, (r.withheld_income_tax_minor + r.withheld_vat_minor)::text as tax,
            r.number, r.channel, r.reference, i.id as invoice_id, i.number as invoice, i.status as invoice_status, exists (select 1 from wht_certificates w where w.receipt_id = r.id) as certificate,
            r.channel = 'credit' as from_credit, exists (select 1 from document_events v where v.doc_type = 'invoice' and v.doc_id = i.id and v.kind = 'shared' and v.at >= r.created_at) as sent, 1 as n, r.created_at as at
       from receipts r join journal_entries e on e.id = r.journal_entry_id join invoices i on i.id = r.invoice_id left join arrival_allocations l on l.receipt_id = r.id
      where r.reversed_at is null and (r.arrival_id = $1::uuid or r.id in (select receipt_id from used))
     union all
     select case when l.credit_id is null then 'share' else 'credit' end, coalesce(l.credit_id, l.id), l.id, l.kind, l.journal_entry_id, e.entry_date::text, l.amount_minor::text, '0', null, null, null, null, null, null, false, false, false, 2, l.created_at
       from arrival_allocations l join journal_entries e on e.id = l.journal_entry_id where l.arrival_id = $1::uuid and l.reversed_at is null and l.kind <> 'invoice'
      order by n, from_credit desc, at, id`, [id]);
  return rows;
}

interface Worked { a: Standing; parts: Part[]; goes: Goes; lines: string[]; stamp: string }

/** What an undo would do now, from Axyon's own records alone; or the refusal, in words. */
async function work(sql: Sql, actor: Actor, id: string): Promise<Worked> {
  const a = await standing(sql, id);
  if (a.waiting) throw conflict('WAITING_FOR_APPROVAL', 'This payment is waiting for a second person. Withdraw that first.');
  if (a.state !== 'confirmed' && a.state !== 'parked') throw conflict('NOT_DECIDED', a.state === 'reversed' ? 'This payment has already been reversed.' : 'There is nothing to undo: this payment is waiting to be decided.');
  if (!a.decision) {
    throw conflict('RECORDED_BY_AXYON', a.state === 'parked' ? 'Paystack has paid this payment out, so it stays parked until you say what it was for.'
      : 'Axyon recorded this payment by itself, against the invoice the client chose to pay, so there is no decision to undo. Your accountant can put it right with a journal.');
  }
  if (a.decision_kind === 'approved' && a.asker === actor.userId && !actor.isOwner) throw new ApiError(403, 'NOT_YOUR_OWN', 'A second person approved this, so you can’t take it back alone. Ask them, or the owner.');
  const goes: Goes = !a.evidenced ? 'reversed' : a.paid_out ? 'parked' : 'to_confirm';
  if (a.state === 'parked' && goes === 'parked') throw conflict('PAID_OUT', 'Paystack has paid this payment out, so it stays parked until you say what it was for.');
  const parts = await partsOf(sql, id);
  const certificate = parts.find((p) => p.certificate);
  if (certificate) throw conflict('CERTIFICATE_RECORDED', `The client’s withholding certificate is recorded against ${certificate.number ?? certificate.invoice}, so this can’t be undone here. Your accountant can put it right with a journal.`);
  // A credit from this payment used by a later decision is that decision's to take back (G2-08).
  const { rows: later } = await sql.query<{ number: string }>(
    `select i.number from client_credit_uses u join client_credits c on c.id = u.credit_id join journal_entries o on o.id = c.journal_entry_id join journal_entries e on e.id = u.journal_entry_id join receipts r on r.id = u.receipt_id join invoices i on i.id = r.invoice_id
      where c.arrival_id = $1::uuid and r.reversed_at is null and e.posted_at <> o.posted_at limit 1`, [id]);
  if (later[0]) throw conflict('CREDIT_USED', `The credit from this payment has been used on ${later[0].number} since. Take that back first.`);
  const { rows: refund } = await sql.query<{ amount: string; paid_on: string | null }>(
    `select r.amount_minor::text as amount, r.paid_on::text as paid_on from refunds r join client_credits c on c.id = r.credit_id where c.arrival_id = $1::uuid and r.state not in ('declined', 'withdrawn', 'reversed') order by r.paid_on nulls last limit 1`, [id]);
  if (refund[0]) {
    throw conflict('CREDIT_REFUNDED', refund[0].paid_on ? `${kes(Number(refund[0].amount))} of the credit from this payment was refunded on ${day(refund[0].paid_on)}. Take that refund back first.`
      : `A refund of ${kes(Number(refund[0].amount))} from this payment’s credit is waiting. Withdraw it first.`);
  }
  const locked = await lockedThrough(sql);
  const shut = parts.find((p) => undoDate(p.entry_date, locked) === null);
  if (shut) throw unprocessable('PERIOD_LOCKED', `The books are locked to ${day(locked!)}, and this was recorded on ${day(shut.entry_date)}. Nothing was changed. The owner can reopen them first.`);

  const amount = Number(a.amount);
  const lines: string[] = [];
  for (const p of parts) {
    if (p.what === 'receipt') lines.push(`${p.invoice} owes ${kes(Number(p.amount) + Number(p.tax))} again.${p.number ? ` Receipt ${p.number} is marked reversed, and its number isn’t used again.${p.sent ? ' The client has been sent this invoice since, so they may have seen it as paid.' : ''}` : ''}`);
    else if (p.what === 'credit' && !parts.some((x) => x.from_credit && Number(x.amount) === Number(p.amount))) lines.push(`${kes(Number(p.amount))} is no longer the client’s credit.`);
    else if (p.what === 'share' && p.kind === 'charge') lines.push(`The bank charge of ${kes(-Number(p.amount))} is taken back.`);
  }
  lines.push(goes === 'to_confirm' ? `${kes(amount)} goes back to the payments waiting to be confirmed. It stays out of the books until you say what it was for.`
    : goes === 'parked' ? `Paystack has paid this money out to you, so ${kes(amount)} stays in the books, parked as money not yet identified, until you say what it was for.`
      : `${kes(amount)} comes out of the books, and its reference can be recorded again.`);
  if (goes === 'to_confirm' && parts.some((p) => p.invoice_id)) lines.push('Until then the client’s link shows the invoice as unpaid.');
  const stamp = createHash('sha256').update(JSON.stringify([a.id, a.decision, goes, amount, parts.map((p) => [p.entry_id, p.entry_date, p.amount, p.tax, p.invoice_id, p.invoice_status])])).digest('hex');
  return { a, parts, goes, lines, stamp };
}

/** What undoing would do, and its stamp. Writes nothing. */
export async function planUndo(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'payments', 'edit');
  const w = await work(sql, actor, id);
  return { arrivalId: w.a.id, goes: w.goes, amount: Number(w.a.amount), lines: w.lines, entries: w.parts.map((p) => ({ date: p.entry_date, invoice: p.invoice, amount: Number(p.amount) })), stamp: w.stamp };
}

function reasonOf(input: { reason?: unknown }): string {
  const reason = optionalText(input?.reason, 500, 'Reason');
  if (!reason || reason.length < 3) throw badRequest('REASON_REQUIRED', 'Say why, for example “put against the wrong invoice”.');
  return reason;
}

/**
 * Undo the decision a payment stands on. One transaction, the company's lock first; what was shown is
 * what is done, or nothing is.
 */
export async function undoArrival(sql: Sql, deps: Deps, actor: Actor, id: string, input: { reason?: unknown; stamp?: unknown }) {
  assertCan(actor, 'payments', 'edit');
  const reason = reasonOf(input);
  if (typeof input.stamp !== 'string' || !/^[0-9a-f]{64}$/.test(input.stamp)) throw badRequest('STAMP_REQUIRED', 'Send the stamp of what was shown.');
  if (!isUuid(id)) throw notFound('Payment');
  await lockCompany(sql, actor.companyId);
  const { rows: held } = await sql.query(`select id from arrivals where id = $1::uuid for update`, [id]);
  if (!held[0]) throw notFound('Payment');
  const w = await work(sql, actor, id);
  if (w.stamp !== input.stamp) {
    throw new ApiError(409, 'CHANGED_LOOK_AGAIN', 'Something changed since you looked. Nothing was undone. Look at it again.', { plan: { arrivalId: w.a.id, goes: w.goes, amount: Number(w.a.amount), lines: w.lines, stamp: w.stamp } });
  }
  const now = deps.now().toISOString();
  const ledger = await ledgerFor(sql, actor.companyId);
  // Money typed by hand goes as it always went, and the database writes the row; the rest says why first.
  if (w.goes !== 'reversed') {
    await sql.query(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1::uuid, $2::uuid, 'undone', $3::uuid, $4, $5::uuid)`, [actor.companyId, id, w.a.decision, reason, actor.userId]);
  }
  for (const p of w.parts) {
    const entry = await reverseEntry(sql, deps, actor, ledger, {
      entryId: p.entry_id, date: p.entry_date, sourceId: p.id, ...(p.invoice_id ? { documentId: p.invoice_id } : {}),
      memo: `Reversal of ${p.number ? `payment ${p.number}` : p.what === 'credit' ? 'a client’s credit' : p.from_credit ? 'credit used' : 'money that arrived'}${p.invoice ? ` for invoice ${p.invoice}` : ''}: ${reason}`,
    });
    if (p.what === 'receipt') {
      await sql.query(`update receipts set reversed_at = $2::timestamptz, reversed_by = $3::uuid, reversal_reason = $4, reversal_entry_id = $5::uuid where id = $1::uuid`, [p.id, now, actor.userId, reason, entry]);
    }
    if (p.allocation) await sql.query(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2::uuid where id = $1::uuid`, [p.allocation, entry]);
  }
  if (w.goes === 'reversed') {
    await sql.query(`update arrivals set state = 'reversed', reversed_by = $2::uuid, reversed_at = $3::timestamptz, updated_at = $3::timestamptz where id = $1::uuid`, [id, actor.userId, now]);
    await releaseRefs(sql, id, actor.userId, now);
  } else {
    await sql.query(`update arrivals set state = $2, updated_at = $3::timestamptz where id = $1::uuid`, [id, w.goes, now]);
  }
  if (w.goes === 'parked') await park(sql, deps, actor, ledger, { arrivalId: id, amount: Number(w.a.amount), date: w.parts.find((p) => p.allocation)!.entry_date, ledgerAccount: w.a.ledger_account });

  // Each invoice owes the money again.
  for (const invoiceId of new Set(w.parts.flatMap((p) => (p.invoice_id ? [p.invoice_id] : [])))) {
    await sql.query(
      `update invoices i set status = case when i.gross_minor - i.credited_minor - invoice_settled_minor(i.id) <= 0 then 'paid' when invoice_settled_minor(i.id) > 0 then 'part_paid' else 'issued' end
        where i.id = $1::uuid and i.status not in ('void', 'credited')`, [invoiceId]);
  }
  for (const p of w.parts.filter((x) => x.what === 'receipt')) {
    await addEvent(sql, actor, 'invoice', p.invoice_id!, 'payment_reversed', { detail: { amount: Number(p.amount), channel: p.channel, reference: p.reference, receiptId: p.id, receipt: p.number, reason } });
    await audit(sql, actor, 'payment.reversed', 'receipt', p.id, { invoice: p.invoice, amount: Number(p.amount), number: p.number, arrival: id, undo: true }, 'payment.reversed');
  }
  await addArrivalEvent(sql, id, w.goes === 'reversed' ? 'reversed' : 'undone', actor.userId, { amount: Number(w.a.amount), goes: w.goes });
  await audit(sql, actor, 'arrival.undone', 'arrival', id, { goes: w.goes, amount: Number(w.a.amount), reason, invoices: w.parts.flatMap((p) => (p.invoice ? [p.invoice] : [])) });
  return { arrivalId: id, state: w.goes };
}

/** The whole payment into 2030, "money received, not yet identified". The arrival is parked already, in this transaction. */
export async function park(sql: Sql, deps: Deps, actor: Actor, ledger: Awaited<ReturnType<typeof ledgerFor>>, p: { arrivalId: string; amount: number; date: string; ledgerAccount: string }): Promise<void> {
  const share = deps.newId();
  const entryId = await postEntry(sql, deps, ledger, actor, {
    date: p.date, memo: 'Money received, not yet identified', source: { type: 'other_receipt', id: share }, preparedBy: actor.userId,
    lines: [{ account: p.ledgerAccount, debit: p.amount }, { account: ACCOUNTS.unidentifiedReceipts, credit: p.amount }],
  });
  await allocate(sql, actor.companyId, p.arrivalId, { id: share, kind: 'unidentified', account: ACCOUNTS.unidentifiedReceipts, amount: p.amount, entryId });
}

/**
 * Open again a payment that was set aside: as another payment's double when it wasn't, or as never paid
 * when it was. Nothing was posted, so nothing is reversed; it waits again. A test payment stays a test.
 */
export async function reopenArrival(sql: Sql, deps: Deps, actor: Actor, id: string, input: { reason?: unknown }) {
  assertCan(actor, 'payments', 'edit');
  const reason = reasonOf(input);
  if (!isUuid(id)) throw notFound('Payment');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ state: string; why: string | null; twin: string | null; twin_waits: boolean; paid_out: boolean; decision: string | null }>(
    `select a.state, a.set_aside_reason as why, a.duplicate_of as twin, coalesce(t.state = 'to_confirm' and t.origin in ('hand', 'paste'), false) as twin_waits,
            exists (select 1 from settlement_charges c join arrival_evidence v on v.attempt_id = c.attempt_id where c.arrival_id = a.duplicate_of and v.arrival_id = a.id) as paid_out,
            (standing_decision(a)).id as decision
       from arrivals a left join arrivals t on t.id = a.duplicate_of where a.id = $1::uuid for update of a`, [id]);
  const a = rows[0];
  if (!a) throw notFound('Payment');
  if (a.state !== 'set_aside') throw conflict('NOT_SET_ASIDE', 'This payment isn’t set aside, so there is nothing to open again.');
  if (a.why === 'test_payment') throw conflict('TEST_PAYMENT', 'This was a test payment. No money moved, so there is nothing to record.');
  if (a.why === 'statement_withdrawn' || a.why === 'matched_elsewhere') throw conflict('LINE_GONE', a.why === 'statement_withdrawn' ? 'The statement that showed this payment was withdrawn. If another one shows it, it waits here again by itself.' : 'The statement line that showed this payment is matched to something else in your books. Unmatch it, under Statements, and it waits here again.');
  if (a.twin_waits) throw conflict('TWIN_WAITING', 'The payment this one was taken for is waiting to be confirmed itself. Decide that one first.');
  if (a.paid_out) throw conflict('PAID_OUT', 'Paystack paid out the payment this one was taken for on this one’s word, so the two stay one payment.');
  await sql.query(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1::uuid, $2::uuid, 'reopened', $3::uuid, $4, $5::uuid)`, [actor.companyId, id, a.decision, reason, actor.userId]);
  await sql.query(`update arrivals set state = 'to_confirm', updated_at = $2::timestamptz where id = $1::uuid`, [id, deps.now().toISOString()]);
  await addArrivalEvent(sql, id, 'undone', actor.userId, { reopened: a.why });
  await audit(sql, actor, 'arrival.reopened', 'arrival', id, { was: a.why, ...(a.twin ? { sameAs: a.twin } : {}), reason });
  return { arrivalId: id, state: 'to_confirm' as const };
}

/** Decided payments of one kind, newest first: what can be opened again, identified or answered. */
export async function listDecided(sql: Sql, actor: Actor, state: unknown) {
  if (state !== 'set_aside' && state !== 'parked' && state !== 'awaiting_approval' && state !== 'without_invoice') throw badRequest('INVALID_STATE', 'state must be set_aside, parked, awaiting_approval or without_invoice');
  // Someone who may only approve sees what waits for them, and nothing else here.
  if (!(state === 'awaiting_approval' && actor.can('payments', 'approve'))) assertCan(actor, 'payments', 'view');
  const { rows } = await sql.query<{
    id: string; amount: string; date: string; account_kind: string; account_name: string; reason: string | null; words: string | null; by: string | null; by_me: boolean; at: string; twin: string | null; twin_receipt: string | null; twin_number: string | null;
    ask: string | null; outcome: string | null; reason_code: string | null; account_code: string | null; account_label: string | null; other_name: string | null; invoice: string | null; charge: string | null; paid_out: boolean; can_reopen: boolean; became: string | null;
  }>(
    `select a.id, a.amount_minor::text as amount, a.arrived_on::text as date, m.kind as account_kind, m.name as account_name, a.set_aside_reason as reason, coalesce(q.words, d.words) as words, u.display_name as by,
            coalesce(q.decided_by, d.decided_by) = app_user_id() as by_me, to_json(coalesce(q.decided_at, d.decided_at))#>>'{}' as at, a.duplicate_of as twin, r.id as twin_receipt, r.number as twin_number,
            q.id as ask, q.outcome, q.reason_code, q.account_code, c.name as account_label, o.name as other_name,
            (select i.number from jsonb_array_elements(q.plan) p join invoices i on i.id = (p->>'invoice')::uuid limit 1) as invoice, (select p->>'amount' from jsonb_array_elements(q.plan) p where p->>'kind' = 'charge' limit 1) as charge,
            (select coalesce('Credit for ' || k.name, case l.kind when 'transfer' then 'Transfer from ' || x.name else x.name end) from arrival_allocations l left join client_credits g on g.id = l.credit_id left join clients k on k.id = g.client_id
               left join accounts x on x.code = l.account_code where l.arrival_id = a.id and l.reversed_at is null order by l.created_at, l.id limit 1) as became,
            arrival_paid_out(a.id, a.company_id) as paid_out, coalesce(a.set_aside_reason, '') not in ('test_payment', 'statement_withdrawn', 'matched_elsewhere') as can_reopen
       from arrivals a join money_accounts m on m.id = a.money_account_id
       left join lateral (select * from open_ask(a.id, a.company_id) x where x.id is not null) q on true
       left join lateral (select * from arrival_decisions x where x.arrival_id = a.id and x.kind <> 'asked' order by x.seq desc limit 1) d on true
       left join users u on u.id = coalesce(q.decided_by, d.decided_by)
       left join accounts c on c.code = q.account_code left join money_accounts o on o.id = q.other_account_id
       left join lateral (select x.id, x.number from receipts x where x.arrival_id = a.duplicate_of and x.reversed_at is null order by x.created_at, x.id limit 1) r on true
      -- Without an invoice: in the books by somebody's decision, as other money, a transfer or a client's credit, so with no receipt to open.
      where case $1 when 'awaiting_approval' then q.id is not null
                    when 'without_invoice' then a.state = 'confirmed' and a.confirmed_by is not null and arrival_is_evidenced(a.id, a.company_id) and not exists (select 1 from arrival_allocations l where l.arrival_id = a.id and l.kind = 'invoice' and l.reversed_at is null)
                    else a.state = $1 end
      order by coalesce(q.decided_at, d.decided_at) desc, a.id limit 200`, [state]);
  return {
    canUndo: actor.can('payments', 'edit'), canApprove: actor.can('payments', 'approve'), canConfirm: actor.can('payments', 'create'),
    items: rows.map((r) => ({
      id: r.id, amount: Number(r.amount), date: r.date, account: { kind: r.account_kind, name: r.account_name }, by: r.by ?? 'Someone who has left', mine: r.by_me, at: r.at, words: r.words, paidOut: r.paid_out, ...(state === 'without_invoice' ? { became: r.became } : {}),
      ...(state === 'set_aside' ? { reason: r.reason, sameAs: r.twin ? { arrivalId: r.twin, receipt: r.twin_receipt ? { id: r.twin_receipt, number: r.twin_number } : null } : null, canReopen: r.can_reopen } : {}),
      ask: r.ask ? { id: r.ask, outcome: r.outcome, reason: r.reason_code, reasonWords: r.reason_code ? OTHER_REASONS[r.reason_code as OtherReason]?.words ?? null : null, account: r.account_code ? { code: r.account_code, name: r.other_name ?? r.account_label } : null, invoice: r.invoice, charge: r.charge ? -Number(r.charge) : null } : null,
    })),
  };
}
