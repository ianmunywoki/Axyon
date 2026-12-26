import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { migrations, MIGRATIONS_DIR } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { pgliteDatabase, type Database } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import {
  applyMigrations,
  loadMigrations,
  MigrationRefused,
  MIGRATIONS_TABLE,
  planMigrations,
  planProblems,
  transactionBody,
  type MigrationClient,
  type MigrationFile,
} from '../src/migrator.js';
import { portalLoginProblems, portalProblems } from '../src/portal-checks.js';
import { SecretBox } from '../src/security/crypto.js';
import {
  checkEnvironment,
  clientAddressWatch,
  databaseRoleProblems,
  temporaryTableProblems,
  databaseTlsProblem,
  deploymentSettingsProblems,
  describeDatabaseUrl,
  environmentProblems,
  placeholderProblem,
  portalFromEnv,
  portalSettingsProblems,
  reservedDomain,
  schemaState,
  secretKeyProblem,
  startupChecksApply,
} from '../src/startup.js';

/**
 * The deployment package: the migration runner, the production start-up checks and /ready.
 * Each database here is set up the way docs/DEPLOY.md sets up production: the group roles and two
 * login roles made first by an administrator, then migrations run as axyon_owner, an ordinary role.
 */

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });

/** What deploy/postgres/bootstrap.sql does, in plain SQL (PGlite has no psql meta-commands). */
async function bootstrap(pg: PGlite): Promise<void> {
  await pg.exec(`
    create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    create role axyon_app nologin;
    create role axyon_auth nologin;
    create role axyon_provisioner nologin;
    create role axyon_public nologin;
    create role axyon_worker nologin;
    create role axyon_api login noinherit nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker to axyon_api;
    create role axyon_portal nologin;
    create role axyon_portal_reader nologin;
    create role axyon_portal_api login noinherit nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    grant axyon_portal to axyon_portal_api with inherit false, set true;
    grant axyon_portal_reader to axyon_owner with inherit false, set true;
    alter schema public owner to axyon_owner;
  `);
}

async function freshDatabase(): Promise<PGlite> {
  const pg = new PGlite();
  await bootstrap(pg);
  return pg;
}

async function as<T>(pg: PGlite, role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec('reset role');
  }
}

const recorded = async (pg: PGlite) =>
  (await pg.query<{ name: string; checksum: string; applied_by: string }>(`select name, checksum, applied_by from ${MIGRATIONS_TABLE} order by name`)).rows;
const advisoryLocks = async (pg: PGlite) => (await pg.query<{ n: number }>(`select count(*)::int as n from pg_locks where locktype = 'advisory'`)).rows[0]!.n;
const tableExists = async (pg: PGlite, name: string) => (await pg.query<{ t: string | null }>(`select to_regclass($1)::text as t`, [name])).rows[0]!.t !== null;

const extra = (name: string, sql: string): MigrationFile => ({ name, sql, checksum: createHash('sha256').update(sql).digest('hex') });

// ------------------------------------------------------------------ migration files

describe('migration files', () => {
  it('records the same SHA-256 as sha256sum gives for each file', () => {
    for (const m of loadMigrations()) {
      const onDisk = createHash('sha256').update(readFileSync(join(MIGRATIONS_DIR, m.name))).digest('hex');
      expect(m.checksum, m.name).toBe(onDisk);
    }
  });

  it('every shipped migration fits in one transaction the runner controls', () => {
    for (const m of loadMigrations()) {
      const body = transactionBody(m.name, m.sql);
      expect(body, m.name).not.toMatch(/^\s*(begin\s*;|commit\s*;)/im);
    }
    // 0006 has no BEGIN/COMMIT of its own and is used as it is.
    const m6 = loadMigrations().find((m) => m.name.startsWith('0006'))!;
    expect(transactionBody(m6.name, m6.sql)).toBe(m6.sql);
  });

  it('refuses a file with its own transaction control', () => {
    expect(() => transactionBody('0009_x.sql', 'begin;\ncreate table a (x int);\n')).toThrow(/starts with BEGIN but does not end with COMMIT/);
    expect(() => transactionBody('0009_x.sql', 'begin;\ncreate table a (x int);\ncommit;\nbegin;\ncreate table b (x int);\ncommit;\n')).toThrow(/own transaction control/);
    expect(() => transactionBody('0009_x.sql', 'create table a (x int);\nrollback;\n')).toThrow(/own transaction control/);
    expect(() => transactionBody('0009_x.sql', 'create index concurrently a_x on a (x);\n')).not.toThrow(); // the database refuses it instead
  });

  it('refuses badly named or doubly numbered files', () => {
    expect(() => loadMigrations([{ name: '9_x.sql', sql: '' }])).toThrow(/must look like/);
    expect(() => loadMigrations([{ name: '0009_a.sql', sql: '' }, { name: '0009_b.sql', sql: '' }])).toThrow(/share the number 0009/);
  });

  it('takes a lettered number between two plain ones, and nothing looser', () => {
    // 0029a_ledger_guard.sql had to run after wave 1's 0029 and before wave 2's 0030 (docs/DECISIONS.md, 23 Dec 2026).
    const between = loadMigrations([{ name: '0030_b.sql', sql: '' }, { name: '0029a_x.sql', sql: '' }, { name: '0029_a.sql', sql: '' }, { name: '0029b_y.sql', sql: '' }]);
    expect(between.map((f) => f.name)).toEqual(['0029_a.sql', '0029a_x.sql', '0029b_y.sql', '0030_b.sql']);
    expect(() => loadMigrations([{ name: '0029a_x.sql', sql: '' }, { name: '0029a_y.sql', sql: '' }])).toThrow(/share the number 0029a/);
    for (const bad of ['0029A_x.sql', '0029ab_x.sql', '029a_x.sql', '0029a-x.sql', '0029a_.sql', '0029_x.SQL', 'a0029_x.sql']) {
      expect(() => loadMigrations([{ name: bad, sql: '' }]), bad).toThrow(/must look like/);
    }
    // The files of this build are in the order the database must get them, and the plan agrees.
    const names = loadMigrations().map((f) => f.name);
    expect(names).toEqual([...names].sort());
    expect(names.indexOf('0029a_ledger_guard.sql')).toBe(names.indexOf('0029_assets.sql') + 1);
    const plan = planMigrations(loadMigrations(), loadMigrations().filter((f) => f.name <= '0029_assets.sql').map((f) => ({ name: f.name, checksum: f.checksum })));
    expect(plan.pending[0]!.name).toBe('0029a_ledger_guard.sql');
    expect(plan.outOfOrder).toEqual([]);
    // 0030_w2_ground.sql, 0031_messages_out.sql and 0044_desk_tickets.sql merged first, so a database may hold
    // them without 0029a: that one late arrival is allowed by name (MAY_FOLLOW), and planned to apply.
    const known = loadMigrations().filter((f) => f.name < '0044a');
    const upTo = (last: string) => known.filter((f) => f.name <= last && f.name !== '0029a_ledger_guard.sql').map((f) => ({ name: f.name, checksum: f.checksum }));
    for (const last of ['0030_w2_ground.sql', '0031_messages_out.sql', '0044_desk_tickets.sql']) {
      const plan2 = planMigrations(known, upTo(last));
      expect([plan2.outOfOrder, plan2.pending[0]!.name], last).toEqual([[], '0029a_ledger_guard.sql']);
      expect(planProblems(planMigrations(known.filter((f) => f.name <= last), upTo(last)), 'apply'), last).toEqual([]);
    }
    // After any other later number it is refused, like every out-of-order file, and so is any other lettered file.
    const next = { name: '0045_next.sql', sql: '', checksum: 'a'.repeat(64) };
    const late = planMigrations([...known, next], [...upTo('0044_desk_tickets.sql'), { name: next.name, checksum: next.checksum }]);
    expect(late.outOfOrder).toEqual(['0029a_ledger_guard.sql']);
    const other = { name: '0029b_other.sql', sql: '', checksum: 'b'.repeat(64) };
    expect(planMigrations([...known, other], known.map((f) => ({ name: f.name, checksum: f.checksum }))).outOfOrder).toEqual(['0029b_other.sql']);
  });
});

