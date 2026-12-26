import { fxBeyond, impliedRate, LedgerError, rateMillionths, toKes, type LineInput } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, lockCompany } from './books.js';
import type { Actor } from './permissions.js';
import { assertDate, isUuid, kenyaDate, optionalText } from './validate.js';

// Currencies (part FX-1; migration 0059): switching USD on, the day's rates, and what a foreign
// account holds. The books stay in KES. A rate is typed by a person, never fetched and never guessed,
// and a row never changes: a correction is a new version. The database holds every rule here on its
// own; this file answers first, in words.

export const CURRENCY = 'USD';
const NEAR = 5;
const FAR = 20;
const PAGE = 100;
const RATE_TEXT = /^\d{1,3}(\.\d{1,6})?$/;
const HIDDEN = /[\u00ad\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

export interface Rate { id: string; date: string; version: number; rate: string }
interface CurrencyRow { payment_instructions: string | null; account: string | null; enabled_at: string; disabled_at: string | null }

/** A currency Axyon knows: anything else is not found, whoever asks. */
function known(code: string): void {
  if (code !== CURRENCY) throw notFound('That currency');
}

/** Whoever sees invoices, money in, the bank or journals may see the rates. */
function assertSees(actor: Actor): void {
  if (!(['invoices', 'payments', 'banking', 'journals'] as const).some((m) => actor.can(m, 'view'))) {
    throw forbidden('Your role does not allow you to see currencies. Ask your company admin.');
  }
}

function assertOwner(actor: Actor): void {
  if (!actor.isOwner) throw forbidden('Only the company owner changes its currencies.');
}

const mayType = (actor: Actor) => actor.can('invoices', 'create') || actor.can('payments', 'create');

/** Who may correct a rate is decided in one place, the database (fx_may_correct_rate). */
const mayCorrect = async (sql: Sql) => (await sql.query<{ ok: boolean }>(`select fx_may_correct_rate() as ok`)).rows[0]!.ok;

const row = async (sql: Sql): Promise<CurrencyRow | undefined> =>
  (await sql.query<CurrencyRow>(
    `select payment_instructions, default_money_account_id as account, to_json(enabled_at)#>>'{}' as enabled_at, to_json(disabled_at)#>>'{}' as disabled_at
       from company_currencies where currency = $1`, [CURRENCY])).rows[0];

/** Is the currency on, for this company? */
export async function currencyOn(sql: Sql): Promise<boolean> {
  const r = await row(sql);
  return !!r && r.disabled_at === null;
}

/** The rate in force on a day: that day's, or the last one from up to five days before. Null when there is none: never guessed. */
export async function rateFor(sql: Sql, date: string): Promise<Rate | null> {
  const { rows } = await sql.query<Rate>(`select id, rate_date::text as date, version, rate::text as rate from fx_rate_for($1, $2::date)`, [CURRENCY, date]);
  return rows[0] ?? null;
}

// ------------------------------------------------------------ what is on

export async function listCurrencies(sql: Sql, deps: Deps, actor: Actor) {
  assertSees(actor);
  const r = await row(sql);
  const on = !!r && r.disabled_at === null;
  const typing = on && mayType(actor);
  const seesPay = actor.can('invoices', 'view') || actor.isOwner;
  return {
    items: [{
      currency: CURRENCY,
      on,
      /** Was on before: what was recorded can still be read. */
      used: !!r,
      since: r?.enabled_at ?? null,
      offSince: r?.disabled_at ?? null,
      ...(seesPay ? { paymentInstructions: r?.payment_instructions ?? null } : {}),
      defaultAccountId: actor.isOwner ? r?.account ?? null : null,
      rate: r ? await rateFor(sql, kenyaDate(deps.now())) : null,
      can: { change: actor.isOwner, type: typing, correct: typing && (await mayCorrect(sql)), far: actor.isOwner, balances: actor.can('banking', 'view') || actor.can('reports', 'view') },
    }],
  };
}

function howToPay(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw badRequest('INVALID_FIELD', 'How to pay is text.');
  const s = value.replace(/\r\n?/g, '\n').trim();
  if (!s) return null;
  if (s.length > 500) throw badRequest('TOO_LONG', 'How to pay is up to 500 characters.');
  // Shown to clients beside an account number: nothing in it may hide or turn text round.
  if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(s) || HIDDEN.test(s)) throw badRequest('INVALID_FIELD', 'How to pay has a hidden character in it. Type it again, instead of pasting it.');
  return s;
}

