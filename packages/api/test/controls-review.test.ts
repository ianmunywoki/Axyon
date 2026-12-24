import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// The independent security review of pull request 59 (head a9d0d9c, 23 Dec 2026): Critical 1,
// High 2, Medium 1, Low 8. Each finding as the reviewer proved it, by SQL as the app's own
// database role, inside one company, as one person; refused now. docs/DECISIONS.md, "The review
// of the ledger guard".

const nowMs = Date.parse('2026-12-17T08:00:00Z');
const TODAY = '2026-12-17';

let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
let A: Co;
let base: string;
let accountant: Mem;
let billing: Mem;
let buyer: Mem;
let keeper: Mem;
let partner: Mem;
let employee: Mem;
let box: string;

type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const balance = async (account: string) => Number((await one<{ b: string }>(`select coalesce(sum(debit_minor - credit_minor), 0)::text as b from journal_lines where company_id = $1 and account_code = $2`, [A.companyId, account])).b);
const sql = (who: string, text: string, params: unknown[] = []) => refusal(() => asApp(kit, A.companyId, who, (q) => q(text, params)));

interface Entry { preparedBy?: string; approvedBy?: string | null; date?: string; documentId?: string | null; reversalOf?: string | null; lines: [account: string, debit: number, credit: number][] }
/** Inside a transaction as the app's role: an entry and its lines, written by SQL. */
async function entry(q: Q, who: string, sourceType: string, sourceId: string, o: Entry): Promise<string> {
  const e = randomUUID();
  await q(
    `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by, reversal_of)
     values ($1::uuid, $2::uuid, (select coalesce(max(seq), 0) + 1 from journal_entries), $3::date, 'by hand', $4, $5, $6, $7::uuid, $8::uuid, $9::uuid)`,
    [e, A.companyId, o.date ?? TODAY, sourceType, sourceId, o.documentId ?? null, o.preparedBy ?? who, o.approvedBy ?? null, o.reversalOf ?? null]);
  let n = 0;
  for (const [account, debit, credit] of o.lines) {
    await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1::uuid, $2::uuid, $3, $4, $5, $6)`, [A.companyId, e, ++n, account, debit, credit]);
  }
  return e;
}
/** The refusal of a whole transaction as `who`, or null if it committed. */
const attempt = (who: string, work: (q: Q) => Promise<unknown>) => refusal(() => asApp(kit, A.companyId, who, work));

beforeAll(async () => {
  kit = await makeKit(nowMs);
  A = await onboard(kit, 'ian@review59.example', 'Review Ltd');
  base = A.base;
  accountant = await member(kit, A.companyId, 'books@review59.example', 'Accountant');
  billing = await member(kit, A.companyId, 'billing@review59.example', 'Billing');
  buyer = await member(kit, A.companyId, 'buyer@review59.example', 'Purchases');
  keeper = await member(kit, A.companyId, 'store@review59.example', 'Storekeeper');
  partner = await member(kit, A.companyId, 'partner@review59.example', 'Owner');
  employee = await member(kit, A.companyId, 'staff@review59.example', 'Employee');
  const made = await A.c.post(`${base}/petty-cash/boxes`, { name: 'Office', custodianId: accountant.id, float: 5_000_000 });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  box = made.body.id;
  expect((await accountant.c.post(`${base}/petty-cash/boxes/${box}/top-ups`, { date: TODAY, channel: 'bank', amount: 5_000_000 })).status).toBe(201);
}, 120_000);

afterAll(async () => {
  await kit?.close();
});

describe('C1: the second person on a claim, a voucher and a cash count is not whatever the writer types', () => {
  const voucher = `insert into petty_cash_vouchers (id, company_id, box_id, number, voucher_date, payee, description, expense_account, amount_minor, status, journal_entry_id, approved_by, approved_at, created_by)
                   values ($1, $2, $3, $4, $5, 'Boda', 'Deliveries', $6, $7, $8, $9, $10, case when $10::uuid is null then null else now() end, $11)`;
  let n = 9000;
  const number = () => `PCV-2026-${++n}`;

  it('a claim: nobody approves their own by SQL, names another approver, or pays one nobody approved', async () => {
    const bank = await balance('1010');
    const claim = async (amount: number) => {
      const r = await accountant.c.post(`${base}/claims`, { title: 'Travel', lines: [{ date: TODAY, description: 'Flights', account: '6400', amount }] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.id as string;
    };
    const own = await claim(50_000_000);
    // The API's answers, as before.
    expect((await accountant.c.post(`${base}/claims/${own}/decision`, { approve: true })).status).toBe(403);
    expect((await accountant.c.post(`${base}/claims/${own}/payment`, { date: TODAY, channel: 'bank' })).status).toBe(409);
    // The reviewer's two: approved and paid by the claimant in one statement; and the owner named as the approver.
    const paid = (decider: string, approvedBy: string | null) => attempt(accountant.id, async (q) => {
      const e = await entry(q, accountant.id, 'expense_claim', own, { approvedBy, lines: [['6400', 50_000_000, 0], ['1010', 0, 50_000_000]] });
      await q(`update expense_claims set status = 'paid', decided_by = $2, decided_at = now(), paid_by = $3, paid_at = now(), payment_date = $4, channel = 'bank', journal_entry_id = $5 where id = $1`,
        [own, decider, accountant.id, TODAY, e]);
    });
    expect((await paid(accountant.id, null))?.code).toBe('42501');
    expect((await paid(A.userId, A.userId))?.code).toBe('42501');
    // In two steps: approving it themselves, or in the owner's name.
    const approve = `update expense_claims set status = 'approved', decided_by = $2, decided_at = now() where id = $1`;
    expect((await sql(accountant.id, approve, [own, accountant.id]))?.message).toBe('Someone else must approve your own claim');
    expect((await sql(accountant.id, approve, [own, A.userId]))?.code).toBe('42501');
    // Someone who may not approve claims changes nothing (0015's row policy shows them no claim to decide).
    expect(await sql(employee.id, approve, [own, employee.id])).toBeNull();
    expect((await one<{ status: string }>(`select status from expense_claims where id = $1`, [own])).status).toBe('submitted');
    // A claim written as already approved, or in someone else's name.
    const insert = `insert into expense_claims (id, company_id, number, claimant_id, title, lines, total_minor, status, decided_by, decided_at)
                    values (gen_random_uuid(), $1, 'CLM-2026-9001', $2, 'x', '[{"date":"2026-12-17","description":"x","account":"6400","amount":100}]', 100, $3, $4, case when $4::uuid is null then null else now() end)`;
    expect((await sql(accountant.id, insert, [A.companyId, accountant.id, 'approved', A.userId]))?.code).toBe('42501');
    expect((await sql(accountant.id, insert, [A.companyId, accountant.id, 'submitted', A.userId]))?.code).toBe('42501');
    expect((await sql(accountant.id, insert, [A.companyId, A.userId, 'submitted', null]))?.code).toBe('42501');
    expect(await balance('1010')).toBe(bank);

    // The real path still works: the owner approves, the Accountant pays; and a decision is made once.
    expect((await A.c.post(`${base}/claims/${own}/decision`, { approve: true })).status).toBe(200);
    expect((await sql(partner.id, `update expense_claims set status = 'rejected', decided_by = $2, decided_at = now(), reject_reason = 'No' where id = $1`, [own, partner.id]))?.code).toBe('42501');
    expect((await accountant.c.post(`${base}/claims/${own}/payment`, { date: TODAY, channel: 'bank' })).status).toBe(201);
    expect(await balance('1010')).toBe(bank - 50_000_000);
    expect((await sql(accountant.id, `update expense_claims set status = 'approved', journal_entry_id = null where id = $1`, [own]))?.code).toBe('42501');
    // The owner's own claim is the owner's to approve, as in the API.
    const owners = await A.c.post(`${base}/claims`, { title: 'Parking', lines: [{ date: TODAY, description: 'Parking', account: '6400', amount: 20_000 }] });
    expect((await A.c.post(`${base}/claims/${owners.body.id}/decision`, { approve: true })).status).toBe(200);
    expect((await A.c.post(`${base}/claims/${owners.body.id}/payment`, { date: TODAY, channel: 'bank' })).status).toBe(201);
  });

  it('a voucher: its writer is the person signed in, it starts waiting, and above the limit someone else approves it', async () => {
    const cash = await balance('1030');
    const forged = (createdBy: string, approvedBy: string | null, amount: number, status = 'posted') => attempt(accountant.id, async (q) => {
      const id = randomUUID();
      const e = await entry(q, accountant.id, 'petty_cash', id, { preparedBy: createdBy, approvedBy, lines: [['6400', amount, 0], ['1030', 0, amount]] });
      await q(voucher, [id, A.companyId, box, number(), TODAY, '6400', amount, status, e, approvedBy, createdBy]);
    });
    // The reviewer's: KES 15,000, "written by the owner" or by an Employee, approved by the Accountant.
    expect((await forged(A.userId, accountant.id, 1_500_000))?.code).toBe('42501');
    expect((await forged(employee.id, accountant.id, 1_500_000))?.code).toBe('42501');
    // Their own, written as already paid; and written waiting in a colleague's name.
    expect((await forged(accountant.id, null, 1_500_000))?.code).toBe('42501');
    expect((await forged(accountant.id, null, 100_000))?.message).toBe('A new voucher waits to be paid or approved');
    expect((await sql(accountant.id, voucher, [randomUUID(), A.companyId, box, number(), TODAY, '6400', 1_500_000, 'awaiting_approval', null, null, A.userId]))?.code).toBe('42501');
    expect((await sql(employee.id, voucher, [randomUUID(), A.companyId, box, number(), TODAY, '6400', 100_000, 'awaiting_approval', null, null, employee.id]))?.code).toBe('42501');
    // A real voucher above the limit, waiting: its writer can't mark it paid, approve it as themselves or in the owner's name, or turn it down.
    const big = await accountant.c.post(`${base}/petty-cash/boxes/${box}/vouchers`, { date: TODAY, payee: 'Boda', description: 'Deliveries for the month', account: '6400', amount: 900_000 });
    expect(big.body.status, JSON.stringify(big.body)).toBe('awaiting_approval');
    const post = `update petty_cash_vouchers set status = 'posted', journal_entry_id = (select id from journal_entries limit 1), approved_by = $2, approved_at = case when $2::uuid is null then null else now() end where id = $1`;
    for (const approver of [null, accountant.id, A.userId]) expect((await sql(accountant.id, post, [big.body.id, approver]))?.code, String(approver)).toBe('42501');
    expect((await sql(accountant.id, `update petty_cash_vouchers set status = 'rejected', rejected_by = $2, reject_reason = 'No' where id = $1`, [big.body.id, accountant.id]))?.code).toBe('42501');
    expect((await sql(employee.id, post, [big.body.id, employee.id]))?.code).toBe('42501');
    expect(await balance('1030')).toBe(cash);
    // The real paths: the owner approves it; a small one is its writer's to pay; a paid one is voided once, by someone who may.
    expect((await A.c.post(`${base}/petty-cash/vouchers/${big.body.id}/decision`, { approve: true })).status).toBe(200);
    const small = await accountant.c.post(`${base}/petty-cash/boxes/${box}/vouchers`, { date: TODAY, payee: 'Mama Njeri', description: 'Tea', account: '6040', amount: 85_000 });
    expect(small.body.status, JSON.stringify(small.body)).toBe('posted');
    expect((await sql(buyer.id, `update petty_cash_vouchers set status = 'void', voided_by = $2, voided_at = now(), void_reason = 'No' where id = $1`, [small.body.id, buyer.id]))?.code).toBe('42501');
    expect((await sql(accountant.id, `update petty_cash_vouchers set status = 'awaiting_approval' where id = $1`, [small.body.id]))?.code).toBe('42501');
    expect((await accountant.c.post(`${base}/petty-cash/vouchers/${small.body.id}/void`, { reason: 'Entered twice' })).status).toBe(200);
    expect(await balance('1030')).toBe(cash - 900_000);
  });

  it('a cash count: counted by the person signed in, and its difference booked by someone else', async () => {
    const cash = await balance('1030');
    const count = `insert into petty_cash_counts (id, company_id, box_id, count_date, counted_minor, book_minor, difference_minor, reason, status, approved_by, approved_at, journal_entry_id, created_by)
                   values ($1, $2, $3, $4, 0, 1000000, -1000000, 'Short', $5, $6, case when $6::uuid is null then null else now() end, $7, $8)`;
    // The reviewer's: short by KES 10,000, "counted by the owner", booked by the Accountant.
    const forged = (createdBy: string, approvedBy: string | null) => attempt(accountant.id, async (q) => {
      const id = randomUUID();
      const e = await entry(q, accountant.id, 'petty_cash', id, { preparedBy: createdBy, approvedBy: approvedBy === createdBy ? null : approvedBy, lines: [['6330', 1_000_000, 0], ['1030', 0, 1_000_000]] });
      await q(count, [id, A.companyId, box, TODAY, 'booked', approvedBy, e, createdBy]);
    });
    expect((await forged(A.userId, accountant.id))?.code).toBe('42501');
    expect((await forged(accountant.id, accountant.id))?.code).toBe('42501');
    expect((await sql(accountant.id, count, [randomUUID(), A.companyId, box, TODAY, 'awaiting_approval', null, null, A.userId]))?.code).toBe('42501');
    // A real count that is short: the counter can't book it or turn it down, as themselves or in the owner's name.
    const held = Number((await one<{ b: string }>(`select coalesce(sum(amount_minor), 0)::text as b from petty_cash_movements where box_id = $1`, [box])).b);
    const real = await accountant.c.post(`${base}/petty-cash/boxes/${box}/counts`, { date: TODAY, counted: held - 5_000, reason: 'A coin short' });
    expect(real.body.status, JSON.stringify(real.body)).toBe('awaiting_approval');
    const book = `update petty_cash_counts set status = $3, approved_by = $2, approved_at = now(), journal_entry_id = case when $3 = 'booked' then (select id from journal_entries limit 1) end where id = $1`;
    for (const [approver, status] of [[accountant.id, 'booked'], [A.userId, 'booked'], [accountant.id, 'rejected']]) expect((await sql(accountant.id, book, [real.body.id, approver, status]))?.code).toBe('42501');
    expect(await balance('1030')).toBe(cash);
    expect((await A.c.post(`${base}/petty-cash/counts/${real.body.id}/decision`, { approve: true })).status).toBe(200);
    expect(await balance('1030')).toBe(cash - 5_000);
    // Decided once.
    expect((await sql(partner.id, book, [real.body.id, partner.id, 'rejected']))?.code).toBe('42501');
    // The owner's own count is booked at once, as in the API.
    const owners = await A.c.post(`${base}/petty-cash/boxes/${box}/counts`, { date: TODAY, counted: held - 5_000 - 2_000, reason: 'Two shillings short' });
    expect(owners.body.status, JSON.stringify(owners.body)).toBe('booked');
  });
});

describe('H1: a voucher is booked to an expense account, and to nothing else', () => {
  it('refuses a voucher whose "expense account" is payables, receivables, the bank, VAT, net pay or capital', async () => {
    const insert = `insert into petty_cash_vouchers (id, company_id, box_id, number, voucher_date, payee, description, expense_account, amount_minor, status, created_by)
                    values ($1, $2, $3, $4, $5, 'Boda', 'Deliveries', $6, 400000, 'awaiting_approval', $7)`;
    let n = 9500;
    // The reviewer's: the Accountant alone, under the limit (KES 4,000), with the entry to match.
    const voucherOn = (account: string) => attempt(accountant.id, async (q) => {
      const id = randomUUID();
      await q(insert, [id, A.companyId, box, `PCV-2026-${++n}`, TODAY, account, accountant.id]);
      const e = await entry(q, accountant.id, 'petty_cash', id, { lines: [[account, 400_000, 0], ['1030', 0, 400_000]] });
      await q(`update petty_cash_vouchers set status = 'posted', journal_entry_id = $2 where id = $1`, [id, e]);
    });
    const before = await Promise.all(['2000', '1100', '1010', '2100', '2150', '3000', '1030'].map(balance));
    for (const account of ['2000', '1100', '1010', '2100', '2150', '3000', '4000', '1200']) {
      const r = await voucherOn(account);
      expect([r?.code, r?.message], account).toEqual(['23514', 'A voucher is booked to an expense account in use']);
    }
    expect(await Promise.all(['2000', '1100', '1010', '2100', '2150', '3000', '1030'].map(balance))).toEqual(before);
    // The API's answer, as before; and the same voucher on an expense account is the Accountant's to pay.
    expect((await accountant.c.post(`${base}/petty-cash/boxes/${box}/vouchers`, { date: TODAY, payee: 'Boda', description: 'Deliveries', account: '2000', amount: 400_000 })).status).toBe(400);
    expect(await voucherOn('6400')).toBeNull();
    // A real voucher with an entry that also reaches a control account: lines left over, off payables.
    const real = await accountant.c.post(`${base}/petty-cash/boxes/${box}/vouchers`, { date: TODAY, payee: 'Boda', description: 'More deliveries', account: '6400', amount: 900_000 });
    expect(real.body.status, JSON.stringify(real.body)).toBe('awaiting_approval');
    const padded = await attempt(A.userId, async (q) => {
      const e = await entry(q, A.userId, 'petty_cash', real.body.id, { preparedBy: accountant.id, approvedBy: A.userId, lines: [['6400', 900_000, 0], ['1030', 0, 900_000], ['2000', 5_000_000, 0], ['1010', 0, 5_000_000]] });
      await q(`update petty_cash_vouchers set status = 'posted', journal_entry_id = $2, approved_by = $3, approved_at = now() where id = $1`, [real.body.id, e, A.userId]);
    });
    expect(padded?.code).toBe('23514');
  });
});

describe('H2: goods are received for what was ordered, at the order’s price', () => {
  it('refuses a goods received note written by SQL for more than the order, or at another cost', async () => {
    expect((await A.c.put(`${base}/stock/settings`, { enabled: true })).status).toBe(200);
    const supplier = (await A.c.post(`${base}/suppliers`, { name: 'Paper Mills EA', kraPin: 'P051112223K', defaultAccount: '6900' })).body.id;
    const main = (await A.c.get(`${base}/stock/locations`)).body[0].id as string;
    const paper = (await A.c.post(`${base}/stock/items`, { name: 'Copy paper A4', sku: 'PAPER-A4', unit: 'ream', salePrice: 65_000, purchasePrice: 48_000 })).body.id as string;
    expect((await A.c.post(`${base}/stock/opening`, { date: TODAY, lines: [{ itemId: paper, locationId: main, quantity: 100, unitCost: 47_000 }] })).status).toBe(201);
    const po = await buyer.c.post(`${base}/purchase-orders`, { supplierId: supplier, orderDate: TODAY, lines: [{ itemId: paper, quantity: 10, unitPrice: 48_000 }] });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    expect((await A.c.post(`${base}/purchase-orders/${po.body.id}/approve`)).status).toBe(200);
    const held = async () => { const r = await one<{ q: string; v: string }>(`select quantity::text as q, value_minor::text as v from stock_values where item_id = $1`, [paper]); return [Number(r.q), Number(r.v)]; };
    const start = await held();
    let n = 9000;
    // The Storekeeper ("no approvals and no prices"): the note, its movement, the stock value and the entry, all by SQL.
    const receive = (qty: number, noteValue: number, moveValue = noteValue, line = 1) => attempt(keeper.id, async (q) => {
      const id = randomUUID();
      const e = await entry(q, keeper.id, 'stock', id, { lines: [['1200', moveValue, 0], ['2005', 0, moveValue]] });
      await q(`insert into goods_receipts (id, company_id, number, order_id, location_id, received_on, lines, value_minor, journal_entry_id, created_by)
               values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
        [id, A.companyId, `GRN-2026-${++n}`, po.body.id, main, TODAY, JSON.stringify([{ line, itemId: paper, quantity: qty, value: noteValue, batch: null, expiresOn: null, serials: null }]), noteValue, e, keeper.id]);
      await q(`insert into stock_movements (id, company_id, item_id, location_id, kind, quantity, value_minor, source_type, source_id, journal_entry_id, moved_on, created_by)
               values (gen_random_uuid(), $1, $2, $3, 'received', $4, $5, 'goods_receipt', $6, $7, $8, $9)`, [A.companyId, paper, main, qty, moveValue, id, e, TODAY, keeper.id]);
      await q(`update stock_values set quantity = quantity + $2::numeric, value_minor = value_minor + $3::bigint where item_id = $1`, [paper, qty, moveValue]);
    });
    // The reviewer's: 500 reams at KES 1,800 against an order for 10 at KES 480.
    expect((await receive(500, 90_000_000))?.message).toBe('Goods are received for no more than was ordered, at the order’s price');
    // The right quantity at another cost; the right note with the goods valued higher as they go into stock; a line the order doesn't have.
    expect((await receive(10, 1_800_000))?.message).toBe('Goods are received for no more than was ordered, at the order’s price');
    expect((await receive(10, 480_000, 1_800_000))?.message).toBe('Goods go into stock with their goods received note, for the quantity it records');
    expect((await receive(10, 480_000, 480_000, 2))?.message).toBe('Goods are received for no more than was ordered, at the order’s price');
    expect(await held()).toEqual(start);
    expect((await keeper.c.post(`${base}/purchase-orders/${po.body.id}/receipts`, { date: TODAY, lines: [{ line: 1, quantity: 500 }] })).status).toBe(400);
    // The real path, in two parts; then nothing more is to come, by SQL either.
    expect((await keeper.c.post(`${base}/purchase-orders/${po.body.id}/receipts`, { date: TODAY, lines: [{ line: 1, quantity: 6 }] })).status).toBe(201);
    expect((await receive(5, 240_000))?.message).toBe('Goods are received for no more than was ordered, at the order’s price');
    expect((await keeper.c.post(`${base}/purchase-orders/${po.body.id}/receipts`, { date: TODAY, lines: [{ line: 1, quantity: 4 }] })).status).toBe(201);
    expect(await held()).toEqual([start[0]! + 10, start[1]! + 480_000]);
  });
});

