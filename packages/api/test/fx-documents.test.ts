import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, type Kit } from './gate2-kit.js';
import { docLine as line, dollarCompany, fxCompany, fxKit, kenyaDay, PAY_IN_DOLLARS, type DollarCompany } from './fx-kit.js';
import { makeDueDrafts } from '../src/services/recurring.js';

// Dollar documents (part FX-2), through the API. The database's own refusals: fx-documents-guard.test.ts.

let kit: Kit;
let co: DollarCompany;
const TODAY = kenyaDay();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const refused = (r: { status: number; body: any }) => [r.status, r.body?.error?.code];

beforeAll(async () => {
  kit = await fxKit();
  co = await dollarCompany(kit, 'Harbour Ltd');
}, 180_000);
afterAll(async () => {
  await kit?.close();
});

describe('issuing in dollars', () => {
  it('issue_line_by_line: shillings in the books at the day’s rate, dollars on what is owed, and no gain or loss', async () => {
    const inv = await co.ok(co.invoice(), 201);
    expect(inv).toMatchObject({ net: 12_900_000, vat: 2_064_000, gross: 14_964_000, outstanding: 14_964_000, currency: 'USD', status: 'issued' });
    expect(inv.foreign).toEqual({ net: 100_000, vat: 16_000, gross: 116_000, credited: 0, owed: 116_000, rate: '129.000000', rateDate: TODAY, rateSource: 'entered', rateSince: null });
    expect(inv.lines[0]).toMatchObject({ net: 12_900_000, fx: { rate: 100_000, net: 100_000, vat: 16_000 } });
    expect(inv.lines[0]).not.toHaveProperty('rate');
    expect(await co.entry(inv.journalEntryId)).toEqual([
      { account: '1100', debit: 14_964_000, credit: 0, dollars: 116_000 }, { account: '4010', debit: 0, credit: 12_900_000, dollars: null }, { account: '2100', debit: 0, credit: 2_064_000, dollars: null }]);
    expect(await co.owedInDollars()).toEqual({ books: 116_000, invoices: 116_000 });
    const log = await co.one<{ detail: object }>(`select detail from audit_log where action = 'invoice.issued' and target_id = $1`, [inv.id]);
    expect(log.detail).toMatchObject({ gross: 14_964_000, currency: 'USD', foreignGross: 116_000, rate: '129.000000', rateDate: TODAY });
  });

  it('three_vat_lines_at_an_awkward_rate: each line is rounded once, and totals are the sums', async () => {
    const own = await dollarCompany(kit, 'Awkward Ltd');
    await own.rate('129.4567');
    const inv = await own.ok(own.invoice({ lines: [line('A', 33_333, { quantity: 1.5 }), line('B', 7, { vat: 'reduced' }), line('C', 99_999, { vat: 'zero' })] }), 201);
    const [a, b, c] = inv.lines;
    expect([a.fx.net, a.fx.vat, a.net]).toEqual([50_000, 8_000, 6_472_835]);
    expect([b.fx.net, b.fx.vat, b.net]).toEqual([7, 1, 906]);
    expect(inv.net).toBe(a.net + b.net + c.net);
    expect(inv.vat).toBe(Math.round(6_472_835 * 0.16) + Math.round(906 * 0.08));
    // The VAT page adds up the same shillings.
    const month = (await own.ok(own.owner.c.get(`${own.base}/reports/vat?from=${TODAY}&to=${TODAY}`))).months[0];
    expect(month).toMatchObject({ standard: a.net, reduced: b.net, zero: c.net, outputVat: inv.vat });
  });

  it('typed_shillings_ignored: figures, rates and people sent beside the dollars count for nothing', async () => {
    const inv = await co.ok(co.invoice({ net: 1, gross: 1, fx_rate_used: '500', rate: '500', foreign: { gross: 1 }, createdBy: randomUUID(), lines: [{ ...line('Advice', 100_000), net: 5, fx: { net: 9, vat: 9 } }] }), 201);
    expect(inv).toMatchObject({ gross: 14_964_000, foreign: { gross: 116_000, rate: '129.000000' } });
  });

  it('no_rate_nothing_issued, and never dated ahead', async () => {
    expect(refused(await co.invoice({ issueDate: kenyaDay(-20) }))).toEqual([422, 'RATE_NEEDED']);
    expect(refused(await co.invoice({ issueDate: kenyaDay(1) }))).toEqual([400, 'INVALID_DATE']);
    expect(refused(await co.invoice({ currency: 'EUR' }))).toEqual([400, 'INVALID_CURRENCY']);
  });

  it('weekend_takes_friday: a day without a rate takes the last one, and says whose day it is', async () => {
    const inv = await co.ok(co.invoice({ issueDate: kenyaDay(-1) }), 201);
    expect(inv.foreign).toMatchObject({ rateDate: kenyaDay(-3), rate: '129.000000' });
  });

  it('rate_changed_since_shown: nothing is issued at a rate the person did not see', async () => {
    const own = await dollarCompany(kit, 'Seen Ltd');
    const shown = (await own.ok(own.owner.c.get(`${own.base}/currencies`))).items[0].rate.id;
    const first = await own.ok(own.invoice({ seenRateId: shown }), 201);
    await own.rate('130');
    const r = await own.invoice({ seenRateId: shown });
    expect(refused(r)).toEqual([409, 'RATE_CHANGED']);
    expect(r.body.error.details.rate.rate).toBe('130.000000');
    // The one issued keeps its rate for good, and its page says the day's was corrected since.
    expect((await own.ok(own.owner.c.get(`${own.base}/invoices/${first.id}`))).foreign).toMatchObject({ rate: '129.000000', rateSince: '130.000000' });
  });

  it('a rate over 5% away is not used by whoever typed it, the owner excepted', async () => {
    const own = await fxCompany(kit, 'Typist Ltd');
    await own.on();
    await own.rate('129', kenyaDay(-1));
    const client = await own.ok(own.owner.c.post(`${own.base}/clients`, { name: 'Any', kraPin: 'P051234567A' }), 201);
    await own.ok(own.billing.c.post(`${own.usd}/rates`, { rate: '140', rateAgain: '140', date: TODAY, source: 'entered', note: 'Equity Bank', seenVersion: 0 }), 201);
    const body = { clientId: client.id, issueDate: TODAY, currency: 'USD', lines: [line('Advice', 100)] };
    expect(refused(await own.billing.c.post(`${own.base}/invoices`, body))).toEqual([403, 'FORBIDDEN']);
    expect((await own.accountant.c.post(`${own.base}/invoices`, body)).status).toBe(201);
    expect((await own.owner.c.post(`${own.base}/invoices`, body)).status).toBe(201);
  });

  it('goods, mileage and time: rates in shillings stay on invoices in shillings', async () => {
    expect(refused(await co.invoice({ lines: [{ description: 'Trip', vat: 'standard', tripIds: [randomUUID()] }] }))).toEqual([422, 'MILEAGE_IN_SHILLINGS']);
  });

  it('not_registered_no_vat: in dollars either', async () => {
    const own = await dollarCompany(kit, 'Unticked Ltd');
    await kit.pg.query(`update companies set vat_registered = false where id = $1`, [own.companyId]);
    expect(refused(await own.invoice())).toEqual([422, 'VAT_NOT_REGISTERED']);
    expect((await own.ok(own.invoice({ lines: [line('Advice', 100_000, { vat: 'exempt' })] }), 201)).foreign).toMatchObject({ vat: 0, gross: 100_000 });
  });

  it('who may: as for any invoice, and another company sees nothing', async () => {
    const inv = await co.ok(co.invoice({}, co.billing), 201);
    expect(refused(await co.invoice({}, co.viewer))).toEqual([403, 'FORBIDDEN']);
    const other = await fxCompany(kit, 'Elsewhere Ltd');
    expect((await other.owner.c.get(`${other.base}/invoices/${inv.id}`)).status).toBe(404);
    expect((await co.viewer.c.get(`${co.base}/invoices/${inv.id}`)).body.foreign.gross).toBe(116_000);
  });
});

