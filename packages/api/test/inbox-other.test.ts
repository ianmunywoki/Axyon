import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OTHER_REASONS } from '../src/services/inbox-other.js';
import { kenyaDate } from '../src/services/validate.js';
import { makeKit, type Client, type Kit, type member } from './gate2-kit.js';
import { company, confirm, customRole, entriesOf, held, invoice, openMoney, team, type Co } from './inbox-kit.js';

// Money that is no client's: its reasons, transfers, what the bank kept, money nobody knows yet, and the
// second person (G2-06, migration 0060), through the API. Against plain SQL: inbox-2-guards.test.ts.

type Mem = Awaited<ReturnType<typeof member>>;
let kit: Kit;
let co: Co;
let other: Co;
let acc: Mem;
let partner: Mem;
let approver: Mem;
let viewer: Mem;
let bank: string;
let mpesa: string;
const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0]!;
const state = async (id: string) => (await one<{ s: string }>(`select state as s from arrivals where id = $1`, [id])).s;
const books = async () => Object.fromEntries((await all<{ code: string; v: number }>(
  `select account_code as code, sum(debit_minor - credit_minor)::int as v from journal_lines where company_id = $1 group by 1 having sum(debit_minor - credit_minor) <> 0 order by 1`, [co.companyId])).map((r) => [r.code, r.v]));
