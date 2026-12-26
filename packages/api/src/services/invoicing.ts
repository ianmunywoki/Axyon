import {
  LedgerError,
  creditForeign,
  sumForeign,
  creditedVat,
  creditNoteEntry,
  invoiceEntry,
  invoiceTotals,
  matchReceipt,
  receiptEntry,
  rulesFor,
  applyRate,
  type Account,
  type Channel,
  type CreditLine,
  type Invoice,
  type VatCode,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { clientForInvoice } from './clients.js';
import { activeLetterheadId, addEvent, assertMayChargeVat, cleanLines, clientSnapshot, issuerSnapshot, lineTotals, nextNumber, ruleDate, timeline, type CleanLine, type ClientOnDocument, type LineInput } from './documents.js';
import { addDays, assertAmount, assertDate, isUuid, kenyaDate, lineNet, optionalText } from './validate.js';
import { addArrivalEvent, addEvidence, allocate, arrivalByRef, arrivalElsewhere, cleanRef, createArrival, type HeldRef, refScope } from './arrivals.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { assertDollarsOn, cleanCurrency, dollarsNotPaidYet, dollarsOf, fxColumns, inDollars, listDollars, rateForDocument, toDollarLines, type FxColumns, type LineDollars, type ListDollars } from './fx-documents.js';
import { confirmTyped, decidedByKey, holdAsCredit } from './inbox.js';
import { moneyAccountFor } from './money-accounts.js';
import { assertCan, type Actor } from './permissions.js';
import { documentEtims, queueEtimsCreditNote, queueEtimsSale } from './etims.js';
import { freeTrips, linesWithTrips, mileageOnInvoice, recordTrips } from './mileage.js';
import { goodsDetail, goodsOnInvoice, planReturnForCreditNote, planStockForInvoice } from './stock.js';

const CHANNELS: readonly Channel[] = ['bank', 'mpesa', 'wise', 'paystack'];
/** How each way of paying names its reference, in messages. */
const REFERENCE_NAME: Record<Channel, string> = { mpesa: 'M-Pesa code', bank: 'Bank reference', wise: 'Wise reference', paystack: 'Paystack reference' };
/** Letters and digits, with the spaces and marks bank references use; at least three characters. */
const REFERENCE = /^[A-Z0-9][A-Z0-9 ./_#:-]{2,99}$/;

export type InvoiceLineInput = LineInput;

export interface CreateInvoiceInput {
  clientId: string;
  issueDate: string;
  /** Days the client has to pay. Defaults to the client's own terms. Sets the due date unless one is given. */
  termsDays?: number;
  dueDate?: string;
  /** The client's purchase order (LPO) or reference. */
  poNumber?: string | null;
  /** A note printed on the invoice. */
  notes?: string | null;
  lines: InvoiceLineInput[];
  /** KES unless said. In USD the lines' prices and amounts are dollars; the shillings are worked out, never taken from here. */
  currency?: string;
  /** The rate the form showed. With another in force by now, nothing is issued. */
  seenRateId?: string | null;
  /** Where stocked items on the invoice are taken from, for lines that don't say. Left out: the main location. */
  stockLocationId?: string | null;
}

/** What appears on the invoice about the client, kept with it so later edits never change an issued document. */
export type ClientOnInvoice = ClientOnDocument;

export interface ReceiptInput {
  date: string;
  channel: Channel;
  /** Money received, in cents. */
  amount: number;
  /** M-Pesa code, bank, Wise or Paystack reference. Required: it is what stops one payment being counted twice. */
  reference: string;
  /**
   * A new random id (UUID) for each submission of the payment sheet, and the same one when that
   * submission is sent again. A second request with it records nothing and answers as the first did.
   */
  requestKey: string;
  /**
   * The reference is already recorded against another invoice, and this is the same transfer paying
   * this invoice too. Without it, such a reference is refused as a payment counted twice.
   */
  sameTransfer?: boolean;
  /** Another of the company's bank accounts holds a payment with this reference, and the person says this is a different one. */
  sameReference?: boolean;
  /**
   * Which of the company's money accounts it arrived in, when there is more than one for this way of
   * paying (a second bank account). Left out: the standard one. It must be the company's own, live,
   * and of the channel's kind; the ledger account comes from it, never from the request.
   */
  moneyAccountId?: string;
  /** What is beyond the invoice is kept as the client's credit. Without it, more than is owed is refused. */
  rest?: 'client_credit';
}

/** What the client is expected to withhold, so the company knows what will actually arrive. */
export function expectedWithholding(net: number, vat: number, issueDate: string, client: Pick<ClientOnInvoice, 'withholdsIncomeTax' | 'withholdsVat'>) {
  const pack = rulesFor(ruleDate(issueDate));
  const incomeTax = client.withholdsIncomeTax ? applyRate(net, pack.withholdingIncomeTax.professionalResident) : 0;
  const withheldVat = client.withholdsVat && vat > 0 ? applyRate(net, pack.withholdingVat) : 0;
  return { incomeTax, vat: withheldVat, receive: net + vat - incomeTax - withheldVat };
}

export async function createInvoice(sql: Sql, deps: Deps, actor: Actor, input: CreateInvoiceInput, opts: { quoteId?: string } = {}) {
  assertCan(actor, 'invoices', 'create');
  // Billing trips takes seeing them, asked before anything is read (services/mileage.ts).
  if (Array.isArray(input?.lines) && input.lines.some((l) => l?.tripIds !== undefined && l?.tripIds !== null)) assertCan(actor, 'assets', 'view');
  const c = await clientForInvoice(sql, input?.clientId);
  const issueDate = assertDate(input.issueDate, 'Issue date');
  const today = kenyaDate(deps.now());
  if (issueDate > addDays(today, 60)) throw badRequest('INVALID_DATE', 'An invoice can be dated at most 60 days ahead');
  const termsDays = input.termsDays ?? c.paymentTermsDays;
  if (!Number.isInteger(termsDays) || termsDays < 0 || termsDays > 365) throw badRequest('INVALID_TERMS', 'Payment terms are between 0 and 365 days');
  const dueDate = input.dueDate === undefined ? addDays(issueDate, termsDays) : assertDate(input.dueDate, 'Due date');
  if (dueDate < issueDate) throw badRequest('INVALID_DATE', 'The due date cannot be before the issue date');
  const poNumber = optionalText(input.poNumber, 60, 'Purchase order number');
  const notes = optionalText(input.notes, 1000, 'Note');
  const currency = cleanCurrency(input.currency);
  if (currency !== 'KES') {
    if (issueDate > today) throw badRequest('INVALID_DATE', 'An invoice in dollars is dated today or earlier: a day to come has no exchange rate yet.');
    if (Array.isArray(input.lines) && input.lines.some((l) => l?.tripIds !== undefined && l?.tripIds !== null)) {
      throw unprocessable('MILEAGE_IN_SHILLINGS', 'Mileage is charged in shillings. Put it on an invoice of its own, in KES.');
    }
  }

  await lockCompany(sql, actor.companyId);
  if (currency !== 'KES') await assertDollarsOn(sql);
  const ledger = await ledgerFor(sql, actor.companyId);
  // A line for mileage takes its quantity and price from its trips (services/mileage.ts).
  const given = await linesWithTrips(sql, actor, c.id, input.lines);
  const cleaned = cleanLines(ledger, given.lines);
  assertMayChargeVat(actor, cleaned);

  const number = await nextNumber(sql, 'invoices', 'INV', issueDate);
  // What leaves stock, and from where, is worked out first: the invoice keeps the place and the serial numbers on its lines.
  const stock = await planStockForInvoice(sql, deps, actor, number, cleaned, given.lines, input.stockLocationId);
  // In dollars, each line's shillings are worked out here at the day's rate, and only here (services/fx-documents.ts).
  const rate = currency === 'KES' ? null : await rateForDocument(sql, actor, 'invoice', issueDate, input.seenRateId);
  const dollar = rate ? toDollarLines(stock.lines, rate.rate, issueDate) : null;
  const lines = dollar ? dollar.lines : stock.lines;
  // The ledger tags each line with the client ID, which never changes even if the name does.
  const invoice: Invoice = { id: deps.newId(), number, date: issueDate, client: c.code, lines, preparedBy: actor.userId, ...(dollar ? { foreign: { currency: 'USD', amount: dollar.dollars.gross } } : {}) };

  let totals;
  try {
    totals = invoiceTotals(invoice);
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
  const snapshot = clientSnapshot(c);
  const issuer = await issuerSnapshot(sql);
  const letterheadId = await activeLetterheadId(sql);
  const quoteId = opts.quoteId ?? null;

  const entryId = await postEntry(sql, deps, ledger, actor, invoiceEntry(invoice));
  await sql.query(
    `insert into invoices (id, company_id, number, issue_date, due_date, client, client_id, client_details, po_number, terms_days, notes, letterhead_id,
                           lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by, issuer_details, quote_id, currency, fx_rate_id, fx_net_minor, fx_vat_minor, fx_gross_minor)
     values ($1::uuid, $2::uuid, $3, $4::date, $5::date, $6, $7::uuid, $8::jsonb, $9, $10::int, $11, $12::uuid,
             $13::jsonb, $14::bigint, $15::bigint, $16::bigint, $17::uuid, $18::uuid, $19::jsonb, $20::uuid, $21, $22::uuid, $23::bigint, $24::bigint, $25::bigint)`,
    [invoice.id, actor.companyId, number, issueDate, dueDate, c.name, c.id, JSON.stringify(snapshot), poNumber, termsDays, notes, letterheadId,
      JSON.stringify(lines), totals.net, totals.vat, totals.gross, entryId, actor.userId, JSON.stringify(issuer), quoteId,
      currency, rate?.id ?? null, dollar?.dollars.net ?? null, dollar?.dollars.vat ?? null, dollar?.dollars.gross ?? null],
  );
  // While eTIMS is on, the sale is queued for KRA in this same transaction (services/etims.ts).
  await queueEtimsSale(sql, deps, actor, { id: invoice.id, number });
  // Stocked items leave stock at issue, at cost (services/stock.ts). In this transaction: not enough
  // stock, or a locked period, and the invoice is not issued either.
  await stock.commit({ id: invoice.id, date: issueDate });
  await recordTrips(sql, actor, { id: invoice.id, number }, given.trips);
  await addEvent(sql, actor, 'invoice', invoice.id, 'issued', quoteId ? { detail: { fromQuote: quoteId } } : {});
  await audit(sql, actor, 'invoice.issued', 'invoice', invoice.id, { number, gross: totals.gross, client: c.name, clientCode: c.code, ...(rate ? { currency, foreignGross: dollar!.dollars.gross, rate: rate.rate, rateDate: rate.date, rateId: rate.id } : {}) }, 'invoice.issued');
  return getInvoice(sql, actor, invoice.id);
}

interface InvoiceRow extends FxColumns {
  id: string;
  number: string;
  issue_date: string;
  due_date: string;
  client: string;
  client_id: string | null;
  client_details: ClientOnInvoice | null;
  issuer_details: Record<string, string | null> | null;
  po_number: string | null;
  terms_days: number | null;
  notes: string | null;
  letterhead_id: string | null;
  lines: (Invoice['lines'][number] & Pick<CleanLine, 'quantity' | 'rate' | 'itemId' | 'locationId' | 'location' | 'serials' | 'detail'> & { fx?: LineDollars })[];
  net_minor: string;
  vat_minor: string;
  gross_minor: string;
  credited_minor: string;
  fx_credited: string | null;
  fx_rate: string | null;
  fx_rate_day: string | null;
  quote_id: string | null;
  status: string;
  created_by: string;
  journal_entry_id: string;
  import_batch_id: string | null;
}

async function invoiceRow(sql: Sql, id: string): Promise<InvoiceRow> {
  if (!isUuid(id)) throw notFound('Invoice');
  const { rows } = await sql.query<InvoiceRow>(
    `select id, number, issue_date::text as issue_date, due_date::text as due_date, client, client_id, client_details, issuer_details, po_number, terms_days, notes,
            letterhead_id, lines, net_minor::text as net_minor, vat_minor::text as vat_minor, gross_minor::text as gross_minor,
            credited_minor::text as credited_minor, quote_id, status, created_by, journal_entry_id, import_batch_id,
            ${fxColumns('invoices')}, fx_credited_minor::text as fx_credited, fx_rate_used::text as fx_rate, fx_rate_day::text as fx_rate_day
       from invoices where id = $1::uuid`,
    [id],
  );
  if (!rows[0]) throw notFound('Invoice');
  return rows[0];
}

/** A dollar invoice in dollars: its totals, what was credited and is still owed, and the rate it is at for good. */
async function invoiceDollars(sql: Sql, row: InvoiceRow) {
  const d = dollarsOf(row);
  if (!d) return undefined;
  const { rows } = await sql.query<{ source: 'cbk' | 'entered'; corrected: string | null }>(
    `select r.source, (select n.rate::text from fx_rates n where n.company_id = r.company_id and n.currency = r.currency and n.rate_date = r.rate_date and n.version > r.version order by n.version desc limit 1) as corrected
       from invoices i join fx_rates r on r.id = i.fx_rate_id and r.company_id = i.company_id where i.id = $1::uuid`, [row.id]);
  const credited = Number(row.fx_credited);
  return {
    currency: d.currency,
    foreign: {
      ...d.foreign, credited,
      // Nothing can be paid in dollars until part FX-3, so what is owed is what wasn't credited.
      owed: row.status === 'void' ? 0 : d.foreign.gross - credited,
      rate: row.fx_rate!, rateDate: row.fx_rate_day!, rateSource: rows[0]!.source,
      /** The day's rate was corrected after this invoice took it. The invoice keeps its own. */
      rateSince: rows[0]!.corrected,
    },
  };
}

/** The client tag used in the ledger for this invoice: the client ID, or the name for invoices from before clients existed. */
const ledgerClient = (row: InvoiceRow) => row.client_details?.code ?? row.client;

async function settledOn(sql: Sql, invoiceId: string): Promise<number> {
  const { rows } = await sql.query<{ settled: string }>(
    // Settled = payments (with tax the client withheld) plus credit notes.
    `select ((select credited_minor from invoices where id = $1::uuid)
             + coalesce((select sum(amount_minor + withheld_income_tax_minor + withheld_vat_minor) from receipts where invoice_id = $1::uuid and reversed_at is null), 0))::text as settled`,
    [invoiceId],
  );
  return Number(rows[0]!.settled);
}

export async function getInvoice(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'view');
  const row = await invoiceRow(sql, id);
  const { rows: receipts } = await sql.query<{ id: string; number: string | null; receipt_date: string; channel: string; reference: string | null; amount_minor: string; withheld_income_tax_minor: string; withheld_vat_minor: string; match_kind: string; reversed_at: string | null; reversal_reason: string | null }>(
    `select id, number, receipt_date::text as receipt_date, channel, reference, amount_minor::text as amount_minor,
            withheld_income_tax_minor::text as withheld_income_tax_minor, withheld_vat_minor::text as withheld_vat_minor, match_kind,
            to_json(reversed_at)#>>'{}' as reversed_at, reversal_reason
       from receipts where invoice_id = $1::uuid order by created_at, id`,
    [id],
  );
  const live = receipts.filter((r) => !r.reversed_at);
  let letterhead: { id: string; version: number; margins: unknown; hasNext: boolean } | null = null;
  if (row.letterhead_id) {
    const { rows: lh } = await sql.query<{ id: string; version: number; margins: unknown; has_next: boolean }>(
      `select id, version, margins, next_hash is not null as has_next from letterheads where id = $1::uuid`,
      [row.letterhead_id],
    );
    if (lh[0]) letterhead = { id: lh[0].id, version: lh[0].version, margins: lh[0].margins, hasNext: lh[0].has_next };
  }
  const gross = Number(row.gross_minor);
  const net = Number(row.net_minor);
  const vat = Number(row.vat_minor);
  const credited = Number(row.credited_minor);
  const settled = credited + live.reduce((t, r) => t + Number(r.amount_minor) + Number(r.withheld_income_tax_minor) + Number(r.withheld_vat_minor), 0);
  const client = row.client_details;
  const dollars = await invoiceDollars(sql, row);
  const { rows: credits } = await sql.query<{ id: string; number: string; issue_date: string; gross_minor: string; fx_gross: string | null; reason: string }>(
    `select id, number, issue_date::text as issue_date, gross_minor::text as gross_minor, fx_gross_minor::text as fx_gross, reason from credit_notes where invoice_id = $1::uuid order by created_at`,
    [id],
  );
  const { rows: quote } = row.quote_id
    ? await sql.query<{ id: string; number: string }>(`select id, number from quotes where id = $1::uuid`, [row.quote_id])
    : { rows: [] as { id: string; number: string }[] };
  return {
    /** Goods this invoice took out of stock, and how many have come back: quantities only. */
    goods: row.lines.some((l) => l.itemId) ? await goodsOnInvoice(sql, row.id) : [],
    /** Lines that charge for trips, and whether a credit note has freed them. */
    mileage: await mileageOnInvoice(sql, row.id),
    id: row.id,
    number: row.number,
    client: row.client,
    clientDetails: client,
    /** The company's details as printed when issued (null for invoices from before this was kept). */
    issuer: row.issuer_details,
    issueDate: row.issue_date,
    dueDate: row.due_date,
    termsDays: row.terms_days,
    poNumber: row.po_number,
    notes: row.notes,
    status: row.status,
    lines: row.lines,
    net,
    vat,
    gross,
    credited,
    outstanding: gross - settled,
    expected: client ? expectedWithholding(net, vat, row.issue_date, client) : null,
    creditNotes: credits.map((c) => ({ id: c.id, number: c.number, date: c.issue_date, gross: Number(c.gross_minor), ...(c.fx_gross === null ? {} : { foreignGross: Number(c.fx_gross) }), reason: c.reason })),
    /** Only on a document in dollars: what it says in them, and the rate its shillings are at. */
    ...dollars,
    quote: quote[0] ?? null,
    timeline: await timeline(sql, actor, 'invoice', row.id),
    letterhead,
    journalEntryId: row.journal_entry_id,
    /** Brought in from the company's earlier records (Settings › Bring in data), not issued in Axyon. */
    imported: row.import_batch_id !== null,
    /** eTIMS: what KRA returned for this invoice, or the number recorded from KRA's portal. */
    etims: await documentEtims(sql, 'invoice', row.id),
    receipts: actor.can('payments', 'view')
      ? receipts.map((r) => ({
          id: r.id,
          number: r.number,
          date: r.receipt_date,
          channel: r.channel,
          reference: r.reference,
          amount: Number(r.amount_minor),
          withheldIncomeTax: Number(r.withheld_income_tax_minor),
          withheldVat: Number(r.withheld_vat_minor),
          match: r.match_kind,
          reversed: r.reversed_at ? { at: r.reversed_at, reason: r.reversal_reason } : null,
        }))
      : undefined,
  };
}

/** The number the next invoice dated `issueDate` will get, for the editor to show. */
export async function nextInvoiceNumber(sql: Sql, actor: Actor, issueDate: string) {
  assertCan(actor, 'invoices', 'view');
  return { number: await nextNumber(sql, 'invoices', 'INV', assertDate(issueDate, 'Issue date')) };
}

/** The most rows one list request returns; unpaid invoices (`status=open`) may return more. */
export const INVOICE_LIST_LIMIT = 500;
export const OPEN_INVOICE_LIMIT = 5000;

/**
 * Invoices, newest first. `status=open` is every unpaid invoice (issued or part paid), oldest due
 * date first and with a higher limit, so the most overdue are never the ones left out.
 */
export async function listInvoices(sql: Sql, deps: Deps, actor: Actor, opts: { status?: string; clientId?: string; q?: string; limit?: number } = {}) {
  assertCan(actor, 'invoices', 'view');
  const unpaid = opts.status === 'open';
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), unpaid ? OPEN_INVOICE_LIMIT : INVOICE_LIST_LIMIT);
  const today = kenyaDate(deps.now());
  const overdue = opts.status === 'overdue';
  const status = overdue || unpaid ? null : opts.status ?? null;
  const q = opts.q?.trim() ? `%${opts.q.trim().toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;
  const payments = actor.can('payments', 'view');
  const { rows } = await sql.query<{
    id: string; number: string; client: string; client_id: string | null; client_code: string | null; issue_date: string; due_date: string; status: string;
    net_minor: string; vat_minor: string; gross_minor: string; settled: string; credited_minor: string; withholds_income_tax: boolean | null; withholds_vat: boolean | null; last_channel: string | null;
  } & ListDollars>(
    `select ${listDollars('i')}, i.id, i.number, i.client, i.client_id, i.client_details->>'code' as client_code, i.issue_date::text as issue_date, i.due_date::text as due_date,
            i.status, i.net_minor::text as net_minor, i.vat_minor::text as vat_minor, i.gross_minor::text as gross_minor, i.credited_minor::text as credited_minor,
            (i.client_details->>'withholdsIncomeTax')::boolean as withholds_income_tax, (i.client_details->>'withholdsVat')::boolean as withholds_vat,
            (i.credited_minor + coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id and r.reversed_at is null), 0))::text as settled,
            case when $8::boolean and i.client_id is not null then
              (select r.channel from receipts r join invoices j on j.id = r.invoice_id
                where j.client_id = i.client_id and r.reversed_at is null and r.channel <> 'credit' order by r.receipt_date desc, r.created_at desc limit 1)
            end as last_channel
       from invoices i
      where ($1::text is null or i.status = $1::text)
        and (not $2::boolean or (i.status in ('issued', 'part_paid') and i.due_date < $3::date))
        and ($4::uuid is null or i.client_id = $4::uuid)
        and ($5::text is null or lower(i.number) like $5 or lower(i.client) like $5 or lower(coalesce(i.client_details->>'code', '')) like $5)
        and (not $7::boolean or i.status in ('issued', 'part_paid'))
      order by case when $7::boolean then i.due_date end asc, i.issue_date desc, i.number desc limit $6::int`,
    [status, overdue, today, isUuid(opts.clientId) ? opts.clientId : null, q, limit, unpaid, payments && unpaid],
  );
  return rows.map((r) => {
    const gross = Number(r.gross_minor);
    const net = Number(r.net_minor);
    const vat = Number(r.vat_minor);
    const outstanding = r.status === 'void' ? 0 : Math.max(0, gross - Number(r.settled));
    // What should arrive: after the client's withholding while nothing is settled yet, else what is left.
    const untouched = outstanding === gross && Number(r.credited_minor) === 0;
    const expected = outstanding <= 0 ? 0 : untouched
      ? expectedWithholding(net, vat, r.issue_date, { withholdsIncomeTax: !!r.withholds_income_tax, withholdsVat: !!r.withholds_vat }).receive
      : outstanding;
    return {
      id: r.id,
      number: r.number,
      client: r.client,
      clientId: r.client_id,
      clientCode: r.client_code,
      issueDate: r.issue_date,
      dueDate: r.due_date,
      status: r.status,
      net,
      vat,
      gross,
      outstanding,
      expected,
      ...inDollars(r),
      daysOverdue: outstanding > 0 && r.due_date < today ? Math.round((Date.parse(today) - Date.parse(r.due_date)) / 86_400_000) : 0,
      // Unpaid invoices only, and only for people who may see payments: the way this client paid last.
      ...(payments && unpaid ? { lastChannel: r.last_channel } : {}),
    };
  });
}

/**
 * What clients owe, over every invoice (never a cut list), for the Invoices page's headline. The
 * same rule as the list: an invoice is owed while anything is left after payments, tax withheld
 * and credit notes, unless it was voided; overdue once its due date has passed in Kenya.
 */
export async function invoiceSummary(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'invoices', 'view');
  const today = kenyaDate(deps.now());
  const { rows } = await sql.query<{ invoices: number; unpaid: number; owed: string; overdue_count: number; overdue: string; dollars: string }>(
    `with o as (
       select i.due_date, case when i.currency <> 'KES' and i.status not in ('void', 'credited') then i.fx_gross_minor - i.fx_credited_minor else 0 end as dollars,
              case when i.status = 'void' then 0
                   else greatest(0, i.gross_minor - i.credited_minor
                     - coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id and r.reversed_at is null), 0))
              end as outstanding
         from invoices i
     )
     select count(*)::int as invoices,
            count(*) filter (where outstanding > 0)::int as unpaid,
            coalesce(sum(outstanding), 0)::text as owed,
            count(*) filter (where outstanding > 0 and due_date < $1::date)::int as overdue_count,
            coalesce(sum(outstanding) filter (where due_date < $1::date), 0)::text as overdue,
            coalesce(sum(dollars), 0)::text as dollars
       from o`,
    [today],
  );
  const r = rows[0]!;
  return { invoices: r.invoices, unpaid: r.unpaid, owed: Number(r.owed), overdueCount: r.overdue_count, overdue: Number(r.overdue), ...(Number(r.dollars) > 0 ? { foreignOwed: Number(r.dollars) } : {}) };
}

/** KES 116,000 or KES 116,000.50, for messages. */
const kes = (minor: number) => `KES ${Math.floor(minor / 100).toLocaleString('en-KE')}${minor % 100 ? `.${String(minor % 100).padStart(2, '0')}` : ''}`;
/** 3 Dec 2026, for messages. */
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** A reference as it is kept: capitals, single spaces, nothing around it. */
export function cleanReference(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const r = value.trim().toUpperCase().replace(/\s+/g, ' ');
  return r || null;
}

/** The books' lock, if any: nothing can be recorded on or before this date. */
export async function lockedThrough(sql: Sql): Promise<string | null> {
  const { rows } = await sql.query<{ d: string }>(`select locked_through::text as d from period_locks`);
  return rows[0]?.d ?? null;
}

/** Whether Paystack is connected and switched on, on this deployment and for this company. */
export async function paystackOn(sql: Sql, deps: Deps): Promise<boolean> {
  if (!deps.onlinePayments) return false;
  const { rows } = await sql.query<{ on: boolean }>(`select paystack_enabled as on from payment_settings where company_id = app_company_id()`);
  return !!rows[0]?.on;
}

const METHOD: Record<string, string> = { mpesa: 'M-Pesa', paystack: 'Paystack', wise: 'Wise', bank: 'the bank' };

/** The refusal of a reference another payment holds, naming that payment. */
async function alreadyHeld(sql: Sql, reference: string, first: HeldRef): Promise<ApiError> {
  const { rows } = await sql.query<{ kind: string; receipt_id: string | null; receipt: string | null; invoice_id: string | null; invoice: string | null }>(
    `select m.kind, r.id as receipt_id, r.number as receipt, i.id as invoice_id, i.number as invoice
       from arrivals a join money_accounts m on m.id = a.money_account_id
       left join lateral (select x.id, x.number, x.invoice_id from receipts x where x.arrival_id = a.id and x.reversed_at is null order by x.created_at, x.id limit 1) r on true
       left join invoices i on i.id = r.invoice_id where a.id = $1::uuid`, [first.arrivalId]);
  const h = rows[0]!;
  const typed = first.origin === 'hand' || first.origin === 'paste';
  const where = h.receipt ? `: receipt ${h.receipt}, against ${h.invoice}` : first.state === 'confirmed' ? ', and is kept as the client’s credit' : '';
  return new ApiError(409, 'DUPLICATE_PAYMENT',
    `Nothing was recorded. Payment ${reference} was already ${typed ? 'recorded' : 'received online'}, through ${METHOD[h.kind] ?? h.kind} on ${day(first.arrivedOn)}${where}. One code is one payment, whatever way it is typed.`,
    { otherMethod: true, arrivalId: first.arrivalId, ...(h.receipt_id ? { receiptId: h.receipt_id, invoice: { id: h.invoice_id, number: h.invoice }, date: first.arrivedOn } : {}) });
}

/**
 * A live payment with this reference in another of the company's bank accounts. Two banks can give two
 * payments one reference (a cheque number, "INV 001"), so it is a warning and never a refusal.
 */
async function inAnotherBank(sql: Sql, scope: string, reference: string): Promise<{ id: string; amount: number; date: string; account: string; client: string | null; receipt: string | null; receiptId: string | null } | null> {
  if (!scope.startsWith('bank:')) return null;
  const { rows } = await sql.query<{ id: string; amount: string; date: string; account: string; client: string | null; receipt: string | null; receipt_id: string | null }>(
    `select a.id, a.amount_minor::text as amount, a.arrived_on::text as date, m.name as account, k.name as client, r.number as receipt, r.id as receipt_id
       from arrival_refs f join arrivals h on h.id = f.arrival_id join arrivals a on a.id = coalesce(h.duplicate_of, h.id) join money_accounts m on m.id = a.money_account_id
       left join clients k on k.id = a.client_id
       left join lateral (select x.id, x.number from receipts x where x.arrival_id = a.id and x.reversed_at is null order by x.created_at, x.id limit 1) r on true
      where f.reference = $2 and f.scope like 'bank:%' and f.scope <> $1 and f.released_at is null order by f.added_at, f.id limit 1`, [scope, reference]);
  const r = rows[0];
  return r ? { id: r.id, amount: Number(r.amount), date: r.date, account: r.account, client: r.client, receipt: r.receipt, receiptId: r.receipt_id } : null;
}

/**
 * Record a payment by hand: the payment sheet, wherever it opens. Refusals say what happened and
 * that nothing was recorded. The same submission sent twice (a double press, a retry after a
 * dropped connection) records once: the second answers as the first did, marked `replayed`.
 */
export async function recordReceipt(sql: Sql, deps: Deps, actor: Actor, invoiceId: string, input: ReceiptInput) {
  assertCan(actor, 'payments', 'create');
  if (!input || typeof input !== 'object') throw badRequest('INVALID_PAYMENT', 'Send the payment as JSON');
  if (!isUuid(input.requestKey)) throw badRequest('REQUEST_KEY_REQUIRED', 'Each payment needs a one-time key (requestKey, a UUID), so sending it twice records it once.');
  const requestKey = input.requestKey.toLowerCase();
  const date = assertDate(input.date, 'Payment date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'A payment cannot be dated in the future');
  if (!CHANNELS.includes(input.channel)) throw badRequest('INVALID_CHANNEL', `Channel must be one of ${CHANNELS.join(', ')}`);
  const amount = assertAmount(input.amount, 'Amount');
  const reference = cleanReference(input.reference);
  if (!reference) {
    throw badRequest('REFERENCE_REQUIRED', `Enter the ${REFERENCE_NAME[input.channel].toLowerCase()}. It is what stops one payment being counted twice.`);
  }
  if (!REFERENCE.test(reference)) {
    throw badRequest('INVALID_REFERENCE', `The ${REFERENCE_NAME[input.channel].toLowerCase()} is 3 to 100 letters and digits (spaces and . / - _ # : are fine).`);
  }
  // Kept cleaned (capitals and digits) on the arrival, which is what a duplicate is checked against.
  const cleaned = cleanRef(reference);
  if (cleaned.length < 3) {
    throw badRequest('INVALID_REFERENCE', `The ${REFERENCE_NAME[input.channel].toLowerCase()} needs at least 3 letters or digits.`);
  }
  if (input.sameTransfer !== undefined && typeof input.sameTransfer !== 'boolean') throw badRequest('INVALID_FIELD', 'sameTransfer must be true or false');
  if (input.sameReference !== undefined && typeof input.sameReference !== 'boolean') throw badRequest('INVALID_FIELD', 'sameReference must be true or false');
  if (input.moneyAccountId !== undefined && input.moneyAccountId !== null && !isUuid(input.moneyAccountId)) {
    throw badRequest('INVALID_MONEY_ACCOUNT', 'That is not one of your money accounts.');
  }

  if (input.rest !== undefined && input.rest !== 'client_credit') throw badRequest('INVALID_FIELD', 'rest must be client_credit');

  await lockCompany(sql, actor.companyId);

  // The same submission again: answer as the first time, record nothing.
  const answer = async (id: string, arrivalId: string | null, replayed: boolean) => {
    const { rows } = await sql.query<{ number: string | null; match_kind: string; wht: string; whvat: string; invoice_id: string }>(
      `select number, match_kind, withheld_income_tax_minor::text as wht, withheld_vat_minor::text as whvat, invoice_id from receipts where id = $1::uuid`, [id]);
    const r = rows[0]!;
    return { receiptId: id, number: r.number, arrivalId, match: r.match_kind, withheldIncomeTax: Number(r.wht), withheldVat: Number(r.whvat), replayed, invoice: await getInvoice(sql, actor, r.invoice_id) };
  };
  const decided = await decidedByKey(sql, actor, requestKey, String(invoiceId).toLowerCase());
  if (decided) return answer(decided.receiptId, decided.arrivalId, true);
  const { rows: before } = await sql.query<{ id: string; arrival_id: string | null; invoice_id: string; receipt_date: string; channel: string; reference: string | null; amount_minor: string; number: string | null; match_kind: string; wht: string; whvat: string }>(
    // With what was kept beyond the invoice, from the same submission: that is what was typed.
    `select id, arrival_id, invoice_id, receipt_date::text as receipt_date, channel, reference, number, match_kind,
            (amount_minor + coalesce((select sum(c.amount_minor) from client_credits c where c.arrival_id = receipts.arrival_id and c.invoice_id = receipts.invoice_id), 0))::text as amount_minor,
            withheld_income_tax_minor::text as wht, withheld_vat_minor::text as whvat
       from receipts where request_key = $1::uuid`,
    [requestKey],
  );
  if (before[0]) {
    const b = before[0];
    if (b.invoice_id !== String(invoiceId).toLowerCase() || b.receipt_date !== date || b.channel !== input.channel || b.reference !== reference || Number(b.amount_minor) !== amount) {
      throw conflict('REQUEST_KEY_USED', 'This form was already used to record another payment. Nothing was recorded. Close it and start again.');
    }
    return { receiptId: b.id, number: b.number, arrivalId: b.arrival_id, match: b.match_kind, withheldIncomeTax: Number(b.wht), withheldVat: Number(b.whvat), replayed: true, invoice: await getInvoice(sql, actor, b.invoice_id) };
  }

  const row = await invoiceRow(sql, invoiceId);
  if (row.currency !== 'KES') throw dollarsNotPaidYet(row.number);
  // The code of a payment that arrived online and waits in To confirm: this is how it is recorded,
  // under the inbox's own rules (inbox.ts, confirmTyped).
  // Whatever way of paying it is typed under, the code is that payment's.
  for (const online of ['mpesa', 'paystack'] as const) {
    const waiting = await arrivalByRef(sql, online, cleaned);
    if (waiting?.state === 'to_confirm' && online !== input.channel) {
      throw new ApiError(409, 'WAITING_TO_CONFIRM', `Nothing was recorded. Payment ${reference} arrived through ${online === 'mpesa' ? 'M-Pesa' : 'Paystack'} and is waiting to be confirmed. Record it from there.`, { arrivalId: waiting.arrivalId });
    }
    if (waiting?.state === 'to_confirm') {
      const r = await confirmTyped(sql, deps, actor, waiting, { invoiceId: row.id, amount, date, reference, requestKey });
      return answer(r.id, waiting.arrivalId, false);
    }
    if (waiting?.state === 'set_aside') {
      throw conflict('SET_ASIDE', `Nothing was recorded. Payment ${reference} arrived online and was set aside as one with nothing to record. The owner can say if that was a mistake.`);
    }
  }
  if (row.status === 'void') throw conflict('INVOICE_VOID', 'This invoice was voided');
  if (row.status === 'credited') throw conflict('INVOICE_CREDITED', 'This invoice was cancelled with a credit note');
  if (date < row.issue_date) throw badRequest('INVALID_DATE', 'A payment cannot be dated before its invoice');
  // Only a company with Paystack connected (and online payments on here) can have been paid that way.
  if (input.channel === 'paystack' && !(await paystackOn(sql, deps))) {
    throw badRequest('CHANNEL_OFF', 'Paystack isn’t connected, so the money can’t have come that way. Choose how it arrived.');
  }
  const locked = await lockedThrough(sql);
  if (locked && date <= locked) {
    throw unprocessable('PERIOD_LOCKED', `The books are locked to ${day(locked)}. Nothing was recorded. Record it with a later date, or ask the owner to reopen them.`);
  }

  // The rule pack of the invoice's date (an invoice brought in from before Axyon's first pack uses the first).
  const invoice: Invoice = { id: row.id, number: row.number, date: ruleDate(row.issue_date), client: ledgerClient(row), lines: row.lines, preparedBy: row.created_by };
  const gross = Number(row.gross_minor);
  const outstanding = gross - (await settledOn(sql, row.id));
  if (outstanding <= 0) throw conflict('ALREADY_PAID', `${row.number} is already paid in full. Nothing was recorded.`);

  // A code already received online (paid through the invoice link, or held as the client's credit)
  // is the same money: recording it by hand as well would count it twice. An online payment held
  // for review was not recorded, so typing its code in is how it gets recorded; it is then closed.
  const { rows: online } = await sql.query<{ credit: boolean; succeeded: boolean; review: string | null }>(
    `select exists (select 1 from client_credits c where c.reference = $1 and credit_is_live(c.id)) as credit,
            exists (select 1 from payment_attempts where status = 'succeeded' and upper(provider_reference) = $1) as succeeded,
            -- Held for this invoice and with no place in To confirm (its amount in shillings isn't known): this records it.
            (select p.id::text from payment_attempts p where p.status = 'needs_review' and p.invoice_id = $2::uuid and $1 in (upper(p.provider_reference), upper(p.reference))
                and not exists (select 1 from arrivals x where x.attempt_id = p.id) order by p.updated_at limit 1) as review`,
    [reference, row.id],
  );
  // Where the money landed, and so where its reference must be unique: an M-Pesa code anywhere, a
  // bank reference within the one bank account (design 2.2).
  const account = await moneyAccountFor(sql, input.channel, input.moneyAccountId ?? null);
  const scope = refScope(account);
  // The same reference already held by a live arrival: the same money. Under another way of paying, or
  // received online, it is never this one, and the refusal says which payment has it.
  const held = await arrivalByRef(sql, scope, cleaned);
  const first = held && (held.origin !== 'hand' && held.origin !== 'paste') ? held : await arrivalElsewhere(sql, actor.companyId, scope, cleaned);
  if (first) throw await alreadyHeld(sql, reference, first);
  if (online[0]?.credit || online[0]?.succeeded) throw conflict('DUPLICATE_PAYMENT', `Nothing was recorded. Payment ${reference} was already received online.`);
  const { rows: same } = held
    ? await sql.query<{ id: string; invoice_id: string; number: string; receipt_date: string; amount_minor: string }>(
      `select r.id, r.invoice_id, i.number, r.receipt_date::text as receipt_date, r.amount_minor::text as amount_minor
         from receipts r join invoices i on i.id = r.invoice_id
        where r.arrival_id = $1::uuid and r.reversed_at is null order by r.created_at`,
      [held.arrivalId],
    )
    : { rows: [] };
  if (held && !same[0]) throw conflict('DUPLICATE_PAYMENT', `Nothing was recorded. ${REFERENCE_NAME[input.channel]} ${reference} is already in the books.`);
  const onThis = same.find((r) => r.invoice_id === row.id);
  if (onThis || (same[0] && input.sameTransfer !== true)) {
    const hit = onThis ?? same[0]!;
    throw new ApiError(409, 'DUPLICATE_PAYMENT',
      `Nothing was recorded. ${REFERENCE_NAME[input.channel]} ${reference} is already in the books, against ${hit.number} on ${day(hit.receipt_date)}.`
        + (onThis ? '' : ' If that one transfer paid this invoice too, say so and record it again.'),
      { receiptId: hit.id, invoice: { id: hit.invoice_id, number: hit.number }, date: hit.receipt_date, amount: Number(hit.amount_minor), sameInvoice: !!onThis });
  }
  // One transfer arrived on one day: its second invoice is recorded on the day the first was.
  if (same[0] && same[0].receipt_date !== date) {
    throw new ApiError(409, 'SAME_TRANSFER_DATE',
      `Nothing was recorded. That transfer is in the books as arriving on ${day(same[0].receipt_date)}. Use the same date for this invoice’s part of it.`,
      { date: same[0].receipt_date });
  }
  const twin = held ? null : await inAnotherBank(sql, scope, cleaned);
  if (twin && input.sameReference !== true) {
    const sees = actor.can('payments', 'view');
    throw new ApiError(409, 'SAME_REFERENCE',
      `Nothing was recorded yet. A payment with reference ${reference} is already in the books: ${kes(twin.amount)}${sees && twin.client ? ` from ${twin.client}` : ''} on ${day(twin.date)}, in ${twin.account}. If this is a different payment, say so and it is recorded.`,
      { amount: twin.amount, date: twin.date, ...(sees ? { client: twin.client, receiptId: twin.receiptId } : {}) });
  }

  const match = matchReceipt(amount, invoice, { outstanding });
  const over = match.kind === 'overpayment';
  if (over && (input.rest !== 'client_credit' || held)) {
    throw new ApiError(422, 'OVERPAYMENT',
      `This is ${kes(amount - outstanding)} more than the ${kes(outstanding)} still owed on ${row.number}. Nothing was recorded. Record what is owed, and put the rest against another of the client’s invoices.`,
      { owed: outstanding });
  }

  // What the invoice takes, and what is kept as the client's credit (only when asked).
  const paid = over ? outstanding : amount;
  if (over && !row.client_id) throw unprocessable('NO_CLIENT', `${row.number} isn’t linked to a client, so nothing can be kept as their credit. Nothing was recorded.`);
  const kind = over ? 'full' : match.kind;
  const receiptId = deps.newId();
  const number = await nextNumber(sql, 'receipts', 'RCT', date);
  const ledger = await ledgerFor(sql, actor.companyId);
  let arrivalId: string;
  try {
    if (held) {
      // The same transfer paying a further invoice: one arrival, grown by this part, with a receipt for each invoice.
      arrivalId = held.arrivalId;
      await sql.query(`update arrivals set amount_minor = amount_minor + $2::bigint, updated_at = $3::timestamptz where id = $1::uuid`, [arrivalId, amount, deps.now().toISOString()]);
      await addEvidence(sql, actor.companyId, arrivalId, 'typed', actor.userId, deps.now().toISOString());
    } else {
      arrivalId = await createArrival(sql, deps, {
        companyId: actor.companyId, moneyAccountId: account.id, amount, arrivedOn: date, origin: 'hand', clientId: row.client_id, person: actor.userId, requestKey,
        refs: [{ scope, reference: cleaned, kind: 'typed' }], evidence: { kind: 'typed' },
      });
    }
    const entryId = await postEntry(sql, deps, ledger, actor, receiptEntry(
      { id: receiptId, date, channel: input.channel, amount: paid, preparedBy: actor.userId, ...(account.standard ? {} : { cashAccount: account.ledgerAccount }) }, invoice, match));
    await sql.query(
      `insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind,
                             journal_entry_id, created_by, request_key, number, issuer_details, letterhead_id, arrival_id)
       values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, $6, $7::bigint, $8::bigint, $9::bigint, $10, $11::uuid, $12::uuid, $13::uuid, $14, $15::jsonb, $16::uuid, $17::uuid)`,
      [receiptId, actor.companyId, row.id, date, input.channel, reference, paid, match.withheldIncomeTax, match.withheldVat, kind, entryId, actor.userId,
        requestKey, number, JSON.stringify(await issuerSnapshot(sql)), await activeLetterheadId(sql), arrivalId],
    );
    await allocate(sql, actor.companyId, arrivalId, { kind: 'invoice', receiptId, amount: paid, entryId });
    if (over) {
      await holdAsCredit(sql, deps, actor, ledger, {
        arrivalId, amount: amount - paid, date, channel: input.channel, reference, ledgerAccount: account.ledgerAccount, client: { id: row.client_id!, code: ledgerClient(row) }, invoiceId: row.id,
      });
    }
  } catch (err) {
    // Only a request racing past the company lock could get here; the database keeps it to one
    // (arrival_refs is unique per scope, and one arrival pays an invoice once).
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_PAYMENT', `Nothing was recorded. Payment ${reference} has already been recorded.`);
    throw err;
  }
  await addArrivalEvent(sql, arrivalId, 'confirmed', actor.userId, { invoice: row.number, receipt: number, amount, channel: input.channel, ...(over ? { credit: amount - paid } : {}), ...(held ? { sameTransfer: true } : {}), ...(twin ? { sameReferenceAs: twin.id } : {}) });
  const remaining = outstanding - (paid + match.withheldIncomeTax + match.withheldVat);
  await sql.query(`update invoices set status = $2 where id = $1::uuid`, [row.id, remaining <= 0 ? 'paid' : 'part_paid']);
  await addEvent(sql, actor, 'invoice', row.id, remaining <= 0 ? 'paid' : 'part_paid', { detail: { amount: paid, channel: input.channel, reference, receiptId, receipt: number } });
  await audit(sql, actor, 'payment.recorded', 'receipt', receiptId,
    { invoice: row.number, client: row.client, amount: paid, channel: input.channel, match: kind, reference, number, arrival: arrivalId,
      ...(account.standard ? {} : { moneyAccount: account.id }), ...(same[0] ? { sameTransferAs: same.map((r) => r.number) } : {}),
      // The person was shown the other payment, and said that this is a different one.
      ...(twin ? { differentPaymentConfirmed: { sameReferenceAs: twin.id, amount: twin.amount, date: twin.date } } : {}) },
    'payment.received');
  const review = online[0]?.review;
  if (review) {
    await sql.query(
      `update payment_attempts set status = 'resolved', receipt_id = $2::uuid, detail = detail || $3::jsonb, updated_at = now() where id = $1::uuid and status = 'needs_review'`,
      [review, receiptId, JSON.stringify({ resolved: 'recorded by hand', receipt: number })],
    );
    await audit(sql, actor, 'payment.review_resolved', 'payment_attempt', review, { receipt: number, reference });
  }
  return { receiptId, number, arrivalId, match: kind, withheldIncomeTax: match.withheldIncomeTax, withheldVat: match.withheldVat, replayed: false, invoice: await getInvoice(sql, actor, row.id) };
}

