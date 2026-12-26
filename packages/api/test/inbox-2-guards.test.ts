import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asApp, makeKit, refusal, type Kit, type member } from './gate2-kit.js';
import { company, confirm, customRole, held, invoice, openMoney, team, type Co } from './inbox-kit.js';

// Undo, parking, other money and approval against plain SQL (migration 0060): run as the app's own
// database role, inside one company, as one person. Each refusal is a forgery somebody with a sign-in
// could try if the API were not in the way. M, S: the musts and shoulds of the plan's review.

type Mem = Awaited<ReturnType<typeof member>>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
let kit: Kit;
let co: Co;
let other: Co;
let acc: Mem;
let viewer: Mem;
let editor: Mem;
let approver: Mem;
let mpesa: string;
let bank: string;
const D = '2026-12-08';
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const as = (who: string | null, fn: (q: Q) => Promise<unknown>, companyId = co.companyId) => refusal(() => asApp(kit, companyId, who, fn as never));
const sql = (who: string | null, text: string, params: unknown[] = []) => as(who, (q) => q(text, params));
const row = async (q: Q, text: string, params: unknown[]) => (await q(text, params)).rows[0] as Record<string, never>;
const WAIT = `update arrivals set state = 'to_confirm' where id = $1`;

async function mirror(q: Q, by: string, orig: string, sourceId: string, o: { date?: string; doc?: string | null } = {}) {
  const id = randomUUID();
  await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, reversal_of)
           select $1, company_id, (select max(seq) + 1 from journal_entries), coalesce($2::date, entry_date), 'by hand', 'reversal', $3, coalesce($4, document_id), $5, id from journal_entries where id = $6`, [id, o.date ?? null, sourceId, o.doc ?? null, by, orig]);
  await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, division, client, project, service, person, cost_centre)
           select company_id, $1, line_no, account_code, credit_minor, debit_minor, division, client, project, service, person, cost_centre from journal_lines where entry_id = $2 order by line_no`, [id, orig]);
  return id;
}
const say = (q: Q, by: string, arrival: string, kind: string, words: string | null = 'Put it back please') =>
  q(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) select $1, $2, $3, (standing_decision(a)).id, $4, $5 from arrivals a where a.id = $2`, [co.companyId, arrival, kind, words, by]);

interface How { date?: string; noRow?: boolean; noInvoice?: boolean; noReceipt?: boolean; keepCredit?: boolean; to?: string }
/** An undo by hand, whole and honest; or short of one thing. */
async function undoBySql(q: Q, by: string, arrival: string, o: How = {}) {
  if (!o.noRow) await say(q, by, arrival, 'undone');
  const parts = (await q(`select l.id, l.kind, l.journal_entry_id as e, l.receipt_id as r, l.credit_id as c, x.invoice_id as i from arrival_allocations l left join receipts x on x.id = l.receipt_id where l.arrival_id = $1 and l.reversed_at is null`, [arrival])).rows as Record<string, string>[];
  for (const p of parts) {
    if (p.c && o.keepCredit) continue;
    const e = await mirror(q, by, p.e!, p.r ?? p.c ?? p.id!, { date: o.date });
    if (p.r && !o.noReceipt) await q(`update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = 'by hand', reversal_entry_id = $3 where id = $1`, [p.r, by, e]);
    await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where id = $1`, [p.id, e]);
    if (p.i && !o.noInvoice) await q(`update invoices set status = case when invoice_settled_minor(id) > 0 then 'part_paid' else 'issued' end where id = $1`, [p.i]);
  }
  await q(`update arrivals set state = $2 where id = $1`, [arrival, o.to ?? 'to_confirm']);
}
async function decided(said = 116_000, o: Parameters<typeof held>[3] = {}) {
  const inv = await invoice(co, 100_000);
  const h = await held(kit, co, inv.id, { said, ...o });
  const r = await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] }, { checked: true });
  expect(r.done.status, JSON.stringify(r.done.body)).toBe(201);
  return { ...h, inv: inv.id };
}

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  co = await company(kit, 'ian@guards2.co.ke', 'Guards Two Ltd');
  other = await company(kit, 'boss@guards2b.co.ke', 'Else Two Ltd');
  await customRole(kit, co.companyId, 'Takes back', ['payments:edit', 'payments:view']);
  await customRole(kit, co.companyId, 'Approves only', ['payments:approve']);
  const join = team(kit, co, 'guards2.co.ke');
  acc = await join('Accountant');
  viewer = await join('Viewer');
  editor = await join('Takes back');
  approver = await join('Approves only');
  mpesa = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'mpesa'`, [co.companyId])).id;
  bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [co.companyId])).id;
}, 120_000);
afterAll(async () => { await kit?.close(); });

describe('an undo, by SQL', () => {
  it('goes through whole, by someone allowed to; and short of any one thing it does not', async () => {
    const w = await decided(120_000);
    const go = (who: string, o: How = {}) => as(who, (q) => undoBySql(q, who, w.arrival, o));
    for (const who of [acc.id, viewer.id]) expect((await go(who))?.code).toMatch(/42501/);
    expect(await go(editor.id, { noRow: true })).toMatchObject({ code: expect.stringMatching(/P0027|42501/) });
    expect((await go(editor.id, { noInvoice: true }))?.message).toMatch(/everything the decision did/);
    expect((await go(editor.id, { keepCredit: true }))?.code).toBe('P0027');
    expect((await go(editor.id, { noReceipt: true }))?.code).toMatch(/23514|P0027/);
    // M7, F2: on the entry's own day and no other, today included.
    for (const date of ['2026-12-10', '2026-12-07', '2026-12-09']) expect(await go(editor.id, { date }), date).toMatchObject({ code: 'P0027', message: expect.stringContaining('on the day it was recorded') });
    const hand = (await co.c.post(`${co.base}/invoices/${(await invoice(co, 100_000)).id}/receipts`, { date: D, channel: 'wise', amount: 100, reference: 'GHAND0001', requestKey: randomUUID() }));
    expect((await as(editor.id, (q) => undoBySql(q, editor.id, hand.body.arrivalId)))?.message).toMatch(/typed by hand is reversed/);
    // Only what was paid out is parked, and money somebody else reported is never reversed away.
    expect((await go(editor.id, { to: 'parked' }))?.code).toBe('P0046');
    expect((await as(editor.id, async (q) => { await undoBySql(q, editor.id, w.arrival, { to: 'confirmed' }); }))?.code).toMatch(/P0027|42501/);
    expect((await sql(editor.id, `update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [w.arrival, editor.id]))?.code).toBe('P0027');
    expect(await go(editor.id)).toBeNull();
    expect(await one(`select state, client_id from arrivals where id = $1`, [w.arrival])).toEqual({ state: 'to_confirm', client_id: null });
  });

  it('M1: never over a withholding certificate', async () => {
    const w = await decided(111_000);
    const r = (await one<{ id: string }>(`select id from receipts where arrival_id = $1`, [w.arrival])).id;
    expect((await co.c.post(`${co.base}/receipts/${r}/certificate`, { number: `KRA-${randomUUID().slice(0, 8)}`, date: '2026-12-09' })).status).toBe(201);
    expect(await as(co.userId, (q) => undoBySql(q, co.userId, w.arrival))).toMatchObject({ code: 'P0027', message: expect.stringContaining('certificate') });
    // Nor by reversing a typed payment.
    const inv = await invoice(co, 100_000);
    const t = (await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: D, channel: 'bank', amount: 111_000, reference: 'GCERT001', requestKey: randomUUID() })).body;
    await co.c.post(`${co.base}/receipts/${t.receiptId}/certificate`, { number: `KRA-${randomUUID().slice(0, 8)}`, date: '2026-12-09' });
    const e = (await one<{ e: string }>(`select journal_entry_id as e from receipts where id = $1`, [t.receiptId])).e;
    expect(await as(co.userId, async (q) => {
      const back = await mirror(q, co.userId, e, t.receiptId);
      await q(`update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = 'by hand', reversal_entry_id = $3 where id = $1`, [t.receiptId, co.userId, back]);
      await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where receipt_id = $1`, [t.receiptId, back]);
      await q(`update invoices set status = 'issued' where id = $1`, [inv.id]);
      await q(`update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [t.arrivalId, co.userId]);
      await q(`update arrival_refs set released_at = now(), released_by = $2 where arrival_id = $1`, [t.arrivalId, co.userId]);
    })).toMatchObject({ code: 'P0027', message: expect.stringContaining('certificate') });
  });

  it('M2: what Axyon recorded by itself is no decision to undo, for the owner too', async () => {
    const w = await decided();
    await kit.pg.query(`update arrivals set confirmed_by = null where id = $1`, [w.arrival]);
    expect(await as(co.userId, (q) => undoBySql(q, co.userId, w.arrival))).toMatchObject({ code: 'P0027', message: expect.stringContaining('Axyon itself') });
  });

  it('M8: a move without its decision, a decision without its move, and one that names another', async () => {
    const [w, x] = [await decided(), await decided()];
    expect((await sql(co.userId, WAIT, [w.arrival]))?.message).toMatch(/with the decision that sends it there/);
    const theirs = (await one<{ id: string }>(`select id from arrival_decisions where arrival_id = $1`, [x.arrival])).id;
    expect((await sql(co.userId, `insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1, $2, 'undone', $3, 'Mixed up', $4)`, [co.companyId, w.arrival, theirs, co.userId]))?.message).toMatch(/not a decision about this payment/);
    expect((await as(co.userId, (q) => say(q, co.userId, w.arrival, 'undone')))?.message).toMatch(/carried out as it is made/);
    expect((await as(co.userId, (q) => say(q, co.userId, w.arrival, 'undone', null)))?.message).toMatch(/say why/);
    expect((await as(co.userId, (q) => say(q, co.userId, w.arrival, 'reopened')))?.message).toMatch(/only the decision a payment stands on/);
    expect((await as(co.userId, async (q) => { await say(q, co.userId, w.arrival, 'undone'); await q(`update arrivals set state = 'to_confirm', reversed_by = $2 where id = $1`, [w.arrival, co.userId]); }))?.message).toMatch(/changes nothing about the money/);
    const elsewhere = (await one<{ id: string }>(`select id from arrival_decisions where arrival_id = $1`, [x.arrival])).id;
    expect((await sql(co.userId, `insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1, $2, 'undone', $3, 'Mixed up', $4)`, [co.companyId, w.arrival, elsewhere, co.userId]))?.code).toBe('P0027');
    // What Axyon writes itself nobody else does, in any name.
    for (const kind of ['confirmed', 'set_aside']) expect((await sql(co.userId, `insert into arrival_decisions (company_id, arrival_id, kind, decided_by) values ($1, $2, $3, $4)`, [co.companyId, w.arrival, kind, acc.id]))?.code, kind).toBe('42501');
    expect((await sql(viewer.id, `insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1, $2, 'undone', $3, 'Mine now', $4)`, [co.companyId, w.arrival, elsewhere, viewer.id]))?.code).toMatch(/42501|P0027/);
    expect((await sql(null, `insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1, $2, 'undone', $3, 'Nobody', $4)`, [co.companyId, x.arrival, elsewhere, co.userId]))?.code).toBe('42501');
  });

  it('M8: an old key stays spent after an undo, for the code of part 1 too', async () => {
    const w = await decided();
    const key = (await one<{ k: string }>(`select confirm_key as k from arrivals where id = $1`, [w.arrival])).k;
    expect(await as(co.userId, (q) => undoBySql(q, co.userId, w.arrival))).toBeNull();
    expect(await one(`select key from arrival_decisions where arrival_id = $1 and kind = 'confirmed'`, [w.arrival])).toEqual({ key });
    expect((await sql(co.userId, `update arrivals set state = 'confirmed', client_id = $2, confirm_key = $3, confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`, [w.arrival, co.clientId, key]))?.code).toBe('23505');
  });

  it('H1 of part 1, still: undone and given to another client in one transaction, it is refused', async () => {
    const w = await decided();
    const theirs = await invoice(co, 100_000, { clientId: co.otherClientId });
    expect((await as(co.userId, async (q) => {
      await undoBySql(q, co.userId, w.arrival);
      await q(`update arrivals set state = 'confirmed', client_id = $2, confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`, [w.arrival, theirs.id && co.otherClientId]);
    }))?.message).toMatch(/one decision about a payment at a time/);
  });
});