describe('planning', () => {
  const f = (name: string, sql = name) => extra(name, sql);
  it('finds pending, changed, unknown and out-of-order migrations', () => {
    const files = [f('0001_a.sql'), f('0002_b.sql'), f('0003_c.sql', 'edited')];
    const plan = planMigrations(files, [
      { name: '0001_a.sql', checksum: f('0001_a.sql').checksum },
      { name: '0003_c.sql', checksum: f('0003_c.sql').checksum },
      { name: '0004_d.sql', checksum: 'f'.repeat(64) },
    ]);
    expect(plan.pending.map((p) => p.name)).toEqual(['0002_b.sql']);
    expect(plan.changed.map((c) => c.name)).toEqual(['0003_c.sql']);
    expect(plan.unknown).toEqual(['0004_d.sql']);
    expect(plan.outOfOrder).toEqual(['0002_b.sql']);
    const apply = planProblems(plan, 'apply');
    expect(apply.join('\n')).toMatch(/0003_c.sql has changed since it was applied/);
    expect(apply.join('\n')).toMatch(/numbered before 0004_d.sql/);
    expect(apply.join('\n')).toMatch(/migrated by a newer version/);
  });

  it('lets a newer database serve an older build (a rollback), but not be migrated by it', () => {
    const files = [f('0001_a.sql')];
    const plan = planMigrations(files, [
      { name: '0001_a.sql', checksum: f('0001_a.sql').checksum },
      { name: '0002_b.sql', checksum: 'a'.repeat(64) },
    ]);
    expect(planProblems(plan, 'serve')).toEqual([]);
    expect(planProblems(plan, 'apply')).toEqual([]); // nothing pending, so nothing to refuse
    const withPending = planMigrations([f('0001_a.sql'), f('0003_c.sql')], plan.applied);
    expect(planProblems(withPending, 'apply').join('\n')).toMatch(/newer version/);
  });
});

// ------------------------------------------------------------------ applying

describe('applying migrations', () => {
  let pg: PGlite;
  beforeAll(async () => {
    pg = await freshDatabase();
  });
  afterAll(async () => {
    await pg.close();
  });

  it('refuses to run as a superuser, before touching anything', async () => {
    await expect(applyMigrations(asClient(pg), { log: quiet })).rejects.toThrow(/superuser/);
    expect(await tableExists(pg, MIGRATIONS_TABLE)).toBe(false);
  });

  it('refuses a role with BYPASSRLS', async () => {
    await pg.exec('create role owner_bypass login bypassrls');
    await expect(as(pg, 'owner_bypass', () => applyMigrations(asClient(pg), { log: quiet }))).rejects.toThrow(/BYPASSRLS/);
  });

  it('applies every migration as the owner role, in order, recording name and checksum, then has nothing to do', async () => {
    const lines: string[] = [];
    const first = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { log: (l) => lines.push(l) }));
    const files = loadMigrations();
    expect(first.applied).toEqual(files.map((m) => m.name));
    expect(await recorded(pg)).toEqual(files.map((m) => ({ name: m.name, checksum: m.checksum, applied_by: 'axyon_owner' })));
    expect(lines.filter((l) => l.startsWith('Applied ')).length).toBe(files.length);
    expect(await advisoryLocks(pg)).toBe(0);

    const second = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { log: quiet }));
    expect(second.applied).toEqual([]);
    // The schema belongs to the owner, not to whoever ran the administrator's set-up.
    const owners = (await pg.query<{ owner: string }>(`select distinct tableowner as owner from pg_tables where schemaname = 'public'`)).rows;
    expect(owners).toEqual([{ owner: 'axyon_owner' }]);
  });

  it('builds the same schema as applying the files directly (as every other test does)', async () => {
    const direct = new PGlite();
    for (const m of migrations()) await direct.exec(m.sql);
    const shape = async (db: PGlite) => ({
      tables: (await db.query<{ t: string }>(`select tablename as t from pg_tables where schemaname = 'public' and tablename <> $1 order by 1`, [MIGRATIONS_TABLE])).rows,
      policies: (await db.query<{ p: string }>(`select tablename || '.' || policyname as p from pg_policies where schemaname = 'public' order by 1`)).rows,
      functions: (await db.query<{ f: string }>(`select p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' order by 1`)).rows,
      triggers: (await db.query<{ t: string }>(`select tgname as t from pg_trigger where not tgisinternal order by 1`)).rows,
    });
    expect(await shape(pg)).toEqual(await shape(direct));
    await direct.close();
  });

  it('refuses to go on when an applied file has changed, and applies nothing', async () => {
    const files = loadMigrations();
    const edited = files.map((m, i) => (i === 2 ? extra(m.name, `${m.sql}\n-- edited`) : m));
    const withNew = [...edited, extra('0099_new.sql', 'create table should_not_exist (x int);')];
    const err = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: withNew, log: quiet })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MigrationRefused);
    expect((err as MigrationRefused).problems.join('\n')).toMatch(new RegExp(`${files[2]!.name} has changed since it was applied`));
    expect(await tableExists(pg, 'should_not_exist')).toBe(false);
    expect(await advisoryLocks(pg)).toBe(0);
  });

  it('rolls a failing migration back completely and records nothing', async () => {
    const files = [...loadMigrations(), extra('0099_fails.sql', 'begin;\ncreate table half_done (x int);\nselect 1 / 0;\ncommit;\n')];
    await expect(as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files, log: quiet }))).rejects.toThrow(/0099_fails.sql failed and was rolled back.*division by zero/s);
    expect(await tableExists(pg, 'half_done')).toBe(false);
    expect((await recorded(pg)).map((r) => r.name)).not.toContain('0099_fails.sql');
    expect(await advisoryLocks(pg)).toBe(0);
  });

  it('notices a COMMIT hidden mid-line that ended its transaction', async () => {
    // A COMMIT at the end is caught before running; one in the middle of a line only afterwards.
    expect(() => transactionBody('0099_x.sql', 'create table sneaky (x int); commit;\n')).toThrow(/ends with COMMIT but does not start with BEGIN/);
    const files = [...loadMigrations(), extra('0099_sneaky.sql', 'create table sneaky (x int); commit; create table sneaky2 (x int);\n')];
    await expect(as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files, log: quiet }))).rejects.toThrow(/ended the runner's transaction part-way/);
    expect((await recorded(pg)).map((r) => r.name)).not.toContain('0099_sneaky.sql');
    expect(await advisoryLocks(pg)).toBe(0);
    await as(pg, 'axyon_owner', () => pg.exec('drop table if exists sneaky; drop table if exists sneaky2'));
  });

  it('applies a new migration on top, and records it', async () => {
    const files = [...loadMigrations(), extra('0099_add.sql', 'begin;\ncreate table added_later (x int);\ncommit;\n')];
    const result = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files, log: quiet }));
    expect(result.applied).toEqual(['0099_add.sql']);
    expect(await tableExists(pg, 'added_later')).toBe(true);
  });
});

