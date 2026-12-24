import type { ScryptOptions } from 'node:crypto';
import { Worker } from 'node:worker_threads';

/**
 * The threads that do password work, and nothing else (review of 2529817, M2).
 *
 * Node's own threads are shared by file reads and name lookups, so a queue of password checks there
 * held up everything else, a new database connection included. These are the pool's own: jobs wait
 * in order here, and how many may wait is decided before they arrive (throttle.ts).
 *
 * Each check takes 128 MB while it runs, so the number of threads is a memory setting as much as a
 * speed one (AXYON_PASSWORD_THREADS, docs/DEPLOY.md, "Memory"). A thread starts when it is first needed.
 */

/** Password threads unless AXYON_PASSWORD_THREADS says otherwise: as fast as four on two processors, in half the memory. */
export const DEFAULT_PASSWORD_THREADS = 2;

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
  const thread: Thread = { worker, job: null };
  let failure: Error | undefined;
  worker.on('message', (m: { key?: Uint8Array; error?: string }) => {
    const job = thread.job!;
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
    const thread = [...threads].find((t) => !t.job) ?? (threads.size < size ? open() : null);
    if (!thread) return;
    thread.job = waiting.shift()!;
    thread.worker.ref();
    thread.worker.postMessage(thread.job.work);
  }
}

/** scrypt on one of the password threads, in the order asked for. */
export function scryptOnThread(password: string, salt: Buffer, keylen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // A copy of the salt alone: a Buffer can be a window on memory shared with others, which would all be sent.
    waiting.push({ work: { password, salt: Uint8Array.from(salt), keylen, options }, resolve, reject });
    next();
  });
}
