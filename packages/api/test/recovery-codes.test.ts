import { createHash, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase, type Database } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { clientAddress, fastifyTrustProxy, parseTrustProxy, trustProxyWarning } from '../src/security/client-address.js';
import { SecretBox } from '../src/security/crypto.js';
import { newRecoveryCode, newRecoveryCodes, normaliseRecoveryCode, RECOVERY_ALPHABET } from '../src/security/recovery.js';
import { totp } from '../src/security/totp.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const PASSWORD = 'Nairobi rains in November';
const SHAPE = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/;
const MINUTE = 60;
let nowMs = Date.parse('2026-12-02T08:00:00Z');
const tick = (seconds: number) => (nowMs += seconds * 1000);
/** The authenticator's next code: a code already accepted can't be used again, so move to the next 30 seconds. */
const nextCode = (secret: string) => {
  tick(30);
  return totp(secret, nowMs);
};

let pg: PGlite;
let app: FastifyInstance;
let box: SecretBox;
let db: Database;
/** Another app on the same database, as deployed with AXYON_TRUST_PROXY set to `trustProxy`. */
const appTrusting = async (trustProxy: string) => {
  const other = buildApp(defaultDeps(db, box, { now: () => new Date(nowMs), passwordParams: FAST }), { trustProxy });
  await other.ready();
  return other;
};

// Lets a test hold one request between two of its database transactions (see the H1 test).
let gate: { left: number; reached: () => void; released: Promise<void> } | null = null;
function holdNthDatabaseRun(n: number) {
  let reached!: () => void;
  let release!: () => void;
  const atGate = new Promise<void>((r) => (reached = r));
  gate = { left: n, reached, released: new Promise<void>((r) => (release = r)) };
  return {
    atGate,
    release: () => {
      gate = null;
      release();
    },
  };
}

/** A client that keeps its session cookie, like a browser, from one network address. */
class Client {
  cookie?: string;
  /**
   * `ip` is the address the API sees the connection come from (by default the web server's, as
   * behind the Next.js rewrite); `via` another app (e.g. one that trusts a proxy); `forwardedFor`
   * an X-Forwarded-For header, as a proxy in front would send.
   */
  constructor(readonly ip = '127.0.0.1', readonly via?: FastifyInstance, readonly forwardedFor?: string) {}
  async req(method: 'GET' | 'POST', url: string, body?: unknown) {
    const res = await (this.via ?? app).inject({
      method,
      url,
      remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: {
        ...(this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {}),
        ...(this.forwardedFor ? { 'x-forwarded-for': this.forwardedFor } : {}),
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Safari/605',
      },
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.body ? res.json() : undefined, raw: res.body };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
}

/** Sign up and finish two-step setup. Returns the fully signed-in client and the codes shown at setup. */
async function enrol(email: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName: `${email.split('@')[0]} Ltd`, plan: 'business', ownerName: 'Test Person', email, password: PASSWORD });
  expect(signup.status).toBe(201);
  expect((await c.post('/v1/auth/login', { email, password: PASSWORD })).body).toEqual({ next: 'mfa_setup' });
  const setup = await c.post('/v1/auth/mfa/setup');
  const verify = await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  expect(verify.status).toBe(200);
  return { client: c, email, secret: setup.body.secret as string, userId: signup.body.userId as string, codes: verify.body.recoveryCodes as string[] };
}

/** A new browser that has passed the password step only. */
async function passwordOnly(email: string, ip?: string) {
  const c = new Client(ip);
  expect((await c.post('/v1/auth/login', { email, password: PASSWORD })).body).toEqual({ next: 'mfa' });
  return c;
}

/** A new browser, fully signed in with the authenticator. */
async function signedIn(email: string, secret: string) {
  const c = await passwordOnly(email);
  expect((await c.post('/v1/auth/mfa/verify', { code: nextCode(secret) })).status).toBe(200);
  return c;
}

/** Plant a known (obviously fake) code for a person, stored exactly as the API stores codes. */
async function plant(userId: string, code: string) {
  const fingerprint = box.mac('recovery_code', `${userId}:${normaliseRecoveryCode(code)}`);
  await pg.query(`insert into recovery_codes (user_id, code_hash, created_at) values ($1, $2, $3)`, [userId, fingerprint, new Date(nowMs).toISOString()]);
}

const auditFor = async (userId: string) =>
  (await pg.query<{ action: string; detail: Record<string, unknown>; ip: string | null; user_agent: string | null }>(
    `select action, detail, ip, user_agent from user_audit_log where user_id = $1 order by id`,
    [userId],
  )).rows;

