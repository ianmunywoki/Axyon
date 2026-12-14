import { createHash } from 'node:crypto';
import { ACCOUNTS, applyRate, rulesFor, vatRate, type EntryInput, type LineInput } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, unprocessable } from '../errors.js';
import { audit, ledgerFor, lockCompany, postEntries, postEntry } from './books.js';
import { assertCsvSize, CellProblem, cellAmount, cellDate, cellInteger, cellPhone, cellText, checkColumns, parseCsv, type CsvRecord, type CsvTable } from './csv.js';
import { formatNumber, lastUsedNumber, NUMBERING, ruleDate, type NumberedDoc } from './documents.js';
import { assertCan, type Action, type Actor, type Module } from './permissions.js';
import { EMAIL, KRA_PIN, kenyaDate, optionalText } from './validate.js';

// Settings › Bring in data: a company's existing records, from a CSV file, in four parts.
//
//   clients           keeping CL numbers (CL-YY-NNNN, YY the year they joined); new ones are numbered
//   invoices          unpaid invoices, KES only: Dr 1100 Trade receivables, Cr 3400 Opening balance equity
//   opening_balances  a trial balance on one date, posted as one journal
//   numbering         the number the next invoice, quote or credit note takes
//
// Each is checked first (preview): every row with what will happen, problems marked per row in
// plain words. Nothing is written until the person confirms; confirming checks the file again,
// under the company's posting lock, and writes everything in one transaction or nothing.
// Running the same file again adds nothing: rows already in Axyon are found and left as they are.

export const IMPORT_KINDS = ['clients', 'invoices', 'opening_balances', 'numbering'] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

export interface PreviewRow {
  /** Line of the file the row starts on (the header is line 1). */
  line: number;
  /** add: will be brought in. skip: already in Axyon, or nothing to do. error: a problem to fix first. */
  status: 'add' | 'skip' | 'error';
  values: Record<string, string | number | null>;
  /** Why, in plain words: the problem for an error, otherwise what will happen (or null). */
  message: string | null;
}

export interface ImportPreview {
  kind: ImportKind;
  /** SHA-256 of the file as checked. Confirming needs it, so what is written is what was shown. */
  fileHash: string;
  rows: PreviewRow[];
  counts: { add: number; skip: number; error: number };
  /** Problems with the file as a whole. Any of them stops it being brought in. */
  problems: string[];
  /** Things worth knowing that don't stop it. */
  notes: string[];
  totals: Record<string, number>;
  canConfirm: boolean;
}

interface BatchExtra {
  openingDate?: string;
  journalEntryId?: string;
}

interface Plan {
  rows: PreviewRow[];
  problems: string[];
  notes: string[];
  totals: Record<string, number>;
  /** Write what was planned. `saveBatch` records the import; call it before rows that point to it. */
  write: (batchId: string, saveBatch: (extra?: BatchExtra) => Promise<void>) => Promise<Record<string, unknown>>;
}

export interface ImportBody {
  csv?: unknown;
  /** Opening balances only: the date the balances are struck at. */
  openingDate?: unknown;
  /** Confirming only: from the preview being confirmed. */
  fileHash?: unknown;
  expected?: { add?: unknown; skip?: unknown };
}

export const IMPORT_COLUMNS: Record<ImportKind, { required: readonly string[]; optional: readonly string[] }> = {
  clients: { required: ['legal_name'], optional: ['cl_number', 'joined_year', 'country', 'kra_pin', 'tax_number', 'contact_name', 'email', 'phone', 'address'] },
  invoices: { required: ['client_cl_number', 'invoice_number', 'issue_date', 'due_date', 'amount_owed'], optional: ['vat', 'currency', 'notes'] },
  opening_balances: { required: ['account_code', 'debit', 'credit'], optional: ['account_name'] },
  numbering: { required: ['next_number'], optional: [] },
};

// ------------------------------------------------------------- permission

/** What each import writes, and so the permission it needs on top of being allowed to import. */
const NEEDS: Record<ImportKind, [Module, Action]> = {
  clients: ['clients', 'create'],
  invoices: ['invoices', 'create'],
  opening_balances: ['journals', 'create'],
  numbering: ['invoices', 'edit'],
};

/**
 * Bringing data in is for the company owner and people who can change company settings. Each kind
 * also needs the right to make what it writes (clients, invoices, journals), as if done by hand.
 */
export function assertCanImport(actor: Actor, kind?: ImportKind): void {
  if (!actor.isOwner && !actor.can('settings', 'edit')) {
    throw forbidden('Only the company owner, or someone who can change company settings, can bring in data.');
  }
  // Opening balances post any amount to any account (bank and VAT included) in one step, with no
  // second person, so bringing them in and reversing them are the owner's alone.
  if (kind === 'opening_balances' && !actor.isOwner) {
    throw forbidden('Only the company owner can bring in or reverse opening balances.');
  }
  if (kind) assertCan(actor, ...NEEDS[kind]);
}

// ------------------------------------------------------------------ helpers

const kes = (minor: number) => `KES ${(minor / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fail = (message: string): never => {
  throw new CellProblem(message);
};

/** The row's values by column, or why the row can't be read. */
function cellsOf(header: string[], rec: CsvRecord): ((column: string) => string | undefined) | string {
  if (rec.values.length !== header.length) {
    return `This line has ${rec.values.length} ${rec.values.length === 1 ? 'value' : 'values'} but the first line names ${header.length} columns. Check for a missing or extra comma, or a value with a comma that isn't in quotes.`;
  }
  const map = new Map(header.map((h, i) => [h, rec.values[i]!]));
  return (column) => map.get(column);
}

/** What the person typed, shortened, so a row with a problem can still be recognised in the preview. */
const shown = (v: string | undefined) => (v ?? '').trim().slice(0, 80) || null;

