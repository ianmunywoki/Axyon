import {
  LedgerError,
  invoiceEntry,
  invoiceTotals,
  matchReceipt,
  receiptEntry,
  rulesFor,
  applyRate,
  type Account,
  type Channel,
  type Invoice,
  type VatCode,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { clientForInvoice } from './clients.js';
import { addDays, assertAmount, assertDate, isUuid, kenyaDate, lineNet, optionalText } from './validate.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { assertCan, type Actor } from './permissions.js';

const VAT_CODES: readonly VatCode[] = ['standard', 'reduced', 'zero', 'exempt'];
const CHANNELS: readonly Channel[] = ['bank', 'mpesa', 'paystack'];
const MAX_LINES = 200;

export interface InvoiceLineInput {
  description: string;
  /** Quantity, up to two decimal places. With `rate`, the line amount is quantity × rate. */
  quantity?: number;
  /** Price per unit before VAT, in cents. */
  rate?: number;
  /** Amount before VAT, in cents. Worked out from quantity × rate when a rate is given. */
  net?: number;
  vat: VatCode;
  /** Revenue account code; defaults to 4000. */
  account?: string;
  division?: string;
  project?: string;
  service?: string;
}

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
}

/** What appears on the invoice about the client, kept with it so later edits never change an issued document. */
export interface ClientOnInvoice {
  id: string;
  code: string;
  name: string;
  country: string;
  kraPin: string | null;
  taxId: string | null;
  email: string | null;
  address: string | null;
  contactName: string | null;
  withholdsIncomeTax: boolean;
  withholdsVat: boolean;
}

export interface ReceiptInput {
  date: string;
  channel: Channel;
  /** Money received, in cents. */
  amount: number;
  /** M-Pesa code, bank or Paystack reference. A reference can only be recorded once. */
  reference?: string;
}

/** What the client is expected to withhold, so the company knows what will actually arrive. */
export function expectedWithholding(net: number, vat: number, issueDate: string, client: Pick<ClientOnInvoice, 'withholdsIncomeTax' | 'withholdsVat'>) {
  const pack = rulesFor(issueDate);
  const incomeTax = client.withholdsIncomeTax ? applyRate(net, pack.withholdingIncomeTax.professionalResident) : 0;
  const withheldVat = client.withholdsVat && vat > 0 ? applyRate(net, pack.withholdingVat) : 0;
  return { incomeTax, vat: withheldVat, receive: net + vat - incomeTax - withheldVat };
}

function lineAmount(l: InvoiceLineInput, i: number): { quantity?: number; rate?: number; net: number } {
  if (l.rate !== undefined) {
    const rate = assertAmount(l.rate, `Line ${i + 1} price`, true);
    const quantity = l.quantity ?? 1;
    const net = typeof quantity === 'number' && quantity <= 1_000_000 ? lineNet(quantity, rate) : null;
    if (net === null) throw badRequest('INVALID_QUANTITY', `Line ${i + 1}: quantity must be above zero, with at most two decimal places`);
    return { quantity, rate, net: assertAmount(net, `Line ${i + 1} amount`) };
  }
  return { net: assertAmount(l.net, `Line ${i + 1} amount`) };
}

