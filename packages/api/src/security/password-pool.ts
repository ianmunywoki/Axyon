import type { ScryptOptions } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { busy } from '../errors.js';

/**
 * The threads that do password work, and nothing else (review of 2529817, M2).
 *
 * Node's own threads are shared by file reads and name lookups, so a queue of password checks there
 * held up everything else, a new database connection included. These are the pool's own: jobs wait
 * in order here, and how many may wait is decided before they arrive (throttle.ts).
 *
 * Each check takes 128 MB while it runs, so the number of threads is a memory setting as much as a
 * speed one (AXYON_PASSWORD_THREADS, docs/DEPLOY.md, "Memory"). A thread starts when it is first needed.
 *
 * Nobody waits for ever (review of 6503564, N1 and N2). Work that can't be sent fails alone. A check with
 * no answer after CHECK_LIMIT_MS is given up: the person is told "busy", and its thread is stopped. Another
 * opens only once that one has gone, because a hash already under way holds its 128 MB to its end.
 */

/** Password threads unless AXYON_PASSWORD_THREADS says otherwise: as fast as four on two processors, in half the memory. */
export const DEFAULT_PASSWORD_THREADS = 2;

/** The longest anyone waits for a check, its turn in the queue included. A full queue takes two to four seconds. */
export const CHECK_LIMIT_MS = 10_000;

// Plain text, so that it runs the same from the compiled files and from source (the tests). Fixed: nothing is ever put into it.
const WORK = `
const { parentPort } = require('node:worker_threads');
const { scryptSync } = require('node:crypto');
parentPort.on('message', ({ password, salt, keylen, options }) => {
  try {
    parentPort.postMessage({ key: scryptSync(password, salt, keylen, options) });
  } catch (err) {
    parentPort.postMessage({ error: err instanceof Error ? err.message : 'failed' });
  }
});`;

interface Job {
  work: { password: string; salt: Uint8Array; keylen: number; options: ScryptOptions };
  resolve: (key: Buffer) => void;
  reject: (err: Error) => void;
}

interface Thread {
  worker: Worker;
  job: Job | null;
  /** Told to stop: gets no more work, and still counts until it has gone. */
  stopping: boolean;
}

let size = DEFAULT_PASSWORD_THREADS;
const threads = new Set<Thread>();
const waiting: Job[] = [];

/** How many threads to use from now on. Called once, at start-up, before any password work. */
export function usePasswordThreads(n: number): void {
  size = n;
}

/** How many are open now (for tests and monitoring). */
export const passwordThreadsOpen = (): number => threads.size;

function open(): Thread {
  const worker = new Worker(WORK, {
    eval: true,
    // It needs neither the settings (they hold secrets) nor much JavaScript memory: scrypt's own is outside it.
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4 },
  });
  const thread: Thread = { worker, job: null, stopping: false };
  let failure: Error | undefined;
  worker.on('message', (m: { key?: Uint8Array; error?: string }) => {
    const job = thread.job;
    if (!job) return; // given up a moment ago
    thread.job = null;
    // An idle thread doesn't keep the process running.
    worker.unref();
    if (m.key) job.resolve(Buffer.from(m.key));
    else job.reject(new Error(`Password check failed: ${m.error}`));
    next();
  });
  worker.on('error', (err) => (failure = err as Error));
  // A thread that dies fails the one check it had. The next job opens another.
  worker.on('exit', () => {
    threads.delete(thread);
    thread.job?.reject(failure ?? new Error('Password check failed: its thread stopped'));
    thread.job = null;
    next();
  });
  threads.add(thread);
  return thread;
}

function next(): void {
  while (waiting.length > 0) {
    let thread = [...threads].find((t) => !t.job && !t.stopping);
    if (!thread && threads.size >= size) return;
    const job = waiting.shift()!;
    try {
      thread ??= open();
      thread.worker.ref();
      thread.worker.postMessage(job.work);
      thread.job = job;
    } catch {
      // The thread never got it, so it is free for the next. The reason isn't passed on: it can quote what was sent.
      thread?.worker.unref();
      job.reject(new Error('Password check failed: it could not be sent to its thread'));
    }
  }
}

/** Time is up: answer "busy", and stop the thread if it had begun. */
function giveUp(job: Job): void {
  const at = waiting.indexOf(job);
  const thread = [...threads].find((t) => t.job === job);
  if (at >= 0) waiting.splice(at, 1);
  if (thread) {
    thread.job = null;
    thread.stopping = true;
    void thread.worker.terminate(); // its 'exit' lets the next one in
  }
  job.reject(busy(new Error(`A password check had no answer after ${CHECK_LIMIT_MS / 1000} seconds, ${thread ? 'so its thread was stopped' : 'still waiting for a thread'}`)));
}

/** scrypt on one of the password threads, in the order asked for. */
export function scryptOnThread(password: string, salt: Buffer, keylen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // A copy of the salt alone: a Buffer can be a window on memory shared with others, which would all be sent.
    const job: Job = {
      work: { password, salt: Uint8Array.from(salt), keylen, options },
      resolve: (key) => (clearTimeout(limit), resolve(key)),
      reject: (err) => (clearTimeout(limit), reject(err)),
    };
    const limit = setTimeout(giveUp, CHECK_LIMIT_MS, job);
    waiting.push(job);
    next();
  });
}
