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
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin;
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

it('the links after it: what was out stays out, waiting to be looked at; an email that nothing checks is called off', async () => {
  const links = loadMigrations().find((f) => f.name.endsWith('_signing_links.sql'))!.name;
  await pg.exec(`
    insert into mail_settings (company_id, mode, host, port, username, password_sealed, from_name, from_address) values ('${id(4)}', 'smtp', 'mail.example.co.ke', 465, 'x', 'v1.a.b.c', 'C', 'a@example.co.ke');
    set session_replication_role = replica;
    insert into sign_envelopes (id, company_id, title, attachment_id, document_sha256, document_bytes, generated_id, turns, limits_version, expires_days, expires_at, sent_by, status)
      values ('${id(20)}', '${id(4)}', 'Out', '${id(6)}', decode(repeat('00', 32), 'hex'), 5, '${id(21)}', 'any', 1, 30, now() + interval '30 days', '${id(3)}', 'sent');
    insert into sign_signers (id, company_id, envelope_id, position, who, name, for_name, address) values ('${id(22)}', '${id(4)}', '${id(20)}', 1, 'other', 'N', 'N', 'n@x.example');
    insert into outbound_messages (id, company_id, kind, to_address, subject, body_text, status, needs_secret, queued_at, send_before, sent_at) select ('00000000-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid, '${id(4)}', k, 'v@bank.example', 'S', 'B', st, false, now(), now() + interval '1 day', case when st = 'sent' then now() end
      from (values (1, 'statement', 'queued'), (2, 'signing_done', 'draft'), (3, 'statement', 'sent'), (4, 'mail_test', 'queued')) v (n, k, st);
    set session_replication_role = origin;`);
  const before = (await pg.query(`select to_jsonb(e) as e, to_jsonb(s) as s from sign_envelopes e, sign_signers s`)).rows;
  await pg.exec('set role axyon_owner');
  try { expect((await applyMigrations(asClient(pg), { files: loadMigrations().filter((f) => f.name <= links), log: quiet })).applied).toEqual([links]); } finally { await pg.exec('reset role'); }
  expect((await pg.query(`select to_jsonb(e) as e, to_jsonb(s) as s from sign_envelopes e, sign_signers s`)).rows).toEqual(before);
  expect((await pg.query(`select kind, status from outbound_messages order by id`)).rows).toEqual([{ kind: 'statement', status: 'cancelled' }, { kind: 'signing_done', status: 'cancelled' }, { kind: 'statement', status: 'sent' }, { kind: 'mail_test', status: 'queued' }]);
  await pg.exec('begin; set local role axyon_worker');
  expect((await pg.query(`select sign_companies_due() as id`)).rows).toEqual([{ id: id(4) }]);
  await pg.exec('rollback');
}, 90_000);