export async function createInvoice(sql: Sql, deps: Deps, actor: Actor, input: CreateInvoiceInput) {
  assertCan(actor, 'invoices', 'create');
  const c = await clientForInvoice(sql, input?.clientId);
  const issueDate = assertDate(input.issueDate, 'Issue date');
  const today = kenyaDate(deps.now());
  if (issueDate > addDays(today, 60)) throw badRequest('INVALID_DATE', 'An invoice can be dated at most 60 days ahead');
  const termsDays = input.termsDays ?? c.paymentTermsDays;
  if (!Number.isInteger(termsDays) || termsDays < 0 || termsDays > 365) throw badRequest('INVALID_TERMS', 'Payment terms are between 0 and 365 days');
  const dueDate = input.dueDate === undefined ? addDays(issueDate, termsDays) : assertDate(input.dueDate, 'Due date');
  if (dueDate < issueDate) throw badRequest('INVALID_DATE', 'The due date cannot be before the issue date');
  if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > MAX_LINES) {
    throw badRequest('INVALID_LINES', `An invoice needs between 1 and ${MAX_LINES} lines`);
  }
  const poNumber = optionalText(input.poNumber, 60, 'Purchase order number');
  const notes = optionalText(input.notes, 1000, 'Note');

  await lockCompany(sql, actor.companyId);
  const ledger = await ledgerFor(sql, actor.companyId);

  const lines = input.lines.map((l, i) => {
    if (!l || typeof l !== 'object') throw badRequest('INVALID_LINES', `Line ${i + 1} is not valid`);
    const description = String(l.description ?? '').trim();
    if (!description || description.length > 500) throw badRequest('INVALID_LINES', `Line ${i + 1} needs a description`);
    if (!VAT_CODES.includes(l.vat)) throw badRequest('INVALID_VAT', `Line ${i + 1}: VAT must be one of ${VAT_CODES.join(', ')}`);
    const account = l.account ?? '4000';
    let acc: Account;
    try {
      acc = ledger.account(account);
    } catch {
      throw badRequest('INVALID_ACCOUNT', `Line ${i + 1}: account ${account} does not exist`);
    }
    if (acc.type !== 'revenue' || acc.contra) throw badRequest('INVALID_ACCOUNT', `Line ${i + 1}: ${account} is not a revenue account`);
    const dims: Record<string, string> = {};
    for (const k of ['division', 'project', 'service'] as const) if (l[k]) dims[k] = String(l[k]).slice(0, 100);
    return { description, ...lineAmount(l, i), vat: l.vat, revenueAccount: account, dimensions: dims };
  });

  // Numbers restart each year: INV-2026-0001, INV-2027-0001 ...
  const year = issueDate.slice(0, 4);
  const { rows: countRows } = await sql.query<{ n: number }>(
    `select coalesce(max(substring(number from '^INV-[0-9]{4}-([0-9]+)$')::int), 0)::int as n from invoices where number like $1`,
    [`INV-${year}-%`],
  );
  const number = `INV-${year}-${String(countRows[0]!.n + 1).padStart(4, '0')}`;
  // The ledger tags each line with the client ID, which never changes even if the name does.
  const invoice: Invoice = { id: deps.newId(), number, date: issueDate, client: c.code, lines, preparedBy: actor.userId };

  let totals;
  try {
    totals = invoiceTotals(invoice);
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
  const snapshot: ClientOnInvoice = {
    id: c.id, code: c.code, name: c.name, country: c.country, kraPin: c.kraPin, taxId: c.taxId, email: c.email,
    address: c.address, contactName: c.contactName, withholdsIncomeTax: c.withholdsIncomeTax, withholdsVat: c.withholdsVat,
  };
  // The company as printed today, kept with the invoice: a later change of address or paybill never
  // rewrites an invoice that has already gone out.
  const { rows: issuerRows } = await sql.query<Record<string, string | null>>(
    `select c.legal_name, c.trading_name, c.kra_pin, c.address, c.phone, c.email, c.website, c.payment_instructions, b.document_footer
       from companies c left join company_branding b on b.company_id = c.id`,
  );
  const ir = issuerRows[0]!;
  const issuer = {
    legalName: ir.legal_name, tradingName: ir.trading_name, kraPin: ir.kra_pin, address: ir.address, phone: ir.phone,
    email: ir.email, website: ir.website, paymentInstructions: ir.payment_instructions, documentFooter: ir.document_footer ?? null,
  };
  // Documents go out on the letterhead in use today, and keep it for good.
  const { rows: lh } = await sql.query<{ id: string }>(
    `select l.id from letterheads l join company_branding b on b.company_id = l.company_id and b.document_style = 'letterhead' where l.active`,
  );

  const entryId = await postEntry(sql, deps, ledger, actor, invoiceEntry(invoice));
  await sql.query(
    `insert into invoices (id, company_id, number, issue_date, due_date, client, client_id, client_details, po_number, terms_days, notes, letterhead_id,
                           lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by, issuer_details)
     values ($1::uuid, $2::uuid, $3, $4::date, $5::date, $6, $7::uuid, $8::jsonb, $9, $10::int, $11, $12::uuid,
             $13::jsonb, $14::bigint, $15::bigint, $16::bigint, $17::uuid, $18::uuid, $19::jsonb)`,
    [invoice.id, actor.companyId, number, issueDate, dueDate, c.name, c.id, JSON.stringify(snapshot), poNumber, termsDays, notes, lh[0]?.id ?? null,
      JSON.stringify(lines), totals.net, totals.vat, totals.gross, entryId, actor.userId, JSON.stringify(issuer)],
  );
  await audit(sql, actor, 'invoice.issued', 'invoice', invoice.id, { number, gross: totals.gross, client: c.name, clientCode: c.code }, 'invoice.issued');
  return getInvoice(sql, actor, invoice.id);
}

