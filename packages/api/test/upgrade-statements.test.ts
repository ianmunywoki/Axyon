import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * Migration 0044a the way production is upgraded: by the migration runner, as an ordinary owner role
 * (no superuser, no BYPASSRLS), over a company that already has its money accounts and roles. It adds
 * its five tables and one grant (statements:view, for the Owner and the Accountant alone), and changes
 * nothing that was there: no money account, no function of another part.
 */
const made = new Map<number, string>();
const id = (n: number) => made.get(n) ?? made.set(n, randomUUID()).get(n)!;
const pg = new PGlite();
afterAll(() => pg.close());

const NEW = ['statement_import_rows', 'statement_imports', 'statement_line_seen', 'statement_lines', 'statement_profiles'];
const state = async () => ({
  grants: (await pg.query(`select role_id, module, action, scope from role_permissions order by 1, 2, 3, 4`)).rows,
  accounts: (await pg.query(`select * from money_accounts order by id`)).rows,
  functions: (await pg.query(`select p.oid::regprocedure::text as f, md5(p.prosrc) as body from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                               where n.nspname = 'public' and p.proname !~ 'statement' order by 1`)).rows,
  tables: (await pg.query<{ t: string }>(`select relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and relkind = 'r' order by 1`)).rows.map((r) => r.t),
});

describe('0044a: statements, added by an ordinary owner', () => {
  it('adds five tables, forced, and changes nothing else', async () => {
    await pg.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; create role axyon_reports nologin;
      alter schema public owner to axyon_owner;
    `);
    const client: MigrationClient = { query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) };
    const files = loadMigrations().filter((f) => f.name <= '0044a_statements.sql');
    expect(files.at(-1)!.name).toBe('0044a_statements.sql');
    const migrate = async (f: typeof files) => {
      await pg.exec('set role axyon_owner');
      try {
        return await applyMigrations(client, { files: f, log: () => undefined });
      } finally {
        await pg.exec('reset role');
      }
    };
    await migrate(files.slice(0, -1));
    await pg.exec(`
      insert into workspaces (id, name) values ('${id(1)}', 'W');
      insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${id(2)}', '${id(1)}', 'business', 'active', 'o@example.org');
      insert into users (id, email, display_name) values ('${id(3)}', 'o@example.org', 'Owner');
      insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${id(4)}', '${id(1)}', '${id(2)}', 'Company Ltd', '${id(3)}');
      insert into roles (id, company_id, name, is_system) values ('${id(5)}', '${id(4)}', 'Accountant', true), ('${id(7)}', '${id(4)}', 'Owner', true), ('${id(8)}', '${id(4)}', 'Viewer', true),
        ('${id(9)}', '${id(4)}', 'Bookkeeper', false);
      insert into role_permissions (company_id, role_id, module, action) values ('${id(4)}', '${id(5)}', 'banking', 'create'),
        ('${id(4)}', '${id(8)}', 'banking', 'view'), ('${id(4)}', '${id(9)}', 'banking', 'view');
      insert into memberships (company_id, user_id, role_id) values ('${id(4)}', '${id(3)}', '${id(5)}');
      insert into accounts (company_id, code, name, type, statement_line) values ('${id(4)}', '1010', 'Bank', 'asset', 'Cash');
      insert into money_accounts (id, company_id, kind, name, ledger_account) values ('${id(6)}', '${id(4)}', 'bank', 'Bank', '1010');
    `);
    const before = await state();
    expect((await migrate(files)).applied).toEqual(['0044a_statements.sql']);
    const after = await state();
    expect(after.tables.filter((t) => !before.tables.includes(t))).toEqual(NEW);
    expect({ ...after, tables: 0, grants: 0 }).toEqual({ ...before, tables: 0, grants: 0 });
    // Every grant there was is there, and only seeing statements was added: not for the Viewer, nor for a role of the owner's own.
    const key = (g: unknown) => JSON.stringify(g);
    const had = before.grants.map(key);
    expect(had.filter((g) => !after.grants.map(key).includes(g))).toEqual([]);
    const added = after.grants.filter((g) => !had.includes(key(g))) as { role_id: string; module: string; action: string; scope: string }[];
    expect(new Set(added.map((g) => g.module))).toEqual(new Set(['statements']));
    expect(added.filter((g) => g.role_id === id(5)).map((g) => g.action)).toEqual(['view']);
    expect(added.filter((g) => g.role_id === id(7)).map((g) => g.action).sort()).toEqual(['admin', 'approve', 'create', 'delete', 'edit', 'export', 'view']);
    expect(added.every((g) => (g.role_id === id(5) || g.role_id === id(7)) && g.scope === 'all')).toBe(true);
    const { rows: loose } = await pg.query(`select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and relkind = 'r' and relname = any($1) and not (relrowsecurity and relforcerowsecurity)`, [NEW]);
    expect(loose).toEqual([]);
    // Forced: the owner of the tables sees no company's lines without being in it.
    await pg.query(`insert into statement_profiles (company_id, money_account_id, version, headings, signature, mapping, saved_by) values ($1, $2, 1, '{Date,Amount}', 'date|amount', '{}', $3)`, [id(4), id(6), id(3)]);
    await pg.exec('set role axyon_owner');
    expect((await pg.query(`select 1 from statement_profiles`)).rows).toHaveLength(0);
    await pg.exec('reset role');
  }, 120_000);
});
