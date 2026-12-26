import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db.js';
import { clientAddress } from '../src/security/client-address.js';
import { confirmArrival, planConfirmation } from '../src/services/inbox.js';
import { endMatch, makeMatch, noneOfThese, planMatch } from '../src/services/matches.js';
import { signUp } from '../src/services/onboarding.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { lookOver } from '../src/services/statement-links.js';
import { withdrawStatement } from '../src/services/statements.js';
import { putLine } from './inbox-kit.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Matching with two people at once, on real PostgreSQL: a line has one answer, and so has everything in
// the books, whoever is first and whichever way they come.

describe.skipIf(!RACE_PG_URL)('matching at the same moment, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  let bank: string;
  let amount = 100_000;
  const D = '2026-12-05';
  const act = <T>(fn: (sql: Sql, a: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  const said = async (work: Promise<unknown>[]) => (await Promise.allSettled(work)).map((r) => (r.status === 'fulfilled' ? 'done' : (r.reason as { code?: string }).code ?? String(r.reason)));
  const one = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await db.pool.query(text, params)).rows[0] as T;
  const line = (a: number, o: Parameters<typeof putLine>[5] = {}) => putLine((sql, params) => db.pool.query(sql, params), companyId, bank, a, D, o);
  async function entry(a: number) {
    const entryId = randomUUID();
    const c = await db.pool.connect();
    try {
      await c.query('begin');
      await c.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select $1::uuid, $2, coalesce(max(seq), 0) + 1, $3, 'By hand', 'journal', $1::uuid::text, $4 from journal_entries where company_id = $2`, [entryId, companyId, D, userId]);
      await c.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '1010', $3, $4), ($1, $2, 2, '3000', $4, $3)`, [companyId, entryId, Math.max(0, a), Math.max(0, -a)]);
      await c.query('commit');
    } finally { c.release(); }
    return { entryId, lineNo: 1 };
  }
  /** Ready to match: what was shown, and the sending of it. */
  async function ready(lineIds: string[], moves: object[]) {
    const { stamp } = await act((sql, a) => planMatch(sql, a, { lineIds, moves }));
    return (requestKey: string = randomUUID()) => act((sql, a) => makeMatch(sql, db.deps, a, { lineIds, moves, stamp, requestKey }));
  }
  const live = (l: string) => one<{ n: number; state: string }>(`select count(m.match_id)::int as n, s.state from statement_lines s left join statement_match_lines m on m.statement_line_id = s.id and m.live where s.id = $1 group by s.state`, [l]);
  const waits = async (l: string) => (await one<{ a: string; m: string }>(`select m.arrival_id as a, m.match_id as m from statement_match_lines x join statement_match_moves m on m.match_id = x.match_id where x.statement_line_id = $1 and x.live`, [l]));

  beforeAll(async () => {
    db = await makeRaceDb();
    ({ companyId, userId } = await signUp(db.deps, { companyName: 'Match Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@matchrace.example', password: 'Nairobi rains in November' }, clientAddress(undefined)));
    bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [companyId])).id;
  }, 60_000);
  afterAll(async () => { await db?.close(); });

  it('one line to two things, two lines to one thing, and one request sent four times: one match each', async () => {
    for (let i = 0; i < 4; i++) {
      amount += 1;
      const l = (await line(amount)).line;
      const [a, b] = [await ready([l], [await entry(amount)]), await ready([l], [await entry(amount)])];
      expect((await said([a(), b()])).filter((x) => x === 'done')).toHaveLength(1);
      expect(await live(l)).toEqual({ n: 1, state: 'matched' });

      amount += 1;
      const e = await entry(amount);
      const [l1, l2] = [(await line(amount)).line, (await line(amount)).line];
      const [c, d] = [await ready([l1], [e]), await ready([l2], [e])];
      expect((await said([c(), d()])).filter((x) => x === 'done')).toHaveLength(1);
      expect(await one(`select count(*)::int as n from statement_match_moves where journal_entry_id = $1 and live`, [e.entryId])).toEqual({ n: 1 });

      amount += 1;
      const l3 = (await line(amount)).line;
      const f = await ready([l3], [await entry(amount)]);
      const key = randomUUID();
      const all = await Promise.all([f(key), f(key), f(key), f(key)]);
      expect(new Set(all.map((x) => x.matchId)).size).toBe(1);
      expect(all.filter((x) => !x.replayed)).toHaveLength(1);
    }
  });

  it('looked over by three at once: each line makes one payment', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 5; i++) lines.push((await line(++amount)).line);
    const made = await Promise.all([1, 2, 3].map(() => lookOver(db.deps, companyId, bank)));
    expect(made.reduce((t, n) => t + n, 0)).toBeGreaterThanOrEqual(5);
    for (const l of lines) expect(await live(l)).toEqual({ n: 1, state: 'matched' });
    expect(await one(`select count(*)::int as n from arrivals where company_id = $1 and origin = 'statement' group by amount_minor having count(*) > 1`, [companyId])).toBeUndefined();
  });

  it('linked by Axyon while somebody matches the same line, or the same payment, by hand: one match, whoever is first', async () => {
    for (let i = 0; i < 6; i++) {
      amount += 1;
      const code = `FTRACE${String(i).padStart(4, '0')}`;
      const e = await entry(-amount);
      // A petty cash top-up holds the bank's reference: what Axyon links by.
      const c = await db.pool.connect();
      try {
        await c.query('begin');
        await c.query('set local session_replication_role = replica');
        await c.query(`insert into petty_cash_topups (company_id, box_id, topup_date, channel, reference, amount_minor, journal_entry_id, created_by) values ($1, $2, $3, 'bank', $4, $5, $6, $7)`, [companyId, randomUUID(), D, code, amount, e.entryId, userId]);
        await c.query('commit');
      } finally { c.release(); }
      const [l, l2] = [(await line(-amount, { bankId: code })).line, (await line(-amount, { bankId: null })).line];
      const byHand = await ready([i % 2 ? l : l2], [e]);
      await Promise.allSettled([lookOver(db.deps, companyId, bank), byHand(), lookOver(db.deps, companyId, bank)]);
      expect(await one(`select count(*)::int as n from statement_match_moves where journal_entry_id = $1 and live`, [e.entryId])).toEqual({ n: 1 });
      expect((await live(l)).n + (await live(l2)).n).toBe(1);
    }
    amount += 1;
    expect(await one(`select count(*)::int as n from statement_matches where door = 'reference' and made_by is not null`)).toEqual({ n: 0 });
  });

  it('confirmed while its line is matched to what the books hold: one or the other, never both', async () => {
    for (let i = 0; i < 6; i++) {
      amount += 1;
      const l = (await line(amount)).line;
      await lookOver(db.deps, companyId, bank);
      const { a } = await waits(l);
      const body = { outcome: 'other', reason: 'interest', words: 'Interest for November' };
      const { stamp } = await act((sql, x) => planConfirmation(sql, db.deps, x, a, body));
      const match = await ready([l], [await entry(amount)]);
      const confirm = () => act((sql, x) => confirmArrival(sql, db.deps, x, a, { ...body, stamp, requestKey: randomUUID() }));
      // The entry is in the books now, so confirming is refused whoever is first: the match is made.
      expect(await said(i % 2 ? [match(), confirm()] : [confirm(), match()])).toEqual(expect.arrayContaining(['done', expect.stringMatching(/ALREADY_DECIDED|MAY_BE_RECORDED/)]));
      expect(await one(`select state, set_aside_reason as why from arrivals where id = $1`, [a])).toEqual({ state: 'set_aside', why: 'matched_elsewhere' });
      expect(await live(l)).toEqual({ n: 1, state: 'matched' });
    }
  });

  it('withdrawn while it is matched, and while its payment is said to be another: never a match on a line that is gone', async () => {
    for (let i = 0; i < 6; i++) {
      amount += 1;
      const s = await line(amount);
      const match = await ready([s.line], [await entry(amount)]);
      const withdraw = () => act((sql, a) => withdrawStatement(sql, db.deps, a, s.import, { reason: 'A race test' }));
      const [m, w] = await said([match(), withdraw()]);
      expect([m, w].filter((x) => x === 'done')).toHaveLength(1);
      expect(await live(s.line)).toEqual(m === 'done' ? { n: 1, state: 'matched' } : { n: 0, state: 'withdrawn' });

      amount += 1;
      const t = await line(amount);
      await lookOver(db.deps, companyId, bank);
      const [n1, w1] = await said([act((sql, a) => noneOfThese(sql, db.deps, a, t.line)), act((sql, a) => withdrawStatement(sql, db.deps, a, t.import, { reason: 'A race test' }))]);
      expect(w1).toBe('done');
      expect(n1).toMatch(/done|LINE_TAKEN/);
      expect(await live(t.line)).toEqual({ n: 0, state: 'withdrawn' });
      expect(await one(`select count(*)::int as n from arrivals where amount_minor = $1 and state = 'to_confirm'`, [amount])).toEqual({ n: 0 });
    }
  });

  it('reversed by SQL while it is matched, and ended twice: the books and the match agree', async () => {
    for (let i = 0; i < 6; i++) {
      amount += 1;
      const [l, e] = [(await line(amount)).line, await entry(amount)];
      const match = await ready([l], [e]);
      const back = randomUUID();
      const reverse = () => act(async (sql) => {
        await sql.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, reversal_of, prepared_by) select $1::uuid, $2, max(seq) + 1, $3, 'Back', 'reversal', $1::uuid::text, $4, $5 from journal_entries where company_id = $2`, [back, companyId, D, e.entryId, userId]);
        await sql.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '1010', 0, $3), ($1, $2, 2, '3000', $3, 0)`, [companyId, back, amount]);
      });
      await said(i % 2 ? [match(), reverse()] : [reverse(), match()]);
      const both = await one<{ m: boolean; r: boolean }>(`select exists (select 1 from statement_match_moves where journal_entry_id = $1 and live) as m, exists (select 1 from journal_entries where reversal_of = $1) as r`, [e.entryId]);
      expect(both.m && both.r).toBe(false);

      amount += 1;
      const l2 = (await line(amount)).line;
      const { matchId } = await (await ready([l2], [await entry(amount)]))();
      const end = () => act((sql, a) => endMatch(sql, a, matchId, { reason: 'It was the other' }));
      expect((await said([end(), end(), end()])).sort()).toEqual(['MATCH_OVER', 'MATCH_OVER', 'done']);
      expect(await live(l2)).toEqual({ n: 0, state: 'open' });
    }
  });
});
