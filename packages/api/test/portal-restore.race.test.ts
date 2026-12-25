import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/migrator.js';
import { portalLoginProblems, portalProblems } from '../src/portal-checks.js';
import { databaseRoleProblems, temporaryTableProblems } from '../src/startup.js';
import { expected } from './portal-proof.js';
import { CALL_NAMES, READS, SKELETON } from './portal-skeleton.js';
import { RACE_PG_URL } from './race-kit.js';

/**
 * The real files of deploy/, on a real PostgreSQL, with the client portal's functions in the schema
 * (Fable's must M5): bootstrap.sql and restore-role.sql, every migration as axyon_owner, a backup by
 * backup.sh, a restore of it by restore.sh as axyon_restore, and portal-off.sql and portal-on.sql. A
 * stand-in for docker runs the same programs of this machine against the test server. It needs psql,
 * a pg_dump no older than the server, age, openssl and flock, and skips itself without them.
 */
const deploy = resolve(dirname(fileURLToPath(import.meta.url)), '../../../deploy');
const has = (t: string) => spawnSync('bash', ['-c', `command -v ${t}`]).status === 0;
const tools = ['bash', 'psql', 'pg_dump', 'pg_restore', 'age', 'age-keygen', 'openssl', 'flock', 'sha256sum', 'mkfifo'].every(has);
const url = RACE_PG_URL ? new URL(RACE_PG_URL) : null;
const major = (text: string) => Number(/(\d+)/.exec(text.replace(/^.*?PostgreSQL\)?\s*/, ''))?.[1] ?? 0);
const recent = tools && url && major(spawnSync('pg_dump', ['--version'], { encoding: 'utf8' }).stdout)
  >= Number(spawnSync('psql', [url.toString(), '-tAc', 'show server_version_num'], { encoding: 'utf8' }).stdout.trim().slice(0, 2));

