import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { refusal, type Kit } from './gate2-kit.js';
import { accountOf, asApp, ask, at, company, creditKit, decide, invoice, leftOf, pay, reported, stopClock, typed, use, type Mem } from './credit-kit.js';
import { confirm, customRole, held, team, type Co } from './inbox-kit.js';

// Credit used later and refunds by hand against plain SQL (migration 0064): run as the app's own database
// role, inside one company, as one person. Each refusal is a forgery somebody with a sign-in could try if
// the API were not in the way. M, S: the musts and shoulds of the plan's review.

type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
type Lines = [string, number, number, string?][];
let kit: Kit;
let co: Co;
let other: Co;
let acc: Mem;
let approver: Mem;
let editor: Mem;
let viewer: Mem;
let hr: Mem;
let bank: string;
let code: string;
let otherCode: string;
const D = '2026-12-10';
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const as = (who: string | null, fn: (q: Q) => Promise<unknown>, companyId = co.companyId) => refusal(() => asApp(kit, companyId, who, fn as never));
const sql = (who: string | null, text: string, params: unknown[] = [], companyId = co.companyId) => as(who, (q) => q(text, params), companyId);
/** The same, put back whatever it did: for forgeries that would otherwise spoil the next. */
const tried = async (who: string | null, fn: (q: Q) => Promise<unknown>) => {
  const r = await as(who, async (q) => { await fn(q); await q('set constraints all immediate'); throw new Error('went through'); });
  return r?.message === 'went through' ? null : r;
};

async function entry(q: Q, by: string, type: string, source: string, lines: Lines, o: { date?: string; doc?: string | null; approvedBy?: string | null; reversalOf?: string } = {}) {
  const id = randomUUID();
  await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by, reversal_of) select $1, $2, coalesce(max(seq), 0) + 1, $3, 'by hand', $4, $5, $6, $7, $8, $9 from journal_entries`,
    [id, co.companyId, o.date ?? D, type, source, o.doc ?? null, by, o.approvedBy ?? null, o.reversalOf ?? null]);
  let n = 0;
  for (const [a, d, c, client] of lines) await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, client) values ($1, $2, $3, $4, $5, $6, $7)`, [co.companyId, id, ++n, a, d, c, client === undefined ? code : client || null]);
  return id;
}
const mirror = async (q: Q, by: string, orig: string, source: string, date?: string) => {
  const e = (await q(`select entry_date::text as d, document_id from journal_entries where id = $1`, [orig])).rows[0] as { d: string; document_id: string | null };
  const lines = (await q(`select account_code, credit_minor, debit_minor, client from journal_lines where entry_id = $1 order by line_no`, [orig])).rows.map((l) => [l.account_code, l.credit_minor, l.debit_minor, l.client] as Lines[number]);
  return entry(q, by, 'reversal', source, lines, { date: date ?? e.d, doc: e.document_id, reversalOf: orig });
};

interface UseHow { noRequest?: boolean; requestFor?: string; wht?: number; whvat?: number; number?: string; reference?: string; date?: string; lines?: Lines; status?: string | null; entryAmount?: number; /** Whose name to write on the request and the use, or on the entry. */ name?: string; preparedBy?: string; approvedBy?: string; doc?: string }
/** Credit used on an invoice after it was made, by SQL: whole and honest, or with one thing changed. */
async function useBySql(q: Q, by: string, credit: string, inv: string, amount: number, o: UseHow = {}) {
  const [receipt, request] = [randomUUID(), randomUUID()];
  const tax = (o.wht ?? 0) + (o.whvat ?? 0);
  if (!o.noRequest) await q(`insert into credit_use_requests (id, company_id, invoice_id, request_key, digest, asked_by) values ($1, $2, $3, gen_random_uuid(), decode(repeat('ab', 32), 'hex'), $4)`, [request, co.companyId, o.requestFor ?? inv, o.name ?? by]);
  const e = await entry(q, o.preparedBy ?? by, 'credit_applied', receipt, o.lines ?? [['2025', o.entryAmount ?? amount, 0], ...(o.wht ? [['1145', o.wht, 0] as Lines[number]] : []), ...(o.whvat ? [['1150', o.whvat, 0] as Lines[number]] : []), ['1100', 0, (o.entryAmount ?? amount) + tax]], { doc: o.doc ?? inv, date: o.date, approvedBy: o.approvedBy });
  await q(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, number) values ($1, $2, $3, $4, 'credit', $5, $6, $7, $8, 'partial', $9, $10, $11)`,
    [receipt, co.companyId, inv, o.date ?? D, o.reference ?? null, amount, o.wht ?? 0, o.whvat ?? 0, e, by, o.number ?? null]);
  await q(`insert into client_credit_uses (company_id, credit_id, kind, receipt_id, amount_minor, journal_entry_id, created_by, request_id) values ($1, $2, 'applied', $3, $4, $5, $6, $7)`, [co.companyId, credit, receipt, amount, e, o.name ?? by, o.noRequest ? null : request]);
  if (o.status !== null) await q(`update invoices set status = coalesce($2, case when gross_minor - credited_minor - invoice_settled_minor(id) <= 0 then 'paid' else 'part_paid' end) where id = $1`, [inv, o.status ?? null]);
  return receipt;
}
const askSql = (q: Q, by: string, credit: string, amount: number, o: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { id: randomUUID(), company_id: co.companyId, credit_id: credit, client_id: co.clientId, money_account_id: bank, amount_minor: amount, reason: 'By hand, twice', request_key: randomUUID(), asked_by: by, ...o };
  const keys = Object.keys(row);
  return q(`insert into refunds (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row)).then(() => row.id as string);
};
interface PayHow { date?: string; paidOn?: string; lines?: Lines; doc?: string; approvedBy?: string | null; source?: string; noEntry?: boolean; reference?: string }
async function payBySql(q: Q, by: string, refund: string, o: PayHow = {}) {
  const r = (await q(`select amount_minor::int as v, approved_by from refunds where id = $1`, [refund])).rows[0] as { v: number; approved_by: string };
  const e = o.noEntry ? null : await entry(q, by, 'refund', o.source ?? refund, o.lines ?? [['2025', r.v, 0], ['1010', 0, r.v]], { date: o.date ?? o.paidOn, doc: o.doc, approvedBy: o.approvedBy === undefined ? (r.approved_by === by ? null : r.approved_by) : o.approvedBy });
  await q(`update refunds set state = 'paid', paid_on = $2, reference = $3, journal_entry_id = $4 where id = $1`, [refund, o.paidOn ?? D, o.reference ?? `SQL${randomUUID().slice(0, 8).toUpperCase()}`, e ?? randomUUID()]);
}
const newRefund = async (amount = 1_000, how: 'asked' | 'approved' | 'paid' = 'asked', credit?: string) => {
  const c = credit ?? (await reported(kit, co, co.c, amount)).credit;
  const id = (await ask(acc.c, co, c, amount, bank)).body.id as string;
  expect(id).toBeTruthy();
  if (how !== 'asked') expect((await decide(approver.c, co, id, 'approve')).status).toBe(200);
  if (how === 'paid') expect((await pay(acc.c, co, id)).status).toBe(200);
  return { id, credit: c };
};

