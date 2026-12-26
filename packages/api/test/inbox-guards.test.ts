import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asApp, makeKit, refusal, type Kit, type member } from './gate2-kit.js';
import { company, confirm, customRole, held, invoice, team, type Co, type Held } from './inbox-kit.js';

// The payments inbox against plain SQL (migration 0053): run as the app's own database role, inside one
// company, as one person. Each refusal is a forgery somebody with a sign-in could try if the API were
// not in the way. The findings (F) and the review's musts (M) are those of the plan for G2-05.

type Mem = Awaited<ReturnType<typeof member>>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
let kit: Kit;
let co: Co;
let other: Co;
let acc: Mem;
let billing: Mem;
let viewer: Mem;
let editor: Mem;
let bank: string;
let mpesa: string;
const D = '2026-12-08';

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const as = (who: string | null, fn: (q: Q) => Promise<unknown>, companyId = co.companyId) => refusal(() => asApp(kit, companyId, who, fn as never));
const sql = (who: string | null, text: string, params: unknown[] = []) => as(who, (q) => q(text, params));
const typed = async (inv: string, amount: number, reference: string, extra: Record<string, unknown> = {}) => {
  const r = await co.c.post(`${co.base}/invoices/${inv}/receipts`, { date: D, channel: 'bank', amount, reference, requestKey: randomUUID(), ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { receiptId: string; arrivalId: string };
};
const DECIDED = `confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex')`;
const CONFIRM = `update arrivals set state = 'confirmed', client_id = $2, ${DECIDED} where id = $1`;
const ASIDE = `update arrivals set state = 'set_aside', set_aside_reason = $2, ${DECIDED} where id = $1`;
const SAME = `update arrivals set state = 'set_aside', set_aside_reason = 'duplicate_of', duplicate_of = $2, ${DECIDED} where id = $1`;

/** An entry and its lines, written by hand as the app's role. */
async function entry(q: Q, by: string, type: string, sourceId: string, lines: [string, number, number][], o: { doc?: string | null; date?: string; reversalOf?: string } = {}) {
  const id = randomUUID();
  await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, reversal_of) values ($1, $2, (select coalesce(max(seq), 0) + 1 from journal_entries), $3, 'by hand', $4, $5, $6, $7, $8)`,
    [id, co.companyId, o.date ?? D, type, sourceId, o.doc ?? null, by, o.reversalOf ?? null]);
  let n = 0;
  for (const [a, d, c] of lines) await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, $3, $4, $5, $6)`, [co.companyId, id, ++n, a, d, c]);
  return id;
}
interface Parts { cash: number; allocated?: number; receiptAmount?: number; wht?: number; whvat?: number; invoiceId: string; account?: string; entryDate?: string; lines?: [string, number, number][]; oldEntry?: string }
/** A receipt for an arrival, by hand: the entry, the receipt and its allocation. */
async function receiptFor(q: Q, by: string, arrival: string, p: Parts) {
  const id = randomUUID();
  const tax = (p.wht ?? 0) + (p.whvat ?? 0);
  const e = p.oldEntry ?? await entry(q, by, 'receipt', id, p.lines ?? [[p.account ?? '1010', p.cash, 0], ...(p.wht ? [['1145', p.wht, 0] as [string, number, number]] : []), ...(p.whvat ? [['1150', p.whvat, 0] as [string, number, number]] : []), ['1100', 0, p.cash + tax]], { doc: p.invoiceId, date: p.entryDate });
  await q(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, arrival_id)
           values ($1, $2, $3, $4, 'bank', 'X', $5, $6, $7, 'full', $8, $9, $10)`, [id, co.companyId, p.invoiceId, p.entryDate ?? D, p.receiptAmount ?? p.cash, p.wht ?? 0, p.whvat ?? 0, e, by, arrival]);
  await q(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, receipt_id, account_code, journal_entry_id) values ($1, $2, 'invoice', $3, $4, '1100', $5)`, [co.companyId, arrival, p.allocated ?? p.cash, id, e]);
  return { id, entry: e };
}
/** A payment typed by hand, by SQL, with its reference and evidence. */
async function arrivalByHand(q: Q, by: string, amount: number, clientId: string | null = co.clientId) {
  const id = randomUUID();
  await q(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, client_id, prepared_by, confirmed_by) values ($1, $2, $3, $4, $5, 'confirmed', 'hand', $6, $7, $7)`, [id, co.companyId, bank, amount, D, clientId, by]);
  await q(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) values ($1, $2, $3, $4, 'typed', $5)`, [co.companyId, id, `bank:${bank}`, `HAND${id.slice(0, 8).toUpperCase()}`, by]);
  await q(`insert into arrival_evidence (company_id, arrival_id, kind, rank, added_by) values ($1, $2, 'typed', 4, $3)`, [co.companyId, id, by]);
  return id;
}
async function creditFor(q: Q, by: string, arrival: string, amount: number, o: { account?: string; clientId?: string | null; oldEntry?: string; lines?: [string, number, number][]; date?: string } = {}) {
  const id = randomUUID();
  const e = o.oldEntry ?? await entry(q, by, 'other_receipt', id, o.lines ?? [[o.account ?? '1010', amount, 0], ['2025', 0, amount]], { date: o.date });
  await q(`insert into client_credits (id, company_id, client_id, channel, reference, amount_minor, journal_entry_id, arrival_id) values ($1, $2, $3, 'bank', 'X', $4, $5, $6)`, [id, co.companyId, o.clientId === undefined ? co.clientId : o.clientId, amount, e, arrival]);
  await q(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, credit_id, account_code, journal_entry_id) values ($1, $2, 'client_credit', $3, $4, '2025', $5)`, [co.companyId, arrival, amount, id, e]);
  return { id, entry: e };
}
async function useCredit(q: Q, by: string, credit: string, inv: string, amount: number, o: { wht?: number; date?: string; receiptAmount?: number; noUse?: boolean; twice?: boolean } = {}) {
  const id = randomUUID();
  const e = await entry(q, by, 'credit_applied', id, [['2025', amount, 0], ...(o.wht ? [['1145', o.wht, 0] as [string, number, number]] : []), ['1100', 0, amount + (o.wht ?? 0)]], { doc: inv, date: o.date ?? D });
  await q(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by) values ($1, $2, $3, $4, 'credit', $5, $6, 0, 'full', $7, $8)`,
    [id, co.companyId, inv, o.date ?? D, o.receiptAmount ?? amount, o.wht ?? 0, e, by]);
  if (!o.noUse) await q(`insert into client_credit_uses (company_id, credit_id, kind, receipt_id, amount_minor, journal_entry_id, created_by) values ($1, $2, 'applied', $3, $4, $5, $6)`, [co.companyId, credit, id, amount, e, by]);
}

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'));
  co = await company(kit, 'ian@guards.co.ke', 'Guards Ltd');
  other = await company(kit, 'boss@others.co.ke', 'Others Ltd');
  const join = team(kit, co, 'guards.co.ke');
  acc = await join('Accountant');
  billing = await join('Billing');
  viewer = await join('Viewer');
  await customRole(kit, co.companyId, 'Reverser', ['payments:view', 'payments:edit']);
  editor = await join('Reverser');
  const accounts = (await co.c.get(`${co.base}/money-accounts`)).body.items as { id: string; kind: string }[];
  bank = accounts.find((a) => a.kind === 'bank')!.id;
  mpesa = accounts.find((a) => a.kind === 'mpesa')!.id;
}, 60_000);
afterAll(async () => {
  await kit.close();
});

