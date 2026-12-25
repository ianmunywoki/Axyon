import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerStandardJobs } from '../src/jobs.js';
import { paymentSweepJob, sweepOpenPayments } from '../src/services/payments.js';
import { ConfigError } from '../src/tenancy.js';
import { errorKind, registerJob, registeredJobs, runJob, startWorker, workerFromEnv, workerTick, type DueItem, type WorkerJob } from '../src/worker.js';
import { Client, line, makeKit, onboard, refusal, SK, stkCallback, type Kit } from './gate2-kit.js';

// Gate 2, part G2-02 (migration 0027): the background worker (claim with a lease, one runner, an
// audit row per run, retries), its database role that can read no table, and the sweep of open
// online payments. The worker is off under tests: each test here runs it by hand. (Repeating invoice
// drafts, the worker's other job, are tested in recurring-month-end.test.ts through the same pass.)

const MIN = 60_000;
const NOTHING = { companies: 0, items: 0, changed: 0, errors: 0 };
let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>> & { clientId: string };
let a: Co;
let b: Co;
let phoneN = 0;

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const anon = () => new Client(kit.app);
const asWorker = <T>(fn: (q: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>) =>
  kit.pg.transaction(async (tx) => {
    await tx.query(`set local role axyon_worker`);
    return fn((sql, params) => tx.query(sql, params) as never);
  });
const now = () => new Date(kit.clock.ms).toISOString();

async function company(email: string, name: string): Promise<Co> {
  const o = await onboard(kit, email, name);
  const clientId = (await o.c.post(`${o.base}/clients`, { name: `${name} client`, kraPin: 'P051400012B', email: 'pay@client.co.ke', phone: '0712345678' })).body.id as string;
  expect((await o.c.put(`${o.base}/settings/payments/paystack`, { publicKey: 'pk_test_abcdefghijklmnop', secretKey: SK, enabled: true })).status).toBe(200);
  expect((await o.c.put(`${o.base}/settings/payments/mpesa`, { enabled: true, type: 'paybill', shortcode: '174379', consumerKey: 'consumerKey123', consumerSecret: 'consumerSecret123', passkey: 'passkey-sandbox-123' })).status).toBe(200); // gitleaks:allow (made-up test key)
  return { ...o, clientId };
}
async function invoiceLink(co: Co, rate: number) {
  const inv = (await co.c.post(`${co.base}/invoices`, { clientId: co.clientId, issueDate: '2026-12-01', termsDays: 14, lines: [line('Support', rate)] })).body as { id: string; number: string; gross: number };
  const token = (await co.c.post(`${co.base}/documents/invoice/${inv.id}/link`)).body.token as string;
  return { inv, token };
}
/** A client starts a Paystack payment and closes the tab: the attempt is open, and no webhook ever comes. */
async function openPaystack(co: Co, rate: number) {
  const { inv, token } = await invoiceLink(co, rate);
  const ref = (await anon().post(`/v1/public/documents/${token}/pay/paystack`, {})).body.reference as string;
  const attempt = (await one<{ id: string }>(`select id from payment_attempts where reference = $1`, [ref])).id;
  return { inv, token, ref, attempt, gross: inv.gross };
}
async function openMpesa(co: Co, rate: number) {
  const { inv, token } = await invoiceLink(co, rate);
  const start = await anon().post(`/v1/public/documents/${token}/pay/mpesa`, { phone: `07220${String(10_000 + ++phoneN)}` });
  expect(start.body).toMatchObject({ status: 'pending' });
  const push = kit.fake.stk.at(-1)!;
  const attempt = (await one<{ id: string }>(`select id from payment_attempts where checkout_id = $1`, [push.checkoutId])).id;
  return { inv, token, push, attempt };
}
const paid = (ref: string, amount: number, id: number) =>
  kit.fake.paystack.set(ref, { status: 'success', reference: ref, amount, currency: 'KES', id, paidAt: new Date(kit.clock.ms).toISOString(), channel: 'card', fees: 100, domain: 'test' });
const statusOf = async (attempt: string) => (await one<{ status: string }>(`select status from payment_attempts where id = $1`, [attempt])).status;
const invoiceStatus = async (co: Co, id: string) => (await co.c.get(`${co.base}/invoices/${id}`)).body.status as string;
/** Leave nothing open between tests: whatever is still waiting is failed by hand, as the database's superuser. */
const closeOpen = () => kit.pg.query(`update payment_attempts set status = 'failed' where status in ('created', 'pending')`);

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'));
  a = await company('ian@sweep.co.ke', 'Sweep Ltd');
  b = await company('owner@second.co.ke', 'Second Ltd');
  registerStandardJobs();
});
afterAll(async () => {
  await kit.close();
});

