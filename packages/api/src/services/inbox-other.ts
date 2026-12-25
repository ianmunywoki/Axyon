import { planArrival, receiptEntry, type Channel, type EntryInput, type Invoice, type ReceiptMatch } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { addArrivalEvent, allocate } from './arrivals.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { activeLetterheadId, addEvent, issuerSnapshot, nextNumber, ruleDate } from './documents.js';
import { arrivalRow, assertNotInBooks, dayToPost, kes, day, leaveParked, stampOf, type ArrivalRow, type InvoiceRow } from './inbox.js';
import { approvalLimit } from './limits.js';
import { assertCan, type Actor } from './permissions.js';
import { isUuid, optionalText } from './validate.js';

// The payments inbox, part 2 (G2-06, migration 0060): money that came through no client's payment link
// (a statement line, a Wise credit, a charge Axyon did not start), and what is asked of a second person.
// What is chosen is written down first, as an ask. When it needs nobody else it is done at once; when it
// does it waits, and whoever approves it approves exactly that: everything is worked out again, and a
// plan that would come out differently is refused. The database holds each rule here too.

/** Other money in: the reasons there are, and the account each goes to. The same list as money_in_account (0060). */
export const OTHER_REASONS = {
  interest: { account: '4500', words: 'Interest from the bank', second: false },
  director: { account: '2400', words: 'Money from a director', second: true },
  loan: { account: '2300', words: 'A loan received', second: true },
  share_capital: { account: '3000', words: 'Share capital paid in', second: true },
  supplier_refund: { account: null, words: 'A refund from a supplier', second: false },
  kra_refund: { account: null, words: 'A refund from KRA', second: true },
  other_income: { account: '4590', words: 'Other income', second: false },
} as const;
export type OtherReason = keyof typeof OTHER_REASONS;
/** The most a bank's charge may be of what the invoice owed, whoever approves it. A ceiling, for Ian to set. */
export const CHARGE_CEILING = 0.1;
/** The part of a payment above which a charge needs a second person, whatever the limit. */
const CHARGE_SHARE = 0.01;
const BANK_CHARGES = '6310';

export type OpenOutcome = 'other' | 'transfer' | 'bank_charge';
export interface OpenChoice { reason: string | null; account: string | null; otherAccountId: string | null; invoiceIds: string[] }
export interface PlanPart { kind: 'other' | 'transfer' | 'invoice' | 'charge'; account: string; amount: number; invoice?: string }
export interface OpenWork { outcome: OpenOutcome; reason: OtherReason | null; account: string | null; otherAccountId: string | null; parts: PlanPart[]; invoice: InvoiceRow | null; charge: number; second: boolean; postedOn: string; lines: string[]; stamp: string }

