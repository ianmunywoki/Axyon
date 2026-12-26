import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { syncPayouts } from '../src/services/settlements.js';
import { Client, makeKit, stkCallback, type Kit, type member } from './gate2-kit.js';
import { company, confirm, held, invoice, team, type Co } from './inbox-kit.js';

// Taking a decision about a payment back (G2-06, migration 0060), through the API: every decision part 1
// lets a person make, one by one, what is left in the books after it, and what refuses it. Against plain
// SQL: inbox-2-guards.test.ts.

type Mem = Awaited<ReturnType<typeof member>>;
let kit: Kit;
let co: Co;
let other: Co;
let acc: Mem;
let second: Mem;
let viewer: Mem;
const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0]!;
const status = async (id: string) => (await co.c.get(`${co.base}/invoices/${id}`)).body.status as string;
const books = async (companyId = co.companyId) => Object.fromEntries((await all<{ code: string; v: number }>(
  `select account_code as code, sum(debit_minor - credit_minor)::int as v from journal_lines where company_id = $1 group by 1 having sum(debit_minor - credit_minor) <> 0 order by 1`, [companyId])).map((r) => [r.code, r.v]));
const state = async (id: string) => (await one<{ s: string }>(`select state as s from arrivals where id = $1`, [id])).s;
const undo = async (id: string, c: Client = co.c, reason = 'Put against the wrong invoice') => {
  const plan = await c.post(`${co.base}/arrivals/${id}/undo/plan`);
  return { plan, done: plan.status === 200 ? await c.post(`${co.base}/arrivals/${id}/undo`, { reason, stamp: plan.body.stamp }) : plan };
};
const reopen = (id: string, c: Client = co.c) => c.post(`${co.base}/arrivals/${id}/reopen`, { reason: 'It was not that one' });
const typeIn = (inv: string, o: Record<string, unknown>, c: Client = co.c) => c.post(`${co.base}/invoices/${inv}/receipts`, { date: '2026-12-08', channel: 'mpesa', requestKey: randomUUID(), ...o });
const approvePayout = async (id: string) => { const r = await second.c.post(`${co.base}/payouts/${id}/approval`, { note: 'Seen on the statement' }); return r; };
const inbox = async () => (await co.c.get(`${co.base}/arrivals/to-confirm`)).body;
/** S5: what the ledger holds for clients, and for money nobody knows, is what the records say, after everything here. */
async function agrees() {
  const b = await books();
  const r = await one<{ credits: number; parked: number }>(
    `select (select coalesce(sum(c.amount_minor), 0) from client_credits c where c.company_id = $1 and credit_is_live(c.id))::int
          - (select coalesce(sum(u.amount_minor), 0) from client_credit_uses u join receipts x on x.id = u.receipt_id where u.company_id = $1 and x.reversed_at is null)::int as credits,
            (select coalesce(sum(a.amount_minor), 0) from arrivals a where a.company_id = $1 and a.state = 'parked')::int as parked`, [co.companyId]);
  expect({ credits: 0 - (b['2025'] ?? 0), parked: 0 - (b['2030'] ?? 0) }).toEqual(r);
}

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  co = await company(kit, 'ian@undo.co.ke', 'Undo Ltd');
  other = await company(kit, 'boss@undoelse.co.ke', 'Else Ltd');
  const join = team(kit, co, 'undo.co.ke');
  acc = await join('Accountant');
  second = await join('Owner');
  viewer = await join('Viewer');
}, 120_000);
afterAll(async () => { await kit?.close(); });
beforeEach(() => { kit.clock.ms += 61_000; });

