import { PGlite } from '@electric-sql/pglite';
import { afterAll, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * Plans and seats on a database that already holds companies, upgraded as production is: by the runner, as an
 * ordinary owner role. Each company gets one row of terms with no version, so nobody's price or limit changes,
 * and every table is still held to its policies.
 */
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;
let pg: PGlite;
afterAll(() => pg?.close());
const files = loadMigrations();
const NAME = files.find((f) => f.name.endsWith('_plans.sql'))!.name;

it('gives every company its terms, changes nobody’s limit, and leaves nothing open', async () => {
  pg = new PGlite();
  await pg.exec(`create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin;
                 create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; alter schema public owner to axyon_owner;`);
  const run = async (some: typeof files) => {
    await pg.exec(`set role axyon_owner`);
    try {
      return (await applyMigrations(asClient(pg), { files: some, log: () => undefined })).applied;
    } finally {
      await pg.exec(`reset role`);
    }
  };
  await run(files.filter((f) => f.name < NAME));
  for (const [n, plan, free] of [[1, 'growth', false], [2, 'enterprise', true], [3, 'starter', false]] as const) {
    await pg.exec(`
      insert into workspaces (id, name) values ('${id(1, n)}', 'W${n}');
      insert into subscriptions (id, workspace_id, plan, status, billing_email, no_charge) values ('${id(2, n)}', '${id(1, n)}', '${plan}', '${n === 3 ? 'past_due' : 'active'}', 'o${n}@example.org', ${free});
      insert into users (id, email, display_name) values ('${id(3, n)}', 'o${n}@example.org', 'Owner ${n}');
      insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${id(4, n)}', '${id(1, n)}', '${id(2, n)}', 'Company ${n} Ltd', '${id(3, n)}');
      insert into roles (id, company_id, name, is_system) values ('${id(5, n)}', '${id(4, n)}', 'Owner', true);
      insert into role_permissions (company_id, role_id, module, action) values ('${id(4, n)}', '${id(5, n)}', 'invoices', 'admin');
      insert into memberships (company_id, user_id, role_id) values ('${id(4, n)}', '${id(3, n)}', '${id(5, n)}');`);
  }
  const subscriptions = async () => (await pg.query(`select id, plan, status, billing_email, no_charge from subscriptions order by id`)).rows;
  const before = await subscriptions();
  expect(await run(files)).toContain(NAME);
  expect(await subscriptions()).toEqual(before);
  expect((await pg.query(`select company_id, seq, plan_code, plan_version, how, seats_agreed from subscription_terms order by company_id`)).rows).toEqual(
    [[1, 'growth'], [2, 'enterprise'], [3, 'starter']].map(([n, plan]) => ({ company_id: id(4, n as number), seq: 1, plan_code: plan, plan_version: null, how: 'upgrade', seats_agreed: null })));
  for (const n of [1, 2, 3]) {
    const r = await pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_app`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [id(4, n), id(3, n)]);
      return (await tx.query(`select app_seat_limit() as seats, app_seats_used() as used, company_is_closed() as closed`)).rows[0];
    });
    expect(r).toEqual({ seats: null, used: 1, closed: false });
  }
  const loose = await pg.query(`select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity`);
  expect(loose.rows).toEqual([]);
  expect(await run(files)).toEqual([]);
}, 90_000);
