import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_LOGINS, type LoginKey } from '../src/db-logins.js';
import { API_ROLES } from '../src/startup.js';
import { deployDir, ownServer, serverPrograms, tryAs, type OwnServer } from './db-logins-kit.js';

// Not races: here because they need a real PostgreSQL, and one of their own (db-logins-kit.ts). What each login may
// do, asked of the database with plain SQL, as somebody would who had found a way to run their own on it.

const bin = await serverPrograms();
const A = { company: '00000000-0000-4000-8000-0000000000a4', owner: '00000000-0000-4000-8000-0000000000a3' };
const B = { company: '00000000-0000-4000-8000-0000000000b4', owner: '00000000-0000-4000-8000-0000000000b3' };
const NOBODY = '00000000-0000-4000-8000-00000000dead';

/** A company as it stands in the tables, put in by the administrator: what is asked here is who may reach it. */
const company = (x: typeof A, k: string) => `
  insert into workspaces (id, name) values ('00000000-0000-4000-8000-0000000000${k}1', '${k}');
  insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('00000000-0000-4000-8000-0000000000${k}2', '00000000-0000-4000-8000-0000000000${k}1', 'business', 'active', '${k}@example.org');
  insert into users (id, email, display_name) values ('${x.owner}', '${k}@example.org', 'Owner ${k}');
  insert into user_credentials (user_id, password_hash) values ('${x.owner}', 'made-up');
  insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${x.company}', '00000000-0000-4000-8000-0000000000${k}1', '00000000-0000-4000-8000-0000000000${k}2', '${k} Ltd', '${x.owner}');
  insert into roles (id, company_id, name) values ('00000000-0000-4000-8000-0000000000${k}5', '${x.company}', 'Owner');
  insert into memberships (company_id, user_id, role_id) values ('${x.company}', '${x.owner}', '00000000-0000-4000-8000-0000000000${k}5');
  insert into accounts (company_id, code, name, type, statement_line) values ('${x.company}', '1010', 'Bank', 'asset', 'Cash and cash equivalents');`;

