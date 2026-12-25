import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import type { PaystackSettled, PaystackSettlement } from '../src/payments/providers.js';
import { totp } from '../src/security/totp.js';
import { createInvoice, recordReceipt } from '../src/services/invoicing.js';
import { reversePayment } from '../src/services/money-in.js';
import { loadActor } from '../src/services/permissions.js';
import { approvePayout, recordPayout, syncPayouts } from '../src/services/settlements.js';
import { makeRaceDb, RACE_PG_URL, raceNowMs, type RaceDb } from './race-kit.js';
import { registerForVat } from './vat-kit.js';

// One Paystack payout taken in twice at the same moment (Gate 2 design, section 10, R7 and R20): by two
// workers, by a worker and a person, and against a payment being reversed. Real PostgreSQL only.

describe.skipIf(!RACE_PG_URL)('Paystack payouts at the same moment, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  let bank: string;
  const payouts: PaystackSettlement[] = [];
  const inside = new Map<string, PaystackSettled[]>();
  const paid: { arrival: string; receipt: string; ref: string }[] = [];
  const AMOUNT = 116_000;
  const FEE = 1_740;

  beforeAll(async () => {
    db = await makeRaceDb();
    db.deps.onlinePayments = true;
    db.deps.publicUrl = 'https://axyon.example.test';
    const none = async () => ({ items: [], pages: 1 });
    db.deps.providers = {
      ...db.deps.providers,
      paystack: {
        initialize: async (_s, i) => ({ authorizationUrl: `https://checkout.paystack.com/${i.reference}`, accessCode: 'x', reference: i.reference }),
        verify: async (_s, reference) => ({ status: 'success', reference, amount: AMOUNT, currency: 'KES', id: `T${reference}`, paidAt: new Date(raceNowMs).toISOString(), channel: 'card', fees: FEE, domain: 'live' }),
        settlements: async () => ({ items: [...payouts], pages: 1 }),
        settlementCharges: async (_s, id) => ({ items: inside.get(id) ?? [], pages: 1 }),
        disputes: none,
        dispute: async () => null,
      },
    };
    const app = buildApp(db.deps);
    await app.ready();
    let cookie = '';
    const req = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) => {
      const res = await app.inject({ method, url: path, ...(body !== undefined ? { payload: body as object } : {}), headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
      const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
      if (set) cookie = set.value;
      if (res.statusCode >= 400) throw new Error(`${method} ${path}: ${res.body}`);
      return res.body ? res.json() : undefined;
    };
    const s = await req('POST', '/v1/signup', { companyName: 'Payout Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@payoutrace.example', password: 'Nairobi rains in November' });
    await registerForVat(db.pool, s.body.companyId);
    await req('POST', '/v1/auth/login', { email: 'ian@payoutrace.example', password: 'Nairobi rains in November' });
    const setup = await req('POST', '/v1/auth/mfa/setup', {});
    await req('POST', '/v1/auth/mfa/verify', { code: totp(setup.secret, raceNowMs) });
    companyId = s.companyId;
    userId = s.userId;
    const base = `/v1/companies/${companyId}`;
    bank = (await req('GET', `${base}/money-accounts`)).items.find((m: { kind: string }) => m.kind === 'bank').id;
    await req('PUT', `${base}/settings/payments/paystack`, { publicKey: 'pk_live_abcdefghijklmnop', secretKey: 'sk_live_abcdefghijklmnop1234', enabled: true }); // gitleaks:allow (made-up key)
    await req('PUT', `${base}/settings/payments/payout-account`, { moneyAccountId: bank });
    const client = await req('POST', `${base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B', email: 'pay@clinic.example' });
    for (let i = 0; i < 6; i++) {
      const inv = await req('POST', `${base}/invoices`, { clientId: client.id, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 100_000, vat: 'standard', account: '4010' }] });
      const { token } = await req('POST', `${base}/documents/invoice/${inv.id}/link`, {});
      const { reference } = await req('POST', `/v1/public/documents/${token}/pay/paystack`, {});
      await req('POST', `/v1/public/documents/${token}/pay/paystack/verify`, { reference });
      const { rows } = await db.pool.query(`select id, arrival_id from receipts where invoice_id = $1`, [inv.id]);
      paid.push({ arrival: rows[0].arrival_id, receipt: rows[0].id, ref: reference });
    }
    await app.close();
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  const report = (id: string, parts: typeof paid) => {
    const n = parts.length;
    payouts.unshift({ id, domain: 'live', status: 'success', currency: 'KES', processed: AMOUNT * n, fees: FEE * n, amount: (AMOUNT - FEE) * n, effective: (AMOUNT - FEE) * n, deductions: 0, date: new Date(raceNowMs).toISOString() });
    inside.set(id, parts.map((p) => ({ id: `T${p.ref}`, reference: p.ref, status: 'success', currency: 'KES', amount: AMOUNT, fees: FEE })));
  };
  const asOwner = <T>(fn: (sql: Parameters<Parameters<typeof db.deps.db.run>[2]>[0], actor: Awaited<ReturnType<typeof loadActor>>) => Promise<T>) =>
    db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  const byHand = (parts: typeof paid, reference: string) => asOwner((sql, actor) => recordPayout(sql, db.deps, actor, { date: '2026-12-10', moneyAccountId: bank, amount: (AMOUNT - FEE) * parts.length, payments: parts.map((p) => p.arrival), reference, requestKey: randomUUID() }));
  // The only person in this company, so the owner approves their own, with a note.
  const approve = (id: string) => asOwner((sql, actor) => approvePayout(sql, db.deps, actor, id, { note: 'Seen in the bank' }));
  const booked = async () => (await db.pool.query(`select count(*)::int as n, count(distinct seq)::int as seqs from journal_entries where source_type = 'settlement'`)).rows[0] as { n: number; seqs: number };

  it('books it once when four workers take it in together (R7)', async () => {
    report('9001', paid.slice(0, 2));
    const r = await Promise.all([1, 2, 3, 4].map(() => syncPayouts(db.deps, companyId)));
    expect(r.reduce((t, x) => t + x.changed, 0)).toBe(1);
    expect(r.every((x) => x.errors === 0)).toBe(true);
    expect(await booked()).toEqual({ n: 1, seqs: 1 });
  });

  it('books it once when a person approves it, twice, as the worker takes it in', async () => {
    // Recorded twice at the same moment: one of the two is refused, the payments being in the other.
    const made = await Promise.allSettled([byHand(paid.slice(2, 4), 'H-1'), byHand(paid.slice(2, 4), 'H-2')]);
    const ids = made.flatMap((r) => (r.status === 'fulfilled' ? [r.value.id] : []));
    expect(ids).toHaveLength(1);
    expect((await booked()).n).toBe(1);
    report('9002', paid.slice(2, 4));
    await Promise.allSettled([approve(ids[0]!), syncPayouts(db.deps, companyId), approve(ids[0]!), syncPayouts(db.deps, companyId)]);
    expect((await booked()).n).toBe(2);
    await syncPayouts(db.deps, companyId);
    expect((await booked()).n).toBe(2);
    // Whichever came first: Paystack's own is booked and the hand one overtaken, or the hand one is, and
    // Paystack's waits for a person because its number is another.
    const states = (await db.pool.query(`select origin, state from provider_settlements where provider_id = '9002' or id = $1 order by origin`, [ids[0]])).rows.map((r: { origin: string; state: string }) => `${r.origin} ${r.state}`);
    expect([['hand booked', 'provider held'], ['hand declined', 'provider booked']]).toContainEqual(states);
    expect((await db.pool.query(`select coalesce(sum(debit_minor - credit_minor), 0)::int as v from journal_lines where account_code = '1025'`)).rows[0].v).toBe(AMOUNT * 2);
  });

  it('never leaves a payment both reversed and paid out', async () => {
    // Typed in by hand, so it may be reversed: money a provider reported never is.
    for (let i = 0; i < 5; i++) {
      const receipt = await asOwner(async (sql, actor) => {
        const { rows } = await sql.query<{ id: string }>(`select id from clients limit 1`);
        const inv = await createInvoice(sql, db.deps, actor, { clientId: rows[0]!.id, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 100_000, vat: 'standard', account: '4010' }] });
        return (await recordReceipt(sql, db.deps, actor, inv.id, { date: '2026-12-10', channel: 'paystack', amount: AMOUNT, reference: `HAND${i}XYZ`, requestKey: randomUUID() })).receiptId;
      });
      report(`95${i}`, [{ arrival: '', receipt, ref: `HAND${i}XYZ` }]);
      await Promise.allSettled([syncPayouts(db.deps, companyId), asOwner((sql, actor) => reversePayment(sql, db.deps, actor, receipt, { reason: 'typed by mistake' }))]);
      const { rows } = await db.pool.query(
        `select r.reversed_at is not null as reversed, exists (select 1 from settlement_charges c where c.arrival_id = r.arrival_id) as paid_out from receipts r where r.id = $1`, [receipt]);
      expect(rows[0].reversed).not.toBe(rows[0].paid_out);
    }
  });

  it('nor by SQL, past the company lock the services take', async () => {
    const p = paid[4]!;
    const [one, two] = [await db.pool.connect(), await db.pool.connect()];
    const start = async (c: typeof one) => {
      await c.query(`begin; set local role axyon_app`);
      await c.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', '', true)`, [companyId]);
    };
    try {
      // One session is putting the payment in a payout; the other tries the same payment in another.
      const put = async (c: typeof one, id: string) => {
        const sid = randomUUID();
        await c.query(`insert into provider_settlements (id, company_id, origin, provider_id, state, settled_on, gross_minor, fees_minor, deductions_minor, net_minor) values ($1, $2, 'provider', $3, 'pending', '2026-12-10', $4, $5, 0, $6)`, [sid, companyId, id, AMOUNT, FEE, AMOUNT - FEE]);
        await c.query(`insert into settlement_charges (company_id, settlement_id, arrival_id, attempt_id, amount_minor, fee_minor) select $1, $2, $3, id, $4, $5 from payment_attempts where reference = $6`, [companyId, sid, p.arrival, AMOUNT, FEE, p.ref]);
      };
      await start(one);
      await start(two);
      await put(one, 'S1');
      const second = put(two, 'S2').then(() => 'in', (e: { code?: string }) => e.code);
      await new Promise((r) => setTimeout(r, 200));
      // The first never booked its payout, so it can't commit; the second then goes on alone.
      await expect(one.query('commit')).rejects.toMatchObject({ code: '23514' });
      expect(await second).toBe('in');
      await expect(two.query('commit')).rejects.toMatchObject({ code: '23514' });
    } finally {
      await one.query('rollback').catch(() => undefined);
      await two.query('rollback').catch(() => undefined);
      one.release();
      two.release();
    }
    expect((await db.pool.query(`select 1 from settlement_charges where arrival_id = $1`, [p.arrival])).rows).toEqual([]);
  });
});
