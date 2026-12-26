import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { rulesRunJob, runOne, tell } from '../src/services/rule-runner.js';
import { createRule, pauseRules, switchRuleOff, switchRuleOn, updateRule } from '../src/services/rules.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';
import type { Taken } from './rules-kit.js';

// Rules at the same moment (migration 0066; plan, section 11, A1 to A7): two workers, and a runner against
// whoever switches its rule off, pauses, or takes its author out. Real PostgreSQL only.

describe.skipIf(!RACE_PG_URL)('rules at the same moment, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let owner: string;
  let author: string;
  let told: string;
  const q = async <T extends object = Record<string, unknown>>(text: string, params: unknown[] = []) => (await db.pool.query(text, params)).rows as T[];
  const act = <T>(userId: string, fn: (sql: Sql, a: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  /** Past the guards, as only a test may. */
  const force = async (...statements: [string, unknown[]][]) => {
    const c = await db.pool.connect();
    try {
      await c.query('begin; set local session_replication_role = replica');
      for (const [text, params] of statements) await c.query(text, params);
      await c.query('commit');
    } finally { c.release(); }
  };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const settled = async (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), pause(ms).then(() => false)]);

  beforeAll(async () => {
    db = await makeRaceDb();
    db.deps.rules = true;
    const app = buildApp(db.deps);
    await app.ready();
    const s = (await app.inject({ method: 'POST', url: '/v1/signup', payload: { companyName: 'Rules Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@rulesrace.example', password: 'Nairobi rains in November' } })).json();
    [companyId, owner, author, told] = [s.companyId, s.userId, randomUUID(), randomUUID()];
    await app.close();
    for (const [id, role] of [[author, 'Accountant'], [told, 'Viewer']] as const) {
      await q(`insert into users (id, email, display_name) values ($1::uuid, $1::text || '@rulesrace.example', $2)`, [id, role]);
      await q(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
    }
  }, 120_000);
  afterAll(async () => { await db?.close(); });
  const clear = () => force(...['notices', 'automation_runs', 'automation_events', 'automation_rule_versions', 'automation_rules', 'automation_settings'].map((t): [string, unknown[]] => [`delete from ${t}`, []]),
    [`update memberships set status = 'active' where user_id = $1`, [author]]);
  beforeEach(clear);

  const input = (over = {}) => ({ name: 'Tell them', trigger: 'invoice.issued', tell: { members: [told] }, ...over });
  const rule = async (who = author, on = true) => {
    const r = await act(who, (sql, a) => createRule(sql, db.deps, a, input()));
    if (on) await act(who, (sql, a) => switchRuleOn(sql, db.deps, a, r.id));
    return r.id;
  };
  /** Something happened, as the invoice's trigger would note it. */
  const events = (n = 1) => force([`insert into automation_events (company_id, type, subject_type, subject_id, payload, happened_at) select $1, 'invoice.issued', 'invoice', gen_random_uuid(), '{"number": "INV-2026-0001"}', clock_timestamp() from generate_series(1, $2::int)`, [companyId, n]]);
  const asWorker = <T>(fn: (sql: Sql) => Promise<T>) => db.deps.db.run('axyon_worker', { companyId }, fn);
  const claim = () => asWorker(async (sql) => (await sql.query<{ t: Taken | null }>(`select rules_claim() as t`)).rows[0]!.t as never as Parameters<typeof runOne>[2]);
  const take = async () => { await events(); await asWorker((sql) => sql.query(`select rules_dispatch(50)`)); return claim(); };
  const heard = async () => (await q(`select 1 from notices where user_id = $1 and kind = 'rule_invoice_issued'`, [told])).length;
  const ends = async () => (await q<{ e: string }>(`select status || coalesce(' ' || code, '') as e from automation_runs order by queued_at, id`)).map((r) => r.e);
  const state = async (id: string) => (await q(`select status, stopped_reason from automation_rules where id = $1`, [id]))[0];
  const remove = (sql: Sql) => sql.query(`update memberships set status = 'removed' where user_id = $1`, [author]);
  /** A step that waits, in the middle of its transaction, until it is let go. */
  const gate = () => {
    let go!: () => void; let here!: () => void;
    const opened = new Promise<void>((r) => { go = r; });
    const reached = new Promise<void>((r) => { here = r; });
    return { go: () => go(), reached, act: (async (...a) => { const n = await tell(...a); here(); await opened; return n; }) as typeof tell };
  };

  it('A1: three workers on the same twenty events: each told once', async () => {
    await rule();
    await events(20);
    const budget = { expired: () => false } as never;
    const outcomes = await Promise.all([1, 2, 3].map(() => rulesRunJob.handle(db.deps, companyId, [], undefined as never, budget)));
    expect(outcomes.reduce((n, o) => n + (o as { changed: number }).changed, 0)).toBe(20);
    expect([await heard(), (await ends()).filter((e) => e === 'done').length, (await ends()).length]).toEqual([20, 20, 20]);
  });

  it('A2: a pause, or the switch, waits for the run under way; one that came first leaves the run nothing to do', async () => {
    for (const stop of [
      (id: string) => act(author, (sql, a) => switchRuleOff(sql, db.deps, a, id)),
      () => act(owner, (sql, a) => pauseRules(sql, db.deps, a, true)),
      (id: string) => db.deps.db.run('axyon_app', { companyId, userId: author }, (sql) => sql.query(`update automation_rules set status = 'off' where id = $1`, [id])),
    ]) {
      await clear();
      const id = await rule();
      const t = await take();
      const g = gate();
      const run = runOne(db.deps, companyId, t, g.act);
      await g.reached;
      const stopping: Promise<unknown> = stop(id);
      expect(await settled(stopping, 200)).toBe(false);
      g.go();
      expect(await run).toBe('done');
      await stopping;
      expect(await heard()).toBe(1);
      await force([`delete from automation_settings`, []], [`delete from automation_runs`, []], [`delete from notices`, []]);
      if ((await state(id))?.status === 'off') await act(author, (sql, a) => switchRuleOn(sql, db.deps, a, id));
      const next = await take();
      await stop(id);
      expect(await runOne(db.deps, companyId, next)).toBe('skip');
      expect(await heard()).toBe(0);
    }
  });

  it('A3: taking the author out waits for the run under way, and then stops the rule; the other way about, nothing is told', async () => {
    const id = await rule();
    const g = gate();
    const run = runOne(db.deps, companyId, await take(), g.act);
    await g.reached;
    const leaving = act(owner, remove);
    expect(await settled(leaving, 200)).toBe(false);
    g.go();
    expect(await run).toBe('done');
    await leaving;
    expect([await heard(), await state(id)]).toEqual([1, { status: 'stopped', stopped_reason: 'AUTHOR_LEFT' }]);

    await force([`update memberships set status = 'active' where user_id = $1`, [author]], [`delete from notices`, []]);
    await act(author, (sql, a) => switchRuleOn(sql, db.deps, a, id));
    const t = await take();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const gone = act(owner, async (sql) => { await remove(sql); await held; });
    await pause(100);
    const second = runOne(db.deps, companyId, t);
    expect(await settled(second, 200)).toBe(false);
    release();
    await gone;
    expect(await second).toBe('skip');
    expect(await heard()).toBe(0);
  });

  it('A3, two hundred times at whatever moment it falls: a rule never tells after its author has left', async () => {
    const id = await rule();
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      await force([`update memberships set status = 'active' where user_id = $1`, [author]], [`delete from notices`, []], [`delete from automation_runs`, []], [`delete from automation_events`, []],
        [`update automation_rules set status = 'on', stopped_reason = null, stopped_at = null, trigger_type = 'invoice.issued', switched_on_at = now() where id = $1`, [id]]);
      const t = await take();
      const [end] = await Promise.all([
        (i % 4 === 0 ? Promise.resolve() : pause(i % 4)).then(() => runOne(db.deps, companyId, t)),
        pause((i >> 2) % 5).then(() => act(owner, remove)),
      ]);
      expect(await state(id), `${i}`).toEqual({ status: 'stopped', stopped_reason: 'AUTHOR_LEFT' });
      expect(await heard(), `${i} ${end}`).toBe(end === 'done' ? 1 : 0);
      expect(['done', 'skip'], `${i}`).toContain(end);
      seen.add(end);
    }
    expect([...seen].sort()).toEqual(['done', 'skip']);
  }, 120_000);

  it('A4: two people switch on the twenty-fifth rule, by the API and by SQL: one is refused', async () => {
    for (let i = 0; i < 24; i++) await rule(i % 2 ? author : owner);
    const [a, b] = [await rule(author, false), await rule(owner, false)];
    const byApi = await Promise.allSettled([act(author, (sql, x) => switchRuleOn(sql, db.deps, x, a)), act(owner, (sql, x) => switchRuleOn(sql, db.deps, x, b))]);
    expect(byApi.map((r) => (r.status === 'rejected' ? (r.reason as { code: string }).code : 'on')).sort()).toEqual(['TOO_MANY_RULES', 'on']);
    const on = async () => (await q<{ n: number }>(`select count(*)::int as n from automation_rules where status = 'on'`))[0]!.n;
    expect(await on()).toBe(25);
    await force([`update automation_rules set status = 'off', trigger_type = null, switched_on_at = null where id = any($1::uuid[])`, [[a, b]]]);
    const set = (who: string, id: string) => db.deps.db.run('axyon_app', { companyId, userId: who }, (sql) => sql.query(`update automation_rules set status = 'on' where id = $1`, [id]));
    const bySql = await Promise.allSettled([set(author, a), set(owner, b)]);
    expect(bySql.map((r) => (r.status === 'rejected' ? (r.reason as { code: string }).code : 'on')).sort()).toEqual(['P0066', 'on']);
    expect(await on()).toBe(25);
  }, 60_000);

  it('A4, with one old picture each: neither passes the limit, because neither is taken (review, A-L5)', async () => {
    const [a, b] = [await rule(author, false), await rule(owner, false)];
    const old = async (who: string, id: string) => {
      const c = await db.pool.connect();
      try {
        await c.query('begin isolation level repeatable read; set local role axyon_app');
        await c.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, who]);
        await c.query(`update automation_rules set status = 'on' where id = $1`, [id]);
        return 'on';
      } catch (err) { return (err as { code: string }).code; } finally { await c.query('rollback'); c.release(); }
    };
    expect(await Promise.all([old(author, a), old(owner, b)])).toEqual(['0A000', '0A000']);
  });

  it('A5: two edits of one rule: one wins, the other is told it changed', async () => {
    for (let i = 0; i < 10; i++) {
      const id = await rule(author, false);
      const edit = (name: string) => act(author, (sql, a) => updateRule(sql, db.deps, a, id, input({ name, version: 1 })));
      const r = await Promise.allSettled([edit('One'), edit('Two')]);
      expect(r.map((x) => (x.status === 'rejected' ? (x.reason as { code: string }).code : 'saved')).sort()).toEqual(['RULE_CHANGED', 'saved']);
      expect((await q(`select version from automation_rules where id = $1`, [id]))[0]).toEqual({ version: 2 });
    }
  });

  it('A6: a run whose two minutes ran out is done by the second runner, and the first one’s work is not kept', async () => {
    await rule();
    const first = await take();
    await force([`update automation_runs set lease_until = now() - interval '1 second'`, []]);
    const second = await claim();
    expect(second.run).toBe(first.run);
    expect((await Promise.all([runOne(db.deps, companyId, first), runOne(db.deps, companyId, second)])).sort()).toEqual(['done', 'lost']);
    expect([await heard(), await ends()]).toEqual([1, ['done']]);
    // Already at work when they ran out: whoever asks for it waits, and finds it done.
    const g = gate();
    const t = await take();
    const run = runOne(db.deps, companyId, t, g.act);
    await g.reached;
    const other = claim().catch(() => null);
    await pause(100);
    g.go();
    expect(await run).toBe('done');
    expect(await other).toBeNull();
    expect(await heard()).toBe(2);
  });

  it('A7: the author’s right goes between the taking and the doing: stopped, and nothing told', async () => {
    const id = await rule();
    const t = await take();
    const [r] = await q<{ r: string }>(`select role_id as r from memberships where user_id = $1`, [author]);
    await q(`delete from role_permissions where role_id = $1 and module = 'invoices' and action = 'view'`, [r!.r]);
    try {
      expect(await runOne(db.deps, companyId, t)).toBe('stop');
    } finally {
      await q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'invoices', 'view')`, [companyId, r!.r]);
    }
    expect([await heard(), await state(id)]).toEqual([0, { status: 'stopped', stopped_reason: 'NOT_ALLOWED' }]);
  });

  it('a runner that stops answering loses its transaction within ten seconds: the pause goes through, and nothing of it is kept', async () => {
    await rule();
    const g = gate();
    const started = Date.now();
    const run = runOne(db.deps, companyId, await take(), g.act);
    await g.reached;
    let paused = false;
    // The pause gives up waiting after a while and is pressed again, as a person would.
    while (!paused && Date.now() - started < 10_000) paused = await act(owner, (sql, a) => pauseRules(sql, db.deps, a, true)).then(() => true, () => pause(200).then(() => false));
    expect(paused).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    g.go();
    expect(['again', 'lost']).toContain(await run);
    expect(await heard()).toBe(0);
    // The server is still well: the next one is answered.
    await act(owner, (sql, a) => pauseRules(sql, db.deps, a, false));
    await force([`update automation_runs set next_at = now(), lease_until = case when status = 'running' then now() end`, []]);
    expect(await runOne(db.deps, companyId, await claim())).toBe('done');
    expect(await heard()).toBe(1);
  }, 30_000);
});
