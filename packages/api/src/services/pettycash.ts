import {
  cashCountEntry,
  LedgerError,
  maxVatIn,
  pettyCashTopUpEntry,
  pettyCashVoucherEntry,
  rulesFor,
  type EntryInput,
  type Ledger,
  type PostedLine,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { imageSize } from './brand.js';
import { assertCan, type Actor } from './permissions.js';
import { sniffImage } from './settings.js';
import { assertAmount, assertDate, isUuid, kenyaDate, KRA_PIN, optionalText } from './validate.js';

// Petty cash: boxes of notes and coins, each with a custodian and a float. Money paid out is a
// voucher; money put in is a top-up from the bank or M-Pesa; a cash count compares the box with the
// books. Everything posts to account 1030 through the ledger engine, and each box keeps its own
// running record (petty_cash_movements). Vouchers are voided, never deleted.

/** Vouchers above this need approval unless the company sets another figure: KES 5,000. */
export const DEFAULT_APPROVAL_THRESHOLD = 500_000;

// ------------------------------------------------------------------ helpers

/** The books are locked through some date: nothing dated on or before it goes in. */
export function assertOpen(ledger: Ledger, date: string): void {
  const locked = ledger.periodLockedThrough;
  if (locked && date <= locked) throw unprocessable('PERIOD_LOCKED', `The books are locked through ${locked}. Use a later date.`);
}

export function notFuture(deps: Deps, date: string, what: string): string {
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', `${what} can’t be in the future`);
  return date;
}

/** An expense account that is in use: what money paid out can be booked to. */
export function expenseAccount(ledger: Ledger, code: unknown, label: string): string {
  if (typeof code !== 'string' || !/^[0-9]{4}$/.test(code)) throw badRequest('INVALID_ACCOUNT', `${label}: choose what it was for`);
  let acc;
  try {
    acc = ledger.account(code);
  } catch {
    throw badRequest('INVALID_ACCOUNT', `${label}: account ${code} does not exist`);
  }
  if (acc.type !== 'expense' || acc.contra || acc.active === false) throw badRequest('INVALID_ACCOUNT', `${label}: ${code} is not an expense account`);
  return code;
}

function requiredText(value: unknown, max: number, code: string, message: string): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s || s.length > max) throw badRequest(code, message);
  return s;
}

function reasonText(value: unknown, what: string): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length < 3 || s.length > 300) throw badRequest('REASON_REQUIRED', `Say ${what} (3 to 300 characters)`);
  return s;
}

function ledgerCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
}

/**
 * Post the mirror image of an entry: a reversal, linked to it, dated `date`. The engine checks it
 * (balance, locked period) and the database checks again; an entry can be reversed once.
 */
export async function postReversal(sql: Sql, deps: Deps, ledger: Ledger, actor: Actor, entryId: string, date: string, reason: string): Promise<string> {
  const { rows: e } = await sql.query<{ source_id: string; document_id: string | null; memo: string }>(
    `select source_id, document_id, memo from journal_entries where id = $1::uuid`,
    [entryId],
  );
  if (!e[0]) throw notFound('Journal entry');
  const { rows: lines } = await sql.query<{ account_code: string; debit: string; credit: string; division: string | null; client: string | null; project: string | null; service: string | null; person: string | null; cost_centre: string | null }>(
    `select account_code, debit_minor::text as debit, credit_minor::text as credit, division, client, project, service, person, cost_centre
       from journal_lines where entry_id = $1::uuid order by line_no`,
    [entryId],
  );
  const id = deps.newId();
  const input: EntryInput = {
    date,
    memo: `Reversal of “${e[0].memo}”: ${reason}`.slice(0, 500),
    preparedBy: actor.userId,
    source: { type: 'reversal', id, documentId: e[0].document_id ?? e[0].source_id },
    lines: lines.map((l) => ({
      account: l.account_code,
      debit: Number(l.credit),
      credit: Number(l.debit),
      dimensions: {
        ...(l.division ? { division: l.division } : {}), ...(l.client ? { client: l.client } : {}), ...(l.project ? { project: l.project } : {}),
        ...(l.service ? { service: l.service } : {}), ...(l.person ? { person: l.person } : {}), ...(l.cost_centre ? { costCentre: l.cost_centre } : {}),
      },
    })),
  };
  const checked = ledgerCall(() => ledger.check(input));
  const { rows } = await sql.query<{ next: string }>(`select (coalesce(max(seq), 0) + 1)::text as next from journal_entries`);
  await sql.query(
    `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, reversal_of)
     values ($1::uuid, $2::uuid, $3::bigint, $4::date, $5, 'reversal', $6, $7, $8::uuid, $9::uuid)`,
    [id, actor.companyId, rows[0]!.next, date, input.memo, id, checked.source.documentId ?? null, actor.userId, entryId],
  );
  let n = 0;
  for (const l of checked.lines as PostedLine[]) {
    const d = l.dimensions;
    await sql.query(
      `insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor, division, client, project, service, person, cost_centre, memo)
       values ($1::uuid, $2::uuid, $3, $4, $5::bigint, $6::bigint, $7, $8, $9, $10, $11, $12, $13)`,
      [id, actor.companyId, ++n, l.account, l.debit, l.credit, d.division ?? null, d.client ?? null, d.project ?? null, d.service ?? null, d.person ?? null, d.costCentre ?? null, l.memo ?? null],
    );
  }
  return id;
}

