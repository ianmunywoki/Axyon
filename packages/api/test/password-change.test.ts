import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase, type Database } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { clientAddress } from '../src/security/client-address.js';
import { SecretBox } from '../src/security/crypto.js';
import { brokenPasswordRule, hashPassword, verifyPassword } from '../src/security/password.js';
import { DEFAULT_SIGN_IN_LIMITS, signInThrottle, type SignInLimits } from '../src/security/throttle.js';
import { totp } from '../src/security/totp.js';
import { brokenPasswordRule as webRule, passwordChecks } from '../../web/lib/passwordRules.js';

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const PASSWORD = 'Nairobi rains in November';
const NEW_PASSWORD = 'Long rains come in April';
const MINUTE = 60;
let nowMs = Date.parse('2026-12-02T09:00:00Z');
const tick = (seconds: number) => (nowMs += seconds * 1000);
/** The authenticator's next code: a code already accepted can't be used again, so move to the next 30 seconds. */
const nextCode = (secret: string) => {
  tick(30);
  return totp(secret, nowMs);
};

let pg: PGlite;
let app: FastifyInstance;

/** A client that keeps its session cookie, like a browser, from one network address. */
class Client {
  cookie?: string;
  /** `via`: another app (see world()); by default the shared one. */
  constructor(readonly ip = '127.0.0.1', readonly via?: FastifyInstance) {}
  async req(method: 'GET' | 'POST', url: string, body?: unknown) {
    const res = await (this.via ?? app).inject({
      method,
      url,
      remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: { ...(this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {}), 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537' },
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.body ? res.json() : undefined, raw: res.body, headers: res.headers, setCookie: set };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
}

/** The same session cookie, sent from another network address. */
const from = (c: Client, ip: string) => Object.assign(new Client(ip), { cookie: c.cookie });

/** Sign up and finish two-step setup: a fully signed-in client whose second step was just passed. */
async function enrol(email: string, via?: FastifyInstance) {
  const c = new Client('127.0.0.1', via);
  const signup = await c.post('/v1/signup', { companyName: `${email.split('@')[0]} Ltd`, plan: 'business', ownerName: 'Test Person', email, password: PASSWORD });
  expect(signup.status).toBe(201);
  expect((await c.post('/v1/auth/login', { email, password: PASSWORD })).body).toEqual({ next: 'mfa_setup' });
  const setup = await c.post('/v1/auth/mfa/setup');
  expect((await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) })).status).toBe(200);
  return { client: c, email, secret: setup.body.secret as string, userId: signup.body.userId as string };
}

/** A new browser that has passed the password step only. */
async function passwordOnly(email: string, password = PASSWORD, via?: FastifyInstance) {
  const c = new Client('127.0.0.1', via);
  expect((await c.post('/v1/auth/login', { email, password })).body).toEqual({ next: 'mfa' });
  return c;
}

/** A new browser, fully signed in with the authenticator. */
async function signedIn(email: string, secret: string, password = PASSWORD, via?: FastifyInstance) {
  const c = await passwordOnly(email, password, via);
  expect((await c.post('/v1/auth/mfa/verify', { code: nextCode(secret) })).status).toBe(200);
  return c;
}

const change = (c: Client, body: Record<string, unknown>) => c.post('/v1/me/password', body);

const auditFor = async (userId: string) =>
  (await pg.query<{ action: string; detail: Record<string, unknown>; ip: string | null; user_agent: string | null }>(
    `select action, detail, ip, user_agent from user_audit_log where user_id = $1 order by id`,
    [userId],
  )).rows;

const credentials = async (userId: string) =>
  (await pg.query<{ password_hash: string; password_set_at: Date; locked_until: Date | null; second_step_failures: number; lock_count: number }>(
    `select password_hash, password_set_at, locked_until, second_step_failures, lock_count from user_credentials where user_id = $1`,
    [userId],
  )).rows[0]!;

const currentSession = async (c: Client) => ((await c.get('/v1/me/sessions')).body as { current: boolean; secondStep: string | null; secondStepAt: string | null }[]).find((s) => s.current)!;

// Lets a test hold one request between two of its database transactions (see the M1 tests).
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
const gated = (base: Database): Database => ({
  run: async (role, ctx, fn) => {
    if (gate && --gate.left === 0) {
      gate.reached();
      await gate.released;
    }
    return base.run(role, ctx, fn);
  },
});