/** Check each row with `check`; a CellProblem marks that row and the rest are still checked. */
function eachRow(table: CsvTable, keys: string[], check: (get: (c: string) => string | undefined, row: PreviewRow) => void): PreviewRow[] {
  return table.records.map((rec) => {
    const get = cellsOf(table.header, rec);
    const row: PreviewRow = { line: rec.line, status: 'add', values: {}, message: null };
    if (typeof get === 'string') {
      row.values = Object.fromEntries(keys.map((k, i) => [k, shown(rec.values[i])]));
      return { ...row, status: 'error', message: get };
    }
    row.values = Object.fromEntries(keys.map((k) => [k, shown(get(k))]));
    try {
      check(get, row);
    } catch (err) {
      if (!(err instanceof CellProblem)) throw err;
      row.status = 'error';
      row.message = err.message;
    }
    return row;
  });
}

async function lockedThrough(sql: Sql): Promise<string | null> {
  const { rows } = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  return rows[0]?.locked_through ?? null;
}

interface OpeningRow { id: string; opening_date: string; journal_entry_id: string; created_at: string; by: string }

async function activeOpening(sql: Sql): Promise<OpeningRow | null> {
  const { rows } = await sql.query<OpeningRow>(
    `select b.id, b.opening_date::text as opening_date, b.journal_entry_id, b.created_at::text as created_at, u.display_name as by
       from import_batches b join users u on u.id = b.created_by
      where b.kind = 'opening_balances' and b.reversed_at is null`,
  );
  return rows[0] ?? null;
}

/** "CL-17-0005" → its year joined and number, the year read the only way it can be within range. */
function readClientNumber(code: string, thisYear: number): { year: number; seq: number } | null {
  const m = /^CL-(\d{2})-(\d{4})$/.exec(code);
  if (!m) return null;
  const yy = Number(m[1]);
  const year = 2000 + yy <= thisYear ? 2000 + yy : 1900 + yy;
  return { year, seq: Number(m[2]) };
}

// ----------------------------------------------------------------- clients

async function planClients(sql: Sql, deps: Deps, actor: Actor, table: CsvTable): Promise<Plan> {
  const thisYear = Number(kenyaDate(deps.now()).slice(0, 4));
  type Existing = { id: string; code: string; joined_year: number; seq: number; name: string; country: string; kra_pin: string | null; tax_id: string | null };
  const { rows: existing } = await sql.query<Existing>(`select id, code, joined_year, seq, name, country, kra_pin, tax_id from clients`);
  const taxKey = (country: string, tax: string) => `${country}:${tax.replace(/\s/g, '').toUpperCase()}`;
  const byCode = new Map(existing.map((c) => [c.code, c]));
  const byPin = new Map(existing.filter((c) => c.kra_pin).map((c) => [c.kra_pin!, c]));
  const byTax = new Map(existing.filter((c) => c.tax_id).map((c) => [taxKey(c.country, c.tax_id!), c]));
  const maxSeq = new Map<number, number>();
  for (const c of existing) maxSeq.set(Number(c.joined_year), Math.max(maxSeq.get(Number(c.joined_year)) ?? 0, Number(c.seq)));

  type Add = { row: PreviewRow; id: string; code: string | null; year: number; seq: number | null; name: string; country: string; kraPin: string | null; taxId: string | null; contactName: string | null; email: string | null; phone: string | null; address: string | null };
  const adds: Add[] = [];
  const seen = new Map<string, number>();
  const once = (key: string, line: number, what: string) => {
    const earlier = seen.get(key);
    if (earlier !== undefined) fail(`${what} is also on line ${earlier}.`);
    seen.set(key, line);
  };

  const keys = ['cl_number', 'legal_name', 'country', 'kra_pin', 'tax_number', 'contact_name', 'email', 'phone'];
  const rows = eachRow(table, keys, (get, row) => {
    const name = cellText(get('legal_name'), 'The legal name', 200) ?? fail("Enter the client's legal name.");
    const country = (get('country') ?? '').trim().toUpperCase() || 'KE';
    if (!/^[A-Z]{2}$/.test(country)) fail('Write the country as a two-letter code, like KE for Kenya or GB for the United Kingdom.');
    let kraPin: string | null = (get('kra_pin') ?? '').toUpperCase().replace(/\s/g, '') || null;
    let taxId = cellText(get('tax_number'), 'The tax number', 50);
    if (country === 'KE') {
      if (!kraPin) fail('Every Kenyan client needs a KRA PIN.');
      if (!KRA_PIN.test(kraPin!)) fail('A KRA PIN is a letter, nine digits and a letter, like P051234567A.');
      taxId = null;
    } else {
      if (!taxId) fail('A client outside Kenya needs a country and their tax number there.');
      kraPin = null;
    }
    const joinedYear = cellInteger(get('joined_year'), 'The year joined', 1990, thisYear);
    const code = (get('cl_number') ?? '').trim().toUpperCase() || null;
    let year = joinedYear ?? thisYear;
    let seq: number | null = null;
    if (code) {
      const read = readClientNumber(code, thisYear);
      if (!read || read.seq === 0) fail('A CL number looks like CL-17-0001: CL, the last two digits of the year the client joined, then four digits.');
      if (joinedYear !== null && joinedYear % 100 !== read!.year % 100) fail(`${code} says the client joined in a year ending ${code.slice(3, 5)}, but the year joined says ${joinedYear}.`);
      year = joinedYear ?? read!.year;
      if (year < 1990 || year > thisYear) fail(`${code}: the year a client joined is from 1990 to ${thisYear}.`);
      seq = read!.seq;
    }
    const email = cellText(get('email'), 'The email', 200)?.toLowerCase() ?? null;
    if (email && !EMAIL.test(email)) fail('Enter a valid email address, like accounts@client.co.ke.');
    const phone = cellPhone(get('phone'));
    const contactName = cellText(get('contact_name'), 'The contact name', 120);
    const address = cellText(get('address'), 'The address', 300);

    // The same client twice in this file.
    if (code) once(`code:${code}`, row.line, code);
    if (kraPin) once(`pin:${kraPin}`, row.line, `KRA PIN ${kraPin}`);
    if (taxId) once(`tax:${taxKey(country, taxId)}`, row.line, 'This tax number');

    row.values = { cl_number: code, legal_name: name, country, kra_pin: kraPin, tax_number: taxId, contact_name: contactName, email, phone };
    // Already in Axyon: matched on the CL number, or else on the KRA PIN (or tax number abroad).
    const same = (c: Existing) => (kraPin ? c.kra_pin === kraPin : c.tax_id !== null && taxKey(c.country, c.tax_id) === taxKey(country, taxId!));
    const byIdentity = kraPin ? byPin.get(kraPin) : byTax.get(taxKey(country, taxId!));
    if (code) {
      const taken = byCode.get(code);
      if (taken && !same(taken)) fail(`${code} is already ${taken.name}'s number in Axyon.`);
      if (taken) {
        row.status = 'skip';
        row.message = `Already in Axyon as ${code} (${taken.name}).`;
        return;
      }
      if (byIdentity) fail(`${kraPin ? `KRA PIN ${kraPin}` : 'This tax number'} already belongs to ${byIdentity.name} (${byIdentity.code}) in Axyon.`);
    } else if (byIdentity) {
      row.values.cl_number = byIdentity.code;
      row.status = 'skip';
      row.message = `Already in Axyon as ${byIdentity.code} (${byIdentity.name}).`;
      return;
    }
    adds.push({ row, id: deps.newId(), code, year, seq, name, country, kraPin, taxId, contactName, email, phone, address });
  });

  // New numbers count on from the highest in Axyon or in this file for that year, so none collide.
  for (const a of adds) if (a.seq !== null) maxSeq.set(a.year, Math.max(maxSeq.get(a.year) ?? 0, a.seq));
  for (const a of adds) {
    if (a.seq !== null) continue;
    const next = (maxSeq.get(a.year) ?? 0) + 1;
    if (next > 9999) {
      a.row.status = 'error';
      a.row.message = `There are already 9,999 clients who joined in ${a.year}.`;
      continue;
    }
    maxSeq.set(a.year, next);
    a.seq = next;
    a.code = `CL-${String(a.year % 100).padStart(2, '0')}-${String(next).padStart(4, '0')}`;
    a.row.values.cl_number = a.code;
    a.row.message = `Gets the next number for ${a.year}.`;
  }
  const ready = adds.filter((a) => a.row.status === 'add');

  return {
    rows,
    problems: [],
    notes: [],
    totals: {},
    write: async (batchId, saveBatch) => {
      await saveBatch();
      await sql.query(
        `insert into clients (id, company_id, code, joined_year, seq, name, country, kra_pin, tax_id, email, phone, address, contact_name, created_by, import_batch_id)
         select x.id, $2::uuid, x.code, x.joined_year, x.seq, x.name, x.country, x.kra_pin, x.tax_id, x.email, x.phone, x.address, x.contact_name, $3::uuid, $4::uuid
           from jsonb_to_recordset($1::jsonb) as x(id uuid, code text, joined_year int, seq int, name text, country text, kra_pin text, tax_id text,
                                                   email text, phone text, address text, contact_name text)`,
        [JSON.stringify(ready.map((a) => ({ id: a.id, code: a.code, joined_year: a.year, seq: a.seq, name: a.name, country: a.country, kra_pin: a.kraPin, tax_id: a.taxId, email: a.email, phone: a.phone, address: a.address, contact_name: a.contactName }))),
          actor.companyId, actor.userId, batchId],
      );
      const years: Record<string, number> = {};
      for (const a of ready) years[a.year] = (years[a.year] ?? 0) + 1;
      return { byYearJoined: years };
    },
  };
}

