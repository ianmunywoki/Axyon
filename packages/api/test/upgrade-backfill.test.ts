import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { LIMIT_KEYS } from '../src/services/limits.js';
import { SYSTEM_ROLES } from '../src/services/permissions.js';

/**
 * Upgrading a database that already holds companies, the way production is upgraded: migrations
 * 0001 to 0011 (main) applied by the migration runner as an ordinary owner role (no superuser, no
 * BYPASSRLS), companies made with main's three standard roles, then every later migration applied by
 * the runner as that same owner. Every company must end with exactly the roles and grants a company
 * made today gets (SYSTEM_ROLES), and every table must be held to its policies again (FORCE).
 */

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const MAIN_MODULES = ['invoices', 'clients', 'payments', 'reports', 'journals', 'settings', 'users', 'bills'];
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;
const W = (n: number) => id(1, n);
const S = (n: number) => id(2, n);
const U = (n: number) => id(3, n);
const C = (n: number) => id(4, n);

const open: PGlite[] = [];
afterAll(async () => {
  for (const db of open) await db.close();
});

async function as<T>(pg: PGlite, role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec('reset role');
  }
}

/** A company as main made it: Owner, Accountant and Viewer, with main's grants. */
function companyOnMain(n: number): string {
  const grants = SYSTEM_ROLES.filter((r) => ['Owner', 'Accountant', 'Viewer'].includes(r.name)).flatMap((r) =>
    r.grants.filter(([m]) => MAIN_MODULES.includes(m)).map(([m, a]) => `('${C(n)}', '${r.name}', '${m}', '${a}')`));
  return `
    insert into workspaces (id, name) values ('${W(n)}', 'Workspace ${n}');
    insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${S(n)}', '${W(n)}', 'business', 'active', 'owner${n}@example.org');
    insert into users (id, email, display_name) values ('${U(n)}', 'owner${n}@example.org', 'Owner ${n}');
    insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${C(n)}', '${W(n)}', '${S(n)}', 'Company ${n} Ltd', '${U(n)}');
    insert into roles (company_id, name, is_system) values ('${C(n)}', 'Owner', true), ('${C(n)}', 'Accountant', true), ('${C(n)}', 'Viewer', true);
    insert into role_permissions (company_id, role_id, module, action)
      select g.company_id::uuid, r.id, g.module, g.action
        from (values ${grants.join(', ')}) as g(company_id, role_name, module, action)
        join roles r on r.company_id = g.company_id::uuid and r.name = g.role_name;
    insert into memberships (company_id, user_id, role_id) select '${C(n)}', '${U(n)}', id from roles where company_id = '${C(n)}' and name = 'Owner';
  `;
}

const expected = (names: string[]) =>
  SYSTEM_ROLES.filter((r) => names.includes(r.name))
    .flatMap((r) => r.grants.map(([m, a]) => `${r.name} ${m}:${a}`))
    .sort();

