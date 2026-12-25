import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { totp } from '../src/security/totp.js';
import { arriveHeldPayment, confirmArrival, planConfirmation } from '../src/services/inbox.js';
import { decideAsk, withdrawAsk } from '../src/services/inbox-other.js';
import { planUndo, undoArrival } from '../src/services/inbox-undo.js';
import { createCreditNote, recordReceipt } from '../src/services/invoicing.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { lockPeriod } from '../src/services/reports.js';
import { approvePayout, recordPayout } from '../src/services/settlements.js';
import { makeRaceDb, RACE_PG_URL, raceNowMs, type RaceDb } from './race-kit.js';
import { registerForVat } from './vat-kit.js';

// Undo and approval with two people at once, on real connections (the plan's races R13, R1b, N7, N9).
// Runs only against a real PostgreSQL (race-kit.ts); skipped on the embedded database.

describe.skipIf(!RACE_PG_URL)('undo and approval at the same moment, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let owner: string;
  let accountant: string;
  let bank: string;
  let invoice: (net?: number) => Promise<{ id: string }>;
  let n = 0;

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
    const s = await req('POST', '/v1/signup', { companyName: 'Undo Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@undorace.co.ke', password: 'Nairobi rains in November' });
    await registerForVat(db.pool, s.body.companyId);
    await req('POST', '/v1/auth/login', { email: 'ian@undorace.co.ke', password: 'Nairobi rains in November' });
    const setup = await req('POST', '/v1/auth/mfa/setup', {});
    await req('POST', '/v1/auth/mfa/verify', { code: totp(setup.secret, raceNowMs) });
    companyId = s.companyId;
    owner = s.userId;
    const base = `/v1/companies/${companyId}`;
    accountant = (await db.pool.query(`insert into users (email, display_name) values ('faith@undorace.co.ke', 'Faith Wambui') returning id`)).rows[0].id;
    await db.pool.query(`insert into memberships (company_id, user_id, role_id, status) select $1, $2, id, 'active' from roles where company_id = $1 and name = 'Accountant'`, [companyId, accountant]);
    bank = (await db.pool.query(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [companyId])).rows[0].id;
    const clientId = (await req('POST', `${base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).id;
    invoice = (net = 100_000) => req('POST', `${base}/invoices`, { clientId, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: net, vat: 'standard', account: '4010' }] });
    return () => app.close();
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  const run = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>, who = owner) => db.deps.db.run('axyon_app', { companyId, userId: who }, async (sql) => fn(sql, await loadActor(sql, companyId, who)));
  const system = <T>(fn: (sql: Sql) => Promise<T>) => db.deps.db.run('axyon_app', { companyId }, fn);
  const sum = (work: Promise<unknown>[]) => Promise.allSettled(work).then((all) => all.map((r) => (r.status === 'fulfilled' ? 'done' : (r.reason as { code?: string }).code ?? String(r.reason))));
  const one = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await db.pool.query(text, params)).rows[0] as T;
  const DECIDED = `confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex')`;

  /** An online payment a person has put against this invoice. */
  async function decided(invoiceId: string, cents: number, provider: 'mpesa' | 'paystack' = 'mpesa', body?: object) {
    n += 1;
    const detail = provider === 'mpesa' ? { reason: 'amount differs', callbackAmount: cents / 100 } : { paystack: { currency: 'KES', amount: cents, domain: 'live', expected: cents + 100, expectedDomain: 'live' } };
    const { rows } = await db.pool.query(
      `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, checkout_id, provider_reference, detail) values ($1, $2, $3, $4, $5, 'needs_review', $6, $7, $8::jsonb) returning id`,
      [companyId, invoiceId, provider, `AXUrace${String(n).padStart(6, '0')}`, cents, provider === 'mpesa' ? `ws_CO_URACE${n}` : null, provider === 'mpesa' ? `SKURC${String(n).padStart(5, '0')}` : null, JSON.stringify(detail)]);
    if (provider === 'paystack') await db.pool.query(`insert into paystack_figures (company_id, attempt_id, provider_id, amount_minor, fee_minor) values ($1, $2, $3, $4, 870)`, [companyId, rows[0].id, `T${n}`, cents]);
    const arrival = (await system((sql) => arriveHeldPayment(sql, db.deps, rows[0].id)))!;
    await confirm(arrival, body ?? { outcome: 'invoices', invoiceIds: [invoiceId] });
    return arrival;
  }
  const confirm = async (arrival: string, body: object, who = owner) => {
    const { stamp } = await run((sql, actor) => planConfirmation(sql, db.deps, actor, arrival, body), who);
    return run((sql, actor) => confirmArrival(sql, db.deps, actor, arrival, { ...body, stamp, requestKey: randomUUID() }), who);
  };
  const undo = (arrival: string, stamp: string) => run((sql, actor) => undoArrival(sql, db.deps, actor, arrival, { reason: 'Wrong invoice', stamp }));
  const stampFor = async (arrival: string) => (await run((sql, actor) => planUndo(sql, actor, arrival))).stamp;
  const state = async (arrival: string) => (await one<{ state: string }>(`select state from arrivals where id = $1`, [arrival])).state;
  /** What the invoice says and what its live parts say, and the ledger with them. */
  const agrees = async (invoiceId: string) => {
    const r = await one<{ status: string; owed: number; ledger: number }>(
      `select i.status, (i.gross_minor - i.credited_minor - coalesce((select sum(amount_minor + withheld_income_tax_minor + withheld_vat_minor) from receipts where invoice_id = i.id and reversed_at is null), 0))::int as owed,
              (select coalesce(sum(l.debit_minor - l.credit_minor), 0)::int from journal_lines l join journal_entries e on e.id = l.entry_id where e.document_id = i.id::text and l.account_code = '1100') as ledger
         from invoices i where i.id = $1`, [invoiceId]);
    expect(r.owed).toBeGreaterThanOrEqual(0);
    expect(r.owed === 0).toBe(r.status === 'paid' || r.status === 'credited');
    return r;
  };
  /** A line of the bank's statement, and somebody's ask about it. */
  async function asked(amount = 5_000, on = '2026-12-08') {
    n += 1;
    const id = randomUUID();
    await system(async (sql) => {
      await sql.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, $3, $4, $5, 'to_confirm', 'statement')`, [id, companyId, bank, amount, on]);
      await sql.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1, $2, $3, $4, 'statement')`, [companyId, id, `bank:${bank}`, `RACEST${n}`]);
      await sql.query(`insert into arrival_evidence (company_id, arrival_id, kind, rank) values ($1, $2, 'statement', 2)`, [companyId, id]);
    });
    const body = { outcome: 'other', reason: 'director', words: 'From Ian, for the rent' };
    await confirm(id, body, accountant);
    expect(await state(id)).toBe('awaiting_approval');
    return { id, askId: (await one<{ id: string }>(`select id from arrival_decisions where arrival_id = $1 and kind = 'asked'`, [id])).id };
  }
  const answer = (a: { id: string; askId: string }, approve: boolean) => run((sql, actor) => decideAsk(sql, db.deps, actor, a.id, { approve, askId: a.askId, note: 'As agreed', requestKey: randomUUID() }));

  it('R1b: two undos at once: one is done, by the API and by SQL', async () => {
    const inv = await invoice();
    const a = await decided(inv.id, 116_000);
    const stamp = await stampFor(a);
    expect((await sum([undo(a, stamp), undo(a, stamp), undo(a, stamp)])).sort()).toEqual(['NOT_DECIDED', 'NOT_DECIDED', 'done']);
    expect(await one(`select count(*)::int as n from journal_entries where source_type = 'reversal' and document_id = $1`, [inv.id])).toEqual({ n: 1 });
    expect(await agrees(inv.id)).toMatchObject({ status: 'issued', owed: 116_000 });
    // The row and the move with nothing reversed, twice: neither is kept.
    const b = await decided(inv.id, 5_000, 'mpesa', { outcome: 'client_credit' });
    const row = () => run(async (sql) => {
      await sql.query(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) select $1, $2, 'undone', id, 'By hand', $3 from arrival_decisions where arrival_id = $2 and kind = 'confirmed'`, [companyId, b, owner]);
      await sql.query(`update arrivals set state = 'to_confirm' where id = $1`, [b]);
    });
    expect((await sum([row(), row()])).filter((x) => x === 'done')).toEqual([]);
    expect(await state(b)).toBe('confirmed');
  });

  it('R13: undone while the invoice takes another payment, or a credit note: the books and the invoice agree', async () => {
    for (let i = 0; i < 3; i++) {
      const inv = await invoice();
      const a = await decided(inv.id, 58_000);
      const stamp = await stampFor(a);
      const r = await sum([undo(a, stamp), run((sql, actor) => recordReceipt(sql, db.deps, actor, inv.id, { date: '2026-12-10', channel: 'bank', amount: 58_000, reference: `RACEBANK${i}`, requestKey: randomUUID() }))]);
      expect(r[1]).toBe('done');
      expect(await agrees(inv.id)).toMatchObject({ owed: r[0] === 'done' ? 58_000 : 0 });
      const inv2 = await invoice();
      const b = await decided(inv2.id, 58_000);
      const s2 = await stampFor(b);
      const q = await sum([undo(b, s2), run((sql, actor) => createCreditNote(sql, db.deps, actor, inv2.id, { date: '2026-12-10', reason: 'Cancelled', full: true }))]);
      expect(q).toContain('done');
      await agrees(inv2.id);
    }
  });

  it('R1b: undone while somebody puts it elsewhere: it is in one place', async () => {
    const [x, y] = [await invoice(), await invoice()];
    const a = await decided(x.id, 116_000);
    const stamp = await stampFor(a);
    const r = await sum([undo(a, stamp), confirm(a, { outcome: 'invoices', invoiceIds: [y.id] })]);
    expect(r[0]).toBe('done');
    const [ax, ay] = [await agrees(x.id), await agrees(y.id)];
    expect(ax.owed).toBe(116_000);
    expect(ay.owed).toBe(r[1] === 'done' ? 0 : 116_000);
  });

  it('N7: two approvals, approve and decline, approve and withdraw: one answer, posted once or not at all', async () => {
    const loans = async () => (await one<{ v: number }>(`select coalesce(sum(credit_minor - debit_minor), 0)::int as v from journal_lines where account_code = '2400'`)).v;
    let was = await loans();
    const two = await asked();
    expect((await sum([answer(two, true), answer(two, true)])).sort()).toEqual(['NOTHING_WAITING', 'done']);
    expect(await loans()).toBe(was + 5_000);
    for (const other of ['decline', 'withdraw'] as const) {
      for (let i = 0; i < 3; i++) {
        was = await loans();
        const a = await asked();
        const no = other === 'decline' ? answer(a, false) : run((sql, actor) => withdrawAsk(sql, db.deps, actor, a.id, { askId: a.askId }), accountant);
        const r = await sum([answer(a, true), no]);
        expect([...r].sort()).toEqual(['NOTHING_WAITING', 'done']);
        expect([await state(a.id), await loans()]).toEqual(r[0] === 'done' ? ['confirmed', was + 5_000] : ['to_confirm', was]);
      }
    }
    // By SQL: two answers to one ask.
    const a = await asked();
    const row = (kind: string, who: string) => run(async (sql) => {
      await sql.query(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1, $2, $3, $4, 'By hand', $5)`, [companyId, a.id, kind, a.askId, who]);
      await sql.query(`update arrivals set state = 'to_confirm', ${DECIDED.replace(/gen_random_uuid\(\)|decode\(.*\)/g, 'null')} where id = $1`, [a.id]);
    }, who);
    expect((await sum([row('declined', owner), row('withdrawn', accountant)])).filter((x) => x === 'done')).toHaveLength(1);
  });

  it('N9: undone while Paystack’s payout holding it is booked: whoever is second sees the other', async () => {
    for (let i = 0; i < 4; i++) {
      const inv = await invoice();
      const a = await decided(inv.id, 58_000, 'paystack');
      const stamp = await stampFor(a);
      const payout = await run((sql, actor) => recordPayout(sql, db.deps, actor, { date: '2026-12-10', moneyAccountId: bank, amount: 57_130, payments: [a], reference: `RACE-P${i}`, requestKey: randomUUID() }));
      const work = [undo(a, stamp), run((sql, actor) => approvePayout(sql, db.deps, actor, payout.id, { note: 'Seen in the bank' }))];
      const r = await sum(i % 2 ? work : work.slice().reverse());
      expect(r.filter((x) => x === 'done'), r.join()).toHaveLength(1);
      const booked = (await one<{ state: string }>(`select state from provider_settlements where id = $1`, [payout.id])).state === 'booked';
      expect([booked, await state(a)]).toEqual(booked ? [true, 'confirmed'] : [false, 'to_confirm']);
      // Paid out by now: it can still be undone, and stays in the books, parked.
      if (booked) {
        await undo(a, await stampFor(a));
        expect(await state(a)).toBe('parked');
      }
      expect((await agrees(inv.id)).owed).toBe(116_000);
    }
  });

  it('approved while the books are being locked: posted before the lock, or refused', async () => {
    const a = await asked(5_000, '2026-12-02');
    const r = await sum([answer(a, true), run((sql, actor) => lockPeriod(sql, db.deps, actor, { through: '2026-12-05' }))]);
    expect(r[1]).toBe('done');
    const entry = await one<{ on: string } | undefined>(`select e.entry_date::text as on from arrival_allocations l join journal_entries e on e.id = l.journal_entry_id where l.arrival_id = $1`, [a.id]);
    expect([r[0], entry?.on]).toEqual(r[0] === 'done' ? ['done', '2026-12-02'] : ['CHANGED_LOOK_AGAIN', undefined]);
  });
});
