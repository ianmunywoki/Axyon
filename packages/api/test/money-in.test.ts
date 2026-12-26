import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { onlinePaymentsFromEnv } from '../src/online-payments.js';
import type { PaymentProviders } from '../src/payments/providers.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { registerForVat } from './vat-kit.js';

// Money in (H-021, Option B, part 1): the payment sheet's guards, the list of money received,
// receipts, reversing a payment, and online payments kept off unless the deployment turns them on.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let nowMs = Date.parse('2026-12-10T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;
// Every call any payment provider gets, while online payments are off: there must be none.
const providerCalls: string[] = [];
const spy = (name: string) => async () => {
  providerCalls.push(name);
  throw new Error('no provider here');
};
const providers = {
  paystack: { initialize: spy('paystack.initialize'), verify: spy('paystack.verify') },
  mpesa: { token: spy('mpesa.token'), stkPush: spy('mpesa.stkPush'), stkQuery: spy('mpesa.stkQuery') },
} as unknown as PaymentProviders;

class Client {
  cookie?: string;
  ip = `10.9.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.inject({
      method,
      url,
      remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: { ...(this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {}), ...headers },
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    return { status: res.statusCode, body: isJson && res.body ? res.json() : undefined };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await registerForVat(pg, signup.body.companyId);
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string, base: `/v1/companies/${signup.body.companyId as string}` };
}

async function member(companyId: string, email: string, role: 'Owner' | 'Accountant' | 'Viewer') {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, id };
}

const line = (description: string, rate: number) => ({ description, quantity: 1, rate, vat: 'standard', account: '4010' });
const pay = (o: { date?: string; channel?: string; amount: number; reference?: string; requestKey?: string; sameTransfer?: boolean }) =>
  ({ date: '2026-12-05', channel: 'bank', requestKey: randomUUID(), ...o });
const count = async (sql: string, params: unknown[] = []) => (await pg.query<{ n: number }>(sql, params)).rows[0]!.n;

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  // Online payments are off: the default, as on a deployment without AXYON_ONLINE_PAYMENTS=on.
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), {
    now: () => new Date(nowMs), passwordParams: FAST, providers, publicUrl: 'https://axyon.example.test',
  }));
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('money in', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let acc: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let mfano: string;
  let jaribio: string;
  const invoice = async (clientId: string, rate: number, issueDate = '2026-12-01') =>
    (await o.c.post(`${o.base}/invoices`, { clientId, issueDate, termsDays: 14, lines: [line('Managed IT support', rate)] })).body as { id: string; number: string; gross: number; net: number };
  const record = (invoiceId: string, body: Parameters<typeof pay>[0], c = o.c) => c.post(`${o.base}/invoices/${invoiceId}/receipts`, pay(body));

  beforeAll(async () => {
    o = await onboard('ian@moneyin.co.ke', 'Money In Ltd');
    other = await onboard('owner@elsewhere.co.ke', 'Elsewhere Ltd');
    acc = await member(o.companyId, 'acc@moneyin.co.ke', 'Accountant');
    viewer = await member(o.companyId, 'view@moneyin.co.ke', 'Viewer');
    // Mfano withholds 5% income tax; Jaribio pays in full.
    mfano = (await o.c.post(`${o.base}/clients`, { name: 'Mfano Logistics', kraPin: 'P051400011A', withholdsIncomeTax: true })).body.id;
    jaribio = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).body.id;
  });

  // ------------------------------------------------------------------ the sheet

  it('needs a reference and a one-time key, and records nothing without them', async () => {
    const inv = await invoice(jaribio, 1_000_000);
    const noRef = await record(inv.id, { amount: 1_160_000 });
    expect(noRef.status).toBe(400);
    expect(noRef.body.error).toMatchObject({ code: 'REFERENCE_REQUIRED', message: 'Enter the bank reference. It is what stops one payment being counted twice.' });
    expect((await record(inv.id, { amount: 1_160_000, reference: '   ' })).body.error.code).toBe('REFERENCE_REQUIRED');
    expect((await record(inv.id, { channel: 'mpesa', amount: 1_160_000, reference: '!' })).body.error.code).toBe('INVALID_REFERENCE');
    expect((await record(inv.id, { amount: 1_160_000, reference: 'FT1', requestKey: 'not-a-key' })).body.error.code).toBe('REQUEST_KEY_REQUIRED');
    const { requestKey: _, ...withoutKey } = pay({ amount: 1_160_000, reference: 'FT1' });
    expect((await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, withoutKey)).body.error.code).toBe('REQUEST_KEY_REQUIRED');
    expect(await count(`select count(*)::int as n from receipts where invoice_id = $1`, [inv.id])).toBe(0);
  });

  it('records a double press or a retry once, and answers the second as the first', async () => {
    const inv = await invoice(jaribio, 500_000);
    const body = pay({ channel: 'mpesa', amount: 580_000, reference: 'skd0uble01' });
    const first = await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, body);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ match: 'full', replayed: false });
    expect(first.body.number).toMatch(/^RCT-2026-\d{4}$/);
    const again = await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ receiptId: first.body.receiptId, number: first.body.number, match: 'full', replayed: true });
    expect(again.body.invoice.status).toBe('paid');
    expect(await count(`select count(*)::int as n from receipts where invoice_id = $1`, [inv.id])).toBe(1);
    expect(await count(`select count(*)::int as n from journal_entries where source_type = 'receipt' and document_id = $1`, [inv.id])).toBe(1);
    // The same key for a different payment is refused, not taken as a retry.
    const reused = await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, { ...body, amount: 1_000 });
    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe('REQUEST_KEY_USED');
  });

  it('refuses a reference already in the books, unless it is one transfer paying a second invoice', async () => {
    const a = await invoice(jaribio, 300_000);
    const b = await invoice(jaribio, 200_000);
    expect((await record(a.id, { amount: 100_000, reference: 'FT-ONE-TRANSFER' })).status).toBe(201);
    // Again on the same invoice: the same payment counted twice.
    const twice = await record(a.id, { amount: 100_000, reference: 'ft-one-transfer' });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('DUPLICATE_PAYMENT');
    expect(twice.body.error.message).toBe(`Nothing was recorded. Bank reference FT-ONE-TRANSFER is already in the books, against ${a.number} on 5 Dec 2026.`);
    expect(twice.body.error.details).toMatchObject({ invoice: { id: a.id, number: a.number }, date: '2026-12-05', amount: 100_000, sameInvoice: true });
    // Against another invoice: refused, with the way through named.
    const elsewhere = await record(b.id, { amount: 232_000, reference: 'FT-ONE-TRANSFER' });
    expect(elsewhere.status).toBe(409);
    expect(elsewhere.body.error.details.sameInvoice).toBe(false);
    expect(elsewhere.body.error.message).toContain('If that one transfer paid this invoice too');
    const both = await record(b.id, { amount: 232_000, reference: 'FT-ONE-TRANSFER', sameTransfer: true });
    expect(both.status).toBe(201);
    expect(both.body.invoice.status).toBe('paid');
    // Even then, never twice on the same invoice.
    expect((await record(a.id, { amount: 100_000, reference: 'FT-ONE-TRANSFER', sameTransfer: true })).body.error.code).toBe('DUPLICATE_PAYMENT');
    const { rows } = await pg.query<{ detail: { sameTransferAs?: string[] } }>(`select detail from audit_log where action = 'payment.recorded' and target_id = $1`, [both.body.receiptId]);
    expect(rows[0]!.detail.sameTransferAs).toHaveLength(1);
  });

  it('keeps each company to its own invoices and payments, and needs payments:create', async () => {
    const inv = await invoice(jaribio, 100_000);
    // Another company's owner, through their own company or through this one: not found either way.
    expect((await other.c.post(`${other.base}/invoices/${inv.id}/receipts`, pay({ amount: 116_000, reference: 'FT-X1' }))).status).toBe(404);
    expect((await other.c.post(`${o.base}/invoices/${inv.id}/receipts`, pay({ amount: 116_000, reference: 'FT-X1' }))).status).toBe(404);
    const denied = await viewer.c.post(`${o.base}/invoices/${inv.id}/receipts`, pay({ amount: 116_000, reference: 'FT-X1' }));
    expect(denied.status).toBe(403);
    expect(await count(`select count(*)::int as n from receipts where invoice_id = $1`, [inv.id])).toBe(0);
    // An accountant may record.
    expect((await record(inv.id, { amount: 116_000, reference: 'FT-X1' }, acc.c)).status).toBe(201);
  });

  it('takes Wise into its own account, and refuses Paystack while it isn’t connected', async () => {
    const inv = await invoice(jaribio, 200_000);
    const wise = await record(inv.id, { channel: 'wise', amount: 232_000, reference: 'WISE 123 456 789' });
    expect(wise.status).toBe(201);
    const { rows } = await pg.query<{ account_code: string; debit_minor: string }>(
      `select l.account_code, l.debit_minor::text from journal_lines l join journal_entries e on e.id = l.entry_id
        where e.source_type = 'receipt' and e.document_id = $1 and l.debit_minor > 0`, [inv.id]);
    expect(rows).toEqual([{ account_code: '1035', debit_minor: '232000' }]);
    expect((await o.c.get(`${o.base}/invoices/${inv.id}`)).body.receipts[0]).toMatchObject({ channel: 'wise', reference: 'WISE 123 456 789' });
    const inv2 = await invoice(jaribio, 200_000);
    const paystack = await record(inv2.id, { channel: 'paystack', amount: 232_000, reference: 'PSK-1' });
    expect(paystack.status).toBe(400);
    expect(paystack.body.error.code).toBe('CHANNEL_OFF');
  });

  it('keeps the withholding tax rule and refuses more than is owed, saying what to do', async () => {
    const inv = await invoice(mfano, 10_000_000); // KES 116,000; Mfano withholds 5% of 100,000
    const over = await record(inv.id, { amount: 12_000_000, reference: 'FT-OVER' });
    expect(over.status).toBe(422);
    expect(over.body.error).toMatchObject({ code: 'OVERPAYMENT', details: { owed: 11_600_000 } });
    expect(over.body.error.message).toBe(`This is KES 4,000 more than the KES 116,000 still owed on ${inv.number}. Nothing was recorded. Record what is owed, and put the rest against another of the client’s invoices.`);
    const r = await record(inv.id, { amount: 11_100_000, reference: 'FT-WHT' });
    expect(r.body).toMatchObject({ match: 'full_less_wht', withheldIncomeTax: 500_000, withheldVat: 0 });
    expect(r.body.invoice.status).toBe('paid');
    expect((await record(inv.id, { amount: 100, reference: 'FT-AGAIN' })).body.error).toMatchObject({ code: 'ALREADY_PAID', message: `${inv.number} is already paid in full. Nothing was recorded.` });
  });

  // ------------------------------------------------------- the list and matching

  it('lists unpaid invoices with what is expected to arrive, for matching in the browser', async () => {
    const inv = await invoice(mfano, 20_000_000);
    const list = (await o.c.get(`${o.base}/invoices?status=open&limit=5000`)).body as { id: string; net: number; vat: number; gross: number; expected: number; lastChannel?: string | null }[];
    const row = list.find((i) => i.id === inv.id)!;
    // 200,000 + 16% VAT, less 5% of 200,000 withheld: 222,000 arrives.
    expect(row).toMatchObject({ net: 20_000_000, vat: 3_200_000, gross: 23_200_000, expected: 22_200_000, lastChannel: 'bank' });
    // Only for people who may see payments, and only on the unpaid list.
    expect((await o.c.get(`${o.base}/invoices?limit=5`)).body[0].lastChannel).toBeUndefined();
  });

  it('lists every payment received, newest first, for anyone who may see payments only', async () => {
    const res = await viewer.c.get(`${o.base}/payments`);
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBe(res.body.total);
    expect(res.body.truncated).toBe(false);
    const first = res.body.items[0];
    expect(first).toMatchObject({ channel: expect.any(String), invoice: { id: expect.any(String), number: expect.stringMatching(/^INV-/) }, client: expect.any(String), recordedBy: expect.any(String), online: false, reversed: null });
    const dates = res.body.items.map((i: { date: string }) => i.date);
    expect([...dates].sort().reverse()).toEqual(dates);
    expect(res.body.last30).toBe(res.body.items.reduce((t: number, i: { amount: number }) => t + i.amount, 0));
    expect((await other.c.get(`${o.base}/payments`)).status).toBe(404);
    expect((await other.c.get(`${other.base}/payments`)).body.items).toEqual([]);
    // A role without payments:view gets nothing.
    await pg.query(`delete from role_permissions where role_id = (select id from roles where company_id = $1 and name = 'Viewer') and module = 'payments'`, [o.companyId]);
    expect((await viewer.c.get(`${o.base}/payments`)).status).toBe(403);
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'payments', 'view' from roles where company_id = $1 and name = 'Viewer'`, [o.companyId]);
  });

  // ------------------------------------------------------------------- receipts

  it('gives each payment a receipt, with the company as it was when the payment was recorded', async () => {
    const inv = await invoice(jaribio, 400_000);
    await o.c.put(`${o.base}/settings/company`, { address: 'Old Office, Nairobi' });
    const r = await record(inv.id, { channel: 'mpesa', amount: 200_000, reference: 'SKRCPT0001' });
    await o.c.put(`${o.base}/settings/company`, { address: 'New Office, Westlands' });
    const res = await viewer.c.get(`${o.base}/receipts/${r.body.receiptId}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      number: r.body.number, date: '2026-12-05', channel: 'mpesa', reference: 'SKRCPT0001', amount: 200_000, recordedBy: 'Ian Owner', online: false,
      invoice: { id: inv.id, number: inv.number, gross: 464_000 }, client: 'Jaribio Clinic', balanceAfter: 264_000, reversed: null,
      reversible: { ok: true }, canReverse: false,
    });
    expect(res.body.issuer.address).toBe('Old Office, Nairobi');
    expect(res.body.clientDetails).toMatchObject({ name: 'Jaribio Clinic', kraPin: 'P051400012B' });
    expect((await o.c.get(`${o.base}/receipts/${r.body.receiptId}`)).body.canReverse).toBe(true);
    // Numbers run on within the year.
    const later = await record(inv.id, { channel: 'mpesa', amount: 264_000, reference: 'SKRCPT0002' });
    expect(Number(later.body.number.slice(-4))).toBe(Number(r.body.number.slice(-4)) + 1);
    expect((await o.c.get(`${o.base}/receipts/${later.body.receiptId}`)).body.balanceAfter).toBe(0);
    // Another company's people can't open it; a made-up id is not found.
    expect((await other.c.get(`${other.base}/receipts/${r.body.receiptId}`)).status).toBe(404);
    expect((await o.c.get(`${o.base}/receipts/not-an-id`)).status).toBe(404);
  });

  // ------------------------------------------------------------------- reversal

  it('reverses a payment with a reason: a reversing entry, nothing deleted, the invoice owed again', async () => {
    const inv = await invoice(mfano, 10_000_000);
    const r = await record(inv.id, { amount: 11_100_000, reference: 'FT-TYPO-1' });
    expect(r.body.invoice.status).toBe('paid');
    const path = `${o.base}/receipts/${r.body.receiptId}/reversal`;
    expect((await o.c.post(path, {})).body.error.code).toBe('REASON_REQUIRED');
    expect((await o.c.post(path, { reason: 'x' })).body.error.code).toBe('REASON_REQUIRED');
    // Only people whose role allows payments:edit: the owner among the starting roles.
    expect((await acc.c.post(path, { reason: 'Amount typed wrongly' })).status).toBe(403);
    expect((await viewer.c.post(path, { reason: 'Amount typed wrongly' })).status).toBe(403);
    expect((await other.c.post(`${other.base}/receipts/${r.body.receiptId}/reversal`, { reason: 'Amount typed wrongly' })).status).toBe(404);

    const res = await o.c.post(path, { reason: 'Amount typed wrongly' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ reversed: { by: 'Ian Owner', reason: 'Amount typed wrongly' }, reversible: { ok: false, code: 'ALREADY_REVERSED' }, balanceAfter: null });

    // Both entries stay; the second is the mirror of the first, on the same date, and says what it reverses.
    const { rows: entries } = await pg.query<{ id: string; source_type: string; entry_date: string; reversal_of: string | null }>(
      `select id, source_type, entry_date::text, reversal_of from journal_entries where document_id = $1 and source_type in ('receipt', 'reversal') order by seq`, [inv.id]);
    expect(entries.map((e) => e.source_type)).toEqual(['receipt', 'reversal']);
    expect(entries[1]).toMatchObject({ entry_date: '2026-12-05', reversal_of: entries[0]!.id });
    const linesOf = async (id: string) => (await pg.query<{ account_code: string; debit_minor: string; credit_minor: string }>(
      `select account_code, debit_minor::text, credit_minor::text from journal_lines where entry_id = $1 order by account_code`, [id])).rows;
    expect((await linesOf(entries[1]!.id)).map((l) => [l.account_code, l.credit_minor, l.debit_minor]))
      .toEqual((await linesOf(entries[0]!.id)).map((l) => [l.account_code, l.debit_minor, l.credit_minor]));
    // The withholding tax credit goes back too: nothing left pending for this client from it.
    expect(await count(`select count(*)::int as n from receipts where id = $1`, [r.body.receiptId])).toBe(1);

    const after = (await o.c.get(`${o.base}/invoices/${inv.id}`)).body;
    expect(after).toMatchObject({ status: 'issued', outstanding: 11_600_000 });
    expect(after.receipts[0]).toMatchObject({ id: r.body.receiptId, reversed: { reason: 'Amount typed wrongly' } });
    expect(after.timeline.map((e: { kind: string }) => e.kind)).toEqual(['issued', 'paid', 'payment_reversed']);
    const { rows: audit } = await pg.query<{ actor_id: string; detail: { reason: string; amount: number } }>(`select actor_id, detail from audit_log where action = 'payment.reversed' and target_id = $1`, [r.body.receiptId]);
    expect(audit).toEqual([{ actor_id: o.userId, detail: expect.objectContaining({ reason: 'Amount typed wrongly', amount: 11_100_000, invoice: inv.number }) }]);

    // Once only.
    expect((await o.c.post(path, { reason: 'Again' })).body.error.code).toBe('ALREADY_REVERSED');
    // The corrected payment can be recorded with the same reference.
    const fixed = await record(inv.id, { amount: 11_100_000, reference: 'FT-TYPO-1' });
    expect(fixed.status).toBe(201);
    expect(fixed.body.invoice.status).toBe('paid');
  });

  it('leaves a reversed payment out of every total: the list, Money in, the client, the client’s link and the reports', async () => {
    const inv = await invoice(jaribio, 1_000_000, '2026-12-02');
    const part = await record(inv.id, { amount: 500_000, reference: 'FT-PART-A', date: '2026-12-06' });
    const wrong = await record(inv.id, { amount: 600_000, reference: 'FT-PART-B', date: '2026-12-06' });
    expect(wrong.body.invoice.status).toBe('part_paid');
    const before = (await o.c.get(`${o.base}/payments`)).body;
    expect((await o.c.post(`${o.base}/receipts/${wrong.body.receiptId}/reversal`, { reason: 'Recorded against the wrong invoice' })).status).toBe(201);

    const owed = 1_160_000 - 500_000;
    const detail = (await o.c.get(`${o.base}/invoices/${inv.id}`)).body;
    expect(detail).toMatchObject({ status: 'part_paid', outstanding: owed });
    const row = ((await o.c.get(`${o.base}/invoices?status=open&limit=5000`)).body as { id: string; outstanding: number; expected: number }[]).find((i) => i.id === inv.id)!;
    expect(row).toMatchObject({ outstanding: owed, expected: owed });
    const money = (await o.c.get(`${o.base}/payments`)).body;
    expect(money.last30).toBe(before.last30 - 600_000);
    expect(money.items.find((i: { id: string }) => i.id === wrong.body.receiptId).reversed).toMatchObject({ reason: 'Recorded against the wrong invoice', by: 'Ian Owner' });
    const client = (await o.c.get(`${o.base}/clients/${jaribio}`)).body;
    expect(client.invoices.find((i: { id: string }) => i.id === inv.id).outstanding).toBe(owed);
    expect(client.payments.map((p: { id: string }) => p.id)).not.toContain(wrong.body.receiptId);
    const aged = (await o.c.get(`${o.base}/reports/aged-receivables`)).body;
    expect(aged.clients.flatMap((c: { invoices: { id: string; outstanding: number }[] }) => c.invoices).find((i: { id: string }) => i.id === inv.id).outstanding).toBe(owed);
    const token = (await o.c.post(`${o.base}/documents/invoice/${inv.id}/link`)).body.token as string;
    expect((await new Client().get(`/v1/public/documents/${token}`)).body.paid).toBe(500_000);
    // Cash flow counts the reversal under clients, so money from clients nets to what really came in.
    const flow = (await o.c.get(`${o.base}/reports/cash-flow?from=2026-12-06&to=2026-12-06`)).body;
    expect(flow.totals.other).toBe(0);
    expect(flow.totals.clients).toBe(500_000);
    // Cash-basis income for the day: only the payment that stands (500,000 of 1,160,000 settles 431,034.48 of revenue).
    const cash = (await o.c.get(`${o.base}/reports/profit-and-loss?from=2026-12-06&to=2026-12-06&basis=cash`)).body;
    expect(cash.totals.revenue).toBe(Math.round(1_000_000 * (500_000 / 1_160_000)));
  });

  it('refuses a payment confirmed online, one with its withholding certificate in, and one in a locked period', async () => {
    // Confirmed online: as when Paystack or M-Pesa confirmed it (the attempt points at the receipt).
    const inv = await invoice(jaribio, 100_000);
    const r = await record(inv.id, { channel: 'mpesa', amount: 116_000, reference: 'SKONLINE01' });
    await pg.query(
      `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, receipt_id, provider_reference)
       values ($1, $2, 'mpesa', 'AXMTESTONLINE0001', 116000, 'succeeded', $3, 'SKONLINE01')`, [o.companyId, inv.id, r.body.receiptId]);
    const online = await o.c.post(`${o.base}/receipts/${r.body.receiptId}/reversal`, { reason: 'Client says it was twice' });
    expect(online.status).toBe(409);
    expect(online.body.error.code).toBe('PAID_ONLINE');
    expect((await o.c.get(`${o.base}/receipts/${r.body.receiptId}`)).body).toMatchObject({ online: true, recordedBy: null, reversible: { ok: false, code: 'PAID_ONLINE' } });

    // The client's withholding certificate recorded against it.
    const wht = await invoice(mfano, 10_000_000);
    const w = await record(wht.id, { amount: 11_100_000, reference: 'FT-CERT-1' });
    expect((await o.c.post(`${o.base}/receipts/${w.body.receiptId}/certificate`, { number: 'KRAWHT0001', date: '2026-12-08' })).status).toBe(201);
    const cert = await o.c.post(`${o.base}/receipts/${w.body.receiptId}/reversal`, { reason: 'Wrong client' });
    expect(cert.status).toBe(409);
    expect(cert.body.error.code).toBe('CERTIFICATE_RECORDED');

    // A locked period: refused, and nothing posted. (Its own company, as locks only move forward.)
    const l = await onboard('owner@locked.co.ke', 'Locked Ltd');
    const lc = (await l.c.post(`${l.base}/clients`, { name: 'Kielelezo Schools', kraPin: 'P051400013C' })).body.id;
    const li = (await l.c.post(`${l.base}/invoices`, { clientId: lc, issueDate: '2026-11-20', termsDays: 14, lines: [line('Support', 100_000)] })).body;
    const lr = await l.c.post(`${l.base}/invoices/${li.id}/receipts`, pay({ amount: 116_000, reference: 'FT-LOCK-1', date: '2026-11-25' }));
    expect(lr.status).toBe(201);
    const li2 = (await l.c.post(`${l.base}/invoices`, { clientId: lc, issueDate: '2026-11-20', termsDays: 14, lines: [line('Support', 100_000)] })).body;
    expect((await l.c.post(`${l.base}/books/lock`, { through: '2026-11-30' })).status).toBe(200);
    const locked = await l.c.post(`${l.base}/receipts/${lr.body.receiptId}/reversal`, { reason: 'Typed wrongly' });
    expect(locked.status).toBe(422);
    expect(locked.body.error).toMatchObject({ code: 'PERIOD_LOCKED', message: 'The books are locked to 30 Nov 2026, and this payment is dated 25 Nov 2026. The owner can reopen them first. Nothing was changed.' });
    expect(await count(`select count(*)::int as n from journal_entries where company_id = $1 and source_type = 'reversal'`, [l.companyId])).toBe(0);
    // Recording into the locked month is refused in words too.
    const into = await l.c.post(`${l.base}/invoices/${li2.id}/receipts`, pay({ amount: 116_000, reference: 'FT-LOCK-2', date: '2026-11-28' }));
    expect(into.body.error).toMatchObject({ code: 'PERIOD_LOCKED', message: 'The books are locked to 30 Nov 2026. Nothing was recorded. Record it with a later date, or ask the owner to reopen them.' });
  });

  it('checks the role again in the database: no reversing or recording without the permission, and a reversal stays', async () => {
    const inv = await invoice(jaribio, 100_000);
    const r = await record(inv.id, { amount: 116_000, reference: 'FT-DBCHECK' });
    const asApp = (userId: string, sql: string, params: unknown[]) => pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_app`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [o.companyId, userId]);
      return tx.query(sql, params);
    });
    const { rows: entry } = await pg.query<{ id: string }>(`select reversal_entry_id as id from receipts where reversal_entry_id is not null limit 1`);
    const reverseAs = (userId: string) => asApp(userId,
      `update receipts set reversed_at = now(), reversed_by = $2, reversal_reason = 'Straight to the database', reversal_entry_id = $3 where id = $1`,
      [r.body.receiptId, userId, entry[0]!.id]);
    await expect(reverseAs(acc.id)).rejects.toMatchObject({ code: '42501' });
    // Other columns are not the app's to change at all.
    await expect(asApp(o.userId, `update receipts set amount_minor = 1 where id = $1`, [r.body.receiptId])).rejects.toMatchObject({ code: '42501' });
    await expect(asApp(o.userId, `delete from receipts where id = $1`, [r.body.receiptId])).rejects.toMatchObject({ code: '42501' });
    // Recording needs payments:create, in the person's own name.
    const { rows: je } = await pg.query<{ journal_entry_id: string }>(`select journal_entry_id from receipts where id = $1`, [r.body.receiptId]);
    const insertAs = (userId: string, createdBy: string) => asApp(userId,
      `insert into receipts (company_id, invoice_id, receipt_date, channel, reference, amount_minor, match_kind, journal_entry_id, created_by)
       values ($1, $2, '2026-12-05', 'bank', 'FT-DB-INSERT', 100, 'partial', $3, $4)`, [o.companyId, inv.id, je[0]!.journal_entry_id, createdBy]);
    await expect(insertAs(viewer.id, viewer.id)).rejects.toMatchObject({ code: '42501' });
    await expect(insertAs(acc.id, o.userId)).rejects.toMatchObject({ code: '42501' });
    // A reversal, once made, can't be undone or made again.
    const done = await pg.query<{ id: string }>(`select id from receipts where reversed_at is not null limit 1`);
    await expect(asApp(o.userId, `update receipts set reversed_at = now() where id = $1`, [done.rows[0]!.id])).rejects.toMatchObject({ code: 'P0012' });
  });
});

