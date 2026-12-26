import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * Migration 0030 on a database at 0029 that already holds companies and clients, the way production
 * is upgraded: by the migration runner as an ordinary owner role (no superuser, no BYPASSRLS). Every client with a contact name or an email ends with one main contact, no client row
 * changes, files keep their places, and the count check stops the migration, changing nothing, when a
 * client would be left without its contact.
 */

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;
const C = (n: number) => id(4, n);
const U = (n: number) => id(3, n);
const CL = (company: number, n: number) => id(10, company * 100 + n);
const T = id(6, 1);
const F = (n: number) => id(7, n);

let pg: PGlite;
afterEach(async () => {
  await pg.close();
});

async function as<T>(role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec('reset role');
  }
}

const company = (n: number) => `
  insert into workspaces (id, name) values ('${id(1, n)}', 'Workspace ${n}');
  insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${id(2, n)}', '${id(1, n)}', 'business', 'active', 'owner${n}@example.org');
  insert into users (id, email, display_name) values ('${U(n)}', 'owner${n}@example.org', 'Owner ${n}');
  insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${C(n)}', '${id(1, n)}', '${id(2, n)}', 'Company ${n} Ltd', '${U(n)}');
`;
const client = (co: number, n: number, name: string, contact: string | null, email: string | null, phone: string | null) => {
  const q = (v: string | null) => (v === null ? 'null' : `E'${v}'`);
  return `insert into clients (id, company_id, code, joined_year, seq, name, kra_pin, contact_name, email, phone, created_by)
    values ('${CL(co, n)}', '${C(co)}', 'CL-26-000${n}', 2026, ${n}, ${q(name)}, 'P05140001${n}B', ${q(contact)}, ${q(email)}, ${q(phone)}, '${U(co)}');`;
};

/** A database at 0029, two companies and their clients, migrated as an ordinary owner. */
async function at0029(more: string[] = []) {
  pg = new PGlite();
  await pg.exec(`
    create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; create role axyon_reports nologin;
    alter schema public owner to axyon_owner;
  `);
  const files = loadMigrations().filter((f) => f.name < '0031');
  expect(files.at(-1)!.name).toBe('0030_w2_ground.sql');
  await as('axyon_owner', () => applyMigrations(asClient(pg), { files: files.slice(0, -1), log: quiet }));
  await pg.exec(company(1) + company(2) + [
    client(1, 1, 'Kilima Logistics Ltd', 'Grace Wambui', 'accounts@kilima.example', '0700 000 101'),
    client(1, 2, 'Simba Ridge Hotels Ltd', null, 'Finance@SimbaRidge.example', null),
    client(1, 3, 'Mto Water', 'Caroline\\nAkinyi', null, null),
    client(1, 4, 'Phone Only Ltd', null, null, '0700 000 104'),
    client(1, 5, 'Nobody Yet Ltd', null, null, null),
    client(1, 6, 'Blank Ltd', '  ', '', null),
    client(2, 1, 'Kilima Logistics Ltd', 'Grace Wambui', 'accounts@kilima.example', null),
    `insert into tasks (id, company_id, title, assignee_id, created_by) values ('${T}', '${C(1)}', 'Own task', '${U(1)}', '${U(1)}');`,
    ...[[1, false], [2, true]].map(([n, draft]) => `insert into attachments (id, company_id, task_id, draft, name, kind, mime, size_bytes, sha256, uploaded_by)
      values ('${F(n as number)}', '${C(1)}', '${T}', ${draft}, 'f${n}.txt', 'text', 'text/plain', 10, decode(repeat('00', 32), 'hex'), '${U(1)}');`),
    ...more,
  ].join('\n'));
  return files;
}

const clientsNow = async () => (await pg.query(`select * from clients order by id`)).rows;
const loose = async () => (await pg.query<{ t: string }>(
  `select relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity`)).rows.map((r) => r.t);