describe('two deploys at once', () => {
  it('waits for the advisory lock, then reads what the other run did', async () => {
    const pg = await freshDatabase();
    const base = asClient(pg);
    let refusals = 2;
    const busy: MigrationClient = {
      exec: base.exec,
      query: (text, params) => {
        if (/pg_try_advisory_lock/.test(text) && refusals > 0) {
          refusals -= 1;
          return Promise.resolve({ rows: [{ ok: false }] }) as never;
        }
        return base.query(text, params);
      },
    };
    const lines: string[] = [];
    const sleeps: number[] = [];
    const result = await as(pg, 'axyon_owner', () =>
      applyMigrations(busy, { log: (l) => lines.push(l), sleep: async (ms) => void sleeps.push(ms) }),
    );
    expect(sleeps).toEqual([1000, 1000]);
    expect(lines.filter((l) => /waiting/.test(l))).toHaveLength(1);
    expect(result.applied.length).toBe(loadMigrations().length);
    await pg.close();
  });

  it('gives up after the wait, having changed nothing', async () => {
    const pg = await freshDatabase();
    const base = asClient(pg);
    const busy: MigrationClient = {
      exec: base.exec,
      query: (text, params) => (/pg_try_advisory_lock/.test(text) ? (Promise.resolve({ rows: [{ ok: false }] }) as never) : base.query(text, params)),
    };
    await expect(as(pg, 'axyon_owner', () => applyMigrations(busy, { log: quiet, waitForRunMs: 0 }))).rejects.toThrow(/still holds the lock/);
    expect(await tableExists(pg, MIGRATIONS_TABLE)).toBe(false);
    await pg.close();
  });
});

// ------------------------------------------------------------------ start-up checks

