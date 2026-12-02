import type { Deps } from '../deps.js';
import { conflict, tooMany, unauthorised } from '../errors.js';
import { newToken, tokenHash } from '../security/crypto.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../security/password.js';
import { newTotpSecret, otpauthUri, verifyTotp } from '../security/totp.js';
import { canonicalEmail, emailAllowed } from '../tenancy.js';
import type { Sql } from '../db.js';

export interface Session {
  id: string;
  userId: string;
  email: string;
  displayName: string;
  mfaPassed: boolean;
  mfaEnrolled: boolean;
}

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
}

const GENERIC = 'Email or password is incorrect';
const hex = (b: Buffer) => b.toString('hex');
const totpContext = (userId: string) => `totp:${userId}`;

async function createSession(sql: Sql, deps: Deps, userId: string, mfaPassed: boolean, meta: RequestMeta): Promise<string> {
  const token = newToken();
  const now = deps.now();
  await sql.query(
    `insert into sessions (token_hash, user_id, mfa_passed, created_at, last_seen_at, expires_at, ip, user_agent)
     values (decode($1, 'hex'), $2::uuid, $3, $4::timestamptz, $4::timestamptz, $5::timestamptz, $6, $7)`,
    [hex(tokenHash(token)), userId, mfaPassed, now.toISOString(), new Date(now.getTime() + deps.session.maxAgeMs).toISOString(), meta.ip ?? null, meta.userAgent?.slice(0, 300) ?? null],
  );
  return token;
}

/** Count a failed password or code; lock the account after too many in a row. */
async function recordFailure(sql: Sql, deps: Deps, userId: string): Promise<void> {
  const now = deps.now();
  await sql.query(
    `update user_credentials
        set failed_attempts = case when failed_attempts + 1 >= $2 then 0 else failed_attempts + 1 end,
            locked_until    = case when failed_attempts + 1 >= $2 then $3::timestamptz else locked_until end
      where user_id = $1::uuid`,
    [userId, deps.lockout.maxAttempts, new Date(now.getTime() + deps.lockout.lockMs).toISOString()],
  );
}

function assertNotLocked(lockedUntil: Date | string | null, deps: Deps): void {
  if (lockedUntil && new Date(lockedUntil).getTime() > deps.now().getTime()) {
    throw tooMany('Too many attempts. Try again in 15 minutes, or reset your password.');
  }
}

/**
 * Step 1 of sign-in. Returns a session that can only finish MFA (or set it up, for a new account).
 * Unknown emails take as long as known ones and get the same message. So does an address at an
 * email domain this deployment does not accept, whether or not an account exists for it.
 */
export async function login(deps: Deps, email: string, password: string, meta: RequestMeta): Promise<{ token: string; mfaEnrolled: boolean }> {
  const normalised = canonicalEmail(deps.tenancy, email);
  const allowed = emailAllowed(deps.tenancy, normalised);
  const row = await deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{ id: string; password_hash: string; locked_until: Date | null; totp_enabled: boolean }>(
      `select u.id, c.password_hash, c.locked_until, c.totp_enabled
         from users u join user_credentials c on c.user_id = u.id
        where u.email = $1 and not u.is_agent`,
      [normalised],
    );
    return rows[0];
  });

  if (!row || !allowed) {
    await burnPasswordCheck(String(password ?? ''), deps.passwordParams);
    throw unauthorised('INVALID_CREDENTIALS', GENERIC);
  }
  assertNotLocked(row.locked_until, deps);

  const result = await verifyPassword(String(password ?? ''), row.password_hash, deps.passwordParams);
  if (!result.ok) {
    await deps.db.run('axyon_auth', {}, (sql) => recordFailure(sql, deps, row.id));
    throw unauthorised('INVALID_CREDENTIALS', GENERIC);
  }
  const upgraded = result.needsRehash ? await hashPassword(String(password), deps.passwordParams) : null;

  const token = await deps.db.run('axyon_auth', {}, async (sql) => {
    await sql.query(
      `update user_credentials set failed_attempts = 0, locked_until = null,
              password_hash = coalesce($2, password_hash)
        where user_id = $1::uuid`,
      [row.id, upgraded],
    );
    return createSession(sql, deps, row.id, false, meta);
  });
  return { token, mfaEnrolled: row.totp_enabled };
}

/** Look up the session behind a token. Expired, idle, revoked or unknown tokens all return null. */
export async function resolveSession(deps: Deps, token: string | undefined): Promise<Session | null> {
  if (!token || token.length < 32 || token.length > 128) return null;
  const now = deps.now();
  return deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{ id: string; user_id: string; email: string; display_name: string; mfa_passed: boolean; totp_enabled: boolean }>(
      `select s.id, s.user_id, u.email, u.display_name, s.mfa_passed, coalesce(c.totp_enabled, false) as totp_enabled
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
    return { id: s.id, userId: s.user_id, email: s.email, displayName: s.display_name, mfaPassed: s.mfa_passed, mfaEnrolled: s.totp_enabled };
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

/**
 * Step 2 of sign-in (or the end of MFA setup). On success the half-signed-in session is ended and a
 * new one issued, so a token seen before MFA is worthless afterwards.
 */
export async function verifyMfa(deps: Deps, session: Session, code: string, meta: RequestMeta): Promise<string> {
  const cred = await deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{ totp_secret: string | null; totp_last_step: string | null; locked_until: Date | null }>(
      `select totp_secret, totp_last_step::text as totp_last_step, locked_until from user_credentials where user_id = $1::uuid`,
      [session.userId],
    );
    return rows[0];
  });
  if (!cred?.totp_secret) throw conflict('MFA_NOT_STARTED', 'Set up your authenticator app first');
  assertNotLocked(cred.locked_until, deps);

  const secret = deps.box.open(cred.totp_secret, totpContext(session.userId));
  const step = verifyTotp(secret, String(code ?? '').replace(/\s/g, ''), deps.now().getTime(), cred.totp_last_step ? BigInt(cred.totp_last_step) : null);
  if (step === null) {
    await deps.db.run('axyon_auth', {}, (sql) => recordFailure(sql, deps, session.userId));
    throw unauthorised('INVALID_CODE', 'That code did not work. Check your authenticator app and try again.');
  }

  return deps.db.run('axyon_auth', {}, async (sql) => {
    await sql.query(
      `update user_credentials set totp_enabled = true, totp_last_step = $2::bigint, failed_attempts = 0, locked_until = null
        where user_id = $1::uuid`,
      [session.userId, step.toString()],
    );
    await sql.query(`update sessions set revoked_at = $2::timestamptz where id = $1::uuid`, [session.id, deps.now().toISOString()]);
    return createSession(sql, deps, session.userId, true, meta);
  });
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
    const { rows } = await sql.query<{ id: string; created_at: Date; last_seen_at: Date; ip: string | null; user_agent: string | null }>(
      `select id, created_at, last_seen_at, ip, user_agent from sessions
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
    }));
  });
}

/** Sign out everywhere else, for example after using a shared computer. */
export async function signOutOthers(deps: Deps, session: Session): Promise<number> {
  return deps.db.run('axyon_auth', {}, async (sql) => {
    const { rows } = await sql.query<{ id: string }>(
      `update sessions set revoked_at = $3::timestamptz where user_id = $1::uuid and id <> $2::uuid and revoked_at is null returning id`,
      [session.userId, session.id, deps.now().toISOString()],
    );
    return rows.length;
  });
}
