/**
 * What this browser keeps for a signed-in person, and letting it go when the session ends.
 *
 * A session ends three ways: the person presses "Sign out" (in this tab or another), the API
 * answers that the session is gone (idle for an hour, 12 hours old, ended from another device), or
 * a second step is still owed. Each tab drops what it holds in memory for the command bar, and
 * this computer's storage loses the command bar's recents. Unfinished drafts are dropped only at
 * "Sign out": a session that simply ran out should not throw away what someone was typing.
 *
 * Tabs tell each other through a storage event, which every browser delivers to the other tabs
 * of the same site (and never to the tab that wrote it).
 */

export type SessionEnd = 'ended' | 'signed-out';

/** Storage keys cleared when the session ends in any way. */
const ON_END = ['axyon.recent.'];
/** Also cleared at "Sign out". */
const ON_SIGN_OUT = ['axyon.draft.'];
const SIGNAL = 'axyon.session.signal';

/** API answers that mean there is no full session any more (not a wrong password or code). */
const ENDED_CODES = new Set(['UNAUTHENTICATED', 'MFA_REQUIRED', 'SIGNED_OUT']);

export function endsSession(status: number, code: string): boolean {
  return status === 401 && ENDED_CODES.has(code);
}

/** Which of these storage keys go when a session ends this way. */
export function keysToClear(keys: readonly string[], why: SessionEnd): string[] {
  const prefixes = why === 'signed-out' ? [...ON_END, ...ON_SIGN_OUT] : ON_END;
  return keys.filter((k) => prefixes.some((p) => k.startsWith(p)));
}

type Listener = (why: SessionEnd, elsewhere: boolean) => void;
const listeners = new Set<Listener>();

/**
 * Run `fn` whenever the session ends, in this tab or (`elsewhere`) another one. Returns a
 * function to stop.
 */
export function onSessionEnd(fn: Listener): () => void {
  listen();
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function notify(why: SessionEnd, elsewhere: boolean) {
  for (const fn of [...listeners]) {
    try {
      fn(why, elsewhere);
    } catch {
      /* one listener failing must not stop the others */
    }
  }
}

function clearStorage(why: SessionEnd) {
  try {
    for (const k of keysToClear(Object.keys(localStorage), why)) localStorage.removeItem(k);
  } catch {
    /* storage blocked */
  }
}

let listening = false;
function listen() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('storage', (e) => {
    if (e.key !== SIGNAL || !e.newValue) return;
    try {
      const { why } = JSON.parse(e.newValue) as { why?: unknown };
      if (why === 'ended' || why === 'signed-out') notify(why, true);
    } catch {
      /* not ours */
    }
  });
}

/** The session is over: clear what this computer keeps for it, here and in every other tab. */
export function endSession(why: SessionEnd) {
  if (typeof window === 'undefined') return;
  clearStorage(why);
  notify(why, false);
  try {
    // Written and removed at once: the other tabs see the change, nothing is left behind.
    localStorage.setItem(SIGNAL, JSON.stringify({ why, at: Date.now() }));
    localStorage.removeItem(SIGNAL);
  } catch {
    /* storage blocked: other tabs find out at their next request */
  }
}