// ------------------------------------------------------------------ policy

async function approvalThreshold(sql: Sql): Promise<number> {
  const { rows } = await sql.query<{ t: string }>(`select approval_threshold_minor::text as t from petty_cash_policy`);
  return rows[0] ? Number(rows[0].t) : DEFAULT_APPROVAL_THRESHOLD;
}

export async function getPolicy(sql: Sql, actor: Actor) {
  assertCan(actor, 'pettycash', 'view');
  return { approvalThreshold: await approvalThreshold(sql) };
}

/** The approval threshold: the owner's call (pettycash:admin), so nobody raises it past their own vouchers. */
export async function setPolicy(sql: Sql, actor: Actor, input: { approvalThreshold?: unknown }) {
  assertCan(actor, 'pettycash', 'admin');
  const t = assertAmount(input?.approvalThreshold, 'The approval limit', true);
  const before = await approvalThreshold(sql);
  await sql.query(
    `insert into petty_cash_policy (company_id, approval_threshold_minor, updated_by, updated_at) values ($1::uuid, $2::bigint, $3::uuid, now())
     on conflict (company_id) do update set approval_threshold_minor = excluded.approval_threshold_minor, updated_by = excluded.updated_by, updated_at = now()`,
    [actor.companyId, t, actor.userId],
  );
  await audit(sql, actor, 'pettycash.threshold_changed', 'company', actor.companyId, { from: before, to: t });
  return { approvalThreshold: t };
}

// ------------------------------------------------------------------- boxes

interface BoxRow { id: string; name: string; custodian_id: string; custodian: string; float: string; archived: boolean; balance: string }

const BOX_SELECT = `select b.id, b.name, b.custodian_id, u.display_name as custodian, b.float_minor::text as float, b.archived_at is not null as archived,
         coalesce((select sum(m.amount_minor) from petty_cash_movements m where m.box_id = b.id), 0)::text as balance
    from petty_cash_boxes b join users u on u.id = b.custodian_id`;

const toBox = (r: BoxRow) => ({
  id: r.id,
  name: r.name,
  custodianId: r.custodian_id,
  custodian: r.custodian,
  float: Number(r.float),
  balance: Number(r.balance),
  /** What brings the box back to its float. */
  toTopUp: Math.max(0, Number(r.float) - Number(r.balance)),
  archived: r.archived,
});