describe('undoing what a waiting payment was put against', () => {
  it('U1: one invoice: its entry is reversed on its own day, the invoice owes again, and somebody else decides anew', async () => {
    const [inv, right] = [await invoice(co, 100_000), await invoice(co, 100_000)];
    const before = await books();
    const h = await held(kit, co, inv.id, { said: 116_000 });
    expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    const { plan, done } = await undo(h.arrival);
    expect(plan.body).toMatchObject({ goes: 'to_confirm', amount: 116_000, entries: [{ date: '2026-12-08', invoice: inv.number, amount: 116_000 }] });
    expect(plan.body.lines.join(' ')).toMatch(new RegExp(`${inv.number} owes KES 1,160 again.*marked reversed.*goes back to the payments waiting.*shows the invoice as unpaid`));
    expect(done.body).toEqual({ arrivalId: h.arrival, state: 'to_confirm' });
    expect(await books()).toEqual(before);
    expect(await status(inv.id)).toBe('issued');
    expect(await one(`select state, client_id, confirmed_by, confirmed_at, confirm_key, approved_by from arrivals where id = $1`, [h.arrival])).toEqual({ state: 'to_confirm', client_id: null, confirmed_by: null, confirmed_at: null, confirm_key: null, approved_by: null });
    expect(await all(`select e.entry_date::text as on, e.reversal_of is not null as back from journal_entries e where e.source_id = (select id::text from receipts where arrival_id = $1) order by e.seq`, [h.arrival])).toEqual([{ on: '2026-12-08', back: false }, { on: '2026-12-08', back: true }]);
    expect((await inbox()).items.find((i: { id: string }) => i.id === h.arrival)).toMatchObject({ actions: ['record'], asked: { invoice: { id: inv.id } } });
    // F4: by another person, to another invoice of the client.
    expect((await confirm(second.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [right.id] })).done.status).toBe(201);
    expect([await status(inv.id), await status(right.id)]).toEqual(['issued', 'paid']);
    expect(await all(`select kind, decided_by from arrival_decisions where arrival_id = $1 order by seq`, [h.arrival])).toEqual([
      { kind: 'confirmed', decided_by: acc.id }, { kind: 'undone', decided_by: co.userId }, { kind: 'confirmed', decided_by: second.id }]);
    expect((await co.c.get(`${co.base}/arrivals/${h.arrival}`)).body.timeline.map((t: { kind: string }) => t.kind)).toEqual(['arrived', 'confirmed', 'undone', 'confirmed']);
    await agrees();
  });

  it('U2: several invoices with tax, and the rest as credit: all of it, in one step', async () => {
    const [a, b] = [await invoice(co, 100_000), await invoice(co, 50_000)];
    const before = await books();
    // Both less 5% of the amount before VAT, and then again with a rest.
    for (const said of [174_000 - 7_500, 200_000]) {
      const h = await held(kit, co, a.id, { said });
      expect((await confirm(co.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [a.id, b.id] })).done.status).toBe(201);
      expect(await status(b.id)).toBe('paid');
      const { plan, done } = await undo(h.arrival);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      if (said === 200_000) expect(plan.body.lines.join(' ')).toContain('KES 260 is no longer the client’s credit');
      expect(await books()).toEqual(before);
      expect([await status(a.id), await status(b.id)]).toEqual(['issued', 'issued']);
      await agrees();
      await confirm(co.c, co.base, h.arrival, { outcome: 'client_credit' });
      expect((await undo(h.arrival)).done.status).toBe(200);
      expect(await books()).toEqual(before);
    }
    // Money in shows a credit taken back as it shows a payment taken back, and counts it no more.
    const list = (await co.c.get(`${co.base}/payments`)).body;
    const back = list.items.filter((i: { kind: string; reversed: unknown }) => i.kind === 'credit');
    expect(back.length).toBeGreaterThan(0);
    for (const i of back) expect(i.reversed, JSON.stringify(i)).toMatchObject({ reason: 'Put against the wrong invoice' });
  });

  it('U3: money that came before its invoice: the credit’s use first, each entry on its own day', async () => {
    const inv = await invoice(co, 100_000, { issueDate: '2026-12-09' });
    const before = await books();
    const h = await held(kit, co, inv.id, { said: 111_000 });
    expect((await confirm(co.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    expect(await status(inv.id)).toBe('paid');
    expect((await undo(h.arrival)).done.status).toBe(200);
    expect(await books()).toEqual(before);
    expect(await status(inv.id)).toBe('issued');
    expect(await all(`select r.entry_date::text as day, o.source_type as what from journal_entries r join journal_entries o on o.id = r.reversal_of where r.company_id = $1 and r.posted_at = (select max(posted_at) from journal_entries where company_id = $1) order by r.seq`, [co.companyId]))
      .toEqual([{ day: '2026-12-09', what: 'credit_applied' }, { day: '2026-12-08', what: 'other_receipt' }]);
    // F5: tax is worked out for the new decision alone.
    expect((await confirm(co.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    const receipt = (await co.c.get(`${co.base}/invoices/${inv.id}`)).body.receipts.find((r: { reversed: unknown }) => !r.reversed).id;
    // From the receipt "from credit" too, the page leads to the whole payment.
    expect((await co.c.get(`${co.base}/receipts/${receipt}`)).body).toMatchObject({ reversible: { ok: false, code: 'FROM_CREDIT' }, undo: h.arrival });
    expect((await undo(h.arrival)).done.status).toBe(200);
    await agrees();
  });

  it('U4, S2: money M-Pesa never confirmed: undone, it can be set aside again, by the owner alone once it was in the books', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { reason: 'paid but not confirmed in time', said: 116_000 });
    expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] }, { checked: true })).done.status).toBe(201);
    expect((await undo(h.arrival)).done.status).toBe(200);
    // The attempt stays closed; its payment is on the list by itself.
    expect((await inbox()).items.find((i: { id: string }) => i.id === h.arrival)).toMatchObject({ actions: ['record', 'provider_says_not_paid'] });
    const aside = (c: Client) => c.post(`${co.base}/arrivals/${h.arrival}/set-aside`, { reason: 'provider_says_not_paid' });
    expect((await aside(viewer.c)).status).toBe(403);
    expect((await aside(acc.c)).body.error.code).toBe('OWNER_DECIDES');
    expect((await aside(co.c)).status).toBe(200);
    // U7: and when it was paid after all, opened again.
    expect((await reopen(h.arrival, acc.c)).status).toBe(403);
    expect((await reopen(h.arrival)).body).toEqual({ arrivalId: h.arrival, state: 'to_confirm' });
    expect(await state(h.arrival)).toBe('to_confirm');
  });

  it('U5, F6: a typed payment with its rest kept as credit goes whole, and its code can be typed again', async () => {
    const inv = await invoice(co, 100_000);
    const before = await books();
    const t = await typeIn(inv.id, { amount: 120_000, reference: 'SKOVER0001', rest: 'client_credit' });
    expect(t.status).toBe(201);
    const page = (await co.c.get(`${co.base}/receipts/${t.body.receiptId}`)).body;
    expect(page).toMatchObject({ reversible: { ok: false, code: 'PART_HELD_AS_CREDIT' }, undo: t.body.arrivalId });
    const { plan, done } = await undo(t.body.arrivalId, co.c, 'Typed 120,000 for 116,000');
    expect(plan.body.goes).toBe('reversed');
    expect(done.body.state).toBe('reversed');
    expect(await books()).toEqual(before);
    expect((await co.c.get(`${co.base}/receipts/${t.body.receiptId}`)).body).toMatchObject({ reversed: { reason: 'Typed 120,000 for 116,000' }, undo: null });
    expect((await undo(t.body.arrivalId)).plan.body.error.code).toBe('NOT_DECIDED');
    expect((await typeIn(inv.id, { amount: 116_000, reference: 'SKOVER0001' })).status).toBe(201);
    await agrees();
  });

  it('U6, U10, S3: a typed payment taken for an online one, undone and decided again in the client’s name; and one that wasn’t the same', async () => {
    const [inv, inv2, theirs] = [await invoice(co, 100_000), await invoice(co, 100_000), await invoice(co, 100_000, { clientId: co.otherClientId })];
    const t = (await typeIn(inv.id, { amount: 116_000, reference: 'SKTWIN0001' })).body;
    const s = await held(kit, co, inv.id, { reason: 'already recorded', asked: 116_000, code: 'SKTWIN0001' });
    expect((await confirm(acc.c, co.base, s.arrival, { outcome: 'same_payment' })).done.status).toBe(201);
    // The provider reported it: it is not reversed away, it waits again, with its client.
    expect((await undo(t.arrivalId)).done.body.state).toBe('to_confirm');
    expect((await reopen(s.arrival)).body.error.code).toBe('TWIN_WAITING');
    expect((await confirm(co.c, co.base, t.arrivalId, { outcome: 'invoices', invoiceIds: [theirs.id] })).plan.body.error.code).toBe('OTHER_CLIENT');
    expect((await confirm(co.c, co.base, t.arrivalId, { outcome: 'invoices', invoiceIds: [inv2.id] })).done.status).toBe(201);
    expect(await status(inv2.id)).toBe('paid');
    // A second real payment, folded into a typed one by mistake.
    const u = (await typeIn(inv.id, { channel: 'mpesa', amount: 23_200, reference: 'SKOTHER001' })).body;
    const v = await held(kit, co, inv.id, { said: 23_200 });
    expect((await confirm(acc.c, co.base, v.arrival, { outcome: 'same_payment', sameAs: u.arrivalId })).done.status).toBe(201);
    const listed = (await co.c.get(`${co.base}/arrivals/decided?state=set_aside`)).body;
    expect(listed.items.find((i: { id: string }) => i.id === v.arrival)).toMatchObject({ reason: 'duplicate_of', canReopen: true, sameAs: { arrivalId: u.arrivalId }, by: 'accountant' });
    expect((await reopen(v.arrival)).status).toBe(200);
    expect((await confirm(co.c, co.base, v.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    expect((await co.c.post(`${co.base}/receipts/${u.receiptId}/reversal`, { reason: 'Only typed, so it can go' })).status).toBe(201);
    await agrees();
  });

  it('U8: a test payment stays a test', async () => {
    const h = await held(kit, co, (await invoice(co, 1_000)).id, { provider: 'paystack', asked: 1_160, detail: { paystack: { currency: 'KES', amount: 1_160, domain: 'test', expectedDomain: 'live' } } });
    expect((await co.c.post(`${co.base}/payments/review/${h.attempt}/dismiss`, { reason: 'test_payment' })).status).toBe(200);
    expect((await reopen(h.arrival)).body.error.code).toBe('TEST_PAYMENT');
  });

  it('U11: one reference with two amounts: the owner says which stands, with a reason, either way round', async () => {
    const inv = await invoice(co, 200_000);
    const pair = async (code: string) => {
      const first = await held(kit, co, inv.id, { said: 50_000, code });
      await confirm(acc.c, co.base, first.arrival, { outcome: 'invoices', invoiceIds: [inv.id] });
      return [first, await held(kit, co, inv.id, { said: 60_000, code })] as const;
    };
    const [, odd] = await pair('SKTWOAMT01');
    const plan = (await co.c.post(`${co.base}/arrivals/${odd.arrival}/plan`, { outcome: 'same_payment' })).body;
    expect(plan).toMatchObject({ needsWords: true });
    expect((await confirm(co.c, co.base, odd.arrival, { outcome: 'same_payment' }, { words: 'short' })).done.body.error.code).toBe('WORDS_REQUIRED');
    expect((await confirm(acc.c, co.base, odd.arrival, { outcome: 'same_payment' })).plan.status).toBe(403);
    expect((await confirm(co.c, co.base, odd.arrival, { outcome: 'same_payment' }, { words: 'M-Pesa’s statement says 500' })).done.status).toBe(201);
    expect(await one(`select words, outcome from arrival_decisions where arrival_id = $1 and kind = 'asked'`, [odd.arrival])).toEqual({ words: 'M-Pesa’s statement says 500', outcome: 'same_payment_other' });
    // The other way round: the one in the books is undone, and gives way to the waiting one.
    const [first, right] = await pair('SKTWOAMT02');
    expect((await undo(first.arrival)).done.status).toBe(200);
    expect((await confirm(co.c, co.base, right.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).plan.body.error.code).toBe('ALREADY_IN_BOOKS');
    expect((await confirm(co.c, co.base, first.arrival, { outcome: 'same_payment', sameAs: right.arrival }, { words: 'The second amount is the true one' })).done.status).toBe(201);
    expect((await confirm(acc.c, co.base, right.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    expect((await typeIn(inv.id, { amount: 1_000, reference: 'SKTWOAMT02', channel: 'bank' })).body.error.code).toBe('DUPLICATE_PAYMENT');
  });
});

describe('a payment Paystack has paid out', () => {
  it('is parked and not put back, the Paystack account doesn’t move, and it is then identified', async () => {
    const LIVE = 'sk_live_abcdefghijklmnop1234'; // gitleaks:allow (made-up key)
    expect((await co.c.put(`${co.base}/settings/payments/paystack`, { publicKey: 'pk_live_abcdefghijklmnop', secretKey: LIVE, enabled: true })).status).toBe(200);
    const bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [co.companyId])).id;
    expect((await co.c.put(`${co.base}/settings/payments/payout-account`, { moneyAccountId: bank })).status).toBe(200);
    const inv = await invoice(co, 100_000);
    await kit.pg.query(`update clients set email = 'pay@client.co.ke' where id = $1`, [co.clientId]);
    const token = (await co.c.post(`${co.base}/documents/invoice/${inv.id}/link`)).body.token as string;
    const anon = new Client(kit.app);
    const ref = (await anon.post(`/v1/public/documents/${token}/pay/paystack`, { email: 'pay@client.co.ke' })).body.reference as string;
    // Paystack received another amount than was asked, so a person decided it.
    const at = new Date(kit.clock.ms).toISOString();
    kit.fake.paystack.set(ref, { status: 'success', reference: ref, amount: 58_000, currency: 'KES', id: 777_001, paidAt: at, channel: 'mobile_money', fees: 870, domain: 'live' });
    await anon.post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref });
    await kit.flush();
    const arrival = (await inbox()).items.find((i: { asked: { invoice: { id: string } } | null }) => i.asked?.invoice.id === inv.id).id as string;
    expect((await confirm(acc.c, co.base, arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    const id = '88001';
    kit.fake.payouts.unshift({ id, domain: 'live', status: 'success', currency: 'KES', processed: 58_000, fees: 870, amount: 57_130, effective: 57_130, deductions: 0, date: at });
    kit.fake.inside.set(id, [{ id: '777001', reference: ref, status: 'success', currency: 'KES', amount: 58_000, fees: 870 }]);
    expect(await syncPayouts(kit.deps, co.companyId)).toMatchObject({ changed: 1, errors: 0 });
    expect(await one(`select state from provider_settlements where provider_id = $1`, [id])).toEqual({ state: 'booked' });
    const before = await books();
    const { plan, done } = await undo(arrival);
    expect(plan.body).toMatchObject({ goes: 'parked' });
    expect(plan.body.lines.join(' ')).toContain('Paystack has paid this money out to you');
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ state: 'parked' });
    const after = await books();
    expect(after['1025']).toBe(before['1025']);
    expect((after['2030'] ?? 0) - (before['2030'] ?? 0)).toBe(-58_000);
    expect((after['1100'] ?? 0) - (before['1100'] ?? 0)).toBe(58_000);
    await agrees();
    expect((await undo(arrival)).plan.body.error.code).toBe('RECORDED_BY_AXYON');
  });

  it('F8 (G2-08): parked before Paystack pays it out, it is paid out all the same, and identified after: nothing is left in 1025 or 2030', async () => {
    const pay = async (n: number) => {
      const inv = await invoice(co, 100_000);
      const token = (await co.c.post(`${co.base}/documents/invoice/${inv.id}/link`)).body.token as string;
      const anon = new Client(kit.app);
      const ref = (await anon.post(`/v1/public/documents/${token}/pay/paystack`, { email: 'pay@client.co.ke' })).body.reference as string;
      kit.fake.paystack.set(ref, { status: 'success', reference: ref, amount: 58_000, currency: 'KES', id: n, paidAt: new Date(kit.clock.ms).toISOString(), channel: 'mobile_money', fees: 870, domain: 'live' });
      await anon.post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref });
      await kit.flush();
      const arrival = (await inbox()).items.find((i: { asked: { invoice: { id: string } } | null }) => i.asked?.invoice.id === inv.id).id as string;
      expect((await confirm(acc.c, co.base, arrival, { outcome: 'park', words: 'Nobody knows what this was for' })).done.status).toBe(201);
      expect(await state(arrival)).toBe('parked');
      return { inv, ref, arrival };
    };
    const start = await books();
    const moved = async () => { const b = await books(); return ['1025', '2030', '1010', '6320'].map((c) => (b[c] ?? 0) - (start[c] ?? 0)); };
    const first = await pay(777_002);
    expect(await moved()).toEqual([58_000, -58_000, 0, 0]);
    // What Paystack holds counts it: its money is there.
    expect(((await co.c.get(`${co.base}/payouts`)).body.holding.items as { id: string }[]).map((x) => x.id)).toContain(first.arrival);
    kit.fake.payouts.unshift({ id: '88002', domain: 'live', status: 'success', currency: 'KES', processed: 58_000, fees: 870, amount: 57_130, effective: 57_130, deductions: 0, date: new Date(kit.clock.ms).toISOString() });
    kit.fake.inside.set('88002', [{ id: '777002', reference: first.ref, status: 'success', currency: 'KES', amount: 58_000, fees: 870 }]);
    expect(await syncPayouts(kit.deps, co.companyId)).toMatchObject({ errors: 0 });
    expect(await one(`select state, held_reason from provider_settlements where provider_id = '88002'`)).toEqual({ state: 'booked', held_reason: null });
    expect(await moved()).toEqual([0, -58_000, 57_130, 870]);
    // The same by hand, asked for and approved, once Paystack's fee is known.
    const second = await pay(777_003);
    await kit.pg.query(`insert into paystack_figures (attempt_id, company_id, provider_id, amount_minor, fee_minor) select attempt_id, company_id, '777003', 58000, 870 from arrivals where id = $1 on conflict (attempt_id) do nothing`, [second.arrival]);
    const bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [co.companyId])).id;
    const made = await co.c.post(`${co.base}/payouts`, { date: '2026-12-10', moneyAccountId: bank, amount: 57_130, payments: [second.arrival], reference: 'HPARKED01', requestKey: randomUUID() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await approvePayout(made.body.id)).status).toBe(200);
    expect(await moved()).toEqual([0, -116_000, 114_260, 1_740]);
    // Then somebody knows what they were for.
    for (const p of [first, second]) expect((await confirm(acc.c, co.base, p.arrival, { outcome: 'invoices', invoiceIds: [p.inv.id] })).done.status).toBe(201);
    expect(await moved()).toEqual([0, 0, 114_260, 1_740]);
    await agrees();
  });
});

