import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { migrations } from '../src/index.js';

// Migration 0012 (Money in): every company already there gets the Wise account, applied as the
// tables' ordinary owner as the migration runner does, with FORCE row-level security back after.

const MIGRATION = '0012_money_in.sql';
const W = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const S = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const C = (n: number) => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const U = (n: number) => `00000000-0000-4000-8000-0000000003${String(n).padStart(2, '0')}`;

const open: PGlite[] = [];
afterAll(async () => {
  for (const db of open) await db.close();
});

function split() {
  const all = migrations();
  const at = all.findIndex((m) => m.name === MIGRATION);
  expect(at).toBeGreaterThan(0);
  return { earlier: all.slice(0, at), migration: all[at]! };
}

/** A company with its workspace, subscription, owner and part of a chart. */
const company = (n: number) => `
  insert into workspaces (id, name) values ('${W(n)}', 'Workspace ${n}');
  insert into subscriptions (id, workspace_id, plan, status, billing_email, trial_ends_at)
    values ('${S(n)}', '${W(n)}', 'growth', 'trialing', 'owner${n}@example.org', '2027-01-31');
  insert into users (id, email, display_name) values ('${U(n)}', 'owner${n}@example.org', 'Owner ${n}');
  insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${C(n)}', '${W(n)}', '${S(n)}', 'Company ${n} Ltd', '${U(n)}');
  insert into accounts (company_id, code, name, type, statement_line) values
    ('${C(n)}', '1010', 'Bank, KES current', 'asset', 'Cash and cash equivalents'),
    ('${C(n)}', '1100', 'Trade receivables', 'asset', 'Trade and other receivables');
`;

describe('migration 0012: applying it', () => {
  it('adds the Wise account to every company, as the tables’ ordinary owner, with FORCE back on', async () => {
    const db = new PGlite();
    open.push(db);
    await db.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
      create role axyon_portal nologin; create role axyon_portal_reader nologin; grant axyon_portal_reader to axyon_owner with inherit false, set true;
      alter schema public owner to axyon_owner;
    `);
    await db.exec('set role axyon_owner');
    for (const m of split().earlier) await db.exec(m.sql);
    await db.exec('reset role');
    await db.exec(company(1) + company(2));
    // A company that already made its own 1035 keeps it.
    await db.exec(`insert into accounts (company_id, code, name, type, statement_line) values ('${C(2)}', '1035', 'Our own', 'asset', 'Cash and cash equivalents')`);

    await db.exec('set role axyon_owner');
    try {
      await db.exec(split().migration.sql);
    } finally {
      await db.exec('reset role');
    }
    const { rows } = await db.query<{ company_id: string; name: string }>(`select company_id, name from accounts where code = '1035' order by company_id`);
    expect(rows).toEqual([{ company_id: C(1), name: 'Wise' }, { company_id: C(2), name: 'Our own' }]);
    const { rows: forced } = await db.query<{ t: string; f: boolean }>(
      `select relname as t, relforcerowsecurity as f from pg_class where relname in ('companies', 'accounts', 'receipts') order by 1`);
    expect(forced).toEqual([{ t: 'accounts', f: true }, { t: 'companies', f: true }, { t: 'receipts', f: true }]);
    // Held to the policies again, the owner sees no company.
    await db.exec('set role axyon_owner');
    expect((await db.query<{ n: number }>(`select count(*)::int as n from accounts`)).rows[0]!.n).toBe(0);
    await db.exec('reset role');
  });

  it('lets the app mark a payment reversed and change nothing else about it', async () => {
    const db = new PGlite();
    open.push(db);
    for (const m of migrations()) await db.exec(m.sql);
    const { rows } = await db.query<{ privilege_type: string; column_name: string }>(
      `select privilege_type, column_name from information_schema.column_privileges
        where table_name = 'receipts' and grantee = 'axyon_app' and privilege_type = 'UPDATE' order by column_name`);
    expect(rows.map((r) => r.column_name)).toEqual(['reversal_entry_id', 'reversal_reason', 'reversed_at', 'reversed_by']);
    const { rows: table } = await db.query<{ privilege_type: string }>(
      `select privilege_type from information_schema.table_privileges where table_name = 'receipts' and grantee = 'axyon_app' order by 1`);
    expect(table.map((r) => r.privilege_type)).toEqual(['INSERT', 'SELECT']);
  });
});
