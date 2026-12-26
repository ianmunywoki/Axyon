import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lookOver } from '../src/services/statement-payments.js';
import { asApp, makeKit, type Kit, type member } from './gate2-kit.js';
import { company, confirm, customRole, invoice, lineOn, team, type Co } from './inbox-kit.js';

// Who sees what beside a match (AP-025; G2-12): a statement's words stay with statements:view, a document's
// names with whoever may open it, and people who only confirm payments do all of their work without either.

type Mem = Awaited<ReturnType<typeof member>>;
let kit: Kit;
let co: Co;
let money: Mem;
let reader: Mem;
let bank: string;
const D = '2026-12-05';
const SECRET = 'NYAMBURA SALARY ADVANCE';
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const line = async (amount: number) => (await lineOn(kit, co.companyId, bank, amount, D, { description: SECRET, payer: 'NYAMBURA' })).line;
async function waiting(amount: number) {
  const l = await line(amount);
  await lookOver(kit.deps, co.companyId, bank);
  return { line: l, id: (await one<{ a: string }>(`select m.arrival_id as a from statement_match_lines x join statement_match_moves m on m.match_id = x.match_id where x.statement_line_id = $1 and x.live`, [l])).a };
}
const state = async (id: string) => (await one<{ s: string }>(`select state as s from arrivals where id = $1`, [id])).s;
const explained = async (l: string) => (await one<{ e: boolean }>(`select statement_line_explained($1) as e`, [l])).e;

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  co = await company(kit, 'ian@private.co.ke', 'Private Ltd');
  await customRole(kit, co.companyId, 'Money in only', ['payments:view', 'payments:create', 'payments:edit']);
  await customRole(kit, co.companyId, 'Statements only', ['statements:view', 'banking:edit']);
  const join = team(kit, co, 'private.co.ke');
  [money, reader] = [await join('Money in only'), await join('Statements only')];
  bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [co.companyId])).id;
}, 120_000);
afterAll(async () => { await kit?.close(); });

describe('somebody who sees payments and no statement', () => {
  it('confirms, parks, says it is the same payment, and undoes, for money from a statement', async () => {
    const inv = await invoice(co, 1_000_000);
    const [a, b, c] = [await waiting(11_100), await waiting(12_200), await waiting(13_300)];
    expect((await confirm(money.c, co.base, a.id, { outcome: 'invoices', invoiceIds: [inv.id] })).done.status).toBe(201);
    expect([await state(a.id), await explained(a.line)]).toEqual(['confirmed', true]);
    const parked = await confirm(money.c, co.base, b.id, { outcome: 'park' });
    expect(parked.done.status, JSON.stringify(parked.done.body)).toBe(201);
    expect([await state(b.id), await explained(b.line)]).toEqual(['parked', true]);
    // Typed by hand while its line waited: the two are one payment, and the line is answered by the typed one.
    const typed = await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: D, channel: 'bank', amount: 13_300, reference: 'PRIVATE13300', anotherPayment: true, requestKey: randomUUID() });
    expect(typed.status, JSON.stringify(typed.body)).toBe(201);
    expect((await confirm(money.c, co.base, c.id, { outcome: 'park' })).plan.body.error.code).toBe('MAY_BE_RECORDED');
    expect(await explained(c.line)).toBe(false);
    const same = await confirm(money.c, co.base, c.id, { outcome: 'same_payment', sameAs: typed.body.arrivalId });
    expect(same.done.status, JSON.stringify(same.done.body)).toBe(201);
    expect([await state(c.id), await explained(c.line)]).toEqual(['set_aside', true]);
    for (const x of [a, b]) {
      const plan = await money.c.post(`${co.base}/arrivals/${x.id}/undo/plan`);
      expect((await money.c.post(`${co.base}/arrivals/${x.id}/undo`, { reason: 'It was something else', stamp: plan.body.stamp })).status).toBeLessThan(300);
      expect([await state(x.id), await explained(x.line)]).toEqual(['to_confirm', false]);
    }
    expect((await one<{ n: number }>(`select count(*)::int as n from statement_match_lines where statement_line_id = any($1) and live`, [[a.line, b.line, c.line]])).n).toBe(3);
  });

  it('is told nothing of the statement: not by a page, a timeline, a list, or the database', async () => {
    const said: string[] = [];
    const ids = (await kit.pg.query<{ id: string }>(`select id from arrivals where company_id = $1`, [co.companyId])).rows.map((r) => r.id);
    for (const path of ['/arrivals/to-confirm', '/payments', '/home', ...['set_aside', 'parked', 'awaiting_approval', 'without_invoice'].map((s) => `/arrivals/decided?state=${s}`), ...ids.flatMap((id) => [`/arrivals/${id}`, `/arrivals/${id}/choices`])]) {
      said.push(JSON.stringify((await money.c.get(`${co.base}${path}`)).body));
    }
    expect(said.join('\n')).not.toMatch(/NYAMBURA|SALARY|STM[0-9A-F]{32}/i);
    for (const path of [`/money-accounts/${bank}/matching`, `/statement-lines/${randomUUID()}/choices`]) expect((await money.c.get(`${co.base}${path}`)).status, path).toBe(403);
    for (const path of ['/statement-matches', '/statement-matches/plan', `/statement-matches/${randomUUID()}/end`, `/statement-lines/${randomUUID()}/none-of-these`]) expect((await money.c.post(`${co.base}${path}`)).status, path).toBe(403);
    for (const t of ['statement_lines', 'statement_matches', 'statement_match_lines']) expect(await asApp(kit, co.companyId, money.id, async (q) => (await q(`select 1 from ${t}`)).rows.length), t).toBe(0);
  });
});