describe('production settings', () => {
  const good = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://axyon_api:0123456789abcdef@postgres:5432/axyon',
    AXYON_SECRET_KEY: randomBytes(32).toString('base64'),
    AXYON_PUBLIC_URL: 'https://axyon.radd.co.ke',
    AXYON_TRUST_PROXY: '172.30.10.10',
  };

  it('accepts a complete production environment', () => {
    expect(environmentProblems(good)).toEqual([]);
  });

  it('says what is missing', () => {
    const problems = environmentProblems({ NODE_ENV: 'production' }).join('\n');
    expect(problems).toMatch(/DATABASE_URL is not set/);
    expect(problems).toMatch(/AXYON_SECRET_KEY is not set/);
    expect(problems).toMatch(/AXYON_PUBLIC_URL is not set/);
  });

  it.each([
    [{ DATABASE_URL: 'mysql://a:b@c/d' }, /must start with postgres/],
    [{ DATABASE_URL: 'not a url' }, /not a valid address/],
    [{ DATABASE_URL: 'postgres://axyon_api:REPLACE_ME@postgres/axyon' }, /placeholder/],
    [{ MIGRATION_DATABASE_URL: 'postgres://axyon_owner:x@postgres/axyon' }, /only to the migrate job/],
    [{ AXYON_SECRET_KEY: 'short' }, /32 random bytes/],
    [{ AXYON_SECRET_KEY: Buffer.alloc(32).toString('base64') }, /does not look random/],
    [{ AXYON_SECRET_KEY: randomBytes(24).toString('base64') }, /32 random bytes/],
    [{ AXYON_PUBLIC_URL: 'http://axyon.radd.co.ke' }, /must start with https/],
    [{ AXYON_PUBLIC_URL: 'https://axyon.radd.co.ke/' }, /no path, query, sign-in details or trailing slash/],
    [{ AXYON_PUBLIC_URL: 'https://localhost' }, /not localhost/],
    [{ AXYON_PAYMENTS_DEMO: '0' }, /AXYON_PAYMENTS_DEMO is set/],
    [{ AXYON_PAYMENTS_DEMO: '' }, /AXYON_PAYMENTS_DEMO is set/],
    [{ AXYON_TRUST_PROXY: 'web' }, /AXYON_TRUST_PROXY/],
    [{ PORT: '80a' }, /not a port number/],
  ])('refuses %o', (change, message) => {
    const problems = environmentProblems({ ...good, ...change });
    expect(problems.join('\n')).toMatch(message);
  });

  describe('the deployment settings, beyond what tenancy.ts checks everywhere', () => {
    const privateDeployment = { ...good, AXYON_DEPLOYMENT: 'private', AXYON_OWNER_EMAIL: 'owner@radd.co.ke', AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke' };

    it('accepts a private deployment’s real settings, and leaves their absence to tenancy.ts', () => {
      expect(checkEnvironment(privateDeployment)).toEqual({ problems: [], warnings: [] });
      expect(checkEnvironment({ ...privateDeployment, AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke, radd.africa' })).toEqual({ problems: [], warnings: [] });
      expect(deploymentSettingsProblems({})).toEqual([]);
    });

    it.each([
      // Each of these is a well-formed address or domain list, so tenancy.ts lets it through.
      [{ AXYON_OWNER_EMAIL: '<owner>@radd.co.ke' }, /^AXYON_OWNER_EMAIL still holds a placeholder/],
      [{ AXYON_OWNER_EMAIL: 'REPLACE_ME@radd.co.ke' }, /^AXYON_OWNER_EMAIL still holds a placeholder/],
      [{ AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke, change-me.radd.co.ke' }, /^AXYON_ALLOWED_EMAIL_DOMAINS still holds a placeholder/],
      // README's own example for trying a private deployment on a computer.
      [{ AXYON_OWNER_EMAIL: 'you@example.com', AXYON_ALLOWED_EMAIL_DOMAINS: 'example.com' }, /AXYON_OWNER_EMAIL is at a domain set aside for examples[\s\S]*AXYON_ALLOWED_EMAIL_DOMAINS lists example\.com/],
      [{ AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke, mail.example.org' }, /lists mail\.example\.org, set aside/],
      [{ AXYON_OWNER_EMAIL: 'owner@radd.test', AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.test' }, /domain set aside for examples/],
    ])('refuses %o on a server', (change, message) => {
      expect(checkEnvironment({ ...privateDeployment, ...change }).problems.join('\n')).toMatch(message);
    });

    it('never repeats the owner’s address', () => {
      for (const owner of ['<ian>@radd.co.ke', 'ian.replace_me@radd.co.ke', 'ian@example.com']) {
        const problems = deploymentSettingsProblems({ AXYON_OWNER_EMAIL: owner, AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke' }).join('\n');
        expect(problems).toMatch(/AXYON_OWNER_EMAIL/);
        expect(problems).not.toMatch(/ian/);
      }
    });

    it('knows the reserved domains, and no real one', () => {
      for (const d of ['example.com', 'EXAMPLE.org.', 'a.example.net', 'radd.example', 'radd.test', 'x.invalid', 'my.localhost']) expect(reservedDomain(d), d).toBe(true);
      for (const d of ['radd.co.ke', 'radd.africa', 'example.co.ke', 'myexample.com', 'test.co.ke', 'examples.com']) expect(reservedDomain(d), d).toBe(false);
    });
  });

  it('never repeats a secret in what it prints', () => {
    const key = 'x'.repeat(40);
    expect(secretKeyProblem(key)).not.toContain(key);
    expect(describeDatabaseUrl('postgres://axyon_api:hunter2hunter2@db.internal:5432/axyon')).toBe('database axyon on db.internal:5432 as axyon_api');
    expect(placeholderProblem('X', 'postgres://a:REPLACE_ME@b/c')).not.toContain('postgres://');
  });
});

describe('when the start-up checks run, and trusting forwarded addresses', () => {
  const good = {
    DATABASE_URL: 'postgres://axyon_api:0123456789abcdef@postgres:5432/axyon',
    AXYON_SECRET_KEY: randomBytes(32).toString('base64'),
    AXYON_PUBLIC_URL: 'https://axyon.radd.co.ke',
    AXYON_TRUST_PROXY: '172.30.10.10',
  };

  it('run everywhere except development and test: a typo, "staging" or no NODE_ENV gets them', () => {
    expect(startupChecksApply({ NODE_ENV: 'production' })).toBe(true);
    expect(startupChecksApply({ NODE_ENV: 'staging' })).toBe(true);
    expect(startupChecksApply({ NODE_ENV: 'prodution' })).toBe(true);
    expect(startupChecksApply({})).toBe(true);
    expect(startupChecksApply({ NODE_ENV: 'development' })).toBe(false);
    expect(startupChecksApply({ NODE_ENV: 'test' })).toBe(false);
  });

  it.each(['true', '1', '5', '0.0.0.0/0', '::/0', '0.0.0.0/4', '2000::/3', '172.30.10.10, 0.0.0.0/0'])(
    'refuse AXYON_TRUST_PROXY=%s, which lets a client name its own address, unless acknowledged (then warn)',
    (value) => {
      const refused = checkEnvironment({ ...good, AXYON_TRUST_PROXY: value });
      expect(refused.problems.join('\n')).toMatch(/could choose the address its sign-in attempts are counted under.*AXYON_TRUST_PROXY_ACKNOWLEDGED=yes/s);
      expect(checkEnvironment({ ...good, AXYON_TRUST_PROXY: value, AXYON_TRUST_PROXY_ACKNOWLEDGED: 'true' }).problems).toHaveLength(1);
      const accepted = checkEnvironment({ ...good, AXYON_TRUST_PROXY: value, AXYON_TRUST_PROXY_ACKNOWLEDGED: 'yes' });
      expect(accepted.problems).toEqual([]);
      expect(accepted.warnings.join('\n')).toMatch(/Accepted because AXYON_TRUST_PROXY_ACKNOWLEDGED=yes/);
    },
  );

  it.each(['172.30.10.10', '127.0.0.1', '10.0.0.0/8', 'loopback, uniquelocal', 'fd00::/8'])('accept AXYON_TRUST_PROXY=%s with no warning', (value) => {
    expect(checkEnvironment({ ...good, AXYON_TRUST_PROXY: value })).toEqual({ problems: [], warnings: [] });
  });

  it('require verified TLS to a database that is not local or private', () => {
    expect(databaseTlsProblem('DATABASE_URL', 'postgres://a:b@postgres:5432/axyon')).toBeNull();
    expect(databaseTlsProblem('DATABASE_URL', 'postgres://a:b@10.1.2.3:5432/axyon')).toBeNull();
    expect(databaseTlsProblem('DATABASE_URL', 'postgres://a:b@[fd12::5]:5432/axyon')).toBeNull();
    expect(databaseTlsProblem('DATABASE_URL', 'postgres://a:b@localhost/axyon')).toBeNull();
    expect(databaseTlsProblem('DATABASE_URL', 'postgres://a:b@db.example.com/axyon?sslmode=verify-full')).toBeNull();
    for (const url of [
      'postgres://a:b@db.example.com/axyon',
      'postgres://a:b@db.example.com/axyon?sslmode=require',
      'postgres://a:b@41.90.1.1/axyon',
      // Two sslmodes: whichever one the driver reads, the check can't promise it is verify-full.
      'postgres://a:b@db.example.com/axyon?sslmode=verify-full&sslmode=disable',
      'postgres://a:b@db.example.com/axyon?sslmode=disable&sslmode=verify-full',
      'postgres://a:b@db.example.com/axyon?sslmode=verify-full&sslmode=verify-full',
    ]) {
      expect(databaseTlsProblem('DATABASE_URL', url)).toMatch(/without sslmode=verify-full/);
    }
    expect(environmentProblems({ ...good, DATABASE_URL: 'postgres://a:hunter2hunter2@db.example.com/axyon' }).join('\n')).toMatch(/db\.example\.com.*verify-full/);
  });

  it('refuse an address that moves the host, or that the check cannot read (Fable N1)', () => {
    // The driver connects to the query string's host, without TLS: the check must not judge "postgres" or 10.0.0.5.
    for (const url of [
      'postgres://a:b@postgres/axyon?host=db.example.com',
      'postgres://a:b@10.0.0.5/axyon?host=db.example.com',
      'postgres://a:b@postgres/axyon?%68ost=db.example.com',
      'postgres://a:b@postgres/axyon?hostaddr=41.90.1.1',
      'postgres://a:b@postgres/axyon?port=6543',
      'postgres://a:b@db.example.com/axyon?sslmode=verify-full&host=db.example.com',
    ]) {
      expect(databaseTlsProblem('MIGRATION_DATABASE_URL', url), url).toMatch(/in its query string/);
    }
    // Forms the driver reads but URL can't, or with no host: refused, never waved through.
    expect(databaseTlsProblem('MIGRATION_DATABASE_URL', 'postgres://a:b@/axyon?sslmode=disable')).toMatch(/not an address this check can read/);
    expect(databaseTlsProblem('MIGRATION_DATABASE_URL', 'postgres:///axyon')).toMatch(/names no host/);
    expect(databaseTlsProblem('MIGRATION_DATABASE_URL', '/var/run/postgresql axyon')).toMatch(/not an address this check can read/);
    expect(databaseTlsProblem('MIGRATION_DATABASE_URL', 'socket:/var/run/postgresql?db=axyon')).toMatch(/must start with postgres/);
    expect(databaseTlsProblem('MIGRATION_DATABASE_URL', 'db.example.com/axyon')).toMatch(/not an address this check can read/);
    // The message never repeats the password.
    expect(databaseTlsProblem('MIGRATION_DATABASE_URL', 'postgres://a:hunter2hunter2@postgres/axyon?host=db.example.com')).not.toContain('hunter2');
    // Case matters to the driver: HOST= is ignored by it, so it moves nothing.
    expect(databaseTlsProblem('DATABASE_URL', 'postgres://a:b@postgres/axyon?HOST=db.example.com')).toBeNull();
  });

  it('refuse a host written so the check would misjudge it, and never print a host that may be part of a password (Fable PR 18 I1-I3)', () => {
    // The driver decodes %2E into a dot; the C library reads a bare number as an IPv4 address (8.8.8.8 here).
    for (const url of ['postgres://a:b@db%2Eexample%2Ecom/axyon', 'postgres://a:b@134744072/axyon', 'postgres://a:b@0x08080808/axyon', 'postgres://a:b@[fd12::5%25eth0]/axyon']) {
      expect(databaseTlsProblem('MIGRATION_DATABASE_URL', url), url).toMatch(/percent-encoded or as a bare number|not an address this check can read/);
    }
    // The shipped addresses still pass.
    expect(databaseTlsProblem('DATABASE_URL', 'postgres://axyon_api:0123abcd@postgres:5432/axyon')).toBeNull();
    // A password with an unencoded @ and a dot: the parser takes "secret.word" for the host. Not printed.
    const odd = 'postgres://axyon_api:pa@secret.word/x@db/axyon';
    expect(databaseTlsProblem('DATABASE_URL', odd) ?? '').not.toContain('secret');
    expect(describeDatabaseUrl(odd)).not.toContain('secret');
    expect(describeDatabaseUrl('postgres://axyon_api:x@postgres:5432/axyon')).toBe('database axyon on postgres:5432 as axyon_api');
    // A wrong scheme is said once, not twice.
    const once = environmentProblems({ ...good, DATABASE_URL: 'mysql://a:b@c/d' }).filter((p) => /must start with postgres/.test(p));
    expect(once).toHaveLength(1);
    // A moved host is caught on the API's own path too.
    expect(environmentProblems({ ...good, DATABASE_URL: 'postgres://a:b@postgres/axyon?host=db.example.com' }).join('\n')).toMatch(/in its query string/);
  });

  it('never repeat a public address that could not be read, or the sign-in details in one that could', () => {
    for (const AXYON_PUBLIC_URL of ['https://admin:s3cr3t-pass@', 'https://admin:s3cr3t-pass@axyon.radd.co.ke']) {
      const problems = environmentProblems({ ...good, AXYON_PUBLIC_URL }).join('\n');
      expect(problems).toMatch(/AXYON_PUBLIC_URL/);
      expect(problems).not.toContain('s3cr3t-pass');
    }
  });
});

describe('watching for private client addresses', () => {
  it('warns at once, then at most once per window with a count, and only for /v1 requests', () => {
    let t = 0;
    const said: string[] = [];
    const watch = clientAddressWatch((m) => said.push(m), () => t, 60_000);
    watch('41.90.64.10', '/v1/me');
    watch('2001:db8:1::5', '/v1/me');
    watch('172.30.20.1', '/sign-in');
    expect(said).toEqual([]);
    watch('172.30.20.1', '/v1/me');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^1 request reached the API with a private or missing client address \(for example 172\.30\.20\.1\)/);
    watch('172.30.20.1', '/v1/me');
    watch(undefined, '/v1/auth/login');
    t += 61_000;
    watch('10.0.0.9', '/v1/me');
    expect(said).toHaveLength(2);
    expect(said[1]).toMatch(/^3 requests reached the API/);
  });
});

describe('client addresses in the deployed layout: edge → web (172.30.10.10) → API', () => {
  const WEB = '172.30.10.10';
  const FAST = { N: 2 ** 10, r: 8, p: 1 };
  const OWNER = { companyName: 'Deploy Test Ltd', kraPin: 'P051234567A', plan: 'business', ownerName: 'Owner', email: 'owner@deploy.example', password: 'Nairobi rains in November' };
  const WRONG = 'Not the right password at all';
  let pg: PGlite;
  let app: ReturnType<typeof buildApp>;
  /** A request as the web server passes it on: from its address, with the edge's X-Forwarded-For. */
  const send = (client: string, method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, remoteAddress: WEB, headers: { 'x-forwarded-for': client }, ...(payload ? { payload } : {}) });
  const login = (client: string, email: string, password: string) => send(client, 'POST', '/v1/auth/login', { email, password });

  beforeAll(async () => {
    pg = await freshDatabase();
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { log: quiet }));
    await pg.exec('set role axyon_api');
    app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { passwordParams: FAST }), { trustProxy: WEB });
    expect((await send('41.90.64.10', 'POST', '/v1/signup', OWNER)).statusCode).toBe(201);
  });
  afterAll(async () => {
    await app.close();
    await pg.exec('reset role');
    await pg.close();
  });

  it('a stranger’s wrong passwords, over IPv4 or IPv6, hold back only that stranger', async () => {
    for (const stranger of ['197.248.1.9', '2001:db8:bad:1::5']) {
      const statuses: number[] = [];
      for (let i = 0; i < 7; i++) statuses.push((await login(stranger, OWNER.email, WRONG)).statusCode);
      expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429]);
    }
    expect((await login('41.90.64.10', OWNER.email, OWNER.password)).statusCode).toBe(200);
    expect((await login('2001:db8:600d:1::7', OWNER.email, OWNER.password)).statusCode).toBe(200);
  });

  it('a stranger rotating emails and addresses inside one IPv6 /64 is one address, capped at 50, and nobody else is held back', async () => {
    const statuses: number[] = [];
    for (let i = 1; i <= 52; i++) statuses.push((await login(`2001:db8:bad:2::${i.toString(16)}`, `person${i}@spray.example`, WRONG)).statusCode);
    expect(statuses.slice(0, 50).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(50)).toEqual([429, 429]);
    expect((await login('2001:db8:bad:3::1', 'someone@spray.example', WRONG)).statusCode).toBe(401);
    expect((await login('105.160.1.1', OWNER.email, OWNER.password)).statusCode).toBe(200);
  });

  it('public links: one visitor’s 600 a minute are theirs alone; a private address gets no shared bucket to fill', async () => {
    const token = (i: number) => `${'T'.repeat(39)}${i.toString().padStart(4, '0')}`;
    let last = 0;
    for (let i = 0; i < 601; i++) last = (await send('2001:db8:bad:4::1', 'GET', `/v1/public/documents/${token(i)}`)).statusCode;
    expect(last).toBe(429);
    // Another address in the same /64 is the same visitor; a different visitor is not held back.
    expect((await send('2001:db8:bad:4::99', 'GET', `/v1/public/documents/${token(9001)}`)).statusCode).toBe(429);
    expect((await send('41.90.64.10', 'GET', `/v1/public/documents/${token(9002)}`)).statusCode).toBe(404);
    // A broken edge that passes the bridge's address for everyone: no shared per-address bucket.
    const statuses = new Set<number>();
    for (let i = 0; i < 650; i++) statuses.add((await send('172.30.20.1', 'GET', `/v1/public/documents/${token(2000 + i)}`)).statusCode);
    expect([...statuses]).toEqual([404]);
  });
});

describe('the database role at start-up', () => {
  let pg: PGlite;
  const query = (p: PGlite) => ({ query: (t: string, params?: unknown[]) => p.query(t, params) as never });

  beforeAll(async () => {
    pg = await freshDatabase();
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { log: quiet }));
  });
  afterAll(async () => {
    await pg.close();
  });

  it('accepts the documented login role', async () => {
    expect(await as(pg, 'axyon_api', () => databaseRoleProblems(query(pg)))).toEqual([]);
  });

  it('refuses to start while the app’s roles may create temporary tables, and says how to take the right away', async () => {
    // The question, asked of the database: who holds TEMP here? The embedded database can't revoke rights on a
    // database, so there everyone holds it (PostgreSQL's default), which is the case to refuse. The answer after
    // bootstrap.sql's REVOKE is tested on PostgreSQL itself (startup-temp.race.test.ts).
    const problems = await as(pg, 'axyon_api', () => temporaryTableProblems(query(pg)));
    expect(problems).toEqual([expect.stringMatching(/^axyon_api, axyon_app, axyon_auth, axyon_portal, axyon_portal_api, axyon_portal_reader, axyon_provisioner, axyon_public, axyon_worker may create temporary tables in this database.*REVOKE ALL ON DATABASE "\w+" FROM PUBLIC;/)]);
    // What is done with the answer: nobody named, nothing to say; one role named, that role.
    const answer = (rows: object[]) => ({ query: async () => ({ rows }) }) as never;
    expect(await temporaryTableProblems(answer([]))).toEqual([]);
    expect(await temporaryTableProblems(answer([{ rolname: 'axyon_worker', db: 'axyon' }]))).toEqual([expect.stringMatching(/^axyon_worker may create temporary tables.*REVOKE TEMPORARY ON DATABASE "axyon" FROM/)]);
  });

  it('refuses a superuser with one clear sentence', async () => {
    const problems = await databaseRoleProblems(query(pg));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/postgres, a superuser/);
  });

  it('refuses the owner role and the group roles themselves', async () => {
    expect((await as(pg, 'axyon_owner', () => databaseRoleProblems(query(pg)))).join('\n')).toMatch(/axyon_owner owns tables/);
    expect((await as(pg, 'axyon_app', () => databaseRoleProblems(query(pg)))).join('\n')).toMatch(/connects as axyon_app itself/);
  });

  it('refuses a login role that inherits the roles’ rights', async () => {
    await pg.exec('create role api_inherit login inherit; grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker to api_inherit');
    const problems = await as(pg, 'api_inherit', () => databaseRoleProblems(query(pg)));
    expect(problems).toHaveLength(5);
    expect(problems[0]).toMatch(/must be NOINHERIT/);
  });

  it('refuses BYPASSRLS, CREATEROLE and the like', async () => {
    await pg.exec('create role api_powers login noinherit bypassrls createrole; grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker to api_powers');
    const problems = await as(pg, 'api_powers', () => databaseRoleProblems(query(pg)));
    expect(problems).toEqual([expect.stringMatching(/has BYPASSRLS, CREATEROLE\. It needs none: ALTER ROLE api_powers NOBYPASSRLS NOCREATEROLE;/)]);
  });

  it('refuses a login role that could switch to the owner or any other role', async () => {
    await pg.exec('create role api_reach login noinherit; grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker, axyon_owner to api_reach');
    const problems = await as(pg, 'api_reach', () => databaseRoleProblems(query(pg)));
    expect(problems).toEqual([
      'api_reach can switch to role axyon_owner, which the API never needs: REVOKE axyon_owner FROM api_reach;',
      // The owner may become the reader, to make the portal's functions; so may whoever can become the owner.
      'api_reach can switch to role axyon_portal_reader, which the API never needs: REVOKE axyon_portal_reader FROM api_reach;',
    ]);
  });

  it('refuses a login role missing one of the five', async () => {
    await pg.exec('create role api_partial login noinherit; grant axyon_app to api_partial');
    const problems = await as(pg, 'api_partial', () => databaseRoleProblems(query(pg)));
    expect(problems).toEqual([
      'api_partial is not a member of axyon_auth: GRANT axyon_auth TO api_partial;',
      'api_partial is not a member of axyon_provisioner: GRANT axyon_provisioner TO api_partial;',
      'api_partial is not a member of axyon_public: GRANT axyon_public TO api_partial;',
      'api_partial is not a member of axyon_worker: GRANT axyon_worker TO api_partial;',
    ]);
  });

  it('refuses when a group role has been given more than it should', async () => {
    await pg.exec('alter role axyon_public createdb; grant pg_read_all_data to axyon_app');
    try {
      const problems = (await as(pg, 'axyon_api', () => databaseRoleProblems(query(pg)))).join('\n');
      expect(problems).toMatch(/Role axyon_public has CREATEDB/);
      expect(problems).toMatch(/Role axyon_app is a member of pg_read_all_data/);
    } finally {
      await pg.exec('alter role axyon_public nocreatedb; revoke pg_read_all_data from axyon_app');
    }
  });

  it('refuses a login role that owns the database', async () => {
    await pg.exec('create role api_dbo login noinherit; grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker to api_dbo');
    const db = (await pg.query<{ db: string }>('select current_database() as db')).rows[0]!.db;
    await pg.exec(`alter database "${db}" owner to api_dbo`);
    try {
      expect(await as(pg, 'api_dbo', () => databaseRoleProblems(query(pg)))).toEqual([
        'api_dbo owns the database. It must belong to an administrator: ALTER DATABASE <name> OWNER TO <administrator>;',
      ]);
    } finally {
      await pg.exec(`alter database "${db}" owner to postgres`);
    }
  });

  it('refuses a login role that owns something', async () => {
    await pg.exec('create role api_owns login noinherit; grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker to api_owns; create table public.stray (x int); alter table public.stray owner to api_owns');
    try {
      expect(await as(pg, 'api_owns', () => databaseRoleProblems(query(pg)))).toEqual([
        expect.stringMatching(/^api_owns owns tables\./),
        expect.stringMatching(/belong to 2 different roles \(api_owns: tables; axyon_owner: functions, tables, the schema\)/),
      ]);
    } finally {
      await pg.exec('drop table public.stray');
    }
  });

  it('refuses one of the five roles being able to log in', async () => {
    await pg.exec('alter role axyon_public login');
    try {
      expect(await as(pg, 'axyon_api', () => databaseRoleProblems(query(pg)))).toEqual([
        'Role axyon_public can log in. Only axyon_api may, then switch to it: ALTER ROLE axyon_public NOLOGIN PASSWORD NULL;',
      ]);
    } finally {
      await pg.exec('alter role axyon_public nologin');
    }
  });

  it('refuses anything in the schema owned by a superuser, or by more than one role', async () => {
    await pg.exec('create table public.made_by_hand (x int)'); // as postgres, as a hand-run psql -f would
    try {
      const problems = (await as(pg, 'axyon_api', () => databaseRoleProblems(query(pg)))).join('\n');
      expect(problems).toMatch(/postgres, a superuser, owns tables in the public schema: its SECURITY DEFINER functions would get round row-level security/);
      expect(problems).toMatch(/belong to 2 different roles/);
    } finally {
      await pg.exec('drop table public.made_by_hand');
    }
  });

  it('refuses rights given straight to the login role, and the right to create objects', async () => {
    await pg.exec('grant select on companies to axyon_api; grant create on schema public to axyon_app');
    try {
      expect(await as(pg, 'axyon_api', () => databaseRoleProblems(query(pg)))).toEqual([
        'axyon_api has 1 right on tables or functions granted to it directly. It must hold none of its own: revoke them.',
        'axyon_app may create objects in the public schema: REVOKE CREATE ON SCHEMA public FROM axyon_app, PUBLIC;',
      ]);
    } finally {
      await pg.exec('revoke select on companies from axyon_api; revoke create on schema public from axyon_app');
    }
  });
});

