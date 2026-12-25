import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { holdLeftOver, lateWord } from '../src/services/inbox.js';
import { Client, line, makeKit, SK, stkCallback, type Kit, type member } from './gate2-kit.js';
import { company, confirm, customRole, entriesOf, held, invoice, team, type Co } from './inbox-kit.js';

// The payments inbox, part 1 (G2-05, migration 0053), through the API: what a person can say a waiting
// payment was for, line by line, and what is refused. The same rules against plain SQL are in
// inbox-guards.test.ts; two people at once in inbox.race.test.ts.

type Mem = Awaited<ReturnType<typeof member>>;
let kit: Kit;
let co: Co;
let other: Co;
let acc: Mem;
let billing: Mem;
let viewer: Mem;
let hr: Mem;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const status = async (id: string) => (await co.c.get(`${co.base}/invoices/${id}`)).body.status as string;
const inbox = async (c: Client = co.c) => (await c.get(`${co.base}/arrivals/to-confirm`)).body;
const waiting = async (arrival: string) => (await inbox()).items.find((i: { id: string }) => i.id === arrival);
const typeIn = (inv: string, o: Record<string, unknown>, c: Client = co.c) => c.post(`${co.base}/invoices/${inv}/receipts`, { date: '2026-12-08', channel: 'mpesa', amount: 100, reference: 'SKTYPED001', requestKey: randomUUID(), ...o });
const reverse = (receipt: string) => co.c.post(`${co.base}/receipts/${receipt}/reversal`, { reason: 'Typed wrongly' });
const profit = async (basis: string, from: string, to: string) => (await co.c.get(`${co.base}/reports/profit-and-loss?from=${from}&to=${to}&basis=${basis}`)).body.totals.revenue as number;

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'));
  co = await company(kit, 'ian@inbox.co.ke', 'Inbox Ltd');
  other = await company(kit, 'boss@elsewhere.co.ke', 'Elsewhere Ltd');
  const join = team(kit, co, 'inbox.co.ke');
  acc = await join('Accountant');
  billing = await join('Billing');
  viewer = await join('Viewer');
  hr = await join('HR');
}, 60_000);
afterAll(async () => {
  await kit.close();
});

// The inbox takes 60 requests a minute from one person: each test starts in a minute of its own.
beforeEach(() => {
  kit.clock.ms += 61_000;
});