interface InvoiceRow {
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
  lines: (Invoice['lines'][number] & { quantity?: number; rate?: number })[];
  net_minor: string;
  vat_minor: string;
  gross_minor: string;
  status: string;
  created_by: string;
  journal_entry_id: string;
}

async function invoiceRow(sql: Sql, id: string): Promise<InvoiceRow> {
  if (!isUuid(id)) throw notFound('Invoice');
  const { rows } = await sql.query<InvoiceRow>(
    `select id, number, issue_date::text as issue_date, due_date::text as due_date, client, client_id, client_details, issuer_details, po_number, terms_days, notes,
            letterhead_id, lines, net_minor::text as net_minor, vat_minor::text as vat_minor, gross_minor::text as gross_minor,
            status, created_by, journal_entry_id
       from invoices where id = $1::uuid`,
    [id],
  );
  if (!rows[0]) throw notFound('Invoice');
  return rows[0];
}

/** The client tag used in the ledger for this invoice: the client ID, or the name for invoices from before clients existed. */
const ledgerClient = (row: InvoiceRow) => row.client_details?.code ?? row.client;

async function settledOn(sql: Sql, invoiceId: string): Promise<number> {
  const { rows } = await sql.query<{ settled: string }>(
    `select coalesce(sum(amount_minor + withheld_income_tax_minor + withheld_vat_minor), 0)::text as settled from receipts where invoice_id = $1::uuid`,
    [invoiceId],
  );
  return Number(rows[0]!.settled);
}

export async function getInvoice(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'view');
  const row = await invoiceRow(sql, id);
  const { rows: receipts } = await sql.query<{ id: string; receipt_date: string; channel: string; reference: string | null; amount_minor: string; withheld_income_tax_minor: string; withheld_vat_minor: string; match_kind: string }>(
    `select id, receipt_date::text as receipt_date, channel, reference, amount_minor::text as amount_minor,
            withheld_income_tax_minor::text as withheld_income_tax_minor, withheld_vat_minor::text as withheld_vat_minor, match_kind
       from receipts where invoice_id = $1::uuid order by created_at, id`,
    [id],
  );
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
  const settled = receipts.reduce((t, r) => t + Number(r.amount_minor) + Number(r.withheld_income_tax_minor) + Number(r.withheld_vat_minor), 0);
  const client = row.client_details;
  return {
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
    outstanding: gross - settled,
    expected: client ? expectedWithholding(net, vat, row.issue_date, client) : null,
    letterhead,
    journalEntryId: row.journal_entry_id,
    receipts: actor.can('payments', 'view')
      ? receipts.map((r) => ({
          id: r.id,
          date: r.receipt_date,
          channel: r.channel,
          reference: r.reference,
          amount: Number(r.amount_minor),
          withheldIncomeTax: Number(r.withheld_income_tax_minor),
          withheldVat: Number(r.withheld_vat_minor),
          match: r.match_kind,
        }))
      : undefined,
  };
}

/** The number the next invoice dated `issueDate` will get, for the editor to show. */
export async function nextInvoiceNumber(sql: Sql, actor: Actor, issueDate: string) {
  assertCan(actor, 'invoices', 'view');
  const year = assertDate(issueDate, 'Issue date').slice(0, 4);
  const { rows } = await sql.query<{ n: number }>(
    `select coalesce(max(substring(number from '^INV-[0-9]{4}-([0-9]+)$')::int), 0)::int as n from invoices where number like $1`,
    [`INV-${year}-%`],
  );
  return { number: `INV-${year}-${String(rows[0]!.n + 1).padStart(4, '0')}` };
}