describe('crediting', () => {
  it('credit_in_parts_back_to_nil, at the invoice’s own rate whatever the day’s is', async () => {
    const own = await dollarCompany(kit, 'Parts Ltd');
    await own.rate('129.4567');
    const inv = await own.ok(own.invoice({ lines: [line('A', 33_333), line('B', 1_001, { vat: 'reduced' })] }), 201);
    await own.rate('131');
    const credit = (body: object) => own.owner.c.post(`${own.base}/invoices/${inv.id}/credit-notes`, { date: TODAY, reason: 'Agreed less', ...body });
    const first = await own.ok(credit({ lines: [{ line: 0, net: 11_111 }] }), 201);
    expect(first).toMatchObject({ currency: 'USD', foreign: { net: 11_111, vat: 1_777, rate: '129.456700' } });
    const part = await own.ok(own.owner.c.get(`${own.base}/invoices/${inv.id}`));
    expect(part).toMatchObject({ status: 'issued', foreign: { credited: 12_888, owed: inv.foreign.gross - 12_888 } });
    expect(part.outstanding).toBe(inv.gross - first.gross);
    expect(await own.owedInDollars()).toEqual({ books: part.foreign.owed, invoices: part.foreign.owed });
    expect(refused(await credit({ lines: [{ line: 0, net: 22_223 }] }))).toEqual([400, 'INVALID_LINES']);
    const second = await own.ok(credit({ lines: [{ line: 0, net: 7 }, { line: 1, net: 500 }] }), 201);
    const last = await own.ok(credit({ full: true }), 201);
    const notes = [first, second, last];
    for (const k of ['net', 'vat', 'gross'] as const) {
      expect(notes.reduce((t, n) => t + n[k], 0), k).toBe(inv[k]);
      expect(notes.reduce((t, n) => t + n.foreign[k], 0), k).toBe(inv.foreign[k]);
    }
    expect(await own.ok(own.owner.c.get(`${own.base}/invoices/${inv.id}`))).toMatchObject({ status: 'credited', outstanding: 0, foreign: { owed: 0 } });
    expect(await own.owedInDollars()).toEqual({ books: 0, invoices: 0 });
    // Nothing of it is a gain or a loss.
    expect(await own.one(`select count(*)::int as n from journal_lines where company_id = $1 and account_code in ('4510', '7010', '4515', '7015')`, [own.companyId])).toEqual({ n: 0 });
  });
});