describe('what a waiting payment was for', () => {
  it('one invoice in full: one entry, one receipt, in the name of the person confirming', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 116_000 });
    const { plan, done } = await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] });
    expect(plan.body).toMatchObject({ amount: 116_000, rest: 0, postedOn: '2026-12-08', needsCheck: false, shares: [{ cash: 116_000, withheldIncomeTax: 0, kind: 'full', leaves: 0 }] });
    expect(plan.body.lines.join(' ')).toContain(`${inv.number} is then paid in full.`);
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({ state: 'confirmed', credit: 0, replayed: false, receipts: [{ amount: 116_000, invoice: { id: inv.id } }] });
    expect(await entriesOf(kit, h.arrival)).toEqual([{ type: 'receipt', date: '2026-12-08', document_id: inv.id, lines: [['1020', 116_000, 0], ['1100', 0, 116_000]] }]);
    expect(await one(`select a.confirmed_by, r.created_by, r.reference, r.channel, p.status, p.receipt_id = r.id as linked from arrivals a join receipts r on r.arrival_id = a.id join payment_attempts p on p.id = a.attempt_id where a.id = $1`, [h.arrival]))
      .toEqual({ confirmed_by: acc.id, created_by: acc.id, reference: h.reference, channel: 'mpesa', status: 'resolved', linked: true });
    expect(await status(inv.id)).toBe('paid');
    // Its own timeline, with the details written down for each kind of line and nothing else.
    expect((await co.c.get(`${co.base}/arrivals/${h.arrival}`)).body.timeline).toEqual([
      expect.objectContaining({ kind: 'arrived', by: null, detail: { amount: 116_000, channel: 'mpesa', case: 'amount_differs' } }),
      expect.objectContaining({ kind: 'confirmed', by: expect.any(String), detail: { amount: 116_000, channel: 'mpesa', invoices: [inv.number], credit: 0 } }),
    ]);
    expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).plan.body.error.code).toBe('ALREADY_DECIDED');
  });

  it('a held Paystack payment confirmed as a part payment uses Paystack’s amount, not the one asked', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { provider: 'paystack', asked: 116_000, detail: { paystack: { reference: 'x', currency: 'KES', amount: 58_000, domain: 'live', expected: 116_000, expectedDomain: 'live' } } });
    expect(await waiting(h.arrival)).toMatchObject({ amount: 58_000, case: 'amount_differs', actions: ['record'], asked: { amount: 116_000, invoice: { id: inv.id } }, arrivedOn: '2026-12-08' });
    const { done } = await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] });
    expect(done.status).toBe(201);
    expect((await entriesOf(kit, h.arrival))[0]!.lines).toEqual([['1025', 58_000, 0], ['1100', 0, 58_000]]);
    expect(await status(inv.id)).toBe('part_paid');
  });

  it('tax the client kept back: only at the exact amounts, a shilling either way', async () => {
    // Net 100,000, VAT 16,000: 5% is 5,000 and 2% is 2,000.
    const cases: [number, string, number, number, number][] = [
      [111_000, 'full_less_wht', 5_000, 0, 0], [111_100, 'full_less_wht', 5_000, 0, 100], [110_900, 'full_less_wht', 5_000, 0, 0],
      [109_000, 'full_less_wht_and_whvat', 5_000, 2_000, 0], [114_000, 'full_less_whvat', 0, 2_000, 0],
      [111_101, 'partial', 0, 0, 0], [110_899, 'partial', 0, 0, 0],
    ];
    for (const [amount, kind, wht, whvat, rest] of cases) {
      const inv = await invoice(co, 100_000);
      const h = await held(kit, co, inv.id, { said: amount });
      const { plan, done } = await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] });
      expect(plan.body, String(amount)).toMatchObject({ rest, shares: [{ kind, withheldIncomeTax: wht, withheldVat: whvat, cash: amount - rest }] });
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      const owed = 116_000 - (amount - rest) - wht - whvat;
      expect((await co.c.get(`${co.base}/invoices/${inv.id}`)).body.outstanding, String(amount)).toBe(owed);
    }
    // "The shortfall stays owed": no tax is found in it.
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 111_000 });
    expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id], treat: 'part' })).plan.body.shares).toMatchObject([{ kind: 'partial', withheldIncomeTax: 0, leaves: 5_000 }]);
  });

  it('several invoices: one entry each, one arrival; all less tax; in the order given; and never one the money doesn’t reach', async () => {
    const [a, b] = [await invoice(co, 100_000), await invoice(co, 200_000)];
    const full = await held(kit, co, a.id, { said: 348_000 });
    const r = await confirm(acc.c, co.base, full.arrival, { outcome: 'invoices', invoiceIds: [a.id, b.id] });
    expect(r.done.status, JSON.stringify(r.done.body)).toBe(201);
    expect((await entriesOf(kit, full.arrival)).map((e) => [e.type, e.document_id, e.lines])).toEqual([
      ['receipt', a.id, [['1020', 116_000, 0], ['1100', 0, 116_000]]], ['receipt', b.id, [['1020', 232_000, 0], ['1100', 0, 232_000]]]]);
    expect([await status(a.id), await status(b.id)]).toEqual(['paid', 'paid']);

    const [c, d] = [await invoice(co, 100_000), await invoice(co, 200_000)];
    const less = await held(kit, co, c.id, { said: 333_000 });
    expect((await confirm(acc.c, co.base, less.arrival, { outcome: 'invoices', invoiceIds: [c.id, d.id] })).done.body.receipts).toHaveLength(2);
    expect((await entriesOf(kit, less.arrival)).map((e) => e.lines)).toEqual([
      [['1020', 111_000, 0], ['1145', 5_000, 0], ['1100', 0, 116_000]], [['1020', 222_000, 0], ['1145', 10_000, 0], ['1100', 0, 232_000]]]);

    const [e, f] = [await invoice(co, 100_000), await invoice(co, 200_000)];
    const some = await held(kit, co, e.id, { said: 250_000 });
    const plan = (await acc.c.post(`${co.base}/arrivals/${some.arrival}/plan`, { outcome: 'invoices', invoiceIds: [f.id, e.id] })).body;
    expect(plan.shares).toMatchObject([{ invoice: { id: f.id }, cash: 232_000, kind: 'full' }, { invoice: { id: e.id }, cash: 18_000, kind: 'partial' }]);
    const g = await invoice(co, 50_000);
    const short = await acc.c.post(`${co.base}/arrivals/${some.arrival}/plan`, { outcome: 'invoices', invoiceIds: [f.id, e.id, g.id] });
    expect(short.body.error).toMatchObject({ code: 'NOT_ENOUGH', message: expect.stringContaining(g.number) });
    await confirm(acc.c, co.base, some.arrival, { outcome: 'invoices', invoiceIds: [f.id, e.id] });
  });

  it('the rest goes to the client’s credit, in its own entry, and an invoice is never settled beyond its total', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 150_000 });
    const { plan, done } = await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] });
    expect(plan.body).toMatchObject({ rest: 34_000, lines: expect.arrayContaining([expect.stringContaining('KES 340 is kept as Jaribio Clinic’s credit.')]) });
    expect(done.body).toMatchObject({ credit: 34_000 });
    expect((await entriesOf(kit, h.arrival)).map((e) => [e.type, e.document_id, e.lines])).toEqual([
      ['receipt', inv.id, [['1020', 116_000, 0], ['1100', 0, 116_000]]], ['other_receipt', null, [['1020', 34_000, 0], ['2025', 0, 34_000]]]]);
    expect(await one(`select created_by, client_id, invoice_id from client_credits where arrival_id = $1`, [h.arrival])).toEqual({ created_by: acc.id, client_id: co.clientId, invoice_id: inv.id });
    // Money in shows both parts, and they add up to what arrived.
    const list = (await co.c.get(`${co.base}/payments`)).body.items.filter((x: { arrival: { id: string } | null }) => x.arrival?.id === h.arrival);
    expect(list.map((x: { kind: string; amount: number; invoice: unknown }) => [x.kind, x.amount, !!x.invoice]).sort()).toEqual([['credit', 34_000, false], ['invoice', 116_000, true]]);
  });

  it('kept whole as the client’s credit, also for a client archived since', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 20_000 });
    expect((await acc.c.post(`${co.base}/arrivals/${h.arrival}/plan`, { outcome: 'client_credit', clientId: co.otherClientId })).body.error.code).toBe('OTHER_CLIENT');
    await kit.pg.query(`update clients set archived_at = now() where id = $1`, [co.clientId]);
    const { done } = await confirm(acc.c, co.base, h.arrival, { outcome: 'client_credit' });
    await kit.pg.query(`update clients set archived_at = null where id = $1`, [co.clientId]);
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ state: 'confirmed', credit: 20_000, receipts: [] });
    expect(await entriesOf(kit, h.arrival)).toEqual([{ type: 'other_receipt', date: '2026-12-08', document_id: null, lines: [['1020', 20_000, 0], ['2025', 0, 20_000]] }]);
  });

  it('money that came before its invoice is credit first, used on the invoice’s date, and counts as income then', async () => {
    const early = await invoice(co, 100_000, { issueDate: '2026-12-09' });
    const h = await held(kit, co, early.id, { said: 111_000, paidOn: '2026-11-20' });
    const before = [await profit('cash', '2026-11-01', '2026-11-30'), await profit('cash', '2026-12-01', '2026-12-31')];
    const { plan, done } = await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [early.id] });
    expect(plan.body).toMatchObject({ shares: [{ creditFirst: true, postedOn: '2026-12-09', withheldIncomeTax: 5_000 }], rest: 0, postedOn: '2026-11-20' });
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ credit: 0, receipts: [{ number: null, fromCredit: true, amount: 111_000 }] });
    expect(await entriesOf(kit, h.arrival)).toEqual([
      { type: 'other_receipt', date: '2026-11-20', document_id: null, lines: [['1020', 111_000, 0], ['2025', 0, 111_000]] },
      { type: 'credit_applied', date: '2026-12-09', document_id: early.id, lines: [['2025', 111_000, 0], ['1145', 5_000, 0], ['1100', 0, 116_000]] }]);
    expect(await status(early.id)).toBe('paid');
    // Cash basis: nothing in November, the invoice's income in December. Cash flow: from clients, in November.
    expect([await profit('cash', '2026-11-01', '2026-11-30'), await profit('cash', '2026-12-01', '2026-12-31')]).toEqual([before[0], before[1]! + 100_000]);
    const flow = (await co.c.get(`${co.base}/reports/cash-flow?from=2026-11-01&to=2026-11-30`)).body;
    expect([flow.totals.clients, flow.totals.other]).toEqual([111_000, 0]);
    // The certificate for the tax they kept back is recorded as for any payment.
    expect((await acc.c.post(`${co.base}/receipts/${done.body.receipts[0].id}/certificate`, { number: 'KRA-INBOX-1', date: '2026-12-10' })).status).toBeLessThan(300);
  });

  it('M12: no tax on early money when part of it stays as credit; one invoice before and one after', async () => {
    const inv = await invoice(co, 100_000, { issueDate: '2026-12-09' });
    const h = await held(kit, co, inv.id, { said: 200_000, paidOn: '2026-12-02' });
    const r = await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] });
    expect(r.plan.body).toMatchObject({ rest: 84_000, shares: [{ cash: 116_000, withheldIncomeTax: 0 }] });
    expect(r.done.body).toMatchObject({ credit: 84_000 });
    const [older, newer] = [await invoice(co, 100_000), await invoice(co, 100_000, { issueDate: '2026-12-09' })];
    const mixed = await held(kit, co, older.id, { said: 232_000 });
    await confirm(acc.c, co.base, mixed.arrival, { outcome: 'invoices', invoiceIds: [older.id, newer.id] });
    expect((await entriesOf(kit, mixed.arrival)).map((e) => [e.type, e.date])).toEqual([['receipt', '2026-12-08'], ['other_receipt', '2026-12-08'], ['credit_applied', '2026-12-09']]);
    const future = await invoice(co, 100_000, { issueDate: '2026-12-20' });
    const wait = await held(kit, co, future.id, { said: 116_000 });
    expect((await acc.c.post(`${co.base}/arrivals/${wait.arrival}/plan`, { outcome: 'invoices', invoiceIds: [future.id] })).body.error.code).toBe('NOT_ISSUED_YET');
    expect((await confirm(acc.c, co.base, wait.arrival, { outcome: 'client_credit' })).done.status).toBe(201);
  });
});

