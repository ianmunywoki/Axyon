import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db.js';
import { eraseMistake } from '../src/services/document-store.js';
import { makeDocument, previewDocument } from '../src/services/doc-merge.js';
import { createTemplate, saveTemplate } from '../src/services/doc-templates.js';
import { signUp } from '../src/services/onboarding.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { clientAddress } from '../src/security/client-address.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Several people at one template at the same moment, on real PostgreSQL (migration doc_templates): versions
// numbered once each, no change written over unseen, and no document made of anything but what was shown.

describe.skipIf(!RACE_PG_URL)('one template, several people at once', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  const act = <T>(fn: (sql: Sql, a: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  const text = (t: string) => [{ type: 'paragraph', text: t }];
  const versions = async (id: string) => (await db.pool.query<{ version_no: number }>(`select version_no from doc_template_versions where template_id = $1 order by 1`, [id])).rows.map((r) => r.version_no);

  beforeAll(async () => {
    db = await makeRaceDb();
    ({ companyId, userId } = await signUp(db.deps, { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'race@x.example', password: 'Nairobi rains in November' }, clientAddress('203.0.113.9')));
  }, 60_000);
  afterAll(async () => { await db?.close(); });

  it('numbers each version once by SQL, and lets one of several saves through the API', async () => {
    const t = await act((sql, a) => createTemplate(sql, db.deps, a, { kind: 'letter', name: 'One', blocks: text('One') }));
    const saves = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => act((sql, a) => saveTemplate(sql, db.deps, a, t.id, { blocks: text(`Mine ${i}`), from: 1 }))));
    expect(saves.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(saves.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason.code === 'TEMPLATE_CHANGED')).toBe(true);
    const raw = () => db.deps.db.run('axyon_app', { companyId, userId }, (sql) => sql.query(`insert into doc_template_versions (id, company_id, template_id, blocks, created_by) values (gen_random_uuid(), $1, $2, '[{"type":"page_break"}]', $3)`, [companyId, t.id, userId]));
    await Promise.all(Array.from({ length: 6 }, raw));
    expect(await versions(t.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('makes the document that was shown or none, while the template is changed; and its words go with its file', async () => {
    const t = await act((sql, a) => createTemplate(sql, db.deps, a, { kind: 'letter', name: 'Two', blocks: text('Words 1') }));
    let made = 0;
    for (let n = 1; n <= 8; n++) {
      const look = await previewDocument(db.deps, act, { templateId: t.id });
      const [doc] = await Promise.allSettled([
        makeDocument(db.deps, act, { templateId: t.id, fingerprint: look.fingerprint, on: { type: 'library', id: null } }),
        new Promise((r) => setTimeout(r, n * n * 60)).then(() => act((sql, a) => saveTemplate(sql, db.deps, a, t.id, { blocks: text(`Words ${n + 1}`), from: n }))),
      ]);
      if (doc.status === 'rejected') { expect(doc.reason.code).toBe('CHANGED_SINCE'); continue; }
      made++;
      const { rows } = await db.pool.query<{ words: string }>(`select resolved #>> '{doc,blocks,0,text}' as words from generated_documents where id = $1`, [doc.value.id]);
      expect(rows[0]!.words).toBe(`Words ${n}`);
      await act((sql, a) => eraseMistake(sql, a, doc.value.file.id, { reason: 'Test', confirmed: true }));
      expect((await db.pool.query(`select 1 from generated_documents where id = $1 and resolved is null and cleared_at is not null`, [doc.value.id])).rows).toHaveLength(1);
    }
    expect(made).toBeGreaterThan(0);
    expect(await versions(t.id)).toHaveLength(9);
  }, 60_000);
});
