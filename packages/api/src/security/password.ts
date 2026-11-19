import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Password hashing with scrypt (memory-hard, built into Node, no native add-ons).
 * Stored format: scrypt$<N>$<r>$<p>$<salt b64>$<hash b64>, so parameters can be raised later
 * and old hashes still verify (and get upgraded on next sign-in).
 */

const scrypt = (password: string, salt: Buffer, keylen: number, options: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCb(password.normalize('NFKC'), salt, keylen, options, (err, key) => (err ? reject(err) : resolve(key))),
  );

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

export function passwordProblem(password: string, email?: string): string | null {
  if (typeof password !== 'string') return 'Enter a password';
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Use at most ${MAX_PASSWORD_LENGTH} characters`;
  if (new Set(password).size < 5) return 'Use a less repetitive password';
  if (email && password.toLowerCase().includes(email.split('@')[0]!.toLowerCase())) {
    return 'Do not include your email name in your password';
  }
  return null;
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

let dummy: Promise<string> | undefined;
/** Spend the same time as a real check when the email is unknown, so timing does not reveal accounts. */
export async function burnPasswordCheck(password: string, params: HashParams = DEFAULT_PARAMS): Promise<void> {
  dummy ??= hashPassword('axyon-timing-equaliser', params);
  await verifyPassword(password, await dummy, params);
}
