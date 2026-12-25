import type { Database } from './db.js';
import { loadMigrations, planMigrations, planProblems, readApplied, type MigrationFile, type Queryable } from './migrator.js';
import { clientAddress, parseTrustProxy, type TrustProxy } from './security/client-address.js';
import { DEFAULT_PASSWORD_THREADS } from './security/password-pool.js';
import { PORTAL_LOGIN, PORTAL_ROLE, READER_ROLE } from './portal-checks.js';
import { ConfigError } from './tenancy.js';

/**
 * Checks the API runs before it listens (server.ts) everywhere except development and tests. Each
 * problem is one plain sentence that says what to change; the API refuses to start while there are
 * any. Nothing here ever prints a secret.
 */

/** The roles the API's login role switches to, one per transaction (see db.ts). */
export const API_ROLES = ['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker'] as const;

/**
 * Whether the start-up checks run: always, unless NODE_ENV says development or test. A typo, a
 * "staging", or no NODE_ENV at all on a bare host gets the checks, not the shortcut.
 */
export function startupChecksApply(env: NodeJS.ProcessEnv): boolean {
  return !['development', 'test'].includes(env.NODE_ENV ?? '');
}

/** Database connections the API opens at most, unless AXYON_DB_CONNECTIONS says otherwise (docs/DEPLOY.md, "Memory"). */
export const DEFAULT_DB_CONNECTIONS = 10;

/**
 * AXYON_DB_CONNECTIONS: a whole number from 2 to 50. Unset or blank: ten. Anything else stops start-up,
 * so a typo never leaves the API with one connection, or with more than the database has memory for.
 */
export function dbConnectionsFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.AXYON_DB_CONNECTIONS?.trim();
  if (!raw) return DEFAULT_DB_CONNECTIONS;
  if (/^\d{1,2}$/.test(raw) && Number(raw) >= 2 && Number(raw) <= 50) return Number(raw);
  throw new ConfigError('AXYON_DB_CONNECTIONS must be a whole number from 2 to 50 (or left unset, which is 10).');
}

/**
 * AXYON_PASSWORD_THREADS: how many password checks run at once, 1 to 8. Unset or blank: two. Each takes
 * 128 MB while it runs, and more of them than processors only slows each one down.
 */
export function passwordThreadsFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.AXYON_PASSWORD_THREADS?.trim();
  if (!raw) return DEFAULT_PASSWORD_THREADS;
  if (/^[1-8]$/.test(raw)) return Number(raw);
  throw new ConfigError('AXYON_PASSWORD_THREADS must be a whole number from 1 to 8 (or left unset, which is 2).');
}

/** Database connections of the client portal's own, so that outsiders can never take the staff's. Under the 8 its login may have. */
export const PORTAL_DB_CONNECTIONS = 4;

/**
 * AXYON_PORTAL: whether this deployment serves the client portal. Off unless it says `on`. Anything else
 * stops start-up. While off, none of its routes is served.
 */
export function portalFromEnv(env: Record<string, string | undefined>): boolean {
  const raw = env.AXYON_PORTAL;
  if (raw === undefined || raw === '' || raw === 'off') return false;
  if (raw === 'on') return true;
  throw new ConfigError('AXYON_PORTAL must be "on" or "off" (or left unset, which is off).');
}

/** AXYON_PORTAL_DATABASE_URL, looked at only while the portal is on: the portal never runs on the staff's login. */
export function portalSettingsProblems(env: NodeJS.ProcessEnv): string[] {
  if (env.AXYON_PORTAL !== 'on') return [];
  const url = env.AXYON_PORTAL_DATABASE_URL;
  if (!url) return ['AXYON_PORTAL is on and AXYON_PORTAL_DATABASE_URL is not set. The client portal needs a database login of its own (docs/DEPLOY.md, "Database roles").'];
  const problems: string[] = [];
  const tls = databaseTlsProblem('AXYON_PORTAL_DATABASE_URL', url);
  if (tls) problems.push(tls);
  const placeholder = placeholderProblem('AXYON_PORTAL_DATABASE_URL', url);
  if (placeholder) problems.push(placeholder);
  try {
    const u = new URL(url);
    if (decodeURIComponent(u.username) !== PORTAL_LOGIN) problems.push(`AXYON_PORTAL_DATABASE_URL must connect as ${PORTAL_LOGIN}.`);
    if (!u.password) problems.push(`AXYON_PORTAL_DATABASE_URL has no password: AXYON_PORTAL_DB_PASSWORD is empty in deploy/.env. Make one with deploy/rotate-db-password.sh ${PORTAL_LOGIN}.`);
  } catch {
    if (!tls) problems.push('AXYON_PORTAL_DATABASE_URL is not a valid address.');
  }
  return problems;
}