/** Switch the currency on (`on: true`), or change its "How to pay" text or the account that receives it. */
export async function setCurrency(sql: Sql, deps: Deps, actor: Actor, code: string, input: Record<string, unknown>) {
  assertOwner(actor);
  known(code);
  if (input.on !== undefined && input.on !== true) throw badRequest('INVALID_FIELD', 'on can only be true here. Switching off has its own step.');
  const text = input.paymentInstructions === undefined ? undefined : howToPay(input.paymentInstructions);
  const account = input.defaultAccountId;
  if (account !== undefined && account !== null && !isUuid(account)) throw badRequest('INVALID_MONEY_ACCOUNT', 'That is not one of your money accounts.');
  await lockCompany(sql, actor.companyId);
  const cur = await row(sql);
  const on = !!cur && cur.disabled_at === null;
  if (!on && input.on !== true) throw conflict('CURRENCY_OFF', 'US dollars are off. Switch them on first. Nothing was changed.');
  if (typeof account === 'string') {
    const { rows } = await sql.query<{ name: string; currency: string; archived: boolean }>(`select name, currency, archived_at is not null as archived from money_accounts where id = $1::uuid`, [account]);
    if (!rows[0]) throw badRequest('INVALID_MONEY_ACCOUNT', 'That is not one of your money accounts.');
    if (rows[0].currency !== CURRENCY) throw conflict('NOT_USD', `${rows[0].name} holds shillings. Choose a US dollar account. Nothing was changed.`);
    if (rows[0].archived) throw conflict('ACCOUNT_ARCHIVED', `${rows[0].name} is archived. Choose another account. Nothing was changed.`);
  }
  const next = { text: text === undefined ? cur?.payment_instructions ?? null : text, account: account === undefined ? cur?.account ?? null : (account as string | null) };
  if (!cur) {
    await sql.query(`insert into company_currencies (company_id, currency, payment_instructions, default_money_account_id) values ($1::uuid, $2, $3, $4::uuid)`, [actor.companyId, CURRENCY, next.text, next.account]);
  } else {
    await sql.query(`update company_currencies set payment_instructions = $2, default_money_account_id = $3::uuid, disabled_at = null where currency = $1`, [CURRENCY, next.text, next.account]);
  }
  // The text tells clients where to send money, so the log keeps it whole, before and after.
  const detail = { currency: CURRENCY, before: cur ? { paymentInstructions: cur.payment_instructions, defaultAccountId: cur.account } : null, after: { paymentInstructions: next.text, defaultAccountId: next.account } };
  if (!on) await audit(sql, actor, 'currency.enabled', 'currency', CURRENCY, detail);
  else if (next.text !== cur.payment_instructions || next.account !== cur.account) await audit(sql, actor, 'currency.changed', 'currency', CURRENCY, detail);
  return listCurrencies(sql, deps, actor);
}

/** Switch it off: no new rate, account or journal. What is recorded stays, can be read, and can be reversed. */
export async function switchOff(sql: Sql, deps: Deps, actor: Actor, code: string) {
  assertOwner(actor);
  known(code);
  await lockCompany(sql, actor.companyId);
  const cur = await row(sql);
  if (!cur || cur.disabled_at !== null) throw conflict('CURRENCY_OFF', 'US dollars are off already.');
  await sql.query(`update company_currencies set disabled_at = now() where currency = $1`, [CURRENCY]);
  await audit(sql, actor, 'currency.disabled', 'currency', CURRENCY, { currency: CURRENCY });
  return listCurrencies(sql, deps, actor);
}