describe('the sweep of open payments', () => {
  it('settles a Paystack payment whose webhook was lost, once it has waited ten minutes', async () => {
    const p = await openPaystack(a, 100_000);
    paid(p.ref, p.gross, 9001);
    kit.clock.ms += 5 * MIN;
    kit.fake.asked.length = 0;
    // Not due yet: the client's own page and the webhook get their chance first.
    expect(await sweepOpenPayments(kit.deps)).toEqual(NOTHING);
    expect(kit.fake.asked).toEqual([]);
    kit.clock.ms += 6 * MIN;
    const run = await runJob(kit.deps, paymentSweepJob, 'test-1');
    expect(run).toEqual({ outcome: 'ok', result: { companies: 1, items: 1, changed: 1, errors: 0 } });
    expect(kit.fake.asked).toEqual([`paystack:${p.ref}`]);
    expect(await statusOf(p.attempt)).toBe('succeeded');
    expect(await invoiceStatus(a, p.inv.id)).toBe('paid');
    // Recorded as a provider's own confirmation, with no person, through an arrival.
    expect(await one(`select a.origin, a.prepared_by, a.amount_minor::int as amount from arrivals a join arrival_evidence e on e.arrival_id = a.id where e.attempt_id = $1`, [p.attempt]))
      .toEqual({ origin: 'paystack', prepared_by: null, amount: p.gross });
    // What the sweep changed is in the company's audit log, by id and status only.
    expect(await all(`select actor_id, target_id, detail from audit_log where company_id = $1 and action = 'payment.swept'`, [a.companyId]))
      .toEqual([{ actor_id: null, target_id: p.attempt, detail: { provider: 'paystack', from: 'pending', to: 'succeeded' } }]);
    // And the run itself is on record.
    expect(await one(`select job, instance, outcome, companies, items, changed, errors, error_text, finished_at is not null as finished from worker_runs order by id desc limit 1`))
      .toEqual({ job: 'payments.sweep', instance: 'test-1', outcome: 'ok', companies: 1, items: 1, changed: 1, errors: 0, error_text: null, finished: true });
    // Five minutes must pass before it runs again; then there is nothing left to ask about.
    expect((await runJob(kit.deps, paymentSweepJob, 'test-1')).outcome).toBe('not_due');
    kit.clock.ms += 5 * MIN;
    expect((await runJob(kit.deps, paymentSweepJob, 'test-1')).result).toEqual(NOTHING);
  });

  it('settles an M-Pesa prompt whose callback was lost, and takes the code when it comes late', async () => {
    const m = await openMpesa(a, 20_000);
    kit.fake.query = '0';
    kit.clock.ms += 3 * MIN;
    expect(await sweepOpenPayments(kit.deps)).toMatchObject({ items: 1, changed: 1, errors: 0 });
    expect(await statusOf(m.attempt)).toBe('succeeded');
    expect(await invoiceStatus(a, m.inv.id)).toBe('paid');
    const arrival = (await one<{ arrival_id: string }>(`select arrival_id from arrival_evidence where attempt_id = $1`, [m.attempt])).arrival_id;
    expect(await all(`select scope, kind from arrival_refs where arrival_id = $1 order by kind`, [arrival])).toEqual([{ scope: 'mpesa', kind: 'checkout_id' }]);
    // Safaricom's callback arrives after all: the arrival gains the M-Pesa code, so typing it by hand is caught.
    await kit.app.inject({ method: 'POST', url: new URL(m.push.callbackUrl).pathname, payload: stkCallback(m.push.checkoutId, 0, 232, 'SKLATE0027') });
    await kit.flush();
    expect(await all(`select reference, kind from arrival_refs where arrival_id = $1 order by kind`, [arrival]))
      .toEqual([{ reference: m.push.checkoutId.toUpperCase().replace(/[^A-Z0-9]/g, ''), kind: 'checkout_id' }, { reference: 'SKLATE0027', kind: 'mpesa_code' }]);
    const other = await invoiceLink(a, 20_000);
    const typed = await a.c.post(`${a.base}/invoices/${other.inv.id}/receipts`, { date: '2026-12-10', channel: 'mpesa', amount: 23_200, reference: 'sklate0027', requestKey: '11111111-1111-4111-8111-111111111111' });
    expect(typed.body.error.code).toBe('DUPLICATE_PAYMENT');
  });

  it('expires a prompt nobody answered, and sends one M-Pesa said was paid to a person', async () => {
    const quiet = await openMpesa(a, 30_000);
    const claimed = await openMpesa(b, 30_000);
    // Safaricom's callback says the second was paid, but its status query never confirms it.
    kit.fake.query = null;
    await kit.app.inject({ method: 'POST', url: new URL(claimed.push.callbackUrl).pathname, payload: stkCallback(claimed.push.checkoutId, 0, 348, 'SKCLAIM027') });
    await kit.flush();
    kit.clock.ms += 3 * MIN;
    // Inside the prompt's window: asked, and left waiting.
    expect(await sweepOpenPayments(kit.deps)).toMatchObject({ companies: 2, items: 2, changed: 0, errors: 0 });
    expect([await statusOf(quiet.attempt), await statusOf(claimed.attempt)]).toEqual(['pending', 'pending']);
    kit.clock.ms += 3 * MIN;
    expect(await sweepOpenPayments(kit.deps)).toMatchObject({ items: 2, changed: 2, errors: 0 });
    expect(await statusOf(quiet.attempt)).toBe('expired');
    expect(await statusOf(claimed.attempt)).toBe('needs_review');
    expect(await invoiceStatus(b, claimed.inv.id)).toBe('issued');
    expect((await b.c.get(`${b.base}/payments/review`)).body).toMatchObject([{ id: claimed.attempt, code: 'SKCLAIM027' }]);
    kit.fake.query = '0';
  });

  it('expires a Paystack attempt a day old that was never paid, and never one it could not ask about', async () => {
    const never = await openPaystack(a, 40_000);
    const unknown = await openPaystack(b, 40_000);
    kit.fake.paystack.set(never.ref, { status: 'abandoned', reference: never.ref, amount: never.gross, currency: 'KES', id: 9002, paidAt: null, channel: null, fees: null, domain: 'test' });
    kit.fake.paystackDown = unknown.ref;
    kit.clock.ms += 11 * MIN;
    expect(await sweepOpenPayments(kit.deps)).toMatchObject({ items: 2, changed: 0, errors: 0 });
    expect([await statusOf(never.attempt), await statusOf(unknown.attempt)]).toEqual(['pending', 'pending']);
    expect(await one(`select detail ? 'sweptAt' as touched from payment_attempts where id = $1`, [never.attempt])).toEqual({ touched: true });
    kit.clock.ms += 24 * 60 * MIN;
    expect(await sweepOpenPayments(kit.deps)).toMatchObject({ items: 2, changed: 1, errors: 0 });
    expect(await statusOf(never.attempt)).toBe('expired');
    // Paystack could not be reached: the money may have arrived, so it stays open and is asked again.
    expect(await statusOf(unknown.attempt)).toBe('pending');
    kit.fake.paystackDown = null;
    paid(unknown.ref, unknown.gross, 9003);
    kit.clock.ms += 5 * MIN;
    expect(await sweepOpenPayments(kit.deps)).toMatchObject({ items: 1, changed: 1 });
    expect(await statusOf(unknown.attempt)).toBe('succeeded');
    expect(await invoiceStatus(b, unknown.inv.id)).toBe('paid');
  });

  it('carries on past a company whose keys are broken, and says how many failed', async () => {
    const good = await openPaystack(a, 50_000);
    const broken = await openPaystack(b, 50_000);
    paid(good.ref, good.gross, 9004);
    paid(broken.ref, broken.gross, 9005);
    const { rows: kept } = await kit.pg.query<{ s: string }>(`select paystack_secret_sealed as s from payment_settings where company_id = $1`, [b.companyId]);
    await kit.pg.query(`update payment_settings set paystack_secret_sealed = 'not-a-sealed-key' where company_id = $1`, [b.companyId]);
    kit.clock.ms += 11 * MIN;
    const errors: string[] = [];
    const run = await runJob(kit.deps, paymentSweepJob, 'test-2', { info: () => undefined, error: (m) => errors.push(m) });
    expect(run).toEqual({ outcome: 'partial', result: { companies: 2, items: 2, changed: 1, errors: 1 } });
    expect(await statusOf(good.attempt)).toBe('succeeded');
    expect(await statusOf(broken.attempt)).toBe('pending');
    expect(errors).toEqual(['Worker: payments.sweep finished with 1 failed']);
    expect(await one(`select outcome, errors, error_text from worker_runs order by id desc limit 1`)).toEqual({ outcome: 'partial', errors: 1, error_text: '1 failed' });
    expect(await one(`select last_error, failures from worker_jobs where name = 'payments.sweep'`)).toEqual({ last_error: '1 failed', failures: 0 });
    // Mended: the next run picks the payment up.
    await kit.pg.query(`update payment_settings set paystack_secret_sealed = $2 where company_id = $1`, [b.companyId, kept[0]!.s]);
    kit.clock.ms += 5 * MIN;
    expect((await runJob(kit.deps, paymentSweepJob, 'test-2')).result).toMatchObject({ changed: 1, errors: 0 });
    expect(await statusOf(broken.attempt)).toBe('succeeded');
    expect(await one(`select last_error from worker_jobs where name = 'payments.sweep'`)).toEqual({ last_error: null });
  });

  it('holds one company to its share of a run, least recently looked at first', async () => {
    const mine = [await openPaystack(a, 10_000), await openPaystack(a, 11_000), await openPaystack(a, 12_000)];
    const theirs = await openPaystack(b, 10_000);
    kit.clock.ms += 11 * MIN;
    kit.fake.asked.length = 0;
    expect(await sweepOpenPayments(kit.deps, { limit: 10, perCompany: 2 })).toMatchObject({ companies: 2, items: 3, changed: 0 });
    expect(kit.fake.asked).toContain(`paystack:${theirs.ref}`);
    const first = kit.fake.asked.filter((x) => mine.some((m) => x === `paystack:${m.ref}`));
    expect(first).toHaveLength(2);
    // The one left out comes first next time; and a run's own limit holds too.
    kit.fake.asked.length = 0;
    expect(await sweepOpenPayments(kit.deps, { limit: 1, perCompany: 2 })).toMatchObject({ items: 1 });
    expect(kit.fake.asked).toHaveLength(1);
    expect(first).not.toContain(kit.fake.asked[0]);
    await closeOpen();
  });

  it('asks no provider anything while online payments are switched off here', async () => {
    const p = await openPaystack(a, 10_000);
    paid(p.ref, p.gross, 9006);
    kit.clock.ms += 11 * MIN;
    kit.fake.asked.length = 0;
    const off = { ...kit.deps, onlinePayments: false };
    expect(await sweepOpenPayments(off)).toEqual({ ...NOTHING, skipped: true });
    kit.clock.ms += 5 * MIN;
    expect((await runJob(off, paymentSweepJob, 'test-off')).outcome).toBe('skipped');
    expect(kit.fake.asked).toEqual([]);
    expect(await statusOf(p.attempt)).toBe('pending');
    expect(await one(`select outcome from worker_runs order by id desc limit 1`)).toEqual({ outcome: 'skipped' });
    await closeOpen();
  });
});