describe.skipIf(!recent)('the deployment’s own scripts, with the portal’s functions in the database', () => {
  const name = `axyon_scripts_${randomBytes(5).toString('hex')}`;
  const copy = `${name}_copy`;
  const env = { ...process.env, PGHOST: url?.hostname, PGPORT: url?.port || '5432', PGUSER: url?.username, PGPASSWORD: url?.password };
  let root: string;
  let admin: pg.Client;
  const at = (db: string, user?: string) => { const u = new URL(RACE_PG_URL!); u.pathname = `/${db}`; if (user) { u.username = user; u.password = ''; } return u.toString(); };
  const as = async <T>(db: string, user: string | undefined, fn: (c: pg.Client) => Promise<T>) => { const c = new pg.Client({ connectionString: at(db, user) }); await c.connect(); try { return await fn(c); } finally { await c.end(); } };
  const run = (cmd: string, args: string[], extra: Record<string, string> = {}, input?: string) => spawnSync(cmd, args, { env: { ...env, PATH: `${join(root, 'stub')}:${process.env.PATH}`, HOME: root, ...extra }, encoding: 'utf8', ...(input !== undefined ? { input } : {}) });
  const psql = (db: string, file: string) => run('psql', ['--no-psqlrc', '-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', join(deploy, 'postgres', file)]);
  const script = (file: string, args: string[]) => run('bash', [join(deploy, file), ...args], {
    BACKUP_AGE_RECIPIENT: readFileSync(join(root, 'age.pub'), 'utf8').trim(), BACKUP_SIGNING_KEY: join(root, 'etc', 'signing.key'), BACKUP_DIR: join(root, 'backups') });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'axyon-portal-'));
    mkdirSync(join(root, 'stub'));
    mkdirSync(join(root, 'etc'));
    // docker compose -f FILE exec -T postgres PROGRAM ARGS…: the program, here. "axyon" is the scratch database.
    writeFileSync(join(root, 'stub', 'docker'), `#!/bin/bash\nwhile [ "$1" != postgres ]; do shift; done; shift\nargs=()\nfor a in "$@"; do [ "$a" = --dbname=axyon ] && a=--dbname=${name}; args+=("$a"); done\nexec "\${args[@]}"\n`, { mode: 0o755 });
    execFileSync('age-keygen', ['-o', join(root, 'age.key')], { stdio: 'ignore' });
    writeFileSync(join(root, 'age.pub'), execFileSync('age-keygen', ['-y', join(root, 'age.key')]));
    execFileSync('openssl', ['genpkey', '-algorithm', 'ed25519', '-out', join(root, 'etc', 'signing.key')]);
    execFileSync('openssl', ['pkey', '-in', join(root, 'etc', 'signing.key'), '-pubout', '-out', join(root, 'signing.pub')]);
    admin = new pg.Client({ connectionString: RACE_PG_URL });
    await admin.connect();
    // The roles are the whole server's: no other file changes them meanwhile.
    await admin.query('select pg_advisory_lock(27027)');
    await admin.query(`create database ${name}`);
  }, 60_000);
  afterAll(async () => {
    for (const d of [name, copy]) await admin?.query(`drop database if exists ${d} with (force)`);
    await admin?.query('select pg_advisory_unlock(27027)');
    await admin?.end();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** Everything the API asks as it starts, asked by its own two logins. */
  const starts = async (db: string) => [
    ...(await as(db, 'axyon_api', async (c) => [...(await databaseRoleProblems(c)), ...(await temporaryTableProblems(c)), ...(await portalProblems(c, expected))])),
    ...(await as(db, 'axyon_portal_api', (c) => portalLoginProblems(c))),
  ];

  it('bootstrap.sql makes the roles, twice over; the migrations and the portal’s functions go in as axyon_owner; the API would start', async () => {
    for (let i = 0; i < 2; i++) for (const f of ['bootstrap.sql', 'restore-role.sql']) { const r = psql(name, f); expect(r.status, r.stderr).toBe(0); }
    await as(name, 'axyon_owner', async (c) => {
      await applyMigrations({ query: (t, a) => c.query(t, a as never) as never, exec: (s) => c.query(s) }, { log: () => undefined });
      await c.query(SKELETON);
    });
    expect(await starts(name)).toEqual([]);
    const { rows: [login] } = await admin.query(`select rolcanlogin, rolinherit, rolconnlimit, rolconfig from pg_roles where rolname = 'axyon_portal_api'`);
    expect(login).toEqual({ rolcanlogin: true, rolinherit: false, rolconnlimit: 8, rolconfig: ['statement_timeout=10s', 'idle_in_transaction_session_timeout=15s'] });
  }, 120_000);

  it('a backup restored by restore.sh has the same owners, rights and policies, and no function left open', async () => {
    const made = script('backup.sh', ['--manual']);
    expect(made.status, made.stdout + made.stderr).toBe(0);
    const file = join(root, 'backups', 'manual', readdirSync(join(root, 'backups', 'manual')).find((f) => f.endsWith('.dump.age'))!);
    const r = script('restore.sh', ['--signer', join(root, 'signing.pub'), '--identity', join(root, 'age.key'), '--into', copy, file]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Restore check passed/);
    expect(r.stderr).not.toMatch(/WARNING/);
    expect(await starts(copy)).toEqual([]);
    const shape = `select (select json_agg(x order by x.f) from (select p.oid::regprocedure::text as f, pg_get_userbyid(p.proowner) as o, p.prosecdef, array(select a::text from unnest(p.proacl) a order by 1) as acl from pg_proc p where p.pronamespace = 'public'::regnamespace) x) as fns,
      (select json_agg(x order by x.t, x.n) from (select c.relname as t, y.polname as n, y.polpermissive, y.polcmd, array(select o::regrole::text from unnest(y.polroles) o order by 1) as r, pg_get_expr(y.polqual, y.polrelid) as q from pg_policy y join pg_class c on c.oid = y.polrelid) x) as policies,
      (select json_agg(x order by x.t, x.c) from (select c.relname as t, a.attname as c, a.attacl::text as acl from pg_attribute a join pg_class c on c.oid = a.attrelid where a.attacl is not null and c.relnamespace = 'public'::regnamespace) x) as columns`;
    const [first, second] = await Promise.all([name, copy].map((d) => as(d, undefined, async (c) => (await c.query(shape)).rows[0])));
    expect(second).toEqual(first);
  }, 120_000);

  it('without the reader’s rights a restore would leave the portal’s functions open to everybody: restore.sh says so', async () => {
    await admin.query(`drop database ${copy} with (force)`);
    // As restore-role.sql was before: able to become the reader (through axyon_owner), without holding its rights.
    await admin.query('revoke axyon_portal_reader from axyon_restore');
    try {
      const file = join(root, 'backups', 'manual', readdirSync(join(root, 'backups', 'manual')).find((f) => f.endsWith('.dump.age'))!);
      const r = script('restore.sh', ['--signer', join(root, 'signing.pub'), '--identity', join(root, 'age.key'), '--into', copy, file]);
      expect(r.status).not.toBe(0);
    } finally {
      const back = psql(name, 'restore-role.sql');
      expect(back.status, back.stderr).toBe(0);
    }
    expect((await admin.query(`select has_schema_privilege('axyon_portal_reader', 'public', 'create') as c`)).rows).toEqual([{ c: false }]);
  }, 120_000);

  it('portal-off.sql leaves what the version before knows, and nothing of the portal to call; portal-on.sql puts it back', async () => {
    const off = psql(name, 'portal-off.sql');
    expect(off.status, off.stderr).toBe(0);
    // What the older API asks: one owner for everything, and a login with its five roles and no other.
    await as(name, 'axyon_api', async (c) => {
      expect((await c.query(`select distinct pg_get_userbyid(o) as o from (select relowner as o from pg_class where relnamespace = 'public'::regnamespace union all select proowner from pg_proc where pronamespace = 'public'::regnamespace) x`)).rows).toEqual([{ o: 'axyon_owner' }]);
      expect((await c.query(`select rolname as r from pg_roles where rolname <> current_user and pg_has_role(current_user, oid, 'MEMBER') order by 1`)).rows.map((x) => x.r)).toEqual(['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker']);
      expect(await databaseRoleProblems(c)).toEqual([]);
    });
    expect((await as(name, undefined, (c) => c.query(`select p.proname from pg_proc p cross join unnest(array['axyon_portal', 'axyon_portal_api', 'axyon_app', 'axyon_public', 'axyon_auth', 'axyon_worker']) as r where p.pronamespace = 'public'::regnamespace and p.proname like 'portal\\_%' and has_function_privilege(r, p.oid, 'execute')`))).rows).toEqual([]);
    await expect(as(name, 'axyon_portal_api', async () => undefined)).rejects.toMatchObject({ code: '28000' });
    // This version, on a database in that state, refuses to start rather than serve it.
    expect((await as(name, 'axyon_api', (c) => portalProblems(c, expected))).length).toBeGreaterThan(0);

    for (const f of ['portal-off.sql', 'bootstrap.sql', 'portal-on.sql', 'portal-on.sql']) { const r = psql(name, f); expect(r.status, `${f}: ${r.stderr}`).toBe(0); }
    expect(await starts(name)).toEqual([]);
    expect(CALL_NAMES.length).toBeGreaterThan(Object.keys(READS).length);
  }, 60_000);
});
