import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readDispute, readSettled, readSettlement, type PaystackSettled, type PaystackSettlement } from '../src/payments/providers.js';
import { registerStandardJobs } from '../src/jobs.js';
import { registeredJobs, runJob } from '../src/worker.js';
import { payoutsJob, syncPayouts, workingDaysFrom } from '../src/services/settlements.js';
import { asApp, Client, line, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Gate 2, part G2-04 (migration 0046): Paystack's payouts booked from Paystack's own figures, by the
// hourly job and by hand, everything that makes one wait, and the notice of a dispute. Paystack is a
// fake throughout. Migrations run as an ordinary owner, as in production.

const LIVE = 'sk_live_abcdefghijklmnop1234'; // gitleaks:allow (made-up key)
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>> & { clientId: string; bank: string };
let a: Co;
let b: Co;
let accountant: Awaited<ReturnType<typeof member>>;
let billing: Awaited<ReturnType<typeof member>>;
let viewer: Awaited<ReturnType<typeof member>>;
let employee: Awaited<ReturnType<typeof member>>;
let txN = 5_000;

const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0]!;
const iso = () => new Date(kit.clock.ms).toISOString();
const today = () => new Date(kit.clock.ms + 3 * HOUR).toISOString().slice(0, 10);

async function company(email: string, name: string): Promise<Co> {
  const o = await onboard(kit, email, name);
  const clientId = (await o.c.post(`${o.base}/clients`, { name: `${name} client`, kraPin: 'P051400012B', email: 'pay@client.co.ke' })).body.id as string;
  expect((await o.c.put(`${o.base}/settings/payments/paystack`, { publicKey: 'pk_live_abcdefghijklmnop', secretKey: LIVE, enabled: true })).status).toBe(200);
  const bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [o.companyId])).id;
  return { ...o, clientId, bank };
}
const payInto = (co: Co, id = co.bank) => co.c.put(`${co.base}/settings/payments/payout-account`, { moneyAccountId: id });

