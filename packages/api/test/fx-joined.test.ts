import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { fxCompany, fxKit, kenyaDay, type FxCompany } from './fx-kit.js';
import { Client, line, type Kit } from './gate2-kit.js';

// Dollar accounts (0059) with what was built beside them: Paystack's payouts (0046), the rules of money
// accounts (0052) and the cash-basis rule. Each refusal in the API, and by SQL as the app's own role.

const TODAY = kenyaDay();
let kit: Kit;
let co: FxCompany;
let dollars: { id: string; ledgerAccount: string };
const owner = (text: string, params: unknown[] = []) => co.sql(co.owner.userId, (q) => q(text, params));

beforeAll(async () => {
  kit = await fxKit();
  co = await fxCompany(kit, 'Joined Ltd');
  await co.on();
  dollars = await co.account('Equity dollars');
}, 120_000);
afterAll(async () => { await kit?.close(); });

it('Paystack pays shillings out: never into a dollar account, which the choice doesn’t offer', async () => {
  await co.ok(co.owner.c.put(`${co.base}/settings/payments/paystack`, { publicKey: 'pk_live_abcdefghijklmnop', secretKey: 'sk_live_abcdefghijklmnop1234', enabled: true })); // gitleaks:allow (made-up keys)
  expect((await co.owner.c.put(`${co.base}/settings/payments/payout-account`, { moneyAccountId: dollars.id })).status).toBe(409);
  expect(await owner(`update payment_settings set paystack_payout_account = $1`, [dollars.id])).toMatchObject({ code: 'P0059' });
  const { body } = await co.owner.c.get(`${co.base}/settings/payments`);
  expect(body.paystack.payoutAccounts.map((a: { id: string }) => a.id)).not.toContain(dollars.id);
  expect(body.paystack.payoutAccounts.length).toBeGreaterThan(0);
});

it('nor is one recorded by hand into it, where it could never be approved and would hold its payments', async () => {
  // A payment Paystack confirmed, and a true record of its payout into the shilling bank account, taken back.
  const client = await co.ok(co.owner.c.post(`${co.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B', email: 'pay@client.co.ke' }), 201);
  const inv = await co.ok(co.owner.c.post(`${co.base}/invoices`, { clientId: client.id, issueDate: TODAY, termsDays: 14, lines: [line('Support', 10_000)] }), 201);
  const token = (await co.ok(co.owner.c.post(`${co.base}/documents/invoice/${inv.id}/link`))).token;
  const anon = new Client(kit.app);
  const ref = (await anon.post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
  kit.fake.paystack.set(ref, { status: 'success', reference: ref, amount: inv.gross, currency: 'KES', id: 71, paidAt: new Date(kit.clock.ms).toISOString(), channel: 'card', fees: 100, domain: 'live' });
  expect((await anon.post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body.status).toBe('succeeded');
  const { arrival } = await co.one<{ arrival: string }>(`select arrival_id as arrival from receipts where invoice_id = $1`, [inv.id]);
  const { id: bank } = await co.one<{ id: string }>(`select id from money_accounts where company_id = $1 and ledger_account = '1010'`, [co.companyId]);
  const payout = (moneyAccountId: string, reference: string) => co.owner.c.post(`${co.base}/payouts`, { date: TODAY, moneyAccountId, amount: inv.gross - 100, payments: [arrival], reference, requestKey: randomUUID() });
  expect((await payout(dollars.id, 'D1')).status).toBe(409);
  const made = await co.ok(payout(bank, 'K1'), 201);
  await co.ok(co.owner.c.post(`${co.base}/payouts/${made.id}/decline`, { note: 'To try it again' }));
  const again = (account: string, reference: string) => owner(`insert into provider_settlements (company_id, origin, state, settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor, payout_account_id, reference, payments, request_key, created_by)
    select company_id, 'hand', 'waiting', settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor, $2, $3, payments, gen_random_uuid(), created_by from provider_settlements where id = $1`, [made.id, account, reference]);
  expect(await again(dollars.id, 'D2')).toMatchObject({ code: 'P0059' });
  expect(await again(bank, 'K2')).toBeNull();
});

it('each currency keeps to its own ledger accounts, by SQL too', async () => {
  const add = (kind: string, account: string, currency: string) => owner(
    `insert into money_accounts (company_id, kind, name, ledger_account, currency, created_by, updated_by) values ($1, $2, $3, $4, $5, $6, $6)`,
    [co.companyId, kind, `By SQL ${account} ${currency}`, account, currency, co.owner.userId]);
  await kit.pg.query(`insert into accounts (company_id, code, name, type, statement_line) select $1, c, 'Spare ' || c, 'asset', 'Cash and cash equivalents' from unnest(array['1019', '1037', '1040']) c`, [co.companyId]);
  for (const [kind, account, currency] of [['wise', '1037', 'KES'], ['wise', '1019', 'USD'], ['bank', '1037', 'USD'], ['bank', '1040', 'USD']] as const) {
    expect(await add(kind, account, currency), `${kind} ${account} ${currency}`).toMatchObject({ code: 'P0052' });
  }
  expect(await add('wise', '1037', 'USD')).toBeNull();
});

it('a dollar account takes no name another line of the books has', async () => {
  for (const name of ['Trade receivables', 'Equity dollars']) {
    const r = await co.owner.c.post(`${co.base}/money-accounts`, { kind: 'bank', name, currency: 'USD' });
    expect([r.status, r.body.error.code], name).toEqual([409, 'NAME_TAKEN']);
  }
});

it('dollars held are money on the cash basis, and an archived dollar account takes nothing more', async () => {
  await co.rate('129');
  const day = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
  const cost = await co.owner.c.post(`${co.base}/journals`, { date: day, memo: 'Hosting', lines: [{ account: '6400', debit: 12_900 }, { account: dollars.ledgerAccount, credit: 12_900, foreign: { currency: 'USD', amount: 100 } }] });
  expect(cost.body, JSON.stringify(cost.body)).toMatchObject({ status: 'posted' });
  expect((await co.ok(co.owner.c.get(`${co.base}/reports/profit-and-loss?from=${day}&to=${day}&basis=cash`))).totals.profitAfterTax).toBe(10_000 - 12_900); // the invoice paid above, and this cost
  const spare = await co.account('KCB dollars');
  await co.ok(co.owner.c.put(`${co.base}/money-accounts/${spare.id}`, { archived: true }));
  const late = await co.owner.c.post(`${co.base}/journals`, { date: day, memo: 'Late', requestKey: randomUUID(), lines: [{ account: '6400', debit: 12_900 }, { account: spare.ledgerAccount, credit: 12_900, foreign: { currency: 'USD', amount: 100 } }] });
  expect([late.status, late.body.error.code]).toEqual([409, 'ACCOUNT_ARCHIVED']);
});