export async function listInvoices(sql: Sql, deps: Deps, actor: Actor, opts: { status?: string; clientId?: string; q?: string; limit?: number } = {}) {
  assertCan(actor, 'invoices', 'view');
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500);
  const today = kenyaDate(deps.now());
  const overdue = opts.status === 'overdue';
  const status = overdue ? null : opts.status ?? null;
  const q = opts.q?.trim() ? `%${opts.q.trim().toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;
  const { rows } = await sql.query<{ id: string; number: string; client: string; client_id: string | null; client_code: string | null; issue_date: string; due_date: string; status: string; gross_minor: string; settled: string }>(
    `select i.id, i.number, i.client, i.client_id, i.client_details->>'code' as client_code, i.issue_date::text as issue_date, i.due_date::text as due_date,
            i.status, i.gross_minor::text as gross_minor,
            coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id), 0)::text as settled
       from invoices i
      where ($1::text is null or i.status = $1::text)
        and (not $2::boolean or (i.status in ('issued', 'part_paid') and i.due_date < $3::date))
        and ($4::uuid is null or i.client_id = $4::uuid)
        and ($5::text is null or lower(i.number) like $5 or lower(i.client) like $5 or lower(coalesce(i.client_details->>'code', '')) like $5)
      order by i.issue_date desc, i.number desc limit $6::int`,
    [status, overdue, today, isUuid(opts.clientId) ? opts.clientId : null, q, limit],
  );
  return rows.map((r) => {
    const gross = Number(r.gross_minor);
    const outstanding = r.status === 'void' ? 0 : gross - Number(r.settled);
    return {
      id: r.id,
      number: r.number,
      client: r.client,
      clientId: r.client_id,
      clientCode: r.client_code,
      issueDate: r.issue_date,
      dueDate: r.due_date,
      status: r.status,
      gross,
      outstanding,
      daysOverdue: outstanding > 0 && r.due_date < today ? Math.round((Date.parse(today) - Date.parse(r.due_date)) / 86_400_000) : 0,
    };
  });
}

export async function recordReceipt(sql: Sql, deps: Deps, actor: Actor, invoiceId: string, input: ReceiptInput) {
  assertCan(actor, 'payments', 'create');
  const date = assertDate(input?.date, 'Payment date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'A payment cannot be dated in the future');
  if (!CHANNELS.includes(input.channel)) throw badRequest('INVALID_CHANNEL', `Channel must be one of ${CHANNELS.join(', ')}`);
  const amount = assertAmount(input.amount, 'Amount');
  const reference = input.reference ? String(input.reference).trim().toUpperCase().slice(0, 100) : null;

  await lockCompany(sql, actor.companyId);
  const row = await invoiceRow(sql, invoiceId);
  if (row.status === 'void') throw conflict('INVOICE_VOID', 'This invoice was voided');
  if (date < row.issue_date) throw badRequest('INVALID_DATE', 'A payment cannot be dated before its invoice');

  const invoice: Invoice = { id: row.id, number: row.number, date: row.issue_date, client: ledgerClient(row), lines: row.lines, preparedBy: row.created_by };
  const gross = Number(row.gross_minor);
  const outstanding = gross - (await settledOn(sql, row.id));
  if (outstanding <= 0) throw conflict('ALREADY_PAID', `Invoice ${row.number} is already paid`);

  const match = matchReceipt(amount, invoice, { outstanding });
  if (match.kind === 'overpayment') {
    throw unprocessable('OVERPAYMENT', `This is more than the ${outstanding / 100} KES still owed on ${row.number}. Overpayments and credits come in a later release.`);
  }

  const receiptId = deps.newId();
  const ledger = await ledgerFor(sql, actor.companyId);
  const entryId = await postEntry(sql, deps, ledger, actor, receiptEntry({ id: receiptId, date, channel: input.channel, amount, preparedBy: actor.userId }, invoice, match));
  try {
    await sql.query(
      `insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by)
       values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, $6, $7::bigint, $8::bigint, $9::bigint, $10, $11::uuid, $12::uuid)`,
      [receiptId, actor.companyId, row.id, date, input.channel, reference, amount, match.withheldIncomeTax, match.withheldVat, match.kind, entryId, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_PAYMENT', `Payment ${reference} has already been recorded`);
    throw err;
  }
  const remaining = outstanding - (amount + match.withheldIncomeTax + match.withheldVat);
  await sql.query(`update invoices set status = $2 where id = $1::uuid`, [row.id, remaining <= 0 ? 'paid' : 'part_paid']);
  await audit(sql, actor, 'payment.recorded', 'receipt', receiptId, { invoice: row.number, client: row.client, amount, channel: input.channel, match: match.kind, reference }, 'payment.received');
  return { receiptId, match: match.kind, withheldIncomeTax: match.withheldIncomeTax, withheldVat: match.withheldVat, invoice: await getInvoice(sql, actor, row.id) };
}