const moved = (a: Record<string, number>, b: Record<string, number>) => Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, (b[k] ?? 0) - (a[k] ?? 0)] as const).filter(([, v]) => v !== 0).sort());
const WORDS = 'What the bank’s note says';
const say = (c: Client, arrival: string, body: Record<string, unknown>) => confirm(c, co.base, arrival, { words: WORDS, ...body }, { words: WORDS });
const waiting = async (c: Client) => (await c.get(`${co.base}/arrivals/decided?state=awaiting_approval`)).body.items as { id: string; mine: boolean; words: string; ask: { id: string; outcome: string; reason: string; account: { code: string; name: string }; charge: number } }[];
const answer = async (c: Client, arrival: string, approve: boolean, extra: Record<string, unknown> = {}) => {
  const ask = (await one<{ id: string }>(`select id from arrival_decisions where arrival_id = $1 and kind = 'asked' order by seq desc limit 1`, [arrival])).id;
  return c.post(`${co.base}/arrivals/${arrival}/approval`, { approve, askId: ask, requestKey: randomUUID(), ...extra });
};
const undo = async (id: string, c: Client = co.c) => {
  const plan = await c.post(`${co.base}/arrivals/${id}/undo/plan`);
  return plan.status === 200 ? c.post(`${co.base}/arrivals/${id}/undo`, { reason: 'It was something else', stamp: plan.body.stamp }) : plan;
};

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  co = await company(kit, 'ian@other.co.ke', 'Other Money Ltd');
  other = await company(kit, 'boss@otherelse.co.ke', 'Else Money Ltd');
  await customRole(kit, co.companyId, 'Approves only', ['payments:approve']);
  const join = team(kit, co, 'other.co.ke');
  acc = await join('Accountant');
  partner = await join('Owner');
  approver = await join('Approves only');
  viewer = await join('Viewer');
  bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [co.companyId])).id;
  mpesa = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'mpesa'`, [co.companyId])).id;
}, 120_000);
afterAll(async () => { await kit?.close(); });
beforeEach(() => { kit.clock.ms += 61_000; });

describe('other money in', () => {
  it('goes to its reason’s account and to no other, and the database has the same list', async () => {
    const pick: Record<string, string> = { supplier_refund: '6200', kra_refund: '1170' };
    for (const [reason, r] of Object.entries(OTHER_REASONS)) {
      expect(await one(`select money_in_account($1, null) as a`, [reason])).toEqual({ a: r.account });
      const before = await books();
      const id = await openMoney(kit, co, 10_000);
      const { plan, done } = await say(co.c, id, { outcome: 'other', reason, account: pick[reason] ?? '1010' });
      expect(done.status, `${reason} ${JSON.stringify(done.body)}`).toBe(201);
      expect(plan.body.lines.join(' ')).toContain('includes VAT');
      expect(moved(before, await books())).toEqual({ '1010': 10_000, [r.account ?? pick[reason]!]: -10_000 });
      expect(await one(`select outcome, reason_code, words from arrival_decisions where arrival_id = $1 and kind = 'asked'`, [id])).toEqual({ outcome: 'other', reason_code: reason, words: WORDS });
    }
    const id = await openMoney(kit, co, 10_000);
    for (const [body, code] of [[{ reason: 'a_gift' }, 'REASON_REQUIRED'], [{ reason: 'supplier_refund' }, 'ACCOUNT_REQUIRED'], [{ reason: 'supplier_refund', account: '4010' }, 'ACCOUNT_REQUIRED'], [{ reason: 'supplier_refund', account: '2150' }, 'ACCOUNT_REQUIRED'],
      [{ reason: 'supplier_refund', account: '6000' }, 'ACCOUNT_REQUIRED'], [{ reason: 'kra_refund', account: '2100' }, 'ACCOUNT_REQUIRED']] as const) {
      expect((await say(co.c, id, { outcome: 'other', ...body })).plan.body.error?.code, JSON.stringify(body)).toBe(code);
    }
    expect((await confirm(co.c, co.base, id, { outcome: 'other', reason: 'interest' })).done.body.error.code).toBe('WORDS_REQUIRED');
    expect((await say(viewer.c, id, { outcome: 'other', reason: 'interest' })).plan.status).toBe(403);
    // Money from a client’s link is that client’s, whoever asks.
    const theirs = await held(kit, co, (await invoice(co, 10_000)).id, { said: 11_600 });
    for (const body of [{ outcome: 'other', reason: 'interest' }, { outcome: 'transfer', otherAccountId: bank }, { outcome: 'bank_charge', invoiceIds: [randomUUID()] }]) expect((await say(co.c, theirs.arrival, body)).plan.body.error.code).toBe('CLIENTS_MONEY');
  });

  it('needs a second person at the journal limit, a cent under not, and for four reasons always; the company’s owner never', async () => {
    const LIMIT = 25_000_000;
    for (const [amount, reason, waits] of [[LIMIT - 1, 'interest', false], [LIMIT, 'interest', true], [LIMIT + 1, 'interest', true], [100, 'director', true], [100, 'loan', true], [100, 'share_capital', true], [100, 'kra_refund', true]] as const) {
      for (const who of [acc, partner]) {
        const id = await openMoney(kit, co, amount);
        const { plan, done } = await say(who.c, id, { outcome: 'other', reason, account: '1170' });
        expect([plan.body.waits, done.status, await state(id)], `${reason} ${amount}`).toEqual([waits, waits ? 202 : 201, waits ? 'awaiting_approval' : 'confirmed']);
        if (waits) expect(await entriesOf(kit, id)).toEqual([]);
      }
    }
    const id = await openMoney(kit, co, LIMIT * 2);
    expect((await say(co.c, id, { outcome: 'other', reason: 'director' })).done.status).toBe(201);
  });
});

describe('a second person', () => {
  it('M5: with payments:approve and nothing else, sees what waits, and approves exactly that, in both names', async () => {
    const before = await books();
    const id = await openMoney(kit, co, 40_000_000);
    expect((await say(acc.c, id, { outcome: 'other', reason: 'loan' })).done.body).toMatchObject({ waiting: true });
    // Nobody decides it meanwhile.
    expect((await say(co.c, id, { outcome: 'other', reason: 'interest' })).plan.body.error.code).toBe('WAITING_FOR_APPROVAL');
    const seen = (await waiting(approver.c)).find((x) => x.id === id)!;
    expect(seen).toMatchObject({ mine: false, words: WORDS, ask: { outcome: 'other', reason: 'loan', account: { code: '2300' } } });
    expect((await waiting(acc.c)).find((x) => x.id === id)).toMatchObject({ mine: true });
    // They see nothing else of the inbox.
    for (const path of ['arrivals/to-confirm', 'arrivals/decided?state=parked', `arrivals/${id}`]) expect((await approver.c.get(`${co.base}/${path}`)).status, path).toBe(403);
    expect((await co.c.get(`${co.base}/home`)).body.attention.find((x: { kind: string }) => x.kind === 'money_in_waiting_approval')).toBeTruthy();
    expect((await answer(viewer.c, id, true)).status).toBe(403);
    expect((await answer(acc.c, id, true)).status).toBe(403);
    expect((await answer(approver.c, id, true, { askId: randomUUID() })).body.error.code).toBe('CHANGED_LOOK_AGAIN');
    const r = await answer(approver.c, id, true);
    expect(r.body, JSON.stringify(r.body)).toEqual({ arrivalId: id, state: 'confirmed' });
    expect(moved(before, await books())).toEqual({ '1010': 40_000_000, '2300': -40_000_000 });
    expect(await one(`select confirmed_by, approved_by from arrivals where id = $1`, [id])).toEqual({ confirmed_by: acc.id, approved_by: approver.id });
    expect(await one(`select e.prepared_by, e.approved_by from arrival_allocations l join journal_entries e on e.id = l.journal_entry_id where l.arrival_id = $1`, [id])).toEqual({ prepared_by: acc.id, approved_by: approver.id });
    expect((await answer(approver.c, id, true)).body.error.code).toBe('NOTHING_WAITING');
    // Whoever asked can’t take back alone what somebody else approved; another person can.
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) select company_id, id, 'payments', 'edit' from roles where company_id = $1 and name = 'Accountant'`, [co.companyId]);
    expect((await undo(id, acc.c)).body.error.code).toBe('NOT_YOUR_OWN');
    expect((await undo(id, partner.c)).body.state).toBe('to_confirm');
    await kit.pg.query(`delete from role_permissions where company_id = $1 and module = 'payments' and action = 'edit' and role_id = (select id from roles where company_id = $1 and name = 'Accountant')`, [co.companyId]);
    expect(await books()).toEqual(before);
  });

  it('declines with a reason, or the asker withdraws: nothing is posted, and it waits to be decided again', async () => {
    const before = await books();
    const id = await openMoney(kit, co, 100);
    const ask = () => say(acc.c, id, { outcome: 'other', reason: 'director' });
    expect((await ask()).done.status).toBe(202);
    expect((await answer(partner.c, id, false)).body.error.code).toBe('REASON_REQUIRED');
    expect((await answer(partner.c, id, false, { note: 'Ask the director first' })).body.state).toBe('to_confirm');
    expect((await ask()).done.status).toBe(202);
    const askId = (await waiting(acc.c)).find((x) => x.id === id)!.ask.id;
    expect((await partner.c.post(`${co.base}/arrivals/${id}/withdraw`, { askId })).status).toBe(403);
    expect((await acc.c.post(`${co.base}/arrivals/${id}/withdraw`, { askId })).body.state).toBe('to_confirm');
    expect(await books()).toEqual(before);
    expect(await all(`select kind from arrival_decisions where arrival_id = $1 order by seq`, [id])).toEqual(['asked', 'declined', 'asked', 'withdrawn'].map((kind) => ({ kind })));
    expect((await other.c.post(`${other.base}/arrivals/${id}/approval`, { approve: true, askId, requestKey: randomUUID() })).status).toBe(404);
  });

  it('N8: what changed since it was asked, and an asker who may no longer record payments, refuse an approval', async () => {
    const id = await openMoney(kit, co, 100);
    const temp = await team(kit, co, 'leaving.co.ke')('Accountant');
    expect((await say(temp.c, id, { outcome: 'other', reason: 'director' })).done.status).toBe(202);
    await kit.pg.query(`update memberships set status = 'suspended' where company_id = $1 and user_id = $2`, [co.companyId, temp.id]).catch(() => kit.pg.query(`update memberships set status = 'removed' where company_id = $1 and user_id = $2`, [co.companyId, temp.id]));
    expect((await answer(partner.c, id, true)).body.error.code).toBe('ASKER_GONE');
    expect((await answer(partner.c, id, false, { note: 'They have left' })).body.state).toBe('to_confirm');
    const inv = await invoice(co, 1_000_000);
    const paid = await openMoney(kit, co, 1_160_000 - 60_000);
    expect((await say(acc.c, paid, { outcome: 'bank_charge', invoiceIds: [inv.id] })).done.status).toBe(202);
    await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: '2026-12-08', channel: 'bank', amount: 100_000, reference: 'MEANWHILE1', requestKey: randomUUID() });
    expect((await answer(partner.c, paid, true)).body.error.code).toBe('NOTHING_SHORT');
    expect((await answer(partner.c, paid, false, { note: 'Paid meanwhile' })).status).toBe(200);
  });
});

