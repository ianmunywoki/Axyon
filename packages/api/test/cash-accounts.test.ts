import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { line, makeKit, onboard, type Kit } from './gate2-kit.js';

// A second bank account and a second till, each on its own ledger account (1011, 1021). Every report
// and figure that asks "is this money?" must know them, archived ones too.

let kit: Kit;
/** The company under test, and one whose same entries all go through the standard bank account. */
let two: Awaited<ReturnType<typeof onboard>>;
let one: Awaited<ReturnType<typeof onboard>>;
let kcb: { id: string; ledgerAccount: string };
let old: { id: string; ledgerAccount: string };
let till: { id: string; ledgerAccount: string };

const DAY = 'from=2026-12-01&to=2026-12-31';
const pl = async (o: typeof two, basis: string) => {
  const r = await o.c.get(`${o.base}/reports/profit-and-loss?${DAY}&basis=${basis}`);
  expect(r.status).toBe(200);
  return r.body;
};
const journal = async (o: typeof two, memo: string, debit: string, credit: string, amount: number) => {
  const r = await o.c.post(`${o.base}/journals`, { date: '2026-12-06', memo, lines: [{ account: debit, debit: amount, division: 'Support' }, { account: credit, credit: amount }] });
  expect(r.body).toMatchObject({ status: 'posted' });
};
/** The same month in both: an invoice paid less withholding tax, costs, income, a refund. */
async function trade(o: typeof two, bank: string, moneyAccountId?: string) {
  const clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B', email: 'pay@jaribio.co.ke' })).body.id;
  const inv = (await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-01', termsDays: 14, lines: [line('Managed IT support', 10_000_000)] })).body;
  const paid = await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, { date: '2026-12-05', channel: 'bank', amount: 11_100_000, reference: 'FT1201', requestKey: randomUUID(), ...(moneyAccountId ? { moneyAccountId } : {}) });
  expect(paid.status).toBe(201);
  await journal(o, 'Internet, December', '6120', bank, 1_000_000);
  await journal(o, 'Bank facility fee', '6310', bank, 2_500_000);
  await journal(o, 'Training day paid in cash at the bank', bank, '4010', 3_000_000);
  await journal(o, 'Refund of part of the training day', '4010', bank, 500_000);
  await journal(o, 'Depreciation, December', '6700', '1505', 700_000);
}

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'));
  two = await onboard(kit, 'ian@two.co.ke', 'Two Banks Ltd');
  one = await onboard(kit, 'ann@one.co.ke', 'One Bank Ltd');
  const add = async (body: Record<string, unknown>) => (await two.c.post(`${two.base}/money-accounts`, body)).body;
  kcb = await add({ kind: 'bank', name: 'KCB current' });
  old = await add({ kind: 'bank', name: 'Old savings' });
  till = await add({ kind: 'mpesa', name: 'Front desk till' });
  expect([kcb.ledgerAccount, old.ledgerAccount, till.ledgerAccount]).toEqual(['1011', '1012', '1021']);
  await trade(two, '1011', kcb.id);
  await trade(one, '1010');
});
afterAll(async () => {
  await kit.close();
});