describe('M1: only a reversal names the entry it reverses', () => {
  it('refuses reversal_of on any other entry, so nobody uses up an entry’s one reversal', async () => {
    const client = (await A.c.post(`${base}/clients`, { name: 'Mto Water Services', kraPin: 'P051234567A' })).body.id;
    const inv = await A.c.post(`${base}/invoices`, { clientId: client, issueDate: TODAY, lines: [{ description: 'Advice', quantity: 1, rate: 1_000_000, vat: 'standard', account: '4000' }] });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const paid = await accountant.c.post(`${base}/invoices/${inv.body.id}/receipts`, { date: TODAY, channel: 'bank', amount: 400_000, reference: 'FT-REVIEW-1', requestKey: randomUUID() });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const receiptEntry = (await one<{ e: string }>(`select journal_entry_id as e from receipts where id = $1`, [paid.body.receiptId])).e;
    // The reviewer's: an allowed KES 0.01 journal of the Accountant's own, naming the receipt's entry.
    const squat = await attempt(accountant.id, (q) => entry(q, accountant.id, 'journal', randomUUID(), { reversalOf: receiptEntry, lines: [['6100', 1, 0], ['6900', 0, 1]] }));
    expect([squat?.code, squat?.message]).toEqual(['23514', expect.stringContaining('journal_entries_reversal_named')]);
    // And a reversal that names nothing.
    expect((await attempt(A.userId, (q) => entry(q, A.userId, 'reversal', randomUUID(), { lines: [['6100', 1, 0], ['6900', 0, 1]] })))?.code).toBe('23514');
    // The same journal without it is theirs to post, and the owner's real reversal of the receipt goes through.
    expect(await attempt(accountant.id, (q) => entry(q, accountant.id, 'journal', randomUUID(), { lines: [['6100', 1, 0], ['6900', 0, 1]] }))).toBeNull();
    expect((await A.c.post(`${base}/receipts/${paid.body.receiptId}/reversal`, { reason: 'Amount typed wrongly' })).status).toBe(201);
  });
});