/** The sums of docs/DEPLOY.md, "Memory", in MB. deploy-memory.test.ts holds the guide and the compose file to them. */
export const MEMORY = {
  /** A password thread at work: scrypt’s 128, and about 12 for the thread itself (measured). */
  passwordThread: 140,
  /** Node itself, its health check (a second Node), and /tmp, which is held in memory. */
  apiRest: 120 + 45 + 16,
  dbConnection: 50,
  /** Shared buffers, three autovacuum workers, the backup and the server's own processes, and /dev/shm. */
  postgresRest: 128 + 3 * 64 + 100 + 64,
};

const megabytes = (value: string | undefined): number | null => {
  const m = /^(\d+)([mg])b?$/i.exec(value?.trim() ?? '');
  return m ? Number(m[1]) * (m[2]!.toLowerCase() === 'g' ? 1024 : 1) : null;
};

/**
 * Settings that must move together and don't add up: a container that would pass its own ceiling when
 * busy, and be stopped for it. Warnings, not refusals: the sums are worst cases. `ceilingMb` is this
 * container's own ceiling as Linux gives it, or null when there is none.
 */
export function memoryWarnings(env: Record<string, string | undefined>, ceilingMb: number | null): string[] {
  const warnings: string[] = [];
  const heap = Number(/--max-old-space-size=(\d+)/.exec(env.NODE_OPTIONS ?? '')?.[1] ?? NaN);
  const threads = passwordThreadsFromEnv(env);
  const api = heap + threads * MEMORY.passwordThread + MEMORY.apiRest;
  if (ceilingMb !== null && api > ceilingMb) {
    warnings.push(`This container may use ${ceilingMb} MB, but its settings can need ${api} (AXYON_API_HEAP_MB ${heap}, ${threads} password threads). Raise AXYON_API_MEMORY or lower the others.`);
  }
  const postgres = megabytes(env.AXYON_POSTGRES_MEMORY);
  // The client portal has connections of its own, once it is switched on.
  const connections = dbConnectionsFromEnv(env) + (env.AXYON_PORTAL === 'on' ? PORTAL_DB_CONNECTIONS : 0);
  const needed = connections * MEMORY.dbConnection + MEMORY.postgresRest;
  if (postgres !== null && needed > postgres) {
    warnings.push(`The database may use ${postgres} MB, but ${connections} connections can need ${needed}. Raise AXYON_POSTGRES_MEMORY or lower AXYON_DB_CONNECTIONS.`);
  }
  return warnings;
}

/** The exact value that accepts a trust setting letting a client name its own address. */
export const TRUST_PROXY_ACKNOWLEDGEMENT = 'yes';

const PLACEHOLDER = /REPLACE[_-]?ME|CHANGE[_-]?ME/i;

/** A value still holding a placeholder from deploy/.env.example. */
export function placeholderProblem(name: string, value: string | undefined): string | null {
  return value && PLACEHOLDER.test(value) ? `${name} still holds a placeholder. Put the real value in the env file.` : null;
}

