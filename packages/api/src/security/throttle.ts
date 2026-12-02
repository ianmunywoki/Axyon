import type { ClientAddress } from './client-address.js';

/**
 * Limits on password guesses, kept in memory in each API process, like the other request limits.
 *
 * Every attempt is counted when it arrives, before the slow password check, so a burst sent all at
 * once meets the same limit as one sent slowly. A right password takes its attempt back.
 *
 * Sign-in counts per client address and email (the email as typed, whether or not an account has it,
 * so the answer never shows which addresses have accounts), and per client address. Never per account
 * alone: then a stranger could keep the owner out. An address that can't tell clients apart (see
 * ClientAddress.distinct) gets no limit of its own, since that would be a limit on everyone.
 */

export interface SignInLimits {
  /** Wrong passwords for one email from one address in a window. */
  perAccount: number;
  /** Wrong passwords from one address, for any emails, in a window. */
  perAddress: number;
  /** Wrong passwords at "move to a new phone", per person, in a window. */
  perPersonStepUp: number;
  windowMs: number;
}

export const DEFAULT_SIGN_IN_LIMITS: SignInLimits = { perAccount: 5, perAddress: 50, perPersonStepUp: 5, windowMs: 15 * 60 * 1000 };

/** One attempt, already counted. Wrong password: do nothing, it stays counted. */
export interface Attempt {
  /** Right password: take the attempt back, and forget earlier wrong ones under the same email (or person). */
  passed(): void;
  /** The check didn't happen (an error): take the attempt back. */
  cancel(): void;
}

export interface SignInThrottle {
  /** Count a sign-in attempt now; null when a limit is reached (attempts still being checked count too). */
  begin(client: ClientAddress, email: string): Attempt | null;
  /** Count a password re-check at "move to a new phone" for this person, from this session; null at the limit. */
  beginStepUp(userId: string, sessionId: string): Attempt | null;
  /** This person has had as many wrong re-check passwords as allowed in the current window. */
  stepUpLimitReached(userId: string): boolean;
  /** This session has tried a wrong re-check password in the current window. */
  stepUpTriedBy(sessionId: string): boolean;
}

interface Count {
  start: number;
  n: number;
}

export function signInThrottle(now: () => Date, limits: SignInLimits = DEFAULT_SIGN_IN_LIMITS): SignInThrottle {
  const counts = new Map<string, Count>();
  let writes = 0;

  const live = (key: string, t: number): Count | undefined => {
    const c = counts.get(key);
    if (c && t - c.start < limits.windowMs) return c;
    if (c) counts.delete(key);
    return undefined;
  };

  /** Count one attempt under every key, unless any is already at its limit. */
  function reserve(keys: [key: string, limit: number][], forgetOnPass: string): Attempt | null {
    const t = now().getTime();
    if (keys.some(([key, limit]) => (live(key, t)?.n ?? 0) >= limit)) return null;
    if (counts.size > 10_000 && ++writes % 1000 === 0) for (const [k, v] of counts) if (t - v.start >= limits.windowMs) counts.delete(k);
    const held = keys.map(([key]) => {
      let c = live(key, t);
      if (!c) counts.set(key, (c = { start: t, n: 0 }));
      c.n += 1;
      return [key, c] as const;
    });
    let open = true;
    const giveBack = () => {
      if (!open) return;
      open = false;
      // Only from the same window: a count that has since started again is left alone.
      for (const [key, c] of held) if (counts.get(key) === c && c.n > 0) c.n -= 1;
    };
    return {
      passed() {
        giveBack();
        counts.delete(forgetOnPass);
      },
      cancel: giveBack,
    };
  }

  return {
    begin(client, email) {
      const account = `e:${client.key}:${email.slice(0, 320)}`;
      const keys: [string, number][] = [[account, limits.perAccount]];
      if (client.distinct) keys.push([`a:${client.key}`, limits.perAddress]);
      return reserve(keys, account);
    },
    beginStepUp(userId, sessionId) {
      // The session's own count has no limit of its own: it only says whether this session took part.
      return reserve([[`p:${userId}`, limits.perPersonStepUp], [`s:${sessionId}`, Number.MAX_SAFE_INTEGER]], `p:${userId}`);
    },
    stepUpLimitReached(userId) {
      return (live(`p:${userId}`, now().getTime())?.n ?? 0) >= limits.perPersonStepUp;
    },
    stepUpTriedBy(sessionId) {
      return (live(`s:${sessionId}`, now().getTime())?.n ?? 0) > 0;
    },
  };
}