describe('what was set aside, by SQL', () => {
  const back = (who: string, arrival: string) => as(who, async (q) => { await say(q, who, arrival, 'reopened'); await q(WAIT, [arrival]); });

  it('opens again for someone with payments:edit; a test never does; and no chain of doubles is made', async () => {
    const inv = await invoice(co, 100_000);
    const type = async (reference: string) => (await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: D, channel: 'mpesa', amount: 23_200, reference, requestKey: randomUUID() })).body as { arrivalId: string; receiptId: string };
    const t = await type('GSAME0001');
    const s = await held(kit, co, inv.id, { reason: 'already recorded', asked: 23_200, code: 'GSAME0001' });
    expect((await confirm(acc.c, co.base, s.arrival, { outcome: 'same_payment' })).done.status).toBe(201);
    expect((await back(acc.id, s.arrival))?.code).toBe('42501');
    // M9: the one that others were set aside as is never set aside itself, nor does a double stand for another.
    expect(await as(co.userId, (q) => undoBySql(q, co.userId, t.arrivalId))).toBeNull();
    const u = await type('GSAME0002');
    const SAME = `update arrivals set state = 'set_aside', set_aside_reason = 'duplicate_of', duplicate_of = $2, confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`;
    expect((await sql(co.userId, SAME, [t.arrivalId, u.arrivalId]))?.message).toMatch(/opened again first/);
    const v = await held(kit, co, inv.id, { said: 23_200 });
    expect((await sql(co.userId, SAME, [v.arrival, s.arrival]))?.code).toBe('P0027');
    // S3: while its twin waits, it stays.
    expect((await back(editor.id, s.arrival))?.message).toMatch(/decided first/);
    expect((await confirm(acc.c, co.base, t.arrivalId, { outcome: 'client_credit' })).done.status).toBe(201);
    // Paystack paid the other one out on this one's word: the two stay one.
    await kit.pg.exec(`set session_replication_role = replica`);
    await kit.pg.query(`insert into settlement_charges (company_id, settlement_id, arrival_id, attempt_id, amount_minor, fee_minor) values ($1, gen_random_uuid(), $2, $3, 23200, 0)`, [co.companyId, t.arrivalId, s.attempt]);
    await kit.pg.exec(`set session_replication_role = origin`);
    expect((await back(editor.id, s.arrival))?.message).toMatch(/paid that payment out on this one/);
    await kit.pg.query(`delete from settlement_charges where arrival_id = $1`, [t.arrivalId]).catch(async () => { await kit.pg.exec(`set session_replication_role = replica`); await kit.pg.query(`delete from settlement_charges where arrival_id = $1`, [t.arrivalId]); await kit.pg.exec(`set session_replication_role = origin`); });
    expect(await back(editor.id, s.arrival)).toBeNull();
    const test = await held(kit, co, inv.id, { provider: 'paystack', asked: 1_160, detail: { paystack: { currency: 'KES', amount: 1_160, domain: 'test', expectedDomain: 'live' } } });
    await co.c.post(`${co.base}/payments/review/${test.attempt}/dismiss`, { reason: 'test_payment' });
    expect((await back(co.userId, test.arrival))?.message).toMatch(/test payment stays/);
  });

  it('S2: once in the books, only the owner says it never came', async () => {
    const w = await decided(116_000, { reason: 'paid but not confirmed in time' });
    expect(await as(co.userId, (q) => undoBySql(q, co.userId, w.arrival))).toBeNull();
    const ASIDE = `update arrivals set state = 'set_aside', set_aside_reason = 'provider_says_not_paid', confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`;
    expect((await sql(acc.id, ASIDE, [w.arrival]))?.code).toBe('42501');
    expect(await sql(co.userId, ASIDE, [w.arrival])).toBeNull();
  });
});