// ------------------------------------------------------------- the rates

export async function listRates(sql: Sql, actor: Actor, code: string, page: unknown) {
  assertSees(actor);
  known(code);
  const n = page === undefined ? 1 : Number(page);
  if (typeof page === 'object' || !Number.isInteger(n) || n < 1 || n > 10_000) throw badRequest('INVALID_PAGE', 'page is a whole number from 1');
  const { rows } = await sql.query<{ id: string; date: string; version: number; rate: string; source: 'cbk' | 'entered'; note: string | null; by: string; at: string; current: boolean }>(
    `select r.id, r.rate_date::text as date, r.version, r.rate::text as rate, r.source, r.note, coalesce(u.display_name, 'Someone who has left') as by, to_json(r.entered_at)#>>'{}' as at,
            not exists (select 1 from fx_rates x where x.company_id = r.company_id and x.currency = r.currency and x.rate_date = r.rate_date and x.version > r.version) as current
       from fx_rates r left join users u on u.id = r.entered_by where r.currency = $1
      order by r.rate_date desc, r.version desc limit $2 offset $3`,
    [CURRENCY, PAGE + 1, (n - 1) * PAGE],
  );
  return { items: rows.slice(0, PAGE), page: n, more: rows.length > PAGE };
}

const shown = (rate: string) => rate.replace(/(\.\d{2}\d*?)0+$/, '$1');
const dayWords = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/**
 * Enter a day's rate, or correct it. Today's first rate needs a right to issue invoices or record
 * payments. A correction, and a first rate for a past day (it moves the days after it), needs the owner
 * or someone who may approve journals, and a note. It is compared with the day's own
 * first and current rate and with the days around it (fx_rate_compared says which): over 5% it is typed
 * twice, over 20% the owner enters it. The first rate ever is the owner's.
 */
