import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { totp } from '../src/security/totp.js';
import { arriveHeldPayment, confirmArrival, planConfirmation, setAside } from '../src/services/inbox.js';
import { createCreditNote, recordReceipt } from '../src/services/invoicing.js';
import { reversePayment } from '../src/services/money-in.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { makeRaceDb, RACE_PG_URL, raceNowMs, type RaceDb } from './race-kit.js';
import { registerForVat } from './vat-kit.js';

// The inbox with two people at once, on real connections (the plan's races R1, R2, R4, R5, R10, R13, N1,
// N2, N5). Runs only against a real PostgreSQL (race-kit.ts); skipped on the embedded database.

describe.skipIf(!RACE_PG_URL)('the payments inbox at the same moment, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  let clientId: string;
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
    const s = await req('POST', '/v1/signup', { companyName: 'Inbox Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@inboxrace.co.ke', password: 'Nairobi rains in November' });
    await registerForVat(db.pool, s.body.companyId);
    await req('POST', '/v1/auth/login', { email: 'ian@inboxrace.co.ke', password: 'Nairobi rains in November' });
    const setup = await req('POST', '/v1/auth/mfa/setup', {});
    await req('POST', '/v1/auth/mfa/verify', { code: totp(setup.secret, raceNowMs) });
    ({ companyId, userId } = s);
    const base = `/v1/companies/${companyId}`;
    clientId = (await req('POST', `${base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).id;
    invoice = (net = 100_000) => req('POST', `${base}/invoices`, { clientId, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: net, vat: 'standard', account: '4010' }] });
    return () => app.close();
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  const run = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  const system = <T>(fn: (sql: Sql) => Promise<T>) => db.deps.db.run('axyon_app', { companyId }, fn);
  const sum = (work: Promise<unknown>[]) => Promise.allSettled(work).then((all) => all.map((r) => (r.status === 'fulfilled' ? 'done' : (r.reason as { code?: string }).code ?? String(r.reason))).sort());
  const one = async <T>(text: string, params: unknown[] = []) => (await db.pool.query(text, params)).rows[0] as T;

  async function attempt(invoiceId: string, cents: number, o: { code?: string; detail?: object } = {}) {
    n += 1;
    const { rows } = await db.pool.query(
      `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, checkout_id, provider_reference, detail) values ($1, $2, 'mpesa', $3, $4, 'needs_review', $5, $6, $7::jsonb) returning id`,
      [companyId, invoiceId, `AXMrace${String(n).padStart(6, '0')}`, cents, `ws_CO_RACE${n}`, o.code ?? `SKRCE${String(n).padStart(5, '0')}`, JSON.stringify(o.detail ?? { reason: 'amount differs', callbackAmount: cents / 100 })]);
    return rows[0].id as string;
  }
  const waiting = async (invoiceId: string, cents: number, o: Parameters<typeof attempt>[2] = {}) => {
    const id = await attempt(invoiceId, cents, o);
    return { attempt: id, arrival: (await system((sql) => arriveHeldPayment(sql, db.deps, id)))! };
  };
  const plan = (arrival: string, body: object) => run((sql, actor) => planConfirmation(sql, db.deps, actor, arrival, body));
  const confirm = (arrival: string, body: object, stamp: string) => run((sql, actor) => confirmArrival(sql, db.deps, actor, arrival, { ...body, stamp, requestKey: randomUUID() }));
  const type = (invoiceId: string, amount: number, reference: string, channel = 'mpesa') =>
    run((sql, actor) => recordReceipt(sql, db.deps, actor, invoiceId, { date: '2026-12-10', channel, amount, reference, requestKey: randomUUID() }));
  const DECIDED = `confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex')`;

  it('one code typed under every way of paying at once, and the online payment with it: the money is in the books once', async () => {
    const [a, b, c] = [await invoice(), await invoice(), await invoice()];
    const live = (code: string) => one<{ n: number }>(`select count(*)::int as n from receipts where reversed_at is null and regexp_replace(reference, '[^A-Z0-9]', '', 'g') = $1`, [code]);
    expect(await sum([type(a.id, 1_000, 'SKALL00001'), type(b.id, 1_000, 'sk all 00001', 'bank'), type(c.id, 1_000, 'SKALL 00001', 'wise')])).toEqual(['DUPLICATE_PAYMENT', 'DUPLICATE_PAYMENT', 'done']);
    expect(await live('SKALL00001')).toEqual({ n: 1 });
    // The prompt's money and the same code typed as a bank reference: whichever is second gives way.
    const id = await attempt(a.id, 58_000, { code: 'SKALL00002' });
    await sum([system((sql) => arriveHeldPayment(sql, db.deps, id)), type(b.id, 58_000, 'SKALL 00002', 'bank')]);
    const w = await one<{ id: string; clash: string | null }>(`select id, clash_arrival_id as clash from arrivals where attempt_id = $1`, [id]);
    const typed = (await live('SKALL00002')).n;
    expect(typed === 1 ? w.clash : w.clash === null).toBeTruthy();
    // And typed while it is being confirmed.
    const x = await waiting(a.id, 10_000, { code: 'SKALL00003' });
    const p = await plan(x.arrival, { outcome: 'client_credit' });
    const r = await sum([confirm(x.arrival, { outcome: 'client_credit' }, p.stamp), type(b.id, 10_000, 'SKALL00003', 'bank')]);
    expect(r).toContain('done');
    expect((await live('SKALL00003')).n).toBe(0);
  });

  it('R1: several people confirm one payment: one does', async () => {
    const inv = await invoice();
    const w = await waiting(inv.id, 116_000);
    const body = { outcome: 'invoices', invoiceIds: [inv.id] };
    const { stamp } = await plan(w.arrival, body);
    expect(await sum(Array.from({ length: 6 }, () => confirm(w.arrival, body, stamp)))).toEqual([...Array(5).fill('ALREADY_DECIDED'), 'done']);
    expect(await one(`select count(*)::int as n from receipts where invoice_id = $1`, [inv.id])).toEqual({ n: 1 });
  });

  it('R1 by SQL: two sessions set one aside: the second finds it decided', async () => {
    const w = await waiting((await invoice()).id, 5_000, { detail: { reason: 'paid but not confirmed in time', callbackAmount: 50 } });
    const go = () => run((sql) => sql.query(`update arrivals set state = 'set_aside', set_aside_reason = 'provider_says_not_paid', ${DECIDED} where id = $1`, [w.arrival]));
    expect(await sum([go(), go()])).toEqual(['P0027', 'done']);
  });

  it('R4: two payments for one invoice: the second is told it changed', async () => {
    const inv = await invoice();
    const [a, b] = [await waiting(inv.id, 116_000), await waiting(inv.id, 116_000)];
    const body = { outcome: 'invoices', invoiceIds: [inv.id] };
    const [pa, pb] = [await plan(a.arrival, body), await plan(b.arrival, body)];
    expect(await sum([confirm(a.arrival, body, pa.stamp), confirm(b.arrival, body, pb.stamp)])).toEqual(['ALREADY_PAID', 'done']);
  });

  it('R4 by SQL: two sessions, each holding a receipt for the same invoice: only one commits', async () => {
    const inv = await invoice();
    const bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [companyId])).id;
    const entryId = [randomUUID(), randomUUID()];
    const go = (i: 0 | 1) => run(async (sql) => {
      const [arrival, receipt, ref] = [randomUUID(), randomUUID(), `SQLR${i}`];
      await sql.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, client_id, prepared_by, confirmed_by) values ($1, $2, $3, 116000, '2026-12-10', 'confirmed', 'hand', $4, $5, $5)`, [arrival, companyId, bank, clientId, userId]);
      await sql.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) values ($1, $2, $3, $4, 'typed', $5)`, [companyId, arrival, `bank:${bank}`, ref, userId]);
      await sql.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by) values ($1, $2, (select max(seq) + 1 from journal_entries), '2026-12-10', 'by hand', 'receipt', $3, $4, $5)`, [entryId[i], companyId, receipt, inv.id, userId]);
      await sql.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '1010', 116000, 0), ($1, $2, 2, '1100', 0, 116000)`, [companyId, entryId[i]]);
      await sql.query(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, arrival_id) values ($1, $2, $3, '2026-12-10', 'bank', $4, 116000, 0, 0, 'full', $5, $6, $7)`, [receipt, companyId, inv.id, ref, entryId[i], userId, arrival]);
      await sql.query(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, receipt_id, account_code, journal_entry_id) values ($1, $2, 'invoice', 116000, $3, '1100', $4)`, [companyId, arrival, receipt, entryId[i]]);
    });
    const r = await sum([go(0), go(1)]);
    expect(r).toContain('done');
    expect(r.filter((x) => x === 'done')).toHaveLength(1);
    expect(await one(`select sum(amount_minor)::int as paid from receipts where invoice_id = $1`, [inv.id])).toEqual({ paid: 116_000 });
  });

  it('R5: confirmed while the invoice is being credited: never both on what is owed', async () => {
    for (let i = 0; i < 4; i++) {
      const inv = await invoice();
      const w = await waiting(inv.id, 116_000);
      const body = { outcome: 'invoices', invoiceIds: [inv.id] };
      const { stamp } = await plan(w.arrival, body);
      const r = await sum([confirm(w.arrival, body, stamp), run((sql, actor) => createCreditNote(sql, db.deps, actor, inv.id, { date: '2026-12-10', reason: 'Cancelled', full: true }))]);
      expect(r.filter((x) => x === 'done')).toHaveLength(1);
      const { v } = await one<{ v: number }>(`select (i.credited_minor + coalesce((select sum(amount_minor) from receipts where invoice_id = i.id), 0))::int as v from invoices i where i.id = $1`, [inv.id]);
      expect(v).toBe(116_000);
    }
  });

  it('R2: one code typed by hand and brought by M-Pesa at once: the money is in the books once', async () => {
    for (let i = 0; i < 4; i++) {
      const inv = await invoice();
      const code = `SKBOTH000${i}`;
      const id = await attempt(inv.id, 116_000, { code });
      await sum([type(inv.id, 116_000, code), system((sql) => arriveHeldPayment(sql, db.deps, id))]);
      expect(await one(`select count(*)::int as n from arrival_refs where reference = $1 and released_at is null`, [code])).toEqual({ n: 1 });
      const a = await one<{ state: string | null; clash: string | null; attempt: string; n: number }>(
        `select a.state, a.clash_arrival_id as clash, p.status as attempt, (select count(*)::int from receipts where invoice_id = $2) as n from payment_attempts p left join arrivals a on a.attempt_id = p.id where p.id = $1`, [id, inv.id]);
      // The typing came first and closed the held payment, or the online one names it; or the online one was
      // first, and the typing confirmed it, or was told of it. Never two in the books, never one unseen.
      if (a.state === null) expect([a.attempt, a.n]).toEqual(['resolved', 1]);
      else if (a.state === 'confirmed') expect([a.clash, a.n]).toEqual([null, 1]);
      else expect(a.n).toBe(a.clash ? 1 : 0);
    }
  });

  it('R13, M4: the wrong payment is reversed, called the same, and typed again, all at once', async () => {
    for (let i = 0; i < 4; i++) {
      const inv = await invoice(300_000);
      const code = `SKHAND00${i}`;
      const t = await type(inv.id, 50_000, code);
      const w = await waiting(inv.id, 50_000, { code });
      const same = await plan(w.arrival, { outcome: 'same_payment' });
      const r = await sum([run((sql, actor) => reversePayment(sql, db.deps, actor, t.receiptId, { reason: 'Typed wrongly' })), confirm(w.arrival, { outcome: 'same_payment' }, same.stamp), type(inv.id, 50_000, code)]);
      expect(r).toContain('done');
      // Whatever came first: the code is held once, and the money counted at most once.
      expect(await one(`select count(*)::int as n from arrival_refs where reference = $1 and released_at is null`, [code])).toEqual({ n: 1 });
      const { live } = await one<{ live: number }>(`select count(*)::int as live from receipts where invoice_id = $1 and reversed_at is null`, [inv.id]);
      expect(live).toBeLessThanOrEqual(1);
      const s = await one<{ state: string; t: string }>(`select w.state, t.state as t from arrivals w, arrivals t where w.id = $1 and t.id = $2`, [w.arrival, t.arrivalId]);
      if (s.state === 'set_aside') expect(s.t).toBe('confirmed');
    }
  });

  it('N1: one held payment, asked about by the webhook and the worker at once, waits once', async () => {
    const id = await attempt((await invoice()).id, 7_000);
    const made = await Promise.all(Array.from({ length: 5 }, () => system((sql) => arriveHeldPayment(sql, db.deps, id))));
    expect(new Set(made).size).toBe(1);
    expect(await one(`select count(*)::int as n from arrivals where attempt_id = $1`, [id])).toEqual({ n: 1 });
  });

  it('N2: confirmed and set aside at once: one of the two', async () => {
    const inv = await invoice();
    const w = await waiting(inv.id, 5_000, { detail: { reason: 'paid but not confirmed in time', callbackAmount: 50 } });
    const { stamp } = await plan(w.arrival, { outcome: 'client_credit' });
    const r = await sum([
      run((sql, actor) => confirmArrival(sql, db.deps, actor, w.arrival, { outcome: 'client_credit', stamp, requestKey: randomUUID(), checked: true })),
      run((sql, actor) => setAside(sql, db.deps, actor, w.attempt, { reason: 'provider_says_not_paid' }))]);
    expect(r.filter((x) => x === 'done')).toHaveLength(1);
    expect(r.some((x) => x === 'ALREADY_DECIDED' || x === 'NOT_WAITING')).toBe(true);
  });

  it('N5: two real payments are never both folded into one typed by hand, by the API or by SQL', async () => {
    const inv = await invoice(900_000);
    const t = await type(inv.id, 40_000, 'SKFOLD0001');
    const [a, b] = [await waiting(inv.id, 40_000), await waiting(inv.id, 40_000)];
    const body = { outcome: 'same_payment', sameAs: t.arrivalId };
    const [pa, pb] = [await plan(a.arrival, body), await plan(b.arrival, body)];
    expect((await sum([confirm(a.arrival, body, pa.stamp), confirm(b.arrival, body, pb.stamp)])).filter((x) => x === 'done')).toHaveLength(1);
    const t2 = await type(inv.id, 41_000, 'SKFOLD0002');
    const [c, d] = [await waiting(inv.id, 41_000), await waiting(inv.id, 41_000)];
    const fold = (id: string) => run((sql) => sql.query(`update arrivals set state = 'set_aside', set_aside_reason = 'duplicate_of', duplicate_of = $2, ${DECIDED} where id = $1`, [id, t2.arrivalId]));
    expect(await sum([fold(c.arrival), fold(d.arrival)])).toEqual(['P0027', 'done']);
  });

  it('R10: a credit is not used beyond itself by two sessions; and an old snapshot decides nothing (N6)', async () => {
    // In this part only the transaction that makes a credit uses it, so the sum can't be raced; a session
    // that reads as of earlier is refused outright.
    const w = await waiting((await invoice()).id, 5_000);
    const old = db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => {
      await sql.query(`set transaction isolation level repeatable read`);
      await sql.query(`update arrivals set updated_at = now() where id = $1`, [w.arrival]);
    });
    expect(await sum([old])).not.toEqual(['done']);
  });

  it('R20: every entry keeps its own sequence number', async () => {
    const inv = await invoice(2_000_000);
    const all = await Promise.all(Array.from({ length: 6 }, () => waiting(inv.id, 10_000)));
    const body = { outcome: 'client_credit' };
    const plans = await Promise.all(all.map((w) => plan(w.arrival, body)));
    expect(await sum(all.map((w, i) => confirm(w.arrival, body, plans[i]!.stamp)))).toEqual(Array(6).fill('done'));
    expect(await one(`select count(*) = count(distinct seq) as ok from journal_entries where company_id = $1`, [companyId])).toEqual({ ok: true });
  });

  // Pull request 73 books Paystack's payouts; until its service is on this branch there is nothing to race.
  const payouts = fileURLToPath(new URL('../src/services/settlements.ts', import.meta.url));
  it.skipIf(!existsSync(payouts))('S1: a payout is recorded while its own payment is confirmed: both take the company’s lock first, so neither is stopped', async () => {
    type Record73 = (sql: Sql, deps: typeof db.deps, actor: Actor, input: object) => Promise<unknown>;
    const { recordPayout } = (await import(payouts)) as { recordPayout: Record73 };
    const bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [companyId])).id;
    for (let i = 0; i < 5; i++) {
      const inv = await invoice();
      const { rows } = await db.pool.query(
        `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, detail) values ($1, $2, 'paystack', $3, 116000, 'needs_review', '{"reason":"could not be posted","fees":1000,"paystackId":"7"}') returning id`, [companyId, inv.id, `AXPpayout000${i}`]);
      const arrival = (await system((sql) => arriveHeldPayment(sql, db.deps, rows[0].id as string)))!;
      const body = { outcome: 'invoices', invoiceIds: [inv.id] };
      const { stamp } = await plan(arrival, body);
      const [c, p] = await Promise.allSettled([
        confirm(arrival, body, stamp),
        run((sql, actor) => recordPayout(sql, db.deps, actor, { date: '2026-12-10', moneyAccountId: bank, amount: 115_000, payments: [arrival], requestKey: randomUUID() }))]);
      expect(c.status, String((c as PromiseRejectedResult).reason)).toBe('fulfilled');
      if (p.status === 'rejected') expect((p.reason as { code?: string }).code).not.toMatch(/^40/);
    }
  });
});
