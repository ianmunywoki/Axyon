import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * Dollar documents on a database that has been in use, upgraded the way production is: by the runner, as an
 * ordinary owner role. Nothing issued changes. An invoice that says it is in dollars was never made by
 * Axyon, so the update stops and names it.
 */
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const files = loadMigrations();
const PART = files.find((f) => f.name.includes('fx_documents'))!.name;
let pg: PGlite;
afterAll(async () => {
  await pg?.close();
});

describe('a company from before dollar documents', () => {
  it('keeps every invoice, quote and credit note as it was; a forged dollar invoice stops the update, by name', async () => {
    pg = new PGlite();
    await pg.exec(`create role axyon_owner nosuperuser nocreatedb nocreaterole nobypassrls; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin;
                   create role axyon_public nologin; create role axyon_worker nologin; alter schema public owner to axyon_owner;`);
    const migrate = async (some: typeof files) => {
      await pg.exec('set role axyon_owner');
      try {
        return (await applyMigrations(asClient(pg), { files: some, log: () => undefined })).applied;
      } finally {
        await pg.exec('reset role');
      }
    };
    await migrate(files.filter((f) => f.name < PART));
    // Rows laid straight in, as they lay in an older database: the checks of the tables still hold.
    await pg.exec(`set session_replication_role = replica`);
    const [user, ws, company, client, entry, inv, usd] = Array.from({ length: 7 }, () => randomUUID());
    await pg.query(`insert into users (id, email, display_name) values ($1, 'o@before.example', 'Owner')`, [user]);
    const cols = (await pg.query<{ c: string }>(`select column_name as c from information_schema.columns where table_name = 'companies' and is_nullable = 'NO' and column_default is null`)).rows.map((r) => r.c);
    const value: Record<string, string> = { id: company!, workspace_id: ws!, subscription_id: ws!, legal_name: 'Before Ltd', owner_user_id: user! };
    await pg.query(`insert into companies (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map((c) => value[c] ?? 'x'));
    await pg.query(`insert into clients (id, company_id, code, joined_year, seq, name, country, tax_id, payment_terms_days, created_by) values ($1, $2, 'CL-26-0001', 2026, 1, 'Harbour', 'UG', 'T1', 30, $3)`, [client, company, user]);
    const add = (id: string, number: string, currency: string) => pg.query(
      `insert into invoices (id, company_id, number, issue_date, due_date, client, client_id, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by, currency)
       values ($1, $2, $3, '2026-12-01', '2026-12-31', 'Harbour', $4, '[{"description":"Advice","net":100000,"vat":"standard"}]', 100000, 16000, 116000, $5, $6, $7)`, [id, company, number, client, entry, user, currency]);
    await add(inv!, 'INV-2026-0001', 'KES');
    await add(usd!, 'INV-2026-0002', 'USD');
    await pg.exec(`set session_replication_role = origin`);

    // The query of docs/DEPLOY.md finds it beforehand, and the update stops at it.
    const guide = readFileSync(new URL('../../../docs/DEPLOY.md', import.meta.url), 'utf8');
    const query = /-- Invoices that say they are in another currency\n([\s\S]*?;)/.exec(guide)![1]!;
    expect((await pg.query(query)).rows).toEqual([{ company: 'Before Ltd', number: 'INV-2026-0002', currency: 'USD' }]);
    await expect(migrate(files)).rejects.toThrow(/INV-2026-0002 \(USD/);
    expect((await pg.query(`select 1 from information_schema.columns where table_name = 'invoices' and column_name = 'fx_rate_id'`)).rows).toEqual([]);

    await pg.query(`update invoices set currency = 'KES' where id = $1`, [usd]);
    const before = (await pg.query(`select id, number, currency, net_minor::int as net, gross_minor::int as gross, lines from invoices order by number`)).rows;
    expect(await migrate(files)).toContain(PART);
    expect((await pg.query(`select id, number, currency, net_minor::int as net, gross_minor::int as gross, lines from invoices order by number`)).rows).toEqual(before);
    expect((await pg.query(`select fx_rate_id, fx_gross_minor, fx_credited_minor from invoices where id = $1`, [inv])).rows).toEqual([{ fx_rate_id: null, fx_gross_minor: null, fx_credited_minor: null }]);
    expect((await pg.query(`select default_currency as c from clients`)).rows).toEqual([{ c: 'KES' }]);
    // The old rate's columns can be written by nobody who uses the app.
    expect((await pg.query(`select has_column_privilege('axyon_app', 'invoices', c, 'UPDATE') as may from unnest(array['fx_rate', 'fx_rate_source', 'fx_rate_date', 'fx_rate_by', 'fx_credited_minor']) c`)).rows).toEqual(Array(5).fill({ may: false }));
    // FORCE was lifted for one question only.
    expect((await pg.query(`select relforcerowsecurity as f from pg_class where relname = 'invoices'`)).rows).toEqual([{ f: true }]);
  }, 90_000);
});
