import type { DbContext, DbRole } from './db.js';

/**
 * The database logins: which one a connection signs in as, and the one role it may then take (part DL-1;
 * docs/DECISIONS.md, 26 Dec 2026; docs/DEPLOY.md, "Database roles"). The one place that says so in the API.
 * deploy/postgres/*.sql, the deploy scripts, the compose file and the guide are held to it by
 * test/db-logins.test.ts.
 *
 * Every login is NOINHERIT and holds no right of its own, so nothing is done before `set local role`. A part
 * that brings a new role adds it here, to a login that is there or with one of its own.
 */
export type LoginKey = 'people' | 'system' | 'auth' | 'public' | 'worker' | 'joining';

export interface DbLogin {
  key: LoginKey;
  /** The name it signs in with. */
  login: string;
  /** What it may take. Nothing else, and nobody else may take it, but where `shared` says so. */
  roles: readonly DbRole[];
  /** The setting that holds its address, and the one in deploy/.env that holds its password. */
  url: string;
  password: string;
  /** The most connections it opens, and what one of them may hold in PostgreSQL, in MB. People get what the others leave. */
  connections: number;
  megabytes: number;
  what: string;
}

export const DB_LOGINS: readonly DbLogin[] = [
  { key: 'people', login: 'axyon_api', roles: ['axyon_app'], url: 'DATABASE_URL', password: 'AXYON_API_DB_PASSWORD', connections: 5, megabytes: 50, what: 'the requests of people signed in' },
  { key: 'system', login: 'axyon_system_api', roles: ['axyon_app'], url: 'AXYON_SYSTEM_DATABASE_URL', password: 'AXYON_SYSTEM_DB_PASSWORD', connections: 2, megabytes: 50, what: 'work with no person: background jobs and payment providers' },
  { key: 'auth', login: 'axyon_auth_api', roles: ['axyon_auth'], url: 'AXYON_AUTH_DATABASE_URL', password: 'AXYON_AUTH_DB_PASSWORD', connections: 3, megabytes: 20, what: 'sign-in, and every request’s session' },
  { key: 'public', login: 'axyon_public_api', roles: ['axyon_public'], url: 'AXYON_PUBLIC_DATABASE_URL', password: 'AXYON_PUBLIC_DB_PASSWORD', connections: 2, megabytes: 15, what: 'client links' },
  { key: 'worker', login: 'axyon_worker_api', roles: ['axyon_worker', 'axyon_rules'], url: 'AXYON_WORKER_DATABASE_URL', password: 'AXYON_WORKER_DB_PASSWORD', connections: 2, megabytes: 25, what: 'claiming background jobs, and companies’ own rules' },
  { key: 'joining', login: 'axyon_joining_api', roles: ['axyon_provisioner'], url: 'AXYON_JOINING_DATABASE_URL', password: 'AXYON_JOINING_DB_PASSWORD', connections: 1, megabytes: 20, what: 'joining a company, and creating one' },
];

export const loginOf = (key: LoginKey): DbLogin => DB_LOGINS.find((l) => l.key === key)!;

/** The roles that people's work and work with no person both take. Every other role has one login. */
export const SHARED_ROLES: readonly DbRole[] = ['axyon_app'];

/** Logins and roles outside the API, and what each may take: for the checks, which name anyone else who can. */
export const OTHER_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  axyon_owner: ['axyon_restore'],
};

/** Which login does this work: `axyon_app` for a person is one, and with nobody set it is another. */
export function loginFor(role: DbRole, ctx: DbContext): LoginKey {
  if (role === 'axyon_app') return ctx.userId ? 'people' : 'system';
  const l = DB_LOGINS.find((x) => x.roles.includes(role));
  if (!l) throw new Error(`No database login takes ${String(role)}`);
  return l.key;
}

/**
 * A way in on each login, for the health check: its role, and for people someone who isn't there. Nothing is read
 * but the number 1.
 */
export const EVERY_LOGIN: readonly (readonly [DbRole, DbContext])[] = DB_LOGINS.map((l) => [l.roles[0]!, l.key === 'people' ? { userId: '00000000-0000-0000-0000-000000000000' } : {}] as const);

/** Database connections the API opens at most, all logins together, unless AXYON_DB_CONNECTIONS says otherwise. */
export const DEFAULT_DB_CONNECTIONS = DB_LOGINS.reduce((n, l) => n + l.connections, 0);
/** What the other logins take of it, and the least that must be left for people. */
export const OTHER_CONNECTIONS = DEFAULT_DB_CONNECTIONS - loginOf('people').connections;
export const LEAST_FOR_PEOPLE = 3;

/** Each login's share of the total. */
export const connectionsOf = (total: number, key: LoginKey): number => (key === 'people' ? total - OTHER_CONNECTIONS : loginOf(key).connections);
