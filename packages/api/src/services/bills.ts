import {
  ACCOUNTS,
  billEntry,
  billPaymentEntry,
  billTotals,
  LedgerError,
  rulesFor,
  withholdingOnBill,
  withholdingTaxDueDate,
  type Bill,
  type BillFlag,
  type Ledger,
  type VatCode,
  type WhtCategory,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { VAT_CODES } from './documents.js';
import { assertCan, type Actor } from './permissions.js';
import { addDays, assertAmount, assertDate, isUuid, kenyaDate, optionalBool, optionalText } from './validate.js';

// Money out: suppliers, their bills, and paying them. Withholding tax is worked out from the
// supplier's category and residence, and deducted when the bill is paid (it is owed to KRA).

const KRA_PIN = /^[AP][0-9]{9}[A-Z]$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WHT: WhtCategory[] = ['none', 'professional', 'management', 'training'];
const PAY_CHANNELS = ['bank', 'mpesa'] as const;

// ------------------------------------------------------------------ suppliers

export interface SupplierInput {
  name?: string;
  country?: string;
  kraPin?: string | null;
  taxId?: string | null;
  email?: string | null;
  phone?: string | null;
  contactName?: string | null;
  resident?: boolean;
  whtCategory?: string;
  defaultAccount?: string | null;
  paymentTermsDays?: number;
  notes?: string | null;
}

const SUPPLIER_COLUMNS = `s.id, s.code, s.name, s.country, s.kra_pin, s.tax_id, s.email, s.phone, s.contact_name, s.resident, s.wht_category,
  s.default_account, s.payment_terms_days, s.notes, s.archived_at::text as archived_at, s.created_at::text as created_at`;

interface SupplierRow {
  id: string; code: string; name: string; country: string; kra_pin: string | null; tax_id: string | null; email: string | null;
  phone: string | null; contact_name: string | null; resident: boolean; wht_category: WhtCategory; default_account: string | null;
  payment_terms_days: number; notes: string | null; archived_at: string | null; created_at: string;
}

const toSupplier = (r: SupplierRow) => ({
  id: r.id,
  code: r.code,
  name: r.name,
  country: r.country,
  kraPin: r.kra_pin,
  taxId: r.tax_id,
  email: r.email,
  phone: r.phone,
  contactName: r.contact_name,
  resident: r.resident,
  whtCategory: r.wht_category,
  defaultAccount: r.default_account,
  paymentTermsDays: Number(r.payment_terms_days),
  notes: r.notes,
  archived: !!r.archived_at,
});
export type Supplier = ReturnType<typeof toSupplier>;

function cleanSupplier(input: SupplierInput, ledger: Ledger) {
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 200) throw badRequest('NAME_REQUIRED', 'Enter the supplier’s name');
  const country = String(input.country ?? 'KE').toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw badRequest('INVALID_COUNTRY', 'Choose a country');
  const kraPin = optionalText(input.kraPin, 11, 'KRA PIN')?.toUpperCase() ?? null;
  if (kraPin && !KRA_PIN.test(kraPin)) throw badRequest('INVALID_KRA_PIN', 'A KRA PIN is a letter, nine digits and a letter, like P051234567A');
  const email = optionalText(input.email, 200, 'Email')?.toLowerCase() ?? null;
  if (email && !EMAIL.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email address');
  const whtCategory = (input.whtCategory ?? 'none') as WhtCategory;
  if (!WHT.includes(whtCategory)) throw badRequest('INVALID_WHT', 'Withholding is none, professional, management or training');
  const terms = input.paymentTermsDays ?? 30;
  if (!Number.isInteger(terms) || terms < 0 || terms > 365) throw badRequest('INVALID_TERMS', 'Payment terms are between 0 and 365 days');
  const defaultAccount = optionalText(input.defaultAccount, 4, 'Account');
  if (defaultAccount) costAccount(ledger, defaultAccount, 'The usual account');
  return {
    name,
    country,
    kraPin: country === 'KE' ? kraPin : null,
    taxId: country === 'KE' ? null : optionalText(input.taxId, 50, 'Tax number'),
    email,
    phone: optionalText(input.phone, 40, 'Phone'),
    contactName: optionalText(input.contactName, 120, 'Contact name'),
    resident: optionalBool(input.resident, 'Resident') ?? country === 'KE',
    whtCategory,
    defaultAccount,
    paymentTermsDays: terms,
    notes: optionalText(input.notes, 1000, 'Notes'),
  };
}

/** Accounts a bill can be booked to: expenses and cost of sales, or equipment bought (non-current assets). */
function costAccount(ledger: Ledger, code: string, label: string) {
  let acc;
  try {
    acc = ledger.account(code);
  } catch {
    throw badRequest('INVALID_ACCOUNT', `${label}: account ${code} does not exist`);
  }
  const equipment = acc.type === 'asset' && /^1[5-6]/.test(code) && !acc.contra;
  if (!(acc.type === 'expense' && !acc.contra) && !equipment) throw badRequest('INVALID_ACCOUNT', `${label}: ${code} is not a cost or equipment account`);
  return acc;
}

export async function createSupplier(sql: Sql, deps: Deps, actor: Actor, input: SupplierInput): Promise<Supplier> {
  assertCan(actor, 'bills', 'create');
  const ledger = await ledgerFor(sql, actor.companyId);
  const s = cleanSupplier(input ?? {}, ledger);
  const year = Number(kenyaDate(deps.now()).slice(0, 4));
  await lockCompany(sql, actor.companyId);
  if (s.kraPin) {
    const { rows } = await sql.query<{ code: string; name: string }>(`select code, name from suppliers where kra_pin = $1`, [s.kraPin]);
    if (rows[0]) throw conflict('DUPLICATE_KRA_PIN', `${rows[0].name} (${rows[0].code}) already has KRA PIN ${s.kraPin}`);
  }
  const { rows: seqRows } = await sql.query<{ next: number }>(`select (coalesce(max(seq), 0) + 1)::int as next from suppliers where joined_year = $1::int`, [year]);
  const seq = seqRows[0]!.next;
  const code = `SUP-${String(year % 100).padStart(2, '0')}-${String(seq).padStart(4, '0')}`;
  const id = deps.newId();
  await sql.query(
    `insert into suppliers (id, company_id, code, joined_year, seq, name, country, kra_pin, tax_id, email, phone, contact_name, resident,
                            wht_category, default_account, payment_terms_days, notes, created_by)
     values ($1::uuid, $2::uuid, $3, $4::int, $5::int, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::int, $17, $18::uuid)`,
    [id, actor.companyId, code, year, seq, s.name, s.country, s.kraPin, s.taxId, s.email, s.phone, s.contactName, s.resident,
      s.whtCategory, s.defaultAccount, s.paymentTermsDays, s.notes, actor.userId],
  );
  await audit(sql, actor, 'supplier.created', 'supplier', id, { code, name: s.name });
  return supplierRecord(sql, id);
}

export async function updateSupplier(sql: Sql, actor: Actor, id: string, input: SupplierInput): Promise<Supplier> {
  assertCan(actor, 'bills', 'edit');
  const current = await supplierRecord(sql, id);
  const ledger = await ledgerFor(sql, actor.companyId);
  const s = cleanSupplier({ ...current, ...input }, ledger);
  if (s.kraPin) {
    const { rows } = await sql.query<{ code: string; name: string }>(`select code, name from suppliers where kra_pin = $1 and id <> $2::uuid`, [s.kraPin, id]);
    if (rows[0]) throw conflict('DUPLICATE_KRA_PIN', `${rows[0].name} (${rows[0].code}) already has KRA PIN ${s.kraPin}`);
  }
  try {
    await sql.query(
      `update suppliers set name = $2, country = $3, kra_pin = $4, tax_id = $5, email = $6, phone = $7, contact_name = $8, resident = $9,
              wht_category = $10, default_account = $11, payment_terms_days = $12::int, notes = $13, updated_at = now() where id = $1::uuid`,
      [id, s.name, s.country, s.kraPin, s.taxId, s.email, s.phone, s.contactName, s.resident, s.whtCategory, s.defaultAccount, s.paymentTermsDays, s.notes],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_KRA_PIN', `Another supplier already has KRA PIN ${s.kraPin}`);
    throw err;
  }
  await audit(sql, actor, 'supplier.updated', 'supplier', id, { code: current.code, changed: Object.keys(input ?? {}) });
  return supplierRecord(sql, id);
}

async function supplierRecord(sql: Sql, id: string): Promise<Supplier> {
  if (!isUuid(id)) throw notFound('Supplier');
  const { rows } = await sql.query<SupplierRow>(`select ${SUPPLIER_COLUMNS} from suppliers s where s.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Supplier');
  return toSupplier(rows[0]);
}

/**
 * Suppliers with what is owed to each. `owed` is what will be paid to the supplier: unpaid bills
 * less the withholding tax kept back for KRA, the same figure as "You owe suppliers" on the bills
 * page. `owedGross` is the same bills before withholding. "This year" is the year in Kenya.
 */
export async function listSuppliers(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'bills', 'view');
  const yearStart = `${kenyaDate(deps.now()).slice(0, 4)}-01-01`;
  const { rows } = await sql.query<SupplierRow & { owed: string; owed_gross: string; billed_year: string; bills: number }>(
    `select ${SUPPLIER_COLUMNS},
            coalesce((select sum(b.gross_minor - b.wht_minor) from bills b where b.supplier_id = s.id and b.status = 'unpaid'), 0)::text as owed,
            coalesce((select sum(b.gross_minor) from bills b where b.supplier_id = s.id and b.status = 'unpaid'), 0)::text as owed_gross,
            coalesce((select sum(b.gross_minor) from bills b where b.supplier_id = s.id and b.bill_date >= $1::date), 0)::text as billed_year,
            (select count(*)::int from bills b where b.supplier_id = s.id) as bills
       from suppliers s where s.archived_at is null order by s.name`,
    [yearStart],
  );
  return rows.map((r) => ({ ...toSupplier(r), owed: Number(r.owed), owedGross: Number(r.owed_gross), billedThisYear: Number(r.billed_year), bills: r.bills }));
}

export async function getSupplier(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'bills', 'view');
  const s = await supplierRecord(sql, id);
  const bills = await listBills(sql, deps, actor, { supplierId: id });
  const unpaid = bills.filter((b) => b.status === 'unpaid');
  // As on the suppliers list: what will be paid to them, after withholding tax.
  return { ...s, bills, owed: unpaid.reduce((t, b) => t + b.gross - b.wht, 0), owedGross: unpaid.reduce((t, b) => t + b.gross, 0) };
}

// ---------------------------------------------------------------------- bills

export interface BillLineInput {
  description?: string;
  net?: number;
  vat?: VatCode;
  account?: string;
  division?: string;
}

export interface BillInput {
  supplierId?: string;
  billDate?: string;
  dueDate?: string;
  supplierReference?: string | null;
  etimsInvoiceNumber?: string | null;
  etimsExclusion?: string | null;
  lines?: BillLineInput[];
  notes?: string | null;
}

interface BillRow {
  id: string; number: string; supplier_id: string; supplier_details: SupplierSnapshot; supplier_reference: string | null;
  etims_invoice_number: string | null; etims_exclusion: string | null; bill_date: string; due_date: string;
  lines: StoredBillLine[]; net_minor: string; vat_minor: string; gross_minor: string; vat_claimed: boolean; wht_category: WhtCategory;
  wht_minor: string; flags: BillFlag[]; notes: string | null; status: 'unpaid' | 'paid'; created_at: string; created_by: string;
  purchase_order_id: string | null; order_number: string | null; match_status: 'matched' | 'needs_approval' | 'approved' | null;
  match_flags: BillFromOrder['matchFlags']; match_note: string | null; match_decided_by_name: string | null; match_sole_signer: boolean;
}
/**
 * A bill made from a purchase order (services/purchasing.ts): matched against what was ordered and
 * received when it is recorded. Lines for stocked goods clear goods received not invoiced.
 */
export interface BillFromOrder {
  orderId: string;
  matchStatus: 'matched' | 'needs_approval';
  matchLines: { line: number; orderLine: number; quantity: number; unitPrice: number }[];
  matchFlags: { code: string; line: number; message: string }[];
  /** Bill lines (by position) booked to goods received not invoiced. */
  clearingLines: ReadonlySet<number>;
}

interface StoredBillLine { description: string; net: number; vat: VatCode; expenseAccount: string; dimensions: { division?: string } }
export interface SupplierSnapshot { id: string; code: string; name: string; kraPin: string | null; country: string; resident: boolean }

const BILL_COLUMNS = `b.id, b.number, b.supplier_id, b.supplier_details, b.supplier_reference, b.etims_invoice_number, b.etims_exclusion,
  b.bill_date::text as bill_date, b.due_date::text as due_date, b.lines, b.net_minor::text as net_minor, b.vat_minor::text as vat_minor,
  b.gross_minor::text as gross_minor, b.vat_claimed, b.wht_category, b.wht_minor::text as wht_minor, b.flags, b.notes, b.status,
  b.created_at::text as created_at, b.created_by, b.purchase_order_id, b.match_status, b.match_flags, b.match_note, b.match_sole_signer,
  (select o.number from purchase_orders o where o.id = b.purchase_order_id) as order_number,
  (select u.display_name from users u where u.id = b.match_decided_by) as match_decided_by_name`;

function asBill(r: BillRow, preparedBy = ''): Bill {
  return {
    id: r.id,
    date: r.bill_date,
    supplier: r.supplier_details.name,
    ...(r.supplier_details.kraPin ? { supplierPin: r.supplier_details.kraPin } : {}),
    ...(r.etims_invoice_number ? { etimsInvoiceNumber: r.etims_invoice_number } : {}),
    ...(r.etims_exclusion ? { etimsExclusion: r.etims_exclusion } : {}),
    supplierResident: r.supplier_details.resident,
    wht: r.wht_category,
    lines: r.lines.map((l) => ({ description: l.description, net: l.net, vat: l.vat, expenseAccount: l.expenseAccount, dimensions: l.dimensions })),
    preparedBy,
  };
}

const toSummary = (r: BillRow, today: string) => ({
  id: r.id,
  number: r.number,
  supplier: r.supplier_details.name,
  supplierCode: r.supplier_details.code,
  supplierId: r.supplier_id,
  supplierReference: r.supplier_reference,
  billDate: r.bill_date,
  dueDate: r.due_date,
  net: Number(r.net_minor),
  vat: Number(r.vat_minor),
  gross: Number(r.gross_minor),
  wht: Number(r.wht_minor),
  status: r.status,
  overdue: r.status === 'unpaid' && r.due_date < today,
  flagged: r.flags.length > 0,
  /** From a purchase order: matched, waiting for approval because it differs, or approved. Null for any other bill. */
  matchStatus: r.match_status,
});

export async function createBill(sql: Sql, deps: Deps, actor: Actor, input: BillInput, from?: BillFromOrder) {
  assertCan(actor, 'bills', 'create');
  if (!isUuid(input?.supplierId)) throw badRequest('SUPPLIER_REQUIRED', 'Choose the supplier');
  const supplier = await supplierRecord(sql, input.supplierId);
  if (supplier.archived) throw badRequest('SUPPLIER_ARCHIVED', `${supplier.name} is archived`);
  const billDate = assertDate(input.billDate, 'Bill date');
  const today = kenyaDate(deps.now());
  if (billDate > today) throw badRequest('INVALID_DATE', 'A bill can’t be dated in the future');
  const dueDate = input.dueDate === undefined || input.dueDate === null ? addDays(billDate, supplier.paymentTermsDays) : assertDate(input.dueDate, 'Due date');
  if (dueDate < billDate) throw badRequest('INVALID_DATE', 'The due date can’t be before the bill date');
  const supplierReference = optionalText(input.supplierReference, 80, 'Supplier’s invoice number');
  const etimsInvoiceNumber = optionalText(input.etimsInvoiceNumber, 80, 'eTIMS invoice number');
  if (etimsInvoiceNumber && etimsInvoiceNumber.length < 4) throw badRequest('INVALID_ETIMS', 'Enter the eTIMS invoice number as printed on the supplier’s invoice');
  const etimsExclusion = etimsInvoiceNumber ? null : optionalText(input.etimsExclusion, 300, 'Reason there is no eTIMS invoice');
  const notes = optionalText(input.notes, 1000, 'Note');

  await lockCompany(sql, actor.companyId);
  const ledger = await ledgerFor(sql, actor.companyId);
  const lines = cleanBillLines(ledger, input.lines, supplier.defaultAccount, from?.clearingLines);

  const number = await nextBillNumber(sql, billDate);
  const snapshot: SupplierSnapshot = { id: supplier.id, code: supplier.code, name: supplier.name, kraPin: supplier.kraPin, country: supplier.country, resident: supplier.resident };
  const bill: Bill = {
    id: deps.newId(),
    date: billDate,
    supplier: supplier.name,
    ...(supplier.kraPin ? { supplierPin: supplier.kraPin } : {}),
    ...(etimsInvoiceNumber ? { etimsInvoiceNumber } : {}),
    ...(etimsExclusion ? { etimsExclusion } : {}),
    supplierResident: supplier.resident,
    wht: supplier.whtCategory,
    lines,
    preparedBy: actor.userId,
    // A company that isn't registered keeps the VAT in the cost, until the accountant says otherwise (DECISIONS, 25 Dec 2026).
    claimsVat: actor.vatRegistered,
  };
  let posted;
  let totals;
  let wht;
  try {
    const pack = rulesFor(billDate);
    totals = billTotals(bill, pack);
    posted = billEntry(bill, pack);
    wht = withholdingOnBill(bill, pack);
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
  const vatClaimed = posted.entry.lines.some((l) => l.account === '1160');
  const entryId = await postEntry(sql, deps, ledger, actor, posted.entry);
  try {
    await sql.query(
      `insert into bills (id, company_id, number, supplier_id, supplier_details, supplier_reference, etims_invoice_number, etims_exclusion,
                          bill_date, due_date, lines, net_minor, vat_minor, gross_minor, vat_claimed, wht_category, wht_minor, flags, notes,
                          journal_entry_id, created_by, purchase_order_id, match_status, match_lines, match_flags)
       values ($1::uuid, $2::uuid, $3, $4::uuid, $5::jsonb, $6, $7, $8, $9::date, $10::date, $11::jsonb, $12::bigint, $13::bigint, $14::bigint,
               $15, $16, $17::bigint, $18::jsonb, $19, $20::uuid, $21::uuid, $22::uuid, $23, $24::jsonb, $25::jsonb)`,
      [bill.id, actor.companyId, number, supplier.id, JSON.stringify(snapshot), supplierReference, etimsInvoiceNumber, etimsExclusion,
        billDate, dueDate, JSON.stringify(lines), totals.net, totals.vat, totals.gross, vatClaimed, supplier.whtCategory, wht,
        JSON.stringify(posted.flags), notes, entryId, actor.userId,
        from?.orderId ?? null, from?.matchStatus ?? null, from ? JSON.stringify(from.matchLines) : null, JSON.stringify(from?.matchFlags ?? [])],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_BILL', `${supplier.name}’s invoice ${supplierReference} is already recorded`);
    throw err;
  }
  await audit(sql, actor, 'bill.recorded', 'bill', bill.id, { number, supplier: supplier.name, gross: totals.gross, flags: posted.flags.map((f) => f.code) });
  return getBill(sql, deps, actor, bill.id);
}

function cleanBillLines(ledger: Ledger, input: unknown, fallbackAccount: string | null, clearing?: ReadonlySet<number>): StoredBillLine[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 100) throw badRequest('INVALID_LINES', 'Add between 1 and 100 lines');
  return (input as BillLineInput[]).map((l, i) => {
    if (!l || typeof l !== 'object') throw badRequest('INVALID_LINES', `Line ${i + 1} is not valid`);
    const description = String(l.description ?? '').trim();
    if (!description || description.length > 300) throw badRequest('INVALID_LINES', `Line ${i + 1} needs a description`);
    if (!VAT_CODES.includes(l.vat as VatCode)) throw badRequest('INVALID_VAT', `Line ${i + 1}: VAT must be one of ${VAT_CODES.join(', ')}`);
    const account = l.account ?? fallbackAccount;
    if (!account) throw badRequest('INVALID_ACCOUNT', `Line ${i + 1}: choose what it was for`);
    // Stocked goods from an order were booked to inventory when they arrived: their bill clears that.
    if (clearing?.has(i)) {
      if (account !== ACCOUNTS.goodsReceivedNotInvoiced) throw badRequest('INVALID_ACCOUNT', `Line ${i + 1}: goods from an order clear goods received not invoiced`);
    } else costAccount(ledger, String(account), `Line ${i + 1}`);
    const division = l.division ? String(l.division).slice(0, 100) : undefined;
    return { description, net: assertAmount(l.net, `Line ${i + 1} amount`), vat: l.vat as VatCode, expenseAccount: String(account), dimensions: division ? { division } : {} };
  });
}

async function nextBillNumber(sql: Sql, date: string) {
  const year = date.slice(0, 4);
  const { rows } = await sql.query<{ n: number }>(
    `select coalesce(max(substring(number from '^BILL-[0-9]{4}-([0-9]+)$')::int), 0)::int as n from bills where number like $1`,
    [`BILL-${year}-%`],
  );
  return `BILL-${year}-${String(rows[0]!.n + 1).padStart(4, '0')}`;
}

async function billRow(sql: Sql, id: string, forUpdate = false): Promise<BillRow> {
  if (!isUuid(id)) throw notFound('Bill');
  const { rows } = await sql.query<BillRow>(`select ${BILL_COLUMNS} from bills b where b.id = $1::uuid${forUpdate ? ' for update' : ''}`, [id]);
  if (!rows[0]) throw notFound('Bill');
  return rows[0];
}

export async function listBills(sql: Sql, deps: Deps, actor: Actor, opts: { supplierId?: string; status?: string } = {}) {
  assertCan(actor, 'bills', 'view');
  const { rows } = await sql.query<BillRow>(
    `select ${BILL_COLUMNS} from bills b
      where ($1::uuid is null or b.supplier_id = $1::uuid) and ($2::text is null or b.status = $2)
      order by b.status = 'paid', b.due_date, b.number`,
    [opts.supplierId && isUuid(opts.supplierId) ? opts.supplierId : null, opts.status === 'unpaid' || opts.status === 'paid' ? opts.status : null],
  );
  // Today in Kenya by the API's clock, like every other date the API works out.
  const today = kenyaDate(deps.now());
  return rows.map((r) => toSummary(r, today));
}

/** Who else may approve orders, and so a bill's match: active people (AI agents can't sign in), other than `userId`, whose role holds purchasing:approve. */
export async function otherOrderApprovers(sql: Sql, userId: string): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(
    `select count(distinct m.user_id)::int as n
       from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.scope = 'all' join users u on u.id = m.user_id
      where m.status = 'active' and m.user_id <> $1::uuid and not u.is_agent and rp.module = 'purchasing' and rp.action in ('approve', 'admin')`,
    [userId],
  );
  return rows[0]!.n;
}

/** The registered owner, on a bill they recorded, while nobody else in the company could approve it (approval AP-020). */
export const ownerAlone = async (sql: Sql, actor: Actor, recordedBy: string): Promise<boolean> =>
  recordedBy === actor.userId && actor.isOwner && actor.can('purchasing', 'approve') && (await otherOrderApprovers(sql, actor.userId)) === 0;

export async function getBill(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'bills', 'view');
  const r = await billRow(sql, id);
  const { rows: pay } = await sql.query<{ id: string; payment_date: string; channel: string; reference: string | null; amount: string; wht: string; by: string }>(
    `select p.id, p.payment_date::text as payment_date, p.channel, p.reference, p.amount_minor::text as amount, p.wht_minor::text as wht, u.display_name as by
       from bill_payments p join users u on u.id = p.created_by where p.bill_id = $1::uuid`,
    [id],
  );
  const { rows: names } = await sql.query<{ code: string; name: string }>(
    `select code, name from accounts where code = any($1::text[])`,
    [r.lines.map((l) => l.expenseAccount)],
  );
  const accountName = new Map(names.map((n) => [n.code, n.name]));
  const today = kenyaDate(deps.now());
  // The owner, on a bill they recorded, while nobody else could approve its match (approval AP-020).
  const alone = r.match_status === 'needs_approval' && (await ownerAlone(sql, actor, r.created_by));
  return {
    ...toSummary(r, today),
    // Paying needs bills:approve, and never on a bill you recorded yourself (owner excepted).
    // A bill that doesn't match its order waits for approval first.
    canPay: r.status !== 'paid' && actor.can('bills', 'approve') && (r.created_by !== actor.userId || actor.isOwner) && r.match_status !== 'needs_approval',
    purchaseOrder: r.purchase_order_id && actor.can('purchasing', 'view') ? { id: r.purchase_order_id, number: r.order_number } : null,
    matchFlags: r.match_flags,
    matchNote: r.match_note,
    matchApprovedBy: r.match_status === 'approved' ? (r.match_decided_by_name ?? 'Someone who has left') : null,
    /** Approved by the owner alone, as the only person who could. */
    matchSoleSigner: r.match_sole_signer,
    // Never whoever recorded the bill, except the owner while nobody else could (services/purchasing.ts, approveBillMatch).
    canApproveMatch: r.match_status === 'needs_approval' && actor.can('purchasing', 'approve') && (r.created_by !== actor.userId || alone),
    /** Approving it would be the owner's own signature alone: a note is required, and it is recorded so. */
    matchApprovalAlone: alone,
    recordedByYou: r.created_by === actor.userId,
    supplierDetails: r.supplier_details,
    etimsInvoiceNumber: r.etims_invoice_number,
    etimsExclusion: r.etims_exclusion,
    lines: r.lines.map((l) => ({ ...l, accountName: accountName.get(l.expenseAccount) ?? l.expenseAccount })),
    vatClaimed: r.vat_claimed,
    whtCategory: r.wht_category,
    toPay: Number(r.gross_minor) - Number(r.wht_minor),
    flags: r.flags,
    notes: r.notes,
    payment: pay[0]
      ? { id: pay[0].id, date: pay[0].payment_date, channel: pay[0].channel, reference: pay[0].reference, amount: Number(pay[0].amount), wht: Number(pay[0].wht), by: pay[0].by }
      : null,
  };
}

/**
 * Record that a bill has been paid (the money moves in the bank or M-Pesa, not here). Paid in full:
 * the supplier gets the total less withholding tax, which is owed to KRA within five working days of
 * the payment (see withholdingTaxDueDate).
 * Paying needs bills:approve, which only the owner has unless they give it to a role.
 */
export async function payBill(sql: Sql, deps: Deps, actor: Actor, id: string, input: { date?: string; channel?: string; reference?: string | null }) {
  if (!actor.can('bills', 'approve')) throw forbidden('Only people allowed to approve payments can record paying a bill. Ask the owner.');
  const date = assertDate(input?.date, 'Payment date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'A payment can’t be dated in the future');
  const channel = input?.channel as (typeof PAY_CHANNELS)[number];
  if (!PAY_CHANNELS.includes(channel)) throw badRequest('INVALID_CHANNEL', 'Paid from the bank or M-Pesa');
  const reference = optionalText(input?.reference, 80, 'Reference');

  await lockCompany(sql, actor.companyId);
  const r = await billRow(sql, id, true);
  if (r.status === 'paid') throw conflict('ALREADY_PAID', `${r.number} is already paid`);
  // Separation of duties: whoever recorded a bill doesn't record paying it (the owner excepted, as
  // with journals and vouchers). Recording, approving and paying a supplier stay with different people.
  if (r.created_by === actor.userId && !actor.isOwner) {
    throw forbidden('You recorded this bill, so someone else must record paying it.');
  }
  // Three-way match (0028): a bill that differs from what was ordered or received waits for approval.
  if (r.match_status === 'needs_approval') {
    throw conflict('MATCH_NEEDS_APPROVAL', `${r.number} doesn’t match its purchase order. Someone allowed to approve orders must approve it before it is paid.`);
  }
  if (date < r.bill_date) throw badRequest('INVALID_DATE', 'The payment can’t be before the bill date');
  const ledger = await ledgerFor(sql, actor.companyId);
  const bill = asBill(r, actor.userId);
  const paymentId = deps.newId();
  const wht = Number(r.wht_minor);
  const amount = Number(r.gross_minor) - wht;
  const entryId = await postEntry(sql, deps, ledger, actor, billPaymentEntry(bill, { id: paymentId, date, from: channel, preparedBy: actor.userId }));
  try {
    await sql.query(
      // created_at on the API's clock, like every date this service compares it with (spendSummary).
      `insert into bill_payments (id, company_id, bill_id, payment_date, channel, reference, amount_minor, wht_minor, journal_entry_id, created_by, created_at)
       values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, $6, $7::bigint, $8::bigint, $9::uuid, $10::uuid, $11::timestamptz)`,
      [paymentId, actor.companyId, id, date, channel, reference, amount, wht, entryId, actor.userId, deps.now().toISOString()],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_REFERENCE', `Reference ${reference} is already used for another payment`);
    throw err;
  }
  await sql.query(`update bills set status = 'paid' where id = $1::uuid`, [id]);
  await audit(sql, actor, 'bill.paid', 'bill', id, { number: r.number, supplier: r.supplier_details.name, amount, wht, channel, reference });
  return getBill(sql, deps, actor, id);
}

/** How long withholding tax stays on show after its date, while paying KRA isn't recorded. */
const PAST_WHT_DAYS = 14;

interface WhtDue {
  dueDate: string;
  amount: number;
  payments: number;
  paidOn: string[];
}

/**
 * What the company owes suppliers (after the withholding tax it keeps back for KRA), and the
 * withholding tax it has kept back, by the date it is due to KRA: five working days after each
 * payment. Axyon doesn't record paying KRA yet, so a date that has passed can't be shown as paid
 * or late; instead it stays, as "was due", for two weeks after its date, and so does any payment
 * entered in the last two weeks whatever its date (a payment entered late is otherwise never
 * shown: Fable review of pull request 19, N1).
 */
export async function spendSummary(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'bills', 'view');
  const now = deps.now();
  const today = kenyaDate(now);
  const { rows } = await sql.query<{ owed: string; owed_gross: string; overdue: string; due_week: string; count: number }>(
    `select coalesce(sum(gross_minor - wht_minor), 0)::text as owed,
            coalesce(sum(gross_minor), 0)::text as owed_gross,
            coalesce(sum(gross_minor - wht_minor) filter (where due_date < $1::date), 0)::text as overdue,
            coalesce(sum(gross_minor - wht_minor) filter (where due_date between $1::date and $1::date + 7), 0)::text as due_week,
            count(*)::int as count
       from bills where status = 'unpaid'`,
    [today],
  );
  const r = rows[0]!;
  // Five working days are at most seven calendar days (more only if public holidays are counted,
  // which they aren't yet). Due dates from two weeks ago on come from payments of the last three
  // weeks; a payment entered in the last two weeks counts whatever date it carries.
  const keepFrom = addDays(today, -PAST_WHT_DAYS);
  // Per payment, not per date (delta review of pull requests 18 and 19, L-A): of the payments dated
  // on one day, those entered late are counted apart, so an old payment never rides along with a
  // late one of the same date once its own date has dropped off.
  const { rows: paid } = await sql.query<{ date: string; wht: string; n: number; late_wht: string; late_n: number }>(
    `select payment_date::text as date, sum(wht_minor)::text as wht, count(*)::int as n,
            coalesce(sum(wht_minor) filter (where created_at >= $2::timestamptz), 0)::text as late_wht,
            count(*) filter (where created_at >= $2::timestamptz)::int as late_n
       from bill_payments
      where wht_minor > 0 and (payment_date >= $1::date - 7 or created_at >= $2::timestamptz)
      group by payment_date order by payment_date`,
    [keepFrom, new Date(now.getTime() - PAST_WHT_DAYS * 86_400_000).toISOString()],
  );
  const upcoming = new Map<string, WhtDue>();
  const past = new Map<string, WhtDue>();
  for (const p of paid) {
    const dueDate = withholdingTaxDueDate(p.date);
    // Due from two weeks ago on: every payment of that date. Before that: only those entered late.
    const recent = dueDate >= keepFrom;
    const amount = recent ? Number(p.wht) : Number(p.late_wht);
    const payments = recent ? p.n : p.late_n;
    if (payments === 0) continue;
    const into = dueDate >= today ? upcoming : past;
    const d = into.get(dueDate) ?? { dueDate, amount: 0, payments: 0, paidOn: [] };
    d.amount += amount;
    d.payments += payments;
    d.paidOn.push(p.date);
    into.set(dueDate, d);
  }
  const { rows: w } = await sql.query<{ running: string }>(
    `select coalesce(sum(wht_minor), 0)::text as running from bill_payments where payment_date >= date_trunc('month', $1::date)`,
    [today],
  );
  return {
    owed: Number(r.owed),
    /** The same bills before withholding tax. */
    owedGross: Number(r.owed_gross),
    overdue: Number(r.overdue),
    dueThisWeek: Number(r.due_week),
    unpaid: r.count,
    /** Withholding tax kept back, by the date it is due to KRA, from today on. */
    whtUpcoming: [...upcoming.values()].sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
    /**
     * Withholding tax whose date has passed: in the last two weeks, or from a payment entered in
     * the last two weeks. Not known to be paid or late: Axyon doesn't record paying KRA yet.
     */
    whtPast: [...past.values()].sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
    /** Withholding tax kept back from suppliers paid this month. */
    whtThisMonth: Number(w[0]!.running),
  };
}
