import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgDatabase } from '../src/db.js';
import { defaultDeps, type Deps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { totp } from '../src/security/totp.js';
import { recordReceipt } from '../src/services/invoicing.js';
import { loadActor } from '../src/services/permissions.js';
import { runJob, type WorkerJob } from '../src/worker.js';

/**
 * The races that need two real connections (Gate 2 design, section 10: R2 and R20, and the worker's
 * single runner). The embedded test database runs one connection, so these run only against a real
 * PostgreSQL, when AXYON_TEST_PG_URL names an empty scratch database whose user may create roles:
 *   AXYON_TEST_PG_URL=postgres://postgres@127.0.0.1:54327/axyon_race node_modules/.bin/vitest run packages/api/test/arrivals-race.pg.test.ts
 * Skipped otherwise (as in CI today). Never point it at a database that holds anything.
 */
const url = process.env.AXYON_TEST_PG_URL;
const nowMs = Date.parse('2026-12-10T08:00:00Z');

describe.skipIf(!url)('two connections at once, on PostgreSQL', () => {
  let pool: pg.Pool;
  let deps: Deps;
  let companyId: string;
  let userId: string;
  let invoices: string[];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 10 });
    const { rows } = await pool.query(`select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'`);
    if (rows[0].n !== 0) throw new Error('AXYON_TEST_PG_URL must name an empty database');
    for (const m of migrations()) await pool.query(m.sql);
    deps = defaultDeps(pgDatabase(pool), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: { N: 2 ** 10, r: 8, p: 1 } });
    const app = buildApp(deps);
    await app.ready();
    let cookie = '';
    const req = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const res = await app.inject({ method, url: path, ...(body !== undefined ? { payload: body as object } : {}), headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
      const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
      if (set) cookie = set.value;
      return res.body ? res.json() : undefined;
    };
    const s = await req('POST', '/v1/signup', { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@race.co.ke', password: 'Nairobi rains in November' });
    await req('POST', '/v1/auth/login', { email: 'ian@race.co.ke', password: 'Nairobi rains in November' });
    const setup = await req('POST', '/v1/auth/mfa/setup', {});
    await req('POST', '/v1/auth/mfa/verify', { code: totp(setup.secret, nowMs) });
    companyId = s.companyId;
    userId = s.userId;
    const base = `/v1/companies/${companyId}`;
    const client = await req('POST', `${base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' });
    invoices = [];
    for (let i = 0; i < 20; i++) {
      invoices.push((await req('POST', `${base}/invoices`, { clientId: client.id, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 100_000, vat: 'standard', account: '4010' }] })).id);
    }
    await app.close();
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
  });

  const record = (invoiceId: string, reference: string, extra: Record<string, unknown> = {}) =>
    deps.db.run('axyon_app', { companyId, userId }, async (sql) =>
      recordReceipt(sql, deps, await loadActor(sql, companyId, userId), invoiceId, { date: '2026-12-05', channel: 'mpesa', amount: 116_000, reference, requestKey: randomUUID(), ...extra }));
  const outcomes = async (work: Promise<unknown>[]) => (await Promise.allSettled(work)).map((r) => (r.status === 'fulfilled' ? 'recorded' : (r.reason as { code?: string }).code ?? 'error')).sort();

  it('records one arrival when the same reference is recorded on two invoices at the same moment (R2)', async () => {
    expect(await outcomes([record(invoices[0]!, 'SKRACE0001'), record(invoices[1]!, 'skrace 0001')])).toEqual(['DUPLICATE_PAYMENT', 'recorded']);
    const { rows } = await pool.query(`select (select count(*) from arrival_refs where reference = 'SKRACE0001')::int as refs, (select count(*) from receipts where reference like 'SKRACE%')::int as receipts`);
    expect(rows[0]).toEqual({ refs: 1, receipts: 1 });
    // Eight at once, on eight invoices: still one.
    expect((await outcomes(invoices.slice(2, 10).map((id) => record(id, 'SKRACE0002')))).filter((o) => o === 'recorded')).toHaveLength(1);
  });

  it('gives every posting its own sequence number when many are recorded at once (R20), and one transfer its two receipts', async () => {
    expect(await outcomes(invoices.slice(10, 17).map((id, i) => record(id, `SKMANY000${i}`)))).toEqual(Array(7).fill('recorded'));
    const first = await record(invoices[18]!, 'RTGSRACE1', { channel: 'bank' });
    const second = await record(invoices[19]!, 'RTGSRACE1', { channel: 'bank', sameTransfer: true });
    expect(second.arrivalId).toBe(first.arrivalId);
    const { rows } = await pool.query(
      `select (select count(*) = count(distinct seq) from journal_entries) as unique_seq,
              (select amount_minor::int from arrivals where id = $1) as amount,
              (select count(*)::int from arrivals a where a.state = 'confirmed'
                 and a.amount_minor <> (select coalesce(sum(l.amount_minor), 0) from arrival_allocations l where l.arrival_id = a.id and l.reversed_at is null)) as uneven`, [first.arrivalId]);
    expect(rows[0]).toEqual({ unique_seq: true, amount: 232_000, uneven: 0 });
  });

  it('lets one of several processes run a job that all find due at the same moment', async () => {
    let runs = 0;
    const job: WorkerJob = { name: 'test.race', everySeconds: 60, leaseSeconds: 30, run: async () => { runs += 1; await new Promise((r) => setTimeout(r, 200)); return { companies: 0, items: 0, changed: 0, errors: 0 }; } };
    const all = await Promise.all([runJob(deps, job, 'p1'), runJob(deps, job, 'p2'), runJob(deps, job, 'p3')]);
    expect(all.map((r) => r.outcome).sort()).toEqual(['not_due', 'not_due', 'ok']);
    expect(runs).toBe(1);
  });
});
