import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Time-based one-time passwords (RFC 6238), compatible with Google Authenticator, Authy, 1Password and Microsoft Authenticator. */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export interface TotpOptions {
  period?: number;
  digits?: number;
  algorithm?: 'sha1' | 'sha256' | 'sha512';
}

/** A new 160-bit secret, base32-encoded. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function hotp(secret: Buffer, counter: bigint, digits = 6, algorithm: TotpOptions['algorithm'] = 'sha1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const mac = createHmac(algorithm!, secret).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(code).padStart(digits, '0');
}

export function totpStep(nowMs: number, period = 30): bigint {
  return BigInt(Math.floor(nowMs / 1000 / period));
}

export function totp(secretB32: string, nowMs: number, options: TotpOptions = {}): string {
  return hotp(base32Decode(secretB32), totpStep(nowMs, options.period), options.digits, options.algorithm);
}

/**
 * Check a code, allowing one step of clock drift either way. Returns the step that matched so the
 * caller can store it and refuse that code (and anything older) next time. Codes at or before
 * `lastUsedStep` are rejected, which stops a shoulder-surfed code being replayed.
 */
export function verifyTotp(
  secretB32: string,
  code: string,
  nowMs: number,
  lastUsedStep: bigint | null,
  options: TotpOptions = {},
): bigint | null {
  const digits = options.digits ?? 6;
  if (!/^\d+$/.test(code) || code.length !== digits) return null;
  const secret = base32Decode(secretB32);
  const current = totpStep(nowMs, options.period);
  let matched: bigint | null = null;
  for (const step of [current - 1n, current, current + 1n]) {
    const expected = Buffer.from(hotp(secret, step, digits, options.algorithm));
    // Compare every candidate so timing does not reveal which window matched.
    if (timingSafeEqual(expected, Buffer.from(code)) && matched === null) matched = step;
  }
  if (matched === null) return null;
  if (lastUsedStep !== null && matched <= lastUsedStep) return null;
  return matched;
}

export function otpauthUri(secretB32: string, account: string, issuer = 'Axyon'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret: secretB32, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return `otpauth://totp/${label}?${params.toString()}`;
}