export async function enterRate(sql: Sql, deps: Deps, actor: Actor, code: string, input: Record<string, unknown>) {
  if (!mayType(actor)) throw forbidden('Your role does not allow you to enter exchange rates. Ask your company admin.');
  known(code);
  const text = (v: unknown, code2: string) => {
    if (typeof v !== 'string' || !RATE_TEXT.test(v.trim())) throw badRequest(code2, 'Type the rate as shillings for one dollar, like 129.4500: digits and a point, with up to six decimals.');
    return v.trim();
  };
  const rate = text(input.rate, 'INVALID_RATE');
  const value = millionths(rate);
  const again = input.rateAgain === undefined || input.rateAgain === null || input.rateAgain === '' ? null : text(input.rateAgain, 'INVALID_RATE');
  const today = kenyaDate(deps.now());
  const date = assertDate(input.date, 'The date');
  if (date > today) throw badRequest('INVALID_DATE', 'A rate can’t be for a day to come.');
  if (date < '2000-01-01') throw badRequest('INVALID_DATE', 'Choose a date from 2000 on.');
  const source = input.source;
  if (source !== 'cbk' && source !== 'entered') throw badRequest('INVALID_SOURCE', 'Say where the rate comes from: the Central Bank, or somewhere else.');
  const note = optionalText(input.note, 100, 'The note');
  if (note !== null && (note.length < 3 || /[\u0000-\u001f\u007f-\u009f]/.test(note) || HIDDEN.test(note))) throw badRequest('INVALID_NOTE', 'The note is 3 to 100 plain characters.');
  if (source === 'entered' && note === null) throw badRequest('NOTE_REQUIRED', 'Say where the rate comes from, for example “Equity Bank, selling”.');
  if (source === 'cbk' && [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())) {
    throw badRequest('NO_CBK_RATE', 'The Central Bank publishes no rate on a Saturday or a Sunday. Axyon uses Friday’s by itself, so there is nothing to enter.');
  }
  const seen = input.seenVersion === undefined || input.seenVersion === null ? 0 : input.seenVersion;
  if (typeof seen !== 'number' || !Number.isInteger(seen) || seen < 0) throw badRequest('INVALID_FIELD', 'seenVersion is the version you were shown');
  if (value < millionths('20') || value > millionths('1000')) throw unprocessable('RATE_OUT_OF_RANGE', `${rate} shillings to the dollar can’t be right. Check it isn’t missing a digit or typed the other way round.`);

  await lockCompany(sql, actor.companyId);
  if (!(await currencyOn(sql))) throw conflict('CURRENCY_OFF', 'US dollars are off. Nothing was recorded.');
  const { rows: lock } = await sql.query<{ through: string }>(`select locked_through::text as through from period_locks`);
  if (lock[0] && date <= lock[0].through) throw unprocessable('PERIOD_LOCKED', `The books are locked through ${lock[0].through}, so that day’s rate stays as it is.`);
  const { rows: held } = await sql.query<Rate>(`select id, rate_date::text as date, version, rate::text as rate from fx_rates where currency = $1 and rate_date = $2::date order by version desc limit 1`, [CURRENCY, date]);
  const cur = held[0];
  // A double click, or two people typing the same figure: it is the day's rate already.
  if (cur && millionths(cur.rate) === value) return { rate: cur, entered: false };
  if ((cur?.version ?? 0) !== seen) {
    throw new ApiError(409, 'RATE_CHANGED', cur ? `Someone has entered ${shown(cur.rate)} for ${dayWords(date)} since you opened this. Nothing was recorded.` : 'That day has no rate now. Open the page again. Nothing was recorded.', { current: cur ?? null });
  }
  const correction = !!cur || date < today;
  if (correction) {
    if (!(await mayCorrect(sql))) {
      throw forbidden(cur
        ? `${dayWords(date)} already has a rate, ${shown(cur.rate)}. Only the company’s owner, or someone who may approve journals, corrects it.`
        : 'You can enter today’s rate. One for an earlier day changes the days after it, so the company’s owner, or someone who may approve journals, enters it.');
    }
    if (note === null) throw badRequest('NOTE_REQUIRED', cur ? 'Say why the rate is being corrected.' : 'Say why an earlier day’s rate is being entered now.');
  }
  const { rows: compared } = await sql.query<{ date: string; rate: string; near: boolean; own: boolean; firm: boolean }>(
    `select rate_date::text as date, rate::text as rate, near, own, firm from fx_rate_compared($1, $2::date)`, [CURRENCY, date]);
  const over = (percent: number, only: (n: { near: boolean }) => boolean) => compared.find((n) => only(n) && fxBeyond(value, millionths(n.rate), percent));
  const far = over(FAR, () => true);
  if (!actor.isOwner) {
    if (!compared.some((n) => !n.own)) throw forbidden('The company’s owner enters this one: there is no other day’s rate to compare it with yet.');
    if (!cur && date < today && !compared.some((n) => n.firm && n.date < date)) throw forbidden('The company’s owner enters this one: there is no earlier day’s rate to compare it with.');
    if (far) throw forbidden(`${rate} is more than ${FAR}% away from ${shown(far.rate)}, entered for ${dayWords(far.date)}. Only the company’s owner can enter it.`);
  }
  const off = far ?? over(NEAR, (n) => n.near);
  if (off && again === null) {
    throw new ApiError(422, 'TYPE_IT_AGAIN', `${rate} is more than ${far ? FAR : NEAR}% away from ${shown(off.rate)}, entered for ${dayWords(off.date)}. If it is right, type it a second time.`, { compared: { date: off.date, rate: off.rate } });
  }
  if (again !== null && millionths(again) !== value) throw unprocessable('RATES_DIFFER', 'The two rates you typed are not the same. Nothing was recorded.');

  await sql.query(
    `insert into fx_rates (company_id, currency, rate_date, rate, source, note, typed_twice) values ($1::uuid, $2, $3::date, $4::numeric, $5, $6, $7)`,
    [actor.companyId, CURRENCY, date, rate, source, note, again !== null],
  );
  const { rows } = await sql.query<Rate>(`select id, rate_date::text as date, version, rate::text as rate from fx_rates where currency = $1 and rate_date = $2::date order by version desc limit 1`, [CURRENCY, date]);
  const now = rows[0]!;
  await audit(sql, actor, correction ? 'fx_rate.corrected' : 'fx_rate.entered', 'fx_rate', now.id,
    { currency: CURRENCY, date, rate: now.rate, before: cur?.rate ?? null, version: now.version, source, note, typedTwice: again !== null });
  return { rate: now, entered: true };
}

