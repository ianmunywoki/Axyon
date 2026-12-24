import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { line, makeKit, member, onboard, type Kit } from './gate2-kit.js';

// Settings › Money accounts: list, add, rename, archive and bring back. What the owner may do was
// tested with the accounts themselves (arrivals.test.ts); this is what the page adds.

let kit: Kit;
let o: Awaited<ReturnType<typeof onboard>>;
let acc: Awaited<ReturnType<typeof member>>;
let hr: Awaited<ReturnType<typeof member>>;

interface Item { id: string; kind: string; name: string; ledgerAccount: string; lastFour: string | null; archived: boolean; standard: boolean }
const list = async (c = o.c) => (await c.get(`${o.base}/money-accounts`)).body as { items: Item[]; canEdit: boolean };
const find = async (name: string) => (await list()).items.find((a) => a.name === name)!;
const add = async (kind: string, name: string) => (await o.c.post(`${o.base}/money-accounts`, { kind, name })).body as Item;
const put = async (id: string, body: Record<string, unknown>, c = o.c) => {
  const r = await c.put(`${o.base}/money-accounts/${id}`, body);
  return r.status === 200 ? (r.body as Item) : { status: r.status, ...(r.body.error as { code: string; message: string }) };
};
const journal = (debit: string, credit: string, amount: number, c = o.c) =>
  c.post(`${o.base}/journals`, { date: '2026-12-06', memo: 'Moving money', lines: [{ account: debit, debit: amount }, { account: credit, credit: amount }] });

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'));
  o = await onboard(kit, 'ian@accounts.co.ke', 'Accounts Ltd');
  acc = await member(kit, o.companyId, 'acc@accounts.co.ke', 'Accountant');
  hr = await member(kit, o.companyId, 'hr@accounts.co.ke', 'HR');
});
afterAll(async () => {
  await kit.close();
});