describe('what is due: ids for several companies, and nothing else', () => {
  it('answers with company and attempt ids only, for open attempts old enough and not too old', async () => {
    const pa = await openPaystack(a, 10_000);
    const pb = await openPaystack(b, 10_000);
    const ma = await openMpesa(a, 10_000);
    const young = kit.clock.ms;
    kit.clock.ms += 3 * MIN;
    const due = (at: number) => asWorker(async (q) => (await q(`select * from due_payment_checks($1::timestamptz, 100, 20)`, [new Date(at).toISOString()])).rows);
    // Three minutes on: the prompt is past its two minutes; the card payments are not past their ten.
    expect(await due(kit.clock.ms)).toEqual([{ company_id: a.companyId, attempt_id: ma.attempt }]);
    kit.clock.ms += 8 * MIN;
    const rows = await due(kit.clock.ms);
    expect(Object.keys(rows[0]!).sort()).toEqual(['attempt_id', 'company_id']);
    expect(rows.map((r) => r.attempt_id).sort()).toEqual([pa.attempt, pb.attempt, ma.attempt].sort());
    expect(new Set(rows.map((r) => r.company_id))).toEqual(new Set([a.companyId, b.companyId]));
    // Not the settled, the failed or the ones a person is checking; not before they are due; not after a week.
    expect(await due(young)).toEqual([]);
    expect(await due(kit.clock.ms + 8 * 24 * 60 * MIN)).toEqual([]);
    await kit.pg.query(`update payment_attempts set status = 'needs_review' where id = $1`, [pa.attempt]);
    await kit.pg.query(`update payment_attempts set status = 'succeeded' where id = $1`, [pb.attempt]);
    expect((await due(kit.clock.ms)).map((r) => r.attempt_id)).toEqual([ma.attempt]);
    expect((await refusal(() => asWorker((q) => q(`select * from due_payment_checks(now(), 100000, 20)`))))?.code).toBe('22023');
    await closeOpen();
  });
});

