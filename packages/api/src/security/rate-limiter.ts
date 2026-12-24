/** Keys one limiter remembers at once: about 20 MB. */
export const MAX_LIMITER_KEYS = 100_000;
const WINDOW_MS = 60_000;

export interface RateLimiter {
  /** Count one request under this key: false once it has had `limit` in its minute. */
  allow(key: string, limit: number): boolean;
  /** How many keys are kept (for tests and monitoring). */
  size(): number;
}

interface Hit { start: number; n: number }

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
  // Both in the order they were put in. A count is put in when its minute starts, so the first is the oldest.
  const counting = new Map<string, Hit>();
  const limited = new Map<string, Hit>();
  let lastSweep = -Infinity;
  const over = (h: Hit, t: number) => t - h.start > WINDOW_MS;

  /** Make room for one more key. False when every place is held by a key at its limit. */
  function room(t: number): boolean {
    // The expired ones at the front go first: each key is dropped once, so this costs nothing over time.
    for (const [k, h] of counting) {
      if (!over(h, t)) break;
      counting.delete(k);
    }
    // Those at their limit are in the order they reached it, so all are looked at: at most once a second.
    if (limited.size > 0 && t - lastSweep >= 1000) {
      lastSweep = t;
      for (const [k, h] of limited) if (over(h, t)) limited.delete(k);
    }
    if (counting.size + limited.size < maxKeys) return true;
    const oldest = counting.keys().next();
    if (oldest.done) return false;
    counting.delete(oldest.value);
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
        counting.delete(key);
        h = undefined;
      }
      if (!h) {
        if (!room(t)) return false;
        h = { start: t, n: 0 };
        counting.set(key, h);
      }
      h.n += 1;
      if (h.n >= limit) {
        counting.delete(key);
        limited.set(key, h);
      }
      return true;
    },
    size: () => counting.size + limited.size,
  };
}