describe('quotes', () => {
  it('quote_converted_at_the_invoice_day, in dollars, and the client sees no shillings on it', async () => {
    const own = await dollarCompany(kit, 'Quoted Ltd');
    const q = await own.ok(own.owner.c.post(`${own.base}/quotes`, { clientId: own.client.id, issueDate: kenyaDay(5), currency: 'USD', lines: [line('Build', 200_000)] }), 201);
    expect(q).toMatchObject({ gross: 29_928_000, currency: 'USD', foreign: { gross: 232_000 } });
    const { token } = await own.ok(own.owner.c.post(`${own.base}/documents/quote/${q.id}/link`), 200);
    const open = (await new Client(kit.app).get(`/v1/public/documents/${token}`)).body;
    expect(open).toMatchObject({ currency: 'USD', foreign: { gross: 232_000, lines: [{ rate: 200_000, net: 200_000 }] }, issuer: { paymentInstructions: PAY_IN_DOLLARS } });
    expect(JSON.stringify(open)).not.toMatch(/29928000|25800000|129/);
    await own.rate('131');
    const inv = await own.ok(own.owner.c.post(`${own.base}/quotes/${q.id}/convert`), 201);
    expect(inv).toMatchObject({ gross: 30_392_000, foreign: { gross: 232_000, rate: '131.000000' } });
    expect((await own.ok(own.owner.c.get(`${own.base}/quotes`))).at(0) ?? {}).toMatchObject({ status: 'converted', foreign: { gross: 232_000 } });
  });
});