describe('what refuses an undo', () => {
  it('a locked day refuses the whole of it, for the owner too, until the books are opened', async () => {
    const co2 = await company(kit, 'ian@undolock.co.ke', 'Undo Lock Ltd');
    const inv = await invoice(co2, 100_000, { issueDate: '2026-12-01' });
    const late = await invoice(co2, 10_000, { issueDate: '2026-12-09' });
    const h = await held(kit, co2, inv.id, { said: 127_600 });
    expect((await confirm(co2.c, co2.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id, late.id] })).done.status).toBe(201);
    const plan = async () => co2.c.post(`${co2.base}/arrivals/${h.arrival}/undo/plan`);
    const stamp = (await plan()).body.stamp;
    const was = [await books(co2.companyId), (await co2.c.get(`${co2.base}/reports/aged-receivables?asOf=2026-12-08`)).body];
    // The day the money came is locked; the day the credit was used is not. Neither is touched.
    const lock = await co2.c.post(`${co2.base}/books/lock`, { through: '2026-12-08' });
    expect(lock.status, JSON.stringify(lock.body)).toBe(200);
    expect((await plan()).body.error).toMatchObject({ code: 'PERIOD_LOCKED' });
    expect((await co2.c.post(`${co2.base}/arrivals/${h.arrival}/undo`, { reason: 'Wrong', stamp })).status).toBe(422);
    expect([await books(co2.companyId), (await co2.c.get(`${co2.base}/reports/aged-receivables?asOf=2026-12-08`)).body]).toEqual(was);
    expect((await co2.c.post(`${co2.base}/books/unlock`, { through: '2026-11-30', reason: 'To undo a payment' })).status).toBe(200);
    expect((await co2.c.post(`${co2.base}/arrivals/${h.arrival}/undo`, { reason: 'Wrong', stamp })).body.state).toBe('to_confirm');
  });

  it('a withholding certificate, a payment Axyon recorded itself, a changed invoice, and no reason', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 111_000 });
    await confirm(co.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] });
    const receipt = (await one<{ id: string }>(`select id from receipts where arrival_id = $1`, [h.arrival])).id;
    const plan = (await co.c.post(`${co.base}/arrivals/${h.arrival}/undo/plan`)).body;
    for (const [body, code] of [[{ stamp: plan.stamp }, 'REASON_REQUIRED'], [{ reason: 'Why not' }, 'STAMP_REQUIRED'], [{ reason: 'Why not', stamp: 'a'.repeat(64) }, 'CHANGED_LOOK_AGAIN']] as const) {
      expect((await co.c.post(`${co.base}/arrivals/${h.arrival}/undo`, body)).body.error.code).toBe(code);
    }
    expect((await co.c.post(`${co.base}/receipts/${receipt}/certificate`, { number: 'KRA-WHT-1', date: '2026-12-09' })).status).toBe(201);
    expect((await undo(h.arrival)).plan.body.error.code).toBe('CERTIFICATE_RECORDED');
    // Settled by Axyon from the provider's word: nobody decided it.
    const own = await one<{ id: string }>(`select id from arrivals where company_id = $1 and confirmed_by is null and state = 'confirmed' limit 1`, [co.companyId]);
    if (own) expect((await undo(own.id)).plan.body.error.code).toBe('RECORDED_BY_AXYON');
  });

  it('F8: an old request sent again after an undo decides nothing', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 116_000 });
    const body = { outcome: 'invoices', invoiceIds: [inv.id] };
    const stamp = (await co.c.post(`${co.base}/arrivals/${h.arrival}/plan`, body)).body.stamp;
    const requestKey = randomUUID();
    const send = () => co.c.post(`${co.base}/arrivals/${h.arrival}/confirm`, { ...body, stamp, requestKey });
    expect((await send()).status).toBe(201);
    expect((await send()).body.replayed).toBe(true);
    expect((await undo(h.arrival)).done.status).toBe(200);
    expect((await send()).body.error.code).toBe('UNDONE_SINCE');
    expect(await state(h.arrival)).toBe('to_confirm');
    // The payment sheet's key the same.
    const key = randomUUID();
    const sheet = () => typeIn(inv.id, { amount: 116_000, reference: h.reference, requestKey: key });
    expect((await sheet()).status).toBe(201);
    expect((await undo(h.arrival)).done.status).toBe(200);
    expect((await sheet()).body.error.code).toBe('UNDONE_SINCE');
  });

  it('people without payments:edit, and another company', async () => {
    const h = await held(kit, co, (await invoice(co, 10_000)).id, { said: 11_600 });
    await confirm(co.c, co.base, h.arrival, { outcome: 'client_credit' });
    for (const who of [acc, viewer]) expect((await undo(h.arrival, who.c)).plan.status).toBe(403);
    expect((await other.c.post(`${other.base}/arrivals/${h.arrival}/undo/plan`)).status).toBe(404);
    expect((await other.c.post(`${other.base}/arrivals/${h.arrival}/reopen`, { reason: 'Mine now' })).status).toBe(404);
    expect((await undo(h.arrival, second.c)).done.status).toBe(200);
  });
});

