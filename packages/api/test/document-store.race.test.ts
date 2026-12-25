import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db.js';
import { readAttachment, removeAttachment, uploadAttachment } from '../src/services/attachments.js';
import { archiveFolder, createFolder, holdFile, takeBackFile } from '../src/services/document-store.js';
import { clientAddress } from '../src/security/client-address.js';
import { signUp } from '../src/services/onboarding.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Several people at one file at the same moment, on real PostgreSQL (migration 0050): versions numbered
// once each, a file never half removed, no file left in a folder that is gone, a hold never beaten by a
// removal already on its way, and every opening counted.

describe.skipIf(!RACE_PG_URL)('one file, several people at once', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  const act = <T>(fn: (sql: Sql, a: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  const data = Buffer.from('Some words').toString('base64');
  const add = (extra: object = {}) => act((sql, a) => uploadAttachment(sql, db.deps, a, { on: 'library', name: 'Paper.txt', data, ...extra }));
  const rows = async (id: string) => (await db.pool.query<{ version_no: number; live: boolean; legal_hold: boolean }>(`select version_no, deleted_at is null as live, legal_hold from attachments where version_of = $1 order by 1`, [id])).rows;
  /** Plain SQL as the app role: only the database's own guards, none of the API's care. */
  const raw = (text: string, params: unknown[]) => db.deps.db.run('axyon_app', { companyId, userId }, (sql) => sql.query(text, params));

  beforeAll(async () => {
    db = await makeRaceDb();
    ({ companyId, userId } = await signUp(db.deps, { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'race@x.example', password: 'Nairobi rains in November' }, clientAddress(undefined)));
  }, 60_000);
  afterAll(async () => { await db?.close(); });

  it('numbers each version once, through the API and by SQL together', async () => {
    const f = await add();
    const insert = `insert into attachments (id, company_id, in_library, version_of, name, kind, mime, size_bytes, sha256, uploaded_by)
      values (gen_random_uuid(), $1, true, $2, 'x.txt', 'text', 'text/plain', 1, decode(repeat('00', 32), 'hex'), $3)`;
    const all = await Promise.allSettled([...Array.from({ length: 5 }, () => add({ versionOf: f.id })), ...Array.from({ length: 4 }, () => raw(insert, [companyId, f.id, userId]))]);
    expect(all.filter((r) => r.status === 'rejected')).toEqual([]);
    expect((await rows(f.id)).map((r) => r.version_no)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('removes a file whole or not at all while a version is being added', async () => {
    for (let n = 0; n < 12; n++) {
      const f = await add();
      const remove = n % 2 ? () => act((sql, a) => removeAttachment(sql, a, f.id))
        : () => raw(`update attachments set deleted_at = now(), deleted_by = $2 where version_of = $1 and deleted_at is null`, [f.id, userId]);
      await Promise.allSettled([remove(), add({ versionOf: f.id })]);
      expect(new Set((await rows(f.id)).map((r) => r.live)).size).toBe(1);
    }
  });

  it('never leaves a file in a folder that was put away', async () => {
    for (let n = 0; n < 10; n++) {
      const folder = (await act((sql, a) => createFolder(sql, db.deps, a, { on: 'library', name: `Box ${n}` }))).id;
      await Promise.allSettled([act((sql, a) => archiveFolder(sql, a, folder)), add({ folderId: folder })]);
      const { rows: bad } = await db.pool.query(`select 1 from attachments a join file_folders f on f.id = a.folder_id where f.id = $1 and f.archived_at is not null and a.deleted_at is null`, [folder]);
      expect(bad).toEqual([]);
    }
  });

  it('lets a hold or a removal win, never both', async () => {
    for (let n = 0; n < 12; n++) {
      const f = await add();
      await add({ versionOf: f.id });
      await Promise.allSettled([act((sql, a) => holdFile(sql, a, f.id, { on: true, reason: 'Audit' })), act((sql, a) => removeAttachment(sql, a, f.id))]);
      const after = await rows(f.id);
      expect(after.every((r) => r.live && r.legal_hold) || after.every((r) => !r.live && !r.legal_hold), JSON.stringify(after)).toBe(true);
    }
  });

  it('lets a hold or a taking back win, never both, and takes a file back once', async () => {
    for (let n = 0; n < 12; n++) {
      const f = await add();
      const back = () => act((sql, a) => takeBackFile(sql, a, f.id));
      await Promise.allSettled([act((sql, a) => holdFile(sql, a, f.id, { on: true, reason: 'Audit' })), n % 2 ? back() : raw(`select take_back_file($1)`, [f.id]), back()]);
      const [after] = await rows(f.id);
      const { rows: left } = await db.pool.query<{ blobs: number; records: number }>(`select (select count(*)::int from attachment_blobs where attachment_id = $1) as blobs, (select count(*)::int from file_erasures where attachment_id = $1) as records`, [f.id]);
      expect([after!.live, after!.legal_hold, left[0]!.blobs, left[0]!.records]).toEqual(after!.live ? [true, true, 1, 0] : [false, false, 0, 1]);
    }
  });

  it('counts every opening in the one row of the day', async () => {
    const f = await add();
    await Promise.all(Array.from({ length: 8 }, () => act((sql, a) => readAttachment(sql, a, f.id, false))));
    expect((await db.pool.query(`select opens from file_opens where attachment_id = $1`, [f.id])).rows).toEqual([{ opens: 8 }]);
  });
});