function millionths(rate: string): bigint {
  try {
    return rateMillionths(rate);
  } catch (err) {
    if (err instanceof LedgerError) throw badRequest('INVALID_RATE', 'That is not a rate.');
    throw err;
  }
}

// ------------------------------------------------- what foreign accounts hold

/** Foreign cents held by each foreign ledger account up to a day. Empty for a company with none, so its reports are as they were. */
export async function foreignHeld(sql: Sql, to: string): Promise<Map<string, { currency: string; amount: number }>> {
  const { rows } = await sql.query<{ code: string; currency: string; amount: string }>(
    `select m.ledger_account as code, m.currency,
            coalesce((select sum(case when l.debit_minor > 0 then l.fx_amount_minor else -l.fx_amount_minor end)
                        from journal_lines l join journal_entries e on e.id = l.entry_id
                       where l.company_id = m.company_id and l.account_code = m.ledger_account and e.entry_date <= $1::date), 0)::text as amount
       from money_accounts m where m.currency <> 'KES'`,
    [to],
  );
  return new Map(rows.map((r) => [r.code, { currency: r.currency, amount: Number(r.amount) }]));
}

/** Each foreign account: its dollars, and the KES they are carried at, both worked out from the journal lines. */
export async function foreignBalances(sql: Sql, actor: Actor, code: string) {
  if (!actor.can('banking', 'view') && !actor.can('reports', 'view')) throw forbidden('Your role does not allow you to see balances. Ask your company admin.');
  known(code);
  const { rows } = await sql.query<{ id: string; kind: string; name: string; code: string; last_four: string | null; archived: boolean; foreign: string; kes: string }>(
    `select m.id, m.kind, m.name, m.ledger_account as code, m.last_four, m.archived_at is not null as archived,
            coalesce(sum(case when l.debit_minor > 0 then l.fx_amount_minor else -l.fx_amount_minor end), 0)::text as "foreign",
            coalesce(sum(l.debit_minor - l.credit_minor), 0)::text as kes
       from money_accounts m left join journal_lines l on l.company_id = m.company_id and l.account_code = m.ledger_account
      where m.currency = $1 group by m.id, m.company_id order by m.archived_at is not null, m.ledger_account`,
    [CURRENCY],
  );
  return {
    items: rows.map((r) => {
      const [foreign, kes] = [Number(r.foreign), Number(r.kes)];
      return {
        id: r.id, kind: r.kind, name: r.name, code: r.code, lastFour: r.last_four, archived: r.archived, foreign, kes,
        // One is nil and the other isn't, or they point opposite ways: no carrying rate can be worked out from it.
        uneven: Math.sign(foreign) !== Math.sign(kes),
      };
    }),
  };
}

// ------------------------------------------------------- journals in dollars

/** A foreign account named where only shillings can go: said in words, before anything is written. */
export const accountIsUsd = (name: string) =>
  conflict('ACCOUNT_IS_USD', `${name} holds US dollars. Recording dollars here comes in a later step. Nothing was recorded.`);

/** Dollars a journal posts at a value of their own: why, and the rate its lines imply beside the day's. Kept in the audit log. */
export interface OwnValue { reason: string; dayRate: { date: string; rate: string } | null; lines: { account: string; dollars: number; kes: number; rate: string }[] }

