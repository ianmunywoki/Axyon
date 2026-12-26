import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lookOver, lookOverAll } from '../src/services/statement-payments.js';
import { makeKit, type Client, type Kit, type member } from './gate2-kit.js';
import { company, confirm, customRole, held, invoice, lineOn, team, type Co } from './inbox-kit.js';

// Matching a statement's lines to the books by hand (G2-12), through the API: what is matched, what isn't,
// what a match does not do, and money in that waits to be confirmed. Against plain SQL: matches-guards.test.ts.

type Mem = Awaited<ReturnType<typeof member>>;
let kit: Kit;
let co: Co;
let acc: Mem;
let confirmer: Mem;
let importer: Mem;
let main: string;
const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0]!;
const lineState = async (id: string) => (await one<{ s: string }>(`select state as s from statement_lines where id = $1`, [id])).s;
const arrival = (id: string) => one<{ state: string; set_aside_reason: string | null }>(`select state, set_aside_reason from arrivals where id = $1`, [id]);
const entries = async () => (await one<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1`, [co.companyId])).n;

let accounts = 0;
/** A bank account of its own for a test, so that one test's money is never another's. */
async function account(kind: 'bank' | 'mpesa' = 'bank'): Promise<{ id: string; ledger: string }> {
  const r = await one<{ id: string; ledger: string }>(
    `with a as (insert into accounts (company_id, code, name, type, statement_line) values ($1, $2, 'Test account', 'asset', 'Cash and cash equivalents') returning code)
     insert into money_accounts (company_id, kind, name, ledger_account) select $1, $4, $3, code from a returning id, ledger_account as ledger`, [co.companyId, String(8900 + ++accounts), `Test account ${accounts}`, kind]);
  return r;
}
/** Money in or out of an account by an entry of its own, as a journal: written straight in. */
async function entry(ledger: string, amount: number, on: string, memo = 'By hand', type = 'journal'): Promise<{ entryId: string; lineNo: number }> {
  const id = randomUUID();
  await kit.pg.transaction(async (tx) => {
    await tx.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select $1::uuid, $2, coalesce(max(seq), 0) + 1, $3, $4, $6, $1::uuid::text, $5 from journal_entries where company_id = $2`, [id, co.companyId, on, memo, co.userId, type]);
    await tx.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, $3, $4, $5), ($1, $2, 2, '3000', $5, $4)`, [co.companyId, id, ledger, Math.max(0, amount), Math.max(0, -amount)]);
  });
  return { entryId: id, lineNo: 1 };
}
const line = async (acct: string, amount: number, on: string, o: Parameters<typeof lineOn>[5] = {}) => (await lineOn(kit, co.companyId, acct, amount, on, o)).line;
const view = async (acct: string, c: Client = co.c) => (await c.get(`${co.base}/money-accounts/${acct}/matching`)).body;
const choices = async (id: string, c: Client = co.c) => (await c.get(`${co.base}/statement-lines/${id}/choices`)).body;
/** See what a match would do, then make it. */
async function match(lineIds: string[], moves: object[], o: { note?: string; c?: Client; key?: string } = {}) {
  const c = o.c ?? co.c;
  const plan = await c.post(`${co.base}/statement-matches/plan`, { lineIds, moves });
  if (plan.status !== 200) return { plan, done: plan };
  return { plan, done: await c.post(`${co.base}/statement-matches`, { lineIds, moves, stamp: plan.body.stamp, requestKey: o.key ?? randomUUID(), ...(o.note ? { note: o.note } : {}) }) };
}
const end = (id: string, reason = 'It was the other one', c: Client = co.c) => c.post(`${co.base}/statement-matches/${id}/end`, { reason });
const none = (id: string, c: Client = co.c) => c.post(`${co.base}/statement-lines/${id}/none-of-these`);
const waits = async (id: string) => (await one<{ a: string }>(`select m.arrival_id as a from statement_match_lines l join statement_match_moves m on m.match_id = l.match_id where l.statement_line_id = $1 and l.live and m.live`, [id]))?.a;
const receive = async (acct: string, inv: { id: string }, amount: number, on: string, reference: string) => {
  const r = await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: on, channel: 'bank', amount, reference, requestKey: randomUUID() });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  // Typed on the company's first bank account; moved here so that a test has its account to itself.
  if (acct !== main) throw new Error('receipts go to the first bank account');
  return r.body.arrivalId as string;
};

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  co = await company(kit, 'ian@match.co.ke', 'Matching Ltd');
  await customRole(kit, co.companyId, 'Confirms only', ['payments:view', 'payments:create']);
  await customRole(kit, co.companyId, 'Imports and maps', ['banking:create', 'banking:edit', 'statements:view']);
  const join = team(kit, co, 'match.co.ke');
  [acc, confirmer, importer] = [await join('Accountant'), await join('Confirms only'), await join('Imports and maps')];
  main = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [co.companyId])).id;
}, 120_000);
afterAll(async () => { await kit?.close(); });
beforeEach(() => { kit.clock.ms += 61_000; });

describe('a match', () => {
  it('says a line is money the books hold, posts nothing, and can be ended and made again', async () => {
    const a = await account();
    const [out, l] = [await entry(a.ledger, -450_000, '2026-12-02', 'Rent for December'), await line(a.id, -450_000, '2026-12-03', { description: 'EFT LANDLORD' })];
    const c = await choices(l);
    expect(c).toMatchObject({ held: null, waits: null, canMatch: true, other: [], lines: [], same: [{ ...out, amount: -450_000, date: '2026-12-02', what: 'A journal', detail: 'Rent for December' }] });
    const before = await entries();
    const key = randomUUID();
    const { plan, done } = await match([l], [out], { key });
    expect(plan.body).toMatchObject({ amount: -450_000, needsNote: false, words: ['The KES 4,500 out on the statement and a journal in your books are the same money.', 'Nothing changes in your books.'] });
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(await lineState(l)).toBe('matched');
    expect(await entries()).toBe(before);
    // The same request again is the same match; another under its key is refused.
    const again = await co.c.post(`${co.base}/statement-matches`, { lineIds: [l], moves: [out], stamp: plan.body.stamp, requestKey: key });
    expect([again.status, again.body]).toEqual([200, { matchId: done.body.matchId, replayed: true }]);
    expect((await acc.c.post(`${co.base}/statement-matches`, { lineIds: [l], moves: [out], stamp: plan.body.stamp, requestKey: key })).body.error.code).toBe('REQUEST_KEY_USED');

    const v = await view(a.id);
    expect(v).toMatchObject({ counts: { openIn: 0, openOut: 0, waiting: 0, answered: 1 }, open: [], matchCount: 1, matches: [{ id: done.body.matchId, note: null, lines: [{ id: l }], moves: [{ ...out }] }] });
    expect((await match([l], [out])).plan.body.error.code).toBe('LINE_TAKEN');
    const twin = await line(a.id, -450_000, '2026-12-04');
    expect((await match([twin], [out])).plan.body.error.code).toBe('ALREADY_MATCHED');
    expect((await choices(twin)).same).toEqual([]);

    expect((await end(done.body.matchId, '')).body.error.code).toBe('REASON_REQUIRED');
    expect((await end(done.body.matchId)).status).toBe(200);
    expect((await end(done.body.matchId)).body.error.code).toBe('MATCH_OVER');
    expect([await lineState(l), await entries()]).toEqual(['open', before]);
    expect((await co.c.post(`${co.base}/statement-matches`, { lineIds: [l], moves: [out], stamp: plan.body.stamp, requestKey: key })).body.error.code).toBe('UNDONE_SINCE');
    expect((await match([twin], [out])).done.status).toBe(201);
    const log = await all<{ action: string; detail: object }>(`select action, detail from audit_log where company_id = $1 and action like 'statement.match%' order by at, id`, [co.companyId]);
    expect(log.slice(0, 2).map((x) => x.action)).toEqual(['statement.matched', 'statement.match_ended']);
    expect(JSON.stringify(log)).not.toContain('LANDLORD');
  });

  it('is one line to several things, or several lines to one, the same to the cent, and one way', async () => {
    const a = await account();
    const [x, y, z] = [await entry(a.ledger, 30_000, '2026-12-01'), await entry(a.ledger, 20_001, '2026-12-02'), await entry(a.ledger, -50_001, '2026-12-02')];
    const [l, half] = [await line(a.id, 50_001, '2026-12-03'), await line(a.id, 50_000, '2026-12-03')];
    expect((await choices(l)).other.map((m: { entryId: string }) => m.entryId).sort()).toEqual([x.entryId, y.entryId].sort());
    const off = (await match([half], [x, y])).plan;
    expect([off.status, off.body.error.code, off.body.error.message]).toEqual([422, 'DIFFERENT_AMOUNTS', 'The statement says KES 500 and your books say KES 500.01: KES 0.01 too much. A match is the same on both sides, to the cent.']);
    expect((await match([l], [z])).plan.body.error.code).toBe('ONE_WAY');
    expect((await match([l, half], [x, y])).plan.body.error.code).toBe('ONE_SIDE');
    expect((await match([l], [x, y])).done.status).toBe(201);

    const whole = await entry(a.ledger, -90_000, '2026-12-05');
    const parts = [await line(a.id, -60_000, '2026-12-05'), await line(a.id, -30_000, '2026-12-06')];
    expect((await match([parts[0]!], [whole])).plan.body.error.code).toBe('DIFFERENT_AMOUNTS');
    const both = await match(parts, [whole]);
    expect(both.done.status).toBe(201);
    expect((await view(a.id)).matches.find((m: { id: string }) => m.id === both.done.body.matchId)).toMatchObject({ lines: [{ id: parts[0] }, { id: parts[1] }], moves: [{ entryId: whole.entryId }] });
  });

  it('is on one account, and takes nothing that isn’t on it', async () => {
    const [a, b] = [await account(), await account()];
    const [there, l, m] = [await entry(b.ledger, 7_000, '2026-12-02'), await line(a.id, 7_000, '2026-12-02'), await line(b.id, 7_000, '2026-12-02')];
    expect((await match([l], [there])).plan.body.error.code).toBe('NOT_THERE');
    expect((await match([l, m], [there])).plan.body.error.code).toBe('ONE_ACCOUNT');
    expect((await match([l], [{ entryId: there.entryId, lineNo: 2 }])).plan.body.error.code).toBe('NOT_THERE');
    for (const [lineIds, moves, code] of [[[], [there], 'LINES_REQUIRED'], [[l], [], 'MOVES_REQUIRED'], [['x'], [there], 'LINES_REQUIRED'], [[m], [there, there], 'MOVES_REQUIRED'], [[l], [{ entryId: there.entryId }], 'MOVES_REQUIRED']] as const) {
      expect((await match([...lineIds], [...moves])).plan.body.error.code, code).toBe(code);
    }
    expect((await match([randomUUID()], [there])).plan.status).toBe(404);
  });

  it('needs a word when the days are far apart, and what changed since it was shown is refused', async () => {
    const a = await account();
    const [far, l] = [await entry(a.ledger, 11_000, '2026-10-20'), await line(a.id, 11_000, '2026-12-01')];
    const no = await match([l], [far]);
    expect([no.plan.body.needsNote, no.done.status, no.done.body.error.code]).toEqual([true, 400, 'NOTE_REQUIRED']);
    expect((await match([l], [far], { note: 'The bank held the cheque' })).done.status).toBe(201);
    const [near, l2] = [await entry(a.ledger, 12_000, '2026-12-01'), await line(a.id, 12_000, '2026-12-01')];
    const bad = await co.c.post(`${co.base}/statement-matches`, { lineIds: [l2], moves: [near], stamp: 'a'.repeat(64), requestKey: randomUUID() });
    expect([bad.status, bad.body.error.code]).toEqual([409, 'CHANGED_LOOK_AGAIN']);
  });

  it('holds what it matched: an entry isn’t reversed under it, nor a payment taken back', async () => {
    const inv = await invoice(co, 100_000);
    const paid = await receive(main, inv, 41_000, '2026-12-07', 'RTGSHOLD1');
    const l = await line(main, 41_000, '2026-12-08');
    expect((await choices(l)).same).toMatchObject([{ arrivalId: paid, what: 'A payment received', detail: expect.stringContaining('Jaribio Clinic') }]);
    const m = await match([l], [{ arrivalId: paid }]);
    expect(m.done.status, JSON.stringify(m.done.body)).toBe(201);
    // The bank's word is beside the payment, with the name of whoever imported it.
    expect(await one(`select kind, rank, statement_line_id as l, cardinality(imported_by) as n from arrival_evidence where arrival_id = $1 and kind = 'statement'`, [paid])).toEqual({ kind: 'statement', rank: 2, l, n: 1 });
    const receipt = (await one<{ id: string }>(`select id from receipts where arrival_id = $1`, [paid])).id;
    const back = () => co.c.post(`${co.base}/receipts/${receipt}/reversal`, { reason: 'Typed wrongly' });
    const refused = await back();
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect((await arrival(paid)).state).toBe('confirmed');
    expect((await end(m.done.body.matchId)).status).toBe(200);
    expect((await one<{ n: number }>(`select count(*)::int as n from arrival_evidence where arrival_id = $1 and kind = 'statement' and withdrawn_at is not null`, [paid])).n).toBe(1);
    expect((await back()).status).toBeLessThan(300);
    expect((await arrival(paid)).state).toBe('reversed');
  });
});

describe('what the bank shows', () => {
  it('is never said not to have come: a payment M-Pesa did not confirm, once a line is matched to it', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { reason: 'paid but not confirmed in time', said: 22_200, paidOn: '2026-12-08' });
    const mpesa = (await one<{ id: string }>(`select money_account_id as id from arrivals where id = $1`, [h.arrival])).id;
    const m = await match([await line(mpesa, 22_200, '2026-12-08')], [{ arrivalId: h.arrival }]);
    expect(m.done.status, JSON.stringify(m.done.body)).toBe(201);
    const r = await co.c.post(`${co.base}/arrivals/${h.arrival}/set-aside`, { reason: 'provider_says_not_paid' });
    expect([r.status, r.body.error?.code], JSON.stringify(r.body)).toEqual([409, 'SEEN_AT_BANK']);
    expect((await arrival(h.arrival)).state).toBe('to_confirm');
    await end(m.done.body.matchId);
    expect((await co.c.post(`${co.base}/arrivals/${h.arrival}/set-aside`, { reason: 'provider_says_not_paid' })).status).toBe(200);
  });

  it('is one receipt for one line: a payment with a line of its own is not the double of another', async () => {
    const inv = await invoice(co, 1_000_000);
    const paid = await receive(main, inv, 33_300, '2026-12-05', 'RTGSDOUBLE');
    const [l1, l2] = [await line(main, 33_300, '2026-12-05'), await line(main, 33_300, '2026-12-06')];
    expect((await match([l1], [{ arrivalId: paid }])).done.status).toBe(201);
    await lookOver(kit.deps, co.companyId, main);
    const second = (await waits(l2))!;
    const same = await confirm(confirmer.c, co.base, second, { outcome: 'same_payment', sameAs: paid });
    expect([same.done.status, same.done.body.error?.code]).toEqual([409, 'NOT_THE_SAME']);
    expect((await arrival(second)).state).toBe('to_confirm');
  });
});

describe('money in that the books don’t hold', () => {
  it('waits to be confirmed, says nothing of the statement, and is confirmed as any payment', async () => {
    const a = await account();
    const l = await line(a.id, 75_000, '2026-12-05', { description: 'SALARY REFUND WANJIKU KAMAU', payer: 'WANJIKU KAMAU', bankId: 'FT26339X1' });
    expect(await lookOver(kit.deps, co.companyId, a.id)).toBe(1);
    const id = (await waits(l))!;
    expect(await lineState(l)).toBe('matched');
    expect(await one(`select a.state, a.origin, a.prepared_by, h.made_by, h.door, h.cleared_by from arrivals a join statement_match_moves m on m.arrival_id = a.id join statement_matches h on h.id = m.match_id where a.id = $1`, [id]))
      .toEqual({ state: 'to_confirm', origin: 'statement', prepared_by: null, made_by: null, door: 'arrived', cleared_by: null });
    // Somebody who may confirm payments and not see statements is shown the amount, the day and the reference.
    const seen = (await confirmer.c.get(`${co.base}/arrivals/to-confirm`)).body;
    const mine = seen.items.find((x: { id: string }) => x.id === id);
    expect(mine).toMatchObject({ amount: 75_000, arrivedOn: '2026-12-05', reference: 'FT26339X1' });
    const everything = JSON.stringify([seen, (await confirmer.c.get(`${co.base}/arrivals/${id}`)).body, (await confirmer.c.get(`${co.base}/arrivals/${id}/choices`)).body, (await confirmer.c.get(`${co.base}/home`)).body]);
    expect(everything).not.toMatch(/WANJIKU|SALARY|STM[0-9A-F]{32}/i);
    for (const t of ['arrivals', 'arrival_refs', 'arrival_evidence', 'document_events', 'audit_log', 'statement_match_moves', 'activity_events']) {
      expect(JSON.stringify(await all(`select * from ${t} where company_id = $1`, [co.companyId])), t).not.toMatch(/WANJIKU|SALARY/i);
    }
    // Nothing twice.
    expect(await lookOver(kit.deps, co.companyId, a.id)).toBe(0);
    const inv = await invoice(co, 100_000);
    const done = await confirm(confirmer.c, co.base, id, { outcome: 'invoices', invoiceIds: [inv.id] });
    expect(done.done.status, JSON.stringify(done.done.body)).toBe(201);
    expect((await view(a.id)).counts).toMatchObject({ waiting: 0, answered: 1, openIn: 0 });
    expect((await match([l], [await entry(a.ledger, 75_000, '2026-12-05')])).plan.body.error.code).toBe('LINE_TAKEN');
  });

  it('is left for a person when the books may hold it, by any of the ways', async () => {
    const [a, b, mpesa] = [await account(), await account(), await account('mpesa')];
    await entry(a.ledger, 5_100, '2026-12-08');
    const books = await line(a.id, 5_100, '2026-12-01');
    const late = await line(a.id, 5_100, '2026-11-30');
    const move = await line(a.id, 6_200, '2026-12-04');
    await line(b.id, -6_200, '2026-12-02');
    const [first, second] = [await line(mpesa.id, 8_000, '2026-12-02', { bankId: 'SKLHOLD001' }), await line(mpesa.id, 8_000, '2026-12-02', { bankId: 'SKLHOLD001', occurrence: 2 })];
    expect(await lookOver(kit.deps, co.companyId, a.id)).toBe(1);
    expect(await waits(late)).toBeTruthy();
    const v = await view(a.id);
    expect(Object.fromEntries(v.open.map((l: { id: string; held: string }) => [l.id, l.held]))).toEqual({ [books]: 'books', [move]: 'transfer' });
    // One code, one payment: the second is left, saying so.
    expect(await lookOver(kit.deps, co.companyId, mpesa.id)).toBe(1);
    const left = (await view(mpesa.id)).open;
    expect(left).toMatchObject([{ held: 'code' }]);
    expect([first, second]).toContain(left[0].id);
  });

  it('is not recorded twice: refused while the same amount is unmatched in the books, until somebody says', async () => {
    const a = await account();
    const l = await line(a.id, 9_300, '2026-12-05');
    await lookOver(kit.deps, co.companyId, a.id);
    const id = (await waits(l))!;
    const typed = await entry(a.ledger, 9_300, '2026-12-06', 'Typed since');
    const inv = await invoice(co, 100_000);
    const no = await confirm(confirmer.c, co.base, id, { outcome: 'invoices', invoiceIds: [inv.id] });
    expect([no.plan.status, no.plan.body.error.code]).toEqual([409, 'MAY_BE_RECORDED']);
    expect(no.plan.body.error.message).toContain('KES 93 of 6 Dec 2026 is already in your books');
    expect((await confirm(acc.c, co.base, id, { outcome: 'park', words: 'Nobody knows' }, { words: 'Nobody knows' })).plan.body.error.code).toBe('MAY_BE_RECORDED');
    // Said to be another: it can be recorded, and the entry waits for a line of its own.
    expect((await none(l, confirmer.c)).status).toBe(403);
    expect((await none(l)).body).toEqual({ arrivalId: id });
    expect((await confirm(confirmer.c, co.base, id, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    const l2 = await line(a.id, 9_300, '2026-12-07');
    expect(await lookOver(kit.deps, co.companyId, a.id)).toBe(0);
    expect((await match([l2], [typed])).done.status).toBe(201);
  });

  it('is asked about when the same money is typed by hand afterwards: before it is confirmed, and after', async () => {
    const [inv, other] = [await invoice(co, 200_000), await invoice(co, 200_000)];
    const l = await line(main, 232_000, '2026-12-07');
    await lookOver(kit.deps, co.companyId, main);
    const id = (await waits(l))!;
    const type = (more: object = {}) => co.c.post(`${co.base}/invoices/${other.id}/receipts`, { date: '2026-12-08', channel: 'bank', amount: 232_000, reference: 'TYPEDLATER9', requestKey: randomUUID(), ...more });
    const first = await type();
    expect([first.status, first.body.error.code, first.body.error.details]).toEqual([409, 'ON_STATEMENT', { amount: 232_000, date: '2026-12-07', waits: true }]);
    expect(first.body.error.message).toContain('already shows KES 2,320 on 7 Dec 2026, waiting to be confirmed');
    expect((await confirm(confirmer.c, co.base, id, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    const before = await entries();
    const again = await type();
    expect([again.status, again.body.error.code, again.body.error.details.waits, typeof again.body.error.details.receiptId]).toEqual([409, 'ON_STATEMENT', false, 'string']);
    expect(await entries()).toBe(before);
    // Said to be another, it is recorded, with the name of whoever said so.
    const said = await type({ anotherPayment: true });
    expect(said.status, JSON.stringify(said.body)).toBe(201);
    expect(await one(`select another_payment, prepared_by from arrivals where id = $1`, [said.body.arrivalId])).toEqual({ another_payment: true, prepared_by: co.userId });
    expect(await one(`select detail->'anotherThanOnStatement'->>'arrival' as a from audit_log where action = 'payment.recorded' and target_id = $1`, [said.body.receiptId])).toEqual({ a: id });
  });

  it('is other income only with a second person when it rests on one’s own import, the owner included while somebody else could approve', async () => {
    const a = await account();
    const own = async (by: string, amount: number) => {
      const l = await line(a.id, amount, '2026-12-05', { by });
      await lookOver(kit.deps, co.companyId, a.id);
      return (await waits(l))!;
    };
    const say = (c: Client, id: string) => confirm(c, co.base, id, { outcome: 'other', reason: 'interest', words: 'Interest for November' });
    // Somebody else's import: as it was. One's own: it waits, for the Accountant.
    expect((await say(acc.c, await own(importer.id, 5_010))).done.body).toMatchObject({ state: 'confirmed' });
    const mine = await own(acc.id, 5_020);
    const r = await say(acc.c, mine);
    expect([r.plan.body.waits, r.done.body.waiting, (await arrival(mine)).state]).toEqual([true, true, 'awaiting_approval']);
    // The owner is alone in it while nobody else could approve money in, and not after.
    expect((await say(co.c, await own(co.userId, 5_030))).done.body).toMatchObject({ state: 'confirmed' });
    await customRole(kit, co.companyId, 'Approves money in', ['payments:approve']);
    const approver = await team(kit, co, 'match.co.ke')('Approves money in');
    const his = await own(co.userId, 5_040);
    expect((await say(co.c, his)).done.body).toMatchObject({ waiting: true });
    const ask = (await one<{ id: string }>(`select id from arrival_decisions where arrival_id = $1 and kind = 'asked'`, [his])).id;
    expect((await co.c.post(`${co.base}/arrivals/${his}/approval`, { approve: true, askId: ask, requestKey: randomUUID() })).status).toBeGreaterThanOrEqual(400);
    const yes = await approver.c.post(`${co.base}/arrivals/${his}/approval`, { approve: true, askId: ask, requestKey: randomUUID() });
    expect(yes.status, JSON.stringify(yes.body)).toBeLessThan(300);
    expect((await arrival(his)).state).toBe('confirmed');
    // An invoice paid is a client's money, and takes no second person for it.
    const inv = await invoice(co, 100_000);
    expect((await confirm(acc.c, co.base, await own(acc.id, 5_050), { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
  });

  it('is let go when its line is matched to what the books hold, and never opened again as it was', async () => {
    const a = await account();
    const l = await line(a.id, 14_400, '2026-12-05', { bankId: 'FTLETGO77' });
    await lookOver(kit.deps, co.companyId, a.id);
    const id = (await waits(l))!;
    const typed = await entry(a.ledger, 14_400, '2026-12-04');
    const m = await match([l], [typed], { c: acc.c });
    expect(m.plan.body.words[1]).toBe('Its payment leaves the payments to check, because the money is in your books already.');
    expect(m.done.status, JSON.stringify(m.done.body)).toBe(201);
    expect(await arrival(id)).toEqual({ state: 'set_aside', set_aside_reason: 'matched_elsewhere' });
    expect(await all(`select 1 from arrival_refs where arrival_id = $1 and released_at is null`, [id])).toEqual([]);
    const aside = (await co.c.get(`${co.base}/arrivals/decided?state=set_aside`)).body.items.find((x: { id: string }) => x.id === id);
    expect(aside).toMatchObject({ reason: 'matched_elsewhere', canReopen: false });
    expect((await co.c.post(`${co.base}/arrivals/${id}/reopen`, { reason: 'Open it again please' })).body.error.code).toBe('LINE_GONE');
    // The match ends: the line waits again, as a payment of its own.
    expect((await end(m.done.body.matchId)).status).toBe(200);
    await kit.pg.query(`update journal_entries set entry_date = '2026-10-01' where id = $1`, [typed.entryId]).catch(() => undefined);
    expect((await none(l)).status).toBe(200);
    expect(await waits(l)).not.toBe(id);
  });

  it('is held with the others when several lines wait: a payment of the match is not another line’s', async () => {
    const a = await account();
    const lines = [await line(a.id, 1_000, '2026-12-05'), await line(a.id, 2_000, '2026-12-05')];
    expect(await lookOver(kit.deps, co.companyId, a.id)).toBe(2);
    const whole = await entry(a.ledger, 3_000, '2026-12-05');
    const taken = (await waits(lines[1]!))!;
    // A waiting payment from a line is that line's, and is never what another line is matched to.
    const l3 = await line(a.id, 2_000, '2026-12-05');
    expect((await match([l3], [{ arrivalId: taken }])).plan.body.error.code).toBe('ALREADY_MATCHED');
    expect((await match(lines, [whole])).done.status).toBe(201);
    expect((await arrival(taken)).set_aside_reason).toBe('matched_elsewhere');
  });

  it('is found by the job after an import and after a match ends; with statements before the opening balances left alone', async () => {
    const a = await account();
    const l = await line(a.id, 21_000, '2026-12-05');
    await kit.pg.query(`insert into statement_passes (company_id, money_account_id) values ($1, $2)`, [co.companyId, a.id]);
    const ran = await lookOverAll(kit.deps);
    expect(ran.changed).toBeGreaterThanOrEqual(1);
    expect(await waits(l)).toBeTruthy();
    const other = await company(kit, 'boss@opening.co.ke', 'Opening Ltd');
    const bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [other.companyId])).id;
    const batch = randomUUID();
    await kit.pg.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ($1, $2, 1, '2026-11-30', 'Opening', 'opening', 'x', $3)`, [batch, other.companyId, other.userId]);
    await kit.pg.query(`insert into import_batches (id, company_id, kind, file_sha256, row_count, added, skipped, opening_date, journal_entry_id, created_by) values ($1, $2, 'opening_balances', decode(repeat('00', 32), 'hex'), 1, 1, 0, '2026-11-30', $1, $3)`, [batch, other.companyId, other.userId]);
    const early = (await lineOn(kit, other.companyId, bank, 5_000, '2026-11-20')).line;
    expect(await lookOver(kit.deps, other.companyId, bank)).toBe(0);
    expect((await other.c.get(`${other.base}/money-accounts/${bank}/matching`)).body.open).toMatchObject([{ id: early, held: 'opening' }]);
    expect((await other.c.post(`${other.base}/statement-lines/${early}/none-of-these`)).body.error.code).toBe('BEFORE_OPENING');
  });

  it('is not confirmed once opening balances brought in later hold it: it is set aside, and only parked money goes on', async () => {
    const late = await company(kit, 'boss@late.co.ke', 'Late Opening Ltd');
    const bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [late.companyId])).id;
    const lines: string[] = [];
    for (const [amount, on] of [[5_100, '2026-11-20'], [5_200, '2026-11-21'], [5_300, '2026-11-30']] as const) lines.push((await lineOn(kit, late.companyId, bank, amount, on)).line);
    expect(await lookOver(kit.deps, late.companyId, bank)).toBe(3);
    const [waiting, parked, after] = [(await waits(lines[0]!))!, (await waits(lines[1]!))!, (await waits(lines[2]!))!];
    expect((await confirm(late.c, late.base, parked, { outcome: 'park' })).done.status).toBe(201);
    const batch = randomUUID();
    await kit.pg.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select $1, $2, max(seq) + 1, '2026-11-30', 'Opening', 'opening', 'x', $3 from journal_entries where company_id = $2`, [batch, late.companyId, late.userId]);
    await kit.pg.query(`insert into import_batches (id, company_id, kind, file_sha256, row_count, added, skipped, opening_date, journal_entry_id, created_by) values ($1, $2, 'opening_balances', decode(repeat('00', 32), 'hex'), 1, 1, 0, '2026-11-30', $1, $3)`, [batch, late.companyId, late.userId]);
    const inv = (await late.c.post(`${late.base}/invoices`, { clientId: late.clientId, issueDate: '2026-11-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 100_000, vat: 'standard', account: '4010' }] })).body as { id: string };
    for (const body of [{ outcome: 'invoices', invoiceIds: [inv.id] }, { outcome: 'park' }]) {
      const no = (await confirm(late.c, late.base, waiting, body)).plan;
      expect([no.status, no.body.error.code]).toEqual([409, 'BEFORE_OPENING']);
      expect(no.body.error.message).toContain('Your opening balances are of 30 Nov 2026, and this money came on 20 Nov 2026');
    }
    const items = (await late.c.get(`${late.base}/arrivals/to-confirm`)).body.items as { id: string; beforeOpening: boolean }[];
    expect(Object.fromEntries(items.map((i) => [i.id, i.beforeOpening]))).toEqual({ [waiting]: true, [after]: false });
    // What was parked is in the books already, and is still said to be what it was.
    expect((await confirm(late.c, late.base, parked, { outcome: 'other', reason: 'interest', words: 'Interest for November' })).done.status).toBe(201);
    expect((await confirm(late.c, late.base, after, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    expect((await late.c.post(`${late.base}/arrivals/${waiting}/set-aside`, { reason: 'before_opening_date' })).status).toBe(200);
    expect(await arrival(waiting)).toEqual({ state: 'set_aside', set_aside_reason: 'before_opening_date' });
    expect((await one<{ e: boolean }>(`select statement_line_explained($1) as e`, [lines[0]])).e).toBe(true);
  });
});

describe('withdrawing a statement', () => {
  const withdraw = (id: string, c: Client = acc.c) => c.post(`${co.base}/statements/${id}/withdraw`, { reason: 'The wrong file' });
  const reads = async (id: string, c: Client = acc.c) => { const r = await c.get(`${co.base}/statements/${id}`); expect(r.status, JSON.stringify(r.body)).toBe(200); const b = r.body; return [b.held, b.canWithdraw]; };

  it('takes payments that only wait with it, and stops at a match and at a decision', async () => {
    const a = await account();
    const waiting = await lineOn(kit, co.companyId, a.id, 31_000, '2026-12-05');
    await lookOver(kit.deps, co.companyId, a.id);
    const id = (await waits(waiting.line))!;
    expect(await reads(waiting.import)).toEqual([null, true]);
    const gone = await withdraw(waiting.import, importer.c);
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect(await arrival(id)).toEqual({ state: 'set_aside', set_aside_reason: 'statement_withdrawn' });
    expect(await lineState(waiting.line)).toBe('withdrawn');
    // The right file brings the same line: it waits again, as itself.
    const again = await line(a.id, 31_000, '2026-12-05');
    expect(await lookOver(kit.deps, co.companyId, a.id)).toBe(1);
    expect(await waits(again)).toBeTruthy();

    const made = await lineOn(kit, co.companyId, a.id, -8_000, '2026-12-06');
    const m = await match([made.line], [await entry(a.ledger, -8_000, '2026-12-06')]);
    expect(await reads(made.import)).toEqual(['matched', false]);
    expect((await withdraw(made.import)).body.error.code).toBe('IN_USE');
    await end(m.done.body.matchId);
    expect((await withdraw(made.import)).status).toBe(200);
  });

  it('waits for an undo, and is the owner’s once a payment of it was in the books', async () => {
    const a = await account();
    const s = await lineOn(kit, co.companyId, a.id, 32_000, '2026-12-05');
    await lookOver(kit.deps, co.companyId, a.id);
    const id = (await waits(s.line))!;
    const inv = await invoice(co, 100_000);
    expect((await confirm(confirmer.c, co.base, id, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    expect(await reads(s.import)).toEqual(['decided', false]);
    expect((await withdraw(s.import, co.c)).body.error.code).toBe('IN_USE');
    const plan = await co.c.post(`${co.base}/arrivals/${id}/undo/plan`);
    expect((await co.c.post(`${co.base}/arrivals/${id}/undo`, { reason: 'It was something else', stamp: plan.body.stamp })).status).toBeLessThan(300);
    expect(await arrival(id)).toEqual({ state: 'to_confirm', set_aside_reason: null });
    expect(await reads(s.import)).toEqual(['owner', false]);
    expect((await withdraw(s.import)).body.error.code).toBe('OWNER_DECIDES');
    expect((await match([s.line], [await entry(a.ledger, 32_000, '2026-12-05')], { c: acc.c })).plan.body.error.code).toBe('OWNER_DECIDES');
    expect(await reads(s.import, co.c)).toEqual([null, true]);
    expect((await withdraw(s.import, co.c)).status).toBe(200);
    expect((await arrival(id)).set_aside_reason).toBe('statement_withdrawn');
  });
});