interface Paid { arrival: string; ref: string; paystackId: string; amount: number; fee: number; receipt: string }
/** A client pays an invoice through Paystack, and Axyon records it. */
async function paid(co: Co, rate: number, fee: number): Promise<Paid> {
  const inv = (await co.c.post(`${co.base}/invoices`, { clientId: co.clientId, issueDate: today(), termsDays: 14, lines: [line('Support', rate)] })).body as { id: string; gross: number };
  const token = (await co.c.post(`${co.base}/documents/invoice/${inv.id}/link`)).body.token as string;
  const anon = new Client(kit.app);
  const ref = (await anon.post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
  const id = ++txN;
  kit.fake.paystack.set(ref, { status: 'success', reference: ref, amount: inv.gross, currency: 'KES', id, paidAt: iso(), channel: 'mobile_money', fees: fee, domain: 'live' });
  expect((await anon.post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body.status).toBe('succeeded');
  const r = await one<{ arrival: string; receipt: string }>(`select r.arrival_id as arrival, r.id as receipt from receipts r where r.invoice_id = $1`, [inv.id]);
  return { ...r, ref, paystackId: String(id), amount: inv.gross, fee };
}
const inside = (p: Paid, more: Partial<PaystackSettled> = {}): PaystackSettled => ({ id: p.paystackId, reference: p.ref, status: 'success', currency: 'KES', amount: p.amount, fees: p.fee, ...more });
let payoutN = 3_090_000;
/** Paystack reports a payout of these payments. */
function payout(parts: PaystackSettled[], more: Partial<PaystackSettlement> = {}): string {
  const id = String(++payoutN);
  const processed = parts.reduce((t, p) => t + (p.amount ?? 0), 0);
  const fees = parts.reduce((t, p) => t + (p.fees ?? 0), 0);
  kit.fake.payouts.unshift({ id, domain: 'live', status: 'success', currency: 'KES', processed, fees, amount: processed - fees, effective: processed - fees, deductions: 0, date: iso(), ...more });
  kit.fake.inside.set(id, parts);
  return id;
}
const sync = (co: Co) => syncPayouts(kit.deps, co.companyId);
const row = (id: string) => one<{ id: string; state: string; held_reason: string | null; journal_entry_id: string | null; entry_date: string | null }>(
  `select id, state, held_reason, journal_entry_id, entry_date::text as entry_date from provider_settlements where provider_id = $1`, [id]);
const linesOf = (entry: string) => all(`select account_code as code, debit_minor::int as dr, credit_minor::int as cr from journal_lines where entry_id = $1 order by line_no`, [entry]);
const entries = async (co: Co) => (await one<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1 and source_type = 'settlement'`, [co.companyId])).n;
const clearing = async (co: Co) => Number((await one<{ v: string }>(`select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = '1025'`, [co.companyId])).v);
const byHand = (who: Client, co: Co, parts: Paid[], more: Record<string, unknown> = {}) => who.post(`${co.base}/payouts`, {
  date: today(), moneyAccountId: co.bank, amount: parts.reduce((t, p) => t + p.amount - p.fee, 0), payments: parts.map((p) => p.arrival), reference: `H${++payoutN}`, requestKey: randomUUID(), ...more });
const approve = (who: Client, co: Co, id: string, note?: string) => who.post(`${co.base}/payouts/${id}/approval`, note ? { note } : {});

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-09T08:00:00Z'), {}, { ordinaryOwner: true });
  a = await company('ian@payouts.example', 'Payouts Ltd');
  b = await company('owner@other.example', 'Other Ltd');
  accountant = await member(kit, a.companyId, 'books@payouts.example', 'Accountant');
  billing = await member(kit, a.companyId, 'billing@payouts.example', 'Billing');
  viewer = await member(kit, a.companyId, 'audit@payouts.example', 'Viewer');
  employee = await member(kit, a.companyId, 'staff@payouts.example', 'Employee');
  registerStandardJobs();
}, 120_000);
afterAll(async () => {
  await kit?.close();
});
beforeEach(() => {
  kit.fake.payouts = [];
  kit.fake.inside.clear();
  kit.fake.disputes = [];
  kit.fake.perPage = 100;
  kit.fake.payoutsDown = false;
  kit.fake.asked.length = 0;
});

describe('a payout Paystack reports', () => {
  it('waits until the owner has said where Paystack pays out, then books itself', async () => {
    const p = await paid(a, 100_000, 1_740);
    const id = payout([inside(p)]);
    expect(await sync(a)).toEqual({ changed: 1, errors: 0 });
    expect(await row(id)).toMatchObject({ state: 'held', held_reason: 'no_payout_account', journal_entry_id: null });
    // The owner alone chooses, among the company's own bank and M-Pesa accounts.
    expect((await accountant.c.put(`${a.base}/settings/payments/payout-account`, { moneyAccountId: a.bank })).status).toBe(403);
    const paystackAccount = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'paystack'`, [a.companyId])).id;
    expect((await payInto(a, paystackAccount)).status).toBe(400);
    expect((await payInto(a, b.bank)).status).toBe(400);
    expect((await payInto(a)).body).toEqual({ id: a.bank, name: 'Bank' });
    expect((await a.c.get(`${a.base}/settings/payments`)).body.paystack).toMatchObject({ payoutAccountId: a.bank });
    expect(await sync(a)).toEqual({ changed: 1, errors: 0 });
    expect((await row(id)).state).toBe('booked');
  });

  it('of three payments posts one entry, from Paystack’s own figures, and marks the three', async () => {
    const parts = [await paid(a, 100_000, 1_740), await paid(a, 50_000, 870), await paid(a, 20_000, 348)];
    expect(await clearing(a)).toBe(parts.reduce((t, p) => t + p.amount, 0));
    const before = await entries(a);
    const id = payout(parts.map((p) => inside(p)));
    expect(await sync(a)).toEqual({ changed: 1, errors: 0 });
    const s = await row(id);
    expect(s).toMatchObject({ state: 'booked', entry_date: today() });
    expect(await linesOf(s.journal_entry_id!)).toEqual([
      { code: '1010', dr: 197_200 - 2_958, cr: 0 }, { code: '6320', dr: 2_958, cr: 0 }, { code: '1025', dr: 0, cr: 197_200 }]);
    const entry = await one(`select source_type, source_id, memo, approved_by from journal_entries where id = $1`, [s.journal_entry_id]);
    expect(entry).toEqual({ source_type: 'settlement', source_id: s.id, memo: `Paystack settlement ${id}`, approved_by: null });
    // Each payment, with the online attempt behind it and Paystack's fee on it.
    const held = await all(`select c.arrival_id, c.provider_id, c.fee_minor::int as fee, p.reference from settlement_charges c join payment_attempts p on p.id = c.attempt_id where c.settlement_id = $1 order by c.provider_id`, [s.id]);
    expect(held).toEqual(parts.map((p) => ({ arrival_id: p.arrival, provider_id: p.paystackId, fee: p.fee, reference: p.ref })));
    // Nothing is left with Paystack, in the books or on the list.
    expect(await clearing(a)).toBe(0);
    const list = (await a.c.get(`${a.base}/payouts`)).body;
    expect(list.holding).toMatchObject({ count: 0, amount: 0 });
    expect(list.payouts[0]).toMatchObject({ state: 'booked', reference: id, gross: 197_200, fees: 2_958, net: 194_242, account: 'Bank', payments: 3, byHand: null });
    // Seen again an hour later, and by a second run: booked once (R7).
    expect(await sync(a)).toEqual({ changed: 0, errors: 0 });
    await paid(a, 1_000, 17);
    expect(await sync(a)).toEqual({ changed: 0, errors: 0 });
    expect(await entries(a)).toBe(before + 1);
    expect(await all(`select action, actor_id, detail from audit_log where company_id = $1 and action = 'payout.booked' order by id desc limit 1`, [a.companyId]))
      .toEqual([{ action: 'payout.booked', actor_id: null, detail: { payout: id, gross: 197_200, fees: 2_958, net: 194_242 } }]);
  });

  it('is held, with nothing posted, when anything in it does not agree to the cent', async () => {
    const p = await paid(a, 100_000, 1_740);
    const q = await paid(a, 10_000, 174);
    const theirs = await paid(b, 10_000, 174);
    const before = await entries(a);
    const held = async (parts: PaystackSettled[], more: Partial<PaystackSettlement> = {}) => {
      kit.fake.payouts = [];
      const id = payout(parts, more);
      await sync(a);
      const s = await row(id);
      expect(s.journal_entry_id).toBeNull();
      return `${s.state}: ${s.held_reason}`;
    };
    const both = [inside(p), inside(q)];
    const net = p.amount + q.amount - p.fee - q.fee;
    expect(await held([...both, { id: '99', reference: 'NOTOURS99', status: 'success', currency: 'KES', amount: 500, fees: 5 }])).toBe('held: unknown_charge');
    // Another company's payment is not one Axyon holds for this one.
    expect(await held([...both, inside(theirs)])).toBe('held: unknown_charge');
    expect(await held([inside(p, { amount: p.amount - 1 }), inside(q)])).toBe('held: charge_differs');
    expect(await held([inside(p, { status: 'reversed' }), inside(q)])).toBe('held: charge_differs');
    expect(await held([inside(p, { id: q.paystackId }), inside(q)])).toBe('held: charge_differs');
    // Another fee than the one Paystack gave when it confirmed the payment.
    expect(await held([inside(p, { fees: p.fee + 1 }), inside(q)])).toBe('held: charge_differs');
    expect(await held([inside(p), inside(p)])).toBe('held: figures');
    expect(await held(both, { deductions: 5_000, effective: net - 5_000 })).toBe('held: deduction');
    // One cent out, in each figure by itself.
    expect(await held(both, { processed: p.amount + q.amount + 1 })).toBe('held: figures');
    expect(await held(both, { fees: p.fee + q.fee + 1 })).toBe('held: figures');
    expect(await held(both, { amount: net - 1 })).toBe('held: figures');
    expect(await held(both, { effective: net - 1 })).toBe('held: figures');
    expect(await held(both, { effective: null })).toBe('held: figures');
    expect(await held(both, { deductions: null })).toBe('held: figures');
    expect(await held([], { processed: 0, fees: 0, amount: 0, effective: 0 })).toBe('held: figures');
    expect(await held(both, { currency: 'USD' })).toBe('held: currency');
    // Not paid out yet, or not at all: noted, and nothing to look at.
    expect(await held(both, { status: 'pending' })).toBe('pending: null');
    expect(await held(both, { status: 'failed' })).toBe('failed: null');
    // A test payout never comes near the books.
    kit.fake.payouts = [];
    const test = payout(both, { domain: 'test' });
    await sync(a);
    expect(await row(test)).toBeUndefined();
    expect(await entries(a)).toBe(before);
    expect(await all(`select 1 from settlement_charges where arrival_id = any ($1::uuid[])`, [[p.arrival, q.arrival]])).toEqual([]);
    // Home says so to people who see money in, and to nobody else.
    const kinds = async (c: Client) => ((await c.get(`${a.base}/home`)).body.attention as { kind: string }[]).map((x) => x.kind);
    expect(await kinds(billing.c)).toContain('settlement_held');
    expect(await kinds(employee.c)).not.toContain('settlement_held');
    // The one that was pending is paid out: the same row is booked.
    kit.fake.payouts = [];
    const late = payout(both, { status: 'pending' });
    await sync(a);
    kit.fake.payouts[0]!.status = 'success';
    await sync(a);
    expect((await row(late)).state).toBe('booked');
    // The held ones that named these payments can never book them again.
    kit.fake.payouts = [];
    const again = payout(both);
    await sync(a);
    expect(await row(again)).toMatchObject({ state: 'held', held_reason: 'charge_settled' });
    await kit.pg.query(`set session_replication_role = replica`);
    await kit.pg.query(`update provider_settlements set state = 'failed', held_reason = null where company_id = $1 and state in ('held', 'pending')`, [a.companyId]);
    await kit.pg.query(`set session_replication_role = origin`);
  });

  it('reads every page, and holds one too long to read', async () => {
    const parts = [await paid(a, 10_000, 174), await paid(a, 11_000, 191), await paid(a, 12_000, 209)];
    kit.fake.perPage = 1;
    payout([inside(parts[0]!)], { status: 'failed' });
    const id = payout(parts.map((p) => inside(p)));
    await sync(a);
    expect((await row(id)).state).toBe('booked');
    expect(kit.fake.asked.filter((x) => x.startsWith(`inside:${id}`))).toEqual([1, 2, 3].map((n) => `inside:${id}#${n}`));
  });

  it('for a day the books are locked is booked today', async () => {
    const p = await paid(a, 30_000, 522);
    const id = payout([inside(p)]);
    kit.clock.ms += 3 * DAY;
    await kit.pg.query(`insert into period_locks (company_id, locked_through, locked_by) values ($1, $2, $3) on conflict (company_id) do update set locked_through = excluded.locked_through`,
      [a.companyId, new Date(kit.clock.ms - 2 * DAY).toISOString().slice(0, 10), a.userId]);
    await sync(a);
    const s = await one(`select state, settled_on::text as settled_on, entry_date::text as entry_date from provider_settlements where provider_id = $1`, [id]);
    expect(s).toEqual({ state: 'booked', settled_on: '2026-12-09', entry_date: today() });
  });

  it('that the books refuse waits, and the others go on; when Paystack is down nothing is lost', async () => {
    const p = await paid(a, 30_000, 522);
    const q = await paid(a, 31_000, 0);
    await kit.pg.query(`update accounts set is_active = false where company_id = $1 and code = '6320'`, [a.companyId]);
    const id = payout([inside(p)]);
    const noFee = payout([inside(q)]);
    kit.fake.payoutsDown = true;
    kit.clock.ms += HOUR;
    expect(await sync(a)).toMatchObject({ changed: 0, errors: 2 });
    expect(await row(id)).toBeUndefined();
    const asked = (await a.c.get(`${a.base}/payouts`)).body.asked;
    expect(asked.at).not.toBe(asked.answeredAt);
    kit.fake.payoutsDown = false;
    await sync(a);
    expect(await row(id)).toMatchObject({ state: 'held', held_reason: 'not_posted' });
    expect((await row(noFee)).state).toBe('booked');
    await kit.pg.query(`update accounts set is_active = true where company_id = $1 and code = '6320'`, [a.companyId]);
    await sync(a);
    expect((await row(id)).state).toBe('booked');
    expect((await a.c.get(`${a.base}/payouts`)).body.asked.answeredAt).toBe(iso().replace('.000Z', '+00:00'));
  });

  it('goes to the account chosen: M-Pesa, or a second bank account', async () => {
    const second = (await a.c.post(`${a.base}/money-accounts`, { kind: 'bank', name: 'Savings' })).body as { id: string; ledgerAccount: string };
    expect((await payInto(a, second.id)).status).toBe(200);
    const id = payout([inside(await paid(a, 40_000, 696))]);
    await sync(a);
    expect((await linesOf((await row(id)).journal_entry_id!))[0]).toMatchObject({ code: second.ledgerAccount, dr: 46_400 - 696 });
    await payInto(a);
  });
});