describe('the record of decisions', () => {
  it('is never changed, removed or emptied, and nobody else’s company reads or writes it', async () => {
    const w = await decided();
    const id = (await one<{ id: string }>(`select id from arrival_decisions where arrival_id = $1`, [w.arrival])).id;
    for (const text of [`update arrival_decisions set decided_by = decided_by where id = $1`, `delete from arrival_decisions where id = $1`]) expect((await sql(co.userId, text, [id]))?.code).toBe('42501');
    expect((await sql(co.userId, `truncate arrival_decisions`))?.code).toBe('42501');
    expect(await refusal(() => kit.pg.query(`truncate arrival_decisions cascade`))).not.toBeNull();
    expect((await sql(co.userId, `insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1, $2, 'undone', $3, 'Again', $4) on conflict (company_id, about) where about is not null do update set words = 'x'`, [co.companyId, w.arrival, id, co.userId]))?.code).toBe('42501');
    const count = async (who: string, companyId: string) => { let n = -1; await as(who, async (q) => { n = Number((await row(q, `select count(*)::int as n from arrival_decisions where arrival_id = $1`, [w.arrival])).n); }, companyId); return n; };
    expect(await count(co.userId, co.companyId)).toBe(1);
    expect(await count(other.userId, other.companyId)).toBe(0);
    const hr = await team(kit, co, 'guards2.co.ke')('HR');
    expect(await count(hr.id, co.companyId)).toBe(0);
    expect((await as(other.userId, (q) => q(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1, $2, 'undone', $3, 'Not mine', $4)`, [other.companyId, w.arrival, id, other.userId]), other.companyId))?.code).toBe('42501');
  });
});

interface Ask { outcome?: string; reason?: string | null; account?: string | null; from?: string | null; words?: string | null; amount?: number; plan?: unknown }
const WORDS = 'What the note on it says';
/** An ask by hand: other income, unless told otherwise. */
const ask = (q: Q, by: string, arrival: string, amount: number, o: Ask = {}) => {
  const outcome = o.outcome ?? 'other';
  const account = o.account === undefined ? '4590' : o.account;
  return q(`insert into arrival_decisions (company_id, arrival_id, kind, outcome, reason_code, account_code, other_account_id, words, plan, stamp, decided_by) values ($1, $2, 'asked', $3, $4, $5, $6, $7, $8, repeat('ab', 32), $9) returning id`,
    [co.companyId, arrival, outcome, o.reason === undefined ? 'other_income' : o.reason, account, o.from ?? null, o.words === undefined ? WORDS : o.words, JSON.stringify(o.plan ?? [{ kind: outcome, account, amount }]), by]);
};
const into = (q: Q, arrival: string, state = 'confirmed') => q(`update arrivals set state = $2, confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`, [arrival, state]);
/** One share and its entry, by hand. */
async function post(q: Q, arrival: string, kind: string, account: string, amount: number, by: string, o: { approved?: string; date?: string; money?: string } = {}) {
  const [share, entry] = [randomUUID(), randomUUID()];
  await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by, approved_by) select $1, company_id, (select max(seq) + 1 from journal_entries), coalesce($2::date, arrived_on), 'by hand', 'other_receipt', $3, $4, $5 from arrivals where id = $6`,
    [entry, o.date ?? null, share, by, o.approved ?? null, arrival]);
  const [d, c] = amount > 0 ? [o.money ?? '1010', account] : [account, o.money ?? '1010'];
  await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, $3, $5, 0), ($1, $2, 2, $4, 0, $5)`, [co.companyId, entry, d, c, Math.abs(amount)]);
  await q(`insert into arrival_allocations (id, company_id, arrival_id, kind, amount_minor, account_code, journal_entry_id) values ($1, $2, $3, $4, $5, $6, $7)`, [share, co.companyId, arrival, kind, amount, account, entry]);
}
const approveRow = (q: Q, arrival: string) => into(q, arrival);

describe('other money in, by SQL', () => {
  it('goes through whole and small, by whoever records payments; and nothing short or different does', async () => {
    const id = await openMoney(kit, co, 5_000);
    const go = (who: string, a: Ask = {}, p: { account?: string; amount?: number; by?: string; approved?: string; date?: string; money?: string; twice?: boolean } = {}) => as(who, async (q) => {
      await ask(q, who, id, 5_000, a);
      await into(q, id);
      await post(q, id, a.outcome ?? 'other', p.account ?? a.account ?? '4590', p.amount ?? 5_000, p.by ?? who, p);
      if (p.twice) await post(q, id, 'other', '4590', 5_000, who);
    });
    for (const who of [viewer, editor, approver]) expect((await go(who.id))?.code).toBe('42501');
    // A reason with another's account; a client's account, a bank's, or one nobody lists; no words.
    for (const a of [{ reason: 'interest' }, { reason: 'interest', account: '4590' }, { account: '4010' }, { account: '1100' }, { reason: 'gift' }, { reason: null }, { words: 'Short' }, { reason: 'supplier_refund', account: '2150' }, { reason: 'supplier_refund', account: '1010' }, { from: mpesa }] as Ask[]) {
      expect(await go(acc.id, a), JSON.stringify(a)).toMatchObject({ code: expect.stringMatching(/P0027|23514/) });
    }
    // Asked one thing, posted another: account, amount, name, day, side.
    for (const p of [{ account: '4500' }, { amount: 4_999 }, { by: co.userId }, { approved: approver.id }, { date: '2026-12-09' }, { date: '2026-12-07' }, { money: '1020' }, { twice: true }]) {
      expect(await go(acc.id, {}, p), JSON.stringify(p)).toMatchObject({ code: expect.stringMatching(/P0027|23514|42501|23503/) });
    }
    // Always for two: a director's money, alone, whatever the amount; and a transfer.
    expect(await go(acc.id, { reason: 'director', account: '2400' })).toMatchObject({ code: '42501', message: expect.stringContaining('second person') });
    expect(await go(acc.id, { outcome: 'transfer', reason: null, account: '1020', from: mpesa })).toMatchObject({ code: '42501', message: expect.stringContaining('second person') });
    expect((await go(co.userId, { outcome: 'transfer', reason: null, account: '1010', from: bank }))?.code).toBe('P0027');
    const paystack = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'paystack'`, [co.companyId])).id;
    expect((await go(co.userId, { outcome: 'transfer', reason: null, account: '1025', from: paystack }))?.code).toBe('P0027');
    // Decided with no ask at all, or an ask left behind that posted.
    expect((await as(acc.id, async (q) => { await into(q, id); await post(q, id, 'other', '4590', 5_000, acc.id); }))?.code).toBe('23514');
    expect((await as(acc.id, async (q) => { await ask(q, acc.id, id, 5_000); await into(q, id); }))?.code).toBe('P0027');
    expect((await as(acc.id, async (q) => { await ask(q, acc.id, id, 5_000); }))?.message).toMatch(/not posted/);
    expect((await as(null, async (q) => { await ask(q, acc.id, id, 5_000); }))?.code).toBe('42501');
    // What an ask must say before it waits for anybody.
    expect((await as(acc.id, (q) => q(`insert into arrival_decisions (company_id, arrival_id, kind, outcome, reason_code, account_code, words, decided_by) values ($1, $2, 'asked', 'other', 'other_income', '4590', $3, $4)`, [co.companyId, id, WORDS, acc.id])))?.message).toMatch(/says what will be posted/);
    expect((await as(acc.id, (q) => ask(q, acc.id, id, 5_000, { outcome: 'bank_charge', reason: null, account: '6310' })))?.message).toMatch(/goes to bank charges/);
    // Two amounts taken as one payment: the owner's word alone, with a reason, and nothing to post.
    const same = (who: string, words: string, plan: string | null = null) => as(who, (q) => q(`insert into arrival_decisions (company_id, arrival_id, kind, outcome, words, plan, decided_by) values ($1, $2, 'asked', 'same_payment_other', $3, $4, $5)`, [co.companyId, id, words, plan, who]));
    expect((await same(acc.id, WORDS))?.message).toMatch(/Only the company owner/);
    expect((await same(co.userId, 'Short'))?.message).toMatch(/Only the company owner/);
    expect((await same(co.userId, WORDS, '[]'))?.message).toMatch(/nothing is posted for the same payment/);
    expect((await sql(acc.id, `update arrivals set state = 'awaiting_approval' where id = $1`, [id]))?.message).toMatch(/with the ask that says what for/);
    expect((await sql(co.userId, `update arrivals set state = 'set_aside', set_aside_reason = 'before_opening_date', confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`, [id]))?.message).toMatch(/before the opening balances/);
    // Two reports with no reference in common are never one payment, the owner's word or not.
    const next = await openMoney(kit, co, 6_000);
    await confirm(co.c, co.base, next, { outcome: 'other', reason: 'interest', words: WORDS }, { words: WORDS });
    expect((await as(co.userId, async (q) => {
      await q(`insert into arrival_decisions (company_id, arrival_id, kind, outcome, words, decided_by) values ($1, $2, 'asked', 'same_payment_other', $3, $4)`, [co.companyId, id, WORDS, co.userId]);
      await q(`update arrivals set state = 'set_aside', set_aside_reason = 'duplicate_of', duplicate_of = $2, confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`, [id, next]);
    }))?.message).toMatch(/two reports of one reference/);
    expect(await go(acc.id)).toBeNull();
    expect(await one(`select state, confirmed_by, approved_by from arrivals where id = $1`, [id])).toEqual({ state: 'confirmed', confirmed_by: acc.id, approved_by: null });
  });

  it('is not put in the books while they hold the amount unmatched: an entry, a typed payment, or a payout on its way (0068)', async () => {
    const go = (id: string, n: number) => as(co.userId, async (q) => { await ask(q, co.userId, id, n); await into(q, id); await post(q, id, 'other', '4590', n, co.userId); });
    const twin = { code: 'P0027', message: expect.stringContaining('the same amount is in the books') };
    const by = { entry: await openMoney(kit, co, 710_001), typed: await openMoney(kit, co, 710_002), payout: await openMoney(kit, co, 710_003), far: await openMoney(kit, co, 710_004) };
    const entry = async (n: number, on: string) => {
      const e = randomUUID();
      await kit.pg.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select $1::uuid, $2, max(seq) + 1, $3, 'By hand', 'journal', $1::uuid::text, $4 from journal_entries where company_id = $2`, [e, co.companyId, on, co.userId]);
      await kit.pg.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '1010', $3, 0), ($1, $2, 2, '3000', 0, $3)`, [co.companyId, e, n]);
    };
    await entry(710_001, '2026-12-15');
    await entry(710_004, '2026-12-16');
    const inv = await invoice(co, 1_000_000);
    expect((await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: '2026-12-02', channel: 'bank', amount: 710_002, reference: 'GTWIN0002', anotherPayment: true, requestKey: randomUUID() })).status).toBe(201);
    await kit.pg.exec(`set session_replication_role = replica`);
    await kit.pg.query(`insert into provider_settlements (company_id, origin, provider_id, state, settled_on, net_minor, payout_account_id) values ($1, 'provider', 'GTWINPAYOUT', 'pending', '2026-12-08', $3, $2)`, [co.companyId, bank, 710_003]);
    await kit.pg.exec(`set session_replication_role = origin`);
    expect(await go(by.entry, 710_001)).toMatchObject(twin);
    expect(await go(by.typed, 710_002)).toMatchObject(twin);
    expect(await go(by.payout, 710_003)).toMatchObject(twin);
    // More than a week away is other money; and so is what somebody who sees the statement has said is other.
    expect(await go(by.far, 710_004)).toBeNull();
    await kit.deps.db.run('axyon_app', { companyId: co.companyId, userId: co.userId }, (q) => q.query(`update statement_matches set cleared_by = $2, cleared_at = now() where id in (select match_id from statement_match_moves where arrival_id = $1)`, [by.entry, co.userId]));
    expect(await go(by.entry, 710_001)).toBeNull();
  });

  it('that only one’s own import shows is for two, by SQL too, and the owner’s alone only while nobody else could approve (0068)', async () => {
    const go = (who: string, id: string, n: number) => as(who, async (q) => { await ask(q, who, id, n); await into(q, id); await post(q, id, 'other', '4590', n, who); });
    const two = { code: '42501', message: expect.stringContaining('second person') };
    expect(await go(acc.id, await openMoney(kit, co, 720_001), 720_001)).toBeNull();
    expect(await go(acc.id, await openMoney(kit, co, 720_002, { importedBy: acc.id }), 720_002)).toMatchObject(two);
    const mine = await openMoney(kit, co, 720_003, { importedBy: co.userId });
    expect(await go(co.userId, mine, 720_003)).toMatchObject(two);
    const others = `update memberships set status = $2 where company_id = $1 and user_id <> $3 and role_id in (select role_id from role_permissions where company_id = $1 and module = 'payments' and action in ('approve', 'admin'))`;
    await kit.pg.query(others, [co.companyId, 'removed', co.userId]);
    const alone = await go(co.userId, mine, 720_003);
    await kit.pg.query(others, [co.companyId, 'active', co.userId]);
    expect(alone).toBeNull();
    // Somebody whose membership has ended could not approve either (0065).
    const count = () => asApp(kit, co.companyId, co.userId, async (q) => (await q(`select app_other_money_in_approvers() as n`)).rows[0]!.n);
    const [all, ends] = [await count(), `update memberships set expires_at = $2 where company_id = $1 and user_id = $3`];
    await kit.pg.query(ends, [co.companyId, '2026-01-01T00:00:00Z', approver.id]);
    const without = await count();
    await kit.pg.query(ends, [co.companyId, null, approver.id]);
    expect([Number(all) - Number(without), await count()]).toEqual([1, all]);
  });

  it('at the journal limit it is for two, by SQL too; and an agent decides nothing', async () => {
    const id = await openMoney(kit, co, 25_000_000);
    const go = (who: string) => as(who, async (q) => { await ask(q, who, id, 25_000_000); await into(q, id); await post(q, id, 'other', '4590', 25_000_000, who); });
    expect(await go(acc.id)).toMatchObject({ code: '42501', message: expect.stringContaining('second person') });
    await kit.pg.query(`update users set is_agent = true where id = $1`, [acc.id]);
    expect((await as(acc.id, (q) => ask(q, acc.id, id, 25_000_000)))?.code).toBe('42501');
    await kit.pg.query(`update users set is_agent = false where id = $1`, [acc.id]);
    expect(await go(co.userId)).toBeNull();
  });

  it('is never a client’s money, a test, a typed payment or one whose reference is taken', async () => {
    const inv = await invoice(co, 100_000);
    const theirs = (await held(kit, co, inv.id, { said: 5_000 })).arrival;
    const typed = (await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: D, channel: 'bank', amount: 5_000, reference: 'GTYPED001', anotherPayment: true, requestKey: randomUUID() })).body.arrivalId as string;
    expect((await as(co.userId, (q) => ask(q, co.userId, theirs, 5_000)))?.message).toMatch(/came from a client/);
    for (const id of [theirs, typed]) expect((await as(co.userId, async (q) => { await ask(q, co.userId, id, 5_000); await into(q, id); await post(q, id, 'other', '4590', 5_000, co.userId); }))?.code).toBe('P0027');
    // Not by calling it a statement line either: that has its line behind it (0068).
    expect((await sql(co.userId, `insert into arrivals (company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, 5000, '2026-12-08', 'to_confirm', 'statement')`, [co.companyId, bank]))?.code).toBe('P0036');
  });
});