/** "database axyon on postgres:5432 as axyon_api": never the password. */
export function describeDatabaseUrl(url: string): string {
  try {
    const u = new URL(url);
    const db = decodeURIComponent(u.pathname.replace(/^\//, '')) || '(default)';
    const user = decodeURIComponent(u.username) || '(default user)';
    // With an unencoded @ in the password, part of the password can be read as the host: don't print it.
    if (!singleAt(url)) return `database ${db} (host not shown: the address has more than one @) as ${user}`;
    return `database ${db} on ${u.hostname}${u.port ? `:${u.port}` : ''} as ${user}`;
  } catch {
    return 'the database (its address could not be read)';
  }
}

/** A 32-byte key, base64 (openssl rand -base64 32), that isn't an obvious stand-in. */
export function secretKeyProblem(value: string | undefined): string | null {
  if (!value) return 'AXYON_SECRET_KEY is not set. Generate it with deploy/gen-secrets.sh (docs/DEPLOY.md, step 5).';
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(value.trim())) {
    return 'AXYON_SECRET_KEY must be 32 random bytes in base64 (44 characters). Generate it with deploy/gen-secrets.sh.';
  }
  const bytes = Buffer.from(value.trim(), 'base64');
  if (bytes.length !== 32) return 'AXYON_SECRET_KEY must decode to exactly 32 bytes. Generate it with deploy/gen-secrets.sh.';
  // Random bytes have about 30 different values in 32; a typed-in or repeated key has few.
  if (new Set(bytes).size < 16) return 'AXYON_SECRET_KEY does not look random. Generate a new one with deploy/gen-secrets.sh.';
  return null;
}

/** At most one @: with more, the parser may have taken part of a password for the host. */
function singleAt(url: string): boolean {
  return (url.match(/@/g) ?? []).length <= 1;
}

/** A host on the same machine or a private network (or a single-label name, as Docker gives services). */
function privateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || !host.includes('.') && !host.includes(':')) return true;
  const ip = clientAddress(host);
  return ip.key !== 'not-an-address' && !ip.distinct;
}

/**
 * Across a network that isn't private, the password and every query need TLS with the server's
 * certificate checked (sslmode=verify-full): anything less can be read or redirected on the way.
 *
 * The host judged is the one written before the path, so an address must not move it elsewhere:
 * the driver (pg-connection-string) lets `?host=` and `?port=` replace it, and reads forms URL
 * can't (a socket path, an empty host). Anything this check can't judge is refused, not waved
 * through (Fable review of pull request 11, N1).
 */
export function databaseTlsProblem(name: string, url: string): string | null {
  const form = 'postgres://user:password@host:5432/database';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${name} is not an address this check can read. Write it as ${form}.`;
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) return `${name} must start with postgres:// or postgresql://.`;
  const moved = ['host', 'hostaddr', 'port'].filter((key) => parsed.searchParams.has(key));
  if (moved.length) {
    return `${name} sets ${moved.join(' and ')} in its query string, which would move the connection away from the host checked here. Write the host and port only before the path: ${form}.`;
  }
  if (!parsed.hostname) return `${name} names no host. Write it as ${form}.`;
  // The driver decodes %-escapes in the host, and the C library reads a bare number (decimal or 0x)
  // as an IPv4 address: either would be judged a private single-label name here and resolve to a
  // public host (Fable review of pull request 18, I1). Write host names and addresses plainly.
  if (parsed.hostname.includes('%') || /^(0x[0-9a-f]+|\d+)$/i.test(parsed.hostname)) {
    return `${name} writes its host percent-encoded or as a bare number, which this check can't judge. Write the host name or address plainly: ${form}.`;
  }
  if (privateHost(parsed.hostname)) return null;
  // Exactly one sslmode, and it is verify-full: with two, which one the driver obeys is its choice, not ours.
  const modes = parsed.searchParams.getAll('sslmode');
  if (modes.length === 1 && modes[0] === 'verify-full') return null;
  const where = singleAt(url) ? parsed.hostname : 'a host';
  return (
    `${name} points at ${where}, which isn't on this machine or a private network, without sslmode=verify-full (given once, and no other sslmode). ` +
    'Use ?sslmode=verify-full (and sslrootcert=<CA file> if the provider’s CA is not a public one).'
  );
}

/**
 * A trust setting under which a client that reaches the API's port can say which address it has:
 * everyone (true), a number of hops, or a range covering a large part of the internet.
 */