describe('the hourly job', () => {
  it('asks only for companies with live keys, once an hour, and never while online payments are off', async () => {
    expect(registeredJobs().map((j) => j.name)).toContain('payments.payouts');
    const job = { ...payoutsJob, leaseSeconds: 1200 };
    kit.clock.ms += 2 * HOUR;
    await paid(a, 1_000, 17);
    kit.fake.asked.length = 0;
    const run = await runJob(kit.deps, job, 'test');
    expect(run).toMatchObject({ outcome: 'ok', result: { companies: 2, errors: 0 } });
    expect(kit.fake.asked.some((x) => x.startsWith('payouts:'))).toBe(true);
    // Not again within the hour, whichever process asks.
    expect((await runJob(kit.deps, job, 'other')).outcome).toBe('not_due');
    const due = () => kit.pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_worker`);
      return (await tx.query<{ company_id: string }>(`select * from due_settlement_syncs($1::timestamptz, 100)`, [iso()])).rows.map((r) => r.company_id).sort();
    });
    expect(await due()).toEqual([]);
    kit.clock.ms += HOUR;
    expect(await due()).toEqual([a.companyId, b.companyId].sort());
    // Test keys: not asked.
    expect((await b.c.put(`${b.base}/settings/payments/paystack`, { publicKey: 'pk_test_abcdefghijklmnop', secretKey: 'sk_test_abcdefghijklmnop1234' })).status).toBe(200); // gitleaks:allow (made-up key)
    expect(await due()).toEqual([a.companyId]);
    kit.fake.asked.length = 0;
    expect(await sync(b)).toEqual({ changed: 0, errors: 0 });
    expect(kit.fake.asked).toEqual([]);
    await b.c.put(`${b.base}/settings/payments/paystack`, { publicKey: 'pk_live_abcdefghijklmnop', secretKey: LIVE });
    // Off on the deployment: nothing is asked of anyone.
    const off = { ...kit.deps, onlinePayments: false };
    expect((await runJob(off, job, 'test')).outcome).toBe('skipped');
    expect(kit.fake.asked).toEqual([]);
    // The worker's role reads none of the tables, and the app's role can't ask across companies.
    for (const t of ['provider_settlements', 'settlement_charges', 'payment_disputes', 'settlement_syncs', 'paystack_figures', 'payout_decisions']) {
      expect((await refusal(() => kit.pg.transaction(async (tx) => { await tx.query(`set local role axyon_worker`); await tx.query(`select * from ${t}`); })))?.code, t).toBe('42501');
    }
    expect((await refusal(() => asApp(kit, a.companyId, null, (q) => q(`select * from due_settlement_syncs(now(), 10)`))))?.code).toBe('42501');
  });
});

describe('a payout recorded by hand', () => {
  it('waits for a second person, then posts the same entry, once, and is recognised when Paystack reports the same payout', async () => {
    const parts = [await paid(a, 100_000, 1_740), await paid(a, 60_000, 1_044)];
    const n = await entries(a);
    const key = randomUUID();
    const id = 'P-SEEN-LATER';
    const r = await byHand(accountant.c, a, parts, { requestKey: key, reference: id });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    // Recorded, and not in the books: the payments are still with Paystack.
    expect(await entries(a)).toBe(n);
    expect(((await a.c.get(`${a.base}/payouts`)).body.holding.items as { id: string }[]).filter((c) => parts.some((p) => p.arrival === c.id))).toHaveLength(2);
    // Pressed twice; the key used for something else; the same payments, or the same number, again.
    expect(await byHand(accountant.c, a, parts, { requestKey: key, reference: id })).toMatchObject({ status: 200, body: { id: r.body.id, replayed: true } });
    expect((await byHand(accountant.c, a, [parts[0]!], { requestKey: key, reference: id })).body.error.code).toBe('REQUEST_KEY_USED');
    expect((await byHand(accountant.c, a, [parts[0]!])).body.error.code).toBe('WAITING_ALREADY');
    expect((await byHand(accountant.c, a, [parts[0]!], { reference: id })).body.error.code).toBe('PAYOUT_KNOWN');
    // The Accountant may not approve at all; the owner does.
    expect((await approve(accountant.c, a, r.body.id)).status).toBe(403);
    const ok = await approve(a.c, a, r.body.id);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ state: 'booked', soleSigner: false });
    expect((await approve(a.c, a, r.body.id)).body.error.code).toBe('NOT_WAITING');
    const s = await one<{ journal_entry_id: string; origin: string; created_by: string; decided_by: string }>(`select journal_entry_id, origin, created_by, decided_by from provider_settlements where id = $1`, [r.body.id]);
    expect(s).toMatchObject({ origin: 'hand', created_by: accountant.id, decided_by: a.userId });
    expect(await one(`select prepared_by, approved_by from journal_entries where id = $1`, [s.journal_entry_id])).toEqual({ prepared_by: accountant.id, approved_by: a.userId });
    expect(await linesOf(s.journal_entry_id)).toEqual([{ code: '1010', dr: 185_600 - 2_784, cr: 0 }, { code: '6320', dr: 2_784, cr: 0 }, { code: '1025', dr: 0, cr: 185_600 }]);
    expect((await byHand(accountant.c, a, [parts[0]!])).body.error.code).toBe('ALREADY_PAID_OUT');
    const mine = async () => ((await a.c.get(`${a.base}/payouts`)).body.payouts as { id: string; reference: string; byHand: string; unseen: boolean; approvedBy: string }[]).filter((p) => p.reference === id);
    expect(await mine()).toMatchObject([{ id: r.body.id, byHand: 'books', unseen: true, approvedBy: 'Ian Owner' }]);
    // Paystack lists it later, the same in every way: recognised, and not a second one.
    payout(parts.map((p) => inside(p)), { id });
    kit.fake.inside.set(id, parts.map((p) => inside(p)));
    expect(await sync(a)).toEqual({ changed: 1, errors: 0 });
    expect(await one(`select state, same_as from provider_settlements where provider_id = $1`, [id])).toEqual({ state: 'matched', same_as: r.body.id });
    expect(await entries(a)).toBe(n + 1);
    expect(await mine()).toMatchObject([{ id: r.body.id, unseen: false }]);
    // A second one from Paystack with those payments is not that payout again.
    const twice = payout(parts.map((p) => inside(p)));
    await sync(a);
    expect(await row(twice)).toMatchObject({ state: 'held', held_reason: 'charge_settled' });
  });

  it('is refused, with nothing written, when it does not agree', async () => {
    const p = await paid(a, 100_000, 1_740);
    const theirs = await paid(b, 100_000, 1_740);
    const before = [await entries(a), (await all(`select 1 from provider_settlements`)).length];
    const code = async (who: Client, parts: Paid[], more: Record<string, unknown> = {}) => (await byHand(who, a, parts, more)).body.error?.code;
    expect(await code(accountant.c, [p], { amount: p.amount - p.fee + 1 })).toBe('FIGURES_DIFFER');
    expect(await code(accountant.c, [p], { amount: 0 })).toBe('INVALID_AMOUNT');
    expect(await code(accountant.c, [p], { amount: 1.5 })).toBe('INVALID_AMOUNT');
    expect(await code(accountant.c, [])).toBe('INVALID_AMOUNT');
    expect(await code(accountant.c, [p], { payments: [] })).toBe('INVALID_PAYMENTS');
    expect(await code(accountant.c, [p], { payments: [p.arrival, p.arrival] })).toBe('INVALID_PAYMENTS');
    expect(await code(accountant.c, [p, theirs])).toBe('NOT_FOUND');
    expect(await code(accountant.c, [p], { moneyAccountId: b.bank })).toBe('INVALID_MONEY_ACCOUNT');
    expect(await code(accountant.c, [p], { requestKey: 'x' })).toBe('REQUEST_KEY');
    expect(await code(accountant.c, [p], { reference: 'FT 26/11' })).toBe('INVALID_REFERENCE');
    expect(await code(accountant.c, [p], { reference: undefined })).toBe('INVALID_REFERENCE');
    const at = (n: number) => new Date(kit.clock.ms + n * DAY).toISOString().slice(0, 10);
    expect(await code(accountant.c, [p], { date: at(1) })).toBe('FUTURE_DATE');
    expect(await code(accountant.c, [p], { date: at(-1) })).toBe('BEFORE_PAYMENT');
    await kit.pg.query(`update period_locks set locked_through = $2 where company_id = $1`, [a.companyId, today()]);
    expect(await code(accountant.c, [p])).toBe('PERIOD_LOCKED');
    await kit.pg.query(`update period_locks set locked_through = '2026-11-30' where company_id = $1`, [a.companyId]);
    for (const who of [billing, viewer, employee]) expect((await byHand(who.c, a, [p])).status).toBe(403);
    expect((await byHand(b.c, a, [p])).status).toBe(404);
    // A payment typed in by hand has no fee from Paystack: not guessed.
    const inv = (await a.c.post(`${a.base}/invoices`, { clientId: a.clientId, issueDate: today(), termsDays: 14, lines: [line('Support', 5_000)] })).body;
    const typed = await a.c.post(`${a.base}/invoices/${inv.id}/receipts`, { date: today(), channel: 'paystack', amount: 5_800, reference: 'T123456789', requestKey: randomUUID() });
    expect(typed.status, JSON.stringify(typed.body)).toBe(201);
    const arrival = (await one<{ arrival_id: string }>(`select arrival_id from receipts where id = $1`, [typed.body.receiptId])).arrival_id;
    expect(await code(accountant.c, [], { amount: 5_700, payments: [arrival] })).toBe('FEE_UNKNOWN');
    expect([await entries(a), (await all(`select 1 from provider_settlements`)).length]).toEqual(before);
    // But when Paystack reports it, under the reference typed or its own id, it is paid out like any other.
    const id = payout([{ id: '777001', reference: 't123456789', status: 'success', currency: 'KES', amount: 5_800, fees: 87 }]);
    await sync(a);
    expect((await row(id)).state).toBe('booked');
    // And then it can't be reversed: the money is in the bank.
    const receipt = (await a.c.get(`${a.base}/receipts/${typed.body.receiptId}`)).body;
    expect(receipt).toMatchObject({ reversible: { ok: false, code: 'PAID_OUT' }, paystack: { fee: 87, paidOutTo: 'Bank' } });
    expect((await a.c.post(`${a.base}/receipts/${typed.body.receiptId}/reversal`, { reason: 'typed wrongly' })).body.error.code).toBe('PAID_OUT');
    // Nor grow by paying a second invoice "from the same transfer".
    const inv2 = (await a.c.post(`${a.base}/invoices`, { clientId: a.clientId, issueDate: today(), termsDays: 14, lines: [line('Support', 5_000)] })).body;
    const grown = await a.c.post(`${a.base}/invoices/${inv2.id}/receipts`, { date: today(), channel: 'paystack', amount: 5_800, reference: 'T123456789', requestKey: randomUUID(), sameTransfer: true });
    expect(grown.body.error?.code).toBe('PAID_OUT');
  });
});

describe('the database, asked directly', () => {
  type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  const entry = async (q: Q, by: string, sid: string, o: { dr?: string; net?: number; fee?: number; gross?: number; cr?: string; approvedBy?: string | null; date?: string }) => {
    const id = randomUUID();
    await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by, approved_by) values ($1, $2, (select coalesce(max(seq), 0) + 1 from journal_entries), $3, 'x', 'settlement', $4, $5, $6)`, [id, a.companyId, o.date ?? today(), sid, by, o.approvedBy ?? null]);
    const gross = o.gross ?? (o.net ?? 0) + (o.fee ?? 0);
    await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, $3, $4, 0), ($1, $2, 2, '6320', $5, 0), ($1, $2, 3, $6, 0, $7)`, [a.companyId, id, o.dr ?? '1010', o.net, o.fee, o.cr ?? '1025', gross]);
    return id;
  };
  /**
   * A payout written by SQL as the app's role; `over` changes one thing at a time. With no person: one
   * Paystack reported. With one: recorded by them, or by `recorder`, and approved in the same transaction.
   */
  const forge = (who: string | null, p: Paid, over: { recorder?: string; origin?: string; createdBy?: string | null; decidedBy?: string; sole?: boolean; note?: string; fee?: number; amount?: number; net?: number; dr?: string; cr?: string; arrival?: string; payments?: string[]; account?: string; date?: string; entryDate?: string; noCharge?: boolean; noBook?: boolean; justRecord?: boolean; attempt?: string | null } = {}) =>
    refusal(() => asApp(kit, a.companyId, over.recorder ?? who, async (q) => {
      const sid = randomUUID();
      const recorder = over.recorder ?? who;
      const origin = over.origin ?? (who ? 'hand' : 'provider');
      const hand = origin === 'hand';
      const fee = over.fee ?? p.fee;
      const amount = over.amount ?? p.amount;
      const date = over.date ?? today();
      const net = over.net ?? amount - fee;
      const arrival = over.arrival ?? p.arrival;
      await q(`insert into provider_settlements (id, company_id, origin, provider_id, provider_status, state, settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor, payout_account_id, request_key, created_by, reference, payments)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $11, $12, $13, $14, $15, $16)`,
        [sid, a.companyId, origin, hand ? null : sid, hand ? null : 'success', hand ? 'waiting' : 'pending', date, over.entryDate ?? date, amount, fee, net, over.account ?? a.bank, hand ? randomUUID() : null,
          over.createdBy === undefined ? recorder : over.createdBy, hand ? sid : null, hand ? over.payments ?? [arrival] : null]);
      if (over.justRecord) return;
      await q(`select set_config('app.user_id', $1, true)`, [who ?? '']);
      if (!over.noCharge) {
        const attempt = over.attempt !== undefined ? over.attempt : ((await q(`select id from payment_attempts where reference = $1`, [p.ref])).rows[0]?.id ?? null);
        await q(`insert into settlement_charges (company_id, settlement_id, arrival_id, attempt_id, amount_minor, fee_minor) values ($1, $2, $3, $4, $5, $6)`, [a.companyId, sid, arrival, attempt, amount, fee]);
      }
      if (over.noBook) return;
      const sole = over.sole ?? false;
      const e = await entry(q, recorder ?? a.userId, sid, { net, fee, dr: over.dr, cr: over.cr, approvedBy: who && !sole ? who : null, date: over.entryDate ?? date });
      if (hand) await q(`update provider_settlements set state = 'booked', journal_entry_id = $2, decided_by = $3, decided_at = now(), sole_signer = $4, decision_note = $5 where id = $1`, [sid, e, over.decidedBy ?? who, sole, over.note ?? null]);
      else await q(`update provider_settlements set state = 'booked', journal_entry_id = $2 where id = $1`, [sid, e]);
    }));

  it('books nothing that the payments, the fees and the entry do not all say', async () => {
    const p = await paid(a, 100_000, 1_740);
    const theirs = await paid(b, 100_000, 1_740);
    const n = await entries(a);
    const by = { recorder: accountant.id };
    // No grant: to record one, or to approve one.
    for (const who of [billing.id, viewer.id, employee.id]) expect((await forge(who, p, { justRecord: true }))?.code).toBe('42501');
    for (const who of [billing.id, viewer.id, employee.id]) expect((await forge(who, p, by))?.code).toBe('42501');
    // In somebody else's name, as if Paystack had said it, or with nobody's.
    expect((await forge(accountant.id, p, { createdBy: a.userId }))?.code).toBe('42501');
    expect((await forge(accountant.id, p, { origin: 'provider', createdBy: null }))?.code).toBe('42501');
    expect((await forge(null, p, { origin: 'hand', createdBy: accountant.id }))?.code).toBe('42501');
    expect((await forge(null, p, by))?.code).toMatch(/42501|23514/);
    // A fee that is not Paystack's, an amount that is not the payment's, no payment at all.
    expect((await forge(a.userId, p, { ...by, fee: p.fee + 5_000 }))?.code).toBe('23514');
    expect((await forge(null, p, { fee: p.amount - 1 }))?.code).toBe('23514');
    expect((await forge(null, p, { fee: p.fee + 1, attempt: null }))?.code).toBe('23514');
    expect((await forge(a.userId, p, { ...by, attempt: null }))?.code).toBe('23514');
    expect((await forge(a.userId, p, { ...by, amount: p.amount + 100 }))?.code).toBe('23514');
    expect((await forge(a.userId, p, { ...by, noCharge: true }))?.code).toBe('23514');
    expect((await forge(null, p, { noCharge: true }))?.code).toBe('23514');
    // The same payment named twice, so that it counts double.
    expect((await forge(a.userId, p, { ...by, payments: [p.arrival, p.arrival] }))?.code).toBe('23514');
    // Payments put in and the payout never booked.
    expect((await forge(a.userId, p, { ...by, noBook: true }))?.code).toBe('23514');
    expect((await forge(null, p, { noBook: true }))?.code).toBe('23514');
    // The money sent elsewhere, or taken from another account.
    for (const dr of ['1020', '6900', '3000']) expect((await forge(a.userId, p, { ...by, dr }))?.code, dr).toBe('23514');
    for (const cr of ['1100', '1010', '4010']) expect((await forge(null, p, { cr }))?.code, cr).toBe('23514');
    // Another company's payment, or its bank account.
    expect((await forge(a.userId, p, { ...by, arrival: theirs.arrival }))?.code).toBe('23514');
    expect((await forge(a.userId, p, { ...by, account: b.bank }))?.code).toMatch(/23503|23514/);
    expect(await entries(a)).toBe(n);
    // As it should be, it goes in. Then it never changes, by anyone.
    expect(await forge(a.userId, p, by)).toBeNull();
    const s = (await one<{ id: string }>(`select settlement_id as id from settlement_charges where arrival_id = $1`, [p.arrival])).id;
    for (const who of [accountant.id, a.userId, null]) {
      expect((await refusal(() => asApp(kit, a.companyId, who, (q) => q(`update provider_settlements set net_minor = 1 where id = $1`, [s]))))?.code, String(who)).toMatch(/23514|42501/);
      expect((await refusal(() => asApp(kit, a.companyId, who, (q) => q(`update provider_settlements set state = 'held', held_reason = 'figures', journal_entry_id = null where id = $1`, [s]))))?.code).toMatch(/23514|42501/);
      for (const t of ['provider_settlements', 'settlement_charges', 'payment_disputes', 'settlement_syncs', 'paystack_figures', 'payout_decisions']) {
        expect((await refusal(() => asApp(kit, a.companyId, who, (q) => q(`delete from ${t}`))))?.code, t).toBe('42501');
        expect((await refusal(() => asApp(kit, a.companyId, who, (q) => q(`truncate ${t} cascade`))))?.code, t).toBe('42501');
      }
      expect((await refusal(() => asApp(kit, a.companyId, who, (q) => q(`update settlement_charges set fee_minor = 0`))))?.code).toBe('42501');
      expect((await refusal(() => asApp(kit, a.companyId, who, (q) => q(
        `insert into settlement_charges (company_id, settlement_id, arrival_id, amount_minor, fee_minor) values ($1, $2, $3, $4, 0) on conflict (company_id, arrival_id) do update set fee_minor = 0`, [a.companyId, s, p.arrival, p.amount]))))?.code).toBe('42501');
    }
    // One payment, one payout.
    expect((await forge(a.userId, p, by))?.code).toMatch(/23505|23514/);
    // A payment added to a payout already booked.
    const extra = await paid(a, 1_000, 17);
    expect((await refusal(() => asApp(kit, a.companyId, a.userId, (q) => q(
      `insert into settlement_charges (company_id, settlement_id, arrival_id, amount_minor, fee_minor) values ($1, $2, $3, $4, 0)`, [a.companyId, s, extra.arrival, extra.amount]))))?.code).toBe('23514');
    // The table's owner can't empty them either.
    expect(await refusal(() => kit.pg.query(`truncate settlement_charges cascade`))).not.toBeNull();
  });

  it('shows payouts to the people who see money in, and keeps what Paystack says out of people’s hands', async () => {
    const seen = async (co: string, who: string | null, t: string) => (await asApp(kit, co, who, (q) => q(`select 1 from ${t}`))).rows.length;
    for (const t of ['provider_settlements', 'settlement_charges']) {
      expect(await seen(a.companyId, billing.id, t), t).toBeGreaterThan(0);
      expect(await seen(a.companyId, employee.id, t), t).toBe(0);
      expect(await seen(b.companyId, b.userId, t), t).toBe(0);
    }
    for (const who of [a.userId, accountant.id, employee.id]) {
      expect((await refusal(() => asApp(kit, a.companyId, who, (q) => q(`insert into payment_disputes (company_id, provider_id, status, opened_at) values ($1, '1', 'pending', now())`, [a.companyId]))))?.code).toBe('42501');
      expect((await refusal(() => asApp(kit, a.companyId, who, (q) => q(`insert into settlement_syncs (company_id, asked_at) values ($1, now())`, [b.companyId]))))?.code).toBe('42501');
    }
    // Where Paystack pays out: the owner's, and never an account that isn't a bank or M-Pesa one.
    const paystackAccount = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'paystack'`, [a.companyId])).id;
    const set = (who: string, id: string) => refusal(() => asApp(kit, a.companyId, who, (q) => q(`update payment_settings set paystack_payout_account = $1`, [id])));
    expect((await set(accountant.id, a.bank))?.code).toBe('42501');
    expect((await set(a.userId, paystackAccount))?.code).toBe('23514');
    expect((await set(a.userId, b.bank))?.code).toMatch(/23514|23503/);
  });
});