describe('the client portal’s login and settings at start-up', () => {
  const on = { NODE_ENV: 'production', AXYON_PORTAL: 'on', AXYON_PORTAL_DATABASE_URL: 'postgres://axyon_portal_api:0123456789abcdef@postgres:5432/axyon' };

  it('is off unless told, and a slip stops the server', () => {
    expect([portalFromEnv({}), portalFromEnv({ AXYON_PORTAL: '' }), portalFromEnv({ AXYON_PORTAL: 'off' }), portalFromEnv({ AXYON_PORTAL: 'on' })]).toEqual([false, false, false, true]);
    for (const v of ['yes', 'On', 'on ', '1']) expect(() => portalFromEnv({ AXYON_PORTAL: v }), v).toThrow(/must be "on" or "off"/);
  });

  it('never runs on the login staff’s requests use', () => {
    expect(portalSettingsProblems({ NODE_ENV: 'production', AXYON_PORTAL_DATABASE_URL: 'nonsense' })).toEqual([]); // off: not looked at
    expect(portalSettingsProblems(on)).toEqual([]);
    expect(portalSettingsProblems({ ...on, AXYON_PORTAL_DATABASE_URL: undefined })).toEqual([expect.stringMatching(/AXYON_PORTAL_DATABASE_URL is not set/)]);
    expect(portalSettingsProblems({ ...on, AXYON_PORTAL_DATABASE_URL: 'postgres://axyon_api:0123456789abcdef@postgres:5432/axyon' })).toEqual(['AXYON_PORTAL_DATABASE_URL must connect as axyon_portal_api.']);
    expect(portalSettingsProblems({ ...on, AXYON_PORTAL_DATABASE_URL: 'postgres://axyon_portal_api:@postgres:5432/axyon' })).toEqual([expect.stringMatching(/has no password/)]);
    expect(portalSettingsProblems({ ...on, AXYON_PORTAL_DATABASE_URL: 'postgres://axyon_portal_api:0123456789abcdef@db.example.com/axyon' }).join()).toMatch(/verify-full/);
    expect(environmentProblems({ ...on, AXYON_PORTAL_DATABASE_URL: undefined }).join()).toMatch(/AXYON_PORTAL_DATABASE_URL is not set/);
  });

  describe('on a database set up as production is', () => {
    let pg: PGlite;
    const query = { query: (t: string, params?: unknown[]) => pg.query(t, params) as never };
    beforeAll(async () => {
      pg = await freshDatabase();
      await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { log: quiet }));
    });
    afterAll(async () => { await pg.close(); });

    it('finds nothing wrong, asked by the API’s own login', async () => {
      expect(await as(pg, 'axyon_api', () => portalProblems(query))).toEqual([]);
      expect(await as(pg, 'axyon_portal_api', () => portalLoginProblems(query))).toEqual([]);
    });
    it('refuses any login but the portal’s own, and that one with more than its one role', async () => {
      expect(await as(pg, 'axyon_api', () => portalLoginProblems(query))).toEqual([expect.stringMatching(/connects as axyon_api\. It must be axyon_portal_api/)]);
      expect(await portalLoginProblems(query)).toEqual([expect.stringMatching(/connects as postgres/)]);
      await pg.exec('grant select on companies to axyon_portal_api');
      expect(await as(pg, 'axyon_portal_api', () => portalLoginProblems(query))).toEqual([expect.stringMatching(/has 1 right\(s\) of its own/)]);
      await pg.exec('revoke select on companies from axyon_portal_api; revoke axyon_portal from axyon_portal_api');
      expect(await as(pg, 'axyon_portal_api', () => portalLoginProblems(query))).toEqual(['axyon_portal_api is not a member of axyon_portal: GRANT axyon_portal TO axyon_portal_api;']);
      await pg.exec('grant axyon_portal to axyon_portal_api with inherit false, set true');
    });
    it('lets the reader own the portal’s functions and nothing else in the schema', async () => {
      await pg.exec(`create function portal_x() returns int language sql security definer set search_path = public, pg_temp as $$ select 1 $$; alter function portal_x() owner to axyon_portal_reader`);
      expect(await as(pg, 'axyon_api', () => databaseRoleProblems(query))).toEqual([]);
      await pg.exec('alter table masked_fields owner to axyon_portal_reader');
      expect(await as(pg, 'axyon_api', () => databaseRoleProblems(query))).toEqual([expect.stringMatching(/belong to 2 different roles \(axyon_owner: functions, tables, the schema; axyon_portal_reader: tables\)/)]);
      await pg.exec('alter table masked_fields owner to axyon_owner; drop function portal_x()');
    });
    it('without the roles, the migration stops and says what to run, and nothing of it is kept', async () => {
      const bare = new PGlite();
      await bare.exec(`create role axyon_owner login; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; alter schema public owner to axyon_owner`);
      await expect(as(bare, 'axyon_owner', () => applyMigrations(asClient(bare), { log: quiet }))).rejects.toThrow(/portal_identity.* failed and was rolled back.*Role axyon_portal does not exist.*bootstrap\.sql again/s);
      await bare.exec('create role axyon_portal nologin; create role axyon_portal_reader nologin');
      await expect(as(bare, 'axyon_owner', () => applyMigrations(asClient(bare), { log: quiet }))).rejects.toThrow(/is not a member of axyon_portal_reader/);
      // Its rights without the switch would bind the owner's own functions to the portal's policies.
      await bare.exec('grant axyon_portal_reader to axyon_owner with inherit true, set true');
      await expect(as(bare, 'axyon_owner', () => applyMigrations(asClient(bare), { log: quiet }))).rejects.toThrow(/inherits axyon_portal_reader.*bootstrap\.sql again/s);
      await bare.exec('grant axyon_portal_reader to axyon_owner with inherit false, set true');
      expect((await as(bare, 'axyon_owner', () => applyMigrations(asClient(bare), { log: quiet }))).applied[0]).toMatch(/portal_identity/);
      await bare.close();
    });
  });
});