describe('upgrading a database that already holds companies', () => {
  it('gives every company the roles and grants a new company gets, and leaves every table forced', async () => {
    const pg = new PGlite();
    open.push(pg);
    await pg.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
      create role axyon_portal nologin; create role axyon_portal_reader nologin; grant axyon_portal_reader to axyon_owner with inherit false, set true;
      alter schema public owner to axyon_owner;
    `);
    const files = loadMigrations();
    const onMain = files.filter((f) => f.name < '0012');
    expect(onMain.at(-1)!.name).toBe('0011_password_version.sql');
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: onMain, log: quiet }));

    // Two companies as main left them. The second already made its own role called "HR".
    await pg.exec(companyOnMain(1) + companyOnMain(2));
    await pg.exec(`
      insert into roles (company_id, name, is_system) values ('${C(2)}', 'HR', false);
      insert into role_permissions (company_id, role_id, module, action) select company_id, id, 'invoices', 'view' from roles where company_id = '${C(2)}' and name = 'HR';
    `);

    const result = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files, log: quiet }));
    expect(result.applied).toEqual(files.filter((f) => f.name >= '0012').map((f) => f.name));

    const grants = async (company: string, system: boolean) =>
      (await pg.query<{ g: string }>(
        `select r.name || ' ' || p.module || ':' || p.action as g from roles r join role_permissions p on p.role_id = r.id
          where r.company_id = $1 and r.is_system = $2 order by 1`, [company, system])).rows.map((r) => r.g);
    const roleNames = async (company: string) =>
      (await pg.query<{ name: string; is_system: boolean }>(`select name, is_system from roles where company_id = $1 order by name`, [company])).rows;

    // The first company: exactly SYSTEM_ROLES, every role and every grant.
    expect(await grants(C(1), true)).toEqual(expected(SYSTEM_ROLES.map((r) => r.name)));
    expect((await roleNames(C(1))).map((r) => r.name)).toEqual(SYSTEM_ROLES.map((r) => r.name).sort());
    // The second: the same, except that its own HR role is kept as it was and no system HR is made.
    expect(await grants(C(2), true)).toEqual(expected(SYSTEM_ROLES.map((r) => r.name).filter((n) => n !== 'HR')));
    expect((await roleNames(C(2))).find((r) => r.name === 'HR')).toEqual({ name: 'HR', is_system: false });
    expect(await grants(C(2), false)).toEqual(['HR invoices:view']);

    // The accounts the migrations add for existing companies.
    const { rows: accounts } = await pg.query<{ company_id: string; code: string }>(
      `select company_id, code from accounts where code in ('1035', '1540', '1545', '6330') order by company_id, code`);
    expect(accounts).toEqual([C(1), C(2)].flatMap((company_id) => ['1035', '1540', '1545', '6330'].map((code) => ({ company_id, code }))));

    // The ledger's sources: wave 1's twenty, and fx_revaluation from wave 2's shared ground (0030).
    const { rows: [sources] } = await pg.query<{ def: string }>(
      `select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'journal_entries_source_type_check'`);
    const agreed = ['invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal', 'credit_note', 'opening', 'petty_cash',
      'transfer', 'expense_claim', 'other_receipt', 'bank_charge', 'refund', 'credit_applied', 'stock', 'asset', 'depreciation', 'fx_revaluation'];
    expect([...sources!.def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual([...agreed].sort());

    // Stock (0028): the four accounts for goods, for every company already there.
    const { rows: goods } = await pg.query<{ n: number }>(`select count(*)::int as n from accounts where code in ('2005', '4050', '5050', '5060')`);
    expect(goods[0]!.n).toBe(8);

    // Every table is held to its policies again, the owner included. private_deployment has no
    // row-level security by design (see 0010: only the provisioner may touch it).
    const { rows: loose } = await pg.query<{ t: string }>(
      `select relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity order by 1`);
    expect(loose.map((r) => r.t)).toEqual([]);
    const { rows: noRls } = await pg.query<{ t: string }>(
      `select relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity and relname <> 'axyon_schema_migrations' order by 1`);
    expect(noRls.map((r) => r.t)).toEqual(['private_deployment']);
    await as(pg, 'axyon_owner', async () => {
      for (const t of ['companies', 'roles', 'role_permissions', 'accounts']) {
        expect((await pg.query<{ n: number }>(`select count(*)::int as n from ${t}`)).rows[0]!.n, t).toBe(0);
      }
    });
  }, 60_000);

  /**
   * Wave 1 as production meets it: a database already at 0024, with companies whose standard roles
   * are 0024's, then 0025 to 0029 one at a time. Three of the five give grants to the standard
   * roles (0027 banking, 0028 stock and purchase orders, 0029 assets): each must add only its own
   * and take nothing an earlier one gave, and the end must be exactly SYSTEM_ROLES.
   *
   * Then 0029a (23 Dec 2026, AP-017), the controls migration that runs between wave 1 and wave 2:
   * it gives the standard Accountant `payroll:view` and nothing else to anyone, carries each
   * company's own petty cash limit into the co-signed approval limits, and sets the limit keys.
   */
  it('takes a database at 0024 through 0025 to 0029a one at a time: each adds only its own grants, none removes any, and the end is exactly SYSTEM_ROLES', async () => {
    const pg = new PGlite();
    open.push(pg);
    await pg.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
      create role axyon_portal nologin; create role axyon_portal_reader nologin; grant axyon_portal_reader to axyon_owner with inherit false, set true;
      alter schema public owner to axyon_owner;
    `);
    const files = loadMigrations();
    const before = files.filter((f) => f.name < '0025');
    const wave1 = files.filter((f) => f.name >= '0025' && f.name < '0030');
    expect(before.at(-1)!.name).toBe('0024_roles_access.sql');
    const numberOf = (name: string) => name.slice(0, name.indexOf('_'));
    expect(wave1.map((f) => numberOf(f.name))).toEqual(['0025', '0026', '0027', '0028', '0029', '0029a']);
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: before, log: quiet }));

    // Companies as 0024 left them: every standard role but the Storekeeper, with no grant in the areas wave 1 adds.
    // 0024 had also taken payroll away from the Accountant: 0029a gives the view back.
    const NEW_AREAS: Record<string, string[]> = { '0027': ['banking'], '0028': ['inventory', 'purchasing'], '0029': ['assets'], '0029a': ['payroll'] };
    const newAreas = Object.entries(NEW_AREAS).filter(([number]) => number !== '0029a').flatMap(([, areas]) => areas);
    // The help desk and its Support agent (0044), and seeing statement lines (0044a), recording payouts (0046) and documents (0050), come later still (below).
    const beforeDesk = SYSTEM_ROLES.filter((r) => r.name !== 'Support agent').map((r) => ({ name: r.name, grants: r.grants.filter(([m]) => m !== 'desk' && m !== 'statements' && m !== 'documents' && m !== 'payouts' && m !== 'portal') }));
    const at0024 = beforeDesk.filter((r) => r.name !== 'Storekeeper').map((r) => ({
      name: r.name, grants: r.grants.filter(([m]) => !newAreas.includes(m) && !(r.name === 'Accountant' && m === 'payroll')),
    }));
    const wave1Roles = (without: string[] = []) => beforeDesk.filter((r) => !without.includes(r.name)).flatMap((r) => r.grants.map(([m, a]) => `${r.name} ${m}:${a}`)).sort();
    const company = (n: number) => `
      insert into workspaces (id, name) values ('${W(n)}', 'Workspace ${n}');
      insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${S(n)}', '${W(n)}', 'business', 'active', 'owner${n}@example.org');
      insert into users (id, email, display_name) values ('${U(n)}', 'owner${n}@example.org', 'Owner ${n}');
      insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${C(n)}', '${W(n)}', '${S(n)}', 'Company ${n} Ltd', '${U(n)}');
      insert into roles (company_id, name, is_system) values ${at0024.map((r) => `('${C(n)}', '${r.name}', true)`).join(', ')};
      insert into role_permissions (company_id, role_id, module, action)
        select g.company_id::uuid, r.id, g.module, g.action
          from (values ${at0024.flatMap((r) => r.grants.map(([m, a]) => `('${C(n)}', '${r.name}', '${m}', '${a}')`)).join(', ')}) as g(company_id, role_name, module, action)
          join roles r on r.company_id = g.company_id::uuid and r.name = g.role_name;
      insert into memberships (company_id, user_id, role_id) select '${C(n)}', '${U(n)}', id from roles where company_id = '${C(n)}' and name = 'Owner';
    `;
    await pg.exec(company(1) + company(2));
    // The second company's owner took reports away from the Viewer, and made a role of their own called "Storekeeper".
    await pg.exec(`
      delete from role_permissions where company_id = '${C(2)}' and module = 'reports' and role_id = (select id from roles where company_id = '${C(2)}' and name = 'Viewer');
      insert into roles (company_id, name, is_system) values ('${C(2)}', 'Storekeeper', false);
      insert into role_permissions (company_id, role_id, module, action) select company_id, id, 'bills', 'view' from roles where company_id = '${C(2)}' and name = 'Storekeeper';
    `);

    const grants = async (n: number) =>
      (await pg.query<{ g: string }>(
        `select (case when r.is_system then '' else 'own ' end) || r.name || ' ' || p.module || ':' || p.action as g
           from roles r join role_permissions p on p.role_id = r.id where r.company_id = $1 order by 1`, [C(n)])).rows.map((r) => r.g);
    let held = [await grants(1), await grants(2)];
    expect(held[0]).toEqual(at0024.flatMap((r) => r.grants.map(([m, a]) => `${r.name} ${m}:${a}`)).sort());
    expect(held[0]!.filter((g) => g.startsWith('Accountant payroll:'))).toEqual([]);

    // Petty cash as 0015 kept it: the first company's owner had set its own limit (KES 12,000); the
    // second never changed Axyon's KES 5,000 and so has no row.
    await pg.exec(`insert into petty_cash_policy (company_id, approval_threshold_minor, updated_by, updated_at) values ('${C(1)}', 1200000, '${U(1)}', '2026-11-03T09:00:00Z')`);

    for (const file of wave1) {
      const result = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name <= file.name), log: quiet }));
      expect(result.applied).toEqual([file.name]);
      const now = [await grants(1), await grants(2)];
      const areas = NEW_AREAS[numberOf(file.name)] ?? [];
      for (const n of [0, 1]) {
        // Nothing an earlier migration (or the owner) gave is gone...
        expect(held[n]!.filter((g) => !now[n]!.includes(g)), `${file.name} removed grants`).toEqual([]);
        // ...and what was added is in this migration's own areas, on standard roles only.
        const added = now[n]!.filter((g) => !held[n]!.includes(g));
        expect(added.filter((g) => g.startsWith('own ') || !areas.includes(g.split(' ').at(-1)!.split(':')[0]!)), `${file.name} added grants outside its areas`).toEqual([]);
        expect(added.length > 0, `${file.name} adds grants`).toBe(areas.length > 0);
        // 0029a: the view, for the standard Accountant, and not one grant more (no hr, no export).
        if (numberOf(file.name) === '0029a') expect(added).toEqual(['Accountant payroll:view']);
      }
      held = now;
    }

    // Running it on a company whose Accountant already had the view adds no second row (insert only).
    const { rows: views } = await pg.query<{ n: number }>(
      `select count(*)::int as n from role_permissions p join roles r on r.id = p.role_id where r.name = 'Accountant' and p.module = 'payroll' and p.action = 'view' group by r.company_id`);
    expect(views.map((v) => v.n)).toEqual([1, 1]);

    // Petty cash: the first company's own amount is now its co-signed limit, as it stood. The second
    // never set one: it has no row, and so keeps Axyon's KES 5,000 (test/ledger-guard.test.ts reads
    // both as the database's guard does, and an amount above the most a limit can be).
    const { rows: carried } = await pg.query<{ company_id: string; key: string; amount: string; updated: string }>(
      `select company_id, key, amount_minor::text as amount, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD') as updated from approval_limits order by company_id`);
    expect(carried).toEqual([{ company_id: C(1), key: 'petty_cash', amount: '1200000', updated: '2026-11-03' }]);
    // The old table keeps what each company had, and the app's role can no longer write it.
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from petty_cash_policy`)).rows[0]!.n).toBe(1);
    const { rows: rights } = await pg.query<{ p: string }>(
      `select privilege_type as p from information_schema.role_table_grants where table_name = 'petty_cash_policy' and grantee = 'axyon_app'
       union select privilege_type from information_schema.role_column_grants where table_name = 'petty_cash_policy' and grantee = 'axyon_app' order by 1`);
    expect(rights.map((r) => r.p)).toEqual(['SELECT']);

    // The first company: exactly what wave 1 and 0029a give, role for role and grant for grant.
    expect(held[0]).toEqual(wave1Roles());
    // The second: the same, but the Viewer still has no reports, and its own Storekeeper is untouched (no standard one is made beside it).
    expect(held[1]).toEqual([
      ...wave1Roles(['Storekeeper']).filter((g) => !g.startsWith('Viewer reports:')),
      'own Storekeeper bills:view',
    ].sort());
    const { rows: keepers } = await pg.query<{ company_id: string; is_system: boolean }>(`select company_id, is_system from roles where name = 'Storekeeper' order by company_id`);
    expect(keepers).toEqual([{ company_id: C(1), is_system: true }, { company_id: C(2), is_system: false }]);

    // The two checks more than one of the five re-states end as agreed.
    const def = async (name: string) =>
      [...(await pg.query<{ def: string }>(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = $1`, [name])).rows[0]!.def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
    // 0029a owns the limit keys from here on: wave 1's three, petty cash, and three reserved for wave 2.
    const keys = ['asset_capitalisation', 'bank_charge_kept', 'fx_writeoff', 'journal', 'petty_cash', 'purchase_order', 'stock_adjustment'];
    expect(await def('approval_limits_key_check')).toEqual(keys);
    expect(await def('approval_limit_changes_key_check')).toEqual(keys);
    expect([...LIMIT_KEYS].sort()).toEqual(keys);
    expect(await def('journal_entries_source_type_check')).toHaveLength(20);

    // Wave 2's shared ground (0030) gives and takes no grant, leaves the limits alone, and adds one ledger source.
    const ground = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0031'), log: quiet }));
    expect(ground.applied).toEqual(['0030_w2_ground.sql']);
    expect([await grants(1), await grants(2)]).toEqual(held);
    expect(await def('approval_limits_key_check')).toEqual(keys);
    const sources = await def('journal_entries_source_type_check');
    expect(sources).toHaveLength(21);
    expect(sources).toContain('fx_revaluation');

    // The help desk (0044): the Support agent and the desk grants, nothing taken, and the end is exactly
    // SYSTEM_ROLES. Whatever comes between is applied first. The second company has its own "support agent".
    await pg.exec(`
      insert into roles (company_id, name, is_system) values ('${C(2)}', 'support agent', false);
      insert into role_permissions (company_id, role_id, module, action) select company_id, id, 'clients', 'view' from roles where company_id = '${C(2)}' and name = 'support agent';
    `);
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0044'), log: quiet }));
    held = [await grants(1), await grants(2)];
    const desk = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0044a'), log: quiet }));
    expect(desk.applied).toEqual(['0044_desk_tickets.sql']);
    const withDesk = [await grants(1), await grants(2)];
    for (const n of [0, 1]) {
      expect(held[n]!.filter((g) => !withDesk[n]!.includes(g))).toEqual([]);
      const added = withDesk[n]!.filter((g) => !held[n]!.includes(g));
      expect(added.sort()).toEqual([
        ...['admin', 'approve', 'create', 'delete', 'edit', 'export', 'view'].map((a) => `Owner desk:${a}`), 'Project manager desk:view',
        // Its own role of that name is kept as it was, and no standard one is made beside it.
        ...(n === 0 ? ['Support agent clients:view', 'Support agent desk:create', 'Support agent desk:edit', 'Support agent desk:view'] : []),
      ].sort());
    }

    // Seeing statement lines (0044a, AP-025) goes to the Owner and the Accountant alone, and takes nothing.
    const lines = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0045'), log: quiet }));
    expect(lines.applied).toEqual(['0044a_statements.sql']);
    const withLines = [await grants(1), await grants(2)];
    for (const n of [0, 1]) {
      expect(withDesk[n]!.filter((g) => !withLines[n]!.includes(g))).toEqual([]);
      expect(withLines[n]!.filter((g) => !withDesk[n]!.includes(g)).sort()).toEqual(['Accountant statements:view', ...['admin', 'approve', 'create', 'delete', 'edit', 'export', 'view'].map((a) => `Owner statements:${a}`)]);
    }
    expect(withLines[0]).toEqual(expected(SYSTEM_ROLES.map((r) => r.name)).filter((g) => !g.includes(' documents:') && !g.includes(' payouts:') && !g.includes(' portal:')));

    // Recording a payout by hand (0046): Owner, and every role that held banking:edit with payments:view, a
    // company's own included. That one grant, nothing taken, and nobody who had only half of it.
    await pg.exec(['Clerk banking:edit payments:view', 'Everything banking:admin payments:admin', 'Half banking:edit', 'Other half payments:view banking:view banking:approve'].map((r) => {
      const at = r.search(/ (banking|payments):/);
      return `insert into roles (company_id, name, is_system) values ('${C(2)}', '${r.slice(0, at)}', false);` + r.slice(at + 1).split(' ').map((g) =>
        `insert into role_permissions (company_id, role_id, module, action) select company_id, id, '${g.split(':')[0]}', '${g.split(':')[1]}' from roles where company_id = '${C(2)}' and name = '${r.slice(0, at)}';`).join('');
    }).join(''));
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0046'), log: quiet }));
    held = [await grants(1), await grants(2)];
    expect((await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0047'), log: quiet }))).applied).toEqual(['0046_settlements.sql']);
    const withPayouts = [await grants(1), await grants(2)];
    for (const n of [0, 1]) {
      expect(held[n]!.filter((g) => !withPayouts[n]!.includes(g))).toEqual([]);
      expect(withPayouts[n]!.filter((g) => !held[n]!.includes(g)).sort()).toEqual([
        'Accountant payouts:create', ...['admin', 'approve', 'create', 'delete', 'edit', 'export', 'view'].map((a) => `Owner payouts:${a}`),
        ...(n === 1 ? ['own Clerk payouts:create', 'own Everything payouts:create'] : [])].sort());
    }

    // Documents (0050): exactly its own grants on the standard roles, and nothing taken.
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0050'), log: quiet }));
    held = [await grants(1), await grants(2)];
    const documents = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0051'), log: quiet }));
    expect(documents.applied).toEqual(['0050_documents.sql']);
    const withDocuments = [await grants(1), await grants(2)];
    for (const n of [0, 1]) {
      expect(held[n]!.filter((g) => !withDocuments[n]!.includes(g))).toEqual([]);
      const theirs = expected(SYSTEM_ROLES.map((r) => r.name)).filter((g) => g.includes(' documents:') && (n === 0 || !g.startsWith('Support agent')));
      expect(withDocuments[n]!.filter((g) => !held[n]!.includes(g))).toEqual(theirs);
    }
    expect(withDocuments[0]).toEqual(expected(SYSTEM_ROLES.map((r) => r.name)).filter((g) => !g.includes(' portal:')));

    // The client portal: its own grants on the standard roles, nothing taken, and the end is SYSTEM_ROLES.
    const portal = files.find((f) => f.name.endsWith('_portal_identity.sql'))!.name;
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < portal), log: quiet }));
    held = [await grants(1), await grants(2)];
    expect((await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name <= portal), log: quiet }))).applied).toEqual([portal]);
    const withPortal = [await grants(1), await grants(2)];
    for (const n of [0, 1]) {
      expect(held[n]!.filter((g) => !withPortal[n]!.includes(g))).toEqual([]);
      expect(withPortal[n]!.filter((g) => !held[n]!.includes(g))).toEqual(expected(SYSTEM_ROLES.map((r) => r.name)).filter((g) => g.includes(' portal:') && (n === 0 || !g.startsWith('Support agent'))));
    }
    expect(withPortal[0]).toEqual(expected(SYSTEM_ROLES.map((r) => r.name)));

    // Every account the five add, for both companies; and every table forced again.
    const { rows: accounts } = await pg.query<{ code: string; n: number }>(
      `select code, count(*)::int as n from accounts where code in ('2127', '2030', '4590', '2005', '4050', '5050', '5060', '1540', '1545') group by code order by code`);
    expect(accounts).toEqual(['1540', '1545', '2005', '2030', '2127', '4050', '4590', '5050', '5060'].map((code) => ({ code, n: 2 })));
    const { rows: loose } = await pg.query<{ t: string }>(
      `select relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity order by 1`);
    expect(loose.map((r) => r.t)).toEqual([]);
  }, 60_000);

  /**
   * 0030, 0031 and 0044 merged before 0029a did, so a database can hold them and not 0029a. The runner
   * applies 0029a there (migrator.ts, MAY_FOLLOW), and the schema ends the same as in file order.
   */
  it('applies 0029a on a database that already has 0030, 0031 and 0044, to the same end as in order', async () => {
    const shape = async (pg: PGlite) => {
      const q = async (sql: string) => (await pg.query<{ v: string }>(sql)).rows.map((r) => r.v);
      return {
        constraints: await q(`select conname || ' ' || pg_get_constraintdef(oid) as v from pg_constraint
                               where conname in ('approval_limits_key_check', 'approval_limit_changes_key_check', 'journal_entries_source_type_check') order by 1`),
        triggers: await q(`select c.relname || '.' || t.tgname as v from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
                            where n.nspname = 'public' and not t.tgisinternal order by 1`),
        functions: await q(`select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' || md5(p.prosrc) as v from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                             where n.nspname = 'public' order by 1`),
        grants: await q(`select table_name || ' ' || privilege_type || coalesce(' ' || column_name, '') as v from (
                           select table_name, privilege_type, null as column_name from information_schema.role_table_grants where grantee = 'axyon_app' and table_schema = 'public'
                           union all select table_name, privilege_type, column_name from information_schema.role_column_grants where grantee = 'axyon_app' and table_schema = 'public') g order by 1`),
        applied: await q(`select name as v from axyon_schema_migrations order by 1`),
      };
    };
    const fresh = async () => {
      const pg = new PGlite();
      open.push(pg);
      await pg.exec(`
        create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
        create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
        create role axyon_portal nologin; create role axyon_portal_reader nologin; grant axyon_portal_reader to axyon_owner with inherit false, set true;
        alter schema public owner to axyon_owner;
      `);
      return pg;
    };
    const files = loadMigrations().filter((f) => f.name < '0044a');
    expect(files.at(-1)!.name).toBe('0044_desk_tickets.sql');
    const inOrder = await fresh();
    await as(inOrder, 'axyon_owner', () => applyMigrations(asClient(inOrder), { files, log: quiet }));

    const late = await fresh();
    await as(late, 'axyon_owner', () => applyMigrations(asClient(late), { files: files.filter((f) => f.name !== '0029a_ledger_guard.sql'), log: quiet }));
    await late.exec(companyOnMain(1));
    await late.exec(`insert into petty_cash_policy (company_id, approval_threshold_minor, updated_by) select id, 1200000, owner_user_id from companies`);
    const result = await as(late, 'axyon_owner', () => applyMigrations(asClient(late), { files, log: quiet }));
    expect(result.applied).toEqual(['0029a_ledger_guard.sql']);
    expect(await shape(late)).toEqual(await shape(inOrder));
    // The company that was there got what 0029a gives: the Accountant's view of pay runs, and its own petty cash limit.
    const { rows } = await late.query<{ view: number; limit: string }>(
      `select (select count(*)::int from role_permissions p join roles r on r.id = p.role_id where r.name = 'Accountant' and p.module = 'payroll' and p.action = 'view') as view,
              (select amount_minor::text from approval_limits where key = 'petty_cash') as limit`);
    expect(rows[0]).toEqual({ view: 1, limit: '1200000' });
    // A second run applies nothing, and the API may serve.
    expect((await as(late, 'axyon_owner', () => applyMigrations(asClient(late), { files, log: quiet }))).applied).toEqual([]);
  }, 120_000);
});
