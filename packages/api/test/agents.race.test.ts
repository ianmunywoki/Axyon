import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { newToken, tokenHash } from '../src/security/crypto.js';
import { agentList, agentSignIn, type AgentCaller } from '../src/services/agent-reads.js';
import { makeAgent, stopAllAgents, switchAgent } from '../src/services/agents.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// AI agents at the same moment (migration 0072; plan, section 10): a stop against a token being made and against a
// reader, two requests at the end of the day's rows, the tenth agent twice. Real PostgreSQL only.

describe.skipIf(!RACE_PG_URL)('AI agents at the same moment, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let owner: string;
  const q = async <T extends object = Record<string, unknown>>(text: string, params: unknown[] = []) => (await db.pool.query(text, params)).rows as T[];
  const act = <T>(fn: (sql: Sql, a: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId: owner }, async (sql) => fn(sql, await loadActor(sql, companyId, owner)));
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const settled = async (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), pause(ms).then(() => false)]);

  beforeAll(async () => {
    db = await makeRaceDb();
    db.deps.agents = true;
    const app = buildApp(db.deps);
    await app.ready();
    const s = (await app.inject({ method: 'POST', url: '/v1/signup', payload: { companyName: 'Agents Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@agentsrace.example', password: 'Nairobi rains in November' } })).json();
    [companyId, owner] = [s.companyId, s.userId];
    await app.close();
    await q(`insert into clients (company_id, code, joined_year, seq, name, kra_pin, created_by) select $1, 'CL-26-' || lpad(g::text, 4, '0'), 2026, g, 'C ' || g, 'P0' || lpad(g::text, 8, '0') || 'Z', $2 from generate_series(1, 60) g`, [companyId, owner]);
  }, 120_000);
  afterAll(async () => { await db?.close(); });

  let n = 0;
  /** The insert that makeToken() makes, without the authenticator that stands before it. */
  const addToken = (sql: Sql, agentId: string, token = `axy_${newToken()}`) => sql.query(
    `insert into api_tokens (company_id, agent_id, name, token_hash, prefix, scopes, expires_at) values ($1::uuid, $2::uuid, 'Race', decode($3, 'hex'), $4, array['read:clients'], now() + interval '1 day')`,
    [companyId, agentId, tokenHash(token).toString('hex'), token.slice(0, 8)]).then(() => token);
  const agent = async (rowsPerDay = 20_000) => {
    // Room for one more.
    await act(async (sql) => sql.query(`update agents set status = 'stopped' where status <> 'stopped'`));
    const a = await act((sql, x) => makeAgent(sql, db.deps, x, { name: `Race ${++n}`, sees: ['clients'], rowsPerDay }));
    await act((sql, x) => switchAgent(sql, db.deps, x, a.id, 'on'));
    return a.id;
  };
  const live = async (rows?: number) => {
    const id = await agent(rows);
    const token = await act((sql) => addToken(sql, id));
    return { id, token, caller: (await agentSignIn(db.deps, token, '10.0.0.1'))! as AgentCaller };
  };

  it('a token made against a stop, of the agent or of all: it is revoked with the rest, or never made', async () => {
    for (const all of [false, true]) {
      for (let i = 0; i < 30; i++) {
        const id = await agent();
        const stop = () => act((sql, a) => (all ? stopAllAgents(sql, db.deps, a, true) : switchAgent(sql, db.deps, a, id, 'stopped')));
        const make = () => act(async (sql) => { if (i % 3 === 0) await pause(3); return addToken(sql, id); });
        const [made, stopped] = await Promise.allSettled(i % 2 ? [make(), stop()] : [make(), pause(i % 5).then(stop)]);
        expect(stopped.status).toBe('fulfilled');
        if (made.status === 'rejected') expect((made.reason as { code: string }).code).toBe('P0072');
        expect(await q(`select 1 from api_tokens where agent_id = $1 and revoked_at is null`, [id])).toEqual([]);
        if (all) await act((sql, a) => stopAllAgents(sql, db.deps, a, false));
      }
    }
  }, 120_000);

  it('a stop waits for a token half made, and then takes it', async () => {
    const id = await agent();
    let stop!: Promise<unknown>;
    await act(async (sql) => {
      await addToken(sql, id);
      stop = act((s, a) => switchAgent(s, db.deps, a, id, 'stopped'));
      expect(await settled(stop, 150)).toBe(false);
    });
    await stop;
    expect(await q(`select revoked_at is not null as gone from api_tokens where agent_id = $1`, [id])).toEqual([{ gone: true }]);
  });

  it('a revoke in the middle of a reader’s transaction: its next statement finds nothing', async () => {
    const a = await live();
    await db.deps.db.run('axyon_agent', { companyId, userId: a.caller.userId, agentToken: a.caller.tokenHash }, async (sql) => {
      const count = async () => (await sql.query<{ n: number }>(`select count(id)::int as n from clients`)).rows[0]!.n;
      expect(await count()).toBe(60);
      await act((s) => s.query(`update api_tokens set revoked_at = now() where agent_id = $1::uuid`, [a.id]));
      expect(await count()).toBe(0);
    });
    await expect(agentList(db.deps, a.caller, 'clients', {})).rejects.toMatchObject({ status: 401 });
    expect(await agentSignIn(db.deps, a.token, '10.0.0.1')).toBeNull();
  });

  it('many readers at the end of the day’s rows: never one over', async () => {
    const a = await live(200);
    const got = await Promise.allSettled(Array.from({ length: 10 }, () => agentList(db.deps, a.caller, 'clients', {})));
    expect(got.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    for (const r of got) if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 429 });
    expect(await q(`select (select sum(rows_read)::int from agent_usage where agent_id = $1) as counted, (select sum(rows_given)::int from agent_requests where agent_id = $1) as written`, [a.id])).toEqual([{ counted: 180, written: 180 }]);
  });

  it('requests are counted one by one, however many come at once', async () => {
    const a = await live();
    await Promise.all(Array.from({ length: 12 }, () => agentSignIn(db.deps, a.token, '10.0.0.1')));
    expect(await q(`select requests from agent_usage where agent_id = $1`, [a.id])).toEqual([{ requests: 13 }]);
  });

  it('two people make the tenth agent: one does', async () => {
    await act(async (sql) => sql.query(`update agents set status = 'stopped' where status <> 'stopped'`));
    const make = () => act((sql, a) => makeAgent(sql, db.deps, a, { name: `Tenth ${randomUUID().slice(0, 8)}`, sees: ['clients'] }));
    for (let i = 0; i < 9; i++) await make();
    const got = await Promise.allSettled([make(), make(), make()]);
    expect(got.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of got) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'TOO_MANY' });
    // And the first two in a company write its settings once.
    expect(await q(`select count(*)::int as n from agent_settings`)).toEqual([{ n: 1 }]);
  });

  it('holds up nobody’s money work: a reader and a token half made leave the company’s own lock alone', async () => {
    const a = await live();
    await act(async (sql) => {
      await addToken(sql, a.id);
      const money = act((s) => s.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [companyId]));
      expect(await settled(money, 1_000)).toBe(true);
    });
  });
});