describe('money accounts a company adds are money in every report', () => {
  it('gives the same cash-basis profit whichever bank account the money went through', async () => {
    const [a, b] = [await pl(two, 'cash'), await pl(one, 'cash')];
    expect(a.sections.map((s: { key: string; accounts: { code: string; amount: number }[] }) => [s.key, s.accounts.map((x) => [x.code, x.amount])])).toEqual([
      ['revenue', [['4010', 12_500_000]]], ['operatingExpenses', [['6120', 1_000_000], ['6310', 2_500_000]]],
    ]);
    expect(a.totals).toEqual(b.totals);
    expect(a.sections).toEqual(b.sections);
    expect(a.byDivision).toEqual(b.byDivision);
  });

  it('leaves accrual profit as it was: it never asks where the money went', async () => {
    const [a, b] = [await pl(two, 'accrual'), await pl(one, 'accrual')];
    expect(a.totals).toEqual(b.totals);
    expect(a.totals.profitAfterTax).toBe(12_500_000 - 3_500_000 - 700_000);
    expect(a.sections).toEqual(b.sections);
  });

  it('counts the comparison period the same way', async () => {
    const r = (await two.c.get(`${two.base}/reports/profit-and-loss?from=2027-01-01&to=2027-01-31&basis=cash&compare=previous`)).body;
    expect(r.compareTotals).toMatchObject({ revenue: 12_500_000, profitAfterTax: 9_000_000 });
  });

  it('shows one total for money held on Home, cash flow, the reports page, the balance sheet and month-end', async () => {
    // 111,000 + 30,000 in, less 10,000, 25,000 and 5,000 out.
    const held = 10_100_000;
    for (const [o, code] of [[two, '1011'], [one, '1010']] as const) {
      const home = (await o.c.get(`${o.base}/home`)).body;
      expect(home.cash.today).toBe(held);
      expect(home.cash.forecast[30].balance).toBe(held);
      const flow = (await o.c.get(`${o.base}/reports/cash-flow`)).body;
      expect(flow.closing).toBe(held);
      expect(flow.totals.clients).toBe(11_100_000);
      expect(flow.accounts.find((x: { code: string }) => x.code === code).balance).toBe(held);
      expect((await o.c.get(`${o.base}/reports/glimpse`)).body.cash.amount).toBe(held);
      const sheet = (await o.c.get(`${o.base}/reports/balance-sheet?asOf=2026-12-31`)).body;
      expect(JSON.stringify(sheet)).toContain(`"code":"${code}"`);
      const step = (await o.c.get(`${o.base}/month-end/2026-12`)).body.steps.find((s: { key: string }) => s.key === 'bank_mpesa');
      expect(step.live.accounts.find((x: { code: string }) => x.code === code).balance).toBe(held);
    }
  });

  it('keeps an account’s history once it is archived', async () => {
    await journal(two, 'Bank charges on the old account', '6900', '1012', 40_000);
    await journal(two, 'Closing the old account', '1012', '1011', 40_000);
    const before = await pl(two, 'cash');
    expect(before.totals.profitAfterTax).toBe(9_000_000 - 40_000);
    expect((await two.c.put(`${two.base}/money-accounts/${old.id}`, { archived: true })).body.archived).toBe(true);
    expect((await pl(two, 'cash')).totals).toEqual(before.totals);
  });

  it('warns when an added account shows more paid out than came in', async () => {
    await journal(two, 'Airtime from the till', '6120', '1021', 20_000);
    const { notes } = (await two.c.get(`${two.base}/reports/trial-balance?${DAY}`)).body;
    expect(notes.find((n: { account?: string }) => n.account === '1021')).toMatchObject({ tone: 'critical' });
  });

  it('takes money paid back off income, without VAT, when it names its invoice, and shows it apart when it doesn’t', async () => {
    const before = [await pl(one, 'cash'), await pl(one, 'accrual')];
    expect(before[0].cash.untraced).toBeNull();
    // No page pays a refund yet, so today it is a journal, which names no document.
    await journal(one, 'Paid back to Jaribio', '1100', '1010', 1_160_000);
    const cash = await pl(one, 'cash');
    expect(cash.cash).toEqual({
      moneyIn: 14_100_000, goods: null,
      untraced: { in: { amount: 0, compare: null, count: 0, entries: [] }, out: { amount: 1_160_000, compare: null, count: 1, entries: [{ date: '2026-12-06', memo: 'Paid back to Jaribio', source: 'journal', amount: 1_160_000 }] }, large: true },
    });
    expect(cash.totals).toEqual(before[0].totals);
    expect((await one.c.get(`${one.base}/reports/profit-and-loss?from=2027-01-01&to=2027-01-31&basis=cash&compare=previous`)).body.cash.untraced).toMatchObject({ in: { amount: 0, compare: 0 }, out: { amount: 0, compare: 1_160_000, count: 0 }, large: false });
    // Put right by the opposite journal, both show: what came in is never taken from what went out.
    await journal(one, 'That was a mistake', '1010', '1100', 1_160_000);
    const both = { in: { amount: 1_160_000 }, out: { amount: 1_160_000 } };
    expect((await pl(one, 'cash')).cash.untraced).toMatchObject(both);
    // The same money, posted as Gate 2's refund will be: it names the invoice.
    const entry = randomUUID();
    await kit.pg.transaction(async (tx) => {
      await tx.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, is_adjusting)
        select $1, $2, (select max(seq) + 1 from journal_entries where company_id = $2), '2026-12-07', 'Refund', 'refund', $4, (select id::text from invoices where company_id = $2), $3, false`, [entry, one.companyId, one.userId, entry]);
      await tx.query(`insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '1100', 1160000, 0), ($1, $2, 2, '1010', 0, 1160000)`, [entry, one.companyId]);
    });
    const traced = await pl(one, 'cash');
    expect(traced.cash.untraced).toMatchObject(both);
    expect(traced.totals.revenue).toBe(before[0].totals.revenue - 1_000_000);
    const accrual = await pl(one, 'accrual');
    expect(accrual).toEqual(before[1]);
    expect(accrual.cash).toBeNull();
  });

  it('reads a reversal in the database as undoing its original: a payment taken back, and opening balances put right', async () => {
    const o = await onboard(kit, 'eve@back.co.ke', 'Taken Back Ltd');
    const clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B', email: 'pay@jaribio.co.ke' })).body.id;
    const inv = (await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-01', termsDays: 14, lines: [line('Managed IT support', 10_000_000)] })).body;
    const paid = (await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, { date: '2026-12-05', channel: 'bank', amount: 11_600_000, reference: 'FT77', requestKey: randomUUID() })).body;
    expect((await pl(o, 'cash')).totals.revenue).toBe(10_000_000);
    expect((await o.c.post(`${o.base}/receipts/${paid.receiptId}/reversal`, { reason: 'Recorded by mistake' })).status).toBe(201);
    const back = await pl(o, 'cash');
    expect([back.totals.revenue, back.cash.untraced, back.sections]).toEqual([0, null, []]);

    const csv = ['account_code,account_name,debit,credit', '1010,Bank,500000.00,', '2000,Trade payables,,200000.00', '3000,Share capital,,300000.00'].join('\n');
    const file = { csv, openingDate: '2026-11-30' };
    const preview = await o.c.post(`${o.base}/imports/opening-balances/preview`, file);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const saved = await o.c.post(`${o.base}/imports/opening-balances/confirm`, { ...file, fileHash: preview.body.fileHash, expected: { add: preview.body.counts.add, skip: preview.body.counts.skip } });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    const both = async () => (await o.c.get(`${o.base}/reports/profit-and-loss?from=2026-11-01&to=2026-12-31&basis=cash`)).body;
    expect((await both()).cash.untraced).toBeNull();
    expect((await o.c.post(`${o.base}/imports/opening-balances/reverse`, { reason: 'Wrong file' })).status).toBeLessThan(300);
    const after = await both();
    expect([after.cash.untraced, after.sections]).toEqual([null, []]);
  });

  it('tells a company with goods that its cash result leaves out their cost, from the first day it held any', async () => {
    const o = await onboard(kit, 'joy@goods.co.ke', 'Goods Ltd');
    const post = (date: string, memo: string, debit: string, credit: string, amount: number) => o.c.post(`${o.base}/journals`, { date, memo, lines: [{ account: debit, debit: amount }, { account: credit, credit: amount }] });
    await post('2026-10-05', 'Consulting', '1010', '4000', 100_000);
    await post('2026-11-05', 'Goods bought', '1200', '1010', 60_000_000);
    await post('2026-12-02', 'Goods sold', '1010', '4050', 100_000_000);
    await post('2026-12-02', 'What they cost', '5050', '1200', 40_000_000);
    const month = async (m: string, basis = 'cash') => (await o.c.get(`${o.base}/reports/profit-and-loss?from=2026-${m}-01&to=2026-${m}-30&basis=${basis}`)).body;
    expect((await month('10')).cash.goods).toBeNull();
    expect((await month('11')).cash).toMatchObject({ untraced: null, goods: { costOfGoodsSold: 0, paidForStock: 60_000_000, comparePaid: null } });
    // Bought before, sold now: nothing is missing from the money, and the cost still has to be said.
    const dec = await month('12');
    expect(dec.cash).toMatchObject({ untraced: null, goods: { costOfGoodsSold: 40_000_000, paidForStock: 0 } });
    expect([dec.totals.profitAfterTax, (await month('12', 'accrual')).totals.profitAfterTax]).toEqual([100_000_000, 60_000_000]);
    expect((await month('12', 'accrual')).cash).toBeNull();
  });
});