/** Another app on a database of its own, with other password settings or limits. */
async function world(opts: { passwordParams?: typeof FAST; limits?: Partial<SignInLimits> } = {}) {
  const db = new PGlite();
  for (const m of migrations()) await db.exec(m.sql);
  const deps = defaultDeps(gated(pgliteDatabase(db)), new SecretBox(randomBytes(32)), {
    now: () => new Date(nowMs),
    passwordParams: opts.passwordParams ?? FAST,
    signInThrottle: signInThrottle(() => new Date(nowMs), { ...DEFAULT_SIGN_IN_LIMITS, ...opts.limits }),
  });
  const other = buildApp(deps);
  await other.ready();
  return { app: other, pg: db, close: async () => (await other.close(), await db.close()) };
}

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(gated(pgliteDatabase(pg)), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('changing your password', () => {
  it('stores the new password, ends every other session, gives this one a new cookie, and the old password stops working', async () => {
    const u = await enrol('wanjiru@password.example');
    const c = u.client; // passed its second step just now
    const other = await signedIn(u.email, u.secret);
    const half = await passwordOnly(u.email);
    const before = c.cookie;
    const secondStepAt = (await currentSession(c)).secondStepAt;
    const oldHash = (await credentials(u.userId)).password_hash;
    tick(2 * MINUTE);

    const res = await change(c, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    const changedAt = new Date(nowMs).toISOString();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ signedOutOthers: 2 }); // the other browser and the half-signed-in one
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.setCookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/' });
    expect(res.raw).not.toContain(c.cookie!); // the token only travels in the cookie

    // This browser carries on with a new cookie; the old one is dead.
    expect(c.cookie).not.toBe(before);
    expect((await c.get('/v1/me')).status).toBe(200);
    const stale = Object.assign(new Client(), { cookie: before });
    expect((await stale.get('/v1/me')).status).toBe(401);
    // Every other session ended, the half-signed-in one included.
    expect((await other.get('/v1/me')).status).toBe(401);
    expect((await half.post('/v1/auth/mfa/verify', { code: nextCode(u.secret) })).status).toBe(401);
    expect(((await c.get('/v1/me/sessions')).body as unknown[]).length).toBe(1);

    // Changed without a code, the new session keeps how and when it passed its second step.
    expect(await currentSession(c)).toMatchObject({ secondStep: 'totp', secondStepAt });

    // Stored with the same scrypt settings as every password, and dated.
    const cred = await credentials(u.userId);
    expect(cred.password_hash).not.toBe(oldHash);
    expect(cred.password_hash.startsWith(`scrypt$${FAST.N}$${FAST.r}$${FAST.p}$`)).toBe(true);
    expect((await verifyPassword(NEW_PASSWORD, cred.password_hash, FAST)).ok).toBe(true);
    expect(new Date(cred.password_set_at).toISOString()).toBe(changedAt);
    expect((await c.get('/v1/me/password')).body.setAt).toBe(changedAt);

    // The old password no longer signs in; the new one does.
    const old = await new Client('203.0.113.5').post('/v1/auth/login', { email: u.email, password: PASSWORD });
    expect(old.status).toBe(401);
    expect(old.body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await signedIn(u.email, u.secret, NEW_PASSWORD).then((x) => x.get('/v1/me'))).status).toBe(200);

    expect((await auditFor(u.userId)).filter((e) => e.action === 'password.changed')).toEqual([
      { action: 'password.changed', detail: { signedOutOthers: 2, via: 'recent_second_step' }, ip: '127.0.0.1', user_agent: expect.stringContaining('Chrome') },
    ]);
  });

  it('says when the password was set and whether a code is needed, leaking nothing else and writing no audit', async () => {
    const u = await enrol('kendi@password.example');
    const before = (await auditFor(u.userId)).length;
    const fresh = await u.client.get('/v1/me/password');
    // Set at sign-up (by the database's clock, not this test's).
    expect(fresh.body).toEqual({ setAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), codeNeeded: false, codeFreeForSeconds: 600 });
    tick(4 * MINUTE);
    expect((await u.client.get('/v1/me/password')).body).toMatchObject({ codeNeeded: false, codeFreeForSeconds: 360 });
    tick(6 * MINUTE);
    expect((await u.client.get('/v1/me/password')).body).toMatchObject({ codeNeeded: true, codeFreeForSeconds: 0 });
    expect((await auditFor(u.userId)).length).toBe(before);
  });

  it('needs a code once the second step is over 10 minutes old; accepts a right one, refuses a wrong or used one and counts it', async () => {
    const u = await enrol('kioko@password.example');
    const c = u.client;
    tick(10 * MINUTE + 1);

    // No code: asked for one before the password is even checked (nothing counted, nothing changed).
    const none = await change(c, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(none.status).toBe(403);
    expect(none.body.error.code).toBe('CODE_REQUIRED');
    expect((await auditFor(u.userId)).some((e) => e.action === 'password.change_refused')).toBe(false);

    // A wrong code: refused, and counted towards the pause like any wrong code.
    const wrong = await change(c, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: '000000' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe('INVALID_CODE');
    expect((await credentials(u.userId)).second_step_failures).toBe(1);
    expect((await auditFor(u.userId)).at(-1)).toMatchObject({ action: 'password.change_refused', detail: { reason: 'code' } });

    // A code already used (here, to make recovery codes) can't be used again.
    const used = nextCode(u.secret);
    expect((await c.post('/v1/me/recovery-codes', { code: used })).status).toBe(201); // a passed step-up clears the count
    const replay = await change(c, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: used });
    expect(replay.body.error.code).toBe('INVALID_CODE');
    expect((await credentials(u.userId)).second_step_failures).toBe(1);
    const wrongAgain = await change(c, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: '000001' });
    expect(wrongAgain.body.error.code).toBe('INVALID_CODE');
    expect((await credentials(u.userId)).second_step_failures).toBe(2);
    expect((await verifyPassword(PASSWORD, (await credentials(u.userId)).password_hash, FAST)).ok).toBe(true); // unchanged

    // A wrong password with a wrong code: the password is checked first, so the code isn't counted.
    expect((await change(c, { currentPassword: 'Not the password at all', newPassword: NEW_PASSWORD, code: '000002' })).body.error.code).toBe('INVALID_PASSWORD');
    expect((await credentials(u.userId)).second_step_failures).toBe(2);

    // A right code: changed. A passed code clears the count (as every passed second step does), and
    // counts as a second step passed now.
    const ok = await change(c, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: nextCode(u.secret) });
    expect(ok.status).toBe(200);
    expect(await credentials(u.userId)).toMatchObject({ second_step_failures: 0, lock_count: 0, locked_until: null });
    expect(await currentSession(c)).toMatchObject({ secondStep: 'totp', secondStepAt: new Date(nowMs).toISOString() });
    expect((await c.get('/v1/me/password')).body.codeNeeded).toBe(false);
    expect((await auditFor(u.userId)).at(-1)).toMatchObject({ action: 'password.changed', detail: { via: 'totp', signedOutOthers: 0 } });
  });

  it('never stretches the 10 minutes: a change without a code keeps the time of the original second step', async () => {
    const u = await enrol('zawadi@password.example');
    tick(9 * MINUTE);
    expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    tick(2 * MINUTE);
    expect((await u.client.get('/v1/me/password')).body.codeNeeded).toBe(true);
    expect((await change(u.client, { currentPassword: NEW_PASSWORD, newPassword: 'Short rains in October too' })).body.error.code).toBe('CODE_REQUIRED');
  });

  it('counts wrong codes towards the pause, and refuses even a right code while sign-in is paused', async () => {
    const u = await enrol('baraka@password.example');
    tick(11 * MINUTE);
    for (let i = 0; i < 5; i++) expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: `00000${i}` })).status).toBe(403);
    expect((await credentials(u.userId)).locked_until).not.toBeNull();
    expect((await auditFor(u.userId)).at(-1)).toMatchObject({ action: 'account.locked', detail: { minutes: 15, lockCount: 1, after: 'password.change_refused' } });

    const paused = await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: nextCode(u.secret) });
    expect(paused.status).toBe(429);
    expect(paused.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect((await verifyPassword(PASSWORD, (await credentials(u.userId)).password_hash, FAST)).ok).toBe(true);
  });

  it('answers a request with a code during a pause before any password work, and counts nothing (Fable v6 L3)', async () => {
    const u = await enrol('pendo@password.example');
    tick(11 * MINUTE);
    for (let i = 0; i < 5; i++) await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: `00000${i}` });
    const refusedBefore = (await auditFor(u.userId)).filter((e) => e.action === 'password.change_refused').length;
    // Thirty more, right or wrong password: all "paused", none checked. Were the password checked, a
    // wrong one would say INVALID_PASSWORD and five would end this session.
    for (let i = 0; i < 30; i++) {
      const r = await change(u.client, { currentPassword: i % 2 ? PASSWORD : `Wrong guess ${i}!`, newPassword: NEW_PASSWORD, code: '123456' });
      expect(r.status).toBe(429);
      expect(r.body.error.message).toMatch(/paused/);
    }
    expect((await auditFor(u.userId)).filter((e) => e.action === 'password.change_refused').length).toBe(refusedBefore);
    expect((await u.client.get('/v1/me')).status).toBe(200);
    // Moving to a new phone is refused during a pause whatever is given, so the same holds there.
    for (let i = 0; i < 6; i++) expect((await u.client.post('/v1/me/authenticator/replace', { password: `Wrong guess ${i}!`, code: '123456' })).status).toBe(429);
    expect((await u.client.get('/v1/me')).status).toBe(200);
  });

  it('lets a session that has just signed in change it during a pause, and leaves the pause in place', async () => {
    // Someone who knows the password keeps pausing the owner's sign-in (Fable v5b N5). The owner, just
    // signed in, changes the password without a second code; the pause stays until it runs out.
    const u = await enrol('imani@password.example');
    const intruder = await passwordOnly(u.email);
    for (let i = 0; i < 5; i++) await intruder.post('/v1/auth/mfa/verify', { code: '000000' });
    const lockedBefore = await credentials(u.userId);
    expect(lockedBefore.locked_until).not.toBeNull();

    const res = await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.signedOutOthers).toBe(1); // the intruder's half-signed-in session
    const after = await credentials(u.userId);
    expect(after).toMatchObject({ lock_count: lockedBefore.lock_count, second_step_failures: lockedBefore.second_step_failures });
    expect(new Date(after.locked_until!).getTime()).toBe(new Date(lockedBefore.locked_until!).getTime());
    // The intruder's password no longer works; the owner's new one still meets the pause until it ends.
    expect((await new Client('203.0.113.66').post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(401);
    expect((await new Client('203.0.113.67').post('/v1/auth/login', { email: u.email, password: NEW_PASSWORD })).status).toBe(429);
  });
});

