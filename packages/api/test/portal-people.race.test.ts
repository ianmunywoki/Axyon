import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Letting a client's people in, with several sessions at the same moment, on real connections (migration
// portal_identity). Runs only against a real PostgreSQL (race-kit.ts).
describe.skipIf(!RACE_PG_URL)('the people at a client, on PostgreSQL', () => {
  let db: RaceDb;
  let company: string;
  let owner: string;
  const open: pg.PoolClient[] = [];
  /** A transaction of its own, as one role: begun, and ended by whoever asks. */
  const session = async (role = 'axyon_app') => {
    const c = await db.pool.connect();
    open.push(c);
    await c.query('begin');
    await c.query(`set local role ${role}`);
    await c.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [company, role === 'axyon_app' ? owner : '']);
    const end = async (how: 'commit' | 'rollback') => { await c.query(how); open.splice(open.indexOf(c), 1); c.release(); };
    return { q: (text: string, params: unknown[] = []) => c.query(text, params), end };
  };
  /** One statement in a transaction of its own: its first value, or the code it was refused with. */
  const once = async (text: string, params: unknown[] = [], role = 'axyon_app') => {
    const s = await session(role);
    try {
      const { rows } = await s.q(text, params);
      await s.end('commit');
      return rows[0] ? Object.values(rows[0])[0] : null;
    } catch (err) {
      await s.end('rollback');
      return (err as { code: string }).code;
    }
  };
  const all = async (text: string, params: unknown[] = []) => (await db.pool.query(text, params)).rows;
  let n = 0;
  async function someone(givenAccess = true) {
    const [client, contact, person, access] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const email = `p${++n}@race.example`;
    await db.pool.query(`insert into clients (id, company_id, code, name, joined_year, seq, country, kra_pin, created_by) values ($1, $2, $3, $4, 2026, $5, 'KE', $6, $7)`,
      [client, company, `CL-26-${String(500 + n).padStart(4, '0')}`, `Client ${n}`, 500 + n, `P${String(51200000 + n).padStart(9, '0')}B`, owner]);
    await db.pool.query(`insert into client_contacts (id, company_id, client_id, name, email, created_by) values ($1, $2, $3, 'P', $4, $5)`, [contact, company, client, email, owner]);
    await db.pool.query(`insert into portal_users (id, company_id, email, name, invited_by) values ($1, $2, $3, 'P', $4)`, [person, company, email, owner]);
    if (givenAccess) await db.pool.query(`insert into portal_access (id, company_id, portal_user_id, client_id, contact_id, granted_by) values ($1, $2, $3, $4, $5, $6)`, [access, company, person, client, contact, owner]);
    return { client, contact, person, access, email };
  }
  const invite = `select make_portal_invitation($1, 'invite', $2)`;

  beforeAll(async () => {
    db = await makeRaceDb();
    const app = buildApp(db.deps);
    const signup = await app.inject({ method: 'POST', url: '/v1/signup', payload: { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@race.co.ke', password: 'Nairobi rains in November' } });
    ({ companyId: company, userId: owner } = signup.json());
    await app.close();
    await db.pool.query(`insert into portal_settings (company_id, is_on) values ($1, true)`, [company]);
  }, 120_000);
  afterAll(async () => { for (const c of open) c.release(true); await db?.close(); });

  it('two give the same contact access at once: one does', async () => {
    const x = await someone(false);
    const give = () => once(`insert into portal_access (company_id, portal_user_id, client_id, contact_id) values ($1, $2, $3, $4) returning 'given'`, [company, x.person, x.client, x.contact]);
    expect((await Promise.all([give(), give(), give()])).sort()).toEqual(['23505', '23505', 'given']);
  });
  it('nine invitations to one person at once: five are made, and one of them works', async () => {
    const x = await someone();
    const got = await Promise.all(Array.from({ length: 9 }, () => once(invite, [x.access, randomBytes(32)])));
    expect(got.filter((g) => g === '54000')).toHaveLength(4);
    expect(await all(`select count(*)::int as n from portal_sign_in_tokens where access_id = $1 and called_off_at is null`, [x.access])).toEqual([{ n: 1 }]);
  });
  it('switched off while an invitation is being made: whoever is second sees the first, and no link is left alive', async () => {
    const off = `update portal_access set revoked_at = now() where id = $1`;
    // The invitation first: switching off waits for it, then calls it off.
    const x = await someone();
    const a = await session();
    await a.q(invite, [x.access, randomBytes(32)]);
    const waiting = once(off, [x.access]);
    await new Promise((r) => setTimeout(r, 200));
    await a.end('commit');
    await waiting;
    // Switching off first: the invitation waits, and finds nothing to invite to.
    const y = await someone();
    const b = await session();
    await b.q(off, [y.access]);
    const late = once(invite, [y.access, randomBytes(32)]);
    await new Promise((r) => setTimeout(r, 200));
    await b.end('commit');
    expect(await late).toBe('P0002');
    expect(await all(`select access_id from portal_sign_in_tokens where access_id = any ($1) and called_off_at is null`, [[x.access, y.access]])).toEqual([]);
  });
  it('a contact’s address changed while an invitation is being made: the link dies with the access', async () => {
    const x = await someone();
    const a = await session();
    await a.q(invite, [x.access, randomBytes(32)]);
    const waiting = once(`update client_contacts set email = 'new@race.example' where id = $1`, [x.contact]);
    await new Promise((r) => setTimeout(r, 200));
    await a.end('commit');
    expect(await waiting).toBeNull();
    expect(await all(`select a.revoked_why, t.called_off_at is not null as off from portal_access a join portal_sign_in_tokens t on t.access_id = a.id where a.id = $1`, [x.access])).toEqual([{ revoked_why: 'address_changed', off: true }]);
  });
  it('six workers and four requests: each request is taken once', async () => {
    const people = await Promise.all([someone(), someone(), someone(), someone()]);
    for (const p of people) await db.pool.query(`insert into portal_asks (company_id, address, address_mac, browser_hash) values ($1, $2, $3, $3)`, [company, p.email, randomBytes(32)]);
    const got = await Promise.all(Array.from({ length: 6 }, () => once(`select to_address from client_ask_take()`, [], 'axyon_worker')));
    expect(got.filter(Boolean).sort()).toEqual(people.map((p) => p.email).sort());
  });
});