beforeAll(async () => {
  kit = await creditKit(D);
  co = await company(kit, 'ian@crguards.co.ke', 'Credit Guards Ltd');
  other = await company(kit, 'boss@crelse.co.ke', 'Else Guards Ltd');
  await customRole(kit, co.companyId, 'Approves only', ['payments:approve']);
  await customRole(kit, co.companyId, 'Takes back', ['payments:edit']);
  const join = team(kit, co, 'crguards.co.ke');
  [acc, approver, editor, viewer, hr] = [await join('Accountant'), await join('Approves only'), await join('Takes back'), await join('Viewer'), await join('HR')];
  bank = await accountOf(kit, co, 'bank');
  code = (await one<{ code: string }>(`select code from clients where id = $1`, [co.clientId])).code;
  otherCode = (await one<{ code: string }>(`select code from clients where id = $1`, [co.otherClientId])).code;
}, 120_000);
afterAll(async () => { await kit?.close(); stopClock(); });
beforeEach(() => { at(D); });

describe('how much is left', () => {
  it('M1: nothing, unless its share stands and its payment is confirmed', async () => {
    const c = await reported(kit, co, acc.c, 4_000);
    expect(await leftOf(kit, c.credit)).toBe(4_000);
    const inv = await invoice(co, 10_000);
    await kit.pg.query('begin');
    await kit.pg.query(`set local session_replication_role = replica`);
    await kit.pg.query(`update arrivals set state = 'parked' where id = $1`, [c.arrival]);
    expect(await leftOf(kit, c.credit)).toBe(0);
    await kit.pg.query('commit');
    try {
      expect((await tried(acc.id, (q) => useBySql(q, acc.id, c.credit, inv.id, 1_000)))?.message).toMatch(/payment is not in the books/);
      expect((await tried(acc.id, (q) => askSql(q, acc.id, c.credit, 1_000)))?.message).toMatch(/more than is left/);
    } finally {
      await kit.pg.exec(`begin; set local session_replication_role = replica; update arrivals set state = 'confirmed' where id = '${c.arrival}'; commit;`);
    }
    expect(await tried(acc.id, (q) => useBySql(q, acc.id, c.credit, inv.id, 1_000))).toBeNull();
    // Undone: its share is taken back, and it counts for nothing.
    const plan = (await co.c.post(`${co.base}/arrivals/${c.arrival}/undo/plan`)).body;
    expect((await co.c.post(`${co.base}/arrivals/${c.arrival}/undo`, { reason: 'Not theirs', stamp: plan.stamp })).status).toBe(200);
    expect(await leftOf(kit, c.credit)).toBe(0);
    expect((await tried(acc.id, (q) => useBySql(q, acc.id, c.credit, inv.id, 1_000)))?.code).toBe('23514');
    // Decided again, the payment is confirmed and the new credit is the one that counts, not both.
    const again = await confirm(acc.c, co.base, c.arrival, { outcome: 'client_credit', clientId: co.clientId });
    expect(again.done.status, JSON.stringify(again.done.body)).toBe(201);
    const { rows } = await kit.pg.query<{ id: string }>(`select id from client_credits where arrival_id = $1 and id <> $2`, [c.arrival, c.credit]);
    expect([await leftOf(kit, c.credit), await leftOf(kit, rows[0]!.id)]).toEqual([0, 4_000]);
    expect((await tried(acc.id, (q) => useBySql(q, acc.id, c.credit, inv.id, 1_000)))?.code).toBe('23514');
  });

  it('M2: every state of a refund holds the money but the three that let go; a state nobody thought of holds it too', async () => {
    const { id, credit } = await newRefund(5_000, 'paid');
    const states = { asked: 0, approved: 0, paid: 0, declined: 5_000, withdrawn: 5_000, reversed: 5_000, sending: 0 };
    for (const [state, left] of Object.entries(states)) {
      await kit.pg.query('begin');
      try {
        await kit.pg.exec(`set local session_replication_role = replica; alter table refunds drop constraint refunds_state_check, drop constraint refunds_approved, drop constraint refunds_ended, drop constraint refunds_paid, drop constraint refunds_reversed;`);
        await kit.pg.query(`update refunds set state = $2 where id = $1`, [id, state]);
        expect(await leftOf(kit, credit), state).toBe(left);
      } finally {
        await kit.pg.query('rollback');
      }
    }
  });
});