/**
 * What a manual journal must keep about foreign amounts, in words: the database holds the same rules
 * (journal_fx_rule_journal). `straight`: the owner posts it at once. Only then may dollars the company
 * already held go in at another value than the day's, against opening balance equity or its own KES money
 * accounts, with a reason. Answers that reason when it is needed, and null when the day's rate is kept.
 */
export async function assertJournalForeign(sql: Sql, date: string, lines: LineInput[], straight: boolean, why?: unknown): Promise<OwnValue | null> {
  const { rows } = await sql.query<{ code: string; name: string; archived: boolean }>(
    `select ledger_account as code, name, archived_at is not null as archived from money_accounts where currency <> 'KES' and ledger_account = any($1::text[])`, [lines.map((l) => l.account)]);
  const foreign = new Map(rows.map((r) => [r.code, r]));
  for (const [i, l] of lines.entries()) {
    const a = foreign.get(l.account);
    if (!a && l.fx) throw unprocessable('SHILLINGS_ONLY', `Line ${i + 1}: account ${l.account} holds shillings only, so it takes no dollar amount.`);
    if (a && !l.fx) throw conflict('FOREIGN_AMOUNT', `${a.name} (${a.code}) holds US dollars, and line ${i + 1} doesn’t say how many. Nothing was recorded. If this journal was asked for before the account held dollars, turn it down and ask again.`);
    if (a?.archived) throw conflict('ACCOUNT_ARCHIVED', `${a.name} is archived, so nothing can go through it. Nothing was recorded.`);
  }
  const used = lines.filter((l) => l.fx);
  if (used.length === 0) return null;
  if (!(await currencyOn(sql))) throw conflict('CURRENCY_OFF', 'US dollars are off. The company’s owner switches them on in Settings › Currencies. Nothing was recorded.');
  for (const code of new Set(used.map((l) => l.account))) {
    const mine = used.filter((l) => l.account === code);
    if (mine.some((l) => l.debit) && mine.some((l) => l.credit)) throw unprocessable('ONE_WAY', `This journal puts dollars into ${foreign.get(code)!.name} and takes them out again. Use one line for the difference.`);
  }
  if (used.some((l) => l.debit) && used.some((l) => l.credit) && used.reduce((t, l) => t + (l.debit ? 1 : -1) * l.fx!.amount, 0) !== 0) {
    throw unprocessable('DOLLARS_DIFFER', 'The dollars that leave one account must be the dollars that reach the other.');
  }
  const rate = await rateFor(sql, date);
  const off = used.find((l) => !rate || Math.abs((l.debit || l.credit)! - toKes(l.fx!.amount, rate.rate)) > 1);
  if (!off) return null;
  if (!straight) {
    if (!rate) throw unprocessable('RATE_NEEDED', `There is no rate for ${dayWords(date)}, or the five days before it. Enter the day’s rate first, in Settings › Currencies.`);
    const kes = (toKes(off.fx!.amount, rate.rate) / 100).toLocaleString('en-KE', { minimumFractionDigits: 2 });
    throw unprocessable('NOT_AT_RATE', `The shillings on account ${off.account} are not its dollars at ${shown(rate.rate)}, the rate on ${dayWords(rate.date)}: they would be KES ${kes}. Only the company’s owner posts dollars at another value.`);
  }
  const { rows: kesAccounts } = await sql.query<{ code: string }>(`select ledger_account as code from money_accounts where currency = 'KES'`);
  const allowed = new Set(['3400', ...kesAccounts.map((k) => k.code)]);
  const others = lines.filter((l) => !l.fx);
  const stray = others.find((l) => !allowed.has(l.account));
  if (stray || others.length === 0) {
    throw unprocessable('NOT_AT_RATE', `${rate ? `The dollars here are not at ${shown(rate.rate)}, the rate on ${dayWords(rate.date)}` : `There is no rate for ${dayWords(date)}`}. Another value is only for dollars you already held: against opening balance equity (3400) or one of your shilling accounts${stray ? `, not account ${stray.account}` : ''}. Otherwise use the day’s rate.`);
  }
  const reason = optionalText(why, 300, 'The reason');
  if (!reason || reason.length < 10 || /[\u0000-\u001f\u007f-\u009f]/.test(reason) || HIDDEN.test(reason)) {
    throw unprocessable('VALUE_REASON', 'These dollars are not at the day’s rate. Say why, in at least 10 plain characters: it stays with the entry for good.');
  }
  return {
    reason, dayRate: rate ? { date: rate.date, rate: rate.rate } : null,
    lines: used.map((l) => ({ account: l.account, dollars: l.fx!.amount, kes: (l.debit || l.credit)!, rate: impliedRate((l.debit || l.credit)!, l.fx!.amount, 6) })),
  };
}

