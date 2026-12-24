import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FROM_BANK, fxCompany, fxKit, kenyaDay, type FxCompany } from './fx-kit.js';
import { line, onboard, type Kit } from './gate2-kit.js';

// Part FX-1 through the API: switching USD on, the day's rates, dollar accounts, and journals in dollars.
// What the database refuses on its own is in fx-guard.test.ts.

let kit: Kit;
let n = 0;
let co: FxCompany;
const TODAY = kenyaDay();
beforeAll(async () => {
  kit = await fxKit();
}, 120_000);
afterAll(async () => {
  await kit?.close();
});
const fresh = async () => fxCompany(kit, `Dollar ${'abcdefghijklmnopqrstuvwxyz'[n++]} Ltd`);
const entriesOf = async (c: FxCompany) => (await c.one<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1`, [c.companyId])).n;
const refused = (r: { status: number; body: { error: { code: string } } }) => [r.status, r.body.error.code];

describe('switching US dollars on', () => {
  beforeAll(async () => {
    co = await fresh();
  }, 60_000);

  it('is the owner’s, posts nothing, and is refused to anyone else before anything is read', async () => {
    for (const who of [co.accountant, co.billing, co.viewer, co.sales, co.partner]) {
      // Another currency code would be 404: permission comes first.
      expect((await who.c.put(`${co.base}/currencies/EUR`, { on: true })).status).toBe(403);
      expect((await who.c.put(co.usd, { on: true })).status).toBe(403);
      expect((await who.c.post(`${co.usd}/off`)).status).toBe(403);
    }
    expect((await co.owner.c.put(`${co.base}/currencies/EUR`, { on: true })).status).toBe(404);
    expect(refused(await co.owner.c.put(co.usd, { paymentInstructions: 'Equity' }))).toEqual([409, 'CURRENCY_OFF']);
    const before = await entriesOf(co);
    const r = await co.on();
    expect(r.items[0]).toMatchObject({ currency: 'USD', on: true, rate: null, can: { change: true, type: true, correct: true } });
    expect(await entriesOf(co)).toBe(before);
    expect((await co.one(`select action from audit_log where company_id = $1 and target_type = 'currency'`, [co.companyId])).action).toBe('currency.enabled');
  });

  it('keeps "How to pay" whole in the log, before and after, and shows it only to people who see invoices', async () => {
    await co.ok(co.owner.c.put(co.usd, { paymentInstructions: 'Equity Bank\nAccount 0123' }));
    await co.ok(co.owner.c.put(co.usd, { paymentInstructions: 'Wise\nAccount 9' }));
    const { rows } = await kit.pg.query<{ detail: { before: { paymentInstructions: string }; after: { paymentInstructions: string } } }>(
      `select detail from audit_log where company_id = $1 and action = 'currency.changed' order by id`, [co.companyId]);
    expect(rows.at(-1)!.detail).toMatchObject({ before: { paymentInstructions: 'Equity Bank\nAccount 0123' }, after: { paymentInstructions: 'Wise\nAccount 9' } });
    expect((await co.ok(co.billing.c.get(`${co.base}/currencies`))).items[0].paymentInstructions).toBe('Wise\nAccount 9');
    for (const bad of ['a\u202eb', 'a\u0007b', 'x'.repeat(501), 5]) expect((await co.owner.c.put(co.usd, { paymentInstructions: bad })).status).toBe(400);
  });

  it('shows the rates to whoever sees invoices, money in, the bank or journals, and nobody else', async () => {
    for (const who of [co.accountant, co.billing, co.viewer]) expect((await who.c.get(`${co.usd}/rates`)).status).toBe(200);
    for (const url of [`${co.base}/currencies`, `${co.usd}/rates`, `${co.usd}/balances`]) expect((await co.sales.c.get(url)).status).toBe(403);
    // Balances: the bank or the reports. Billing has neither.
    expect((await co.billing.c.get(`${co.usd}/balances`)).status).toBe(403);
    for (const who of [co.accountant, co.viewer]) expect((await who.c.get(`${co.usd}/balances`)).body).toEqual({ items: [] });
    const other = await onboard(kit, 'boss@elsewhere.example', 'Elsewhere Ltd');
    expect((await other.c.get(`${co.usd}/rates`)).status).toBe(404);
  });

  it('off takes no new rate, account or journal, and says so', async () => {
    const c = await fresh();
    await c.on();
    await c.rate('129');
    const a = await c.account();
    const e = await c.dollarsIn(a.ledgerAccount, 1_290_000, 10_000);
    await c.ok(c.owner.c.post(`${c.usd}/off`));
    expect(refused(await c.owner.c.post(`${c.usd}/off`))).toEqual([409, 'CURRENCY_OFF']);
    expect(refused(await c.owner.c.post(`${c.usd}/rates`, { rate: '130', date: TODAY, ...FROM_BANK, seenVersion: 1 }))).toEqual([409, 'CURRENCY_OFF']);
    expect(refused(await c.owner.c.post(`${c.base}/money-accounts`, { kind: 'bank', name: 'More', currency: 'USD' }))).toEqual([409, 'CURRENCY_OFF']);
    expect(refused(await c.owner.c.post(`${c.base}/journals`, { date: TODAY, memo: 'More', lines: [{ account: a.ledgerAccount, debit: 129, foreign: { currency: 'USD', amount: 1 } }, { account: '3400', credit: 129 }] }))).toEqual([409, 'CURRENCY_OFF']);
    // What is recorded is still read.
    expect((await c.ok(c.owner.c.get(`${c.usd}/balances`))).items[0]).toMatchObject({ foreign: 10_000, kes: 1_290_000, uneven: false });
    expect(e.id).toBeTruthy();
    expect((await c.on()).items[0].on).toBe(true);
  });
});

describe('the day’s rate', () => {
  beforeEach(async () => {
    co = await fresh();
    await co.on();
  }, 60_000);
  const type = (who: { c: FxCompany['owner']['c'] }, rate: unknown, o: Record<string, unknown> = {}) => who.c.post(`${co.usd}/rates`, { rate, date: TODAY, ...FROM_BANK, ...o });

  it('the first ever is the owner’s; then Billing types the day’s, can’t correct it, and nor can the Accountant', async () => {
    expect((await type(co.accountant, '129')).status).toBe(403);
    expect((await type(co.owner, '129.5', { date: kenyaDay(-1) })).status).toBe(201);
    const first = await co.ok(type(co.billing, '129.123456'), 201);
    expect(first).toMatchObject({ entered: true, rate: { rate: '129.123456', version: 1, date: TODAY } });
    // Must 1 of the review: a correction is the owner's, or someone's who may approve journals. invoices:edit is not enough.
    for (const who of [co.billing, co.accountant]) expect((await type(who, '129.2', { seenVersion: 1 })).status).toBe(403);
    expect((await co.ok(type(co.partner, '129.2', { seenVersion: 1 }), 201)).rate.version).toBe(2);
    expect((await co.ok(type(co.owner, '129.3', { seenVersion: 2 }), 201)).rate.version).toBe(3);
    const list = (await co.ok(co.viewer.c.get(`${co.usd}/rates`))).items;
    expect(list.map((r: { rate: string; version: number; current: boolean }) => [r.rate, r.version, r.current])).toEqual([
      ['129.300000', 3, true], ['129.200000', 2, false], ['129.123456', 1, false], ['129.500000', 1, true]]);
    const { rows } = await kit.pg.query<{ action: string; detail: { before: string } }>(`select action, detail from audit_log where company_id = $1 and target_type = 'fx_rate' order by id`, [co.companyId]);
    expect(rows.map((r) => [r.action, r.detail.before])).toEqual([['fx_rate.corrected', null], ['fx_rate.entered', null], ['fx_rate.corrected', '129.123456'], ['fx_rate.corrected', '129.200000']]);
  });

  it('a first rate for a past day is a correction (must 2), and needs an earlier day to stand on', async () => {
    await co.rate('129');
    expect((await type(co.partner, '129.1', { date: kenyaDay(-1) })).status).toBe(403);
    await co.rate('129', kenyaDay(-7));
    expect((await type(co.billing, '129.1', { date: kenyaDay(-1) })).status).toBe(403);
    expect((await type(co.accountant, '129.1', { date: kenyaDay(-1) })).status).toBe(403);
    // And it needs a note, whatever its source: Monday to Friday, from the Central Bank.
    const weekday = [-1, -2, -3].map(kenyaDay).find((d) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()))!;
    expect(refused(await type(co.owner, '129.1', { date: weekday, source: 'cbk', note: null }))).toEqual([400, 'NOTE_REQUIRED']);
    expect((await type(co.partner, '129.1', { date: weekday, source: 'cbk', note: 'Forgot it on the day' })).status).toBe(201);
  });

  it('holds 5% and 20% to the exact figure', async () => {
    await co.rate('100', kenyaDay(-1));
    // Exactly 5% goes in; a hair over is typed again, and the same both times.
    const over = await type(co.billing, '105.000001');
    expect(refused(over)).toEqual([422, 'TYPE_IT_AGAIN']);
    expect(over.body.error.details.compared).toEqual({ date: kenyaDay(-1), rate: '100.000000' });
    expect(refused(await type(co.billing, '105.000001', { rateAgain: '105.00001' }))).toEqual([422, 'RATES_DIFFER']);
    // 20% exactly by Billing, typed twice; a hair over is the owner's.
    expect((await type(co.billing, '120.000001', { rateAgain: '120.000001' })).status).toBe(403);
    expect((await co.ok(type(co.billing, '120', { rateAgain: '120.0' }), 201)).rate.rate).toBe('120.000000');
    const c2 = await co.one<{ t: boolean }>(`select typed_twice as t from fx_rates where company_id = $1 and rate_date = $2`, [co.companyId, TODAY]);
    expect(c2.t).toBe(true);
    // The correction is compared with the other days, not with the version it replaces: 126 is 5% from 120, and 26% from 100.
    expect(refused(await type(co.owner, '126', { seenVersion: 1 }))).toEqual([422, 'TYPE_IT_AGAIN']);
    expect((await type(co.partner, '126', { seenVersion: 1, rateAgain: '126' })).status).toBe(403);
    // And with the version it replaces, and the day's first: 105 is 12.5% from 120.
    expect(refused(await type(co.owner, '105', { seenVersion: 1 }))).toEqual([422, 'TYPE_IT_AGAIN']);
    expect((await type(co.partner, '105', { seenVersion: 1, rateAgain: '105' })).status).toBe(201);
  });

  it('small steps over neighbouring days are stopped by the month around them', async () => {
    let r = 100;
    for (const d of [-6, -5, -4, -3]) {
      await co.rate(r.toFixed(2), kenyaDay(d));
      r *= 1.045;
    }
    // 119.25 is 4.5% from the day before it, and 19% from the first: the next step passes 20%.
    expect((await type(co.partner, '119.25', { date: kenyaDay(-2) })).status).toBe(201);
    expect((await type(co.partner, '124.60', { date: kenyaDay(-1), rateAgain: '124.60' })).status).toBe(403);
  });

  it('two days can’t walk each other up: the reviewer’s 129 to 231.40 (review of pull request 79, H1)', async () => {
    await co.rate('129', kenyaDay(-3));
    await co.rate('129');
    const now: Record<string, { rate: number; v: number }> = { [kenyaDay(-3)]: { rate: 129, v: 1 }, [TODAY]: { rate: 129, v: 1 } };
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const [day, from] = i % 2 ? [kenyaDay(-3), TODAY] : [TODAY, kenyaDay(-3)];
      const next = (now[from!]!.rate * 1.0499).toFixed(4);
      // First once, as the reviewer sent it; then typed twice, as a determined person would.
      let r = await type(co.partner, next, { date: day, seenVersion: now[day!]!.v });
      if (r.status === 422) r = await type(co.partner, next, { date: day, seenVersion: now[day!]!.v, rateAgain: next });
      statuses.push(r.status);
      if (r.status === 201) now[day!] = { rate: Number(next), v: r.body.rate.version };
    }
    expect(statuses.filter((s) => s === 201).length).toBeLessThan(6);
    expect(statuses.at(-1)).toBe(403);
    expect(Math.max(...Object.values(now).map((x) => x.rate))).toBeLessThanOrEqual(154.8);
  });

  it('the same rate twice writes one row, and an old page is told what changed', async () => {
    await co.rate('129');
    expect((await type(co.billing, '129.0')).body).toMatchObject({ entered: false, rate: { version: 1 } });
    const late = await type(co.owner, '130', { seenVersion: 0 });
    expect(refused(late)).toEqual([409, 'RATE_CHANGED']);
    expect(late.body.error.details.current).toMatchObject({ rate: '129.000000', version: 1 });
    expect((await co.one<{ n: number }>(`select count(*)::int as n from fx_rates where company_id = $1`, [co.companyId])).n).toBe(1);
  });

  it('takes only a rate written plainly, for a day that has come, in open books', async () => {
    for (const bad of [129, '129,5', '1e2', '129.1234567', '-129', '', ' ', '1290', null, '٣'] as unknown[]) expect((await type(co.owner, bad)).status, String(bad)).toBe(400);
    for (const far of ['12.9', '0.0077', '19.99']) expect(refused(await type(co.owner, far)), far).toEqual([422, 'RATE_OUT_OF_RANGE']);
    expect((await type(co.owner, '129', { date: kenyaDay(1) })).status).toBe(400);
    expect((await type(co.owner, '129', { source: 'guess' })).status).toBe(400);
    expect(refused(await type(co.owner, '129', { note: null }))).toEqual([400, 'NOTE_REQUIRED']);
    const saturday = [-1, -2, -3, -4, -5, -6, -7].map(kenyaDay).find((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 6)!;
    expect(refused(await type(co.owner, '129', { date: saturday, source: 'cbk' }))).toEqual([400, 'NO_CBK_RATE']);
    await kit.pg.query(`insert into period_locks (company_id, locked_through, locked_by) values ($1, $2, $3)`, [co.companyId, kenyaDay(-2), co.owner.userId]);
    expect(refused(await type(co.owner, '129', { date: kenyaDay(-2) }))).toEqual([422, 'PERIOD_LOCKED']);
    expect((await type(co.owner, '129', { date: kenyaDay(-1) })).status).toBe(201);
  });

  it('takes the company, the person, the version and the time from nobody', async () => {
    const r = await co.ok(type(co.owner, '129', { companyId: 'x', enteredBy: co.billing.id, version: 9, enteredAt: '2020-01-01', typedTwice: true, id: '00000000-0000-4000-8000-000000000000' }), 201);
    expect(await co.one(`select version, entered_by, typed_twice, entered_at > now() - interval '1 hour' as fresh from fx_rates where id = $1`, [r.rate.id]))
      .toEqual({ version: 1, entered_by: co.owner.userId, typed_twice: false, fresh: true });
  });

  it('30 a minute for each person in a company', async () => {
    kit.clock.ms = Date.now();
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await type(co.viewer, '1')).status;
    expect(last).toBe(429);
    expect((await type(co.owner, '129')).status).toBe(201);
  });
});

describe('dollar accounts', () => {
  beforeAll(async () => {
    co = await fresh();
  }, 60_000);

  it('a bank account takes 1015, or the next code when 1015 was ever used; Wise takes 1036 and 1035 is as it was', async () => {
    expect(refused(await co.owner.c.post(`${co.base}/money-accounts`, { kind: 'bank', name: 'USD', currency: 'USD' }))).toEqual([409, 'CURRENCY_OFF']);
    await co.on();
    for (const who of [co.accountant, co.partner]) expect((await who.c.post(`${co.base}/money-accounts`, { kind: 'bank', name: 'USD', currency: 'USD' })).status).toBe(403);
    for (const kind of ['mpesa', 'paystack']) expect((await co.owner.c.post(`${co.base}/money-accounts`, { kind, name: 'USD', currency: 'USD' })).status).toBe(400);
    expect((await co.owner.c.post(`${co.base}/money-accounts`, { kind: 'bank', name: 'Euro', currency: 'EUR' })).status).toBe(400);
    const bank = await co.account('Equity dollars');
    expect([bank.ledgerAccount, bank.currency]).toEqual(['1015', 'USD']);
    expect((await co.account('KCB dollars')).ledgerAccount).toBe('1011');
    const wise = await co.account('Wise dollars', 'wise');
    expect(wise.ledgerAccount).toBe('1036');
    const all = (await co.ok(co.owner.c.get(`${co.base}/money-accounts`))).items as { ledgerAccount: string; currency: string; name: string }[];
    expect(all.find((a) => a.ledgerAccount === '1035')).toMatchObject({ currency: 'KES', name: 'Wise' });
    // A KES bank account added after takes the code after the dollars'.
    expect((await co.ok(co.owner.c.post(`${co.base}/money-accounts`, { kind: 'bank', name: 'KCB shillings' }), 201)).ledgerAccount).toBe('1012');

    const used = await fresh();
    await used.on();
    await used.ok(used.owner.c.post(`${used.base}/journals`, { date: TODAY, memo: 'Old dollars in shillings', lines: [{ account: '1015', debit: 5000 }, { account: '3400', credit: 5000 }] }), 201);
    expect((await used.account()).ledgerAccount).toBe('1011');
  });

  it('keeps its currency, and is archived only when it is empty and not the one that receives dollars', async () => {
    const list = (await co.ok(co.owner.c.get(`${co.base}/money-accounts`))).items as { id: string; ledgerAccount: string }[];
    const [bank, wise] = ['1015', '1036'].map((c) => list.find((a) => a.ledgerAccount === c)!);
    expect(refused(await co.owner.c.put(`${co.base}/money-accounts/${bank!.id}`, { currency: 'KES' }))).toEqual([400, 'CURRENCY_FIXED']);
    const kes = list.find((a) => a.ledgerAccount === '1010')!;
    expect(refused(await co.owner.c.put(co.usd, { defaultAccountId: kes.id }))).toEqual([409, 'NOT_USD']);
    await co.ok(co.owner.c.put(co.usd, { defaultAccountId: bank!.id }));
    expect(refused(await co.owner.c.put(`${co.base}/money-accounts/${bank!.id}`, { archived: true }))).toEqual([409, 'STILL_DEFAULT']);
    await co.ok(co.owner.c.put(`${co.base}/money-accounts/${wise!.id}`, { archived: true }));
    expect(refused(await co.owner.c.put(co.usd, { defaultAccountId: wise!.id }))).toEqual([409, 'ACCOUNT_ARCHIVED']);
    await co.rate('129');
    await co.dollarsIn('1015', 12_900, 100);
    await co.ok(co.owner.c.put(co.usd, { defaultAccountId: null }));
    expect(refused(await co.owner.c.put(`${co.base}/money-accounts/${bank!.id}`, { archived: true }))).toEqual([409, 'NOT_EMPTY']);
    // The KES bank is the last KES one that matters, whatever dollar accounts there are.
    expect(refused(await co.owner.c.put(`${co.base}/money-accounts/${list.find((a) => a.ledgerAccount === '1035')!.id}`, { archived: true }))).toEqual([409, 'LAST_OF_KIND']);
  });

  it('every way in that takes a money account or a code answers a dollar account in words (should 16)', async () => {
    const list = (await co.ok(co.owner.c.get(`${co.base}/money-accounts`))).items as { id: string; ledgerAccount: string }[];
    const bank = list.find((a) => a.ledgerAccount === '1015')!;
    const client = (await co.ok(co.owner.c.post(`${co.base}/clients`, { name: 'Mto Water', kraPin: 'P051234567A' }), 201)).id;
    const inv = await co.ok(co.owner.c.post(`${co.base}/invoices`, { clientId: client, issueDate: TODAY, lines: [line('Advice', 100_000)] }), 201);
    const before = await entriesOf(co);
    const at = `${co.base}/money-accounts/${bank.id}`;
    const walks: [string, Promise<{ status: number; body: { error: { code: string; message: string } } }>][] = [
      ['ACCOUNT_IS_USD', co.owner.c.post(`${co.base}/invoices/${inv.id}/receipts`, { channel: 'bank', amount: 100_000, date: TODAY, reference: 'FT1', requestKey: randomUUID(), moneyAccountId: bank.id })],
      ['ACCOUNT_IS_USD', co.owner.c.get(`${at}/statement-profile`)],
      ['ACCOUNT_IS_USD', co.owner.c.put(`${at}/statement-profile`, {})],
      ['ACCOUNT_IS_USD', co.owner.c.post(`${at}/statements/preview`, { headings: ['Date', 'Amount'], rows: [['1', '2']] })],
      ['ACCOUNT_IS_USD', co.owner.c.post(`${at}/statements`, { headings: ['Date', 'Amount'], rows: [['1', '2']] })],
      ['FOREIGN_AMOUNT', co.owner.c.post(`${co.base}/journals`, { date: TODAY, memo: 'No dollars', lines: [{ account: '1015', debit: 500 }, { account: '3400', credit: 500 }] })],
    ];
    for (const [code, call] of walks) {
      const r = await call;
      expect(refused(r), JSON.stringify(r.body)).toEqual([409, code]);
      expect(r.body.error.message).toMatch(/US dollars/);
    }
    expect(await entriesOf(co)).toBe(before);
    // Statements: the list of accounts to bring one in for leaves the dollar ones out.
    expect((await co.ok(co.owner.c.get(`${co.base}/statements`))).accounts.some((a: { id: string }) => a.id === bank.id)).toBe(false);
    // An opening balances file is refused at the check.
    const csv = 'account_code,account_name,debit,credit\n1015,Bank USD,1000.00,\n3400,Opening,,1000.00\n';
    const seen = await co.owner.c.post(`${co.base}/imports/opening-balances/preview`, { csv, openingDate: TODAY });
    expect(JSON.stringify(seen.body)).toMatch(/1015 holds US dollars\. Leave it out here/);
  });

  it('a KES payment never lands on a dollar account, with the KES Wise account archived too', async () => {
    const c = await fresh();
    await c.on();
    await c.account('Wise dollars', 'wise');
    // Archived past the API's rule, as data from before could be.
    await kit.pg.query(`update money_accounts set archived_at = now() where company_id = $1 and ledger_account = '1035'`, [c.companyId]);
    const client = (await c.ok(c.owner.c.post(`${c.base}/clients`, { name: 'Mto Water', kraPin: 'P051234567A' }), 201)).id;
    const inv = await c.ok(c.owner.c.post(`${c.base}/invoices`, { clientId: client, issueDate: TODAY, lines: [line('Advice', 100_000)] }), 201);
    expect(refused(await c.owner.c.post(`${c.base}/invoices/${inv.id}/receipts`, { channel: 'wise', amount: 100_000, date: TODAY, reference: 'WISE12345', requestKey: randomUUID() }))).toEqual([409, 'NO_MONEY_ACCOUNT']);
  });
});

describe('journals in dollars', () => {
  let usd: string;
  beforeAll(async () => {
    co = await fresh();
    await co.on();
    await co.rate('129');
    usd = (await co.account()).ledgerAccount;
  }, 60_000);
  const lines = (kes: number, dollars: number) => [{ account: usd, debit: kes, foreign: { currency: 'USD', amount: dollars } }, { account: '3400', credit: kes }];

  it('the owner posts one; the Accountant asks, the second person sees the dollars, and it is posted as asked', async () => {
    await co.dollarsIn(usd, 64_500_000, 500_000);
    expect((await co.ok(co.owner.c.get(`${co.usd}/balances`))).items).toMatchObject([{ code: '1015', foreign: 500_000, kes: 64_500_000, uneven: false }]);
    const asked = await co.ok(co.accountant.c.post(`${co.base}/journals`, { date: TODAY, memo: 'More dollars', lines: lines(1_290_000, 10_000) }), 202);
    expect(asked.status).toBe('pending');
    const seen = (await co.ok(co.partner.c.get(`${co.base}/journals/requests`)))[0];
    expect(seen.lines[0]).toMatchObject({ account: usd, debit: 1_290_000, foreign: { currency: 'USD', amount: 10_000 } });
    expect(seen.dayRate).toMatchObject({ rate: '129.000000', date: TODAY });
    expect('rateApproval' in seen).toBe(false);
    // The owner entered the day's rate, and a partner may approve journals: so the partner does.
    expect((await co.ok(co.owner.c.get(`${co.base}/journals/requests`)))[0].rateApproval).toBe('no');
    expect((await co.owner.c.post(`${co.base}/journals/requests/${asked.requestId}/decision`, { approve: true, note: 'Mine' })).status).toBe(403);
    await co.ok(co.partner.c.post(`${co.base}/journals/requests/${asked.requestId}/decision`, { approve: true }));
    expect((await co.ok(co.viewer.c.get(`${co.usd}/balances`))).items[0]).toMatchObject({ foreign: 510_000, kes: 65_790_000 });
  });

  it('refuses dollars where they don’t belong, and in shapes that make them out of nothing', async () => {
    const post = (who: { c: FxCompany['owner']['c'] }, ls: object[]) => who.c.post(`${co.base}/journals`, { date: TODAY, memo: 'Test', lines: ls });
    const fx = (amount: number) => ({ foreign: { currency: 'USD', amount } });
    expect(refused(await post(co.owner, [{ account: '1010', debit: 100, ...fx(1) }, { account: '3400', credit: 100 }]))).toEqual([422, 'SHILLINGS_ONLY']);
    expect(refused(await post(co.owner, [{ account: '1100', debit: 100, ...fx(1) }, { account: '3400', credit: 100 }]))).toEqual([422, 'SHILLINGS_ONLY']);
    expect((await post(co.owner, [{ account: usd, debit: 100, ...fx(0) }, { account: '3400', credit: 100 }])).status).toBe(400);
    expect((await post(co.owner, [{ account: usd, debit: 100, foreign: { currency: 'EUR', amount: 1 } }, { account: '3400', credit: 100 }])).status).toBe(400);
    // In and out of one account (should 8), and between two with the dollars not the same.
    expect(refused(await post(co.owner, [{ account: usd, debit: 129_000, ...fx(1000) }, { account: usd, credit: 129_000, ...fx(800) }]))).toEqual([422, 'ONE_WAY']);
    const second = (await co.account('KCB dollars')).ledgerAccount;
    expect(refused(await post(co.owner, [{ account: second, debit: 129_000, ...fx(1000) }, { account: usd, credit: 129_000, ...fx(800) }]))).toEqual([422, 'DOLLARS_DIFFER']);
    expect((await post(co.owner, [{ account: second, debit: 129_000, ...fx(1000) }, { account: usd, credit: 129_000, ...fx(1000) }])).status).toBe(201);
    // The same with a line of one cent beside them (review of pull request 79, L1).
    expect(refused(await post(co.owner, [{ account: second, debit: 12_900_000, ...fx(100_000) }, { account: usd, credit: 12_899_999, ...fx(84_000) }, { account: '3400', credit: 1 }]))).toEqual([422, 'DOLLARS_DIFFER']);
    // The day's rate, within one cent: anything else is the owner's alone, posted straight away. One cent of dollars too.
    for (const [kes, dollars] of [[129_000, 1000], [129_001, 1000], [128_999, 1000], [129, 1]]) expect((await post(co.accountant, lines(kes!, dollars!))).status).toBe(202);
    for (const [kes, dollars] of [[129_002, 1000], [128_998, 1000], [1, 1], [12_900_000, 10_000]]) expect(refused(await post(co.accountant, lines(kes!, dollars!)))).toEqual([422, 'NOT_AT_RATE']);
  });

  it('N1: another value than the day’s is the owner’s, for dollars already held, with a reason that stays with the entry', async () => {
    const post = (who: { c: FxCompany['owner']['c'] }, ls: object[], valueReason?: string, date = TODAY) => who.c.post(`${co.base}/journals`, { date, memo: 'Held before', lines: ls, valueReason });
    const at = (account: string, kes = 100_000, side = 'debit') => [{ account: usd, [side]: kes, foreign: { currency: 'USD', amount: 100_000 } }, { account, [side === 'debit' ? 'credit' : 'debit']: kes }];
    const WHY = 'Bought in March at the bank’s own rate';
    // The reviewer's case: USD 1,000.00 at KES 1.00 to the dollar against revenue. With a reason or without.
    for (const why of [undefined, WHY]) expect(refused(await post(co.owner, at('4010'), why))).toEqual([422, 'NOT_AT_RATE']);
    for (const other of ['1100', '1030', '3000', '6400']) expect(refused(await post(co.owner, at(other), WHY)), other).toEqual([422, 'NOT_AT_RATE']);
    // Partly against revenue is no better, and neither is dollars against dollars alone.
    expect(refused(await post(co.owner, [at('3400')[0]!, { account: '3400', credit: 50_000 }, { account: '4010', credit: 50_000 }], WHY))).toEqual([422, 'NOT_AT_RATE']);
    for (const why of [undefined, '', 'too short', 'hidden \u202e words here']) expect(refused(await post(co.owner, at('3400'), why))).toEqual([422, 'VALUE_REASON']);
    for (const who of [co.accountant, co.partner]) expect(refused(await post(who, at('3400'), WHY))).toEqual([422, 'NOT_AT_RATE']);
    // Against revenue on a day with no rate: refused too.
    expect(refused(await post(co.owner, at('4010'), WHY, kenyaDay(-40)))).toEqual([422, 'NOT_AT_RATE']);

    const held = await co.ok(post(co.owner, at('3400', 13_120_000), WHY), 201);
    await co.ok(post(co.owner, at('1010', 13_120_000, 'credit'), WHY), 201);
    const list = (await co.ok(co.viewer.c.get(`${co.usd}/own-value-journals`))).items;
    expect(list.find((e: { id: string }) => e.id === held.id)).toMatchObject({ reason: WHY, lines: [{ account: usd, dollars: 100_000, kes: 13_120_000, rate: '131.2000' }] });
    for (const account of [usd, '3400']) {
      const seen = await co.ok(co.viewer.c.get(`${co.base}/reports/accounts/${account}`));
      expect(seen.transactions.find((x: { entryId: string }) => x.entryId === held.id).valueReason).toBe(WHY);
    }
    expect((await co.one<{ detail: object }>(`select detail from audit_log where action = 'journal.posted' and target_id = $1`, [held.id])).detail)
      .toMatchObject({ ownValue: { reason: WHY, dayRate: { rate: '129.000000' }, lines: [{ account: usd, rate: '131.200000' }] } });
    // At the day's rate no reason is kept, whatever was sent.
    const plain = await co.ok(post(co.owner, at('3400', 12_900_000), WHY), 201);
    expect((await co.one<{ r: string | null }>(`select fx_value_reason as r from journal_entries where id = $1`, [plain.id])).r).toBeNull();
  });

  it('the owner approves by a rate they entered only while nobody else could, with a note, and it is marked', async () => {
    const c = await fresh();
    await c.on();
    await c.rate('129');
    const code = (await c.account()).ledgerAccount;
    const ask = async () => (await c.ok(c.accountant.c.post(`${c.base}/journals`, { date: TODAY, memo: 'Dollars', lines: [{ account: code, debit: 129_000, foreign: { currency: 'USD', amount: 1000 } }, { account: '3400', credit: 129_000 }] }), 202)).requestId as string;
    const decide = (who: { c: FxCompany['owner']['c'] }, id: string, note?: string) => who.c.post(`${c.base}/journals/requests/${id}/decision`, { approve: true, note });
    const first = await ask();
    // The partner corrects the rate: now neither of them approves by it, and no third person could.
    await c.ok(c.partner.c.post(`${c.usd}/rates`, { rate: '129.5', date: TODAY, ...FROM_BANK, seenVersion: 1 }), 403);
    await c.rate('129.2', kenyaDay(-1));
    await c.ok(c.partner.c.post(`${c.usd}/rates`, { rate: '129.001', date: TODAY, ...FROM_BANK, seenVersion: 1 }), 201);
    expect((await decide(c.partner, first)).status).toBe(403);
    const seen = (await c.ok(c.owner.c.get(`${c.base}/journals/requests`)))[0];
    expect(seen).toMatchObject({ canDecide: true, rateApproval: 'note' });
    expect(refused(await decide(c.owner, first))).toEqual([400, 'NOTE_REQUIRED']);
    await c.ok(decide(c.owner, first, 'Checked against the bank’s advice'));
    expect((await c.ok(c.owner.c.get(`${c.base}/journals/requests`)))[0]).toMatchObject({ status: 'approved', oneSigner: true });
    // Turning one down needs nothing.
    await c.ok(c.partner.c.post(`${c.base}/journals/requests/${await ask()}/decision`, { approve: false }));
  });

  it('a request made before the account held dollars is refused in words, not posted without them', async () => {
    const c = await fresh();
    await c.on();
    const asked = await c.ok(c.accountant.c.post(`${c.base}/journals`, { date: TODAY, memo: 'To 1015', lines: [{ account: '1015', debit: 5000 }, { account: '3400', credit: 5000 }] }), 202);
    expect((await c.account()).ledgerAccount).toBe('1015');
    const r = await c.owner.c.post(`${c.base}/journals/requests/${asked.requestId}/decision`, { approve: true });
    expect(refused(r)).toEqual([409, 'FOREIGN_AMOUNT']);
    expect(r.body.error.message).toMatch(/turn it down and ask again/);
    await c.ok(c.owner.c.post(`${c.base}/journals/requests/${asked.requestId}/decision`, { approve: false }));
  });

  it('shows the dollars under the account in the reports, beside KES figures as carried', async () => {
    const held = { currency: 'USD', amount: (await co.ok(co.owner.c.get(`${co.usd}/balances`))).items.find((a: { code: string }) => a.code === usd).foreign };
    const tb = await co.ok(co.viewer.c.get(`${co.base}/reports/trial-balance`));
    expect(tb.lines.find((l: { code: string }) => l.code === usd).foreign).toEqual(held);
    expect(tb.lines.filter((l: object) => 'foreign' in l)).toHaveLength(2);
    expect(tb.balanced).toBe(true);
    const bs = await co.ok(co.viewer.c.get(`${co.base}/reports/balance-sheet`));
    expect(bs.assets.flatMap((g: { accounts: { code: string }[] }) => g.accounts).find((a: { code: string }) => a.code === usd).foreign).toEqual(held);
    expect((await co.ok(co.viewer.c.get(`${co.base}/reports/cash-flow`))).accounts.find((a: { code: string }) => a.code === usd).foreign).toEqual(held);
    const month = await co.ok(co.viewer.c.get(`${co.base}/month-end/${TODAY.slice(0, 7)}`));
    expect(JSON.stringify(month)).toContain(JSON.stringify(held));
  });
});

describe('the code', () => {
  it('names fx_amount_minor in two places alone: books.ts (posting, and the one mirror) and fx.ts', () => {
    const src = fileURLToPath(new URL('../src/', import.meta.url));
    const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(`${dir}/${f}`).isDirectory() ? files(`${dir}/${f}`) : [`${dir}/${f}`]));
    const naming = files(src).filter((f) => readFileSync(f, 'utf8').includes('fx_amount_minor')).map((f) => f.split('/').at(-1));
    expect(naming.sort()).toEqual(['books.ts', 'fx.ts']);
    // And one place writes journal lines.
    expect(files(src).filter((f) => /insert into journal_lines/.test(readFileSync(f, 'utf8'))).map((f) => f.split('/').at(-1))).toEqual(['books.ts']);
  });
});