describe('the moves of an arrival', () => {
  let w: Held;
  let inv: { id: string; number: string };
  beforeAll(async () => {
    inv = await invoice(co, 100_000);
    w = await held(kit, co, inv.id, { said: 116_000 });
  });

  it('refuses every move without the decision it needs, for the owner too', async () => {
    const o = co.userId;
    const done = await typed((await invoice(co, 10_000)).id, 11_600, 'GMOVE1');
    for (const state of ['parked', 'awaiting_approval']) {
      expect((await sql(o, `update arrivals set state = $2, ${DECIDED} where id = $1`, [w.arrival, state]))?.code, state).toBe('P0027');
      expect((await sql(o, `update arrivals set state = $2 where id = $1`, [done.arrivalId, state]))?.code, state).toBe('P0027');
    }
    expect((await sql(o, `update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [w.arrival, o]))?.code).toBe('P0027');
    for (const state of ['to_confirm', 'set_aside']) expect((await sql(o, `update arrivals set state = $2 where id = $1`, [done.arrivalId, state]))?.code, state).toBe('P0027');
    expect((await sql(o, ASIDE, [w.arrival, 'before_opening_date']))?.message).toMatch(/opening balances/);
    // Confirmed with nothing posted: refused at commit. Without a key: at once.
    expect((await sql(o, CONFIRM, [w.arrival, co.clientId]))?.code).toBe('P0027');
    expect((await sql(o, `update arrivals set state = 'confirmed' where id = $1`, [w.arrival]))?.message).toMatch(/one-time key/);
    // Never with no person set, and nothing but the time of the row by system work.
    expect((await sql(null, CONFIRM, [w.arrival, co.clientId]))?.code).toBe('42501');
    expect((await sql(null, ASIDE, [w.arrival, 'test_payment']))?.code).toBe('42501');
    expect((await sql(null, `update arrivals set client_id = $2 where id = $1`, [w.arrival, co.clientId]))?.code).toBe('42501');
    expect(await sql(null, `update arrivals set updated_at = now() where id = $1`, [w.arrival])).toBeNull();
    expect((await one<{ s: string }>(`select state as s from arrivals where id = $1`, [w.arrival])).s).toBe('to_confirm');
  });

  it('M1: nobody without payments:create changes anything about one, its client above all', async () => {
    for (const m of [viewer, billing, editor]) {
      expect((await sql(m.id, `update arrivals set client_id = $2 where id = $1`, [w.arrival, co.otherClientId]))?.code).toBe('42501');
      expect((await sql(m.id, `update arrivals set updated_at = now() where id = $1`, [w.arrival]))?.code).toBe('42501');
      expect((await sql(m.id, ASIDE, [w.arrival, 'provider_says_not_paid']))?.code).toBe('42501');
    }
    // With it, a client is named only in the move that confirms.
    expect((await sql(acc.id, `update arrivals set client_id = $2 where id = $1`, [w.arrival, co.clientId]))?.code).toBe('P0027');
    for (const [col, v] of [['confirmed_by', acc.id], ['set_aside_by', acc.id], ['duplicate_of', w.arrival], ['confirm_key', randomUUID()]] as const) {
      expect((await sql(acc.id, `update arrivals set ${col} = $2 where id = $1`, [w.arrival, v]))?.code, col).toBe('P0027');
    }
  });

  it('who and when are the database’s, whatever is sent; an AI agent decides nothing', async () => {
    const t = await held(kit, co, inv.id, { reason: 'paid but not confirmed in time', said: 5_000 });
    expect(await sql(acc.id, `update arrivals set state = 'set_aside', set_aside_reason = 'provider_says_not_paid', set_aside_by = $2, set_aside_at = '2020-01-01', ${DECIDED} where id = $1`, [t.arrival, co.userId])).toBeNull();
    expect(await one(`select set_aside_by, set_aside_at > now() - interval '1 minute' as recent from arrivals where id = $1`, [t.arrival])).toEqual({ set_aside_by: acc.id, recent: true });
    // And it stays there in this part.
    for (const state of ['to_confirm', 'confirmed', 'reversed']) expect((await sql(co.userId, `update arrivals set state = $2, set_aside_reason = null, set_aside_by = null, set_aside_at = null, reversed_by = case when $2 = 'reversed' then $3::uuid end, reversed_at = case when $2 = 'reversed' then now() end where id = $1`, [t.arrival, state, co.userId]))?.code, state).toBe('P0027');
    await kit.pg.query(`update users set is_agent = true, email = replace(email, '@', '+') || '@agents.invalid' where id = $1`, [acc.id]);
    expect((await sql(acc.id, ASIDE, [w.arrival, 'provider_says_not_paid']))?.message).toMatch(/a person decides|does not allow changing this|writes nothing in a person's place/); // an agent holds no grant but view (0065), so whichever asks first
    await kit.pg.query(`update users set is_agent = false, email = replace(replace(email, '@agents.invalid', ''), '+', '@') where id = $1`, [acc.id]);
  });

  it('sets aside only what the reason is true of', async () => {
    expect((await sql(acc.id, ASIDE, [w.arrival, 'test_payment']))?.code).toBe('P0027');
    expect((await sql(acc.id, ASIDE, [w.arrival, 'provider_says_not_paid']))?.code).toBe('P0027');
    // Not confirmed, but M-Pesa's own query said paid: that is the provider's word.
    const q = await held(kit, co, inv.id, { asked: 7_000, detail: { reason: 'paid but not confirmed in time', queryResult: '0' } });
    expect((await sql(acc.id, ASIDE, [q.arrival, 'provider_says_not_paid']))?.message).toMatch(/confirmed this money/);
    const t = await held(kit, co, inv.id, { provider: 'paystack', detail: { paystack: { currency: 'KES', amount: 9_000, domain: 'test', expectedDomain: 'live' } } });
    await customRole(kit, co.companyId, 'Cashier', ['payments:view', 'payments:create']);
    const cashier = await team(kit, co, 'guards.co.ke')('Cashier');
    expect((await sql(cashier.id, ASIDE, [t.arrival, 'test_payment']))?.code).toBe('42501');
    expect((await sql(acc.id, CONFIRM, [t.arrival, co.clientId]))?.message).toMatch(/test payment/);
    expect(await sql(acc.id, ASIDE, [t.arrival, 'test_payment'])).toBeNull();
  });

  it('system work makes a waiting payment only as its provider told it, and a person makes none', async () => {
    const h = await held(kit, co, inv.id, { said: 30_000, arrive: false });
    const make = (o: Record<string, unknown>, who: string | null = null) => {
      const row: Record<string, unknown> = { id: randomUUID(), company_id: co.companyId, money_account_id: mpesa, amount_minor: 30_000, arrived_on: D, state: 'to_confirm', origin: 'mpesa', attempt_id: h.attempt, review_case: 'amount_differs', ...o };
      return sql(who, `insert into arrivals (${Object.keys(row).join(', ')}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
    };
    for (const o of [{ amount_minor: 29_999 }, { review_case: 'could_not_post' }, { client_id: co.clientId }, { origin: 'paystack' }, { review_case: null }, { attempt_id: null }]) expect((await make(o))?.code, JSON.stringify(o)).toBe('P0027');
    expect((await make({}, acc.id))?.code).toBe('42501');
    expect((await make({ state: 'confirmed' }))?.code).toBe('42501');
    expect(await make({})).toBeNull();
    expect((await make({}))?.code).toBe('23505'); // one arrival for each attempt
  });
});

describe('the same payment, by SQL', () => {
  it('holds every condition: account, amount, client, days, who reported it, and one at most', async () => {
    const inv = await invoice(co, 500_000);
    const pay = (reference: string, o: Record<string, unknown> = {}) => typed(inv.id, 10_000, reference, { channel: 'mpesa', ...o });
    const t = await pay('GSAMEAAA1');
    const make = (o: Parameters<typeof held>[3] = {}) => held(kit, co, inv.id, { said: 10_000, ...o });
    const s = await make();
    const otherAmount = await typed(inv.id, 10_100, 'GSAMEAAA2', { channel: 'mpesa' });
    const otherAccount = await typed(inv.id, 10_000, 'GSAMEAAA3');
    const otherDay = await pay('GSAMEAAA4', { date: '2026-12-01' });
    const theirInvoice = await invoice(co, 50_000, { clientId: co.otherClientId });
    const otherClient = await typed(theirInvoice.id, 10_000, 'GSAMEAAA5', { channel: 'mpesa' });
    for (const [what, target] of Object.entries({ otherAmount, otherAccount, otherClient })) expect((await sql(acc.id, SAME, [s.arrival, target.arrivalId]))?.code, what).toBe('P0027');
    const farther = await make({ paidOn: '2026-12-09' });
    expect((await sql(acc.id, SAME, [farther.arrival, otherDay.arrivalId]))?.code).toBe('P0027');
    expect((await sql(acc.id, SAME, [s.arrival, s.arrival]))?.code).toBe('P0027');
    expect((await sql(billing.id, SAME, [s.arrival, t.arrivalId]))?.code).toBe('42501');
    expect(await sql(acc.id, SAME, [s.arrival, t.arrivalId])).toBeNull();
    // A second real payment is not folded into it, and there are no chains.
    const s2 = await make();
    expect((await sql(acc.id, SAME, [s2.arrival, t.arrivalId]))?.message).toMatch(/not this one/);
    expect((await sql(acc.id, SAME, [s2.arrival, s.arrival]))?.code).toBe('P0027');
    // S7: having taken it in, the typed payment neither shrinks, grows nor reverses.
    for (const by of ['+ 1', '- 1']) expect((await sql(co.userId, `update arrivals set amount_minor = amount_minor ${by} where id = $1`, [t.arrivalId]))?.message, by).toMatch(/keeps its amount/);
    expect((await sql(co.userId, `update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [t.arrivalId, co.userId]))?.message).toMatch(/never reversed away/);
    expect((await co.c.post(`${co.base}/invoices/${theirInvoice.id}/receipts`, { date: D, channel: 'mpesa', amount: 500, reference: 'GSAMEAAA1', requestKey: randomUUID(), sameTransfer: true })).status).toBe(409);
  });

  it('beside a live payment with its reference it is never confirmed, and only that one can be the same', async () => {
    const inv = await invoice(co, 300_000);
    const t = await typed(inv.id, 20_000, 'GCLASH0001', { channel: 'mpesa' });
    const twin = await typed(inv.id, 20_000, 'GCLASH0002', { channel: 'mpesa' });
    const s = await held(kit, co, inv.id, { said: 20_000, code: 'GCLASH0001' });
    expect((await as(acc.id, async (q) => {
      await q(CONFIRM, [s.arrival, co.clientId]);
    }))?.message).toMatch(/already in the books/);
    expect((await sql(acc.id, SAME, [s.arrival, twin.arrivalId]))?.message).toMatch(/holds this one/);
    expect(await sql(acc.id, SAME, [s.arrival, t.arrivalId])).toBeNull();
  });
});

describe('references', () => {
  it('M3: one is let go only as its payment is reversed', async () => {
    const inv = await invoice(co, 300_000);
    const waiting = await held(kit, co, inv.id, { said: 11_000 });
    const confirmed = await held(kit, co, inv.id, { said: 12_000 });
    expect((await confirm(acc.c, co.base, confirmed.arrival, { outcome: 'client_credit' })).done.status).toBe(201);
    const aside = await held(kit, co, inv.id, { reason: 'paid but not confirmed in time', said: 13_000 });
    await sql(acc.id, ASIDE, [aside.arrival, 'provider_says_not_paid']);
    const plain = await typed(inv.id, 14_000, 'GREF0001');
    for (const [what, id] of Object.entries({ waiting: waiting.arrival, confirmed: confirmed.arrival, aside: aside.arrival, plain: plain.arrivalId })) {
      expect((await sql(co.userId, `update arrival_refs set released_at = now(), released_by = $2 where arrival_id = $1`, [id, co.userId]))?.message, what).toMatch(/only as its payment is reversed/);
    }
  });

  it('a person adds only a reference they typed, to a payment they record now', async () => {
    const inv = await invoice(co, 300_000);
    const w = await held(kit, co, inv.id, { said: 11_000 });
    const t = await typed(inv.id, 14_000, 'GREF0002');
    const add = (who: string, arrival: string, kind: string) => sql(who, `insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) values ($1, $2, 'mpesa', 'GSQUAT0001', $3, $4)`, [co.companyId, arrival, kind, who]);
    for (const arrival of [w.arrival, t.arrivalId]) for (const who of [acc.id, co.userId]) expect((await add(who, arrival, 'typed'))?.code).toBe('42501');
    expect((await add(co.userId, w.arrival, 'mpesa_code'))?.code).toBe('42501');
    // Nor a provider's word.
    expect((await sql(co.userId, `insert into arrival_evidence (company_id, arrival_id, kind, rank, attempt_id, added_by) values ($1, $2, 'provider', 1, $3, $4)`, [co.companyId, w.arrival, w.attempt, co.userId]))?.code).toBe('42501');
  });

  it('M4: a payment reversed by SQL must let go of its reference and hand it to the one waiting', async () => {
    const inv = await invoice(co, 300_000);
    const t = await typed(inv.id, 20_000, 'GHAND00001', { channel: 'mpesa' });
    await held(kit, co, inv.id, { said: 25_000, code: 'GHAND00001' });
    const r = await one<{ entry: string }>(`select journal_entry_id as entry from receipts where id = $1`, [t.receiptId]);
    const take = (o: { release: boolean }) => as(editor.id, async (q) => {
      const e = await entry(q, editor.id, 'reversal', t.receiptId, [['1020', 0, 20_000], ['1100', 20_000, 0]], { doc: inv.id, reversalOf: r.entry });
      await q(`update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = 'By hand', reversal_entry_id = $3 where id = $1`, [t.receiptId, editor.id, e]);
      await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where receipt_id = $1`, [t.receiptId, e]);
      await q(`update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [t.arrivalId, editor.id]);
      if (o.release) await q(`update arrival_refs set released_at = now(), released_by = $2 where arrival_id = $1`, [t.arrivalId, editor.id]);
    });
    expect((await take({ release: false }))?.message).toMatch(/lets go of its references/);
    expect((await take({ release: true }))?.message).toMatch(/goes to the payment waiting/);
    // The API does both, for someone who may only reverse.
    expect((await editor.c.post(`${co.base}/receipts/${t.receiptId}/reversal`, { reason: 'Wrong amount' })).status).toBe(201);
  });
});

/** An entry that isn't written now: refused by this part's check at commit (0053), and before it by the table's own guard (0058). */
const NOT_NOW = /posted as it is decided|recorded with the journal entry that records it, written now/;

describe('what a payment was for is posted, now, for the same amounts', () => {
  let inv: { id: string; gross: number };
  let old: string;
  beforeAll(async () => {
    inv = await invoice(co, 1_000_000);
    old = (await one<{ e: string }>(`select journal_entry_id as e from receipts where id = $1`, [(await typed(inv.id, 5_000, 'GOLD0001')).receiptId])).e;
  });
  const pay = (p: Omit<Parts, 'invoiceId'> & { invoiceId?: string }, who = acc.id) => as(who, async (q) => {
    const a = await arrivalByHand(q, who, p.allocated ?? p.cash);
    await receiptFor(q, who, a, { invoiceId: inv.id, ...p });
  });

  it('takes the honest one, and refuses each forged part of it', async () => {
    expect(await pay({ cash: 10_000 })).toBeNull();
    // F-c: a receipt for more than its share.
    expect((await pay({ cash: 10_000, receiptAmount: 900_000 }))?.code).toMatch(/P0027|23514/);
    // F-e: an allocation, and a receipt, on an entry written long ago.
    expect((await pay({ cash: 5_000, oldEntry: old }))?.message).toMatch(NOT_NOW);
    // A day that isn't the payment's.
    expect((await pay({ cash: 10_000, entryDate: '2026-12-09' }))?.message).toMatch(/on the day it arrived/);
    // M10: the debt left standing, and client credits credited in its place.
    expect((await pay({ cash: 10_000, lines: [['1010', 10_000, 0], ['2025', 0, 10_000]] }))?.message).toMatch(/one amount/);
    // Without the grant.
    expect((await pay({ cash: 10_000 }, billing.id))?.code).toBe('42501');
    // Any other use of money waits for its part.
    expect((await as(acc.id, async (q) => {
      const a = await arrivalByHand(q, acc.id, 10_000);
      const e = await entry(q, acc.id, 'other_receipt', randomUUID(), [['1010', 10_000, 0], ['4590', 0, 10_000]]);
      await q(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, account_code, journal_entry_id) values ($1, $2, 'other', 10000, '4590', $3)`, [co.companyId, a, e]);
    }))?.code).toMatch(/P0027|42501|23514/);
  });

  it('checks again whatever is written after the checks were made to run early', async () => {
    const r = await as(acc.id, async (q) => {
      const a = await arrivalByHand(q, acc.id, 10_000);
      await receiptFor(q, acc.id, a, { cash: 10_000, invoiceId: inv.id });
      await q(`set constraints all immediate`);
      await q(`set constraints all deferred`);
      await q(`update arrivals set amount_minor = 15000 where id = $1`, [a]);
      const second = await invoice2;
      const id = randomUUID();
      await q(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, arrival_id) values ($1, $2, $3, $4, 'bank', 'X', 5000, 0, 0, 'full', $5, $6, $7)`, [id, co.companyId, second, D, old, acc.id, a]);
      await q(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, receipt_id, account_code, journal_entry_id) values ($1, $2, 'invoice', 5000, $3, '1100', $4)`, [co.companyId, a, id, old]);
    });
    expect(r?.message).toMatch(NOT_NOW);
  });
  let invoice2: Promise<string>;
  beforeAll(() => {
    invoice2 = invoice(co, 50_000).then((i) => i.id);
    return invoice2;
  });

  it('F-b: a receipt "from credit" with no credit, and M9: made-up tax, mark nothing as paid', async () => {
    const small = await invoice(co, 100_000);
    const base = (o: { entry: string; channel: string }) => [randomUUID(), co.companyId, small.id, D, o.channel, 116_000, o.entry, acc.id];
    expect((await sql(acc.id, `insert into receipts (id, company_id, invoice_id, receipt_date, channel, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by) values ($1, $2, $3, $4, $5, $6, 0, 0, 'full', $7, $8)`, base({ entry: old, channel: 'credit' })))?.message).toMatch(new RegExp(`a credit the client had|${NOT_NOW.source}`));
    // The same on an entry written now, so what refuses it is this part's own check of the receipt (0053).
    expect((await as(acc.id, async (q) => {
      await useCredit(q, acc.id, randomUUID(), small.id, 116_000, { noUse: true });
      await q('set constraints receipts_backed immediate');
    }))?.message).toMatch(/a credit the client had/);
    // KES 1 of money, and the rest of the invoice "kept back as tax".
    expect((await pay({ cash: 100, wht: 115_900, invoiceId: small.id }))?.message).toMatch(/not tax/);
    expect((await pay({ cash: 95_000, wht: 5_000, whvat: 16_000, invoiceId: small.id }))).toBeNull();
    const again = await invoice(co, 100_000);
    expect((await pay({ cash: 94_900, wht: 5_000, whvat: 16_100, invoiceId: again.id }))?.message).toMatch(/not tax/); // more than its VAT
    expect((await pay({ cash: 95_900, wht: 20_100, invoiceId: again.id }))).toBeNull(); // the ceiling, and KES 1
    const third = await invoice(co, 100_000);
    expect((await pay({ cash: 95_800, wht: 20_200, invoiceId: third.id }))?.message).toMatch(/not tax/);
    expect((await pay({ cash: 50_000, wht: 5_000, invoiceId: third.id }))?.message).toMatch(/not tax/); // a part payment with tax
    const exempt = await invoice(co, 100_000, { vat: 'exempt' });
    expect((await pay({ cash: 98_000, whvat: 2_000, invoiceId: exempt.id }))?.message).toMatch(/not tax/);
  });

  it('settles no invoice beyond its total, and none in another currency', async () => {
    const small = await invoice(co, 10_000);
    expect((await pay({ cash: 11_701, invoiceId: small.id }))?.message).toMatch(/beyond its total/);
    expect(await pay({ cash: 11_600, invoiceId: small.id })).toBeNull();
    expect((await pay({ cash: 1_000, invoiceId: small.id }))?.message).toMatch(/beyond its total/);
    const usd = await invoice(co, 10_000);
    await kit.pg.query(`update invoices set currency = 'USD' where id = $1`, [usd.id]);
    expect((await pay({ cash: 1_000, invoiceId: usd.id }))?.message).toMatch(/Kenya shillings/);
  });

  it('M5: money from one client’s link is confirmed for that client, in the confirmer’s name', async () => {
    const theirs = await invoice(co, 100_000, { clientId: co.otherClientId });
    const h = await held(kit, co, inv.id, { said: 10_000 });
    const go = (clientId: string, invoiceId: string) => as(acc.id, async (q) => {
      await q(CONFIRM, [h.arrival, clientId]);
      await receiptFor(q, acc.id, h.arrival, { cash: 10_000, invoiceId, account: '1020' });
    });
    expect((await go(co.otherClientId, theirs.id))?.message).toMatch(/paid by another client/);
    expect((await go(co.clientId, theirs.id))?.message).toMatch(/for one client/);
    expect(await go(co.clientId, inv.id)).toBeNull();
    // What the provider didn't confirm needs somebody's own word, written now.
    const doubt = await held(kit, co, inv.id, { reason: 'callback and status query disagree', said: 10_000 });
    const confirmDoubt = (say: boolean) => as(acc.id, async (q) => {
      await q(CONFIRM, [doubt.arrival, co.clientId]);
      if (say) await q(`insert into arrival_evidence (company_id, arrival_id, kind, rank, added_by) values ($1, $2, 'typed', 4, $3)`, [co.companyId, doubt.arrival, acc.id]);
      await receiptFor(q, acc.id, doubt.arrival, { cash: 10_000, invoiceId: inv.id, account: '1020' });
    });
    expect((await confirmDoubt(false))?.message).toMatch(/someone who checked it/);
    expect(await confirmDoubt(true)).toBeNull();
  });
});