describe('the same fault, looked for in every document the guard trusts', () => {
  it('a bill is recorded in the recorder’s own name, and whoever recorded it does not pay it', async () => {
    const supplier = (await one<{ id: string }>(`select id from suppliers where company_id = $1 limit 1`, [A.companyId])).id;
    const bill = `insert into bills (id, company_id, number, supplier_id, supplier_details, bill_date, due_date, lines, net_minor, vat_minor, gross_minor, vat_claimed, wht_category, journal_entry_id, created_by)
                  values ($1, $2, $3, $4, '{}', $5, $5, '[{"description":"x","net":100000,"vat":"exempt","account":"6900"}]', 100000, 0, 100000, false, 'none', $6, $7)`;
    let n = 9000;
    // A partner holds bills:create and bills:approve: by SQL, a bill "the Accountant recorded", then paid by the partner alone.
    const recorded = (who: string, createdBy: string) => attempt(who, async (q) => {
      const id = randomUUID();
      const e = await entry(q, who, 'bill', id, { preparedBy: createdBy, lines: [['6900', 100_000, 0], ['2000', 0, 100_000]] });
      await q(bill, [id, A.companyId, `BILL-2026-${++n}`, supplier, TODAY, e, createdBy]);
    });
    expect((await recorded(partner.id, accountant.id))?.message).toBe('A bill is recorded in the name of the person recording it, allowed to record bills');
    expect((await recorded(employee.id, employee.id))?.code).toBe('42501');
    // Their own bill, recorded through the API, and paid by SQL: the API refuses, and so does the database.
    const own = await partner.c.post(`${base}/bills`, { supplierId: supplier, billDate: TODAY, supplierReference: 'PM-77', lines: [{ description: 'Toner', net: 1_000_000, vat: 'exempt' }] });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect((await partner.c.post(`${base}/bills/${own.body.id}/payment`, { date: TODAY, channel: 'bank' })).status).toBe(403);
    const pay = (who: string, amount: number) => attempt(who, async (q) => {
      const id = randomUUID();
      const e = await entry(q, who, 'bill_payment', id, { documentId: own.body.id, lines: [['2000', amount, 0], ['1010', 0, amount]] });
      await q(`insert into bill_payments (id, company_id, bill_id, payment_date, channel, amount_minor, journal_entry_id, created_by) values ($1, $2, $3, $4, 'bank', $5, $6, $7)`, [id, A.companyId, own.body.id, TODAY, amount, e, who]);
      await q(`update bills set status = 'paid' where id = $1`, [own.body.id]);
    });
    expect((await pay(partner.id, 1_000_000))?.message).toBe('Whoever recorded a bill doesn\'t record paying it'); // 0024's guard, which now has a recorder it can trust
    // The owner pays it, for what it is and no more.
    expect((await pay(A.userId, 5_000_000))?.code).toBe('23514');
    expect((await A.c.post(`${base}/bills/${own.body.id}/payment`, { date: TODAY, channel: 'bank' })).status).toBe(201);
  });

  it('a pay run is approved by someone other than whoever prepared it, and only an approved run is paid', async () => {
    const hired = await A.c.post(`${base}/people/employees`, { name: 'Wanjiru Kamau', startDate: '2026-06-01', kraPin: 'A000000011Z' });
    expect(hired.status, JSON.stringify(hired.body)).toBe(201);
    expect((await A.c.put(`${base}/people/employees/${hired.body.employee.id}/pay`, { basicSalary: 8_000_000 })).status).toBe(200);
    const run = await partner.c.post(`${base}/payroll/runs`, { period: '2026-11' });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const id = run.body.id ?? run.body.run?.id;
    const anEntry = (await one<{ id: string }>(`select id from journal_entries where company_id = $1 limit 1`, [A.companyId])).id;
    // The partner prepared it: approving it by SQL, plainly or marked as the owner's own, is refused.
    const approve = `update pay_runs set status = 'approved', approved_by = $2, approved_at = now(), self_approved = $3, journal_entry_id = $4 where id = $1`;
    expect((await sql(partner.id, approve, [id, partner.id, false, anEntry]))?.code).toBe('23514'); // 0016's own check
    expect((await sql(partner.id, approve, [id, partner.id, true, anEntry]))?.code).toBe('42501');
    expect((await sql(partner.id, approve, [id, A.userId, false, anEntry]))?.code).toBe('42501');
    // A payment "of what the run owes" while the run is still a draft.
    const early = await attempt(partner.id, async (q) => {
      const pid = randomUUID();
      const e = await entry(q, partner.id, 'payroll', pid, { documentId: id, lines: [['2150', 5_000_000, 0], ['1010', 0, 5_000_000]] });
      await q(`insert into payroll_payments (id, company_id, run_id, kind, payment_date, channel, amount_minor, journal_entry_id, created_by) values ($1, $2, $3, 'net_pay', $4, 'bank', 5000000, $5, $6)`, [pid, A.companyId, id, TODAY, e, partner.id]);
    });
    expect(early?.code).toBe('23514');
    expect((await one<{ status: string }>(`select status from pay_runs where id = $1`, [id])).status).toBe('draft');
  });

  it('L3: credit notes never add up to more than their invoice', async () => {
    const client = (await one<{ id: string }>(`select id from clients where company_id = $1 limit 1`, [A.companyId])).id;
    const inv = await A.c.post(`${base}/invoices`, { clientId: client, issueDate: TODAY, lines: [{ description: 'Advice', quantity: 1, rate: 100_000, vat: 'exempt', account: '4000' }] });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    let n = 9000;
    const credit = (gross: number) => attempt(accountant.id, async (q) => {
      const id = randomUUID();
      const e = await entry(q, accountant.id, 'credit_note', id, { documentId: inv.body.id, lines: [['4000', gross, 0], ['1100', 0, gross]] });
      await q(`insert into credit_notes (id, company_id, number, issue_date, invoice_id, client_details, issuer_details, reason, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
               values ($1, $2, $3, $4, $5, '{}', '{}', 'By hand', '[]', $6, 0, $6, $7, $8)`, [id, A.companyId, `CN-2026-${++n}`, TODAY, inv.body.id, gross, e, accountant.id]);
    });
    // The reviewer's: KES 5,000,000 credited against a KES 1,000 invoice.
    expect((await credit(500_000_000))?.code).toBe('23514');
    expect((await credit(100_001))?.code).toBe('23514');
    expect(await credit(60_000)).toBeNull();
    expect((await credit(40_001))?.code).toBe('23514');
  });
});

