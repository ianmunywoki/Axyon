import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db.js';
import { createClient, updateClient } from '../src/services/clients.js';
import { addContact, archiveContact, listContacts, makePrimaryContact } from '../src/services/contacts.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { clientAddress } from '../src/security/client-address.js';
import { signUp } from '../src/services/onboarding.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Two people changing one client's people at the same moment, on real PostgreSQL: always one main
// contact, always the one on the client, and nobody's change lost or stuck (migration 0030).

describe.skipIf(!RACE_PG_URL)('a client’s people, changed by several at once', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  const act = <T>(fn: (sql: Sql, a: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  let seq = 0;
  const client = () => act((sql, a) => createClient(sql, db.deps, a, { name: `Client ${++seq}`, kraPin: `P05100000${seq}A`, contactName: 'First', email: `first${seq}@x.example` }));

  beforeAll(async () => {
    db = await makeRaceDb();
    ({ companyId, userId } = await signUp(db.deps, { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'race@x.example', password: 'Nairobi rains in November' }, clientAddress(undefined)));
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });

  it('leaves one main contact, the client’s, whoever chose last', async () => {
    const c = await client();
    const ids: string[] = [];
    for (let n = 0; n < 6; n++) ids.push((await act((sql, a) => addContact(sql, db.deps, a, c.id, { name: `P${n}`, email: `p${n}@x.example` }))).contact.id);
    const results = await Promise.allSettled([
      ...ids.map((id) => act((sql, a) => makePrimaryContact(sql, a, c.id, id))),
      ...[1, 2, 3].map((n) => act((sql, a) => updateClient(sql, a, c.id, { notes: `Note ${n}` }))),
    ]);
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const { contacts } = await act((sql, a) => listContacts(sql, a, c.id));
    expect(contacts).toHaveLength(7);
    expect(contacts.filter((p) => p.primary)).toHaveLength(1);
    const { rows } = await db.pool.query(`select contact_name, email from clients where id = $1`, [c.id]);
    expect(rows[0]).toEqual({ contact_name: contacts[0]!.name, email: contacts[0]!.email });
    // Nobody's details were written over by a client saved at the same moment.
    expect(contacts.map((p) => p.name).sort()).toEqual(['First', 'P0', 'P1', 'P2', 'P3', 'P4', 'P5']);
  });

  it('takes one of two people with the same email, and never archives the main contact while another is added', async () => {
    const c = await client();
    const twice = await Promise.allSettled([1, 2].map(() => act((sql, a) => addContact(sql, db.deps, a, c.id, { name: 'Same', email: 'same@x.example' }))));
    expect(twice.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((twice.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'DUPLICATE_CONTACT_EMAIL' });

    for (let n = 0; n < 5; n++) {
      const d = await client();
      const main = (await act((sql, a) => listContacts(sql, a, d.id))).contacts[0]!;
      await Promise.allSettled([act((sql, a) => archiveContact(sql, a, d.id, main.id)), act((sql, a) => addContact(sql, db.deps, a, d.id, { name: 'Next', email: 'next@x.example' }))]);
      // Whichever went first, the client has one main contact.
      expect((await act((sql, a) => listContacts(sql, a, d.id))).contacts.filter((p) => p.primary)).toHaveLength(1);
    }
  });
});
