import type { Deps } from '../deps.js';
import { ApiError, conflict, tooMany, unauthorised } from '../errors.js';
import { clientAddress, type ClientAddress } from '../security/client-address.js';
import { newToken, tokenHash } from '../security/crypto.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../security/password.js';
import { newRecoveryCodes, normaliseRecoveryCode } from '../security/recovery.js';
import { newTotpSecret, otpauthUri, verifyTotp } from '../security/totp.js';
import { canonicalEmail, emailAllowed } from '../tenancy.js';
import type { Sql } from '../db.js';

export type SecondStepMethod = 'totp' | 'recovery_code';

export interface Session {
  id: string;
  userId: string;
  email: string;
  displayName: string;
  mfaPassed: boolean;
  mfaEnrolled: boolean;
  /** How this session passed its second step (null before it has). */
  secondStep: SecondStepMethod | null;
  mfaPassedAt: string | null;
}

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
  /** The client address the sign-in limits count by (see security/client-address.ts). */
  client?: ClientAddress;
}

const GENERIC = 'Email or password is incorrect';
const hex = (b: Buffer) => b.toString('hex');
const totpContext = (userId: string) => `totp:${userId}`;
const pendingContext = (userId: string) => `totp-pending:${userId}`;

/** How long a new phone's set-up waits to be confirmed, and how long a recovery sign-in counts as proof to start one. */
const PENDING_MS = 10 * 60 * 1000;
const RECENT_RECOVERY_MS = 10 * 60 * 1000;

/** A new session. `secondStep` null: only the password has been checked. */
async function createSession(sql: Sql, deps: Deps, userId: string, secondStep: SecondStepMethod | null, meta: RequestMeta): Promise<string> {
  const token = newToken();
  const now = deps.now();
  await sql.query(
    `insert into sessions (token_hash, user_id, mfa_passed, second_step_method, mfa_passed_at, created_at, last_seen_at, expires_at, ip, user_agent)
     values (decode($1, 'hex'), $2::uuid, $3, $4, case when $3 then $5::timestamptz end, $5::timestamptz, $5::timestamptz, $6::timestamptz, $7, $8)`,
    [hex(tokenHash(token)), userId, secondStep !== null, secondStep, now.toISOString(), new Date(now.getTime() + deps.session.maxAgeMs).toISOString(), meta.ip ?? null, meta.userAgent?.slice(0, 300) ?? null],
  );
  return token;
}

const isLocked = (lockedUntil: Date | string | null, deps: Deps) => Boolean(lockedUntil && new Date(lockedUntil).getTime() > deps.now().getTime());

