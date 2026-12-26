import { PGlite } from '@electric-sql/pglite';
import { afterAll, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { SYSTEM_ROLES } from '../src/services/permissions.js';

/**
 * The upgrade to 0066, the way production is upgraded: by the runner, as an ordinary owner role. Standard
 * roles gain what the new area gives them and nothing else; a role a company made itself gains nothing,
 * whatever it is called; and nothing that was there is changed.
 */
const open: PGlite[] = [];
afterAll(async () => { for (const db of open) await db.close(); });
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;

it('gives the new area to standard roles alone, and touches nothing else', async () => {
  const pg = new PGlite();
  open.push(pg);
  await pg.exec(`create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    ${['app', 'auth', 'provisioner', 'public', 'worker', 'rules'].map((r) => `create role axyon_${r} nologin;`).join(' ')} alter schema public owner to axyon_owner;`);
  const client: MigrationClient = { query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) };
  const migrate = async (which: (name: string) => boolean) => {
    await pg.exec('set role axyon_owner');
    try { return await applyMigrations(client, { files: loadMigrations().filter((f) => which(f.name)), log: () => undefined }); } finally { await pg.exec('reset role'); }
  };
  await migrate((n) => n < '0066');

  for (const c of [1, 2]) {
    const [company, owner] = [id(4, c), id(10 + c, 0)];
    await pg.query(`insert into users (id, email, display_name) values ($1, $2, 'Owner')`, [owner, `owner${c}@old.example`]);
    await pg.query(`insert into workspaces (id, name) values ($1, 'W')`, [id(1, c)]);
    await pg.query(`insert into subscriptions (id, workspace_id, plan, status, billing_email) values ($1, $2, 'business', 'active', 'a@old.example')`, [id(2, c), id(1, c)]);
    await pg.query(`insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ($1, $2, $3, 'Old Ltd', $4)`, [company, id(1, c), id(2, c), owner]);
    // In the second company the Accountant's role is one of its own by that name, and another holds nearly everything.
    const roles = SYSTEM_ROLES.map((r) => ({ name: r.name, system: !(c === 2 && r.name === 'Accountant'), grants: r.grants.filter(([m, a]) => m !== 'automation' && !(m === 'pettycash' && a === 'admin')) }));
    if (c === 2) roles.push({ name: 'General manager', system: false, grants: SYSTEM_ROLES.find((r) => r.name === 'Owner')!.grants.filter(([m, a]) => m !== 'automation' && !(m === 'pettycash' && a === 'admin')) });
    for (const [n, r] of roles.entries()) {
      await pg.query(`insert into roles (id, company_id, name, is_system) values ($1, $2, $3, $4)`, [id(20 + c, n), company, r.name, r.system]);
      for (const [m, a] of r.grants) await pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [company, id(20 + c, n), m, a]);
    }
    await pg.query(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [company, owner, id(20 + c, 0)]);
  }
  const grants = async (sure: string) => (await pg.query<{ g: string }>(`select r.company_id || ' ' || r.name || ' ' || p.module || ':' || p.action || ' ' || p.scope as g from role_permissions p join roles r on r.id = p.role_id where ${sure} order by 1`)).rows.map((r) => r.g);
  const rest = async () => (await pg.query(`select (select jsonb_agg(to_jsonb(r) order by r.id) from roles r) as roles, (select jsonb_agg(to_jsonb(m) order by m.company_id, m.user_id) from memberships m) as members, (select jsonb_agg(to_jsonb(c) order by c.id) from companies c) as companies`)).rows;
  const [was, wasRest] = [await grants('true'), await rest()];

  expect((await migrate((n) => n <= '0066z')).applied).toEqual(['0066_rules.sql']);

  expect(await grants(`p.module <> 'automation'`)).toEqual(was);
  expect(await rest()).toEqual(wasRest);
  const wanted = [1, 2].flatMap((c) => SYSTEM_ROLES.filter((r) => !(c === 2 && r.name === 'Accountant')).flatMap((r) => r.grants.filter(([m]) => m === 'automation').map(([m, a]) => `${id(4, c)} ${r.name} ${m}:${a} all`)));
  expect(await grants(`p.module = 'automation'`)).toEqual(wanted.sort());
  expect((await pg.query(`select 1 from pg_class where relname in ('roles', 'role_permissions') and not (relrowsecurity and relforcerowsecurity)`)).rows).toEqual([]);
  for (const t of ['automation_rules', 'automation_rule_versions', 'automation_events', 'automation_runs', 'automation_settings']) expect((await pg.query(`select 1 from ${t}`)).rows, t).toEqual([]);

  // Taken out for good, as docs/DEPLOY.md says: people's rights stay as they are, and work goes on.
  await pg.exec('drop owned by axyon_rules; drop role axyon_rules');
  await pg.exec('begin; set local role axyon_app');
  await pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [id(4, 1), id(11, 0)]);
  expect((await pg.query(`select app_can('automation', 'create') as can, app_is_company_owner() as owner`)).rows).toEqual([{ can: true, owner: true }]);
  await pg.query(`insert into audit_log (company_id, actor_id, action, target_type, target_id) values ($1, $2, 'x', 'x', 'x')`, [id(4, 1), id(11, 0)]);
  await pg.exec('commit');
}, 120_000);