describe('the worker’s database role', () => {
  it('can read no table, and may call only its fifteen functions', async () => {
    const tables = await all<{ t: string; any: boolean }>(
      `select c.relname as t,
              has_table_privilege('axyon_worker', c.oid, 'select') or has_table_privilege('axyon_worker', c.oid, 'insert')
                or has_table_privilege('axyon_worker', c.oid, 'update') or has_table_privilege('axyon_worker', c.oid, 'delete') as any
         from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'v', 'm', 'p')`);
    expect(tables.length).toBeGreaterThan(40);
    expect(tables.filter((t) => t.any).map((t) => t.t)).toEqual([]);
    for (const t of ['companies', 'users', 'payment_attempts', 'payment_settings', 'arrivals', 'journal_lines', 'worker_jobs', 'worker_runs', 'user_credentials']) {
      expect((await refusal(() => asWorker((q) => q(`select * from ${t} limit 1`))))?.code, t).toBe('42501');
    }
    const functions = await all<{ f: string }>(
      `select p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege('axyon_worker', p.oid, 'execute') order by 1`);
    // Claim, finish, and one "what is due" question for each job (jobs.ts): open payments, repeating invoices, eTIMS (0026) and depreciation (0029).
    // And one that writes: recording what KRA returned for an eTIMS submission, which the app's role must not be able to do (review of pull request 52, M3).
    // Held online payments with no place in To confirm yet (0053).
    // And email going out (0031): what is due, taking one message, and how it went.
    // And the help desk's targets (0045): which companies have something due, and looking at one company's requests.
    // Which companies to ask Paystack about (0046).
    // What AI agents asked for more than a year ago (0072): whose, and forgetting it.
    // Companies' own rules (0066): the daily look, who has something waiting, handing it out, and taking and ending one run.
    expect(functions.map((f) => f.f)).toEqual(['agent_forget_companies', 'agent_requests_forget', 'depreciation_due_companies', 'desk_rating_ask', 'desk_rating_companies', 'desk_rating_failed', 'desk_watch', 'desk_watch_companies', 'due_held_payments', 'due_payment_checks', 'due_settlement_syncs', 'etims_companies_due', 'etims_record_sent', 'mail_claim', 'mail_companies_due', 'mail_record_failed', 'mail_record_sent', 'recurring_due_companies', 'rules_claim', 'rules_companies_due', 'rules_dispatch', 'rules_failed', 'rules_scan', 'rules_scan_companies', 'rules_skip', 'worker_claim', 'worker_finish']);
    expect((await refusal(() => asWorker((q) => q(`select payment_hook_company('${'x'.repeat(32)}')`))))?.code).toBe('42501');
    // It is no member of any other role, and has no power of its own.
    expect(await one(`select rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, (select count(*)::int from pg_auth_members m where m.member = r.oid) as memberships from pg_roles r where rolname = 'axyon_worker'`))
      .toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreaterole: false, memberships: 0 });
  });

  it('keeps the job tables and the worker’s functions from every other role', async () => {
    for (const role of ['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public']) {
      const as = (sql: string) => refusal(() => kit.pg.transaction(async (tx) => {
        await tx.query(`set local role ${role}`);
        await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true), set_config('app.worker', 'on', true), set_config('app.worker_scan', 'payments', true)`, [a.companyId, a.userId]);
        return tx.query(sql);
      }));
      expect((await as(`select * from worker_jobs`))?.code, role).toBe('42501');
      expect((await as(`select * from worker_runs`))?.code, role).toBe('42501');
      expect((await as(`select worker_claim('payments.sweep', 300, 240, 'me', now())`))?.code, role).toBe('42501');
      expect((await as(`select worker_finish(gen_random_uuid(), 'ok', 0, 0, 0, 0, null, now())`))?.code, role).toBe('42501');
      expect((await as(`select * from due_payment_checks(now(), 10, 10)`))?.code, role).toBe('42501');
      // Which companies have a repeating invoice due is the worker's question now, no longer the app's.
      expect((await as(`select * from recurring_due_companies(current_date)`))?.code, role).toBe('42501');
    }
    // Setting the worker's key by hand opens nothing for the app: it still sees only its own company's attempts.
    const seen = await kit.pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_app`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.worker_scan', 'payments', true)`, [a.companyId]);
      return (await tx.query<{ n: number }>(`select count(*)::int as n from payment_attempts where company_id <> $1`, [a.companyId])).rows[0]!.n;
    });
    expect(seen).toBe(0);
    expect((await refusal(() => kit.pg.query(`truncate worker_runs`)))?.code).toBe('P0001');
  });
});

