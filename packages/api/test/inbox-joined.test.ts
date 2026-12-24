import { afterAll, beforeAll, expect, it } from 'vitest';
import { syncPayouts } from '../src/services/settlements.js';
import { makeKit, type Kit } from './gate2-kit.js';
import { company, confirm, held, invoice, type Co } from './inbox-kit.js';

// The payments inbox (0053) with what was built beside it: Paystack's payouts (0046) and the cash-basis rule.

let kit: Kit;
let co: Co;
beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  co = await company(kit, 'ian@joined.example', 'Joined Ltd');
}, 120_000);
afterAll(async () => { await kit?.close(); });

it('a payment a person put against an invoice, the rest kept as credit, is paid out whole; the cash basis counts the invoice and the fee, not the credit', async () => {
  expect((await co.c.put(`${co.base}/settings/payments/paystack`, { publicKey: 'pk_live_abcdefghijklmnop', secretKey: 'sk_live_abcdefghijklmnop1234', enabled: true })).status).toBe(200); // gitleaks:allow (made-up keys)
  const bank = (await kit.pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [co.companyId])).rows[0]!.id;
  expect((await co.c.put(`${co.base}/settings/payments/payout-account`, { moneyAccountId: bank })).status).toBe(200);
  const inv = await invoice(co, 100_000);
  const h = await held(kit, co, inv.id, { provider: 'paystack', asked: 116_000, detail: { paystack: { reference: 'x', currency: 'KES', amount: 174_000, domain: 'live', expected: 116_000, expectedDomain: 'live' } } });
  expect((await confirm(co.c, co.base, h.arrival, { outcome: 'invoices', invoiceIds: [inv.id] })).done.body).toMatchObject({ state: 'confirmed', credit: 58_000 });

  kit.fake.payouts.unshift({ id: '990001', domain: 'live', status: 'success', currency: 'KES', processed: 174_000, fees: 2_000, amount: 172_000, effective: 172_000, deductions: 0, date: '2026-12-10T06:00:00.000Z' });
  kit.fake.inside.set('990001', [{ id: '7001', reference: h.reference, status: 'success', currency: 'KES', amount: 174_000, fees: 2_000 }]);
  expect(await syncPayouts(kit.deps, co.companyId)).toEqual({ changed: 1, errors: 0 });
  const { rows } = await kit.pg.query(`select s.state, s.held_reason, (select jsonb_agg(jsonb_build_array(l.account_code, l.debit_minor, l.credit_minor) order by l.line_no) from journal_lines l where l.entry_id = s.journal_entry_id) as lines from provider_settlements s where s.provider_id = '990001'`);
  expect(rows).toEqual([{ state: 'booked', held_reason: null, lines: [['1010', 172_000, 0], ['6320', 2_000, 0], ['1025', 0, 174_000]] }]);

  const pl = (await co.c.get(`${co.base}/reports/profit-and-loss?from=2026-12-01&to=2026-12-31&basis=cash`)).body;
  expect(pl.totals.profitAfterTax).toBe(98_000);
  expect(pl.cash.untraced).toBeNull();
});