function wait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 90) return minutes === 1 ? 'a minute' : `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return `about ${hours} hours`;
}

function lockedError(lockedUntil: Date | string, deps: Deps): ApiError {
  return tooMany(`Too many wrong codes, so sign-in is paused for this account. Try again in ${wait(new Date(lockedUntil).getTime() - deps.now().getTime())}.`);
}

function assertNotLocked(lockedUntil: Date | string | null, deps: Deps): void {
  if (lockedUntil && isLocked(lockedUntil, deps)) throw lockedError(lockedUntil, deps);
}

/**
 * Step 1 of sign-in. Returns a session that can only finish MFA (or set it up, for a new account).
 *
 * Wrong passwords never lock the account: they are limited per client address and email, and per
 * address (see security/throttle.ts), which a stranger can't use to keep the owner out. Each attempt
 * is counted as it arrives, before the slow check, and a right password takes it back. A wrong
 * password gets the same answer, after the same work, whether the email is unknown, known or locked.
 * Only someone with the right password learns that the account is locked.
 *
 * An address at an email domain this deployment does not accept is treated as an unknown email,
 * whether or not an account exists for it: the same count, the same lookup, the same slow check,
 * the same answer. Its password is never checked, so nothing can be learned about that account.
 */
export async function login(deps: Deps, email: string, password: string, meta: RequestMeta): Promise<{ token: string; mfaEnrolled: boolean }> {
  const normalised = canonicalEmail(deps.tenancy, email);
  const allowed = emailAllowed(deps.tenancy, normalised);
  const attempt = deps.signInThrottle.begin(meta.client ?? clientAddress(meta.ip), normalised);
  if (!attempt) throw tooMany('Too many sign-in attempts. Wait 15 minutes and try again.');

  let row: { id: string; password_hash: string; totp_enabled: boolean } | undefined;
  let ok = false;
  let upgraded: string | null = null;
  try {
    row = await deps.db.run('axyon_auth', {}, async (sql) => {
      const { rows } = await sql.query<{ id: string; password_hash: string; totp_enabled: boolean }>(
        `select u.id, c.password_hash, c.totp_enabled
           from users u join user_credentials c on c.user_id = u.id
          where u.email = $1 and not u.is_agent`,
        [normalised],
      );
      return rows[0];
    });
    if (!row || !allowed) {
      await burnPasswordCheck(String(password ?? ''), deps.passwordParams);
    } else {
      const result = await verifyPassword(String(password ?? ''), row.password_hash, deps.passwordParams);
      ok = result.ok;
      if (ok && result.needsRehash) upgraded = await hashPassword(String(password), deps.passwordParams);
    }
  } catch (err) {
    attempt.cancel();
    throw err;
  }
  // A wrong password (or an unknown or outside email) keeps its attempt counted.
  if (!row || !allowed || !ok) throw unauthorised('INVALID_CREDENTIALS', GENERIC);
  attempt.passed();
  const user = row;

  // The lock is read again on the locked row, after the slow password check: a lock set by wrong
  // codes meanwhile still holds. Nothing here ever clears a lock or the count of wrong codes.
  const outcome = await deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{ locked_until: Date | null }>(`select locked_until from user_credentials where user_id = $1::uuid for update`, [user.id]);
    const lockedUntil = rows[0]?.locked_until ?? null;
    if (lockedUntil && isLocked(lockedUntil, deps)) return { locked: lockedUntil, token: null };
    if (upgraded) await sql.query(`update user_credentials set password_hash = $2 where user_id = $1::uuid`, [user.id, upgraded]);
    return { locked: null, token: await createSession(sql, deps, user.id, null, meta) };
  });
  if (outcome.token === null) throw lockedError(outcome.locked!, deps);
  return { token: outcome.token, mfaEnrolled: user.totp_enabled };
}

/** Look up the session behind a token. Expired, idle, revoked or unknown tokens all return null. */
export async function resolveSession(deps: Deps, token: string | undefined): Promise<Session | null> {
  if (!token || token.length < 32 || token.length > 128) return null;
  const now = deps.now();
  return deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{
      id: string; user_id: string; email: string; display_name: string; mfa_passed: boolean; totp_enabled: boolean;
      second_step_method: SecondStepMethod | null; mfa_passed_at: Date | null;
    }>(
      `select s.id, s.user_id, u.email, u.display_name, s.mfa_passed, coalesce(c.totp_enabled, false) as totp_enabled,
              s.second_step_method, s.mfa_passed_at
         from sessions s
         join users u on u.id = s.user_id
         left join user_credentials c on c.user_id = s.user_id
        where s.token_hash = decode($1, 'hex')
          and s.revoked_at is null
          and s.expires_at > $2::timestamptz
          and s.last_seen_at > $3::timestamptz`,
      [hex(tokenHash(token)), now.toISOString(), new Date(now.getTime() - deps.session.idleMs).toISOString()],
    );
    const s = rows[0];
    if (!s) return null;
    // A session opened before the allowed domains were narrowed stops working at once.
    if (!emailAllowed(deps.tenancy, s.email)) return null;
    await sql.query(`update sessions set last_seen_at = $2::timestamptz where id = $1::uuid`, [s.id, now.toISOString()]);
    return {
      id: s.id, userId: s.user_id, email: s.email, displayName: s.display_name, mfaPassed: s.mfa_passed, mfaEnrolled: s.totp_enabled,
      secondStep: s.second_step_method, mfaPassedAt: s.mfa_passed_at ? new Date(s.mfa_passed_at).toISOString() : null,
    };
  });
}

/** Start authenticator-app setup. Only for an account without MFA yet. */
export async function startTotpEnrollment(deps: Deps, session: Session): Promise<{ secret: string; otpauthUri: string }> {
  if (session.mfaEnrolled) throw conflict('MFA_ALREADY_ENABLED', 'Two-step sign-in is already set up');
  const secret = newTotpSecret();
  await deps.db.run('axyon_auth', {}, (sql) =>
    sql.query(`update user_credentials set totp_secret = $2 where user_id = $1::uuid and not totp_enabled`, [
      session.userId,
      deps.box.seal(secret, totpContext(session.userId)),
    ]),
  );
  return { secret, otpauthUri: otpauthUri(secret, session.email) };
}

interface SecondStep {
  totp_secret: string | null;
  totp_enabled: boolean;
  totp_last_step: string | null;
  locked_until: Date | null;
  second_step_failures: number;
  lock_count: number;
  totp_pending_secret: string | null;
  totp_pending_expires_at: Date | null;
  totp_pending_session_id: string | null;
  totp_pending_via: string | null;
  totp_pending_attempts: number;
}

/**
 * A person's second-step state, locked for the rest of the transaction. Every code attempt (TOTP or
 * recovery, at sign-in or step-up) takes this lock first, so attempts for one person are checked and
 * counted one at a time and parallel guesses can't slip past the lockout.
 */
async function lockSecondStep(sql: Sql, userId: string): Promise<SecondStep | undefined> {
  const { rows } = await sql.query<SecondStep>(
    `select totp_secret, totp_enabled, totp_last_step::text as totp_last_step, locked_until, second_step_failures, lock_count,
            totp_pending_secret, totp_pending_expires_at, totp_pending_session_id, totp_pending_via, totp_pending_attempts
       from user_credentials where user_id = $1::uuid for update`,
    [userId],
  );
  return rows[0];
}

/** The step an authenticator code matched, or null. Codes at or before the last accepted step are refused. */
function matchTotp(deps: Deps, userId: string, cred: SecondStep, code: unknown): bigint | null {
  if (!cred.totp_secret) return null;
  const secret = deps.box.open(cred.totp_secret, totpContext(userId));
  return verifyTotp(secret, String(code ?? '').replace(/\s/g, ''), deps.now().getTime(), cred.totp_last_step ? BigInt(cred.totp_last_step) : null);
}

/** After a passed second step (or step-up), the count of wrong codes and the lock history start again. */
const CLEAR_FAILURES = 'second_step_failures = 0, lock_count = 0, locked_until = null';

/**
 * A wrong second-step code: audit it, count it, and after too many in a row lock the account, each
 * lock twice as long as the one before (up to a cap). Call with the row held by lockSecondStep.
 */
async function refuseCode(sql: Sql, deps: Deps, userId: string, cred: SecondStep, meta: RequestMeta, action: string, detail: Record<string, unknown>): Promise<void> {
  await auditUser(sql, deps, userId, action, detail, meta);
  const failures = cred.second_step_failures + 1;
  if (failures < deps.lockout.maxAttempts) {
    await sql.query(`update user_credentials set second_step_failures = $2 where user_id = $1::uuid`, [userId, failures]);
    return;
  }
  const ms = Math.min(deps.lockout.lockMs * 2 ** Math.min(cred.lock_count, 20), deps.lockout.maxLockMs);
  await sql.query(
    `update user_credentials set second_step_failures = 0, lock_count = lock_count + 1, locked_until = $2::timestamptz where user_id = $1::uuid`,
    [userId, new Date(deps.now().getTime() + ms).toISOString()],
  );
  await auditUser(sql, deps, userId, 'account.locked', { minutes: Math.round(ms / 60_000), lockCount: cred.lock_count + 1, after: action }, meta);
}

/**
 * The stored form of a recovery code: a keyed fingerprint (HMAC-SHA256, key derived from
 * AXYON_SECRET_KEY), bound to the person, so a row copied to another account never matches.
 */
const recoveryHash = (deps: Deps, userId: string, normalised: string) => hex(deps.box.mac('recovery_code', `${userId}:${normalised}`));

/** Spend one recovery code if it is the person's and unused; in the same statement that checks it. */
async function spendRecoveryCode(sql: Sql, deps: Deps, userId: string, normalised: string | null): Promise<boolean> {
  if (!normalised) return false;
  const { rows } = await sql.query<{ id: string }>(
    `update recovery_codes set used_at = $3::timestamptz
      where user_id = $1::uuid and code_hash = decode($2, 'hex') and used_at is null
     returning id`,
    [userId, recoveryHash(deps, userId, normalised), deps.now().toISOString()],
  );
  return rows.length === 1;
}

/** Write to the person's own audit log. `detail` must never hold a code, fingerprint, seed, password or token. */
async function auditUser(sql: Sql, deps: Deps, userId: string, action: string, detail: Record<string, unknown>, meta: RequestMeta): Promise<void> {
  await sql.query(
    `insert into user_audit_log (user_id, action, detail, ip, user_agent, at) values ($1::uuid, $2, $3::jsonb, $4, $5, $6::timestamptz)`,
    [userId, action, JSON.stringify(detail), meta.ip ?? null, meta.userAgent?.slice(0, 300) ?? null, deps.now().toISOString()],
  );
}

/** Replace all of a person's recovery codes with a new set, inside the caller's transaction. */
async function replaceRecoveryCodes(sql: Sql, deps: Deps, userId: string): Promise<{ codes: string[]; createdAt: string; unusedReplaced: number }> {
  const { rows: old } = await sql.query<{ used_at: Date | null }>(`delete from recovery_codes where user_id = $1::uuid returning used_at`, [userId]);
  const codes = newRecoveryCodes();
  const createdAt = deps.now().toISOString();
  await sql.query(
    `insert into recovery_codes (user_id, code_hash, created_at)
     select $1::uuid, decode(h, 'hex'), $3::timestamptz from unnest($2::text[]) as h`,
    [userId, codes.map((c) => recoveryHash(deps, userId, normaliseRecoveryCode(c)!)), createdAt],
  );
  return { codes, createdAt, unusedReplaced: old.filter((r) => r.used_at === null).length };
}

/** End every other session of the person, half-signed-in ones included. Returns how many. */
async function endOtherSessions(sql: Sql, deps: Deps, session: Session): Promise<number> {
  const { rows } = await sql.query<{ id: string }>(
    `update sessions set revoked_at = $3::timestamptz where user_id = $1::uuid and id <> $2::uuid and revoked_at is null returning id`,
    [session.userId, session.id, deps.now().toISOString()],
  );
  return rows.length;
}

/** End the current session and issue a fully signed-in one, recording how the second step was passed. */
async function passSecondStep(sql: Sql, deps: Deps, session: Session, method: SecondStepMethod, meta: RequestMeta): Promise<string> {
  await sql.query(`update sessions set revoked_at = $2::timestamptz where id = $1::uuid`, [session.id, deps.now().toISOString()]);
  return createSession(sql, deps, session.userId, method, meta);
}

export interface MfaResult {
  token: string;
  /** Only when this code finished setting up the authenticator: the first recovery codes, to show once. */
  recoveryCodes?: string[];
}

/**
 * Step 2 of sign-in (or the end of MFA setup). On success the half-signed-in session is ended and a
 * new one issued, so a token seen before MFA is worthless afterwards. Finishing setup also makes the
 * person's first recovery codes.
 */
export async function verifyMfa(deps: Deps, session: Session, code: string, meta: RequestMeta): Promise<MfaResult> {
  const result = await deps.db.run('axyon_auth', {}, async (sql) => {
    const cred = await lockSecondStep(sql, session.userId);
    if (!cred?.totp_secret) throw conflict('MFA_NOT_STARTED', 'Set up your authenticator app first');
    assertNotLocked(cred.locked_until, deps);

    const step = matchTotp(deps, session.userId, cred, code);
    if (step === null) {
      await refuseCode(sql, deps, session.userId, cred, meta, 'mfa.code_refused', { setup: !cred.totp_enabled });
      return null;
    }
    await sql.query(
      `update user_credentials set totp_enabled = true, totp_last_step = $2::bigint, ${CLEAR_FAILURES} where user_id = $1::uuid`,
      [session.userId, step.toString()],
    );
    let recoveryCodes: string[] | undefined;
    if (!cred.totp_enabled) {
      recoveryCodes = (await replaceRecoveryCodes(sql, deps, session.userId)).codes;
      await auditUser(sql, deps, session.userId, 'mfa.enabled', { method: 'totp' }, meta);
      await auditUser(sql, deps, session.userId, 'recovery_codes.created', { count: recoveryCodes.length, reason: 'mfa_setup' }, meta);
    }
    const token = await passSecondStep(sql, deps, session, 'totp', meta);
    return recoveryCodes ? { token, recoveryCodes } : { token };
  });
  // Thrown after the transaction, so the failed attempt stays counted.
  if (!result) throw unauthorised('INVALID_CODE', 'That code did not work. Check your authenticator app and try again.');
  return result;
}

/**
 * Step 2 of sign-in with a recovery code instead of the authenticator. The code is spent in the
 * same statement that checks it, so it can never be used twice. Wrong codes count towards the same
 * lockout as wrong authenticator codes. Someone using a recovery code has usually lost a device, so
 * every other session ends: the lost phone's included.
 */
export async function verifyRecoveryCode(deps: Deps, session: Session, code: unknown, meta: RequestMeta): Promise<{ token: string; remaining: number; signedOutOthers: number }> {
  const normalised = normaliseRecoveryCode(code);
  const result = await deps.db.run('axyon_auth', {}, async (sql) => {
    const cred = await lockSecondStep(sql, session.userId);
    if (!cred?.totp_enabled) throw conflict('MFA_NOT_STARTED', 'Set up your authenticator app first');
    assertNotLocked(cred.locked_until, deps);

    if (!(await spendRecoveryCode(sql, deps, session.userId, normalised))) {
      await refuseCode(sql, deps, session.userId, cred, meta, 'mfa.recovery_code_refused', { wellFormed: normalised !== null });
      return null;
    }
    const remaining = await unusedRecoveryCodes(sql, session.userId);
    await sql.query(`update user_credentials set ${CLEAR_FAILURES} where user_id = $1::uuid`, [session.userId]);
    const signedOutOthers = await endOtherSessions(sql, deps, session);
    await auditUser(sql, deps, session.userId, 'mfa.recovery_code_used', { remaining, signedOutOthers }, meta);
    return { token: await passSecondStep(sql, deps, session, 'recovery_code', meta), remaining, signedOutOthers };
  });
  if (!result) throw unauthorised('INVALID_RECOVERY_CODE', 'That recovery code did not work. Check it and try again. Each code works only once.');
  return result;
}

async function unusedRecoveryCodes(sql: Sql, userId: string): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from recovery_codes where user_id = $1::uuid and used_at is null`, [userId]);
  return rows[0]?.n ?? 0;
}

