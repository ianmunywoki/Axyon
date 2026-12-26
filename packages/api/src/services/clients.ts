import { startingVat } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { catalogueKra } from './etims.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { emailFree } from './contacts.js';
import { assertDollarsOn, cleanCurrency, dollarsOwed, inDollars, listDollars, type ListDollars } from './fx-documents.js';
import { assertCan, type Actor } from './permissions.js';
import { EMAIL, KRA_PIN, assertAmount, isUuid, kenyaDate, optionalBool, optionalText } from './validate.js';

// ------------------------------------------------------------------ clients

export interface ClientInput {
  name?: string;
  country?: string;
  kraPin?: string | null;
  taxId?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  contactName?: string | null;
  paymentTermsDays?: number;
  defaultDivision?: string | null;
  withholdsIncomeTax?: boolean;
  withholdsVat?: boolean;
  notes?: string | null;
  /** Year the client first worked with the company. Defaults to this year; earlier years are for clients brought in from before Axyon. */
  joinedYear?: number;
  archived?: boolean;
  /** What a new document for them starts in: KES, or USD while it is on. */
  defaultCurrency?: string;
  /** Changing only: the contact, email and phone the form was opened with, so an old form never writes over a new main contact. */
  was?: { contactName?: string | null; email?: string | null; phone?: string | null };
}

export interface Client {
  id: string;
  code: string;
  joinedYear: number;
  name: string;
  country: string;
  kraPin: string | null;
  taxId: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  contactName: string | null;
  paymentTermsDays: number;
  defaultDivision: string | null;
  withholdsIncomeTax: boolean;
  withholdsVat: boolean;
  notes: string | null;
  archived: boolean;
  createdAt: string;
  /** What a new document for them starts in, said only where it isn't shillings. */
  defaultCurrency?: 'USD';
}

export interface ClientSummary extends Client {
  owed: number;
  overdue: number;
  invoiceCount: number;
  lastInvoiceDate: string | null;
}

const CLIENT_COLUMNS = `c.id, c.code, c.joined_year, c.name, c.country, c.kra_pin, c.tax_id, c.email, c.phone, c.address, c.contact_name,
  c.payment_terms_days, c.default_division, c.withholds_income_tax, c.withholds_vat, c.notes, c.archived_at is not null as archived,
  c.created_at::text as created_at, c.default_currency`;

type ClientRow = {
  id: string; code: string; joined_year: number; name: string; country: string; kra_pin: string | null; tax_id: string | null;
  email: string | null; phone: string | null; address: string | null; contact_name: string | null; payment_terms_days: number;
  default_division: string | null; withholds_income_tax: boolean; withholds_vat: boolean; notes: string | null; archived: boolean; created_at: string; default_currency: string;
};

const toClient = (r: ClientRow): Client => ({
  id: r.id,
  code: r.code,
  joinedYear: Number(r.joined_year),
  name: r.name,
  country: r.country,
  kraPin: r.kra_pin,
  taxId: r.tax_id,
  email: r.email,
  phone: r.phone,
  address: r.address,
  contactName: r.contact_name,
  paymentTermsDays: Number(r.payment_terms_days),
  defaultDivision: r.default_division,
  withholdsIncomeTax: r.withholds_income_tax,
  withholdsVat: r.withholds_vat,
  notes: r.notes,
  archived: r.archived,
  createdAt: r.created_at,
  ...(r.default_currency === 'USD' ? { defaultCurrency: 'USD' as const } : {}),
});