/** What one of these would do now, from Axyon's own records alone. */
export async function workOpen(sql: Sql, deps: Deps, a: ArrivalRow, outcome: OpenOutcome, c: OpenChoice, lock: boolean, invoicesOf: (ids: string[], lock: boolean) => Promise<InvoiceRow[]>): Promise<OpenWork> {
  if (!a.open_money) throw unprocessable('CLIENTS_MONEY', a.payer ? `This money came from ${a.payer}, through the payment link of ${a.invoice_number}, so it is theirs. Put it against an invoice, or keep it as their credit.` : 'This money came from a client, so it is theirs. Put it against an invoice, or keep it as their credit.');
  const amount = Number(a.amount);
  const postedOn = await dayToPost(sql, deps, a);
  const arrived = `${kes(amount)} arrived in ${a.account_name} on ${day(a.arrived_on)}.${postedOn === a.arrived_on ? '' : ` It is recorded on ${day(postedOn)}.`}`;
  const base = { outcome, reason: null, account: null, otherAccountId: null, invoice: null, charge: 0, postedOn };

  if (outcome === 'other') {
    const reason = c.reason as OtherReason;
    if (!Object.hasOwn(OTHER_REASONS, String(reason))) throw badRequest('REASON_REQUIRED', 'Choose what the money was: a reason from the list.');
    const { rows } = await sql.query<{ code: string; name: string }>(`select a.code, a.name from accounts a where a.code = money_in_account($1, $2)`, [reason, c.account]);
    if (!rows[0]) throw badRequest('ACCOUNT_REQUIRED', reason === 'supplier_refund' ? 'Choose the expense account the refund belongs to.' : reason === 'kra_refund' ? 'Choose which tax KRA refunded.' : 'That reason’s account isn’t in your chart of accounts.');
    const account = rows[0];
    const parts: PlanPart[] = [{ kind: 'other', account: account.code, amount }];
    const second = OTHER_REASONS[reason].second || amount >= (await approvalLimit(sql, 'journal'));
    return {
      ...base, reason, account: account.code, parts, second,
      lines: [arrived, `It goes to ${account.name} (${account.code}).`, 'If this money includes VAT, ask your accountant: Axyon books none here.'],
      stamp: stampOf([a.id, amount, a.account_id, postedOn, outcome, reason, account.code]),
    };
  }

  if (outcome === 'transfer') {
    const { rows } = c.otherAccountId ? await sql.query<{ id: string; name: string; kind: string; code: string; currency: string; archived: boolean }>(
      `select id, name, kind, ledger_account as code, currency, archived_at is not null as archived from money_accounts where id = $1::uuid`, [c.otherAccountId]) : { rows: [] };
    const from = rows[0];
    if (!from || from.id === a.account_id || from.archived) throw badRequest('ACCOUNT_REQUIRED', 'Choose which of your other accounts the money came from.');
    if (from.kind === 'paystack') throw unprocessable('PAYSTACK_PAYOUT', 'What Paystack pays out is recorded with its fees under Paystack payouts, so it isn’t a transfer here.');
    if (from.currency !== 'KES') throw unprocessable('NOT_KES', `${from.name} isn’t in Kenya shillings, so a transfer from it can’t be recorded here yet.`);
    return {
      ...base, account: from.code, otherAccountId: from.id, parts: [{ kind: 'transfer', account: from.code, amount }], second: true,
      lines: [arrived, `It came out of ${from.name}. No income is recorded: the money moved between your own accounts.`],
      stamp: stampOf([a.id, amount, a.account_id, postedOn, outcome, from.id, from.code]),
    };
  }

  // The bank kept a charge out of what a client paid.
  if (a.account_kind !== 'bank' && a.account_kind !== 'wise') throw unprocessable('NOT_A_BANK', 'Only a bank or Wise keeps a charge out of a payment.');
  if (c.invoiceIds.length !== 1) throw badRequest('INVOICES_REQUIRED', 'Choose the one invoice this pays.');
  const [i] = await invoicesOf(c.invoiceIds, lock);
  if (!i) throw notFound('Invoice');
  if (i.status === 'void' || i.status === 'credited') throw conflict('INVOICE_CREDITED', `${i.number} is no longer owed. Nothing was recorded.`);
  if (i.currency !== 'KES') throw unprocessable('NOT_KES', `${i.number} is not in Kenya shillings, so it can’t be paid here yet.`);
  if (!i.client_id) throw unprocessable('NO_CLIENT', `${i.number} isn’t linked to a client. Nothing was recorded.`);
  if (postedOn < i.issue_date) throw unprocessable('BEFORE_INVOICE', `The money came before ${i.number} was issued. Put it against the invoice without the charge.`);
  const owed = Number(i.gross) - Number(i.settled);
  const charge = owed - amount;
  if (charge <= 0) throw conflict('NOTHING_SHORT', `${kes(amount)} covers what ${i.number} owes, so no charge was kept. Put it against the invoice.`);
  if (charge > owed * CHARGE_CEILING) throw unprocessable('CHARGE_TOO_HIGH', `${kes(charge)} is more than a tenth of what ${i.number} owes, which is too much for a bank’s charge. Record what arrived as a part payment.`);
  const plan = planArrival({ amount, arrivedOn: a.arrived_on, invoices: [{ id: i.id, number: i.number, issueDate: i.issue_date, ruleDate: ruleDate(i.issue_date), net: Number(i.net), vat: Number(i.vat), gross: Number(i.gross), outstanding: owed }] });
  if (plan.ok && plan.shares[0]!.withheldIncomeTax + plan.shares[0]!.withheldVat > 0) {
    throw unprocessable('TAX_NOT_CHARGE', `${kes(charge)} is exactly the tax the client may keep back, not a bank charge. Put the money against ${i.number}, and Axyon records the tax credit.`);
  }
  return {
    ...base, invoice: i, charge, second: charge > (await approvalLimit(sql, 'bank_charge_kept')) || charge > amount * CHARGE_SHARE,
    parts: [{ kind: 'invoice', account: '1100', amount: owed, invoice: i.id }, { kind: 'charge', account: BANK_CHARGES, amount: -charge }],
    lines: [arrived, `${i.number} is then paid in full: ${kes(owed)}.`, `The ${kes(charge)} that is missing is recorded as a bank charge, which ${a.account_name} kept.`],
    stamp: stampOf([a.id, amount, a.account_id, postedOn, outcome, i.id, i.status, i.gross, i.credited, i.settled, i.client_id]),
  };
}