function trustProxyRisk(trust: TrustProxy): string | null {
  if (trust.kind === 'all') return 'AXYON_TRUST_PROXY=true believes X-Forwarded-For from anyone';
  if (trust.kind === 'hops') return `AXYON_TRUST_PROXY=${trust.hops} believes X-Forwarded-For from whoever connects`;
  if (trust.kind === 'addresses') {
    // No private IPv4 block is larger than a /8, and no private IPv6 one than fc00::/7, so a shorter
    // prefix (or a short one outside private space) reaches the public internet.
    const broad = trust.list.filter((entry) => {
      const [addr, bits] = entry.split('/');
      if (bits === undefined || !addr) return false;
      const n = Number(bits);
      if (!addr.includes(':')) return n < 8;
      return n < 7 || (n < 16 && clientAddress(addr).distinct);
    });
    if (broad.length) return `AXYON_TRUST_PROXY includes ${broad.join(', ')}, which believes X-Forwarded-For from a large part of the internet`;
  }
  return null;
}

export interface EnvironmentCheck {
  problems: string[];
  /** Accepted, but to be logged loudly at every start. */
  warnings: string[];
}

/** Settings that must be right before the API may start. */
export function checkEnvironment(env: NodeJS.ProcessEnv): EnvironmentCheck {
  const problems: string[] = [];
  const warnings: string[] = [];

  const dbUrl = env.DATABASE_URL;
  if (!dbUrl) {
    problems.push('DATABASE_URL is not set. It must connect as the API’s own login role (axyon_api), see docs/DEPLOY.md.');
  } else {
    let parsed: URL | null = null;
    try {
      parsed = new URL(dbUrl);
    } catch {
      problems.push('DATABASE_URL is not a valid address (postgres://user:password@host:5432/database).');
    }
    // The scheme is checked by databaseTlsProblem below, for the migrate job too.
    if (parsed && !parsed.username) problems.push('DATABASE_URL names no user. It must connect as the API’s login role (axyon_api).');
    const tls = parsed ? databaseTlsProblem('DATABASE_URL', dbUrl) : null;
    if (tls) problems.push(tls);
    const placeholder = placeholderProblem('DATABASE_URL', dbUrl);
    if (placeholder) problems.push(placeholder);
  }
  // The owner's credentials belong to the migrate job only.
  if (env.MIGRATION_DATABASE_URL) {
    problems.push('MIGRATION_DATABASE_URL is set for the API. Give it only to the migrate job: the API must not hold the schema owner’s password.');
  }

  const keyProblem = secretKeyProblem(env.AXYON_SECRET_KEY);
  if (keyProblem) problems.push(keyProblem);

  const publicUrl = env.AXYON_PUBLIC_URL;
  if (!publicUrl) {
    problems.push('AXYON_PUBLIC_URL is not set. Set it to the public https address, for example https://axyon.radd.co.ke');
  } else {
    let parsed: URL | null = null;
    try {
      parsed = new URL(publicUrl);
    } catch {
      // Not repeated: whatever was typed might hold a password.
      problems.push('AXYON_PUBLIC_URL is not a valid address. Set it to the public https address, for example https://axyon.radd.co.ke');
    }
    if (parsed) {
      if (parsed.protocol !== 'https:') {
        problems.push('AXYON_PUBLIC_URL must start with https:// (payment providers call it, and session cookies are Secure).');
      } else if (parsed.origin !== publicUrl) {
        problems.push(`AXYON_PUBLIC_URL must be just the address, with no path, query, sign-in details or trailing slash: ${parsed.origin}`);
      } else if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
        problems.push('AXYON_PUBLIC_URL must be the public address, not localhost.');
      }
    }
  }

  if (env.AXYON_PAYMENTS_DEMO !== undefined) {
    problems.push('AXYON_PAYMENTS_DEMO is set. It is a development setting: remove it from the production environment.');
  }

  try {
    const risk = trustProxyRisk(parseTrustProxy(env.AXYON_TRUST_PROXY));
    if (risk && env.AXYON_TRUST_PROXY_ACKNOWLEDGED === TRUST_PROXY_ACKNOWLEDGEMENT) {
      warnings.push(
        `${risk}. Accepted because AXYON_TRUST_PROXY_ACKNOWLEDGED=${TRUST_PROXY_ACKNOWLEDGEMENT}: anyone who can reach the API’s port ` +
          'directly can choose the address its sign-in attempts are counted under and recorded with.',
      );
    } else if (risk) {
      problems.push(
        `${risk}: anyone who can reach the API’s port directly could choose the address its sign-in attempts are counted under. ` +
          'Set it to the web server’s address (the compose file does). If the port truly can be reached only through the proxy, ' +
          `set AXYON_TRUST_PROXY_ACKNOWLEDGED=${TRUST_PROXY_ACKNOWLEDGEMENT} to accept it.`,
      );
    }
  } catch (err) {
    problems.push((err as Error).message);
  }

  if (env.PORT !== undefined && !(/^\d{1,5}$/.test(env.PORT) && Number(env.PORT) >= 1 && Number(env.PORT) <= 65535)) {
    problems.push(`PORT "${env.PORT}" is not a port number (1 to 65535).`);
  }

  problems.push(...portalSettingsProblems(env));
  problems.push(...deploymentSettingsProblems(env));
  return { problems, warnings };
}