/** Check and tidy client fields. `current` is set when editing, so missing fields keep their value. */
function cleanClient(input: ClientInput, current?: Client) {
  const pick = <K extends keyof ClientInput>(k: K) => (input[k] === undefined && current ? (current as unknown as ClientInput)[k] : input[k]);

  const name = String(pick('name') ?? '').trim();
  if (!name) throw badRequest('INVALID_CLIENT_NAME', "Enter the client's name");
  if (name.length > 200) throw badRequest('INVALID_CLIENT_NAME', 'Keep the name under 200 characters');

  const country = String(pick('country') ?? 'KE').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw badRequest('INVALID_COUNTRY', 'Choose the country');

  let kraPin = optionalText(pick('kraPin'), 11, 'KRA PIN')?.toUpperCase().replace(/\s/g, '') ?? null;
  let taxId = optionalText(pick('taxId'), 50, 'Tax number');
  if (country === 'KE') {
    if (!kraPin) throw badRequest('KRA_PIN_REQUIRED', 'Every Kenyan client needs a KRA PIN');
    if (!KRA_PIN.test(kraPin)) throw badRequest('INVALID_KRA_PIN', 'A KRA PIN is a letter, nine digits and a letter, like P051234567A');
    taxId = null;
  } else {
    if (!taxId) throw badRequest('TAX_ID_REQUIRED', "Enter the client's tax number in their country");
    kraPin = null;
  }

  const email = optionalText(pick('email'), 200, 'Email')?.toLowerCase() ?? null;
  if (email && !EMAIL.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email address');

  const terms = pick('paymentTermsDays') ?? 30;
  if (typeof terms !== 'number' || !Number.isInteger(terms) || terms < 0 || terms > 365) {
    throw badRequest('INVALID_TERMS', 'Payment terms are between 0 (due on receipt) and 365 days');
  }

  return {
    name,
    country,
    kraPin,
    taxId,
    email,
    phone: optionalText(pick('phone'), 40, 'Phone'),
    address: optionalText(pick('address'), 300, 'Address'),
    contactName: optionalText(pick('contactName'), 120, 'Contact name'),
    paymentTermsDays: terms,
    defaultDivision: optionalText(pick('defaultDivision'), 100, 'Division'),
    withholdsIncomeTax: optionalBool(pick('withholdsIncomeTax'), 'Withholds income tax') ?? false,
    withholdsVat: optionalBool(pick('withholdsVat'), 'Withholds VAT') ?? false,
    notes: optionalText(pick('notes'), 1000, 'Notes'),
  };
}

async function duplicatePin(sql: Sql, kraPin: string | null, exceptId?: string): Promise<void> {
  if (!kraPin) return;
  const { rows } = await sql.query<{ code: string; name: string }>(
    `select code, name from clients where kra_pin = $1 and ($2::uuid is null or id <> $2::uuid)`,
    [kraPin, exceptId ?? null],
  );
  if (rows[0]) throw conflict('DUPLICATE_KRA_PIN', `${rows[0].name} (${rows[0].code}) already has KRA PIN ${kraPin}`);
}

/**
 * Add a client. The ID is CL-YY-NNNN: YY is the year they joined, NNNN counts up from 0001 each year,
 * so the ID shows how long a client has been with the company.
 */
export async function createClient(sql: Sql, deps: Deps, actor: Actor, input: ClientInput): Promise<Client> {
  assertCan(actor, 'clients', 'create');
  const c = cleanClient(input ?? {});
  const thisYear = Number(kenyaDate(deps.now()).slice(0, 4));
  const year = input?.joinedYear ?? thisYear;
  if (!Number.isInteger(year) || year < 1990 || year > thisYear) {
    throw badRequest('INVALID_JOINED_YEAR', `The year a client joined is between 1990 and ${thisYear}`);
  }

  const currency = cleanCurrency(input?.defaultCurrency);

  await lockCompany(sql, actor.companyId);
  if (currency !== 'KES') await assertDollarsOn(sql);
  await duplicatePin(sql, c.kraPin);
  const { rows: seqRows } = await sql.query<{ next: number }>(
    `select (coalesce(max(seq), 0) + 1)::int as next from clients where joined_year = $1::int`,
    [year],
  );
  const seq = seqRows[0]!.next;
  if (seq > 9999) throw conflict('TOO_MANY_CLIENTS', `There are already 9,999 clients who joined in ${year}`);
  const code = `CL-${String(year % 100).padStart(2, '0')}-${String(seq).padStart(4, '0')}`;
  const id = deps.newId();
  try {
    await sql.query(
      `insert into clients (id, company_id, code, joined_year, seq, name, country, kra_pin, tax_id, email, phone, address, contact_name,
                            payment_terms_days, default_division, withholds_income_tax, withholds_vat, notes, created_by, default_currency)
       values ($1::uuid, $2::uuid, $3, $4::int, $5::int, $6, $7, $8, $9, $10, $11, $12, $13, $14::int, $15, $16, $17, $18, $19::uuid, $20)`,
      [id, actor.companyId, code, year, seq, c.name, c.country, c.kraPin, c.taxId, c.email, c.phone, c.address, c.contactName,
        c.paymentTermsDays, c.defaultDivision, c.withholdsIncomeTax, c.withholdsVat, c.notes, actor.userId, currency],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_KRA_PIN', `A client with KRA PIN ${c.kraPin} already exists`);
    throw err;
  }
  await audit(sql, actor, 'client.created', 'client', id, { code, name: c.name });
  return getClientRecord(sql, id);
}

async function getClientRecord(sql: Sql, id: string): Promise<Client> {
  if (!isUuid(id)) throw notFound('Client');
  const { rows } = await sql.query<ClientRow>(`select ${CLIENT_COLUMNS} from clients c where c.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Client');
  return toClient(rows[0]);
}

/**
 * Refuse a change to the contact, email or phone when they are no longer what the form showed: the
 * three belong to the main contact, and someone may have chosen another since (review of W2-00, L7).
 */
function assertContactAsRead(input: ClientInput, current: Client): void {
  const { was } = input;
  if (was === undefined) return;
  if (typeof was !== 'object' || was === null || Array.isArray(was)) throw badRequest('INVALID_FIELD', 'What the form was opened with was not understood. Open the client again.');
  const fields = ['contactName', 'email', 'phone'] as const;
  if (fields.some((k) => input[k] !== undefined) && fields.some((k) => (was[k] ?? null) !== current[k])) {
    throw conflict('CLIENT_CONTACT_CHANGED', 'Someone changed this client’s main contact while you had it open. Open the client again, then make your change.');
  }
}

export async function updateClient(sql: Sql, actor: Actor, id: string, input: ClientInput): Promise<Client> {
  assertCan(actor, 'clients', 'edit');
  if (!isUuid(id)) throw notFound('Client');
  // Held while it is read and written, so a new main contact chosen meanwhile is never written over.
  await sql.query(`select 1 from clients where id = $1::uuid for update`, [id]);
  const current = await getClientRecord(sql, id);
  assertContactAsRead(input ?? {}, current);
  const c = cleanClient(input ?? {}, current);
  await duplicatePin(sql, c.kraPin, id);
  // The client's email is its main contact's (services/contacts.ts): never one another of its people already has.
  if (c.email && c.email !== current.email) await emailFree(sql, id, c.email, 'primary');
  const archived = optionalBool(input?.archived, 'Archived') ?? current.archived;
  const was = current.defaultCurrency ?? 'KES';
  const currency = input?.defaultCurrency === undefined ? was : cleanCurrency(input.defaultCurrency);
  if (currency !== 'KES' && currency !== was) await assertDollarsOn(sql);
  try {
    await sql.query(
      `update clients set name = $2, country = $3, kra_pin = $4, tax_id = $5, email = $6, phone = $7, address = $8, contact_name = $9,
              payment_terms_days = $10::int, default_division = $11, withholds_income_tax = $12, withholds_vat = $13, notes = $14,
              archived_at = case when $15 then coalesce(archived_at, now()) else null end, updated_at = now()
        where id = $1::uuid`,
      [id, c.name, c.country, c.kraPin, c.taxId, c.email, c.phone, c.address, c.contactName, c.paymentTermsDays, c.defaultDivision,
        c.withholdsIncomeTax, c.withholdsVat, c.notes, archived],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_KRA_PIN', `A client with KRA PIN ${c.kraPin} already exists`);
    throw err;
  }
  // Record exactly what changed, before and after: a changed PIN or withholding flag matters at audit time.
  const after = { ...c, archived };
  const changes = Object.fromEntries(
    (Object.keys(after) as (keyof typeof after)[])
      .filter((k) => (current as unknown as Record<string, unknown>)[k] !== after[k])
      .map((k) => [k, { from: (current as unknown as Record<string, unknown>)[k] ?? null, to: after[k] ?? null }]),
  );
  if (currency !== was) {
    await sql.query(`update clients set default_currency = $2 where id = $1::uuid`, [id, currency]);
    changes.defaultCurrency = { from: was, to: currency };
  }
  await audit(sql, actor, 'client.updated', 'client', id, { code: current.code, changes });
  return getClientRecord(sql, id);
}

/** What each client owes, as of `today`, from their invoices and the payments against them. */
const OWED_SQL = `
  left join lateral (
    select count(*)::int as invoice_count,
           max(i.issue_date)::text as last_invoice_date,
           coalesce(sum(i.gross_minor - i.credited_minor - coalesce(p.settled, 0)) filter (where i.status in ('issued', 'part_paid')), 0)::text as owed,
           coalesce(sum(i.gross_minor - i.credited_minor - coalesce(p.settled, 0)) filter (where i.status in ('issued', 'part_paid') and i.due_date < $1::date), 0)::text as overdue
      from invoices i
      left join lateral (
        select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) as settled from receipts r where r.invoice_id = i.id and r.reversed_at is null
      ) p on true
     where i.client_id = c.id
  ) o on true`;

export async function listClients(sql: Sql, deps: Deps, actor: Actor, opts: { q?: string; archived?: boolean; limit?: number } = {}): Promise<ClientSummary[]> {
  assertCan(actor, 'clients', 'view');
  const q = opts.q?.trim() ? `%${opts.q.trim().toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;
  const limit = Math.min(Math.max(Number(opts.limit) || 200, 1), 500);
  const { rows } = await sql.query<ClientRow & { invoice_count: number; last_invoice_date: string | null; owed: string; overdue: string }>(
    `select ${CLIENT_COLUMNS}, o.invoice_count, o.last_invoice_date, o.owed, o.overdue
       from clients c ${OWED_SQL}
      where ($2::text is null or lower(c.name) like $2 or lower(c.code) like $2 or lower(coalesce(c.kra_pin, c.tax_id, '')) like $2)
        and (c.archived_at is null or $3::boolean)
      order by c.name
      limit $4::int`,
    [kenyaDate(deps.now()), q, Boolean(opts.archived), limit],
  );
  return rows.map((r) => ({
    ...toClient(r),
    owed: Number(r.owed),
    overdue: Number(r.overdue),
    invoiceCount: Number(r.invoice_count),
    lastInvoiceDate: r.last_invoice_date,
  }));
}

type InvRow = { id: string; number: string; issue_date: string; due_date: string; status: string; gross_minor: string; settled: string } & ListDollars;

/** One client with their invoices, payments and a running statement. */
export async function getClient(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'clients', 'view');
  const client = await getClientRecord(sql, id);
  const today = kenyaDate(deps.now());
  // Invoices and payments are shown only to people allowed to see them.
  const { rows: invoices } = !actor.can('invoices', 'view') ? { rows: [] as InvRow[] } : await sql.query<InvRow>(
    `select ${listDollars('i')}, i.id, i.number, i.issue_date::text as issue_date, i.due_date::text as due_date, i.status, i.gross_minor::text as gross_minor,
            (i.credited_minor + coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id and r.reversed_at is null), 0))::text as settled
       from invoices i where i.client_id = $1::uuid
      order by i.issue_date desc, i.number desc`,
    [id],
  );
  const payments = actor.can('payments', 'view') && actor.can('invoices', 'view')
    ? (
        await sql.query<{ id: string; invoice_id: string; number: string; receipt_date: string; channel: string; reference: string | null; amount_minor: string; wht: string; whvat: string }>(
          `select r.id, r.invoice_id, i.number, r.receipt_date::text as receipt_date, r.channel, r.reference, r.amount_minor::text as amount_minor,
                  r.withheld_income_tax_minor::text as wht, r.withheld_vat_minor::text as whvat
             from receipts r join invoices i on i.id = r.invoice_id
            where i.client_id = $1::uuid and r.reversed_at is null
            order by r.receipt_date desc, r.created_at desc`,
          [id],
        )
      ).rows.map((r) => ({
        id: r.id,
        invoiceId: r.invoice_id,
        invoiceNumber: r.number,
        date: r.receipt_date,
        channel: r.channel,
        reference: r.reference,
        amount: Number(r.amount_minor),
        withheldIncomeTax: Number(r.wht),
        withheldVat: Number(r.whvat),
      }))
    : undefined;

  const list = invoices.map((r) => {
    const gross = Number(r.gross_minor);
    const outstanding = r.status === 'void' ? 0 : Math.max(0, gross - Number(r.settled));
    return { id: r.id, number: r.number, issueDate: r.issue_date, dueDate: r.due_date, status: r.status, gross, outstanding, overdue: outstanding > 0 && r.due_date < today, ...inDollars(r) };
  });
  const live = list.filter((i) => i.status !== 'void' && i.status !== 'credited');
  return {
    client,
    invoices: list,
    payments,
    totals: {
      invoiced: live.reduce((t, i) => t + i.gross, 0),
      received: payments ? payments.reduce((t, p) => t + p.amount, 0) : undefined,
      withheld: payments ? payments.reduce((t, p) => t + p.withheldIncomeTax + p.withheldVat, 0) : undefined,
      owed: live.reduce((t, i) => t + i.outstanding, 0),
      overdue: live.filter((i) => i.overdue).reduce((t, i) => t + i.outstanding, 0),
      ...dollarsOwed(live),
    },
  };
}

/** The client as it appears on an invoice: kept with the invoice, so later edits never change an issued document. */
export async function clientForInvoice(sql: Sql, id: unknown): Promise<Client> {
  if (!isUuid(id)) throw badRequest('CLIENT_REQUIRED', 'Choose the client');
  const client = await getClientRecord(sql, id).catch(() => {
    throw badRequest('CLIENT_REQUIRED', 'Choose the client');
  });
  if (client.archived) throw badRequest('CLIENT_ARCHIVED', `${client.name} is archived. Restore them before invoicing.`);
  return client;
}

// ---------------------------------------------------------------- catalogue

export interface CatalogueItemInput {
  name?: string;
  description?: string | null;
  unit?: string | null;
  unitPrice?: number;
  vat?: string;
  revenueAccount?: string;
  division?: string | null;
  active?: boolean;
}

type ItemRow = { id: string; name: string; description: string | null; unit: string | null; unit_price_minor: string; vat: string; revenue_account: string; division: string | null; active: boolean; kind?: string; sku?: string | null };
/** KRA's codes on an item, for eTIMS (services/etims.ts sets them). */
type ItemKraRow = { etims_item_class: string | null; etims_item_type: string | null; etims_pkg_unit: string | null; etims_qty_unit: string | null; etims_tax_type: string | null; etims_origin: string | null; etims_item_code: string | null };

const toItem = (r: ItemRow) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  unit: r.unit,
  unitPrice: Number(r.unit_price_minor),
  vat: r.vat,
  revenueAccount: r.revenue_account,
  division: r.division,
  active: r.active,
  /** service, stocked or non_stocked: goods are kept under Stock (services/stock.ts) and sold from this same list. */
  kind: r.kind ?? 'service',
  sku: r.sku ?? null,
});

