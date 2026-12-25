import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';
import { clientAddress } from '../src/security/client-address.js';
import { signUp } from '../src/services/onboarding.js';

// Two people at the same moment, by SQL as the app's own role, on real PostgreSQL (migration 0057;
// security review of pull request 78, L2): while the person who invites is being taken out, their new
// invitation is either called off with them or never written.
describe.skipIf(!RACE_PG_URL)('inviting while the inviter is being removed', () => {
  let db: RaceDb;
  let company: string; let owner: string; let sender: string; let role: string;
  beforeAll(async () => {
    db = await makeRaceDb();
    const made = await signUp(db.deps, { companyName: 'Race', plan: 'business', ownerName: 'Ian', email: 'ian@race.example', password: 'Nairobi rains in November' } as never, clientAddress(undefined));
    company = made.companyId; owner = made.userId;
    role = (await db.pool.query(`select id from roles where company_id = $1 and name = 'Employee'`, [company])).rows[0].id;
  }, 120_000);
  afterAll(async () => { await db?.close(); });

  const session = async (who: string) => {
    const c = await db.pool.connect();
    await c.query('begin');
    await c.query('set local role axyon_app');
    await c.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [company, who]);
    return c;
  };
  const partner = async () => {
    sender = randomUUID();
    await db.pool.query(`insert into users (id, email, display_name) values ($1, $2, 'S')`, [sender, `${sender}@race.example`]);
    await db.pool.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = 'Owner'`, [company, sender]);
  };
  const invite = (c: pg.PoolClient) => c.query(`insert into invitations (company_id, email, role_id, token_hash, invited_by, expires_at) values ($1, $2, $3, $4, $5, now() + interval '7 days')`,
    [company, `${randomUUID()}@race.example`, role, randomBytes(32), sender]);
  const remove = async (c: pg.PoolClient) => {
    await c.query(`update memberships set status = 'removed' where user_id = $1`, [sender]);
    await c.query(`update invitations set revoked_at = now() where invited_by = $1 and accepted_at is null and revoked_at is null`, [sender]);
  };
  const open = async () => (await db.pool.query(`select 1 from invitations where invited_by = $1 and revoked_at is null`, [sender])).rows.length;
  const waiting = async (p: Promise<unknown>) => (await Promise.race([p.then(() => 'done', () => 'done'), new Promise((r) => setTimeout(() => r('waits'), 400))]));

  it('the invitation first: the removal waits, then calls it off', async () => {
    await partner();
    const a = await session(sender); const b = await session(owner);
    await invite(a);
    const removal = remove(b);
    expect(await waiting(removal)).toBe('waits');
    await a.query('commit'); await removal; await b.query('commit');
    a.release(); b.release();
    expect(await open()).toBe(0);
  });

  it('the removal first: the invitation waits, and is refused', async () => {
    await partner();
    const a = await session(sender); const b = await session(owner);
    await remove(b);
    const inviting = invite(a).then(() => 'let in', (e: { code: string }) => e.code);
    expect(await waiting(inviting)).toBe('waits');
    await b.query('commit');
    expect(await inviting).toBe('42501');
    await a.query('rollback');
    a.release(); b.release();
    expect(await open()).toBe(0);
  });

  it('two accounts for one address, made at the same moment: one is made', async () => {
    const make = async (email: string) => {
      const c = await db.pool.connect();
      try {
        await c.query('begin'); await c.query('set local role axyon_provisioner');
        await c.query(`insert into users (email, display_name) values ($1, 'T')`, [email]);
        await new Promise((r) => setTimeout(r, 100));
        await c.query('commit'); return 'made';
      } catch (e) { await c.query('rollback'); return (e as { code: string }).code; } finally { c.release(); }
    };
    expect((await Promise.all([make('same@race.example'), make('same@race.example.')])).sort()).toEqual(['23505', 'made']);
  });
});