/** Post what was asked: in the asker's name, and the approver's where there is one. The arrival is confirmed already, in this transaction. */
export async function postOpen(sql: Sql, deps: Deps, actor: Actor, a: ArrivalRow, w: OpenWork, asker: string): Promise<void> {
  const ledger = await ledgerFor(sql, actor.companyId);
  const names = { preparedBy: asker, ...(asker === actor.userId ? {} : { approvedBy: actor.userId }) };
  const share = async (kind: 'other' | 'transfer' | 'charge', account: string, amount: number, memo: string) => {
    const id = deps.newId();
    const money = { account: a.ledger_account, ...(amount > 0 ? { debit: amount } : { credit: -amount }) };
    const against = { account, ...(amount > 0 ? { credit: amount } : { debit: -amount }) };
    const entry: EntryInput = { date: w.postedOn, memo, source: { type: 'other_receipt', id }, ...names, lines: amount > 0 ? [money, against] : [against, money] };
    await allocate(sql, actor.companyId, a.id, { id, kind, account, amount, entryId: await postEntry(sql, deps, ledger, actor, entry) });
  };
  if (w.outcome === 'other') return share('other', w.account!, Number(a.amount), OTHER_REASONS[w.reason!].words);
  if (w.outcome === 'transfer') return share('transfer', w.account!, Number(a.amount), 'Transfer between our own accounts');

  const i = w.invoice!;
  const receiptId = deps.newId();
  const paid = w.parts[0]!.amount;
  const channel = a.account_kind as Channel;
  const invoice: Invoice = { id: i.id, number: i.number, date: ruleDate(i.issue_date), client: i.code, lines: i.lines, preparedBy: i.created_by };
  const entryId = await postEntry(sql, deps, ledger, actor, {
    ...receiptEntry({ id: receiptId, date: w.postedOn, channel, amount: paid, cashAccount: a.ledger_account, preparedBy: asker }, invoice, { kind: 'full', withheldIncomeTax: 0, withheldVat: 0 } as ReceiptMatch), ...names });
  const number = await nextNumber(sql, 'receipts', 'RCT', w.postedOn);
  await sql.query(
    `insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, number, issuer_details, letterhead_id, arrival_id)
     values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, $6, $7::bigint, 0, 0, 'full', $8::uuid, $9::uuid, $10, $11::jsonb, $12::uuid, $13::uuid)`,
    [receiptId, actor.companyId, i.id, w.postedOn, channel, a.reference?.toUpperCase() ?? null, paid, entryId, asker, number, JSON.stringify(await issuerSnapshot(sql)), await activeLetterheadId(sql), a.id]);
  await allocate(sql, actor.companyId, a.id, { kind: 'invoice', receiptId, amount: paid, entryId });
  await sql.query(`update invoices set status = 'paid' where id = $1::uuid`, [i.id]);
  await addEvent(sql, actor, 'invoice', i.id, 'paid', { detail: { amount: paid, channel, receiptId, receipt: number, bankCharge: w.charge } });
  await audit(sql, actor, 'payment.recorded', 'receipt', receiptId, { invoice: i.number, client: i.client, amount: paid, channel, number, arrival: a.id, bankCharge: w.charge }, 'payment.received');
  await share('charge', BANK_CHARGES, -w.charge, `Bank charge kept from the payment of ${i.number}`);
}