export interface RecoveryCodeStatus {
  /** Codes not yet used. 0 for people who set up two-step sign-in before recovery codes existed. */
  remaining: number;
  /** Codes in the current set, used or not. */
  total: number;
  /** When the current set was made; null if there is none. */
  createdAt: string | null;
}

/** How many recovery codes are left, and when they were made. Never the codes themselves; not audited (nothing secret). */
export async function recoveryCodeStatus(deps: Deps, session: Session): Promise<RecoveryCodeStatus> {
  return deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{ remaining: number; total: number; created_at: Date | null }>(
      `select count(*) filter (where used_at is null)::int as remaining, count(*)::int as total, max(created_at) as created_at
         from recovery_codes where user_id = $1::uuid`,
      [session.userId],
    );
    const r = rows[0];
    return { remaining: r?.remaining ?? 0, total: r?.total ?? 0, createdAt: r?.created_at ? new Date(r.created_at).toISOString() : null };
  });
}

/**
 * A fresh set of recovery codes. Needs a current authenticator code (step-up), even though the
 * session is fully signed in, so a stolen session alone can't mint codes. All earlier codes stop
 * working in the same transaction. The new codes are returned this once.
 */
export async function regenerateRecoveryCodes(deps: Deps, session: Session, code: unknown, meta: RequestMeta): Promise<{ codes: string[]; remaining: number; createdAt: string }> {
  const result = await deps.db.run('axyon_auth', {}, async (sql) => {
    const cred = await lockSecondStep(sql, session.userId);
    if (!cred?.totp_enabled) throw conflict('MFA_NOT_STARTED', 'Set up your authenticator app first');
    assertNotLocked(cred.locked_until, deps);

    const step = matchTotp(deps, session.userId, cred, code);
    if (step === null) {
      await refuseCode(sql, deps, session.userId, cred, meta, 'recovery_codes.regenerate_refused', {});
      return null;
    }
    await sql.query(
      `update user_credentials set totp_last_step = $2::bigint, ${CLEAR_FAILURES} where user_id = $1::uuid`,
      [session.userId, step.toString()],
    );
    const fresh = await replaceRecoveryCodes(sql, deps, session.userId);
    await auditUser(sql, deps, session.userId, 'recovery_codes.regenerated', { count: fresh.codes.length, unusedReplaced: fresh.unusedReplaced }, meta);
    return { codes: fresh.codes, remaining: fresh.codes.length, createdAt: fresh.createdAt };
  });
  // 403, not 401: the session is fine; only this extra check failed.
  if (!result) throw new ApiError(403, 'INVALID_CODE', 'That code did not work. Enter the code your authenticator app shows now. If you have just used one, wait for the next.');
  return result;
}

