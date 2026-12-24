import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db.js';
import { createClient } from '../src/services/clients.js';
import { addMessage, createRequest, getRequest, mergeRequest, moveRequest } from '../src/services/desk.js';
import { createPlan } from '../src/services/desk-plans.js';
import { clientAddress } from '../src/security/client-address.js';
import { getServiceReport, issueServiceReport } from '../src/services/desk-reports.js';
import { newToken, tokenHash } from '../src/security/crypto.js';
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

  it('warns once however many workers look at the same moment, and gives a client one plan', async () => {
    const r = await raise();
    await db.pool.query(`update tickets set assignee_id = null where id = $1`, [r.id]);
    const { rows: [due] } = await db.pool.query<{ at: string }>(`select max(first_response_due)::text as at from tickets where status <> 'closed'`);
    await Promise.all(Array.from({ length: 8 }, () => db.deps.db.run('axyon_worker', { companyId }, (sql) => sql.query(`select desk_watch($1::timestamptz + interval '1 minute', 1000)`, [due!.at]))));
    const { rows } = await db.pool.query(`select kind, count(*)::int as n from notices where subject_id = $1 group by 1 order by 1`, [r.id]);
    expect(rows).toEqual([{ kind: 'request_reply_late', n: 1 }, { kind: 'request_unassigned', n: 1 }]);
    const { rows: events } = await db.pool.query(`select count(*)::int as n from ticket_events where ticket_id = $1 and kind = 'target_missed'`, [r.id]);
    expect(events).toEqual([{ n: 1 }]);

    const client = await act(async (sql, a) => (await createClient(sql, db.deps, a, { name: 'Plan', kraPin: 'P051000002A' })).id);
    const made = await Promise.allSettled(Array.from({ length: 6 }, () => act((sql, a) => createPlan(sql, db.deps, a, { clientId: client, name: 'Care', startsOn: '2026-01-01' }))));
    expect(made.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    for (const x of made) if (x.status === 'rejected') expect(x.reason).toMatchObject({ code: 'PLAN_EXISTS' });
  });

  it('asks about each request once, takes one answer to a link, and issues one report', async () => {
    const { client, contact } = await act(async (sql, a) => {
      const c = await createClient(sql, db.deps, a, { name: 'Rated', kraPin: 'P051000003A', contactName: 'Asha', email: 'asha@rated.co.ke' });
      const { rows: [k] } = await sql.query<{ id: string }>(`select id from client_contacts where client_id = $1`, [c.id]);
      return { client: c.id, contact: k!.id };
    });
    const { request: r } = await act((sql, a) => createRequest(sql, db.deps, a, { subject: 'x', clientId: client, contactId: contact }));
    await act((sql, a) => moveRequest(sql, a, r.id, { status: 'closed' }));
    await db.pool.query(`insert into desk_settings (company_id, opens, closes, rating_on) values ($1, '{480,480,480,480,480,null,null}', '{1020,1020,1020,1020,1020,null,null}', true)
                         on conflict (company_id) do update set rating_on = true`, [companyId]);
    await db.pool.query(`insert into mail_settings (company_id, mode, host, port, username, password_sealed, from_name, from_address) values ($1, 'smtp', 'mail.race.co.ke', 465, 'u', 'v1.a.b.c', 'Race', 'desk@race.co.ke')
                         on conflict (company_id) do update set mode = 'smtp', host = excluded.host, port = 465, username = 'u', password_sealed = 'v1.a.b.c', from_name = 'Race', from_address = excluded.from_address`, [companyId]);
    const tokens = Array.from({ length: 8 }, () => newToken());
    const asked = await Promise.all(tokens.map((t) => db.deps.db.run('axyon_worker', { companyId }, async (sql) => (await sql.query(`select ticket_id from desk_rating_ask($1::bytea)`, [tokenHash(t)])).rows.length)));
    expect(asked.reduce((a, b) => a + b, 0)).toBe(1);
    const token = tokens[asked.indexOf(1)]!;
    const answers = await Promise.all([1, 2, 3, 4, 5, 1, 2, 3].map((score) => db.deps.db.run('axyon_public', {}, async (sql) => (await sql.query<{ ok: boolean }>(`select public_rate($1::bytea, $2, null) as ok`, [tokenHash(token), score])).rows[0]!.ok)));
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect((await db.pool.query(`select count(*)::int as n from ticket_events where ticket_id = $1 and kind = 'rated'`, [r.id])).rows).toEqual([{ n: 1 }]);
    await db.pool.query(`update mail_settings set mode = 'off'`);

    // A month that is over by the test's clock and the database's: six people press Issue at once.
    await db.pool.query(`set session_replication_role = replica; update tickets set opened_at = '2026-11-10T08:00Z', closed_at = '2026-11-11T08:00Z' where id = '${r.id}'; set session_replication_role = origin;`);
    const { seal } = await act((sql, a) => getServiceReport(sql, db.deps, a, client, '2026-11'));
    const issued = await Promise.allSettled(Array.from({ length: 6 }, () => act((sql, a) => issueServiceReport(sql, db.deps, a, client, '2026-11', { seal }))));
    expect(issued.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    for (const x of issued) if (x.status === 'rejected') expect(x.reason).toMatchObject({ code: 'NOTHING_TO_ISSUE' });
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