/** Write what was chosen. `waits`: it needs a second person, so its key is spent on the ask itself. */
export async function writeAsk(sql: Sql, actor: Actor, a: ArrivalRow, w: OpenWork, o: { words: string | null; key: string; digest: Buffer; waits: boolean }): Promise<string> {
  const { rows } = await sql.query<{ id: string }>(
    `insert into arrival_decisions (company_id, arrival_id, kind, outcome, reason_code, account_code, other_account_id, words, plan, stamp, key, digest, decided_by)
     values ($1::uuid, $2::uuid, 'asked', $3, $4, $5, $6::uuid, $7, $8::jsonb, $9, $10::uuid, $11::bytea, $12::uuid) returning id`,
    [actor.companyId, a.id, w.outcome, w.reason, w.account, w.otherAccountId, o.words, JSON.stringify(w.parts), w.stamp, o.waits ? o.key : null, o.waits ? o.digest : null, actor.userId]);
  return rows[0]!.id;
}

interface Ask { id: string; arrival_id: string; outcome: OpenOutcome; reason_code: string | null; account_code: string | null; other_account_id: string | null; plan: PlanPart[]; stamp: string; decided_by: string; asker: string | null }
/** The ask that waits on this payment, after the company's lock; and the payment as it stands. */
async function asked(sql: Sql, actor: Actor, id: string, askId: unknown): Promise<{ ask: Ask; a: ArrivalRow }> {
  if (!isUuid(id)) throw notFound('Payment');
  await lockCompany(sql, actor.companyId);
  const { rows: held } = await sql.query(`select id from arrivals where id = $1::uuid for update`, [id]);
  if (!held[0]) throw notFound('Payment');
  const { rows } = await sql.query<Ask>(`select q.*, u.display_name as asker from open_ask($1::uuid, $2::uuid) q left join users u on u.id = q.decided_by where q.id is not null`, [id, actor.companyId]);
  if (!rows[0]) throw conflict('NOTHING_WAITING', 'Nothing is waiting for an answer here. It may have been answered already.');
  if (!isUuid(askId) || rows[0].id !== String(askId).toLowerCase()) throw conflict('CHANGED_LOOK_AGAIN', 'Something else is waiting here now. Look at it again. Nothing was changed.');
  return { ask: rows[0], a: await arrivalRow(sql, id) };
}

