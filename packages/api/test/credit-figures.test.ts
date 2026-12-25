import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kit } from './gate2-kit.js';
import { accountOf, agrees, ask, at, company, creditKit, decide, invoice, pay, reported, stopClock, use, type Mem } from './credit-kit.js';
import { customRole, team, type Co } from './inbox-kit.js';

// M15 of the plan's review: "money received" is one figure wherever it is shown. A credit arrives in October,
// pays an invoice in November and is part refunded in December, beside an ordinary payment each month and one
// taken back. Home, Money in, the client's page, their connections, the project, the cash flow and the profit
// on cash basis are asked in each month.

let kit: Kit;
let co: Co;
let acc: Mem;
let approver: Mem;
let bank: string;
const get = async (path: string) => { const r = await co.c.get(`${co.base}${path}`); expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(200); return r.body; };
const typeIn = async (net: number, date: string, reference: string) => {
  const inv = await invoice(co, net, { issueDate: date, vat: 'exempt' });
  const r = await acc.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date, channel: 'bank', amount: net, reference, requestKey: crypto.randomUUID() });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.receiptId as string;
};
const cashOf = async (month: string) => (await get(`/reports/cash-flow?from=${month}-01&to=${month}-28`)).months[0].clients as number;
const incomeOf = async (month: string) => (await get(`/reports/profit-and-loss?from=${month}-01&to=${month}-28&basis=cash`)).totals.revenue as number;

beforeAll(async () => {
  kit = await creditKit('2026-10-06');
  co = await company(kit, 'ian@figures.co.ke', 'Figures Ltd');
  await customRole(kit, co.companyId, 'Approves', ['payments:view', 'payments:approve']);
  const join = team(kit, co, 'figures.co.ke');
  [acc, approver] = [await join('Accountant'), await join('Approves')];
  bank = await accountOf(kit, co, 'bank');
}, 120_000);
afterAll(async () => { await kit?.close(); stopClock(); });

/** Every page's figure for money received so far, and for this month; and what went back. */
async function pages(expected: { month: number; all: number; back: number }, count: number) {
  const home = await get('/home');
  expect(home.flow.paid, 'Home').toBe(expected.month);
  const list = await get('/payments');
  const month = new Date().toISOString().slice(0, 7);
  const live = (list.items as { date: string; amount: number; reversed: unknown; channel: string }[]).filter((r) => !r.reversed);
  expect(live.some((r) => r.channel === 'credit')).toBe(false);
  expect(live.filter((r) => r.date.startsWith(month)).reduce((t, r) => t + r.amount, 0), 'Money in').toBe(expected.month);
  expect(live.reduce((t, r) => t + r.amount, 0)).toBe(expected.all);
  // Given back has its own figure, and is never taken off what was received.
  expect((list.givenBack.items as { amount: number }[]).reduce((t, r) => t + r.amount, 0), 'given back').toBe(expected.back);
  const client = await get(`/clients/${co.clientId}`);
  expect(client.totals.received, 'the client').toBe(expected.all);
  const links = await get(`/clients/${co.clientId}/connections`);
  expect(links.payments, 'connections').toMatchObject({ count, total: expected.all });
  expect((links.payments.items as { fromCredit?: boolean }[]).some((p) => p.fromCredit)).toBe(false);
  // The books' own cash: what came in, less what went back.
  let cash = 0;
  for (const m of ['2026-10', '2026-11', '2026-12']) cash += await cashOf(m);
  expect(cash, 'cash flow').toBe(expected.all - expected.back);
  await agrees(kit, co);
}