describe('what is confirmed is what was shown', () => {
  it('ignores amounts, accounts, dates and currencies in the request', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 58_000 });
    const lies = { amount: 1, amountMinor: 116_000, moneyAccountId: randomUUID(), account: '1010', date: '2026-01-01', arrivedOn: '2026-01-01', currency: 'USD', companyId: other.companyId, shares: [{ invoiceId: inv.id, cash: 1 }] };
    const { done } = await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id], ...lies });
    expect(done.status).toBe(201);
    expect(await entriesOf(kit, h.arrival)).toEqual([{ type: 'receipt', date: '2026-12-08', document_id: inv.id, lines: [['1020', 58_000, 0], ['1100', 0, 58_000]] }]);
  });

  it('refuses a plan that would come out differently now, with the new one', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 116_000 });
    const body = { outcome: 'invoices', invoiceIds: [inv.id] };
    const shown = (await acc.c.post(`${co.base}/arrivals/${h.arrival}/plan`, body)).body;
    await typeIn(inv.id, { amount: 16_000, reference: 'SKCHANGE01' });
    const refused = await acc.c.post(`${co.base}/arrivals/${h.arrival}/confirm`, { ...body, stamp: shown.stamp, requestKey: randomUUID() });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'CHANGED_LOOK_AGAIN', details: { plan: { rest: 16_000 } } });
    expect((await one<{ s: string }>(`select state as s from arrivals where id = $1`, [h.arrival])).s).toBe('to_confirm');
    // A credit note since: the same.
    const again = (await acc.c.post(`${co.base}/arrivals/${h.arrival}/plan`, body)).body;
    await co.c.post(`${co.base}/invoices/${inv.id}/credit-notes`, { date: '2026-12-10', reason: 'Less work done', lines: [{ line: 0, net: 10_000 }] });
    expect((await acc.c.post(`${co.base}/arrivals/${h.arrival}/confirm`, { ...body, stamp: again.stamp, requestKey: randomUUID() })).body.error.code).toBe('CHANGED_LOOK_AGAIN');
    expect((await acc.c.post(`${co.base}/arrivals/${h.arrival}/confirm`, { ...body, requestKey: randomUUID() })).body.error.code).toBe('STAMP_REQUIRED');
  });

  it('records a repeated key once, and never for another payment or another person', async () => {
    const inv = await invoice(co, 100_000);
    const [h, h2] = [await held(kit, co, inv.id, { said: 30_000 }), await held(kit, co, inv.id, { said: 30_000 })];
    const body = { outcome: 'invoices', invoiceIds: [inv.id] };
    const stamp = (await acc.c.post(`${co.base}/arrivals/${h.arrival}/plan`, body)).body.stamp;
    const send = { ...body, stamp, requestKey: randomUUID() };
    const first = await acc.c.post(`${co.base}/arrivals/${h.arrival}/confirm`, send);
    const second = await acc.c.post(`${co.base}/arrivals/${h.arrival}/confirm`, send);
    expect([first.status, second.status]).toEqual([201, 200]);
    expect(second.body).toEqual({ ...first.body, replayed: true });
    expect((await acc.c.post(`${co.base}/arrivals/${h2.arrival}/confirm`, send)).body.error.code).toBe('REQUEST_KEY_USED');
    expect((await co.c.post(`${co.base}/arrivals/${h.arrival}/confirm`, send)).body.error.code).toBe('REQUEST_KEY_USED');
    expect((await one<{ n: number }>(`select count(*)::int as n from receipts where invoice_id = $1`, [inv.id])).n).toBe(1);
    await confirm(acc.c, co.base, h2.arrival, { outcome: 'client_credit' });
  });

  it('a locked day is posted today and the arrival keeps its own; with today locked too, nothing is', async () => {
    const o = await company(kit, 'ian@locked.co.ke', 'Locked Ltd');
    const inv = await invoice(o, 100_000, { issueDate: '2026-11-02' });
    const h = await held(kit, o, inv.id, { said: 116_000, paidOn: '2026-11-20' });
    expect((await o.c.post(`${o.base}/books/lock`, { through: '2026-11-30' })).status).toBeLessThan(300);
    const { plan, done } = await confirm(o.c, o.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] });
    expect(plan.body.postedOn).toBe('2026-12-10');
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect((await entriesOf(kit, h.arrival))[0]!.date).toBe('2026-12-10');
    expect((await one<{ d: string }>(`select arrived_on::text as d from arrivals where id = $1`, [h.arrival])).d).toBe('2026-11-20');
    const next = await held(kit, o, (await invoice(o, 10_000)).id, { said: 11_600 });
    await kit.pg.query(`update period_locks set locked_through = '2026-12-10' where company_id = $1`, [o.companyId]);
    expect((await o.c.post(`${o.base}/arrivals/${next.arrival}/plan`, { outcome: 'client_credit' })).body.error.code).toBe('PERIOD_LOCKED');
  });
});