// ---------------------------------------------------------------- invoices

/** An invoice number Axyon can count on from: INV-2026-0042, or the same with a prefix (RADD-INV-2026-007). */
const COUNTABLE_INVOICE = /^(?:[A-Z0-9]{1,12}-)?INV-(\d{4})-(\d{1,6})$/;
const AXYON_INVOICE = /^INV-\d{4}-\d{1,6}$/;
export const BROUGHT_FORWARD = 'Brought forward from earlier records';

async function planInvoices(sql: Sql, deps: Deps, actor: Actor, table: CsvTable): Promise<Plan> {
  const today = kenyaDate(deps.now());
  const problems: string[] = [];
  const opening = await activeOpening(sql);
  if (opening) {
    problems.push(`Your opening balances (as at ${opening.opening_date}) are already in, and they include what clients owed then. Unpaid invoices come in before the opening balances: reverse the opening balances first, bring in the invoices, then the balances again.`);
  }
  const lock = await lockedThrough(sql);

  type ClientRow = { id: string; code: string; name: string; country: string; kra_pin: string | null; tax_id: string | null; email: string | null; address: string | null; contact_name: string | null; withholds_income_tax: boolean; withholds_vat: boolean; archived: boolean };
  const { rows: clients } = await sql.query<ClientRow>(
    `select id, code, name, country, kra_pin, tax_id, email, address, contact_name, withholds_income_tax, withholds_vat, archived_at is not null as archived from clients`,
  );
  const byCode = new Map(clients.map((c) => [c.code, c]));
  const { rows: invoices } = await sql.query<{ number: string; client_id: string | null; gross: string; imported: boolean }>(
    `select upper(number) as number, client_id, gross_minor::text as gross, import_batch_id is not null as imported from invoices`,
  );
  const byNumber = new Map(invoices.map((i) => [i.number, i]));

  type Add = { id: string; client: ClientRow; number: string; issue: string; due: string; amount: number; vat: number; notes: string | null };
  const adds: Add[] = [];
  const seen = new Map<string, number>();
  const keys = ['client_cl_number', 'invoice_number', 'issue_date', 'due_date', 'amount_owed', 'vat', 'notes'];
  const rows = eachRow(table, keys, (get, row) => {
    const code = (get('client_cl_number') ?? '').trim().toUpperCase() || fail("Enter the client's CL number, like CL-17-0001.");
    const client = byCode.get(code) ?? fail(`There is no client ${code.slice(0, 20)} in Axyon. Bring your clients in first (step 1).`);
    if (client.archived) fail(`${code} (${client.name}) is archived. Restore them first.`);
    const number = (get('invoice_number') ?? '').trim().toUpperCase() || fail('Enter the invoice number.');
    if (!/^[A-Z0-9][A-Z0-9/._-]{0,39}$/.test(number)) fail('An invoice number can have letters, digits and - / . _ only, up to 40 characters, starting with a letter or digit.');
    const issue = cellDate(get('issue_date'), 'The issue date') ?? fail('Enter the issue date, like 2026-11-15.');
    if (issue > today) fail('The issue date is in the future. Only invoices already issued can be brought in.');
    const due = cellDate(get('due_date'), 'The due date') ?? fail('Enter the due date, like 2026-12-15.');
    if (due < issue) fail('The due date is before the issue date.');
    const amount = cellAmount(get('amount_owed'), 'The amount owed') || fail('Enter the amount the client still owes, above zero.');
    const vat = cellAmount(get('vat'), 'VAT') ?? 0;
    if (vat >= amount) fail('VAT must be less than the amount owed.');
    if (vat > 0) {
      const expected = applyRate(amount - vat, vatRate(rulesFor(ruleDate(issue)), 'standard'));
      if (Math.abs(vat - expected) > 100) {
        fail(`VAT should be 16% of the amount before VAT: about ${kes(expected)} here. Axyon brings in invoices with VAT at 16% or none; for any other mix, ask your accountant.`);
      }
    }
    const currency = (get('currency') ?? '').trim().toUpperCase();
    if (currency && currency !== 'KES') fail('Only invoices in KES can be brought in for now.');
    const notes = cellText(get('notes'), 'The notes', 1000, { multiline: true });
    if (lock && issue <= lock) fail(`The books are locked through ${lock}, so an invoice dated ${issue} can't be added. The owner can reopen the books first.`);

    const earlier = seen.get(number);
    if (earlier !== undefined) fail(`${number} is also on line ${earlier}.`);
    seen.set(number, row.line);

    row.values = { client_cl_number: code, client: client.name, invoice_number: number, issue_date: issue, due_date: due, amount_owed: amount, vat, notes };
    const there = byNumber.get(number);
    if (there) {
      if (there.imported && there.client_id === client.id && Number(there.gross) === amount) {
        row.status = 'skip';
        row.message = 'Already in Axyon.';
        return;
      }
      fail(`${number} is already used by an invoice in Axyon.`);
    }
    const counted = COUNTABLE_INVOICE.exec(number);
    row.message = AXYON_INVOICE.test(number) ? null
      : counted ? `Axyon's own invoices for ${counted[1]} will count on from this number.`
      : "Not in Axyon's form (INV-2026-0001), so Axyon won't count on from it. Set the next invoice number in step 4 if you need to.";
    adds.push({ id: deps.newId(), client, number, issue, due, amount, vat, notes });
  });

  const total = adds.reduce((t, a) => t + a.amount, 0);
  return {
    rows,
    problems,
    notes: adds.length ? [`Each invoice is booked to Trade receivables (1100) against Opening balance equity (3400), on its issue date. It is not counted as sales in Axyon: those were in your earlier books.`] : [],
    totals: { owed: total },
    write: async (batchId, saveBatch) => {
      await saveBatch();
      const ledger = await ledgerFor(sql, actor.companyId);
      // The receivable, tagged with the client like any invoice; the other side waits in opening
      // balance equity until the opening balances arrive (or the accountant moves it).
      const entries: EntryInput[] = adds.map((a) => ({
        date: a.issue,
        memo: `Brought forward: invoice ${a.number}`,
        lines: [
          { account: ACCOUNTS.receivables, debit: a.amount, dimensions: { client: a.client.code }, memo: `Owed on ${a.number}` },
          { account: '3400', credit: a.amount, memo: BROUGHT_FORWARD },
        ],
        source: { type: 'opening', id: a.id, documentId: a.id },
        preparedBy: actor.userId,
      }));
      const entryIds = await postEntries(sql, deps, ledger, actor, entries);
      await sql.query(
        `insert into invoices (id, company_id, number, issue_date, due_date, client, client_id, client_details, terms_days, notes, lines,
                               net_minor, vat_minor, gross_minor, status, journal_entry_id, created_by, import_batch_id)
         select x.id, $2::uuid, x.number, x.issue_date, x.due_date, x.client, x.client_id, x.client_details, x.terms_days, x.notes, x.lines,
                x.net_minor, x.vat_minor, x.gross_minor, 'issued', x.journal_entry_id, $3::uuid, $4::uuid
           from jsonb_to_recordset($1::jsonb) as x(id uuid, number text, issue_date date, due_date date, client text, client_id uuid, client_details jsonb,
                                                   terms_days int, notes text, lines jsonb, net_minor bigint, vat_minor bigint, gross_minor bigint, journal_entry_id uuid)`,
        [JSON.stringify(adds.map((a, i) => {
          const days = Math.round((Date.parse(a.due) - Date.parse(a.issue)) / 86_400_000);
          const c = a.client;
          return {
            id: a.id, number: a.number, issue_date: a.issue, due_date: a.due, client: c.name, client_id: c.id,
            client_details: { id: c.id, code: c.code, name: c.name, country: c.country, kraPin: c.kra_pin, taxId: c.tax_id, email: c.email, address: c.address, contactName: c.contact_name, withholdsIncomeTax: c.withholds_income_tax, withholdsVat: c.withholds_vat },
            terms_days: days <= 365 ? days : null, notes: a.notes,
            // One line for what is owed. VAT at 16% or none: the only kinds an import accepts.
            lines: [{ description: BROUGHT_FORWARD, net: a.amount - a.vat, vat: a.vat > 0 ? 'standard' : 'exempt', revenueAccount: '4000', dimensions: {} }],
            net_minor: a.amount - a.vat, vat_minor: a.vat, gross_minor: a.amount, journal_entry_id: entryIds[i],
          };
        })), actor.companyId, actor.userId, batchId],
      );
      await sql.query(
        `insert into document_events (company_id, doc_type, doc_id, kind, detail, actor_id)
         select $2::uuid, 'invoice', x.id, 'issued', jsonb_build_object('broughtIn', true, 'issueDate', x.issue_date), $3::uuid
           from jsonb_to_recordset($1::jsonb) as x(id uuid, issue_date text)`,
        [JSON.stringify(adds.map((a) => ({ id: a.id, issue_date: a.issue }))), actor.companyId, actor.userId],
      );
      // Axyon's own numbering counts on from any number in its form (with or without a prefix).
      const floors = new Map<number, number>();
      for (const a of adds) {
        const m = COUNTABLE_INVOICE.exec(a.number);
        if (m && Number(m[1]) >= 1990 && Number(m[1]) <= 2200) floors.set(Number(m[1]), Math.max(floors.get(Number(m[1])) ?? 0, Number(m[2])));
      }
      for (const [year, n] of floors) await raiseFloor(sql, actor, 'invoice', year, n);
      return { owed: total, numbersCountedFrom: Object.fromEntries(floors) };
    },
  };
}