/** A second person approves what was asked, exactly, or declines it with a reason. Never one's own. */
export async function decideAsk(sql: Sql, deps: Deps, actor: Actor, id: string, input: { approve?: unknown; note?: unknown; askId?: unknown; requestKey?: unknown }) {
  assertCan(actor, 'payments', 'approve');
  if (typeof input?.approve !== 'boolean') throw badRequest('INVALID_DECISION', 'Approve or decline');
  const note = optionalText(input.note, 500, 'Note');
  if (!input.approve && (!note || note.length < 3)) throw badRequest('REASON_REQUIRED', 'Say why you are declining it, so the person who asked knows.');
  if (input.approve && !isUuid(input.requestKey)) throw badRequest('REQUEST_KEY_REQUIRED', 'Each decision needs a one-time key (requestKey, a UUID), so sending it twice records it once.');
  const { ask, a } = await asked(sql, actor, id, input.askId);
  if (ask.decided_by === actor.userId) throw forbidden('You asked for this, so someone else must answer it.');
  const now = deps.now().toISOString();
  if (!input.approve) {
    await sql.query(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1::uuid, $2::uuid, 'declined', $3::uuid, $4, $5::uuid)`, [actor.companyId, a.id, ask.id, note, actor.userId]);
    if (a.state === 'awaiting_approval') await sql.query(`update arrivals set state = 'to_confirm', updated_at = $2::timestamptz where id = $1::uuid`, [a.id, now]);
    await addArrivalEvent(sql, a.id, 'declined', actor.userId, { outcome: ask.outcome });
    await audit(sql, actor, 'arrival.declined', 'arrival', a.id, { outcome: ask.outcome, amount: Number(a.amount), askedBy: ask.decided_by, note });
    return { arrivalId: a.id, state: a.state === 'parked' ? 'parked' : 'to_confirm' };
  }
  await assertNotInBooks(sql, a);
  const { rows: still } = await sql.query<{ ok: boolean }>(`select member_can($1::uuid, $2::uuid, 'payments', 'create') as ok`, [actor.companyId, ask.decided_by]);
  if (!still[0]!.ok) throw conflict('ASKER_GONE', `${ask.asker ?? 'The person who asked'} may no longer record payments, so this can’t be done in their name. Decline it, and somebody else can ask.`);
  const invoice = ask.plan.find((p) => p.kind === 'invoice')?.invoice;
  const w = await workOpen(sql, deps, a, ask.outcome, { reason: ask.reason_code, account: ask.account_code, otherAccountId: ask.other_account_id, invoiceIds: invoice ? [invoice] : [] }, true, (ids, lock) => invoiceRows(sql, ids, lock));
  if (w.stamp !== ask.stamp) throw conflict('CHANGED_LOOK_AGAIN', 'Something changed since this was asked: another payment, a credit note, or the books’ lock. Nothing was recorded. Decline it, and it can be asked again.');
  await sql.query(
    `update arrivals set state = 'confirmed', client_id = $2::uuid, confirmed_at = now(), confirm_key = $3::uuid, confirm_digest = sha256(convert_to($4, 'UTF8')), updated_at = $5::timestamptz where id = $1::uuid`,
    [a.id, w.invoice?.client_id ?? null, String(input.requestKey).toLowerCase(), `approved:${ask.id}:${actor.userId}`, now]);
  if (a.state === 'parked') await leaveParked(sql, deps, actor, a, w.postedOn);
  await postOpen(sql, deps, actor, a, w, ask.decided_by);
  await addArrivalEvent(sql, a.id, 'approved', actor.userId, { outcome: ask.outcome, amount: Number(a.amount) });
  await audit(sql, actor, 'arrival.approved', 'arrival', a.id, { outcome: ask.outcome, amount: Number(a.amount), askedBy: ask.decided_by, reason: ask.reason_code, account: ask.account_code, ...(note ? { note } : {}) });
  return { arrivalId: a.id, state: 'confirmed' };
}

/** Whoever asked takes it back before anybody answers. */
export async function withdrawAsk(sql: Sql, deps: Deps, actor: Actor, id: string, input: { askId?: unknown }) {
  assertCan(actor, 'payments', 'create');
  const { ask, a } = await asked(sql, actor, id, input?.askId);
  if (ask.decided_by !== actor.userId) throw forbidden('Only the person who asked can take it back.');
  await sql.query(`insert into arrival_decisions (company_id, arrival_id, kind, about, decided_by) values ($1::uuid, $2::uuid, 'withdrawn', $3::uuid, $4::uuid)`, [actor.companyId, a.id, ask.id, actor.userId]);
  if (a.state === 'awaiting_approval') await sql.query(`update arrivals set state = 'to_confirm', updated_at = $2::timestamptz where id = $1::uuid`, [a.id, deps.now().toISOString()]);
  await audit(sql, actor, 'arrival.withdrawn', 'arrival', a.id, { outcome: ask.outcome, amount: Number(a.amount) });
  return { arrivalId: a.id, state: a.state === 'parked' ? 'parked' : 'to_confirm' };
}

export async function invoiceRows(sql: Sql, ids: string[], lock: boolean): Promise<InvoiceRow[]> {
  const { rows } = await sql.query<InvoiceRow>(
    `select i.id, i.number, i.status, i.currency, i.issue_date::text as issue_date, i.client, i.client_id, coalesce(i.client_details->>'code', i.client) as code, i.created_by, i.lines,
            i.net_minor::text as net, i.vat_minor::text as vat, i.gross_minor::text as gross, i.credited_minor::text as credited,
            (i.credited_minor + coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id and r.reversed_at is null), 0))::text as settled
       from invoices i where i.id = any($1::uuid[]) order by i.id${lock ? ' for update of i' : ''}`, [ids]);
  return rows;
}

/** For Home: asks waiting for this person's answer (never their own), and money parked for over a month. */
export async function askedAndParked(sql: Sql, actor: Actor): Promise<{ asks: number; asked: number; parked: number; amount: number }> {
  const { rows } = await sql.query<{ asks: number; asked: string; parked: number; amount: string }>(
    `select count(*) filter (where q.id is not null and q.decided_by <> $1::uuid)::int as asks, coalesce(sum(a.amount_minor) filter (where q.id is not null and q.decided_by <> $1::uuid), 0)::text as asked,
            count(*) filter (where a.state = 'parked' and q.id is null and a.confirmed_at < now() - interval '30 days')::int as parked,
            coalesce(sum(a.amount_minor) filter (where a.state = 'parked' and q.id is null and a.confirmed_at < now() - interval '30 days'), 0)::text as amount
       from arrivals a left join lateral (select * from open_ask(a.id, a.company_id) x where x.id is not null) q on true where a.state in ('awaiting_approval', 'parked')`, [actor.userId]);
  const r = rows[0]!;
  return { asks: actor.can('payments', 'approve') ? r.asks : 0, asked: Number(r.asked), parked: actor.can('payments', 'create') ? r.parked : 0, amount: Number(r.amount) };
}

/**
 * What the form that says what a payment was can offer: the reasons and their accounts, the company's
 * other accounts, and the open invoices and clients it could be for. Money from a client's payment link
 * is that client's, so only theirs are offered. The plan decides; this only fills the lists.
 */
export async function decisionChoices(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'payments', 'create');
  const a = await arrivalRow(sql, id);
  const open = a.open_money;
  const { rows: accounts } = open ? await sql.query<{ code: string; name: string; reason: string }>(
    `select a.code, a.name, r.reason from accounts a cross join (values ('supplier_refund'), ('kra_refund')) r(reason) where money_in_account(r.reason, a.code) is not null order by a.code`) : { rows: [] };
  const { rows: from } = open ? await sql.query<{ id: string; name: string }>(
    `select id, name from money_accounts where id <> $1::uuid and kind <> 'paystack' and currency = 'KES' and archived_at is null order by ledger_account`, [a.account_id]) : { rows: [] };
  const theirs = open ? null : a.payer_id;
  const { rows: invoices } = actor.can('invoices', 'view') && (open || theirs) ? await sql.query<{ id: string; number: string; client: string; owed: string }>(
    `select * from (select i.id, i.number, i.client, (i.gross_minor - i.credited_minor - coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id and r.reversed_at is null), 0))::text as owed
       from invoices i where i.status in ('issued', 'part_paid') and i.currency = 'KES' and i.client_id is not null and ($1::uuid is null or i.client_id = $1::uuid) order by i.issue_date, i.number limit 1000) x where x.owed::bigint > 0`, [theirs]) : { rows: [] };
  const { rows: clients } = theirs ? { rows: [{ id: theirs, name: a.payer! }] } : open && actor.can('clients', 'view') ? await sql.query<{ id: string; name: string }>(`select id, name from clients order by name limit 2000`) : { rows: [] };
  return {
    arrivalId: a.id, open, parked: a.state === 'parked', bank: open && (a.account_kind === 'bank' || a.account_kind === 'wise'),
    reasons: open ? Object.entries(OTHER_REASONS).map(([key, r]) => ({ key, words: r.words, accounts: r.account ? null : accounts.filter((x) => x.reason === key).map(({ code, name }) => ({ code, name })) })) : [],
    from, clients, invoices: invoices.map((i) => ({ id: i.id, number: i.number, client: i.client, owed: Number(i.owed) })),
  };
}