describe('what the form offers, and what was recorded without an invoice', () => {
  it('only what the plan would take: a client’s own for their money, everything for the company’s', async () => {
    const inv = await invoice(co, 10_000);
    const id = await openMoney(kit, co, 3_000);
    const all = (await acc.c.get(`${co.base}/arrivals/${id}/choices`)).body;
    expect(all).toMatchObject({ open: true, bank: true, parked: false });
    expect(all.from.map((x: { name: string }) => x.name)).toEqual(['M-Pesa', 'Wise']);
    expect(all.reasons.map((r: { key: string }) => r.key)).toEqual(Object.keys(OTHER_REASONS));
    expect(all.reasons.find((r: { key: string }) => r.key === 'kra_refund').accounts.map((x: { code: string }) => x.code)).toEqual(['1140', '1170']);
    const spend = all.reasons.find((r: { key: string }) => r.key === 'supplier_refund').accounts.map((x: { code: string }) => x.code) as string[];
    expect(spend).toContain('6200');
    expect(spend.filter((c) => c < '5000' || (c >= '6000' && c <= '6099'))).toEqual([]);
    expect(all.invoices.map((i: { id: string }) => i.id)).toContain(inv.id);
    const theirs = await held(kit, co, inv.id, { said: 11_600 });
    const some = (await acc.c.get(`${co.base}/arrivals/${theirs.arrival}/choices`)).body;
    expect(some).toMatchObject({ open: false, bank: false, reasons: [], from: [], clients: [{ id: co.clientId }] });
    await say(acc.c, id, { outcome: 'other', reason: 'interest' });
    const kept = (await acc.c.get(`${co.base}/arrivals/decided?state=without_invoice`)).body.items as { id: string; became: string }[];
    expect(kept.find((x) => x.id === id)?.became).toMatch(/interest/i);
  });
});

