import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { DB_LOGINS, type LoginKey } from '../src/db-logins.js';
import { applyMigrations, loadMigrations } from '../src/migrator.js';
import { RACE_PG_URL } from './race-kit.js';

/**
 * A PostgreSQL server of the test's own, for the tests of the database logins (*.race.test.ts, on a real
 * PostgreSQL). Logins and what they may take belong to a whole server, not to one database, so these can't
 * share one with other tests. It is made with initdb in a folder of its own, listens on this machine alone,
 * asks for passwords over the network and for none on its socket, as the production container does, and is
 * taken away at the end. The deploy scripts run against it for real: a stand-in for `docker` hands
 * `docker compose … exec postgres <command>` to that command on this server's socket.
 *
 * What this does not prove: Docker itself, the compose file, and the image.
 */
export const deployDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../deploy');

/** Where this machine keeps initdb and the rest: of the server the race tests use, or Debian's own. Null: none here. */
export async function serverPrograms(): Promise<string | null> {
  if (!RACE_PG_URL) return null;
  const c = new pg.Client({ connectionString: RACE_PG_URL });
  let there: string | undefined;
  try {
    await c.connect();
    there = (await c.query<{ d: string }>(`select setting as d from pg_config where name = 'BINDIR'`)).rows[0]?.d;
  } catch {
    // Not a superuser, or away: look here instead.
  } finally {
    await c.end().catch(() => undefined);
  }
  const debian = existsSync('/usr/lib/postgresql') ? readdirSync('/usr/lib/postgresql').filter((v) => Number(v) >= 16).sort((a, b) => Number(b) - Number(a)).map((v) => `/usr/lib/postgresql/${v}/bin`) : [];
  return [there, ...debian].find((d) => d && existsSync(join(d, 'initdb'))) ?? null;
}

const freePort = () =>
  new Promise<number>((done, fail) => {
    const s = createServer();
    s.on('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });

export interface OwnServer {
  dir: string;
  port: number;
  /** Passwords made up for this run, by the line of deploy/.env that holds each. */
  passwords: Record<string, string>;
  envFile: string;
  /** As the administrator, over the socket. */
  admin: (sql: string, params?: unknown[], db?: string) => Promise<{ rows: Record<string, unknown>[] }>;
  /** psql with a file or text on standard input, as deploy/db-lib.sh sends it. */
  psql: (sql: string) => { status: number | null; stdout: string; stderr: string };
  /** One of the deploy scripts, for real. */
  script: (name: string, args: string[], env?: Record<string, string>) => { status: number | null; stdout: string; stderr: string };
  url: (login: string, password: string, db?: string) => string;
  urlOf: (key: LoginKey) => string;
  migrate: (upTo?: (name: string) => boolean) => Promise<string[]>;
  /** What the server has written to its log so far. */
  log: () => string;
  apiRunning: (yes: boolean) => void;
  stop: () => void;
}

export async function ownServer(bin: string): Promise<OwnServer> {
  const dir = mkdtempSync(join(tmpdir(), 'axl-'));
  const port = await freePort();
  // PostgreSQL refuses to run as root: there, everything of the server's is the postgres user's.
  const root = process.getuid?.() === 0;
  const as = (cmd: string, args: string[]) => (root ? execFileSync('runuser', ['-u', 'postgres', '--', cmd, ...args], { stdio: ['ignore', 'pipe', 'pipe'], cwd: '/' }) : execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
  const data = join(dir, 'data');
  if (root) {
    chmodSync(dir, 0o755);
    execFileSync('chown', ['postgres', dir]);
  }
  as(join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--auth-local=trust', '--auth-host=scram-sha-256', '--no-sync', '-E', 'UTF8', '--locale=C']);
  as(join(bin, 'pg_ctl'), ['-D', data, '-w', '-l', join(dir, 'server.log'), '-o', `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off -c max_connections=60`, 'start']);

  const stub = join(dir, 'stub');
  mkdirSync(stub);
  // `docker compose -f … exec -T postgres [env -u …] psql|pg_dump|pg_restore …`, and `… ps … api`.
  writeFileSync(join(stub, 'docker'), `#!/bin/bash
while [ $# -gt 0 ]; do
  case "$1" in
    exec) shift; [ "$1" = -T ] && shift; [ "$1" = postgres ] && shift; export PGHOST='${dir}' PGPORT=${port} PATH='${bin}':"$PATH"; exec "$@" ;;
    ps) [ -e '${dir}/api-running' ] && echo 0123456789ab; exit 0 ;;
    *) shift ;;
  esac
done
exit 9
`, { mode: 0o755 });

  const admin = async (sql: string, params: unknown[] = [], db = 'axyon') => {
    const c = new pg.Client({ host: dir, port, user: 'postgres', database: db });
    await c.connect();
    try {
      return await c.query(sql, params);
    } finally {
      await c.end();
    }
  };
  await admin('create database axyon', [], 'postgres');

  const passwords: Record<string, string> = Object.fromEntries(['AXYON_OWNER_DB_PASSWORD', ...DB_LOGINS.map((l) => l.password)].map((k) => [k, randomBytes(32).toString('hex')]));
  const envFile = join(dir, 'env');
  const saved = () => Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  writeFileSync(envFile, `${Object.entries(passwords).map(([k, v]) => `${k}=${v}`).join('\n')}\nAXYON_DB_CONNECTIONS=10\n`, { mode: 0o600 });
  const env = { PATH: `${stub}:${process.env.PATH}`, HOME: dir, AXYON_ENV_FILE: envFile };
  const url = (login: string, password: string, db = 'axyon') => `postgres://${login}:${password}@127.0.0.1:${port}/${db}`;

  return {
    dir, port, passwords, envFile, admin, url,
    psql: (sql) => spawnSync(join(bin, 'psql'), ['-h', dir, '-p', String(port), '-U', 'postgres', '-d', 'axyon', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8', env: { PATH: process.env.PATH } }),
    script: (name, args, more = {}) => spawnSync('bash', [join(deployDir, name), ...args], { env: { ...env, ...more }, encoding: 'utf8' }),
    urlOf: (key) => {
      const l = DB_LOGINS.find((x) => x.key === key)!;
      return url(l.login, saved()[l.password]!);
    },
    migrate: async (upTo = () => true) => {
      const c = new pg.Client({ connectionString: url('axyon_owner', saved().AXYON_OWNER_DB_PASSWORD!) });
      await c.connect();
      try {
        const client = { query: (t: string, p?: unknown[]) => c.query(t, p) as never, exec: (s: string) => c.query(s) };
        return (await applyMigrations(client, { files: loadMigrations().filter((f) => upTo(f.name)), log: () => undefined })).applied;
      } finally {
        await c.end();
      }
    },
    log: () => readFileSync(join(dir, 'server.log'), 'utf8'),
    apiRunning: (yes) => (yes ? writeFileSync(join(dir, 'api-running'), '') : rmSync(join(dir, 'api-running'), { force: true })),
    stop: () => {
      try {
        as(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** Run SQL on a connection of one login, in one role (or none), with a company and a person; rolled back. The rows, or the refusal's code. */
export async function tryAs(client: pg.Client | pg.PoolClient, o: { role?: string; company?: string; user?: string }, sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; count: number } | string> {
  await client.query('begin');
  try {
    if (o.role) await client.query(`set local role ${o.role}`);
    await client.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [o.company ?? '', o.user ?? '']);
    const r = await client.query(sql, params);
    return { rows: r.rows, count: r.rowCount ?? 0 };
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  } finally {
    await client.query('rollback');
  }
}
