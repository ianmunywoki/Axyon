import { PGlite } from '@electric-sql/pglite';
import { afterAll, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { ACTIONS, MODULES, SYSTEM_ROLES } from '../src/services/permissions.js';

/**
 * The upgrade to AI agents, the way production is upgraded: by the runner, as an ordinary owner role. Every
 * person's every answer is the same after it, no row changes, and what can't be upgraded says why.
 */
const quiet = () => undefined;
const open: PGlite[] = [];
afterAll(async () => { for (const db of open) await db.close(); });
/** This part's own migration, by what it is called: its number may move when it is merged. */
const MINE = loadMigrations().find((f) => f.name.endsWith('_agents.sql'))!.name;
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });

async function migrate(pg: PGlite, which: (name: string) => boolean) {
  await pg.exec('set role axyon_owner');
  try {
    return await applyMigrations(asClient(pg), { files: loadMigrations().filter((f) => which(f.name)), log: quiet });
  } finally {
    await pg.exec('reset role');
  }
}
async function before(withRole = true) {
  const pg = new PGlite();
  open.push(pg);
  await pg.exec(`create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
    create role axyon_rules nologin; ${withRole ? 'create role axyon_agent nologin;' : ''} alter schema public owner to axyon_owner;`);
  await migrate(pg, (n) => n < MINE);
  return pg;
}
/** Two companies: a person in each standard role, one who left, and one whose role holds every action. */
async function fill(pg: PGlite) {
  const q = (sql: string, params: unknown[] = []) => pg.query(sql, params);
  const people: { company: string; user: string }[] = [];
  for (const c of [1, 2]) {
    const [company, owner] = [id(4, c), id(10 + c, 0)];
    await q(`insert into users (id, email, display_name) values ($1, $2, 'Owner')`, [owner, `owner${c}@old.example`]);
    await q(`insert into workspaces (id, name) values ($1, 'W')`, [id(1, c)]);
    await q(`insert into subscriptions (id, workspace_id, plan, status, billing_email) values ($1, $2, 'business', 'active', 'a@old.example')`, [id(2, c), id(1, c)]);
    await q(`insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ($1, $2, $3, 'Old Ltd', $4)`, [company, id(1, c), id(2, c), owner]);
    const roles = [...SYSTEM_ROLES.map((r) => ({ name: r.name, grants: r.grants.filter(([m]) => m !== 'agents') })), { name: 'Everything', grants: MODULES.filter((m) => m !== 'agents').flatMap((m) => ACTIONS.filter((a) => !(m === 'pettycash' && a === 'admin')).map((a) => [m, a] as const)) }];
    for (const [n, r] of roles.entries()) {
      const role = id(20 + c, n);
      await q(`insert into roles (id, company_id, name, is_system) values ($1, $2, $3, $4)`, [role, company, r.name, n < SYSTEM_ROLES.length]);
      for (const [m, a] of r.grants) await q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [company, role, m, a]);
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
    for (const company of [id(4, 1), id(4, 2)]) {
      await pg.exec('begin; set local role axyon_app');
      await pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [company, p.user]);
      const { rows } = await pg.query<Record<string, unknown>>(
        `select m.m || ':' || a.a as grant, app_can(m.m, a.a) as can, app_user_can(m.m, a.a) as user_can, member_can(app_company_id(), app_user_id(), m.m, a.a) as asked,
                app_is_company_owner() as owner, app_is_member() as member, app_is_brand_keeper(app_company_id()) as brand
           from unnest($1::text[]) m(m) cross join unnest($2::text[]) a(a)`, [MODULES.filter((m) => m !== 'agents'), ACTIONS as unknown as string[]]);
      await pg.exec('rollback');
      out.push(...rows.map((r) => ({ company, user: p.user, ...r })));
    }
  }
  return out;
}

it('gives every person the answers they had, and changes no row', async () => {
  const pg = await before();
  const people = await fill(pg);
  const rows = async () => (await pg.query(`select (select jsonb_agg(to_jsonb(r) - 'for_agents' order by r.id) from roles r) as roles, (select jsonb_agg(to_jsonb(p) order by p.role_id, p.module, p.action) from role_permissions p where p.module <> 'agents') as grants,
    (select jsonb_agg(to_jsonb(m) order by m.company_id, m.user_id) from memberships m) as memberships, (select jsonb_agg(to_jsonb(u) order by u.id) from users u) as users`)).rows;
  const [was, wereRows] = [await answers(pg, people), await rows()];
  expect(was.filter((r) => r.can).length).toBeGreaterThan(300);
  expect((await migrate(pg, (n) => n <= MINE)).applied).toEqual([MINE]);
  expect(await answers(pg, people)).toEqual(was);
  // The new area comes to the standard roles as they are set up today (upgrade-backfill.test.ts), and to no other.
  expect((await pg.query(`select distinct r.name, p.action from role_permissions p join roles r on r.id = p.role_id where p.module = 'agents' and r.name <> 'Owner'`)).rows).toEqual([{ name: 'Accountant', action: 'view' }]);
  expect(await rows()).toEqual(wereRows);
  // Taken out for good, as docs/DEPLOY.md says: nobody's answers change.
  await pg.exec('drop owned by axyon_agent; drop role axyon_agent');
  expect(await answers(pg, people)).toEqual(was);
}, 180_000);

it('stops, changing nothing, without the agents’ role, and says what to run', async () => {
  const pg = await before(false);
  await expect(migrate(pg, (n) => n <= MINE)).rejects.toThrow(/axyon_agent does not exist.*bootstrap\.sql/s);
  expect((await pg.query(`select 1 from pg_trigger where tgname = 'no_agent_writes'`)).rows).toEqual([]);
  await pg.exec('create role axyon_agent nologin');
  // Nor with somebody in it who can't be told from an agent.
  for (const [email, isAgent] of [['p@agents.invalid', false], ['p@old.example', true]] as const) {
    await pg.query(`insert into users (id, email, display_name, is_agent) values ($1, $2, 'X', $3)`, [id(9, 9), email, isAgent]);
    await expect(migrate(pg, (n) => n <= MINE)).rejects.toThrow(/marked as an AI agent with an ordinary address/);
    await pg.query(`delete from users where id = $1`, [id(9, 9)]);
  }
  expect((await migrate(pg, (n) => n <= MINE)).applied).toEqual([MINE]);
}, 180_000);
