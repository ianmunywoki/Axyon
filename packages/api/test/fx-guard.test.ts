import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fxBeyond, rateMillionths, toKes } from '@axyon/ledger';
import { fxCompany, fxKit, kenyaDay, type FxCompany } from './fx-kit.js';
import { member, type Kit } from './gate2-kit.js';

// Part FX-1 in the database (migration 0059): each refusal by direct SQL as the app's own role, past the
// API. The musts of the plan's review are named where they are held.

type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
let kit: Kit;
let co: FxCompany;
let other: FxCompany;
let usd: string;
let usdId: string;
/** May approve journals and never enters a rate. The owner and the partner both do, below. */
let chair: string;
const TODAY = kenyaDay();
const code = async (r: Promise<{ code: string | undefined } | null>) => (await r)?.code ?? null;

beforeAll(async () => {
  kit = await fxKit();
  co = await fxCompany(kit, 'Guard Ltd');
  other = await fxCompany(kit, 'Elsewhere Ltd');
  for (const c of [co, other]) {
    await c.on();
    // An earlier day too: with nothing to compare it with, a rate is the owner's alone.
    await c.rate('129', kenyaDay(-3));
    await c.rate('129');
  }
  chair = (await member(kit, co.companyId, 'chair@guardltd.example', 'Owner')).id;
  const a = await co.account();
  [usd, usdId] = [a.ledgerAccount, a.id];
}, 180_000);
afterAll(async () => {
  await kit?.close();
});