describe('repeating', () => {
  const schedule = (c: DollarCompany, over: object = {}) => c.owner.c.post(`${c.base}/recurring-invoices`, {
    clientId: c.client.id, frequency: 'monthly', dayOfMonth: Number(TODAY.slice(8)), startDate: TODAY, currency: 'USD', lines: [line('Care', 50_000)], ...over });
  it('repeating_in_dollars: drafts hold dollars alone, and take the rate of the day they are issued', async () => {
    const own = await dollarCompany(kit, 'Repeat Ltd');
    const s = await own.ok(schedule(own), 201);
    expect(s).toMatchObject({ currency: 'USD', net: null, foreign: { net: 50_000, vat: 8_000, gross: 58_000 }, made: 1 });
    const [draft] = await own.ok(own.owner.c.get(`${own.base}/recurring-drafts`));
    expect(draft).toMatchObject({ currency: 'USD', gross: null, foreign: { gross: 58_000 } });
    expect(JSON.stringify(draft.lines)).not.toContain('"net":6450000');
    const home = (await own.ok(own.owner.c.get(`${own.base}/home`))).attention.find((a: { kind: string }) => a.kind === 'recurring_drafts');
    expect(home).toMatchObject({ count: 1, amount: 0, foreignAmount: 58_000 });
    const issue = (body: object) => own.owner.c.post(`${own.base}/recurring-drafts/${draft.id}/issue`, { clientId: own.client.id, issueDate: TODAY, lines: [line('Care', 50_000)], ...body });
    expect(refused(await issue({ currency: 'KES' }))).toEqual([400, 'INVALID_CURRENCY']);
    expect((await own.ok(issue({}), 201)).foreign).toMatchObject({ gross: 58_000, rate: '129.000000' });
  });

  it('one that waits for dollars holds up no other (must 8)', async () => {
    const own = await dollarCompany(kit, 'Waits Ltd');
    // Set up before today, so nothing is made yet; then dollars go off, and the day comes.
    const mine = await own.ok(schedule(own, { startDate: kenyaDay(1), dayOfMonth: undefined, lastDay: true }), 201);
    const kes = await own.ok(schedule(own, { startDate: kenyaDay(1), dayOfMonth: undefined, lastDay: true, currency: 'KES' }), 201);
    await own.ok(own.owner.c.post(`${own.usd}/off`));
    const run = () => kit.pg.transaction(async (tx) => {
      await tx.exec('set local role axyon_app');
      await tx.query(`select set_config('app.company_id', $1, true)`, [own.companyId]);
      return makeDueDrafts(tx as never, mine.nextDate);
    });
    expect(await run()).toBe(1);
    const view = async (id: string) => own.ok(own.owner.c.get(`${own.base}/recurring-invoices/${id}`));
    expect(await view(mine.id)).toMatchObject({ made: 0, nextDate: mine.nextDate, waitsForDollars: true });
    expect(await view(kes.id)).toMatchObject({ made: 1 });
    await own.on();
    expect(await run()).toBe(1);
    expect((await view(mine.id)).waitsForDollars).toBeUndefined();
  });
});

describe('what a client is shown, and how it can be paid', () => {
  it('how_to_pay_never_the_paybill, and the link says the rate and no more about it', async () => {
    const inv = await co.ok(co.invoice(), 201);
    expect(inv.issuer.paymentInstructions).toBe(PAY_IN_DOLLARS);
    const { token } = await co.ok(co.owner.c.post(`${co.base}/documents/invoice/${inv.id}/link`), 200);
    const pub = new Client(kit.app);
    const doc = (await pub.get(`/v1/public/documents/${token}`)).body;
    expect(doc.foreign).toEqual({ lines: [{ description: 'Advice', quantity: 1, rate: 100_000, net: 100_000, vat: 'standard' }], net: 100_000, vat: 16_000, gross: 116_000, credited: 0, rate: '129.000000', rateDay: TODAY, rateSource: 'entered' });
    expect(JSON.stringify(doc)).not.toMatch(/522522|Equity Bank, mean|fx_rate/);
    // Not payable online, whatever is switched on.
    const pay = (await pub.get(`/v1/public/documents/${token}/pay`)).body;
    expect(pay).toMatchObject({ amount: 0, paystack: false, mpesa: false, currency: 'USD' });
    // With no dollar text, nothing is said: never the shilling one.
    const own = await dollarCompany(kit, 'Silent Ltd');
    await own.ok(own.owner.c.put(own.usd, { paymentInstructions: null }));
    expect((await own.ok(own.invoice(), 201)).issuer.paymentInstructions).toBeNull();
  });

  it('every_payment_route_refuses, in words, and records nothing', async () => {
    const inv = await co.ok(co.invoice(), 201);
    const pay = await co.owner.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: TODAY, channel: 'bank', amount: 14_964_000, reference: 'FT2612', requestKey: randomUUID() });
    expect(refused(pay)).toEqual([422, 'DOLLARS_NOT_PAID_YET']);
    expect(pay.body.error.message).toContain(inv.number);
    expect(await co.one(`select count(*)::int as n from receipts where invoice_id = $1`, [inv.id])).toEqual({ n: 0 });
  });
});