describe('somebody who sees statements and little else', () => {
  it('matches what is there, told what it is and never whose', async () => {
    const supplier = (await co.c.post(`${co.base}/suppliers`, { name: 'Siri Traders', kraPin: 'P051112225K', defaultAccount: '6130' })).body.id as string;
    const bill = await co.c.post(`${co.base}/bills`, { supplierId: supplier, billDate: '2026-12-01', supplierReference: 'SIRI-77', lines: [{ description: 'Paper', net: 50_000, vat: 'exempt', account: '6130' }] });
    expect(bill.status, JSON.stringify(bill.body)).toBe(201);
    const paid = await co.c.post(`${co.base}/bills/${bill.body.id}/payment`, { date: D, channel: 'bank', reference: 'SIRIPAY1' });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const run = randomUUID();
    await kit.pg.transaction(async (tx) => {
      await tx.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select $1::uuid, $2, max(seq) + 1, $3, 'Net pay for Wairimu', 'payroll', $1::uuid::text, $4 from journal_entries where company_id = $2`, [run, co.companyId, D, co.userId]);
      await tx.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '1010', 0, 60000), ($1, $2, 2, '3000', 60000, 0)`, [co.companyId, run]);
    });
    const [forBill, forPay, forClient] = [await line(-50_000), await line(-60_000), await line(13_300)];
    const looks = async (m: Mem | Co, l: string) => (await m.c.get(`${co.base}/statement-lines/${l}/choices`)).body;
    const seen = [await looks(reader, forBill), await looks(reader, forPay), await looks(reader, forClient)];
    expect(seen.map((c) => c.same.map((m: { what: string; detail: string | null; href: string | null }) => [m.what, m.detail, m.href]))).toEqual([[['A bill payment', null, null]], [['A payroll payment', null, null]], []]);
    const m = { lineIds: [forBill], moves: [{ entryId: seen[0].same[0].entryId, lineNo: seen[0].same[0].lineNo }] };
    const plan = await reader.c.post(`${co.base}/statement-matches/plan`, m);
    expect((await reader.c.post(`${co.base}/statement-matches`, { ...m, stamp: plan.body.stamp, requestKey: randomUUID() })).status).toBe(201);
    const page = (await reader.c.get(`${co.base}/money-accounts/${bank}/matching`)).body;
    expect(JSON.stringify([seen, plan.body, page])).not.toMatch(/Siri|SIRI|Wairimu|Jaribio/);
    // The owner, who may open the bill, is shown whose it is.
    expect((await co.c.get(`${co.base}/money-accounts/${bank}/matching`)).body.matches[0].moves[0]).toMatchObject({ what: 'A bill payment', detail: expect.stringContaining('Siri Traders'), href: `/spend/bills/${bill.body.id}` });
  });
});