export async function listCatalogue(sql: Sql, actor: Actor, opts: { all?: boolean } = {}) {
  assertCan(actor, 'invoices', 'view');
  const { rows } = await sql.query<ItemRow & ItemKraRow>(
    `select id, name, description, unit, unit_price_minor::text as unit_price_minor, vat, revenue_account, division, active, kind, sku,
            etims_item_class, etims_item_type, etims_pkg_unit, etims_qty_unit, etims_tax_type, etims_origin, etims_item_code
       from catalogue_items where active or $1::boolean order by lower(name)`,
    [Boolean(opts.all)],
  );
  return rows.map((r) => ({ ...toItem(r), kra: catalogueKra(r) }));
}

async function cleanItem(sql: Sql, actor: Actor, input: CatalogueItemInput, current?: ReturnType<typeof toItem>) {
  const name = String(input.name ?? current?.name ?? '').trim();
  if (!name || name.length > 200) throw badRequest('INVALID_ITEM', 'Give the service a name (under 200 characters)');
  const vat = input.vat ?? current?.vat ?? startingVat(actor.vatRegistered);
  if (!['standard', 'reduced', 'zero', 'exempt'].includes(vat)) throw badRequest('INVALID_VAT', 'Choose the VAT treatment');
  const revenueAccount = input.revenueAccount ?? current?.revenueAccount ?? '4000';
  const { rows } = await sql.query<{ type: string; is_contra: boolean }>(`select type, is_contra from accounts where code = $1`, [revenueAccount]);
  if (!rows[0] || rows[0].type !== 'revenue' || rows[0].is_contra) throw badRequest('INVALID_ACCOUNT', `${revenueAccount} is not a revenue account`);
  return {
    name,
    description: input.description === undefined ? current?.description ?? null : optionalText(input.description, 500, 'Description'),
    unit: input.unit === undefined ? current?.unit ?? null : optionalText(input.unit, 20, 'Unit'),
    unitPrice: input.unitPrice === undefined && current ? current.unitPrice : assertAmount(input.unitPrice, 'Price', true),
    vat,
    revenueAccount,
    division: input.division === undefined ? current?.division ?? null : optionalText(input.division, 100, 'Division'),
    active: optionalBool(input.active, 'Active') ?? current?.active ?? true,
  };
}