describe('the same payment, already in the books', () => {
  it('with the same reference: nothing is posted, the typed payment is confirmed by the provider and stays', async () => {
    const inv = await invoice(co, 100_000);
    const typed = (await typeIn(inv.id, { amount: 116_000, reference: 'SKSAME0001' })).body;
    const h = await held(kit, co, inv.id, { reason: 'already recorded', asked: 116_000, code: 'SKSAME0001' });
    const row = await waiting(h.arrival);
    expect(row).toMatchObject({ actions: ['same_payment'], holder: { arrivalId: typed.arrivalId, receipt: { number: typed.number } } });
    // It can't be confirmed beside it.
    expect((await acc.c.post(`${co.base}/arrivals/${h.arrival}/plan`, { outcome: 'client_credit' })).body.error).toMatchObject({ code: 'ALREADY_IN_BOOKS' });
    const entries = (await one<{ n: number }>(`select count(*)::int as n from journal_entries`)).n;
    const { done } = await confirm(acc.c, co.base, h.arrival, { outcome: 'same_payment' });
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ state: 'set_aside', sameAs: typed.arrivalId, receipts: [] });
    expect((await one<{ n: number }>(`select count(*)::int as n from journal_entries`)).n).toBe(entries);
    // The code still finds the first payment; and that payment can no longer be reversed away.
    expect((await typeIn(inv.id, { amount: 100, reference: 'SKSAME0001' })).body.error.code).toBe('ALREADY_PAID');
    expect((await reverse(typed.receiptId)).body.error.code).toBe('PAID_ONLINE');
  });

  it('with no shared reference: only a typed payment nobody else reported, of that client, amount and account, within a week', async () => {
    const inv = await invoice(co, 40_000);
    const typed = (await typeIn(inv.id, { amount: 46_400, reference: 'SKTWIN0001', date: '2026-12-01' })).body;
    const make = (o: Parameters<typeof held>[3]) => held(kit, co, inv.id, { said: 46_400, ...o });
    const same = (h: string) => confirm(acc.c, co.base, h, { outcome: 'same_payment', sameAs: typed.arrivalId });
    const late = await make({ paidOn: '2026-12-09' });
    expect((await same(late.arrival)).plan.body.error).toMatchObject({ code: 'NOT_THE_SAME', message: expect.stringContaining('8 days apart') });
    const more = await make({ said: 46_500, paidOn: '2026-12-02' });
    expect((await same(more.arrival)).plan.body.error.code).toBe('NOT_THE_SAME');
    const paystack = await held(kit, co, inv.id, { provider: 'paystack', paidOn: '2026-12-02', detail: { paystack: { currency: 'KES', amount: 46_400, domain: 'live', expectedDomain: 'live' } } });
    expect((await same(paystack.arrival)).plan.body.error.message).toContain('another account');
    const theirs = await invoice(co, 40_000, { clientId: co.otherClientId });
    const foreign = await held(kit, co, theirs.id, { said: 46_400, paidOn: '2026-12-02' });
    expect((await same(foreign.arrival)).plan.body.error.message).toContain('another client');
    const twin = await make({ paidOn: '2026-12-02' });
    expect((await waiting(twin.arrival)).couldBe).toMatchObject([{ arrivalId: typed.arrivalId }]);
    expect((await waiting(twin.arrival)).suggestion?.preselect ?? false).toBe(false);
    expect((await same(twin.arrival)).done.status).toBe(201);
    // One typed payment takes in one online payment: a second real one is never folded into it.
    const second = await make({ paidOn: '2026-12-02' });
    expect((await same(second.arrival)).plan.body.error.message).toContain('a second one');
    // Set aside, it is no target either.
    expect((await confirm(acc.c, co.base, second.arrival, { outcome: 'same_payment', sameAs: twin.arrival })).plan.body.error.code).toBe('NOT_THE_SAME');
    for (const h of [late, more, paystack, second]) expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'client_credit' })).done.status).toBe(201);
    expect((await confirm(acc.c, co.base, foreign.arrival, { outcome: 'client_credit' })).done.status).toBe(201);
  });

  it('M6: one reference is one payment, also when the other is a provider’s; another amount waits for the owner', async () => {
    const inv = await invoice(co, 100_000);
    const first = await held(kit, co, inv.id, { said: 50_000, code: 'SKTWICE001' });
    await confirm(acc.c, co.base, first.arrival, { outcome: 'invoices', invoiceIds: [inv.id] });
    const echo = await held(kit, co, inv.id, { said: 50_000, code: 'SKTWICE001' });
    expect((await waiting(echo.arrival)).actions).toEqual(['same_payment']);
    expect((await confirm(acc.c, co.base, echo.arrival, { outcome: 'same_payment' })).done.status).toBe(201);
    const odd = await held(kit, co, inv.id, { said: 60_000, code: 'SKTWICE001' });
    expect((await waiting(odd.arrival)).actions).toEqual(['owner']);
    expect((await confirm(acc.c, co.base, odd.arrival, { outcome: 'same_payment' })).plan.body.error.code).toBe('OWNER_DECIDES');
    expect((await confirm(co.c, co.base, odd.arrival, { outcome: 'client_credit' })).plan.body.error.code).toBe('ALREADY_IN_BOOKS');
  });

  it('M4: the wrong one is reversed, its reference goes to the waiting payment at once, and that is then confirmed', async () => {
    const inv = await invoice(co, 100_000);
    const typed = (await typeIn(inv.id, { amount: 11_600, reference: 'SKWRONG001' })).body;
    const h = await held(kit, co, inv.id, { reason: 'already recorded', asked: 116_000, code: 'SKWRONG001' });
    expect((await waiting(h.arrival)).actions).toEqual(['reverse_first']);
    expect((await reverse(typed.receiptId)).status).toBe(201);
    expect((await one<{ id: string; kind: string }>(`select arrival_id as id, kind from arrival_refs where reference = 'SKWRONG001' and released_at is null`))).toEqual({ id: h.arrival, kind: 'typed' });
    // Typed again before it is confirmed, with the wrong amount: refused, and told what is waiting.
    expect((await typeIn(inv.id, { amount: 11_600, reference: 'SKWRONG001' })).body.error).toMatchObject({ code: 'WAITING_TO_CONFIRM', details: { amount: 116_000, date: '2026-12-08' } });
    expect((await waiting(h.arrival)).actions).toEqual(['record']);
    expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    expect(await status(inv.id)).toBe('paid');
  });
});