describe('disputes', () => {
  const dispute = (id: string, more: object = {}) => ({ id, domain: 'live', status: 'awaiting-merchant-feedback', resolution: null, amount: 5_800, currency: 'KES', reference: null, dueAt: null, createdAt: iso(), resolvedAt: null, ...more });
  const hook = async (event: string, data: object, key = LIVE) => {
    const path = new URL((await a.c.get(`${a.base}/settings/payments`)).body.paystack.webhookUrl).pathname;
    const raw = JSON.stringify({ event, data });
    const r = await kit.app.inject({ method: 'POST', url: path, payload: raw, headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', key).update(raw).digest('hex') } });
    await kit.flush();
    return r.statusCode;
  };

  it('are shown as one line and post nothing, from what Paystack answers and never from the message', async () => {
    const p = await paid(a, 5_000, 87);
    const n = (await one<{ n: number }>(`select count(*)::int as n from journal_entries`)).n;
    kit.fake.disputes = [dispute('2867', { reference: p.ref, dueAt: '2026-12-24T09:00:00.000Z' })];
    // The message claims another amount and another state, and carries the client's email.
    const sent = { id: 2867, status: 'resolved', refund_amount: 1, customer: { email: 'wanjiku@client.example' }, transaction: { reference: p.ref } };
    expect(await hook('charge.dispute.create', sent, 'sk_live_somebodyelse000000')).toBe(401); // gitleaks:allow (made-up key)
    expect((await a.c.get(`${a.base}/payouts/glance`)).body.disputes).toEqual([]);
    expect(await hook('charge.dispute.create', sent)).toBe(200);
    const [d] = (await billing.c.get(`${a.base}/payouts/glance`)).body.disputes;
    expect(d).toMatchObject({ amount: 5_800, waitingForYou: true, dueAt: '2026-12-24T09:00:00+00:00', receiptId: p.receipt, client: 'Payouts Ltd client' });
    const event = await one<{ body: object; outcome: string }>(`select body, outcome from payment_events where event_key = 'charge.dispute.create:2867'`);
    expect(event.outcome).toBe('dispute awaiting-merchant-feedback');
    expect(JSON.stringify(event.body)).not.toContain('wanjiku');
    expect(((await billing.c.get(`${a.base}/home`)).body.attention as { kind: string }[])[0]).toMatchObject({ kind: 'payment_disputed', tone: 'critical', count: 1, amount: 5_800 });
    // Answered in Paystack: the hourly job notices without a message. Then it is settled and the line goes.
    kit.fake.disputes = [dispute('2867', { reference: p.ref, status: 'awaiting-bank-feedback' })];
    await sync(a);
    expect((await a.c.get(`${a.base}/payouts/glance`)).body.disputes).toMatchObject([{ waitingForYou: false }]);
    kit.fake.disputes = [dispute('2867', { reference: p.ref, status: 'resolved', resolution: 'declined', resolvedAt: iso() })];
    expect(await hook('charge.dispute.resolve', { id: 2867 })).toBe(200);
    expect((await a.c.get(`${a.base}/payouts/glance`)).body.disputes).toEqual([]);
    expect((await one<{ n: number }>(`select count(*)::int as n from journal_entries`)).n).toBe(n);
  });

  it('that Paystack does not know, or that belong to test mode, are not shown', async () => {
    expect(await hook('charge.dispute.create', { id: 1 })).toBe(200);
    kit.fake.disputes = [dispute('2', { domain: 'test' })];
    expect(await hook('charge.dispute.create', { id: 2 })).toBe(200);
    expect(await hook('charge.dispute.create', { id: '../../transaction' })).toBe(200);
    expect(await hook('charge.dispute.create', {})).toBe(200);
    expect((await a.c.get(`${a.base}/payouts/glance`)).body.disputes).toEqual([]);
    // Missed the message altogether: the hourly list finds it.
    kit.fake.disputes = [dispute('3')];
    await sync(a);
    expect((await a.c.get(`${a.base}/payouts/glance`)).body.disputes).toMatchObject([{ client: null, receiptId: null }]);
    expect((await employee.c.get(`${a.base}/payouts/glance`)).status).toBe(403);
  });
});

describe('reading what Paystack sends', () => {
  it('takes the documented fields, and never a guess for one that is missing or odd', () => {
    // The first settlement of the sample at https://paystack.com/docs/api/settlement/ (read 24 Dec 2026).
    const sample = { id: 3090024, domain: 'live', status: 'success', currency: 'NGN', total_amount: 995, effective_amount: 995, total_fees: 5, total_processed: 1000, deductions: null, settlement_date: '2022-11-09T00:00:00.000Z', settled_by: null };
    expect(readSettlement(sample)).toEqual({ id: '3090024', domain: 'live', status: 'success', currency: 'NGN', processed: 1000, fees: 5, amount: 995, effective: 995, deductions: 0, date: '2022-11-09T00:00:00.000Z' });
    expect(readSettlement({ ...sample, deductions: undefined, total_fees: 5.5, total_amount: -1, total_processed: '1,000' })).toMatchObject({ deductions: null, fees: null, amount: null, processed: null });
    expect(readSettlement(null)).toMatchObject({ id: '', processed: null });
    expect(readSettled({ id: 2067030515, reference: 'da8ed5u8sz6yn95', amount: 10000, fees: 390, status: 'success', currency: 'NGN' })).toMatchObject({ id: '2067030515', amount: 10000, fees: 390 });
    expect(readDispute({ id: 2867, refund_amount: null, currency: null, status: 'pending', domain: 'live', dueAt: null, createdAt: '2017-11-16T16:12:24.000Z', transaction: { reference: 'asjck8gf76zd1dr', amount: 39100, currency: 'NGN' } }))
      .toEqual({ id: '2867', domain: 'live', status: 'pending', resolution: null, amount: 39100, currency: 'NGN', reference: 'asjck8gf76zd1dr', dueAt: null, createdAt: '2017-11-16T16:12:24.000Z', resolvedAt: null });
  });
  it('counts working days over a weekend, a public holiday and a year with no list', () => {
    expect(workingDaysFrom('2026-12-10', 2)).toBe('2026-12-14'); // Thursday, past a weekend (Jamhuri Day fell on the Saturday)
    expect(workingDaysFrom('2026-12-24', 1)).toBe('2026-12-28');
    expect(workingDaysFrom('2030-01-04', 1)).toBe('2030-01-07');
    expect(workingDaysFrom('2026-12-21', -5)).toBe('2026-12-14');
  });
});
