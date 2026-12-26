import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Kit } from './gate2-kit.js';
import { accountOf, agrees, ask, at, company, creditKit, decide, invoice, leftOf, pay, reported, stopClock, typed, use, type Mem } from './credit-kit.js';
import { customRole, team, type Co } from './inbox-kit.js';

// A client's credit used on an invoice and refunded by hand (G2-08, first half, migration 0064), through the
// API. After every test the books and the credits agree. Against plain SQL: credit-guards.test.ts; two people
// at once: credits.race.test.ts.

let kit: Kit;
let co: Co;
let other: Co;
let acc: Mem;
let approver: Mem;
let editor: Mem;
let viewer: Mem;
let bank: string;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const entry = async (type: string, source: string) => (await kit.pg.query(
  `select e.entry_date::text as date, e.document_id is not null as doc, e.prepared_by, e.approved_by, (select jsonb_agg(jsonb_build_array(l.account_code, l.debit_minor, l.credit_minor) order by l.line_no) from journal_lines l where l.entry_id = e.id) as lines
     from journal_entries e where e.source_type = $1 and e.source_id = $2`, [type, source])).rows as { date: string; doc: boolean; prepared_by: string; approved_by: string | null; lines: [string, number, number][] }[];
const inv = async (id: string) => (await co.c.get(`${co.base}/invoices/${id}`)).body;

beforeAll(async () => {
  kit = await creditKit('2026-12-10');
  co = await company(kit, 'ian@credits.co.ke', 'Credits Ltd');
  other = await company(kit, 'boss@creditselse.co.ke', 'Else Ltd');
  await customRole(kit, co.companyId, 'Approves', ['payments:view', 'payments:approve']);
  await customRole(kit, co.companyId, 'Takes back', ['payments:view', 'payments:edit', 'invoices:view']);
  const join = team(kit, co, 'credits.co.ke');
  [acc, approver, editor, viewer] = [await join('Accountant'), await join('Approves'), await join('Takes back'), await join('Viewer')];
  bank = await accountOf(kit, co, 'bank');
}, 120_000);
afterAll(async () => { await kit?.close(); stopClock(); });
afterEach(() => agrees(kit, co));