/** Journals posted with dollars at a value of their own, newest first, with why. For whoever sees journals. */
export async function ownValueJournals(sql: Sql, actor: Actor, code: string) {
  if (!actor.can('journals', 'view')) throw forbidden('Your role does not allow you to view journals. Ask your company admin.');
  known(code);
  const { rows } = await sql.query<{ id: string; date: string; memo: string; reason: string; by: string; lines: { account: string; name: string; dollars: number; kes: number }[] }>(
    `select e.id, e.entry_date::text as date, e.memo, e.fx_value_reason as reason, coalesce(u.display_name, 'Someone who has left') as by,
            (select jsonb_agg(jsonb_build_object('account', l.account_code, 'name', a.name, 'dollars', l.fx_amount_minor, 'kes', l.debit_minor - l.credit_minor) order by l.line_no)
               from journal_lines l join accounts a on a.company_id = l.company_id and a.code = l.account_code where l.entry_id = e.id and l.fx_currency = $1) as lines
       from journal_entries e left join users u on u.id = e.prepared_by where e.fx_value_reason is not null order by e.entry_date desc, e.seq desc limit 100`, [CURRENCY]);
  return { items: rows.map((r) => ({ ...r, lines: r.lines.map((l) => ({ ...l, rate: impliedRate(Math.abs(l.kes), l.dollars) })) })) };
}

/** Who typed a rate that is far from the days around it, when, and the day it is far from. */
export interface RateDoubt { by: string; byId: string; at: string; near: { date: string; rate: string } }

/**
 * For whoever approves a journal in dollars: a rate more than 5% from the nearest day before or after it
 * has the name of the person who typed it, since that may be the one asking (review of pull request 79, N2).
 */
export async function rateDoubt(sql: Sql, rate: Rate | null): Promise<RateDoubt | null> {
  if (!rate) return null;
  const { rows } = await sql.query<{ date: string; rate: string }>(
    `select rate_date::text as date, rate::text as rate from fx_rate_compared($1, $2::date) where near and not own order by rate_date`, [CURRENCY, rate.date]);
  const near = rows.find((n) => fxBeyond(millionths(rate.rate), millionths(n.rate), NEAR));
  if (!near) return null;
  const { rows: typed } = await sql.query<{ by: string; byId: string; at: string }>(
    `select coalesce(u.display_name, 'Someone who has left') as by, r.entered_by as "byId", r.entered_at::text as at from fx_rates r left join users u on u.id = r.entered_by where r.id = $1::uuid`, [rate.id]);
  return typed[0] ? { ...typed[0], near } : null;
}

/**
 * May this person approve a journal in dollars for that day? Not when they entered its rate, whichever
 * version. The owner may only while nobody else could, with a note (guard_journal_request_rate, 0059).
 */
export async function rateApproval(sql: Sql, actor: Actor, date: string, preparedBy: string): Promise<'yes' | 'note' | 'no'> {
  const { rows } = await sql.query<{ mine: boolean; others: number }>(
    `select fx_rate_set_by($1, $2::date, $3::uuid) as mine, fx_other_journal_approvers($1, $2::date, $4::uuid) as others`, [CURRENCY, date, actor.userId, preparedBy]);
  return !rows[0]!.mine ? 'yes' : actor.isOwner && rows[0]!.others === 0 ? 'note' : 'no';
}