// ------------------------------------------------------------- credit notes

export interface CreditNoteInput {
  date: string;
  /** Why: printed on the credit note and kept in the audit log. */
  reason: string;
  /** Credit the whole of what is still owed... */
  full?: boolean;
  /** ...or these amounts against lines of the invoice: the line's index and the amount before VAT to credit, in the invoice's own currency. */
  lines?: { line: number; net: number }[];
  /** KRA's reason code (01 to 06), needed when the invoice went to KRA through eTIMS. */
  etimsReason?: string | null;
  /**
   * Goods coming back into stock: the invoice line's index and how many, with the serial numbers where the
   * item is kept by them (needed unless all of the line comes back). Nothing returns unless it is listed.
   */
  returns?: { line: number; quantity: number; serials?: string[] }[];
}

/**
 * Correct an issued invoice: never by editing it, always with a credit note that reverses part or
 * all of it in the books. A credit note can only reduce what is still owed; refunds of money
 * already paid come later.
 */
export async function createCreditNote(sql: Sql, deps: Deps, actor: Actor, invoiceId: string, input: CreditNoteInput) {
  assertCan(actor, 'invoices', 'edit');
  const date = assertDate(input?.date, 'Credit note date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'A credit note cannot be dated in the future');
  const reason = optionalText(input.reason, 500, 'Reason');
  if (!reason || reason.length < 3) throw badRequest('REASON_REQUIRED', 'Say why the invoice is being credited');

  await lockCompany(sql, actor.companyId);
  const row = await invoiceRow(sql, invoiceId);
  if (row.status === 'void' || row.status === 'credited') throw conflict('INVOICE_CLOSED', `${row.number} is already cancelled`);
  if (date < row.issue_date) throw badRequest('INVALID_DATE', 'A credit note cannot be dated before its invoice');
  const outstanding = Number(row.gross_minor) - (await settledOn(sql, row.id));
  if (outstanding <= 0) throw conflict('NOTHING_OWED', `${row.number} is fully paid. Credit notes reduce what is still owed; refunds come later.`);
  if (row.currency !== 'KES') return creditInDollars(sql, deps, actor, row, input, date, reason);

  // What each line can still be credited: its net, less what earlier credit notes took from it.
  const invLines = row.lines as (InvoiceRow['lines'][number])[];
  const { rows: earlier } = await sql.query<{ vat: string; lines: { sourceLine?: number; net: number; vatMinor?: number }[] }>(`select lines, vat_minor::text as vat from credit_notes where invoice_id = $1::uuid`, [row.id]);
  const prior = invLines.map(() => 0);
  // And the VAT: rounding a small part up each time must not take back more than the invoice charged.
  const pack = rulesFor(ruleDate(row.issue_date));
  const vatLeft = invLines.map((l) => creditedVat({ net: l.net, vat: l.vat }, pack));
  for (const n of earlier) for (const l of n.lines) if (Number.isInteger(l.sourceLine) && prior[l.sourceLine!] !== undefined) {
    prior[l.sourceLine!]! += l.net;
    vatLeft[l.sourceLine!]! -= creditedVat({ vat: invLines[l.sourceLine!]!.vat, ...l }, pack);
  }
  const vatLeftInAll = Math.max(0, Number(row.vat_minor) - earlier.reduce((t, n) => t + Number(n.vat), 0));
  const left = invLines.map((l, i) => Math.max(0, l.net - prior[i]!));

  let picks: { line: number; net: number }[];
  if (input.full) {
    // All that is owed, spread over what each line still has; if part is paid, in proportion.
    const all = left.map((net, i) => ({ line: i, net })).filter((p) => p.net > 0);
    const allGross = lineTotals(all.map((p) => ({ net: p.net, vat: invLines[p.line]!.vat })), ruleDate(row.issue_date)).gross;
    if (outstanding >= allGross) picks = all;
    else {
      const share = outstanding / allGross;
      picks = all.map((p) => ({ line: p.line, net: Math.floor(p.net * share) })).filter((p) => p.net > 0);
    }
  } else {
    if (!Array.isArray(input.lines) || input.lines.length === 0) throw badRequest('INVALID_LINES', 'Choose what to credit');
    // The same line listed twice counts once, added up.
    const byLine = new Map<number, number>();
    input.lines.forEach((p, i) => {
      if (!p || typeof p !== 'object' || !Number.isInteger(p.line) || !invLines[p.line]) throw badRequest('INVALID_LINES', `Credit line ${i + 1} does not match a line on ${row.number}`);
      const amount = assertAmount(p.net, `Credit line ${i + 1}`);
      byLine.set(p.line, (byLine.get(p.line) ?? 0) + amount);
    });
    picks = [...byLine].map(([line, net]) => {
      if (net > left[line]!) {
        throw badRequest('INVALID_LINES', left[line] === invLines[line]!.net
          ? `The credit for line ${line + 1} is more than that line on the invoice`
          : `Line ${line + 1} has KES ${left[line]! / 100} left to credit after earlier credit notes`);
      }
      return { line, net };
    });
  }
  const number = await nextNumber(sql, 'credit_notes', 'CN', date);
  // Goods coming back, and which serial numbers: printed on the credit note's line as they were on the invoice's.
  const stock = await planReturnForCreditNote(sql, deps, actor, number, { id: row.id, number: row.number, lines: invLines }, input.returns);
  const lines: (CreditLine & { sourceLine: number })[] = picks.map((p) => {
    const l = invLines[p.line]!;
    const serials = stock.back.get(p.line);
    const detail = serials && stock.config ? goodsDetail({ ...stock.config, invoiceLocation: false }, { serials }) : undefined;
    return {
      description: l.description.split('\n')[0]!, net: p.net, vat: l.vat, revenueAccount: l.revenueAccount, dimensions: l.dimensions ?? {}, sourceLine: p.line,
      ...(serials ? { serials } : {}), ...(detail ? { detail } : {}),
    };
  });
  const noteTotals = () => {
    let vatOver = vatLeftInAll;
    let net = 0;
    let vat = 0;
    for (const l of lines) {
      delete l.vatMinor;
      const atRate = creditedVat(l, pack);
      const back = Math.min(atRate, Math.max(0, vatLeft[l.sourceLine]!), vatOver);
      if (back !== atRate) l.vatMinor = back;
      vatOver -= back;
      net += l.net;
      vat += back;
    }
    return { net, vat, gross: net + vat };
  };
  let totals = noteTotals();
  if (input.full && lines.length > 0) {
    // Part-paid: nudge the last line a cent at a time so the credit meets what is owed as closely as VAT rounding allows.
    const last = lines[lines.length - 1]!;
    for (let n = 0; n < 50 && totals.gross < outstanding && last.net < left[last.sourceLine]!; n++) {
      last.net += 1;
      totals = noteTotals();
      if (totals.gross > outstanding) {
        last.net -= 1;
        totals = noteTotals();
        break;
      }
    }
  }
  if (totals.gross <= 0) throw badRequest('INVALID_LINES', 'The credit must be more than zero');
  if (totals.gross > outstanding) throw unprocessable('MORE_THAN_OWED', `This credit (KES ${totals.gross / 100}) is more than the KES ${outstanding / 100} still owed on ${row.number}`);

  const id = deps.newId();
  const ledger = await ledgerFor(sql, actor.companyId);
  // VAT on a credit note follows the rate of the original invoice.
  const entry = creditNoteEntry({ id, number, date, client: ledgerClient(row), invoiceId: row.id, lines, preparedBy: actor.userId }, pack);
  const entryId = await postEntry(sql, deps, ledger, actor, entry);
  await sql.query(
    `insert into credit_notes (id, company_id, number, issue_date, invoice_id, client_details, issuer_details, reason, lines, net_minor, vat_minor, gross_minor,
                               journal_entry_id, letterhead_id, created_by)
     values ($1::uuid, $2::uuid, $3, $4::date, $5::uuid, $6::jsonb, $7::jsonb, $8, $9::jsonb, $10::bigint, $11::bigint, $12::bigint, $13::uuid, $14::uuid, $15::uuid)`,
    [id, actor.companyId, number, date, row.id, JSON.stringify(row.client_details ?? { name: row.client }), JSON.stringify(await issuerSnapshot(sql)), reason,
      JSON.stringify(lines), totals.net, totals.vat, totals.gross, entryId, await activeLetterheadId(sql), actor.userId],
  );
  await queueEtimsCreditNote(sql, deps, actor, { id, number, invoiceId: row.id, reasonCode: input.etimsReason });
  await stock.commit({ id, date });
  // Mileage on a line now credited in full can be billed again.
  await freeTrips(sql, actor, row.id, { id, number }, lines.filter((l) => l.net >= left[l.sourceLine]!).map((l) => l.sourceLine));
  const remaining = outstanding - totals.gross;
  const { rows: paid } = await sql.query<{ n: number }>(`select count(*)::int as n from receipts where invoice_id = $1::uuid and reversed_at is null`, [row.id]);
  const status = remaining > 0 ? row.status : paid[0]!.n > 0 ? 'paid' : 'credited';
  await sql.query(`update invoices set credited_minor = credited_minor + $2::bigint, status = $3 where id = $1::uuid`, [row.id, totals.gross, status]);
  await addEvent(sql, actor, 'invoice', row.id, 'credited', { detail: { creditNote: number, creditNoteId: id, amount: totals.gross } });
  await addEvent(sql, actor, 'credit_note', id, 'issued', { detail: { invoice: row.number } });
  await audit(sql, actor, 'credit_note.issued', 'credit_note', id, { number, invoice: row.number, gross: totals.gross, reason });
  return getCreditNote(sql, actor, id);
}

/**
 * A credit note on a dollar invoice, at the invoice's own rate whatever the day's is. Each line takes back
 * the difference between what it had left and what it has left now, in dollars and in shillings, so parts
 * always add up to the line (creditForeign; the database works the same out and refuses any other).
 */
async function creditInDollars(sql: Sql, deps: Deps, actor: Actor, row: InvoiceRow, input: CreditNoteInput, date: string, reason: string) {
  const invLines = row.lines;
  const { rows: earlier } = await sql.query<{ lines: { sourceLine: number; fx: { net: number } }[] }>(`select lines from credit_notes where invoice_id = $1::uuid`, [row.id]);
  const left = invLines.map((l) => l.fx!.net);
  for (const n of earlier) for (const l of n.lines) left[l.sourceLine]! -= l.fx.net;

  const wanted = new Map<number, number>();
  if (input.full) left.forEach((net, i) => net > 0 && wanted.set(i, net));
  else {
    if (!Array.isArray(input.lines) || input.lines.length === 0) throw badRequest('INVALID_LINES', 'Choose what to credit');
    input.lines.forEach((p, i) => {
      if (!p || typeof p !== 'object' || !Number.isInteger(p.line) || !invLines[p.line]) throw badRequest('INVALID_LINES', `Credit line ${i + 1} does not match a line on ${row.number}`);
      wanted.set(p.line, (wanted.get(p.line) ?? 0) + assertAmount(p.net, `Credit line ${i + 1}`));
    });
    for (const [line, net] of wanted) {
      if (net > left[line]!) throw badRequest('INVALID_LINES', `Line ${line + 1} has USD ${(left[line]! / 100).toFixed(2)} left to credit`);
    }
  }
  if (wanted.size === 0) throw badRequest('INVALID_LINES', 'There is nothing left to credit');

  const number = await nextNumber(sql, 'credit_notes', 'CN', date);
  const stock = await planReturnForCreditNote(sql, deps, actor, number, { id: row.id, number: row.number, lines: invLines }, input.returns);
  const pack = rulesFor(row.issue_date);
  const parts = [...wanted].map(([line, net]) => ({ line, ...creditForeign(left[line]!, net, invLines[line]!.vat, row.fx_rate!, pack) }));
  const lines = parts.map((p) => {
    const l = invLines[p.line]!;
    const serials = stock.back.get(p.line);
    const detail = serials && stock.config ? goodsDetail({ ...stock.config, invoiceLocation: false }, { serials }) : undefined;
    return {
      description: l.description.split('\n')[0]!, net: p.net, vat: l.vat, vatMinor: p.vat, revenueAccount: l.revenueAccount, dimensions: l.dimensions ?? {}, sourceLine: p.line,
      fx: { net: p.fxNet, vat: p.fxVat }, ...(serials ? { serials } : {}), ...(detail ? { detail } : {}),
    };
  });
  const t = sumForeign(parts);
  const gross = t.net + t.vat;
  const foreignGross = t.fxNet + t.fxVat;

  const id = deps.newId();
  const ledger = await ledgerFor(sql, actor.companyId);
  const entry = creditNoteEntry({ id, number, date, client: ledgerClient(row), invoiceId: row.id, lines, preparedBy: actor.userId, foreign: { currency: 'USD', amount: foreignGross } }, pack);
  const entryId = await postEntry(sql, deps, ledger, actor, entry);
  await sql.query(
    `insert into credit_notes (id, company_id, number, issue_date, invoice_id, client_details, issuer_details, reason, lines, net_minor, vat_minor, gross_minor,
                               journal_entry_id, letterhead_id, created_by, currency, fx_net_minor, fx_vat_minor, fx_gross_minor)
     values ($1::uuid, $2::uuid, $3, $4::date, $5::uuid, $6::jsonb, $7::jsonb, $8, $9::jsonb, $10::bigint, $11::bigint, $12::bigint, $13::uuid, $14::uuid, $15::uuid,
             $16, $17::bigint, $18::bigint, $19::bigint)`,
    [id, actor.companyId, number, date, row.id, JSON.stringify(row.client_details ?? { name: row.client }), JSON.stringify(await issuerSnapshot(sql)), reason,
      JSON.stringify(lines), t.net, t.vat, gross, entryId, await activeLetterheadId(sql), actor.userId, row.currency, t.fxNet, t.fxVat, foreignGross],
  );
  await queueEtimsCreditNote(sql, deps, actor, { id, number, invoiceId: row.id, reasonCode: input.etimsReason });
  await stock.commit({ id, date });
  // The dollars credited are the database's own sum; both currencies reach nil together.
  const all = parts.every((p) => p.fxNet === left[p.line]) && left.every((net, i) => net === 0 || wanted.has(i));
  await sql.query(`update invoices set credited_minor = credited_minor + $2::bigint, status = $3 where id = $1::uuid`, [row.id, gross, all ? 'credited' : row.status]);
  await addEvent(sql, actor, 'invoice', row.id, 'credited', { detail: { creditNote: number, creditNoteId: id, amount: gross, foreignAmount: foreignGross } });
  await addEvent(sql, actor, 'credit_note', id, 'issued', { detail: { invoice: row.number } });
  await audit(sql, actor, 'credit_note.issued', 'credit_note', id, { number, invoice: row.number, gross, currency: row.currency, foreignGross, rate: row.fx_rate, reason });
  return getCreditNote(sql, actor, id);
}

export async function getCreditNote(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'view');
  if (!isUuid(id)) throw notFound('Credit note');
  const { rows } = await sql.query<{ id: string; number: string; issue_date: string; invoice_id: string; invoice_number: string; client_details: ClientOnDocument; issuer_details: Record<string, string | null>; reason: string; lines: unknown[]; net_minor: string; vat_minor: string; gross_minor: string; letterhead_id: string | null; fx_rate: string | null; fx_rate_day: string | null; fx_rate_source: 'cbk' | 'entered' | null } & FxColumns>(
    `select c.id, c.number, c.issue_date::text as issue_date, c.invoice_id, i.number as invoice_number, c.client_details, c.issuer_details, c.reason, c.lines,
            c.net_minor::text as net_minor, c.vat_minor::text as vat_minor, c.gross_minor::text as gross_minor, c.letterhead_id,
            ${fxColumns('c')}, i.fx_rate_used::text as fx_rate, i.fx_rate_day::text as fx_rate_day, (select x.source from fx_rates x where x.id = i.fx_rate_id) as fx_rate_source
       from credit_notes c join invoices i on i.id = c.invoice_id where c.id = $1::uuid`,
    [id],
  );
  const c = rows[0];
  if (!c) throw notFound('Credit note');
  const d = dollarsOf(c);
  let letterhead = null;
  if (c.letterhead_id) {
    const { rows: lh } = await sql.query<{ id: string; version: number; margins: unknown; has_next: boolean }>(
      `select id, version, margins, next_hash is not null as has_next from letterheads where id = $1::uuid`,
      [c.letterhead_id],
    );
    if (lh[0]) letterhead = { id: lh[0].id, version: lh[0].version, margins: lh[0].margins, hasNext: lh[0].has_next };
  }
  return {
    id: c.id, number: c.number, issueDate: c.issue_date, invoice: { id: c.invoice_id, number: c.invoice_number }, client: c.client_details.name,
    clientDetails: c.client_details, issuer: c.issuer_details, reason: c.reason, lines: c.lines, net: Number(c.net_minor), vat: Number(c.vat_minor),
    gross: Number(c.gross_minor), ...(d ? { currency: d.currency, foreign: { ...d.foreign, rate: c.fx_rate, rateDate: c.fx_rate_day, rateSource: c.fx_rate_source } } : {}), letterhead, timeline: await timeline(sql, actor, 'credit_note', c.id),
    etims: await documentEtims(sql, 'credit_note', c.id),
  };
}