describe('what the last review of part 1 left', () => {
  it('N1: a late callback whose code is typed already under "bank" goes through, posts nothing twice, and leaves the note', async () => {
    const [inv, inv2] = [await invoice(other, 10_000), await invoice(other, 10_000)];
    await other.c.put(`${other.base}/settings/payments/mpesa`, { enabled: true, type: 'paybill', shortcode: '174379', consumerKey: 'consumerKey123', consumerSecret: 'consumerSecret123', passkey: 'passkey-sandbox-123' }); // gitleaks:allow (made-up test keys)
    const token = (await other.c.post(`${other.base}/documents/invoice/${inv.id}/link`)).body.token as string;
    const anon = new Client(kit.app);
    const started = await anon.post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0712 345 678' });
    expect(started.body, JSON.stringify(started.body)).toMatchObject({ status: 'pending' });
    const push = kit.fake.stk.at(-1)!;
    // Settled under its checkout id, by the sweep's question; its code hasn't come yet.
    kit.fake.query = '0';
    kit.clock.ms += 120_000;
    const { paymentSweepJob } = await import('../src/services/payments.js');
    const { runJobBody } = await import('../src/worker.js');
    await runJobBody(kit.deps, paymentSweepJob);
    const attempt = await one<{ id: string; status: string }>(`select id, status from payment_attempts where invoice_id = $1`, [inv.id]);
    expect(attempt.status).toBe('succeeded');
    const typed = await other.c.post(`${other.base}/invoices/${inv2.id}/receipts`, { date: '2026-12-10', channel: 'bank', amount: 11_600, reference: 'SKLATEBNK1', requestKey: randomUUID() });
    expect(typed.status).toBe(201);
    const n = (await one<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1`, [other.companyId])).n;
    const r = await kit.app.inject({ method: 'POST', url: new URL(push.callbackUrl).pathname, payload: stkCallback(push.checkoutId, 0, 116, 'SKLATEBNK1') });
    expect(r.statusCode).toBe(200);
    await kit.flush();
    expect((await one<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1`, [other.companyId])).n).toBe(n);
    expect(await one(`select provider_reference as code, detail->>'callbackResult' as said from payment_attempts where id = $1`, [attempt.id])).toEqual({ code: 'SKLATEBNK1', said: '0' });
    expect(await all(`select detail->>'otherArrival' as other from audit_log where action = 'payment.possible_duplicate' and company_id = $1`, [other.companyId])).toEqual([{ other: typed.body.arrivalId }]);
  });
});