describe('wrong current passwords', () => {
  it('are refused with 403, limited per person from any address, and end the session that keeps guessing; the account is never locked', async () => {
    const u = await enrol('kiprotich@password.example');
    const stolen = await signedIn(u.email, u.secret);
    const owner = await signedIn(u.email, u.secret);

    const answers = [];
    for (let i = 1; i <= 5; i++) {
      const r = await change(from(stolen, `203.0.113.${80 + i}`), { currentPassword: `Guess ${i} at the password`, newPassword: NEW_PASSWORD });
      answers.push([r.status, r.body.error.code]);
    }
    expect(answers).toEqual([[403, 'INVALID_PASSWORD'], [403, 'INVALID_PASSWORD'], [403, 'INVALID_PASSWORD'], [403, 'INVALID_PASSWORD'], [401, 'SIGNED_OUT']]);
    expect((await stolen.get('/v1/me')).status).toBe(401);
    const log = await auditFor(u.userId);
    expect(log.filter((e) => e.action === 'password.change_refused').map((e) => e.detail)).toEqual(Array(5).fill({ reason: 'password' }));
    expect(log.filter((e) => e.action === 'session.ended').map((e) => e.detail)).toEqual([{ reason: 'wrong_passwords' }]);

    // Never a lock: the account's second step is untouched, and signing in still works.
    expect(await credentials(u.userId)).toMatchObject({ locked_until: null, lock_count: 0, second_step_failures: 0 });
    expect((await (await signedIn(u.email, u.secret)).get('/v1/me')).status).toBe(200);

    // The owner's own session made no wrong guesses: it waits, but isn't ended.
    const wait = await change(owner, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: nextCode(u.secret) });
    expect(wait.status).toBe(429);
    expect((await owner.get('/v1/me')).status).toBe(200);
    tick(15 * MINUTE);
    expect((await change(owner, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: nextCode(u.secret) })).status).toBe(200);
  });

  it('are counted as they arrive, so a burst gets no more guesses than a trickle', async () => {
    const u = await enrol('nduta@password.example');
    const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => change(from(u.client, `198.51.100.${i + 1}`), { currentPassword: `Burst guess number ${i}`, newPassword: NEW_PASSWORD })));
    const codes = burst.map((r) => r.body.error.code);
    expect(codes.filter((x) => x === 'INVALID_PASSWORD').length).toBeLessThanOrEqual(4);
    // The rest are refused uncounted: signed out at the limit, or arriving after the session ended.
    expect(codes.every((x) => ['INVALID_PASSWORD', 'SIGNED_OUT', 'UNAUTHENTICATED'].includes(x))).toBe(true);
    expect((await auditFor(u.userId)).filter((e) => e.action === 'password.change_refused')).toHaveLength(5); // only 5 were ever checked
    expect((await u.client.get('/v1/me')).status).toBe(401);
  });

  it('share one budget with moving to a new phone', async () => {
    const u = await enrol('otieno@password.example');
    const c = await signedIn(u.email, u.secret);
    for (let i = 0; i < 3; i++) expect((await change(c, { currentPassword: `Wrong guess ${i} here`, newPassword: NEW_PASSWORD })).body.error.code).toBe('INVALID_PASSWORD');
    expect((await c.post('/v1/me/authenticator/replace', { password: 'Wrong guess 3 here' })).body.error.code).toBe('INVALID_PASSWORD');
    expect((await c.post('/v1/me/authenticator/replace', { password: 'Wrong guess 4 here' })).body.error.code).toBe('SIGNED_OUT');
    expect((await c.get('/v1/me')).status).toBe(401);
  });

  it('a right password gives its attempt back, so typos followed by success don’t add up', async () => {
    const u = await enrol('auma@password.example');
    for (let i = 0; i < 4; i++) expect((await change(u.client, { currentPassword: `Typo number ${i}!`, newPassword: NEW_PASSWORD })).status).toBe(403);
    expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    // The count starts again: four more typos are still only typos.
    for (let i = 0; i < 4; i++) expect((await change(u.client, { currentPassword: `Typo again ${i}!`, newPassword: PASSWORD + '!' })).body.error.code).toBe('INVALID_PASSWORD');
    expect((await u.client.get('/v1/me')).status).toBe(200);
  });
});

