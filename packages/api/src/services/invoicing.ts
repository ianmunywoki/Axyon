import {
  Ledger,
  LedgerError,
  invoiceEntry,
  invoiceTotals,
  matchReceipt,
  receiptEntry,
  type Account,
  type Channel,
  type EntryInput,
  type Invoice,
  type PostedLine,
  type VatCode,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { assertCan, type Actor } from './permissions.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const VAT_CODES: readonly VatCode[] = ['standard', 'reduced', 'zero', 'exempt'];
const CHANNELS: readonly Channel[] = ['bank', 'mpesa', 'paystack'];
const MAX_LINES = 200;
/** KES 10 billion in cents: far above any real invoice, well inside exact integer range. */
const MAX_AMOUNT = 1_000_000_000_000;

export interface InvoiceLineInput {
  description: string;
  /** Amount before VAT, in cents (minor units). */
  net: number;
  vat: VatCode;
  /** Revenue account code; defaults to 4000. */
  account?: string;
  division?: string;
  project?: string;
  service?: string;
}

export interface CreateInvoiceInput {
  client: string;
  issueDate: string;
  dueDate?: string;
  lines: InvoiceLineInput[];
}

export interface ReceiptInput {
  date: string;
  channel: Channel;
  /** Money received, in cents. */
  amount: number;
  /** M-Pesa code, bank or Paystack reference. A reference can only be recorded once. */
  reference?: string;
}

function assertDate(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw badRequest('INVALID_DATE', `${label} must be a date like 2026-11-19`);
  }
  return value;
}

function assertAmount(value: unknown, label: string, allowZero = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value > MAX_AMOUNT) {
    throw badRequest('INVALID_AMOUNT', `${label} must be a whole number of cents${allowZero ? '' : ' above zero'}`);
  }
  return value;
}

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** One posting at a time per company, so sequence and document numbers never collide. */
async function lockCompany(sql: Sql, companyId: string): Promise<void> {
  await sql.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [companyId]);
}

async function ledgerFor(sql: Sql, companyId: string): Promise<Ledger> {
  const { rows } = await sql.query<{ code: string; name: string; type: Account['type']; statement_line: string; is_contra: boolean; is_active: boolean }>(
    `select code, name, type, statement_line, is_contra, is_active from accounts`,
  );
  const ledger = new Ledger({
    companyId,
    accounts: rows.map((r) => ({ code: r.code, name: r.name, type: r.type, statementLine: r.statement_line, contra: r.is_contra, active: r.is_active })),
  });
  const lock = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  if (lock.rows[0]) ledger.lockThrough(lock.rows[0].locked_through);
  return ledger;
}