describe('whose money it is (M5)', () => {
  it('stays with the client whose invoice was opened to pay it', async () => {
    const [mine, theirs] = [await invoice(co, 100_000), await invoice(co, 100_000, { clientId: co.otherClientId })];
    const h = await held(kit, co, mine.id, { said: 116_000 });
    expect((await one(`select client_id from arrivals where id = $1`, [h.arrival]))).toEqual({ client_id: null });
    const row = await waiting(h.arrival);
    expect(row.openInvoices.map((i: { id: string }) => i.id)).toContain(mine.id);
    expect(row.openInvoices.map((i: { id: string }) => i.id)).not.toContain(theirs.id);
    for (const ids of [[theirs.id], [mine.id, theirs.id]]) {
      expect((await co.c.post(`${co.base}/arrivals/${h.arrival}/plan`, { outcome: 'invoices', invoiceIds: ids })).body.error.code).toBe('OTHER_CLIENT');
    }
    expect((await typeIn(theirs.id, { amount: 116_000, reference: h.reference })).body.error.code).toBe('OTHER_CLIENT');
    expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [mine.id] })).done.status).toBe(201);
  });

  it('refuses invoices that can’t take money, in words', async () => {
    const paid = await invoice(co, 10_000);
    await typeIn(paid.id, { amount: 11_600, reference: 'SKPAID0001' });
    const h = await held(kit, co, paid.id, { said: 11_600 });
    expect((await acc.c.post(`${co.base}/arrivals/${h.arrival}/plan`, { outcome: 'invoices', invoiceIds: [paid.id] })).body.error.code).toBe('ALREADY_PAID');
    const usd = await invoice(co, 10_000);
    await kit.pg.query(`update invoices set currency = 'USD' where id = $1`, [usd.id]);
    expect((await acc.c.post(`${co.base}/arrivals/${h.arrival}/plan`, { outcome: 'invoices', invoiceIds: [usd.id] })).body.error.code).toBe('NOT_KES');
    expect((await acc.c.post(`${co.base}/arrivals/${h.arrival}/plan`, { outcome: 'invoices', invoiceIds: [randomUUID()] })).status).toBe(404);
    expect((await acc.c.post(`${co.base}/arrivals/${h.arrival}/plan`, { outcome: 'a_gift' })).body.error.code).toBe('INVALID_OUTCOME');
    await confirm(acc.c, co.base, h.arrival, { outcome: 'client_credit' });
  });
});

describe('payments the provider didn’t confirm, tests, and money that isn’t in shillings', () => {
  it('needs "I checked" for money M-Pesa didn’t confirm, and keeps it as typed evidence', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { reason: 'callback and status query disagree', said: 116_000 });
    expect(await waiting(h.arrival)).toMatchObject({ case: 'provider_disagrees', providerConfirmed: false, actions: ['record', 'provider_says_not_paid'] });
    const body = { outcome: 'invoices', invoiceIds: [inv.id] };
    expect((await confirm(acc.c, co.base, h.arrival, body)).done.body.error.code).toBe('CHECK_REQUIRED');
    expect((await confirm(acc.c, co.base, h.arrival, body, { checked: true })).done.status).toBe(201);
    expect((await kit.pg.query(`select kind, rank, added_by from arrival_evidence where arrival_id = $1 order by rank`, [h.arrival])).rows).toEqual([{ kind: 'webhook', rank: 3, added_by: null }, { kind: 'typed', rank: 4, added_by: acc.id }]);
  });

  it('a test payment is only ever set aside; money the provider confirmed never is', async () => {
    const inv = await invoice(co, 100_000);
    const test = await held(kit, co, inv.id, { provider: 'paystack', detail: { paystack: { currency: 'KES', amount: 116_000, domain: 'test', expectedDomain: 'live' } } });
    expect((await waiting(test.arrival)).actions).toEqual(['test_payment']);
    expect((await confirm(acc.c, co.base, test.arrival, { outcome: 'client_credit' })).plan.body.error.code).toBe('TEST_PAYMENT');
    const dismiss = (attempt: string, reason: string, c = acc.c) => c.post(`${co.base}/payments/review/${attempt}/dismiss`, { reason });
    expect((await dismiss(test.attempt, 'provider_says_not_paid')).body.error.code).toBe('REASON_DOES_NOT_FIT');
    expect((await dismiss(test.attempt, 'test_payment')).body).toEqual({ ok: true });
    expect(await one(`select a.state, a.set_aside_reason, a.set_aside_by, p.status from arrivals a join payment_attempts p on p.id = a.attempt_id where a.id = $1`, [test.arrival])).toEqual({ state: 'set_aside', set_aside_reason: 'test_payment', set_aside_by: acc.id, status: 'dismissed' });
    const real = await held(kit, co, inv.id, { said: 50_000 });
    for (const reason of ['test_payment', 'provider_says_not_paid']) expect((await dismiss(real.attempt, reason)).body.error.code).toBe('REASON_DOES_NOT_FIT');
    // A code that was set aside is not typed in as another payment (the owner's reopening is G2-06).
    const gone = await held(kit, co, inv.id, { reason: 'paid but not confirmed in time', said: 50_000 });
    expect((await dismiss(gone.attempt, 'provider_says_not_paid')).body).toEqual({ ok: true });
    expect((await typeIn(inv.id, { amount: 50_000, reference: gone.reference })).body.error.code).toBe('SET_ASIDE');
    await confirm(acc.c, co.base, real.arrival, { outcome: 'client_credit' });
  });

  it('M7: money set aside as never paid comes back on the list when M-Pesa confirms it after all', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { reason: 'paid but not confirmed in time', said: 116_000 });
    await acc.c.post(`${co.base}/payments/review/${h.attempt}/dismiss`, { reason: 'provider_says_not_paid' });
    const count = async () => (await co.c.get(`${co.base}/home`)).body.attention.find((x: { kind: string }) => x.kind === 'arrivals_to_confirm')?.count ?? 0;
    const before = await count();
    await lateWord(kit.deps, co.companyId, h.attempt, 'SKLATER001', async () => '1032');
    expect((await inbox()).confirmedSince).toEqual([]);
    await lateWord(kit.deps, co.companyId, h.attempt, 'SKLATER001', async () => '0');
    await lateWord(kit.deps, co.companyId, h.attempt, 'SKLATER001', async () => '0');
    expect((await inbox()).confirmedSince).toMatchObject([{ id: h.arrival, amount: 116_000, providerConfirmed: true, decidedBy: 'accountant' }]);
    expect(await count()).toBe(before + 1);
    expect((await co.c.get(`${co.base}/arrivals/${h.arrival}`)).body.timeline.map((t: { kind: string }) => t.kind)).toEqual(['arrived', 'set_aside', 'evidence_added', 'evidence_added']);
    expect((await one<{ n: number }>(`select count(*)::int as n from arrival_evidence where arrival_id = $1 and rank = 1`, [h.arrival])).n).toBe(1);
    // A waiting one confirmed late needs no "I checked", and can no longer be set aside as not paid.
    const w = await held(kit, co, inv.id, { reason: 'paid but not confirmed in time', said: 116_000 });
    await lateWord(kit.deps, co.companyId, w.attempt, 'SKLATER002', async () => '0');
    expect(await waiting(w.arrival)).toMatchObject({ providerConfirmed: true, actions: ['record'] });
    expect((await confirm(acc.c, co.base, w.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
  });

  it('M8: a payment in another currency is listed with no amount, and closed by recording what reached the bank', async () => {
    const inv = await invoice(co, 100_000);
    const usd = await held(kit, co, inv.id, { provider: 'paystack', asked: 116_000, detail: { paystack: { currency: 'USD', amount: 900, domain: 'live', expectedDomain: 'live' } } });
    expect(usd.arrival).toBe('');
    expect((await inbox()).held).toMatchObject([{ attemptId: usd.attempt, currency: 'USD', reasons: [], invoice: { id: inv.id } }]);
    for (const reason of ['test_payment', 'provider_says_not_paid']) expect((await co.c.post(`${co.base}/payments/review/${usd.attempt}/dismiss`, { reason })).body.error?.code).toBe('REASON_DOES_NOT_FIT');
    expect((await holdLeftOver(kit.deps)).items).toBe(0);
    const r = await typeIn(inv.id, { channel: 'bank', amount: 115_000, reference: usd.reference });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await one(`select status, receipt_id from payment_attempts where id = $1`, [usd.attempt])).toEqual({ status: 'resolved', receipt_id: r.body.receiptId });
    expect((await inbox()).held).toEqual([]);
    // Typed wrongly and reversed: the payment is on the list again, on Home too, until it is typed again.
    const home = async () => (await co.c.get(`${co.base}/home`)).body.attention.find((x: { kind: string }) => x.kind === 'arrivals_to_confirm')?.count ?? 0;
    const before = await home();
    expect((await reverse(r.body.receiptId)).status).toBe(201);
    expect((await inbox()).held).toMatchObject([{ attemptId: usd.attempt, currency: 'USD', reasons: [] }]);
    expect(await home()).toBe(before + 1);
    const again = await typeIn(inv.id, { channel: 'bank', amount: 114_000, reference: usd.reference.toLowerCase() });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect((await inbox()).held).toEqual([]);
    expect(await home()).toBe(before);
  });

  it('M8: a held payment whose arrival could not be made is listed, and the worker makes it', async () => {
    const inv = await invoice(co, 123_400);
    const h = await held(kit, co, inv.id, { said: 143_144, arrive: false });
    expect((await inbox()).held).toMatchObject([{ attemptId: h.attempt, currency: null }]);
    expect(await holdLeftOver(kit.deps)).toMatchObject({ companies: 1, items: 1, changed: 1, errors: 0 });
    expect(await holdLeftOver(kit.deps)).toMatchObject({ items: 0 });
    const row = (await inbox()).items.find((i: { attemptId: string }) => i.attemptId === h.attempt);
    expect(row).toMatchObject({ amount: 143_144, suggestion: { level: 'strong', preselect: true, invoiceIds: [inv.id] } });
    await confirm(acc.c, co.base, row.id, { outcome: 'client_credit' });
  });
});

