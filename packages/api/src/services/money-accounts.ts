import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { accountIsUsd, currencyOn, foreignHeld } from './fx.js';
import type { Actor } from './permissions.js';
import { assertDate, isUuid } from './validate.js';

// Money accounts (Gate 2 design, section 2 and 11.2 G2-01; migration 0027): the places a company
// holds money. Each is one ledger account. Every company starts with four, on the accounts payments
// have always posted to; the company's owner alone adds or changes one, here and in the database.

export const MONEY_KINDS = ['bank', 'mpesa', 'paystack', 'wise'] as const;
export type MoneyKind = (typeof MONEY_KINDS)[number];

/** The four every company starts with, and the ledger account each way of paying posts to by default. */
export const STANDARD_MONEY_ACCOUNTS: readonly { kind: MoneyKind; name: string; ledgerAccount: string }[] = [
  { kind: 'bank', name: 'Bank', ledgerAccount: '1010' },
  { kind: 'mpesa', name: 'M-Pesa', ledgerAccount: '1020' },
  { kind: 'paystack', name: 'Paystack', ledgerAccount: '1025' },
  { kind: 'wise', name: 'Wise', ledgerAccount: '1035' },
];
const STANDARD_CODE: Record<MoneyKind, string> = { bank: '1010', mpesa: '1020', paystack: '1025', wise: '1035' };
/**
 * Ledger codes a further account of each kind may take, in order. 1015 is the chart's USD bank
 * account and 1030 petty cash, so neither is offered. Paystack and Wise are one account each.
 */
const EXTRA_CODES: Record<MoneyKind, string[]> = {
  bank: ['1011', '1012', '1013', '1014', '1016', '1017', '1018', '1019'],
  mpesa: ['1021', '1022', '1023', '1024'],
  paystack: [],
  wise: [],
};
/**
 * Ledger codes for a US dollar account, in order. Never 1035, which every company has as its KES Wise
 * account: an account keeps one currency for life. Only a code with no entries at all is taken.
 */
const USD_CODES: Partial<Record<MoneyKind, string[]>> = {
  bank: ['1015', '1011', '1012', '1013', '1014', '1016', '1017', '1018', '1019'],
  wise: ['1036', '1037', '1038', '1039'],
};
const HINT = /^[A-Z0-9][A-Z0-9 -]{1,39}$/;

export interface MoneyAccount {
  id: string;
  kind: MoneyKind;
  name: string;
  ledgerAccount: string;
  currency: string;
  lastFour: string | null;
  hintWords: string[];
  openingDate: string | null;
  archived: boolean;
}

interface Row { id: string; kind: MoneyKind; name: string; ledger_account: string; currency: string; last_four: string | null; hint_words: string[]; opening_date: string | null; archived_at: string | null }
const COLUMNS = `id, kind, name, ledger_account, currency, last_four, hint_words, opening_date::text as opening_date, to_json(archived_at)#>>'{}' as archived_at`;
const shape = (r: Row): MoneyAccount => ({
  id: r.id, kind: r.kind, name: r.name, ledgerAccount: r.ledger_account, currency: r.currency, lastFour: r.last_four, hintWords: r.hint_words,
  openingDate: r.opening_date, archived: r.archived_at !== null,
});

/** A new company's four standard money accounts. Called as the company is created (the provisioner), after its chart. */
export async function seedMoneyAccounts(sql: Sql, companyId: string): Promise<void> {
  for (const a of STANDARD_MONEY_ACCOUNTS) {
    await sql.query(
      `insert into money_accounts (company_id, kind, name, ledger_account) values ($1::uuid, $2, $3, $4) on conflict (company_id, ledger_account) do nothing`,
      [companyId, a.kind, a.name, a.ledgerAccount],
    );
  }
}

function assertOwner(actor: Actor) {
  if (!actor.isOwner) throw forbidden('Only the company owner adds or changes money accounts.');
}

/** The company's money accounts. Anyone who sees money in, or the bank, sees where the money is held. */
export async function listMoneyAccounts(sql: Sql, actor: Actor) {
  if (!actor.can('payments', 'view') && !actor.can('banking', 'view')) throw forbidden('Your role does not allow you to see money accounts. Ask your company admin.');
  const { rows } = await sql.query<Row>(`select ${COLUMNS} from money_accounts order by archived_at is not null, ledger_account`);
  return { items: rows.map(shape), canEdit: actor.isOwner };
}

