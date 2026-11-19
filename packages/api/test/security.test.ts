import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SecretBox, newToken, tokenHash } from '../src/security/crypto.js';
import { hashPassword, passwordProblem, verifyPassword } from '../src/security/password.js';
import { base32Decode, base32Encode, hotp, newTotpSecret, otpauthUri, totp, totpStep, verifyTotp } from '../src/security/totp.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };

describe('passwords', () => {
  it('hashes and verifies, and rejects the wrong password', async () => {
    const h = await hashPassword('correct horse battery staple', FAST);
    expect(h.startsWith('scrypt$1024$8$1$')).toBe(true);
    expect((await verifyPassword('correct horse battery staple', h, FAST)).ok).toBe(true);
    expect((await verifyPassword('correct horse battery stapl', h, FAST)).ok).toBe(false);
    expect(await hashPassword('correct horse battery staple', FAST)).not.toBe(h); // salted
  });

  it('flags hashes made with weaker settings for upgrade', async () => {
    const weak = await hashPassword('correct horse battery staple', { N: 2 ** 9, r: 8, p: 1 });
    expect(await verifyPassword('correct horse battery staple', weak, FAST)).toEqual({ ok: true, needsRehash: true });
  });

  it('refuses weak passwords', () => {
    expect(passwordProblem('short')).toMatch(/at least 12/);
    expect(passwordProblem('aaaaaaaaaaaaaaaa')).toMatch(/repetitive/);
    expect(passwordProblem('ianmunywoki-2026!', 'ianmunywoki@radd.co.ke')).toMatch(/email/);
    expect(passwordProblem('Nairobi rains in November')).toBeNull();
  });

  it('treats garbage stored values as a failed check, not a crash', async () => {
    expect((await verifyPassword('anything goes here', 'bcrypt$whatever', FAST)).ok).toBe(false);
  });
});

describe('TOTP (RFC 6238 test vectors)', () => {
  // RFC 6238 Appendix B, SHA-1 key "12345678901234567890", 8 digits.
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  const vectors: [number, string][] = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];
  it.each(vectors)('at %i seconds the code is %s', (t, code) => {
    expect(totp(secret, t * 1000, { digits: 8 })).toBe(code);
  });

  it('round-trips base32', () => {
    const b = randomBytes(20);
    expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
    expect(newTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
  });

  it('accepts one step of drift, refuses replays and older codes', () => {
    const s = newTotpSecret();
    const now = 1_800_000_000_000;
    const step = totpStep(now);
    const prev = hotp(base32Decode(s), step - 1n);
    expect(verifyTotp(s, totp(s, now), now, null)).toBe(step);
    expect(verifyTotp(s, prev, now, null)).toBe(step - 1n);
    expect(verifyTotp(s, totp(s, now), now, step)).toBeNull(); // replay
    expect(verifyTotp(s, prev, now, step)).toBeNull(); // older than last used
    expect(verifyTotp(s, hotp(base32Decode(s), step - 2n), now, null)).toBeNull(); // too old
    expect(verifyTotp(s, '12345', now, null)).toBeNull();
    expect(verifyTotp(s, 'abcdef', now, null)).toBeNull();
  });

  it('builds an authenticator link', () => {
    expect(otpauthUri('ABC', 'ian@radd.co.ke')).toBe(
      'otpauth://totp/Axyon%3Aian%40radd.co.ke?secret=ABC&issuer=Axyon&algorithm=SHA1&digits=6&period=30',
    );
  });
});

describe('sealing and tokens', () => {
  const box = new SecretBox(randomBytes(32));

  it('seals and opens, bound to its context', () => {
    const sealed = box.seal('JBSWY3DPEHPK3PXP', 'totp:user-1');
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(box.open(sealed, 'totp:user-1')).toBe('JBSWY3DPEHPK3PXP');
    expect(() => box.open(sealed, 'totp:user-2')).toThrow();
    expect(() => new SecretBox(randomBytes(32)).open(sealed, 'totp:user-1')).toThrow();
  });

  it('detects tampering', () => {
    const [v, iv, tag, ct] = box.seal('secret', 'c').split('.');
    const flipped = Buffer.from(ct!, 'base64url');
    flipped[0]! ^= 1;
    expect(() => box.open([v, iv, tag, flipped.toString('base64url')].join('.'), 'c')).toThrow();
  });

  it('makes long random tokens and stores only a hash', () => {
    const t = newToken();
    expect(t.length).toBeGreaterThanOrEqual(43);
    expect(tokenHash(t).length).toBe(32);
    expect(newToken()).not.toBe(t);
  });

  it('refuses a short key', () => {
    expect(() => new SecretBox(randomBytes(16))).toThrow(/32 bytes/);
  });
});
