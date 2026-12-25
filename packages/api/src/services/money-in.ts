import type { EntryInput, LineInput } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { addArrivalEvent, reverseReceiptAllocation } from './arrivals.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { addEvent, type ClientOnDocument } from './documents.js';
import { lockedThrough } from './invoicing.js';
import { assertCan, type Actor } from './permissions.js';
import { addDays, isUuid, kenyaDate, optionalText } from './validate.js';

// Money in (H-021, Option B): every payment received, one payment's receipt, and reversing a
// payment recorded by mistake. Recording a payment is recordReceipt in invoicing.ts.

/** The most payments one list request returns, newest first. */
export const PAYMENT_LIST_LIMIT = 2000;

const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

// What came in: each invoice's share of a payment, and what was kept as a client's credit. Credit used
// on an invoice later moves no money, so it is not here: the money was counted when it arrived.
const RECEIVED = `with received as (
  select r.id, 'invoice' as kind, r.number, r.receipt_date, r.channel, r.reference, r.amount_minor, r.withheld_income_tax_minor as wht, r.withheld_vat_minor as whvat, r.match_kind,
         r.invoice_id, null::uuid as client_id, r.created_by, r.created_at, r.reversed_at, r.reversal_reason, r.reversed_by, r.arrival_id
    from receipts r where r.channel <> 'credit'
  union all
  select c.id, 'credit', null, e.entry_date, c.channel, c.reference, c.amount_minor, 0, 0, 'credit', null, c.client_id, c.created_by, c.created_at, null, null, null, c.arrival_id
    from client_credits c join journal_entries e on e.id = c.journal_entry_id)`;

/**
 * Every payment received, newest first, reversed ones included (marked, and left out of the
 * totals). `last30` is what came in over the last 30 days, counted over every payment, never a cut list;
 * `arrivals` is the same 30 days (from..to, both counted) by day and method, for the Arrivals picture.
 */