describe('using credit on an invoice', () => {
  it('uses the oldest credit first, across two, dated today, with no tax and no number', async () => {
    const old = await reported(kit, co, acc.c, 30_000, { on: '2026-12-02' });
    const newer = await reported(kit, co, acc.c, 50_000, { on: '2026-12-05', kind: 'bank' });
    const i = await invoice(co, 100_000);
    const seen = await inv(i.id);
    expect(seen.credit.available).toBe(80_000);
    const { plan, done } = await use(acc.c, co, i.id, 40_000);
    expect(plan.body).toMatchObject({ amount: 40_000, owed: 116_000, available: 80_000, leaves: 76_000, date: '2026-12-10', from: [{ date: '2026-12-02', amount: 30_000 }, { date: '2026-12-05', amount: 10_000 }] });
    expect(plan.body.lines.join(' ')).toMatch(/still owes KES 760\. They keep KES 400 of credit\./);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body).toMatchObject({ amount: 40_000, status: 'part_paid' });
    expect(done.body.receipts).toHaveLength(2);
    expect(await entry('credit_applied', done.body.receipts[0])).toEqual([{ date: '2026-12-10', doc: true, prepared_by: acc.id, approved_by: null, lines: [['2025', 30_000, 0], ['1100', 0, 30_000]] }]);
    expect([await leftOf(kit, old.credit), await leftOf(kit, newer.credit)]).toEqual([0, 40_000]);
    const after = await inv(i.id);
    expect(after).toMatchObject({ status: 'part_paid', outstanding: 76_000, credit: { available: 40_000 } });
    // Both in one moment, so in either order.
    expect([...after.receipts].sort((x, y) => y.amount - x.amount)).toEqual([expect.objectContaining({ number: null, channel: 'credit', fromCredit: true, canTakeBack: true, withheldIncomeTax: 0, withheldVat: 0 }), expect.objectContaining({ amount: 10_000 })]);
    expect(after.timeline.at(-1)).toMatchObject({ kind: 'part_paid', detail: { amount: 40_000, fromCredit: true } });
    // The rest of it, all that is left: the invoice still owes.
    const rest = await use(acc.c, co, i.id);
    expect(rest.done.body).toMatchObject({ amount: 40_000, status: 'part_paid' });
    expect((await use(acc.c, co, i.id)).done).toMatchObject({ status: 409, body: { error: { code: 'NO_CREDIT' } } });
  });

  it('M4: the same request sent again answers the same and records nothing; its key with anything else in it is refused', async () => {
    await reported(kit, co, acc.c, 30_000);
    await reported(kit, co, acc.c, 30_000);
    const [i, elsewhere] = [await invoice(co, 100_000), await invoice(co, 100_000)];
    const key = randomUUID();
    const first = await use(acc.c, co, i.id, 50_000, { requestKey: key });
    expect(first.done.body).toMatchObject({ replayed: false });
    const n = async () => (await one<{ n: number }>(`select (select count(*) from receipts) + (select count(*) from journal_entries) + (select count(*) from credit_use_requests) as n`)).n;
    const before = await n();
    const send = (body: Record<string, unknown>, id = i.id, c = acc.c) => c.post(`${co.base}/invoices/${id}/credit`, { amount: 50_000, stamp: first.plan.body.stamp, requestKey: key, ...body });
    const again = await send({});
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...first.done.body, replayed: true });
    expect((await send({ amount: 1000 })).body.error.code).toBe('KEY_USED');
    expect((await send({}, elsewhere.id)).body.error.code).toBe('KEY_USED');
    // Somebody else's key is theirs.
    expect((await send({}, i.id, co.c)).body.error.code).toBe('KEY_USED');
    expect(await n()).toBe(before);
    await use(acc.c, co, i.id);
  });

  it('refuses in words: more than is owed, more than there is, another client’s, another day’s look, and people who may not', async () => {
    const small = await invoice(co, 10_000);
    await reported(kit, co, acc.c, 50_000);
    expect((await use(acc.c, co, small.id, 11_601)).done.body.error.code).toBe('MORE_THAN_OWED');
    // To the cent: 1 cent over is over (S22).
    expect((await use(acc.c, co, (await invoice(co, 100_000)).id, 50_001)).done.body.error.code).toBe('MORE_THAN_CREDIT');
    expect((await use(acc.c, co, (await invoice(co, 10_000, { clientId: co.otherClientId })).id)).done.body.error).toMatchObject({ code: 'NO_CREDIT', message: expect.stringContaining('Mfano Logistics has no credit left') });
    const plan = (await acc.c.post(`${co.base}/invoices/${small.id}/credit/plan`, {})).body;
    await use(acc.c, co, small.id, 5_000);
    const stale = await acc.c.post(`${co.base}/invoices/${small.id}/credit`, { amount: 6_000, stamp: plan.stamp, requestKey: randomUUID() });
    expect(stale).toMatchObject({ status: 409, body: { error: { code: 'CHANGED_LOOK_AGAIN', details: { plan: { owed: 6_600 } } } } });
    for (const who of [viewer, approver, editor]) expect((await use(who.c, co, small.id)).done.status).toBe(403);
    expect((await acc.c.get(`${co.base}/clients/${co.clientId}/credit`)).body.canUse).toBe(true);
    expect((await viewer.c.get(`${co.base}/clients/${co.clientId}/credit`)).body).toMatchObject({ canUse: false, accounts: [] });
    expect((await other.c.post(`${other.base}/invoices/${small.id}/credit/plan`, {})).status).toBe(404);
    expect((await other.c.get(`${other.base}/clients/${co.clientId}/credit`)).status).toBe(404);
    await use(acc.c, co, small.id);
    await use(acc.c, co, (await invoice(co, 100_000)).id);
  });

  it('M6: taken back alone, on its own day, by someone allowed to, saying why; the invoice owes it and the client has it again', async () => {
    const c = await reported(kit, co, acc.c, 20_000);
    const i = await invoice(co, 100_000);
    const u = (await use(acc.c, co, i.id)).done.body.receipts[0] as string;
    at('2026-12-11');
    const back = (who: Mem['c'], body: Record<string, unknown> = { reason: 'Used on the wrong invoice' }) => who.post(`${co.base}/credit-uses/${u}/take-back`, body);
    expect((await back(acc.c)).status).toBe(403);
    expect((await back(editor.c, {})).body.error.code).toBe('REASON_REQUIRED');
    // A page of its own offers it too, and never "reverse".
    expect((await editor.c.get(`${co.base}/receipts/${u}`)).body).toMatchObject({ undo: null, takeBack: true, reversible: { ok: false, code: 'FROM_CREDIT' } });
    expect((await back(editor.c)).status).toBe(200);
    expect(await leftOf(kit, c.credit)).toBe(20_000);
    expect(await inv(i.id)).toMatchObject({ status: 'issued', outstanding: 116_000 });
    expect((await entry('reversal', u))[0]).toMatchObject({ date: '2026-12-10', lines: [['2025', 0, 20_000], ['1100', 20_000, 0]] });
    expect((await back(editor.c)).body.error.code).toBe('ALREADY_REVERSED');
    // And used again.
    expect((await use(acc.c, co, i.id)).done.status).toBe(201);
    at('2026-12-10');
  });

  it('credit used as its payment was decided goes back only with the payment', async () => {
    // The money came before the invoice, so it was held as credit and used on the invoice's day.
    const early = await invoice(co, 10_000, { issueDate: '2026-12-09' });
    const { held, confirm } = await import('./inbox-kit.js');
    const h = await held(kit, co, early.id, { said: 11_600, paidOn: '2026-12-08' });
    expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [early.id] })).done.status).toBe(201);
    const r = (await one<{ id: string }>(`select id from receipts where invoice_id = $1 and channel = 'credit'`, [early.id])).id;
    expect((await co.c.post(`${co.base}/credit-uses/${r}/take-back`, { reason: 'Wrong one' })).body.error.code).toBe('WITH_ITS_PAYMENT');
    expect((await co.c.get(`${co.base}/receipts/${r}`)).body).toMatchObject({ undo: h.arrival, takeBack: false });
  });
});

