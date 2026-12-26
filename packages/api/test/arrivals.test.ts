import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYSTEM_ROLES } from '../src/services/permissions.js';
import { cleanRef } from '../src/services/arrivals.js';
import { asApp, Client, line, makeKit, member, onboard, refusal, SK, stkCallback, type Kit } from './gate2-kit.js';
import { openMoney, type Co } from './inbox-kit.js';

// Gate 2, part G2-01 (migration 0027): arrivals as the parent of receipts and client credits,
// references unique per scope across every way a payment is reported, money accounts for the owner
// alone, the banking permission, and the database's own guards called as the app's role.

let kit: Kit;
let o: Awaited<ReturnType<typeof onboard>>;
let other: Awaited<ReturnType<typeof onboard>>;
let acc: Awaited<ReturnType<typeof member>>;
let viewer: Awaited<ReturnType<typeof member>>;
let partner: Awaited<ReturnType<typeof member>>;
let hr: Awaited<ReturnType<typeof member>>;
let clientId: string;

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const invoice = async (rate: number, issueDate = '2026-12-01') =>
  (await o.c.post(`${o.base}/invoices`, { clientId, issueDate, termsDays: 14, lines: [line('Managed IT support', rate)] })).body as { id: string; number: string; gross: number };
const record = (invoiceId: string, body: Record<string, unknown>, c: Client = o.c) =>
  c.post(`${o.base}/invoices/${invoiceId}/receipts`, { date: '2026-12-05', channel: 'bank', requestKey: randomUUID(), ...body });
const linkFor = async (invoiceId: string) => (await o.c.post(`${o.base}/documents/invoice/${invoiceId}/link`)).body.token as string;
const anon = () => new Client(kit.app);
const arrivalsHolding = (reference: string) =>
  all<{ arrival_id: string; scope: string; kind: string }>(`select arrival_id, scope, kind from arrival_refs where company_id = $1 and reference = $2 and released_at is null`, [o.companyId, reference]);

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'));
  o = await onboard(kit, 'ian@arrivals.co.ke', 'Arrivals Ltd');
  other = await onboard(kit, 'owner@elsewhere.co.ke', 'Elsewhere Ltd');
  acc = await member(kit, o.companyId, 'acc@arrivals.co.ke', 'Accountant');
  viewer = await member(kit, o.companyId, 'view@arrivals.co.ke', 'Viewer');
  partner = await member(kit, o.companyId, 'partner@arrivals.co.ke', 'Owner');
  hr = await member(kit, o.companyId, 'hr@arrivals.co.ke', 'HR');
  clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B', email: 'pay@jaribio.co.ke', phone: '0712345678' })).body.id;
  expect((await o.c.put(`${o.base}/settings/payments/paystack`, { publicKey: 'pk_test_abcdefghijklmnop', secretKey: SK, enabled: true })).status).toBe(200);
  expect((await o.c.put(`${o.base}/settings/payments/mpesa`, { enabled: true, type: 'paybill', shortcode: '174379', consumerKey: 'consumerKey123', consumerSecret: 'consumerSecret123', passkey: 'passkey-sandbox-123' })).status).toBe(200); // gitleaks:allow (made-up test key)
});
afterAll(async () => {
  await kit.close();
});

