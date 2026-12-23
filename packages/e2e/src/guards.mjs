// What the click-through refuses to do, kept apart from the parts that need a build or a browser,
// so that each refusal has a test (test/guards.test.mjs).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const THIS_MACHINE = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The test sign-ins and test data go to this machine and nowhere else: its own name or address, and the port expected. */
export function assertThisMachine(address, port, what) {
  let u;
  try {
    u = new URL(address);
  } catch {
    u = null;
  }
  if (u?.protocol !== 'http:' || !THIS_MACHINE.has(u.hostname) || Number(u.port || 80) !== port) {
    throw new Error(`${what} is “${address}”. The click-through only runs against http://127.0.0.1, localhost or [::1] on port ${port}.`);
  }
}

export const MAX_WORKERS = 8;

/** How many roles are opened at once. None would open no pages and still look like a pass. */
export function workerCount(text) {
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < 1 || n > MAX_WORKERS) throw new Error(`--workers takes a whole number from 1 to ${MAX_WORKERS}, not “${text}”.`);
  return n;
}

/** The run's exit code: a run that opened nothing has checked nothing, so it fails. */
export const exitCodeFor = ({ checks, findings }) => (checks.length === 0 || findings.some((f) => f.kind !== 'Looks wrong') ? 1 : 0);

/** The harness makes throwaway companies with development settings: not something to start on a server. */
export function refuseProduction(env) {
  if (env.NODE_ENV === 'production') throw new Error('NODE_ENV is production here. The click-through is for a development machine only; nothing was started. Unset NODE_ENV to run it.');
}

/** Left in every folder the harness makes, or finds empty. Without it, nothing in a folder is deleted. */
export const MARKER = '.axyon-e2e';

/** Would git offer to commit what is put here? */
function committable(folder) {
  let near = folder;
  while (!existsSync(near)) near = dirname(near);
  const cwd = realpathSync(near);
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  const where = git('rev-parse', '--is-inside-work-tree', '--is-inside-git-dir');
  if (where.error) throw new Error(`git could not be run to check ${folder}: ${where.error.message}`);
  if (where.status !== 0) return false; // not in a repository
  if (where.stdout.trim() !== 'true\nfalse') return true; // inside .git itself
  // The trailing separator lets a rule for a folder match before the folder exists.
  return git('check-ignore', '-q', '--', join(cwd, relative(near, folder)) + sep).status !== 0;
}

/**
 * Takes a folder for the harness's own use (it holds test passwords, and parts of it are deleted):
 * never among files git would commit, and never one that already holds someone else's things.
 */
export function claimFolder(folder, what) {
  const dir = resolve(folder);
  if (committable(dir)) throw new Error(`${what} is ${dir}, inside a git repository and not ignored by it, so test passwords could be committed. Use .axyon-dev/ or a folder outside the repository.`);
  if (existsSync(join(dir, MARKER))) return;
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${what} is ${dir}, which is not empty and was not made by the click-through (it has no ${MARKER} file). Name an empty or new folder; if it is left from an older click-through, delete it.`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, MARKER), 'Made by the Axyon click-through (packages/e2e), which may delete what is in here.\n');
}

/** Deletes one of the harness's sub-folders, only from a folder that carries the marker. */
export function removeOwn(folder, name) {
  if (!existsSync(join(folder, MARKER))) throw new Error(`Not deleting ${join(folder, name)}: ${folder} has no ${MARKER} file.`);
  rmSync(join(folder, name), { recursive: true, force: true });
}