// ------------------------------------------------------ moving to a new phone

export type ReplaceVia = 'totp' | 'recovery_code' | 'recent_recovery_sign_in';

/**
 * Start moving two-step sign-in to a new phone. Needs a fully signed-in session, the password again
 * (so a stolen session alone can't do it), and one of: a code from the current authenticator; an
 * unused recovery code (spent here); or this session having signed in with a recovery code in the
 * last 10 minutes (so someone who used their last code isn't stranded).
 *
 * The new seed is only staged, sealed, for 10 minutes: the current authenticator keeps working until
 * a code from the new one is confirmed (confirmAuthenticatorReplacement).
 */
export async function startAuthenticatorReplacement(
  deps: Deps,
  session: Session,
  input: { password?: unknown; code?: unknown; recoveryCode?: unknown },
  meta: RequestMeta,
): Promise<{ secret: string; otpauthUri: string; expiresAt: string; via: ReplaceVia }> {
  // The password first, so a wrong one never spends a recovery code. Wrong ones are limited per
  // person, not per address: here the thing that could be stolen is the session, which can come from
  // anywhere. A session that runs into the limit is ended.
  const attempt = deps.signInThrottle.beginStepUp(session.userId, session.id);
  if (!attempt) {
    if (deps.signInThrottle.stepUpTriedBy(session.id)) throw await endForWrongPasswords(deps, session, meta);
    throw tooMany('Too many wrong passwords for this account. Wait 15 minutes and try again.');
  }
  let passwordOk = false;
  try {
    const hash = await deps.db.run('axyon_auth', {}, async (sql) => {
      const { rows } = await sql.query<{ password_hash: string }>(`select password_hash from user_credentials where user_id = $1::uuid`, [session.userId]);
      return rows[0]?.password_hash;
    });
    passwordOk = Boolean(hash) && (await verifyPassword(String(input.password ?? ''), hash!, deps.passwordParams)).ok;
  } catch (err) {
    attempt.cancel();
    throw err;
  }
  if (!passwordOk) {
    await deps.db.run('axyon_auth', {}, (sql) => auditUser(sql, deps, session.userId, 'mfa.authenticator_replace_refused', { reason: 'password' }, meta));
    if (deps.signInThrottle.stepUpLimitReached(session.userId)) throw await endForWrongPasswords(deps, session, meta);
    throw new ApiError(403, 'INVALID_PASSWORD', 'That password isn’t right. Try again.');
  }
  attempt.passed();

  const hasCode = typeof input.code === 'string' && input.code.trim() !== '';
  const hasRecovery = typeof input.recoveryCode === 'string' && input.recoveryCode.trim() !== '';
  const result = await deps.db.run('axyon_auth', {}, async (sql) => {
    const cred = await lockSecondStep(sql, session.userId);
    if (!cred?.totp_enabled) throw conflict('MFA_NOT_STARTED', 'Set up your authenticator app first');
    assertNotLocked(cred.locked_until, deps);

    let via: ReplaceVia;
    if (hasCode) {
      const step = matchTotp(deps, session.userId, cred, input.code);
      if (step === null) {
        await refuseCode(sql, deps, session.userId, cred, meta, 'mfa.authenticator_replace_refused', { reason: 'code' });
        return null;
      }
      await sql.query(`update user_credentials set totp_last_step = $2::bigint, ${CLEAR_FAILURES} where user_id = $1::uuid`, [session.userId, step.toString()]);
      via = 'totp';
    } else if (hasRecovery) {
      const normalised = normaliseRecoveryCode(input.recoveryCode);
      if (!(await spendRecoveryCode(sql, deps, session.userId, normalised))) {
        await refuseCode(sql, deps, session.userId, cred, meta, 'mfa.authenticator_replace_refused', { reason: 'recovery_code', wellFormed: normalised !== null });
        return null;
      }
      await sql.query(`update user_credentials set ${CLEAR_FAILURES} where user_id = $1::uuid`, [session.userId]);
      via = 'recovery_code';
    } else if (session.secondStep === 'recovery_code' && session.mfaPassedAt && deps.now().getTime() - Date.parse(session.mfaPassedAt) < RECENT_RECOVERY_MS) {
      via = 'recent_recovery_sign_in';
    } else {
      throw new ApiError(403, 'PROOF_REQUIRED', 'Enter a code from your current authenticator app, or one of your recovery codes.');
    }

    const secret = newTotpSecret();
    const expiresAt = new Date(deps.now().getTime() + PENDING_MS).toISOString();
    await sql.query(
      `update user_credentials
          set totp_pending_secret = $2, totp_pending_expires_at = $3::timestamptz, totp_pending_session_id = $4::uuid,
              totp_pending_via = $5, totp_pending_attempts = 0
        where user_id = $1::uuid`,
      [session.userId, deps.box.seal(secret, pendingContext(session.userId)), expiresAt, session.id, via],
    );
    await auditUser(sql, deps, session.userId, 'mfa.authenticator_replace_started', { via }, meta);
    return { secret, otpauthUri: otpauthUri(secret, session.email), expiresAt, via };
  });
  if (!result) {
    throw new ApiError(403, 'INVALID_CODE', hasCode ? 'That code did not work. Enter the code your current authenticator app shows now.' : 'That recovery code did not work. Check it and try again. Each code works only once.');
  }
  return result;
}