/** Count a number as used. The database only ever lets the count go up. */
async function raiseFloor(sql: Sql, actor: Actor, doc: NumberedDoc, year: number, lastUsed: number) {
  await sql.query(
    `insert into document_number_floors (company_id, doc_type, year, last_used, updated_by) values ($1::uuid, $2, $3::int, $4::int, $5::uuid)
     on conflict (company_id, doc_type, year) do update
       set last_used = greatest(document_number_floors.last_used, excluded.last_used), updated_by = excluded.updated_by, updated_at = now()`,
    [actor.companyId, doc, year, lastUsed, actor.userId],
  );
}

// --------------------------------------------------------- opening balances

async function planOpening(sql: Sql, deps: Deps, actor: Actor, table: CsvTable, body: ImportBody): Promise<Plan> {
  const today = kenyaDate(deps.now());
  let date: string | null = null;
  try {
    date = cellDate(typeof body.openingDate === 'string' ? body.openingDate : undefined, 'The opening date');
  } catch (err) {
    if (err instanceof CellProblem) throw badRequest('INVALID_DATE', err.message);
    throw err;
  }
  if (!date) throw badRequest('OPENING_DATE_REQUIRED', 'Choose the opening date: the day your balances are struck at.');
  const openingDate = date;

  const problems: string[] = [];
  const notes: string[] = [];
  if (openingDate > today) problems.push('The opening date is in the future. Choose the day your balances were struck at.');
  const lock = await lockedThrough(sql);
  if (lock && openingDate <= lock) problems.push(`The books are locked through ${lock}, so nothing can be posted on ${openingDate}. The owner can reopen the books first.`);
  const opening = await activeOpening(sql);
  if (opening) problems.push(`Opening balances as at ${opening.opening_date} are already in (brought in by ${opening.by}). Reverse them first if these should replace them.`);

  const { rows: accounts } = await sql.query<{ code: string; name: string; is_active: boolean }>(`select code, name, is_active from accounts`);
  const byCode = new Map(accounts.map((a) => [a.code, a]));
  const amounts = new Map<string, number>();
  const seen = new Map<string, number>();

  const rows = eachRow(table, ['account_code', 'account_name', 'debit', 'credit'], (get, row) => {
    const code = (get('account_code') ?? '').trim();
    if (!/^\d{4}$/.test(code)) fail('An account code is four digits, like 1010. Use the codes in Axyon’s chart of accounts.');
    const account = byCode.get(code) ?? fail(`There is no account ${code} in Axyon's chart of accounts.`);
    if (!account.is_active) fail(`${code} ${account.name} is switched off.`);
    const theirs = cellText(get('account_name'), 'The account name', 200);
    const debit = cellAmount(get('debit'), 'The debit') ?? 0;
    const credit = cellAmount(get('credit'), 'The credit') ?? 0;
    if (debit > 0 && credit > 0) fail('Give a debit or a credit, not both.');
    const earlier = seen.get(code);
    if (earlier !== undefined) fail(`Account ${code} is also on line ${earlier}. Add them together on one line.`);
    seen.set(code, row.line);
    row.values = { account_code: code, account_name: account.name, debit, credit };
    if (debit === 0 && credit === 0) {
      row.status = 'skip';
      row.message = 'Nothing to post.';
      return;
    }
    row.message = theirs && theirs.toLowerCase() !== account.name.toLowerCase() ? `Your file calls it "${theirs.slice(0, 60)}".` : null;
    amounts.set(code, debit - credit);
  });

  const debits = [...amounts.values()].reduce((t, v) => t + Math.max(v, 0), 0);
  const credits = [...amounts.values()].reduce((t, v) => t + Math.max(-v, 0), 0);
  const hasErrors = rows.some((r) => r.status === 'error');
  if (!hasErrors && debits !== credits) {
    problems.push(`Debits come to ${kes(debits)} and credits to ${kes(credits)}. They must be equal: the difference is ${kes(Math.abs(debits - credits))}.`);
  }

  // What clients owed is already in the books, invoice by invoice: the balance must agree with them.
  const { rows: imported } = await sql.query<{ n: number; total: string; late: number; example: string | null }>(
    `select count(*)::int as n, coalesce(sum(gross_minor), 0)::text as total,
            count(*) filter (where issue_date > $1::date)::int as late,
            min(number) filter (where issue_date > $1::date) as example
       from invoices where import_batch_id is not null`,
    [openingDate],
  );
  const invoiced = Number(imported[0]!.total);
  const receivable = amounts.get(ACCOUNTS.receivables) ?? 0;
  if (imported[0]!.late > 0) {
    problems.push(`${imported[0]!.late} unpaid ${imported[0]!.late === 1 ? 'invoice' : 'invoices'} brought in ${imported[0]!.late === 1 ? 'is' : 'are'} dated after ${openingDate} (such as ${imported[0]!.example}). Choose a later opening date: an invoice from after it belongs in Axyon as a new invoice.`);
  }
  if (!hasErrors && receivable !== invoiced) {
    problems.push(invoiced === 0
      ? `Trade receivables (1100) is ${kes(receivable)}, but no unpaid invoices have been brought in. Bring in the invoices behind it first (step 2), so Money owed by age agrees with your balances.`
      : `Trade receivables (1100) is ${kes(receivable)}, but the ${imported[0]!.n} unpaid invoices brought in come to ${kes(invoiced)}. They must agree: bring in the missing invoices, or correct the balance.`);
  }
  for (const r of rows) {
    if (r.status === 'add' && r.values.account_code === ACCOUNTS.receivables) r.message = `Already in the books from the ${imported[0]!.n} unpaid invoices brought in.`;
  }
  // Petty cash comes into the books here, but into no petty cash box: boxes start empty.
  const petty = amounts.get(ACCOUNTS.pettyCash) ?? 0;
  if (petty !== 0) {
    for (const r of rows) if (r.status === 'add' && r.values.account_code === ACCOUNTS.pettyCash) r.message = 'In the books only: not in any petty cash box.';
    notes.push(`Petty cash (1030) of ${kes(Math.abs(petty))} goes into the books but into no petty cash box, so the boxes will show nothing and refuse vouchers, and they won't add up to 1030. To use the boxes, add this amount to the bank (1010) here instead, then move it into a box with a top-up once the box is set up.`);
  }

  // The journal: every balance except receivables, which the invoices already put there. Their
  // other side (Cr 3400) is cleared here, so opening balance equity ends as the balances say.
  const lines: LineInput[] = [];
  for (const [code, amount] of [...amounts].sort(([a], [b]) => a.localeCompare(b))) {
    if (code === ACCOUNTS.receivables) continue;
    const v = code === '3400' ? amount + invoiced : amount;
    if (v !== 0) lines.push({ account: code, ...(v > 0 ? { debit: v } : { credit: -v }), memo: 'Opening balance' });
  }
  if (invoiced > 0 && !amounts.has('3400')) lines.push({ account: '3400', debit: invoiced, memo: 'Unpaid invoices brought forward' });
  if (!hasErrors && problems.length === 0 && lines.length < 2) problems.push('There is nothing to post beyond the unpaid invoices already brought in.');

  const { rows: before } = await sql.query<{ n: number }>(
    `select count(*)::int as n from journal_entries where entry_date <= $1::date and source_type <> 'opening'`,
    [openingDate],
  );
  if (before[0]!.n > 0) {
    notes.push(`Axyon already holds ${before[0]!.n} ${before[0]!.n === 1 ? 'entry' : 'entries'} dated on or before ${openingDate}. Your balances should leave out what those entries already post, or it will be counted twice.`);
  }
  notes.push(`Posted as one journal on ${openingDate}. Income and cost accounts in these balances count towards that month's profit in Axyon's reports.`);

  return {
    rows,
    problems,
    notes,
    totals: { debits, credits, receivablesFromInvoices: invoiced },
    write: async (batchId, saveBatch) => {
      const ledger = await ledgerFor(sql, actor.companyId);
      const entryId = await postEntry(sql, deps, ledger, actor, {
        date: openingDate,
        memo: `Opening balances as at ${openingDate}`,
        lines,
        source: { type: 'opening', id: batchId },
        preparedBy: actor.userId,
      });
      await saveBatch({ openingDate, journalEntryId: entryId });
      return { openingDate, debits, credits, receivablesFromInvoices: invoiced, journalEntryId: entryId };
    },
  };
}

