import { randomUUID } from 'node:crypto';
import { pgCode, type Sql } from './db.js';
import type { Deps } from './deps.js';
import { ConfigError } from './tenancy.js';

// The background worker (Gate 2 design 9.6, part G2-02; migration 0027): the one scheduler in the API
// process. Every so often it looks at each registered job, claims the ones that are due, runs them,
// and records each run.
//
// A job is registered one way (registerJob): a name, an interval, a "what is due" question, and a
// handler run once for each company that has something due.
//
//   * One runner at a time. A job is claimed in the database with one UPDATE (worker_claim), so two
//     API processes never run the same job at once. The claim is a lease: if the process dies, the
//     lease runs out and another process takes the job.
//   * Least privilege. Claiming, finishing and "what is due" run as axyon_worker, a database role
//     that can read no table and may only call narrow SECURITY DEFINER functions that answer with
//     ids (and the few that record what the outside said: KRA's answer for an eTIMS submission, and
//     the trying of an email, which no signed-in person's SQL may do). The handler then works inside one company at a time through `inCompany` (axyon_app, that
//     company's row-level security, no person set), so the database lets it do only what system work
//     may. It is given `inCompany` rather than one open transaction because some handlers ask a
//     payment provider between steps, and a transaction must never wait on the network.
//   * Retries. A run that fails is tried again sooner (30 seconds, then 1, 2, 4 … minutes, never later
//     than the job's own interval); a company or item that fails is picked up again by the next run,
//     and never stops the others.
//   * No job waits for another. Each job runs on its own in this process, so a provider that is
//     slow to answer one job (KRA, say) holds up neither the payments sweep nor the invoice drafts.
//     The same job is never started again here while its last run is still going.
//   * A time budget. A run stops handing out work once its budget is spent (by default half its
//     lease) and leaves the rest due for the next run, so a run always ends well inside its lease
//     however slow the other side is. Each company is given an even share of what is left, and the
//     handler stops between its own items when that share is spent, so companies take turns.
//   * An audit of each run: a worker_runs row with when, the outcome and the counts. Errors are
//     recorded by kind only (the error's name and code), never a message, so nothing private or secret
//     reaches the table or the logs.
//
// Jobs are listed in jobs.ts: repeating invoice drafts, the sweep of open payments, Paystack's payouts, the eTIMS sender,
// email going out, the help desk's targets and its asking how a request went, and the note that a month of depreciation is ready, each with its own definer function for "what
// is due".

/** One thing that is due: the company, and (when the job works item by item) the item's id. */
export interface DueItem { companyId: string; item?: string }
/** What a handler did for one company: items it changed, and items that failed (it carried on past them). */
export interface HandlerResult { changed?: number; errors?: number }
/** Run a unit of work inside one company, as the app role with no person set. */
export type InCompany = <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>;
/** A company's share of a run's time budget: whether it is spent. A handler asks between its own items, and stops when it is. */
export interface RunBudget {
  expired: () => boolean;
  /** How much of the share is left, for a handler that must decide how long to wait for someone. */
  leftMs: () => number;
}

export interface JobSpec {
  /** Lower-case, like `payments.sweep`. The job's row in worker_jobs. */
  name: string;
  /** How often it runs, in seconds (10 to 86,400). */
  everySeconds: number;
  /** How long one run may hold the job before another process may take it: longer than a run ever takes. Left out: four fifths of the interval. */
  leaseSeconds?: number;
  /**
   * How long one run goes on handing out work, in seconds. After that it starts no further company
   * and leaves the rest due. Left out: half the lease. Always well under the lease, so the last
   * piece of work begun still ends inside it.
   */
  budgetSeconds?: number;
  /**
   * What the job does for a company that is closed (its subscription is suspended or has ended): `run`, or
   * `stop`, which leaves it due. Said by every job, so none is added without deciding.
   */
  whileClosed: 'run' | 'stop';
  /** The job's feature is switched off on this deployment: the run is recorded as skipped and nothing is asked. */
  off?: (deps: Deps) => boolean;
  /**
   * What is due, across companies. Runs as axyon_worker, so the only thing it can do is call the
   * job's own SECURITY DEFINER function (granted to axyon_worker in a migration), which answers with ids.
   */
  due: (sql: Sql, deps: Deps) => Promise<DueItem[]>;
  /** Run once for each company with something due, with that company's items in the order they came. */
  handle: (deps: Deps, companyId: string, items: string[], inCompany: InCompany, budget: RunBudget) => Promise<HandlerResult | void>;
}
export type WorkerJob = JobSpec & { leaseSeconds: number };

export interface JobResult {
  /** Companies the run touched, things that were due, things it changed, and things that failed. */
  companies: number;
  items: number;
  changed: number;
  errors: number;
  skipped?: boolean;
  /** Companies with something due that the run did not reach before its time budget was spent. They stay due. */
  leftOver?: number;
}

export interface WorkerLog { info: (message: string) => void; error: (message: string) => void }