describe('online payments switched off', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let token: string;
  let hookId: string;

  beforeAll(async () => {
    o = await onboard('owner@offline.co.ke', 'Offline Ltd');
    const client = (await o.c.post(`${o.base}/clients`, { name: 'Tausi Fashion House', kraPin: 'P051889299K', email: 'pay@tausi.co.ke' })).body.id;
    const inv = (await o.c.post(`${o.base}/invoices`, { clientId: client, issueDate: '2026-12-01', termsDays: 14, lines: [line('Support', 1_000_000)] })).body;
    token = (await o.c.post(`${o.base}/documents/invoice/${inv.id}/link`)).body.token;
    // Keys saved while online payments were on, before this deployment switched them off.
    await pg.query(`insert into payment_settings (company_id, hook_id, paystack_enabled, paystack_public_key, paystack_secret_sealed, mpesa_enabled, updated_by)
                    values ($1, 'H00kH00kH00kH00kH00kH00kH00kH00k', true, 'pk_test_abcdefghijklmnop', 'sealed', false, $2)`, [o.companyId, o.userId]);
    hookId = 'H00kH00kH00kH00kH00kH00kH00kH00k';
  });

  it('reads AXYON_ONLINE_PAYMENTS: off unless it says on, and a slip stops the server', () => {
    expect(onlinePaymentsFromEnv({})).toBe(false);
    expect(onlinePaymentsFromEnv({ AXYON_ONLINE_PAYMENTS: '' })).toBe(false);
    expect(onlinePaymentsFromEnv({ AXYON_ONLINE_PAYMENTS: 'off' })).toBe(false);
    expect(onlinePaymentsFromEnv({ AXYON_ONLINE_PAYMENTS: 'on' })).toBe(true);
    // Development keeps its demo on unless told otherwise.
    expect(onlinePaymentsFromEnv({}, true)).toBe(true);
    expect(onlinePaymentsFromEnv({ AXYON_ONLINE_PAYMENTS: 'off' }, true)).toBe(false);
    for (const slip of ['yes', 'On', 'true', ' on', '1']) expect(() => onlinePaymentsFromEnv({ AXYON_ONLINE_PAYMENTS: slip })).toThrow(/AXYON_ONLINE_PAYMENTS must be "on" or "off"/);
  });

  it('answers every public pay address and both webhooks with the same 404 as an unknown address, running no payment code', async () => {
    const unknown = await new Client().get('/v1/public/documents/nothing/here/at/all');
    expect(unknown).toEqual({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'No such endpoint' } } });
    const anon = new Client();
    const json = { 'content-type': 'application/json' };
    const calls: [string, 'GET' | 'POST', unknown?][] = [
      [`/v1/public/documents/${token}/pay`, 'GET'],
      [`/v1/public/documents/${token}/pay/paystack`, 'POST', { email: 'pay@tausi.co.ke' }],
      [`/v1/public/documents/${token}/pay/paystack/verify`, 'POST', { reference: 'AXP0123456789ABCDEF' }],
      [`/v1/public/documents/${token}/pay/mpesa`, 'POST', { phone: '0712345678' }],
      [`/v1/public/documents/${token}/pay/mpesa/AXM0123456789ABCDEF`, 'GET'],
      [`/v1/webhooks/paystack/${hookId}`, 'POST', { event: 'charge.success', data: { reference: 'AXP0123456789ABCDEF' } }],
      [`/v1/webhooks/mpesa/${'Q'.repeat(43)}`, 'POST', { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_1', ResultCode: 0 } } }],
      ['/v1/dev/pay-demo', 'POST', { reference: 'AXP0123456789ABCDEF' }],
    ];
    for (const [url, method, body] of calls) {
      const res = await anon.req(method, url, body, body ? json : {});
      expect({ url, ...res }).toEqual({ url, status: 404, body: { error: { code: 'NOT_FOUND', message: 'No such endpoint' } } });
    }
    expect(providerCalls).toEqual([]);
    expect(await count(`select count(*)::int as n from payment_attempts where company_id = $1`, [o.companyId])).toBe(0);
    expect(await count(`select count(*)::int as n from payment_events where company_id = $1`, [o.companyId])).toBe(0);
    // The client's link itself still works: it shows the invoice and how to pay directly.
    expect((await anon.get(`/v1/public/documents/${token}`)).status).toBe(200);
  });

  it('shows nothing switched on, and refuses to save keys', async () => {
    const acc = await member(o.companyId, 'acc@offline.co.ke', 'Accountant');
    expect((await acc.c.get(`${o.base}/settings/payments`)).body).toEqual({ available: false, canEdit: false, paystack: { enabled: false }, mpesa: { enabled: false } });
    const owner = (await o.c.get(`${o.base}/settings/payments`)).body;
    expect(owner).toMatchObject({ available: false, canEdit: true, paystack: { enabled: false }, mpesa: { enabled: false } });
    const paystack = await o.c.put(`${o.base}/settings/payments/paystack`, { publicKey: 'pk_test_abcdefghijklmnop', secretKey: 'sk_test_abcdefghijklmnop1234', enabled: true }); // gitleaks:allow (made-up test key)
    expect(paystack.status).toBe(409);
    expect(paystack.body.error).toEqual({ code: 'ONLINE_PAYMENTS_OFF', message: 'Online payments are switched off for this Axyon, so no keys can be saved. Nothing was saved.' });
    const mpesa = await o.c.put(`${o.base}/settings/payments/mpesa`, { enabled: false, type: 'paybill', shortcode: '174379' });
    expect(mpesa.body.error.code).toBe('ONLINE_PAYMENTS_OFF');
    // Someone who isn't the owner is told that first, and learns nothing about the switch.
    expect((await acc.c.put(`${o.base}/settings/payments/paystack`, { enabled: false })).status).toBe(403);
    const { rows } = await pg.query<{ k: string | null }>(`select paystack_public_key as k from payment_settings where company_id = $1`, [o.companyId]);
    expect(rows[0]!.k).toBe('pk_test_abcdefghijklmnop');
    // Recording a Paystack payment by hand is refused too: Paystack isn't on here.
    const inv = (await o.c.get(`${o.base}/invoices?status=open`)).body[0];
    expect((await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, pay({ channel: 'paystack', amount: 1_160_000, reference: 'AXP0123456789' }))).body.error.code).toBe('CHANNEL_OFF');
  });
});