function cleanName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw badRequest('NAME_REQUIRED', 'Give the account a name, like “Equity current”.');
  // No control or direction-changing characters: the name is shown beside money.
  const name = value.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
  if (name.length < 1 || name.length > 80) throw badRequest('INVALID_NAME', 'The name is up to 80 characters.');
  return name;
}

function cleanLastFour(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^[0-9]{4}$/.test(value.trim())) {
    throw badRequest('INVALID_LAST_FOUR', 'Enter only the last four digits of the account number. Axyon never keeps the whole number.');
  }
  return value.trim();
}

function cleanHints(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10) throw badRequest('INVALID_HINTS', 'Up to 10 hint words.');
  const out: string[] = [];
  for (const v of value) {
    const w = typeof v === 'string' ? v.trim().toUpperCase().replace(/\s+/g, ' ') : '';
    if (!HINT.test(w)) throw badRequest('INVALID_HINTS', 'A hint word is 2 to 40 letters, digits, spaces or dashes.');
    if (!out.includes(w)) out.push(w);
  }
  return out;
}

const cleanOpening = (value: unknown): string | null => (value === null || value === undefined || value === '' ? null : assertDate(value, 'Opening date'));

/**
 * Add a money account: a second bank account, or a second M-Pesa till. Axyon gives it its own ledger
 * account, the next free one beside the first (the caller never names an account). Owner only.
 */
export async function createMoneyAccount(sql: Sql, deps: Deps, actor: Actor, input: Record<string, unknown>) {
  assertOwner(actor);
  if (!input || typeof input !== 'object') throw badRequest('INVALID_ACCOUNT', 'Send the account as JSON');
  const kind = input.kind as MoneyKind;
  if (!MONEY_KINDS.includes(kind)) throw badRequest('INVALID_KIND', `Kind must be one of ${MONEY_KINDS.join(', ')}`);
  const name = cleanName(input.name);
  const lastFour = cleanLastFour(input.lastFour);
  const hints = cleanHints(input.hintWords);
  const opening = cleanOpening(input.openingDate);
  const currency = input.currency ?? 'KES';
  if (currency !== 'KES' && currency !== 'USD') throw badRequest('INVALID_CURRENCY', 'An account is in KES or USD.');
  if (currency === 'USD' && !USD_CODES[kind]) throw badRequest('INVALID_CURRENCY', 'Only a bank or a Wise account can hold US dollars.');

  await lockCompany(sql, actor.companyId);
  const { rows: taken } = await sql.query<{ code: string; mine: boolean }>(
    `select a.code, exists (select 1 from money_accounts m where m.ledger_account = a.code) as mine from accounts a where a.code = any($1::text[])`,
    [[STANDARD_CODE[kind], ...EXTRA_CODES[kind]]],
  );
  const used = new Set(taken.map((t) => t.code));
  const { rows: sameName } = await sql.query(`select 1 from money_accounts where lower(name) = lower($1) and archived_at is null`, [name]);
  if (sameName[0]) throw conflict('NAME_TAKEN', `There is already an account called ${name}. Nothing was added.`);
  if (currency === 'USD') return createUsdAccount(sql, deps, actor, { kind, name, lastFour, hints, opening });
  // The standard account first, if this company somehow has none of the kind; then the next free code.
  const standardFree = !taken.find((t) => t.code === STANDARD_CODE[kind])?.mine;
  const code = standardFree ? STANDARD_CODE[kind] : EXTRA_CODES[kind].find((c) => !used.has(c));
  if (!code) {
    throw unprocessable('NO_ROOM', kind === 'paystack' || kind === 'wise'
      ? `A company has one ${kind === 'wise' ? 'Wise' : 'Paystack'} account in Axyon. Nothing was added.`
      : 'There is no room for another account of this kind. Archive one you no longer use, or ask your accountant. Nothing was added.');
  }
  if (!used.has(code)) {
    await sql.query(
      `insert into accounts (company_id, code, name, type, statement_line) values ($1::uuid, $2, $3, 'asset', 'Cash and cash equivalents')`,
      [actor.companyId, code, name],
    );
  }
  const id = deps.newId();
  await sql.query(
    `insert into money_accounts (id, company_id, kind, name, ledger_account, last_four, hint_words, opening_date, created_by, updated_by)
     values ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::text[], $8::date, $9::uuid, $9::uuid)`,
    [id, actor.companyId, kind, name, code, lastFour, hints, opening, actor.userId],
  );
  // Never the account number: only that its last four digits were given.
  await audit(sql, actor, 'money_account.added', 'money_account', id, { kind, name, ledgerAccount: code, currency: 'KES', hasLastFour: !!lastFour, hintWords: hints.length, openingDate: opening });
  return shape((await sql.query<Row>(`select ${COLUMNS} from money_accounts where id = $1::uuid`, [id])).rows[0]!);
}

