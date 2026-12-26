import { readdirSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { pgDatabase, type DbRole, type Pools } from '../src/db.js';
import { DB_LOGINS, EVERY_LOGIN, loginFor, loginOf, OTHER_MEMBERS, SHARED_ROLES, type LoginKey } from '../src/db-logins.js';
import { openPools } from '../src/db-pools.js';
import { API_ROLES, checkEnvironment, databaseRoleProblems, loginMemberProblems, loginSettingsProblems, sameDatabaseProblems } from '../src/startup.js';

// The database logins (db-logins.ts) without a server: one list for every file that names them, where each kind of
// work goes, and what start-up says of a wrong set-up. What PostgreSQL itself does is in db-logins*.race.test.ts.

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const sorted = (x: Iterable<string>) => [...new Set(x)].sort();
const LOGINS = DB_LOGINS.map((l) => l.login);

describe('one list of logins', () => {
  it('gives every role of the API a login, and only one but where it says so', () => {
    for (const role of API_ROLES) {
      const n = DB_LOGINS.filter((l) => (l.roles as readonly string[]).includes(role)).length;
      expect(n, `${role} has ${n} logins. A new role goes to one of them in db-logins.ts, or gets one of its own`).toBe((SHARED_ROLES as readonly string[]).includes(role) ? 2 : 1);
    }
    expect(sorted(DB_LOGINS.flatMap((l) => l.roles))).toEqual(sorted(API_ROLES));
    for (const k of ['login', 'url', 'password', 'key'] as const) expect(new Set(DB_LOGINS.map((l) => l[k])).size, k).toBe(DB_LOGINS.length);
  });

  it('is what bootstrap.sql makes', () => {
    const sql = read('deploy/postgres/bootstrap.sql');
    const code = sql.replace(/^--.*$/gm, '');
    for (const l of DB_LOGINS) {
      expect(code.match(new RegExp(`'${l.login}'`, 'g'))?.length, `${l.login}: made, no inherit, idle limit`).toBeGreaterThanOrEqual(3);
      if (l.key !== 'people') expect(code).toContain(`alter role ${l.login} connection limit ${Math.max(4, 2 * l.connections)};`);
      expect(sql, l.login).toMatch(new RegExp(`--   ${l.login} +${l.roles[0]}`));
    }
    const grants = [...code.matchAll(/^grant (axyon_[\w, ]+) to (axyon_[\w, ]+) with inherit false, set true;$/gm)].flatMap((m) => m[2]!.split(', ').flatMap((login) => m[1]!.split(', ').map((role) => `${login} ${role}`)));
    expect(sorted(grants)).toEqual(sorted(DB_LOGINS.flatMap((l) => l.roles.map((r) => `${l.login} ${r}`))));
    expect(sorted(/grant connect on database %I to ([\w, ]+)'/.exec(code)![1]!.split(', '))).toEqual(sorted(['axyon_owner', ...LOGINS]));
    expect(code).not.toContain('API_DB_PASSWORD');
  });

  it('is what separates, joins again and checks them', () => {
    const others = LOGINS.filter((l) => l !== 'axyon_api');
    const roles = API_ROLES.filter((r) => r !== 'axyon_app');
    const list = (sql: string, re: RegExp) => sorted(re.exec(sql)![1]!.replace(/'/g, '').split(', '));
    const separate = read('deploy/postgres/separate-logins.sql');
    expect(list(separate, /^revoke ([\w, ]+) from axyon_api;$/m)).toEqual(sorted(roles));
    expect(list(separate, /array\[([^\]]+)\]/)).toEqual(sorted(others));
    const rejoin = read('deploy/postgres/rejoin-logins.sql');
    expect(list(rejoin, /^grant ([\w, ]+) to axyon_api with/m)).toEqual(sorted(API_ROLES));
    expect(list(rejoin, /array\[([^\]]+)\]/)).toEqual(sorted(others));
    expect(list(rejoin, /usename in \(([^)]+)\)/)).toEqual(sorted(others));
    const check = read('deploy/postgres/check-logins.sql');
    const pairs = [...check.slice(0, check.indexOf('), actual')).matchAll(/\('(\w+)', '(\w+)'\)/g)].map((m) => `${m[2]} ${m[1]}`);
    expect(sorted(pairs)).toEqual(sorted([...DB_LOGINS.flatMap((l) => l.roles.map((r) => `${l.login} ${r}`)), ...Object.entries(OTHER_MEMBERS).flatMap(([r, m]) => m.map((x) => `${x} ${r}`))]));
  });

  it('is what the scripts, the compose file, the settings and the guide have', () => {
    const lib = read('deploy/db-lib.sh');
    expect(sorted([...lib.matchAll(/^ {2}\[(\w+)\]=(\w+)$/gm)].map((m) => `${m[1]} ${m[2]}`))).toEqual(sorted(DB_LOGINS.map((l) => `${l.login} ${l.password}`)));
    const compose = read('deploy/docker-compose.yml');
    const [gen, example, restore, guide] = ['deploy/gen-secrets.sh', 'deploy/.env.example', 'deploy/restore.sh', 'docs/DEPLOY.md'].map(read) as [string, string, string, string];
    for (const l of DB_LOGINS) {
      expect(compose, l.url).toMatch(new RegExp(`^ {6}${l.url}: postgres://${l.login}:\\$\\{${l.password}:\\?[^}]+\\}@postgres:5432/axyon$`, 'm'));
      expect(gen, l.password).toMatch(new RegExp(`\\b${l.password}\\b`));
      expect(example, l.password).toMatch(new RegExp(`^${l.password}=$`, 'm'));
      expect(restore.match(new RegExp(`\\b${l.login}\\b`, 'g'))?.length, `restore.sh: ${l.login} counted, and let in`).toBe(2);
      expect(guide, l.login).toContain(`\`${l.login}\``);
      expect(guide, l.url).toContain(`\`${l.url}\``);
    }
    const counted = /rolname in \(([^)]+)\)/.exec(restore)![1]!.match(/axyon_\w+/g)!;
    expect(sorted(counted)).toEqual(sorted(['axyon_owner', 'axyon_restore', 'axyon_backup', ...API_ROLES, ...LOGINS]));
    expect(restore).toContain(`"$roles" == ${counted.length} `);
    // The five that came with this part are in no other container's settings, where `docker inspect` would show them.
    const postgres = compose.slice(compose.indexOf('\n  postgres:'), compose.indexOf('\n  migrate:'));
    for (const l of DB_LOGINS) if (l.key !== 'people') expect(postgres).not.toContain(l.password);
  });
});

describe('where each kind of work goes', () => {
  const calls: string[] = [];
  const pool = (key: string, o: { failRollback?: boolean } = {}) => ({
    connect: async () => {
      const client = {
        on: () => undefined, off: () => undefined,
        query: async (sql: string) => { if (o.failRollback && sql === 'rollback') throw new Error('gone'); calls.push(`${key}: ${sql.slice(0, 40)}`); return { rows: [] }; },
        release: (err?: Error) => calls.push(`${key}: released${err ? ' and thrown away' : ''}`),
      };
      return client;
    },
  }) as unknown as pg.Pool;
  const pools = Object.fromEntries(DB_LOGINS.map((l) => [l.key, pool(l.key)])) as unknown as Pools;

  it('to the login for its role, and for a company’s work by whether there is a person', async () => {
    const db = pgDatabase(pools);
    const went = async (role: DbRole, ctx: object) => {
      calls.length = 0;
      await db.run(role, ctx, async () => undefined);
      expect(new Set(calls.map((c) => c.split(':')[0])).size).toBe(1);
      expect(calls).toContain(`${calls[0]!.split(':')[0]}: set local role ${role}`);
      return calls[0]!.split(':')[0];
    };
    expect(await went('axyon_app', { companyId: 'c', userId: 'u' })).toBe('people');
    expect(await went('axyon_app', { companyId: 'c' })).toBe('system');
    expect(await went('axyon_app', { companyId: 'c', userId: '' })).toBe('system');
    expect(await went('axyon_auth', {})).toBe('auth');
    expect(await went('axyon_public', {})).toBe('public');
    expect(await went('axyon_provisioner', { companyId: 'c', userId: 'u' })).toBe('joining');
    expect(await went('axyon_worker', { companyId: 'c', userId: 'u' })).toBe('worker');
    expect(await went('axyon_rules', { companyId: 'c', userId: 'u', runId: 'r' })).toBe('worker');
    expect(() => loginFor('axyon_other' as DbRole, {})).toThrow(/No database login takes axyon_other/);
    expect(EVERY_LOGIN.map(([role, ctx]) => loginFor(role, ctx))).toEqual(DB_LOGINS.map((l) => l.key));
  });

  it('a connection that can’t be rolled back is never given to the next', async () => {
    calls.length = 0;
    const db = pgDatabase({ ...pools, auth: pool('auth', { failRollback: true }) });
    await expect(db.run('axyon_auth', {}, async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(calls.at(-1)).toBe('auth: released and thrown away');
    calls.length = 0;
    await expect(pgDatabase(pools).run('axyon_auth', {}, async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(calls.at(-1)).toBe('auth: released');
  });

  it('opens a pool for each login with its share and its name, and one for everything only where the checks don’t run', async () => {
    const env = Object.fromEntries(DB_LOGINS.map((l) => [l.url, `postgres://${l.login}:x@localhost:1/axyon`]));
    const six = openPools(env, 20);
    expect(six.each.map((e) => [e.key, e.pool.options.max, e.pool.options.application_name])).toEqual(DB_LOGINS.map((l) => [l.key, l.key === 'people' ? 10 : l.connections, `axyon-api ${l.key}`]));
    await six.end();
    const alone = openPools({ DATABASE_URL: env.DATABASE_URL }, 15, { together: true });
    expect(alone.each).toHaveLength(1);
    expect(new Set(Object.values(alone.pools)).size).toBe(1);
    await alone.end();
    // With the checks on, a login that is missing is never replaced by another's: that login's pool leads nowhere.
    const missing = openPools({ DATABASE_URL: env.DATABASE_URL }, 15);
    expect(missing.each).toHaveLength(DB_LOGINS.length);
    await missing.end();
  });
});

describe('what start-up says of a wrong set-up', () => {
  const SENTINEL = 'sentinel-PASSWORD-0123456789';
  const good = {
    NODE_ENV: 'production', AXYON_SECRET_KEY: randomBytes(32).toString('base64'), AXYON_PUBLIC_URL: 'https://axyon.radd.co.ke', AXYON_TRUST_PROXY: '172.30.10.10',
    ...Object.fromEntries(DB_LOGINS.map((l) => [l.url, `postgres://${l.login}:${SENTINEL}@postgres:5432/axyon`])),
  };

  it('nothing, of a right one', () => {
    expect(checkEnvironment(good)).toEqual({ problems: [], warnings: [] });
  });

  it('names the setting and the login of each mistake, for every login, and never what was written', () => {
    for (const l of DB_LOGINS) {
      const cases: [Record<string, string | undefined>, RegExp][] = [
        [{ [l.url]: undefined }, new RegExp(`^${l.url} is not set\\. It must connect as ${l.login}`)],
        [{ [l.url]: '' }, new RegExp(`^${l.url} is not set`)],
        [{ [l.url]: SENTINEL }, new RegExp(`^${l.url} is not a valid address`)],
        [{ [l.url]: 'postgres://postgres:5432/axyon' }, new RegExp(`^${l.url} names no user\\. It must connect as ${l.login}`)],
        [{ [l.url]: `postgres://${l.key === 'auth' ? 'axyon_api' : 'axyon_auth_api'}:${SENTINEL}@postgres/axyon` }, new RegExp(`^${l.url} connects as another user\\. It must connect as ${l.login}`)],
        [{ [l.url]: `postgres://${l.login}:${SENTINEL}@db.example.org/axyon` }, new RegExp(`^${l.url} points at db\\.example\\.org.*verify-full`)],
        [{ [l.url]: `postgres://${l.login}:REPLACE_ME@postgres/axyon` }, new RegExp(`^${l.url} still holds a placeholder`)],
        [{ [l.url]: `mysql://${l.login}:${SENTINEL}@postgres/axyon` }, new RegExp(`^${l.url} must start with postgres`)],
      ];
      for (const [change, says] of cases) {
        const { problems } = checkEnvironment({ ...good, ...change });
        expect(problems, JSON.stringify(says.source)).toEqual([expect.stringMatching(says)]);
        expect(problems.join()).not.toContain(SENTINEL);
      }
    }
  });

  it('a server from before this part, whose compose file sets DATABASE_URL alone, is told what to run', () => {
    const problems = loginSettingsProblems({ DATABASE_URL: good.DATABASE_URL as string } as NodeJS.ProcessEnv);
    expect(problems).toEqual([expect.stringMatching(/^Only DATABASE_URL is set\..*AXYON_SYSTEM_DATABASE_URL, .*AXYON_JOINING_DATABASE_URL are missing\. Run sudo deploy\/gen-secrets\.sh and sudo deploy\/db-logins\.sh --make/)]);
    expect(loginSettingsProblems({} as NodeJS.ProcessEnv)).toHaveLength(DB_LOGINS.length);
  });

  it('a login that can still take everything, and anyone else who can take a role', async () => {
    const db = new PGlite();
    await db.exec(`
      create role axyon_owner login; ${API_ROLES.map((r) => `create role ${r} nologin;`).join(' ')} ${LOGINS.map((l) => `create role ${l} login noinherit;`).join(' ')}
      ${DB_LOGINS.map((l) => `grant ${l.roles.join(', ')} to ${l.login} with inherit false, set true;`).join(' ')}
      alter schema public owner to axyon_owner; revoke create on schema public from public;`);
    const q = { query: (t: string, p?: unknown[]) => db.query(t, p) as never };
    const as = async (login: string, key: LoginKey) => {
      await db.exec(`set role ${login}`);
      try {
        return await databaseRoleProblems(q, loginOf(key));
      } finally {
        await db.exec('reset role');
      }
    };
    for (const l of DB_LOGINS) expect(await as(l.login, l.key), l.login).toEqual([]);
    expect(await loginMemberProblems(q)).toEqual({ problems: [], notes: [] });

    // One login for everything: one line that says so and what to run, not five.
    await db.exec(`grant ${API_ROLES.filter((r) => r !== 'axyon_app').join(', ')} to axyon_api with inherit false, set true`);
    expect(await as('axyon_api', 'people')).toEqual([expect.stringMatching(/^This server still has one login for everything: axyon_api can also take axyon_auth, .*Stop the API and run sudo deploy\/db-logins\.sh --separate/)]);
    await db.exec(`revoke ${API_ROLES.filter((r) => r !== 'axyon_app' && r !== 'axyon_auth').join(', ')} from axyon_api`);
    expect(await as('axyon_api', 'people')).toEqual(['axyon_api can switch to role axyon_auth, which the API never needs: REVOKE axyon_auth FROM axyon_api;']);
    await db.exec('revoke axyon_auth from axyon_api');

    // Another login's role, a login itself, and one that nobody named.
    await db.exec('grant axyon_worker to axyon_public_api with inherit false, set true');
    expect(await as('axyon_public_api', 'public')).toEqual(['axyon_public_api can switch to role axyon_worker, which the API never needs: REVOKE axyon_worker FROM axyon_public_api;']);
    await db.exec('revoke axyon_worker from axyon_public_api; create role stray login; grant axyon_app to stray with inherit false, set true; grant axyon_auth_api to stray');
    expect((await loginMemberProblems(q)).problems).toEqual([
      'stray can take axyon_app, and only axyon_api and axyon_system_api may: REVOKE axyon_app FROM stray;',
      'stray can take axyon_auth_api, and only the API itself may: REVOKE axyon_auth_api FROM stray;',
    ]);
    // The administrator of a managed server made the roles, and is listed with neither SET nor INHERIT. A superuser is only named.
    await db.exec(`revoke axyon_app, axyon_auth_api from stray; create role manager login createrole; ${API_ROLES.map((r) => `grant ${r} to manager with admin true, inherit false, set false;`).join(' ')} create role boss superuser; grant axyon_app to boss`);
    expect(await loginMemberProblems(q)).toEqual({ problems: [], notes: [expect.stringMatching(/: boss\.$/)] });
    await db.exec('grant axyon_app to manager with inherit true, set false');
    expect((await loginMemberProblems(q)).problems).toEqual(['manager can take axyon_app, and only axyon_api and axyon_system_api may: REVOKE axyon_app FROM manager;']);
    await db.close();
  });

  it('logins that lead to different databases', async () => {
    const answer = (w: string) => ({ query: async () => ({ rows: [{ w }] }) }) as never;
    const each = (other: string) => DB_LOGINS.map((l) => ({ key: l.key, sql: answer(l.key === 'worker' ? other : 'axyon 10.0.0.1 5432 2026') }));
    expect(await sameDatabaseProblems(each('axyon 10.0.0.1 5432 2026'))).toEqual([]);
    expect(await sameDatabaseProblems(each('axyon 10.0.0.1 5432 2025'))).toEqual([expect.stringMatching(/lead to 2 different databases .*; AXYON_WORKER_DATABASE_URL\)/)]);
  });
});

it('no transaction waits on anything outside the database: a login ends one left idle for a minute', () => {
  // By its text: nothing that calls out, hashes a password or draws a file is started between `run(` and its end.
  const outside = /\bproviders\.|\bfetch\(|\bhashPassword\(|\bverifyPassword\(|\bhandOver\(|\bio\.ask\(|\bsetTimeout\(|\bcheckMailServer\(/;
  const src = new URL('../src/', import.meta.url);
  const found: string[] = [];
  for (const f of readdirSync(src, { recursive: true }).map(String).filter((x) => x.endsWith('.ts') && !x.startsWith('sample'))) {
    const text = readFileSync(new URL(f, src), 'utf8');
    for (const m of text.matchAll(/(?:\bdb\.run|\binCompany|\bpublicRun|\basWorker|\binside)\(/g)) {
      let depth = 1;
      let j = m.index + m[0].length;
      for (; depth > 0 && j < text.length; j++) depth += text[j] === '(' ? 1 : text[j] === ')' ? -1 : 0;
      const hit = outside.exec(text.slice(m.index, j));
      if (hit) found.push(`${f}:${text.slice(0, m.index).split('\n').length} ${hit[0]}`);
    }
  }
  expect(found).toEqual([]);
});