describe('money received, across three months', () => {
  it('is the same figure on every page, on the day it arrived, whatever the credit does after', async () => {
    // October: 100,000 kept as credit, and an ordinary payment of 20,000.
    const c = await reported(kit, co, co.c, 100_000);
    await typeIn(20_000, '2026-10-06', 'FTOCT0001');
    await pages({ month: 120_000, all: 120_000, back: 0 }, 2);
    expect(await incomeOf('2026-10')).toBe(20_000); // held for the client: nobody's income yet

    // November: 40,000 of it pays an invoice. No money moves; on cash basis it is income now.
    at('2026-11-10');
    await typeIn(5_000, '2026-11-10', 'FTNOV0001');
    const inv = await invoice(co, 40_000, { issueDate: '2026-11-10', vat: 'exempt' });
    expect((await use(acc.c, co, inv.id)).done.body).toMatchObject({ amount: 40_000, status: 'paid' });
    await pages({ month: 5_000, all: 125_000, back: 0 }, 3);
    expect([await cashOf('2026-10'), await cashOf('2026-11'), await incomeOf('2026-10'), await incomeOf('2026-11')]).toEqual([120_000, 5_000, 20_000, 45_000]);
    const page = await get(`/clients/${co.clientId}`);
    expect(page.payments.filter((p: { fromCredit?: boolean }) => p.fromCredit)).toMatchObject([{ amount: 40_000, channel: 'credit' }]);

    // December: 30,000 goes back. No income and no cost, and what was received stays as it was.
    at('2026-12-08');
    const r = (await ask(acc.c, co, c.credit, 30_000, bank)).body.id;
    await decide(approver.c, co, r, 'approve');
    expect((await get('/payments')).givenBack).toEqual({ last30: 0, total: 0, items: [] });
    expect((await pay(acc.c, co, r)).status).toBe(200);
    const taken = await typeIn(7_000, '2026-12-08', 'FTDEC0001');
    await pages({ month: 7_000, all: 132_000, back: 30_000 }, 4);
    expect((await get('/payments')).givenBack).toMatchObject({ last30: 30_000, total: 1, items: [{ client: 'Jaribio Clinic', amount: 30_000, date: '2026-12-08' }] });
    expect([await cashOf('2026-12'), await incomeOf('2026-12')]).toEqual([7_000 - 30_000, 7_000]);
    const pl = await get('/reports/profit-and-loss?from=2026-12-01&to=2026-12-28&basis=cash');
    expect(pl.totals.profitAfterTax).toBe(7_000);

    // A payment taken back, and a refund taken back, leave no trace in either figure.
    expect((await co.c.post(`${co.base}/receipts/${taken}/reversal`, { reason: 'Typed twice' })).status).toBe(200);
    await pages({ month: 0, all: 125_000, back: 30_000 }, 3);
    expect((await co.c.post(`${co.base}/refunds/${r}/take-back`, { reason: 'Never sent' })).status).toBe(200);
    await pages({ month: 0, all: 125_000, back: 0 }, 3);
  });

  it('tax a client kept back is not money received, on Home as on Money in', async () => {
    const before = (await get('/home')).flow.paid as number;
    const wht = (await co.c.post(`${co.base}/clients`, { name: 'Keeps Tax Ltd', kraPin: 'P051400019Z', withholdsIncomeTax: true })).body.id as string;
    const inv = await invoice(co, 100_000, { issueDate: '2026-12-08', clientId: wht });
    expect((await acc.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: '2026-12-08', channel: 'bank', amount: 111_000, reference: 'FTWHT0001', requestKey: crypto.randomUUID() })).status).toBe(201);
    expect((await get('/home')).flow.paid - before).toBe(111_000);
    expect((await get(`/clients/${wht}`)).totals).toMatchObject({ received: 111_000, withheld: 5_000 });
  });

  it('a project counts the payments on its invoices, and names credit used on them without counting it', async () => {
    const project = (await co.c.post(`${co.base}/projects`, { name: 'Support year', clientId: co.clientId })).body.id as string;
    const task = await co.c.post(`${co.base}/projects/${project}/time`, { date: '2026-12-08', hours: 1, billable: true, description: 'Work' });
    void task;
    const inv = await invoice(co, 50_000, { issueDate: '2026-12-08', vat: 'exempt' });
    // The invoice made from the project's time, as projects.ts writes it.
    await kit.pg.exec('begin');
    await kit.pg.exec(`set local session_replication_role = replica`);
    const cols = (await kit.pg.query<{ c: string }>(`select column_name as c from information_schema.columns where table_name = 'time_bills' and is_nullable = 'NO' and column_default is null`)).rows.map((r) => r.c);
    const known: Record<string, unknown> = { company_id: co.companyId, project_id: project, invoice_id: inv.id, created_by: co.userId };
    const all = [...new Set([...cols, 'invoice_id'])];
    await kit.pg.query(`insert into time_bills (${all.join(', ')}) values (${all.map((_, i) => `$${i + 1}`).join(', ')})`, all.map((c) => known[c] ?? null));
    await kit.pg.exec('commit');
    await use(acc.c, co, inv.id, 30_000);
    const r = await acc.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: '2026-12-08', channel: 'bank', amount: 20_000, reference: 'FTPROJ001', requestKey: crypto.randomUUID() });
    expect(r.status).toBe(201);
    const p = (await get(`/projects/${project}/connections`)).payments;
    expect(p).toMatchObject({ count: 1, total: 20_000 });
    expect(p.items).toHaveLength(2);
    expect(p.items.filter((x: { fromCredit?: boolean }) => x.fromCredit)).toMatchObject([{ amount: 30_000 }]);
  });
});