// -------------------------------------------------------------- numbering

const DOC_LABEL: Record<NumberedDoc, string> = { invoice: 'invoice', quote: 'quote', credit_note: 'credit note' };
/** The highest next number that can be set. Numbers never go back, so a slip of the keyboard (999999) would last all year. */
export const MAX_NEXT_NUMBER = 99_999;
const PREFIX_DOC: Record<string, NumberedDoc> = { INV: 'invoice', QUO: 'quote', CN: 'credit_note' };

async function planNumbering(sql: Sql, deps: Deps, actor: Actor, table: CsvTable): Promise<Plan> {
  const thisYear = Number(kenyaDate(deps.now()).slice(0, 4));
  const sets: { doc: NumberedDoc; year: number; next: number }[] = [];
  const seen = new Map<string, number>();
  const current = new Map<string, { used: number; floor: number }>();
  for (const rec of table.records) {
    const get = cellsOf(table.header, rec);
    if (typeof get === 'string') continue;
    const m = /^(INV|QUO|CN)-(\d{4})-(\d{1,6})$/.exec((get('next_number') ?? '').trim().toUpperCase());
    if (m && !current.has(`${m[1]}-${m[2]}`)) current.set(`${m[1]}-${m[2]}`, await lastUsedNumber(sql, PREFIX_DOC[m[1]!]!, Number(m[2])));
  }
  const rows = eachRow(table, ['next_number'], (get, row) => {
    const raw = (get('next_number') ?? '').trim().toUpperCase();
    const m = /^(INV|QUO|CN)-(\d{4})-(\d{1,6})$/.exec(raw) ?? fail('Write the next number in full, like INV-2026-0042, QUO-2026-0007 or CN-2026-0003.');
    const doc = PREFIX_DOC[m[1]!]!;
    const year = Number(m[2]);
    const next = Number(m[3]);
    if (year < 1990 || year > thisYear + 1) fail(`The year must be from 1990 to ${thisYear + 1}.`);
    if (next < 1) fail('The number must be 1 or more.');
    const label = DOC_LABEL[doc];
    if (next > MAX_NEXT_NUMBER) {
      fail(`The next ${label} can be at most ${formatNumber(doc, year, MAX_NEXT_NUMBER)}. Check for a typing mistake: numbers only move forward and can't be taken back.`);
    }
    const earlier = seen.get(`${doc}:${year}`);
    if (earlier !== undefined) fail(`The next ${label} for ${year} is also set on line ${earlier}.`);
    seen.set(`${doc}:${year}`, row.line);
    const { used, floor } = current.get(`${m[1]}-${m[2]}`)!;
    const now = Math.max(used, floor) + 1;
    const wanted = formatNumber(doc, year, next);
    row.values = { next_number: wanted, document: label, year, now: formatNumber(doc, year, now) };
    if (next === now) {
      row.status = 'skip';
      row.message = `Already the next ${label} for ${year}.`;
      return;
    }
    if (next <= used) fail(`Axyon has already used numbers up to ${formatNumber(doc, year, used)}. The next ${label} can be ${formatNumber(doc, year, now)} or later.`);
    if (next < now) fail(`Numbers only move forward: the next ${label} for ${year} is already ${formatNumber(doc, year, now)}.`);
    row.message = `The next ${label} for ${year} becomes ${wanted}, instead of ${formatNumber(doc, year, now)}.`;
    sets.push({ doc, year, next });
  });
  return {
    rows,
    problems: [],
    notes: sets.length ? ['Numbers only move forward. Numbers skipped here are treated as used in your earlier records and are never given out.'] : [],
    totals: {},
    write: async (_batchId, saveBatch) => {
      await saveBatch();
      for (const s of sets) await raiseFloor(sql, actor, s.doc, s.year, s.next - 1);
      return { set: sets.map((s) => formatNumber(s.doc, s.year, s.next)) };
    },
  };
}

