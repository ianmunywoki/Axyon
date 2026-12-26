import { PGlite } from '@electric-sql/pglite';
import { afterAll, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

// Migration 0050 on a database that already holds files, by the runner as an ordinary owner (no
// superuser, no BYPASSRLS), as production is upgraded: every file becomes its own first version, those
// on invoices and bills are dated from the day they were added, but for removed ones, whose space can
// still be freed, and nothing else about them changes.

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let pg: PGlite;
afterAll(async () => { await pg?.close(); });

it('gives files already there their first version, and tax records their date', async () => {
  pg = new PGlite();
  await pg.exec(`
    create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; create role axyon_reports nologin;
    alter schema public owner to axyon_owner;`);
  const run = async (upTo: string) => {
    await pg.exec('set role axyon_owner');
    try {
      return await applyMigrations(asClient(pg), { files: loadMigrations().filter((f) => f.name < upTo), log: quiet });
    } finally {
      await pg.exec('reset role');
    }
  };
  await run('0050');
  await pg.exec(`
    insert into workspaces (id, name) values ('${id(1)}', 'W');
    insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${id(2)}', '${id(1)}', 'business', 'active', 'o@example.org');
    insert into users (id, email, display_name) values ('${id(3)}', 'o@example.org', 'Owner');
    insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${id(4)}', '${id(1)}', '${id(2)}', 'Company Ltd', '${id(3)}');`);
  // The records themselves don't matter here, so they are named without being made.
  const file = (n: number, column: string, at: string, removed = false) => `insert into attachments (id, company_id, ${column}, name, kind, mime, size_bytes, sha256, uploaded_by, created_at, deleted_at, deleted_by)
    values ('${id(n)}', '${id(4)}', '${id(900 + n)}', 'f${n}.txt', 'text', 'text/plain', 5, decode(repeat('00', 32), 'hex'), '${id(3)}', '${at}', ${removed ? `now(), '${id(3)}'` : 'null, null'});`;
  await pg.exec(`set session_replication_role = replica;
    ${file(11, 'invoice_id', '2026-12-18T22:30:00Z')} ${file(12, 'bill_id', '2024-02-29T08:00:00Z')} ${file(13, 'client_id', '2026-12-18T08:00:00Z')} ${file(14, 'invoice_id', '2026-12-18T08:00:00Z', true)}
    set session_replication_role = origin;`);
  const kept = `select to_jsonb(a) - array['folder_id', 'version_of', 'version_no', 'retention_kind', 'retention_until', 'legal_hold', 'portal_visible', 'added_at', 'erased'] as row from attachments a order by id`;
  const before = (await pg.query(kept)).rows;
  expect((await run('0051')).applied).toEqual(['0050_documents.sql']);
  expect((await pg.query(kept)).rows).toEqual(before);
  const { rows } = await pg.query(`select name, version_of = id and version_no = 1 as first, retention_kind as kind, retention_until::text as until, legal_hold or portal_visible or erased or added_at <> created_at as marked from attachments order by id`);
  expect(rows).toEqual([
    // Half past ten at night in London is the next day in Nairobi.
    { name: 'f11.txt', first: true, kind: 'tax_record', until: '2033-12-19', marked: false },
    // 29 February runs to 1 March.
    { name: 'f12.txt', first: true, kind: 'tax_record', until: '2031-03-01', marked: false },
    { name: 'f13.txt', first: true, kind: 'general', until: null, marked: false },
    { name: 'f14.txt', first: true, kind: 'tax_record', until: null, marked: false },
  ]);
}, 60_000);
