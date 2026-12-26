import { applyRate, chargesVat, KENYA_RULE_PACKS, rulesFor, vatRate, type Account, type Ledger, type VatCode } from '@axyon/ledger';
import type { Sql } from '../db.js';
import { badRequest, unprocessable } from '../errors.js';
import type { Client } from './clients.js';
import type { Actor } from './permissions.js';
import { assertAmount, isUuid, lineNet } from './validate.js';

// What invoices, quotes and credit notes share: lines, the client and company as printed, numbering
// and the timeline of what happened to a document.

export const VAT_CODES: readonly VatCode[] = ['standard', 'reduced', 'zero', 'exempt'];
export const MAX_LINES = 200;

export interface LineInput {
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
  /** The catalogue item sold. Issuing an invoice takes stocked items out of stock (services/stock.ts). */
  itemId?: string;
  /** Invoices only: where the goods leave from, and which ones, for an item kept by serial number (services/stock.ts). */
  stockLocationId?: string | null;
  serials?: string[] | null;
  /** Invoices only: the trips the line charges for. The quantity and price are theirs (services/mileage.ts). */
  tripIds?: string[] | null;
}

export interface CleanLine {
  description: string;
  quantity?: number;
  rate?: number;
  net: number;
  vat: VatCode;
  revenueAccount: string;
  dimensions: Record<string, string>;
  itemId?: string;
  /** On an issued invoice: the place its goods left from and the serial numbers sold, as the stock movements have them. */
  locationId?: string;
  location?: string;
  serials?: string[];
  /** Words printed under the description: serial numbers and place, where the company prints them. */
  detail?: string;
}

function lineAmount(l: LineInput, i: number): { quantity?: number; rate?: number; net: number } {
  if (l.rate !== undefined) {
    const rate = assertAmount(l.rate, `Line ${i + 1} price`, true);
    const quantity = l.quantity ?? 1;
    const net = typeof quantity === 'number' && quantity <= 1_000_000 ? lineNet(quantity, rate) : null;
    if (net === null) throw badRequest('INVALID_QUANTITY', `Line ${i + 1}: quantity must be above zero, with at most two decimal places`);
    return { quantity, rate, net: assertAmount(net, `Line ${i + 1} amount`) };
  }
  return { net: assertAmount(l.net, `Line ${i + 1} amount`) };
}

/** Check every line against the company's chart: description, amount, VAT code, a revenue account. */
export function cleanLines(ledger: Ledger, input: unknown): CleanLine[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_LINES) {
    throw badRequest('INVALID_LINES', `Add between 1 and ${MAX_LINES} lines`);
  }
  return (input as LineInput[]).map((l, i) => {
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
    if (l.itemId !== undefined && l.itemId !== null && !isUuid(l.itemId)) throw badRequest('INVALID_LINES', `Line ${i + 1}: that item is not in your list`);
    return { description, ...lineAmount(l, i), vat: l.vat, revenueAccount: account, dimensions: dims, ...(l.itemId ? { itemId: l.itemId } : {}) };
  });
}

/** Net, VAT and gross for lines, with the same per-line rounding as posting. */
export function lineTotals(lines: Pick<CleanLine, 'net' | 'vat'>[], date: string) {
  const pack = rulesFor(date);
  let net = 0;
  let vat = 0;
  for (const l of lines) {
    net += l.net;
    vat += applyRate(l.net, vatRate(pack, l.vat));
  }
  return { net, vat, gross: net + vat };
}

// Axyon's own rule, in its own words: what the law asks of such a company is the accountant's to confirm.
export const VAT_NOT_REGISTERED = 'Axyon adds and claims no VAT while Company details say your company isn’t registered for it. Take the VAT off, or, if you are registered, tick it in Settings › Company details and tax first. Nothing was saved.';

/** Only a company registered for VAT charges it. The database holds the same rule (guard_vat_registered). */
export function assertMayChargeVat(actor: Actor, lines: readonly Pick<CleanLine, 'vat'>[]): void {
  if (!actor.vatRegistered && lines.some((l) => chargesVat(l.vat))) throw unprocessable('VAT_NOT_REGISTERED', VAT_NOT_REGISTERED);
}