/** A US dollar bank or Wise account, on a cash account of its own that never had an entry, so its dollars are whole from the first. */
async function createUsdAccount(sql: Sql, deps: Deps, actor: Actor, a: { kind: MoneyKind; name: string; lastFour: string | null; hints: string[]; opening: string | null }) {
  if (!(await currencyOn(sql))) throw conflict('CURRENCY_OFF', 'US dollars are off. Switch them on first, in Settings › Currencies. Nothing was added.');
  const codes = USD_CODES[a.kind]!;
  const { rows: held } = await sql.query<{ code: string; free: boolean }>(
    `select c.code, c.is_active and not c.is_contra and c.type = 'asset' and c.statement_line = 'Cash and cash equivalents'
            and not exists (select 1 from money_accounts m where m.company_id = c.company_id and m.ledger_account = c.code)
            and not exists (select 1 from journal_lines l where l.company_id = c.company_id and l.account_code = c.code) as free
       from accounts c where c.code = any($1::text[])`, [codes]);
  const code = codes.find((c) => held.find((h) => h.code === c)?.free ?? true);
  if (!code) throw unprocessable('NO_ROOM', 'There is no room for another US dollar account of this kind. Nothing was added.');
  if (!held.some((h) => h.code === code)) {
    await sql.query(
      `insert into accounts (company_id, code, name, type, statement_line) values ($1::uuid, $2, $3, 'asset', 'Cash and cash equivalents')`,
      [actor.companyId, code, a.name],
    );
  }
  const id = deps.newId();
  await sql.query(
    `insert into money_accounts (id, company_id, kind, name, ledger_account, currency, last_four, hint_words, opening_date, created_by, updated_by)
     values ($1::uuid, $2::uuid, $3, $4, $5, 'USD', $6, $7::text[], $8::date, $9::uuid, $9::uuid)`,
    [id, actor.companyId, a.kind, a.name, code, a.lastFour, a.hints, a.opening, actor.userId],
  );
  await audit(sql, actor, 'money_account.added', 'money_account', id, { kind: a.kind, name: a.name, ledgerAccount: code, currency: 'USD', hasLastFour: !!a.lastFour, hintWords: a.hints.length, openingDate: a.opening });
  return shape((await sql.query<Row>(`select ${COLUMNS} from money_accounts where id = $1::uuid`, [id])).rows[0]!);
}