describe.skipIf(!bin)('each database login, by SQL on a real PostgreSQL', () => {
  let s: OwnServer;
  const at = {} as Record<LoginKey, pg.Client>;
  const accounts = 'select count(*)::int as n from accounts';
  const n = (r: Awaited<ReturnType<typeof tryAs>>) => (typeof r === 'string' ? r : r.rows[0]!.n);

  beforeAll(async () => {
    s = await ownServer(bin!);
    const made = s.script('db-logins.sh', ['--make']);
    expect(made.status, made.stderr).toBe(0);
    expect(s.script('rotate-db-password.sh', ['axyon_owner']).status).toBe(0);
    await s.migrate();
    const filled = s.psql(company(A, 'a') + company(B, 'b'));
    expect(filled.status, filled.stderr).toBe(0);
    for (const l of DB_LOGINS) {
      at[l.key] = new pg.Client({ connectionString: s.urlOf(l.key) });
      await at[l.key].connect();
    }
  }, 180_000);
  afterAll(async () => {
    for (const c of Object.values(at)) await c.end().catch(() => undefined);
    s?.stop();
  });

  it('takes its role and no other', async () => {
    for (const l of DB_LOGINS) {
      for (const role of [...API_ROLES, 'axyon_owner', 'axyon_restore', 'axyon_backup', 'pg_read_all_data', 'postgres', ...DB_LOGINS.map((x) => x.login)]) {
        if (role === l.login) continue;
        const got = await tryAs(at[l.key], { role }, 'select current_user as u');
        expect(got, `${l.login} as ${role}`).toEqual((l.roles as readonly string[]).includes(role) ? { rows: [{ u: role }], count: 1 } : '42501');
      }
      await expect(at[l.key].query('set session authorization axyon_owner')).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('holds no right before it takes its role', async () => {
    for (const l of DB_LOGINS) {
      for (const t of ['companies', 'users', 'sessions', 'user_credentials', 'accounts']) expect(await tryAs(at[l.key], { company: A.company, user: A.owner }, `select 1 from ${t}`), `${l.login} ${t}`).toBe('42501');
      expect(await tryAs(at[l.key], {}, 'create temporary table t (x int)')).toBe('42501');
      expect(await tryAs(at[l.key], {}, 'create table public.t (x int)')).toBe('42501');
    }
  });

  it('the people’s login reads no password hash, no session, and no waiting email', async () => {
    const as = { role: 'axyon_app', company: A.company, user: A.owner };
    expect(n(await tryAs(at.people, as, accounts))).toBe(1);
    for (const t of ['user_credentials', 'sessions']) expect(await tryAs(at.people, as, `select 1 from ${t}`)).toBe('42501');
    expect(await tryAs(at.people, as, `select mail_claim(now(), null, '{}')`)).toBe('42501');
  });

  it('without a person, the people’s login sees and writes nothing of any company, in every table that has one', async () => {
    const { rows } = await s.admin(`select c.relname as t, has_table_privilege('axyon_app', c.oid, 'select') as reads, has_table_privilege('axyon_app', c.oid, 'delete') as deletes
      from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attname = 'company_id' where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1`);
    expect(rows.length).toBeGreaterThan(100);
    const nobody = { role: 'axyon_app', company: A.company };
    for (const { t, reads, deletes } of rows) {
      const seen = await tryAs(at.people, nobody, `select 1 from ${t}`);
      expect(typeof seen === 'string' ? seen : seen.count, String(t)).toBe(reads || typeof seen !== 'string' ? 0 : '42501');
      if (deletes) {
        const gone = await tryAs(at.people, nobody, `delete from ${t}`);
        expect(typeof gone === 'string' ? gone : gone.count, String(t)).toBe(typeof gone === 'string' ? '42501' : 0);
      }
    }
    // System work: what the guards let "no person" do, on the login that has it and on this one.
    const line = `insert into audit_log (company_id, action, target_type, target_id) values ('${A.company}', 'made.up', 'company', 'x')`;
    expect(await tryAs(at.system, nobody, line)).toMatchObject({ count: 1 });
    expect(await tryAs(at.people, nobody, line)).toBe('42501');
    expect(await tryAs(at.people, nobody, `${line} on conflict do nothing`)).toBe('42501');
    expect(n(await tryAs(at.system, nobody, accounts))).toBe(1);
  });

  it('the system’s login never has a person, whatever is set', async () => {
    const as = { role: 'axyon_app', company: A.company, user: A.owner };
    const who = 'select app_user_id() as u, app_company_id() as c, app_is_company_owner() as o';
    expect(await tryAs(at.system, as, who)).toMatchObject({ rows: [{ u: null, c: A.company, o: false }] });
    expect(await tryAs(at.people, as, who)).toMatchObject({ rows: [{ u: A.owner, c: A.company, o: true }] });
  });

  it('answers by what a login may take and not by its name: the cases one by one', async () => {
    const q = 'select app_company_id() as c, app_user_id() as u';
    const ask = async (c: pg.Client, role: string | undefined, user?: string) => {
      const r = await tryAs(c, { ...(role ? { role } : {}), company: A.company, ...(user ? { user } : {}) }, q);
      return typeof r === 'string' ? r : [r.rows[0]!.c !== null, r.rows[0]!.u !== null];
    };
    const none = [false, false], company = [true, false], both = [true, true];
    expect(await ask(at.people, 'axyon_app')).toEqual(none);
    expect(await ask(at.people, 'axyon_app', A.owner)).toEqual(both);
    expect(await ask(at.system, 'axyon_app')).toEqual(company);
    expect(await ask(at.system, 'axyon_app', A.owner)).toEqual(company);
    expect(await ask(at.worker, 'axyon_worker')).toEqual(company);
    expect(await ask(at.worker, 'axyon_worker', A.owner)).toEqual(both);
    expect(await ask(at.worker, 'axyon_rules', A.owner)).toEqual(both);
    expect(await ask(at.joining, 'axyon_provisioner')).toEqual(company);
    const owner = new pg.Client({ connectionString: s.url('axyon_owner', /AXYON_OWNER_DB_PASSWORD=(\w+)/.exec(readFileSync(s.envFile, 'utf8'))![1]!) });
    await owner.connect();
    expect(await ask(owner, undefined)).toEqual(company);
    await owner.end();
    expect((await s.admin(`select set_config('app.company_id', $1, false), app_company_id() as c`, [A.company])).rows[0]!.c).toBe(A.company);

    // One that nobody named: made by hand, and given axyon_app. It does no system work. (The start-up check refuses it too.)
    await s.admin(`create role axl_stranger login noinherit password 'made-up-for-this-test'`);
    await s.admin('grant connect on database axyon to axl_stranger');
    await s.admin('grant axyon_app to axl_stranger with inherit false, set true');
    const stranger = new pg.Client({ connectionString: s.url('axl_stranger', 'made-up-for-this-test') });
    await stranger.connect();
    try {
      expect(await ask(stranger, 'axyon_app')).toEqual(none);
      expect(n(await tryAs(stranger, { role: 'axyon_app', company: A.company }, accounts))).toBe(0);
      const wrong = s.script('db-logins.sh', ['--check']);
      expect(wrong.status).toBe(1);
      expect(wrong.stderr).toContain('axl_stranger can take axyon_app, and must not. Run: revoke axyon_app from axl_stranger;');
    } finally {
      await stranger.end();
      await s.admin('drop owned by axl_stranger');
      await s.admin('drop role axl_stranger');
    }
    expect(s.script('db-logins.sh', ['--check']).status).toBe(0);
  });

  it('what is still open, so that nobody thinks it is closed: the people’s login may name any person and any company (DL-2)', async () => {
    expect(n(await tryAs(at.people, { role: 'axyon_app', company: B.company, user: NOBODY }, accounts))).toBe(1);
    expect(await tryAs(at.people, { role: 'axyon_app', company: B.company, user: B.owner }, 'select app_is_company_owner() as o')).toMatchObject({ rows: [{ o: true }] });
    // And the sign-in login may make a session for anyone.
    expect(await tryAs(at.auth, { role: 'axyon_auth' }, `insert into sessions (token_hash, user_id, mfa_passed, expires_at, password_version) values (sha256('x'), $1, true, now() + interval '1 hour', 1)`, [B.owner])).toMatchObject({ count: 1 });
  });

  it('axyon_rules acts on the worker’s login, and only there says it is a rule', async () => {
    const q = 'select app_in_rules_role() as r';
    expect(await tryAs(at.worker, { role: 'axyon_rules' }, q)).toMatchObject({ rows: [{ r: true }] });
    expect(await tryAs(at.worker, { role: 'axyon_worker' }, q)).toMatchObject({ rows: [{ r: false }] });
    expect(await tryAs(at.people, { role: 'axyon_app' }, q)).toMatchObject({ rows: [{ r: false }] });
  });

  it('has its floor of limits', async () => {
    const show = async (key: LoginKey, what: string) => (await at[key].query(`show ${what}`)).rows[0]![what];
    for (const l of DB_LOGINS) expect(await show(l.key, 'idle_in_transaction_session_timeout')).toBe('1min');
    expect([await show('auth', 'statement_timeout'), await show('auth', 'lock_timeout'), await show('public', 'statement_timeout'), await show('people', 'statement_timeout')]).toEqual(['10s', '5s', '10s', '0']);
    const { rows } = await s.admin(`select rolname, rolconnlimit from pg_roles where rolname = any($1)`, [DB_LOGINS.map((l) => l.login)]);
    for (const l of DB_LOGINS) expect(rows.find((r) => r.rolname === l.login)!.rolconnlimit, l.login).toBe(l.key === 'people' ? -1 : Math.max(4, 2 * l.connections));
  });

  it('axyon_backup reads everything, writes nothing, runs nothing, and can’t come over the network', async () => {
    const c = new pg.Client({ host: s.dir, port: s.port, user: 'axyon_backup', database: 'axyon' });
    await c.connect();
    expect((await c.query(accounts)).rows[0]).toEqual({ n: 2 });
    await expect(c.query('delete from accounts')).rejects.toMatchObject({ code: '25006' });
    await c.query('set default_transaction_read_only = off');
    await expect(c.query('delete from accounts')).rejects.toMatchObject({ code: '42501' });
    await expect(c.query(`copy accounts to program 'id'`)).rejects.toMatchObject({ code: '42501' });
    await expect(c.query(`select pg_read_file('PG_VERSION')`)).rejects.toMatchObject({ code: '42501' });
    await c.end();
    for (const password of ['', 'guess']) {
      const over = new pg.Client({ host: '127.0.0.1', port: s.port, user: 'axyon_backup', password, database: 'axyon' });
      await expect(over.connect()).rejects.toThrow();
      await over.end().catch(() => undefined);
    }
  });

  it('a managed server’s administrator passes, who made the roles and is listed in each', async () => {
    await s.admin(`create role axl_manager login createrole`);
    for (const r of API_ROLES) await s.admin(`grant ${r} to axl_manager with admin true, inherit false, set false`);
    try {
      expect(s.script('db-logins.sh', ['--check']).stderr).toBe('');
      await s.admin('grant axyon_auth to axl_manager with inherit true');
      expect(s.script('db-logins.sh', ['--check']).stderr).toContain('axl_manager can take axyon_auth, and must not');
    } finally {
      for (const r of API_ROLES) await s.admin(`revoke ${r} from axl_manager`);
      await s.admin('drop role axl_manager');
    }
  });

  it('no password is written to the server’s log, not even when it could not be set', async () => {
    const run = (role: string, password: string) =>
      spawnSync('bash', ['-c', `here='${deployDir}'; env_file='${s.envFile}'; source '${deployDir}/db-lib.sh'; set_password '${role}' '${password}'`], { encoding: 'utf8', env: { PATH: `${s.dir}/stub:${process.env.PATH}` } });
    await s.admin(`alter system set log_statement = 'all'`);
    await s.admin(`alter system set log_min_duration_statement = 0`);
    await s.admin('select pg_reload_conf()');
    await new Promise((r) => setTimeout(r, 300));
    const good = 'sentinelGOODsentinelGOODsentinel', bad = 'sentinelBADsentinelBADsentinel00';
    expect(run('axyon_public_api', good).status).toBe(0);
    const failed = run('axl_not_there', bad);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toMatch(/does not exist/);
    expect(failed.stdout + failed.stderr).not.toMatch(/sentinel/);
    // The log is being written, and neither is in it. The same statement without the care is.
    s.psql(`alter role axl_not_there password 'sentinelPLAINsentinel'`);
    expect(s.log()).toContain('sentinelPLAIN');
    expect(s.log()).not.toMatch(/sentinelGOOD|sentinelBAD/);
    await s.admin(`alter system reset all`);
    await s.admin('select pg_reload_conf()');
    expect(s.script('db-logins.sh', ['--make']).status).toBe(0);
  });
});
