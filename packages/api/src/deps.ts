import { randomUUID } from 'node:crypto';
import type { Database } from './db.js';
import type { SecretBox } from './security/crypto.js';
import { DEFAULT_PARAMS, type HashParams } from './security/password.js';

export interface Deps {
  db: Database;
  box: SecretBox;
  now: () => Date;
  newId: () => string;
  passwordParams: HashParams;
  session: {
    /** Absolute lifetime of a session. */
    maxAgeMs: number;
    /** A session unused for this long ends. */
    idleMs: number;
    /** Send the cookie only over HTTPS. Off only for local development. */
    secureCookie: boolean;
  };
  lockout: { maxAttempts: number; lockMs: number };
}

export function defaultDeps(db: Database, box: SecretBox, overrides: Partial<Deps> = {}): Deps {
  return {
    db,
    box,
    now: () => new Date(),
    newId: randomUUID,
    passwordParams: DEFAULT_PARAMS,
    session: { maxAgeMs: 12 * 60 * 60 * 1000, idleMs: 60 * 60 * 1000, secureCookie: true },
    lockout: { maxAttempts: 5, lockMs: 15 * 60 * 1000 },
    ...overrides,
  };
}