/** Validate with the ledger engine, then write the entry. The database checks balance and period again. */
async function postEntry(sql: Sql, deps: Deps, ledger: Ledger, actor: Actor, input: EntryInput): Promise<string> {
  let checked: { lines: PostedLine[]; source: { type: string; id: string; documentId?: string } };
  try {
    checked = ledger.check(input);
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
  const id = deps.newId();
  const { rows } = await sql.query<{ next: string }>(`select (coalesce(max(seq), 0) + 1)::text as next from journal_entries`);
  await sql.query(
    `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by)
     values ($1::uuid, $2::uuid, $3::bigint, $4::date, $5, $6, $7, $8, $9::uuid, $10::uuid)`,
    [id, actor.companyId, rows[0]!.next, input.date, input.memo, checked.source.type, checked.source.id, checked.source.documentId ?? null, input.preparedBy, input.approvedBy ?? null],
  );
  let n = 0;
  for (const l of checked.lines) {
    const d = l.dimensions;
    await sql.query(
      `insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor, division, client, project, service, person, cost_centre, memo)
       values ($1::uuid, $2::uuid, $3, $4, $5::bigint, $6::bigint, $7, $8, $9, $10, $11, $12, $13)`,
      [id, actor.companyId, ++n, l.account, l.debit, l.credit, d.division ?? null, d.client ?? null, d.project ?? null, d.service ?? null, d.person ?? null, d.costCentre ?? null, l.memo ?? null],
    );
  }
  return id;
}

async function audit(sql: Sql, actor: Actor, action: string, targetType: string, targetId: string, detail: Record<string, unknown>, event?: string) {
  await sql.query(
    `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb)`,
    [actor.companyId, actor.userId, action, targetType, targetId, JSON.stringify(detail)],
  );
  if (event) {
    await sql.query(
      `insert into activity_events (company_id, type, subject_type, subject_id, payload) values ($1::uuid, $2, $3, $4, $5::jsonb)`,
      [actor.companyId, event, targetType, targetId, JSON.stringify(detail)],
    );
  }
}

export async function createInvoice(sql: Sql, deps: Deps, actor: Actor, input: CreateInvoiceInput) {
  assertCan(actor, 'invoices', 'create');
  const client = String(input?.client ?? '').trim();
  if (!client || client.length > 200) throw badRequest('INVALID_CLIENT', 'Enter the client');
  const issueDate = assertDate(input.issueDate, 'Issue date');
  const dueDate = input.dueDate === undefined ? addDays(issueDate, 30) : assertDate(input.dueDate, 'Due date');
  if (dueDate < issueDate) throw badRequest('INVALID_DATE', 'The due date cannot be before the issue date');
  if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > MAX_LINES) {
    throw badRequest('INVALID_LINES', `An invoice needs between 1 and ${MAX_LINES} lines`);
  }

  await lockCompany(sql, actor.companyId);
  const ledger = await ledgerFor(sql, actor.companyId);

  const lines = input.lines.map((l, i) => {
    const description = String(l?.description ?? '').trim();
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
    return { description, net: assertAmount(l.net, `Line ${i + 1} amount`), vat: l.vat, revenueAccount: account, dimensions: dims };
  });

  const { rows: countRows } = await sql.query<{ n: string }>(`select count(*)::text as n from invoices`);
  const number = `INV-${issueDate.slice(0, 4)}-${String(Number(countRows[0]!.n) + 1).padStart(4, '0')}`;
  const invoice: Invoice = { id: deps.newId(), number, date: issueDate, client, lines, preparedBy: actor.userId };

  let totals;
  try {
    totals = invoiceTotals(invoice);
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
  const entryId = await postEntry(sql, deps, ledger, actor, invoiceEntry(invoice));
  await sql.query(
    `insert into invoices (id, company_id, number, issue_date, due_date, client, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
     values ($1::uuid, $2::uuid, $3, $4::date, $5::date, $6, $7::jsonb, $8::bigint, $9::bigint, $10::bigint, $11::uuid, $12::uuid)`,
    [invoice.id, actor.companyId, number, issueDate, dueDate, client, JSON.stringify(lines), totals.net, totals.vat, totals.gross, entryId, actor.userId],
  );
  await audit(sql, actor, 'invoice.issued', 'invoice', invoice.id, { number, gross: totals.gross, client }, 'invoice.issued');
  return getInvoice(sql, actor, invoice.id);
}

interface InvoiceRow {
  id: string;
  number: string;
  issue_date: string;
  due_date: string;
  client: string;
  lines: Invoice['lines'];
  net_minor: string;
  vat_minor: string;
  gross_minor: string;
  status: string;
  created_by: string;
  journal_entry_id: string;
}

async function invoiceRow(sql: Sql, id: string): Promise<InvoiceRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Invoice');
  const { rows } = await sql.query<InvoiceRow>(
    `select id, number, issue_date::text as issue_date, due_date::text as due_date, client, lines,
            net_minor::text as net_minor, vat_minor::text as vat_minor, gross_minor::text as gross_minor,
            status, created_by, journal_entry_id
       from invoices where id = $1::uuid`,
    [id],
  );
  if (!rows[0]) throw notFound('Invoice');
  return rows[0];
}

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
  const gross = Number(row.gross_minor);
  const settled = receipts.reduce((t, r) => t + Number(r.amount_minor) + Number(r.withheld_income_tax_minor) + Number(r.withheld_vat_minor), 0);
  return {
    id: row.id,
    number: row.number,
    client: row.client,
    issueDate: row.issue_date,
    dueDate: row.due_date,
    status: row.status,
    lines: row.lines,
    net: Number(row.net_minor),
    vat: Number(row.vat_minor),
    gross,
    outstanding: gross - settled,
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

export async function listInvoices(sql: Sql, actor: Actor, opts: { status?: string; limit?: number } = {}) {
  assertCan(actor, 'invoices', 'view');
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
  const { rows } = await sql.query<{ id: string; number: string; client: string; issue_date: string; due_date: string; status: string; gross_minor: string }>(
    `select id, number, client, issue_date::text as issue_date, due_date::text as due_date, status, gross_minor::text as gross_minor
       from invoices where ($1::text is null or status = $1::text) order by issue_date desc, number desc limit $2::int`,
    [opts.status ?? null, limit],
  );
  return rows.map((r) => ({ id: r.id, number: r.number, client: r.client, issueDate: r.issue_date, dueDate: r.due_date, status: r.status, gross: Number(r.gross_minor) }));
}

export async function recordReceipt(sql: Sql, deps: Deps, actor: Actor, invoiceId: string, input: ReceiptInput) {
  assertCan(actor, 'payments', 'create');
  const date = assertDate(input?.date, 'Payment date');
  if (!CHANNELS.includes(input.channel)) throw badRequest('INVALID_CHANNEL', `Channel must be one of ${CHANNELS.join(', ')}`);
  const amount = assertAmount(input.amount, 'Amount');
  const reference = input.reference ? String(input.reference).trim().toUpperCase().slice(0, 100) : null;

  await lockCompany(sql, actor.companyId);
  const row = await invoiceRow(sql, invoiceId);
  if (row.status === 'void') throw conflict('INVOICE_VOID', 'This invoice was voided');
  if (date < row.issue_date) throw badRequest('INVALID_DATE', 'A payment cannot be dated before its invoice');

  const invoice: Invoice = { id: row.id, number: row.number, date: row.issue_date, client: row.client, lines: row.lines, preparedBy: row.created_by };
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

export async function trialBalanceReport(sql: Sql, actor: Actor, asOf: string) {
  assertCan(actor, 'reports', 'view');
  assertDate(asOf, 'As-of date');
  const { rows } = await sql.query<{ code: string; name: string; type: string; debit: string; credit: string }>(
    `select a.code, a.name, a.type, sum(l.debit_minor)::text as debit, sum(l.credit_minor)::text as credit
       from journal_lines l
       join journal_entries e on e.id = l.entry_id
       join accounts a on a.code = l.account_code
      where e.entry_date <= $1::date
      group by a.code, a.name, a.type
      order by a.code`,
    [asOf],
  );
  const lines = rows
    .map((r) => {
      const net = Number(r.debit) - Number(r.credit);
      return { code: r.code, name: r.name, type: r.type, debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 };
    })
    .filter((r) => r.debit || r.credit);
  return {
    asOf,
    lines,
    totalDebit: lines.reduce((t, l) => t + l.debit, 0),
    totalCredit: lines.reduce((t, l) => t + l.credit, 0),
  };
}
