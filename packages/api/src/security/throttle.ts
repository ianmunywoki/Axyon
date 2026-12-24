import { createHash } from 'node:crypto';
import { busy } from '../errors.js';
import type { ClientAddress } from './client-address.js';
import { DEFAULT_PASSWORD_THREADS } from './password-pool.js';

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
 *
 * Memory is bounded (Fable v6 L4): emails are kept only as a short hash, and the number of counts
 * has a ceiling. Past `maxEntries`, new counts are refused for clients that share an address; past
 * twice that, for everyone. Refused means "try again later", never "let through uncounted".
 *
 * Password checks in flight (running or waiting) are capped for the whole process (Fable v6 L3): each
 * one is a slow, memory-hard hash, and only a few run at a time (password-pool.ts). The cap is what
 * drains in two or three seconds. One network may have two of them, and the last few places are kept
 * for networks someone has lately been signed in from, so neither one address nor a few can hold the
 * whole queue and keep the owner out (review of 2529817, M2).
 *
 * The kept places go by the network alone, never by the email typed. Going by both would answer
 * "busy" for one email and "wrong password" for another, and so show which has an account to anyone
 * on the same network (an office, or a phone company that puts many customers behind one address).
 */

export interface SignInLimits {
  /** Wrong passwords for one email from one address in a window. */
  perAccount: number;
  /** Wrong passwords from one address, for any emails, in a window. */
  perAddress: number;
  /** The same from one IPv6 /56, which holds 256 of those addresses. (An IPv4 network here is one address.) */
  perNetwork: number;
  /**
   * Wrong passwords when a signed-in person is asked for theirs again ("move to a new phone",
   * changing the password), per person, in a window. One budget for both, so a stolen session
   * gets no more guesses by switching between them.
   */
  perPersonStepUp: number;
  windowMs: number;
  /** Counts kept before new ones from shared addresses are refused; twice this, from anyone. */
  maxEntries: number;
  /** Password checks (slow hashes) running or waiting at once in this process. */
  passwordChecksInFlight: number;
  /** Of those, how many are kept for networks someone has lately been signed in from. */
  passwordChecksKept: number;
  /** Of those, how many one network may have. */
  passwordChecksPerNetwork: number;
}

/** Networks remembered as signed in from, and for how long after the last request. In memory only. */
const KNOWN_NETWORKS = 10_000;
const KNOWN_FOR_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Four places for each password thread. Eight checks at production strength took 2.3 s on two
 * threads and two processors, so whoever takes the last place waits about that long. (Changing a
 * password is two hashes in one place; only a signed-in person can ask for it.)
 */
export const signInLimits = (threads: number): SignInLimits => ({
  ...DEFAULT_SIGN_IN_LIMITS,
  passwordChecksInFlight: 4 * threads,
  passwordChecksKept: threads,
});

export const DEFAULT_SIGN_IN_LIMITS: SignInLimits = {
  perAccount: 5,
  perAddress: 50,
  perNetwork: 200,
  perPersonStepUp: 5,
  windowMs: 15 * 60 * 1000,
  maxEntries: 100_000,
  passwordChecksInFlight: 4 * DEFAULT_PASSWORD_THREADS,
  passwordChecksKept: DEFAULT_PASSWORD_THREADS,
  passwordChecksPerNetwork: 2,
};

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
  /** Count a password re-check (moving to a new phone, changing the password) for this person, from this session; null at the limit. */
  beginStepUp(userId: string, sessionId: string): Attempt | null;
  /** This person has had as many wrong re-check passwords as allowed in the current window. */
  stepUpLimitReached(userId: string): boolean;
  /** This session has tried a wrong re-check password in the current window. */
  stepUpTriedBy(sessionId: string): boolean;
  /**
   * Take one of the process's password-check slots for this client; returns its release, or null when
   * its network has its share or no place is left for it. `trusted`: someone fully
   * signed in asks, whose company is no newcomer (mayKeepPlaces in services/auth.ts).
   */
  passwordCheckSlot(client: ClientAddress, trusted?: boolean): (() => void) | null;
  /** Its network was noted in the last hour (or never can be), so there is nothing to look up. */
  notedLately(client: ClientAddress): boolean;
  /** Someone fully signed in, whose company is no newcomer, made a request from here: its network may use the kept places. */
  signedInFrom(client: ClientAddress): void;
  /** How many counts are kept (for tests and monitoring). */
  size(): number;
}

interface Count {
  start: number;
  n: number;
}

/** A fixed-length stand-in for an email in a key: whatever was typed, the key stays small. */
const emailKey = (email: string) => createHash('sha256').update(email).digest('base64url').slice(0, 22);