type L = [account: string, debit: number, credit: number, dollars?: number | null, currency?: string | null];
interface Entry { type?: string; date?: string; lines: L[]; approvedBy?: string; preparedBy?: string; reversalOf?: string; why?: string; between?: string; then?: (q: Q, id: string) => Promise<unknown>; more?: L[] }
/** An entry written by SQL as one person. The refusal's code, or null when it committed. */
async function post(who: string | null, e: Entry): Promise<string | null> {
  const id = randomUUID();
  const line = (q: Q, n: number, [account, debit, credit, dollars, currency]: L) =>
    q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, fx_currency, fx_amount_minor) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [co.companyId, id, n, account, debit, credit, currency === undefined ? (dollars === undefined || dollars === null ? null : 'USD') : currency, dollars ?? null]);
  return code(co.sql(who, async (q) => {
    await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by, approved_by, reversal_of, fx_value_reason)
             values ($1, $2, (select coalesce(max(seq), 0) + 1 from journal_entries), $3, 'by hand', $4, $5, $6, $7, $8, $9)`,
      [id, co.companyId, e.date ?? TODAY, e.type ?? 'journal', randomUUID(), e.preparedBy ?? who ?? co.owner.userId, e.approvedBy ?? null, e.reversalOf ?? null, e.why ?? null]);
    let n = 0;
    for (const l of e.lines) await line(q, ++n, l);
    if (e.then) await e.then(q, id);
    if (e.between) await q(e.between);
    // The check has run; now it is put off again and the entry grows.
    if (e.more) await q('set constraints all deferred');
    for (const l of e.more ?? []) await line(q, ++n, l);
  }));
}
const EARLY = ['set constraints all immediate', 'set constraints journal_lines_source_guard_fx immediate'];

describe('company_currencies', () => {
  const add = (who: string | null, company: string, currency = 'USD', account: string | null = null) => code(co.sql(who, (q) =>
    q(`insert into company_currencies (company_id, currency, default_money_account_id) values ($1, $2, $3)`, [company, currency, account])));
  const set = (who: string | null, what: string, params: unknown[] = []) => code(co.sql(who, (q) => q(`update company_currencies set ${what}`, params)));

  it('is written by the registered owner alone, for USD alone, in their own company', async () => {
    for (const who of [co.accountant.id, co.partner.id, co.billing.id, null]) {
      expect(await add(who, co.companyId)).toBe('42501');
      expect(await set(who, `payment_instructions = 'Pay me'`)).toBe('42501');
    }
    for (const c of ['KES', 'EUR']) expect(await add(co.owner.userId, co.companyId, c)).toBe('23514');
    expect(await add(co.owner.userId, other.companyId)).toBe('42501');
    expect(await add(co.owner.userId, co.companyId)).toBe('23505');
    expect(await code(co.sql(co.owner.userId, (q) => q(`insert into company_currencies (company_id, currency) values ($1, 'USD') on conflict (company_id, currency) do update set payment_instructions = 'x'`, [co.companyId])))).toBeNull();
  });

  it('takes a default account of this company, in this currency and in use', async () => {
    const theirs = (await other.account('Their dollars')).id;
    const kes = (await co.one<{ id: string }>(`select id from money_accounts where company_id = $1 and ledger_account = '1010'`, [co.companyId])).id;
    const old = (await co.account('Old Wise', 'wise')).id;
    await co.ok(co.owner.c.put(`${co.base}/money-accounts/${old}`, { archived: true }));
    for (const id of [theirs, old]) expect(await set(co.owner.userId, 'default_money_account_id = $1', [id])).toBe('P0059');
    expect(await set(co.owner.userId, 'default_money_account_id = $1', [kes])).toBe('23503');
    expect(await set(co.owner.userId, 'default_money_account_id = $1', [usdId])).toBeNull();
    expect(await set(co.owner.userId, 'default_money_account_id = null')).toBeNull();
  });

  it('stamps who and when itself; the key and the start never change; nothing is removed', async () => {
    for (const col of [`enabled_by = '${co.billing.id}'`, `enabled_at = now()`, `currency = 'USD'`, `updated_at = '2020-01-01'`, `company_id = '${other.companyId}'`]) expect(await set(co.owner.userId, col)).toBe('42501');
    // Off is now, whatever time was sent; and it can't be moved after.
    expect(await code(other.sql(other.owner.userId, (q) => q(`update company_currencies set disabled_at = '2020-01-01'`)))).toBeNull();
    const at = () => other.one<{ v: string; fresh: boolean }>(`select disabled_at::text as v, disabled_at > now() - interval '1 minute' as fresh from company_currencies where company_id = $1`, [other.companyId]);
    const first = await at();
    expect(first.fresh).toBe(true);
    expect(await code(other.sql(other.owner.userId, (q) => q(`update company_currencies set disabled_at = '2021-01-01'`)))).toBeNull();
    expect((await at()).v).toBe(first.v);
    expect(await code(other.sql(other.owner.userId, (q) => q(`update company_currencies set disabled_at = null`)))).toBeNull();
    expect(await code(co.sql(co.owner.userId, (q) => q(`delete from company_currencies`)))).toBe('42501');
    expect(await code(co.sql(co.owner.userId, (q) => q(`truncate company_currencies cascade`)))).toBe('42501');
    // The schema's owner too.
    await expect(kit.pg.query(`delete from company_currencies where company_id = $1`, [co.companyId])).rejects.toThrow(/not allowed/);
    await expect(kit.pg.exec(`truncate company_currencies cascade`)).rejects.toThrow(/not allowed/);
  });

  it('refuses hidden characters in "How to pay", and line breaks are fine', async () => {
    expect(await set(co.owner.userId, 'payment_instructions = $1', ['a\u202eb'])).toBe('23514');
    expect(await set(co.owner.userId, 'payment_instructions = $1', ['a\tb'])).toBe('23514');
    expect(await set(co.owner.userId, 'payment_instructions = $1', ['x'.repeat(501)])).toBe('23514');
    expect(await set(co.owner.userId, 'payment_instructions = $1', ['Equity\nAccount 01'])).toBeNull();
  });
});

describe('fx_rates', () => {
  const add = (who: string | null, rate: unknown, o: { date?: string; source?: string; note?: string | null; twice?: boolean; company?: string } = {}, c = co) => code(c.sql(who, (q) =>
    q(`insert into fx_rates (company_id, currency, rate_date, rate, source, note, typed_twice) values ($1, 'USD', $2, $3, $4, $5, $6)`,
      [o.company ?? c.companyId, o.date ?? TODAY, rate, o.source ?? 'entered', o.note === undefined ? 'By hand' : o.note, o.twice ?? false])));

  it('a row never changes, for any role, the schema’s owner included', async () => {
    for (const sql of [`update fx_rates set rate = 130`, `delete from fx_rates`, `truncate fx_rates`]) {
      expect(await code(co.sql(co.owner.userId, (q) => q(sql)))).toBe('42501');
      await expect(kit.pg.exec(sql)).rejects.toThrow(/not allowed/);
    }
    expect(await code(co.sql(co.owner.userId, (q) => q(
      `insert into fx_rates (company_id, currency, rate_date, rate, source, note) values ($1, 'USD', $2, 130, 'entered', 'By hand') on conflict (company_id, currency, rate_date, version) do update set rate = 1`, [co.companyId, TODAY])))).toBe('42501');
    for (const col of ['version', 'entered_by', 'entered_at', 'id']) {
      const v = { version: 9, entered_by: co.owner.userId, entered_at: '2020-01-01', id: randomUUID() }[col];
      expect(await code(co.sql(co.owner.userId, (q) => q(`insert into fx_rates (company_id, currency, rate_date, rate, source, note, ${col}) values ($1, 'USD', $2, 130, 'entered', 'By hand', $3)`, [co.companyId, TODAY, v])))).toBe('42501');
    }
  });

  it('is typed by a person who may, in their own company', async () => {
    for (const who of [co.sales.id, co.viewer.id, null]) expect(await add(who, 130)).toBe('42501');
    expect(await add(co.owner.userId, 130, { company: other.companyId })).toBe('42501');
    // An AI agent, whatever its role.
    await kit.pg.query(`update users set is_agent = true, email = replace(email, '@', '+') || '@agents.invalid' where id = $1`, [co.partner.id]);
    expect(await add(co.partner.id, 130)).toBe('42501');
    expect((await co.sql(co.partner.id, async (q) => {
      expect((await q(`select fx_may_correct_rate() as ok`)).rows[0]!.ok).toBe(false);
    }))).toBeNull();
    await kit.pg.query(`update users set is_agent = false, email = replace(replace(email, '@agents.invalid', ''), '+', '@') where id = $1`, [co.partner.id]);
  });

  it('must 1: a correction is the owner’s, or someone’s who may approve journals; invoices:edit is not enough', async () => {
    // The Accountant holds invoices:edit, invoices:create and payments:create.
    for (const who of [co.billing.id, co.accountant.id]) expect(await add(who, 130)).toBe('42501');
    expect(await add(co.partner.id, 130, { note: null })).toBe('P0059');
    expect(await add(co.partner.id, 129)).toBe('P0059'); // the same as it is
    expect(await add(co.partner.id, 129.5)).toBeNull();
    expect(await add(co.owner.userId, 129)).toBeNull();
  });

  it('must 2: a first rate for a past day is a correction', async () => {
    const past = kenyaDay(-1);
    for (const who of [co.billing.id, co.accountant.id]) expect(await add(who, 129, { date: past })).toBe('42501');
    const weekday = [-1, -2, -3].map(kenyaDay).find((d) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()))!;
    expect(await add(co.partner.id, 129, { date: weekday, source: 'cbk', note: null })).toBe('P0059');
    expect(await add(co.partner.id, 129, { date: past, note: 'Missed on the day' })).toBeNull();
  });

  it('must 7: 5%, 20% and the first rate ever, to the exact figure', async () => {
    const c = await fxCompany(kit, 'Limits Ltd');
    await c.on();
    const [y, t] = [kenyaDay(-1), TODAY];
    for (const who of [c.billing.id, c.accountant.id, c.partner.id]) expect(await add(who, 100, {}, c)).toBe('42501');
    expect(await add(c.owner.userId, 100, { date: y }, c)).toBeNull();
    expect(await add(c.billing.id, 105.000001, { date: t }, c)).toBe('P0059');
    expect(await add(c.billing.id, 94.999999, { date: t }, c)).toBe('P0059');
    expect(await add(c.billing.id, 120.000001, { date: t, twice: true }, c)).toBe('42501');
    expect(await add(c.owner.userId, 120.000001, { date: t }, c)).toBe('P0059');
    expect(await add(c.billing.id, 120, { date: t, twice: true }, c)).toBeNull();
    // Small corrections of one day don't walk: each is compared with the other days.
    expect(await add(c.partner.id, 125, { date: t, twice: true }, c)).toBe('42501');
    // Nor from the version it replaces: 12.5% down is typed twice.
    expect(await add(c.partner.id, 105, { date: t }, c)).toBe('P0059');
    expect(await add(c.partner.id, 105, { date: t, twice: true }, c)).toBeNull();
    // 19.99 and 1,000.01, whoever types them.
    for (const r of [19.99, 1000.01, 'NaN', 0, -129]) expect(await add(c.owner.userId, r, { date: kenyaDay(-3), twice: true }, c)).toBe('23514');
  });

  /** The day's rates as SQL sees them now. */
  const highest = async (c: FxCompany) => Number((await c.one<{ m: string }>(`select max(rate)::text as m from fx_rates where company_id = $1`, [c.companyId])).m);

  it('H1: neither two days, nor a row of neighbouring days, nor days filled in late, walk a rate past 20%', async () => {
    const c = await fxCompany(kit, 'Walk Ltd');
    await c.on();
    await c.rate('129', kenyaDay(-3));
    await c.rate('129');
    const rates = new Map([[-3, 129], [0, 129]]);
    /** One step as the reviewer took it, then typed twice. */
    const step = async (day: number, value: number) => {
      const v = Number(value.toFixed(6));
      for (const twice of [false, true]) {
        const r = await add(c.partner.id, v, { date: kenyaDay(day), note: 'Corrected', twice }, c);
        if (r === null) { rates.set(day, v); return true; }
      }
      return false;
    };
    // The reviewer's proof: 129 to 231.40 in twelve corrections, each 4.99% from the other day.
    for (let i = 0; i < 12; i++) await step(i % 2 ? -3 : 0, rates.get(i % 2 ? 0 : -3)! * 1.0499);
    expect(await highest(c)).toBeLessThanOrEqual(154.8);
    // Across neighbouring days, corrected and new, round and round, as far as each day will go.
    for (let round = 0; round < 4; round++) {
      for (const d of [-1, -2, -1, 0, -2, -3]) for (const by of [1.2, 1.1, 1.0499, 1.01]) await step(d, Math.max(...rates.values()) * by);
    }
    expect(await highest(c)).toBeLessThanOrEqual(154.8);
    // Days filled in late, over a month apart, so no other day is near enough to hold them but the firm ones.
    const far = await fxCompany(kit, 'Late Ltd');
    await far.on();
    await far.rate('129', kenyaDay(-200));
    await far.rate('129');
    let top = 129;
    for (const d of [-40, -80, -120, -160, -60, -100, -140]) {
      if ((await add(far.partner.id, Number((top * 1.19).toFixed(6)), { date: kenyaDay(d), note: 'Late', twice: true }, far)) === null) top *= 1.19;
    }
    expect(await highest(far)).toBeLessThanOrEqual(154.8);
    // Nor backwards from the first day: that is the owner's.
    expect(await add(far.partner.id, 129, { date: kenyaDay(-201), note: 'Before' }, far)).toBe('42501');
    expect(await add(far.owner.userId, 129, { date: kenyaDay(-201), note: 'Before' }, far)).toBeNull();
    // The owner may still set a rate anywhere it belongs, typed twice.
    expect(await add(far.owner.userId, 170, { twice: true }, far)).toBeNull();
  }, 60_000);

  it('L3: a rate with more than six decimals is refused, never rounded', async () => {
    for (const r of ['129.0000004', '129.4999999']) {
      expect(await add(co.owner.userId, r)).toBe('P0059');
      await expect(kit.pg.query(`insert into fx_rates (company_id, currency, rate_date, version, rate, source, note, entered_by) values ($1, 'USD', '2020-01-01', 1, $2, 'entered', 'x y z', $3)`, [co.companyId, r, co.owner.userId])).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('is for a day that has come, in open books, with the currency on, and never the Central Bank’s for a weekend', async () => {
    const c = await fxCompany(kit, 'Days Ltd');
    expect(await add(c.owner.userId, 129, {}, c)).toBe('P0059'); // never switched on
    await c.on();
    expect(await add(c.owner.userId, 129, { date: kenyaDay(1) }, c)).toBe('P0059');
    expect(await add(c.owner.userId, 129, { date: '1999-12-31' }, c)).toBe('23514');
    expect(await add(c.owner.userId, 129, { source: 'guess' }, c)).toBe('23514');
    expect(await add(c.owner.userId, 129, { note: null }, c)).toBe('23514');
    const saturday = [-1, -2, -3, -4, -5, -6, -7].map(kenyaDay).find((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 6)!;
    expect(await add(c.owner.userId, 129, { date: saturday, source: 'cbk' }, c)).toBe('23514');
    await kit.pg.query(`insert into period_locks (company_id, locked_through, locked_by) values ($1, $2, $3)`, [c.companyId, kenyaDay(-1), c.owner.userId]);
    expect(await add(c.owner.userId, 129, { date: kenyaDay(-1) }, c)).toBe('P0003');
    await c.ok(c.owner.c.post(`${c.usd}/off`));
    expect(await add(c.owner.userId, 129, {}, c)).toBe('P0059');
  });

  it('must 3: fx_rate_for answers for the company that is set, and nothing without one', async () => {
    const ask = (d: string) => kit.pg.query<{ date: string; version: number; rate: string }>(`select rate_date::text as date, version, rate::text as rate from fx_rate_for('USD', $1::date)`, [d]);
    // As a superuser, past row-level security, with no company set.
    expect((await ask(TODAY)).rows).toEqual([]);
    const c = await fxCompany(kit, 'Lookup Ltd');
    await c.on();
    await c.rate('129', kenyaDay(-6));
    await c.rate('130', kenyaDay(-6));
    await c.rate('131');
    const seen = await kit.pg.transaction(async (tx) => {
      await tx.query(`select set_config('app.company_id', $1, true)`, [c.companyId]);
      const at = async (d: number) => (await tx.query<{ rate: string; version: number; id: string }>(`select id, rate::text as rate, version from fx_rate_for('USD', $1::date)`, [kenyaDay(d)])).rows[0];
      // The day itself, five days on, not six; the highest version; never a later day.
      return [await at(-7), await at(-6), await at(-1), await at(0)];
    });
    expect(seen.map((r) => r && [r.rate, r.version])).toEqual([undefined, ['130.000000', 2], ['130.000000', 2], ['131.000000', 1]]);
    expect(seen[1]!.id).toMatch(/^[0-9a-f-]{36}$/);
    const six = await kit.pg.transaction(async (tx) => {
      await tx.query(`select set_config('app.company_id', $1, true)`, [co.companyId]);
      return (await tx.query(`select * from fx_rate_for('USD', $1::date)`, [kenyaDay(-7)])).rows;
    });
    expect(six).toEqual([]);
  });

  it('is refused from an old snapshot', async () => {
    const r = await kit.pg.query('select 1').then(() => co.sql(co.owner.userId, async (q) => q('select 1')));
    expect(r).toBeNull();
    for (const [sql, params] of [
      [`insert into fx_rates (company_id, currency, rate_date, rate, source, note) values ($1, 'USD', $2, 131, 'entered', 'By hand')`, [co.companyId, TODAY]],
      [`update company_currencies set payment_instructions = 'x' where company_id = $1`, [co.companyId]],
      [`insert into money_accounts (company_id, kind, name, ledger_account, currency, created_by) values ($1, 'bank', 'Snap', '1015', 'USD', $2)`, [co.companyId, co.owner.userId]],
    ] as [string, unknown[]][]) {
      await kit.pg.exec('begin isolation level repeatable read; set local role axyon_app');
      await kit.pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [co.companyId, co.owner.userId]);
      const err = await kit.pg.query(sql, params).then(() => null, (e: { code: string }) => e.code);
      await kit.pg.exec('rollback');
      expect(err, sql).toBe('25001');
    }
  });
});

describe('foreign money accounts', () => {
  const add = (who: string | null, o: { kind?: string; code?: string; currency?: string } = {}, c = co) => code(c.sql(who, (q) =>
    q(`insert into money_accounts (company_id, kind, name, ledger_account, currency, created_by, updated_by) values ($1, $2, 'By hand', $3, $4, $5, $5)`, [c.companyId, o.kind ?? 'bank', o.code ?? '1015', o.currency ?? 'USD', who])));
  let c: FxCompany;
  beforeAll(async () => {
    c = await fxCompany(kit, 'Accounts Ltd');
  }, 60_000);

  it('is opened by the registered owner alone, on a cash account of its own that never had a line', async () => {
    expect(await add(c.owner.userId, {}, c)).toBe('P0059'); // USD is off
    await c.on();
    for (const who of [c.accountant.id, c.partner.id, null]) expect(await add(who, {}, c)).toBe('42501');
    for (const kind of ['mpesa', 'paystack']) expect(await add(c.owner.userId, { kind }, c)).toBe('P0052'); // no code for dollars of that kind
    expect(await add(c.owner.userId, { currency: 'EUR' }, c)).toBe('P0059'); // not a currency that is on
    for (const x of ['1010', '1035', '1100', '4000']) expect(await add(c.owner.userId, { code: x }, c)).toBe('P0059');
    // One old line, reversed or not.
    const e = await c.ok(c.owner.c.post(`${c.base}/journals`, { date: TODAY, memo: 'Old', lines: [{ account: '1015', debit: 100 }, { account: '3400', credit: 100 }] }), 201);
    expect(await add(c.owner.userId, {}, c)).toBe('P0059');
    await c.ok(c.owner.c.post(`${c.base}/journals`, { date: TODAY, memo: 'Back', lines: [{ account: '3400', debit: 100 }, { account: '1015', credit: 100 }] }), 201);
    expect(await add(c.owner.userId, {}, c)).toBe('P0059');
    expect(e.id).toBeTruthy();
    // The provisioner, and the schema's owner with nobody signed in.
    await kit.pg.exec(`begin; set local role axyon_provisioner`);
    expect(await kit.pg.query(`insert into money_accounts (company_id, kind, name, ledger_account, currency) values ($1, 'bank', 'P', '1015', 'USD')`, [c.companyId]).then(() => null, (x: { code: string }) => x.code)).toBe('42501');
    await kit.pg.exec('rollback');
    await expect(kit.pg.query(`insert into money_accounts (company_id, kind, name, ledger_account, currency) values ($1, 'bank', 'P', '1015', 'USD')`, [c.companyId])).rejects.toMatchObject({ code: '42501' });
  });

  it('should 12: no role changes an account’s currency, nor a foreign one’s ledger account', async () => {
    expect(await code(co.sql(co.owner.userId, (q) => q(`update money_accounts set currency = 'KES' where id = $1`, [usdId])))).toBe('42501');
    await expect(kit.pg.query(`update money_accounts set currency = 'KES' where id = $1`, [usdId])).rejects.toMatchObject({ code: 'P0059' });
    await expect(kit.pg.query(`update money_accounts set currency = 'USD' where company_id = $1 and ledger_account = '1010'`, [co.companyId])).rejects.toMatchObject({ code: 'P0059' });
    await expect(kit.pg.query(`update money_accounts set ledger_account = '1200' where id = $1`, [usdId])).rejects.toMatchObject({ code: 'P0059' });
  });

  it('is archived only when it holds no cents and no dollars, and is not where dollars are received', async () => {
    const a = (await c.account('Fresh', 'wise'));
    const shut = () => code(c.sql(c.owner.userId, (q) => q(`update money_accounts set archived_at = now(), updated_by = $2 where id = $1`, [a.id, c.owner.userId])));
    await c.rate('129');
    await c.dollarsIn(a.ledgerAccount, 1290, 10);
    expect(await shut()).toBe('P0059');
    // Shillings at nil, dollars not.
    await c.ok(c.owner.c.post(`${c.base}/journals`, { date: TODAY, memo: 'Out', lines: [{ account: '3400', debit: 1290 }, { account: a.ledgerAccount, credit: 1290, foreign: { currency: 'USD', amount: 9 } }], valueReason: 'To leave a cent of dollars' }), 201);
    expect((await c.ok(c.owner.c.get(`${c.usd}/balances`))).items[0]).toMatchObject({ foreign: 1, kes: 0, uneven: true });
    expect(await shut()).toBe('P0059');
    const b = await c.account('Empty', 'wise');
    await c.ok(c.owner.c.put(c.usd, { defaultAccountId: b.id }));
    expect(await code(c.sql(c.owner.userId, (q) => q(`update money_accounts set archived_at = now(), updated_by = $2 where id = $1`, [b.id, c.owner.userId])))).toBe('P0059');
    await c.ok(c.owner.c.put(c.usd, { defaultAccountId: null }));
    expect(await code(c.sql(c.owner.userId, (q) => q(`update money_accounts set archived_at = now(), updated_by = $2 where id = $1`, [b.id, c.owner.userId])))).toBeNull();
    // Archived, it takes no line at all (0052).
    const e = randomUUID();
    const bare = await code(c.sql(c.owner.userId, async (q) => {
      await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, 900, $3, 'x', 'journal', $4, $5)`, [e, c.companyId, TODAY, e, c.owner.userId]);
      await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor) values ($1, $2, 1, $3, 100)`, [c.companyId, e, b.ledgerAccount]);
    }));
    expect(bare).toBe('P0052');
  });
});

describe('journal lines', () => {
  const me = () => co.owner.userId;
  it('a foreign account’s line has its dollars, whole; a shillings account’s has none', async () => {
    const other_ = (l: L): Entry => ({ lines: [l, ['3400', 0, 12_900]] });
    expect(await post(me(), other_([usd, 12_900, 0]))).toBe('P0059');
    expect(await post(me(), other_([usd, 12_900, 0, 100, 'KES']))).toMatch(/P0059|23514/);
    expect(await post(me(), other_([usd, 12_900, 0, 100, null]))).toBe('P0059');
    expect(await post(me(), other_([usd, 12_900, 0, null, 'USD']))).toBe('P0059');
    for (const d of [-1, 1_000_000_000_001]) expect(await post(me(), other_([usd, 12_900, 0, d]))).toBe('23514');
    for (const a of ['1010', '4000', '1035']) expect(await post(me(), other_([a, 12_900, 0, 100]))).toBe('P0059');
    expect(await post(me(), other_([usd, 12_900, 0, 100]))).toBeNull();
    // Nor by the schema's owner.
    const e = randomUUID();
    await expect(kit.pg.transaction(async (tx) => {
      await tx.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, 901, $3, 'x', 'journal', 'x', $4)`, [e, co.companyId, TODAY, me()]);
      await tx.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor) values ($1, $2, 1, $3, 100)`, [co.companyId, e, usd]);
    })).rejects.toMatchObject({ code: 'P0059' });
  });

  it('refuses dollars in every kind of entry but a journal and its reversal', async () => {
    const def = (await co.one<{ d: string }>(`select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'journal_entries_source_type_check'`)).d;
    const types = [...def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!).filter((t) => t !== 'journal' && t !== 'reversal');
    expect(types.length).toBeGreaterThan(15);
    // Asked of the currency guard by name first, so 0029a's own refusal is not what answers.
    for (const type of types) expect(await post(me(), { type, lines: [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], between: EARLY[1] }), type).toBe('42501');
    const { rows } = await kit.pg.query<{ p: string }>(`select proname as p from pg_proc where proname like 'journal\\_fx\\_rule\\_%' order by 1`);
    expect(rows.map((r) => r.p)).toEqual(['journal_fx_rule_journal', 'journal_fx_rule_reversal']);
  });

  it('counts a rule only when the schema’s owner made it', async () => {
    await kit.pg.exec(`create role somebody nologin; create function journal_fx_rule_bill(e journal_entries) returns void language plpgsql as $$ begin end $$; alter function journal_fx_rule_bill(journal_entries) owner to somebody`);
    expect(await post(me(), { type: 'bill', lines: [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], between: EARLY[1] })).toBe('42501');
    await kit.pg.exec(`drop function journal_fx_rule_bill(journal_entries)`);
  });
});

describe('a journal in dollars', () => {
  const me = () => co.owner.userId;
  const WHY = 'Held since before Axyon';
  /** What an approver posts: the request, written by the Accountant, decided by the owner in one step. */
  async function approved(asked: object[], posted: L[], by = chair, o: { note?: string; also?: (q: Q) => Promise<unknown> } = {}): Promise<string | null> {
    const req = randomUUID();
    const total = (asked as { debit?: number }[]).reduce((t, l) => t + (l.debit ?? 0), 0);
    expect(await code(co.sql(co.accountant.id, (q) => q(
      `insert into journal_requests (id, company_id, entry_date, memo, lines, total_minor, reason, prepared_by) values ($1, $2, $3, 'Asked', $4, $5, 'control_account', $6)`,
      [req, co.companyId, TODAY, JSON.stringify(asked), total, co.accountant.id])))).toBeNull();
    return post(by, { lines: posted, preparedBy: co.accountant.id, approvedBy: by, then: async (q, id) => {
      await q(`update journal_requests set status = 'approved', decided_by = $2, decided_at = now(), entry_id = $3, decision_note = $4 where id = $1`, [req, by, id, o.note ?? null]);
      await o.also?.(q);
    } });
  }
  const ask = (dollars: number, kes = 12_900) => [{ account: usd, debit: kes, fx: { currency: 'USD', amount: dollars } }, { account: '3400', credit: kes }];

  it('is posted with the dollars that were asked for, no more, no fewer and not none', async () => {
    expect(await approved(ask(100), [[usd, 12_900, 0, 100], ['3400', 0, 12_900]])).toBeNull();
    expect(await approved(ask(100), [[usd, 12_900, 0, 110], ['3400', 0, 12_900]])).toBe('23514');
    // Asked without any (before the account held dollars), posted with some.
    expect(await approved([{ account: usd, debit: 12_900 }, { account: '3400', credit: 12_900 }], [[usd, 12_900, 0, 100], ['3400', 0, 12_900]])).toBe('23514');
    // Two lines whose dollars are swapped round are not the same two lines.
    const two = [{ account: usd, debit: 12_900, fx: { currency: 'USD', amount: 100 } }, { account: usd, debit: 12_000, fx: { currency: 'USD', amount: 95 } }, { account: '3400', credit: 24_900 }];
    expect(await approved(two, [[usd, 12_900, 0, 95], [usd, 12_000, 0, 100], ['3400', 0, 24_900]])).toBe('23514');
  });

  it('L1: is at the day’s rate, within one cent, unless the owner posts it straight away', async () => {
    const at = (kes: number, dollars: number) => approved(ask(dollars, kes), [[usd, kes, 0, dollars], ['3400', 0, kes]]);
    for (const [kes, dollars] of [[12_900, 100], [12_901, 100], [12_899, 100], [129, 1]]) expect(await at(kes!, dollars!)).toBeNull();
    for (const [kes, dollars] of [[12_902, 100], [12_898, 100], [1, 1], [12_900, 1000]]) expect(await at(kes!, dollars!)).toBe('P0059');
    expect(await post(me(), { why: WHY, lines: [[usd, 15_481, 0, 100], ['3400', 0, 15_481]] })).toBeNull();
    // No rate at all, 40 days back: the owner's alone.
    expect(await post(me(), { why: WHY, date: kenyaDay(-40), lines: [[usd, 12_900, 0, 100], ['3400', 0, 12_900]] })).toBeNull();
    expect(await post(co.accountant.id, { lines: [[usd, 12_900, 0, 100], ['3400', 0, 12_900]] })).toBe('42501');
  });

  it('never on receivables or payables, never nil, one way only, and never made between two accounts (should 8)', async () => {
    for (const a of ['1100', '2000']) expect(await post(me(), { lines: [[a, 12_900, 0, 100], ['3400', 0, 12_900]] })).toBe('P0059');
    expect(await post(me(), { lines: [[usd, 12_900, 0, 0], ['3400', 0, 12_900]] })).toBe('P0059');
    expect(await post(me(), { lines: [[usd, 129_000, 0, 1000], [usd, 0, 129_000, 800]] })).toBe('P0059');
    const second = (await co.account('Second')).ledgerAccount;
    expect(await post(me(), { lines: [[usd, 129_000, 0, 1000], [second, 0, 129_000, 800]] })).toBe('P0059');
    expect(await post(me(), { lines: [[usd, 129_000, 0, 1000], [second, 0, 129_000, 1000]] })).toBeNull();
  });

  it('N1: another value than the day’s is the owner’s, against opening equity or a KES money account, with a reason', async () => {
    const at = (other: string, why?: string): Entry => ({ ...(why === undefined ? {} : { why }), lines: [[usd, 100_000, 0, 100_000], [other, 0, 100_000]] });
    // USD 1,000.00 at KES 1.00 against revenue, as the reviewer posted it: refused now, reason or none.
    for (const why of [undefined, WHY]) expect(await post(me(), at('4010', why))).toBe('P0059');
    for (const other of ['1030', '3000', '1100']) expect(await post(me(), at(other, WHY))).toBe('P0059');
    expect(await post(me(), { why: WHY, lines: [[usd, 100_000, 0, 100_000], ['3400', 0, 99_999], ['4010', 0, 1]] })).toBe('P0059');
    expect(await post(me(), at('3400'))).toBe('P0059');
    for (const why of ['too short', '   short   ', 'hidden \u202e words here', 'x'.repeat(301)]) expect(await post(me(), at('3400', why))).toBe('23514');
    for (const other of ['3400', '1010', '1035']) expect(await post(me(), at(other, WHY))).toBeNull();
    // Nor by an approver, nor on a journal that needs none, nor on another kind of entry; and it never changes.
    expect(await post(co.partner.id, at('3400', WHY))).not.toBeNull();
    expect(await post(me(), { why: WHY, lines: [[usd, 12_900, 0, 100], ['3400', 0, 12_900]] })).toBe('P0059');
    expect(await post(me(), { why: WHY, lines: [['6400', 100, 0], ['3400', 0, 100]] })).toBe('P0059');
    expect(await post(me(), { type: 'bill', why: WHY, lines: [['6400', 100, 0], ['2000', 0, 100]] })).toBe('23514');
    for (const between of EARLY) expect(await post(me(), { ...at('3400', WHY), between, more: [['6400', 1, 0], ['4010', 0, 1]] })).toBe('P0059');
    await expect(kit.pg.query(`update journal_entries set fx_value_reason = null where company_id = $1`, [co.companyId])).rejects.toThrow(/not allowed/);
  });

  it('L1: dollars are not made with a line of one cent beside them, by anyone', async () => {
    const third = (await co.account('Third')).ledgerAccount;
    const posted: L[] = [[usd, 12_900_000, 0, 100_000], [third, 0, 12_899_999, 84_000], ['3400', 0, 1]];
    expect(await post(me(), { lines: posted })).toBe('P0059');
    expect(await approved([{ account: usd, debit: 12_900_000, fx: { currency: 'USD', amount: 100_000 } }, { account: third, credit: 12_899_999, fx: { currency: 'USD', amount: 84_000 } }, { account: '3400', credit: 1 }], posted)).toBe('P0059');
  });

  it('L2: whoever entered the rate it uses, any version of it, does not approve it', async () => {
    // The owner and the partner each entered a version of it, and the chair could approve: refused, with a note or a forged mark or neither.
    expect(await approved(ask(100), [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], me())).toBe('42501');
    expect(await approved(ask(100), [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], me(), { note: 'I checked it' })).toBe('42501');
    expect(await approved(ask(100), [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], co.partner.id)).toBe('42501');
    expect(await code(co.sql(co.accountant.id, (q) => q(
      `insert into journal_requests (company_id, entry_date, memo, lines, total_minor, reason, prepared_by, rate_sole_signer) values ($1, $2, 'x', $3, 12900, 'control_account', $4, true)`,
      [co.companyId, TODAY, JSON.stringify(ask(100)), co.accountant.id])))).toBeNull();
    expect((await co.one<{ n: number }>(`select count(*)::int as n from journal_requests where company_id = $1 and rate_sole_signer`, [co.companyId])).n).toBe(0);
    // Approved first and corrected after, in the one transaction: asked again at commit.
    expect(await approved(ask(100), [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], chair, { also: (q) =>
      q(`insert into fx_rates (company_id, currency, rate_date, rate, source, note) values ($1, 'USD', $2, 129.001, 'entered', 'By hand')`, [co.companyId, TODAY]) })).toBe('42501');
    // The owner, once nobody else could: with a note, and marked by the database.
    await kit.pg.query(`update memberships set status = 'removed' where company_id = $1 and user_id = $2`, [co.companyId, chair]);
    expect(await approved(ask(100), [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], me())).toBe('42501');
    expect(await approved(ask(100), [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], me(), { note: 'I checked it' })).toBeNull();
    expect((await co.one<{ n: number }>(`select count(*)::int as n from journal_requests where company_id = $1 and rate_sole_signer and status = 'approved'`, [co.companyId])).n).toBe(1);
    await kit.pg.query(`update memberships set status = 'active' where company_id = $1 and user_id = $2`, [co.companyId, chair]);
  });

  it('is refused with the currency off, or on an archived account', async () => {
    const wise = await co.account('Shut Wise', 'wise');
    await co.ok(co.owner.c.put(`${co.base}/money-accounts/${wise.id}`, { archived: true }));
    expect(await post(me(), { lines: [[wise.ledgerAccount, 12_900, 0, 100], ['3400', 0, 12_900]] })).toBe('P0052');
    await co.ok(co.owner.c.post(`${co.usd}/off`));
    expect(await post(me(), { lines: [[usd, 12_900, 0, 100], ['3400', 0, 12_900]] })).toBe('P0059');
    await co.on();
  });

  it('should 9: a check made to run early is still to come when a line is added', async () => {
    for (const between of EARLY) {
      // Passes as it stands; grows by a line of nil dollars, or of dollars on receivables.
      expect(await post(me(), { lines: [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], between, more: [[usd, 100, 0, 0], ['3400', 0, 100]] }), between).toBe('P0059');
      expect(await post(me(), { lines: [[usd, 12_900, 0, 100], ['3400', 0, 12_900]], between, more: [['1100', 100, 0, 1], ['3400', 0, 100]] }), between).toBe('P0059');
      expect(await post(me(), { lines: [['6400', 100, 0], ['3400', 0, 100]], between, more: [[usd, 100, 0, 0], ['3400', 0, 100]] }), between).toBe('P0059');
    }
  });
});

describe('undoing one', () => {
  const me = () => co.owner.userId;
  const back = async (lines: L[], between?: string, type = 'journal') => {
    const { id } = await co.dollarsIn(usd, 12_900, 100);
    expect(type).toBe('journal');
    return post(me(), { type: 'reversal', reversalOf: id, lines, ...(between ? { between } : {}) });
  };

  it('takes back the same dollars, on the same lines, however early it is checked', async () => {
    expect(await back([[usd, 0, 12_900, 100], ['3400', 12_900, 0]])).toBeNull();
    for (const between of [undefined, ...EARLY]) {
      expect(await back([[usd, 0, 12_900, 90], ['3400', 12_900, 0]], between)).toBe('23514');
      expect(await back([[usd, 0, 12_900, 100]], between)).toMatch(/23514|P0002/);
    }
    expect(await back([[usd, 0, 12_900], ['3400', 12_900, 0]])).toBe('P0059');
  });

  it('also with the currency off', async () => {
    const { id } = await co.dollarsIn(usd, 12_900, 100);
    await co.ok(co.owner.c.post(`${co.usd}/off`));
    expect(await post(me(), { type: 'reversal', reversalOf: id, lines: [[usd, 0, 12_900, 100], ['3400', 12_900, 0]] })).toBeNull();
    await co.on();
  });

  it('a reversal that leaves the dollars off a receivables line is seen, though it carries none (should 9)', async () => {
    // As FX-2 will post one: written here by the schema's owner, whom no rule holds.
    const e = randomUUID();
    await kit.pg.transaction(async (tx) => {
      await tx.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, (select max(seq) + 1 from journal_entries where company_id = $2), $3, 'x', 'journal', 'x', $4)`, [e, co.companyId, TODAY, me()]);
      await tx.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, fx_currency, fx_amount_minor) values ($1, $2, 1, '1100', 12900, 0, 'USD', 100), ($1, $2, 2, '3400', 0, 12900, null, null)`, [co.companyId, e]);
    });
    expect(await post(me(), { type: 'reversal', reversalOf: e, lines: [['1100', 0, 12_900], ['3400', 12_900, 0]] })).toBe('23514');
    expect(await post(me(), { type: 'reversal', reversalOf: e, lines: [['1100', 0, 12_900, 100], ['3400', 12_900, 0]] })).toBeNull();
  });
});

describe('must 5: the line guard fails closed', () => {
  it('refuses a writer who can’t see the company’s money accounts, an ordinary schema owner included', async () => {
    const e = randomUUID();
    const run = async (set: string[]) => {
      await kit.pg.exec('begin');
      try {
        await kit.pg.exec(`create role ordinary nosuperuser nobypassrls; grant select, insert on journal_entries, journal_lines, money_accounts, period_locks, accounts, companies, memberships, roles, role_permissions to ordinary;
                           grant usage on schema public to ordinary; alter table journal_lines no force row level security; create policy anyone on journal_lines to ordinary using (true) with check (true);
                           create policy anyone on journal_entries to ordinary using (true) with check (true); set local role ordinary`);
        for (const s of set) await kit.pg.exec(s);
        await kit.pg.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, 950, $3, 'x', 'journal', 'x', $4)`, [e, co.companyId, TODAY, co.owner.userId]);
        return await kit.pg.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor) values ($1, $2, 1, $3, 100)`, [co.companyId, e, usd]).then(() => null, (x: { code: string; message: string }) => x.message);
      } finally {
        await kit.pg.exec('rollback');
      }
    };
    expect(await run([])).toMatch(/inside their own company/);
    expect(await run([`select set_config('app.company_id', '${other.companyId}', true)`])).toMatch(/inside their own company/);
    expect(await run([`select set_config('app.company_id', '${co.companyId}', true)`])).toMatch(/says how many USD/);
  });
});

describe('doors closed until their part', () => {
  it('an arrival or a statement profile on a dollar account is refused', async () => {
    const arrival = (id: string) => co.sql(co.owner.userId, (q) => q(
      `insert into arrivals (company_id, money_account_id, amount_minor, arrived_on, state, origin, prepared_by, confirmed_by, confirmed_at) values ($1, $2, 100, $3, 'confirmed', 'hand', $4, $4, now())`, [co.companyId, id, TODAY, co.owner.userId]));
    expect(await code(arrival(usdId))).toBe('P0059');
    const profile = (id: string) => co.sql(co.owner.userId, (q) => q(
      `insert into statement_profiles (company_id, money_account_id, version, headings, signature, mapping, saved_by) values ($1, $2, 1, '{Date,Amount}', 'date|amount', '{}', $3)`, [co.companyId, id, co.owner.userId]));
    expect(await code(profile(usdId))).toBe('P0059');
    const kes = (await co.one<{ id: string }>(`select id from money_accounts where company_id = $1 and ledger_account = '1010'`, [co.companyId])).id;
    expect(await code(profile(kes))).toBeNull();
  });
});

describe('must 4 and must 7: one arithmetic, in the ledger package and in the database', () => {
  it('toKes and fx_to_kes, fxBeyond and fx_beyond, agree over 100,000 pairs and the exact halves', async () => {
    const pairs: [number, string][] = [];
    let seed = 20261224;
    const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const MAX = 1_000_000_000_000;
    for (const amount of [0, 1, 2, 3, 99, 100, MAX - 1, MAX]) for (const r of ['20', '1000', '129.5', '129.500001', '0.5', '0.000001', '999.999999']) pairs.push([amount, r]);
    // Exact halves: an odd number of cents at a rate ending in .5.
    for (let i = 0; i < 1000; i++) pairs.push([2 * Math.floor(next() * 1e9) + 1, `${20 + Math.floor(next() * 900)}.5`]);
    while (pairs.length < 100_000) {
      const size = 10 ** Math.floor(next() * 13);
      pairs.push([Math.min(MAX, Math.floor(next() * size)), `${20 + Math.floor(next() * 980)}.${String(Math.floor(next() * 1e6)).padStart(6, '0')}`]);
    }
    const mine = pairs.map(([a, r]) => String(toKes(a, r)));
    for (let i = 0; i < pairs.length; i += 20_000) {
      const part = pairs.slice(i, i + 20_000);
      const { rows } = await kit.pg.query<{ k: string }>(`select fx_to_kes((x->>0)::bigint, (x->>1)::numeric)::text as k from jsonb_array_elements($1::jsonb) with ordinality as t(x, n) order by n`, [JSON.stringify(part)]);
      expect(rows.map((r) => r.k)).toEqual(mine.slice(i, i + 20_000));
    }
    const near: [string, string, number][] = [['105', '100', 5], ['105.000001', '100', 5], ['95', '100', 5], ['94.999999', '100', 5], ['120', '100', 20], ['120.000001', '100', 20], ['80', '100', 20], ['79.999999', '100', 20]];
    for (let i = 0; i < 5000; i++) {
      const ref = 20 + next() * 980;
      near.push([(ref * (0.75 + next() * 0.5)).toFixed(6), ref.toFixed(6), next() < 0.5 ? 5 : 20]);
    }
    const { rows } = await kit.pg.query<{ b: boolean }>(`select fx_beyond((x->>0)::numeric, (x->>1)::numeric, (x->>2)::int) as b from jsonb_array_elements($1::jsonb) with ordinality as t(x, n) order by n`, [JSON.stringify(near)]);
    expect(rows.map((r) => r.b)).toEqual(near.map(([a, b, p]) => fxBeyond(rateMillionths(a), rateMillionths(b), p)));
    expect(rows.slice(0, 8).map((r) => r.b)).toEqual([false, true, false, true, false, true, false, true]);
  }, 120_000);

  it('both refuse what they can’t answer: negative, no rate, seven decimals, too large', async () => {
    const db = (a: string, r: string) => kit.pg.query(`select fx_to_kes(${a}, ${r})`).then(() => null, (e: { code: string }) => e.code);
    for (const [a, r] of [['-1', '129'], ['100', '0'], ['100', '-129'], ['100', '129.1234567'], ['null', '129'], ['100', 'null'], ['100', `'NaN'`], ['9007199254740991', '2']]) expect(await db(a!, r!), `${a} ${r}`).toBe('P0059');
    for (const [a, r] of [[-1, '129'], [1.5, '129'], [100, '0'], [100, '-129'], [100, '129.1234567'], [100, '1e2'], [Number.MAX_SAFE_INTEGER, '2']] as [number, string][]) expect(() => toKes(a, r), `${a} ${r}`).toThrow();
  });
});