describe('the restore role (deploy/postgres/restore-role.sql)', () => {
  /** What restore-role.sql does, in plain SQL. */
  const restoreRole = `
    create role axyon_restore login bypassrls;
    alter role axyon_restore nosuperuser nocreatedb nocreaterole noreplication password null;
    grant axyon_owner to axyon_restore with inherit true, set true;
    grant axyon_portal_reader to axyon_restore with inherit true, set true;`;
  /**
   * A database on disk, set up by the administrator, then opened in a session whose own user is
   * axyon_restore, as restore.sh connects (pg_restore --username=axyon_restore). Not SET ROLE from a
   * superuser's session: from there a dump could simply RESET ROLE.
   */
  async function asRestoreSession<T>(fn: (restorer: PGlite, dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'axyon-restore-'));
    try {
      const admin = new PGlite(dir);
      await bootstrap(admin);
      await admin.exec(restoreRole);
      await admin.close();
      const restorer = new PGlite(dir, { username: 'axyon_restore' });
      try {
        return await fn(restorer, dir);
      } finally {
        if (!restorer.closed) await restorer.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('rebuilds a schema the way pg_restore does, handing everything to axyon_owner, without being a superuser', async () => {
    await asRestoreSession(async (restorer, dir) => {
      expect((await restorer.query<{ u: string }>('select session_user as u')).rows[0]!.u).toBe('axyon_restore');
      await restorer.exec(`
        set row_security = off;
        create function public.app_company_id() returns uuid language sql stable as $$ select nullif(current_setting('app.company_id', true), '')::uuid $$;
        alter function public.app_company_id() owner to axyon_owner;
        create table public.ledger (id int primary key, company_id uuid not null, amount int not null);
        alter table public.ledger owner to axyon_owner;
        create function public.lookup(p int) returns int language plpgsql security definer set search_path = public as $$ begin return p; end $$;
        alter function public.lookup(int) owner to axyon_owner;
        insert into public.ledger values (1, '00000000-0000-4000-8000-000000000001', 100), (2, '00000000-0000-4000-8000-000000000002', -100);
        alter table public.ledger enable row level security;
        alter table public.ledger force row level security;
        create policy company_isolation on public.ledger using (company_id = public.app_company_id());
        create policy by_owner on public.ledger for select to axyon_owner using (true);
        grant select, insert on table public.ledger to axyon_app;
        revoke all on function public.lookup(int) from public;
        grant execute on function public.lookup(int) to axyon_public;
        reset row_security;
      `);
      // It reads every row back for the checks, row-level security notwithstanding.
      expect((await restorer.query<{ n: number }>('select count(*)::int as n from public.ledger')).rows[0]!.n).toBe(2);
      await restorer.close();

      const admin = new PGlite(dir);
      const owners = (await admin.query<{ owner: string }>(
        `select distinct pg_get_userbyid(o) as owner from (
           select relowner as o from pg_class where relnamespace = 'public'::regnamespace
           union all select proowner from pg_proc where pronamespace = 'public'::regnamespace) x`,
      )).rows;
      expect(owners).toEqual([{ owner: 'axyon_owner' }]);
      // The app still sees one company at a time.
      const oneCompany = await admin.transaction(async (tx) => {
        await tx.query('set local role axyon_app');
        await tx.query(`select set_config('app.company_id', '00000000-0000-4000-8000-000000000001', true)`);
        return (await tx.query<{ n: number }>('select count(*)::int as n from public.ledger')).rows[0]!.n;
      });
      expect(oneCompany).toBe(1);
      await admin.close();
    });
  });

  it('cannot do what only a superuser can, so neither can a backup restored as it', async () => {
    await asRestoreSession(async (restorer) => {
      for (const sql of ['set role postgres', `select pg_read_file('/etc/passwd')`, 'alter role axyon_api superuser', 'alter role axyon_restore superuser', 'create role intruder login superuser']) {
        await expect(restorer.query(sql), sql).rejects.toThrow(/permission denied/);
      }
      // RESET ROLE goes back only as far as the session's own user, axyon_restore.
      await restorer.query('reset role');
      expect((await restorer.query<{ u: string; s: boolean }>(`select current_user as u, current_setting('is_superuser')::boolean as s`)).rows[0]).toEqual({ u: 'axyon_restore', s: false });
    });
  });

  it('leaves the API’s start-up role checks clean', async () => {
    const pg = await freshDatabase();
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { log: quiet }));
    await pg.exec(restoreRole);
    expect(await as(pg, 'axyon_api', () => databaseRoleProblems({ query: (t, p) => pg.query(t, p) as never }))).toEqual([]);
    await pg.close();
  });
});