/** VAT on a petty cash receipt is claimed when it is entered, so a company that isn't registered enters none: it is part of what was paid. */
export function assertMayClaimVat(actor: Actor, vat: number): void {
  if (!actor.vatRegistered && vat > 0) throw unprocessable('VAT_NOT_REGISTERED', VAT_NOT_REGISTERED);
}

export interface ClientOnDocument {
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

export const clientSnapshot = (c: Client): ClientOnDocument => ({
  id: c.id, code: c.code, name: c.name, country: c.country, kraPin: c.kraPin, taxId: c.taxId, email: c.email,
  address: c.address, contactName: c.contactName, withholdsIncomeTax: c.withholdsIncomeTax, withholdsVat: c.withholdsVat,
});

/**
 * The company as printed today, kept with the document: a later change of address or paybill never
 * rewrites a document that has already gone out.
 */
export async function issuerSnapshot(sql: Sql) {
  const { rows } = await sql.query<Record<string, string | null> & { vat_registered: boolean }>(
    `select c.vat_registered, c.legal_name, c.trading_name, c.kra_pin, c.address, c.phone, c.email, c.website, c.payment_instructions, b.document_footer
       from companies c left join company_branding b on b.company_id = c.id`,
  );
  const r = rows[0]!;
  return {
    legalName: r.legal_name, tradingName: r.trading_name, kraPin: r.kra_pin, address: r.address, phone: r.phone,
    email: r.email, website: r.website, paymentInstructions: r.payment_instructions, documentFooter: r.document_footer ?? null,
    // How the document speaks of VAT, for good: a company that isn't registered prints nothing about it.
    vatRegistered: r.vat_registered,
  };
}

/** Documents go out on the letterhead in use today, and keep it for good. */
export async function activeLetterheadId(sql: Sql): Promise<string | null> {
  const { rows } = await sql.query<{ id: string }>(
    `select l.id from letterheads l join company_branding b on b.company_id = l.company_id and b.document_style = 'letterhead' where l.active`,
  );
  return rows[0]?.id ?? null;
}

export type NumberedDoc = 'invoice' | 'quote' | 'credit_note';
export const NUMBERING: Record<NumberedDoc, { table: 'invoices' | 'quotes' | 'credit_notes'; prefix: 'INV' | 'QUO' | 'CN' }> = {
  invoice: { table: 'invoices', prefix: 'INV' },
  quote: { table: 'quotes', prefix: 'QUO' },
  credit_note: { table: 'credit_notes', prefix: 'CN' },
};

/** The highest number Axyon has used for this kind of document in a year (0 if none). */
export async function highestUsed(sql: Sql, doc: NumberedDoc, year: number): Promise<number> {
  const { table, prefix } = NUMBERING[doc];
  return highestIn(sql, table, prefix, year);
}

/**
 * The highest number used in a table for a prefix and year (0 if none). Seven digits are read, so a
 * year that reaches 999,999 carries on to 1,000,000 and beyond instead of handing out that number twice.
 */
async function highestIn(sql: Sql, table: 'invoices' | 'quotes' | 'credit_notes' | 'receipts', prefix: 'INV' | 'QUO' | 'CN' | 'RCT', year: number): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(
    `select coalesce(max(substring(number from '^${prefix}-[0-9]{4}-([0-9]{1,7})$')::int), 0)::int as n from ${table} where number like $1`,
    [`${prefix}-${year}-%`],
  );
  return rows[0]!.n;
}

/** The last number counted as used: the highest Axyon issued, or a higher one brought in or set in Settings › Bring in data. */
export async function lastUsedNumber(sql: Sql, doc: NumberedDoc, year: number): Promise<{ used: number; floor: number }> {
  const used = await highestUsed(sql, doc, year);
  const { rows } = await sql.query<{ last_used: number }>(`select last_used from document_number_floors where doc_type = $1 and year = $2::int`, [doc, year]);
  return { used, floor: rows[0]?.last_used ?? 0 };
}

export const formatNumber = (doc: NumberedDoc, year: number, n: number) => `${NUMBERING[doc].prefix}-${year}-${String(n).padStart(4, '0')}`;

/**
 * Numbers restart each year: INV-2026-0001, QUO-2026-0001, CN-2026-0001, RCT-2026-0001. They continue past any
 * number brought in from earlier records. Call with the company lock held.
 */
