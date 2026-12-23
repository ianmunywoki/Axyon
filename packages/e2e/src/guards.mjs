// What the click-through refuses to do, kept apart from the parts that need a build or a browser,
// so that each refusal has a test (test/guards.test.mjs).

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