describe('refunding credit by hand', () => {
  it('asked, approved by somebody else, paid: one entry against the account, and the credit is gone', async () => {
    const c = await reported(kit, co, co.c, 60_000);
    const key = randomUUID();
    const asked = await ask(acc.c, co, c.credit, 45_000, bank, { requestKey: key });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(asked.body).toMatchObject({ state: 'asked', amount: 45_000, client: { name: 'Jaribio Clinic' }, asked: { mine: true }, can: { approve: false, withdraw: true, pay: false } });
    expect((await ask(acc.c, co, c.credit, 45_000, bank, { requestKey: key })).body).toMatchObject({ id: asked.body.id, replayed: true });
    expect((await ask(acc.c, co, c.credit, 44_000, bank, { requestKey: key })).body.error.code).toBe('KEY_USED');
    // Held at once, and nothing is in the books.
    expect(await leftOf(kit, c.credit)).toBe(15_000);
    expect(await entry('refund', asked.body.id)).toEqual([]);
    await agrees(kit, co);
    expect((await ask(acc.c, co, c.credit, 15_001, bank)).body.error).toMatchObject({ code: 'MORE_THAN_CREDIT', message: expect.stringContaining('KES 150 of this credit is left') });
    const id = asked.body.id as string;
    expect((await decide(acc.c, co, id, 'approve')).status).toBe(403);
    expect((await decide(viewer.c, co, id, 'approve')).status).toBe(403);
    expect((await pay(acc.c, co, id)).body.error.code).toBe('MOVED_ON');
    const home = async (m: Mem['c']) => ((await m.get(`${co.base}/home`)).body.attention as { kind: string; count: number; amount: number }[]).filter((a) => a.kind.startsWith('refund'));
    expect(await home(approver.c)).toEqual([expect.objectContaining({ kind: 'refunds_to_approve', count: 1, amount: 45_000 })]);
    expect(await home(acc.c)).toEqual([]);
    expect(await home(viewer.c)).toEqual([]);
    const ok = await decide(approver.c, co, id, 'approve');
    expect(ok.body).toMatchObject({ state: 'approved', approved: { alone: false } });
    expect(await home(acc.c)).toEqual([expect.objectContaining({ kind: 'refunds_to_pay', count: 1 })]);
    await agrees(kit, co);
    // Dated from the day it was approved to today, and never without a reference.
    expect((await pay(acc.c, co, id, { paidOn: '2026-12-09' })).body.error.code).toBe('BEFORE_APPROVAL');
    expect((await pay(acc.c, co, id, { paidOn: '2026-12-11' })).body.error.code).toBe('IN_THE_FUTURE');
    expect((await pay(acc.c, co, id, { reference: '--' })).body.error.code).toBe('REFERENCE_REQUIRED');
    at('2026-12-12');
    const paid = await pay(acc.c, co, id, { paidOn: '2026-12-11', reference: 'ft 2612-0001' });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body).toMatchObject({ state: 'paid', paid: { on: '2026-12-11', reference: 'FT26120001' } });
    expect(await entry('refund', id)).toEqual([{ date: '2026-12-11', doc: false, prepared_by: acc.id, approved_by: approver.id, lines: [['2025', 45_000, 0], ['1010', 0, 45_000]] }]);
    expect(await leftOf(kit, c.credit)).toBe(15_000);
    // S17: a reference is one payment out of that account.
    const second = (await ask(acc.c, co, c.credit, 15_000, bank)).body.id;
    await decide(approver.c, co, second, 'approve');
    expect((await pay(acc.c, co, second, { reference: 'FT26120001' })).body.error.code).toBe('REFERENCE_USED');
    // S16: not taken back by whoever said it was paid; and whoever approved it is told.
    expect((await acc.c.post(`${co.base}/refunds/${id}/take-back`, { reason: 'Never left the bank' })).status).toBe(403);
    expect((await editor.c.post(`${co.base}/refunds/${id}/take-back`, {})).body.error.code).toBe('REASON_REQUIRED');
    const back = await editor.c.post(`${co.base}/refunds/${id}/take-back`, { reason: 'Never left the bank' });
    expect(back.body).toMatchObject({ state: 'reversed', reversed: { reason: 'Never left the bank' } });
    expect((await entry('reversal', id))[0]).toMatchObject({ date: '2026-12-11', lines: [['2025', 0, 45_000], ['1010', 45_000, 0]] });
    expect(await home(approver.c)).toContainEqual(expect.objectContaining({ kind: 'refund_taken_back', count: 1 }));
    expect(await leftOf(kit, c.credit)).toBe(45_000);
    // The reference can be typed again on the right one.
    expect((await pay(acc.c, co, second, { reference: 'FT26120001' })).status).toBe(200);
    const { rows } = await kit.pg.query(`select kind, by_user from refund_events where refund_id = $1 order by id`, [id]);
    expect(rows).toEqual([{ kind: 'asked', by_user: acc.id }, { kind: 'approved', by_user: approver.id }, { kind: 'paid', by_user: acc.id }, { kind: 'reversed', by_user: editor.id }]);
  });

  it('declined with a reason, or withdrawn: the credit is free again', async () => {
    const c = await reported(kit, co, co.c, 10_000);
    const a = (await ask(acc.c, co, c.credit, 10_000, bank)).body.id;
    expect((await decide(approver.c, co, a, 'decline')).body.error.code).toBe('REASON_REQUIRED');
    expect((await decide(approver.c, co, a, 'decline', 'They still owe INV-9')).body).toMatchObject({ state: 'declined', ended: { note: 'They still owe INV-9' } });
    expect(await leftOf(kit, c.credit)).toBe(10_000);
    expect((await decide(approver.c, co, a, 'approve')).body.error.code).toBe('MOVED_ON');
    const b = (await ask(acc.c, co, c.credit, 10_000, bank)).body.id;
    await decide(approver.c, co, b, 'approve');
    expect((await editor.c.post(`${co.base}/refunds/${b}/withdraw`, {})).status).toBe(403);
    expect((await approver.c.post(`${co.base}/refunds/${b}/withdraw`, { note: 'Approved too soon' })).body).toMatchObject({ state: 'withdrawn' });
    expect(await leftOf(kit, c.credit)).toBe(10_000);
    const list = (await viewer.c.get(`${co.base}/refunds?state=done`)).body.items as { id: string }[];
    expect(list.map((r) => r.id)).toEqual(expect.arrayContaining([a, b]));
    expect((await other.c.get(`${other.base}/refunds?state=done`)).body.items).toEqual([]);
    expect((await other.c.post(`${other.base}/refunds/${b}/withdraw`, {})).status).toBe(404);
  });

  it('M8, M7: nobody approves money they had a hand in; what was typed by hand is the owner’s to approve', async () => {
    await customRole(kit, co.companyId, 'Both', ['payments:view', 'payments:create', 'payments:approve']);
    const both = await team(kit, co, 'both.co.ke')('Both');
    // Both confirmed the money; somebody else asks.
    const mine = await reported(kit, co, both.c, 7_000);
    const a = (await ask(acc.c, co, mine.credit, 7_000, bank)).body.id;
    expect((await decide(both.c, co, a, 'approve')).body.error).toMatchObject({ message: expect.stringContaining('You recorded or decided the payment') });
    expect((await decide(approver.c, co, a, 'approve')).status).toBe(200);
    await acc.c.post(`${co.base}/refunds/${a}/withdraw`, {});
    // On somebody's typing: not the approver, but the owner.
    const word = await typed(kit, co, acc.c, 9_000);
    const b = (await ask(acc.c, co, word.credit, 9_000, bank)).body.id;
    expect((await decide(approver.c, co, b, 'approve')).status).toBe(403);
    expect((await decide(co.c, co, b, 'approve')).body).toMatchObject({ state: 'approved', approved: { alone: false } });
    // Typed by the owner: the second person, since there is one, and never the owner alone.
    const own = await typed(kit, co, co.c, 9_000);
    const d = (await ask(co.c, co, own.credit, 9_000, bank)).body.id;
    expect((await decide(co.c, co, d, 'approve', 'I know them')).body.error.message).toMatch(/You asked for this refund/);
    expect((await decide(approver.c, co, d, 'approve')).status).toBe(200);
  });

  it('S20: whoever approved it loses the right before it is paid: back to be approved, and nothing is recorded', async () => {
    const c = await reported(kit, co, co.c, 8_000);
    const id = (await ask(acc.c, co, c.credit, 8_000, bank)).body.id;
    const temp = await team(kit, co, 'temp.co.ke')('Approves');
    expect((await decide(temp.c, co, id, 'approve')).status).toBe(200);
    await kit.pg.query(`update memberships set status = 'removed' where user_id = $1`, [temp.id]);
    expect((await pay(acc.c, co, id)).body.error.code).toBe('APPROVAL_LAPSED');
    expect((await acc.c.get(`${co.base}/refunds?state=open`)).body.items.find((r: { id: string }) => r.id === id)).toMatchObject({ state: 'asked', approved: null });
    expect(await entry('refund', id)).toEqual([]);
    expect(await leftOf(kit, c.credit)).toBe(0);
    expect((await decide(approver.c, co, id, 'approve')).status).toBe(200);
    expect((await pay(acc.c, co, id)).status).toBe(200);
  });

  it('M10: money that came through Paystack is not refunded by hand, and still pays an invoice', async () => {
    const c = await reported(kit, co, co.c, 5_000, { kind: 'paystack' });
    expect((await ask(acc.c, co, c.credit, 5_000, bank)).body.error).toMatchObject({ code: 'CAME_THROUGH_PAYSTACK' });
    const seen = (await acc.c.get(`${co.base}/clients/${co.clientId}/credit`)).body;
    expect(seen.credits.find((x: { id: string }) => x.id === c.credit)).toMatchObject({ refundable: false });
    expect((await use(acc.c, co, (await invoice(co, 100_000)).id)).done.status).toBe(201);
  });

  it('M13: a payment is not undone while its credit is used or refunded; the words name which', async () => {
    const c = await reported(kit, co, acc.c, 30_000);
    const undo = async () => (await editor.c.post(`${co.base}/arrivals/${c.arrival}/undo/plan`)).body;
    const i = await invoice(co, 100_000);
    // The oldest goes first, so use everything there is.
    const u = (await use(acc.c, co, i.id)).done.body.receipts as string[];
    expect((await undo()).error).toMatchObject({ code: 'CREDIT_USED', message: expect.stringContaining(i.number) });
    for (const x of u) expect((await editor.c.post(`${co.base}/credit-uses/${x}/take-back`, { reason: 'Wrong invoice' })).status).toBe(200);
    const r = (await ask(co.c, co, c.credit, 10_000, bank)).body.id;
    expect((await undo()).error).toMatchObject({ code: 'CREDIT_REFUNDED', message: 'A refund of KES 100 from this payment’s credit is waiting. Withdraw it first.' });
    await decide(approver.c, co, r, 'approve');
    expect((await undo()).error.code).toBe('CREDIT_REFUNDED');
    await pay(acc.c, co, r);
    expect((await undo()).error.message).toMatch(/KES 100 of the credit from this payment was refunded on 12 Dec 2026/);
    await editor.c.post(`${co.base}/refunds/${r}/take-back`, { reason: 'Never sent' });
    expect((await undo()).goes).toBe('to_confirm');
  });

  it('M7: the owner alone, only when nobody else active could approve, saying why; the database marks it', async () => {
    const solo = await company(kit, 'ian@solo.co.ke', 'Solo Ltd');
    const from = await accountOf(kit, solo, 'bank');
    const c = await typed(kit, solo, solo.c, 9_000);
    const id = (await ask(solo.c, solo, c.credit, 9_000, from)).body.id;
    expect((await solo.c.get(`${solo.base}/home`)).body.attention).toContainEqual(expect.objectContaining({ kind: 'refunds_to_approve', count: 1 }));
    expect((await decide(solo.c, solo, id, 'approve')).body.error.code).toBe('NOTE_REQUIRED');
    // A second person who could approve joins: not alone any more, before or after.
    const second = await team(kit, solo, 'solo.co.ke')('Owner');
    expect((await decide(solo.c, solo, id, 'approve', 'Statement seen')).status).toBe(403);
    await kit.pg.query(`update memberships set status = 'removed' where user_id = $1`, [second.id]);
    expect((await decide(solo.c, solo, id, 'approve', 'Statement seen')).body).toMatchObject({ state: 'approved', approved: { alone: true, note: 'Statement seen' } });
    expect((await pay(solo.c, solo, id)).status).toBe(200);
    expect((await entry('refund', id))[0]).toMatchObject({ prepared_by: solo.userId, approved_by: null });
    await agrees(kit, solo);
  });
});
