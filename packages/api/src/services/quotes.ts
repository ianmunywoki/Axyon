import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { audit, ledgerFor, lockCompany } from './books.js';
import { clientForInvoice } from './clients.js';
import { activeLetterheadId, addEvent, assertMayChargeVat, cleanLines, clientSnapshot, issuerSnapshot, lineTotals, nextNumber, timeline, type ClientOnDocument, type LineInput } from './documents.js';
import { assertDollarsOn, cleanCurrency, dollarsOf, fxColumns, linesAgain, rateForDocument, toDollarLines, type FxColumns } from './fx-documents.js';
import { createInvoice } from './invoicing.js';
import { assertCan, type Actor } from './permissions.js';
import { addDays, assertDate, isUuid, kenyaDate, optionalText } from './validate.js';

// Quotes: what the client is offered before any invoice. Nothing reaches the books until a quote
// becomes an invoice, so quotes need no approval and can be declined or left to expire.

export interface QuoteInput {
  clientId: string;
  issueDate: string;
  /** How many days the offer stands. Default 30. */
  validDays?: number;
  expiryDate?: string;
  poNumber?: string | null;
  notes?: string | null;
  lines: LineInput[];
  /** KES unless said. In USD the lines' prices and amounts are dollars. */
  currency?: string;
  /** The rate the form showed. With another in force by now, nothing is saved. */
  seenRateId?: string | null;
}

type QuoteRow = {
  id: string; number: string; issue_date: string; expiry_date: string; client_id: string; client_details: ClientOnDocument;
  issuer_details: Record<string, string | null>; po_number: string | null; notes: string | null; lines: unknown[];
  net_minor: string; vat_minor: string; gross_minor: string; status: string; responded_at: string | null;
  responded_name: string | null; responded_via: string | null; invoice_id: string | null; letterhead_id: string | null;
} & FxColumns;

const QUOTE_COLUMNS = `q.id, q.number, q.issue_date::text as issue_date, q.expiry_date::text as expiry_date, q.client_id, q.client_details, q.issuer_details,
  q.po_number, q.notes, q.lines, q.net_minor::text as net_minor, q.vat_minor::text as vat_minor, q.gross_minor::text as gross_minor,
  q.status, q.responded_at::text as responded_at, q.responded_name, q.responded_via, q.invoice_id, q.letterhead_id, ${fxColumns('q')}`;

/** Open quotes past their expiry date read as expired; the stored status stays "open". */
const shownStatus = (status: string, expiry: string, today: string) => (status === 'open' && expiry < today ? 'expired' : status);

