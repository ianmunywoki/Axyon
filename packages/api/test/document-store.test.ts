import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asApp, line, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Documents, part 1 (DOC-1, migration 0050): the library, folders, versions, how long files are kept,
// legal holds, and who opened a file. Each rule in the API and, by plain SQL as the app's own database
// role, in the database. The migrations run as an ordinary owner, as in production.

let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
let A: Co;
let B: Co;
let base: string;
let client: string;
let invoice: string;
let project: string;
let task: string;
const who: Record<string, Mem> = {};
const NONE = '00000000-0000-4000-8000-000000000000';
const b64 = (s: string) => Buffer.from(s).toString('base64');
const kenya = (d = new Date()) => new Date(d.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);
const inYears = (n: number, from = kenya()) => `${Number(from.slice(0, 4)) + n}${from.slice(4)}`;

interface F { id: string; name: string; version: number; versions: number; folderId: string | null; canRemove: boolean; canMove: boolean; canSeeOpens: boolean; direct: boolean; from: { type: string }; keep: { kind: string; until: string | null; hold: boolean; kept: boolean } }
type C = Pick<Co, 'c'>;
const up = (m: C, on: string, id: string | undefined, extra: object = {}, at = base) => m.c.post(`${at}/attachments`, { on, id, name: 'Paper.txt', data: b64('Some words'), ...extra });
const add = async (m: C, on: string, id?: string, extra: object = {}): Promise<F> => {
  const res = await up(m, on, id, extra);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const list = async (m: C, on: string, id = '') => (await m.c.get(`${base}/attachments?on=${on}&id=${id}`)).body as { files: F[]; folders: { id: string; name: string; parentId: string | null; canEdit: boolean }[]; canAdd: boolean; canAddFolder: boolean };
const folder = async (m: C, on: string, id: string | undefined, name: string, parentId?: string) => {
  const res = await m.c.post(`${base}/file-folders`, { on, id, name, parentId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
};
const del = (m: C, id: string) => m.c.req('DELETE', `${base}/attachments/${id}`);
const code = (res: { status: number; body: { error?: { code: string } } }) => [res.status, res.body?.error?.code];
const sql = (user: string, text: string, params: unknown[] = [], companyId = A.companyId) => refusal(() => asApp(kit, companyId, user, (q) => q(text, params)));
const row = async (id: string) => (await kit.pg.query<Record<string, unknown>>(`select *, retention_until::text as retention_until from attachments where id = $1`, [id])).rows[0]!;
const removeSql = `update attachments set deleted_at = now(), deleted_by = $2 where version_of = (select version_of from attachments where id = $1) returning id`;

beforeAll(async () => {
  kit = await makeKit(Date.now(), {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  B = await onboard(kit, 'boss@other.example', 'Other Ltd');
  base = A.base;
  // Edits the library, but looks after nothing else; and looks after how long files are kept, but edits nothing.
  for (const [name, grants] of Object.entries({ Librarian: ['documents:view', 'documents:create', 'documents:edit'], Keeper: ['documents:view', 'documents:admin', 'clients:view', 'invoices:view'] })) {
    const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [A.companyId, name]);
    for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, split_part($3, ':', 1), split_part($3, ':', 2))`, [A.companyId, rows[0]!.id, g]);
  }
  for (const role of ['Accountant', 'Billing', 'Viewer', 'Employee', 'Librarian', 'Keeper', 'Project manager']) who[role] = await member(kit, A.companyId, `${role.toLowerCase().replace(' ', '.')}@duka.example`, role);
  const ok = async (url: string, body: object) => {
    const res = await A.c.post(`${base}${url}`, body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  };
  client = await ok('/clients', { name: 'Kilima Ltd', kraPin: 'P051000001A', email: 'a@kilima.example' });
  invoice = await ok('/invoices', { clientId: client, issueDate: kenya(), termsDays: 30, lines: [line('Support', 1_000_00)] });
  project = await ok('/projects', { name: 'Fit-out', status: 'active' });
  task = await ok('/tasks', { title: 'Order chairs', projectId: project, assigneeId: who.Employee!.id });
}, 180_000);
afterAll(async () => { await kit?.close(); });
beforeEach(() => { kit.clock.ms += 61_000; });

describe('the library', () => {
  it('is seen, added to and cleared exactly as each role may, in the API and the database', async () => {
    const owners = await add(A, 'library');
    expect(owners).toMatchObject({ from: { type: 'library' }, version: 1, versions: 1, folderId: null, canRemove: true, keep: { kind: 'general', until: null, hold: false, kept: false } });
    const insert = `insert into attachments (id, company_id, in_library, name, kind, mime, size_bytes, sha256, uploaded_by)
      values (gen_random_uuid(), $1, true, 'x.txt', 'text', 'text/plain', 1, decode(repeat('00', 32), 'hex'), $2)`;
    for (const [role, sees, adds, edits] of [['Accountant', true, true, false], ['Billing', true, true, false], ['Viewer', true, false, false], ['Employee', false, false, false], ['Librarian', true, true, true]] as const) {
      const m = who[role]!;
      expect((await m.c.get(`${base}/attachments?on=library`)).status, role).toBe(sees ? 200 : 403);
      expect((await m.c.get(`${base}/files`)).status, role).toBe(sees ? 200 : 403);
      expect((await m.c.get(`${base}/attachments/${owners.id}/file`)).status, role).toBe(sees ? 200 : 404);
      const own = await up(m, 'library', undefined);
      expect(own.status, role).toBe(adds ? 201 : 403);
      expect((await sql(m.id, insert, [A.companyId, m.id]))?.code ?? 'added', role).toBe(adds ? 'added' : '42501');
      // Removing is for documents:edit, one's own file included.
      if (adds) {
        expect(own.body.canRemove, role).toBe(edits);
        if (!edits) expect((await sql(m.id, removeSql, [own.body.id, m.id]))?.code, role).toBe('42501');
        expect((await del(m, own.body.id)).status, role).toBe(edits ? 200 : 403);
      }
    }
    expect((await del(who.Librarian!, owners.id)).status).toBe(200);
    // Another company sees and names nothing of it.
    const mine = await add(A, 'library');
    expect((await B.c.get(`${B.base}/attachments/${mine.id}`)).status).toBe(404);
    expect((await B.c.get(`${B.base}/files`)).body).toEqual({ files: [], more: false });
  });

  it('lists in one place every file a person can see, newest version only, and none they can’t', async () => {
    const onInvoice = await add(A, 'invoice', invoice);
    const onTask = await add(A, 'task', task);
    const inLibrary = await add(A, 'library');
    const second = await add(A, 'library', undefined, { versionOf: inLibrary.id });
    const ids = async (m: C) => ((await m.c.get(`${base}/files`)).body.files as F[]).map((f) => f.id);
    expect(await ids(A)).toEqual(expect.arrayContaining([onInvoice.id, onTask.id, second.id]));
    expect(await ids(A)).not.toContain(inLibrary.id);
    const pm = await ids(who['Project manager']!);
    expect(pm).toEqual(expect.arrayContaining([onTask.id, second.id]));
    expect(pm).not.toContain(onInvoice.id);
    // The Viewer has no projects: neither the task's file nor a project's.
    const onProject = await add(A, 'project', project);
    expect((await ids(who.Viewer!)).filter((id) => [onTask.id, onProject.id].includes(id))).toEqual([]);
    // The command bar's search, too, finds only the newest.
    expect((await A.c.get(`${base}/attachments/search?q=paper`)).body.map((f: F) => f.id)).not.toContain(inLibrary.id);
  });
});

describe('folders', () => {
  it('belong to one record, follow its permissions, and hold only its files', async () => {
    const contracts = await folder(A, 'client', client, ' Contracts\n ');
    expect((await list(A, 'client', client)).folders).toContainEqual({ id: contracts, name: 'Contracts', parentId: null, canEdit: true });
    const f = await add(A, 'client', client, { folderId: contracts });
    expect(f.folderId).toBe(contracts);
    // The Viewer sees the folder and can do nothing with it; the Employee sees nothing.
    const seen = await list(who.Viewer!, 'client', client);
    expect([seen.canAddFolder, seen.folders[0]!.canEdit]).toEqual([false, false]);
    expect((await who.Viewer!.c.post(`${base}/file-folders`, { on: 'client', id: client, name: 'Mine' })).status).toBe(403);
    expect((await who.Viewer!.c.put(`${base}/file-folders/${contracts}`, { name: 'Mine' })).status).toBe(403);
    expect((await who.Employee!.c.put(`${base}/file-folders/${contracts}`, { name: 'Mine' })).status).toBe(404);
    expect((await who.Viewer!.c.put(`${base}/attachments/${f.id}/folder`, { folderId: null })).status).toBe(403);
    // Not another record's file, by the API or by SQL.
    const other = await add(A, 'library');
    expect((await A.c.put(`${base}/attachments/${other.id}/folder`, { folderId: contracts })).status).toBe(404);
    expect((await up(A, 'library', undefined, { folderId: contracts })).status).toBe(404);
    expect((await sql(A.userId, `update attachments set folder_id = $2 where id = $1`, [other.id, contracts]))?.code).toBe('23514');
    expect((await sql(A.userId, `insert into attachments (id, company_id, in_library, folder_id, name, kind, mime, size_bytes, sha256, uploaded_by)
      values (gen_random_uuid(), $1, true, $3, 'x.txt', 'text', 'text/plain', 1, decode(repeat('00', 32), 'hex'), $2)`, [A.companyId, A.userId, contracts]))?.code).toBe('23514');
    // Moved out again, and the move is on record.
    expect((await A.c.put(`${base}/attachments/${f.id}/folder`, { folderId: null })).body.folderId).toBeNull();
    expect((await kit.pg.query(`select 1 from audit_log where action = 'attachment.moved' and target_id = $1`, [f.id])).rows).toHaveLength(1);
    // By SQL, as the Viewer and as another company.
    const insert = `insert into file_folders (id, company_id, client_id, name, created_by) values (gen_random_uuid(), $1, $2, 'Sly', $3)`;
    expect((await sql(who.Viewer!.id, insert, [A.companyId, client, who.Viewer!.id]))?.code).toBe('42501');
    expect((await sql(B.userId, insert, [B.companyId, client, B.userId], B.companyId))?.code).toBe('42501');
    await asApp(kit, A.companyId, who.Viewer!.id, async (q) => expect((await q(`update file_folders set name = 'Sly' where id = $1 returning id`, [contracts])).rows).toEqual([]));
    expect((await sql(A.userId, `delete from file_folders where id = $1`, [contracts]))?.code).toBe('42501');
  });

  it('in the library are made, named and put away with documents:edit alone', async () => {
    const f = await folder(who.Librarian!, 'library', undefined, 'Policies');
    expect((await who.Accountant!.c.post(`${base}/file-folders`, { on: 'library', name: 'Mine' })).status).toBe(403);
    expect((await list(who.Accountant!, 'library')).canAddFolder).toBe(false);
    expect((await sql(who.Accountant!.id, `insert into file_folders (id, company_id, in_library, name, created_by) values (gen_random_uuid(), $1, true, 'Sly', $2)`, [A.companyId, who.Accountant!.id]))?.code).toBe('42501');
    // Whoever may add files may put them in a folder that is there.
    expect((await add(who.Accountant!, 'library', undefined, { folderId: f })).folderId).toBe(f);
  });

  it('go five deep, keep their place, have one name each, and go only when empty', async () => {
    let at = await folder(A, 'client', client, 'One');
    const top = at;
    for (const n of ['Two', 'Three', 'Four', 'Five']) at = await folder(A, 'client', client, n, at);
    expect(code(await A.c.post(`${base}/file-folders`, { on: 'client', id: client, name: 'Six', parentId: at }))).toEqual([400, 'TOO_DEEP']);
    const insert = `insert into file_folders (id, company_id, client_id, name, parent_folder_id, created_by) values (gen_random_uuid(), $1, $2, $4, $5, $3)`;
    expect((await sql(A.userId, insert, [A.companyId, client, A.userId, 'Six', at]))?.message).toMatch(/five deep/);
    expect((await sql(A.userId, insert, [A.companyId, client, A.userId, 'two', top]))?.code).toBe('23505');
    expect(code(await A.c.post(`${base}/file-folders`, { on: 'client', id: client, name: 'ONE' }))).toEqual([409, 'FOLDER_EXISTS']);
    // Inside a folder of another record.
    expect((await sql(A.userId, `insert into file_folders (id, company_id, in_library, name, parent_folder_id, created_by) values (gen_random_uuid(), $1, true, 'x', $3, $2)`, [A.companyId, A.userId, top]))?.code).toBe('23514');
    expect((await A.c.post(`${base}/file-folders`, { on: 'library', name: 'x', parentId: top })).status).toBe(404);
    for (const name of ['', '  ', 'a/b', 'a\\b', 7, 'x'.repeat(121)]) expect((await A.c.post(`${base}/file-folders`, { on: 'client', id: client, name })).status, String(name)).toBe(400);
    expect((await A.c.put(`${base}/file-folders/${top}`, { name: 'First' })).body.name).toBe('First');
    // Not while something is in it.
    expect(code(await A.c.post(`${base}/file-folders/${top}/archive`))).toEqual([409, 'FOLDER_NOT_EMPTY']);
    expect((await sql(A.userId, `update file_folders set archived_at = now() where id = $1`, [top]))?.code).toBe('23514');
    const f = await add(A, 'client', client, { folderId: at });
    expect(code(await A.c.post(`${base}/file-folders/${at}/archive`))).toEqual([409, 'FOLDER_NOT_EMPTY']);
    await del(A, f.id);
    expect((await A.c.post(`${base}/file-folders/${at}/archive`)).status).toBe(200);
    expect((await up(A, 'client', client, { folderId: at })).status).toBe(404);
    expect((await sql(A.userId, `update file_folders set archived_at = null where id = $1`, [at]))?.code).toBe('42501');
    // The guard holds even where the column could be written.
    await kit.pg.exec(`set role axyon_owner; grant update (parent_folder_id) on file_folders to axyon_app; reset role`);
    try {
      expect((await sql(A.userId, `update file_folders set parent_folder_id = null where name = 'Two' and client_id = $1`, [client]))?.message).toMatch(/keeps its place/);
    } finally {
      await kit.pg.exec(`set role axyon_owner; revoke update (parent_folder_id) on file_folders from axyon_app; reset role`);
    }
  });
});

describe('versions', () => {
  it('keep the one before: a new row, the next number, the same folder, and both still open', async () => {
    const box = await folder(A, 'client', client, 'Drafts');
    const one = await add(A, 'client', client, { name: 'Terms.txt', data: b64('First words'), folderId: box });
    const two = await add(A, 'client', client, { name: 'Terms final.txt', data: b64('Second words'), versionOf: one.id });
    // Any version names the file.
    const three = await add(A, 'client', client, { name: 'Terms final 2.txt', data: b64('Third words'), versionOf: two.id });
    expect([one.version, two.version, three.version, three.versions, three.folderId]).toEqual([1, 2, 3, 3, box]);
    const shown = (await list(A, 'client', client)).files.filter((f) => f.folderId === box);
    expect(shown.map((f) => [f.id, f.version, f.versions])).toEqual([[three.id, 3, 3]]);
    const details = (await A.c.get(`${base}/attachments/${one.id}`)).body;
    expect(details.versions.map((v: F) => [v.id, v.version])).toEqual([[three.id, 3], [two.id, 2], [one.id, 1]]);
    expect((await A.c.get(`${base}/attachments/${one.id}/file`)).status).toBe(200);
    expect(Buffer.from((await kit.pg.query<{ b: Uint8Array }>(`select bytes as b from attachment_blobs where attachment_id = $1`, [one.id])).rows[0]!.b).toString()).toBe('First words');
    // Moving moves them all; removing removes them all.
    await A.c.put(`${base}/attachments/${three.id}/folder`, { folderId: null });
    expect((await row(one.id)).folder_id).toBeNull();
    expect((await sql(A.userId, `update attachments set deleted_at = now(), deleted_by = $2 where id = $1`, [three.id, A.userId]))?.message).toMatch(/removed together/);
    expect((await del(A, two.id)).status).toBe(200);
    for (const f of [one, two, three]) expect((await A.c.get(`${base}/attachments/${f.id}/file`)).status).toBe(404);
    expect((await up(A, 'client', client, { versionOf: one.id })).status).toBe(404);
  });

  it('are added by whoever added the file, or whoever edits its record, on that record alone', async () => {
    const accountants = await add(who.Accountant!, 'library');
    // Billing may add to the library, and not over someone else's file.
    expect((await up(who.Billing!, 'library', undefined, { versionOf: accountants.id })).status).toBe(403);
    const over = `insert into attachments (id, company_id, in_library, version_of, version_no, name, kind, mime, size_bytes, sha256, uploaded_by)
      values (gen_random_uuid(), $1, true, $3, 9, 'x.txt', 'text', 'text/plain', 1, decode(repeat('00', 32), 'hex'), $2)`;
    expect((await sql(who.Billing!.id, over, [A.companyId, who.Billing!.id, accountants.id]))?.code).toBe('42501');
    expect((await up(who.Accountant!, 'library', undefined, { versionOf: accountants.id })).status).toBe(201);
    const edited = await add(who.Librarian!, 'library', undefined, { versionOf: accountants.id });
    expect(edited.version).toBe(3);
    // Elsewhere, on a comment's file, both a folder and a version, or nothing at all.
    expect((await up(A, 'client', client, { versionOf: accountants.id })).status).toBe(404);
    expect((await up(A, 'library', undefined, { versionOf: NONE })).status).toBe(404);
    expect((await up(A, 'library', undefined, { versionOf: accountants.id, folderId: NONE })).status).toBe(400);
    const draft = await add(A, 'task', task, { draft: true });
    expect((await up(A, 'task', task, { versionOf: draft.id })).status).toBe(404);
    expect((await up(A, 'task', task, { draft: true, folderId: NONE })).status).toBe(400);
    expect((await B.c.post(`${B.base}/attachments`, { on: 'library', name: 'a.txt', data: b64('x'), versionOf: accountants.id })).status).toBe(404);
    expect((await sql(B.userId, over, [B.companyId, B.userId, accountants.id], B.companyId))?.code).toBe('23514');
  });

  it('are numbered by the database, whatever the statement says, and never renumbered', async () => {
    const f = await add(A, 'library');
    const id = '11111111-1111-4111-8111-111111111111';
    expect(await sql(A.userId, `insert into attachments (id, company_id, in_library, version_of, version_no, legal_hold, retention_kind, retention_until, portal_visible, name, kind, mime, size_bytes, sha256, uploaded_by)
      values ($4, $1, true, $3, 40, true, 'signed', '2099-01-01', true, 'x.txt', 'text', 'text/plain', 1, decode(repeat('00', 32), 'hex'), $2)`, [A.companyId, A.userId, f.id, id])).toBeNull();
    expect(await row(id)).toMatchObject({ version_no: 2, version_of: f.id, legal_hold: false, retention_kind: 'general', retention_until: null, portal_visible: false });
    for (const change of [`version_no = 1`, `version_of = id`, `portal_visible = true`, `name = 'y'`]) expect((await sql(A.userId, `update attachments set ${change} where id = $1`, [id]))?.code, change).toBe('42501');
  });
});

describe('how long files are kept', () => {
  it('keeps files on invoices for 7 years from the day they are added, from everyone', async () => {
    const f = await add(A, 'invoice', invoice);
    expect(f.keep).toMatchObject({ kind: 'tax_record', hold: false, kept: true });
    expect([inYears(7), `${inYears(7).slice(0, 5)}03-01`]).toContain(f.keep.until);
    expect(f.canRemove).toBe(false);
    const res = await del(A, f.id);
    expect(code(res)).toEqual([409, 'FILE_KEPT']);
    expect(res.body.error.message).toMatch(/^This file is kept until \d+ \w+ \d{4}/);
    // The company's owner, by SQL.
    expect((await sql(A.userId, removeSql, [f.id, A.userId]))?.message).toMatch(/being kept/);
    // Not by shortening it, clearing it, calling it something else, or all of that and removing it in one go.
    for (const change of [`retention_until = '2020-01-01'`, `retention_until = null`, `retention_kind = 'general', retention_until = null`, `retention_kind = 'contract'`,
      `retention_until = '2020-01-01', deleted_at = now(), deleted_by = app_user_id()`]) {
      expect((await sql(A.userId, `update attachments set ${change} where id = $1`, [f.id]))?.code, change).toBe('42501');
    }
    expect(code(await A.c.put(`${base}/attachments/${f.id}/keeping`, { kind: 'general' }))).toEqual([409, 'TAX_RECORD']);
    // Once its day has come it may go.
    await kit.pg.query(`update attachments set retention_until = $2 where id = $1`, [f.id, kenya()]);
    expect((await del(A, f.id)).status).toBe(200);
  });

  it('gives each kind its time, and an open contract no end until someone says so', async () => {
    const keep = (id: string, body: object, m: C = A) => m.c.put(`${base}/attachments/${id}/keeping`, body);
    const f = await add(A, 'client', client);
    expect((await keep(f.id, { kind: 'contract' })).body.keep).toEqual({ kind: 'contract', until: null, hold: false, kept: true });
    expect(code(await del(A, f.id))).toEqual([409, 'FILE_KEPT']);
    expect((await sql(A.userId, removeSql, [f.id, A.userId]))?.message).toMatch(/being kept/);
    expect(code(await keep(f.id, { kind: 'general' }))).toEqual([409, 'NO_END_DATE']);
    expect((await sql(A.userId, `update attachments set retention_kind = 'general' where id = $1`, [f.id]))?.code).toBe('42501');
    // A version added meanwhile is kept the same way.
    expect((await add(A, 'client', client, { versionOf: f.id })).keep).toMatchObject({ kind: 'contract', until: null, kept: true });
    const ended = await keep(f.id, { kind: 'contract', endsOn: '2027-06-30' });
    expect(ended.body.keep).toEqual({ kind: 'contract', until: '2034-06-30', hold: false, kept: true });
    // Later, never earlier.
    expect((await keep(f.id, { kind: 'contract', endsOn: '2028-06-30' })).body.keep.until).toBe('2035-06-30');
    expect(code(await keep(f.id, { kind: 'contract', endsOn: '2027-06-30' }))).toEqual([409, 'KEPT_LONGER']);
    expect((await keep(f.id, { kind: 'signed' })).body.keep).toMatchObject({ kind: 'signed', until: '2035-06-30' });
    expect(code(await keep(f.id, { kind: 'hr' }))).toEqual([400, 'END_DATE_NEEDED']);
    // A contract long over can go.
    const old = await add(A, 'client', client);
    expect((await keep(old.id, { kind: 'contract', endsOn: '2010-02-28', reason: 'Its own end date' })).body).toMatchObject({ canRemove: true, keep: { until: '2017-02-28', kept: false } });
    expect((await del(A, old.id)).status).toBe(200);
    for (const [body, c] of [[{ kind: 'secret' }, 'INVALID_KIND'], [{ kind: 'signed', endsOn: '2027-01-01' }, 'INVALID_DATE'], [{ kind: 'contract', endsOn: '2027-02-30' }, 'INVALID_DATE'], [{ kind: 'contract', endsOn: '2199-01-01' }, 'INVALID_DATE']] as const) {
      expect(code(await keep(f.id, body)), JSON.stringify(body)).toEqual([400, c]);
    }
    // 29 February runs to 1 March: never a day short.
    expect((await kit.pg.query<{ d: string }>(`select retention_end('2028-02-29', 7)::text as d`)).rows[0]!.d).toBe('2035-03-01');
  });

  it('is documents:admin’s to set, on any file they can see, and nobody else’s', async () => {
    const f = await add(A, 'client', client);
    const keeper = who.Keeper!;
    for (const role of ['Accountant', 'Viewer', 'Librarian', 'Employee']) {
      expect((await who[role]!.c.put(`${base}/attachments/${f.id}/keeping`, { kind: 'signed' })).status, role).toBe(403);
      expect((await who[role]!.c.put(`${base}/attachments/${f.id}/hold`, { on: true, reason: 'x' })).status, role).toBe(403);
    }
    // The Accountant edits clients, so SQL reaches the row: the guard says no.
    for (const change of [`legal_hold = true`, `retention_kind = 'signed', retention_until = '2099-01-01'`]) expect((await sql(who.Accountant!.id, `update attachments set ${change} where id = $1`, [f.id]))?.code).toBe('42501');
    expect((await keeper.c.put(`${base}/attachments/${f.id}/keeping`, { kind: 'signed' })).body.keep.kind).toBe('signed');
    // The keeper keeps, and neither moves nor removes.
    const free = await add(A, 'client', client);
    expect((await del(keeper, free.id)).status).toBe(403);
    expect((await sql(keeper.id, removeSql, [free.id, keeper.id]))?.code).toBe('42501');
    const box = await folder(A, 'client', client, 'Keeper');
    expect((await sql(keeper.id, `update attachments set folder_id = $2 where id = $1`, [free.id, box]))?.code).toBe('42501');
    // And not a file they can't see.
    const onProject = await add(A, 'project', project);
    expect((await keeper.c.put(`${base}/attachments/${onProject.id}/hold`, { on: true, reason: 'x' })).status).toBe(404);
    await asApp(kit, A.companyId, keeper.id, async (q) => expect((await q(`update attachments set legal_hold = true where id = $1 returning id`, [onProject.id])).rows).toEqual([]));
  });

  it('holds a file from everyone until the hold is lifted, every version of it, with a reason each time', async () => {
    const f = await add(A, 'client', client);
    const two = await add(A, 'client', client, { versionOf: f.id });
    const hold = (body: object) => A.c.put(`${base}/attachments/${f.id}/hold`, body);
    expect(code(await hold({ on: true }))).toEqual([400, 'REASON_NEEDED']);
    expect(code(await hold({ on: 'yes', reason: 'x' }))).toEqual([400, 'INVALID_FIELD']);
    expect((await hold({ on: true, reason: 'Dispute with Kilima' })).body.keep).toMatchObject({ hold: true, kept: true });
    expect([(await row(f.id)).legal_hold, (await row(two.id)).legal_hold]).toEqual([true, true]);
    expect((await add(A, 'client', client, { versionOf: f.id })).keep.hold).toBe(true);
    expect((await del(A, two.id)).body.error.message).toMatch(/on hold/);
    expect((await sql(A.userId, removeSql, [f.id, A.userId]))?.message).toMatch(/being kept/);
    expect((await sql(A.userId, `update attachments set legal_hold = false, deleted_at = now(), deleted_by = $2 where version_of = $1`, [f.id, A.userId]))?.message).toMatch(/being kept/);
    expect((await hold({ on: false, reason: 'Settled' })).body.canRemove).toBe(true);
    expect((await del(A, f.id)).status).toBe(200);
    const { rows } = await kit.pg.query<{ action: string; detail: { reason: string } }>(`select action, detail from audit_log where target_id = $1 and action like 'attachment.h%' order by id`, [f.id]);
    expect(rows.map((r) => [r.action, r.detail.reason])).toEqual([['attachment.held', 'Dispute with Kilima'], ['attachment.hold_lifted', 'Settled']]);
  });

  it('never frees the space of a file that must stay', async () => {
    const [held, gone] = [await add(A, 'client', client), await add(A, 'client', client)];
    await del(A, held.id);
    await del(A, gone.id);
    // Put on hold after it was removed, which only the tables' owner can do.
    await kit.pg.query(`update attachments set legal_hold = true where id = $1`, [held.id]);
    expect((await A.c.post(`${base}/attachments/space/free`)).status).toBe(200);
    const blob = async (id: string) => (await kit.pg.query(`select 1 from attachment_blobs where attachment_id = $1`, [id])).rows.length;
    expect([await blob(held.id), await blob(gone.id)]).toEqual([1, 0]);
  });

  it('stops a help desk message going while a file on it is kept', async () => {
    const req = (await A.c.post(`${base}/desk/requests`, { subject: 'Printer is stuck', clientId: client })).body.request;
    const msg = (await A.c.post(`${base}/desk/requests/${req.id}/messages`, { kind: 'note', body: 'See the photo' })).body;
    const id = msg.messageId as string;
    expect(id, JSON.stringify(msg)).toBeTruthy();
    const f = await add(A, 'ticket_message', id);
    expect(f.direct).toBe(false);
    await A.c.put(`${base}/attachments/${f.id}/hold`, { on: true, reason: 'Claim' });
    expect((await A.c.post(`${base}/desk/requests/${req.id}/messages/${id}/remove`)).body.error.code).toBe('FILE_KEPT');
    expect((await sql(A.userId, `update ticket_messages set removed_at = now(), removed_by = $2 where id = $1`, [id, A.userId]))?.message).toMatch(/being kept/);
    await A.c.put(`${base}/attachments/${f.id}/hold`, { on: false, reason: 'Over' });
    expect((await A.c.post(`${base}/desk/requests/${req.id}/messages/${id}/remove`)).status).toBe(200);
  });

  it('goes by the company’s own years, within the law’s least, and never shortens a date already set', async () => {
    const put = (kind: string, years: unknown, m: C = A) => m.c.put(`${base}/retention-rules/${kind}`, { years });
    const years = async () => Object.fromEntries((await A.c.get(`${base}/retention-rules`)).body.rules.map((r: { kind: string; years: number | null }) => [r.kind, r.years]));
    expect(await years()).toEqual({ tax_record: 7, contract: 7, signed: 7, hr: 5, general: null });
    for (const [kind, n] of [['tax_record', 4], ['hr', 4], ['contract', 0], ['signed', 31], ['signed', null], ['tax_record', null], ['tax_record', 6.5], ['general', '3']] as const) expect(code(await put(kind, n)), `${kind} ${n}`).toEqual([400, 'INVALID_YEARS']);
    expect((await put('nonsense', 5)).status).toBe(404);
    expect((await who.Librarian!.c.get(`${base}/retention-rules`)).status).toBe(403);
    expect((await put('signed', 9, who.Librarian!)).status).toBe(403);
    const direct = `insert into retention_rules (company_id, kind, keep_years, updated_by) values ($1, 'tax_record', $3, $2) on conflict (company_id, kind) do update set keep_years = excluded.keep_years`;
    expect((await sql(who.Accountant!.id, direct, [A.companyId, who.Accountant!.id, 9]))?.code).toBe('42501');
    expect((await sql(A.userId, direct, [A.companyId, A.userId, 4]))?.code).toBe('23514');
    expect((await sql(A.userId, direct, [A.companyId, A.userId, null]))?.code).toBe('23514');

    const before = await add(A, 'invoice', invoice);
    expect((await put('tax_record', 5)).body.rules[0]).toMatchObject({ kind: 'tax_record', years: 5, start: 7, least: 5, changed: { by: 'Ian Owner' } });
    expect((await row(before.id)).retention_until).toBe(before.keep.until);
    const after = await add(A, 'invoice', invoice);
    expect(after.keep.until!.slice(0, 4)).toBe(inYears(5).slice(0, 4));
    // A new version of the older file keeps the older, later date.
    expect((await add(A, 'invoice', invoice, { versionOf: before.id })).keep.until).toBe(before.keep.until);
    // Everything else, once the owner gives it a time: a draft has none until it is posted.
    await put('general', 2);
    const draft = await add(A, 'task', task, { draft: true });
    expect(draft).toMatchObject({ canRemove: true, keep: { until: null } });
    const other = await add(A, 'task', task, { draft: true });
    expect((await A.c.post(`${base}/tasks/${task}/comments`, { body: 'See this', attachmentIds: [other.id] })).status).toBe(201);
    expect((await row(other.id)).retention_until).toBe((await add(A, 'client', client)).keep.until);
    await put('general', null);
    await put('tax_record', 7);
    expect((await B.c.get(`${B.base}/retention-rules`)).body.rules[0]).toMatchObject({ years: 7, changed: null });
  });
});

describe('a file added by mistake (AP-026)', () => {
  const back = (m: C, id: string) => m.c.post(`${base}/attachments/${id}/take-back`);
  const mistake = (m: C, id: string, body: object = {}) => m.c.post(`${base}/attachments/${id}/mistake`, { reason: 'An ID card, wrong invoice', confirmed: true, ...body });
  const takeSql = `select take_back_file($1)`;
  const eraseSql = `select erase_mistaken_file($1, $2, $3)`;
  /** Made older than it is, which only the tables' owner can do. */
  const age = (id: string, hours: number) => kit.pg.query(`update attachments set added_at = now() - make_interval(hours => $2) where id = $1`, [id, hours]);
  const blobs = async (id: string) => (await kit.pg.query(`select 1 from attachment_blobs where attachment_id = $1`, [id])).rows.length;
  const record = async (id: string) => (await kit.pg.query<Record<string, unknown>>(`select how, name, size_bytes, encode(sha256, 'hex') as sha, added_by, removed_by, reason, kept_as from file_erasures where attachment_id = $1`, [id])).rows;

  it('is taken back within 24 hours by whoever added it or the owner, a tax record too, and nobody else', async () => {
    const f = await add(who.Billing!, 'invoice', invoice, { name: 'Wrong paper.txt' });
    const seen = async (m: C) => { const x = (await list(m, 'invoice', invoice)).files.find((y) => y.id === f.id) as F & { canTakeBack: boolean; canErase: boolean }; return [x.canRemove, x.canTakeBack, x.canErase]; };
    expect([await seen(who.Billing!), await seen(who.Accountant!), await seen(A)]).toEqual([[false, true, false], [false, false, false], [false, true, true]]);
    // The Accountant edits invoices, and still can't; nor can someone who can't see it, or another company.
    expect((await back(who.Accountant!, f.id)).status).toBe(403);
    expect((await back(who.Employee!, f.id)).status).toBe(404);
    expect((await B.c.post(`${B.base}/attachments/${f.id}/take-back`)).status).toBe(404);
    for (const [user, company] of [[who.Accountant!.id, A.companyId], [who.Employee!.id, A.companyId], [B.userId, B.companyId]] as const) expect((await sql(user, takeSql, [f.id], company))?.code).toBe('42501');
    // A person whose id is set on a company they don't belong to.
    expect((await sql(B.userId, takeSql, [f.id]))?.code).toBe('42501');

    expect((await back(who.Billing!, f.id)).status).toBe(200);
    expect(await blobs(f.id)).toBe(0);
    expect((await A.c.get(`${base}/attachments/${f.id}/file`)).status).toBe(404);
    expect(await record(f.id)).toEqual([{ how: 'taken_back', name: 'Wrong paper.txt', size_bytes: 10, sha: expect.stringMatching(/^[0-9a-f]{64}$/), added_by: who.Billing!.id, removed_by: who.Billing!.id, reason: null, kept_as: 'tax_record' }]);
    const history = (await A.c.get(`${base}/attachments?on=invoice&id=${invoice}`)).body.erased;
    expect(history).toContainEqual(expect.objectContaining({ id: f.id, how: 'taken_back', name: 'Wrong paper.txt', addedBy: 'billing', removedBy: 'billing' }));
    expect((await back(who.Billing!, f.id)).status).toBe(404);
    // The owner, for somebody else's; and by SQL, one's own.
    const g = await add(who.Billing!, 'invoice', invoice);
    expect((await back(A, g.id)).status).toBe(200);
    const h = await add(who.Accountant!, 'library');
    expect(await sql(who.Accountant!.id, takeSql, [h.id])).toBeNull();
    expect([await blobs(h.id), (await row(h.id)).erased]).toEqual([0, true]);
  });

  it('is too late after 24 hours by the database’s own clock, which nobody can set', async () => {
    const f = await add(who.Billing!, 'invoice', invoice);
    await age(f.id, 23);
    expect((await row(f.id)).erased).toBe(false);
    await age(f.id, 24);
    expect(code(await back(who.Billing!, f.id))).toEqual([409, 'TOO_LATE']);
    expect(code(await back(A, f.id))).toEqual([409, 'TOO_LATE']);
    for (const u of [who.Billing!.id, A.userId]) expect((await sql(u, takeSql, [f.id]))?.message).toMatch(/24 hours/);
    // Not by saying when it was added, now or on the way in.
    expect((await sql(A.userId, `update attachments set added_at = now() where id = $1`, [f.id]))?.code).toBe('42501');
    const id = '22222222-2222-4222-8222-222222222222';
    expect(await sql(A.userId, `insert into attachments (id, company_id, in_library, name, kind, mime, size_bytes, sha256, uploaded_by, added_at, erased, created_at)
      values ($3, $1, true, 'x.txt', 'text', 'text/plain', 1, decode(repeat('00', 32), 'hex'), $2, now() + interval '9 years', true, now() + interval '9 years')`, [A.companyId, A.userId, id])).toBeNull();
    expect((await kit.pg.query(`select added_at <= now() as sane, erased from attachments where id = $1`, [id])).rows).toEqual([{ sane: true, erased: false }]);
  });

  it('is not taken back on hold, or once a client has it; the owner can still take out the second', async () => {
    const f = await add(A, 'client', client);
    await A.c.put(`${base}/attachments/${f.id}/hold`, { on: true, reason: 'Audit' });
    expect(code(await back(A, f.id))).toEqual([409, 'FILE_KEPT']);
    expect(code(await mistake(A, f.id))).toEqual([409, 'FILE_KEPT']);
    expect((await sql(A.userId, takeSql, [f.id]))?.message).toMatch(/no such file/);
    expect((await sql(A.userId, eraseSql, [f.id, 'x', false]))?.message).toMatch(/on hold/);
    // Shown in the portal (which only its own part will do), and on a reply to the client.
    const shown = await add(A, 'client', client);
    await kit.pg.query(`update attachments set portal_visible = true where id = $1`, [shown.id]);
    const req = (await A.c.post(`${base}/desk/requests`, { subject: 'Send the photo', clientId: client })).body.request;
    const message = async (kind: string) => (await A.c.post(`${base}/desk/requests/${req.id}/messages`, { kind, body: 'Here' })).body.messageId as string;
    const reply = await add(A, 'ticket_message', await message('reply'));
    for (const x of [shown, reply]) {
      expect(code(await back(A, x.id))).toEqual([409, 'FILE_SENT']);
      expect((await sql(A.userId, takeSql, [x.id]))?.message).toMatch(/client has this/);
      expect((await mistake(A, x.id)).status).toBe(200);
    }
    expect((await back(A, (await add(A, 'ticket_message', await message('note'))).id)).status).toBe(200);
  });

  it('is taken out later by the company’s owner alone, with a reason and their word that it is no record', async () => {
    const f = await add(who.Accountant!, 'invoice', invoice, { name: 'Jane Doe ID 123.txt' });
    await age(f.id, 900);
    // Not even another holder of the Owner role, or whoever added it.
    const partner = await member(kit, A.companyId, 'partner@duka.example', 'Owner');
    for (const m of [partner, who.Accountant!, who.Keeper!, who.Employee!]) {
      expect((await mistake(m, f.id)).status).toBe(403);
      expect((await sql(m.id, eraseSql, [f.id, 'x', true]))?.code).toBe('42501');
    }
    expect((await sql(B.userId, eraseSql, [f.id, 'x', true], B.companyId))?.code).toBe('42501');
    expect(code(await mistake(A, f.id, { reason: ' ' }))).toEqual([400, 'REASON_NEEDED']);
    expect(code(await mistake(A, f.id, { reason: 'x'.repeat(501) }))).toEqual([400, 'TOO_LONG']);
    expect(code(await mistake(A, f.id, { blankName: 'yes' }))).toEqual([400, 'INVALID_FIELD']);
    const unsure = await mistake(A, f.id, { confirmed: undefined });
    expect(code(unsure)).toEqual([400, 'CONFIRM_NEEDED']);
    expect(unsure.body.error.message).toMatch(/Tax records must be kept for at least five years/);
    for (const reason of [null, '  ']) expect((await sql(A.userId, eraseSql, [f.id, reason, false]))?.code).toBe('23514');
    expect(await blobs(f.id)).toBe(1);

    expect((await mistake(A, f.id, { blankName: true })).status).toBe(200);
    expect(await blobs(f.id)).toBe(0);
    expect(await record(f.id)).toEqual([expect.objectContaining({ how: 'mistake', name: null, added_by: who.Accountant!.id, removed_by: A.userId, reason: 'An ID card, wrong invoice', kept_as: 'tax_record' })]);
    // The name is nowhere: not on the file, in its history, or in the log that can't be changed.
    expect((await row(f.id)).name).toBe('Name removed');
    expect(JSON.stringify((await A.c.get(`${base}/attachments?on=invoice&id=${invoice}`)).body)).not.toContain('Jane');
    expect((await kit.pg.query(`select 1 from audit_log where detail::text like '%Jane%'`)).rows).toEqual([]);
    expect((await kit.pg.query(`select detail->>'reason' as r from audit_log where action = 'attachment.mistake_removed' and target_id = $1`, [f.id])).rows).toEqual([{ r: 'An ID card, wrong invoice' }]);
  });

  it('goes one version at a time, and shows in what is left of the file’s history', async () => {
    const one = await add(A, 'invoice', invoice);
    const two = await add(A, 'invoice', invoice, { versionOf: one.id });
    expect((await back(A, two.id)).status).toBe(200);
    const left = (await A.c.get(`${base}/attachments/${one.id}`)).body;
    expect([left.file.id, left.versions.length, left.erased.map((e: { version: number }) => e.version)]).toEqual([one.id, 1, [2]]);
    // Its number is never used again, and the first can go while a later one stays.
    const three = await add(A, 'invoice', invoice, { versionOf: one.id });
    expect(three.version).toBe(3);
    expect((await mistake(A, one.id)).status).toBe(200);
    expect((await A.c.get(`${base}/attachments/${three.id}`)).body).toMatchObject({ canVersion: true, versions: [{ version: 3 }], erased: [{ version: 1 }, { version: 2 }] });
    expect((await add(A, 'invoice', invoice, { versionOf: three.id })).version).toBe(4);
  });

  it('leaves a record nobody can write, change or clear, seen by whoever sees where the file was', async () => {
    const f = await add(A, 'invoice', invoice);
    await back(A, f.id);
    await asApp(kit, A.companyId, who.Viewer!.id, async (q) => expect((await q(`select 1 from file_erasures where attachment_id = $1`, [f.id])).rows).toHaveLength(1));
    await asApp(kit, A.companyId, who.Employee!.id, async (q) => expect((await q(`select 1 from file_erasures`)).rows).toEqual([]));
    await asApp(kit, B.companyId, B.userId, async (q) => expect((await q(`select 1 from file_erasures`)).rows).toEqual([]));
    const live = await add(A, 'invoice', invoice);
    for (const s of [`update file_erasures set reason = 'x'`, `delete from file_erasures`, `truncate file_erasures`,
      `insert into file_erasures select * from file_erasures`, `delete from attachment_blobs where attachment_id = '${live.id}'`,
      `update attachments set erased = true, deleted_at = now(), deleted_by = '${A.userId}' where id = '${live.id}'`,
      `select erase_file('${live.id}', 'mistake', 'x', true)`, `select file_to_erase('${live.id}')`]) expect((await sql(A.userId, s))?.code, s).toBe('42501');
    // The settings the functions use open nothing by themselves.
    expect((await refusal(() => asApp(kit, A.companyId, A.userId, async (q) => {
      await q(`select set_config('app.attachment_space', 'on', true), set_config('app.attachment_usage', 'on', true)`);
      await q(`delete from attachment_blobs where attachment_id = $1`, [live.id]);
    })))?.code).toBe('42501');
    for (const s of [`update file_erasures set reason = 'x'`, `delete from file_erasures`]) expect((await refusal(() => kit.pg.exec(s)))?.message, s).toMatch(/not allowed/);
  });
});

describe('after the security review of ae2abd1', () => {
  const back = (m: C, id: string) => m.c.post(`${base}/attachments/${id}/take-back`);

  it('M1: the owner can have the name of a file taken back removed, once, and the rest of the record stays', async () => {
    const f = await add(who.Billing!, 'invoice', invoice, { name: 'Amina Test result.txt' });
    expect((await back(who.Billing!, f.id)).status).toBe(200);
    const url = `${base}/attachments/${f.id}/remove-name`;
    const record = async () => (await kit.pg.query<Record<string, unknown>>(`select * from file_erasures where attachment_id = $1`, [f.id])).rows[0]!;
    const before = await record();
    for (const m of [who.Billing!, who.Accountant!, who.Keeper!]) {
      expect((await m.c.post(url, { reason: 'x' })).status).toBe(403);
      expect((await sql(m.id, `select remove_file_name($1, 'x')`, [f.id]))?.code).toBe('42501');
    }
    expect((await sql(B.userId, `select remove_file_name($1, 'x')`, [f.id], B.companyId))?.code).toBe('42501');
    expect(code(await A.c.post(url, { reason: ' ' }))).toEqual([400, 'REASON_NEEDED']);
    expect((await sql(A.userId, `select remove_file_name($1, ' ')`, [f.id]))?.code).toBe('23514');
    // Only a file that was taken out.
    const live = await add(A, 'invoice', invoice);
    expect((await A.c.post(`${base}/attachments/${live.id}/remove-name`, { reason: 'x' })).status).toBe(404);
    expect((await sql(A.userId, `select remove_file_name($1, 'x')`, [live.id]))?.code).toBe('42501');
    expect((await row(live.id)).name).toBe('Paper.txt');

    expect((await A.c.post(url, { reason: 'The name says who' })).body).toMatchObject({ name: null, nameRemoved: { by: 'Ian Owner', reason: 'The name says who' } });
    const after = await record();
    expect(after).toEqual({ ...before, name: null, name_removed_by: A.userId, name_removed_at: expect.any(Date), name_reason: 'The name says who' });
    expect((await row(f.id)).name).toBe('Name removed');
    expect(JSON.stringify((await A.c.get(`${base}/attachments?on=invoice&id=${invoice}`)).body)).not.toContain('Amina');
    expect((await kit.pg.query(`select 1 from audit_log where detail::text like '%Amina%'`)).rows).toEqual([]);
    expect((await kit.pg.query(`select 1 from audit_log where action = 'attachment.name_removed' and target_id = $1`, [f.id])).rows).toHaveLength(1);
    // Once, and nothing else about it, whoever asks: the tables' own superuser included.
    expect(code(await A.c.post(url, { reason: 'Again' }))).toEqual([409, 'NAME_REMOVED']);
    for (const change of [`name = 'Back again'`, `name_reason = 'Other'`, `reason = 'Other'`]) expect((await refusal(() => kit.pg.query(`update file_erasures set ${change} where attachment_id = $1`, [f.id])))?.message, change).toMatch(/not allowed/);
    const other = await add(A, 'library');
    await back(A, other.id);
    expect((await refusal(() => kit.pg.query(`update file_erasures set name = null, name_removed_by = $2, name_removed_at = now(), name_reason = 'x', size_bytes = 1 where attachment_id = $1`, [other.id, A.userId])))?.message).toMatch(/not allowed/);
  });

  it('L1: taking back says the same of no file, someone else’s, one on hold and another company’s', async () => {
    const theirs = await add(A, 'invoice', invoice);
    const held = await add(A, 'invoice', invoice);
    await A.c.put(`${base}/attachments/${held.id}/hold`, { on: true, reason: 'Audit' });
    const ownHeld = await add(who.Billing!, 'invoice', invoice);
    await A.c.put(`${base}/attachments/${ownHeld.id}/hold`, { on: true, reason: 'Audit' });
    const ask = (user: string, id: string, company = A.companyId) => sql(user, `select take_back_file($1)`, [id], company);
    const nothing = await ask(who.Employee!.id, NONE);
    expect(nothing).toMatchObject({ code: '42501' });
    for (const id of [theirs.id, held.id, ownHeld.id]) expect(await ask(who.Employee!.id, id)).toEqual(nothing);
    expect(await ask(who.Billing!.id, ownHeld.id)).toEqual(nothing);
    expect(await ask(A.userId, held.id)).toEqual(nothing);
    expect(await ask(B.userId, theirs.id, B.companyId)).toEqual(nothing);
  });

  it('L2: only the owner says a contract ended before today, with a reason that stays on record', async () => {
    const f = await add(A, 'client', client);
    const two = await add(A, 'client', client, { versionOf: f.id });
    const keep = (m: C, body: object) => m.c.put(`${base}/attachments/${two.id}/keeping`, body);
    await keep(who.Keeper!, { kind: 'contract' });
    expect((await keep(who.Keeper!, { kind: 'contract', endsOn: '1990-01-01', reason: 'x' })).status).toBe(403);
    expect(code(await keep(A, { kind: 'contract', endsOn: '1990-01-01' }))).toEqual([400, 'REASON_NEEDED']);
    // By SQL: not by the keeper, and by the owner only through the one function; and never a date without end.
    const set = `update attachments set retention_until = $2::date where version_of = $1`;
    for (const user of [who.Keeper!.id, A.userId]) {
      for (const d of ['1997-01-01', '-infinity', 'infinity', '2999-01-01']) expect((await sql(user, set, [f.id, d]))?.code, d).toBe('42501');
    }
    const say = `select say_it_ended($1, $2, $3::date, $4)`;
    expect((await sql(who.Keeper!.id, say, [f.id, 'contract', '1990-01-01', 'x']))?.code).toBe('42501');
    expect((await sql(B.userId, say, [f.id, 'contract', '1990-01-01', 'x'], B.companyId))?.code).toBe('42501');
    for (const [kind, d, why] of [['contract', '1990-01-01', ' '], ['general', '1990-01-01', 'x'], ['contract', '-infinity', 'x'], ['contract', '2999-01-01', 'x'], ['contract', null, 'x']]) expect((await sql(A.userId, say, [f.id, kind, d, why]))?.code, `${kind} ${d}`).toBe('23514');
    const onInvoice = await add(A, 'invoice', invoice);
    expect((await sql(A.userId, say, [onInvoice.id, 'contract', '1990-01-01', 'x']))?.code).toBe('42501');
    expect((await sql(A.userId, `update attachments set retention_until = 'infinity' where id = $1`, [onInvoice.id]))?.code).toBe('42501');
    expect((await sql(A.userId, removeSql, [f.id, A.userId]))?.message).toMatch(/being kept/);

    // The keeper may still say it ends today or later.
    expect((await keep(who.Keeper!, { kind: 'contract', endsOn: inYears(1).replace(/-02-29$/, '-02-28') })).status).toBe(200);
    const old = await add(A, 'client', client);
    await A.c.put(`${base}/attachments/${old.id}/keeping`, { kind: 'contract' });
    expect((await A.c.put(`${base}/attachments/${old.id}/keeping`, { kind: 'contract', endsOn: '2012-05-31', reason: 'Its own end date' })).body.keep).toMatchObject({ until: '2019-05-31', kept: false });
    expect((await A.c.get(`${base}/attachments/${old.id}`)).body.pastEnds).toEqual([{ kind: 'contract', endsOn: '2012-05-31', reason: 'Its own end date', by: 'Ian Owner', at: expect.any(String) }]);
    expect((await sql(A.userId, say, [old.id, 'contract', '2011-01-01', 'Earlier']))?.message).toMatch(/never moves earlier/);
    for (const s of [`update file_past_ends set reason = 'x'`, `delete from file_past_ends`, `truncate file_past_ends`, `insert into file_past_ends select * from file_past_ends`]) expect((await sql(A.userId, s))?.code, s).toBe('42501');
    for (const s of [`update file_past_ends set reason = 'x'`, `delete from file_past_ends`]) expect((await refusal(() => kit.pg.exec(s)))?.message, s).toMatch(/not allowed/);
    await asApp(kit, A.companyId, who.Employee!.id, async (q) => expect((await q(`select 1 from file_past_ends`)).rows).toEqual([]));
    await asApp(kit, B.companyId, B.userId, async (q) => expect((await q(`select 1 from file_past_ends`)).rows).toEqual([]));
  });

  it('L3: a hold set by SQL on one version holds them all, and lifts from them all', async () => {
    const one = await add(A, 'invoice', invoice);
    const two = await add(A, 'invoice', invoice, { versionOf: one.id });
    const holds = async () => [(await row(one.id)).legal_hold, (await row(two.id)).legal_hold];
    const hold = `update attachments set legal_hold = $2 where id = $1`;
    expect(await sql(who.Keeper!.id, hold, [two.id, true])).toBeNull();
    expect(await holds()).toEqual([true, true]);
    for (const id of [one.id, two.id]) expect((await sql(A.userId, `select erase_mistaken_file($1, 'x', false)`, [id]))?.message).toMatch(/on hold/);
    expect(await sql(who.Keeper!.id, hold, [one.id, false])).toBeNull();
    expect(await holds()).toEqual([false, false]);
    // Even where a hold sits on one version alone (which only the tables' owner could do).
    await kit.pg.exec(`set role axyon_owner; alter table attachments disable trigger attachments_hold_spreads; reset role`);
    await kit.pg.query(hold, [two.id, true]);
    await kit.pg.exec(`set role axyon_owner; alter table attachments enable trigger attachments_hold_spreads; reset role`);
    expect((await sql(A.userId, `select erase_mistaken_file($1, 'x', false)`, [one.id]))?.message).toMatch(/on hold/);
  });

  it('L4: a record holds 200 folders, and one person makes 200 in a day', async () => {
    const many = `insert into file_folders (id, company_id, quote_id, name, created_by) select gen_random_uuid(), $1, $2, 'F' || g, $3 from generate_series(1, $4::int) g`;
    const quote = async () => (await A.c.post(`${base}/quotes`, { clientId: client, issueDate: kenya(), validDays: 30, lines: [line('Support', 1_000_00)] })).body.id as string;
    const [q1, q2] = [await quote(), await quote()];
    const b = who.Billing!;
    expect((await sql(b.id, many, [A.companyId, q1, b.id, 201]))?.message).toMatch(/up to 200/);
    expect(await sql(b.id, many, [A.companyId, q1, b.id, 200])).toBeNull();
    expect((await sql(who.Accountant!.id, `insert into file_folders (id, company_id, quote_id, name, created_by) values (gen_random_uuid(), $1, $2, 'One more', $3)`, [A.companyId, q1, who.Accountant!.id]))?.message).toMatch(/up to 200 folders/);
    expect(code(await who.Accountant!.c.post(`${base}/file-folders`, { on: 'quote', id: q1, name: 'One more' }))).toEqual([409, 'TOO_MANY_FOLDERS']);
    // The function that counts reads past the policies: for the app alone.
    expect((await kit.pg.query(`select r.rolname from pg_roles r where r.rolname like 'axyon_%' and r.rolname <> 'axyon_owner' and has_function_privilege(r.oid, 'folder_ceiling(file_folders)', 'execute')`)).rows).toEqual([{ rolname: 'axyon_app' }]);
    // And it answers about the caller's own folder only: not another company's record or people, nor a colleague's day (review, N1).
    const asks = async (user: string, company: string, by: string, q: string) => asApp(kit, company, user, async (query) =>
      (await query(`select folder_ceiling(jsonb_populate_record(null::file_folders, jsonb_build_object('company_id', $1::text, 'quote_id', $2::text, 'created_by', $3::text, 'in_library', false))) as c`, [A.companyId, q, by])).rows[0].c);
    expect(await asks(b.id, A.companyId, b.id, q1)).toBe('record');
    expect(await asks(b.id, A.companyId, b.id, q2)).toBe('person');
    expect([await asks(B.userId, B.companyId, b.id, q1), await asks(B.userId, B.companyId, B.userId, q1), await asks(who.Viewer!.id, A.companyId, b.id, q2)]).toEqual([null, null, null]);
    // Elsewhere, the person has had their day's worth, whatever time they say it is.
    const late = await sql(b.id, `insert into file_folders (id, company_id, quote_id, name, created_by, created_at) values (gen_random_uuid(), $1, $2, 'Next', $3, now() - interval '9 days')`, [A.companyId, q2, b.id]);
    expect(late?.message).toMatch(/in a day/);
    const res = await b.c.post(`${base}/file-folders`, { on: 'quote', id: q2, name: 'Next' });
    expect([...code(res), res.body.error.message]).toEqual([409, 'TOO_MANY_FOLDERS', expect.stringMatching(/tomorrow/)]);
    expect((await who.Accountant!.c.post(`${base}/file-folders`, { on: 'quote', id: q2, name: 'Next' })).status).toBe(201);
  });
});

describe('who opened a file', () => {
  it('counts one row a day for each person, and shows it to whoever edits the record alone', async () => {
    const f = await add(A, 'client', client);
    for (let i = 0; i < 3; i++) expect((await who.Viewer!.c.get(`${base}/attachments/${f.id}/file`)).status).toBe(200);
    await who.Billing!.c.get(`${base}/attachments/${f.id}/file`);
    const rows = async () => (await kit.pg.query<{ user_id: string; opens: number }>(`select user_id, opens from file_opens where attachment_id = $1 order by opens desc`, [f.id])).rows;
    expect(await rows()).toEqual([{ user_id: who.Viewer!.id, opens: 3 }, { user_id: who.Billing!.id, opens: 1 }]);
    // Yesterday's opening is another day; a newer version's opening is the same file's.
    await kit.pg.query(`insert into file_opens (company_id, attachment_id, user_id) values ($1, $2, $3)`, [A.companyId, f.id, who.Accountant!.id]);
    await kit.pg.exec(`set role axyon_owner; alter table file_opens disable trigger file_opens_guard; reset role`);
    await kit.pg.query(`update file_opens set day = day - 1, last_at = last_at - interval '1 day' where user_id = $1`, [who.Accountant!.id]);
    await kit.pg.exec(`set role axyon_owner; alter table file_opens enable trigger file_opens_guard; reset role`);
    const two = await add(A, 'client', client, { versionOf: f.id });
    await who.Accountant!.c.get(`${base}/attachments/${two.id}/file`);
    const seen = (await who.Accountant!.c.get(`${base}/attachments/${two.id}`)).body;
    expect(seen.opens.map((o: { name: string; days: number; version: number }) => [o.name, o.days, o.version])).toEqual([['accountant', 2, 2], [expect.any(String), 1, 1], [expect.any(String), 1, 1]]);
    // The Viewer sees the versions, and not who opened them.
    const viewer = (await who.Viewer!.c.get(`${base}/attachments/${f.id}`)).body;
    expect([viewer.versions.length, viewer.opens, viewer.file.canSeeOpens]).toEqual([2, null, false]);
    await asApp(kit, A.companyId, who.Viewer!.id, async (q) => expect((await q(`select distinct user_id from file_opens where attachment_id = $1`, [f.id])).rows).toEqual([{ user_id: who.Viewer!.id }]));
    expect((await who.Employee!.c.get(`${base}/attachments/${f.id}`)).status).toBe(404);
  });

  it('can’t be written for someone else, backdated, rewritten or cleared', async () => {
    const f = await add(A, 'client', client);
    const v = who.Viewer!.id;
    const insert = `insert into file_opens (company_id, attachment_id, user_id) values ($1, $2, $3)`;
    expect((await sql(v, insert, [A.companyId, f.id, A.userId]))?.code).toBe('42501');
    expect((await sql(who.Employee!.id, insert, [A.companyId, f.id, who.Employee!.id]))?.code).toBe('42501');
    expect((await sql(B.userId, insert, [B.companyId, f.id, B.userId], B.companyId))?.code).toBe('42501');
    expect((await sql(v, `insert into file_opens (company_id, attachment_id, user_id, day) values ($1, $2, $3, '2020-01-01')`, [A.companyId, f.id, v]))?.code).toBe('42501');
    expect(await sql(v, insert, [A.companyId, f.id, v])).toBeNull();
    // Whatever number is written, it goes up by one.
    expect(await sql(v, `update file_opens set opens = 900 where attachment_id = $1`, [f.id])).toBeNull();
    expect((await kit.pg.query<{ opens: number }>(`select opens from file_opens where attachment_id = $1`, [f.id])).rows).toEqual([{ opens: 2 }]);
    for (const s of [`update file_opens set last_at = now()`, `delete from file_opens`, `truncate file_opens`]) expect((await sql(v, s))?.code, s).toBe('42501');
  });
});

describe('the new tables', () => {
  it('hold every row to its company, and give the app no more than it needs', async () => {
    const { rows } = await kit.pg.query<{ t: string; ok: boolean }>(`select relname as t, relrowsecurity and relforcerowsecurity as ok from pg_class where relname in ('file_folders', 'file_erasures', 'file_past_ends', 'retention_rules', 'file_opens', 'attachments') order by 1`);
    expect(rows.map((r) => r.ok)).toEqual([true, true, true, true, true, true]);
    const { rows: grants } = await kit.pg.query<{ g: string }>(`select distinct grantee || ' ' || privilege_type as g from information_schema.role_table_grants
      where table_name in ('file_folders', 'retention_rules', 'file_opens') and grantee <> 'axyon_owner' order by 1`);
    expect(grants.map((r) => r.g)).toEqual(['axyon_app INSERT', 'axyon_app SELECT']);
    for (const t of ['file_folders', 'retention_rules', 'file_opens']) expect((await refusal(() => kit.pg.exec(`truncate ${t} cascade`)))?.message, t).toMatch(/not allowed/);
    await asApp(kit, B.companyId, B.userId, async (q) => {
      for (const t of ['file_folders', 'retention_rules', 'file_opens']) expect((await q(`select 1 from ${t}`)).rows, t).toEqual([]);
    });
  });
});