export async function listPayments(sql: Sql, deps: Deps, actor: Actor, opts: { limit?: number } = {}) {
  assertCan(actor, 'payments', 'view');
  const limit = Math.min(Math.max(Number(opts.limit) || 1000, 1), PAYMENT_LIST_LIMIT);
  const today = kenyaDate(deps.now());
  const { rows } = await sql.query<{
    id: string; kind: 'invoice' | 'credit'; number: string | null; receipt_date: string; channel: string; reference: string | null; amount_minor: string; wht: string; whvat: string;
    match_kind: string; invoice_id: string | null; invoice_number: string | null; client: string; client_code: string | null; client_id: string | null;
    recorded_by: string | null; online: boolean; reversed_at: string | null; reversal_reason: string | null; reversed_by: string | null;
    arrival_id: string | null; arrival_amount: string | null; arrival_parts: number;
  }>(
    `${RECEIVED}
     select r.id, r.kind, r.number, r.receipt_date::text as receipt_date, r.channel, r.reference, r.amount_minor::text as amount_minor,
            r.wht::text as wht, r.whvat::text as whvat, r.match_kind,
            i.id as invoice_id, i.number as invoice_number, coalesce(i.client, k.name, (select x.client from client_credits o join invoices x on x.id = o.invoice_id where o.id = r.id), '') as client, coalesce(i.client_details->>'code', k.code) as client_code, coalesce(i.client_id, k.id) as client_id,
            u.display_name as recorded_by,
            r.kind = 'credit' and r.created_by is null or exists (select 1 from payment_attempts a where a.receipt_id = r.id and a.status = 'succeeded') as online,
            to_json(r.reversed_at)#>>'{}' as reversed_at, r.reversal_reason, ru.display_name as reversed_by,
            -- The arrival it is part of (0027): one transfer that paid several invoices is one arrival.
            r.arrival_id, ar.amount_minor::text as arrival_amount,
            (select count(*)::int from receipts x where x.arrival_id = r.arrival_id and x.reversed_at is null) as arrival_parts
       from received r left join invoices i on i.id = r.invoice_id
       left join clients k on k.id = r.client_id
       left join arrivals ar on ar.id = r.arrival_id
       left join users u on u.id = r.created_by
       left join users ru on ru.id = r.reversed_by
      order by r.receipt_date desc, r.created_at desc, r.id
      limit $1::int`,
    [limit + 1],
  );
  const truncated = rows.length > limit;
  if (truncated) rows.length = limit;
  const { rows: sums } = await sql.query<{ n: number; last30: string }>(
    `${RECEIVED} select count(*)::int as n, coalesce(sum(amount_minor) filter (where reversed_at is null and receipt_date > $1::date), 0)::text as last30 from received`,
    [addDays(today, -30)],
  );
  // The same 30 days by day and method, over every payment (never the cut list), so a picture of
  // them adds up to last30 whatever the list holds.
  const { rows: days } = await sql.query<{ date: string; channel: string; amount: string; n: number }>(
    `${RECEIVED} select receipt_date::text as date, channel, sum(amount_minor)::text as amount, count(*)::int as n from received
      where reversed_at is null and receipt_date > $1::date group by 1, 2 order by 1, 2`,
    [addDays(today, -30)],
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      // `credit`: kept as the client's credit, so it has no invoice and no receipt of its own.
      kind: r.kind,
      number: r.number,
      date: r.receipt_date,
      channel: r.channel,
      reference: r.reference,
      amount: Number(r.amount_minor),
      withheld: Number(r.wht) + Number(r.whvat),
      match: r.match_kind,
      invoice: r.invoice_id ? { id: r.invoice_id, number: r.invoice_number! } : null,
      client: r.client,
      clientCode: r.client_code,
      clientId: r.client_id,
      // Who recorded it: a person, or the provider that confirmed it online.
      recordedBy: r.online ? null : r.recorded_by,
      online: r.online,
      reversed: r.reversed_at ? { at: r.reversed_at, by: r.reversed_by, reason: r.reversal_reason } : null,
      // The money this row is part of: its whole amount, and how many invoices it paid.
      arrival: r.arrival_id ? { id: r.arrival_id, amount: Number(r.arrival_amount), invoices: r.arrival_parts } : null,
    })),
    total: sums[0]!.n,
    truncated,
    last30: Number(sums[0]!.last30),
    asOf: today,
    arrivals: {
      from: addDays(today, -29),
      to: today,
      byDay: days.map((d) => ({ date: d.date, channel: d.channel, amount: Number(d.amount), count: d.n })),
    },
  };
}

interface ReceiptRow {
  id: string; number: string | null; receipt_date: string; channel: string; reference: string | null; amount_minor: string; wht: string; whvat: string;
  match_kind: string; journal_entry_id: string; created_at: string; recorded_by: string | null;
  issuer_details: Record<string, string | null> | null; letterhead_id: string | null;
  reversed_at: string | null; reversal_reason: string | null; reversed_by: string | null; reversal_entry_id: string | null;
  invoice_id: string; invoice_number: string; invoice_status: string; issue_date: string; due_date: string; gross_minor: string; client: string;
  client_details: ClientOnDocument | null; invoice_issuer: Record<string, string | null> | null; invoice_letterhead: string | null;
  online: boolean; certificate: boolean; arrival_id: string | null;
  /** Paystack's fee on the whole payment, once it is known; and the day it was paid out to the company. */
  paystack_fee: string | null; paid_out_on: string | null; paid_out_to: string | null;
  /** A provider reported this money, whatever way it was recorded; and part of it is held as the client's credit. */
  reported: boolean; part_credit: boolean;
}