describe('the new password', () => {
  it('must pass the sign-up rules, differ from the current one and leave out the email name, with specific messages; none of it counts as a guess', async () => {
    const u = await enrol('ruth@password.example');
    const refused = async (body: Record<string, unknown>) => {
      const r = await change(u.client, body);
      expect(r.status).toBe(400);
      return r.body.error as { code: string; message: string };
    };
    expect(await refused({ newPassword: NEW_PASSWORD })).toEqual({ code: 'CURRENT_PASSWORD_REQUIRED', message: 'Enter your current password.' });
    expect(await refused({ currentPassword: PASSWORD })).toEqual({ code: 'WEAK_PASSWORD', message: 'Choose a new password.' });
    expect(await refused({ currentPassword: PASSWORD, newPassword: 12345678901234 })).toMatchObject({ code: 'WEAK_PASSWORD', message: 'Choose a new password.' });
    expect(await refused({ currentPassword: PASSWORD, newPassword: 'Too short' })).toMatchObject({ code: 'WEAK_PASSWORD', message: expect.stringMatching(/at least 12 characters/) });
    expect(await refused({ currentPassword: PASSWORD, newPassword: 'x'.repeat(257) })).toMatchObject({ code: 'WEAK_PASSWORD', message: expect.stringMatching(/at most 256 characters/) });
    expect(await refused({ currentPassword: PASSWORD, newPassword: 'abababababababab' })).toMatchObject({ code: 'WEAK_PASSWORD', message: expect.stringMatching(/at least 5 different characters/) });
    expect(await refused({ currentPassword: PASSWORD, newPassword: 'Truthful RUTH rides at dawn' })).toEqual({
      code: 'WEAK_PASSWORD',
      message: 'Leave “ruth” (the first part of your email address) out of your new password.',
    });
    expect(await refused({ currentPassword: PASSWORD, newPassword: PASSWORD })).toEqual({ code: 'SAME_PASSWORD', message: 'That’s the password you have now. Choose a different one.' });
    // Rules are checked first, even with a wrong current password: nothing is counted or logged.
    expect(await refused({ currentPassword: 'Not the password', newPassword: 'short' })).toMatchObject({ code: 'WEAK_PASSWORD' });
    expect((await auditFor(u.userId)).some((e) => e.action.startsWith('password.'))).toBe(false);

    expect((await change(u.client, { currentPassword: PASSWORD, newPassword: 'Riders at dawn in Nanyuki' })).status).toBe(200);
  });

  it('is judged by the same rules the web app shows as people type', () => {
    const samples = ['', 'Too short', 'x'.repeat(257), 'abababababababab', 'aaaaabbbbbcccccdddd', 'Truthful RUTH rides', 'Nairobi rains in November', 'ñandú ñandú ñandú', '🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂'];
    for (const p of samples) expect(webRule(p, 'ruth@password.example'), p).toBe(brokenPasswordRule(p, 'ruth@password.example'));
    expect(passwordChecks('Long rains come in April', 'ruth@password.example', PASSWORD).every((c) => c.met)).toBe(true);
    expect(passwordChecks(PASSWORD, 'ruth@password.example', PASSWORD).find((c) => c.id === 'different')!.met).toBe(false);
  });
});

