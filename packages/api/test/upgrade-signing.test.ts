import { PGlite } from '@electric-sql/pglite';
import { afterAll, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

// The signing migration on a database that already holds contacts and files, by the runner as an ordinary owner (no
// superuser, no BYPASSRLS), as production is upgraded: nothing about them changes, and nobody is said to have given
// an address that nobody was noted for.

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let pg: PGlite;
afterAll(async () => { await pg?.close(); });

it('leaves contacts and files as they were, with no word on who gave an address or whether a client has a file', async () => {
  pg = new PGlite();
  await pg.exec(`
    create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
    alter schema public owner to axyon_owner;`);
  const signing = loadMigrations().find((f) => f.name.endsWith('_signing.sql'))!.name;
  const run = async (goes: (name: string) => boolean) => {
    await pg.exec('set role axyon_owner');
    try { return await applyMigrations(asClient(pg), { files: loadMigrations().filter((f) => goes(f.name)), log: quiet }); } finally { await pg.exec('reset role'); }
  };
  await run((name) => name < signing);
  await pg.exec(`
    insert into workspaces (id, name) values ('${id(1)}', 'W');
    insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${id(2)}', '${id(1)}', 'business', 'active', 'o@example.org');
    insert into users (id, email, display_name) values ('${id(3)}', 'o@example.org', 'Owner');
    insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${id(4)}', '${id(1)}', '${id(2)}', 'Company Ltd', '${id(3)}');
    set session_replication_role = replica;
    insert into client_contacts (id, company_id, client_id, name, email, created_by) values ('${id(5)}', '${id(4)}', '${id(9)}', 'Amina', 'amina@example.org', '${id(3)}');
    insert into attachments (id, company_id, in_library, name, kind, mime, size_bytes, sha256, uploaded_by, version_of) values ('${id(6)}', '${id(4)}', true, 'f.pdf', 'pdf', 'application/pdf', 5, decode(repeat('00', 32), 'hex'), '${id(3)}', '${id(6)}');
    set session_replication_role = origin;`);
  const rows = async () => (await pg.query(`select (to_jsonb(k) - array['email_set_by', 'email_set_at']) as k, (select to_jsonb(a) - 'link_made_at' from attachments a) as a from client_contacts k`)).rows;
  const before = await rows();
  expect((await run((name) => name <= signing)).applied).toEqual([signing]);
  expect(await rows()).toEqual(before);
  expect((await pg.query(`select k.email_set_by, k.email_set_at, a.link_made_at, attachment_sent(a) as sent from client_contacts k, attachments a`)).rows).toEqual([{ email_set_by: null, email_set_at: null, link_made_at: null, sent: false }]);
}, 90_000);