describe('credit used later, by SQL', () => {
  it('M4 to M6: goes through whole, by someone who records payments; and with any one thing changed it does not', async () => {
    const c = await reported(kit, co, acc.c, 50_000);
    const inv = await invoice(co, 10_000);
    const [elsewhere, theirs] = [await invoice(co, 10_000), await invoice(co, 10_000, { clientId: co.otherClientId })];
    const go = (who: string, o: UseHow = {}, amount = 5_000, id = inv.id) => tried(who, (q) => useBySql(q, who, c.credit, id, amount, o));
    expect(await go(acc.id)).toBeNull();
    for (const who of [viewer.id, approver.id, editor.id]) expect((await go(who))?.code, who).toBe('42501');
    // With no person set, nothing.
    expect((await tried(null, (q) => useBySql(q, acc.id, c.credit, inv.id, 1_000)))?.code).toBe('42501');
    // M4: only by a request, for this invoice.
    expect((await go(acc.id, { noRequest: true }))?.message).toMatch(/by a request for that invoice, made now/);
    expect((await go(acc.id, { requestFor: elsewhere.id }))?.message).toMatch(/by a request for that invoice, made now/);
    // M5: no tax, number, reference or payment of its own; in the table and in the ledger.
    expect((await go(acc.id, { wht: 100 }))?.message).toMatch(/no tax/);
    expect((await go(acc.id, { whvat: 100 }))?.message).toMatch(/no tax/);
    expect((await go(acc.id, { number: 'RCT-2026-9999' }))?.code).toBe('23514');
    expect((await go(acc.id, { reference: 'X1' }))?.code).toBe('23514');
    // Dated today.
    for (const date of ['2026-12-11', '2026-12-08', '2026-11-30']) expect((await go(acc.id, { date }))?.code, date).toBe('23514');
    // S22: to the cent, and the invoice says so.
    expect(await go(acc.id, {}, 11_600)).toBeNull();
    expect((await go(acc.id, {}, 11_601))?.message).toMatch(/at most what the invoice owes/);
    expect((await go(acc.id, { status: null }))?.message).toMatch(/the invoice says so/);
    expect((await go(acc.id, { status: 'paid' }))?.message).toMatch(/as its payments and credit notes say/);
    expect((await go(acc.id, {}, 5_000, theirs.id))?.message).toMatch(/its own client/);
    // Its entry, to the line.
    expect((await go(acc.id, { lines: [['1010', 5_000, 0], ['1100', 0, 5_000]] }))?.code).toBe('23514');
    expect((await go(acc.id, { entryAmount: 4_000 }))?.code).toBe('23514');
    // In nobody else's name, approved by nobody, about no other document, with nothing beside it, and never before its invoice or its money.
    for (const o of [{ preparedBy: co.userId }, { approvedBy: approver.id }, { doc: elsewhere.id }]) expect((await go(acc.id, o))?.code, JSON.stringify(o)).toMatch(/23514|42501/);
    expect((await go(acc.id, { lines: [['2025', 5_000, 0], ['1100', 0, 5_500], ['6320', 500, 0]] }))?.code).toBe('23514');
    expect((await go(acc.id, { lines: [['2025', 5_000, 0], ['1100', 0, 4_500], ['4010', 0, 500]] }))?.code).toBe('23514');
    expect((await go(acc.id, { lines: [['2025', 5_000, 0], ['1145', 500, 0], ['1100', 0, 5_500]] }))?.code).toBe('23514');
    const tomorrow = await one<{ id: string }>(`select id from invoices where id = $1`, [(await invoice(co, 10_000, { issueDate: '2026-12-11' })).id]);
    expect((await go(acc.id, {}, 5_000, tomorrow.id))?.code).toBe('23514');
    // More than there is, at once and in two halves.
    const small = await reported(kit, co, acc.c, 1_000);
    expect((await tried(acc.id, (q) => useBySql(q, acc.id, small.credit, inv.id, 1_001)))?.message).toMatch(/more than is left/);
    expect((await tried(acc.id, async (q) => { await useBySql(q, acc.id, small.credit, inv.id, 600); await useBySql(q, acc.id, small.credit, inv.id, 600); }))?.message).toMatch(/more than is left/);
    // M3: a refund and a use can't both have it, whichever comes first.
    expect((await tried(acc.id, async (q) => { await askSql(q, acc.id, small.credit, 600); await useBySql(q, acc.id, small.credit, inv.id, 600); }))?.message).toMatch(/more than is left/);
    expect((await tried(acc.id, async (q) => { await useBySql(q, acc.id, small.credit, inv.id, 600); await askSql(q, acc.id, small.credit, 600); }))?.message).toMatch(/more than is left/);
  });

  it('M4: a request is kept with what it did, once, in its asker’s name, and never changes', async () => {
    const inv = await invoice(co, 10_000);
    const add = (who: string, key = randomUUID(), by = who) => tried(who, (q) => q(`insert into credit_use_requests (company_id, invoice_id, request_key, digest, asked_by) values ($1, $2, $3, decode(repeat('ab', 32), 'hex'), $4)`, [co.companyId, inv.id, key, by]));
    expect((await add(acc.id))?.message).toMatch(/kept with the credit it used/);
    expect((await add(viewer.id))?.code).toBe('42501');
    await reported(kit, co, acc.c, 1_000);
    const key = randomUUID();
    expect((await use(acc.c, co, inv.id, 500, { requestKey: key })).done.status).toBe(201);
    expect((await add(acc.id, key))?.code).toBe('23505');
    // The name on it is whoever is signed in, whatever the writer says.
    const c = await reported(kit, co, acc.c, 1_000);
    await asApp(kit, co.companyId, acc.id, async (q) => {
      await useBySql(q as Q, acc.id, c.credit, inv.id, 100, { name: co.userId });
    });
    expect((await one<{ by: string }>(`select created_by as by from client_credit_uses where credit_id = $1`, [c.credit])).by).toBe(acc.id);
    expect((await one<{ n: number }>(`select count(*)::int as n from credit_use_requests where company_id = $1 and asked_by <> $2`, [co.companyId, acc.id])).n).toBe(0);
    expect((await sql(co.userId, `update credit_use_requests set request_key = gen_random_uuid()`))?.code).toBe('42501');
    expect((await sql(co.userId, `delete from credit_use_requests`))?.code).toBe('42501');
    expect((await refusal(() => kit.pg.query(`truncate credit_use_requests cascade`)))?.code).toBe('P0001');
    expect((await sql(acc.id, `insert into credit_use_requests (company_id, invoice_id, request_key, digest, asked_by) values ($1, $2, $3, decode(repeat('ab', 32), 'hex'), $4) on conflict (company_id, request_key) do update set invoice_id = excluded.invoice_id`, [co.companyId, inv.id, key, acc.id]))?.code).toBe('42501');
  });

  it('M6: taken back by someone allowed to, in their own name, with a reason, on its own day, and the invoice owes it', async () => {
    const c = await reported(kit, co, acc.c, 2_000);
    const inv = await invoice(co, 10_000);
    const id = await asApp(kit, co.companyId, acc.id, (q) => useBySql(q as Q, acc.id, c.credit, inv.id, 2_000));
    const e = (await one<{ e: string }>(`select journal_entry_id as e from receipts where id = $1`, [id])).e;
    at('2026-12-11');
    const back = (who: string | null, o: { by?: string; reason?: string; date?: string; status?: string | null } = {}) => tried(who, async (q) => {
      const m = await mirror(q, who ?? co.userId, e, id, o.date);
      await q(`update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = $3, reversal_entry_id = $4 where id = $1`, [id, o.by ?? who ?? co.userId, o.reason ?? 'By hand', m]);
      if (o.status !== null) await q(`update invoices set status = $2 where id = $1`, [inv.id, o.status ?? 'issued']);
    });
    expect(await back(editor.id)).toBeNull();
    for (const who of [acc.id, viewer.id, approver.id, null]) expect((await back(who))?.code, String(who)).toBe('42501');
    expect((await back(editor.id, { by: co.userId }))?.code).toBe('42501');
    expect((await back(editor.id, { reason: ' x ' }))?.code).toMatch(/42501|23514/);
    expect((await back(editor.id, { date: '2026-12-11' }))?.message).toMatch(/on the day it was recorded/);
    expect((await back(editor.id, { status: null }))?.message).toMatch(/owes it again/);
    expect((await back(editor.id, { status: 'paid' }))?.message).toMatch(/as its payments and credit notes say/);
    // Nor a second entry for a use that is in the books.
    expect((await tried(acc.id, (q) => entry(q, acc.id, 'credit_applied', id, [['2025', 2_000, 0], ['1100', 0, 2_000]], { doc: inv.id, date: '2026-12-11' })))?.code).toBe('23514');
    // The entry alone, or the receipt alone, is neither.
    expect((await tried(editor.id, (q) => mirror(q, editor.id, e, id)))?.code).toMatch(/42501|23514/);
    expect((await tried(editor.id, (q) => q(`update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = 'By hand', reversal_entry_id = $3 where id = $1`, [id, editor.id, e])))?.code).toMatch(/P0027|23514/);
  });
});