const JOB_NAME = /^[a-z][a-z0-9_.-]{2,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const jobs = new Map<string, WorkerJob>();

/** Add a job to the worker. Registering the same name again replaces it (tests do). */
export function registerJob(spec: JobSpec): WorkerJob {
  if (!JOB_NAME.test(spec.name)) throw new Error(`Not a job name: ${spec.name}`);
  const leaseSeconds = spec.leaseSeconds ?? Math.max(5, Math.round(spec.everySeconds * 0.8));
  if (!(spec.everySeconds >= 10 && spec.everySeconds <= 86_400) || !(leaseSeconds >= 5 && leaseSeconds <= 86_400)) {
    throw new Error(`Job ${spec.name}: every must be between 10 seconds and a day, and its lease between 5 seconds and a day`);
  }
  if (spec.budgetSeconds !== undefined && !(spec.budgetSeconds >= 1 && spec.budgetSeconds <= leaseSeconds / 2)) {
    throw new Error(`Job ${spec.name}: its time budget must be at least a second and at most half its lease`);
  }
  const job: WorkerJob = { ...spec, leaseSeconds };
  jobs.set(job.name, job);
  return job;
}
export const registeredJobs = (): WorkerJob[] => [...jobs.values()];

/** What went wrong, by kind only: safe for a table and a log. */
export function errorKind(err: unknown): string {
  const name = err instanceof Error ? err.name : 'Error';
  const code = pgCode(err) ?? (err as { code?: unknown } | null)?.code;
  return `${/^[A-Za-z0-9_]{1,60}$/.test(name) ? name : 'Error'}${typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? ` ${code}` : ''}`;
}

const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 1_000_000) : 0);

/** A run's time budget in seconds: the job's own, or half its lease (a job run without a lease: half of four fifths of its interval). */
export const budgetSecondsOf = (job: JobSpec): number =>
  job.budgetSeconds ?? Math.max(1, Math.floor((job.leaseSeconds ?? Math.max(5, Math.round(job.everySeconds * 0.8))) / 2));

/**
 * One pass of a job, without claiming it: ask what is due, then hand each company its items. A
 * company whose handler throws is counted and reported by kind, and the rest carry on. Once the
 * run's time budget is spent no further company is started: the rest stay due and are counted as
 * left over. Throws only if "what is due" itself can't be asked.
 */
export async function runJobBody(deps: Deps, job: JobSpec, onCompanyError?: (companyId: string, err: unknown) => void): Promise<JobResult> {
  if (job.off?.(deps)) return { companies: 0, items: 0, changed: 0, errors: 0, skipped: true };
  const deadline = deps.now().getTime() + budgetSecondsOf(job) * 1000;
  const budget = { expired: () => deps.now().getTime() >= deadline };
  const asked = (await deps.db.run('axyon_worker', {}, (sql) => job.due(sql, deps))).filter((d) => UUID.test(d.companyId));
  const due = job.whileClosed === 'stop' && asked.length > 0 ? await withoutClosed(deps, asked) : asked;
  const byCompany = new Map<string, string[]>();
  for (const d of due) {
    const items = byCompany.get(d.companyId) ?? [];
    if (d.item !== undefined) items.push(d.item);
    byCompany.set(d.companyId, items);
  }
  let changed = 0;
  let errors = 0;
  let reached = 0;
  for (const [companyId, items] of byCompany) {
    if (budget.expired()) break;
    // Companies take turns: each gets an even share of the time that is left, so one with a long
    // queue leaves the others theirs. What a company doesn't use goes to those after it.
    const now = deps.now().getTime();
    const until = now + (deadline - now) / (byCompany.size - reached);
    const end = Math.min(deadline, until);
    const share: RunBudget = { expired: () => deps.now().getTime() >= end, leftMs: () => Math.max(0, end - deps.now().getTime()) };
    reached += 1;
    try {
      const r = await job.handle(deps, companyId, items, (fn) => deps.db.run('axyon_app', { companyId }, fn), share);
      changed += count(r?.changed);
      errors += count(r?.errors);
    } catch (err) {
      errors += 1;
      onCompanyError?.(companyId, err);
    }
  }
  const leftOver = byCompany.size - reached;
  return { companies: byCompany.size, items: due.length, changed, errors, ...(leftOver > 0 ? { leftOver } : {}) };
}

