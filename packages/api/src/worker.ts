import { randomUUID } from 'node:crypto';
import { pgCode } from './db.js';
import type { Deps } from './deps.js';
import { ConfigError } from './tenancy.js';

// The background worker (Gate 2 design 9.6, part G2-02; migration 0027). A small scheduler inside the
// API process: every so often it looks at each registered job, claims the ones that are due, runs
// them, and records each run.
//
//   * One runner at a time. A job is claimed in the database with one UPDATE (worker_claim), so two
//     API processes never run the same job at once. The claim is a lease: if the process dies, the
//     lease runs out and another process takes the job.
//   * Least privilege. Claiming, finishing and "what is due" run as axyon_worker, a database role
//     that can read no table and may only call those narrow functions. Each unit of work then runs
//     as axyon_app inside one company (deps.db.run('axyon_app', { companyId })), under that company's
//     row-level security, with no person set: the database lets it do only what system work may.
//   * Retries. A run that fails is tried again sooner (30 seconds, then 1, 2, 4 … minutes, never later
//     than the job's own interval); an item that fails is picked up again by the next run.
//   * An audit of each run: a worker_runs row with when, the outcome and the counts. Errors are
//     recorded by kind only (the error's name and database code), never a message, so nothing private
//     or secret reaches the table or the logs.
//
// Other jobs register the same way, with one line in jobs.ts:
//   registerJob('etims.send', (deps) => runEtimsSender(deps), { everySeconds: 120 });
// A job gets `deps` and answers with counts if it has them (companies, items, changed, errors; a
// sender's sent and failed are read too). It asks its own narrow SECURITY DEFINER function which
// (company, item) pairs are due, and handles each in that company's own transaction.

export interface JobResult {
  /** Companies the run touched, items it looked at, items it changed, and items that failed. */
  companies: number;
  items: number;
  changed: number;
  errors: number;
  /** The job had nothing to do here by design (its feature is switched off on this deployment). */
  skipped?: boolean;
}

export type JobFn = (deps: Deps) => Promise<unknown>;
export interface JobSchedule {
  /** How often it runs, in seconds (10 to 86,400). */
  everySeconds: number;
  /** How long one run may hold the job before another process may take it: longer than a run ever takes. Left out: four fifths of the interval. */
  leaseSeconds?: number;
}
export interface WorkerJob {
  /** Lower-case, like `payments.sweep`. The job's row in worker_jobs. */
  name: string;
  everySeconds: number;
  leaseSeconds: number;
  run: JobFn;
}

export interface WorkerLog { info: (message: string) => void; error: (message: string) => void }

const JOB_NAME = /^[a-z][a-z0-9_.-]{2,40}$/;
const jobs = new Map<string, WorkerJob>();

/** Add a job to the worker. Registering the same name again replaces it (tests do). */
export function registerJob(name: string, fn: JobFn, schedule: JobSchedule): WorkerJob {
  if (!JOB_NAME.test(name)) throw new Error(`Not a job name: ${name}`);
  const everySeconds = schedule.everySeconds;
  const leaseSeconds = schedule.leaseSeconds ?? Math.max(5, Math.round(everySeconds * 0.8));
  if (!(everySeconds >= 10 && everySeconds <= 86_400) || !(leaseSeconds >= 5 && leaseSeconds <= 86_400)) {
    throw new Error(`Job ${name}: every must be between 10 seconds and a day, and its lease between 5 seconds and a day`);
  }
  const job: WorkerJob = { name, everySeconds, leaseSeconds, run: fn };
  jobs.set(name, job);
  return job;
}
export const registeredJobs = (): WorkerJob[] => [...jobs.values()];

/** What a job answered, as counts. Anything it didn't say is nought; a sender's "sent" and "failed" are read as changed and errors. */
export function jobCounts(value: unknown): JobResult {
  const o = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const n = (k: string) => (typeof o[k] === 'number' && Number.isFinite(o[k]) && (o[k] as number) >= 0 ? Math.min(Math.floor(o[k] as number), 2_000_000_000) : undefined);
  const errors = n('errors') ?? n('failed') ?? 0;
  const changed = n('changed') ?? n('sent') ?? 0;
  return { companies: n('companies') ?? 0, items: n('items') ?? changed + errors, changed, errors, ...(o.skipped === true ? { skipped: true } : {}) };
}

/** What went wrong, by kind only: safe for a table and a log. */
export function errorKind(err: unknown): string {
  const name = err instanceof Error ? err.name : 'Error';
  const code = pgCode(err) ?? (err as { code?: unknown } | null)?.code;
  return `${/^[A-Za-z0-9_]{1,60}$/.test(name) ? name : 'Error'}${typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? ` ${code}` : ''}`;
}