// ------------------------------------------------------- preview, confirm

const PLANNERS: Record<ImportKind, (sql: Sql, deps: Deps, actor: Actor, table: CsvTable, body: ImportBody) => Promise<Plan>> = {
  clients: planClients,
  invoices: planInvoices,
  opening_balances: planOpening,
  numbering: planNumbering,
};

async function plan(sql: Sql, deps: Deps, actor: Actor, kind: ImportKind, body: ImportBody) {
  if (!body || typeof body !== 'object') throw badRequest('CSV_REQUIRED', 'Choose a CSV file, or paste its contents.');
  const text = assertCsvSize(body.csv);
  const fileHash = createHash('sha256').update(text, 'utf8').digest('hex');
  const table = parseCsv(text);
  checkColumns(table.header, IMPORT_COLUMNS[kind]);
  const p = await PLANNERS[kind](sql, deps, actor, table, body);
  const counts = { add: 0, skip: 0, error: 0 };
  for (const r of p.rows) counts[r.status] += 1;
  const preview: ImportPreview = {
    kind, fileHash, rows: p.rows, counts, problems: p.problems, notes: p.notes, totals: p.totals,
    canConfirm: counts.error === 0 && p.problems.length === 0 && counts.add > 0,
  };
  return { preview, write: p.write, rowCount: table.records.length };
}