describe('money accounts, for the page', () => {
  it('marks the four standard accounts, and says who may change anything', async () => {
    const mine = await list();
    expect(mine.canEdit).toBe(true);
    expect(mine.items.map((a) => [a.name, a.standard])).toEqual([['Bank', true], ['M-Pesa', true], ['Paystack', true], ['Wise', true]]);
    expect((await list(acc.c)).canEdit).toBe(false);
    expect((await hr.c.get(`${o.base}/money-accounts`)).status).toBe(403);
    expect((await add('bank', 'KCB savings')).standard).toBe(false);
  });

  it('keeps the standard accounts, because Axyon posts to them by itself', async () => {
    // KCB savings is live, so Bank is not the last of its kind. It stays all the same.
    const bank = await find('Bank');
    expect(await put(bank.id, { archived: true })).toMatchObject({ status: 409, code: 'STANDARD_ACCOUNT' });
    expect(await put((await find('Wise')).id, { archived: true })).toMatchObject({ code: 'LAST_OF_KIND' });
    expect((await list()).items.some((a) => a.archived)).toBe(false);
    // The reason: a bill is paid from it whatever else the company has.
    const s = (await o.c.post(`${o.base}/suppliers`, { name: 'Kenya Net', kraPin: 'P051112223K', whtCategory: 'none', defaultAccount: '6120' })).body;
    const bill = (await o.c.post(`${o.base}/bills`, { supplierId: s.id, billDate: '2026-12-01', supplierReference: 'KN-1', lines: [{ description: 'Internet', net: 1_000_000, vat: 'exempt', account: '6120' }] })).body;
    expect((await o.c.post(`${o.base}/bills/${bill.id}/payment`, { date: '2026-12-05', channel: 'bank' })).status).toBeLessThan(300);
    const { rows } = await kit.pg.query<{ account_code: string }>(`select l.account_code from journal_lines l join journal_entries e on e.id = l.entry_id where e.company_id = $1 and e.source_type = 'bill_payment' and l.credit_minor > 0`, [o.companyId]);
    expect(rows).toEqual([{ account_code: '1010' }]);
  });

  it('refuses to archive an account that holds money, or that something waiting would post to', async () => {
    const kcb = await find('KCB savings');
    expect((await journal('1011', '1010', 500_000)).body.status).toBe('posted');
    expect(await put(kcb.id, { archived: true })).toMatchObject({ status: 409, code: 'NOT_EMPTY' });
    expect((await journal('1010', '1011', 500_000)).body.status).toBe('posted');
    // A journal over the limit waits for a second person: 1011 is empty until then.
    const waiting = await journal('1011', '1010', 90_000_000, acc.c);
    expect(waiting.body.status).toBe('pending');
    expect(await put(kcb.id, { archived: true })).toMatchObject({ code: 'STILL_IN_USE', message: expect.stringContaining('waiting for approval') });
    expect((await o.c.post(`${o.base}/journals/requests/${waiting.body.requestId}/decision`, { approve: false })).status).toBe(200);
    // Money waiting to be recorded in it.
    const arrival = randomUUID();
    await kit.pg.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, $3, 5000, '2026-12-08', 'to_confirm', 'statement')`, [arrival, o.companyId, kcb.id]);
    expect(await put(kcb.id, { archived: true })).toMatchObject({ code: 'STILL_IN_USE', message: expect.stringContaining('waiting to be recorded') });
    await kit.pg.query(`update arrivals set state = 'set_aside', set_aside_reason = 'test_payment' where id = $1`, [arrival]);
    expect(await put(kcb.id, { archived: true })).toMatchObject({ archived: true });
  });

  it('brings an account back, unless its name has been taken since', async () => {
    const kcb = await find('KCB savings');
    const other = await add('bank', 'kcb savings');
    expect(await put(kcb.id, { archived: false })).toMatchObject({ status: 409, code: 'NAME_TAKEN' });
    expect(await put(kcb.id, { archived: false, name: 'KCB old' })).toMatchObject({ archived: false, name: 'KCB old', ledgerAccount: '1011' });
    // Archived again, its name can go on changing nothing else.
    expect(await put(kcb.id, { archived: true })).toMatchObject({ archived: true });
    expect(await put(other.id, { name: 'KCB old' })).toMatchObject({ name: 'KCB old' });
    // It takes money again once it is back.
    expect(await put(kcb.id, { archived: false, name: 'KCB first' })).toMatchObject({ archived: false });
    const clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B', email: 'pay@jaribio.co.ke', phone: '0712345678' })).body.id;
    const inv = (await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-01', termsDays: 14, lines: [line('Support', 100_000)] })).body;
    expect((await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, { date: '2026-12-05', channel: 'bank', amount: 116_000, reference: 'FT1', requestKey: randomUUID(), moneyAccountId: kcb.id })).status).toBe(201);
  });

  it('shows an added account’s new name in the reports, and leaves the chart’s own names alone', async () => {
    const first = await find('KCB first');
    await put(first.id, { name: 'KCB operations' });
    await put((await find('Bank')).id, { name: 'Equity current' });
    const flow = (await o.c.get(`${o.base}/reports/cash-flow`)).body.accounts as { code: string; name: string }[];
    expect(flow.find((a) => a.code === '1011')!.name).toBe('KCB operations');
    expect(flow.find((a) => a.code === '1010')!.name).toBe('Bank, KES current');
    // Another company's 1011 is its own.
    const other = await onboard(kit, 'ann@next.co.ke', 'Next Door Ltd');
    await other.c.post(`${other.base}/money-accounts`, { kind: 'bank', name: 'Stanbic' });
    await put(first.id, { name: 'KCB main' });
    const { rows } = await kit.pg.query(`select name from accounts where company_id = $1 and code = '1011'`, [other.companyId]);
    expect(rows).toEqual([{ name: 'Stanbic' }]);
  });
});