describe('credit used as its payment was decided, by SQL', () => {
  it('is never taken back alone, by the owner either', async () => {
    const early = await invoice(co, 10_000, { issueDate: '2026-12-09' });
    const h = await held(kit, co, early.id, { said: 11_600, paidOn: '2026-12-08' });
    expect((await confirm(acc.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [early.id] })).done.status).toBe(201);
    const r = await one<{ id: string; e: string }>(`select id, journal_entry_id as e from receipts where invoice_id = $1 and channel = 'credit'`, [early.id]);
    expect((await tried(co.userId, async (q) => {
      const m = await mirror(q, co.userId, r.e, r.id);
      await q(`update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = 'By hand', reversal_entry_id = $3 where id = $1`, [r.id, co.userId, m]);
      await q(`update invoices set status = 'issued' where id = $1`, [early.id]);
    }))?.message).toMatch(/comes back with the decision that used it/);
  });
});

describe('a refund, by SQL', () => {
  it('M12: starts asked for, in the asker’s name, about a real credit; nothing else can be written with it', async () => {
    const c = await reported(kit, co, co.c, 9_000);
    const go = (who: string | null, o: Record<string, unknown> = {}, amount = 1_000) => tried(who, (q) => askSql(q, who ?? acc.id, c.credit, amount, o));
    expect(await go(acc.id)).toBeNull();
    for (const who of [viewer.id, approver.id, editor.id, null]) expect((await go(who))?.code, String(who)).toBe('42501');
    for (const o of [{ state: 'approved' }, { state: 'approved', approved_by: approver.id, approved_at: new Date() }, { state: 'paid' }, { state: 'withdrawn' }, { approved_by: approver.id }, { approval_note: 'Fine' }, { reference: 'ABC123' }, { paid_on: D }, { end_note: 'x' }, { reversal_reason: 'x' }]) {
      expect((await go(acc.id, o))?.code, JSON.stringify(o)).toMatch(/42501|23514/);
    }
    // Who, when, whose and "alone" are the database's, whatever the writer says.
    const id = await asApp(kit, co.companyId, acc.id, (q) => askSql(q as Q, acc.id, c.credit, 1_000, { asked_by: co.userId, asked_at: '2020-01-01', client_id: co.otherClientId, sole_signer: true }));
    expect(await one(`select asked_by, client_id, sole_signer, asked_at > '2026-12-01' as now from refunds where id = $1`, [id])).toEqual({ asked_by: acc.id, client_id: co.clientId, sole_signer: false, now: true });
    // An account of its own, in shillings, in use; not cash, petty cash or Paystack.
    for (const kind of ['cash', 'petty_cash', 'paystack']) {
      const account = (await one<{ id: string } | undefined>(`select id from money_accounts where company_id = $1 and kind = $2 limit 1`, [co.companyId, kind]))?.id;
      if (account) expect((await go(acc.id, { money_account_id: account }))?.message, kind).toMatch(/own accounts/);
    }
    const bank2 = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank' limit 1`, [other.companyId])).id;
    expect((await go(acc.id, { money_account_id: bank2 }))?.message).toMatch(/own accounts/);
    // M10: never money that came through Paystack.
    const p = await reported(kit, co, co.c, 1_000, { kind: 'paystack' });
    expect((await tried(acc.id, (q) => askSql(q, acc.id, p.credit, 500)))?.message).toMatch(/came through Paystack/);
    // An AI agent decides nothing about a refund.
    const bot = await team(kit, co, 'bot.co.ke')('Accountant');
    await kit.pg.query(`update users set is_agent = true where id = $1`, [bot.id]);
    expect((await go(bot.id))?.code).toBe('42501');
  });

  it('M12: moves one step at a time, each by whoever may; what was asked for never changes; no row goes', async () => {
    const { id, credit } = await newRefund(3_000);
    const set = (who: string | null, what: string) => tried(who, (q) => q(`update refunds set ${what} where id = '${id}'`));
    // Not one of these columns is anybody's to change.
    for (const col of [`amount_minor = 1`, `money_account_id = '${bank}'`, `client_id = '${co.otherClientId}'`, `reason = 'Other'`, `asked_by = '${co.userId}'`, `approved_by = '${co.userId}'`, `sole_signer = true`, `paid_by = '${co.userId}'`, `reversed_by = '${co.userId}'`, `credit_id = '${credit}'`]) {
      expect((await set(co.userId, col))?.code, col).toBe('42501');
    }
    expect((await set(approver.id, `approval_note = 'x'`))?.message).toMatch(/only moves on/);
    // Asked: approved by somebody allowed; declined with a reason; withdrawn by the asker.
    expect(await set(approver.id, `state = 'approved'`)).toBeNull();
    for (const who of [acc.id, viewer.id, editor.id, null]) expect((await set(who, `state = 'approved'`))?.code, String(who)).toBe('42501');
    expect((await set(approver.id, `state = 'declined'`))?.message).toMatch(/say why/);
    expect(await set(approver.id, `state = 'declined', end_note = 'Not owed'`)).toBeNull();
    for (const who of [acc.id, viewer.id]) expect((await set(who, `state = 'declined', end_note = 'Not owed'`))?.code).toBe('42501');
    expect(await set(acc.id, `state = 'withdrawn'`)).toBeNull();
    for (const who of [approver.id, co.userId]) expect((await set(who, `state = 'withdrawn'`))?.code).toBe('42501');
    for (const state of ['paid', 'reversed']) expect((await set(co.userId, `state = '${state}'`))?.code, state).toBe('23514');
    // A step writes what belongs to it and no more.
    for (const extra of [`end_note = 'x'`, `reference = 'ABC1'`, `paid_on = '${D}'`, `journal_entry_id = gen_random_uuid()`, `reversal_reason = 'x'`, `reversal_entry_id = gen_random_uuid()`]) {
      expect((await set(approver.id, `state = 'approved', ${extra}`))?.message, extra).toMatch(/only what belongs to it/);
    }
    expect((await set(acc.id, `state = 'withdrawn', approval_note = 'x'`))?.message).toMatch(/only what belongs to it/);
    // Approved: an approval that holds is not taken away, nor given twice.
    await decide(approver.c, co, id, 'approve');
    expect((await set(acc.id, `state = 'asked', approval_note = null`))?.message).toMatch(/still holds/);
    expect((await set(approver.id, `state = 'declined', end_note = 'Changed my mind'`))?.message).toMatch(/not open/);
    expect(await set(approver.id, `state = 'withdrawn'`)).toBeNull();
    await acc.c.post(`${co.base}/refunds/${id}/withdraw`, {});
    for (const state of ['asked', 'approved', 'paid', 'declined', 'reversed']) expect((await set(co.userId, `state = '${state}', end_note = 'Again'`))?.code, state).toMatch(/23514|42501/);
    expect((await sql(co.userId, `delete from refunds`))?.code).toBe('42501');
    expect((await refusal(() => kit.pg.query(`truncate refunds cascade`)))?.code).toBe('P0001');
    // ON CONFLICT is an update like any other.
    const k = (await one<{ k: string }>(`select request_key as k from refunds where id = $1`, [id])).k;
    const c = await reported(kit, co, co.c, 1_000);
    expect((await tried(acc.id, (q) => q(`insert into refunds (company_id, credit_id, client_id, money_account_id, amount_minor, reason, request_key, asked_by) values ($1, $2, $3, $4, 100, 'Again', $5, $6) on conflict (company_id, request_key) do update set state = 'approved'`,
      [co.companyId, c.credit, co.clientId, bank, k, acc.id])))?.code).toMatch(/23514|42501/);
  });

  it('M7, M8: who may sign is worked out from the records, for everyone who had a hand in the money', async () => {
    await customRole(kit, co.companyId, 'Does all', ['payments:view', 'payments:create', 'payments:approve', 'payments:edit']);
    const [p1, p2] = [await team(kit, co, 'p1.co.ke')('Does all'), await team(kit, co, 'p2.co.ke')('Does all')];
    const sign = async (who: string, id: string) => (await one<{ s: string | null }>(`select refund_signature(r, $2) as s from refunds r where r.id = $1`, [id, who])).s;
    const { id, credit } = await newRefund(6_000);
    expect(await sign(p1.id, id)).toBe('plain');
    expect(await sign(co.userId, id)).toBeNull(); // confirmed the money, and others could sign
    expect(await sign(acc.id, id)).toBeNull();
    const a = await one<{ arrival_id: string }>(`select arrival_id from client_credits where id = $1`, [credit]);
    // Each hand by itself: made the credit, typed the payment, confirmed it, approved it, decided about it.
    for (const change of [`update client_credits set created_by = '${p1.id}' where id = '${credit}'`, ...['prepared_by', 'confirmed_by', 'approved_by'].map((c) => `update arrivals set ${c} = '${p1.id}' where id = '${a.arrival_id}'`),
      `update arrival_decisions set decided_by = '${p1.id}' where arrival_id = '${a.arrival_id}'`]) {
      await kit.pg.query('begin');
      try {
        await kit.pg.exec(`set local session_replication_role = replica; alter table arrivals drop constraint arrivals_case_is_online; ${change};`);
        expect(await sign(p1.id, id), change).toBeNull();
        expect(await sign(p2.id, id), change).toBe('plain');
      } finally {
        await kit.pg.query('rollback');
      }
    }
    // On typing: the owner, and nobody else; unless the typing or the ask is the owner's own.
    const t = await typed(kit, co, acc.c, 1_000);
    const r1 = (await newRefund(1_000, 'asked', t.credit)).id;
    expect([await sign(co.userId, r1), await sign(p1.id, r1), await sign(approver.id, r1)]).toEqual(['plain', null, null]);
    const t2 = await typed(kit, co, co.c, 1_000);
    const r2 = (await newRefund(1_000, 'asked', t2.credit)).id;
    expect([await sign(co.userId, r2), await sign(p1.id, r2)]).toEqual([null, 'plain']);
    // The owner's own ask of money nobody typed.
    const r3 = (await ask(co.c, co, (await reported(kit, co, acc.c, 1_000)).credit, 1_000, bank)).body.id as string;
    expect([await sign(co.userId, r3), await sign(p2.id, r3)]).toEqual([null, 'plain']);
    expect((await tried(co.userId, (q) => q(`update refunds set state = 'approved', approval_note = 'I know them well' where id = $1`, [r3])))?.code).toBe('42501');
  });

  it('M7: alone only while nobody else active could, saying why, and the database writes "alone"', async () => {
    const solo = await company(kit, 'ian@sologuards.co.ke', 'Solo Guards Ltd');
    const from = await accountOf(kit, solo, 'bank');
    const c = await reported(kit, solo, solo.c, 5_000);
    const id = (await ask(solo.c, solo, c.credit, 5_000, from)).body.id as string;
    const approve = (note: string | null) => as(solo.userId, async (q) => { await q(`update refunds set state = 'approved', approval_note = $2 where id = $1`, [id, note]); throw new Error('went through'); }, solo.companyId);
    for (const note of [null, '  ', 'ok']) expect((await approve(note))?.message, String(note)).toMatch(/says why/);
    expect((await approve('Seen on the statement'))?.message).toBe('went through');
    // An AI agent who holds the grant is nobody.
    const bot = await team(kit, solo, 'solobot.co.ke')('Owner');
    expect((await approve('Seen on the statement'))?.code).toBe('42501');
    await kit.pg.query(`update users set is_agent = true where id = $1`, [bot.id]);
    expect((await approve('Seen on the statement'))?.message).toBe('went through');
    await sql(solo.userId, `update refunds set state = 'approved', approval_note = 'Seen on the statement' where id = $1`, [id], solo.companyId);
    expect(await one(`select state, sole_signer, approved_by from refunds where id = $1`, [id])).toEqual({ state: 'approved', sole_signer: true, approved_by: solo.userId });
    // Somebody who could sign joins before it is paid: alone no longer holds (S20).
    await team(kit, solo, 'solosecond.co.ke')('Owner');
    expect((await pay(solo.c, solo, id)).body.error.code).toBe('APPROVAL_LAPSED');
    expect(await one(`select state, sole_signer from refunds where id = $1`, [id])).toEqual({ state: 'asked', sole_signer: false });
  });

  it('M11: its entry to the line: the client’s credit, the refund’s own account, its date, no document, and nothing else', async () => {
    const { id } = await newRefund(7_000, 'approved');
    const go = (who: string | null, o: PayHow = {}) => tried(who, (q) => payBySql(q, who ?? acc.id, id, o));
    expect(await go(acc.id)).toBeNull();
    for (const who of [viewer.id, approver.id, editor.id, null]) expect(await go(who), String(who)).toMatchObject({ code: '42501' });
    const wrong: Lines[] = [
      [['2025', 7_000, 0], ['1020', 0, 7_000]], // another account
      [['2025', 7_000, 0, otherCode], ['1010', 0, 7_000]], [['2025', 7_000, 0, ''], ['1010', 0, 7_000]], // another client, or none
      [['2025', 6_000, 0], ['1010', 0, 6_000]], [['2025', 8_000, 0], ['1010', 0, 8_000]],
      [['2025', 7_000, 0], ['1010', 0, 6_000], ['6320', 0, 1_000]], [['2025', 7_000, 0], ['1010', 0, 7_500], ['6320', 500, 0]],
      [['2025', 3_500, 0], ['2025', 3_500, 0], ['1010', 0, 7_000]], [['4010', 7_000, 0], ['1010', 0, 7_000]], [['1010', 7_000, 0], ['2025', 0, 7_000]],
    ];
    for (const lines of wrong) expect((await go(acc.id, { lines }))?.code, JSON.stringify(lines)).toMatch(/23514|42501/);
    // No document: cash basis would read the refund as that invoice's money.
    expect((await go(acc.id, { doc: (await invoice(co, 1_000)).id }))?.message).toMatch(/gives one client’s credit back|gives one client's credit back/);
    expect((await go(acc.id, { approvedBy: null }))?.code).toBe('23514');
    expect((await go(acc.id, { approvedBy: co.userId }))?.code).toMatch(/23514|42501/);
    expect((await go(acc.id, { source: randomUUID() }))?.code).toMatch(/23514/);
    expect((await go(acc.id, { noEntry: true }))?.code).toMatch(/23503|23514/);
    // The day: from its approval to today, in the entry as in the refund.
    at('2026-12-12');
    for (const paidOn of ['2026-12-09', '2026-12-13']) expect((await go(acc.id, { paidOn }))?.message, paidOn).toMatch(/from its approval to today/);
    expect((await go(acc.id, { paidOn: '2026-12-11', date: '2026-12-12' }))?.code).toBe('23514');
    expect(await go(acc.id, { paidOn: '2026-12-11' })).toBeNull();
    // In nobody else's name.
    expect((await tried(acc.id, async (q) => {
      const e = await entry(q, co.userId, 'refund', id, [['2025', 7_000, 0], ['1010', 0, 7_000]], { date: '2026-12-11', approvedBy: approver.id });
      await q(`update refunds set state = 'paid', paid_on = '2026-12-11', reference = 'SQLNAME1', journal_entry_id = $2 where id = $1`, [id, e]);
    }))?.code).toMatch(/23514|42501/);
    // An entry of this kind with no refund behind it, and a refund "paid" by an entry of another day's.
    expect((await tried(acc.id, (q) => entry(q, acc.id, 'refund', id, [['2025', 7_000, 0], ['1010', 0, 7_000]])))?.code).toBe('23514');
    // Nor a second entry for one that is paid, the day it is paid and later.
    const paid = (await newRefund(7_000, 'paid')).id;
    for (const day of ['2026-12-12', '2026-12-13']) {
      at(day);
      expect((await tried(acc.id, (q) => entry(q, acc.id, 'refund', paid, [['2025', 7_000, 0], ['1010', 0, 7_000]], { date: '2026-12-12', approvedBy: approver.id })))?.code, day).toBe('23514');
    }
    at('2026-12-12');
    // Its account is archived meanwhile.
    await kit.pg.exec(`begin; set local session_replication_role = replica; update money_accounts set archived_at = now() where id = '${bank}'; commit;`);
    expect((await go(acc.id, { paidOn: '2026-12-12' }))?.code).toMatch(/23514|P00/);
    await kit.pg.exec(`begin; set local session_replication_role = replica; update money_accounts set archived_at = null where id = '${bank}'; commit;`);
    // And a locked day.
    await kit.pg.query(`insert into period_locks (company_id, locked_through, locked_by) values ($1, '2026-12-11', $2)`, [co.companyId, co.userId]);
    expect((await go(acc.id, { paidOn: '2026-12-11' }))?.code).toMatch(/23514|P00/);
    await kit.pg.exec(`begin; set local session_replication_role = replica; delete from period_locks where company_id = '${co.companyId}'; commit;`);
    // S20: whoever approved it may not any more.
    await kit.pg.query(`update memberships set status = 'removed' where user_id = $1`, [approver.id]);
    expect((await go(acc.id, { paidOn: '2026-12-12' }))?.message).toMatch(/may not any more/);
    await kit.pg.query(`update memberships set status = 'active' where user_id = $1`, [approver.id]);
  });

  it('S16, S17: taken back whole, by somebody else, on its own day, with a reason; a reference is one live refund', async () => {
    const { id, credit } = await newRefund(2_000, 'paid');
    const r = await one<{ e: string; reference: string }>(`select journal_entry_id as e, reference from refunds where id = $1`, [id]);
    at('2026-12-11');
    const back = (who: string | null, o: { date?: string; reason?: string; noEntry?: boolean } = {}) => tried(who, async (q) => {
      const m = o.noEntry ? r.e : await mirror(q, who ?? co.userId, r.e, id, o.date);
      await q(`update refunds set state = 'reversed', reversal_reason = $2, reversal_entry_id = $3 where id = $1`, [id, o.reason ?? 'Never sent', m]);
    });
    expect(await back(editor.id)).toBeNull();
    for (const who of [acc.id, viewer.id, approver.id, null]) expect((await back(who))?.code, String(who)).toBe('42501');
    expect((await back(editor.id, { date: '2026-12-11' }))?.code).toBe('42501');
    expect((await back(editor.id, { reason: '' }))?.message).toMatch(/say why/);
    expect((await back(editor.id, { noEntry: true }))?.message).toMatch(/exactly when it is paid/);
    expect((await tried(editor.id, (q) => mirror(q, editor.id, r.e, id)))?.code).toBe('42501');
    // Whoever said it was paid can't take it back, whatever they hold; the owner can.
    const all = await team(kit, co, 'all.co.ke')('Does all');
    const mine = (await newRefund(1_000, 'approved')).id;
    expect((await pay(all.c, co, mine)).status).toBe(200);
    expect((await all.c.post(`${co.base}/refunds/${mine}/take-back`, { reason: 'Never sent' })).status).toBe(403);
    expect((await tried(all.id, async (q) => {
      const e = (await q(`select journal_entry_id as e from refunds where id = $1`, [mine])).rows[0]!.e as string;
      await q(`update refunds set state = 'reversed', reversal_reason = 'Never sent', reversal_entry_id = $2 where id = $1`, [mine, await mirror(q, all.id, e, mine)]);
    }))?.code).toBe('42501');
    const twin = (await newRefund(1_000, 'approved')).id;
    expect((await tried(acc.id, (q) => payBySql(q, acc.id, twin, { paidOn: '2026-12-11', reference: r.reference })))?.code).toBe('23505');
    expect((await editor.c.post(`${co.base}/refunds/${id}/take-back`, { reason: 'Never sent' })).status).toBe(200);
    expect(await tried(acc.id, (q) => payBySql(q, acc.id, twin, { paidOn: '2026-12-11', reference: r.reference }))).toBeNull();
    expect(await leftOf(kit, credit)).toBe(2_000);
  });

  it('M12: the record of the steps is the database’s: nobody adds, changes or empties it', async () => {
    const { id } = await newRefund(1_000, 'approved');
    for (const kind of ['asked', 'approved', 'paid']) expect((await sql(co.userId, `insert into refund_events (company_id, refund_id, kind, by_user) values ($1, $2, $3, $4)`, [co.companyId, id, kind, co.userId]))?.code, kind).toBe('42501');
    expect((await sql(co.userId, `update refund_events set kind = 'paid'`))?.code).toBe('42501');
    expect((await sql(co.userId, `delete from refund_events`))?.code).toBe('42501');
    expect((await refusal(() => kit.pg.query(`truncate refund_events`)))?.code).toBe('P0001');
    expect((await kit.pg.query(`select kind, by_user from refund_events where refund_id = $1 order by id`, [id])).rows).toEqual([{ kind: 'asked', by_user: acc.id }, { kind: 'approved', by_user: approver.id }]);
  });

  it('M9: with no person set, nothing about credit or refunds is written at all', async () => {
    const { id } = await newRefund(1_000, 'approved');
    for (const what of [`state = 'withdrawn'`, `state = 'asked', approval_note = null`, `state = 'paid', paid_on = '${D}', reference = 'ABC123', journal_entry_id = gen_random_uuid()`]) expect((await sql(null, `update refunds set ${what} where id = '${id}'`))?.code, what).toBe('42501');
    expect((await as(null, (q) => entry(q, acc.id, 'refund', id, [['2025', 1_000, 0], ['1010', 0, 1_000]])))?.code).toBe('42501');
  });
});

describe('the ledger’s own conditions, each by itself', () => {
  /**
   * The tables' guards stop these first, so the ledger's rule is asked directly: an honest entry is made, one
   * fact under it is changed as nobody could, and the rule is put the question. Then all of it is put back.
   */
  const asked = async (rule: string, make: (q: Q) => Promise<string>, spoil: (entry: string) => string) => {
    const r = await refusal(() => kit.pg.transaction(async (tx) => {
      const be = async () => { await tx.query('set local role axyon_app'); await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [co.companyId, acc.id]); };
      await be();
      const e = await make(((t: string, p?: unknown[]) => tx.query(t, p)) as Q);
      await tx.exec(`reset role; set local session_replication_role = replica; ${spoil(e)}; set local session_replication_role = origin;`);
      await be();
      await tx.query(`select ${rule}(e) from journal_entries e where e.id = $1`, [e]);
      throw new Error('went through');
    }));
    return r?.message === 'went through' ? null : r;
  };

  it('credit used: a receipt from credit, made by this person, standing, with its credit', async () => {
    const [c, inv] = [await reported(kit, co, acc.c, 5_000), await invoice(co, 10_000)];
    const make = async (q: Q) => {
      const r = await useBySql(q, acc.id, c.credit, inv.id, 1_000);
      return (await q(`select journal_entry_id as e from receipts where id = $1`, [r])).rows[0]!.e as string;
    };
    const go = (spoil: string) => asked('journal_rule_credit_applied', make, (e) => spoil.replace('@', `'${e}'`));
    expect(await go('select 1')).toBeNull();
    for (const spoil of [`update receipts set channel = 'bank', arrival_id = '${c.arrival}' where journal_entry_id = @`, `update receipts set created_by = '${co.userId}' where journal_entry_id = @`,
      `update receipts set reversed_at = now(), reversed_by = '${co.userId}', reversal_reason = 'Gone', reversal_entry_id = journal_entry_id where journal_entry_id = @`,
      `update client_credit_uses set credit_id = gen_random_uuid() where journal_entry_id = @`]) {
      expect(await go(spoil), spoil).toMatchObject({ code: '23514', message: expect.stringContaining('credit used on an invoice now') });
    }
  });

  it('a refund: from an account in shillings', async () => {
    const { id } = await newRefund(2_000, 'approved');
    const make = async (q: Q) => { await payBySql(q, acc.id, id); return (await q(`select journal_entry_id as e from refunds where id = $1`, [id])).rows[0]!.e as string; };
    expect(await asked('journal_rule_refund', make, () => 'select 1')).toBeNull();
    expect(await asked('journal_rule_refund', make, () => `update money_accounts set currency = 'USD' where id = '${bank}'`)).toMatchObject({ code: '23514', message: expect.stringContaining('credit back from one account') });
  });

  it('credit used in the moment it is made: by whoever decides its payment, and nobody else', async () => {
    const [c, inv] = [await reported(kit, co, acc.c, 5_000), await invoice(co, 10_000)];
    const go = (who: string) => refusal(() => kit.pg.transaction(async (tx) => {
      // The credit as if it were being made now, in this transaction.
      await tx.exec(`set local session_replication_role = replica; update journal_entries set posted_at = now() where id = (select journal_entry_id from client_credits where id = '${c.credit}'); set local session_replication_role = origin; set local role axyon_app;`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [co.companyId, who]);
      await useBySql(((t: string, p?: unknown[]) => tx.query(t, p)) as Q, who, c.credit, inv.id, 1_000, { noRequest: true });
      throw new Error('went through');
    }));
    expect((await go(acc.id))?.message).toBe('went through');
    expect(await go(co.userId)).toMatchObject({ code: '42501', message: expect.stringContaining('by the person deciding it') });
  });
});