describe('one code is one payment, whatever way it is typed', () => {
  it('a waiting payment’s code is refused under every other way, however it is written, and the payment still waits', async () => {
    const [inv, inv2] = [await invoice(co, 100_000), await invoice(co, 100_000)];
    const h = await held(kit, co, inv.id, { said: 116_000 });
    const spaced = ` ${h.reference.slice(0, 3).toLowerCase()} ${h.reference.slice(3)}`;
    for (const [channel, reference] of [['bank', h.reference], ['bank', spaced], ['wise', h.reference.toLowerCase()], ['wise', spaced]]) {
      const r = await typeIn(inv.id, { channel, amount: 116_000, reference });
      expect([r.status, r.body.error?.code], `${channel} ${reference}`).toEqual([409, 'WAITING_TO_CONFIRM']);
      expect(r.body.error.message).toContain('M-Pesa');
    }
    expect((await confirm(co.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv2.id] })).done.status).toBe(201);
    // In the books now: refused again, naming it.
    const r = await typeIn(inv.id, { channel: 'bank', amount: 116_000, reference: spaced });
    expect([r.status, r.body.error.code]).toEqual([409, 'DUPLICATE_PAYMENT']);
    expect(r.body.error.message).toContain(inv2.number);
    expect(r.body.error.details).toMatchObject({ otherMethod: true, invoice: { id: inv2.id } });
    expect((await one<{ n: number }>(`select count(*)::int as n from receipts where reversed_at is null and regexp_replace(reference, '[^A-Z0-9]', '', 'g') = $1`, [h.reference])).n).toBe(1);
  });

  it('typed first under one way: the second is refused under another, "same transfer" or not, and names the first', async () => {
    const [inv, inv2] = [await invoice(co, 100_000), await invoice(co, 100_000)];
    for (const [first, second, code] of [['bank', 'mpesa', 'SKWAYS0001'], ['mpesa', 'bank', 'SKWAYS0002'], ['wise', 'mpesa', 'SKWAYS0003'], ['bank', 'wise', 'SKWAYS0004']]) {
      expect((await typeIn(inv.id, { channel: first, amount: 1_000, reference: code })).status).toBe(201);
      for (const extra of [{}, { sameTransfer: true }]) {
        const r = await typeIn(inv2.id, { channel: second, amount: 1_000, reference: `${code!.slice(0, 4)} ${code!.slice(4)}`.toLowerCase(), ...extra });
        expect([r.status, r.body.error?.code], `${first} then ${second}`).toEqual([409, 'DUPLICATE_PAYMENT']);
        expect(r.body.error.message).toContain(inv.number);
      }
    }
  });

  it('typed under "bank" before the prompt’s money comes: the online one waits and names it, and is confirmed once that is reversed', async () => {
    const inv = await invoice(co, 100_000);
    const t = await typeIn(inv.id, { channel: 'bank', amount: 58_000, reference: 'sk early 01' });
    expect(t.status).toBe(201);
    const h = await held(kit, co, inv.id, { reason: 'already recorded', asked: 58_000, code: 'SKEARLY01' });
    expect(await waiting(h.arrival)).toMatchObject({ actions: ['reverse_first'], holder: { arrivalId: t.body.arrivalId } });
    expect((await confirm(co.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.body.error.code).toBe('ALREADY_IN_BOOKS');
    expect((await reverse(t.body.receiptId)).status).toBe(201);
    for (const channel of ['bank', 'mpesa', 'wise']) expect((await typeIn(inv.id, { channel, amount: 57_000, reference: 'SKEARLY01' })).status, channel).toBe(409);
    expect((await confirm(co.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
  });

  it('a code that comes late and is typed already: the waiting payment names the one that holds it', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { reason: 'paid but not confirmed in time', said: 58_000, code: null });
    const t = await typeIn(inv.id, { channel: 'bank', amount: 58_000, reference: 'SKLATE0009' });
    await lateWord(kit.deps, co.companyId, h.attempt, 'SKLATE0009', async () => '0');
    expect(await waiting(h.arrival)).toMatchObject({ actions: ['reverse_first'], holder: { arrivalId: t.body.arrivalId } });
    expect((await reverse(t.body.receiptId)).status).toBe(201);
    expect((await confirm(co.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    // Decided before its code came: nothing moves, and it is written down.
    const d = await held(kit, co, inv.id, { reason: 'paid but not confirmed in time', said: 10_000, code: null });
    await confirm(co.c, co.base, d.arrival, { outcome: 'client_credit' }, { checked: true });
    await typeIn((await invoice(co, 100_000)).id, { channel: 'mpesa', amount: 10_000, reference: 'SKLATE0010' });
    await lateWord(kit.deps, co.companyId, d.attempt, 'SKLATE0010', async () => '0');
    expect(await one(`select count(*)::int as n from audit_log where action = 'payment.possible_duplicate' and target_id = $1`, [d.arrival])).toEqual({ n: 1 });
  });

  it('two bank accounts keep references of their own', async () => {
    const inv = await invoice(co, 100_000);
    const made = await co.c.post(`${co.base}/money-accounts`, { kind: 'bank', name: 'Second bank' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await typeIn(inv.id, { channel: 'bank', amount: 1_000, reference: 'CHQ 000123' })).status).toBe(201);
    expect((await typeIn(inv.id, { channel: 'bank', amount: 2_000, reference: 'CHQ 000123', moneyAccountId: made.body.id })).body.error.code).toBe('SAME_REFERENCE');
    expect((await typeIn(inv.id, { channel: 'bank', amount: 2_000, reference: 'CHQ 000123', moneyAccountId: made.body.id, sameReference: true })).status).toBe(201);
  });
});

describe('nothing to record, for a payment the provider confirmed', () => {
  it('M2: is refused with no arrival yet: it gets one, and stays on the list', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { reason: 'could not be posted', asked: 116_000, arrive: false });
    for (const reason of ['test_payment', 'provider_says_not_paid']) {
      const r = await co.c.post(`${co.base}/payments/review/${h.attempt}/dismiss`, { reason });
      expect([r.status, r.body.error.code]).toEqual([409, 'REASON_DOES_NOT_FIT']);
    }
    expect((await billing.c.post(`${co.base}/payments/review/${h.attempt}/dismiss`, { reason: 'test_payment' })).status).toBe(403);
    const row = (await inbox()).items.find((i: { attemptId: string }) => i.attemptId === h.attempt);
    expect(row).toMatchObject({ amount: 116_000, actions: ['record'] });
    await confirm(co.c, co.base, row.id, { outcome: 'client_credit' });
  });

  it('L3: a late callback is a hint: a few codes and a few questions an hour, no more', async () => {
    const h = await held(kit, co, (await invoice(co, 100_000)).id, { reason: 'paid but not confirmed in time', said: 116_000, code: null });
    let asked = 0;
    for (let i = 0; i < 9; i += 1) await lateWord(kit.deps, co.companyId, h.attempt, `SKHINT000${i}`, async () => { asked += 1; return '1032'; });
    expect(asked).toBe(5);
    expect((await one<{ n: number }>(`select count(*)::int as n from arrival_refs where arrival_id = $1 and kind = 'mpesa_code'`, [h.arrival])).n).toBe(5);
    await confirm(co.c, co.base, h.arrival, { outcome: 'client_credit' }, { checked: true });
  });
});

describe('the payment sheet and what was there before', () => {
  it('"Record it" confirms the waiting payment, with its own amount and date only, once per submission', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 58_000 });
    expect((await typeIn(inv.id, { amount: 116_000, reference: h.reference })).body.error).toMatchObject({ code: 'WAITING_TO_CONFIRM', message: expect.stringContaining('KES 580') });
    const key = randomUUID();
    const first = await typeIn(inv.id, { amount: 58_000, reference: h.reference, requestKey: key }, acc.c);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ arrivalId: h.arrival, match: 'partial', replayed: false, number: expect.stringMatching(/^RCT-/) });
    const again = await typeIn(inv.id, { amount: 58_000, reference: h.reference, requestKey: key }, acc.c);
    expect([again.status, again.body.receiptId, again.body.replayed]).toEqual([200, first.body.receiptId, true]);
    // A test payment, or one whose reference is taken, is refused exactly as the confirm route refuses it.
    const test = await held(kit, co, inv.id, { provider: 'paystack', detail: { paystack: { currency: 'KES', amount: 58_000, domain: 'test', expectedDomain: 'live' } } });
    expect((await typeIn(inv.id, { channel: 'paystack', amount: 58_000, reference: test.reference })).body.error.code).toBe('TEST_PAYMENT');
  });

  it('O1: tells the waiting amount only to someone who sees payments', async () => {
    await customRole(kit, co.companyId, 'Till', ['payments:create', 'invoices:view']);
    const till = await team(kit, co, 'inbox.co.ke')('Till');
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 58_000 });
    const r = await typeIn(inv.id, { amount: 116_000, reference: h.reference }, till.c);
    expect(r.body.error.code).toBe('WAITING_TO_CONFIRM');
    expect(JSON.stringify(r.body)).not.toMatch(/580|58000|58_000/);
    // And "Nothing to record" is no longer theirs: it takes banking:edit too (Q6), answered 403.
    expect((await till.c.post(`${co.base}/payments/review/${h.attempt}/dismiss`, { reason: 'provider_says_not_paid' })).status).toBe(403);
    await confirm(acc.c, co.base, h.arrival, { outcome: 'client_credit' });
  });

  it('a typed payment above what is owed keeps the rest as credit only when asked, and then stays', async () => {
    const inv = await invoice(co, 100_000);
    const over = { amount: 126_000, reference: 'SKOVER0001', channel: 'bank' };
    expect((await typeIn(inv.id, over)).body.error).toMatchObject({ code: 'OVERPAYMENT', details: { owed: 116_000 } });
    const key = randomUUID();
    const r = await typeIn(inv.id, { ...over, rest: 'client_credit', requestKey: key });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await entriesOf(kit, r.body.arrivalId)).map((e) => [e.type, e.lines])).toEqual([['receipt', [['1010', 116_000, 0], ['1100', 0, 116_000]]], ['other_receipt', [['1010', 10_000, 0], ['2025', 0, 10_000]]]]);
    expect((await typeIn(inv.id, { ...over, rest: 'client_credit', requestKey: key })).body).toMatchObject({ receiptId: r.body.receiptId, replayed: true });
    expect((await reverse(r.body.receiptId)).body.error.code).toBe('PART_HELD_AS_CREDIT');
  });

  it('money a provider reported, and credit used on an invoice, can’t be reversed, in words', async () => {
    const inv = await invoice(co, 100_000, { issueDate: '2026-12-09' });
    const h = await held(kit, co, inv.id, { said: 116_000, paidOn: '2026-12-02' });
    const r = (await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.body;
    expect((await reverse(r.receipts[0].id)).body.error.code).toBe('FROM_CREDIT');
    const plain = await invoice(co, 100_000);
    const p = await held(kit, co, plain.id, { said: 116_000 });
    const q = (await confirm(acc.c, co.base, p.arrival, { outcome: 'invoices', invoiceIds: [plain.id] })).done.body;
    expect((await reverse(q.receipts[0].id)).body.error.code).toBe('PAID_ONLINE');
  });
});