describe('arrivals: one record for each payment that arrived', () => {
  it('gives a new company its four money accounts and the two new ledger accounts', async () => {
    const list = await o.c.get(`${o.base}/money-accounts`);
    expect(list.status).toBe(200);
    expect(list.body.canEdit).toBe(true);
    expect(list.body.items.map((a: { kind: string; ledgerAccount: string; name: string; currency: string; archived: boolean }) => [a.kind, a.ledgerAccount, a.name, a.currency, a.archived])).toEqual([
      ['bank', '1010', 'Bank', 'KES', false], ['mpesa', '1020', 'M-Pesa', 'KES', false], ['paystack', '1025', 'Paystack', 'KES', false], ['wise', '1035', 'Wise', 'KES', false],
    ]);
    const codes = await all<{ code: string; name: string; type: string }>(`select code, name, type from accounts where company_id = $1 and code in ('2030', '4590') order by code`, [o.companyId]);
    expect(codes).toEqual([{ code: '2030', name: 'Money received, not yet identified', type: 'liability' }, { code: '4590', name: 'Other income', type: 'revenue' }]);
  });

  it('records a payment typed by hand as one arrival, with its cleaned reference, its evidence and its allocation', async () => {
    const inv = await invoice(1_000_000);
    const r = await record(inv.id, { amount: 1_160_000, reference: 'ft 26-344/ab' });
    expect(r.status).toBe(201);
    const a = await one<Record<string, unknown>>(
      `select a.state, a.origin, a.amount_minor::int as amount, a.arrived_on::text as arrived_on, a.prepared_by, a.confirmed_by, a.client_id, m.ledger_account, a.request_key is not null as keyed
         from arrivals a join money_accounts m on m.id = a.money_account_id where a.id = $1`, [r.body.arrivalId]);
    expect(a).toEqual({ state: 'confirmed', origin: 'hand', amount: 1_160_000, arrived_on: '2026-12-05', prepared_by: o.userId, confirmed_by: o.userId, client_id: clientId, ledger_account: '1010', keyed: true });
    const bank = (await o.c.get(`${o.base}/money-accounts`)).body.items[0].id as string;
    expect(await all(`select scope, reference, kind, added_by from arrival_refs where arrival_id = $1`, [r.body.arrivalId]))
      .toEqual([{ scope: `bank:${bank}`, reference: 'FT26344AB', kind: 'typed', added_by: o.userId }]);
    expect(await all(`select kind, rank, added_by from arrival_evidence where arrival_id = $1`, [r.body.arrivalId])).toEqual([{ kind: 'typed', rank: 4, added_by: o.userId }]);
    expect(await all(`select kind, amount_minor::int as amount, receipt_id, account_code, reversed_at from arrival_allocations where arrival_id = $1`, [r.body.arrivalId]))
      .toEqual([{ kind: 'invoice', amount: 1_160_000, receipt_id: r.body.receiptId, account_code: '1100', reversed_at: null }]);
    expect(await one(`select arrival_id from receipts where id = $1`, [r.body.receiptId])).toEqual({ arrival_id: r.body.arrivalId });
    // Its own timeline, with ids and amounts and no name.
    const events = await all<{ kind: string; detail: Record<string, unknown> }>(`select kind, detail from document_events where doc_type = 'arrival' and doc_id = $1`, [r.body.arrivalId]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'confirmed', detail: { invoice: inv.number, amount: 1_160_000, channel: 'bank' } });
    expect(JSON.stringify(events)).not.toContain('Jaribio');

    // The same reference with other spacing, case and dashes is the same reference.
    const second = await invoice(200_000);
    const dup = await record(second.id, { amount: 232_000, reference: 'FT26 344-AB' });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE_PAYMENT', details: { invoice: { id: inv.id }, sameInvoice: false } });
    // A reference that cleans to almost nothing is refused: it could not tell two payments apart.
    expect((await record(second.id, { amount: 232_000, reference: 'A--' })).body.error.code).toBe('INVALID_REFERENCE');
    expect(await one(`select count(*)::int as n from receipts where invoice_id = $1`, [second.id])).toEqual({ n: 0 });
  });

  it('keeps one transfer that pays two invoices as one arrival with two receipts, each with the reference (F3)', async () => {
    const a = await invoice(300_000);
    const b = await invoice(500_000);
    const first = await record(a.id, { amount: 148_000, reference: 'RTGS900' }); // part of what it owes
    expect(first.status).toBe(201);
    // Another day for the second part: refused, one transfer arrives on one day.
    const otherDay = await record(b.id, { amount: 580_000, reference: 'RTGS900', sameTransfer: true, date: '2026-12-06' });
    expect(otherDay.status).toBe(409);
    expect(otherDay.body.error).toMatchObject({ code: 'SAME_TRANSFER_DATE', details: { date: '2026-12-05' } });
    const second = await record(b.id, { amount: 580_000, reference: 'RTGS900', sameTransfer: true });
    expect(second.status).toBe(201);
    expect(second.body.arrivalId).toBe(first.body.arrivalId);
    expect(await one(`select amount_minor::int as amount, state from arrivals where id = $1`, [first.body.arrivalId])).toEqual({ amount: 728_000, state: 'confirmed' });
    expect(await all(`select invoice_id, reference, amount_minor::int as amount from receipts where arrival_id = $1 order by amount_minor`, [first.body.arrivalId]))
      .toEqual([{ invoice_id: a.id, reference: 'RTGS900', amount: 148_000 }, { invoice_id: b.id, reference: 'RTGS900', amount: 580_000 }]);
    expect(await one(`select count(*)::int as n, sum(amount_minor)::int as total from arrival_allocations where arrival_id = $1 and reversed_at is null`, [first.body.arrivalId])).toEqual({ n: 2, total: 728_000 });
    expect(await arrivalsHolding('RTGS900')).toHaveLength(1);
    // A third time on an invoice it already paid: the same payment, refused.
    expect((await record(a.id, { amount: 1, reference: 'rtgs 900', sameTransfer: true })).body.error).toMatchObject({ code: 'DUPLICATE_PAYMENT', details: { sameInvoice: true } });

    // Received shows each invoice's row with the whole payment behind it.
    const rows = (await o.c.get(`${o.base}/payments`)).body.items.filter((r: { reference: string }) => r.reference === 'RTGS900');
    expect(rows.map((r: { arrival: unknown }) => r.arrival)).toEqual([
      { id: first.body.arrivalId, amount: 728_000, invoices: 2 }, { id: first.body.arrivalId, amount: 728_000, invoices: 2 },
    ]);

    // Taking one part back shrinks the arrival; taking the last back reverses it and frees the reference.
    expect((await o.c.post(`${o.base}/receipts/${second.body.receiptId}/reversal`, { reason: 'Wrong invoice' })).status).toBe(201);
    expect(await one(`select amount_minor::int as amount, state from arrivals where id = $1`, [first.body.arrivalId])).toEqual({ amount: 148_000, state: 'confirmed' });
    expect(await arrivalsHolding('RTGS900')).toHaveLength(1);
    expect((await o.c.post(`${o.base}/receipts/${first.body.receiptId}/reversal`, { reason: 'Typed twice' })).status).toBe(201);
    expect(await one(`select state, reversed_by, amount_minor::int as amount from arrivals where id = $1`, [first.body.arrivalId])).toEqual({ state: 'reversed', reversed_by: o.userId, amount: 148_000 });
    expect(await arrivalsHolding('RTGS900')).toHaveLength(0);
    expect(await one(`select count(*)::int as n from arrival_refs where arrival_id = $1 and released_by = $2`, [first.body.arrivalId, o.userId])).toEqual({ n: 1 });
    expect(await one(`select count(*)::int as n from arrival_allocations where arrival_id = $1 and reversed_by_entry is not null`, [first.body.arrivalId])).toEqual({ n: 2 });
    // The corrected payment takes the reference again, as a new arrival.
    const again = await record(a.id, { amount: 148_000, reference: 'RTGS900' });
    expect(again.status).toBe(201);
    expect(again.body.arrivalId).not.toBe(first.body.arrivalId);
    // Nothing was deleted, and the books balance.
    expect(await one(`select coalesce(sum(debit_minor - credit_minor), 0)::int as v from journal_lines where company_id = $1`, [o.companyId])).toEqual({ v: 0 });
  });

  it('counts an M-Pesa code once, whether a prompt brought it or a person typed it (F2)', async () => {
    // The prompt first: confirmed by Safaricom, recorded with no person.
    const inv = await invoice(10_000);
    const token = await linkFor(inv.id);
    expect((await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: '0712 345 678' })).body).toMatchObject({ status: 'pending' });
    const push = kit.fake.stk.at(-1)!;
    kit.fake.query = '0';
    await kit.app.inject({ method: 'POST', url: new URL(push.callbackUrl).pathname, payload: stkCallback(push.checkoutId, 0, 116, 'SKF2CODE01') });
    await kit.flush();
    expect((await o.c.get(`${o.base}/invoices/${inv.id}`)).body.status).toBe('paid');
    const held = await arrivalsHolding('SKF2CODE01');
    expect(held).toMatchObject([{ scope: 'mpesa', kind: 'mpesa_code' }]);
    const a = await one<Record<string, unknown>>(
      `select a.origin, a.state, a.amount_minor::int as amount, a.prepared_by, a.confirmed_by, m.ledger_account from arrivals a join money_accounts m on m.id = a.money_account_id where a.id = $1`, [held[0]!.arrival_id]);
    expect(a).toEqual({ origin: 'mpesa', state: 'confirmed', amount: 11_600, prepared_by: null, confirmed_by: null, ledger_account: '1020' });
    const evidence = await all<{ kind: string; rank: number; attempt_id: string | null; added_by: string | null }>(`select kind, rank, attempt_id, added_by from arrival_evidence where arrival_id = $1`, [held[0]!.arrival_id]);
    expect(evidence).toMatchObject([{ kind: 'provider', rank: 1, added_by: null }]);
    expect(evidence[0]!.attempt_id).toBeTruthy();

    // The same code typed by hand, on another invoice, with a space and in small letters: the same money.
    const second = await invoice(10_000);
    const typed = await record(second.id, { channel: 'mpesa', amount: 11_600, reference: 'skf2 code01' });
    expect(typed.status).toBe(409);
    expect(typed.body.error.code).toBe('DUPLICATE_PAYMENT');
    expect(await arrivalsHolding('SKF2CODE01')).toHaveLength(1);
    expect((await o.c.get(`${o.base}/invoices/${second.id}`)).body.status).toBe('issued');
    // It can't be reversed away either: a provider reported it (the API says so; the database would too).
    const receipt = (await o.c.get(`${o.base}/invoices/${inv.id}`)).body.receipts[0].id as string;
    expect((await o.c.post(`${o.base}/receipts/${receipt}/reversal`, { reason: 'Trying it' })).body.error.code).toBe('PAID_ONLINE');

    // The other way round: typed by hand first, then a prompt's callback brings the same code.
    const typedFirst = await record(second.id, { channel: 'mpesa', amount: 11_600, reference: 'SKHAND0001' });
    expect(typedFirst.status).toBe(201);
    const third = await invoice(20_000);
    const token3 = await linkFor(third.id);
    await anon().post(`/v1/public/documents/${token3}/pay/mpesa`, { phone: '0722 000 111' });
    const push3 = kit.fake.stk.at(-1)!;
    await kit.app.inject({ method: 'POST', url: new URL(push3.callbackUrl).pathname, payload: stkCallback(push3.checkoutId, 0, 232, 'SKHAND0001') });
    await kit.flush();
    expect((await o.c.get(`${o.base}/invoices/${third.id}`)).body.status).toBe('issued');
    expect(await arrivalsHolding('SKHAND0001')).toMatchObject([{ arrival_id: typedFirst.body.arrivalId, kind: 'typed' }]);
    expect(await one(`select status, detail->>'reason' as reason from payment_attempts where invoice_id = $1`, [third.id])).toEqual({ status: 'needs_review', reason: 'already recorded' });
  });

  it('records a Paystack payment as one arrival with both its references, and its excess as the client’s credit', async () => {
    const inv = await invoice(50_000);
    const token = await linkFor(inv.id);
    const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
    kit.fake.paystack.set(ref, { status: 'success', reference: ref, amount: 58_000, currency: 'KES', id: 4099260516, paidAt: '2026-12-09T07:00:00Z', channel: 'mobile_money', fees: 870, domain: 'test' });
    expect((await anon().post(`/v1/public/documents/${token}/pay/paystack/verify`, { reference: ref })).body).toEqual({ status: 'succeeded' });
    const held = await arrivalsHolding(cleanRef(ref));
    expect(held).toMatchObject([{ scope: 'paystack', kind: 'axyon' }]);
    expect(await arrivalsHolding('4099260516')).toMatchObject([{ arrival_id: held[0]!.arrival_id, scope: 'paystack', kind: 'provider_id' }]);
    expect(await one(`select origin, arrived_on::text as arrived_on, amount_minor::int as amount from arrivals where id = $1`, [held[0]!.arrival_id])).toEqual({ origin: 'paystack', arrived_on: '2026-12-09', amount: 58_000 });
    // Our reference typed in by hand as a Paystack payment: already received online.
    const again = await invoice(50_000);
    expect((await record(again.id, { channel: 'paystack', amount: 58_000, reference: ref })).body.error.code).toBe('DUPLICATE_PAYMENT');

    // Paid by bank first, then the Paystack payment for the same invoice arrives: all of it is credit.
    const late = await invoice(30_000);
    const lateToken = await linkFor(late.id);
    const lateRef = (await anon().post(`/v1/public/documents/${lateToken}/pay/paystack`, {})).body.reference as string;
    expect((await record(late.id, { amount: 34_800, reference: 'FT-LATE-1' })).status).toBe(201);
    kit.fake.paystack.set(lateRef, { status: 'success', reference: lateRef, amount: 34_800, currency: 'KES', id: 4099260517, paidAt: '2026-12-09T08:00:00Z', channel: 'card', fees: 1_009, domain: 'test' });
    expect((await anon().post(`/v1/public/documents/${lateToken}/pay/paystack/verify`, { reference: lateRef })).body).toEqual({ status: 'succeeded' });
    const credit = await one<{ arrival_id: string; amount: number; client_id: string }>(`select arrival_id, amount_minor::int as amount, client_id from client_credits where reference = $1`, [lateRef.toUpperCase()]);
    expect(credit).toMatchObject({ amount: 34_800, client_id: clientId });
    expect(await all(`select kind, amount_minor::int as amount, account_code, credit_id is not null as has_credit from arrival_allocations where arrival_id = $1`, [credit.arrival_id]))
      .toEqual([{ kind: 'client_credit', amount: 34_800, account_code: '2025', has_credit: true }]);
    expect(await one(`select state, amount_minor::int as amount from arrivals where id = $1`, [credit.arrival_id])).toEqual({ state: 'confirmed', amount: 34_800 });
    // Every receipt and every credit in the company names its arrival, and every confirmed arrival adds up.
    expect(await one(`select (select count(*) from receipts where company_id = $1 and arrival_id is null)::int as r, (select count(*) from client_credits where company_id = $1 and arrival_id is null)::int as c`, [o.companyId])).toEqual({ r: 0, c: 0 });
    expect(await one(
      `select count(*)::int as n from arrivals a where a.company_id = $1 and a.state = 'confirmed'
          and a.amount_minor <> (select coalesce(sum(l.amount_minor), 0) from arrival_allocations l where l.arrival_id = a.id and l.reversed_at is null)`, [o.companyId])).toEqual({ n: 0 });
  });
});