describe('the schema at start-up', () => {
  it('refuses an unmigrated database, then accepts it once migrated, read as axyon_auth by the login role', async () => {
    const pg = await freshDatabase();
    const db: Database = pgliteDatabase(pg);
    await pg.exec('set role axyon_api');
    const before = await schemaState(db);
    expect(before.problems.join('\n')).toMatch(/Could not read which migrations are applied|schema is behind/);
    await pg.exec('reset role');

    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { log: quiet }));
    await pg.exec('set role axyon_api');
    const after = await schemaState(db);
    expect(after).toEqual({ problems: [], notes: [], newest: loadMigrations().at(-1)!.name });

    // A build with a migration not yet applied must not serve.
    const ahead = await schemaState(db, [...loadMigrations(), extra('0099_next.sql', 'select 1;')]);
    expect(ahead.problems.join('\n')).toMatch(/schema is behind this build: 0099_next.sql not applied/);
    // An older build (rolled back) may serve a newer schema, and says so.
    const older = await schemaState(db, loadMigrations().slice(0, -1));
    expect(older.problems).toEqual([]);
    expect(older.notes.join('\n')).toMatch(/from a newer build/);
    // The list is readable by axyon_auth only: tenant code can't read it.
    await expect(db.run('axyon_app', {}, (sql) => sql.query(`select * from ${MIGRATIONS_TABLE}`))).rejects.toThrow(/permission denied/);
    await pg.exec('reset role');
    await pg.close();
  });
});

describe('GET /ready', () => {
  it('is 200 when the database answers and 503 when it does not, saying nothing more', async () => {
    const pg = await freshDatabase();
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { log: quiet }));
    await pg.exec('set role axyon_api');
    const box = new SecretBox(randomBytes(32));

    const app = buildApp(defaultDeps(pgliteDatabase(pg), box));
    const ok = await app.inject({ method: 'GET', url: '/ready' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    await app.close();

    const broken: Database = { run: () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:5432')) };
    const down = buildApp(defaultDeps(broken, box));
    const res = await down.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.body).toBe('{"ok":false}');
    await down.close();

    const hanging: Database = { run: () => new Promise(() => undefined) };
    const slow = buildApp(defaultDeps(hanging, box));
    const started = Date.now();
    expect((await slow.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(503);
    expect(Date.now() - started).toBeLessThan(5000);
    await slow.close();

    await pg.exec('reset role');
    await pg.close();
  });
});
