import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { totp } from '../src/security/totp.js';
import { lockCompany } from '../src/services/books.js';
import { kenyaDay } from './fx-kit.js';
import { makeRaceDb, RACE_PG_URL, raceNowMs, type RaceDb } from './race-kit.js';

// Currencies (migration 0059) when two sessions work at the same moment, by SQL as the app's role, past
// the API's own company lock. Numbered as the plan's section 10. Runs only against a real PostgreSQL.

describe.skipIf(!RACE_PG_URL)('currencies with two sessions at once, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let owner: string;
  let books: string;
  let billing: string;
  let seq = 1000;
  const TODAY = kenyaDay();

  beforeAll(async () => {
    db = await makeRaceDb();
    const app = buildApp(db.deps);
    await app.ready();
    let cookie = '';
    const req = async (path: string, body: unknown = {}) => {
      const res = await app.inject({ method: 'POST', url: path, payload: body as object, headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
      const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
      if (set) cookie = set.value;
      return res.json();
    };
    const s = await req('/v1/signup', { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@fxrace.co.ke', password: 'Nairobi rains in November' });
    await req('/v1/auth/login', { email: 'ian@fxrace.co.ke', password: 'Nairobi rains in November' });
    await req('/v1/auth/mfa/verify', { code: totp((await req('/v1/auth/mfa/setup')).secret, raceNowMs) });
    [companyId, owner] = [s.companyId, s.userId];
    await app.close();
    const add = async (role: string) => {
      const id = (await db.pool.query<{ id: string }>(`insert into users (email, display_name) values ($1, $1) returning id`, [`${role}@fxrace.co.ke`.toLowerCase()])).rows[0]!.id;
      await db.pool.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
      return id;
    };
    [books, billing] = [await add('Accountant'), await add('Billing')];
    await alone(owner, (c) => c.query(`insert into company_currencies (company_id, currency) values ($1, 'USD')`, [companyId]));
    await alone(owner, (c) => rate(c, 129, -20));
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  async function session(userId: string): Promise<pg.PoolClient> {
    const c = await db.pool.connect();
    await c.query('begin');
    await c.query('set local role axyon_app');
    await c.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return c;
  }
  const settle = async (c: pg.PoolClient, work: Promise<unknown> = Promise.resolve()): Promise<string> => {
    try {
      await work;
      await c.query('commit');
      return 'done';
    } catch (err) {
      await c.query('rollback').catch(() => undefined);
      return (err as { code?: string }).code ?? String(err);
    } finally {
      c.release();
    }
  };
  async function alone(userId: string, fn: (c: pg.PoolClient) => Promise<unknown>) {
    const c = await session(userId);
    expect(await settle(c, fn(c))).toBe('done');
  }
  const held = <T>(work: Promise<T>): Promise<T> => {
    work.catch(() => undefined);
    return work;
  };
  /** Until one session really is waiting on the other's lock. */
  const waiting = async () => {
    for (let i = 0; i < 60; i++) {
      const { rows } = await db.pool.query<{ n: number }>(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      if (rows[0]!.n > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('The second session never waited on the first');
  };
  const rate = (c: pg.PoolClient, value: number, day = 0, twice = false) =>
    c.query(`insert into fx_rates (company_id, currency, rate_date, rate, source, note, typed_twice) values ($1, 'USD', $2, $3, 'entered', 'By hand', $4)`, [companyId, kenyaDay(day), value, twice]);
  const account = (c: pg.PoolClient, code: string, name = code) =>
    c.query(`insert into money_accounts (company_id, kind, name, ledger_account, currency, created_by, updated_by) values ($1, 'bank', $2, $3, 'USD', $4, $4)`, [companyId, name, code, owner]);
  const chart = (code: string) => db.pool.query(`insert into accounts (company_id, code, name, type, statement_line) values ($1, $2, $2, 'asset', 'Cash and cash equivalents') on conflict do nothing`, [companyId, code]);
  /** A journal by the owner, at 129.80, the day's rate once X1 has run: `dollars` null writes the line without any. */
  async function journal(c: pg.PoolClient, code: string, dollars: number | null) {
    const e = randomUUID();
    await c.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, $3, $4, 'by hand', 'journal', $5, $6)`, [e, companyId, ++seq, TODAY, e, owner]);
    await c.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, fx_currency, fx_amount_minor) values ($1, $2, 1, $3, 12980, $4, $5)`, [companyId, e, code, dollars === null ? null : 'USD', dollars]);
    await c.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, credit_minor) values ($1, $2, 2, '3400', 12980)`, [companyId, e]);
  }

  it('should 11: the guards wait for lockCompany, and it for them: one key', async () => {
    const api = (c: pg.PoolClient) => lockCompany({ query: (t: string, p: unknown[]) => c.query(t, p) } as unknown as Sql, companyId);
    const [a, b] = [await session(owner), await session(owner)];
    await api(a);
    const second = held(rate(b, 129.1, -19));
    await waiting();
    expect([await settle(a), await settle(b, second)]).toEqual(['done', 'done']);
    for (const guarded of [(c: pg.PoolClient) => rate(c, 129.1, -18), (c: pg.PoolClient) => c.query(`update company_currencies set payment_instructions = 'x'`)]) {
      const [x, y] = [await session(owner), await session(owner)];
      await guarded(x);
      const lock = held(api(y));
      await waiting();
      expect([await settle(x), await settle(y, lock)]).toEqual(['done', 'done']);
    }
  });

  it('X1: two people type the same day’s rate: the second is a correction, and needs that right', async () => {
    const [a, b] = [await session(books), await session(billing)];
    await rate(a, 129.5);
    const second = held(rate(b, 129.6));
    await waiting();
    expect([await settle(a), await settle(b, second)]).toEqual(['done', '42501']);
    const [c, d] = [await session(owner), await session(owner)];
    await rate(c, 129.7);
    const next = held(rate(d, 129.8));
    await waiting();
    expect([await settle(c), await settle(d, next)]).toEqual(['done', 'done']);
    expect((await db.pool.query(`select version, rate::text as rate from fx_rates where rate_date = $1 order by 1`, [TODAY])).rows).toEqual([
      { version: 1, rate: '129.500000' }, { version: 2, rate: '129.700000' }, { version: 3, rate: '129.800000' }]);
  });

  it('X10: neighbouring days typed at once see each other', async () => {
    const [a, b] = [await session(owner), await session(owner)];
    await rate(a, 135, -9);
    // 141 is within 5% of 135 and over 5% from 129.8 and 129.1: whichever it is compared with, it was not typed twice.
    const second = held(rate(b, 142, -8));
    await waiting();
    expect([await settle(a), await settle(b, second)]).toEqual(['done', 'P0059']);
  });

  it('X3: shillings posted to 1015 as the owner makes it a dollar account, both ways round', async () => {
    // The posting first: the account waits for it, then finds its line.
    const [p, q] = [await session(owner), await session(owner)];
    await journal(p, '1015', null);
    const open = held(account(q, '1015'));
    await waiting();
    expect([await settle(p), await settle(q, open)]).toEqual(['done', 'P0059']);
    // The account first: the posting waits for it, and is then asked for its dollars.
    await chart('1016');
    const [r, s] = [await session(owner), await session(owner)];
    await account(r, '1016');
    const post = held(journal(s, '1016', null));
    await waiting();
    expect([await settle(r), await settle(s, post)]).toEqual(['done', 'P0059']);
    expect((await db.pool.query(`select 1 from journal_lines where account_code = '1016'`)).rows).toEqual([]);
  });

  it('X4: one ledger account is opened once', async () => {
    await chart('1017');
    const [a, b] = [await session(owner), await session(owner)];
    await account(a, '1017', 'One');
    const second = held(account(b, '1017', 'Two'));
    await waiting();
    expect([await settle(a), await settle(b, second)]).toEqual(['done', '23505']);
  });

  it('X6: an account is archived only once a posting under way has finished, and a posting that waited for it is refused', async () => {
    const shut = (c: pg.PoolClient) => c.query(`update money_accounts set archived_at = now(), updated_by = $2 where company_id = $1 and ledger_account = '1017'`, [companyId, owner]);
    const [a, b] = [await session(owner), await session(owner)];
    await journal(a, '1017', 100);
    const archive = held(shut(b));
    await waiting();
    expect([await settle(a), await settle(b, archive)]).toEqual(['done', 'P0059']);
    const [c, d] = [await session(owner), await session(owner)];
    await c.query(`update money_accounts set archived_at = now(), updated_by = $2 where company_id = $1 and ledger_account = '1016'`, [companyId, owner]);
    const post = held(journal(d, '1016', 100));
    await waiting();
    expect([await settle(c), await settle(d, post)]).toEqual(['done', 'P0052']);
  });

  it('X7: the books locked over a day while its rate goes in, both ways round', async () => {
    const lock = (c: pg.PoolClient, day: number) => c.query(`insert into period_locks (company_id, locked_through, locked_by) values ($1, $2, $3) on conflict (company_id) do update set locked_through = excluded.locked_through, locked_by = excluded.locked_by`, [companyId, kenyaDay(day), owner]);
    const [a, b] = [await session(owner), await session(owner)];
    await rate(a, 129.2, -16);
    const second = held(lock(b, -16));
    await waiting();
    expect([await settle(a), await settle(b, second)]).toEqual(['done', 'done']);
    const [c, d] = [await session(owner), await session(owner)];
    await lock(c, -15);
    const late = held(rate(d, 129.2, -15));
    await waiting();
    expect([await settle(c), await settle(d, late)]).toEqual(['done', 'P0003']);
  });

  it('X5: USD switched off while a rate, an account or a journal goes in', async () => {
    const off = (c: pg.PoolClient) => c.query(`update company_currencies set disabled_at = now()`);
    const on = () => alone(owner, (c) => c.query(`update company_currencies set disabled_at = null`));
    await chart('1018');
    for (const work of [(c: pg.PoolClient) => rate(c, 129.3, -3), (c: pg.PoolClient) => account(c, '1018')]) {
      const [a, b] = [await session(owner), await session(owner)];
      await off(a);
      const second = held(work(b));
      await waiting();
      expect([await settle(a), await settle(b, second)]).toEqual(['done', 'P0059']);
      await on();
    }
    // A journal holds the company's lock from its first line (0052): one under way is finished first, and
    // one that comes after waits and is refused.
    const [a, b] = [await session(owner), await session(owner)];
    await journal(b, '1017', 100);
    const later = held(off(a));
    await waiting();
    expect([await settle(b), await settle(a, later)]).toEqual(['done', 'done']);
    await on();
    const [c, d] = [await session(owner), await session(owner)];
    await off(c);
    const second = held(journal(d, '1017', 100));
    await waiting();
    expect([await settle(c), await settle(d, second)]).toEqual(['done', 'P0059']);
    await on();
  });
});
