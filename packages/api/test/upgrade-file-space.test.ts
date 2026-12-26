import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * Migration 0023 (space for files, shared fairly) over a database that already holds files, the way
 * production is upgraded: every earlier migration applied by the migration runner as an ordinary
 * owner role (no superuser, no BYPASSRLS), files added, removed and left waiting in two companies,
 * then 0023 applied by the runner as that same owner. The space functions read past row-level
 * security through policies of their own; this proves those policies work for an ordinary owner,
 * which the other tests (run by PGlite's superuser, who ignores every policy) cannot. It also covers
 * 0020's count under an ordinary owner (security review of UI round 2, L7).
 */

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;
const W = (n: number) => id(1, n);
const S = (n: number) => id(2, n);
const OWNER = (n: number) => id(3, n);
const STAFF = (n: number) => id(3, 10 + n);
const C = (n: number) => id(4, n);
const ROLE = (n: number) => id(5, n);
const TASK = (n: number) => id(6, n);
const FILE = (company: number, n: number) => id(7, company * 10 + n);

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

/** Run as the app role, as one person in one company. */
function asApp<T>(pg: PGlite, company: number, user: string, fn: (tx: { query: PGlite['query'] }) => Promise<T>): Promise<T> {
  return pg.transaction(async (tx) => {
    await tx.query(`set local role axyon_app`);
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [C(company), user]);
    return fn(tx as unknown as { query: PGlite['query'] });
  });
}

/** A company with its owner and one member of staff, and a task of the staff member's own. */
function company(n: number): string {
  return `
    insert into workspaces (id, name) values ('${W(n)}', 'Workspace ${n}');
    insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${S(n)}', '${W(n)}', 'business', 'active', 'owner${n}@example.org');
    insert into users (id, email, display_name) values ('${OWNER(n)}', 'owner${n}@example.org', 'Owner ${n}'), ('${STAFF(n)}', 'staff${n}@example.org', 'Staff ${n}');
    insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${C(n)}', '${W(n)}', '${S(n)}', 'Company ${n} Ltd', '${OWNER(n)}');
    insert into roles (id, company_id, name, is_system) values ('${ROLE(n)}', '${C(n)}', 'Employee', true);
    insert into memberships (company_id, user_id, role_id) values ('${C(n)}', '${OWNER(n)}', '${ROLE(n)}'), ('${C(n)}', '${STAFF(n)}', '${ROLE(n)}');
    insert into tasks (id, company_id, title, assignee_id, created_by) values ('${TASK(n)}', '${C(n)}', 'Own task ${n}', '${STAFF(n)}', '${STAFF(n)}');
  `;
}

/** A file of `size` bytes, with its bytes, added `ago` before now and perhaps removed or waiting. */
function file(company: number, n: number, size: number, ago: string, opts: { removedAgo?: string; draft?: boolean } = {}): string {
  return `
    insert into attachments (id, company_id, task_id, draft, name, kind, mime, size_bytes, sha256, uploaded_by, created_at, deleted_at, deleted_by)
    values ('${FILE(company, n)}', '${C(company)}', '${TASK(company)}', ${opts.draft ? 'true' : 'false'}, 'f${n}.txt', 'text', 'text/plain', ${size},
            decode(repeat('00', 32), 'hex'), '${STAFF(company)}', now() - interval '${ago}',
            ${opts.removedAgo ? `now() - interval '${opts.removedAgo}'` : 'null'}, ${opts.removedAgo ? `'${STAFF(company)}'` : 'null'});
    insert into attachment_blobs (attachment_id, company_id, bytes) values ('${FILE(company, n)}', '${C(company)}', convert_to(repeat('x', ${size}), 'UTF8'));
  `;
}

