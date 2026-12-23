import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorker, runJob, type WorkerJob } from '../src/worker.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// The worker's single runner, with real connections claiming at the same moment (Gate 2 design 9.6).
// Runs only against a real PostgreSQL (race-kit.ts); skipped on the embedded database.

describe.skipIf(!RACE_PG_URL)('the worker’s single runner, on PostgreSQL', () => {
  let db: RaceDb;
  const COMPANY = '00000000-0000-4000-8000-000000000027';

  beforeAll(async () => {
    db = await makeRaceDb();
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  it('lets one of several processes run a job that all find due at the same moment', async () => {
    let runs = 0;
    const job: WorkerJob = {
      name: 'test.race', everySeconds: 60, leaseSeconds: 30,
      due: async () => [{ companyId: COMPANY }],
      handle: async () => { runs += 1; await new Promise((r) => setTimeout(r, 200)); },
    };
    const all = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => runJob(db.deps, job, `p${n}`)));
    expect(all.map((r) => r.outcome).sort()).toEqual(['not_due', 'not_due', 'not_due', 'not_due', 'not_due', 'ok']);
    expect(runs).toBe(1);
    const { rows } = await db.pool.query(`select count(*)::int as n, count(*) filter (where outcome = 'ok')::int as ok from worker_runs where job = 'test.race'`);
    expect(rows[0]).toEqual({ n: 1, ok: 1 });
  });

  // Review of pull request 52, M2: jobs run side by side, each on its own connection.
  it('runs jobs side by side: two processes pass at once, each job runs once, and the quick job doesn’t wait for the held one', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ran = { held: 0, quick: 0 };
    const due = async () => [{ companyId: COMPANY }];
    const held: WorkerJob = { name: 'test.side.held', everySeconds: 60, leaseSeconds: 30, due, handle: async () => { ran.held += 1; await gate; } };
    const quick: WorkerJob = { name: 'test.side.quick', everySeconds: 60, leaseSeconds: 30, due, handle: async () => { ran.quick += 1; } };
    const [p1, p2] = ['p1', 'p2'].map((instance) => createWorker(db.deps, instance, undefined, () => [held, quick]));
    const a = p1!.pass();
    const b = p2!.pass();
    // The quick job is done in both processes (run by one, found taken by the other) while the held one still waits.
    expect((await Promise.all([a['test.side.quick']!, b['test.side.quick']!])).sort()).toEqual(['not_due', 'ok']);
    expect(ran.quick).toBe(1);
    expect([...p1!.running(), ...p2!.running()]).toContain('test.side.held');
    release();
    expect((await Promise.all([a['test.side.held']!, b['test.side.held']!])).sort()).toEqual(['not_due', 'ok']);
    expect(ran).toEqual({ held: 1, quick: 1 });
    const { rows } = await db.pool.query(`select job, count(*)::int as n from worker_runs where job like 'test.side.%' group by job order by job`);
    expect(rows).toEqual([{ job: 'test.side.held', n: 1 }, { job: 'test.side.quick', n: 1 }]);
  });

  it('claims with one statement: twenty raw claims at once give one token', async () => {
    const claim = () => db.deps.db.run('axyon_worker', {}, async (sql) =>
      (await sql.query<{ t: string | null }>(`select worker_claim('test.raw', 60, 30, 'raw', $1::timestamptz) as t`, [db.deps.now().toISOString()])).rows[0]!.t);
    const tokens = await Promise.all(Array.from({ length: 20 }, claim));
    expect(tokens.filter((t) => t !== null)).toHaveLength(1);
  });
});