describe('money accounts: the owner alone', () => {
  let kcb: { id: string; ledgerAccount: string };

  it('shows them to whoever sees money in or the bank, and lets only the company’s owner add or change one', async () => {
    expect((await acc.c.get(`${o.base}/money-accounts`)).body).toMatchObject({ canEdit: false });
    expect((await viewer.c.get(`${o.base}/money-accounts`)).status).toBe(200);
    expect((await hr.c.get(`${o.base}/money-accounts`)).status).toBe(403);
    const body = { kind: 'bank', name: 'KCB savings', lastFour: '4821', hintWords: ['kcb', 'kenya commercial'], openingDate: '2026-12-01' };
    // The Accountant, and a partner who holds the Owner role without being the owner: refused, before anything is read.
    expect((await acc.c.post(`${o.base}/money-accounts`, body)).status).toBe(403);
    expect((await partner.c.post(`${o.base}/money-accounts`, body)).status).toBe(403);
    expect((await acc.c.put(`${o.base}/money-accounts/not-an-id`, {})).status).toBe(403);
    expect((await o.c.post(`${o.base}/money-accounts`, { ...body, kind: 'cash' })).body.error.code).toBe('INVALID_KIND');
    expect((await o.c.post(`${o.base}/money-accounts`, { ...body, lastFour: '0110022334455' })).body.error.code).toBe('INVALID_LAST_FOUR');
    expect((await o.c.post(`${o.base}/money-accounts`, { ...body, hintWords: ['<script>'] })).body.error.code).toBe('INVALID_HINTS');
    expect((await o.c.post(`${o.base}/money-accounts`, { ...body, name: '' })).body.error.code).toBe('NAME_REQUIRED');
    expect((await o.c.post(`${o.base}/money-accounts`, { kind: 'paystack', name: 'Second Paystack' })).body.error.code).toBe('NO_ROOM');

    const made = await o.c.post(`${o.base}/money-accounts`, { ...body, ledgerAccount: '1100' });
    expect(made.status).toBe(201);
    // Its own ledger account, chosen by Axyon: the one the request named is ignored.
    expect(made.body).toMatchObject({ kind: 'bank', name: 'KCB savings', ledgerAccount: '1011', lastFour: '4821', hintWords: ['KCB', 'KENYA COMMERCIAL'], openingDate: '2026-12-01', archived: false });
    kcb = made.body;
    expect(await one(`select name, type, statement_line from accounts where company_id = $1 and code = '1011'`, [o.companyId])).toEqual({ name: 'KCB savings', type: 'asset', statement_line: 'Cash and cash equivalents' });
    expect((await o.c.post(`${o.base}/money-accounts`, { kind: 'bank', name: 'kcb SAVINGS' })).body.error.code).toBe('NAME_TAKEN');
    // The audit log says that digits were given, never which.
    const log = await all<{ action: string; detail: Record<string, unknown> }>(`select action, detail from audit_log where company_id = $1 and action like 'money_account.%'`, [o.companyId]);
    expect(log).toMatchObject([{ action: 'money_account.added', detail: { kind: 'bank', ledgerAccount: '1011', hasLastFour: true } }]);
    expect(JSON.stringify(log)).not.toContain('4821');

    const renamed = await o.c.put(`${o.base}/money-accounts/${kcb.id}`, { name: 'KCB current', lastFour: null });
    expect(renamed.body).toMatchObject({ name: 'KCB current', lastFour: null, ledgerAccount: '1011', kind: 'bank' });
    // Kind and ledger account are not the request's to change.
    expect((await o.c.put(`${o.base}/money-accounts/${kcb.id}`, { kind: 'mpesa', ledgerAccount: '1020' })).body).toMatchObject({ kind: 'bank', ledgerAccount: '1011' });
    expect((await o.c.put(`${o.base}/money-accounts/${randomUUID()}`, { name: 'Nobody' })).status).toBe(404);
  });

  it('lets the same bank reference stand in two bank accounts, and posts each to its own ledger account', async () => {
    const a = await invoice(100_000);
    const b = await invoice(100_000);
    const first = await record(a.id, { amount: 116_000, reference: 'TRF555' });
    expect(first.status).toBe(201);
    // N2: a warning that names the first payment, and a person's word that this is another one, kept.
    const requestKey = randomUUID();
    const warned = await record(b.id, { amount: 116_000, reference: 'TRF555', moneyAccountId: kcb.id, requestKey });
    expect([warned.status, warned.body.error.code]).toEqual([409, 'SAME_REFERENCE']);
    expect(warned.body.error.message).toMatch(/KES 1,160 from .+ on \d+ \w+ \d{4}, in /);
    expect(warned.body.error.details).toMatchObject({ amount: 116_000, receiptId: first.body.receiptId });
    expect(await arrivalsHolding('TRF555')).toHaveLength(1);
    const second = await record(b.id, { amount: 116_000, reference: 'TRF555', moneyAccountId: kcb.id, sameReference: true, requestKey });
    expect(second.status).toBe(201);
    expect((await one<{ d: Record<string, unknown> }>(`select detail as d from audit_log where action = 'payment.recorded' and target_id = $1`, [second.body.receiptId])).d.differentPaymentConfirmed)
      .toMatchObject({ sameReferenceAs: first.body.arrivalId, amount: 116_000 });
    expect(second.body.arrivalId).not.toBe(first.body.arrivalId);
    const holding = await arrivalsHolding('TRF555');
    expect(holding).toHaveLength(2);
    expect(holding.map((r) => r.scope)).toContain(`bank:${kcb.id}`);
    expect(new Set(holding.map((r) => r.scope)).size).toBe(2);
    const debit = await one(
      `select l.account_code from journal_lines l join receipts r on r.journal_entry_id = l.entry_id where r.id = $1 and l.debit_minor > 0`, [second.body.receiptId]);
    expect(debit).toEqual({ account_code: '1011' });
    // Within the one account it is still a duplicate.
    const c = await invoice(100_000);
    expect((await record(c.id, { amount: 116_000, reference: 'trf-555', moneyAccountId: kcb.id })).body.error.code).toBe('DUPLICATE_PAYMENT');

    // The account must be the company's own, live, and for this way of paying.
    const mpesaId = (await o.c.get(`${o.base}/money-accounts`)).body.items.find((x: { kind: string }) => x.kind === 'mpesa').id as string;
    const theirs = (await other.c.get(`${other.base}/money-accounts`)).body.items[0].id as string;
    expect((await record(c.id, { amount: 116_000, reference: 'TRF556', moneyAccountId: mpesaId })).body.error.code).toBe('INVALID_MONEY_ACCOUNT');
    expect((await record(c.id, { amount: 116_000, reference: 'TRF556', moneyAccountId: theirs })).body.error.code).toBe('INVALID_MONEY_ACCOUNT');
    expect((await record(c.id, { amount: 116_000, reference: 'TRF556', moneyAccountId: 'x' })).body.error.code).toBe('INVALID_MONEY_ACCOUNT');

    // Archiving: not while it holds money, and not the only account of its kind.
    expect((await o.c.put(`${o.base}/money-accounts/${kcb.id}`, { archived: true })).body.error.code).toBe('NOT_EMPTY');
    expect((await o.c.put(`${o.base}/money-accounts/${mpesaId}`, { archived: true })).body.error.code).toMatch(/NOT_EMPTY|LAST_OF_KIND/);
    const spare = (await o.c.post(`${o.base}/money-accounts`, { kind: 'bank', name: 'Stanbic' })).body;
    expect(spare.ledgerAccount).toBe('1012');
    expect((await o.c.put(`${o.base}/money-accounts/${spare.id}`, { archived: true })).body.archived).toBe(true);
    expect((await record(c.id, { amount: 116_000, reference: 'TRF557', moneyAccountId: spare.id })).body.error.code).toBe('ACCOUNT_ARCHIVED');
    expect(await one(`select count(*)::int as n from receipts where invoice_id = $1`, [c.id])).toEqual({ n: 0 });
  });

  it('is guarded by the database too, whatever the API does', async () => {
    const insert = `insert into money_accounts (company_id, kind, name, ledger_account, created_by, updated_by) values ($1, 'bank', 'Side door', '1013', $2, $2)`;
    await kit.pg.query(`insert into accounts (company_id, code, name, type, statement_line) values ($1, '1013', 'Side door', 'asset', 'Cash and cash equivalents')`, [o.companyId]);
    for (const who of [acc.id, partner.id, viewer.id]) {
      expect((await refusal(() => asApp(kit, o.companyId, who, (q) => q(insert, [o.companyId, who]))))?.code, who).toBe('42501');
      expect((await refusal(() => asApp(kit, o.companyId, who, (q) => q(`update money_accounts set name = 'Mine now', updated_by = $2 where id = $1`, [kcb.id, who]))))?.code).toBe('42501');
    }
    // With no person at all (system work): refused.
    expect((await refusal(() => asApp(kit, o.companyId, null, (q) => q(insert.replace('$2, $2', 'null, null'), [o.companyId]))))?.code).toBe('42501');
    // The owner: in their own name only; never the kind or the ledger account; never removed.
    expect((await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(insert, [o.companyId, acc.id]))))?.code).toBe('42501');
    expect((await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`update money_accounts set ledger_account = '1013' where id = $1`, [kcb.id]))))?.code).toBe('42501');
    expect((await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`update money_accounts set kind = 'mpesa' where id = $1`, [kcb.id]))))?.code).toBe('42501');
    expect((await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`delete from money_accounts where id = $1`, [kcb.id]))))?.code).toBe('42501');
    expect((await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`update money_accounts set hint_words = array['bad word!'], updated_by = $2 where id = $1`, [kcb.id, o.userId]))))?.code).toBe('P0027');
    expect((await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`update money_accounts set last_four = '12345', updated_by = $2 where id = $1`, [kcb.id, o.userId]))))?.code).toBe('23514');
    expect(await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(insert, [o.companyId, o.userId])))).toBeNull();
    expect((await refusal(() => kit.pg.query(`truncate money_accounts cascade`)))?.code).toBe('P0001');
  });
});