/** Too many wrong passwords at the re-check: end this session (audited once) and say so. */
async function endForWrongPasswords(deps: Deps, session: Session, meta: RequestMeta): Promise<ApiError> {
  await deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{ id: string }>(
      `update sessions set revoked_at = $2::timestamptz where id = $1::uuid and revoked_at is null returning id`,
      [session.id, deps.now().toISOString()],
    );
    if (rows.length) await auditUser(sql, deps, session.userId, 'session.ended', { reason: 'wrong_passwords' }, meta);
  });
  return unauthorised('SIGNED_OUT', 'Too many wrong passwords, so you’ve been signed out here. Sign in again to carry on.');
}

const CLEAR_PENDING = `totp_pending_secret = null, totp_pending_expires_at = null, totp_pending_session_id = null, totp_pending_via = null, totp_pending_attempts = 0`;

/**
 * Finish moving to a new phone with a code from the new authenticator. In one transaction: the new
 * seed replaces the old one, recovery codes are replaced (returned once), every other session ends,
 * half-signed-in ones included, and this session is replaced. Only the session that started the move
 * can finish it. After too many wrong codes the staged seed is dropped and the move starts again.
 */
export async function confirmAuthenticatorReplacement(
  deps: Deps,
  session: Session,
  code: unknown,
  meta: RequestMeta,
): Promise<{ token: string; recoveryCodes: string[]; createdAt: string; signedOutOthers: number }> {
  const result = await deps.db.run('axyon_auth', {}, async (sql) => {
    const cred = await lockSecondStep(sql, session.userId);
    const pending = cred?.totp_pending_secret && cred.totp_pending_expires_at && new Date(cred.totp_pending_expires_at).getTime() > deps.now().getTime() && cred.totp_pending_session_id === session.id;
    if (!cred || !pending) {
      throw conflict('NO_NEW_PHONE_PENDING', 'This set-up has run out of time or was started somewhere else. Start again.');
    }
    const secret = deps.box.open(cred.totp_pending_secret!, pendingContext(session.userId));
    const step = verifyTotp(secret, String(code ?? '').replace(/\s/g, ''), deps.now().getTime(), null);
    if (step === null) {
      const attempts = cred.totp_pending_attempts + 1;
      if (attempts >= deps.lockout.maxAttempts) {
        await sql.query(`update user_credentials set ${CLEAR_PENDING} where user_id = $1::uuid`, [session.userId]);
        await auditUser(sql, deps, session.userId, 'mfa.authenticator_replace_abandoned', { reason: 'wrong_codes' }, meta);
        return { refused: 'discarded' as const };
      }
      await sql.query(`update user_credentials set totp_pending_attempts = $2 where user_id = $1::uuid`, [session.userId, attempts]);
      return { refused: 'wrong' as const };
    }

    await sql.query(
      `update user_credentials
          set totp_secret = $2, totp_enabled = true, totp_last_step = $3::bigint, ${CLEAR_PENDING}, ${CLEAR_FAILURES}
        where user_id = $1::uuid`,
      [session.userId, deps.box.seal(secret, totpContext(session.userId)), step.toString()],
    );
    const fresh = await replaceRecoveryCodes(sql, deps, session.userId);
    const signedOutOthers = await endOtherSessions(sql, deps, session);
    await auditUser(sql, deps, session.userId, 'mfa.authenticator_replaced', { via: cred.totp_pending_via, signedOutOthers, recoveryCodes: fresh.codes.length }, meta);
    const token = await passSecondStep(sql, deps, session, 'totp', meta);
    return { token, recoveryCodes: fresh.codes, createdAt: fresh.createdAt, signedOutOthers };
  });
  if ('refused' in result) {
    if (result.refused === 'discarded') throw conflict('NO_NEW_PHONE_PENDING', 'Too many wrong codes from the new phone. Start again: your current set-up hasn’t changed.');
    throw new ApiError(403, 'INVALID_CODE', 'That code did not work. Enter the code the new phone shows now.');
  }
  return result;
}

