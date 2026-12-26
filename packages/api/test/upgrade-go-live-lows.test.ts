import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * The migration go_live_lows over a database that already holds a money account on a ledger account of
 * another kind, run the way production is: by the runner, as an ordinary owner role. It changes nothing,
 * says how many there are, and leaves every table held to its policies.
 */
let pg: PGlite;
afterEach(() => pg.close());

const id = (kind: number) => `00000000-0000-4000-8000-0000000000${kind}1`;
const NAME = loadMigrations().find((f) => f.name.includes('go_live_lows'))!.name;

async function upgraded(bad: boolean) {
  pg = new PGlite();
  const said: string[] = [];
  const client: MigrationClient = { query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s, { onNotice: (n) => { if (n.severity === 'WARNING') said.push(n.message ?? ''); } }) };
  await pg.exec(`
    create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin;
    alter schema public owner to axyon_owner;`);
  const run = async (upTo: (name: string) => boolean) => {
    await pg.exec('set role axyon_owner');
    try {
      return (await applyMigrations(client, { files: loadMigrations().filter((f) => upTo(f.name)), log: () => undefined })).applied;
    } finally {
      await pg.exec('reset role');
    }
  };
  await run((n) => n < NAME);
  await pg.exec(`
    insert into workspaces (id, name) values ('${id(1)}', 'W');
    insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${id(2)}', '${id(1)}', 'business', 'active', 'owner@example.org');
    insert into users (id, email, display_name) values ('${id(3)}', 'owner@example.org', 'Owner');
    insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${id(4)}', '${id(1)}', '${id(2)}', 'Old Ltd', '${id(3)}');
    insert into accounts (company_id, code, name, type, statement_line) values ('${id(4)}', '1010', 'Bank', 'asset', 'Cash and cash equivalents'), ('${id(4)}', '1011', 'Old', '${bad ? 'expense' : 'asset'}', '${bad ? 'Administrative expenses' : 'Cash and cash equivalents'}');
    insert into money_accounts (company_id, kind, name, ledger_account, created_by) values ('${id(4)}', 'bank', 'Main bank', '1010', '${id(3)}'), ('${id(4)}', 'bank', 'Second bank', '1011', '${id(3)}');`);
  const rows = async () => (await pg.query(`select * from money_accounts order by ledger_account`)).rows;
  const before = await rows();
  said.length = 0;
  expect(await run((n) => n <= NAME)).toEqual([NAME]);
  expect(await rows()).toEqual(before);
  const loose = await pg.query(`select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity`);
  expect(loose.rows).toEqual([]);
  return said;
}

describe('go_live_lows over a company already there', () => {
  it('counts a money account that posts to an account of another kind, and changes nothing', async () => {
    expect(await upgraded(true)).toEqual([expect.stringMatching(/^Axyon: 1 money account\(s\) post to an account that does not hold money\. Nothing was changed/)]);
  }, 60_000);
  it('says nothing when there is none', async () => {
    expect(await upgraded(false)).toEqual([]);
  }, 60_000);
});