describe('0023: space for files, upgraded over existing files by an ordinary owner', () => {
  it('counts, shows and frees space through its own policies, for the owner of one company only', async () => {
    const pg = new PGlite();
    open.push(pg);
    await pg.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
      create role axyon_portal nologin; create role axyon_portal_reader nologin; grant axyon_portal_reader to axyon_owner with inherit false, set true;
      alter schema public owner to axyon_owner;
    `);
    const files = loadMigrations();
    const before = files.filter((f) => f.name < '0023');
    expect(files.find((f) => f.name >= '0023')!.name).toBe('0023_file_space.sql');
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: before, log: quiet }));

    // Files as the API left them before 0023 (written here as the superuser, to set the times).
    await pg.exec(company(1) + company(2) + [
      file(1, 1, 1000, '1 hour'),
      file(1, 2, 200, '6 days', { removedAgo: '5 days' }),
      file(1, 3, 4, '40 days', { removedAgo: '31 days' }),
      file(1, 4, 30, '2 days', { draft: true }),
      file(2, 1, 999, '1 hour'),
    ].join('\n'));
    const usedBy = (company: number) => asApp(pg, company, STAFF(company), async (tx) =>
      Number((await tx.query<{ u: string }>(`select attachment_bytes_used()::text as u`)).rows[0]!.u));

    // 0020's count under an ordinary owner (L7): shown, waiting and recently removed; not the 31-day-old removal.
    expect(await usedBy(1)).toBe(1230);
    expect(await usedBy(2)).toBe(999);
    // The app role can't switch on the owner's view by setting the same flag.
    const leaked = await asApp(pg, 2, STAFF(2), async (tx) => {
      await tx.query(`select set_config('app.attachment_usage', 'on', true)`);
      return (await tx.query<{ n: number }>(`select count(*)::int as n from attachments where company_id = $1`, [C(1)])).rows[0]!.n;
    });
    expect(leaked).toBe(0);

    const result = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files, log: quiet }));
    expect(result.applied[0]).toBe('0023_file_space.sql');
    expect(await usedBy(1)).toBe(1230);

    // What the staff member added in the last day: the one file from an hour ago.
    const dayAgo = `now() - interval '1 day'`;
    expect(await asApp(pg, 1, STAFF(1), async (tx) => Number((await tx.query<{ n: string }>(`select attachment_bytes_added_since(${dayAgo})::text as n`)).rows[0]!.n))).toBe(1000);
    // Someone who added nothing has added nothing, whatever company holds the files.
    expect(await asApp(pg, 1, OWNER(1), async (tx) => Number((await tx.query<{ n: string }>(`select attachment_bytes_added_since(${dayAgo})::text as n`)).rows[0]!.n))).toBe(0);

    // Who holds the space, and freeing it: the owner alone.
    await expect(asApp(pg, 1, STAFF(1), (tx) => tx.query(`select * from attachment_space_by_person(${dayAgo})`))).rejects.toThrow(/owner/);
    await expect(asApp(pg, 1, STAFF(1), (tx) => tx.query(`select * from free_attachment_space(${dayAgo})`))).rejects.toThrow(/owner/);
    // Company 2's owner, in company 1's context, owns nothing there.
    await expect(asApp(pg, 1, OWNER(2), (tx) => tx.query(`select * from free_attachment_space(${dayAgo})`))).rejects.toThrow(/owner/);
    const people = await asApp(pg, 1, OWNER(1), async (tx) => (await tx.query(`select * from attachment_space_by_person(${dayAgo})`)).rows);
    expect(people).toEqual([{ user_id: STAFF(1), shown: 1000, waiting: 30, waiting_stale: 30, removed: 200, added_recently: 1000 }]);

    const freed = await asApp(pg, 1, OWNER(1), async (tx) => (await tx.query(`select * from free_attachment_space(${dayAgo})`)).rows[0]);
    expect(freed).toEqual({ removed_files: 2, waiting_files: 1, bytes: 234, counted_bytes: 230 });
    expect(await usedBy(1)).toBe(1000);
    expect(await usedBy(2)).toBe(999);

    // The freed files keep their rows, with who freed them; their bytes are gone. Nothing else changed.
    const { rows } = await pg.query<{ id: string; freed_by: string | null; deleted_by: string | null; bytes: boolean }>(
      `select a.id, a.space_freed_by as freed_by, a.deleted_by, exists (select 1 from attachment_blobs b where b.attachment_id = a.id) as bytes
         from attachments a order by a.id`);
    expect(rows).toEqual([
      { id: FILE(1, 1), freed_by: null, deleted_by: null, bytes: true },
      { id: FILE(1, 2), freed_by: OWNER(1), deleted_by: STAFF(1), bytes: false },
      { id: FILE(1, 3), freed_by: OWNER(1), deleted_by: STAFF(1), bytes: false },
      { id: FILE(1, 4), freed_by: OWNER(1), deleted_by: OWNER(1), bytes: false },
      { id: FILE(2, 1), freed_by: null, deleted_by: null, bytes: true },
    ]);

    // The app role can't switch on the freeing policies either: it reads no other company's bytes and deletes none.
    await asApp(pg, 2, OWNER(2), async (tx) => {
      await tx.query(`select set_config('app.attachment_space', 'on', true), set_config('app.attachment_usage', 'on', true)`);
      expect((await tx.query<{ n: number }>(`select count(*)::int as n from attachment_blobs where company_id = $1`, [C(1)])).rows[0]!.n).toBe(0);
    });
    await expect(asApp(pg, 1, OWNER(1), (tx) => tx.query(`delete from attachment_blobs`))).rejects.toThrow(/permission denied/);

    // Every table is held to its policies, the owner role included.
    const { rows: loose } = await pg.query<{ t: string }>(
      `select relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity order by 1`);
    expect(loose).toEqual([]);
    await as(pg, 'axyon_owner', async () => {
      expect((await pg.query<{ n: number }>(`select count(*)::int as n from attachments`)).rows[0]!.n).toBe(0);
    });
  }, 60_000);
});