export function signInThrottle(now: () => Date, limits: SignInLimits = DEFAULT_SIGN_IN_LIMITS): SignInThrottle {
  const counts = new Map<string, Count>();
  let writes = 0;
  let lastFullSweep = -Infinity;
  let checksInFlight = 0;
  const checksFrom = new Map<string, number>();
  const known = new Map<string, number>();
  /** The places anyone may take; at least one, however few there are. */
  const open = Math.max(1, limits.passwordChecksInFlight - limits.passwordChecksKept);

  const live = (key: string, t: number): Count | undefined => {
    const c = counts.get(key);
    if (c && t - c.start < limits.windowMs) return c;
    if (c) counts.delete(key);
    return undefined;
  };

  const sweep = (t: number) => {
    for (const [k, v] of counts) if (t - v.start >= limits.windowMs) counts.delete(k);
  };

  /** Whether `fresh` new counts fit under the ceiling that applies (shared addresses meet the lower one). */
  function room(fresh: number, shared: boolean, t: number): boolean {
    const ceiling = shared ? limits.maxEntries : 2 * limits.maxEntries;
    if (counts.size + fresh <= ceiling) return true;
    // Full: drop expired counts, at most once a second so a flood can't make every request sweep.
    if (t - lastFullSweep >= 1000) {
      lastFullSweep = t;
      sweep(t);
    }
    return counts.size + fresh <= ceiling;
  }

  /** Count one attempt under every key, unless any is already at its limit or there's no room for its new keys. */
  function reserve(keys: [key: string, limit: number][], forgetOnPass: string, shared: boolean): Attempt | null {
    const t = now().getTime();
    if (keys.some(([key, limit]) => (live(key, t)?.n ?? 0) >= limit)) return null;
    if (counts.size > 10_000 && ++writes % 1000 === 0) sweep(t);
    const fresh = keys.filter(([key]) => !counts.has(key)).length;
    if (fresh > 0 && !room(fresh, shared, t)) return null;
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

  const notedLately = (client: ClientAddress) => !client.distinct || now().getTime() - (known.get(client.network) ?? -Infinity) < 3_600_000;

  return {
    begin(client, email) {
      const account = `e:${client.key}:${emailKey(email)}`;
      const keys: [string, number][] = [[account, limits.perAccount]];
      if (client.distinct) keys.push([`a:${client.key}`, limits.perAddress]);
      if (client.distinct && client.network !== client.key) keys.push([`n:${client.network}`, limits.perNetwork]);
      return reserve(keys, account, !client.distinct);
    },
    beginStepUp(userId, sessionId) {
      // The session's own count has no limit of its own: it only says whether this session took part.
      // Only signed-in people get here, so these never count as from a shared address.
      return reserve([[`p:${userId}`, limits.perPersonStepUp], [`s:${sessionId}`, Number.MAX_SAFE_INTEGER]], `p:${userId}`, false);
    },
    stepUpLimitReached(userId) {
      return (live(`p:${userId}`, now().getTime())?.n ?? 0) >= limits.perPersonStepUp;
    },
    stepUpTriedBy(sessionId) {
      return (live(`s:${sessionId}`, now().getTime())?.n ?? 0) > 0;
    },
    passwordCheckSlot(client, trusted = false) {
      const isKnown = trusted || (client.distinct && now().getTime() - (known.get(client.network) ?? -Infinity) < KNOWN_FOR_MS);
      if (checksInFlight >= (isKnown ? limits.passwordChecksInFlight : open)) return null;
      // An address that can't tell clients apart gets no share of its own: that would be a limit on everyone.
      const network = client.distinct ? client.network : null;
      const mine = network === null ? 0 : (checksFrom.get(network) ?? 0);
      if (mine >= limits.passwordChecksPerNetwork) return null;
      checksInFlight += 1;
      if (network !== null) checksFrom.set(network, mine + 1);
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        checksInFlight -= 1;
        if (network === null) return;
        const left = checksFrom.get(network)! - 1;
        if (left > 0) checksFrom.set(network, left);
        else checksFrom.delete(network);
      };
    },
    notedLately,
    signedInFrom(client) {
      // Written down at most once an hour.
      if (notedLately(client)) return;
      const t = now().getTime();
      known.delete(client.network);
      if (known.size >= KNOWN_NETWORKS) known.delete(known.keys().next().value!);
      known.set(client.network, t);
    },
    size: () => counts.size,
  };
}

/**
 * Take a password-check slot for slow password work (checking or hashing a password), or answer
 * "busy" when there is none for this client. Asked before anything is looked up, so the answer is the
 * same whatever email was typed. Call the result when the work is done.
 */
export function takePasswordCheckSlot(throttle: SignInThrottle, client: ClientAddress, trusted = false): () => void {
  const release = throttle.passwordCheckSlot(client, trusted);
  if (!release) throw busy();
  return release;
}
