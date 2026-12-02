import { randomBytes } from 'node:crypto';

/**
 * Recovery codes for two-step sign-in: 10 characters from Crockford's base32 alphabet (no I, L, O
 * or U, so nothing can be misread or mistyped as something else), shown as XXXXX-XXXXX. 50 random
 * bits each: a guess at one of a person's 10 codes succeeds about once in 10^14 tries, and wrong
 * guesses lock the account like wrong authenticator codes do.
 */

export const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const RECOVERY_CODE_COUNT = 10;
const LENGTH = 10;
const VALID = /^[0-9A-HJKMNP-TV-Z]{10}$/;

/** One new code, formatted for people: XXXXX-XXXXX. */
export function newRecoveryCode(): string {
  // 32 divides 256, so taking the low 5 bits of each random byte is perfectly uniform.
  const bytes = randomBytes(LENGTH);
  let s = '';
  for (const b of bytes) s += RECOVERY_ALPHABET[b & 31];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** A full set of distinct codes. */
export function newRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes = new Set<string>();
  while (codes.size < count) codes.add(newRecoveryCode());
  return [...codes];
}

/**
 * The canonical form of what someone typed: upper case, without spaces or dashes, with O read as
 * 0 and I or L read as 1. Returns null for anything that can't be a code.
 */
export function normaliseRecoveryCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 40) return null;
  const s = input
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\s\-‐-―−]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  return VALID.test(s) ? s : null;
}