/** Check a file: every row and what would happen to it. Nothing is written. */
export async function previewImport(sql: Sql, deps: Deps, actor: Actor, kind: ImportKind, body: ImportBody): Promise<ImportPreview> {
  assertCanImport(actor, kind);
  return (await plan(sql, deps, actor, kind, body)).preview;
}

/**
 * Bring the file in. It is checked again here, under the posting lock, and must match what the
 * preview showed (same file, same number of rows to add and already there). Everything is written
 * in this one transaction: any failure leaves nothing behind.
 */
export async function confirmImport(sql: Sql, deps: Deps, actor: Actor, kind: ImportKind, body: ImportBody) {
  assertCanImport(actor, kind);
  await lockCompany(sql, actor.companyId);
  const { preview, write, rowCount } = await plan(sql, deps, actor, kind, body);
  if (typeof body.fileHash !== 'string' || body.fileHash !== preview.fileHash) {
    throw badRequest('FILE_CHANGED', 'This is not the file that was checked. Check it again before bringing it in.');
  }
  if (preview.counts.error > 0 || preview.problems.length > 0) {
    throw new ApiError(422, 'IMPORT_HAS_PROBLEMS', 'The file has problems to fix first. Nothing was brought in.', { preview });
  }
  if (preview.counts.add === 0) throw conflict('NOTHING_TO_ADD', 'Everything in this file is already in Axyon. Nothing was added.');
  if (body.expected?.add !== preview.counts.add || body.expected?.skip !== preview.counts.skip) {
    throw new ApiError(409, 'PREVIEW_CHANGED', 'Something changed since this file was checked. Check it again.', { preview });
  }

  const batchId = deps.newId();
  const saveBatch = async (extra: BatchExtra = {}) => {
    await sql.query(
      `insert into import_batches (id, company_id, kind, file_sha256, row_count, added, skipped, summary, opening_date, journal_entry_id, created_by)
       values ($1::uuid, $2::uuid, $3, decode($4, 'hex'), $5::int, $6::int, $7::int, $8::jsonb, $9::date, $10::uuid, $11::uuid)`,
      [batchId, actor.companyId, kind, preview.fileHash, rowCount, preview.counts.add, preview.counts.skip, JSON.stringify(preview.totals),
        extra.openingDate ?? null, extra.journalEntryId ?? null, actor.userId],
    );
  };
  let summary: Record<string, unknown>;
  try {
    summary = await write(batchId, saveBatch);
  } catch (err) {
    // Two people bringing in the same rows at once: the posting lock makes this rare; the database's
    // own unique checks make it safe. The transaction rolls back, so nothing is half done.
    if (pgCode(err) === '23505') throw conflict('ALREADY_THERE', 'Some of these rows were added by someone else just now. Check the file again.');
    throw err;
  }
  // The audit log records what was done, never the file: counts, totals and the file's fingerprint.
  await audit(sql, actor, `import.${kind}`, 'import_batch', batchId, {
    rows: rowCount, added: preview.counts.add, skipped: preview.counts.skip, fileSha256: preview.fileHash, ...summary,
  });
  return { batchId, kind, added: preview.counts.add, skipped: preview.counts.skip, ...summary };
}