async function receiptRow(sql: Sql, id: string, forUpdate = false): Promise<ReceiptRow> {
  if (!isUuid(id)) throw notFound('Payment');
  const { rows } = await sql.query<ReceiptRow>(
    `select r.id, r.number, r.receipt_date::text as receipt_date, r.channel, r.reference, r.amount_minor::text as amount_minor,
            r.withheld_income_tax_minor::text as wht, r.withheld_vat_minor::text as whvat, r.match_kind, r.journal_entry_id, to_json(r.created_at)#>>'{}' as created_at,
            u.display_name as recorded_by, r.issuer_details, r.letterhead_id,
            to_json(r.reversed_at)#>>'{}' as reversed_at, r.reversal_reason, ru.display_name as reversed_by, r.reversal_entry_id,
            i.id as invoice_id, i.number as invoice_number, i.status as invoice_status, i.issue_date::text as issue_date, i.due_date::text as due_date,
            i.gross_minor::text as gross_minor, i.client, i.client_details, i.issuer_details as invoice_issuer, i.letterhead_id as invoice_letterhead,
            exists (select 1 from payment_attempts a where a.receipt_id = r.id and a.status = 'succeeded') as online,
            exists (select 1 from wht_certificates w where w.receipt_id = r.id) as certificate, r.arrival_id,
            coalesce(c.fee_minor::text, (select f.fee_minor::text from arrival_evidence x join paystack_figures f on f.attempt_id = x.attempt_id and f.company_id = x.company_id
                                          where x.arrival_id = r.arrival_id and x.kind = 'provider' limit 1)) as paystack_fee,
            s.settled_on::text as paid_out_on, pm.name as paid_out_to,
            coalesce((select a.origin not in ('hand', 'paste') or arrival_is_evidenced(a.id, a.company_id) from arrivals a where a.id = r.arrival_id), false) as reported,
            exists (select 1 from arrival_allocations l where l.arrival_id = r.arrival_id and l.kind = 'client_credit') as part_credit
       from receipts r join invoices i on i.id = r.invoice_id
       left join settlement_charges c on c.arrival_id = r.arrival_id
       left join provider_settlements s on s.id = c.settlement_id
       left join money_accounts pm on pm.id = s.payout_account_id
       left join users u on u.id = r.created_by
       left join users ru on ru.id = r.reversed_by
      where r.id = $1::uuid${forUpdate ? ' for update of r' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('Payment');
  return rows[0];
}

/** Why a payment can't be reversed, in words, or null if it can. The same checks reversePayment makes. */
function reversalBlock(r: ReceiptRow, locked: string | null): { code: string; message: string } | null {
  if (r.reversed_at) return { code: 'ALREADY_REVERSED', message: 'This payment has already been reversed.' };
  if (r.channel === 'credit') {
    return { code: 'FROM_CREDIT', message: 'This is the client’s credit used on the invoice, not a payment. It can’t be taken back here yet.' };
  }
  if (r.online || r.reported) {
    return { code: 'PAID_ONLINE', message: 'This payment was confirmed by Paystack or M-Pesa, so it can’t be reversed here: the money would have to be refunded, which Axyon can’t do yet.' };
  }
  if (r.paid_out_on) {
    return { code: 'PAID_OUT', message: `Paystack paid this out to ${r.paid_out_to ?? 'your account'} on ${day(r.paid_out_on)}, so it can’t be reversed here.` };
  }
  if (r.part_credit) {
    return { code: 'PART_HELD_AS_CREDIT', message: 'Part of this payment is held as the client’s credit, so it can’t be reversed here yet.' };
  }
  if (r.certificate) {
    return { code: 'CERTIFICATE_RECORDED', message: 'The client’s withholding certificate is recorded against this payment, so it can’t be reversed here. Your accountant can put it right with a journal.' };
  }
  if (locked && r.receipt_date <= locked) {
    return { code: 'PERIOD_LOCKED', message: `The books are locked to ${day(locked)}, and this payment is dated ${day(r.receipt_date)}. The owner can reopen them first.` };
  }
  return null;
}

/** One payment, with what its receipt prints: the client and company as they were, and the invoice it settled. */
export async function getReceipt(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'payments', 'view');
  const r = await receiptRow(sql, id);
  // What the invoice still owed once this payment was in: payments and credit notes up to it.
  const { rows: before } = await sql.query<{ settled: string }>(
    `select ((select coalesce(sum(amount_minor + withheld_income_tax_minor + withheld_vat_minor), 0) from receipts
               where invoice_id = $1::uuid and reversed_at is null and (created_at, id) <= ($2::timestamptz, $3::uuid))
           + (select coalesce(sum(gross_minor), 0) from credit_notes where invoice_id = $1::uuid and created_at <= $2::timestamptz))::text as settled`,
    [r.invoice_id, r.created_at, r.id],
  );
  const issuer = r.issuer_details ?? r.invoice_issuer;
  // Receipts from before receipts kept their own design print on the invoice's.
  const letterheadId = r.issuer_details ? r.letterhead_id : r.invoice_letterhead;
  let letterhead = null;
  if (letterheadId) {
    const { rows: lh } = await sql.query<{ id: string; version: number; margins: unknown; has_next: boolean }>(
      `select id, version, margins, next_hash is not null as has_next from letterheads where id = $1::uuid`,
      [letterheadId],
    );
    if (lh[0]) letterhead = { id: lh[0].id, version: lh[0].version, margins: lh[0].margins, hasNext: lh[0].has_next };
  }
  const block = reversalBlock(r, await lockedThrough(sql));
  const amount = Number(r.amount_minor);
  const withheldIncomeTax = Number(r.wht);
  const withheldVat = Number(r.whvat);
  const gross = Number(r.gross_minor);
  return {
    id: r.id,
    number: r.number,
    date: r.receipt_date,
    channel: r.channel,
    reference: r.reference,
    amount,
    withheldIncomeTax,
    withheldVat,
    match: r.match_kind,
    recordedAt: r.created_at,
    recordedBy: r.online ? null : r.recorded_by,
    online: r.online,
    invoice: { id: r.invoice_id, number: r.invoice_number, issueDate: r.issue_date, dueDate: r.due_date, gross, status: r.invoice_status },
    client: r.client,
    clientDetails: r.client_details,
    issuer,
    letterhead,
    balanceAfter: r.reversed_at ? null : Math.max(0, gross - Number(before[0]!.settled)),
    reversed: r.reversed_at ? { at: r.reversed_at, by: r.reversed_by, reason: r.reversal_reason, entryId: r.reversal_entry_id } : null,
    journalEntryId: r.journal_entry_id,
    arrivalId: r.arrival_id,
    // What Paystack kept (for the whole payment, which may have paid other invoices too), and when it paid the rest out.
    paystack: r.channel === 'paystack' ? { fee: r.paystack_fee === null ? null : Number(r.paystack_fee), paidOutOn: r.paid_out_on, paidOutTo: r.paid_out_to } : null,
    // Whether it could be reversed, and if not, why; `canReverse` is whether this person may.
    reversible: block ? { ok: false, code: block.code, why: block.message } : { ok: true },
    canReverse: actor.can('payments', 'edit'),
  };
}

/**
 * Reverse a payment recorded by mistake (H-021 gap 2). Nothing is deleted: a reversing journal entry,
 * the mirror of the payment's, is posted on the payment's own date; the payment is marked reversed
 * with who, when and why; the invoice owes that amount again; and its reference can be recorded again.
 * Refused for a payment confirmed online (that needs a refund), one with a withholding certificate
 * recorded against it, and one dated in a locked period.
 */
export async function reversePayment(sql: Sql, deps: Deps, actor: Actor, id: string, input: { reason?: unknown }) {
  assertCan(actor, 'payments', 'edit');
  if (!isUuid(id)) throw notFound('Payment');
  const reason = optionalText(input?.reason, 500, 'Reason');
  if (!reason || reason.length < 3) throw badRequest('REASON_REQUIRED', 'Say why this payment is being reversed, for example “amount typed wrongly”.');

  await lockCompany(sql, actor.companyId);
  const r = await receiptRow(sql, id, true);
  const block = reversalBlock(r, await lockedThrough(sql));
  if (block) {
    if (block.code === 'PERIOD_LOCKED') throw unprocessable(block.code, `${block.message} Nothing was changed.`);
    throw conflict(block.code, `${block.message} Nothing was changed.`);
  }

  const { rows: lines } = await sql.query<{ account_code: string; debit_minor: string; credit_minor: string; division: string | null; client: string | null; project: string | null; service: string | null; person: string | null; cost_centre: string | null }>(
    `select account_code, debit_minor::text as debit_minor, credit_minor::text as credit_minor, division, client, project, service, person, cost_centre
       from journal_lines where entry_id = $1::uuid order by line_no`,
    [r.journal_entry_id],
  );
  const mirror: LineInput[] = lines.map((l) => ({
    account: l.account_code,
    // The mirror image: what was debited is credited, and the other way round.
    ...(Number(l.debit_minor) > 0 ? { credit: Number(l.debit_minor) } : { debit: Number(l.credit_minor) }),
    dimensions: {
      ...(l.division ? { division: l.division } : {}),
      ...(l.client ? { client: l.client } : {}),
      ...(l.project ? { project: l.project } : {}),
      ...(l.service ? { service: l.service } : {}),
      ...(l.person ? { person: l.person } : {}),
      ...(l.cost_centre ? { costCentre: l.cost_centre } : {}),
    },
  }));
  const label = r.number ?? `${r.channel} ${r.reference ?? ''}`.trim();
  const entry: EntryInput = {
    date: r.receipt_date,
    memo: `Reversal of payment ${label} for invoice ${r.invoice_number}: ${reason}`.slice(0, 500),
    lines: mirror,
    source: { type: 'reversal', id: r.id, documentId: r.invoice_id },
    preparedBy: actor.userId,
  };
  const ledger = await ledgerFor(sql, actor.companyId);
  const entryId = await postEntry(sql, deps, ledger, actor, entry, { reversalOf: r.journal_entry_id });
  await sql.query(
    `update receipts set reversed_at = $2::timestamptz, reversed_by = $3::uuid, reversal_reason = $4, reversal_entry_id = $5::uuid where id = $1::uuid`,
    [r.id, deps.now().toISOString(), actor.userId, reason, entryId],
  );
  // The arrival behind it: this part is taken back; if it paid nothing else, the arrival is reversed
  // and its references are free again. The database refuses this for money a provider reported.
  const undone = await reverseReceiptAllocation(sql, deps, actor.userId, r.id, Number(r.amount_minor), entryId);
  if (undone.arrivalId) await addArrivalEvent(sql, undone.arrivalId, 'reversed', actor.userId, { receipt: r.number, amount: Number(r.amount_minor), whole: undone.reversed });

  // The invoice owes the payment again: unpaid, or part paid if other payments remain.
  const { rows: inv } = await sql.query<{ gross: string; credited: string; settled: string; live: number }>(
    `select i.gross_minor::text as gross, i.credited_minor::text as credited,
            coalesce((select sum(amount_minor + withheld_income_tax_minor + withheld_vat_minor) from receipts where invoice_id = i.id and reversed_at is null), 0)::text as settled,
            (select count(*)::int from receipts where invoice_id = i.id and reversed_at is null) as live
       from invoices i where i.id = $1::uuid`,
    [r.invoice_id],
  );
  const v = inv[0]!;
  const outstanding = Number(v.gross) - Number(v.credited) - Number(v.settled);
  if (r.invoice_status !== 'void' && r.invoice_status !== 'credited') {
    const status = outstanding <= 0 ? 'paid' : v.live > 0 ? 'part_paid' : 'issued';
    await sql.query(`update invoices set status = $2 where id = $1::uuid`, [r.invoice_id, status]);
  }
  const amount = Number(r.amount_minor);
  await addEvent(sql, actor, 'invoice', r.invoice_id, 'payment_reversed', { detail: { amount, channel: r.channel, reference: r.reference, receiptId: r.id, receipt: r.number, reason } });
  await audit(sql, actor, 'payment.reversed', 'receipt', r.id,
    { invoice: r.invoice_number, client: r.client, amount, channel: r.channel, reference: r.reference, number: r.number, reason, entry: entryId },
    'payment.reversed');
  return getReceipt(sql, actor, r.id);
}