describe('the Lows that are closed here', () => {
  it('L1: a reserved limit key is not proposed by SQL, shown, or co-signed', async () => {
    const propose = `insert into approval_limit_changes (id, company_id, key, from_minor, to_minor, reason, proposed_by) values ($1, $2, $3, 500000, 90000000, 'By hand', $4)`;
    for (const key of ['fx_writeoff', 'bank_charge_kept', 'purchase_order']) {
      expect((await sql(accountant.id, propose, [randomUUID(), A.companyId, key, accountant.id]))?.message, key).toBe('That limit is not in use yet');
    }
    // One that is there all the same (written by the schema's owner) is off the page and can't be co-signed through the API.
    const id = randomUUID();
    await kit.pg.query(propose, [id, A.companyId, 'fx_writeoff', accountant.id]);
    const page = await A.c.get(`${base}/approval-limits`);
    expect(page.body.pending.map((c: { key: string }) => c.key)).not.toContain('fx_writeoff');
    expect((await A.c.post(`${base}/approval-limits/changes/${id}/decision`, { approve: true })).status).toBe(404);
    const applied = await attempt(A.userId, async (q) => {
      await q(`update approval_limit_changes set status = 'applied', decided_by = $2, decided_at = now() where id = $1`, [id, A.userId]);
      await q(`insert into approval_limits (company_id, key, amount_minor) values ($1, 'fx_writeoff', 90000000)`, [A.companyId]);
    });
    expect(applied?.message).toBe('That limit is not in use yet');
    // A limit in use is proposed as before.
    expect((await accountant.c.post(`${base}/approval-limits/petty_cash/changes`, { amount: 600_000, reason: 'Fuel costs more' })).status).toBe(201);
  });

  it('L2: the books are locked only through days that have passed, and the current month only by the owner', async () => {
    const lock = `insert into period_locks (company_id, locked_through, locked_by) values ($1, $2::date, $3)
                  on conflict (company_id) do update set locked_through = excluded.locked_through, locked_by = excluded.locked_by, locked_at = now()`;
    const { today, month, last } = await one<{ today: string; month: string; last: string }>(
      `select (now() + interval '3 hours')::date::text as today, date_trunc('month', now() + interval '3 hours')::date::text as month,
              (date_trunc('month', now() + interval '3 hours') - interval '1 day')::date::text as last`);
    // The reviewer's: a partner on the Owner role (reports:approve), years ahead; and today.
    expect((await sql(partner.id, lock, [A.companyId, '2031-12-31', partner.id]))?.message).toBe('Only dates that have passed can be locked');
    expect((await sql(A.userId, lock, [A.companyId, '2031-12-31', A.userId]))?.message).toBe('Only dates that have passed can be locked');
    expect((await sql(partner.id, lock, [A.companyId, today, partner.id]))?.message).toBe('Only the company owner can lock the current month');
    expect((await sql(partner.id, lock, [A.companyId, month, partner.id]))?.message).toBe('Only the company owner can lock the current month');
    // Through the end of last month a partner may, and the owner through today.
    expect(await sql(partner.id, lock, [A.companyId, '2026-10-31', partner.id])).toBeNull();
    expect(last >= '2026-10-31').toBe(true);
    expect(await sql(A.userId, lock, [A.companyId, today, A.userId])).toBeNull();
    expect(await sql(A.userId, `update period_locks set locked_through = '2026-09-30', locked_by = $2, locked_at = now() where company_id = $1`, [A.companyId, A.userId])).toBeNull();
  });
});