describe('who can change it', () => {
  it('needs a fully signed-in session: none or a half-signed-in one gets nothing', async () => {
    const u = await enrol('mumbi@password.example');
    expect((await new Client().post('/v1/me/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).body.error.code).toBe('UNAUTHENTICATED');
    expect((await new Client().get('/v1/me/password')).status).toBe(401);
    const half = await passwordOnly(u.email);
    const res = await half.post('/v1/me/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MFA_REQUIRED');
    expect((await half.get('/v1/me/password')).body.error.code).toBe('MFA_REQUIRED');
    expect((await verifyPassword(PASSWORD, (await credentials(u.userId)).password_hash, FAST)).ok).toBe(true);
    expect((await auditFor(u.userId)).some((e) => e.action.startsWith('password.'))).toBe(false);
  });

  it('only ever changes the password of the person whose session it is', async () => {
    const alice = await enrol('alice@password.example');
    const bob = await enrol('bob@password.example');
    const alicePassword = await credentials(alice.userId);

    // Bob's session, Alice's password and her id or email in the body: checked against Bob's own password.
    const res = await change(bob.client, { currentPassword: PASSWORD + ' (hers)', newPassword: NEW_PASSWORD, userId: alice.userId, email: alice.email });
    expect(res.body.error.code).toBe('INVALID_PASSWORD');
    // With his own password, only his changes, and her sessions carry on.
    expect((await change(bob.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, userId: alice.userId, email: alice.email })).body).toEqual({ signedOutOthers: 0 });
    expect(await credentials(alice.userId)).toEqual(alicePassword);
    expect((await alice.client.get('/v1/me')).status).toBe(200);
    expect((await verifyPassword(NEW_PASSWORD, (await credentials(bob.userId)).password_hash, FAST)).ok).toBe(true);
    expect((await auditFor(alice.userId)).some((e) => e.action.startsWith('password.') || e.action === 'session.ended')).toBe(false);
  });

  it('lets only one of two changes made at the same moment through', async () => {
    const u = await enrol('nekesa@password.example');
    const results = await Promise.all([
      change(u.client, { currentPassword: PASSWORD, newPassword: 'First new password here' }),
      change(u.client, { currentPassword: PASSWORD, newPassword: 'Second new password here' }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect([401, 403, 409]).toContain(statuses[1]);
    const hash = (await credentials(u.userId)).password_hash;
    const works = await Promise.all(['First new password here', 'Second new password here'].map(async (p) => (await verifyPassword(p, hash, FAST)).ok));
    expect(works.filter(Boolean)).toHaveLength(1);
    expect((await auditFor(u.userId)).filter((e) => e.action === 'password.changed')).toHaveLength(1);
  });
});

describe('the audit log', () => {
  it('records each change and refusal without a password, hash, code or token', async () => {
    const u = await enrol('chebet@password.example');
    const c = u.client;
    const secrets: string[] = [PASSWORD, NEW_PASSWORD, u.secret];
    secrets.push(c.cookie!);
    await change(c, { currentPassword: 'A wrong guess for the log', newPassword: NEW_PASSWORD });
    secrets.push('A wrong guess for the log', (await credentials(u.userId)).password_hash);
    expect((await change(c, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    secrets.push(c.cookie!, (await credentials(u.userId)).password_hash);
    tick(11 * MINUTE);
    await change(c, { currentPassword: NEW_PASSWORD, newPassword: 'A third password, briefly', code: '424242' });
    secrets.push('A third password, briefly', '424242');

    const entries = await auditFor(u.userId);
    expect(entries.filter((e) => e.action.startsWith('password.')).map((e) => [e.action, e.detail])).toEqual([
      ['password.change_refused', { reason: 'password' }],
      ['password.changed', { signedOutOthers: 0, via: 'recent_second_step' }],
      ['password.change_refused', { reason: 'code' }],
    ]);
    const log = JSON.stringify((await pg.query(`select * from user_audit_log`)).rows);
    for (const s of secrets) expect(log, s.slice(0, 12)).not.toContain(s);
    // Hashes in any form: none of the scrypt output or salts.
    expect(log).not.toMatch(/scrypt\$/);
  });
});

describe('sign-ins and sessions from before a change (Fable v6 M1)', () => {
  it('a sign-in whose password was checked before the change but finished after it gets the wrong-password answer and leaves nothing', async () => {
    const u = await enrol('mutua@password.example');
    const intruder = new Client('203.0.113.90');
    // Hold an old-password sign-in after its password check, before its last transaction.
    const held = holdNthDatabaseRun(2); // no cookie: 1 is the credentials read, 2 the last transaction
    const login = intruder.post('/v1/auth/login', { email: u.email, password: PASSWORD });
    await held.atGate;
    expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    held.release();

    const late = await login;
    expect(late.status).toBe(401);
    expect(late.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(intruder.cookie).toBeUndefined();
    const { rows } = await pg.query<{ n: number }>(`select count(*)::int as n from sessions where user_id = $1 and revoked_at is null and not mfa_passed`, [u.userId]);
    expect(rows[0]!.n).toBe(0);
    // With no session there is nothing to enter codes on, so no pause.
    for (let i = 0; i < 6; i++) expect((await intruder.post('/v1/auth/mfa/verify', { code: '000000' })).status).toBe(401);
    expect(await credentials(u.userId)).toMatchObject({ locked_until: null, second_step_failures: 0, lock_count: 0 });
  });

  it('a half-signed-in session from before the change is refused mid-request, before its code counts', async () => {
    const u = await enrol('wekesa@password.example');
    const half = await passwordOnly(u.email);
    const held = holdNthDatabaseRun(2); // with a cookie: 1 is the session look-up, 2 the code check
    const verify = half.post('/v1/auth/mfa/verify', { code: '000000' });
    await held.atGate;
    expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    held.release();

    const r = await verify;
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('SIGNED_OUT');
    expect((await credentials(u.userId)).second_step_failures).toBe(0);
    expect((await auditFor(u.userId)).some((e) => e.action === 'mfa.code_refused')).toBe(false);
  });

  it('every session from before the change is worthless, even one whose end was somehow missed', async () => {
    const u = await enrol('akinyi@password.example');
    const other = await signedIn(u.email, u.secret);
    const half = await passwordOnly(u.email);
    expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    // Undo every end, as if another process had missed them: the password version still refuses them.
    await pg.query(`update sessions set revoked_at = null where user_id = $1`, [u.userId]);
    expect((await other.get('/v1/me')).status).toBe(401);
    expect((await half.post('/v1/auth/mfa/verify', { code: nextCode(u.secret) })).status).toBe(401);
    expect((await u.client.get('/v1/me')).status).toBe(200);
    const versions = (await pg.query<{ v: number }>(`select password_version as v from sessions where user_id = $1 order by created_at`, [u.userId])).rows.map((r) => r.v);
    expect(versions.at(-1)).toBe(2);
    expect(versions.filter((v) => v === 2)).toHaveLength(1); // only the session the change gave this browser
    expect((await pg.query<{ v: number }>(`select password_version as v from user_credentials where user_id = $1`, [u.userId])).rows[0]!.v).toBe(2);
  });

  it('a sign-in that upgrades an old hash never writes the old password back over a change', async () => {
    const STRONG = { N: 2 ** 11, r: 8, p: 1 };
    const w = await world({ passwordParams: STRONG });
    try {
      const u = await enrol('omondi@password.example', w.app);
      const storedHash = async () => (await w.pg.query<{ password_hash: string }>(`select password_hash from user_credentials where user_id = $1`, [u.userId])).rows[0]!.password_hash;
      // A hash made before the settings were raised is still upgraded at sign-in when nothing else changed it.
      await w.pg.query(`update user_credentials set password_hash = $1 where user_id = $2`, [await hashPassword(PASSWORD, FAST), u.userId]);
      expect((await new Client('203.0.113.91', w.app).post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(200);
      expect((await storedHash()).startsWith(`scrypt$${STRONG.N}$`)).toBe(true);

      // Again, and this time the owner changes the password while that sign-in is re-hashing the old one.
      await w.pg.query(`update user_credentials set password_hash = $1 where user_id = $2`, [await hashPassword(PASSWORD, FAST), u.userId]);
      const held = holdNthDatabaseRun(2);
      const login = new Client('203.0.113.92', w.app).post('/v1/auth/login', { email: u.email, password: PASSWORD });
      await held.atGate;
      expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
      held.release();
      expect((await login).status).toBe(401);

      const hash = await storedHash();
      expect((await verifyPassword(NEW_PASSWORD, hash, STRONG)).ok).toBe(true);
      expect((await verifyPassword(PASSWORD, hash, STRONG)).ok).toBe(false);
      expect((await new Client('203.0.113.93', w.app).post('/v1/auth/login', { email: u.email, password: PASSWORD })).status).toBe(401);
      expect((await new Client('203.0.113.94', w.app).post('/v1/auth/login', { email: u.email, password: NEW_PASSWORD })).status).toBe(200);
    } finally {
      await w.close();
    }
  });

  it('drops a new phone staged by any session', async () => {
    const u = await enrol('jelimo@password.example');
    const other = await signedIn(u.email, u.secret);
    const staged = await other.post('/v1/me/authenticator/replace', { password: PASSWORD, code: nextCode(u.secret) });
    expect(staged.status).toBe(200);
    expect((await pg.query<{ s: string | null }>(`select totp_pending_secret as s from user_credentials where user_id = $1`, [u.userId])).rows[0]!.s).not.toBeNull();
    expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    expect((await pg.query<{ s: string | null }>(`select totp_pending_secret as s from user_credentials where user_id = $1`, [u.userId])).rows[0]!.s).toBeNull();
    expect((await other.post('/v1/me/authenticator/replace/confirm', { code: totp(staged.body.secret, nowMs) })).status).toBe(401);
  });
});

describe('limits on slow password work (Fable v6 L3, L4)', () => {
  it('a right password at sign-in during a pause keeps its attempt counted, so it can’t run hashes without limit', async () => {
    const u = await enrol('cherono@password.example');
    const intruder = await passwordOnly(u.email);
    for (let i = 0; i < 5; i++) await intruder.post('/v1/auth/mfa/verify', { code: '000000' });
    const c = new Client('203.0.113.95');
    const messages: string[] = [];
    for (let i = 0; i < 6; i++) messages.push((await c.post('/v1/auth/login', { email: u.email, password: PASSWORD })).body.error.message);
    expect(messages.slice(0, 5).every((m) => /paused/.test(m))).toBe(true);
    expect(messages[5]).toMatch(/Too many sign-in attempts/); // the sixth is refused before the hash
    // Only that address and email: from elsewhere the right password still learns of the pause.
    expect((await new Client('203.0.113.96').post('/v1/auth/login', { email: u.email, password: PASSWORD })).body.error.message).toMatch(/paused/);
  });

  it('caps password checks in flight for the whole process; past the cap the answer is "busy", before anything is counted', async () => {
    const w = await world({ limits: { passwordChecksInFlight: 1 } });
    try {
      const u = await enrol('kamau@password.example', w.app);
      // Hold one sign-in inside its password check (its first transaction, the credentials read).
      const held = holdNthDatabaseRun(1);
      const first = new Client('203.0.113.97', w.app).post('/v1/auth/login', { email: u.email, password: PASSWORD });
      await held.atGate;
      const busy = await new Client('203.0.113.98', w.app).post('/v1/auth/login', { email: u.email, password: 'Wrong guess here!' });
      expect(busy.status).toBe(503);
      expect(busy.body.error.code).toBe('BUSY');
      // Every slow hash waits its turn: signing up and changing a password too.
      const signup = await new Client('203.0.113.99', w.app).post('/v1/signup', { companyName: 'Busy Ltd', plan: 'business', ownerName: 'B P', email: 'busy@password.example', password: PASSWORD });
      expect(signup.body.error.code).toBe('BUSY');
      expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).body.error.code).toBe('BUSY');
      held.release();
      expect((await first).status).toBe(200);

      // Nothing was counted for the refused ones: that address still gets its five wrong passwords checked.
      const again = new Client('203.0.113.98', w.app);
      for (let i = 0; i < 5; i++) expect((await again.post('/v1/auth/login', { email: u.email, password: `Wrong guess ${i}!` })).status).toBe(401);
      expect((await change(u.client, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    } finally {
      await w.close();
    }
  });

  it('hands out password-check slots up to the cap, and a release counts once', () => {
    const th = signInThrottle(() => new Date(nowMs), { ...DEFAULT_SIGN_IN_LIMITS, passwordChecksInFlight: 2, passwordChecksKept: 0 });
    const client = clientAddress('172.18.0.1'); // tells nobody apart, so no share of its own
    const a = th.passwordCheckSlot(client)!;
    const b = th.passwordCheckSlot(client)!;
    expect(th.passwordCheckSlot(client)).toBeNull();
    a();
    a();
    const c = th.passwordCheckSlot(client);
    expect(c).not.toBeNull();
    expect(th.passwordCheckSlot(client)).toBeNull();
    b();
    c!();
    expect(th.passwordCheckSlot(client)).not.toBeNull();
  });

  it('keeps the sign-in limiter’s memory bounded: past the ceiling, new counts are refused, never let through', () => {
    let t = Date.parse('2026-12-02T12:00:00Z');
    const th = signInThrottle(() => new Date(t), { ...DEFAULT_SIGN_IN_LIMITS, maxEntries: 10 });
    const shared = clientAddress('172.18.0.1');
    let counted = 0;
    for (let i = 0; i < 1000; i++) if (th.begin(shared, `${'a'.repeat(300)}${i}@x.example`)) counted++;
    expect(counted).toBe(10);
    expect(th.size()).toBe(10);
    // Public addresses still get in, up to twice the ceiling, then they are refused too.
    for (let i = 0; i < 1000; i++) th.begin(clientAddress(`203.0.113.${(i % 200) + 1}`), `someone${i}@x.example`);
    expect(th.size()).toBe(20);
    expect(th.beginStepUp('person', 'session')).toBeNull();
    // Counts already kept carry on; once the window has passed there is room again.
    expect(th.begin(shared, `${'a'.repeat(300)}0@x.example`)).not.toBeNull();
    t += DEFAULT_SIGN_IN_LIMITS.windowMs;
    expect(th.begin(shared, 'new@x.example')).not.toBeNull();
    expect(th.size()).toBe(1);
  });

  it('keeps each email as a short hash, so long emails that share a beginning are still told apart', () => {
    const th = signInThrottle(() => new Date(nowMs));
    const c = clientAddress('203.0.113.120');
    const long = 'b'.repeat(330);
    for (let i = 0; i < 5; i++) expect(th.begin(c, `${long}1@x.example`)).not.toBeNull();
    expect(th.begin(c, `${long}1@x.example`)).toBeNull();
    expect(th.begin(c, `${long}2@x.example`)).not.toBeNull();
    // A whole window of different emails from one shared address, as in the review's probe: bounded.
    const flood = signInThrottle(() => new Date(nowMs));
    for (let i = 0; i < 300_000; i++) flood.begin(clientAddress('172.18.0.1'), `${'a'.repeat(300)}${i}@x.example`);
    expect(flood.size()).toBe(DEFAULT_SIGN_IN_LIMITS.maxEntries);
  });
});