const credentials = async (userId: string) =>
  (await pg.query<{ locked_until: Date | null; second_step_failures: number; lock_count: number; totp_pending_secret: string | null }>(
    `select locked_until, second_step_failures, lock_count, totp_pending_secret from user_credentials where user_id = $1`,
    [userId],
  )).rows[0]!;

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  box = new SecretBox(randomBytes(32));
  const base = pgliteDatabase(pg);
  db = {
    run: async (role, ctx, fn) => {
      if (gate && --gate.left === 0) {
        gate.reached();
        await gate.released;
      }
      return base.run(role, ctx, fn);
    },
  };
  app = buildApp(defaultDeps(db, box, { now: () => new Date(nowMs), passwordParams: FAST }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('recovery code format', () => {
  it('makes 10-character codes from the Crockford alphabet, shown as XXXXX-XXXXX', () => {
    expect(RECOVERY_ALPHABET).toHaveLength(32);
    expect(RECOVERY_ALPHABET).not.toMatch(/[ILOU]/);
    const set = newRecoveryCodes();
    expect(set).toHaveLength(10);
    expect(new Set(set).size).toBe(10);
    for (const c of set) {
      expect(c).toMatch(SHAPE);
      expect(normaliseRecoveryCode(c)).toBe(c.replace('-', ''));
    }
    // Every symbol turns up; none outside the alphabet ever does.
    const seen = new Set(Array.from({ length: 400 }, newRecoveryCode).join('').replace(/-/g, ''));
    expect([...seen].sort().join('')).toBe(RECOVERY_ALPHABET);
  });

  it('reads what people type: any case, spaces or dashes, O as 0, I and L as 1', () => {
    expect(normaliseRecoveryCode('a0b1c-d0e1f')).toBe('A0B1CD0E1F');
    expect(normaliseRecoveryCode(' A0B1C D0E1F ')).toBe('A0B1CD0E1F');
    expect(normaliseRecoveryCode('A0B1CD0E1F')).toBe('A0B1CD0E1F');
    expect(normaliseRecoveryCode('aob1c-dOelf')).toBe('A0B1CD0E1F');
    expect(normaliseRecoveryCode('AOBIC–DOELF')).toBe('A0B1CD0E1F'); // en dash, as phones like to type
    expect(normaliseRecoveryCode('a-0-b-1-c-d-0-e-1-f')).toBe('A0B1CD0E1F');
  });

  it('refuses anything that cannot be a code', () => {
    for (const bad of ['', 'A0B1C-D0E1', 'A0B1C-D0E1FF', 'A0B1C-D0E1U', 'A0B1C_D0E1F', '123456', 'A0B1C-D0E1F'.repeat(5), null, undefined, 1234567890, ['A0B1C-D0E1F'], { code: 'A0B1C-D0E1F' }]) {
      expect(normaliseRecoveryCode(bad)).toBeNull();
    }
  });
});

describe('recovery codes', () => {
  let ian: Awaited<ReturnType<typeof enrol>>;

  beforeAll(async () => {
    ian = await enrol('ian@recovery.example');
  });

  it('makes 10 codes when two-step setup finishes, and shows them only that once', async () => {
    expect(ian.codes).toHaveLength(10);
    expect(new Set(ian.codes).size).toBe(10);
    for (const c of ian.codes) expect(c).toMatch(SHAPE);

    // Stored only as keyed fingerprints: not the code, not a plain hash of it.
    const { rows } = await pg.query<{ code_hash: Uint8Array; used_at: Date | null }>(`select code_hash, used_at from recovery_codes where user_id = $1`, [ian.userId]);
    expect(rows).toHaveLength(10);
    const stored = rows.map((r) => Buffer.from(r.code_hash).toString('hex'));
    for (const c of ian.codes) {
      const n = normaliseRecoveryCode(c)!;
      expect(stored).not.toContain(createHash('sha256').update(n).digest('hex'));
      expect(stored).toContain(box.mac('recovery_code', `${ian.userId}:${n}`).toString('hex'));
    }
    const dump = JSON.stringify((await pg.query(`select * from recovery_codes`)).rows);
    for (const c of ian.codes) {
      expect(dump).not.toContain(c);
      expect(dump).not.toContain(c.replace('-', ''));
    }

    // A later sign-in with the authenticator doesn't show them again, and neither does the count.
    const later = await passwordOnly(ian.email);
    expect((await later.post('/v1/auth/mfa/verify', { code: nextCode(ian.secret) })).body).toEqual({ next: 'done' });
    const status = await later.get('/v1/me/recovery-codes');
    expect(Object.keys(status.body).sort()).toEqual(['createdAt', 'remaining', 'total']);
    for (const c of ian.codes) expect(status.raw).not.toContain(c);
  });

  it('counts unused codes and says when they were made, without writing to the audit log', async () => {
    const before = (await auditFor(ian.userId)).length;
    for (let i = 0; i < 5; i++) {
      const status = await ian.client.get('/v1/me/recovery-codes');
      expect(status.body).toEqual({ remaining: 10, total: 10, createdAt: '2026-12-02T08:00:00.000Z' });
    }
    expect((await auditFor(ian.userId)).length).toBe(before);
  });

  it('signs in with a recovery code instead of the authenticator, and records how', async () => {
    const c = await passwordOnly(ian.email);
    expect((await c.get('/v1/me')).body.error.code).toBe('MFA_REQUIRED');
    const before = c.cookie;

    const res = await c.post('/v1/auth/mfa/recovery-code', { code: ian.codes[0] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ next: 'done', recoveryCodesLeft: 9 });
    expect(c.cookie).not.toBe(before); // session replaced, as with the authenticator
    expect((await c.get('/v1/me')).status).toBe(200);
    expect((await c.get('/v1/me/recovery-codes')).body).toMatchObject({ remaining: 9, total: 10 });
    const sessions = (await c.get('/v1/me/sessions')).body as { current: boolean; secondStep: string; secondStepAt: string }[];
    expect(sessions.find((s) => s.current)).toMatchObject({ secondStep: 'recovery_code', secondStepAt: new Date(nowMs).toISOString() });

    const stale = new Client();
    stale.cookie = before;
    expect((await stale.get('/v1/me')).status).toBe(401);
  });

  it('ends every other session on a recovery sign-in: someone using one has usually lost a device', async () => {
    const other = await signedIn(ian.email, ian.secret);
    const half = await passwordOnly(ian.email);
    expect((await other.get('/v1/me')).status).toBe(200);

    const c = await passwordOnly(ian.email);
    const res = await c.post('/v1/auth/mfa/recovery-code', { code: ian.codes[1] });
    expect(res.body.signedOutOthers).toBeGreaterThanOrEqual(2);
    expect((await other.get('/v1/me')).status).toBe(401);
    expect((await half.post('/v1/auth/mfa/verify', { code: nextCode(ian.secret) })).status).toBe(401);
    expect((await c.get('/v1/me')).status).toBe(200);
    expect((await ian.client.get('/v1/me')).status).toBe(401); // the session from setup too
    expect((await auditFor(ian.userId)).filter((e) => e.action === 'mfa.recovery_code_used').at(-1)!.detail).toMatchObject({ remaining: 8 });
  });

  it('never accepts the same code twice', async () => {
    const c = await passwordOnly(ian.email);
    const again = await c.post('/v1/auth/mfa/recovery-code', { code: ian.codes[0] });
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe('INVALID_RECOVERY_CODE');
    expect((await c.get('/v1/me')).body.error.code).toBe('MFA_REQUIRED');
    // A correct code then still works (and clears the failed attempt).
    expect((await c.post('/v1/auth/mfa/recovery-code', { code: ian.codes[2] })).body).toMatchObject({ next: 'done', recoveryCodesLeft: 7 });
  });

  it('spends a code once even when two sign-ins race with it', async () => {
    const [a, b] = [await passwordOnly(ian.email), await passwordOnly(ian.email)];
    const results = await Promise.all([a.post('/v1/auth/mfa/recovery-code', { code: ian.codes[3] }), b.post('/v1/auth/mfa/recovery-code', { code: ian.codes[3] })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it('accepts codes typed in lower case, with spaces, or with O for 0 and I or L for 1', async () => {
    // Known, obviously fake codes, planted so each spelling can be tried on a code of its own.
    await plant(ian.userId, 'A0B1C-D0E1F');
    await plant(ian.userId, 'G0H1J-K0M1N');
    await plant(ian.userId, 'P0Q1R-S0T1V');
    await plant(ian.userId, 'W0X1Y-Z0A1B');
    for (const typed of ['a0b1c-d0e1f', 'G0H1J K0M1N', 'pOqIr-sOtlv', ' w o x l y z o a i b ']) {
      const c = await passwordOnly(ian.email);
      const res = await c.post('/v1/auth/mfa/recovery-code', { code: typed });
      expect(res.status, typed).toBe(200);
    }
    // Each was spent: the canonical spellings no longer work.
    const c = await passwordOnly(ian.email);
    expect((await c.post('/v1/auth/mfa/recovery-code', { code: 'A0B1C-D0E1F' })).status).toBe(401);
  });

  it('refuses another person’s code, even with its fingerprint copied into this account', async () => {
    const wanjiku = await enrol('wanjiku@recovery.example');
    const c = await passwordOnly(wanjiku.email);
    expect((await c.post('/v1/auth/mfa/recovery-code', { code: ian.codes[5] })).body.error.code).toBe('INVALID_RECOVERY_CODE');

    // Someone with write access to the database (but not the API's key) copies Ian's stored rows to Wanjiku.
    await pg.query(
      `insert into recovery_codes (user_id, code_hash, created_at)
       select $2, code_hash, created_at from recovery_codes where user_id = $1 and used_at is null
       on conflict do nothing`,
      [ian.userId, wanjiku.userId],
    );
    expect((await c.post('/v1/auth/mfa/recovery-code', { code: ian.codes[6] })).status).toBe(401);
    expect((await c.get('/v1/me')).body.error.code).toBe('MFA_REQUIRED');

    // Ian's codes were not spent by those attempts.
    const own = await passwordOnly(ian.email);
    expect((await own.post('/v1/auth/mfa/recovery-code', { code: ian.codes[5] })).status).toBe(200);
  });

  it('needs the password step first, and two-step sign-in to be set up', async () => {
    expect((await new Client().post('/v1/auth/mfa/recovery-code', { code: ian.codes[7] })).status).toBe(401);

    const c = new Client();
    await c.post('/v1/signup', { companyName: 'Not Set Up Ltd', plan: 'business', ownerName: 'New Person', email: 'new@recovery.example', password: PASSWORD });
    await c.post('/v1/auth/login', { email: 'new@recovery.example', password: PASSWORD });
    expect((await c.post('/v1/auth/mfa/recovery-code', { code: ian.codes[7] })).body.error.code).toBe('MFA_NOT_STARTED');
  });

  it('keeps the count, new codes and a new phone behind a fully signed-in session', async () => {
    expect((await new Client().get('/v1/me/recovery-codes')).status).toBe(401);
    const half = await passwordOnly(ian.email);
    expect((await half.get('/v1/me/recovery-codes')).body.error.code).toBe('MFA_REQUIRED');
    expect((await half.post('/v1/me/recovery-codes', { code: nextCode(ian.secret) })).body.error.code).toBe('MFA_REQUIRED');
    expect((await half.post('/v1/me/authenticator/replace', { password: PASSWORD, code: nextCode(ian.secret) })).body.error.code).toBe('MFA_REQUIRED');
    expect((await half.post('/v1/me/authenticator/replace/confirm', { code: '123456' })).body.error.code).toBe('MFA_REQUIRED');
  });

  it('makes a new set only with a current authenticator code, and the old codes stop working', async () => {
    const c = await signedIn(ian.email, ian.secret);
    const before = (await c.get('/v1/me/recovery-codes')).body;
    expect(before.remaining).toBeGreaterThan(0);

    expect((await c.post('/v1/me/recovery-codes', {})).body.error.code).toBe('INVALID_CODE');
    const wrong = await c.post('/v1/me/recovery-codes', { code: '000000' });
    expect(wrong.status).toBe(403); // the session is fine; only the extra check failed
    expect(wrong.body.error.code).toBe('INVALID_CODE');
    expect((await c.get('/v1/me/recovery-codes')).body).toEqual(before); // nothing changed

    const step = nextCode(ian.secret);
    const fresh = await c.post('/v1/me/recovery-codes', { code: step });
    expect(fresh.status).toBe(201);
    expect(fresh.body.codes).toHaveLength(10);
    expect(fresh.body).toMatchObject({ remaining: 10, createdAt: new Date(nowMs).toISOString() });
    for (const code of fresh.body.codes) {
      expect(code).toMatch(SHAPE);
      expect(ian.codes).not.toContain(code);
    }
    // The authenticator code just used can't be replayed for another set.
    expect((await c.post('/v1/me/recovery-codes', { code: step })).status).toBe(403);

    expect((await c.get('/v1/me/recovery-codes')).body).toEqual({ remaining: 10, total: 10, createdAt: new Date(nowMs).toISOString() });
    const { rows } = await pg.query<{ n: number }>(`select count(*)::int as n from recovery_codes where user_id = $1`, [ian.userId]);
    expect(rows[0]!.n).toBe(10);

    // An old, never-used code is dead; a new one works.
    const d = await passwordOnly(ian.email);
    expect((await d.post('/v1/auth/mfa/recovery-code', { code: ian.codes[9] })).status).toBe(401);
    expect((await d.post('/v1/auth/mfa/recovery-code', { code: fresh.body.codes[0] })).body).toMatchObject({ next: 'done', recoveryCodesLeft: 9 });
  });

  it('writes every step to the person’s audit log, without ever writing a code', async () => {
    const entries = await auditFor(ian.userId);
    const actions = entries.map((e) => e.action);
    for (const a of ['mfa.enabled', 'recovery_codes.created', 'mfa.recovery_code_used', 'mfa.recovery_code_refused', 'recovery_codes.regenerate_refused', 'recovery_codes.regenerated']) {
      expect(actions, a).toContain(a);
    }
    expect(actions).not.toContain('recovery_codes.viewed');
    expect(entries.find((e) => e.action === 'recovery_codes.created')!.detail).toEqual({ count: 10, reason: 'mfa_setup' });
    expect(entries.find((e) => e.action === 'mfa.recovery_code_used')!.detail).toEqual({ remaining: 9, signedOutOthers: 2 }); // setup's session and one later
    expect(entries.find((e) => e.action === 'recovery_codes.regenerated')!.detail).toMatchObject({ count: 10 });
    expect(entries.every((e) => e.user_agent?.includes('Safari'))).toBe(true);

    // No code in any spelling, and no fingerprint either, anywhere in the log.
    const { rows: hashes } = await pg.query<{ h: string }>(`select encode(code_hash, 'hex') as h from recovery_codes`);
    const log = JSON.stringify((await pg.query(`select * from user_audit_log`)).rows).toUpperCase();
    const planted = ['A0B1C-D0E1F', 'G0H1J-K0M1N', 'P0Q1R-S0T1V', 'W0X1Y-Z0A1B'];
    for (const c of [...ian.codes, ...planted]) {
      expect(log).not.toContain(c);
      expect(log).not.toContain(c.replace('-', ''));
    }
    for (const { h } of hashes) expect(log).not.toContain(h.toUpperCase());
  });
});

describe('lockout on wrong codes', () => {
  it('counts wrong recovery codes with wrong authenticator codes, and a right password never clears them', async () => {
    const amina = await enrol('amina@recovery.example');
    const first = await passwordOnly(amina.email);
    for (let i = 0; i < 2; i++) expect((await first.post('/v1/auth/mfa/recovery-code', { code: 'ZZZZZ-ZZZZZ' })).status).toBe(401);
    expect((await first.post('/v1/auth/mfa/verify', { code: '000000' })).status).toBe(401);

    // Signing in again with the right password does not clear the wrong codes.
    const c = await passwordOnly(amina.email);
    expect((await c.post('/v1/auth/mfa/recovery-code', { code: 'not a code' })).status).toBe(401); // malformed counts too
    expect((await c.post('/v1/auth/mfa/recovery-code', { code: 'ZZZZZ-ZZZZY' })).status).toBe(401); // fifth: locked

    // Locked: even a good recovery code or a good authenticator code is refused, and nothing is spent.
    const locked = await c.post('/v1/auth/mfa/recovery-code', { code: amina.codes[0] });
    expect(locked.status).toBe(429);
    expect(locked.body.error).toEqual({ code: 'TOO_MANY_ATTEMPTS', message: 'Too many wrong codes, so sign-in is paused for this account. Try again in 15 minutes.' });
    expect((await c.post('/v1/auth/mfa/verify', { code: nextCode(amina.secret) })).status).toBe(429);
    const { rows } = await pg.query<{ n: number }>(`select count(*)::int as n from recovery_codes where user_id = $1 and used_at is not null`, [amina.userId]);
    expect(rows[0]!.n).toBe(0);

    // After 15 minutes the same code works.
    tick(15 * MINUTE);
    expect((await c.post('/v1/auth/mfa/recovery-code', { code: amina.codes[0] })).body).toMatchObject({ next: 'done', recoveryCodesLeft: 9 });
    expect((await auditFor(amina.userId)).filter((e) => e.action === 'mfa.recovery_code_refused').map((e) => e.detail)).toEqual([
      { wellFormed: true },
      { wellFormed: true },
      { wellFormed: false },
      { wellFormed: true },
    ]);
  });

  it('counts wrong authenticator codes when making new codes, too', async () => {
    const otieno = await enrol('otieno@recovery.example');
    for (let i = 0; i < 5; i++) expect((await otieno.client.post('/v1/me/recovery-codes', { code: '000000' })).status).toBe(403);
    expect((await otieno.client.post('/v1/me/recovery-codes', { code: nextCode(otieno.secret) })).status).toBe(429);
    // The right password then learns the account is paused; nothing else does.
    expect((await new Client().post('/v1/auth/login', { email: otieno.email, password: PASSWORD })).status).toBe(429);
  });

  it('audits wrong sign-in codes and locks, and each lock in a row lasts twice as long', async () => {
    const baraka = await enrol('baraka@recovery.example');
    const c = await passwordOnly(baraka.email);
    const fiveWrong = async () => {
      for (let i = 0; i < 5; i++) expect((await c.post('/v1/auth/mfa/verify', { code: '000000' })).status).toBe(401);
    };

    await fiveWrong();
    expect((await c.post('/v1/auth/mfa/verify', { code: '000000' })).body.error.message).toMatch(/Try again in 15 minutes/);
    tick(15 * MINUTE + 1);
    await fiveWrong();
    expect((await c.post('/v1/auth/mfa/verify', { code: '000000' })).body.error.message).toMatch(/Try again in 30 minutes/);
    tick(16 * MINUTE);
    expect((await c.post('/v1/auth/mfa/verify', { code: nextCode(baraka.secret) })).status).toBe(429); // still locked
    tick(15 * MINUTE);
    await fiveWrong();
    expect((await c.post('/v1/auth/mfa/verify', { code: '000000' })).body.error.message).toMatch(/Try again in 60 minutes/);

    const log = await auditFor(baraka.userId);
    expect(log.filter((e) => e.action === 'mfa.code_refused')).toHaveLength(15);
    expect(log.filter((e) => e.action === 'account.locked').map((e) => e.detail)).toEqual([
      { minutes: 15, lockCount: 1, after: 'mfa.code_refused' },
      { minutes: 30, lockCount: 2, after: 'mfa.code_refused' },
      { minutes: 60, lockCount: 3, after: 'mfa.code_refused' },
    ]);

    // A passed second step starts the count again; the next lock is 15 minutes.
    tick(61 * MINUTE);
    const e = await passwordOnly(baraka.email); // the earlier session has been idle too long by now
    expect((await e.post('/v1/auth/mfa/verify', { code: nextCode(baraka.secret) })).status).toBe(200);
    expect(await credentials(baraka.userId)).toMatchObject({ second_step_failures: 0, lock_count: 0 });
    const d = await passwordOnly(baraka.email);
    for (let i = 0; i < 5; i++) await d.post('/v1/auth/mfa/verify', { code: '000000' });
    expect((await d.post('/v1/auth/mfa/verify', { code: '000000' })).body.error.message).toMatch(/Try again in 15 minutes/);

    // Never longer than a day.
    await pg.query(`update user_credentials set lock_count = 12, locked_until = null where user_id = $1`, [baraka.userId]);
    for (let i = 0; i < 5; i++) await d.post('/v1/auth/mfa/verify', { code: '000000' });
    expect((await auditFor(baraka.userId)).filter((e) => e.action === 'account.locked').at(-1)!.detail).toMatchObject({ minutes: 24 * 60 });
  });

  it('a sign-in with the right password that overlaps a lock never clears it (Fable H1)', async () => {
    const zuhura = await enrol('zuhura@recovery.example');
    const half = await passwordOnly(zuhura.email);

    // Start a sign-in and hold it after its password check, before its last transaction.
    const racer = new Client();
    const held = holdNthDatabaseRun(2);
    const login = racer.post('/v1/auth/login', { email: zuhura.email, password: PASSWORD });
    await held.atGate;
    // Meanwhile, five wrong codes lock the account.
    for (let i = 0; i < 5; i++) expect((await half.post('/v1/auth/mfa/verify', { code: '000000' })).status).toBe(401);
    expect((await half.post('/v1/auth/mfa/verify', { code: '000000' })).status).toBe(429);
    held.release();

    // The held sign-in sees the lock on the row and is refused; the lock is still there.
    expect((await login).status).toBe(429);
    const row = await credentials(zuhura.userId);
    expect(row.locked_until).not.toBeNull();
    expect(row.lock_count).toBe(1);
    expect((await half.post('/v1/auth/mfa/verify', { code: '000001' })).status).toBe(429);

    // Signing in after the lock has run out doesn't wipe the record of it either.
    tick(16 * MINUTE);
    await passwordOnly(zuhura.email);
    expect(await credentials(zuhura.userId)).toMatchObject({ lock_count: 1 });
    expect((await credentials(zuhura.userId)).locked_until).not.toBeNull();
  });
});

describe('client addresses and AXYON_TRUST_PROXY', () => {
  it('reads the setting: unset, a number of proxies, true, or addresses and ranges; anything else stops start-up', () => {
    for (const none of [undefined, '', '  ', 'false', '0']) expect(parseTrustProxy(none)).toEqual({ kind: 'none' });
    expect(parseTrustProxy('1')).toEqual({ kind: 'hops', hops: 1 });
    expect(parseTrustProxy('true')).toEqual({ kind: 'all' });
    expect(parseTrustProxy('127.0.0.1')).toEqual({ kind: 'addresses', list: ['127.0.0.1'] });
    expect(parseTrustProxy(' 127.0.0.1, 10.0.0.0/8 ,::1, fd00::/8, loopback ')).toEqual({ kind: 'addresses', list: ['127.0.0.1', '10.0.0.0/8', '::1', 'fd00::/8', 'loopback'] });
    for (const bad of ['web-server.local', '10.0.0.0/33', '1.2.3.4/x', '::1/129', '127.0.0.1,,nonsense', 'yes']) {
      expect(() => parseTrustProxy(bad), bad).toThrow(/AXYON_TRUST_PROXY/);
    }
    expect(() => buildApp(defaultDeps(db, box), { trustProxy: 'web-server.local' })).toThrow(/AXYON_TRUST_PROXY/);
  });

  it('turns a number of proxies into a rule Fastify really follows (a bare number would trust nobody)', () => {
    const rule = fastifyTrustProxy({ kind: 'hops', hops: 2 }) as (address: string, hop: number) => boolean;
    expect([0, 1, 2].map((hop) => rule('192.0.2.1', hop))).toEqual([true, true, false]);
    expect(fastifyTrustProxy({ kind: 'none' })).toBe(false);
    expect(fastifyTrustProxy({ kind: 'addresses', list: ['127.0.0.1'] })).toEqual(['127.0.0.1']);
  });

  it('warns once, in production, when no proxy is trusted', () => {
    expect(trustProxyWarning({ kind: 'none' }, true)).toMatch(/AXYON_TRUST_PROXY is not set.*X-Forwarded-For/);
    expect(trustProxyWarning({ kind: 'none' }, false)).toBeNull();
    expect(trustProxyWarning({ kind: 'addresses', list: ['127.0.0.1'] }, true)).toBeNull();
  });

  it('counts IPv6 by its /64, IPv4 as it is, and never lets a shared or made-up address stand for one client', () => {
    expect(clientAddress('2001:DB8:1:2:3:4:5:6')).toEqual({ key: '2001:db8:1:2::/64', network: '2001:db8:1:0::/56', distinct: true });
    expect(clientAddress('2001:db8:1:2::99')).toEqual({ key: '2001:db8:1:2::/64', network: '2001:db8:1:0::/56', distinct: true });
    expect(clientAddress('2001:db8::1').key).toBe('2001:db8:0:0::/64');
    expect(clientAddress('::ffff:203.0.113.5')).toEqual({ key: '203.0.113.5', network: '203.0.113.5', distinct: true });
    expect(clientAddress('203.0.113.5')).toEqual({ key: '203.0.113.5', network: '203.0.113.5', distinct: true });
    for (const shared of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fd12:3456::1', 'fe80::1%eth0']) {
      expect(clientAddress(shared).distinct, shared).toBe(false);
    }
    expect(clientAddress('not-an-ip')).toEqual({ key: 'not-an-address', network: 'not-an-address', distinct: false });
    expect(clientAddress('evil, 198.51.100.7')).toEqual({ key: 'not-an-address', network: 'not-an-address', distinct: false });
    expect(clientAddress(undefined)).toEqual({ key: 'not-an-address', network: 'not-an-address', distinct: false });
  });
});

describe('wrong passwords', () => {
  // Addresses from the documentation ranges (TEST-NET, 2001:db8::/32) stand for real, distinct clients.
  it('get the same answer whether the email is unknown, known or locked', async () => {
    const known = await enrol('kamau@recovery.example');
    const a = new Client('203.0.113.1');
    const answers = async (email: string) => {
      const out: unknown[] = [];
      for (let i = 0; i < 6; i++) {
        const r = await a.post('/v1/auth/login', { email, password: 'Totally wrong password' });
        out.push([r.status, r.body]);
      }
      return out;
    };
    const forKnown = await answers(known.email);
    const forUnknown = await answers('nobody@recovery.example');
    expect(forKnown).toEqual(forUnknown);
    expect(forKnown.slice(0, 5).every((x) => (x as [number])[0] === 401)).toBe(true);
    expect((forKnown[5] as [number])[0]).toBe(429); // the 6th from this address for this email

    // Locked by wrong codes: a wrong password still gets the plain answer; only the right one learns of the lock.
    const half = await passwordOnly(known.email, '203.0.113.9');
    for (let i = 0; i < 5; i++) await half.post('/v1/auth/mfa/verify', { code: '000000' });
    const b = new Client('203.0.113.2');
    const wrong = await b.post('/v1/auth/login', { email: known.email, password: 'Totally wrong password' });
    const unknown = await b.post('/v1/auth/login', { email: 'nobody2@recovery.example', password: 'Totally wrong password' });
    expect(wrong).toEqual(unknown);
    expect(wrong.status).toBe(401);
    expect((await b.post('/v1/auth/login', { email: known.email, password: PASSWORD })).status).toBe(429);
  });

  it('never lock the owner out: a stranger’s guesses block only the stranger, and recovery codes still work', async () => {
    const owner = await enrol('njeri@recovery.example');
    const stranger = new Client('203.0.113.11');
    for (let i = 0; i < 20; i++) await stranger.post('/v1/auth/login', { email: owner.email, password: `Guess number ${i} here` });
    expect((await stranger.post('/v1/auth/login', { email: owner.email, password: PASSWORD })).status).toBe(429);

    const own = await passwordOnly(owner.email, '198.51.100.12');
    expect((await own.post('/v1/auth/mfa/recovery-code', { code: owner.codes[0] })).status).toBe(200);
    expect(await credentials(owner.userId)).toMatchObject({ lock_count: 0, locked_until: null });
  });

  it('are limited per address across many emails, and an IPv6 connection counts as one address', async () => {
    const spray = new Client('203.0.113.21');
    for (let i = 0; i < 50; i++) expect((await spray.post('/v1/auth/login', { email: `person${i}@recovery.example`, password: 'Totally wrong password' })).status).toBe(401);
    expect((await spray.post('/v1/auth/login', { email: 'person50@recovery.example', password: 'Totally wrong password' })).status).toBe(429);
    tick(15 * MINUTE);
    expect((await spray.post('/v1/auth/login', { email: 'person50@recovery.example', password: 'Totally wrong password' })).status).toBe(401);

    // Changing address within one /64 (one home or phone connection has all of them) changes nothing.
    const statuses: number[] = [];
    for (let i = 1; i <= 7; i++) {
      statuses.push((await new Client(`2001:db8:a:b::${i.toString(16)}`).post('/v1/auth/login', { email: 'rotating@recovery.example', password: 'Totally wrong password' })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429]);
    expect((await new Client('2001:db8:a:c::1').post('/v1/auth/login', { email: 'rotating@recovery.example', password: 'Totally wrong password' })).status).toBe(401);
  });

  it('count a burst as it arrives, so many guesses sent at once meet the same limit', async () => {
    const statuses: number[] = [];
    // An address has two password checks at a time; the rest are told to come back (sign-in-queue.test.ts).
    for (let round = 0; round < 6; round++) {
      const burst = await Promise.all(
        Array.from({ length: 20 }, () => new Client('203.0.113.31').post('/v1/auth/login', { email: 'burst@recovery.example', password: 'Totally wrong password' })),
      );
      statuses.push(...burst.map((r) => r.status));
    }
    expect(statuses.filter((x) => x === 401)).toHaveLength(5);
    expect(statuses.every((x) => [401, 429, 503].includes(x))).toBe(true);
    expect(statuses.slice(-20).filter((x) => x === 429).length).toBeGreaterThan(0);
  });

  it('never hold back a right password beyond the normal limit', async () => {
    const u = await enrol('wairimu@recovery.example');
    // One address one short of its limit (49 of 50 wrong)...
    const here = new Client('203.0.113.41');
    for (let i = 0; i < 49; i++) await here.post('/v1/auth/login', { email: `typo${i}@recovery.example`, password: 'Totally wrong password' });
    // ...still lets right passwords through, as many as come: each gives its attempt back.
    for (let i = 0; i < 3; i++) expect((await here.post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(200);
    expect((await here.post('/v1/auth/login', { email: 'typo49@recovery.example', password: 'Totally wrong password' })).status).toBe(401); // the 50th
    expect((await here.post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(429);
    // Four wrong and one right, the last two at once: within the limit, so the right one gets in.
    const from42 = (password: string) => new Client('203.0.113.42').post('/v1/auth/login', { email: u.email, password });
    for (let i = 0; i < 3; i++) expect((await from42('Totally wrong password')).status).toBe(401);
    const mixed = await Promise.all([from42('Totally wrong password'), from42(PASSWORD)]);
    expect(mixed.map((r) => r.status)).toEqual([401, 200]);
  });

  it('behind the web server with no proxy trusted, can’t be used to keep everyone out', async () => {
    // Every request arrives from 127.0.0.1, the web server. 60 wrong passwords for made-up emails...
    const web = new Client();
    for (let i = 0; i < 60; i++) expect((await web.post('/v1/auth/login', { email: `madeup${i}@recovery.example`, password: 'Totally wrong password' })).status).toBe(401);
    // ...don't stop anyone else from signing in.
    const u = await enrol('everyone@recovery.example');
    expect((await new Client().post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(200);
    // The per-email limit still holds, so guessing one person's password stays slow. It is also why
    // production must set AXYON_TRUST_PROXY: without it, 5 wrong passwords delay that one person by 15 minutes.
    for (let i = 0; i < 5; i++) await web.post('/v1/auth/login', { email: u.email, password: 'Totally wrong password' });
    expect((await new Client().post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(429);
  });

  it('count by the address a trusted proxy forwards, and ignore one forwarded by anybody else', async () => {
    const proxied = await appTrusting('127.0.0.1');
    try {
      const u = await enrol('forwarded@recovery.example');
      // A stranger, forwarded by the web server, makes 5 wrong guesses: only the stranger's address is held back.
      const stranger = new Client('127.0.0.1', proxied, '203.0.113.51');
      for (let i = 0; i < 5; i++) await stranger.post('/v1/auth/login', { email: u.email, password: 'Totally wrong password' });
      expect((await stranger.post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(429);
      const owner = new Client('127.0.0.1', proxied, '198.51.100.52');
      expect((await owner.post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(200);
      expect((await owner.post('/v1/auth/mfa/recovery-code', { code: u.codes[0] })).status).toBe(200);
      expect((await auditFor(u.userId)).at(-1)).toMatchObject({ action: 'mfa.recovery_code_used', ip: '198.51.100.52' });

      // Someone connecting directly can't choose their address with the header.
      const direct = new Client('203.0.113.53', proxied, '198.51.100.99');
      expect((await direct.post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(200);
      expect((await direct.post('/v1/auth/mfa/recovery-code', { code: u.codes[1] })).status).toBe(200);
      expect((await auditFor(u.userId)).at(-1)).toMatchObject({ ip: '203.0.113.53' });
    } finally {
      await proxied.close();
    }
  });

  it('with AXYON_TRUST_PROXY=1, really trust one proxy (Fastify on its own would trust none)', async () => {
    const proxied = await appTrusting('1');
    try {
      const u = await enrol('onehop@recovery.example');
      const c = new Client('127.0.0.1', proxied, '198.51.100.61');
      expect((await c.post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(200);
      expect((await c.post('/v1/auth/mfa/recovery-code', { code: u.codes[0] })).status).toBe(200);
      expect((await auditFor(u.userId)).at(-1)).toMatchObject({ ip: '198.51.100.61' });
    } finally {
      await proxied.close();
    }
  });
});

describe('moving to a new phone', () => {
  it('needs the password again, and a wrong one spends nothing', async () => {
    const u = await enrol('achieng@recovery.example');
    const c = await signedIn(u.email, u.secret);
    const res = await c.post('/v1/me/authenticator/replace', { password: 'Not my password at all', recoveryCode: u.codes[0] });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INVALID_PASSWORD');
    expect((await c.get('/v1/me/recovery-codes')).body.remaining).toBe(10);
    expect((await credentials(u.userId)).totp_pending_secret).toBeNull();
    expect((await auditFor(u.userId)).at(-1)).toMatchObject({ action: 'mfa.authenticator_replace_refused', detail: { reason: 'password' } });
  });

  it('limits wrong passwords per person from any address, and ends a session that keeps guessing', async () => {
    const u = await enrol('kiprono@recovery.example');
    const stolen = await signedIn(u.email, u.secret);
    const owner = await signedIn(u.email, u.secret);
    // The same session cookie, sent from a different address each time.
    const from = (c: Client, ip: string) => Object.assign(new Client(ip), { cookie: c.cookie });

    const answers = [];
    for (let i = 1; i <= 5; i++) answers.push((await from(stolen, `203.0.113.${70 + i}`).post('/v1/me/authenticator/replace', { password: `Guess ${i} at the password` })).body.error.code);
    expect(answers).toEqual(['INVALID_PASSWORD', 'INVALID_PASSWORD', 'INVALID_PASSWORD', 'INVALID_PASSWORD', 'SIGNED_OUT']);
    expect((await stolen.get('/v1/me')).status).toBe(401);
    const log = await auditFor(u.userId);
    expect(log.filter((e) => e.action === 'mfa.authenticator_replace_refused')).toHaveLength(5);
    expect(log.filter((e) => e.action === 'session.ended').map((e) => e.detail)).toEqual([{ reason: 'wrong_passwords' }]);

    // The owner's own session made no wrong guesses: it waits, but isn't ended, and signing in still works.
    const wait = await owner.post('/v1/me/authenticator/replace', { password: PASSWORD, code: nextCode(u.secret) });
    expect(wait.status).toBe(429);
    expect((await owner.get('/v1/me')).status).toBe(200);
    expect((await (await passwordOnly(u.email, '203.0.113.71')).post('/v1/auth/mfa/verify', { code: nextCode(u.secret) })).status).toBe(200);
    tick(15 * MINUTE);
    expect((await owner.post('/v1/me/authenticator/replace', { password: PASSWORD, code: nextCode(u.secret) })).status).toBe(200);
  });

  it('needs a current authenticator code, a recovery code, or a recovery sign-in in the last 10 minutes', async () => {
    const u = await enrol('wafula@recovery.example');
    const c = await signedIn(u.email, u.secret);
    expect((await c.post('/v1/me/authenticator/replace', { password: PASSWORD })).body.error.code).toBe('PROOF_REQUIRED');
    const wrong = await c.post('/v1/me/authenticator/replace', { password: PASSWORD, code: '000000' });
    expect(wrong.body.error.code).toBe('INVALID_CODE');
    expect((await credentials(u.userId)).second_step_failures).toBe(1); // counted like any wrong code
    expect((await c.post('/v1/me/authenticator/replace', { password: PASSWORD, recoveryCode: 'ZZZZZ-ZZZZZ' })).body.error.code).toBe('INVALID_CODE');
    expect((await credentials(u.userId)).second_step_failures).toBe(2);

    // Signed in with a recovery code a moment ago: the password is enough, for 10 minutes.
    const r = await passwordOnly(u.email);
    await r.post('/v1/auth/mfa/recovery-code', { code: u.codes[0] });
    expect((await r.post('/v1/me/authenticator/replace', { password: PASSWORD })).body.via).toBe('recent_recovery_sign_in');
    tick(10 * MINUTE + 1);
    expect((await r.post('/v1/me/authenticator/replace', { password: PASSWORD })).body.error.code).toBe('PROOF_REQUIRED');
  });

  it('keeps the old phone working until the new one is confirmed, then swaps everything at once', async () => {
    const u = await enrol('mwangi@recovery.example');
    const c = await signedIn(u.email, u.secret);
    const other = await signedIn(u.email, u.secret);
    const half = await passwordOnly(u.email);

    const start = await c.post('/v1/me/authenticator/replace', { password: PASSWORD, code: nextCode(u.secret) });
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ via: 'totp', expiresAt: new Date(nowMs + 10 * MINUTE * 1000).toISOString() });
    const newSecret = start.body.secret as string;
    expect(newSecret).toMatch(/^[A-Z2-7]{32}$/);
    expect(start.body.otpauthUri).toContain(`secret=${newSecret}`);
    // Staged sealed, never in plain text; the old phone still signs in.
    expect((await credentials(u.userId)).totp_pending_secret).not.toContain(newSecret);
    expect((await (await passwordOnly(u.email)).post('/v1/auth/mfa/verify', { code: nextCode(u.secret) })).status).toBe(200);

    // A code from the old phone doesn't confirm the new one.
    expect((await c.post('/v1/me/authenticator/replace/confirm', { code: nextCode(u.secret) })).body.error.code).toBe('INVALID_CODE');

    const before = c.cookie;
    const done = await c.post('/v1/me/authenticator/replace/confirm', { code: totp(newSecret, nowMs) });
    expect(done.status).toBe(200);
    expect(done.body.recoveryCodes).toHaveLength(10);
    expect(done.body.signedOutOthers).toBeGreaterThanOrEqual(3);
    expect(c.cookie).not.toBe(before);
    expect((await c.get('/v1/me')).status).toBe(200);
    const stale = new Client();
    stale.cookie = before;
    expect((await stale.get('/v1/me')).status).toBe(401);
    expect((await other.get('/v1/me')).status).toBe(401);
    expect((await half.post('/v1/auth/mfa/verify', { code: nextCode(newSecret) })).status).toBe(401);

    // The old phone and old recovery codes are dead; the new phone and new codes work.
    const next = await passwordOnly(u.email);
    expect((await next.post('/v1/auth/mfa/verify', { code: nextCode(u.secret) })).status).toBe(401);
    expect((await next.post('/v1/auth/mfa/recovery-code', { code: u.codes[1] })).status).toBe(401);
    expect((await next.post('/v1/auth/mfa/verify', { code: nextCode(newSecret) })).status).toBe(200);
    expect((await (await passwordOnly(u.email)).post('/v1/auth/mfa/recovery-code', { code: done.body.recoveryCodes[0] })).status).toBe(200);
    expect((await credentials(u.userId)).totp_pending_secret).toBeNull();

    const log = await auditFor(u.userId);
    expect(log.find((e) => e.action === 'mfa.authenticator_replace_started')!.detail).toEqual({ via: 'totp' });
    expect(log.find((e) => e.action === 'mfa.authenticator_replaced')!.detail).toMatchObject({ via: 'totp', recoveryCodes: 10 });
    const text = JSON.stringify(log).toUpperCase();
    expect(text).not.toContain(newSecret);
    expect(text).not.toContain(u.secret);
    for (const code of done.body.recoveryCodes as string[]) expect(text).not.toContain(code);
  });

  it('works with a recovery code for someone without the old phone, and with the password alone right after a recovery sign-in', async () => {
    const u = await enrol('chebet@recovery.example');
    const c = await signedIn(u.email, u.secret);
    const start = await c.post('/v1/me/authenticator/replace', { password: PASSWORD, recoveryCode: u.codes[0].toLowerCase() });
    expect(start.body.via).toBe('recovery_code');
    expect((await c.get('/v1/me/recovery-codes')).body.remaining).toBe(9); // spent
    const done = await c.post('/v1/me/authenticator/replace/confirm', { code: totp(start.body.secret, nowMs) });
    expect(done.status).toBe(200);

    // Out of luck with the phone: sign in with a recovery code, then move with only the password.
    const r = await passwordOnly(u.email);
    await r.post('/v1/auth/mfa/recovery-code', { code: done.body.recoveryCodes[0] });
    const again = await r.post('/v1/me/authenticator/replace', { password: PASSWORD });
    expect(again.body.via).toBe('recent_recovery_sign_in');
    expect((await r.post('/v1/me/authenticator/replace/confirm', { code: totp(again.body.secret, nowMs) })).status).toBe(200);
    expect((await auditFor(u.userId)).filter((e) => e.action === 'mfa.authenticator_replaced').map((e) => e.detail.via)).toEqual(['recovery_code', 'recent_recovery_sign_in']);
  });

  it('can only be finished by the session that started it, within 10 minutes', async () => {
    const u = await enrol('otieno.odhiambo@recovery.example');
    const a = await signedIn(u.email, u.secret);
    const b = await signedIn(u.email, u.secret);
    const start = await a.post('/v1/me/authenticator/replace', { password: PASSWORD, code: nextCode(u.secret) });
    expect((await b.post('/v1/me/authenticator/replace/confirm', { code: totp(start.body.secret, nowMs) })).body.error.code).toBe('NO_NEW_PHONE_PENDING');
    tick(10 * MINUTE + 1);
    expect((await a.post('/v1/me/authenticator/replace/confirm', { code: totp(start.body.secret, nowMs) })).body.error.code).toBe('NO_NEW_PHONE_PENDING');
    // Nothing changed: the old phone still works.
    expect((await (await passwordOnly(u.email)).post('/v1/auth/mfa/verify', { code: nextCode(u.secret) })).status).toBe(200);
  });

  it('drops the new phone after too many wrong codes, leaving the old one in place', async () => {
    const u = await enrol('auma@recovery.example');
    const c = await signedIn(u.email, u.secret);
    const start = await c.post('/v1/me/authenticator/replace', { password: PASSWORD, code: nextCode(u.secret) });
    for (let i = 0; i < 4; i++) expect((await c.post('/v1/me/authenticator/replace/confirm', { code: '000000' })).body.error.code).toBe('INVALID_CODE');
    expect((await c.post('/v1/me/authenticator/replace/confirm', { code: '000000' })).body.error.code).toBe('NO_NEW_PHONE_PENDING');
    expect((await c.post('/v1/me/authenticator/replace/confirm', { code: totp(start.body.secret, nowMs) })).body.error.code).toBe('NO_NEW_PHONE_PENDING');
    expect((await credentials(u.userId)).totp_pending_secret).toBeNull();
    expect((await c.get('/v1/me')).status).toBe(200); // still signed in; not a lockout
    expect((await (await passwordOnly(u.email)).post('/v1/auth/mfa/verify', { code: nextCode(u.secret) })).status).toBe(200);
  });
});

describe('people who set up two-step sign-in before recovery codes', () => {
  it('have none: the count says 0 so the app can prompt, and they can make a set', async () => {
    const early = await enrol('early@recovery.example');
    await pg.query(`delete from recovery_codes where user_id = $1`, [early.userId]); // as it was before this change
    expect((await early.client.get('/v1/me/recovery-codes')).body).toEqual({ remaining: 0, total: 0, createdAt: null });

    const c = await passwordOnly(early.email);
    expect((await c.post('/v1/auth/mfa/recovery-code', { code: early.codes[0] })).status).toBe(401);

    const made = await early.client.post('/v1/me/recovery-codes', { code: nextCode(early.secret) });
    expect(made.status).toBe(201);
    expect((await early.client.get('/v1/me/recovery-codes')).body).toMatchObject({ remaining: 10, total: 10 });
    expect((await auditFor(early.userId)).find((e) => e.action === 'recovery_codes.regenerated')!.detail).toEqual({ count: 10, unusedReplaced: 0 });
  });
});

describe('database guarantees', () => {
  const as = (role: string, q: string) =>
    pg.transaction(async (tx) => {
      await tx.query(`set local role ${role}`);
      return tx.query(q);
    });

  it('lets only the sign-in role near recovery codes and the personal audit log', async () => {
    for (const role of ['axyon_app', 'axyon_provisioner', 'axyon_public']) {
      await expect(as(role, 'select * from recovery_codes')).rejects.toThrow(/permission denied/);
      await expect(as(role, 'select * from user_audit_log')).rejects.toThrow(/permission denied/);
    }
    expect((await as('axyon_auth', 'select count(*)::int as n from recovery_codes')).rows).toHaveLength(1);
  });

  it('lets a code be spent once and never un-spent, by any role', async () => {
    await expect(as('axyon_auth', `update recovery_codes set code_hash = code_hash`)).rejects.toThrow(/permission denied/);
    await expect(as('axyon_auth', `update recovery_codes set user_id = user_id`)).rejects.toThrow(/permission denied/);
    await expect(as('axyon_auth', `update recovery_codes set used_at = null where used_at is not null`)).rejects.toThrow(/only be marked used/);
    await expect(as('axyon_auth', `update recovery_codes set used_at = now() where used_at is not null`)).rejects.toThrow(/only be marked used/);
    await expect(pg.query(`update recovery_codes set used_at = null where used_at is not null`)).rejects.toThrow(/only be marked used/);
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from recovery_codes where used_at is not null`)).rows[0]!.n).toBeGreaterThan(0);
  });

  it('keeps the audit logs append-only, even for the database owner and even with TRUNCATE', async () => {
    await expect(pg.query(`update user_audit_log set detail = '{}'`)).rejects.toThrow(/not allowed/);
    await expect(pg.query(`delete from user_audit_log`)).rejects.toThrow(/not allowed/);
    await expect(pg.query(`truncate user_audit_log`)).rejects.toThrow(/not allowed/);
    await expect(pg.query(`truncate audit_log`)).rejects.toThrow(/not allowed/);
    await expect(as('axyon_auth', `delete from user_audit_log`)).rejects.toThrow(/permission denied/);
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from user_audit_log`)).rows[0]!.n).toBeGreaterThan(0);
  });
});