describe('a bank or mobile money account added later is a control account (Ian, 17 Dec 2026, AP-014)', () => {
  it('a journal that touches it needs a second person whatever its size, in the API and by SQL', async () => {
    const added = await A.c.post(`${base}/money-accounts`, { kind: 'bank', name: 'Savings at KCB' });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const code = added.body.ledgerAccount as string;
    expect(['1010', '1020', '1025', '1035']).not.toContain(code);
    // KES 100 against the new account: it waits, as a journal against the first bank account always has.
    const j = await accountant.c.post(`${base}/journals`, { date: '2026-12-16', memo: 'Bank charge', lines: [{ account: '6100', debit: 10_000 }, { account: code, credit: 10_000 }] });
    expect(j.body, JSON.stringify(j.body)).toMatchObject({ status: 'pending', reason: 'control_account' });
    const direct = await attempt(accountant.id, (q) => entry(q, accountant.id, 'journal', randomUUID(), { date: '2026-12-16', lines: [['6100', 10_000, 0], [code, 0, 10_000]] }));
    expect([direct?.code, direct?.message]).toEqual(['42501', 'A journal at or above the limit, or touching a control account, waits for a second person']);
    // The list of accounts marks it; and no other kind of entry reaches it: an invoice that credits it is refused.
    const listed = (await accountant.c.get(`${base}/accounts`)).body as { code: string; control: boolean }[];
    expect(listed.find((a) => a.code === code)?.control).toBe(true);
    const invoiceOnIt = await attempt(billing.id, async (q) => {
      const id = randomUUID();
      const e = await entry(q, billing.id, 'invoice', id, { date: '2026-12-16', lines: [['1100', 50_000, 0], [code, 0, 50_000]] });
      await q(`insert into invoices (id, company_id, number, issue_date, due_date, client, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
               values ($1, $2, 'INV-2026-9901', '2026-12-16', '2026-12-16', 'Mto Water Services', '[]', 50000, 0, 50000, $3, $4)`, [id, A.companyId, e, billing.id]);
    });
    expect(invoiceOnIt?.code).toBe('23514');
    // The owner posts against it alone, and a second person approves the Accountant's.
    expect((await A.c.post(`${base}/journals/requests/${j.body.requestId}/decision`, { approve: true })).status).toBe(200);
  });
});