async function boxRow(sql: Sql, id: string): Promise<ReturnType<typeof toBox>> {
  if (!isUuid(id)) throw notFound('Petty cash box');
  const { rows } = await sql.query<BoxRow>(`${BOX_SELECT} where b.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Petty cash box');
  return toBox(rows[0]);
}

/** A box to pay from or put money in: it must exist and not be archived. */
export async function openBox(sql: Sql, id: unknown) {
  const box = await boxRow(sql, String(id ?? ''));
  if (box.archived) throw badRequest('BOX_ARCHIVED', `${box.name} is no longer in use`);
  return box;
}

/** The box's book balance on a date (every movement on or before it), or today's with no date. */
export async function boxBalance(sql: Sql, boxId: string, onOrBefore?: string): Promise<number> {
  const { rows } = await sql.query<{ v: string }>(
    `select coalesce(sum(amount_minor), 0)::text as v from petty_cash_movements where box_id = $1::uuid and ($2::date is null or movement_date <= $2::date)`,
    [boxId, onOrBefore ?? null],
  );
  return Number(rows[0]!.v);
}

/** Cash can't go below nothing: a payment larger than the box holds is refused. */
export async function assertCashFor(sql: Sql, box: { id: string; name: string }, amount: number): Promise<void> {
  const balance = await boxBalance(sql, box.id);
  if (amount > balance) {
    throw unprocessable('NOT_ENOUGH_CASH', `${box.name} holds KES ${(balance / 100).toLocaleString('en-KE', { minimumFractionDigits: 2 })}. Top it up first.`);
  }
}

export async function addMovement(sql: Sql, actor: Actor, m: { boxId: string; date: string; kind: 'topup' | 'voucher' | 'void' | 'count' | 'claim'; amount: number; sourceId: string; entryId: string; memo: string }) {
  await sql.query(
    `insert into petty_cash_movements (company_id, box_id, movement_date, kind, amount_minor, source_id, journal_entry_id, memo)
     values ($1::uuid, $2::uuid, $3::date, $4, $5::bigint, $6::uuid, $7::uuid, $8)`,
    [actor.companyId, m.boxId, m.date, m.kind, m.amount, m.sourceId, m.entryId, m.memo.slice(0, 300)],
  );
}

export async function listBoxes(sql: Sql, actor: Actor) {
  assertCan(actor, 'pettycash', 'view');
  const { rows } = await sql.query<BoxRow>(`${BOX_SELECT} order by b.archived_at is not null, b.name`);
  return { boxes: rows.map(toBox), approvalThreshold: await approvalThreshold(sql) };
}

/** People who can hold a box: active members who are people, not AI agents. */
export async function custodians(sql: Sql, actor: Actor) {
  assertCan(actor, 'pettycash', 'view');
  const { rows } = await sql.query<{ id: string; name: string }>(
    `select u.id, u.display_name as name from memberships m join users u on u.id = m.user_id
      where m.status = 'active' and not u.is_agent order by u.display_name`,
  );
  return rows;
}

async function cleanCustodian(sql: Sql, id: unknown): Promise<string> {
  if (!isUuid(id)) throw badRequest('INVALID_CUSTODIAN', 'Choose who keeps the box');
  const { rows } = await sql.query(
    `select 1 from memberships m join users u on u.id = m.user_id where m.user_id = $1::uuid and m.status = 'active' and not u.is_agent`,
    [id],
  );
  if (!rows[0]) throw badRequest('INVALID_CUSTODIAN', 'Choose someone from your team to keep the box');
  return id;
}

export async function createBox(sql: Sql, deps: Deps, actor: Actor, input: { name?: unknown; custodianId?: unknown; float?: unknown }) {
  assertCan(actor, 'pettycash', 'create');
  const name = requiredText(input?.name, 80, 'NAME_REQUIRED', 'Give the box a short name, like “Office”');
  const custodianId = await cleanCustodian(sql, input?.custodianId);
  const float = assertAmount(input?.float, 'The float');
  const id = deps.newId();
  try {
    await sql.query(
      `insert into petty_cash_boxes (id, company_id, name, custodian_id, float_minor, created_by) values ($1::uuid, $2::uuid, $3, $4::uuid, $5::bigint, $6::uuid)`,
      [id, actor.companyId, name, custodianId, float, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_BOX', `There is already a box called ${name}`);
    throw err;
  }
  await audit(sql, actor, 'pettycash.box_created', 'petty_cash_box', id, { name, custodianId, float });
  return boxRow(sql, id);
}

export async function updateBox(sql: Sql, actor: Actor, id: string, input: { name?: unknown; custodianId?: unknown; float?: unknown; archived?: unknown }) {
  assertCan(actor, 'pettycash', 'edit');
  const cur = await boxRow(sql, id);
  const name = input?.name === undefined ? cur.name : requiredText(input.name, 80, 'NAME_REQUIRED', 'Give the box a short name');
  const custodianId = input?.custodianId === undefined ? cur.custodianId : await cleanCustodian(sql, input.custodianId);
  const float = input?.float === undefined ? cur.float : assertAmount(input.float, 'The float');
  if (input?.archived !== undefined && typeof input.archived !== 'boolean') throw badRequest('INVALID_FIELD', 'Archived must be true or false');
  const archived = input?.archived === undefined ? cur.archived : input.archived;
  if (archived && !cur.archived && cur.balance !== 0) throw unprocessable('BOX_NOT_EMPTY', `Count and empty ${cur.name} before you stop using it`);
  try {
    await sql.query(
      `update petty_cash_boxes set name = $2, custodian_id = $3::uuid, float_minor = $4::bigint,
              archived_at = case when $5 then coalesce(archived_at, now()) else null end, updated_at = now() where id = $1::uuid`,
      [id, name, custodianId, float, archived],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_BOX', `There is already a box called ${name}`);
    throw err;
  }
  await audit(sql, actor, 'pettycash.box_updated', 'petty_cash_box', id, {
    from: { name: cur.name, custodianId: cur.custodianId, float: cur.float, archived: cur.archived },
    to: { name, custodianId, float, archived },
  });
  return boxRow(sql, id);
}

// --------------------------------------------------------------- receipts

const MAX_RECEIPT = 2 * 1024 * 1024;
/** Photos one person may have waiting, not yet on a voucher or claim, in a day. */
export const MAX_LOOSE_RECEIPTS = 100;

/**
 * A receipt photo. As for the background image, the browser re-draws it as a JPEG first (dropping
 * metadata and anything hidden in the file); here it must be a JPEG by its own bytes, end where a
 * JPEG ends, be at most 2 MB and between 100 and 4,000 pixels each way. It is only ever served as
 * image/jpeg with nosniff.
 */
export async function uploadReceipt(sql: Sql, deps: Deps, actor: Actor, input: { kind?: unknown; dataUrl?: unknown }) {
  const kind = input?.kind;
  if (kind !== 'voucher' && kind !== 'claim') throw badRequest('INVALID_RECEIPT', 'Say whether the receipt is for a voucher or a claim');
  // Anyone may add a receipt to their own claim; a voucher's needs the right to write vouchers.
  if (kind === 'voucher') assertCan(actor, 'pettycash', 'create');
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(typeof input.dataUrl === 'string' ? input.dataUrl : '');
  if (!m) throw badRequest('INVALID_RECEIPT', 'Add a photo of the receipt (JPEG, PNG or WebP)');
  if (m[1]!.length > Math.ceil((MAX_RECEIPT * 4) / 3) + 4) throw badRequest('RECEIPT_TOO_LARGE', 'Keep the photo under 2 MB');
  const buf = Buffer.from(m[1]!, 'base64');
  if (buf.length > MAX_RECEIPT) throw badRequest('RECEIPT_TOO_LARGE', 'Keep the photo under 2 MB');
  if (buf.length < 100 || sniffImage(buf) !== 'image/jpeg' || buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) {
    throw badRequest('INVALID_RECEIPT', 'Add a photo of the receipt (JPEG, PNG or WebP)');
  }
  const size = imageSize(buf, 'image/jpeg');
  if (!size || size.width < 100 || size.width > 4000 || size.height < 100 || size.height > 4000) {
    throw badRequest('INVALID_RECEIPT', 'The photo should be between 100 and 4,000 pixels each way');
  }
  // Photos not yet on a voucher or claim are capped per person, so uploads can't fill the database.
  const { rows: loose } = await sql.query<{ n: number }>(
    `select count(*)::int as n from expense_receipts where uploaded_by = $1::uuid and not attached and created_at > $2::timestamptz`,
    [actor.userId, new Date(deps.now().getTime() - 86_400_000).toISOString()],
  );
  if (loose[0]!.n >= MAX_LOOSE_RECEIPTS) {
    throw new ApiError(429, 'TOO_MANY_REQUESTS', 'You have added a lot of photos today that aren’t on a voucher or claim yet. Use those first.');
  }
  const id = deps.newId();
  await sql.query(
    `insert into expense_receipts (id, company_id, kind, image, width, height, uploaded_by, created_at)
     values ($1::uuid, $2::uuid, $3, $4::bytea, $5::int, $6::int, $7::uuid, $8::timestamptz)`,
    [id, actor.companyId, kind, buf, size.width, size.height, actor.userId, deps.now().toISOString()],
  );
  return { id, width: size.width, height: size.height, bytes: buf.length };
}

/** A receipt photo, if this person may see it (row-level security decides, as the API does). */
export async function getReceipt(sql: Sql, actor: Actor, id: string): Promise<Buffer> {
  if (!isUuid(id)) throw notFound('Receipt');
  const { rows } = await sql.query<{ b64: string; kind: string; uploaded_by: string }>(
    `select encode(image, 'base64') as b64, kind, uploaded_by from expense_receipts where id = $1::uuid`,
    [id],
  );
  const r = rows[0];
  if (!r) throw notFound('Receipt');
  const allowed = r.uploaded_by === actor.userId
    || (r.kind === 'voucher' && actor.can('pettycash', 'view'))
    || (r.kind === 'claim' && (actor.can('claims', 'view') || actor.can('claims', 'approve')));
  if (!allowed) throw notFound('Receipt');
  return Buffer.from(r.b64, 'base64');
}

/** Attach a receipt this person uploaded, once. */
export async function attachReceipt(sql: Sql, actor: Actor, id: unknown, kind: 'voucher' | 'claim'): Promise<string | null> {
  if (id === undefined || id === null || id === '') return null;
  if (!isUuid(id)) throw badRequest('INVALID_RECEIPT', 'That receipt photo was not found. Add it again.');
  const { rows } = await sql.query<{ id: string }>(
    `update expense_receipts set attached = true where id = $1::uuid and kind = $2 and uploaded_by = $3::uuid and not attached returning id`,
    [id, kind, actor.userId],
  );
  if (!rows[0]) throw badRequest('INVALID_RECEIPT', 'That receipt photo was not found or is already used. Add it again.');
  return id;
}

// ---------------------------------------------------------------- vouchers

export interface VoucherInput {
  date?: unknown;
  payee?: unknown;
  description?: unknown;
  account?: unknown;
  amount?: unknown;
  vat?: unknown;
  etimsInvoiceNumber?: unknown;
  supplierPin?: unknown;
  receiptId?: unknown;
}

interface VoucherRow {
  id: string; box_id: string; box: string; number: string; voucher_date: string; payee: string; description: string; expense_account: string;
  account_name: string | null; amount: string; vat: string; etims_invoice_number: string | null; supplier_pin: string | null; receipt_id: string | null;
  status: 'awaiting_approval' | 'posted' | 'rejected' | 'void'; journal_entry_id: string | null; created_by: string; created_by_name: string;
  approved_by_name: string | null; reject_reason: string | null; void_reason: string | null; created_at: string;
}

const VOUCHER_SELECT = `select v.id, v.box_id, b.name as box, v.number, v.voucher_date::text as voucher_date, v.payee, v.description, v.expense_account,
         a.name as account_name, v.amount_minor::text as amount, v.vat_minor::text as vat, v.etims_invoice_number, v.supplier_pin, v.receipt_id,
         v.status, v.journal_entry_id, v.created_by, c.display_name as created_by_name, ap.display_name as approved_by_name,
         v.reject_reason, v.void_reason, v.created_at::text as created_at
    from petty_cash_vouchers v
    join petty_cash_boxes b on b.id = v.box_id
    join users c on c.id = v.created_by
    left join users ap on ap.id = v.approved_by
    left join accounts a on a.code = v.expense_account`;

const toVoucher = (r: VoucherRow) => ({
  id: r.id,
  boxId: r.box_id,
  box: r.box,
  number: r.number,
  date: r.voucher_date,
  payee: r.payee,
  description: r.description,
  account: r.expense_account,
  accountName: r.account_name ?? r.expense_account,
  amount: Number(r.amount),
  vat: Number(r.vat),
  etimsInvoiceNumber: r.etims_invoice_number,
  supplierPin: r.supplier_pin,
  receiptId: r.receipt_id,
  status: r.status,
  preparedBy: r.created_by_name,
  preparedById: r.created_by,
  approvedBy: r.approved_by_name,
  rejectReason: r.reject_reason,
  voidReason: r.void_reason,
});
export type Voucher = ReturnType<typeof toVoucher>;

async function voucherRow(sql: Sql, id: string, forUpdate = false): Promise<VoucherRow> {
  if (!isUuid(id)) throw notFound('Voucher');
  const { rows } = await sql.query<VoucherRow>(`${VOUCHER_SELECT} where v.id = $1::uuid${forUpdate ? ' for update of v' : ''}`, [id]);
  if (!rows[0]) throw notFound('Voucher');
  return rows[0];
}

async function nextVoucherNumber(sql: Sql, date: string) {
  const year = date.slice(0, 4);
  const { rows } = await sql.query<{ n: number }>(
    `select coalesce(max(substring(number from '^PCV-[0-9]{4}-([0-9]+)$')::int), 0)::int as n from petty_cash_vouchers where number like $1`,
    [`PCV-${year}-%`],
  );
  return `PCV-${year}-${String(rows[0]!.n + 1).padStart(4, '0')}`;
}

function voucherEntry(r: VoucherRow, preparedBy: string, approvedBy?: string): EntryInput {
  return ledgerCall(() => pettyCashVoucherEntry({
    id: r.id, number: r.number, date: r.voucher_date, box: r.box, payee: r.payee, description: r.description, expenseAccount: r.expense_account,
    amount: Number(r.amount), vat: Number(r.vat),
    ...(r.etims_invoice_number ? { etimsInvoiceNumber: r.etims_invoice_number } : {}),
    ...(r.supplier_pin ? { supplierPin: r.supplier_pin } : {}),
    preparedBy,
    ...(approvedBy ? { approvedBy } : {}),
  }));
}

/**
 * Money paid out of a box. Up to the company's approval limit it posts at once; above it, it waits
 * for someone else with the right to approve (the owner's own vouchers post at once, as the owner's
 * journals do). VAT only with an eTIMS invoice number and the supplier's KRA PIN.
 */
export async function createVoucher(sql: Sql, deps: Deps, actor: Actor, boxId: string, input: VoucherInput) {
  assertCan(actor, 'pettycash', 'create');
  const date = notFuture(deps, assertDate(input?.date, 'Date'), 'A voucher');
  const payee = requiredText(input?.payee, 200, 'PAYEE_REQUIRED', 'Say who was paid');
  const description = requiredText(input?.description, 300, 'DESCRIPTION_REQUIRED', 'Say what it was for');
  const amount = assertAmount(input?.amount, 'The amount');
  const vat = input?.vat === undefined || input.vat === null ? 0 : assertAmount(input.vat, 'VAT', true);
  const etims = optionalText(input?.etimsInvoiceNumber, 80, 'eTIMS invoice number')?.toUpperCase() ?? null;
  if (etims && etims.length < 4) throw badRequest('INVALID_ETIMS', 'Enter the eTIMS invoice number as printed on the receipt');
  const pin = optionalText(input?.supplierPin, 11, 'KRA PIN')?.toUpperCase() ?? null;
  if (pin && !KRA_PIN.test(pin)) throw badRequest('INVALID_KRA_PIN', 'A KRA PIN is a letter, nine digits and a letter, like P051234567A');
  if (vat > 0 && (!etims || !pin)) throw badRequest('VAT_NEEDS_ETIMS', 'VAT can be claimed only with the eTIMS invoice number and the supplier’s KRA PIN. Without them, leave VAT at 0.');
  if (vat >= amount || vat > maxVatIn(amount, rulesFor(date))) throw badRequest('INVALID_VAT', 'The VAT is more than this amount can hold');

  await lockCompany(sql, actor.companyId);
  const box = await openBox(sql, boxId);
  const ledger = await ledgerFor(sql, actor.companyId);
  assertOpen(ledger, date);
  const account = expenseAccount(ledger, input?.account, 'Account');
  const receiptId = await attachReceipt(sql, actor, input?.receiptId, 'voucher');
  const limit = await approvalThreshold(sql);
  const needsApproval = amount > limit && !actor.isOwner;
  if (!needsApproval) await assertCashFor(sql, box, amount);

  const id = deps.newId();
  const number = await nextVoucherNumber(sql, date);
  await sql.query(
    `insert into petty_cash_vouchers (id, company_id, box_id, number, voucher_date, payee, description, expense_account, amount_minor, vat_minor,
                                      etims_invoice_number, supplier_pin, receipt_id, status, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4, $5::date, $6, $7, $8, $9::bigint, $10::bigint, $11, $12, $13::uuid, $14, $15::uuid)`,
    // Written as waiting; posting below moves it to "posted" in this same transaction.
    [id, actor.companyId, box.id, number, date, payee, description, account, amount, vat, etims, pin, receiptId, 'awaiting_approval', actor.userId],
  );
  if (!needsApproval) await postVoucher(sql, deps, ledger, actor, await voucherRow(sql, id), undefined);
  await audit(sql, actor, needsApproval ? 'pettycash.voucher_awaiting_approval' : 'pettycash.voucher_paid', 'petty_cash_voucher', id, { number, box: box.name, amount, vat, payee });
  return toVoucher(await voucherRow(sql, id));
}

/** Post a voucher and take it out of its box. */
async function postVoucher(sql: Sql, deps: Deps, ledger: Ledger, actor: Actor, r: VoucherRow, approvedBy: string | undefined) {
  const entryId = await postEntry(sql, deps, ledger, actor, voucherEntry(r, r.created_by, approvedBy));
  await addMovement(sql, actor, { boxId: r.box_id, date: r.voucher_date, kind: 'voucher', amount: -Number(r.amount), sourceId: r.id, entryId, memo: `${r.number} ${r.payee}: ${r.description}` });
  await sql.query(
    `update petty_cash_vouchers set status = 'posted', journal_entry_id = $2::uuid, approved_by = $3::uuid, approved_at = case when $3::uuid is null then null else now() end where id = $1::uuid`,
    [r.id, entryId, approvedBy ?? null],
  );
}

/** Approve or turn down a voucher waiting for approval. Never your own. */
export async function decideVoucher(sql: Sql, deps: Deps, actor: Actor, id: string, input: { approve?: unknown; reason?: unknown }) {
  if (!actor.can('pettycash', 'approve')) throw forbidden('Only people allowed to approve petty cash can do this. Ask the owner.');
  if (typeof input?.approve !== 'boolean') throw badRequest('INVALID_DECISION', 'Approve or turn down');
  const reason = input.approve ? null : reasonText(input.reason, 'why it is turned down');
  await lockCompany(sql, actor.companyId);
  const r = await voucherRow(sql, id, true);
  if (r.status !== 'awaiting_approval') throw conflict('NOT_AWAITING_APPROVAL', `${r.number} is not waiting for approval`);
  if (r.created_by === actor.userId) throw forbidden('Someone else must approve a voucher you wrote.');
  if (!input.approve) {
    await sql.query(`update petty_cash_vouchers set status = 'rejected', rejected_by = $2::uuid, reject_reason = $3 where id = $1::uuid`, [id, actor.userId, reason]);
    await audit(sql, actor, 'pettycash.voucher_rejected', 'petty_cash_voucher', id, { number: r.number, reason });
    return toVoucher(await voucherRow(sql, id));
  }
  const ledger = await ledgerFor(sql, actor.companyId);
  assertOpen(ledger, r.voucher_date);
  await assertCashFor(sql, { id: r.box_id, name: r.box }, Number(r.amount));
  await postVoucher(sql, deps, ledger, actor, r, actor.userId);
  await audit(sql, actor, 'pettycash.voucher_approved', 'petty_cash_voucher', id, { number: r.number, amount: Number(r.amount) });
  return toVoucher(await voucherRow(sql, id));
}

/**
 * Void a voucher. One that was paid is reversed on its own date (so the box and the books show it
 * never happened) and the cash goes back in the box; that date must be in an open period. One still
 * waiting for approval is simply withdrawn. Nothing is ever deleted.
 */
export async function voidVoucher(sql: Sql, deps: Deps, actor: Actor, id: string, input: { reason?: unknown }) {
  assertCan(actor, 'pettycash', 'edit');
  const reason = reasonText(input?.reason, 'why it is voided');
  await lockCompany(sql, actor.companyId);
  const r = await voucherRow(sql, id, true);
  if (r.status === 'void') throw conflict('ALREADY_VOID', `${r.number} is already void`);
  if (r.status === 'rejected') throw conflict('VOUCHER_REJECTED', `${r.number} was turned down; there is nothing to void`);
  let reversal: string | null = null;
  if (r.status === 'posted') {
    const ledger = await ledgerFor(sql, actor.companyId);
    assertOpen(ledger, r.voucher_date);
    reversal = await postReversal(sql, deps, ledger, actor, r.journal_entry_id!, r.voucher_date, reason);
    await addMovement(sql, actor, { boxId: r.box_id, date: r.voucher_date, kind: 'void', amount: Number(r.amount), sourceId: r.id, entryId: reversal, memo: `${r.number} voided: ${reason}` });
  }
  await sql.query(
    `update petty_cash_vouchers set status = 'void', voided_by = $2::uuid, voided_at = now(), void_reason = $3, void_entry_id = $4::uuid where id = $1::uuid`,
    [id, actor.userId, reason, reversal],
  );
  await audit(sql, actor, 'pettycash.voucher_voided', 'petty_cash_voucher', id, { number: r.number, amount: Number(r.amount), reason, reversed: Boolean(reversal) });
  return toVoucher(await voucherRow(sql, id));
}

// ------------------------------------------------------------------ top-ups

export async function topUp(sql: Sql, deps: Deps, actor: Actor, boxId: string, input: { date?: unknown; channel?: unknown; amount?: unknown; reference?: unknown }) {
  assertCan(actor, 'pettycash', 'create');
  const date = notFuture(deps, assertDate(input?.date, 'Date'), 'A top-up');
  const channel = input?.channel;
  if (channel !== 'bank' && channel !== 'mpesa') throw badRequest('INVALID_CHANNEL', 'Top up from the bank or M-Pesa');
  const amount = assertAmount(input?.amount, 'The amount');
  const reference = optionalText(input?.reference, 80, 'Reference');
  await lockCompany(sql, actor.companyId);
  const box = await openBox(sql, boxId);
  const ledger = await ledgerFor(sql, actor.companyId);
  assertOpen(ledger, date);
  const id = deps.newId();
  const entryId = await postEntry(sql, deps, ledger, actor, ledgerCall(() => pettyCashTopUpEntry({ id, date, box: box.name, from: channel, amount, preparedBy: actor.userId })));
  await sql.query(
    `insert into petty_cash_topups (id, company_id, box_id, topup_date, channel, reference, amount_minor, journal_entry_id, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, $6, $7::bigint, $8::uuid, $9::uuid)`,
    [id, actor.companyId, box.id, date, channel, reference, amount, entryId, actor.userId],
  );
  await addMovement(sql, actor, { boxId: box.id, date, kind: 'topup', amount, sourceId: id, entryId, memo: `Top-up from ${channel === 'bank' ? 'the bank' : 'M-Pesa'}${reference ? ` (${reference})` : ''}` });
  await audit(sql, actor, 'pettycash.topped_up', 'petty_cash_box', box.id, { amount, channel, reference, date });
  return boxRow(sql, box.id);
}

// -------------------------------------------------------------- cash counts

interface CountRow {
  id: string; box_id: string; box: string; count_date: string; counted: string; book: string; difference: string; reason: string | null;
  status: 'balanced' | 'awaiting_approval' | 'booked' | 'rejected'; created_by: string; created_by_name: string; approved_by_name: string | null;
}

const COUNT_SELECT = `select k.id, k.box_id, b.name as box, k.count_date::text as count_date, k.counted_minor::text as counted, k.book_minor::text as book,
         k.difference_minor::text as difference, k.reason, k.status, k.created_by, c.display_name as created_by_name, ap.display_name as approved_by_name
    from petty_cash_counts k join petty_cash_boxes b on b.id = k.box_id join users c on c.id = k.created_by left join users ap on ap.id = k.approved_by`;

const toCount = (r: CountRow) => ({
  id: r.id,
  boxId: r.box_id,
  box: r.box,
  date: r.count_date,
  counted: Number(r.counted),
  book: Number(r.book),
  /** Counted less the books: below zero the box is short, above it is over. */
  difference: Number(r.difference),
  reason: r.reason,
  status: r.status,
  countedBy: r.created_by_name,
  countedById: r.created_by,
  approvedBy: r.approved_by_name,
});

async function countRow(sql: Sql, id: string, forUpdate = false): Promise<CountRow> {
  if (!isUuid(id)) throw notFound('Cash count');
  const { rows } = await sql.query<CountRow>(`${COUNT_SELECT} where k.id = $1::uuid${forUpdate ? ' for update of k' : ''}`, [id]);
  if (!rows[0]) throw notFound('Cash count');
  return rows[0];
}

async function bookCount(sql: Sql, deps: Deps, ledger: Ledger, actor: Actor, r: CountRow, approvedBy: string | undefined) {
  const difference = Number(r.difference);
  const entryId = await postEntry(sql, deps, ledger, actor, ledgerCall(() => cashCountEntry({
    id: r.id, date: r.count_date, box: r.box, difference, reason: r.reason ?? '', preparedBy: r.created_by, ...(approvedBy ? { approvedBy } : {}),
  })));
  await addMovement(sql, actor, { boxId: r.box_id, date: r.count_date, kind: 'count', amount: difference, sourceId: r.id, entryId, memo: `Cash count: ${difference < 0 ? 'short' : 'over'}. ${r.reason ?? ''}` });
  await sql.query(
    `update petty_cash_counts set status = 'booked', journal_entry_id = $2::uuid, approved_by = $3::uuid, approved_at = now() where id = $1::uuid`,
    [r.id, entryId, approvedBy ?? actor.userId],
  );
}

/**
 * Count the cash in a box. Axyon compares it with the books on that date. A shortage or overage
 * needs a reason, and is booked once someone else with the right to approve agrees (the owner's own
 * count is booked at once).
 */
export async function countCash(sql: Sql, deps: Deps, actor: Actor, boxId: string, input: { date?: unknown; counted?: unknown; reason?: unknown }) {
  assertCan(actor, 'pettycash', 'create');
  const date = notFuture(deps, assertDate(input?.date, 'Date'), 'A count');
  const counted = assertAmount(input?.counted, 'The cash counted', true);
  await lockCompany(sql, actor.companyId);
  const box = await openBox(sql, boxId);
  const ledger = await ledgerFor(sql, actor.companyId);
  assertOpen(ledger, date);
  const book = await boxBalance(sql, box.id, date);
  const difference = counted - book;
  const reason = difference === 0 ? optionalText(input?.reason, 300, 'Note') : reasonText(input?.reason, `why the box is ${difference < 0 ? 'short' : 'over'}`);
  const id = deps.newId();
  await sql.query(
    `insert into petty_cash_counts (id, company_id, box_id, count_date, counted_minor, book_minor, difference_minor, reason, status, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5::bigint, $6::bigint, $7::bigint, $8, $9, $10::uuid)`,
    [id, actor.companyId, box.id, date, counted, book, difference, reason, difference === 0 ? 'balanced' : 'awaiting_approval', actor.userId],
  );
  if (difference !== 0 && actor.isOwner) await bookCount(sql, deps, ledger, actor, await countRow(sql, id), undefined);
  await audit(sql, actor, 'pettycash.counted', 'petty_cash_box', box.id, { countId: id, date, counted, book, difference });
  return toCount(await countRow(sql, id));
}

/** Book (or turn down) a count's difference. Never your own count; the books must not have moved since. */
export async function decideCount(sql: Sql, deps: Deps, actor: Actor, id: string, input: { approve?: unknown }) {
  if (!actor.can('pettycash', 'approve')) throw forbidden('Only people allowed to approve petty cash can do this. Ask the owner.');
  if (typeof input?.approve !== 'boolean') throw badRequest('INVALID_DECISION', 'Approve or turn down');
  await lockCompany(sql, actor.companyId);
  const r = await countRow(sql, id, true);
  if (r.status !== 'awaiting_approval') throw conflict('NOT_AWAITING_APPROVAL', 'This count is not waiting for approval');
  if (r.created_by === actor.userId) throw forbidden('Someone else must approve a count you made.');
  if (!input.approve) {
    await sql.query(`update petty_cash_counts set status = 'rejected', approved_by = $2::uuid, approved_at = now() where id = $1::uuid`, [id, actor.userId]);
    await audit(sql, actor, 'pettycash.count_rejected', 'petty_cash_box', r.box_id, { countId: id });
    return toCount(await countRow(sql, id));
  }
  const ledger = await ledgerFor(sql, actor.companyId);
  assertOpen(ledger, r.count_date);
  if ((await boxBalance(sql, r.box_id, r.count_date)) !== Number(r.book)) {
    throw conflict('COUNT_OUT_OF_DATE', 'The books for this box have changed since it was counted. Count it again.');
  }
  await bookCount(sql, deps, ledger, actor, r, actor.userId);
  await audit(sql, actor, 'pettycash.count_booked', 'petty_cash_box', r.box_id, { countId: id, difference: Number(r.difference), reason: r.reason });
  return toCount(await countRow(sql, id));
}

// --------------------------------------------------------------- one box

/** A box: its balance, every movement with the running balance, its vouchers and its counts. */
export async function getBox(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'pettycash', 'view');
  const box = await boxRow(sql, id);
  const { rows: moves } = await sql.query<{ id: string; date: string; kind: string; amount: string; memo: string; source_id: string }>(
    `select id::text as id, movement_date::text as date, kind, amount_minor::text as amount, memo, source_id from petty_cash_movements
      where box_id = $1::uuid order by movement_date, id`,
    [id],
  );
  let running = 0;
  const movements = moves.map((m) => {
    running += Number(m.amount);
    return { id: m.id, date: m.date, kind: m.kind, memo: m.memo, sourceId: m.source_id, amount: Number(m.amount), balance: running };
  });
  const { rows: vouchers } = await sql.query<VoucherRow>(`${VOUCHER_SELECT} where v.box_id = $1::uuid order by v.voucher_date desc, v.number desc`, [id]);
  const { rows: counts } = await sql.query<CountRow>(`${COUNT_SELECT} where k.box_id = $1::uuid order by k.count_date desc, k.created_at desc limit 50`, [id]);
  return {
    ...box,
    approvalThreshold: await approvalThreshold(sql),
    movements,
    vouchers: vouchers.map(toVoucher),
    counts: counts.map(toCount),
  };
}