describe('M13: undoing a payment, by SQL', () => {
  it('is refused while its credit is used later or refunded, in any state that holds it', async () => {
    const undo = (arrival: string) => tried(co.userId, async (q) => {
      await q(`insert into arrival_decisions (company_id, arrival_id, kind, about, words, decided_by) select $1, $2, 'undone', (standing_decision(a)).id, 'Put it back', $3 from arrivals a where a.id = $2`, [co.companyId, arrival, co.userId]);
      const l = (await q(`select id, journal_entry_id as e, credit_id as c from arrival_allocations where arrival_id = $1 and reversed_at is null`, [arrival])).rows[0] as Record<string, string>;
      await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where id = $1`, [l.id, await mirror(q, co.userId, l.e!, l.c!)]);
      await q(`update arrivals set state = 'to_confirm' where id = $1`, [arrival]);
    });
    const c = await reported(kit, co, co.c, 3_000);
    expect(await undo(c.arrival)).toBeNull();
    const { id } = await newRefund(1_000, 'asked', c.credit);
    expect((await undo(c.arrival))?.message).toMatch(/used or refunded/);
    await decide(approver.c, co, id, 'approve');
    expect((await undo(c.arrival))?.message).toMatch(/used or refunded/);
    await pay(acc.c, co, id);
    expect((await undo(c.arrival))?.message).toMatch(/used or refunded/);
    await editor.c.post(`${co.base}/refunds/${id}/take-back`, { reason: 'Never sent' });
    await co.c.post(`${co.base}/refunds/${id}/take-back`, { reason: 'Never sent' });
    expect(await undo(c.arrival)).toBeNull();
    const inv = await invoice(co, 10_000);
    await asApp(kit, co.companyId, acc.id, (q) => useBySql(q as Q, acc.id, c.credit, inv.id, 500));
    expect((await undo(c.arrival))?.message).toMatch(/used or refunded|everything the decision did/);
  });
});

describe('M14: who reads what', () => {
  it('whoever can use, refund or undo a credit sees every refund, so none counts too little; nobody else sees one', async () => {
    const { credit } = await newRefund(8_000);
    const see = (who: string | null, companyId = co.companyId) => asApp(kit, companyId, who, async (q) => {
      const n = async (t: string) => Number((await q(`select count(*)::int as n from ${t}`)).rows[0]!.n);
      return { left: Number((await q(`select credit_left($1)::text as v`, [credit])).rows[0]!.v), refunds: await n('refunds'), events: await n('refund_events'), requests: await n('credit_use_requests') };
    });
    const all = await see(null);
    expect(all.refunds).toBeGreaterThan(5);
    for (const who of [acc.id, approver.id, editor.id, viewer.id, co.userId]) expect(await see(who), who).toEqual({ ...all, left: 0 });
    expect(await see(hr.id)).toMatchObject({ refunds: 0, events: 0, requests: 0 });
    // Another company: nothing read or written, and no word that a row is there.
    expect(await see(other.userId, other.companyId)).toEqual({ left: 0, refunds: 0, events: 0, requests: 0 });
    const r = await one<{ id: string; request_key: string }>(`select id, request_key from refunds where credit_id = $1`, [credit]);
    const theirs = await reported(kit, other, other.c, 1_000);
    const account = await accountOf(kit, other, 'bank');
    const add = (o: Record<string, unknown>) => as(other.userId, async (q) => { await askSql(q, other.userId, theirs.credit, 100, { company_id: other.companyId, client_id: other.clientId, money_account_id: account, ...o }); throw new Error('went through'); }, other.companyId);
    // The same key in another company is another key.
    expect((await add({ request_key: r.request_key }))?.message).toBe('went through');
    const [real, none] = [await add({ credit_id: credit }), await add({ credit_id: randomUUID() })];
    expect(real).toEqual(none);
    expect(real?.code).toBe('23514');
    expect((await add({ company_id: co.companyId }))?.code).toMatch(/42501|23514/);
    expect(await sql(other.userId, `update refunds set state = 'withdrawn' where id = $1`, [r.id], other.companyId)).toBeNull(); // touches nothing
    expect((await one<{ state: string }>(`select state from refunds where id = $1`, [r.id])).state).toBe('asked');
  });
});
