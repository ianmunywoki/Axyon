import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asApp, makeKit, refusal, type Kit, type member } from './gate2-kit.js';
import { company, confirm, customRole, held, invoice, team, type Co } from './inbox-kit.js';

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
  const join = team(kit, co, 'guards2.co.ke');
  acc = await join('Accountant');
  viewer = await join('Viewer');
  editor = await join('Takes back');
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
    expect((await as(co.userId, (q) => say(q, co.userId, w.arrival, 'undone')))?.message).toMatch(/carried out as it is made/);
    expect((await as(co.userId, (q) => say(q, co.userId, w.arrival, 'undone', null)))?.message).toMatch(/say why/);
    expect((await as(co.userId, (q) => say(q, co.userId, w.arrival, 'reopened')))?.code).toBe('P0027');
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
    expect(bank).toBeTruthy();
  });
});