export type RunOutcome = 'not_due' | 'ok' | 'partial' | 'failed' | 'skipped';

/**
 * Run one job once, if it is due and nobody else holds it. Answers what happened; never throws for
 * the job's own failure (that is recorded and retried), only if the database itself can't be reached.
 */
export async function runJob(deps: Deps, job: WorkerJob, instance: string, log?: WorkerLog): Promise<{ outcome: RunOutcome; result?: JobResult }> {
  const now = () => deps.now().toISOString();
  const token = await deps.db.run('axyon_worker', {}, async (sql) =>
    (await sql.query<{ t: string | null }>(`select worker_claim($1, $2::int, $3::int, $4, $5::timestamptz) as t`, [job.name, job.everySeconds, job.leaseSeconds, instance, now()])).rows[0]?.t ?? null);
  if (!token) return { outcome: 'not_due' };
  let outcome: Exclude<RunOutcome, 'not_due'> = 'ok';
  let result: JobResult = { companies: 0, items: 0, changed: 0, errors: 0 };
  let error: string | null = null;
  try {
    result = jobCounts(await job.run(deps));
    outcome = result.skipped ? 'skipped' : result.errors > 0 ? 'partial' : 'ok';
    if (result.errors > 0) error = `${result.errors} item${result.errors === 1 ? '' : 's'} failed`;
  } catch (err) {
    outcome = 'failed';
    error = errorKind(err);
  }
  const held = await deps.db.run('axyon_worker', {}, async (sql) =>
    (await sql.query<{ held: boolean }>(
      `select worker_finish($1::uuid, $2, $3::int, $4::int, $5::int, $6::int, $7, $8::timestamptz) as held`,
      [token, outcome, result.companies, result.items, result.changed, result.errors, error, now()],
    )).rows[0]?.held ?? false);
  if (outcome === 'failed') log?.error(`Worker: ${job.name} failed (${error})`);
  else if (result.errors > 0) log?.error(`Worker: ${job.name} finished with ${error}`);
  else if (result.changed > 0) log?.info(`Worker: ${job.name} changed ${result.changed} of ${result.items} in ${result.companies} compan${result.companies === 1 ? 'y' : 'ies'}`);
  if (!held) log?.error(`Worker: ${job.name} ran past its lease; another process may have run it too`);
  return { outcome, result };
}

/** One pass over every registered job. One job's trouble never stops the next. */
export async function workerTick(deps: Deps, instance: string, log?: WorkerLog): Promise<Record<string, RunOutcome | 'error'>> {
  const out: Record<string, RunOutcome | 'error'> = {};
  for (const job of registeredJobs()) {
    try {
      out[job.name] = (await runJob(deps, job, instance, log)).outcome;
    } catch (err) {
      // The claim or the finish could not reach the database: the lease runs out by itself.
      out[job.name] = 'error';
      log?.error(`Worker: ${job.name} could not be claimed or finished (${errorKind(err)})`);
    }
  }
  return out;
}

/** How often the worker looks for due jobs. Each job keeps its own interval in the database. */
export const WORKER_TICK_MS = 30_000;

/** Start the worker: a pass now, then one every 30 seconds. Returns a function that stops it. */
export function startWorker(deps: Deps, log: WorkerLog, tickMs = WORKER_TICK_MS): () => void {
  const instance = `${process.env.HOSTNAME ?? 'api'}:${process.pid}:${randomUUID().slice(0, 8)}`.slice(0, 100);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await workerTick(deps, instance, log);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), tickMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Whether this API process runs the worker. AXYON_WORKER=off switches it off (for an API process
 * that should only answer requests, or to stop background work in a hurry); "on" switches it on.
 * Unset: on, except under tests (NODE_ENV=test), where a test starts it when it wants it. Anything
 * else stops start-up, so a typo never leaves the sweep silently off.
 */
export function workerFromEnv(env: Record<string, string | undefined>): boolean {
  const raw = env.AXYON_WORKER;
  if (raw === undefined || raw === '') return env.NODE_ENV !== 'test';
  if (raw === 'on') return true;
  if (raw === 'off') return false;
  throw new ConfigError('AXYON_WORKER must be "on" or "off" (or left unset, which is on).');
}

export const describeWorker = (on: boolean) =>
  on ? 'Background worker: on (open online payments are re-checked every 5 minutes).' : 'Background worker: OFF (AXYON_WORKER=off). Open online payments are not re-checked by this process.';