/** Change a money account's name, last four digits, hint words or opening date, or archive it. Owner only. */
export async function updateMoneyAccount(sql: Sql, actor: Actor, id: string, input: Record<string, unknown>) {
  assertOwner(actor);
  if (!isUuid(id)) throw notFound('Money account');
  if (!input || typeof input !== 'object') throw badRequest('INVALID_ACCOUNT', 'Send the changes as JSON');
  if (input.archived !== undefined && typeof input.archived !== 'boolean') throw badRequest('INVALID_FIELD', 'archived must be true or false');
  if (input.currency !== undefined) throw badRequest('CURRENCY_FIXED', 'An account keeps its currency for good. Add another account for another currency. Nothing was changed.');
  await lockCompany(sql, actor.companyId);
  const cur = (await sql.query<Row>(`select ${COLUMNS} from money_accounts where id = $1::uuid for update`, [id])).rows[0];
  if (!cur) throw notFound('Money account');
  const name = input.name === undefined ? cur.name : cleanName(input.name);
  const lastFour = input.lastFour === undefined ? cur.last_four : cleanLastFour(input.lastFour);
  const hints = input.hintWords === undefined ? cur.hint_words : cleanHints(input.hintWords);
  const opening = input.openingDate === undefined ? cur.opening_date : cleanOpening(input.openingDate);
  const archived = input.archived === undefined ? cur.archived_at !== null : input.archived;
  if (name.toLowerCase() !== cur.name.toLowerCase()) {
    const { rows: sameName } = await sql.query(`select 1 from money_accounts where lower(name) = lower($1) and archived_at is null and id <> $2::uuid`, [name, id]);
    if (sameName[0]) throw conflict('NAME_TAKEN', `There is already an account called ${name}. Nothing was changed.`);
  }
  if (archived && cur.archived_at === null) {
    // Money still in it, or the only account a way of paying has: it stays.
    const { rows: bal } = await sql.query<{ v: string }>(
      `select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where account_code = $1`, [cur.ledger_account]);
    const dollars = cur.currency === 'KES' ? 0 : (await foreignHeld(sql, '9999-12-31')).get(cur.ledger_account)?.amount ?? 0;
    if (Number(bal[0]!.v) !== 0 || dollars !== 0) throw conflict('NOT_EMPTY', `${cur.name} still holds money in the books, so it can’t be archived. Nothing was changed.`);
    // Payments and bills go through the KES ones by themselves, so each kind keeps one. Nothing needs a dollar account to be there.
    const { rows: others } = await sql.query(`select 1 from money_accounts where kind = $1 and currency = 'KES' and archived_at is null and id <> $2::uuid`, [cur.kind, id]);
    if (cur.currency !== 'KES') {
      const { rows: receives } = await sql.query(`select 1 from company_currencies where default_money_account_id = $1::uuid`, [id]);
      if (receives[0]) throw conflict('STILL_DEFAULT', `${cur.name} is the account that receives US dollars. Choose another in Settings › Currencies first. Nothing was changed.`);
    } else if (!others[0]) throw conflict('LAST_OF_KIND', `${cur.name} is the only ${cur.kind === 'mpesa' ? 'M-Pesa' : cur.kind} account, so it stays. Nothing was changed.`);
  }
  await sql.query(
    `update money_accounts set name = $2, last_four = $3, hint_words = $4::text[], opening_date = $5::date,
            archived_at = case when $6::boolean then coalesce(archived_at, now()) else null end, updated_by = $7::uuid, updated_at = now()
      where id = $1::uuid`,
    [id, name, lastFour, hints, opening, archived, actor.userId],
  );
  const after = shape((await sql.query<Row>(`select ${COLUMNS} from money_accounts where id = $1::uuid`, [id])).rows[0]!);
  const before = shape(cur);
  // Before and after, without the digits themselves.
  const view = (a: MoneyAccount) => ({ name: a.name, hasLastFour: !!a.lastFour, hintWords: a.hintWords.length, openingDate: a.openingDate, archived: a.archived });
  await audit(sql, actor, 'money_account.changed', 'money_account', id, { before: view(before), after: view(after), lastFourChanged: before.lastFour !== after.lastFour });
  return after;
}

/**
 * The KES money account a payment by this way of paying goes to: the one named (it must be live and of
 * that kind; a dollar account is refused until part FX-3), or else the standard one, or the oldest live one of the kind.
 */
export async function moneyAccountFor(sql: Sql, kind: MoneyKind, id?: string | null): Promise<{ id: string; kind: MoneyKind; ledgerAccount: string; name: string; standard: boolean }> {
  if (id !== undefined && id !== null) {
    if (!isUuid(id)) throw badRequest('INVALID_MONEY_ACCOUNT', 'That is not one of your money accounts.');
    const { rows } = await sql.query<Row>(`select ${COLUMNS} from money_accounts where id = $1::uuid`, [id]);
    const r = rows[0];
    if (!r || r.kind !== kind) throw badRequest('INVALID_MONEY_ACCOUNT', 'That is not one of your money accounts for this way of paying.');
    if (r.archived_at !== null) throw conflict('ACCOUNT_ARCHIVED', `${r.name} is archived. Choose another account. Nothing was recorded.`);
    if (r.currency !== 'KES') throw accountIsUsd(r.name);
    return { id: r.id, kind, ledgerAccount: r.ledger_account, name: r.name, standard: r.ledger_account === STANDARD_CODE[kind] };
  }
  const { rows } = await sql.query<Row>(
    `select ${COLUMNS} from money_accounts where kind = $1 and currency = 'KES' and archived_at is null order by ledger_account = $2 desc, created_at, id limit 1`,
    [kind, STANDARD_CODE[kind]],
  );
  const r = rows[0];
  if (!r) throw conflict('NO_MONEY_ACCOUNT', 'This company has no account for that way of paying. The owner can add one. Nothing was recorded.');
  return { id: r.id, kind, ledgerAccount: r.ledger_account, name: r.name, standard: r.ledger_account === STANDARD_CODE[kind] };
}
