import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db.js';
import { createClient } from '../src/services/clients.js';
import { addMessage, createRequest, getRequest, mergeRequest, moveRequest } from '../src/services/desk.js';
import { clientAddress } from '../src/security/client-address.js';
import { signUp } from '../src/services/onboarding.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Requests raised, answered, closed and merged at the same moment, on real PostgreSQL (migration 0044).

describe.skipIf(!RACE_PG_URL)('the help desk, used by several at once', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  const act = <T>(fn: (sql: Sql, a: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  const raise = (subject = 'x') => act((sql, a) => createRequest(sql, db.deps, a, { subject })).then((r) => r.request);
  const older = () => db.pool.query(`update tickets set created_at = created_at - interval '2 hours'`);

  beforeAll(async () => {
    db = await makeRaceDb();
    ({ companyId, userId } = await signUp(db.deps, { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'desk-race@x.example', password: 'Nairobi rains in November' }, clientAddress(undefined)));
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });

  it('gives every request its own number, with no gap, failures included', async () => {
    // Half through the API, which takes the company's lock, and half by plain SQL, which doesn't. Some fail.
    const bySql = (subject: string) => act(async (sql) => void (await sql.query(`insert into tickets (company_id, subject, created_by) values ($1, $2, $3)`, [companyId, subject, userId])));
    const results = await Promise.allSettled(Array.from({ length: 24 }, (_, i) => (i % 4 === 3 ? bySql('') : i % 2 ? bySql(`s${i}`) : raise(`a${i}`))));
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(6);
    const { rows } = await db.pool.query<{ seq: number }>(`select seq from tickets order by seq`);
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    await older();
  });

  it('lets nobody past thirty in an hour by asking at once', async () => {
    const results = await Promise.allSettled(Array.from({ length: 36 }, () => act(async (sql) => void (await sql.query(`insert into tickets (company_id, subject, created_by) values ($1, 'x', $2)`, [companyId, userId])))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(30);
    await older();
  });

  it('writes no message into a request closed at the same moment, and loses no reply', async () => {
    for (let i = 0; i < 6; i++) {
      const r = await raise();
      const results = await Promise.allSettled([
        act((sql, a) => moveRequest(sql, a, r.id, { status: 'closed' })),
        ...[1, 2, 3].map((n) => act((sql, a) => addMessage(sql, db.deps, a, r.id, { kind: 'reply', body: `Reply ${n}` }))),
      ]);
      for (const x of results) if (x.status === 'rejected') expect(x.reason).toMatchObject({ code: 'REQUEST_CLOSED' });
      const seen = await act((sql, a) => getRequest(sql, a, r.id));
      expect(seen.request.status).toBe('closed');
      expect(seen.messages).toHaveLength(results.slice(1).filter((x) => x.status === 'fulfilled').length);
    }
    await older();
  });

  it('answers, raises and merges at once without anyone waiting for ever, and emails each reply once', async () => {
    // With email off each message is still written, held: the locks are the same.
    const { client, contact } = await act(async (sql, a) => {
      const c = await createClient(sql, db.deps, a, { name: 'Kilima', kraPin: 'P051000001A', contactName: 'Grace', email: 'grace@kilima.co.ke' });
      const { rows: [k] } = await sql.query<{ id: string }>(`select id from client_contacts where client_id = $1`, [c.id]);
      return { client: c.id, contact: k!.id };
    });
    const mine = () => act((sql, a) => createRequest(sql, db.deps, a, { subject: 'x', clientId: client, contactId: contact })).then((r) => r.request);
    for (let i = 0; i < 4; i++) {
      const [a, b] = [await mine(), await mine()];
      const results = await Promise.allSettled([
        ...[1, 2, 3].map((n) => act((sql, x) => addMessage(sql, db.deps, x, a.id, { kind: 'reply', body: `R${n}` }))),
        act((sql, x) => mergeRequest(sql, x, a.id, { into: b.id })), act((sql, x) => addMessage(sql, db.deps, x, b.id, { kind: 'reply', body: 'B' })), mine(),
      ]);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'REQUEST_CLOSED' });
    }
    const { rows: [n] } = await db.pool.query(`select (select count(*)::int from ticket_messages m join tickets t on t.id = m.ticket_id where t.contact_id is not null) as replies, (select count(*)::int from outbound_messages where kind = 'ticket_reply') as emails,
      (select count(*)::int from tickets where contact_id is not null) as requests, (select count(*)::int from outbound_messages where kind = 'ticket_received') as received`);
    expect(n.emails).toBe(n.replies);
    expect(n.received).toBe(n.requests);
    await older();
  });

  it('never merges two requests into each other', async () => {
    for (let i = 0; i < 6; i++) {
      const [a, b] = [await raise(), await raise()];
      const direct = (from: string, into: string) => act(async (sql) => void (await sql.query(`update tickets set status = 'closed', merged_into = $2 where id = $1`, [from, into])));
      const results = await Promise.allSettled(i % 2
        ? [direct(a.id, b.id), direct(b.id, a.id)]
        : [act((sql, x) => mergeRequest(sql, x, a.id, { into: b.id })), act((sql, x) => mergeRequest(sql, x, b.id, { into: a.id }))]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    }
  });
});