export async function createCatalogueItem(sql: Sql, deps: Deps, actor: Actor, input: CatalogueItemInput) {
  assertCan(actor, 'invoices', 'edit');
  const i = await cleanItem(sql, actor, input ?? {});
  const id = deps.newId();
  await sql.query(
    `insert into catalogue_items (id, company_id, name, description, unit, unit_price_minor, vat, revenue_account, division, active, created_by)
     values ($1::uuid, $2::uuid, $3, $4, $5, $6::bigint, $7, $8, $9, $10, $11::uuid)`,
    [id, actor.companyId, i.name, i.description, i.unit, i.unitPrice, i.vat, i.revenueAccount, i.division, i.active, actor.userId],
  );
  await audit(sql, actor, 'catalogue.item_created', 'catalogue_item', id, { name: i.name, price: i.unitPrice });
  return { id, ...i };
}

export async function updateCatalogueItem(sql: Sql, actor: Actor, id: string, input: CatalogueItemInput) {
  assertCan(actor, 'invoices', 'edit');
  if (!isUuid(id)) throw notFound('Service');
  const { rows } = await sql.query<ItemRow>(
    `select id, name, description, unit, unit_price_minor::text as unit_price_minor, vat, revenue_account, division, active, kind, sku from catalogue_items where id = $1::uuid`,
    [id],
  );
  // Services only. Goods sit in the same list, but their keeper is `inventory:edit`, through the stock routes.
  if (!rows[0] || (rows[0].kind ?? 'service') !== 'service') throw notFound('Service');
  const i = await cleanItem(sql, actor, input ?? {}, toItem(rows[0]));
  await sql.query(
    `update catalogue_items set name = $2, description = $3, unit = $4, unit_price_minor = $5::bigint, vat = $6, revenue_account = $7,
            division = $8, active = $9, updated_at = now() where id = $1::uuid`,
    [id, i.name, i.description, i.unit, i.unitPrice, i.vat, i.revenueAccount, i.division, i.active],
  );
  await audit(sql, actor, 'catalogue.item_updated', 'catalogue_item', id, { name: i.name, price: i.unitPrice });
  return { id, ...i };
}