// ---------------------------------------------------------------- the kind of deployment

const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'];
const RESERVED_TOP_LEVEL = ['example', 'test', 'invalid', 'localhost'];

/** A domain set aside for examples and tests (RFC 2606), where nobody has a mailbox. */
export function reservedDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase().replace(/\.+$/, '');
  return RESERVED_DOMAINS.some((r) => d === r || d.endsWith(`.${r}`)) || RESERVED_TOP_LEVEL.includes(d.slice(d.lastIndexOf('.') + 1));
}

/**
 * AXYON_OWNER_EMAIL and AXYON_ALLOWED_EMAIL_DOMAINS as a server must not have them. Their form, and
 * how they fit with AXYON_DEPLOYMENT, is tenancy.ts's to check: it runs first, everywhere, and stops
 * the server on any slip. What it allows on purpose, for development and the tests, is an example
 * domain (README's own example is you@example.com), and it cannot tell a stand-in left from a
 * template (`<owner>@radd.co.ke`, `REPLACE_ME@…`) from an address. On a server either would make
 * a deployment for an owner who does not exist, and `npm run provision` records that owner for
 * good: it runs this check too. The owner's address is never repeated; a reserved domain is named,
 * being only that.
 */
export function deploymentSettingsProblems(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  const owner = env.AXYON_OWNER_EMAIL?.trim();
  const domains = env.AXYON_ALLOWED_EMAIL_DOMAINS;
  for (const [name, value] of [['AXYON_OWNER_EMAIL', owner], ['AXYON_ALLOWED_EMAIL_DOMAINS', domains]] as const) {
    if (value && (PLACEHOLDER.test(value) || /[<>]/.test(value))) problems.push(`${name} still holds a placeholder. Put the real value in the env file (docs/DEPLOY.md, step 5).`);
  }
  if (owner?.includes('@') && reservedDomain(owner.slice(owner.lastIndexOf('@') + 1))) {
    problems.push('AXYON_OWNER_EMAIL is at a domain set aside for examples and tests, where nobody has a mailbox. Set the owner’s real address (docs/DEPLOY.md, step 5).');
  }
  const reserved = (domains ?? '').split(',').map((d) => d.trim()).filter((d) => d && reservedDomain(d));
  if (reserved.length) {
    problems.push(
      `AXYON_ALLOWED_EMAIL_DOMAINS lists ${reserved.join(', ')}, set aside for examples and tests, where nobody has a mailbox. ` +
        'List the organization’s own email domains (docs/DEPLOY.md, step 5).',
    );
  }
  return problems;
}

/** The refusals of checkEnvironment alone. */
export function environmentProblems(env: NodeJS.ProcessEnv): string[] {
  return checkEnvironment(env).problems;
}

// ---------------------------------------------------------------- client addresses

/**
 * Watches the client addresses of /v1 requests. A private or missing one means the edge isn't
 * passing real client addresses on (docs/DEPLOY.md, "Client addresses"): sign-in limits can then
 * count only per email, and audit logs show the wrong address. Says so at once, then at most once
 * per `everyMs` with a count, so a broken layout is noticed rather than lived with.
 */
