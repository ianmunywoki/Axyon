import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, lockCompany } from './books.js';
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
  /** The one of its kind Axyon posts to unless told otherwise. It stays: see updateMoneyAccount. */
  standard: boolean;
}

interface Row { id: string; kind: MoneyKind; name: string; ledger_account: string; currency: string; last_four: string | null; hint_words: string[]; opening_date: string | null; archived_at: string | null }
const COLUMNS = `id, kind, name, ledger_account, currency, last_four, hint_words, opening_date::text as opening_date, to_json(archived_at)#>>'{}' as archived_at`;
const shape = (r: Row): MoneyAccount => ({
  id: r.id, kind: r.kind, name: r.name, ledgerAccount: r.ledger_account, currency: r.currency, lastFour: r.last_four, hintWords: r.hint_words,
  openingDate: r.opening_date, archived: r.archived_at !== null, standard: r.ledger_account === STANDARD_CODE[r.kind],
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

  await lockCompany(sql, actor.companyId);
  const { rows: taken } = await sql.query<{ code: string; mine: boolean }>(
    `select a.code, exists (select 1 from money_accounts m where m.ledger_account = a.code) as mine from accounts a where a.code = any($1::text[])`,
    [[STANDARD_CODE[kind], ...EXTRA_CODES[kind]]],
  );
  const used = new Set(taken.map((t) => t.code));
  const { rows: sameName } = await sql.query(`select 1 from money_accounts where lower(name) = lower($1) and archived_at is null`, [name]);
  if (sameName[0]) throw conflict('NAME_TAKEN', `There is already an account called ${name}. Nothing was added.`);
  // The standard account first, if this company somehow has none of the kind; then the next free code.
  const standardFree = !taken.find((t) => t.code === STANDARD_CODE[kind])?.mine;
  const code = standardFree ? STANDARD_CODE[kind] : EXTRA_CODES[kind].find((c) => !used.has(c));
  if (!code) {
    throw unprocessable('NO_ROOM', kind === 'paystack' || kind === 'wise'
      ? `A company has one ${kind === 'wise' ? 'Wise' : 'Paystack'} account in Axyon. Nothing was added.`
      : 'There is no room for another account of this kind. Bring back an archived one and rename it. Nothing was added.');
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
  await audit(sql, actor, 'money_account.added', 'money_account', id, { kind, name, ledgerAccount: code, hasLastFour: !!lastFour, hintWords: hints.length, openingDate: opening });
  return shape((await sql.query<Row>(`select ${COLUMNS} from money_accounts where id = $1::uuid`, [id])).rows[0]!);
}

/**
 * Change a money account's name, last four digits, hint words or opening date, archive it, or bring
 * it back. Owner only. Archiving is refused where the books would still post to it: while it holds
 * money, while something waiting would put money through it, and for the standard account of a kind,
 * which bills, salaries, petty cash, asset sales and online payments go through by themselves.
 */
export async function updateMoneyAccount(sql: Sql, actor: Actor, id: string, input: Record<string, unknown>) {
  assertOwner(actor);
  if (!isUuid(id)) throw notFound('Money account');
  if (!input || typeof input !== 'object') throw badRequest('INVALID_ACCOUNT', 'Send the changes as JSON');
  if (input.archived !== undefined && typeof input.archived !== 'boolean') throw badRequest('INVALID_FIELD', 'archived must be true or false');
  await lockCompany(sql, actor.companyId);
  const cur = (await sql.query<Row>(`select ${COLUMNS} from money_accounts where id = $1::uuid for update`, [id])).rows[0];
  if (!cur) throw notFound('Money account');
  const name = input.name === undefined ? cur.name : cleanName(input.name);
  const lastFour = input.lastFour === undefined ? cur.last_four : cleanLastFour(input.lastFour);
  const hints = input.hintWords === undefined ? cur.hint_words : cleanHints(input.hintWords);
  const opening = input.openingDate === undefined ? cur.opening_date : cleanOpening(input.openingDate);
  const archived = input.archived === undefined ? cur.archived_at !== null : input.archived;
  // Also when one comes back: another may have taken its name since.
  if (name.toLowerCase() !== cur.name.toLowerCase() || (cur.archived_at !== null && !archived)) {
    const { rows: sameName } = await sql.query(`select 1 from money_accounts where lower(name) = lower($1) and archived_at is null and id <> $2::uuid`, [name, id]);
    if (sameName[0]) throw conflict('NAME_TAKEN', `There is already an account called ${name}. Nothing was changed.`);
  }
  if (archived && cur.archived_at === null) {
    // Money still in it, or the only account a way of paying has: it stays.
    const { rows: bal } = await sql.query<{ v: string }>(
      `select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where account_code = $1`, [cur.ledger_account]);
    if (Number(bal[0]!.v) !== 0) throw conflict('NOT_EMPTY', `${cur.name} still holds money in the books, so it can’t be archived. Nothing was changed.`);
    const { rows: others } = await sql.query(`select 1 from money_accounts where kind = $1 and archived_at is null and id <> $2::uuid`, [cur.kind, id]);
    if (!others[0]) throw conflict('LAST_OF_KIND', `${cur.name} is the only ${cur.kind === 'mpesa' ? 'M-Pesa' : cur.kind} account, so it stays. Nothing was changed.`);
    if (cur.ledger_account === STANDARD_CODE[cur.kind]) {
      throw conflict('STANDARD_ACCOUNT', `Bills, salaries and online payments go through ${cur.name} by themselves, so it stays. You can rename it. Nothing was changed.`);
    }
    const { rows: waiting } = await sql.query<{ journals: boolean; money: boolean }>(
      `select exists (select 1 from journal_requests r where r.status = 'pending'
                         and exists (select 1 from jsonb_array_elements(r.lines) l where l->>'account' = $2)) as journals,
              exists (select 1 from arrivals a where a.money_account_id = $1::uuid and a.state in ('to_confirm', 'awaiting_approval', 'parked')) as money`,
      [id, cur.ledger_account],
    );
    if (waiting[0]!.journals) throw conflict('STILL_IN_USE', `A journal that touches ${cur.name} is waiting for approval. Decide it first. Nothing was changed.`);
    if (waiting[0]!.money) throw conflict('STILL_IN_USE', `Money that came into ${cur.name} is still waiting to be recorded. Deal with it first. Nothing was changed.`);
  }
  await sql.query(
    `update money_accounts set name = $2, last_four = $3, hint_words = $4::text[], opening_date = $5::date,
            archived_at = case when $6::boolean then coalesce(archived_at, now()) else null end, updated_by = $7::uuid, updated_at = now()
      where id = $1::uuid`,
    [id, name, lastFour, hints, opening, archived, actor.userId],
  );
  // An added account's line in the reports carries its name. The standard ones keep the chart's.
  if (name !== cur.name && cur.ledger_account !== STANDARD_CODE[cur.kind]) {
    await sql.query(`update accounts set name = $2 where code = $1`, [cur.ledger_account, name]);
  }
  const after = shape((await sql.query<Row>(`select ${COLUMNS} from money_accounts where id = $1::uuid`, [id])).rows[0]!);
  const before = shape(cur);
  // Before and after, without the digits themselves.
  const view = (a: MoneyAccount) => ({ name: a.name, hasLastFour: !!a.lastFour, hintWords: a.hintWords.length, openingDate: a.openingDate, archived: a.archived });
  await audit(sql, actor, 'money_account.changed', 'money_account', id, { before: view(before), after: view(after), lastFourChanged: before.lastFour !== after.lastFour });
  return after;
}

/**
 * The money account a payment by this way of paying goes to: the one named (it must be live and of
 * that kind), or else the standard one, or the oldest live one of the kind.
 */
export async function moneyAccountFor(sql: Sql, kind: MoneyKind, id?: string | null): Promise<{ id: string; kind: MoneyKind; ledgerAccount: string; name: string; standard: boolean }> {
  if (id !== undefined && id !== null) {
    if (!isUuid(id)) throw badRequest('INVALID_MONEY_ACCOUNT', 'That is not one of your money accounts.');
    const { rows } = await sql.query<Row>(`select ${COLUMNS} from money_accounts where id = $1::uuid`, [id]);
    const r = rows[0];
    if (!r || r.kind !== kind) throw badRequest('INVALID_MONEY_ACCOUNT', 'That is not one of your money accounts for this way of paying.');
    if (r.archived_at !== null) throw conflict('ACCOUNT_ARCHIVED', `${r.name} is archived. Choose another account. Nothing was recorded.`);
    return { id: r.id, kind, ledgerAccount: r.ledger_account, name: r.name, standard: r.ledger_account === STANDARD_CODE[kind] };
  }
  const { rows } = await sql.query<Row>(
    `select ${COLUMNS} from money_accounts where kind = $1 and archived_at is null order by ledger_account = $2 desc, created_at, id limit 1`,
    [kind, STANDARD_CODE[kind]],
  );
  const r = rows[0];
  if (!r) throw conflict('NO_MONEY_ACCOUNT', 'This company has no account for that way of paying. The owner can add one. Nothing was recorded.');
  return { id: r.id, kind, ledgerAccount: r.ledger_account, name: r.name, standard: r.ledger_account === STANDARD_CODE[kind] };
}