export async function logout(deps: Deps, session: Session): Promise<void> {
  await deps.db.run('axyon_auth', {}, (sql) =>
    sql.query(`update sessions set revoked_at = $2::timestamptz where id = $1::uuid and revoked_at is null`, [session.id, deps.now().toISOString()]),
  );
}

/** Companies the person belongs to (for the company switcher). */
export async function myCompanies(deps: Deps, userId: string): Promise<{ id: string; legalName: string }[]> {
  return deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{ id: string; legal_name: string }>(
      `select c.id, c.legal_name from memberships m join companies c on c.id = m.company_id
        where m.user_id = $1::uuid and m.status = 'active' order by c.legal_name`,
      [userId],
    );
    return rows.map((r) => ({ id: r.id, legalName: r.legal_name }));
  });
}

export interface SessionInfo {
  id: string;
  current: boolean;
  createdAt: string;
  lastSeenAt: string;
  ip: string | null;
  device: string;
  /** How the session passed its second step, and when. */
  secondStep: SecondStepMethod | null;
  secondStepAt: string | null;
}

/** A short, readable name for a browser and system from its user-agent string. */
export function deviceName(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const os = /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Unknown system';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'a browser';
  return `${browser} on ${os}`;
}

export async function listSessions(deps: Deps, session: Session): Promise<SessionInfo[]> {
  const now = deps.now();
  return deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{ id: string; created_at: Date; last_seen_at: Date; ip: string | null; user_agent: string | null; second_step_method: SecondStepMethod | null; mfa_passed_at: Date | null }>(
      `select id, created_at, last_seen_at, ip, user_agent, second_step_method, mfa_passed_at from sessions
        where user_id = $1::uuid and revoked_at is null and mfa_passed
          and expires_at > $2::timestamptz and last_seen_at > $3::timestamptz
        order by last_seen_at desc limit 50`,
      [session.userId, now.toISOString(), new Date(now.getTime() - deps.session.idleMs).toISOString()],
    );
    return rows.map((r) => ({
      id: r.id,
      current: r.id === session.id,
      createdAt: new Date(r.created_at).toISOString(),
      lastSeenAt: new Date(r.last_seen_at).toISOString(),
      ip: r.ip,
      device: deviceName(r.user_agent),
      secondStep: r.second_step_method,
      secondStepAt: r.mfa_passed_at ? new Date(r.mfa_passed_at).toISOString() : null,
    }));
  });
}

/** Sign out everywhere else, for example after using a shared computer. */
export async function signOutOthers(deps: Deps, session: Session): Promise<number> {
  return deps.db.run('axyon_auth', {}, (sql) => endOtherSessions(sql, deps, session));
}