/** Undo the opening balances with a reversing journal on the same date, so a corrected set can come in. */
export async function reverseOpeningBalances(sql: Sql, deps: Deps, actor: Actor, input: { reason?: unknown }) {
  assertCanImport(actor, 'opening_balances');
  const reason = optionalText(input?.reason, 300, 'Reason');
  if (!reason || reason.length < 3) throw badRequest('REASON_REQUIRED', 'Say why the opening balances are being reversed.');
  await lockCompany(sql, actor.companyId);
  const opening = await activeOpening(sql);
  if (!opening) throw conflict('NO_OPENING_BALANCES', 'There are no opening balances to reverse.');
  const lock = await lockedThrough(sql);
  if (lock && opening.opening_date <= lock) {
    throw unprocessable('PERIOD_LOCKED', `The books are locked through ${lock}, so the opening balances on ${opening.opening_date} can't be reversed. The owner can reopen the books first.`);
  }
  const { rows: lines } = await sql.query<{ account_code: string; debit_minor: string; credit_minor: string; client: string | null; division: string | null }>(
    `select account_code, debit_minor::text as debit_minor, credit_minor::text as credit_minor, client, division from journal_lines where entry_id = $1::uuid order by line_no`,
    [opening.journal_entry_id],
  );
  const ledger = await ledgerFor(sql, actor.companyId);
  const entryId = await postEntry(sql, deps, ledger, actor, {
    date: opening.opening_date,
    memo: `Reversal of opening balances as at ${opening.opening_date}: ${reason}`,
    lines: lines.map((l) => ({
      account: l.account_code,
      ...(Number(l.debit_minor) > 0 ? { credit: Number(l.debit_minor) } : { debit: Number(l.credit_minor) }),
      dimensions: { ...(l.client ? { client: l.client } : {}), ...(l.division ? { division: l.division } : {}) },
    })),
    source: { type: 'reversal', id: deps.newId(), documentId: opening.id },
    preparedBy: actor.userId,
  }, { reversalOf: opening.journal_entry_id });
  await sql.query(
    `update import_batches set reversed_at = now(), reversed_by = $2::uuid, reversal_entry_id = $3::uuid, reversal_reason = $4 where id = $1::uuid`,
    [opening.id, actor.userId, entryId, reason],
  );
  await audit(sql, actor, 'import.opening_balances_reversed', 'import_batch', opening.id, { openingDate: opening.opening_date, reason, reversalEntryId: entryId });
  return { reversed: opening.id, openingDate: opening.opening_date, reversalEntryId: entryId };
}

/** Where things stand: what has been brought in, the opening balances, and the next numbers. */
export async function importStatus(sql: Sql, deps: Deps, actor: Actor) {
  assertCanImport(actor);
  const year = Number(kenyaDate(deps.now()).slice(0, 4));
  const { rows: batches } = await sql.query<{ id: string; kind: ImportKind; at: string; by: string; row_count: number; added: number; skipped: number; opening_date: string | null; reversed_at: string | null }>(
    `select b.id, b.kind, b.created_at::text as at, u.display_name as by, b.row_count, b.added, b.skipped, b.opening_date::text as opening_date, b.reversed_at::text as reversed_at
       from import_batches b join users u on u.id = b.created_by order by b.created_at desc limit 50`,
  );
  const opening = await activeOpening(sql);
  const numbers = [];
  for (const doc of Object.keys(NUMBERING) as NumberedDoc[]) {
    const { used, floor } = await lastUsedNumber(sql, doc, year);
    numbers.push({ document: doc, year, next: formatNumber(doc, year, Math.max(used, floor) + 1) });
  }
  const { rows: inv } = await sql.query<{ n: number; total: string }>(`select count(*)::int as n, coalesce(sum(gross_minor), 0)::text as total from invoices where import_batch_id is not null`);
  return {
    batches: batches.map((b) => ({ id: b.id, kind: b.kind, at: b.at, by: b.by, rows: b.row_count, added: b.added, skipped: b.skipped, openingDate: b.opening_date, reversedAt: b.reversed_at })),
    opening: opening ? { batchId: opening.id, openingDate: opening.opening_date, at: opening.created_at, by: opening.by } : null,
    importedInvoices: { count: inv[0]!.n, total: Number(inv[0]!.total) },
    numbers,
    lockedThrough: await lockedThrough(sql),
    can: Object.fromEntries(IMPORT_KINDS.map((k) => [k, actor.can(...NEEDS[k]) && (k !== 'opening_balances' || actor.isOwner)])) as Record<ImportKind, boolean>,
  };
}

// --------------------------------------------------------------- templates

const TEMPLATE_ROWS: Record<ImportKind, string[][]> = {
  clients: [
    ['cl_number', 'joined_year', 'legal_name', 'country', 'kra_pin', 'tax_number', 'contact_name', 'email', 'phone', 'address'],
    ['CL-17-0001', '2017', 'Example Client Ltd', 'KE', 'P051234567A', '', 'Jane Example', 'accounts@example.co.ke', '+254 700 000 000', 'Upper Hill, Nairobi'],
  ],
  invoices: [
    ['client_cl_number', 'invoice_number', 'issue_date', 'due_date', 'amount_owed', 'vat', 'currency', 'notes'],
    ['CL-17-0001', 'INV-2026-0040', '2026-11-15', '2026-12-15', '116000.00', '16000.00', 'KES', 'Support retainer, November'],
  ],
  opening_balances: [
    ['account_code', 'account_name', 'debit', 'credit'],
    ['1010', 'Bank, KES current', '250000.00', ''],
  ],
  numbering: [
    ['next_number'],
    ['INV-2026-0042'],
  ],
};

const csvValue = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** A template: the columns and one example row, with a byte-order mark so spreadsheets read it as UTF-8. */
export function importTemplate(kind: ImportKind): { filename: string; body: string } {
  const body = TEMPLATE_ROWS[kind].map((r) => r.map(csvValue).join(',')).join('\r\n');
  return { filename: `axyon-${kind.replace('_', '-')}-template.csv`, body: `﻿${body}\r\n` };
}

export const kindFromPath = (path: string): ImportKind | null => {
  const k = path.replace(/-/g, '_');
  return (IMPORT_KINDS as readonly string[]).includes(k) ? (k as ImportKind) : null;
};
