import { randomBytes, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { scryptOnThread } from './password-pool.js';

/**
 * Password hashing with scrypt (memory-hard, built into Node, no native add-ons).
 * Stored format: scrypt$<N>$<r>$<p>$<salt b64>$<hash b64>, so parameters can be raised later
 * and old hashes still verify (and get upgraded on next sign-in).
 */

const scrypt = (password: string, salt: Buffer, keylen: number, options: ScryptOptions) => scryptOnThread(password.normalize('NFKC'), salt, keylen, options);

export interface HashParams {
  N: number;
  r: number;
  p: number;
}

/** OWASP-recommended minimum for scrypt: N=2^17, r=8, p=1 (about 128 MB). */
export const DEFAULT_PARAMS: HashParams = { N: 2 ** 17, r: 8, p: 1 };
const KEY_LEN = 32;

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

/** Fewest different characters a password may have. */
export const MIN_DISTINCT_CHARACTERS = 5;

export type PasswordRule = 'missing' | 'too_short' | 'too_long' | 'repetitive' | 'has_email_name';

/**
 * Which password rule a password breaks, if any: the rules for signing up, joining a team and
 * changing a password. The web app shows the same rules as people type (packages/web/lib/passwordRules.ts).
 */
export function brokenPasswordRule(password: unknown, email?: string): PasswordRule | null {
  if (typeof password !== 'string') return 'missing';
  if (password.length < MIN_PASSWORD_LENGTH) return 'too_short';
  if (password.length > MAX_PASSWORD_LENGTH) return 'too_long';
  if (new Set(password).size < MIN_DISTINCT_CHARACTERS) return 'repetitive';
  if (email && password.toLowerCase().includes(email.split('@')[0]!.toLowerCase())) return 'has_email_name';
  return null;
}

const RULE_MESSAGES: Record<PasswordRule, string> = {
  missing: 'Enter a password',
  too_short: `Use at least ${MIN_PASSWORD_LENGTH} characters`,
  too_long: `Use at most ${MAX_PASSWORD_LENGTH} characters`,
  repetitive: 'Use a less repetitive password',
  has_email_name: 'Do not include your email name in your password',
};

export function passwordProblem(password: string, email?: string): string | null {
  const rule = brokenPasswordRule(password, email);
  return rule ? RULE_MESSAGES[rule] : null;
}

export async function hashPassword(password: string, params: HashParams = DEFAULT_PARAMS): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LEN, { ...params, maxmem: 256 * params.N * params.r });
  return ['scrypt', params.N, params.r, params.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export interface VerifyResult {
  ok: boolean;
  /** True when the hash used weaker parameters than today's; re-hash after a successful sign-in. */
  needsRehash: boolean;
}

export async function verifyPassword(password: string, stored: string, current: HashParams = DEFAULT_PARAMS): Promise<VerifyResult> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return { ok: false, needsRehash: false };
  const [N, r, p] = parts.slice(1, 4).map(Number) as [number, number, number];
  const salt = Buffer.from(parts[4]!, 'base64');
  const expected = Buffer.from(parts[5]!, 'base64');
  const actual = await scrypt(password, salt, expected.length, { N, r, p, maxmem: 256 * N * r });
  const ok = actual.length === expected.length && timingSafeEqual(actual, expected);
  return { ok, needsRehash: ok && (N < current.N || r < current.r || p < current.p) };
}

const dummySalt = randomBytes(16);
const dummyKey = randomBytes(KEY_LEN);
/**
 * Spend the same time as a real check when the email is unknown, so timing does not reveal accounts:
 * one hash and one comparison, the first time too.
 */
export async function burnPasswordCheck(password: string, params: HashParams = DEFAULT_PARAMS): Promise<void> {
  timingSafeEqual(await scrypt(password, dummySalt, KEY_LEN, { ...params, maxmem: 256 * params.N * params.r }), dummyKey);
}
