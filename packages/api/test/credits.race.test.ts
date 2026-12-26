import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db.js';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { totp } from '../src/security/totp.js';
import { askRefund, decideRefund, payRefund, planCreditUse, takeBackUse, useCredit, withdrawRefund } from '../src/services/credits.js';
import { confirmArrival, planConfirmation } from '../src/services/inbox.js';
import { planUndo, undoArrival } from '../src/services/inbox-undo.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Two people at one credit at the same moment, on real connections (musts 3 and 4 of the plan's review): a
// use and a refund, two refunds, a use and an undo, a refund and an undo, through the API's own services and
// by plain SQL. Whatever wins, no more leaves a credit than it holds, and the books agree. Runs only against
// a real PostgreSQL (race-kit.ts).

describe.skipIf(!RACE_PG_URL)('one credit, two people, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let owner: string;
  let second: string;
  let clientId: string;
  let bank: string;
  let code: string;
  let invoice: () => Promise<{ id: string }>;
  let n = 0;
  // A refund is dated by the database's own clock.
  const today = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
  const one = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await db.pool.query(text, params)).rows[0] as T;
  const run = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>, who = owner) => db.deps.db.run('axyon_app', { companyId, userId: who }, async (sql) => fn(sql, await loadActor(sql, companyId, who)));
  const sum = (work: Promise<unknown>[]) => Promise.allSettled(work).then((all) => all.map((r) => (r.status === 'fulfilled' ? 'done' : (r.reason as { code?: string }).code ?? String(r.reason))));

  beforeAll(async () => {
    db = await makeRaceDb();
    db.deps.now = () => new Date();
    const app = buildApp(db.deps);
    await app.ready();
    let cookie = '';
    const req = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const res = await app.inject({ method, url: path, ...(body !== undefined ? { payload: body as object } : {}), headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
      const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
      if (set) cookie = set.value;
      return res.body ? res.json() : undefined;
    };
    const s = await req('POST', '/v1/signup', { companyName: 'Credit Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@creditrace.co.ke', password: 'Nairobi rains in November' });
    await req('POST', '/v1/auth/login', { email: 'ian@creditrace.co.ke', password: 'Nairobi rains in November' });
    const setup = await req('POST', '/v1/auth/mfa/setup', {});
    await req('POST', '/v1/auth/mfa/verify', { code: totp(setup.secret, Date.now()) });
    [companyId, owner] = [s.companyId, s.userId];
    const base = `/v1/companies/${companyId}`;
    second = (await one<{ id: string }>(`insert into users (email, display_name) values ('faith@creditrace.co.ke', 'Faith Wambui') returning id`)).id;
    await db.pool.query(`insert into memberships (company_id, user_id, role_id, status) select $1, $2, id, 'active' from roles where company_id = $1 and name = 'Owner'`, [companyId, second]);
    bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [companyId])).id;
    ({ id: clientId, code } = await req('POST', `${base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' }));
    invoice = () => req('POST', `${base}/invoices`, { clientId, issueDate: today(), termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 1_000_000, vat: 'exempt', account: '4010' }] });
    return () => app.close();
  }, 120_000);
  afterAll(async () => { await db?.close(); });

  /** A client's credit from a line of the bank's statement. No other credit is left when it is made. */
  async function credit(amount = 10_000) {
    n += 1;
    const arrival = randomUUID();
    await db.deps.db.run('axyon_app', { companyId }, async (sql) => {
      await sql.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, $3, $4, $5, 'to_confirm', 'statement')`, [arrival, companyId, bank, amount, today()]);
      await sql.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1, $2, $3, $4, 'statement')`, [companyId, arrival, `bank:${bank}`, `CRACE${n}`]);
      await sql.query(`insert into arrival_evidence (company_id, arrival_id, kind, rank) values ($1, $2, 'statement', 2)`, [companyId, arrival]);
    });
    const body = { outcome: 'client_credit', clientId };
    const { stamp } = await run((sql, actor) => planConfirmation(sql, db.deps, actor, arrival, body));
    await run((sql, actor) => confirmArrival(sql, db.deps, actor, arrival, { ...body, stamp, requestKey: randomUUID() }));
    return { arrival, id: (await one<{ id: string }>(`select id from client_credits where arrival_id = $1`, [arrival])).id };
  }
  const usePlan = (inv: string, amount: number) => run((sql, actor) => planCreditUse(sql, db.deps, actor, inv, { amount }));
  const useIt = (inv: string, amount: number, stamp: string, key = randomUUID()) => run((sql, actor) => useCredit(sql, db.deps, actor, inv, { amount, stamp, requestKey: key }));
  const askFor = (c: string, amount: number, who = owner) => run((sql, actor) => askRefund(sql, db.deps, actor, { creditId: c, amount, accountId: bank, reason: 'Paid twice', requestKey: randomUUID() }), who);
  const undoStamp = async (arrival: string) => (await run((sql, actor) => planUndo(sql, actor, arrival))).stamp;
  const undo = (arrival: string, stamp: string) => run((sql, actor) => undoArrival(sql, db.deps, actor, arrival, { reason: 'Wrong client', stamp }));

  /** The books hold for clients exactly what their credits have left, with what refunds hold; and no credit gave more than it had. */
  async function agrees() {
    const r = await one(`select (select coalesce(sum(credit_minor - debit_minor), 0) from journal_lines where company_id = $1 and account_code = '2025')::int as books,
        ((select coalesce(sum(credit_left(id)), 0) from client_credits where company_id = $1) + (select coalesce(sum(amount_minor), 0) from refunds where company_id = $1 and state in ('asked', 'approved')))::int as held,
        (select count(*) from client_credits where company_id = $1 and credit_overdrawn(id))::int as over`, [companyId]);
    expect(r.books).toBe(r.held);
    expect(r.over).toBe(0);
  }
  /** Empty the credit left over, so the next test starts from none. */
  async function clear() {
    for (const r of (await db.pool.query(`select id, asked_by from refunds where company_id = $1 and state in ('asked', 'approved')`, [companyId])).rows) await run((sql, actor) => withdrawRefund(sql, actor, r.id, {}), r.asked_by);
    const left = Number((await one<{ v: string }>(`select coalesce(sum(credit_left(id)), 0)::text as v from client_credits where company_id = $1`, [companyId])).v);
    if (left > 0) { const inv = await invoice(); await useIt(inv.id, left, (await usePlan(inv.id, left)).stamp); }
  }

  it('a use and a refund of the same credit: one of the two', async () => {
    for (let i = 0; i < 6; i++) {
      const c = await credit();
      const inv = await invoice();
      const { stamp } = await usePlan(inv.id, 10_000);
      const work = [() => useIt(inv.id, 10_000, stamp), () => askFor(c.id, 10_000)];
      const r = await sum((i % 2 ? work.reverse() : work).map((f) => f()));
      expect(r.filter((x) => x === 'done'), r.join()).toHaveLength(1);
      await agrees();
      await clear();
    }
  });

  it('two refunds of 6,000 from 10,000, and two uses: one of each two; the same request twice is one', async () => {
    const c = await credit();
    expect((await sum([askFor(c.id, 6_000), askFor(c.id, 6_000, second), askFor(c.id, 6_000)])).filter((x) => x === 'done')).toHaveLength(1);
    await agrees();
    await clear();
    await credit();
    const [a, b] = [await invoice(), await invoice()];
    const [pa, pb] = [await usePlan(a.id, 6_000), await usePlan(b.id, 6_000)];
    expect((await sum([useIt(a.id, 6_000, pa.stamp), useIt(b.id, 6_000, pb.stamp)])).filter((x) => x === 'done')).toHaveLength(1);
    await agrees();
    await clear();
    await credit();
    const inv = await invoice();
    const { stamp } = await usePlan(inv.id, 5_000);
    const key = randomUUID();
    const same = await Promise.all([1, 2, 3].map(() => useIt(inv.id, 5_000, stamp, key)));
    expect(same.filter((x) => !x.replayed)).toHaveLength(1);
    expect(new Set(same.map((x) => x.receipts.join())).size).toBe(1);
    await agrees();
    await clear();
  });

  it('a use, or a refund, while the payment is undone: one of the two, and nothing is left behind', async () => {
    for (let i = 0; i < 6; i++) {
      const c = await credit();
      const undoing = await undoStamp(c.arrival);
      const inv = await invoice();
      const { stamp } = await usePlan(inv.id, 10_000);
      const other = i < 3 ? () => useIt(inv.id, 10_000, stamp) : () => askFor(c.id, 10_000);
      const r = await sum(i % 2 ? [other(), undo(c.arrival, undoing)] : [undo(c.arrival, undoing), other()]);
      expect(r.filter((x) => x === 'done'), r.join()).toHaveLength(1);
      await agrees();
      await clear();
    }
  });

  it('a refund paid twice at once, or paid while it is withdrawn: once, or not at all', async () => {
    for (let i = 0; i < 3; i++) {
      const c = await credit();
      const r = await askFor(c.id, 10_000, owner);
      // The owner decided the money, so the other approver signs.
      await run((sql, actor) => decideRefund(sql, actor, r.id, { decision: 'approve' }), second);
      const pay = (k: number) => run((sql, actor) => payRefund(sql, db.deps, actor, r.id, { paidOn: today(), reference: `RACE${i}${k}XX` }));
      const done = await sum(i ? [pay(1), run((sql, actor) => withdrawRefund(sql, actor, r.id, {}))] : [pay(1), pay(2)]);
      expect(done.filter((x) => x === 'done'), done.join()).toHaveLength(1);
      expect((await one<{ n: number }>(`select count(*)::int as n from journal_entries where source_type = 'refund' and source_id = $1`, [r.id])).n).toBeLessThanOrEqual(1);
      await agrees();
      await clear();
    }
  });

  it('credit taken back twice at once, or beside a refund: once, and only what is there', async () => {
    const c = await credit();
    const inv = await invoice();
    const used = (await useIt(inv.id, 10_000, (await usePlan(inv.id, 10_000)).stamp)).receipts[0]!;
    const back = () => run((sql, actor) => takeBackUse(sql, db.deps, actor, used, { reason: 'Wrong invoice' }));
    expect((await sum([back(), back(), askFor(c.id, 10_001)])).filter((x) => x === 'done')).toHaveLength(1);
    await agrees();
    await clear();
  });

  // By plain SQL, as somebody whose sign-in is all they have: each looks first, and both then write.
  const both = async (first: (sql: Sql) => Promise<unknown>, then: (sql: Sql) => Promise<unknown>) => {
    let open!: () => void;
    const looked = new Promise<void>((r) => { open = r; });
    let ready = 0;
    const meet = async () => { if (++ready === 2) open(); await looked; };
    const go = (fn: (sql: Sql) => Promise<unknown>) => run(async (sql) => { await sql.query(`select credit_left(id) from client_credits`); await meet(); await fn(sql); });
    return sum([go(first), go(then)]);
  };
  const askSql = (c: string, amount: number) => (sql: Sql) => sql.query(`insert into refunds (company_id, credit_id, client_id, money_account_id, amount_minor, reason, request_key, asked_by) values ($1, $2, $3, $4, $5, 'By hand', gen_random_uuid(), $6)`, [companyId, c, clientId, bank, amount, owner]);
  const useSql = (c: string, inv: string, amount: number) => async (sql: Sql) => {
    const [receipt, request, entry] = [randomUUID(), randomUUID(), randomUUID()];
    // Its place in line first, as anyone writing to the books does.
    await sql.query(`insert into credit_use_requests (id, company_id, invoice_id, request_key, digest, asked_by) values ($1, $2, $3, gen_random_uuid(), decode(repeat('ab', 32), 'hex'), $4)`, [request, companyId, inv, owner]);
    await sql.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by) select $1, $2, max(seq) + 1, $3, 'by hand', 'credit_applied', $4, $5, $6 from journal_entries`, [entry, companyId, today(), receipt, inv, owner]);
    await sql.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, client) values ($1, $2, 1, '2025', $3, 0, $4)`, [companyId, entry, amount, code]);
    await sql.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, client) values ($1, $2, 2, '1100', 0, $3, $4)`, [companyId, entry, amount, code]);
    await sql.query(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by) values ($1, $2, $3, $4, 'credit', $5, 0, 0, 'partial', $6, $7)`, [receipt, companyId, inv, today(), amount, entry, owner]);
    await sql.query(`insert into client_credit_uses (company_id, credit_id, kind, receipt_id, amount_minor, journal_entry_id, created_by, request_id) values ($1, $2, 'applied', $3, $4, $5, $6, $7)`, [companyId, c, receipt, amount, entry, owner, request]);
    await sql.query(`update invoices set status = 'part_paid' where id = $1`, [inv]);
  };

  it('M3, by SQL: both saw it free before either wrote; two refunds, a use and a refund, two uses: one of each two', async () => {
    for (const make of [
      (c: string) => [askSql(c, 6_000), askSql(c, 6_000)], (c: string, i: string) => [useSql(c, i, 6_000), askSql(c, 6_000)],
      (c: string, i: string) => [askSql(c, 6_000), useSql(c, i, 6_000)], (c: string, i: string, j: string) => [useSql(c, i, 6_000), useSql(c, j, 6_000)],
    ]) {
      const c = await credit();
      const [i, j] = [await invoice(), await invoice()];
      const [a, b] = make(c.id, i.id, j.id) as [(sql: Sql) => Promise<unknown>, (sql: Sql) => Promise<unknown>];
      const r = await both(a, b);
      expect(r.sort(), r.join()).toEqual(['23514', 'done']);
      await agrees();
      await clear();
    }
  });

  it('M3, by SQL: a share reversed while the credit is refunded waits its turn, and is then refused', async () => {
    const c = await credit();
    const l = await one<{ id: string; e: string }>(`select id, journal_entry_id as e from arrival_allocations where credit_id = $1`, [c.id]);
    const undoSql = async (sql: Sql) => {
      await sql.query(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) select $1, $2, 'undone', (standing_decision(a)).id, 'By hand', $3 from arrivals a where a.id = $2`, [companyId, c.arrival, owner]);
      const m = randomUUID();
      await sql.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by, reversal_of) select $1, company_id, (select max(seq) + 1 from journal_entries), entry_date, 'by hand', 'reversal', $2, $3, id from journal_entries where id = $4`, [m, c.id, owner, l.e]);
      await sql.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, client) select company_id, $1, line_no, account_code, credit_minor, debit_minor, client from journal_lines where entry_id = $2 order by line_no`, [m, l.e]);
      await sql.query(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where id = $1`, [l.id, m]);
      await sql.query(`update arrivals set state = 'to_confirm' where id = $1`, [c.arrival]);
    };
    const r = await both(undoSql, askSql(c.id, 10_000));
    expect(r.filter((x) => x === 'done'), r.join()).toHaveLength(1);
    await agrees();
    await clear();
  });

  it('refuses any isolation but read committed, where one person would not see the other', async () => {
    const c = await credit();
    const inv = await invoice();
    for (const write of [askSql(c.id, 100), useSql(c.id, inv.id, 100)]) {
      const client = await db.pool.connect();
      try {
        await client.query('begin isolation level repeatable read');
        await client.query('set local role axyon_app');
        await client.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, owner]);
        await expect(write(client as unknown as Sql)).rejects.toMatchObject({ code: '25001' });
      } finally {
        await client.query('rollback');
        client.release();
      }
    }
    await clear();
  });
});