export async function nextNumber(sql: Sql, table: 'invoices' | 'quotes' | 'credit_notes' | 'receipts', prefix: 'INV' | 'QUO' | 'CN' | 'RCT', date: string): Promise<string> {
  const year = Number(date.slice(0, 4));
  // Receipts (Money in) are never brought in from earlier records, so they have no floor.
  if (table === 'receipts') return `RCT-${year}-${String((await highestIn(sql, 'receipts', 'RCT', year)) + 1).padStart(4, '0')}`;
  const doc = (Object.keys(NUMBERING) as NumberedDoc[]).find((k) => NUMBERING[k].table === table && NUMBERING[k].prefix === prefix)!;
  const { used, floor } = await lastUsedNumber(sql, doc, year);
  return formatNumber(doc, year, Math.max(used, floor) + 1);
}

/**
 * The date whose rule pack applies to a document. An invoice brought in from earlier records can be
 * older than Axyon's first rule pack: it uses the first pack, as withholdingTaxDueDate does for
 * payments. Invoices made in Axyon can't be dated before the first pack, so for them nothing changes.
 */
export function ruleDate(date: string): string {
  const first = [...KENYA_RULE_PACKS].map((p) => p.effectiveFrom).sort()[0]!;
  return date < first ? first : date;
}

export type DocType = 'invoice' | 'quote' | 'credit_note';
export type EventKind = 'issued' | 'shared' | 'viewed' | 'accepted' | 'declined' | 'converted' | 'credited' | 'paid' | 'part_paid' | 'link_revoked' | 'payment_reversed';

/** Add a line to a document's timeline. */
export async function addEvent(sql: Sql, actor: Actor | null, docType: DocType, docId: string, kind: EventKind, opts: { channel?: 'email' | 'whatsapp' | 'link'; detail?: Record<string, unknown> } = {}) {
  await sql.query(
    `insert into document_events (company_id, doc_type, doc_id, kind, channel, detail, actor_id) values (app_company_id(), $1, $2::uuid, $3, $4, $5::jsonb, $6::uuid)`,
    [docType, docId, kind, opts.channel ?? null, JSON.stringify(opts.detail ?? {}), actor?.userId ?? null],
  );
}

/**
 * The details of each kind of line the pages draw. The database keeps more (a payment's reference,
 * the quote an invoice came from); nothing outside this list is sent.
 */
const TIMELINE_DETAIL: Record<EventKind, readonly string[]> = {
  issued: ['broughtIn', 'issueDate'],
  shared: [],
  viewed: [],
  accepted: ['via', 'name', 'role'],
  declined: ['via', 'name', 'reason'],
  converted: ['invoice', 'invoiceId'],
  credited: ['creditNote', 'creditNoteId', 'amount'],
  // `fromCredit`: from the client's credit, so no money came in.
  paid: ['amount', 'fromCredit'],
  part_paid: ['amount', 'fromCredit'],
  link_revoked: [],
  payment_reversed: ['amount', 'receipt', 'receiptId', 'reason', 'fromCredit'],
};
/** Lines about money received: for people who may see Money in, as the receipts on an invoice are. */
const PAYMENT_LINES: readonly string[] = ['paid', 'part_paid', 'payment_reversed'] satisfies EventKind[];

/** What happened to a document, oldest first, cut to what this person may see. */
export async function timeline(sql: Sql, actor: Pick<Actor, 'can'>, docType: DocType, docId: string) {
  const { rows } = await sql.query<{ kind: EventKind; channel: string | null; detail: Record<string, unknown>; at: string; who: string | null }>(
    `select e.kind, e.channel, e.detail, e.at::text as at, u.display_name as who
       from document_events e left join users u on u.id = e.actor_id
      where e.doc_type = $1 and e.doc_id = $2::uuid and e.kind = any($3::text[]) order by e.at, e.id`,
    [docType, docId, Object.keys(TIMELINE_DETAIL).filter((k) => actor.can('payments', 'view') || !PAYMENT_LINES.includes(k))],
  );
  return rows.map((r) => ({
    kind: r.kind, channel: r.channel, at: r.at, by: r.who,
    detail: Object.fromEntries(TIMELINE_DETAIL[r.kind].filter((k) => r.detail[k] !== undefined).map((k) => [k, r.detail[k]])),
  }));
}