export function clientAddressWatch(warn: (message: string) => void, now: () => number = Date.now, everyMs = 15 * 60_000) {
  let lastWarned = -Infinity;
  let seen = 0;
  let example = '';
  return (ip: string | undefined, url: string): void => {
    if (!url.startsWith('/v1/') || clientAddress(ip).distinct) return;
    seen += 1;
    example ||= ip || '(none)';
    const t = now();
    if (t - lastWarned < everyMs) return;
    warn(
      `${seen} request${seen === 1 ? '' : 's'} reached the API with a private or missing client address (for example ${example}). ` +
        'The edge is not passing real client addresses on: sign-in limits can only count per email and audit logs show the wrong address. ' +
        'See docs/DEPLOY.md, "Client addresses".',
    );
    lastWarned = t;
    seen = 0;
    example = '';
  };
}

// ---------------------------------------------------------------- the database role

interface RoleRow {
  rolname: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolreplication: boolean;
}

function powers(r: RoleRow): string[] {
  return [
    r.rolsuper && 'SUPERUSER',
    r.rolbypassrls && 'BYPASSRLS',
    r.rolcreaterole && 'CREATEROLE',
    r.rolcreatedb && 'CREATEDB',
    r.rolreplication && 'REPLICATION',
  ].filter((p): p is string => Boolean(p));
}

/**
 * The login role in DATABASE_URL must be an ordinary NOINHERIT role that can switch to the five API
 * roles and to nothing else, with none of the powers that get round row-level security, and must own
 * nothing. The same goes for the five roles themselves. Run on a plain connection (no role switched).
 */
