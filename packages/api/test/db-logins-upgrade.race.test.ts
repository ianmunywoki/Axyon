import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_LOGINS, loginOf, type DbLogin } from '../src/db-logins.js';
import { loadMigrations } from '../src/migrator.js';
import { API_ROLES, databaseRoleProblems, loginProblems } from '../src/startup.js';
import { ownServer, serverPrograms, tryAs, type OwnServer } from './db-logins-kit.js';

// A server that runs already, taken to separate logins and back, with the deploy scripts themselves, on a real
// PostgreSQL of the test's own. In the order of docs/DEPLOY.md, "Updating"; each step leaves off where the last did.
// Not proved here: Docker, the compose file and the image (db-logins-kit.ts has a stand-in for `docker`).

const bin = await serverPrograms();
const NAME = loadMigrations().find((f) => f.name.includes('db_logins'))!.name;
/** The API of before: one login that takes all six. These are the checks it makes at its start. */
const BEFORE: DbLogin = { ...loginOf('people'), roles: API_ROLES };
const COMPANY = '00000000-0000-4000-8000-0000000000a4';
const haveAge = spawnSync('bash', ['-c', 'command -v age age-keygen openssl flock']).status === 0;

describe.skipIf(!bin)('from one database login to six, and back', () => {
  let s: OwnServer;
  let one: pg.Client;
  const as = async (key: DbLogin['key']) => {
    const c = new pg.Client({ connectionString: s.urlOf(key) });
    await c.connect();
    return c;
  };
  /** System work on the one login: what the worker and the payment pages do, with no person. */
  const systemWork = async (c: pg.Client) => {
    const r = await tryAs(c, { role: 'axyon_app', company: COMPANY }, 'select count(*)::int as n from accounts');
    return typeof r === 'string' ? r : r.rows[0]!.n;
  };
  const roles = async (key: DbLogin['key']) => {
    const c = await as(key);
    try {
      return await databaseRoleProblems(c, key === 'people' ? BEFORE : loginOf(key));
    } finally {
      await c.end();
    }
  };
  const started = async () => {
    const each = await Promise.all(DB_LOGINS.map(async (l) => ({ key: l.key, sql: await as(l.key) })));
    try {
      return await loginProblems(each, {});
    } finally {
      await Promise.all(each.map((e) => e.sql.end()));
    }
  };
  const backups = () => join(s.dir, 'backups');
  const backup = (args: string[] = []) =>
    s.script('backup.sh', args, { BACKUP_AGE_RECIPIENT: readFileSync(join(s.dir, 'keys', 'recipient'), 'utf8').trim(), BACKUP_SIGNING_KEY: join(s.dir, 'keys', 'signing.key'), BACKUP_DIR: backups() });
  const newest = (sub: string) => join(backups(), sub, readdirSync(join(backups(), sub)).filter((f) => f.endsWith('.dump.age')).sort().at(-1)!);

  beforeAll(async () => {
    s = await ownServer(bin!);
    // What bootstrap.sql made before this part, and the passwords of that time: no line for the new logins.
    const made = s.psql(`
      create role axyon_owner login password '${s.passwords.AXYON_OWNER_DB_PASSWORD}'; ${API_ROLES.map((r) => `create role ${r} nologin;`).join(' ')}
      create role axyon_api login noinherit password '${s.passwords.AXYON_API_DB_PASSWORD}';
      grant ${API_ROLES.join(', ')} to axyon_api with inherit false, set true;
      alter schema public owner to axyon_owner; revoke create on schema public from public; revoke all on database axyon from public; grant connect on database axyon to axyon_owner, axyon_api;
      create role axyon_restore login bypassrls; grant axyon_owner to axyon_restore with inherit true, set true;`);
    expect(made.status, made.stderr).toBe(0);
    writeFileSync(s.envFile, `POSTGRES_PASSWORD=x\nAXYON_OWNER_DB_PASSWORD=${s.passwords.AXYON_OWNER_DB_PASSWORD}\nAXYON_API_DB_PASSWORD=${s.passwords.AXYON_API_DB_PASSWORD}\nAXYON_SECRET_KEY=${Buffer.alloc(32, 7).toString('base64')}\nAXYON_DEPLOYMENT=private\nAXYON_DB_CONNECTIONS=10\n`);
    await s.migrate((n) => n < NAME);
    const filled = s.psql(`
      insert into workspaces (id, name) values ('00000000-0000-4000-8000-0000000000a1', 'A');
      insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000a1', 'business', 'active', 'a@example.org');
      insert into users (id, email, display_name) values ('00000000-0000-4000-8000-0000000000a3', 'a@example.org', 'Owner');
      insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${COMPANY}', '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2', 'A Ltd', '00000000-0000-4000-8000-0000000000a3');
      insert into accounts (company_id, code, name, type, statement_line) values ('${COMPANY}', '1010', 'Bank', 'asset', 'Cash and cash equivalents');`);
    expect(filled.status, filled.stderr).toBe(0);
    one = await as('people');
    if (haveAge) {
      const keys = join(s.dir, 'keys');
      mkdirSync(keys);
      chmodSync(keys, 0o700);
      execFileSync('age-keygen', ['-o', join(keys, 'age.key')], { stdio: 'ignore' });
      writeFileSync(join(keys, 'recipient'), execFileSync('age-keygen', ['-y', join(keys, 'age.key')]));
      execFileSync('openssl', ['genpkey', '-algorithm', 'ed25519', '-out', join(keys, 'signing.key')], { stdio: 'ignore' });
      execFileSync('openssl', ['pkey', '-in', join(keys, 'signing.key'), '-pubout', '-out', join(keys, 'signing.pub')]);
    }
  }, 180_000);
  afterAll(async () => {
    await one?.end().catch(() => undefined);
    s?.stop();
  });

  it('starts as it was: the one login passes the checks of its time, and does system work', async () => {
    expect(await roles('people')).toEqual([]);
    expect(await systemWork(one)).toBe(1);
  });

  it('--make asks for the passwords first, then makes every login and leaves the running API as it was', async () => {
    const early = s.script('db-logins.sh', ['--make']);
    expect([early.status, early.stderr]).toEqual([1, expect.stringMatching(/_DB_PASSWORD is missing.*gen-secrets\.sh\. Nothing was changed/)]);
    const secrets = s.script('gen-secrets.sh', [], { BACKUP_SIGNING_KEY: join(s.dir, 'made', 'signing.key') });
    expect(secrets.status, secrets.stderr).toBe(0);
    expect(secrets.stdout).toMatch(/^Made: AXYON_SYSTEM_DB_PASSWORD AXYON_AUTH_DB_PASSWORD AXYON_PUBLIC_DB_PASSWORD AXYON_WORKER_DB_PASSWORD AXYON_JOINING_DB_PASSWORD$/m);
    const env = readFileSync(s.envFile, 'utf8');
    expect(env).toContain(`AXYON_API_DB_PASSWORD=${s.passwords.AXYON_API_DB_PASSWORD}\n`);

    const made = s.script('db-logins.sh', ['--make']);
    expect(made.status, made.stderr).toBe(0);
    expect(made.stdout).toMatch(/AXYON_DB_CONNECTIONS is now 15 \(it was 10\)/);
    expect(made.stdout).toMatch(/axyon_api may still take every role, so the version that is running carries on/);
    for (const m of env.matchAll(/_PASSWORD=([0-9a-f]{64})/g)) expect(made.stdout + made.stderr + secrets.stdout + secrets.stderr).not.toContain(m[1]);
    // Never lowered, and said once.
    writeFileSync(s.envFile, readFileSync(s.envFile, 'utf8').replace('AXYON_DB_CONNECTIONS=15', 'AXYON_DB_CONNECTIONS=30'));
    expect(s.script('db-logins.sh', ['--make']).stdout).not.toContain('AXYON_DB_CONNECTIONS');
    expect(readFileSync(s.envFile, 'utf8')).toContain('AXYON_DB_CONNECTIONS=30');

    expect(await roles('people')).toEqual([]);
    expect(await systemWork(one)).toBe(1);
  });

  it('the migration changes no answer while one login may do everything', async () => {
    expect(await s.migrate()).toContain(NAME);
    expect(await systemWork(one)).toBe(1);
    expect(await roles('people')).toEqual([]);
    // The new API, started now, says what is missing, and which command does it.
    expect((await started()).problems).toEqual([expect.stringMatching(/^This server still has one login for everything.*db-logins\.sh --separate/)]);
  });

  it('--separate waits for the API to stop, then leaves each login its own role; twice is the same', async () => {
    s.apiRunning(true);
    for (const what of ['--separate', '--rejoin']) expect(s.script('db-logins.sh', [what])).toMatchObject({ status: 1, stderr: expect.stringMatching(/the API is running\. Stop it first.*Nothing was changed/) });
    expect(await systemWork(one)).toBe(1);
    s.apiRunning(false);
    for (let i = 0; i < 2; i++) {
      const done = s.script('db-logins.sh', ['--separate']);
      expect(done.status, done.stderr).toBe(0);
      expect(done.stdout.trim().split('\n')).toEqual([...DB_LOGINS].sort((a, b) => (a.login < b.login ? -1 : 1)).map((l) => `${l.login} takes ${[...l.roles].sort().join(', ')}`));
      expect(await started()).toEqual({ problems: [], notes: [] });
      expect(await systemWork(one)).toBe(0);
    }
    const system = await as('system');
    expect(await systemWork(system)).toBe(1);
    await system.end();
  });

  it.skipIf(!haveAge)('the backup is the administrator’s own, byte for byte, and is restored on a separated server', async () => {
    const plain = (user: string) =>
      spawnSync('bash', ['-c', `'${bin}/pg_dump' -h '${s.dir}' -p ${s.port} -U ${user} -d axyon -Fc | '${bin}/pg_restore' -f - | grep -v '^.\\(un\\)\\?restrict ' | sha256sum`], { encoding: 'utf8' }).stdout;
    expect(plain('axyon_backup')).toBe(plain('postgres'));
    expect(plain('axyon_backup')).toMatch(/^[0-9a-f]{64}/);
    const made = backup();
    expect(made.status, made.stderr).toBe(0);
    const restored = s.script('restore.sh', ['--signer', join(s.dir, 'keys', 'signing.pub'), '--identity', join(s.dir, 'keys', 'age.key'), newest('daily')]);
    expect(restored.status, restored.stderr + restored.stdout).toBe(0);
    // In the copy, as in the original: the logins of this server decide.
    for (const [key, n] of [['people', 0], ['system', 1]] as const) {
      const c = new pg.Client({ connectionString: s.urlOf(key).replace(/\/axyon$/, '/axyon_restore_check') });
      await c.connect();
      expect(await systemWork(c), key).toBe(n);
      await c.end();
    }
    await s.admin('drop database axyon_restore_check', [], 'postgres');
  }, 120_000);

  it.skipIf(!haveAge)('an older bootstrap.sql, run by mistake, is found the same night: the backup is kept and the run fails', async () => {
    await s.admin(`grant ${API_ROLES.join(', ')} to axyon_api with inherit false, set true`);
    const before = newest('daily');
    await new Promise((r) => setTimeout(r, 1100)); // a second of its own: backups are named by it
    const night = backup();
    expect(night.status).toBe(1);
    expect(night.stderr).toMatch(/the backup is kept .*axyon_api can take axyon_auth, and must not/);
    expect(newest('daily') > before).toBe(true);
    // By hand, in the middle of an update, it is not a failure.
    expect(backup(['--manual']).status).toBe(0);
    expect(s.script('db-logins.sh', ['--check'])).toMatchObject({ status: 1, stderr: expect.stringContaining('axyon_api can take axyon_worker, and must not. Run: revoke axyon_worker from axyon_api;') });
    expect(s.script('db-logins.sh', ['--separate']).status).toBe(0);
    expect(s.script('db-logins.sh', ['--check']).status).toBe(0);
  }, 60_000);

  it('--rejoin gives the one login everything back, shuts the others and ends their connections', async () => {
    const open = await as('worker');
    open.on('error', () => undefined);
    const back = s.script('db-logins.sh', ['--rejoin']);
    expect(back.status, back.stderr).toBe(0);
    await new Promise((r) => setTimeout(r, 200));
    await expect(open.query('select 1')).rejects.toThrow();
    for (const l of DB_LOGINS) if (l.key !== 'people') await expect(as(l.key), l.login).rejects.toThrow(/not permitted to log in/);
    expect(await roles('people')).toEqual([]);
    expect(await systemWork(one)).toBe(1);
    // Forward again.
    expect(s.script('db-logins.sh', ['--separate']).status).toBe(0);
    expect(await started()).toEqual({ problems: [], notes: [] });
  });

  it('--check says when a login that must have no password has one', async () => {
    await s.admin(`alter role axyon_backup password 'made-up-for-this-test'`);
    expect(s.script('db-logins.sh', ['--check'])).toMatchObject({ status: 1, stderr: expect.stringContaining('axyon_backup has a password, and must have none') });
    expect(s.script('db-logins.sh', ['--make']).status).toBe(0);
    expect(s.script('db-logins.sh', ['--check']).status).toBe(0);
  });
});