describe('arrivals: the database’s own guards, as the app’s role', () => {
  let bank: string;
  let online: string;
  let typed: { arrivalId: string; receiptId: string };
  const newArrival = (extra: Record<string, unknown> = {}) => {
    const row = { id: randomUUID(), company_id: o.companyId, money_account_id: bank, amount_minor: 5_000, arrived_on: '2026-12-08', state: 'confirmed', origin: 'hand', prepared_by: null as string | null, confirmed_by: null as string | null, ...extra };
    const cols = Object.keys(row);
    return { sql: `insert into arrivals (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, params: Object.values(row), id: row.id };
  };

  beforeAll(async () => {
    bank = (await o.c.get(`${o.base}/money-accounts`)).body.items[0].id;
    online = (await one<{ id: string }>(`select id from arrivals where company_id = $1 and origin = 'paystack' limit 1`, [o.companyId])).id;
    const inv = await invoice(40_000);
    const r = await record(inv.id, { amount: 46_400, reference: 'GUARD001' });
    typed = { arrivalId: r.body.arrivalId, receiptId: r.body.receiptId };
  });

  it('lets a person record only by hand, in their own name, with payments:create', async () => {
    const mine = (who: string) => newArrival({ prepared_by: who, confirmed_by: who });
    // The Viewer has no payments:create.
    const v = mine(viewer.id);
    expect((await refusal(() => asApp(kit, o.companyId, viewer.id, (q) => q(v.sql, v.params))))?.code).toBe('42501');
    // The Accountant has, but not in someone else's name, and not as a provider.
    const forged = mine(o.userId);
    expect((await refusal(() => asApp(kit, o.companyId, acc.id, (q) => q(forged.sql, forged.params))))?.code).toBe('42501');
    const asProvider = newArrival({ prepared_by: acc.id, confirmed_by: acc.id, origin: 'paystack', state: 'to_confirm' });
    expect((await refusal(() => asApp(kit, o.companyId, acc.id, (q) => q(asProvider.sql, asProvider.params))))?.code).toBe('42501');
    const ok = mine(acc.id);
    // Taken as written; what stops it at commit is only that nothing says what it was for.
    expect(await refusal(() => asApp(kit, o.companyId, acc.id, (q) => q(ok.sql, ok.params)))).toMatchObject({ code: 'P0027', message: expect.stringMatching(/allocated 0/) });
  });

  it('lets system work record only what a provider confirmed, and leave the rest for a person', async () => {
    const byHand = newArrival();
    expect((await refusal(() => asApp(kit, o.companyId, null, (q) => q(byHand.sql, byHand.params))))?.code).toBe('42501');
    // A statement line never records money by itself (design 2.3): it may only wait for a person.
    const statement = newArrival({ origin: 'statement' });
    expect((await refusal(() => asApp(kit, o.companyId, null, (q) => q(statement.sql, statement.params))))?.code).toBe('P0027');
    // And only with its line behind it (0068), which is how openMoney makes one.
    const alone = newArrival({ origin: 'statement', state: 'to_confirm' });
    expect(await refusal(() => asApp(kit, o.companyId, null, (q) => q(alone.sql, alone.params)))).toMatchObject({ code: 'P0036' });
    const waiting = { id: await openMoney(kit, o as Co, 4_321) };
    const named = newArrival({ origin: 'paystack', prepared_by: o.userId });
    expect((await refusal(() => asApp(kit, o.companyId, null, (q) => q(named.sql, named.params))))?.code).toBe('42501');
    // Evidence with no person is a provider's, never "typed".
    expect((await refusal(() => asApp(kit, o.companyId, null, (q) => q(
      `insert into arrival_evidence (company_id, arrival_id, kind, rank, added_by) values ($1, $2, 'typed', 4, $3)`, [o.companyId, waiting.id, o.userId]))))?.code).toBe('42501');
  });

  it('refuses a confirmed arrival whose parts do not add up, when the transaction commits', async () => {
    const bare = newArrival({ prepared_by: acc.id, confirmed_by: acc.id });
    const r = await refusal(() => asApp(kit, o.companyId, acc.id, (q) => q(bare.sql, bare.params)));
    expect(r).toMatchObject({ code: 'P0027' });
    expect(r!.message).toMatch(/allocated 0 in all/);
    expect(await one(`select count(*)::int as n from arrivals where id = $1`, [bare.id])).toEqual({ n: 0 });
    // Growing a hand-typed arrival without the part that explains it: refused at commit too.
    expect((await refusal(() => asApp(kit, o.companyId, acc.id, (q) => q(`update arrivals set amount_minor = amount_minor + 100 where id = $1`, [typed.arrivalId]))))?.code).toBe('P0027');
    // An allocation on an arrival that is waiting for a person: refused.
    const waiting = { id: await openMoney(kit, o as Co, 5_000) };
    // (A person records money that is confirmed as they record it: a waiting one is refused, 0053.)
    const mine = newArrival({ prepared_by: acc.id, state: 'to_confirm' });
    expect((await refusal(() => asApp(kit, o.companyId, acc.id, (q) => q(mine.sql, mine.params))))?.code).toBe('42501');
    const entry = (await one<{ id: string }>(`select journal_entry_id as id from receipts where id = $1`, [typed.receiptId])).id;
    expect((await refusal(() => asApp(kit, o.companyId, acc.id, async (q) => {
      await q(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, account_code, journal_entry_id) values ($1, $2, 'other', 5000, '4590', $3)`, [o.companyId, waiting.id, entry]);
    })))?.code).toBe('P0027');
  });

  it('keeps an arrival’s money, account and origin, and never reverses away what a provider reported', async () => {
    const as = (who: string | null, sql: string, params: unknown[]) => refusal(() => asApp(kit, o.companyId, who, (q) => q(sql, params)));
    // The owner holds payments:edit; even so.
    expect((await as(o.userId, `update arrivals set amount_minor = 1 where id = $1`, [online]))?.code).toBe('P0027');
    expect((await as(o.userId, `update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [online, o.userId]))?.code).toBe('P0027');
    expect((await as(o.userId, `update arrivals set state = 'set_aside' where id = $1`, [typed.arrivalId]))?.code).toBe('P0027');
    // Columns the app holds no right to change at all.
    for (const col of ['origin', 'money_account_id', 'arrived_on', 'prepared_by', 'company_id', 'request_key', 'attempt_id', 'review_case']) {
      expect((await as(o.userId, `update arrivals set ${col} = ${col} where id = $1`, [typed.arrivalId]))?.code, col).toBe('42501');
    }
    // Which payment holds its reference is for system work to say, of one still waiting (0053).
    for (const who of [o.userId, null]) expect((await as(who, `update arrivals set clash_arrival_id = $2 where id = $1`, [typed.arrivalId, online]))?.code).toBe('P0027');
    // Who confirmed it, and when, comes only with confirming it (0053 lets the app write the column).
    expect((await as(o.userId, `update arrivals set confirmed_by = $2 where id = $1`, [typed.arrivalId, other.userId]))?.code).toBe('P0027');
    // Reversing a hand-typed one: payments:edit, in your own name. The Accountant has neither right nor name.
    expect((await as(acc.id, `update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [typed.arrivalId, acc.id]))?.code).toBe('42501');
    expect((await as(o.userId, `update arrivals set state = 'reversed', reversed_by = $2, reversed_at = now() where id = $1`, [typed.arrivalId, acc.id]))?.code).toBe('42501');
    expect((await as(null, `update arrivals set amount_minor = amount_minor + 1 where id = $1`, [typed.arrivalId]))?.code).toBe('42501');
    // References and allocations: released or reversed once, by someone allowed, and otherwise as they were.
    expect((await as(acc.id, `update arrival_refs set released_at = now(), released_by = $2 where arrival_id = $1`, [typed.arrivalId, acc.id]))?.code).toBe('42501');
    expect((await as(o.userId, `update arrival_refs set released_at = now(), released_by = $2 where arrival_id = $1`, [typed.arrivalId, acc.id]))?.code).toBe('P0027');
    expect((await as(o.userId, `update arrival_refs set reference = 'OTHER1' where arrival_id = $1`, [typed.arrivalId]))?.code).toBe('42501');
    expect((await as(o.userId, `update arrival_allocations set amount_minor = 1 where arrival_id = $1`, [typed.arrivalId]))?.code).toBe('42501');
    expect((await as(acc.id, `update arrival_allocations set reversed_at = now(), reversed_by_entry = journal_entry_id where arrival_id = $1`, [typed.arrivalId]))?.code).toBe('42501');
    for (const t of ['arrivals', 'arrival_refs', 'arrival_evidence', 'arrival_allocations']) {
      expect((await as(o.userId, `delete from ${t} where company_id = $1`, [o.companyId]))?.code, t).toBe('42501');
      expect((await refusal(() => kit.pg.query(`truncate ${t} cascade`)))?.code, t).toBe('P0001');
    }
    expect((await refusal(() => kit.pg.query(`truncate payment_events cascade`)))?.code).toBe('P0001');
    // After all that, nothing moved.
    expect(await one(`select state, amount_minor::int as amount from arrivals where id = $1`, [typed.arrivalId])).toEqual({ state: 'confirmed', amount: 46_400 });
  });

  it('keeps a reference to one live arrival per scope, whoever gets there second (R2, on one connection)', async () => {
    // Two requests racing past the company lock would both reach this insert: the database lets one win.
    const second = newArrival({ prepared_by: o.userId, confirmed_by: o.userId });
    const r = await refusal(() => asApp(kit, o.companyId, o.userId, async (q) => {
      await q(second.sql, second.params);
      await q(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) values ($1, $2, $3, 'GUARD001', 'typed', $4)`, [o.companyId, second.id, `bank:${bank}`, o.userId]);
    }));
    expect(r?.code).toBe('23505');
    expect(await arrivalsHolding('GUARD001')).toHaveLength(1);
    // A scope that is not one of ours, and a reference that was not cleaned, are refused outright.
    // (As system work: a person adds a reference only to a payment they record now, 0053.)
    const bad = (scope: string, reference: string) => refusal(() => asApp(kit, o.companyId, null, (q) => q(
      `insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1, $2, $3, $4, 'mpesa_code')`, [o.companyId, typed.arrivalId, scope, reference])));
    expect((await bad('anything', 'ABC123'))?.code).toBe('23514');
    expect((await bad('mpesa', 'abc 123'))?.code).toBe('23514');
  });

  it('keeps every new table to its own company', async () => {
    const tables = ['money_accounts', 'arrivals', 'arrival_refs', 'arrival_evidence', 'arrival_allocations'];
    await asApp(kit, other.companyId, other.userId, async (q) => {
      for (const t of tables) {
        expect((await q(`select count(*)::int as n from ${t} where company_id = $1`, [o.companyId])).rows[0], t).toEqual({ n: 0 });
      }
      expect((await q(`select count(*)::int as n from money_accounts`)).rows[0]).toEqual({ n: 4 });
    });
    const as = (sql: string, params: unknown[]) => refusal(() => asApp(kit, other.companyId, other.userId, (q) => q(sql, params)));
    // Writing into the first company from the second: row-level security refuses the row.
    expect((await as(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) values ($1, $2, 'mpesa', 'XCOMPANY1', 'typed', $3)`, [o.companyId, typed.arrivalId, other.userId]))?.code).toBe('42501');
    // Pointing the second company's own rows at the first company's records: the composite keys refuse it.
    expect((await refusal(() => asApp(kit, other.companyId, null, (q) => q(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1, $2, 'mpesa', 'XCOMPANY1', 'mpesa_code')`, [other.companyId, typed.arrivalId]))))?.code).toBe('23503');
    expect((await as(
      `insert into arrivals (company_id, money_account_id, amount_minor, arrived_on, state, origin, prepared_by, confirmed_by, confirmed_at) values ($1, $2, 100, '2026-12-08', 'confirmed', 'hand', $3, $3, now())`,
      [other.companyId, bank, other.userId]))?.code).toBe('23503');
    expect((await as(`update arrivals set amount_minor = 1 where id = $1 returning id`, [typed.arrivalId]))).toBeNull(); // no row is theirs to touch
    expect(await one(`select amount_minor::int as amount from arrivals where id = $1`, [typed.arrivalId])).toEqual({ amount: 46_400 });
    // Through the API: another company's money account or receipt is not found.
    expect((await other.c.put(`${other.base}/money-accounts/${bank}`, { name: 'Ours now' })).status).toBe(404);
    expect((await other.c.get(`${other.base}/receipts/${typed.receiptId}`)).status).toBe(404);
    expect((await other.c.get(`${o.base}/money-accounts`)).status).toBe(404);
  });
});

describe('the banking permission', () => {
  it('starts each standard role with least privilege, in the API and in the database, and ends with membership', async () => {
    const want = (role: string) => SYSTEM_ROLES.find((r) => r.name === role)!.grants.filter(([m]) => m === 'banking').map(([, a]) => a).sort();
    expect(want('Accountant')).toEqual(['create', 'edit', 'view']);
    expect(want('Viewer')).toEqual(['view']);
    for (const role of ['Billing', 'Purchases', 'HR', 'Project manager', 'Sales', 'Employee']) expect(want(role), role).toEqual([]);
    const people: [string, string][] = [['Owner', o.userId], ['Accountant', acc.id], ['Viewer', viewer.id], ['HR', hr.id]];
    for (const [role, id] of people) {
      const can = await asApp(kit, o.companyId, id, async (q) => (await q(
        `select app_can('banking', 'view') as view, app_can('banking', 'create') as "create", app_can('banking', 'edit') as edit, app_can('banking', 'approve') as approve`)).rows[0]);
      const granted = want(role);
      const all7 = role === 'Owner';
      expect(can, role).toEqual({ view: all7 || granted.includes('view'), create: all7 || granted.includes('create'), edit: all7 || granted.includes('edit'), approve: all7 });
    }
    expect((await acc.c.get(`${o.base}/access`)).body.permissions).toEqual(expect.arrayContaining(['banking:view', 'banking:create', 'banking:edit']));
    expect((await acc.c.get(`${o.base}/access`)).body.permissions).not.toContain('banking:approve');
    // Someone removed from the company holds nothing, whatever their role held.
    const gone = await member(kit, o.companyId, 'gone@arrivals.co.ke', 'Accountant');
    expect((await o.c.req('DELETE', `${o.base}/team/members/${gone.id}`)).status).toBeLessThan(300);
    const after = await asApp(kit, o.companyId, gone.id, async (q) => (await q(`select app_can('banking', 'view') as view, app_can('payments', 'create') as pay`)).rows[0]);
    expect(after).toEqual({ view: false, pay: false });
    expect((await gone.c.get(`${o.base}/money-accounts`)).status).toBe(404);
  });

  it('offers only what Axyon checks today in the role editor, and keeps the rest as it is', async () => {
    const roles = (await o.c.get(`${o.base}/roles`)).body;
    expect(roles.editable.banking).toEqual(['view', 'create', 'edit', 'approve']);
    // The owner's own role may be given what is built; importing needs the right to see statements too.
    expect((await o.c.post(`${o.base}/roles`, { name: 'Bank reader', grants: ['banking:view'] })).status).toBe(201);
    expect((await o.c.post(`${o.base}/roles`, { name: 'Bank approver', grants: ['banking:view', 'banking:approve'] })).status).toBe(201);
    expect((await o.c.post(`${o.base}/roles`, { name: 'Bank importer', grants: ['banking:view', 'banking:create'] })).status).toBe(400);
  });
});
