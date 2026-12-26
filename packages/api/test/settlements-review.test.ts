import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PaystackSettled, PaystackSettlement } from '../src/payments/providers.js';
import { syncPayouts } from '../src/services/settlements.js';
import { asApp, Client, line, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// The security review of pull request 73 (1980fb1, 24 Dec 2026): each of its proofs, turned round. P1:
// the fee Paystack gave can't be rewritten. P2 and P4: the dates and the account of a payout, held by the
// database. P3: a payout recorded by hand needs a second person, is compared with what Paystack says,
// and is flagged to the owner when Paystack never shows it. P5 and the Lows.
//
// The clock starts in June 2026 so that it can move weeks on and stay behind the real day: the database
// asks its own clock what today is.

const LIVE = 'sk_live_abcdefghijklmnop1234'; // gitleaks:allow (made-up key)
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>> & { clientId: string; bank: string; mpesa: string };
type Mem = Awaited<ReturnType<typeof member>>;
let a: Co;
let accountant: Mem;
let billing: Mem;
let viewer: Mem;
let employee: Mem;
let txN = 80_000;
let payoutN = 6_000_000;

const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0]!;
const iso = () => new Date(kit.clock.ms).toISOString();
const day = (n = 0) => new Date(kit.clock.ms + 3 * HOUR + n * DAY).toISOString().slice(0, 10);
const ledger = async (code: string) => Number((await one<{ v: string }>(`select coalesce(sum(debit_minor - credit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = $2`, [a.companyId, code])).v);
const entries = async () => (await one<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1 and source_type = 'settlement'`, [a.companyId])).n;
const sql = (who: string | null, text: string, params: unknown[] = []) => refusal(() => asApp(kit, a.companyId, who, (q) => q(text, params)));

async function company(email: string, name: string): Promise<Co> {
  const o = await onboard(kit, email, name);
  const clientId = (await o.c.post(`${o.base}/clients`, { name: `${name} client`, kraPin: 'P051400012B', email: 'pay@client.co.ke' })).body.id as string;
  expect((await o.c.put(`${o.base}/settings/payments/paystack`, { publicKey: 'pk_live_abcdefghijklmnop', secretKey: LIVE, enabled: true })).status).toBe(200);
  const of = async (kind: string) => (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = $2`, [o.companyId, kind])).id;
  const bank = await of('bank');
  expect((await o.c.put(`${o.base}/settings/payments/payout-account`, { moneyAccountId: bank })).status).toBe(200);
  return { ...o, clientId, bank, mpesa: await of('mpesa') };
}
interface Paid { arrival: string; attempt: string; ref: string; paystackId: string; amount: number; fee: number }
async function paid(co: Co, rate: number, fee: number): Promise<Paid> {
  const inv = (await co.c.post(`${co.base}/invoices`, { clientId: co.clientId, issueDate: day(), termsDays: 14, lines: [line('Support', rate)] })).body as { id: string; gross: number };
  const token = (await co.c.post(`${co.base}/documents/invoice/${inv.id}/link`)).body.token as string;
  const anon = new Client(kit.app);
  const ref = (await anon.post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
  const id = ++txN;
  kit.fake.paystack.set(ref, { status: 'success', reference: ref, amount: inv.gross, currency: 'KES', id, paidAt: iso(), channel: 'mobile_money', fees: fee, domain: 'live' });
  expect((await anon.post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body.status).toBe('succeeded');
  const r = await one<{ arrival: string; attempt: string }>(`select r.arrival_id as arrival, p.id as attempt from receipts r join payment_attempts p on p.receipt_id = r.id where r.invoice_id = $1`, [inv.id]);
  return { ...r, ref, paystackId: String(id), amount: inv.gross, fee };
}
const net = (parts: Paid[]) => parts.reduce((t, p) => t + p.amount - p.fee, 0);
const inside = (p: Paid): PaystackSettled => ({ id: p.paystackId, reference: p.ref, status: 'success', currency: 'KES', amount: p.amount, fees: p.fee });
/** Paystack reports a payout of these payments. */
function report(parts: PaystackSettled[], more: Partial<PaystackSettlement> = {}): string {
  const id = more.id ?? String(++payoutN);
  const processed = parts.reduce((t, p) => t + (p.amount ?? 0), 0);
  const fees = parts.reduce((t, p) => t + (p.fees ?? 0), 0);
  kit.fake.payouts.unshift({ id, domain: 'live', status: 'success', currency: 'KES', processed, fees, amount: processed - fees, effective: processed - fees, deductions: 0, date: iso(), ...more });
  kit.fake.inside.set(id, parts);
  return id;
}
const sync = () => syncPayouts(kit.deps, a.companyId);
const record = (who: Client, parts: Paid[], more: Record<string, unknown> = {}, co = a) => who.post(`${co.base}/payouts`, {
  date: day(), moneyAccountId: co.bank, amount: net(parts), payments: parts.map((p) => p.arrival), reference: String(++payoutN), requestKey: randomUUID(), ...more });
const approve = (who: Client, id: string, note?: string, co = a) => who.post(`${co.base}/payouts/${id}/approval`, note ? { note } : {});
const decide = (who: Client, id: string, decision: string, note = 'Checked it in Paystack') => who.post(`${a.base}/payouts/${id}/decision`, { decision, note });
/** Recorded by the Accountant and approved by the owner. */
async function byHand(parts: Paid[], more: Record<string, unknown> = {}) {
  const r = await record(accountant.c, parts, more);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const ok = await approve(a.c, r.body.id);
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return r.body.id as string;
}
const row = (id: string) => one<{ id: string; state: string; held_reason: string | null; differs: string[] | null; compared_with: string | null; same_as: string | null; provider_status: string }>(
  `select id, state, held_reason, differs, compared_with, same_as, provider_status from provider_settlements where provider_id = $1 and company_id = $2`, [id, a.companyId]);
interface Listed { compared: boolean; id: string; reference: string; state: string; reason: string | null; unseen: boolean; late: boolean; differs: string[] | null; canApprove: boolean; canTakeBack: boolean; canSaySame: boolean; canClose: boolean; canSayLookedInto: boolean; soleSigner: boolean; approvesOwn: boolean; like: { account: string; byHand: string } | null; word: { kind: string } | null }
const listed = async (id: string, who: Client = a.c) => ((await who.get(`${a.base}/payouts`)).body.payouts as Listed[]).find((p) => p.id === id)!;
const home = async (who: Client, co: Co = a) => ((await who.get(`${co.base}/home`)).body.attention as { kind: string; count: number; amount: number }[]).filter((x) => /settlement|payout/.test(x.kind));

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-06-02T08:00:00Z'), {}, { ordinaryOwner: true });
  a = await company('ian@review.example', 'Review Ltd');
  accountant = await member(kit, a.companyId, 'books@review.example', 'Accountant');
  billing = await member(kit, a.companyId, 'billing@review.example', 'Billing');
  viewer = await member(kit, a.companyId, 'audit@review.example', 'Viewer');
  employee = await member(kit, a.companyId, 'staff@review.example', 'Employee');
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

describe('H1: what Paystack said about a payment', () => {
  it('is written once, by Axyon alone, and no role changes it or the payment it is about', async () => {
    const p = await paid(a, 100_000, 1_740);
    expect(await one(`select amount_minor::int as amount, fee_minor::int as fee, provider_id from paystack_figures where attempt_id = $1`, [p.attempt])).toEqual({ amount: 116_000, fee: 1_740, provider_id: p.paystackId });
    // The reviewer's proof, by every role, the owner included, and with nobody signed in.
    for (const who of [employee.id, viewer.id, billing.id, accountant.id, a.userId]) {
      for (const set of [`detail = jsonb_set(detail, '{fees}', '50000')`, `detail = '{}'`, `status = 'failed'`, `status = 'needs_review'`, `receipt_id = null`, `provider_reference = 'X'`, `updated_at = now()`]) {
        expect((await sql(who, `update payment_attempts set ${set} where id = $1`, [p.attempt]))?.code, `${set}`).toBe('42501');
      }
      expect((await sql(who, `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, detail) select company_id, invoice_id, 'paystack', 'AXPFORGED1', amount_minor, 'succeeded', '{"fees": 50000}' from payment_attempts where id = $1`, [p.attempt]))?.code).toBe('42501');
      expect((await sql(who, `insert into paystack_figures (attempt_id, company_id, amount_minor, fee_minor) values ($1, $2, 116000, 50000)`, [p.attempt, a.companyId]))?.code).toBe('42501');
    }
    for (const who of [employee.id, accountant.id, a.userId, null]) {
      expect((await sql(who, `update paystack_figures set fee_minor = 50000`))?.code).toBe('42501');
      expect((await sql(who, `delete from paystack_figures`))?.code).toBe('42501');
      expect((await sql(who, `truncate paystack_figures`))?.code).toBe('42501');
      expect((await sql(who, `insert into paystack_figures (attempt_id, company_id, amount_minor, fee_minor) values ($1, $2, 116000, 50000) on conflict (attempt_id) do update set fee_minor = 50000`, [p.attempt, a.companyId]))?.code).toBe('42501');
    }
    // Not Axyon either, once the payment is recorded.
    expect((await sql(null, `update payment_attempts set detail = jsonb_set(detail, '{fees}', '50000') where id = $1`, [p.attempt]))?.code).toBe('23514');
    expect((await sql(null, `update payment_attempts set status = 'failed' where id = $1`, [p.attempt]))?.code).toBe('23514');
    expect((await sql(null, `insert into paystack_figures (attempt_id, company_id, amount_minor, fee_minor) values ($1, $2, 116000, 50000)`, [p.attempt, a.companyId]))?.code).toMatch(/23505|23514/);
    // Nor the table's owner: the row is append-only for everyone.
    expect(await refusal(() => kit.pg.query(`update paystack_figures set fee_minor = 50000`))).not.toBeNull();
    // Another company sees none of it; an Employee none of their own company's.
    expect((await asApp(kit, a.companyId, employee.id, (q) => q(`select 1 from paystack_figures`))).rows).toEqual([]);
    expect((await asApp(kit, a.companyId, billing.id, (q) => q(`select 1 from paystack_figures`))).rows.length).toBeGreaterThan(0);
    // So a payout with a made-up fee is refused, and the books hold what Paystack said.
    expect((await record(accountant.c, [{ ...p, fee: 50_000 }])).body.error.code).toBe('FIGURES_DIFFER');
    const fees = await ledger('6320');
    await byHand([p]);
    expect(await ledger('6320')).toBe(fees + 1_740);
  });

  it('can’t be reached through somebody else’s payment, attached by hand', async () => {
    // A payment typed in by hand has no fee. The Accountant ties it to an online payment whose fee is known.
    const online = await paid(a, 5_000, 900);
    const inv = (await a.c.post(`${a.base}/invoices`, { clientId: a.clientId, issueDate: day(), termsDays: 14, lines: [line('Support', 5_000)] })).body;
    const typed = await accountant.c.post(`${a.base}/invoices/${inv.id}/receipts`, { date: day(), channel: 'paystack', amount: 5_800, reference: 'T900000001', requestKey: randomUUID() });
    const arrival = (await one<{ id: string }>(`select arrival_id as id from receipts where id = $1`, [typed.body.receiptId])).id;
    expect((await sql(accountant.id, `insert into arrival_evidence (company_id, arrival_id, kind, rank, attempt_id) values ($1, $2, 'provider', 1, $3)`, [a.companyId, arrival, online.attempt]))?.code).toBe('42501');
    await asApp(kit, a.companyId, accountant.id, (q) => q(`insert into arrival_evidence (company_id, arrival_id, kind, rank, attempt_id, added_by) values ($1, $2, 'typed', 4, $3, $4)`, [a.companyId, arrival, online.attempt, accountant.id]));
    expect((await record(accountant.c, [{ ...online, arrival }])).body.error.code).toBe('FEE_UNKNOWN');
    await byHand([online]);
  });

  it('leaves a person the one thing they do: deal with a payment held for review, once', async () => {
    const p = await paid(a, 3_000, 52);
    await kit.pg.query(`insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, detail) select company_id, invoice_id, 'paystack', 'AXPHELD0001', 500, 'needs_review', '{"reason": "amount differs", "paystack": {"domain": "test", "expectedDomain": "live", "amount": 500, "currency": "KES"}}' from payment_attempts where id = $1`, [p.attempt]);
    const held = (await one<{ id: string }>(`select id from payment_attempts where reference = 'AXPHELD0001'`)).id;
    const set = (who: string, text: string) => sql(who, `update payment_attempts set ${text} where id = $1`, [held]);
    expect((await set(viewer.id, `status = 'dismissed'`))?.code).toBe('42501');
    expect((await set(accountant.id, `status = 'succeeded'`))?.code).toBe('42501');
    expect((await set(accountant.id, `status = 'dismissed', detail = '{}'`))?.code).toBe('42501');
    expect((await set(accountant.id, `status = 'dismissed', detail = detail || '{"fees": 9}'`))?.code).toBe('42501');
    expect((await accountant.c.post(`${a.base}/payments/review/${held}/dismiss`, { reason: 'test_payment' })).status).toBe(200);
    expect((await set(accountant.id, `status = 'resolved'`))?.code).toBe('42501');
    await byHand([p]);
  });
});

describe('H2: a payout recorded by hand needs a second person', () => {
  it('who is not whoever recorded it: in the API and by SQL, whatever their role', async () => {
    const partner = await member(kit, a.companyId, 'partner@review.example', 'Owner');
    const p = await paid(a, 20_000, 348);
    const n = await entries();
    const r = await record(partner.c, [p]);
    expect(r.status).toBe(201);
    expect(await entries()).toBe(n);
    expect(await home(a.c)).toEqual([{ kind: 'payouts_to_approve', tone: 'warning', count: 1, amount: net([p]) }]);
    // Not on the Home of whoever recorded it, nor of people who may not approve.
    expect(await home(partner.c)).toEqual([]);
    expect(await home(accountant.c)).toEqual([]);
    expect(await listed(r.body.id, partner.c)).toMatchObject({ state: 'waiting', canApprove: false, canTakeBack: true });
    expect(await listed(r.body.id)).toMatchObject({ state: 'waiting', canApprove: true, canTakeBack: false });
    expect((await approve(partner.c, r.body.id, 'It is fine')).status).toBe(403);
    for (const who of [accountant, billing, viewer, employee]) expect((await approve(who.c, r.body.id, 'It is fine')).status).toBe(403);
    // By SQL: marking it booked alone, as the only signer, in the owner's name, or with no entry.
    const book = (who: string, text: string) => sql(who, `update provider_settlements set state = 'booked', journal_entry_id = (select id from journal_entries order by seq desc limit 1), ${text} where id = $1`, [r.body.id]);
    expect((await book(partner.id, `decided_by = '${partner.id}', decided_at = now(), sole_signer = true, decision_note = 'only me'`))?.code).toBe('42501');
    expect((await book(partner.id, `decided_by = '${partner.id}', decided_at = now()`))?.code).toMatch(/42501|23514/);
    expect((await book(partner.id, `decided_by = '${a.userId}', decided_at = now()`))?.code).toBe('42501');
    expect((await book(accountant.id, `decided_by = '${accountant.id}', decided_at = now()`))?.code).toBe('42501');
    // Nor changed first, by whoever could then approve it, or by whoever recorded it: it stays as recorded.
    for (const who of [a.userId, partner.id, accountant.id]) {
      for (const text of [`net_minor = net_minor + 1`, `settled_on = settled_on - 1`, `payout_account_id = '${a.mpesa}'`, `fees_minor = 0`]) {
        expect((await sql(who, `update provider_settlements set ${text} where id = $1`, [r.body.id]))?.code, text).toBe('23514');
      }
      for (const text of [`created_by = '${accountant.id}'`, `payments = '{}'`, `reference = 'X'`]) expect((await sql(who, `update provider_settlements set ${text} where id = $1`, [r.body.id]))?.code, text).toBe('42501');
    }
    // Recorded as if it were already in the books.
    expect((await sql(partner.id, `insert into provider_settlements (company_id, origin, state, settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor, payout_account_id, reference, payments, request_key, created_by, decided_by, decided_at, journal_entry_id)
       select company_id, 'hand', 'booked', settled_on, entry_date, gross_minor, fees_minor, 0, net_minor, payout_account_id, 'X1', payments, gen_random_uuid(), created_by, '${a.userId}', now(), (select id from journal_entries limit 1) from provider_settlements where id = $1`, [r.body.id]))?.code).toBe('42501');
    // Turned down by the owner, who has to say why; the payments are free again.
    expect((await a.c.post(`${a.base}/payouts/${r.body.id}/decline`)).body.error.code).toBe('NOTE_REQUIRED');
    expect((await accountant.c.post(`${a.base}/payouts/${r.body.id}/decline`, { note: 'no' })).status).toBe(403);
    expect((await a.c.post(`${a.base}/payouts/${r.body.id}/decline`, { note: 'Wrong payments' })).status).toBe(200);
    expect((await approve(a.c, r.body.id)).body.error.code).toBe('NOT_WAITING');
    expect((await sql(a.userId, `update provider_settlements set state = 'waiting', decided_by = null, decided_at = null where id = $1`, [r.body.id]))?.code).toBe('23514');
    // The owner's own, with a partner who could approve: refused, note or not.
    const mine = await record(a.c, [p]);
    expect((await approve(a.c, mine.body.id, 'I saw it in the bank')).status).toBe(403);
    expect(await home(a.c)).toEqual([]);
    expect((await approve(partner.c, mine.body.id)).body).toMatchObject({ state: 'booked', soleSigner: false });
    // The partner leaves: from here on the owner is the only one who could.
    await kit.pg.query(`update memberships set status = 'removed' where company_id = $1 and user_id = $2`, [a.companyId, partner.id]);
  });

  it('recording is an action of its own: it brings no sight of bank statements, and keeping the bank side doesn’t bring it', async () => {
    expect((await a.c.post(`${a.base}/roles`, { name: 'Payout clerk', grants: ['payouts:create'] })).body.error.message).toMatch(/money received/);
    for (const [name, grants] of [['Payout clerk', ['payouts:create', 'payments:view']], ['Bank keeper', ['banking:view', 'banking:edit', 'statements:view', 'payments:view']]] as const) {
      expect((await a.c.post(`${a.base}/roles`, { name, grants })).status).toBe(201);
    }
    const clerk = await member(kit, a.companyId, 'clerk@review.example', 'Payout clerk');
    const keeper = await member(kit, a.companyId, 'keeper@review.example', 'Bank keeper');
    const p = await paid(a, 5_000, 87);
    expect((await record(keeper.c, [p])).status).toBe(403);
    expect((await keeper.c.get(`${a.base}/payouts`)).body).toMatchObject({ canRecord: false, accounts: [] });
    const r = await record(clerk.c, [p]);
    expect([r.status, JSON.stringify(r.body)]).toEqual([201, expect.any(String)]);
    expect((await clerk.c.get(`${a.base}/statements`)).status).toBe(403);
    // The same by SQL: a copy of it, in each one's own name.
    const copy = (who: string) => sql(who, `insert into provider_settlements (company_id, origin, state, settled_on, gross_minor, fees_minor, deductions_minor, net_minor, payout_account_id, reference, payments, request_key, created_by)
      select company_id, 'hand', 'waiting', settled_on, gross_minor, fees_minor, 0, net_minor, payout_account_id, 'COPY1', payments, gen_random_uuid(), $2 from provider_settlements where id = $1`, [r.body.id, who]);
    expect((await copy(keeper.id))?.message).toMatch(/recording Paystack payouts/);
    expect((await copy(clerk.id))?.message ?? '').not.toMatch(/recording Paystack payouts/);
    expect((await sql(keeper.id, `update provider_settlements set state = 'declined', decided_by = $2, decided_at = now() where id = $1`, [r.body.id, keeper.id]))?.code).toBe('42501');
    expect((await clerk.c.post(`${a.base}/payouts/${r.body.id}/decline`, { note: 'Typed twice' })).status).toBe(200);
  });

  it('or is the registered owner alone while nobody else could, with a note, and marked so', async () => {
    const p = await paid(a, 20_000, 348);
    const r = await record(a.c, [p]);
    expect(await listed(r.body.id)).toMatchObject({ canApprove: true, approvesOwn: true });
    expect((await home(a.c)).map((x) => x.kind)).toContain('payouts_to_approve');
    expect((await approve(a.c, r.body.id)).body.error.code).toBe('NOTE_REQUIRED');
    // An AI agent never counts as the second person.
    const agent = await member(kit, a.companyId, 'agent@review.example', 'Owner');
    expect((await approve(a.c, r.body.id, 'In the bank statement')).status).toBe(403);
    await kit.pg.query(`update users set is_agent = true, email = replace(email, '@', '+') || '@agents.invalid' where id = $1`, [agent.id]);
    const ok = await approve(a.c, r.body.id, 'In the bank statement');
    expect(ok.body, JSON.stringify(ok.body)).toMatchObject({ state: 'booked', soleSigner: true });
    expect(await one(`select e.prepared_by, e.approved_by, s.sole_signer, s.decision_note from provider_settlements s join journal_entries e on e.id = s.journal_entry_id where s.id = $1`, [r.body.id]))
      .toEqual({ prepared_by: a.userId, approved_by: null, sole_signer: true, decision_note: 'In the bank statement' });
    expect((await one<{ d: object }>(`select detail as d from audit_log where action = 'payout.approved' and target_id = $1`, [r.body.id])).d).toMatchObject({ soleSigner: true });
  });

  it('is taken back by whoever recorded it; and waits no longer once Paystack has reported the money itself', async () => {
    const [p, q] = [await paid(a, 7_000, 121), await paid(a, 8_000, 139)];
    const first = await record(accountant.c, [p]);
    expect((await accountant.c.post(`${a.base}/payouts/${first.body.id}/decline`)).status).toBe(200);
    const again = await record(accountant.c, [p]);
    const n = await entries();
    // Nobody can close it "because Paystack was first" when Paystack wasn't.
    expect((await sql(null, `update provider_settlements set state = 'declined', decided_at = now() where id = $1`, [again.body.id]))?.code).toBe('42501');
    const id = report([inside(p), inside(q)]);
    await sync();
    expect((await row(id)).state).toBe('booked');
    expect(await one(`select state, decided_by from provider_settlements where id = $1`, [again.body.id])).toEqual({ state: 'declined', decided_by: null });
    expect((await approve(a.c, again.body.id)).body.error.code).toBe('NOT_WAITING');
    expect(await entries()).toBe(n + 1);
  });

  it('is not approved once one of its payments has gone, its account is archived or its day is locked', async () => {
    const inv = (await a.c.post(`${a.base}/invoices`, { clientId: a.clientId, issueDate: day(), termsDays: 14, lines: [line('Support', 5_000)] })).body;
    expect(inv.id).toBeTruthy();
    const p = await paid(a, 9_000, 157);
    const second = (await a.c.post(`${a.base}/money-accounts`, { kind: 'bank', name: 'Old bank' })).body.id as string;
    const r = await record(accountant.c, [p], { moneyAccountId: second });
    await asApp(kit, a.companyId, a.userId, (q) => q(`update money_accounts set archived_at = now(), updated_by = $2, updated_at = now() where id = $1`, [second, a.userId]));
    expect((await approve(a.c, r.body.id)).body.error.code).toBe('ACCOUNT_ARCHIVED');
    await asApp(kit, a.companyId, a.userId, (q) => q(`update money_accounts set archived_at = null, updated_by = $2, updated_at = now() where id = $1`, [second, a.userId]));
    await kit.pg.query(`insert into period_locks (company_id, locked_through, locked_by) values ($1, $2, $3)`, [a.companyId, day(), a.userId]);
    expect((await approve(a.c, r.body.id)).body.error.code).toBe('PERIOD_LOCKED');
    await kit.pg.query(`delete from period_locks where company_id = $1`, [a.companyId]);
    expect((await approve(a.c, r.body.id)).status).toBe(200);
    // Into another account than the one Paystack pays: shown when Paystack reports it, below.
    kit.fake.payouts = [];
    const ref = (await one<{ r: string }>(`select reference as r from provider_settlements where id = $1`, [r.body.id])).r;
    report([inside(p)], { id: ref });
    await sync();
    expect(await row(ref)).toMatchObject({ state: 'held', held_reason: 'hand_differs', differs: ['account'] });
    expect((await decide(a.c, (await row(ref)).id, 'closed')).status).toBe(200);
  });
});

describe('H2: a payout recorded by hand is compared with what Paystack says', () => {
  it('is looked for even when nothing else is open, and matched when everything is the same', async () => {
    const p = await paid(a, 30_000, 522);
    const h = await byHand([p]);
    expect(await listed(h)).toMatchObject({ state: 'booked', unseen: true, late: false });
    const ref = (await listed(h)).reference;
    const id = report([inside(p)], { id: ref });
    const n = await entries();
    await sync();
    expect(kit.fake.asked.some((x) => x.startsWith('payouts:'))).toBe(true);
    expect(await row(id)).toMatchObject({ state: 'matched', same_as: h });
    expect(await listed(h)).toMatchObject({ unseen: false });
    expect(await entries()).toBe(n);
  });

  it('in any one of number, day, account, amount or payments that differs, waits for a person who is not the recorder', async () => {
    const n = await entries();
    const seen: string[] = [];
    const differs = async (make: (p: Paid, other: Paid) => { hand?: Record<string, unknown>; report: (ref: string) => string }) => {
      kit.fake.payouts = [];
      const [p, other] = [await paid(a, 30_000, 522), await paid(a, 1_000, 17)];
      const m = make(p, other);
      const h = await byHand([p], m.hand);
      const id = m.report((await listed(h)).reference);
      await sync();
      const s = await row(id);
      expect(s, JSON.stringify(s)).toMatchObject({ state: 'held', held_reason: 'hand_differs', compared_with: h, same_as: null });
      expect(await listed(h)).toMatchObject({ unseen: true, compared: true, late: false });
      expect((await home(billing.c)).map((x) => x.kind)).toContain('settlement_held');
      seen.push(...s.differs!);
      return { h, id: s.id, differs: s.differs, p, other };
    };
    const number = await differs((p) => ({ report: () => report([inside(p)]) }));
    expect(number.differs).toEqual(['reference']);
    const date = await differs((p) => ({ report: (ref) => report([inside(p)], { id: ref, date: new Date(kit.clock.ms - DAY).toISOString() }) }));
    expect(date.differs).toEqual(['date']);
    // The reviewer's case: booked to M-Pesa, while the owner said Paystack pays into Bank.
    const account = await differs((p) => ({ hand: { moneyAccountId: a.mpesa }, report: (ref) => report([inside(p)], { id: ref }) }));
    expect(account.differs).toEqual(['account']);
    expect(await listed(account.id)).toMatchObject({ like: { account: 'M-Pesa', byHand: 'books' }, canSaySame: true, canClose: true });
    const amount = await differs((p, other) => ({ report: (ref) => report([inside(p), inside(other)], { id: ref }) }));
    expect(amount.differs).toEqual(['amount', 'payments']);
    const less = await differs((p) => ({ report: (ref) => report([inside(p)], { id: ref, deductions: 1_000, effective: p.amount - p.fee - 1_000 }) }));
    expect(less.differs).toEqual(['amount']);
    const failed = await differs((p) => ({ report: (ref) => report([inside(p)], { id: ref, status: 'failed' }) }));
    expect(failed.differs).toEqual(['status']);
    // Its number, on a payout of other payments that come to the same.
    const other = await differs((p) => ({ report: (ref) => report([{ id: 'zz1', reference: 'NOTOURS1', status: 'success', currency: 'KES', amount: p.amount, fees: p.fee }], { id: ref }) }));
    expect(other.differs).toEqual(['payments']);

    // By SQL, nobody makes it "matched": not a person, and not Axyon while something differs.
    for (const who of [a.userId, accountant.id]) expect((await sql(who, `update provider_settlements set state = 'matched', held_reason = null, differs = null, compared_with = null, same_as = $2 where id = $1`, [account.id, account.h]))?.code).toBe('42501');
    for (const x of [number, date, account, amount, failed]) {
      expect((await sql(null, `update provider_settlements set state = 'matched', held_reason = null, differs = null, compared_with = null, same_as = $2 where id = $1`, [x.id, x.h]))?.code).toBe('23514');
    }
    // Who decides: someone who may approve and did not record the payout.
    expect((await decide(accountant.c, number.id, 'same')).status).toBe(403);
    for (const who of [accountant.id, viewer.id, billing.id]) expect((await sql(who, `insert into payout_decisions (company_id, settlement_id, kind, hand_id, note, decided_by) values ($1, $2, 'same', $3, 'mine', $4)`, [a.companyId, number.id, number.h, who]))?.code).toBe('42501');
    expect((await sql(a.userId, `insert into payout_decisions (company_id, settlement_id, kind, hand_id, note, decided_by) values ($1, $2, 'same', $3, 'mine', $4)`, [a.companyId, number.id, number.h, accountant.id]))?.code).toBe('42501');
    expect((await decide(a.c, number.id, 'same', '')).body.error.code).toBe('NOTE_REQUIRED');
    // Another sum, other payments, or one that failed can't be said to be the same payout.
    for (const x of [amount, less, failed, other]) {
      expect((await decide(a.c, x.id, 'same')).body.error.code).toBe('NOT_THE_SAME');
      expect((await sql(a.userId, `insert into payout_decisions (company_id, settlement_id, kind, hand_id, note, decided_by) values ($1, $2, 'same', $3, 'mine', $4)`, [a.companyId, x.id, x.h, a.userId]))?.code).toBe('23514');
      expect((await decide(a.c, x.id, 'closed')).status).toBe(200);
    }
    // Paystack's own row stays as Paystack gave it; the decision stands beside it, for good.
    const before = await row((await listed(number.id)).reference);
    for (const x of [number, date, account]) expect((await decide(a.c, x.id, 'same')).status).toBe(200);
    expect(await row((await listed(number.id)).reference)).toEqual(before);
    expect(await listed(number.id)).toMatchObject({ reason: null, word: { kind: 'same' }, canSaySame: false, canClose: false });
    expect(await listed(number.h)).toMatchObject({ unseen: false });
    expect((await decide(a.c, number.id, 'closed')).body.error.code).toBe('NOT_WAITING');
    for (const who of [a.userId, null]) {
      expect((await sql(who, `update payout_decisions set note = 'x y z'`))?.code).toBe('42501');
      expect((await sql(who, `delete from payout_decisions`))?.code).toBe('42501');
    }
    expect((await home(billing.c)).map((x) => x.kind)).not.toContain('settlement_held');
    // And asking again changes none of it, and books nothing.
    await sync();
    expect((await row((await listed(number.id)).reference)).state).toBe('held');
    expect(await entries()).toBe(n + 7);
    expect(new Set(seen)).toEqual(new Set(['reference', 'date', 'account', 'amount', 'payments', 'status']));
  }, 30_000);

  it('and one Paystack never shows goes to the owner’s Home after five working days, and is still asked for', async () => {
    // The payments left over above are paid out, so the ghost is the only thing open.
    kit.fake.payouts = [];
    const open = await all<{ id: string }>(`select a.id from arrivals a join money_accounts m on m.id = a.money_account_id where a.company_id = $1 and a.state = 'confirmed' and m.kind = 'paystack' and not exists (select 1 from settlement_charges c where c.arrival_id = a.id)`, [a.companyId]);
    expect(open.length).toBeGreaterThan(0);
    for (const h of await all<{ id: string }>(`select s.id from provider_settlements s where s.company_id = $1 and s.origin = 'hand' and s.state = 'booked' and not exists (select 1 from provider_settlements o where o.same_as = s.id) and not exists (select 1 from payout_decisions d where d.hand_id = s.id)`, [a.companyId])) {
      expect((await decide(a.c, h.id, 'looked_into')).status).toBe(200);
    }
    const p = await paid(a, 300_000, 5_220);
    const ghost = await byHand([p]); // Tuesday 2 June 2026
    const on = day();
    const unseen = async () => (await home(a.c)).filter((x) => x.kind === 'payout_unseen');
    kit.clock.ms += 7 * DAY; // Tuesday 9 June: five working days
    await sync();
    expect(await unseen()).toEqual([]);
    kit.clock.ms += DAY;
    await sync();
    expect(await unseen()).toEqual([{ kind: 'payout_unseen', tone: 'warning', count: 1, amount: net([p]) }]);
    expect(await listed(ghost)).toMatchObject({ unseen: true, late: true, canSayLookedInto: true });
    // The owner's alone, and only while Paystack is connected.
    expect((await home(accountant.c)).map((x) => x.kind)).not.toContain('payout_unseen');
    kit.deps.onlinePayments = false;
    expect(await unseen()).toEqual([]);
    kit.deps.onlinePayments = true;
    // The reviewer's case: 40 days on, with a new payment in, Paystack is still asked from the ghost's day.
    kit.clock.ms += 32 * DAY;
    kit.fake.asked.length = 0;
    await paid(a, 700, 12);
    await sync();
    const from = kit.fake.asked.find((x) => x.startsWith('payouts:'))!.slice('payouts:'.length, 'payouts:'.length + 10);
    expect(from <= on).toBe(true);
    expect((await unseen())[0]).toMatchObject({ count: 1 });
    // Said to be looked into: the owner alone, with a note. It stays marked as not seen.
    expect((await decide(accountant.c, ghost, 'looked_into')).status).toBe(403);
    expect((await sql(accountant.id, `insert into payout_decisions (company_id, settlement_id, kind, note, decided_by) values ($1, $2, 'looked_into', 'fine', $3)`, [a.companyId, ghost, accountant.id]))?.code).toBe('42501');
    expect((await decide(a.c, ghost, 'looked_into', 'Paystack is tracing it')).status).toBe(200);
    expect(await unseen()).toEqual([]);
    expect(await listed(ghost)).toMatchObject({ unseen: true, late: false, word: { kind: 'looked_into' } });
    // If Paystack shows it after all, it is matched like any other.
    const id = report([inside(p)], { id: (await listed(ghost)).reference, date: `${on}T08:00:00.000Z` });
    await sync();
    expect(await row(id)).toMatchObject({ state: 'matched', same_as: ghost });
  });
});

describe('M1: the dates and the account, by SQL', () => {
  type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  const insert = (q: Q, who: string | null, p: Paid, o: { date: string; entryDate?: string; account?: string; fee?: number }) => {
    const id = randomUUID();
    const fee = o.fee ?? p.fee;
    return q(
      `insert into provider_settlements (id, company_id, origin, provider_id, provider_status, state, settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor, payout_account_id, reference, payments, request_key, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $11, $12, $13, $14, $15, $16)`,
      [id, a.companyId, who ? 'hand' : 'provider', who ? null : id, who ? null : 'success', who ? 'waiting' : 'pending', o.date, o.entryDate ?? o.date, p.amount, fee, p.amount - fee, o.account ?? a.bank,
        who ? id : null, who ? [p.arrival] : null, who ? randomUUID() : null, who]).then(() => id);
  };
  const byPerson = (p: Paid, o: { date: string; account?: string }) => refusal(() => asApp(kit, a.companyId, accountant.id, async (q) => { await insert(q, accountant.id, p, o); }));
  /** Booked as if Paystack had reported it. */
  const byAxyon = (p: Paid, o: { date: string; entryDate?: string; account?: string; dr?: string; fee?: number }) => refusal(() => asApp(kit, a.companyId, null, async (q) => {
    const id = await insert(q, null, p, o);
    const fee = o.fee ?? p.fee;
    await q(`insert into settlement_charges (company_id, settlement_id, arrival_id, attempt_id, amount_minor, fee_minor) values ($1, $2, $3, $4, $5, $6)`, [a.companyId, id, p.arrival, p.attempt, p.amount, fee]);
    const e = randomUUID();
    await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, (select max(seq) + 1 from journal_entries), $3, 'x', 'settlement', $4, $5)`, [e, a.companyId, o.entryDate ?? o.date, id, a.userId]);
    await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, $3, $4, 0), ($1, $2, 2, '6320', $5, 0), ($1, $2, 3, '1025', 0, $6)`, [a.companyId, e, o.dr ?? '1010', p.amount - fee, fee, p.amount]);
    await q(`update provider_settlements set state = 'booked', journal_entry_id = $2 where id = $1`, [id, e]);
  }));

  it('a payout is not dated ahead, before its payments, or into an account that is archived or not the owner’s choice', async () => {
    const p = await paid(a, 10_000, 174);
    const ahead = (await one<{ d: string }>(`select (payouts_today() + 1)::text as d`)).d;
    const old = (await a.c.post(`${a.base}/money-accounts`, { kind: 'bank', name: 'Closed bank' })).body as { id: string; ledgerAccount: string };
    await asApp(kit, a.companyId, a.userId, (q) => q(`update money_accounts set archived_at = now(), updated_by = $2, updated_at = now() where id = $1`, [old.id, a.userId]));
    const paystack = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'paystack'`, [a.companyId])).id;
    // By hand (P2).
    expect((await byPerson(p, { date: ahead }))?.message).toMatch(/dated from its newest payment to today/);
    expect((await byPerson(p, { date: day(-1) }))?.message).toMatch(/dated from its newest payment to today/);
    expect((await byPerson(p, { date: day(), account: old.id }))?.message).toMatch(/in use/);
    expect((await byPerson(p, { date: day(), account: paystack }))?.message).toMatch(/in use/);
    // As if Paystack had said it (P4): another account than the owner's, the fee, and the same days.
    expect((await byAxyon(p, { date: day(), account: a.mpesa, dr: '1020' }))?.message).toMatch(/account the owner chose/);
    expect((await byAxyon(p, { date: day(), fee: p.amount - 1 }))?.message).toMatch(/fee on a payment is the one Paystack gave/);
    expect((await byAxyon(p, { date: ahead }))?.message).toMatch(/dated from its newest payment to today/);
    expect((await byAxyon(p, { date: day(-1) }))?.message).toMatch(/dated from its newest payment to today/);
    expect((await byAxyon(p, { date: day(), entryDate: day(-1) }))?.message).toMatch(/dated from its newest payment to today/);
    // The right one goes in.
    expect(await byPerson(p, { date: day() })).toBeNull();
    expect(await byAxyon(p, { date: day() })).toBeNull();
  });
});

describe('the Lows', () => {
  it('L1: the same signed dispute message sent again costs one question, and none once it is resolved', async () => {
    const path = new URL((await a.c.get(`${a.base}/settings/payments`)).body.paystack.webhookUrl).pathname;
    const send = async (event: string) => {
      const raw = JSON.stringify({ event, data: { id: 991, transaction: { reference: 'x' } } });
      expect((await kit.app.inject({ method: 'POST', url: path, payload: raw, headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', LIVE).update(raw).digest('hex') } })).statusCode).toBe(200);
      await kit.flush();
    };
    const d = { id: '991', domain: 'live', status: 'awaiting-merchant-feedback', resolution: null, amount: 1, currency: 'KES', reference: null, dueAt: null, createdAt: iso(), resolvedAt: null as string | null };
    kit.fake.disputes = [d];
    for (let i = 0; i < 5; i++) await send('charge.dispute.create');
    expect(kit.fake.asked).toEqual(['dispute:991#1']);
    // A message of another kind is news; five minutes later so is the first one.
    kit.fake.disputes = [{ ...d, status: 'resolved', resolvedAt: iso() }];
    for (let i = 0; i < 3; i++) await send('charge.dispute.resolve');
    expect(kit.fake.asked).toHaveLength(2);
    await kit.pg.query(`update payment_events set processed_at = now() - interval '6 minutes' where event_key like 'charge.dispute.%'`);
    await send('charge.dispute.resolve');
    expect(kit.fake.asked).toHaveLength(2);
    await send('charge.dispute.create');
    expect(kit.fake.asked).toHaveLength(3);
  });

  it('L2: the run’s time is looked at before every page, and running out is not an error', async () => {
    const parts = [await paid(a, 10_000, 174), await paid(a, 11_000, 191), await paid(a, 12_000, 209)];
    kit.fake.perPage = 1;
    const id = report(parts.map(inside));
    kit.fake.asked.length = 0;
    let left = 3; // the list, then two of its three pages of payments
    expect(await syncPayouts(kit.deps, a.companyId, { expired: () => left-- <= 0 } as Parameters<typeof syncPayouts>[2])).toMatchObject({ errors: 0 });
    expect(kit.fake.asked.length).toBeLessThanOrEqual(3);
    expect(await row(id)).toBeUndefined();
    await sync();
    expect((await row(id)).state).toBe('booked');
  });

  it('L3: a payout already in the books that Paystack later says failed is shown, and closed by a person', async () => {
    const p = await paid(a, 13_000, 226);
    const id = report([inside(p)]);
    await sync();
    const s = await row(id);
    expect(s.state).toBe('booked');
    kit.clock.ms += 2 * DAY;
    kit.fake.payouts[0]!.status = 'failed';
    await sync();
    expect(await row(id)).toMatchObject({ state: 'booked', provider_status: 'failed' });
    expect(await listed(s.id)).toMatchObject({ reason: 'changed_since', canClose: true });
    expect((await home(viewer.c)).map((x) => x.kind)).toContain('settlement_held');
    // Only that word changes: nothing else about it, by Axyon or by anyone.
    expect((await sql(null, `update provider_settlements set net_minor = 1 where id = $1`, [s.id]))?.code).toBe('23514');
    expect((await decide(a.c, s.id, 'closed', 'Put right with a journal')).status).toBe(200);
    expect(await listed(s.id)).toMatchObject({ reason: null, word: { kind: 'closed' } });
  });

  it('L4: one Paystack dates before its own payment is in the books today', async () => {
    const p = await paid(a, 14_000, 243);
    const id = report([inside(p)], { date: new Date(kit.clock.ms - 3 * DAY).toISOString() });
    await sync();
    expect(await one(`select state, settled_on::text as s, entry_date::text as e from provider_settlements where provider_id = $1`, [id])).toEqual({ state: 'booked', s: day(-3), e: day() });
  });

  it('L5: one that can never be booked is closed with a note, leaves Home, and is never booked after that', async () => {
    const p = await paid(a, 15_000, 261);
    const unknown = { id: 'q1', reference: 'NOTOURS7', status: 'success', currency: 'KES', amount: 500, fees: 5 };
    const id = report([inside(p), unknown]);
    await sync();
    const s = await row(id);
    expect(s).toMatchObject({ state: 'held', held_reason: 'unknown_charge' });
    expect((await decide(accountant.c, s.id, 'closed')).status).toBe(403);
    expect((await decide(a.c, s.id, 'same')).body.error.code).toBe('NOT_THE_SAME');
    expect((await decide(a.c, s.id, 'closed', 'Entered with a journal by the accountant')).status).toBe(200);
    expect((await home(a.c)).map((x) => x.kind)).not.toContain('settlement_held');
    // The payment turns up in Paystack's list without the stranger: Axyon still leaves it.
    kit.fake.payouts = [];
    report([inside(p)], { id });
    await sync();
    expect((await row(id)).state).toBe('held');
    expect((await sql(null, `update provider_settlements set state = 'pending', held_reason = null where id = $1`, [s.id]))?.code).toBe('23514');
  });
});