describe('parked money, by SQL', () => {
  const parkIt = (who: string, id: string, amount: number, o: { account?: string; amount?: number; by?: string; date?: string } = {}) => as(who, async (q) => {
    await into(q, id, 'parked');
    await post(q, id, 'unidentified', o.account ?? '2030', o.amount ?? amount, o.by ?? who, o);
  });

  it('goes to 2030, whole, in one’s own name; and leaves it only as somebody says what it is', async () => {
    const id = await openMoney(kit, co, 6_000);
    expect((await parkIt(viewer.id, id, 6_000))?.code).toBe('42501');
    expect((await parkIt(approver.id, id, 6_000))?.code).toBe('42501');
    for (const o of [{ account: '4590' }, { amount: 5_999 }, { by: co.userId }, { date: '2026-12-09' }]) expect((await parkIt(acc.id, id, 6_000, o))?.code, JSON.stringify(o)).toMatch(/P0027|23514/);
    expect((await as(acc.id, (q) => into(q, id, 'parked')))?.code).toBe('P0027');
    expect(await parkIt(acc.id, id, 6_000)).toBeNull();
    const share = await one<{ id: string; e: string }>(`select id, journal_entry_id as e from arrival_allocations where arrival_id = $1`, [id]);
    const leave = async (q: Q, who: string, date?: string) => {
      const back = await mirror(q, who, share.e, share.id, { date });
      await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where id = $1`, [share.id, back]);
    };
    const identify = (o: { stay?: boolean; date?: string; only?: boolean } = {}) => as(acc.id, async (q) => {
      await ask(q, acc.id, id, 6_000);
      if (!o.only) await into(q, id);
      if (!o.stay) await leave(q, acc.id, o.date);
      if (!o.only) await post(q, id, 'other', '4590', 6_000, acc.id, { date: o.date });
    });
    expect((await identify({ stay: true }))?.code, 'in the books twice').toMatch(/P0027|23514/);
    expect((await identify({ only: true }))?.code, 'out of 2030 and nowhere').toMatch(/P0027|42501/);
    expect((await identify({ date: '2026-12-09' }))?.code, 'on another day').toBe('P0027');
    // An ask on it waits alone: no second one, and nobody takes it back meanwhile.
    expect((await as(acc.id, async (q) => { await ask(q, acc.id, id, 6_000, { reason: 'director', account: '2400' }); }))).toBeNull();
    expect((await as(co.userId, (q) => ask(q, co.userId, id, 6_000)))?.message).toMatch(/waiting for a second person already/);
    expect((await as(co.userId, (q) => say(q, co.userId, id, 'undone')))?.message).toMatch(/waiting for a second person/);
    const waits = (await one<{ id: string }>(`select id from arrival_decisions where arrival_id = $1 and kind = 'asked'`, [id])).id;
    expect(await as(acc.id, (q) => q(`insert into arrival_decisions (company_id, arrival_id, kind, about, decided_by) values ($1, $2, 'withdrawn', $3, $4)`, [co.companyId, id, waits, acc.id]))).toBeNull();
    // Out of 2030 on its day and into its account on another: the bank would seem to move twice.
    expect((await as(acc.id, async (q) => { await ask(q, acc.id, id, 6_000); await into(q, id); await leave(q, acc.id); await post(q, id, 'other', '4590', 6_000, acc.id, { date: '2026-12-09' }); }))?.message).toMatch(/moves on one day/);
    expect(await identify()).toBeNull();
    expect((await as(acc.id, (q) => ask(q, acc.id, id, 6_000)))?.message).toMatch(/decided already/);
  });

  it('is never a test, or beside a payment that holds its reference', async () => {
    const inv = await invoice(co, 100_000);
    const test = (await held(kit, co, inv.id, { provider: 'paystack', asked: 1_160, detail: { paystack: { currency: 'KES', amount: 1_160, domain: 'test', expectedDomain: 'live' } } })).arrival;
    expect((await as(co.userId, async (q) => { await into(q, test, 'parked'); await post(q, test, 'unidentified', '2030', 1_160, co.userId, { money: '1025' }); }))?.code).toBe('P0027');
    await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: D, channel: 'mpesa', amount: 9_000, reference: 'GCLASH001', requestKey: randomUUID() });
    const clash = (await held(kit, co, inv.id, { reason: 'already recorded', asked: 9_000, code: 'GCLASH001' })).arrival;
    expect((await as(co.userId, async (q) => { await into(q, clash, 'parked'); await post(q, clash, 'unidentified', '2030', 9_000, co.userId, { money: '1020' }); }))?.code).toBe('P0027');
  });
});

describe('a second person, by SQL', () => {
  const D2 = { reason: 'director', account: '2400' };
  const waiting = async (amount = 7_000, a: Ask = D2) => {
    const id = await openMoney(kit, co, amount);
    expect(await as(acc.id, async (q) => { await ask(q, acc.id, id, amount, a); await q(`update arrivals set state = 'awaiting_approval' where id = $1`, [id]); })).toBeNull();
    return id;
  };
  const approve = (who: string, id: string, o: { account?: string; amount?: number; by?: string; approved?: string | null; kind?: string; date?: string } = {}) => as(who, async (q) => {
    await approveRow(q, id);
    await post(q, id, o.kind ?? 'other', o.account ?? '2400', o.amount ?? 7_000, o.by ?? acc.id, { approved: o.approved === null ? undefined : o.approved ?? who, date: o.date });
  });

  it('approves what was asked, exactly, and never their own', async () => {
    const id = await waiting();
    for (const who of [acc.id, viewer.id, editor.id]) expect((await approve(who, id))?.code).toBe('42501');
    for (const o of [{ account: '4590' }, { amount: 6_999 }, { by: approver.id }, { approved: null }, { approved: co.userId }, { kind: 'transfer', account: '1020' }, { date: '2026-12-09' }]) {
      expect(await approve(approver.id, id, o), JSON.stringify(o)).toMatchObject({ code: expect.stringMatching(/P0027|23514|42501/) });
    }
    // Signed off with nothing posted; the same person's name on both; somebody posting for them.
    expect((await as(approver.id, (q) => approveRow(q, id)))?.code).toBe('P0027');
    expect((await sql(approver.id, `update arrivals set state = 'confirmed', confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex'), approved_by = $2 where id = $1`, [id, acc.id]))?.code).toBe('P0027');
    // Nobody else moves it meanwhile, not even whoever may record payments.
    for (const who of [acc.id, approver.id]) expect((await as(who, (q) => q(WAIT, [id])))?.code).toMatch(/P0027|42501/);
    // An asker who may no longer record payments.
    await kit.pg.query(`update memberships set role_id = (select id from roles where company_id = $1 and name = 'Viewer') where user_id = $2 and company_id = $1`, [co.companyId, acc.id]);
    expect((await approve(approver.id, id))?.message).toMatch(/may not record payments any more/);
    await kit.pg.query(`update memberships set role_id = (select id from roles where company_id = $1 and name = 'Accountant') where user_id = $2 and company_id = $1`, [co.companyId, acc.id]);
    expect(await approve(approver.id, id)).toBeNull();
    // M10: whoever asked may undo payments, but not what somebody else approved for them.
    await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) select company_id, id, 'payments', 'edit' from roles where company_id = $1 and name = 'Accountant'`, [co.companyId]);
    expect((await as(acc.id, (q) => undoBySql(q, acc.id, id)))?.message).toMatch(/can.t take it back alone/);
    await kit.pg.query(`delete from role_permissions where company_id = $1 and module = 'payments' and action = 'edit' and role_id = (select id from roles where company_id = $1 and name = 'Accountant')`, [co.companyId]);
    expect(await one(`select state, confirmed_by, approved_by from arrivals where id = $1`, [id])).toEqual({ state: 'confirmed', confirmed_by: acc.id, approved_by: approver.id });
  });

  it('an approver records nothing else: no payment, no parking, no other share in the same breath', async () => {
    const [id, free] = [await waiting(), await openMoney(kit, co, 7_000)];
    expect((await as(approver.id, async (q) => { await approveRow(q, id); await post(q, id, 'other', '2400', 7_000, acc.id, { approved: approver.id }); await post(q, free, 'other', '2400', 7_000, acc.id, { approved: approver.id }); }))?.code).toBe('42501');
    expect((await as(approver.id, async (q) => { await into(q, free, 'parked'); await post(q, free, 'unidentified', '2030', 7_000, approver.id); }))?.code).toBe('42501');
    const inv = await invoice(co, 100_000);
    expect((await as(approver.id, (q) => q(`insert into activity_events (company_id, type, subject_type, subject_id, payload) values ($1, 'invoice.sent', 'invoice', $2, '{}')`, [co.companyId, inv.id])))?.code).toBe('42501');
    const typed = (await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: D, channel: 'bank', amount: 5_000, reference: 'GNEWS0001', requestKey: randomUUID() })).body.receiptId as string;
    expect((await as(approver.id, (q) => q(`insert into activity_events (company_id, type, subject_type, subject_id, payload) values ($1, 'payment.received', 'receipt', $2, '{}')`, [co.companyId, typed])))?.code).toBe('42501');
  });

  it('declines or withdraws by the right person, once, and posts nothing with it', async () => {
    const id = await waiting();
    const a = (await one<{ id: string }>(`select id from arrival_decisions where arrival_id = $1`, [id])).id;
    const end = (who: string, kind: string, post2 = false) => as(who, async (q) => {
      await q(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1, $2, $3, $4, 'Not that one', $5)`, [co.companyId, id, kind, a, who]);
      await q(WAIT, [id]);
      if (post2) await post(q, id, 'other', '2400', 7_000, who);
    });
    expect((await end(acc.id, 'declined'))?.code).toBe('42501');
    expect((await end(viewer.id, 'declined'))?.code).toBe('42501');
    expect((await end(approver.id, 'withdrawn'))?.code).toBe('42501');
    expect((await end(co.userId, 'declined', true))?.code).toMatch(/P0027|23514/);
    expect(await end(approver.id, 'declined')).toBeNull();
    expect((await end(acc.id, 'withdrawn'))?.message).toMatch(/nothing is waiting for an answer/);
  });

  it('a charge above its limit is for two, and is exactly what the one invoice was short of', async () => {
    const inv = await invoice(co, 1_000_000);
    const id = await openMoney(kit, co, 1_100_000);
    const plan = [{ kind: 'invoice', account: '1100', amount: 1_160_000, invoice: inv.id }, { kind: 'charge', account: '6310', amount: -60_000 }];
    const charge = (who: string, o: { charge?: number; plan?: unknown } = {}, inv_ = inv, id_ = id, came = 1_100_000) => as(who, async (q) => {
      const cut = o.charge ?? 60_000;
      await ask(q, who, id_, 0, { outcome: 'bank_charge', reason: null, account: null, plan: o.plan ?? plan });
      await q(`update arrivals set state = 'confirmed', client_id = $2, confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`, [id_, co.clientId]);
      const [r, e] = [randomUUID(), randomUUID()];
      await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by) select $1, $2, max(seq) + 1, $3, 'by hand', 'receipt', $4, $5, $6 from journal_entries`, [e, co.companyId, D, r, inv_.id, who]);
      await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '1010', $3, 0), ($1, $2, 2, '1100', 0, $3)`, [co.companyId, e, came + cut]);
      await q(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, number, arrival_id) values ($1, $2, $3, $4, 'bank', $5, 0, 0, 'full', $6, $7, $8, $9)`,
        [r, co.companyId, inv_.id, D, came + cut, e, who, `RCT-2026-${9000 + Math.floor(Math.random() * 900)}`, id_]);
      await q(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, receipt_id, account_code, journal_entry_id) values ($1, $2, 'invoice', $3, $4, '1100', $5)`, [co.companyId, id_, came + cut, r, e]);
      await q(`update invoices set status = $2 where id = $1`, [inv_.id, came + cut === 1_160_000 ? 'paid' : 'part_paid']);
      await post(q, id_, 'charge', '6310', -cut, who);
    });
    expect(await charge(acc.id)).toMatchObject({ code: '42501', message: expect.stringContaining('second person') });
    // A plan that owns up to less than is posted.
    expect((await charge(acc.id, { plan: [plan[0], { ...plan[1], amount: -100 }] }))?.code).toMatch(/P0027|23514/);
    expect((await charge(co.userId, { charge: 50_000 }))?.code).toMatch(/P0027|23514/);
    expect(await charge(co.userId)).toBeNull();
    // Under the limit, and still for two: more than one part in a hundred of what came.
    const small = await invoice(co, 1_000_000);
    const part = (cut: number) => [{ ...plan[0], invoice: small.id }, { ...plan[1], amount: -cut }];
    const came = await openMoney(kit, co, 1_148_000);
    expect((await charge(acc.id, { charge: 12_000, plan: part(12_000) }, small, came, 1_148_000))?.message).toMatch(/second person/);
    const fine = await openMoney(kit, co, 1_149_000);
    expect(await charge(acc.id, { charge: 11_000, plan: part(11_000) }, small, fine, 1_149_000)).toBeNull();
    // More than a tenth of what was owed is no bank's charge, whoever says so and however honest the plan.
    const big = await invoice(co, 1_000_000);
    const over = await openMoney(kit, co, 1_000_000);
    expect((await charge(co.userId, { charge: 160_000, plan: [{ ...plan[0], invoice: big.id }, { ...plan[1], amount: -160_000 }] }, big, over, 1_000_000))?.message).toMatch(/at most a tenth/);
    expect((await co.c.get(`${co.base}/invoices/${inv.id}`)).body.status).toBe('paid');
  });
});