describe('claiming, leases, retries and the audit of each run', () => {
  /** A job with one company due each time, whose handler is the test's own. */
  const simple = (name: string, every: number, lease: number, handle: () => Promise<{ changed?: number } | void>, due?: () => Promise<DueItem[]>): WorkerJob =>
    ({ name, everySeconds: every, leaseSeconds: lease, due: due ?? (async () => [{ companyId: a.companyId }]), handle });
  const claim = (job: string, every = 60, lease = 30, who = 'one') =>
    asWorker(async (q) => (await q(`select worker_claim($1, $2, $3, $4, $5::timestamptz) as t`, [job, every, lease, who, now()])).rows[0]!.t as string | null);
  const finish = (token: string, outcome = 'ok', error: string | null = null) =>
    asWorker(async (q) => (await q(`select worker_finish($1::uuid, $2, 1, 2, 1, 0, $3, $4::timestamptz) as held`, [token, outcome, error, now()])).rows[0]!.held as boolean);

  it('lets two workers claim a job once, and hands it on only when the lease runs out', async () => {
    const first = await claim('test.claim', 60, 30, 'one');
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(await claim('test.claim', 60, 30, 'two')).toBeNull();
    kit.clock.ms += 29_000;
    expect(await claim('test.claim', 60, 30, 'two')).toBeNull();
    // The first process died without finishing: after the lease, the second takes the job.
    kit.clock.ms += 2_000;
    const second = await claim('test.claim', 60, 30, 'two');
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).not.toBe(first);
    // The first comes back late: its outcome is recorded, but it no longer holds the job.
    expect(await finish(first!)).toBe(false);
    expect(await one(`select claimed_by, claim_token from worker_jobs where name = 'test.claim'`)).toEqual({ claimed_by: 'two', claim_token: second });
    expect(await finish(second!)).toBe(true);
    expect(await finish(second!)).toBe(false);
    // Finished: due again only after its interval.
    expect(await claim('test.claim')).toBeNull();
    kit.clock.ms += 60_000;
    expect(await claim('test.claim')).not.toBeNull();
    expect(await all(`select instance, outcome, finished_at is not null as finished from worker_runs where job = 'test.claim' order by id`))
      .toEqual([{ instance: 'one', outcome: 'ok', finished: true }, { instance: 'two', outcome: 'ok', finished: true }, { instance: 'one', outcome: null, finished: false }]);
    // Names and numbers out of range are refused, so a job can't be made up with a strange name.
    expect((await refusal(() => claim('Bad Name')))?.code).toBe('22023');
    expect((await refusal(() => claim('test.claim', 1)))?.code).toBe('22023');
    expect((await refusal(() => finish(second!, 'fine')))?.code).toBe('22023');
  });

  it('runs a job on one runner when two processes tick together', async () => {
    let runs = 0;
    const job = simple('test.once', 60, 30, async () => { runs += 1; });
    const both = await Promise.all([runJob(kit.deps, job, 'p1'), runJob(kit.deps, job, 'p2')]);
    expect(both.map((r) => r.outcome).sort()).toEqual(['not_due', 'ok']);
    expect(runs).toBe(1);
  });

  it('retries a failed job sooner, records only the kind of error, and goes back to its interval on success', async () => {
    let fail = true;
    // "What is due" can't be asked (the database is away, say): the whole run fails, and is retried.
    const job = simple('test.flaky', 600, 60, async () => ({ changed: 3 }), async () => {
      if (fail) throw Object.assign(new Error('could not reach the provider with key THISMUSTNOTBEKEPT for ian@radd.co.ke'), { code: 'ECONNRESET' });
      return ['i1', 'i2', 'i3'].map((item) => ({ companyId: a.companyId, item }));
    });
    const logged: string[] = [];
    const log = { info: (m: string) => logged.push(m), error: (m: string) => logged.push(m) };
    const state = () => one<{ failures: number; last_error: string | null; wait: number; ok: boolean; held: boolean }>(
      `select failures, last_error, extract(epoch from next_run_at - $1::timestamptz)::int as wait, last_success_at is not null as ok, claim_token is not null as held from worker_jobs where name = 'test.flaky'`, [now()]);
    expect((await runJob(kit.deps, job, 'p1', log)).outcome).toBe('failed');
    expect(await state()).toEqual({ failures: 1, last_error: 'Error ECONNRESET', wait: 30, ok: false, held: false });
    expect((await runJob(kit.deps, job, 'p1', log)).outcome).toBe('not_due');
    kit.clock.ms += 30_000;
    expect((await runJob(kit.deps, job, 'p1', log)).outcome).toBe('failed');
    expect(await state()).toMatchObject({ failures: 2, wait: 60 });
    kit.clock.ms += 60_000;
    expect((await runJob(kit.deps, job, 'p1', log)).outcome).toBe('failed');
    expect(await state()).toMatchObject({ failures: 3, wait: 120 });
    kit.clock.ms += 120_000;
    fail = false;
    expect(await runJob(kit.deps, job, 'p1', log)).toEqual({ outcome: 'ok', result: { companies: 1, items: 3, changed: 3, errors: 0 } });
    expect(await state()).toEqual({ failures: 0, last_error: null, wait: 600, ok: true, held: false });
    // Nothing the error said is kept or logged: only what kind of error it was.
    const kept = JSON.stringify([await all(`select * from worker_runs where job = 'test.flaky'`), await all(`select * from worker_jobs where name = 'test.flaky'`), logged]);
    expect(kept).not.toMatch(/THISMUSTNOTBEKEPT|radd\.co\.ke|could not reach/);
    expect(logged).toEqual(['Worker: test.flaky failed (Error ECONNRESET)', 'Worker: test.flaky failed (Error ECONNRESET)', 'Worker: test.flaky failed (Error ECONNRESET)', 'Worker: test.flaky changed 3 in 1 company']);
    expect(await all(`select outcome, error_text from worker_runs where job = 'test.flaky' order by id`)).toEqual([
      { outcome: 'failed', error_text: 'Error ECONNRESET' }, { outcome: 'failed', error_text: 'Error ECONNRESET' }, { outcome: 'failed', error_text: 'Error ECONNRESET' }, { outcome: 'ok', error_text: null },
    ]);
    expect(errorKind(Object.assign(new Error('x'), { code: 'a b; drop' }))).toBe('Error');
    // The longest wait after a failure is the job's own interval.
    fail = true;
    for (let i = 0; i < 8; i++) {
      kit.clock.ms += 600_000;
      await runJob(kit.deps, job, 'p1');
    }
    expect(await state()).toMatchObject({ failures: 8, wait: 600 });
  });

  it('registers a job one way: what is due, asked as the worker, and a handler run once per company in that company', async () => {
    kit.clock.ms += 24 * 60 * MIN;
    const calls: unknown[] = [];
    let askedAs = '';
    const job = registerJob({
      name: 'test.per-company',
      everySeconds: 120,
      due: async (sql) => {
        askedAs = (await sql.query<{ u: string }>(`select current_user as u`)).rows[0]!.u;
        // Two companies, the first with two items; and an answer that is no company id, which is dropped.
        return [{ companyId: a.companyId, item: 'i1' }, { companyId: b.companyId, item: 'i3' }, { companyId: a.companyId, item: 'i2' }, { companyId: 'not-a-company' }];
      },
      handle: async (_deps, companyId, items, inCompany) => {
        const ctx = await inCompany(async (sql) => (await sql.query(`select current_user as u, app_company_id()::text as company, app_user_id()::text as person, (select count(*)::int from companies) as visible`)).rows[0]);
        calls.push({ companyId, items, ctx });
        if (companyId === b.companyId) throw Object.assign(new Error('this company is broken'), { code: 'EBROKEN' });
        return { changed: items.length };
      },
    });
    expect(job).toMatchObject({ name: 'test.per-company', everySeconds: 120, leaseSeconds: 96 });
    const logged: string[] = [];
    const run = await runJob(kit.deps, job, 'p1', { info: (m) => logged.push(m), error: (m) => logged.push(m) });
    // The broken company is counted and named by id and kind of error; the other was still done.
    expect(run).toEqual({ outcome: 'partial', result: { companies: 2, items: 3, changed: 2, errors: 1 } });
    expect(askedAs).toBe('axyon_worker');
    expect(calls).toEqual([
      { companyId: a.companyId, items: ['i1', 'i2'], ctx: { u: 'axyon_app', company: a.companyId, person: null, visible: 1 } },
      { companyId: b.companyId, items: ['i3'], ctx: { u: 'axyon_app', company: b.companyId, person: null, visible: 1 } },
    ]);
    expect(logged).toEqual([`Worker: test.per-company: company ${b.companyId} failed (Error EBROKEN)`, 'Worker: test.per-company finished with 1 failed']);
    expect(await one(`select companies, items, changed, errors, error_text from worker_runs where job = 'test.per-company'`)).toEqual({ companies: 2, items: 3, changed: 2, errors: 1, error_text: '1 failed' });

    // On a tick every registered job runs, the standard two included, and one job's failure never stops the next.
    kit.clock.ms += 24 * 60 * MIN;
    const ran: string[] = [];
    registerJob(simple('test.aaa-breaks', 60, 30, async () => undefined, async () => { ran.push('breaks'); throw new Error('no'); }));
    registerJob(simple('test.zzz-after', 60, 30, async () => { ran.push('after'); }));
    const out = await workerTick(kit.deps, 'tick');
    expect(out).toMatchObject({ 'recurring.drafts': 'ok', 'payments.sweep': 'ok', 'test.per-company': 'partial', 'test.aaa-breaks': 'failed', 'test.zzz-after': 'ok' });
    expect(ran).toEqual(['breaks', 'after']);
    expect(registeredJobs().map((j) => j.name).slice(0, 2)).toEqual(['recurring.drafts', 'payments.sweep']);
    expect(() => registerJob(simple('Not A Name', 60, 30, async () => undefined))).toThrow(/Not a job name/);
    expect(() => registerJob(simple('test.fast', 1, 30, async () => undefined))).toThrow(/between/);
  });

  it('starts on a timer and stops when told to', async () => {
    kit.clock.ms += 24 * 60 * MIN;
    let runs = 0;
    registerJob(simple('test.timer', 60, 30, async () => { runs += 1; }));
    const stop = startWorker(kit.deps, { info: () => undefined, error: () => undefined }, 20);
    for (let i = 0; i < 200 && runs === 0; i++) await new Promise((r) => setTimeout(r, 10));
    stop();
    expect(runs).toBe(1); // due once; the next ticks found it not due
    await new Promise((r) => setTimeout(r, 150));
    const before = (await one<{ n: number }>(`select count(*)::int as n from worker_runs`)).n;
    await new Promise((r) => setTimeout(r, 100));
    expect((await one<{ n: number }>(`select count(*)::int as n from worker_runs`)).n).toBe(before);
  });
});

describe('AXYON_WORKER', () => {
  it('is on unless switched off, off under tests unless switched on, and refuses anything else', () => {
    expect(workerFromEnv({})).toBe(true);
    expect(workerFromEnv({ NODE_ENV: 'production' })).toBe(true);
    expect(workerFromEnv({ NODE_ENV: 'production', AXYON_WORKER: 'off' })).toBe(false);
    expect(workerFromEnv({ NODE_ENV: 'test' })).toBe(false);
    expect(workerFromEnv({ NODE_ENV: 'test', AXYON_WORKER: 'on' })).toBe(true);
    expect(workerFromEnv({ AXYON_WORKER: '' })).toBe(true);
    for (const bad of ['yes', 'On', 'off ', '0', 'false']) expect(() => workerFromEnv({ AXYON_WORKER: bad }), bad).toThrow(ConfigError);
    // This test run itself: the worker is off.
    expect(workerFromEnv(process.env)).toBe(false);
  });
});