export async function createQuote(sql: Sql, deps: Deps, actor: Actor, input: QuoteInput) {
  assertCan(actor, 'invoices', 'create');
  const c = await clientForInvoice(sql, input?.clientId);
  const issueDate = assertDate(input.issueDate, 'Quote date');
  const today = kenyaDate(deps.now());
  if (issueDate > addDays(today, 60)) throw badRequest('INVALID_DATE', 'A quote can be dated at most 60 days ahead');
  const validDays = input.validDays ?? 30;
  if (!Number.isInteger(validDays) || validDays < 1 || validDays > 365) throw badRequest('INVALID_VALIDITY', 'A quote stands for between 1 and 365 days');
  const expiryDate = input.expiryDate === undefined ? addDays(issueDate, validDays) : assertDate(input.expiryDate, 'Valid until');
  if (expiryDate < issueDate) throw badRequest('INVALID_DATE', 'The quote cannot expire before its date');

  const currency = cleanCurrency(input.currency);

  await lockCompany(sql, actor.companyId);
  if (currency !== 'KES') await assertDollarsOn(sql);
  const ledger = await ledgerFor(sql, actor.companyId);
  const cleaned = cleanLines(ledger, input.lines);
  assertMayChargeVat(actor, cleaned);
  // The shillings of a dollar quote are for lists here, at its day's rate or today's. The client never sees
  // them, and the invoice takes its own day's.
  const rate = currency === 'KES' ? null : await rateForDocument(sql, actor, 'quote', issueDate < today ? issueDate : today, input.seenRateId);
  const dollar = rate ? toDollarLines(cleaned, rate.rate, issueDate) : null;
  const lines = dollar ? dollar.lines : cleaned;
  const totals = dollar ? dollar.totals : lineTotals(cleaned, issueDate);
  const number = await nextNumber(sql, 'quotes', 'QUO', issueDate);
  const id = deps.newId();
  await sql.query(
    `insert into quotes (id, company_id, number, issue_date, expiry_date, client_id, client_details, issuer_details, po_number, notes, lines,
                         net_minor, vat_minor, gross_minor, letterhead_id, created_by, currency, fx_rate_id, fx_net_minor, fx_vat_minor, fx_gross_minor)
     values ($1::uuid, $2::uuid, $3, $4::date, $5::date, $6::uuid, $7::jsonb, $8::jsonb, $9, $10, $11::jsonb, $12::bigint, $13::bigint, $14::bigint, $15::uuid, $16::uuid,
             $17, $18::uuid, $19::bigint, $20::bigint, $21::bigint)`,
    [id, actor.companyId, number, issueDate, expiryDate, c.id, JSON.stringify(clientSnapshot(c)), JSON.stringify(await issuerSnapshot(sql)),
      optionalText(input.poNumber, 60, 'Client reference'), optionalText(input.notes, 1000, 'Note'), JSON.stringify(lines),
      totals.net, totals.vat, totals.gross, await activeLetterheadId(sql), actor.userId,
      currency, rate?.id ?? null, dollar?.dollars.net ?? null, dollar?.dollars.vat ?? null, dollar?.dollars.gross ?? null],
  );
  await addEvent(sql, actor, 'quote', id, 'issued');
  await audit(sql, actor, 'quote.issued', 'quote', id, { number, gross: totals.gross, client: c.name, clientCode: c.code, ...(dollar ? { currency, foreignGross: dollar.dollars.gross } : {}) });
  return getQuote(sql, deps, actor, id);
}

async function quoteRow(sql: Sql, id: string, forUpdate = false): Promise<QuoteRow> {
  if (!isUuid(id)) throw notFound('Quote');
  // forUpdate: hold the row, so a client answering from their link at the same moment waits for us.
  const { rows } = await sql.query<QuoteRow>(`select ${QUOTE_COLUMNS} from quotes q where q.id = $1::uuid${forUpdate ? ' for update' : ''}`, [id]);
  if (!rows[0]) throw notFound('Quote');
  return rows[0];
}

export async function getQuote(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'view');
  const q = await quoteRow(sql, id);
  let letterhead = null;
  if (q.letterhead_id) {
    const { rows } = await sql.query<{ id: string; version: number; margins: unknown; has_next: boolean }>(
      `select id, version, margins, next_hash is not null as has_next from letterheads where id = $1::uuid`,
      [q.letterhead_id],
    );
    if (rows[0]) letterhead = { id: rows[0].id, version: rows[0].version, margins: rows[0].margins, hasNext: rows[0].has_next };
  }
  let invoice = null;
  if (q.invoice_id) {
    const { rows } = await sql.query<{ id: string; number: string }>(`select id, number from invoices where id = $1::uuid`, [q.invoice_id]);
    invoice = rows[0] ?? null;
  }
  return {
    id: q.id,
    number: q.number,
    issueDate: q.issue_date,
    expiryDate: q.expiry_date,
    client: q.client_details.name,
    clientDetails: q.client_details,
    issuer: q.issuer_details,
    poNumber: q.po_number,
    notes: q.notes,
    lines: q.lines,
    net: Number(q.net_minor),
    vat: Number(q.vat_minor),
    gross: Number(q.gross_minor),
    /** Only on a quote in dollars. Its shillings are for lists here: they change on the invoice's day. */
    ...dollarsOf(q),
    status: shownStatus(q.status, q.expiry_date, kenyaDate(deps.now())),
    response: q.responded_at ? { at: q.responded_at, name: q.responded_name, via: q.responded_via } : null,
    invoice,
    letterhead,
    timeline: await timeline(sql, actor, 'quote', q.id),
  };
}