export async function databaseRoleProblems(sql: Queryable): Promise<string[]> {
  const problems: string[] = [];
  const roles = [...API_ROLES];

  const me = (await sql.query<RoleRow>(
    `select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication from pg_roles where rolname = current_user`,
  )).rows[0];
  if (!me) return ['Could not read the connected role from pg_roles.'];
  const who = me.rolname;
  if (me.rolsuper) {
    return [
      `DATABASE_URL connects as ${who}, a superuser, which ignores row-level security and every other check. ` +
        'The API must use its own login role (axyon_api): NOSUPERUSER, NOINHERIT, a member of ' +
        `${roles.join(', ')} and nothing else. See docs/DEPLOY.md.`,
    ];
  }
  if (roles.includes(who as (typeof API_ROLES)[number])) {
    return [`DATABASE_URL connects as ${who} itself. Use a separate login role (axyon_api) that is granted the five roles.`];
  }
  const own = powers(me);
  if (own.length) problems.push(`The API’s login role ${who} has ${own.join(', ')}. It needs none: ALTER ROLE ${who} ${own.map((p) => `NO${p}`).join(' ')};`);

  const members = (await sql.query<RoleRow & { name: string; present: boolean; member: boolean; inherits: boolean; rolcanlogin: boolean }>(
    `select v.name, r.oid is not null as present,
            coalesce(pg_has_role(current_user, r.oid, 'MEMBER'), false) as member,
            coalesce(pg_has_role(current_user, r.oid, 'USAGE'), false) as inherits,
            coalesce(r.rolsuper, false) as rolsuper, coalesce(r.rolbypassrls, false) as rolbypassrls,
            coalesce(r.rolcreaterole, false) as rolcreaterole, coalesce(r.rolcreatedb, false) as rolcreatedb,
            coalesce(r.rolreplication, false) as rolreplication, coalesce(r.rolcanlogin, false) as rolcanlogin,
            v.name as rolname
       from unnest($1::text[]) with ordinality as v(name, i)
       left join pg_roles r on r.rolname = v.name
      order by v.i`,
    [roles],
  )).rows;
  for (const m of members) {
    if (!m.present) {
      problems.push(`Role ${m.name} does not exist. Create the roles and run the migrations first (docs/DEPLOY.md).`);
      continue;
    }
    if (!m.member) problems.push(`${who} is not a member of ${m.name}: GRANT ${m.name} TO ${who};`);
    else if (m.inherits) {
      problems.push(
        `${who} holds ${m.name}’s rights without switching role. The login role must be NOINHERIT: ` +
          `ALTER ROLE ${who} NOINHERIT; then REVOKE ${m.name} FROM ${who}; GRANT ${m.name} TO ${who};`,
      );
    }
    const p = powers(m);
    if (p.length) problems.push(`Role ${m.name} has ${p.join(', ')}. It must have none: ALTER ROLE ${m.name} ${p.map((x) => `NO${x}`).join(' ')};`);
    if (m.rolcanlogin) problems.push(`Role ${m.name} can log in. Only axyon_api may, then switch to it: ALTER ROLE ${m.name} NOLOGIN PASSWORD NULL;`);
  }

  // Any other role the login role or the five could switch to (an owner, an administrator, pg_*).
  const reach = (await sql.query<{ subject: string; via: string }>(
    `select s.rolname as subject, r.rolname as via
       from pg_roles s
       join pg_roles r on r.oid <> s.oid and pg_has_role(s.oid, r.oid, 'MEMBER')
      where (s.rolname = current_user or s.rolname = any($1::text[]))
        and not s.rolsuper
        and not (s.rolname = current_user and r.rolname = any($1::text[]))
      order by 1, 2`,
    [roles],
  )).rows;
  for (const r of reach) {
    if (r.via === 'pg_database_owner') {
      // Implicit: whoever owns the database is a member, and can't be revoked.
      problems.push(`${r.subject} owns the database. It must belong to an administrator: ALTER DATABASE <name> OWNER TO <administrator>;`);
      continue;
    }
    problems.push(
      r.subject === who
        ? `${who} can switch to role ${r.via}, which the API never needs: REVOKE ${r.via} FROM ${who};`
        : `Role ${r.subject} is a member of ${r.via}, so the API would get its rights: REVOKE ${r.via} FROM ${r.subject};`,
    );
  }

  // (Owning the database shows up above, as being able to switch to pg_database_owner.)
  const owned = (await sql.query<{ subject: string; what: string }>(
    `select s.rolname as subject, o.what
       from (select c.relowner as owner, 'tables' as what
               from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'
             union all
             select p.proowner, 'functions' from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
             union all
             select n.nspowner, 'the public schema' from pg_namespace n where n.nspname = 'public') o
       join pg_roles s on s.oid = o.owner
      where s.rolname = current_user or s.rolname = any($1::text[])
      group by s.rolname, o.what
      order by 1, 2`,
    [roles],
  )).rows;
  for (const o of owned) {
    problems.push(
      `${o.subject} owns ${o.what}. Everything belongs to the migration role (axyon_owner); ` +
        'an owner gets round the database’s own checks, so the API must own nothing.',
    );
  }

  // Everything in the schema belongs to one ordinary role. A table or SECURITY DEFINER function owned
  // by a superuser or a BYPASSRLS role (a hand-run psql -f, a restore with --no-owner) would get round
  // row-level security, whoever calls it.
  // One exception: the client portal's functions belong to a role of their own, so that they run with
  // less than the owner's rights (migration portal_identity). What it may own is portalProblems()'s to check.
  const owners = (await sql.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean; what: string }>(
    `select r.rolname, r.rolsuper, r.rolbypassrls, string_agg(distinct o.what, ', ' order by o.what) as what
       from (select c.relowner as owner, 'tables' as what
               from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'
             union all
             select p.proowner, 'functions' from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
                and not (p.proname like 'portal\\_%' and p.proowner = (select oid from pg_roles where rolname = '${READER_ROLE}'))
             union all
             select n.nspowner, 'the schema' from pg_namespace n where n.nspname = 'public') o
       join pg_roles r on r.oid = o.owner
      group by r.rolname, r.rolsuper, r.rolbypassrls
      order by 1`,
  )).rows;
  for (const o of owners) {
    if (o.rolsuper || o.rolbypassrls) {
      problems.push(
        `${o.rolname}, ${o.rolsuper ? 'a superuser' : 'a role with BYPASSRLS'}, owns ${o.what} in the public schema: its ` +
          'SECURITY DEFINER functions would get round row-level security. Everything must belong to axyon_owner, an ordinary role: ' +
          'rebuild the database with the migration runner (docs/DEPLOY.md), or change each owner by hand.',
      );
    }
  }
  if (owners.length > 1) {
    problems.push(
      `The public schema’s contents belong to ${owners.length} different roles (${owners.map((o) => `${o.rolname}: ${o.what}`).join('; ')}). ` +
        'Everything must belong to one ordinary role, axyon_owner (bootstrap.sql hands it the schema; the migrations create the rest).',
    );
  }

  // Rights given straight to the login role, or the right to create objects: neither is ever needed.
  const direct = (await sql.query<{ n: number }>(
    `select count(*)::int as n from (
       select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a
        where n.nspname = 'public' and a.grantee = (select oid from pg_roles where rolname = current_user)
       union all
       select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace, aclexplode(p.proacl) a
        where n.nspname = 'public' and a.grantee = (select oid from pg_roles where rolname = current_user)) x`,
  )).rows[0]?.n ?? 0;
  if (direct > 0) {
    problems.push(`${who} has ${direct} right${direct === 1 ? '' : 's'} on tables or functions granted to it directly. It must hold none of its own: revoke them.`);
  }
  const creators = (await sql.query<{ rolname: string }>(
    `select r.rolname from pg_roles r
      where (r.rolname = current_user or r.rolname = any($1::text[])) and has_schema_privilege(r.oid, 'public', 'CREATE')
      order by 1`,
    [roles],
  )).rows;
  for (const c of creators) {
    problems.push(`${c.rolname} may create objects in the public schema: REVOKE CREATE ON SCHEMA public FROM ${c.rolname}, PUBLIC;`);
  }
  return problems;
}