describe('credits', () => {
  it('F-a: a credit rests on money that arrived now, in the maker’s name, for a client of this company', async () => {
    const inv = await invoice(co, 100_000);
    const paid = await typed(inv.id, 5_000, 'GCRED001');
    const old = (await one<{ e: string }>(`select journal_entry_id as e from receipts where id = $1`, [paid.receiptId])).e;
    const row = (who: string | null, o: Record<string, unknown> = {}) => {
      const r: Record<string, unknown> = { id: randomUUID(), company_id: co.companyId, client_id: co.clientId, channel: 'bank', amount_minor: 900_000, journal_entry_id: old, arrival_id: paid.arrivalId, ...o };
      return sql(who, `insert into client_credits (${Object.keys(r).join(', ')}) values (${Object.keys(r).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(r));
    };
    expect((await row(viewer.id))?.code).toBe('42501');
    expect((await row(acc.id))?.message).toMatch(/a share of money that arrived|A credit is recorded with the payment it came from/);
    expect((await row(null))?.code).toBe('42501');
    expect((await row(acc.id, { client_id: null }))?.code).toBe('23514');
    const make = (o: Parameters<typeof creditFor>[4] = {}, amount = 10_000) => as(acc.id, async (q) => {
      await creditFor(q, acc.id, await arrivalByHand(q, acc.id, 10_000), amount, o);
    });
    expect(await make()).toBeNull();
    expect((await make({ oldEntry: old }))?.code).toBe('23514');
    expect((await make({}, 9_000))?.code).toBe('P0027'); // a part with no place
    expect((await make({ lines: [['1010', 10_000, 0], ['2025', 0, 9_000], ['4590', 0, 1_000]] }))?.code).toMatch(/P0027|23514/);
    expect((await make({ lines: [['6100', 10_000, 0], ['2025', 0, 10_000]] }))?.code).toBe('23514');
    expect((await make({ clientId: other.clientId }))?.code).toBe('23503');
    await kit.pg.query(`update clients set archived_at = now() where id = $1`, [co.otherClientId]);
    expect((await make({ clientId: co.otherClientId }))?.message).toMatch(/archived/); // S3: typed by hand
    await kit.pg.query(`update clients set archived_at = null where id = $1`, [co.otherClientId]);
  });

  it('M11, M12: used only as it is made, on its client’s own invoice, never beyond itself, and with tax only when all of it goes', async () => {
    const inv = await invoice(co, 100_000);
    const theirs = await invoice(co, 100_000, { clientId: co.otherClientId });
    const flow = (amount: number, uses: Parameters<typeof useCredit>[4] & { amount: number; invoiceId?: string }, twice = false) => as(acc.id, async (q) => {
      const c = await creditFor(q, acc.id, await arrivalByHand(q, acc.id, amount), amount);
      await useCredit(q, acc.id, c.id, uses.invoiceId ?? inv.id, uses.amount, uses);
      if (twice) await useCredit(q, acc.id, c.id, inv.id, uses.amount);
    });
    expect((await flow(20_000, { amount: 20_100 }))?.message).toMatch(/more than is left/);
    expect((await flow(20_000, { amount: 15_000 }, true))?.message).toMatch(/more than is left/);
    expect((await flow(20_000, { amount: 10_000, invoiceId: theirs.id }))?.message).toMatch(/its own client/);
    expect((await flow(20_000, { amount: 10_000, receiptAmount: 11_000 }))?.code).toBe('23514');
    expect((await flow(20_000, { amount: 10_000, noUse: true }))?.code).toBe('23514');
    expect((await flow(20_000, { amount: 10_000, date: '2026-12-07' }))?.code).toBe('23514');
    // An arrival of 200,000 against an invoice of 116,000 books no tax; the whole of 111,000 may.
    expect((await flow(200_000, { amount: 111_000, wht: 5_000 }))?.message).toMatch(/only when the whole payment/);
    expect(await flow(111_000, { amount: 111_000, wht: 5_000 })).toBeNull();
    const usd = await invoice(co, 100_000);
    await kit.pg.query(`update invoices set currency = 'USD' where id = $1`, [usd.id]);
    expect((await flow(20_000, { amount: 10_000, invoiceId: usd.id }))?.message).toMatch(/Kenya shillings/);
    // One made earlier, or by someone else, or an old one with no client: not in this part.
    const h = await held(kit, co, inv.id, { said: 30_000 });
    await confirm(acc.c, co.base, h.arrival, { outcome: 'client_credit' });
    const credit = (await one<{ id: string }>(`select id from client_credits where arrival_id = $1`, [h.arrival])).id;
    const next = await invoice(co, 100_000);
    for (const who of [acc.id, co.userId]) expect((await as(who, (q) => useCredit(q, who, credit, next.id, 10_000)))?.message).toMatch(/not open yet/);
    expect((await as(viewer.id, (q) => useCredit(q, viewer.id, credit, next.id, 10_000)))?.code).toBe('42501');
  });

  it('M2: a share is taken back only by its own entry’s reversal, and money held as credit only with its whole payment', async () => {
    const inv = await invoice(co, 100_000);
    const paid = await typed(inv.id, 5_000, 'GBACK001');
    const old = (await one<{ e: string }>(`select id as e from journal_entries where company_id = $1 and source_type = 'invoice' limit 1`, [co.companyId])).e;
    const back = (receipt: string, e: string) => sql(co.userId, `update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where receipt_id = $1`, [receipt, e]);
    expect((await back(paid.receiptId, old))?.code).toBe('P0027');
    // Everything else done as a reversal does it, but naming an entry that reverses nothing of it: the
    // money's record would be gone, and its reference free, with its entry still in the books.
    expect((await as(co.userId, async (q) => {
      await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where receipt_id = $1`, [paid.receiptId, old]);
      await q(`update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [paid.arrivalId, co.userId]);
      await q(`update arrival_refs set released_at = now(), released_by = $2 where arrival_id = $1`, [paid.arrivalId, co.userId]);
    }))?.message).toMatch(/reversal of its own entry/);
    const over = await typed((await invoice(co, 10_000)).id, 20_000, 'GBACK002', { rest: 'client_credit' });
    const c = await one<{ id: string; e: string }>(`select id, journal_entry_id as e from client_credits where arrival_id = $1`, [over.arrivalId]);
    expect((await sql(co.userId, `update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where credit_id = $1`, [c.id, old]))?.code).toBe('P0027');
    // Even with an entry that mirrors it: a credit comes back only with the whole payment (0060).
    expect((await as(co.userId, async (q) => {
      const e = await entry(q, co.userId, 'reversal', c.id, [['1010', 0, 8_400], ['2025', 8_400, 0]], { reversalOf: c.e });
      await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where credit_id = $1`, [c.id, e]);
    }))?.code).toMatch(/P0027|42501/);
    expect((await sql(co.userId, `update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [over.arrivalId, co.userId]))?.code).toBe('P0027');
    expect((await sql(co.userId, `update arrivals set amount_minor = amount_minor - 1 where id = $1`, [over.arrivalId]))?.message).toMatch(/held as the client/);
  });
});

describe('what the review of 7f00992 proved open', () => {
  /** The review's probe D: take a payment's receipt back and give its money to this invoice instead. */
  const move = (arrival: string, to: string, o: { credit?: string } = {}) => as(co.userId, async (q) => {
    const rec = (await q(`select id, journal_entry_id as e, invoice_id as inv, amount_minor::int as amount from receipts where arrival_id = $1 and reversed_at is null`, [arrival])).rows[0] as { id: string; e: string; inv: string; amount: number };
    const rev = await entry(q, co.userId, 'reversal', rec.id, [], { doc: rec.inv, reversalOf: rec.e });
    await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, division, client, project, service, person, cost_centre)
             select company_id, $1, line_no, account_code, credit_minor, debit_minor, division, client, project, service, person, cost_centre from journal_lines where entry_id = $2`, [rev, rec.e]);
    await q(`update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = 'moved', reversal_entry_id = $3 where id = $1`, [rec.id, co.userId, rev]);
    await q(`update arrival_allocations set reversed_at = now(), reversed_by_entry = $2 where receipt_id = $1`, [rec.id, rev]);
    const account = (await q(`select m.ledger_account as a from arrivals x join money_accounts m on m.id = x.money_account_id where x.id = $1`, [arrival])).rows[0]!.a as string;
    if (o.credit) await creditFor(q, co.userId, arrival, rec.amount, { account, clientId: o.credit });
    else await receiptFor(q, co.userId, arrival, { cash: rec.amount, invoiceId: to, account });
  });

  it('H1: money a provider confirmed stays where it was put: no other client, no other invoice, no credit', async () => {
    const [inv, mine, theirs] = [await invoice(co, 100_000), await invoice(co, 100_000), await invoice(co, 100_000, { clientId: co.otherClientId })];
    const w = await held(kit, co, inv.id, { said: 116_000 });
    expect((await confirm(co.c, co.base, w.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    for (const to of [theirs.id, mine.id]) expect(await move(w.arrival, to), to).toMatchObject({ code: 'P0027' });
    expect(await move(w.arrival, inv.id, { credit: co.otherClientId })).toMatchObject({ code: 'P0027' });
    expect(await one(`select count(*)::int as n from receipts r where r.arrival_id = $1`, [w.arrival])).toEqual({ n: 1 });
    // The two rules stand alone: with the one that keeps it from being taken back out of the way, its new share is still refused.
    await kit.pg.exec('alter table arrival_allocations disable trigger arrival_allocations_taken_back');
    try {
      expect(await move(w.arrival, theirs.id)).toMatchObject({ code: 'P0027', message: expect.stringContaining('another client') });
      expect(await move(w.arrival, inv.id, { credit: co.otherClientId })).toMatchObject({ code: 'P0027', message: expect.stringContaining('another client') });
    } finally {
      await kit.pg.exec('alter table arrival_allocations enable trigger arrival_allocations_taken_back');
    }
    // A payment typed by hand that the provider has reported since is held as fast.
    const t = await co.c.post(`${co.base}/invoices/${mine.id}/receipts`, { date: D, channel: 'mpesa', amount: 116_000, reference: 'SKH1TYPED1', requestKey: randomUUID() });
    const twin = await held(kit, co, mine.id, { reason: 'already recorded', asked: 116_000, code: 'SKH1TYPED1' });
    expect((await confirm(co.c, co.base, twin.arrival, { outcome: 'same_payment' })).done.status).toBe(201);
    expect(await move(t.body.arrivalId, theirs.id)).toMatchObject({ code: 'P0027' });
  });

  it('H1: nor can the share of another client be written as it is confirmed', async () => {
    const [inv, theirs] = [await invoice(co, 100_000), await invoice(co, 100_000, { clientId: co.otherClientId })];
    for (const client of [co.clientId, co.otherClientId]) {
      const w = await held(kit, co, inv.id, { said: 116_000 });
      const r = await as(co.userId, async (q) => {
        await q(CONFIRM, [w.arrival, client]);
        await receiptFor(q, co.userId, w.arrival, { cash: 116_000, invoiceId: theirs.id, account: '1020' });
      });
      expect(r).toMatchObject({ code: 'P0027', message: expect.stringMatching(/another client|one client/) });
    }
  });

  it('M1: a provider’s code is one payment under any way of paying, by SQL', async () => {
    const inv = await invoice(co, 100_000);
    const w = await held(kit, co, inv.id, { said: 116_000 });
    const add = (scope: string) => as(co.userId, async (q) => {
      const id = randomUUID();
      await q(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, client_id, prepared_by, confirmed_by) values ($1, $2, $3, 116000, $4, 'confirmed', 'hand', $5, $6, $6)`, [id, co.companyId, bank, D, co.clientId, co.userId]);
      await q(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) values ($1, $2, $3, $4, 'typed', $5)`, [co.companyId, id, scope, w.reference, co.userId]);
    });
    for (const scope of [`bank:${bank}`, 'paystack', 'wise', 'mpesa']) expect((await add(scope))?.code, scope).toBe('23505');
    // One that was in the books already under another way, from before: the waiting payment can't be confirmed beside it.
    const old = await typed((await invoice(co, 100_000)).id, 1_000, 'GOLDER0001');
    await kit.pg.query(`update arrival_refs set reference = $2 where arrival_id = $1`, [old.arrivalId, w.reference]);
    const r = await as(co.userId, async (q) => {
      await q(CONFIRM, [w.arrival, co.clientId]);
      await receiptFor(q, co.userId, w.arrival, { cash: 116_000, invoiceId: inv.id, account: '1020' });
    });
    expect(r).toMatchObject({ code: 'P0027', message: expect.stringContaining('already in the books') });
  });

  it('M3: a credit counts as used only by paying an invoice with it', async () => {
    const inv = await invoice(co, 100_000);
    const paid = await typed(inv.id, 5_000, 'GUSED0001');
    const old = (await one<{ e: string }>(`select journal_entry_id as e from receipts where id = $1`, [paid.receiptId])).e;
    const use = (receipt: string, amount: number, e: string) => as(co.userId, async (q) => {
      const a = await arrivalByHand(q, co.userId, 50_000);
      const c = await creditFor(q, co.userId, a, 50_000);
      await q(`insert into client_credit_uses (company_id, credit_id, kind, receipt_id, amount_minor, journal_entry_id, created_by) values ($1, $2, 'applied', $3, $4, $5, $6)`, [co.companyId, c.id, receipt, amount, e, co.userId]);
    });
    expect(await use(paid.receiptId, 50_000, old)).toMatchObject({ code: '23514', message: expect.stringContaining('by paying an invoice') });
    expect((await use(paid.receiptId, 5_000, old))?.code).toBe('23514');
    // The honest one, for the same money.
    expect(await as(co.userId, async (q) => {
      const a = await arrivalByHand(q, co.userId, 50_000);
      await useCredit(q, co.userId, (await creditFor(q, co.userId, a, 50_000)).id, inv.id, 50_000);
    })).toBeNull();
  });
});

describe('attempts, evidence and the tables themselves', () => {
  it('F-h, M8: a held payment is closed only with what closes it', async () => {
    const inv = await invoice(co, 100_000);
    const [w, bare] = [await held(kit, co, inv.id, { said: 10_000 }), await held(kit, co, inv.id, { provider: 'paystack', detail: { paystack: { currency: 'USD', amount: 900 } } })];
    const set = (who: string, id: string, status: string, extra = '') => sql(who, `update payment_attempts set status = '${status}'${extra} where id = $1`, [id]);
    for (const id of [w.attempt, bare.attempt]) {
      for (const status of ['resolved', 'dismissed']) {
        expect((await set(viewer.id, id, status))?.code).toBe('42501');
        expect((await set(acc.id, id, status))?.code, status).toBe('23514');
      }
      expect((await set(co.userId, id, 'succeeded'))?.code).toBe('42501');
      expect((await set(co.userId, id, 'needs_review', `, detail = '{}'::jsonb`))?.code).toBe('42501');
    }
    // A receipt of long ago, or for another invoice, closes nothing; nor does a reason of one's own.
    const mine = await typed(inv.id, 1_000, 'GATT0001');
    const elsewhere = await typed((await invoice(co, 10_000)).id, 1_000, 'GATT0002');
    for (const who of [acc.id, co.userId]) for (const r of [mine, elsewhere]) expect((await set(who, bare.attempt, 'resolved', `, receipt_id = '${r.receiptId}'`))?.code).toBe('23514'); // the owner typed both, earlier
    expect((await set(acc.id, bare.attempt, 'dismissed', `, detail = detail || '{"dismissed":"looks odd"}'::jsonb`))?.code).toBe('23514');
    const dismiss = (id: string, reason: string) => set(acc.id, id, 'dismissed', `, detail = detail || '{"dismissed":"${reason}"}'::jsonb`);
    // Review of 7f00992, M2: money the provider confirmed is no test and was paid, with no arrival too.
    const known = await held(kit, co, inv.id, { reason: 'could not be posted', asked: 116_000, arrive: false });
    const foreignTest = await held(kit, co, inv.id, { provider: 'paystack', detail: { paystack: { currency: 'USD', amount: 900, domain: 'test' } } });
    const unsaid = await held(kit, co, inv.id, { reason: 'callback and status query disagree' });
    for (const id of [bare.attempt, known.attempt]) for (const reason of ['test_payment', 'provider_says_not_paid']) expect((await dismiss(id, reason))?.code, reason).toBe('23514');
    expect((await dismiss(foreignTest.attempt, 'provider_says_not_paid'))?.code).toBe('23514');
    // One whose amount is known gets its arrival first, whatever the reason.
    const said = await held(kit, co, inv.id, { reason: 'callback and status query disagree', said: 5_000, arrive: false });
    expect((await dismiss(said.attempt, 'provider_says_not_paid'))?.code).toBe('23514');
    expect((await dismiss(unsaid.attempt, 'test_payment'))?.code).toBe('23514');
    // L1: nor can what the provider said be rewritten on the way.
    expect((await set(acc.id, unsaid.attempt, 'dismissed', `, detail = '{"dismissed":"provider_says_not_paid"}'::jsonb`))?.code).toBe('42501');
    expect((await set(acc.id, bare.attempt, 'dismissed', `, detail = '{"dismissed":"test_payment","paystack":{"currency":"USD","amount":900,"domain":"test"}}'::jsonb`))?.code).toBe('42501');
    expect(await dismiss(foreignTest.attempt, 'test_payment')).toBeNull();
    expect(await dismiss(unsaid.attempt, 'provider_says_not_paid')).toBeNull();
    // And nobody writes one of their own.
    expect((await sql(acc.id, `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status) values ($1, $2, 'mpesa', 'AXMforged01', 100, 'needs_review')`, [co.companyId, inv.id]))?.code).toBe('42501');
  });

  it('keeps every row: no delete, no truncate, no change by the back door', async () => {
    for (const t of ['arrivals', 'arrival_refs', 'arrival_allocations', 'receipts', 'client_credits', 'client_credit_uses', 'payment_attempts']) {
      expect((await sql(co.userId, `delete from ${t}`))?.code, t).toBe('42501');
      if (t !== 'payment_attempts') expect((await refusal(() => kit.pg.query(`truncate ${t} cascade`)))?.code, t).toBe('P0001');
    }
    for (const t of ['client_credits', 'client_credit_uses']) expect((await sql(co.userId, `update ${t} set amount_minor = 1`))?.code, t).toBe('42501');
    // ON CONFLICT runs the same guard as UPDATE.
    const inv = await invoice(co, 100_000);
    const w = await held(kit, co, inv.id, { said: 10_000 });
    expect((await sql(co.userId,
      `insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, prepared_by, confirmed_by, confirmed_at) values ($1, $2, $3, 100, $4, 'confirmed', 'hand', $5, $5, now())
       on conflict (id) do update set state = 'set_aside', set_aside_reason = 'provider_says_not_paid', confirm_key = gen_random_uuid(), confirm_digest = decode(repeat('ab', 32), 'hex')`, [w.arrival, co.companyId, bank, D, co.userId]))?.code).toBe('P0027');
  });

  it('S6: arrivals are read by those who work with money, and by nobody in another company', async () => {
    const hr = await team(kit, co, 'guards.co.ke')('HR');
    const count = (who: string | null, companyId = co.companyId) => asApp(kit, companyId, who, async (q) => Number((await q(`select count(*)::int as n from arrivals`)).rows[0]!.n));
    expect(await count(hr.id)).toBe(0);
    for (const who of [viewer.id, billing.id, editor.id, acc.id, null]) expect(await count(who)).toBeGreaterThan(10);
    expect(await count(other.userId, other.companyId)).toBe(0);
    await asApp(kit, other.companyId, other.userId, async (q) => {
      for (const t of ['client_credits', 'client_credit_uses', 'payment_attempts']) expect((await q(`select count(*)::int as n from ${t}`)).rows[0], t).toEqual({ n: 0 });
    });
    // Pointing one's own rows at another company's: the keys carry the company.
    const mine = await one<{ id: string }>(`select id from arrivals where company_id = $1 limit 1`, [co.companyId]);
    for (const col of ['clash_arrival_id', 'attempt_id']) {
      expect((await refusal(() => kit.pg.query(`insert into arrivals (company_id, money_account_id, amount_minor, arrived_on, state, origin, review_case, ${col}) select $1, m.id, 100, '2026-12-08', 'to_confirm', 'mpesa', 'unknown_charge', $2 from money_accounts m where m.company_id = $1 and kind = 'mpesa'`,
        [other.companyId, col === 'attempt_id' ? randomUUID() : mine.id])))?.code, col).toBe('23503');
    }
    expect((await refusal(() => asApp(kit, other.companyId, other.userId, (q) => q(`insert into client_credit_uses (company_id, credit_id, kind, receipt_id, amount_minor, journal_entry_id, created_by) select $1, c.id, 'applied', $2, 1, $3, $4 from (select $5::uuid as id) c`,
      [other.companyId, randomUUID(), randomUUID(), other.userId, randomUUID()]))))?.code).toMatch(/23514|23503/);
  });
});
