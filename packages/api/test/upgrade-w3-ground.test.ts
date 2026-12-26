import { PGlite } from '@electric-sql/pglite';
import { afterAll, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { ACTIONS, MODULES, SYSTEM_ROLES } from '../src/services/permissions.js';

/**
 * The upgrade to 0065, the way production is upgraded: by the runner, as an ordinary owner role. For every
 * person in two companies, every area and every action, each question the guards ask has the same answer
 * after it as before. (What could be there and isn't: w3-ground.test.ts.)
 */
const quiet = () => undefined;
const open: PGlite[] = [];
afterAll(async () => { for (const db of open) await db.close(); });
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });

async function before(withRole: boolean) {
  const pg = new PGlite();
  open.push(pg);
  await pg.exec(`create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
    ${withRole ? 'create role axyon_rules nologin;' : ''} alter schema public owner to axyon_owner;`);
  await migrate(pg, (n) => n < '0065');
  return pg;
}
async function migrate(pg: PGlite, which: (name: string) => boolean) {
  await pg.exec('set role axyon_owner');
  try {
    return await applyMigrations(asClient(pg), { files: loadMigrations().filter((f) => which(f.name)), log: quiet });
  } finally {
    await pg.exec('reset role');
  }
}
/** Two companies: a person in each standard role, one who left, and one whose role holds every action, each over a scope of its own. */
async function fill(pg: PGlite) {
  const q = (sql: string, params: unknown[] = []) => pg.query(sql, params);
  const people: { company: string; user: string }[] = [];
  for (const c of [1, 2]) {
    const company = id(4, c);
    const owner = id(10 + c, 0);
    await q(`insert into users (id, email, display_name) values ($1, $2, 'Owner')`, [owner, `owner${c}@old.example`]);
    await q(`insert into workspaces (id, name) values ($1, 'W')`, [id(1, c)]);
    await q(`insert into subscriptions (id, workspace_id, plan, status, billing_email) values ($1, $2, 'business', 'active', 'a@old.example')`, [id(2, c), id(1, c)]);
    await q(`insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ($1, $2, $3, 'Old Ltd', $4)`, [company, id(1, c), id(2, c), owner]);
    const scopes = ['own', 'team', 'division', 'all'];
    const roles = [...SYSTEM_ROLES.map((r) => ({ name: r.name, grants: r.grants.map(([m, a]) => [m, a, 'all']) })),
      { name: 'Everything, somewhere', grants: MODULES.flatMap((m, i) => ACTIONS.filter((a) => !(m === 'pettycash' && a === 'admin')).map((a, j) => [m, a, scopes[(i + j) % 4]!])) }];
    for (const [n, r] of roles.entries()) {
      const role = id(20 + c, n);
      await q(`insert into roles (id, company_id, name, is_system) values ($1, $2, $3, $4)`, [role, company, r.name, n < SYSTEM_ROLES.length]);
      for (const [m, a, s] of r.grants) await q(`insert into role_permissions (company_id, role_id, module, action, scope) values ($1, $2, $3, $4, $5)`, [company, role, m, a, s]);
      const user = n === 0 ? owner : id(10 + c, n);
      if (n) await q(`insert into users (id, email, display_name) values ($1, $2, 'Someone')`, [user, `p${n}@old${c}.example`]);
      await q(`insert into memberships (company_id, user_id, role_id, status) values ($1, $2, $3, $4)`, [company, user, role, r.name === 'Sales' ? 'removed' : 'active']);
      people.push({ company, user });
    }
  }
  return people;
}
async function answers(pg: PGlite, people: { company: string; user: string }[]) {
  const out: Record<string, unknown>[] = [];
  for (const p of people) {
    for (const company of [p.company, id(4, p.company === id(4, 1) ? 2 : 1)]) {
      await pg.exec('begin; set local role axyon_app');
      await pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [company, p.user]);
      const { rows } = await pg.query<Record<string, unknown>>(
        `select x.m || ':' || x.a as grant, app_can(x.m, x.a) as can, app_user_can(x.m, x.a) as user_can, member_can(app_company_id(), app_user_id(), x.m, x.a) as asked,
                app_is_company_owner() as owner, app_is_member() as member, app_is_brand_keeper(app_company_id()) as brand
           from unnest($1::text[]) m(m) cross join unnest($2::text[]) a(a) cross join lateral (select m.m, a.a) as x`, [MODULES as unknown as string[], ACTIONS as unknown as string[]]);
      await pg.exec('rollback');
      out.push(...rows.map((r) => ({ company, user: p.user, ...r })));
    }
  }
  return out;
}

it('gives everyone who is there the answers they had', async () => {
  const pg = await before(true);
  const people = await fill(pg);
  const rows = async () => (await pg.query(`select (select jsonb_agg(to_jsonb(r) order by r.id) from roles r) as roles, (select jsonb_agg(to_jsonb(p) order by p.role_id, p.module, p.action) from role_permissions p) as grants,
    (select jsonb_agg(to_jsonb(m) - 'expires_at' - 'is_agent' order by m.company_id, m.user_id) from memberships m) as memberships`)).rows;
  const [was, wereRows] = [await answers(pg, people), await rows()];
  expect(was.filter((r) => r.can).length).toBeGreaterThan(300);

  expect((await migrate(pg, (n) => n <= '0065_w3_ground.sql')).applied).toEqual(['0065_w3_ground.sql']);

  const now = await answers(pg, people);
  expect(now).toHaveLength(was.length);
  const changed = now.flatMap((r, i) => Object.keys(r).filter((k) => r[k] !== was[i]![k]).map((k) => ({ k, was: was[i]![k], now: r[k], can: r.can })));
  // The first receipts' question counted a grant over "own" records as one over all. It asks app_can now.
  expect(changed.filter((c) => c.k !== 'user_can')).toEqual([]);
  expect(changed.length).toBeGreaterThan(0);
  expect(changed.every((c) => c.was === true && c.now === false && c.can === false)).toBe(true);
  expect(await rows()).toEqual(wereRows);
  expect((await pg.query(`select 1 from memberships where expires_at is not null or is_agent`)).rows).toEqual([]);
  expect((await pg.query(`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not (relrowsecurity and relforcerowsecurity) and relname in ('memberships', 'users', 'audit_log')`)).rows).toEqual([]);

  // Taken out for good, as docs/DEPLOY.md says: nobody's answers change, and nothing asks for a role that is gone.
  await pg.exec('drop owned by axyon_rules; drop role axyon_rules');
  expect(await answers(pg, people)).toEqual(now);
}, 120_000);

it('stops, changing nothing, when the rules role was not made first, and says what to run', async () => {
  const pg = await before(false);
  await expect(migrate(pg, (n) => n <= '0065_w3_ground.sql')).rejects.toThrow(/axyon_rules does not exist.*bootstrap\.sql/s);
  expect((await pg.query(`select 1 from information_schema.columns where table_name = 'memberships' and column_name = 'expires_at'`)).rows).toEqual([]);
  await pg.exec('create role axyon_rules nologin');
  expect((await migrate(pg, (n) => n <= '0065_w3_ground.sql')).applied).toEqual(['0065_w3_ground.sql']);
}, 120_000);