describe('0030: client contacts and files, upgraded over existing clients by an ordinary owner', () => {
  it('gives each client with a contact or an email its main contact, and changes no client', async () => {
    const files = await at0029();
    const before = await clientsNow();
    const filesBefore = (await pg.query(`select id, task_id, draft from attachments order by id`)).rows;
    const result = await as('axyon_owner', () => applyMigrations(asClient(pg), { files, log: quiet }));
    expect(result.applied).toEqual(['0030_w2_ground.sql']);

    const { rows } = await pg.query(`select company_id, client_id, name, email, phone, is_primary, gets, archived_at, created_by from client_contacts order by client_id`);
    const main = { is_primary: true, gets: ['quotes', 'invoices', 'statements'], archived_at: null };
    expect(rows).toEqual([
      { company_id: C(1), client_id: CL(1, 1), name: 'Grace Wambui', email: 'accounts@kilima.example', phone: '0700 000 101', created_by: U(1), ...main },
      // An email and no name: the contact goes by the client's own name.
      { company_id: C(1), client_id: CL(1, 2), name: 'Simba Ridge Hotels Ltd', email: 'finance@simbaridge.example', phone: null, created_by: U(1), ...main },
      { company_id: C(1), client_id: CL(1, 3), name: 'Caroline Akinyi', email: null, phone: null, created_by: U(1), ...main },
      { company_id: C(2), client_id: CL(2, 1), name: 'Grace Wambui', email: 'accounts@kilima.example', phone: null, created_by: U(2), ...main },
    ]);
    // Nothing that prints a client changes: not one column of one row.
    expect(await clientsNow()).toEqual(before);
    expect((await pg.query(`select id, task_id, draft from attachments where not in_library order by id`)).rows).toEqual(filesBefore);

    // Every table forced again, the owner included.
    expect(await loose()).toEqual([]);
    await as('axyon_owner', async () => {
      for (const t of ['clients', 'client_contacts', 'attachments']) expect((await pg.query<{ n: number }>(`select count(*)::int as n from ${t}`)).rows[0]!.n, t).toBe(0);
    });
  }, 60_000);

  it('L3: leaves an old email that isn’t one plain address on the client, says so, and never loses it to the contact', async () => {
    const files = await at0029([client(1, 7, 'List Ltd', 'Ruth', 'a@list.example, b@list.example', null)]);
    const said: string[] = [];
    const listening: MigrationClient = { query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s, { onNotice: (n) => { if (n.severity === 'WARNING') said.push(n.message ?? ''); } }) };
    const before = await clientsNow();
    await as('axyon_owner', () => applyMigrations(listening, { files, log: quiet }));
    expect(said).toEqual([expect.stringMatching(/^Migration 0030: 1 client\(s\) have an email that is not one plain address/)]);
    expect(await clientsNow()).toEqual(before);
    const list = async () => (await pg.query(`select k.name, k.email, c.contact_name, c.email as client_email from client_contacts k join clients c on c.id = k.client_id where c.id = $1`, [CL(1, 7)])).rows[0];
    expect(await list()).toEqual({ name: 'Ruth', email: null, contact_name: 'Ruth', client_email: 'a@list.example, b@list.example' });
    // Changing something else keeps it; giving the contact a real address puts it right on both.
    await pg.query(`update client_contacts set name = 'Ruth N' where client_id = $1`, [CL(1, 7)]);
    await pg.query(`update clients set phone = '0700 7' where id = $1`, [CL(1, 7)]);
    expect(await list()).toEqual({ name: 'Ruth N', email: null, contact_name: 'Ruth N', client_email: 'a@list.example, b@list.example' });
    await pg.query(`update client_contacts set email = 'a@list.example' where client_id = $1`, [CL(1, 7)]);
    expect(await list()).toMatchObject({ email: 'a@list.example', client_email: 'a@list.example' });
  }, 60_000);

  it('L5: gives a client whose name is only control characters a main contact called "Main contact", and says so', async () => {
    const files = await at0029([client(1, 8, '\\t', null, 'tab@name.example', null), client(1, 9, '\\t', null, null, null)]);
    const said: string[] = [];
    const listening: MigrationClient = { query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s, { onNotice: (n) => { if (n.severity === 'WARNING') said.push(n.message ?? ''); } }) };
    const before = await clientsNow();
    expect((await as('axyon_owner', () => applyMigrations(listening, { files, log: quiet }))).applied).toEqual(['0030_w2_ground.sql']);
    expect(said).toEqual([expect.stringMatching(/^Migration 0030: 1 client\(s\) have no readable name/)]);
    expect(await clientsNow()).toEqual(before);
    const main = async (n: number) => (await pg.query(`select k.name, k.email, c.contact_name from client_contacts k join clients c on c.id = k.client_id where c.id = $1 and k.is_primary`, [CL(1, n)])).rows;
    expect([await main(8), await main(9)]).toEqual([[{ name: 'Main contact', email: 'tab@name.example', contact_name: null }], []]);
    // The mirror does the same for one given an email later, and prints nobody.
    await pg.query(`update clients set email = 'later@name.example' where id = $1`, [CL(1, 9)]);
    expect(await main(9)).toEqual([{ name: 'Main contact', email: 'later@name.example', contact_name: null }]);
  }, 60_000);

  it('stops, and leaves the database at 0029, when a client would end without its main contact', async () => {
    const files = await at0029();
    // The same migration with its backfill made to miss one client: what the count check is there for.
    const ground = files.at(-1)!;
    const where = 'where contact_text(c.contact_name) is not null or contact_text(c.email) is not null;';
    expect(ground.sql.split(where)).toHaveLength(2);
    const broken = { ...ground, sql: ground.sql.replace(where, `where (contact_text(c.contact_name) is not null or contact_text(c.email) is not null) and c.id <> '${CL(1, 2)}';`) };
    await expect(as('axyon_owner', () => applyMigrations(asClient(pg), { files: [...files.slice(0, -1), broken], log: quiet })))
      .rejects.toThrow(/1 client\(s\) with a contact or an email ended without a main contact/);
    await pg.exec('rollback').catch(() => undefined);
    expect((await pg.query<{ t: string | null }>(`select to_regclass('client_contacts')::text as t`)).rows[0]!.t).toBeNull();
    expect(await loose()).toEqual([]);
    expect(await clientsNow()).toHaveLength(7);
    // Put right, it then goes through.
    expect((await as('axyon_owner', () => applyMigrations(asClient(pg), { files, log: quiet }))).applied).toEqual(['0030_w2_ground.sql']);
  }, 60_000);
});