describe('who may do what', () => {
  it('Billing and the Viewer see and can’t decide; others see nothing; another company finds nothing', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 116_000 });
    const body = { outcome: 'client_credit' };
    for (const m of [billing, viewer]) {
      const list = await m.c.get(`${co.base}/arrivals/to-confirm`);
      expect(list.body).toMatchObject({ canConfirm: false, canSetAside: false });
      expect((await m.c.get(`${co.base}/arrivals/${h.arrival}`)).status).toBe(200);
      // 403 before anything is looked up: the same for a payment that doesn't exist.
      for (const id of [h.arrival, randomUUID(), 'nonsense']) for (const verb of ['plan', 'confirm']) expect((await m.c.post(`${co.base}/arrivals/${id}/${verb}`, body)).status).toBe(403);
    }
    expect((await hr.c.get(`${co.base}/arrivals/to-confirm`)).status).toBe(403);
    expect((await hr.c.get(`${co.base}/arrivals/${h.arrival}`)).status).toBe(403);
    for (const path of ['', '/plan', '/confirm']) {
      const r = path ? await other.c.post(`${other.base}/arrivals/${h.arrival}${path}`, { ...body, stamp: 'a'.repeat(64), requestKey: randomUUID() }) : await other.c.get(`${other.base}/arrivals/${h.arrival}`);
      expect(r.status, path).toBe(404);
    }
    expect((await other.c.get(`${other.base}/arrivals/to-confirm`)).body).toMatchObject({ count: 0, items: [], held: [] });
    await confirm(acc.c, co.base, h.arrival, body);
  });

  it('shows open invoices and suggestions only to someone who sees invoices', async () => {
    await customRole(kit, co.companyId, 'Cash desk', ['payments:view']);
    const desk = await team(kit, co, 'inbox.co.ke')('Cash desk');
    const inv = await invoice(co, 777_700);
    const h = await held(kit, co, inv.id, { said: 863_247 });
    const seen = (await inbox(desk.c)).items.find((i: { id: string }) => i.id === h.arrival);
    expect(seen).toMatchObject({ amount: 863_247 });
    expect(seen).not.toHaveProperty('openInvoices');
    expect(seen).not.toHaveProperty('suggestion');
    const full = await waiting(h.arrival);
    expect(full.suggestion).toMatchObject({ level: 'strong', preselect: true, invoiceIds: [inv.id] });
    // Looking changes nothing.
    expect((await one<{ s: string }>(`select state as s from arrivals where id = $1`, [h.arrival])).s).toBe('to_confirm');
    await confirm(acc.c, co.base, h.arrival, { outcome: 'client_credit' });
  });
});

