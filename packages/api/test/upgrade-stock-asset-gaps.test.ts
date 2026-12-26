import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * Migration 0063 on a database that already holds companies, the way production is upgraded: by the
 * migration runner as an ordinary owner role (no superuser, no BYPASSRLS). Every company gets the new
 * equity account and the print settings' starting values; nothing else about it changes.
 */
const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;
let pg: PGlite;
afterAll(() => pg?.close());

const company = (n: number) => `
  insert into workspaces (id, name) values ('${id(1, n)}', 'Workspace ${n}');
  insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${id(2, n)}', '${id(1, n)}', 'business', 'active', 'owner${n}@example.org');
  insert into users (id, email, display_name) values ('${id(3, n)}', 'owner${n}@example.org', 'Owner ${n}');
  insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${id(4, n)}', '${id(1, n)}', '${id(2, n)}', 'Company ${n} Ltd', '${id(3, n)}');
  insert into roles (id, company_id, name, is_system) values ('${id(5, n)}', '${id(4, n)}', 'Owner', true);
  insert into accounts (company_id, code, name, type, statement_line) values ('${id(4, n)}', '3000', 'Share capital', 'equity', 'Share capital');
  insert into stock_settings (company_id, enabled, updated_by) values ('${id(4, n)}', ${n === 1}, '${id(3, n)}');
`;

describe('0063 over companies already there', () => {
  it('adds the account to each, sets what invoices print, and leaves every table held to its policies', async () => {
    pg = new PGlite();
    await pg.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; create role axyon_reports nologin;
      alter schema public owner to axyon_owner;
    `);
    const run = async (files: ReturnType<typeof loadMigrations>) => {
      await pg.exec(`set role axyon_owner`);
      try {
        return (await applyMigrations(asClient(pg), { files, log: quiet })).applied;
      } finally {
        await pg.exec(`reset role`);
      }
    };
    const files = loadMigrations().filter((f) => f.name <= '0063_stock_asset_gaps.sql');
    await run(files.filter((f) => f.name < '0063'));
    // The second already has an account under that code: it is left as it is.
    await pg.exec(company(1) + company(2) + `insert into accounts (company_id, code, name, type, statement_line) values ('${id(4, 2)}', '3050', 'Their own', 'equity', 'Share capital');`);
    expect(await run(files)).toEqual(['0063_stock_asset_gaps.sql']);
    expect((await pg.query(`select company_id, code, name, type, statement_line from accounts order by company_id, code`)).rows).toEqual([
      { company_id: id(4, 1), code: '3000', name: 'Share capital', type: 'equity', statement_line: 'Share capital' },
      { company_id: id(4, 1), code: '3050', name: 'Capital introduced by the owners', type: 'equity', statement_line: 'Capital introduced' },
      { company_id: id(4, 2), code: '3000', name: 'Share capital', type: 'equity', statement_line: 'Share capital' },
      { company_id: id(4, 2), code: '3050', name: 'Their own', type: 'equity', statement_line: 'Share capital' },
    ]);
    expect((await pg.query(`select enabled, allow_negative, invoice_serials, invoice_location from stock_settings order by company_id`)).rows).toEqual([
      { enabled: true, allow_negative: false, invoice_serials: true, invoice_location: false }, { enabled: false, allow_negative: false, invoice_serials: true, invoice_location: false },
    ]);
    const loose = await pg.query(`select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity`);
    expect(loose.rows).toEqual([]);
    expect((await pg.query(`select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname in ('invoice_trips', 'asset_additions') and c.relrowsecurity and c.relforcerowsecurity`)).rows).toEqual([{ n: 2 }]);
    expect(await run(files)).toEqual([]);
  }, 60_000);
});
