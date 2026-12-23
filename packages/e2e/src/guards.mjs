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