describe('online payments held for review (security review M1)', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let invId: string;
  const held = async (code: string, reason = 'amount differs') => (await pg.query<{ id: string }>(
    `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, provider_reference, detail)
     values ($1, $2, 'mpesa', $3, 464000, 'needs_review', $4, jsonb_build_object('reason', $5::text)) returning id`,
    [o.companyId, invId, `AXM${randomBytes(8).toString('hex').toUpperCase()}`, code, reason])).rows[0]!.id;

  beforeAll(async () => {
    o = await onboard('owner@review.co.ke', 'Review Ltd');
    const client = (await o.c.post(`${o.base}/clients`, { name: 'Baraka Motors', kraPin: 'P051400014D' })).body.id;
    invId = (await o.c.post(`${o.base}/invoices`, { clientId: client, issueDate: '2026-12-01', termsDays: 14, lines: [line('Support', 400_000)] })).body.id;
  });

  it('records a held payment by hand with its own code, and closes it', async () => {
    const id = await held('SKL1AB2CD3');
    const r = await o.c.post(`${o.base}/invoices/${invId}/receipts`, pay({ channel: 'mpesa', amount: 464_000, reference: 'skl1ab2cd3' }));
    expect(r.status).toBe(201);
    const { rows } = await pg.query<{ status: string; receipt_id: string }>(`select status, receipt_id from payment_attempts where id = $1`, [id]);
    expect(rows[0]).toEqual({ status: 'resolved', receipt_id: r.body.receiptId });
    expect((await o.c.get(`${o.base}/payments/review`)).body).toEqual([]);
    // Typing the same code again is still refused: it is in the books now.
    const inv2 = (await o.c.post(`${o.base}/invoices`, { clientId: (await o.c.get(`${o.base}/clients`)).body[0].id, issueDate: '2026-12-01', termsDays: 14, lines: [line('Support', 400_000)] })).body.id;
    expect((await o.c.post(`${o.base}/invoices/${inv2}/receipts`, pay({ channel: 'mpesa', amount: 464_000, reference: 'SKL1AB2CD3' }))).body.error.code).toBe('DUPLICATE_PAYMENT');
  });

  it('dismisses one with nothing to record, with a reason, once, for people who may record payments', async () => {
    // Money M-Pesa confirmed is never closed as nothing (review of 7f00992, M2).
    const paid = await held('SKL9ZZ9ZZ8');
    expect((await o.c.post(`${o.base}/payments/review/${paid}/dismiss`, { reason: 'provider_says_not_paid' })).body.error.code).toBe('REASON_DOES_NOT_FIT');
    const id = await held('SKL9ZZ9ZZ9', 'callback and status query disagree');
    const path = `${o.base}/payments/review/${id}/dismiss`;
    const viewer = await member(o.companyId, 'view@review.co.ke', 'Viewer');
    expect((await viewer.c.post(path, { reason: 'provider_says_not_paid' })).status).toBe(403);
    expect((await o.c.post(path, {})).body.error.code).toBe('REASON_REQUIRED');
    // Its own words are no longer enough: a reason from the list (0053).
    expect((await o.c.post(path, { reason: 'Not in our M-Pesa statement' })).body.error.code).toBe('REASON_REQUIRED');
    const acc = await member(o.companyId, 'acc@review.co.ke', 'Accountant');
    expect((await acc.c.post(path, { reason: 'provider_says_not_paid' })).body).toEqual({ ok: true });
    expect((await o.c.post(path, { reason: 'provider_says_not_paid' })).body.error.code).toBe('NOT_WAITING');
    expect((await pg.query<{ status: string }>(`select status from payment_attempts where id = $1`, [id])).rows[0]!.status).toBe('dismissed');
    expect(await count(`select count(*)::int as n from audit_log where action = 'payment.review_dismissed' and target_id = $1`, [id])).toBe(1);
    const elsewhere = await onboard('owner@notreview.co.ke', 'Not Review Ltd');
    expect((await elsewhere.c.post(`${elsewhere.base}/payments/review/${id}/dismiss`, { reason: 'provider_says_not_paid' })).status).toBe(404);
  });
});