/** Leaves out what belongs to a closed company. It stays due, and is done once the company is open again. */
async function withoutClosed(deps: Deps, due: DueItem[]): Promise<DueItem[]> {
  const ids = [...new Set(due.map((d) => d.companyId))];
  const closed = new Set(await deps.db.run('axyon_worker', {}, async (sql) => (await sql.query<{ id: string }>(`select closed_among($1::uuid[]) as id`, [ids])).rows.map((r) => r.id)));
  return due.filter((d) => !closed.has(d.companyId));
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
    // A company's id is not private to the server's own log; what went wrong is given by kind only.
    result = await runJobBody(deps, job, (companyId, err) => log?.error(`Worker: ${job.name}: company ${companyId} failed (${errorKind(err)})`));
    // Out of time with companies still due is a partial run: they are picked up by the next one.
    const left = result.leftOver ?? 0;
    outcome = result.skipped ? 'skipped' : result.errors > 0 || left > 0 ? 'partial' : 'ok';
    if (result.errors > 0 || left > 0) error = [result.errors > 0 ? `${result.errors} failed` : '', left > 0 ? `out of time, ${left} left for the next run` : ''].filter(Boolean).join('; ');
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
  else if (outcome === 'partial') log?.error(`Worker: ${job.name} finished with ${error}`);
  else if (result.changed > 0) log?.info(`Worker: ${job.name} changed ${result.changed} in ${result.companies} compan${result.companies === 1 ? 'y' : 'ies'}`);
  if (!held) log?.error(`Worker: ${job.name} ran past its lease; another process may have run it too`);
  return { outcome, result };
}

export type TickOutcome = RunOutcome | 'error';

/**
 * This process's runner. Each pass starts every job that this process is not already running, each
 * on its own: no job waits for another, so one that is slow (a provider that doesn't answer) never
 * keeps the others from their turn. A job still running from an earlier pass is left alone and not
 * started again, so a run never overlaps itself here; across processes the claim in the database
 * does the same (worker_claim).
 */
export interface WorkerRunner {
  /** Start what isn't running. Answers at once, with a promise of the outcome for each job it started. */
  pass: () => Record<string, Promise<TickOutcome>>;
  /** The jobs this process is running right now. */
  running: () => string[];
}

export function createWorker(deps: Deps, instance: string, log?: WorkerLog, list: () => WorkerJob[] = registeredJobs): WorkerRunner {
  const running = new Set<string>();
  const run = async (job: WorkerJob): Promise<TickOutcome> => {
    try {
      return (await runJob(deps, job, instance, log)).outcome;
    } catch (err) {
      // The claim or the finish could not reach the database: the lease runs out by itself.
      log?.error(`Worker: ${job.name} could not be claimed or finished (${errorKind(err)})`);
      return 'error';
    } finally {
      running.delete(job.name);
    }
  };
  return {
    pass: () => {
      const started: Record<string, Promise<TickOutcome>> = {};
      for (const job of list()) {
        if (running.has(job.name)) continue;
        running.add(job.name);
        started[job.name] = run(job);
      }
      return started;
    },
    running: () => [...running],
  };
}

/** One pass over every registered job, waited for: what each did. One job's trouble never stops another. */
export async function workerTick(deps: Deps, instance: string, log?: WorkerLog): Promise<Record<string, TickOutcome>> {
  const started = createWorker(deps, instance, log).pass();
  const out: Record<string, TickOutcome> = {};
  for (const [name, outcome] of Object.entries(started)) out[name] = await outcome;
  return out;
}

/** How often the worker looks for due jobs. Each job keeps its own interval in the database. */
export const WORKER_TICK_MS = 30_000;

/**
 * Start the worker: a pass now (which catches up on anything missed while stopped), then one every
 * 30 seconds. A pass never waits: it starts the jobs that aren't running and returns. Returns a
 * function that stops further passes.
 */
export function startWorker(deps: Deps, log: WorkerLog, tickMs = WORKER_TICK_MS): () => void {
  const instance = `${process.env.HOSTNAME ?? 'api'}:${process.pid}:${randomUUID().slice(0, 8)}`.slice(0, 100);
  const worker = createWorker(deps, instance, log);
  worker.pass();
  const timer = setInterval(() => worker.pass(), tickMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Whether this API process runs the worker. AXYON_WORKER=off switches it off (for an API process
 * that should only answer requests, or to stop background work in a hurry); "on" switches it on.
 * Unset: on, except under tests (NODE_ENV=test), where a test starts it when it wants it. Anything
 * else stops start-up, so a typo never leaves background work silently off.
 */
export function workerFromEnv(env: Record<string, string | undefined>): boolean {
  const raw = env.AXYON_WORKER;
  if (raw === undefined || raw === '') return env.NODE_ENV !== 'test';
  if (raw === 'on') return true;
  if (raw === 'off') return false;
  throw new ConfigError('AXYON_WORKER must be "on" or "off" (or left unset, which is on).');
}

export const describeWorker = (on: boolean) =>
  on
    ? 'Background worker: on (repeating invoice drafts every 15 minutes; open online payments re-checked every 5; Paystack’s payouts asked for every hour; eTIMS documents and email sent every minute; help desk targets watched every 5; depreciation due noted, and people paid counted, four times a day).'
    : 'Background worker: OFF (AXYON_WORKER=off). This process makes no repeating invoice drafts, re-checks no open online payments, books no Paystack payouts and sends no email, and nothing to eTIMS, by itself, and nobody is told of a help desk target.';