export async function listQuotes(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'invoices', 'view');
  const today = kenyaDate(deps.now());
  const { rows } = await sql.query<QuoteRow>(`select ${QUOTE_COLUMNS} from quotes q order by q.issue_date desc, q.number desc limit 500`);
  return rows.map((q) => ({
    id: q.id,
    number: q.number,
    client: q.client_details.name,
    clientCode: q.client_details.code,
    clientId: q.client_id,
    issueDate: q.issue_date,
    expiryDate: q.expiry_date,
    gross: Number(q.gross_minor),
    ...dollarsOf(q),
    status: shownStatus(q.status, q.expiry_date, today),
    invoiceId: q.invoice_id,
  }));
}

export async function nextQuoteNumber(sql: Sql, actor: Actor, issueDate: string) {
  assertCan(actor, 'invoices', 'view');
  return { number: await nextNumber(sql, 'quotes', 'QUO', assertDate(issueDate, 'Quote date')) };
}

/** The team records the client's answer (by phone, email, a signed copy). */
export async function respondToQuote(sql: Sql, deps: Deps, actor: Actor, id: string, input: { accept?: boolean; name?: string }) {
  assertCan(actor, 'invoices', 'edit');
  if (typeof input?.accept !== 'boolean') throw badRequest('INVALID_DECISION', 'Accepted or declined?');
  const name = optionalText(input.name, 120, 'Who answered') ?? 'Recorded by the team';
  await lockCompany(sql, actor.companyId);
  const q = await quoteRow(sql, id, true);
  if (q.status !== 'open') throw conflict('QUOTE_CLOSED', `This quote is already ${q.status}`);
  const status = input.accept ? 'accepted' : 'declined';
  await sql.query(`update quotes set status = $2, responded_at = now(), responded_name = $3, responded_via = 'staff' where id = $1::uuid and status = 'open'`, [id, status, name]);
  await addEvent(sql, actor, 'quote', id, status, { detail: { name, via: 'staff' } });
  await audit(sql, actor, `quote.${status}`, 'quote', id, { number: q.number, name, via: 'staff' });
  return getQuote(sql, deps, actor, id);
}

/** Turn an open or accepted quote into an invoice: same client, lines and currency, posted to the books. A dollar one takes the rate of the invoice's day. */
export async function convertQuote(sql: Sql, deps: Deps, actor: Actor, id: string, input: { issueDate?: string; seenRateId?: string | null } = {}) {
  assertCan(actor, 'invoices', 'create');
  // Lock first, so two people pressing Convert at once can't make two invoices.
  await lockCompany(sql, actor.companyId);
  const q = await quoteRow(sql, id, true);
  if (q.status === 'converted') throw conflict('ALREADY_INVOICED', 'This quote has already been invoiced');
  if (q.status === 'declined') throw conflict('QUOTE_DECLINED', 'The client declined this quote');
  const issueDate = input.issueDate ? assertDate(input.issueDate, 'Invoice date') : kenyaDate(deps.now());
  const lines = linesAgain(q.lines as Parameters<typeof linesAgain>[0]);
  const invoice = await createInvoice(sql, deps, actor, { clientId: q.client_id, issueDate, poNumber: q.po_number, notes: q.notes, lines, currency: q.currency, seenRateId: input.seenRateId }, { quoteId: q.id });
  await sql.query(
    `update quotes set status = 'converted', invoice_id = $2::uuid,
            responded_at = coalesce(responded_at, now()), responded_via = coalesce(responded_via, 'staff') where id = $1::uuid`,
    [id, invoice.id],
  );
  await addEvent(sql, actor, 'quote', id, 'converted', { detail: { invoice: invoice.number, invoiceId: invoice.id } });
  await audit(sql, actor, 'quote.converted', 'quote', id, { number: q.number, invoice: invoice.number });
  return invoice;
}