describe('the fix check of 2708327', () => {
  it('FL1: a claim, a voucher or a count is marked paid only with the entry that records it', async () => {
    const other = (await one<{ id: string }>(`select id from journal_entries where company_id = $1 and source_type = 'invoice' limit 1`, [A.companyId])).id;
    // An approved claim, marked paid by SQL naming an old entry: nothing would be posted, and it could never then be paid.
    const claim = await employee.c.post(`${base}/claims`, { title: 'Taxi', lines: [{ date: TODAY, description: 'Taxi', account: '6400', amount: 30_000 }] });
    expect((await A.c.post(`${base}/claims/${claim.body.id}/decision`, { approve: true })).status).toBe(200);
    const paid = await sql(accountant.id, `update expense_claims set status = 'paid', paid_by = $2, paid_at = now(), payment_date = $3, channel = 'bank', journal_entry_id = $4 where id = $1`, [claim.body.id, accountant.id, TODAY, other]);
    expect([paid?.code, paid?.message]).toEqual(['23514', 'A record is marked paid with the journal entry that records it, written now']);
    expect((await accountant.c.post(`${base}/claims/${claim.body.id}/payment`, { date: TODAY, channel: 'bank' })).status).toBe(201);
    // The same for a small voucher of one's own, and for a count the owner books.
    const id = randomUUID();
    const voucher = await attempt(accountant.id, async (q) => {
      await q(`insert into petty_cash_vouchers (id, company_id, box_id, number, voucher_date, payee, description, expense_account, amount_minor, status, created_by)
               values ($1, $2, $3, 'PCV-2026-9900', $4, 'Boda', 'Deliveries', '6400', 100000, 'awaiting_approval', $5)`, [id, A.companyId, box, TODAY, accountant.id]);
      await q(`update petty_cash_vouchers set status = 'posted', journal_entry_id = $2 where id = $1`, [id, other]);
    });
    expect(voucher?.message).toBe('A record is marked paid with the journal entry that records it, written now');
    const count = await attempt(A.userId, async (q) => {
      const c = randomUUID();
      await q(`insert into petty_cash_counts (id, company_id, box_id, count_date, counted_minor, book_minor, difference_minor, reason, status, created_by)
               values ($1, $2, $3, $4, 0, 100, -100, 'Short', 'awaiting_approval', $5)`, [c, A.companyId, box, TODAY, A.userId]);
      await q(`update petty_cash_counts set status = 'booked', approved_by = $2, approved_at = now(), journal_entry_id = $3 where id = $1`, [c, A.userId, other]);
    });
    expect(count?.message).toBe('A record is marked paid with the journal entry that records it, written now');
  });
});
