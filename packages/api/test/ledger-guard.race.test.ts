import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { totp } from '../src/security/totp.js';
import { makeRaceDb, RACE_PG_URL, raceNowMs, type RaceDb } from './race-kit.js';

// The ledger guard (migration 0029a) when two sessions post for the same document at the same
// moment, by SQL as the app's role, past the API's own company lock. "A document has one entry"
// rests on the document pointing back at its entry: the second writer must find the first's link
// and be refused, not replace it. Runs only against a real PostgreSQL (race-kit.ts).

describe.skipIf(!RACE_PG_URL)('the ledger guard with two sessions at once, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let owner: string;
  let writer: string;
  let box: string;

  beforeAll(async () => {
    db = await makeRaceDb();
    const app = buildApp(db.deps);
    await app.ready();
    let cookie = '';
    const req = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const res = await app.inject({ method, url: path, ...(body !== undefined ? { payload: body as object } : {}), headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
      const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
      if (set) cookie = set.value;
      return res.body ? res.json() : undefined;
    };
    const s = await req('POST', '/v1/signup', { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@guardrace.co.ke', password: 'Nairobi rains in November' });
    await req('POST', '/v1/auth/login', { email: 'ian@guardrace.co.ke', password: 'Nairobi rains in November' });
    const setup = await req('POST', '/v1/auth/mfa/setup', {});
    await req('POST', '/v1/auth/mfa/verify', { code: totp(setup.secret, raceNowMs) });
    companyId = s.companyId;
    owner = s.userId;
    // An Accountant, who writes the vouchers the owner approves.
    writer = (await db.pool.query<{ id: string }>(`insert into users (email, display_name) values ('books@guardrace.co.ke', 'books') returning id`)).rows[0]!.id;
    await db.pool.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = 'Accountant'`, [companyId, writer]);
    box = (await req('POST', `/v1/companies/${companyId}/petty-cash/boxes`, { name: 'Office', custodianId: owner, float: 5_000_000 })).id;
    await app.close();
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  /** A voucher above the limit, waiting for approval, as the Accountant's request would leave it. */
  async function waitingVoucher(n: number, amount: number): Promise<string> {
    const id = randomUUID();
    await db.pool.query(
      `insert into petty_cash_vouchers (id, company_id, box_id, number, voucher_date, payee, description, expense_account, amount_minor, status, created_by)
       values ($1, $2, $3, $4, '2026-12-08', 'Boda', 'Deliveries', '6400', $5, 'awaiting_approval', $6)`,
      [id, companyId, box, `PCV-2026-${String(9000 + n)}`, amount, writer]);
    return id;
  }

  /** One session as the app's role, as one person, left open inside its transaction. */
  async function session(userId: string): Promise<pg.PoolClient> {
    const c = await db.pool.connect();
    await c.query('begin');
    await c.query('set local role axyon_app');
    await c.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return c;
  }
  const nextSeq = async () => Number((await db.pool.query<{ n: string }>(`select coalesce(max(seq), 0) + 1 as n from journal_entries where company_id = $1`, [companyId])).rows[0]!.n);
  async function entryFor(c: pg.PoolClient, seq: number, voucher: string, amount: number, o: { type?: string; reversalOf?: string; lines?: [string, number, number][] } = {}): Promise<string> {
    const e = randomUUID();
    await c.query(
      `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by, approved_by, reversal_of)
       values ($1, $2, $3, '2026-12-08', 'by hand', $4, $5, $6, $7, $8)`,
      [e, companyId, seq, o.type ?? 'petty_cash', voucher, o.reversalOf ? owner : writer, o.reversalOf ? null : owner, o.reversalOf ?? null]);
    const lines = o.lines ?? [['6400', amount, 0], ['1030', 0, amount]];
    let n = 0;
    for (const [account, debit, credit] of lines) {
      await c.query(`insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, $3, $4, $5, $6)`, [e, companyId, ++n, account, debit, credit]);
    }
    return e;
  }
  /** A statement left waiting on the other session: its refusal is read later, by settle. */
  const held = <T>(work: Promise<T>): Promise<T> => {
    work.catch(() => undefined);
    return work;
  };
  /** Until one session really is waiting on the other's lock (or two seconds have gone). */
  const waiting = async () => {
    for (let i = 0; i < 40; i++) {
      const { rows } = await db.pool.query<{ n: number }>(`select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database or l.database is null where not l.granted and d.datname = current_database()`);
      if (rows[0]!.n > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('The second session never waited on the first');
  };
  const settle = async (c: pg.PoolClient, work: Promise<unknown>): Promise<string> => {
    try {
      await work;
      await c.query('commit');
      return 'posted';
    } catch (err) {
      await c.query('rollback').catch(() => undefined);
      return (err as { code?: string }).code ?? 'error';
    } finally {
      c.release();
    }
  };

  it('posts a voucher once when two approvals of it are written at the same moment', async () => {
    for (let round = 0; round < 5; round++) {
      const amount = 900_000 + round;
      const voucher = await waitingVoucher(round, amount);
      const seq = await nextSeq();
      const [a, b] = [await session(owner), await session(owner)];
      // Both have their entry in before either touches the voucher.
      const [ea, eb] = [await entryFor(a, seq, voucher, amount), await entryFor(b, seq + 1, voucher, amount)];
      const approve = `update petty_cash_vouchers set status = 'posted', journal_entry_id = $2, approved_by = $3, approved_at = now() where id = $1`;
      await a.query(approve, [voucher, ea, owner]);
      const second = held(b.query(approve, [voucher, eb, owner])); // waits for the first to commit or roll back
      await waiting();
      const outcomes = [await settle(a, Promise.resolve()), await settle(b, second)];
      expect(outcomes, `round ${round}`).toEqual(['posted', '42501']);
      const { rows } = await db.pool.query<{ n: number; linked: string }>(
        `select (select count(*)::int from journal_entries where company_id = $1 and source_type = 'petty_cash' and source_id = $2) as n,
                (select journal_entry_id from petty_cash_vouchers where id = $2::uuid) as linked`, [companyId, voucher]);
      expect(rows[0]).toEqual({ n: 1, linked: ea });
    }
  });

  it('posts it once when the second session only starts after the first has linked the voucher and not yet committed', async () => {
    const voucher = await waitingVoucher(50, 950_000);
    const seq = await nextSeq();
    const a = await session(owner);
    const ea = await entryFor(a, seq, voucher, 950_000);
    await a.query(`update petty_cash_vouchers set status = 'posted', journal_entry_id = $2, approved_by = $3, approved_at = now() where id = $1`, [voucher, ea, owner]);
    // The second writes an entry and never touches the voucher: at its commit the voucher (as it can see it) does not point at it.
    const b = await session(owner);
    await entryFor(b, seq + 1, voucher, 950_000);
    expect(await settle(b, Promise.resolve())).toBe('23514');
    expect(await settle(a, Promise.resolve())).toBe('posted');
    expect((await db.pool.query(`select count(*)::int as n from journal_entries where company_id = $1 and source_id = $2`, [companyId, voucher])).rows[0]).toEqual({ n: 1 });
  });

  it('reverses an entry once when two reversals of it are written at the same moment', async () => {
    const voucher = (await db.pool.query<{ id: string; e: string }>(`select id, journal_entry_id as e from petty_cash_vouchers where company_id = $1 and status = 'posted' order by number limit 1`, [companyId])).rows[0]!;
    const seq = await nextSeq();
    const mirror: [string, number, number][] = (await db.pool.query<{ a: string; d: string; c: string }>(`select account_code as a, debit_minor::text as d, credit_minor::text as c from journal_lines where entry_id = $1 order by line_no`, [voucher.e]))
      .rows.map((r) => [r.a, Number(r.c), Number(r.d)]);
    const [a, b] = [await session(owner), await session(owner)];
    const voidIt = `update petty_cash_vouchers set status = 'void', voided_by = $2, voided_at = now(), void_reason = 'Entered twice', void_entry_id = $3 where id = $1`;
    const run = async (c: pg.PoolClient, s: number) => {
      const e = await entryFor(c, s, randomUUID(), 0, { type: 'reversal', reversalOf: voucher.e, lines: mirror });
      await c.query(voidIt, [voucher.id, owner, e]);
    };
    // The second insert waits on the first's claim to the entry (0001's one-reversal index) and loses.
    await run(a, seq);
    const second = held(run(b, seq + 1));
    await waiting();
    const outcomes = [await settle(a, Promise.resolve()), await settle(b, second)].sort();
    expect(outcomes).toEqual(['23505', 'posted']);
    expect((await db.pool.query(`select count(*)::int as n from journal_entries where reversal_of = $1`, [voucher.e])).rows[0]).toEqual({ n: 1 });
  });

  // The period lock and a posting at the same moment. 0001 reads the lock as an entry is written;
  // a transaction that wrote its entry and stayed open could otherwise commit after the books were
  // locked over it. Postings hold the company's period shared until they end, and locking takes it alone.
  const journal = async (c: pg.PoolClient, seq: number, date: string) => {
    const e = randomUUID();
    await c.query(
      `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, $3, $4, 'by hand', 'journal', $5, $6)`,
      [e, companyId, seq, date, randomUUID(), writer]);
    await c.query(`insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '6100', 1000, 0), ($1, $2, 2, '6900', 0, 1000)`, [e, companyId]);
    return e;
  };
  const lock = `insert into period_locks (company_id, locked_through, locked_by) values ($1, $2, $3)
                on conflict (company_id) do update set locked_through = excluded.locked_through, locked_by = excluded.locked_by, locked_at = now()`;
  const lockedThrough = async () => (await db.pool.query<{ d: string | null }>(`select (select locked_through::text from period_locks where company_id = $1) as d`, [companyId])).rows[0]!.d;

  it('locks the books only once a posting under way has finished, whether or not its check was run early', async () => {
    for (const [early, date, through] of [[false, '2026-10-15', '2026-10-31'], [true, '2026-11-15', '2026-11-30']] as const) {
      const a = await session(writer);
      const e = await journal(a, await nextSeq(), date);
      if (early) await a.query(`set constraints all immediate`);
      // The owner locks the month the open transaction has posted into: it waits for that transaction.
      const o = await session(owner);
      const locking = held(o.query(lock, [companyId, through, owner]));
      await waiting();
      expect(await lockedThrough()).not.toBe(through);
      expect(await settle(a, Promise.resolve())).toBe('posted');
      expect(await settle(o, locking)).toBe('posted');
      // The entry was in the books before they were locked, not after.
      const { rows } = await db.pool.query<{ before: boolean }>(
        `select e.posted_at < l.locked_at as before from journal_entries e, period_locks l where e.id = $1 and l.company_id = e.company_id`, [e]);
      expect([await lockedThrough(), rows[0]!.before]).toEqual([through, true]);
    }
  });

  it('refuses a posting that was written while the books were being locked over its date', async () => {
    const o = await session(owner);
    await o.query(lock, [companyId, '2026-12-05', owner]);
    // Not committed yet: as the posting sees it, the books are open through 5 December. It waits, then reads the lock again.
    const a = await session(writer);
    const seq = await nextSeq();
    const posting = held(journal(a, seq, '2026-12-03'));
    await waiting();
    expect(await settle(o, Promise.resolve())).toBe('posted');
    expect(await settle(a, posting)).toBe('P0003');
    expect((await db.pool.query(`select count(*)::int as n from journal_entries where company_id = $1 and entry_date <= '2026-12-05' and seq >= $2`, [companyId, seq])).rows[0]).toEqual({ n: 0 });
    // A posting dated after the lock goes through, and two postings never wait for each other.
    const [b, c] = [await session(writer), await session(writer)];
    const s2 = await nextSeq();
    await journal(b, s2, '2026-12-08');
    await journal(c, s2 + 1, '2026-12-08');
    expect([await settle(b, Promise.resolve()), await settle(c, Promise.resolve())]).toEqual(['posted', 'posted']);
  });

  // The fix check of pull request 59, M2 (also on main before it). The posting reads the lock after taking the
  // period key, but a REPEATABLE READ or SERIALIZABLE session reads its old snapshot: one begun before the
  // books were locked posted into the locked month. Postings by the app's role are read committed, like the API's.
  it('refuses a posting from a session that began, at another isolation level, before the books were locked', async () => {
    for (const level of ['repeatable read', 'serializable']) {
      const a = await db.pool.connect();
      await a.query(`begin isolation level ${level}`);
      await a.query('set local role axyon_app');
      await a.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, writer]);
      await a.query('select count(*) from period_locks'); // its snapshot is taken here, with the books open past 5 December
      const before = await lockedThrough();
      // The owner locks one day further, and commits.
      const through = level === 'serializable' ? '2026-12-07' : '2026-12-06';
      const o = await session(owner);
      await o.query(lock, [companyId, through, owner]);
      expect(await settle(o, Promise.resolve())).toBe('posted');
      expect([before! < through, await lockedThrough()]).toEqual([true, through]);
      // The old session posts into the day just locked.
      const seq = await nextSeq();
      expect(await settle(a, journal(a, seq, through)), level).toBe('25001');
      expect((await db.pool.query(`select count(*)::int as n from journal_entries where company_id = $1 and seq >= $2 and entry_date <= $3`, [companyId, seq, through])).rows[0]).toEqual({ n: 0 });
    }
    // Read committed, begun before a lock and posting after it, is refused by the lock itself, as before.
    const a = await session(writer);
    await a.query('select count(*) from period_locks');
    const o = await session(owner);
    await o.query(lock, [companyId, '2026-12-08', owner]);
    expect(await settle(o, Promise.resolve())).toBe('posted');
    expect(await settle(a, journal(a, await nextSeq(), '2026-12-08'))).toBe('P0003');
  });
});
