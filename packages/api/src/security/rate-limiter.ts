/** Keys one limiter remembers at once: about 20 MB, or 40 when every key is a long link name. */
export const MAX_LIMITER_KEYS = 100_000;
const WINDOW_MS = 60_000;

export interface RateLimiter {
  /** Count one request under this key: false once it has had `limit` in its minute. */
  allow(key: string, limit: number): boolean;
  /** Whether this key has reached its limit in the minute under way. Counts nothing. */
  full(key: string): boolean;
  /** How many keys are kept (for tests and monitoring). */
  size(): number;
}

interface Hit { key: string; start: number; n: number; older: Hit | null; newer: Hit | null }

/**
 * At most `limit` requests a minute for each key, in memory, for at most `maxKeys` keys.
 *
 * When every place is taken by a live key, a new key takes the place of the oldest one that is still
 * under its limit. A key that has reached its limit is kept apart and never gives up its place before
 * its minute is over, so a flood of new addresses can't free one that is already held back. Only when
 * every place is held by such keys is a new key refused.
 *
 * The trade: during a flood that large, someone still under their limit may have their count
 * forgotten and start again at one. The other choice, refusing every new key once full, would let
 * the flood lock out every visitor who came after it.
 */
export function rateLimiter(now: () => Date, maxKeys = MAX_LIMITER_KEYS): RateLimiter {
  // Oldest first: a count joins the end when its minute starts. Kept as a chain of its own, because taking
  // the first key of a Map walks over every place freed before it, which made each new key of a flood
  // cost some 150 times the normal work (review of 2529817, M1).
  const counting = new Map<string, Hit>();
  let oldest: Hit | null = null;
  let newest: Hit | null = null;
  const limited = new Map<string, Hit>();
  let lastSweep = -Infinity;
  const over = (h: Hit, t: number) => t - h.start > WINDOW_MS;

  function join(h: Hit): void {
    h.older = newest;
    if (newest) newest.newer = h;
    else oldest = h;
    newest = h;
    counting.set(h.key, h);
  }
  function leave(h: Hit): void {
    if (h.older) h.older.newer = h.newer;
    else oldest = h.newer;
    if (h.newer) h.newer.older = h.older;
    else newest = h.older;
    h.older = h.newer = null;
    counting.delete(h.key);
  }

  /** Make room for one more key. False when every place is held by a key at its limit. */
  function room(t: number): boolean {
    // The expired ones at the front go first: each key is dropped once, so this costs nothing over time.
    while (oldest && over(oldest, t)) leave(oldest);
    // Those at their limit are in the order they reached it, so all are looked at: at most once a second.
    if (limited.size > 0 && t - lastSweep >= 1000) {
      lastSweep = t;
      for (const [k, h] of limited) if (over(h, t)) limited.delete(k);
    }
    if (counting.size + limited.size < maxKeys) return true;
    if (!oldest) return false;
    leave(oldest);
    return true;
  }

  return {
    allow(key, limit) {
      const t = now().getTime();
      const held = limited.get(key);
      if (held) {
        if (!over(held, t)) return false;
        limited.delete(key);
      }
      let h = counting.get(key);
      if (h && over(h, t)) {
        leave(h);
        h = undefined;
      }
      if (!h) {
        if (!room(t)) return false;
        h = { key, start: t, n: 0, older: null, newer: null };
        join(h);
      }
      h.n += 1;
      if (h.n >= limit) {
        leave(h);
        limited.set(key, h);
      }
      return true;
    },
    full(key) {
      const held = limited.get(key);
      return held !== undefined && !over(held, now().getTime());
    },
    size: () => counting.size + limited.size,
  };
}