/**
 * From the review of pull request 84. Each forgery is tried by its own rule's words, so that a rule lost when
 * a later part copies these functions whole fails here. The first five are the only thing that stops theirs.
 */
describe('a rule for each forgery, by SQL', () => {
  type Lines = [account: string, debit: number, credit: number][];
  async function entry(q: Q, by: string, type: string, sourceId: string, lines: Lines, doc: string | null = null, approved: string | null = null) {
    const id = randomUUID();
    await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by) values ($1, $2, (select max(seq) + 1 from journal_entries), $3, 'by hand', $4, $5, $6, $7, $8)`, [id, co.companyId, D, type, sourceId, doc, by, approved]);
    for (const [i, [a, d, c]] of lines.entries()) await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, $3, $4, $5, $6)`, [co.companyId, id, i + 1, a, d, c]);
    return id;
  }
  const share = (q: Q, arrival: string, kind: string, account: string, amount: number, e: string) =>
    q(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, account_code, journal_entry_id) values ($1, $2, $3, $4, $5, $6)`, [co.companyId, arrival, kind, amount, account, e]);
  /** An invoice of KES 11,600 paid in full by KES 11,000 and a charge of KES 600. */
  const paidShort = async (q: Q, arrival: string, inv: string, o: { asker: string; receiptBy?: string; approved?: string }) => {
    await q(`update arrivals set state = 'confirmed', client_id = $2, confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`, [arrival, co.clientId]);
    const r = randomUUID();
    const e = await entry(q, o.asker, 'receipt', r, [['1010', 1_160_000, 0], ['1100', 0, 1_160_000]], inv, o.approved ?? null);
    await q(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, arrival_id) values ($1, $2, $3, $4, 'bank', 'X', 1160000, 0, 0, 'full', $5, $6, $7)`, [r, co.companyId, inv, D, e, o.receiptBy ?? o.asker, arrival]);
    await q(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, receipt_id, account_code, journal_entry_id) values ($1, $2, 'invoice', 1160000, $3, '1100', $4)`, [co.companyId, arrival, r, e]);
    await q(`update invoices set status = 'paid' where id = $1`, [inv]);
    await post(q, arrival, 'charge', '6310', -60_000, o.asker, { approved: o.approved });
  };
  const chargePlan = (inv: string) => [{ kind: 'invoice', invoice: inv, account: '1100', amount: 1_160_000 }, { kind: 'charge', account: '6310', amount: -60_000 }];
  const waitingFor = async (id: string, amount: number, a: Ask) => expect(await as(acc.id, async (q) => { await ask(q, acc.id, id, amount, a); await q(`update arrivals set state = 'awaiting_approval' where id = $1`, [id]); })).toBeNull();

  it('asked as other income, planned and posted as share capital', async () => {
    const id = await openMoney(kit, co, 5_000, { cleared: co.userId });
    expect(await as(acc.id, async (q) => { await ask(q, acc.id, id, 5_000, { plan: [{ kind: 'other', account: '3000', amount: 5_000 }] }); await into(q, id); await post(q, id, 'other', '3000', 5_000, acc.id); }))
      .toMatchObject({ code: '23514', message: expect.stringContaining('goes to its reason') });
  });

  it('a transfer asked from M-Pesa, planned and posted out of the directors’ account', async () => {
    const id = await openMoney(kit, co, 5_000, { cleared: co.userId });
    expect(await as(co.userId, async (q) => { await ask(q, co.userId, id, 5_000, { outcome: 'transfer', reason: null, account: '1020', from: mpesa, plan: [{ kind: 'transfer', account: '2400', amount: 5_000 }] }); await into(q, id); await post(q, id, 'transfer', '2400', 5_000, co.userId); }))
      .toMatchObject({ code: '23514', message: expect.stringContaining('a transfer comes from another') });
  });

  it('asked as other income, planned and posted as an invoice with a charge that needs two people', async () => {
    const inv = await invoice(co, 1_000_000);
    const id = await openMoney(kit, co, 1_100_000, { cleared: co.userId });
    expect(await as(acc.id, async (q) => { await ask(q, acc.id, id, 0, { plan: chargePlan(inv.id) }); await paidShort(q, id, inv.id, { asker: acc.id }); })).toMatchObject({ code: '23514', message: expect.stringContaining('somebody said is this') });
  });

  it('a share that names a journal which never touches the bank', async () => {
    const id = await openMoney(kit, co, 5_000, { cleared: co.userId });
    expect(await as(acc.id, async (q) => { await ask(q, acc.id, id, 5_000); await into(q, id); await share(q, id, 'other', '4590', 5_000, await entry(q, acc.id, 'journal', randomUUID(), [['6310', 5_000, 0], ['4590', 0, 5_000]])); }))
      .toMatchObject({ code: 'P0027', message: expect.stringContaining('a share of a payment and its entry are one amount') });
  });

  it('credit used on an invoice: taken back on its own day, with the decision that used it, and all of it', async () => {
    const inv = await invoice(co, 100_000, { issueDate: '2026-12-09' });
    const h = await held(kit, co, inv.id, { said: 116_000, paidOn: D });
    expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] }, { checked: true })).done.status).toBe(201);
    const use = await one<{ r: string; e: string }>(`select id as r, journal_entry_id as e from receipts where invoice_id = $1`, [inv.id]);
    const held_ = await one<{ id: string; e: string; c: string }>(`select id, journal_entry_id as e, credit_id as c from arrival_allocations where arrival_id = $1`, [h.arrival]);
    const go = (o: { date?: string; noRow?: boolean; keepUse?: boolean }) => as(co.userId, async (q) => {
      if (!o.noRow) await say(q, co.userId, h.arrival, 'undone');
      if (!o.keepUse) {
        const back = await mirror(q, co.userId, use.e, use.r, { date: o.date });
        await q(`update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = 'by hand', reversal_entry_id = $3 where id = $1`, [use.r, co.userId, back]);
        await q(`update invoices set status = 'issued' where id = $1`, [inv.id]);
      }
      if (o.noRow) return;
      await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where id = $1`, [held_.id, await mirror(q, co.userId, held_.e, held_.c)]);
      await q(WAIT, [h.arrival]);
    });
    expect(await go({ date: '2026-12-10' })).toMatchObject({ code: 'P0027', message: expect.stringContaining('on the day it was recorded') });
    expect((await go({ noRow: true }))?.code).toMatch(/42501|P0027/);
    expect((await go({ keepUse: true }))?.code).toBe('P0027');
    expect(await go({})).toBeNull();
  });

  it('L1: a parked payment said to be undone, and left parked', async () => {
    const id = await openMoney(kit, co, 9_000);
    expect((await confirm(acc.c, co.base, id, { outcome: 'park' })).done.status).toBe(201);
    expect(await as(editor.id, (q) => say(q, editor.id, id, 'undone'))).toMatchObject({ code: 'P0027', message: expect.stringContaining('carried out as it is made') });
    expect(await as(editor.id, (q) => undoBySql(q, editor.id, id))).toBeNull();
    expect(await one(`select state from arrivals where id = $1`, [id])).toEqual({ state: 'to_confirm' });
  });

  it('L2: one name as asker and approver, whoever writes it', async () => {
    const id = await openMoney(kit, co, 5_000, { cleared: co.userId });
    expect((await confirm(acc.c, co.base, id, { outcome: 'other', reason: 'interest', words: WORDS }, { words: WORDS })).done.status).toBe(201);
    expect(await refusal(() => kit.pg.query(`update arrivals set approved_by = confirmed_by where id = $1`, [id]))).toMatchObject({ code: '23514', message: expect.stringContaining('arrivals_asked_and_approved') });
  });

  it('L3: set aside, or confirmed, from where that isn’t open', async () => {
    const aside = (reason: string | null, id: string) => sql(co.userId, `update arrivals set state = 'set_aside', set_aside_reason = $2, confirmed_by = null, confirmed_at = null, client_id = null, confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex') where id = $1`, [id, reason]);
    const waits = await openMoney(kit, co, 7_000, { on: '2026-11-20' });
    await waitingFor(waits, 7_000, { reason: 'director', account: '2400' });
    const parked = await openMoney(kit, co, 7_000, { on: '2026-11-20' });
    expect((await confirm(acc.c, co.base, parked, { outcome: 'park' })).done.status).toBe(201);
    for (const id of [waits, parked]) expect(await aside('before_opening_date', id)).toMatchObject({ code: 'P0027', message: expect.stringContaining('that change of state is not open') });
    const free = await openMoney(kit, co, 7_000, { on: '2026-11-20' });
    // Brought in after the statement: a line from before it makes no payment once it is there (0068).
    await kit.pg.exec(`set session_replication_role = replica`);
    await kit.pg.query(`insert into import_batches (id, company_id, kind, file_sha256, row_count, added, skipped, opening_date, journal_entry_id, created_by) values ($1, $2, 'opening_balances', decode(repeat('00', 32), 'hex'), 1, 1, 0, '2026-11-30', $1, $3)`, [randomUUID(), co.companyId, co.userId]);
    await kit.pg.exec(`set session_replication_role = origin`);
    for (const reason of ['a_gift', null]) expect((await aside(reason, free))?.code, String(reason)).toMatch(/P0027|23514/);
    // Nor is one that waits put in the books by SQL: the balances hold it.
    expect(await as(co.userId, async (q) => { await ask(q, co.userId, free, 7_000); await into(q, free); await post(q, free, 'other', '4590', 7_000, co.userId); })).toMatchObject({ code: 'P0027', message: expect.stringContaining('the opening balances hold that money') });
    expect(await aside('before_opening_date', free)).toBeNull();
    // What is set aside is opened again first; it never goes straight into the books.
    expect(await as(co.userId, async (q) => { await into(q, free, 'parked'); })).toMatchObject({ code: 'P0027', message: expect.stringContaining('that change of state is not open') });
    // Declined and confirmed in one breath.
    expect((await as(co.userId, async (q) => {
      await q(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) select $1, $2, 'declined', id, 'Not that one', $3 from arrival_decisions where arrival_id = $2`, [co.companyId, waits, co.userId]);
      await into(q, waits);
    }))?.code).toBe('P0027');
  });

  it('a reversal in the ledger alone, a share taken back alone, and parked money let out as its ask is declined', async () => {
    const id = await openMoney(kit, co, 5_000, { cleared: co.userId });
    expect((await confirm(acc.c, co.base, id, { outcome: 'other', reason: 'interest', words: WORDS }, { words: WORDS })).done.status).toBe(201);
    const s = await one<{ id: string; e: string }>(`select id, journal_entry_id as e from arrival_allocations where arrival_id = $1`, [id]);
    for (const who of [co.userId, editor.id]) {
      expect(await as(who, (q) => mirror(q, who, s.e, s.id)), 'the entry alone').toMatchObject({ code: '23514', message: expect.stringContaining('recorded on its share') });
      expect((await as(who, async (q) => { await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where id = $1`, [s.id, await mirror(q, who, s.e, s.id)]); }))?.code, 'with its share').toMatch(/42501|P0027/);
    }
    const parked = await openMoney(kit, co, 6_000);
    expect((await confirm(acc.c, co.base, parked, { outcome: 'park' })).done.status).toBe(201);
    expect(await as(acc.id, (q) => ask(q, acc.id, parked, 6_000, { reason: 'director', account: '2400' }))).toBeNull();
    const p = await one<{ id: string; e: string }>(`select id, journal_entry_id as e from arrival_allocations where arrival_id = $1`, [parked]);
    expect((await as(co.userId, async (q) => {
      await q(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) select $1, $2, 'declined', id, 'Not that one', $3 from arrival_decisions where arrival_id = $2 and kind = 'asked'`, [co.companyId, parked, co.userId]);
      await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where id = $1`, [p.id, await mirror(q, co.userId, p.e, p.id)]);
    }))?.code).toMatch(/42501|P0027/);
  });

  it('an approver who puts their own name on the receipt; and the honest approval beside it', async () => {
    const inv = await invoice(co, 1_000_000);
    const id = await openMoney(kit, co, 1_100_000, { cleared: co.userId });
    await waitingFor(id, 0, { outcome: 'bank_charge', reason: null, account: null, plan: chargePlan(inv.id) });
    const go = (receiptBy: string) => as(approver.id, (q) => paidShort(q, id, inv.id, { asker: acc.id, receiptBy, approved: approver.id }));
    expect((await go(approver.id))?.code).toMatch(/42501|P0027|23514/);
    expect(await go(acc.id)).toBeNull();
  });

  it('a statement line that nothing vouches for, a decision already taken back, and the control accounts', async () => {
    // Since 0068 it can't be made at all.
    expect(await refusal(() => kit.deps.db.run('axyon_app', { companyId: co.companyId }, async (q) => {
      const id = randomUUID();
      await q.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, $3, 5000, $4, 'to_confirm', 'statement')`, [id, co.companyId, bank, D]);
      await q.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1, $2, $3, 'GNOPROOF1', 'statement')`, [co.companyId, id, `bank:${bank}`]);
    }))).toMatchObject({ code: 'P0036', message: expect.stringContaining('has its line behind it') });
    const again = await openMoney(kit, co, 5_000, { cleared: co.userId });
    const yes = () => confirm(acc.c, co.base, again, { outcome: 'other', reason: 'interest', words: WORDS }, { words: WORDS });
    await yes();
    const first = (await one<{ id: string }>(`select id from arrival_decisions where arrival_id = $1 and kind = 'confirmed'`, [again])).id;
    expect(await as(co.userId, (q) => undoBySql(q, co.userId, again))).toBeNull();
    await yes();
    expect((await sql(co.userId, `insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) values ($1, $2, 'undone', $3, 'Once more', $4)`, [co.companyId, again, first, co.userId]))?.code).toMatch(/P0027|23505/);
    expect((await kit.pg.query(`select a.code from accounts a where a.company_id = $1 and a.type = 'expense' and a.code = any (journal_control_accounts() || journal_second_person_accounts())`, [co.companyId])).rows).toEqual([]);
  });
});
