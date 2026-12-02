import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

/**
 * Sealing small secrets (TOTP seeds, later: API keys for connectors) with AES-256-GCM.
 * The key lives in the API's environment (AXYON_SECRET_KEY), never in the database, so a
 * database dump alone does not reveal MFA seeds.
 *
 * Format: v1.<iv b64url>.<tag b64url>.<ciphertext b64url>
 * `context` is bound as additional authenticated data, so a sealed value copied to another
 * user's row will not open.
 */

export class SecretBox {
  private readonly key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('AXYON_SECRET_KEY must be 32 bytes (base64-encoded)');
    this.key = key;
  }

  static fromBase64(value: string | undefined): SecretBox {
    if (!value) throw new Error('AXYON_SECRET_KEY is not set');
    return new SecretBox(Buffer.from(value, 'base64'));
  }

  seal(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(context));
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
  }

  /**
   * A keyed fingerprint (HMAC-SHA256 under a key derived for `purpose`), for values like phone
   * numbers that must be matched without being stored, and that are too guessable for a plain hash.
   */
  mac(purpose: string, value: string): Buffer {
    const sub = createHmac('sha256', this.key).update(`axyon:${purpose}`).digest();
    return createHmac('sha256', sub).update(value).digest();
  }

  open(sealed: string, context: string): string {
    const [v, iv, tag, ct] = sealed.split('.');
    if (v !== 'v1' || !iv || !tag || ct === undefined) throw new Error('Unrecognised sealed value');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  }
}

/** Session tokens: 256 random bits. Only the SHA-256 hash is stored. */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}