describe('what is owed', () => {
  it('is in shillings everywhere, with the dollars beside it', async () => {
    const own = await dollarCompany(kit, 'Owed Ltd');
    const usd = await own.ok(own.invoice(), 201);
    await own.ok(own.invoice({ currency: undefined, lines: [line('In shillings', 100_000)] }), 201);
    const total = 14_964_000 + 116_000;
    const list = await own.ok(own.owner.c.get(`${own.base}/invoices`));
    const rows = (list.items ?? list) as { id: string; foreign?: object; outstanding: number }[];
    expect(rows.find((r) => r.id === usd.id)).toMatchObject({ outstanding: 14_964_000, currency: 'USD', foreign: { gross: 116_000, owed: 116_000 } });
    expect(rows.find((r) => r.id !== usd.id)).not.toHaveProperty('foreign');
    expect(await own.ok(own.owner.c.get(`${own.base}/invoices/summary`))).toMatchObject({ owed: total, foreignOwed: 116_000 });
    expect((await own.ok(own.owner.c.get(`${own.base}/clients/${own.client.id}`))).totals).toMatchObject({ owed: total, foreignOwed: 116_000 });
    expect(await own.ok(own.owner.c.get(`${own.base}/reports/aged-receivables`))).toMatchObject({ total, foreignTotal: 116_000 });
    expect((await own.ok(own.owner.c.get(`${own.base}/home`))).receivables).toMatchObject({ total, foreignOwed: 116_000 });
  });

  it('kes_company_sees_no_currency: not a word of it in any answer', async () => {
    const own = await fxCompany(kit, 'Shillings Ltd');
    const client = await own.ok(own.owner.c.post(`${own.base}/clients`, { name: 'Local', kraPin: 'P051234567A' }), 201);
    const inv = await own.ok(own.owner.c.post(`${own.base}/invoices`, { clientId: client.id, issueDate: TODAY, lines: [line('Advice', 100)] }), 201);
    for (const url of [`invoices/${inv.id}`, 'invoices', 'invoices/summary', `clients/${client.id}`, 'clients', 'reports/aged-receivables', 'home', 'quotes']) {
      expect(JSON.stringify((await own.owner.c.get(`${own.base}/${url}`)).body), url).not.toMatch(/foreign|"currency"|defaultCurrency|"fx"/);
    }
    expect(refused(await own.owner.c.post(`${own.base}/invoices`, { clientId: client.id, issueDate: TODAY, currency: 'USD', lines: [line('Advice', 100)] }))).toEqual([409, 'CURRENCY_OFF']);
    expect(refused(await own.owner.c.put(`${own.base}/clients/${client.id}`, { defaultCurrency: 'USD' }))).toEqual([409, 'CURRENCY_OFF']);
  });

  it('a client can start in dollars, and off_then_on: what is issued stays, and can be credited', async () => {
    const own = await dollarCompany(kit, 'Switch Ltd');
    expect(await own.ok(own.owner.c.put(`${own.base}/clients/${own.client.id}`, { defaultCurrency: 'USD' }))).toMatchObject({ defaultCurrency: 'USD' });
    const inv = await own.ok(own.invoice(), 201);
    await own.ok(own.owner.c.post(`${own.usd}/off`));
    expect(refused(await own.invoice())).toEqual([409, 'CURRENCY_OFF']);
    expect((await own.owner.c.post(`${own.base}/invoices/${inv.id}/credit-notes`, { date: TODAY, reason: 'Cancelled', full: true })).status).toBe(201);
    // Another change to the client doesn't trip over the currency they already had.
    await own.ok(own.owner.c.put(`${own.base}/clients/${own.client.id}`, { notes: 'Prefers email' }));
    await own.on();
    expect((await own.invoice()).status).toBe(201);
  });
});