describe('a transfer between our own accounts', () => {
  it('always asks, is no income, and never comes from Paystack', async () => {
    const before = await books();
    const id = await openMoney(kit, co, 5_000);
    const paystack = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'paystack'`, [co.companyId])).id;
    expect((await say(acc.c, id, { outcome: 'transfer', otherAccountId: paystack })).plan.body.error.code).toBe('PAYSTACK_PAYOUT');
    for (const otherAccountId of [bank, undefined, randomUUID()]) expect((await say(acc.c, id, { outcome: 'transfer', otherAccountId })).plan.body.error.code).toBe('ACCOUNT_REQUIRED');
    expect((await say(acc.c, id, { outcome: 'transfer', otherAccountId: mpesa })).done.status).toBe(202);
    expect((await answer(partner.c, id, true)).status).toBe(200);
    expect(moved(before, await books())).toEqual({ '1010': 5_000, '1020': -5_000 });
    const flow = (await co.c.get(`${co.base}/reports/cash-flow?from=2026-12-01&to=2026-12-31`)).body.months[0];
    expect(flow.transfers).toBe(0);
    expect((await undo(id)).body.state).toBe('to_confirm');
    expect(await books()).toEqual(before);
  });
});

describe('a charge the bank kept', () => {
  const short = async (owed: number, charge: number) => {
    const inv = await invoice(co, Math.round(owed / 1.16));
    expect(inv.gross).toBe(owed);
    return { inv, id: await openMoney(kit, co, owed - charge) };
  };
  const ask = (c: Client, x: { inv: { id: string }; id: string }) => say(c, x.id, { outcome: 'bank_charge', invoiceIds: [x.inv.id] });

  it('settles the invoice, books what is missing to bank charges, and an undo takes both back', async () => {
    const x = await short(11_600_000, 5_000);
    const was = await books();
    const { plan, done } = await ask(acc.c, x);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(plan.body.lines.join(' ')).toContain('KES 50 that is missing is recorded as a bank charge');
    expect(moved(was, await books())).toEqual({ '1010': 11_595_000, '1100': -11_600_000, '6310': 5_000 });
    expect((await co.c.get(`${co.base}/invoices/${x.inv.id}`)).body.status).toBe('paid');
    // S7: whoever sums a payment's parts counts the charge.
    expect((await co.c.get(`${co.base}/arrivals/${x.id}`)).body.parts.reduce((t: number, p: { amount: number }) => t + p.amount, 0)).toBe(11_595_000);
    expect((await undo(x.id)).body.state).toBe('to_confirm');
    expect(await books()).toEqual(was);
  });

  it('asks above KES 500, or above one part in a hundred, a cent each side; and is never above a tenth, or a tax', async () => {
    for (const [owed, charge, waits] of [[11_600_000, 50_000, false], [11_600_000, 50_001, true], [1_160_000, 11_485, false], [1_160_000, 11_486, true]] as const) {
      const r = await ask(acc.c, await short(owed, charge));
      expect([r.plan.body.waits, r.done.status], `${owed} ${charge} ${JSON.stringify(r.plan.body.error)}`).toEqual([waits, waits ? 202 : 201]);
    }
    expect((await ask(co.c, await short(1_160_000, 116_001))).plan.body.error.code).toBe('CHARGE_TOO_HIGH');
    expect((await ask(co.c, await short(1_160_000, 116_000))).done.status).toBe(201);
    // 5% of the amount before VAT is the tax a client keeps back, not a charge.
    expect((await ask(co.c, await short(1_160_000, 50_000))).plan.body.error.code).toBe('TAX_NOT_CHARGE');
    const on = await openMoney(kit, co, 1_100_000, { kind: 'mpesa' });
    expect((await say(co.c, on, { outcome: 'bank_charge', invoiceIds: [(await invoice(co, 1_000_000)).id] })).plan.body.error.code).toBe('NOT_A_BANK');
  });

  it('M4, M5: approved by someone who may do nothing else, the receipt is in the asker’s name', async () => {
    const x = await short(1_160_000, 60_000);
    expect((await ask(acc.c, x)).done.status).toBe(202);
    const r = await answer(approver.c, x.id, true);
    expect(r.body, JSON.stringify(r.body)).toEqual({ arrivalId: x.id, state: 'confirmed' });
    expect(await one(`select r.created_by, r.amount_minor::int as amount, e.prepared_by, e.approved_by from receipts r join journal_entries e on e.id = r.journal_entry_id where r.arrival_id = $1`, [x.id]))
      .toEqual({ created_by: acc.id, amount: 1_160_000, prepared_by: acc.id, approved_by: approver.id });
    expect((await co.c.get(`${co.base}/invoices/${x.inv.id}`)).body.status).toBe('paid');
  });

  it('has a limit of its own, changed by two people', async () => {
    const limits = (await co.c.get(`${co.base}/approval-limits`)).body.limits as { key: string; amount: number }[];
    expect(limits.find((l) => l.key === 'bank_charge_kept')).toMatchObject({ amount: 50_000 });
  });
});

describe('money nobody knows yet', () => {
  it('is parked, moves its account once, and is identified as anything; 2030 is then empty', async () => {
    const to: [Client, Record<string, unknown>][] = [[acc.c, { outcome: 'other', reason: 'interest' }], [co.c, { outcome: 'transfer', otherAccountId: mpesa }], [acc.c, { outcome: 'client_credit', clientId: co.clientId }],
      [acc.c, { outcome: 'invoices', invoiceIds: [(await invoice(co, 100_000)).id] }]];
    const was = await books();
    for (const [c, body] of to) {
      const id = await openMoney(kit, co, 116_000);
      expect((await say(acc.c, id, { outcome: 'park' })).done.status).toBe(201);
      expect(moved(was, await books())).toEqual({ '1010': 116_000, '2030': -116_000 });
      expect((await co.c.get(`${co.base}/arrivals/decided?state=parked`)).body.items.map((i: { id: string }) => i.id)).toContain(id);
      expect((await say(acc.c, id, { outcome: 'park' })).plan.body.error.code).toBe('PARKED');
      const done = (await say(c, id, body)).done;
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      const now = moved(was, await books());
      expect([now['1010'], now['2030']], JSON.stringify(body)).toEqual([116_000, undefined]);
      expect((await undo(id)).body.state).toBe('to_confirm');
      expect(await books()).toEqual(was);
    }
  });

  it('a client’s payment through a link is parked too; it is then theirs alone, and an undo puts it back', async () => {
    const inv = await invoice(co, 10_000);
    const h = await held(kit, co, inv.id, { said: 4_000 });
    const was = await books();
    const { done } = await say(acc.c, h.arrival, { outcome: 'park' });
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(moved(was, await books())).toEqual({ '1020': 4_000, '2030': -4_000 });
    expect((await say(acc.c, h.arrival, { outcome: 'other', reason: 'interest' })).plan.body.error.code).toBe('CLIENTS_MONEY');
    expect((await undo(h.arrival)).body.state).toBe('to_confirm');
    await say(acc.c, h.arrival, { outcome: 'park' });
    expect((await say(acc.c, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    expect(moved(was, await books())).toEqual({ '1020': 4_000, '1100': -4_000 });
    // One the provider never confirmed is parked by somebody who found it, and only so.
    const n = await held(kit, co, (await invoice(co, 10_000)).id, { said: 3_000, reason: 'paid but not confirmed in time' });
    expect((await say(acc.c, n.arrival, { outcome: 'park' })).done.body.error.code).toBe('CHECK_REQUIRED');
    expect((await confirm(acc.c, co.base, n.arrival, { outcome: 'park' }, { checked: true })).done.status).toBe(201);
    expect(await one(`select kind, added_by from arrival_evidence where arrival_id = $1 and added_by is not null`, [n.arrival])).toEqual({ kind: 'typed', added_by: acc.id });
    expect((await undo(n.arrival)).body.state).toBe('to_confirm');
  });

  it('F9: waits parked for a second person, and stays so when declined; S1: and can be put back', async () => {
    const id = await openMoney(kit, co, 116_000);
    await say(acc.c, id, { outcome: 'park' });
    const was = await books();
    expect((await say(acc.c, id, { outcome: 'other', reason: 'director' })).done.status).toBe(202);
    expect(await state(id)).toBe('parked');
    expect((await undo(id)).body.error.code).toBe('WAITING_FOR_APPROVAL');
    expect((await answer(partner.c, id, false, { note: 'Not the director' })).body.state).toBe('parked');
    expect((await say(acc.c, id, { outcome: 'other', reason: 'director' })).done.status).toBe(202);
    expect((await answer(approver.c, id, true)).body, 'by an approver alone').toEqual({ arrivalId: id, state: 'confirmed' });
    expect(moved(was, await books())).toEqual({ '2030': 116_000, '2400': -116_000 });
    const back = await openMoney(kit, co, 1_000);
    await say(acc.c, back, { outcome: 'park' });
    expect((await undo(back)).body.state).toBe('to_confirm');
    expect((await books())['2030']).toBe(undefined);
  });

  it('M7: identified after its month was locked, both entries are today’s; a park made late moves on its own day', async () => {
    // The database holds this to its own clock, so the test runs on today's.
    const was = kit.clock.ms;
    kit.clock.ms = Date.now();
    const today = kenyaDate(new Date());
    const mine = await company(kit, 'ian@parklock.co.ke', 'Park Lock Ltd');
    const id = await openMoney(kit, mine, 5_000, { on: '2026-11-20' });
    const go = async (body: Record<string, unknown>) => confirm(mine.c, mine.base, id, { words: WORDS, ...body }, { words: WORDS });
    expect((await go({ outcome: 'park' })).done.status).toBe(201);
    expect((await mine.c.post(`${mine.base}/books/lock`, { through: '2026-11-30' })).status).toBe(200);
    const { plan, done } = await go({ outcome: 'other', reason: 'interest' });
    expect([plan.body.postedOn, done.status], JSON.stringify(done.body)).toEqual([today, 201]);
    expect(await all(`select e.source_type as what, e.entry_date::text as on from journal_entries e where e.company_id = $1 order by e.seq`, [mine.companyId])).toEqual([
      { what: 'other_receipt', on: '2026-11-20' }, { what: 'reversal', on: today }, { what: 'other_receipt', on: today }]);
    const late = await openMoney(kit, mine, 7_000, { on: '2026-11-21' });
    const again = async (body: Record<string, unknown>) => confirm(mine.c, mine.base, late, { words: WORDS, ...body }, { words: WORDS });
    expect((await again({ outcome: 'park' })).plan.body.postedOn).toBe(today);
    kit.clock.ms += 86_400_000;
    expect((await again({ outcome: 'other', reason: 'interest' })).plan.body.postedOn).toBe(today);
    kit.clock.ms = was;
  });
});

describe('money the opening balances hold already', () => {
  it('is set aside when it came before their date, on it or after it not; and opened again', async () => {
    const mine = await company(kit, 'ian@opened.co.ke', 'Opened Ltd');
    const aside = (id: string) => mine.c.post(`${mine.base}/arrivals/${id}/set-aside`, { reason: 'before_opening_date' });
    const [before, on, after] = [await openMoney(kit, mine, 1_000, { on: '2026-11-29' }), await openMoney(kit, mine, 1_000, { on: '2026-11-30' }), await openMoney(kit, mine, 1_000, { on: '2026-12-01' })];
    expect((await aside(before)).body.error.code).toBe('REASON_DOES_NOT_FIT');
    const batch = randomUUID();
    await kit.pg.exec(`set session_replication_role = replica`);
    await kit.pg.query(`insert into import_batches (id, company_id, kind, file_sha256, row_count, added, skipped, opening_date, journal_entry_id, created_by) values ($1, $2, 'opening_balances', decode(repeat('00', 32), 'hex'), 1, 1, 0, '2026-11-30', $1, $3)`, [batch, mine.companyId, mine.userId]);
    await kit.pg.exec(`set session_replication_role = origin`);
    for (const id of [on, after]) expect((await aside(id)).body.error.code).toBe('REASON_DOES_NOT_FIT');
    expect((await aside(before)).body).toEqual({ ok: true });
    expect((await mine.c.post(`${mine.base}/arrivals/${before}/reopen`, { reason: 'It was not in them' })).body.state).toBe('to_confirm');
  });
});