describe('limits', () => {
  it('takes 60 plans a minute from one person, and deciding is counted apart', async () => {
    const path = `${co.base}/arrivals/${randomUUID()}`;
    for (let i = 0; i < 60; i++) expect((await acc.c.post(`${path}/plan`, { outcome: 'client_credit' })).status).toBe(404);
    expect((await acc.c.post(`${path}/plan`, { outcome: 'client_credit' })).status).toBe(429);
    expect((await acc.c.post(`${path}/confirm`, { outcome: 'client_credit', stamp: 'a'.repeat(64), requestKey: randomUUID() })).status).toBe(404);
    expect((await co.c.get(`${co.base}/arrivals/to-confirm`)).status).toBe(200);
  });
});

describe('from the provider to the inbox', () => {
  it('a payment Paystack reports for another amount waits with Paystack’s amount, and later answers change nothing', async () => {
    const o = await company(kit, 'ian@online.co.ke', 'Online Ltd');
    await o.c.put(`${o.base}/settings/payments/paystack`, { publicKey: 'pk_test_abcdefghijklmnop', secretKey: SK, enabled: true });
    await o.c.put(`${o.base}/settings/payments/mpesa`, { enabled: true, type: 'paybill', shortcode: '174379', consumerKey: 'consumerKey123', consumerSecret: 'consumerSecret123', passkey: 'passkey-sandbox-123' }); // gitleaks:allow (made-up test key)
    const inv = (await o.c.post(`${o.base}/invoices`, { clientId: o.clientId, issueDate: '2026-12-01', termsDays: 14, lines: [line('Support', 100_000)] })).body;
    const token = (await o.c.post(`${o.base}/documents/invoice/${inv.id}/link`)).body.token as string;
    const anon = () => new Client(kit.app);
    // M-Pesa: the callback gives another amount than the prompt asked.
    await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0722000111' });
    const push = kit.fake.stk.at(-1)!;
    kit.fake.query = '0';
    await kit.app.inject({ method: 'POST', url: new URL(push.callbackUrl).pathname, payload: stkCallback(push.checkoutId, 0, 1000, 'SKDIFF0001') });
    await kit.flush();
    const list = (await o.c.get(`${o.base}/arrivals/to-confirm`)).body;
    expect(list).toMatchObject({ count: 1, amount: 100_000, items: [{ case: 'amount_differs', amount: 100_000, reference: 'SKDIFF0001', actions: ['record'], asked: { amount: 116_000 } }] });
    expect((await o.c.get(`${o.base}/home`)).body.attention).toContainEqual({ kind: 'arrivals_to_confirm', tone: 'critical', count: 1, amount: 100_000 });
    // The old list still answers, for a release.
    expect((await o.c.get(`${o.base}/payments/review`)).body).toMatchObject([{ code: 'SKDIFF0001', invoice: { id: inv.id } }]);
    // The same callback again makes nothing more.
    await kit.app.inject({ method: 'POST', url: new URL(push.callbackUrl).pathname, payload: stkCallback(push.checkoutId, 0, 1000, 'SKDIFF0001') });
    await kit.flush();
    expect((await o.c.get(`${o.base}/arrivals/to-confirm`)).body.count).toBe(1);
    // Paystack: a live charge while the company is on test keys.
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, { email: 'pay@client.co.ke' })).body.reference as string;
    kit.fake.paystack.set(ref, { status: 'success', reference: ref, amount: 90_000, currency: 'KES', id: 77, paidAt: new Date(kit.clock.ms).toISOString(), channel: 'card', fees: 100, domain: 'live' });
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body.status).toBe('needs_review');
    expect((await o.c.get(`${o.base}/arrivals/to-confirm`)).body.items.map((i: { case: string; amount: number }) => [i.case, i.amount])).toContainEqual(['mode_differs', 90_000]);
  });
});