/**
 * Temporary tables. A session that can make one can put a table of its own in front of a real one
 * (pg_temp is searched first for tables), and the database's guards read tables by name: the roles'
 * grants, the approval limits. Several protections rest on the app's roles having no TEMP right, and
 * only deploy/postgres/bootstrap.sql takes it away (PostgreSQL gives it to everyone by default). So
 * the API, and the worker inside it, refuse to start while the login role or any role it switches to
 * holds it. Apart from databaseRoleProblems so that the embedded test database, which can't revoke
 * rights on a database, can test the rest.
 */
export async function temporaryTableProblems(sql: Queryable, roles: readonly string[] = [...API_ROLES, PORTAL_ROLE, READER_ROLE, PORTAL_LOGIN]): Promise<string[]> {
  const { rows } = await sql.query<{ rolname: string; db: string }>(
    `select r.rolname, current_database() as db from pg_roles r
      where (r.rolname = current_user or r.rolname = any($1::text[])) and has_database_privilege(r.oid, current_database(), 'TEMP')
      order by 1`,
    [roles],
  );
  if (!rows.length) return [];
  const db = `"${rows[0]!.db.replace(/"/g, '""')}"`;
  return [
    `${rows.map((t) => t.rolname).join(', ')} may create temporary tables in this database, which would let a session put a table of its own in front of a real one ` +
      `and get round the database’s rules. Take the right away, as deploy/postgres/bootstrap.sql does: REVOKE ALL ON DATABASE ${db} FROM PUBLIC; ` +
      `(and REVOKE TEMPORARY ON DATABASE ${db} FROM any role named here that was given it directly).`,
  ];
}

// ---------------------------------------------------------------- the schema

export interface SchemaState {
  problems: string[];
  notes: string[];
  /** The newest migration applied, when known. */
  newest: string | null;
}

/** Whether the database has exactly the migrations this build expects (read as axyon_auth). */
export async function schemaState(db: Database, files: MigrationFile[] = loadMigrations()): Promise<SchemaState> {
  let applied;
  try {
    applied = await db.run('axyon_auth', {}, (sql) => readApplied(sql));
  } catch (err) {
    return {
      problems: [`Could not read which migrations are applied (${(err as Error).message}). Run the migrations first (docs/DEPLOY.md).`],
      notes: [],
      newest: null,
    };
  }
  const plan = planMigrations(files, applied ?? []);
  return {
    problems: planProblems(plan, 'serve'),
    notes: plan.unknown.length ? [`The database also has ${plan.unknown.join(', ')}, from a newer build (fine during a rollback).`] : [],
    newest: plan.applied.map((a) => a.name).sort().at(-1) ?? null,
  };
}
