import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { REPORT_LIMITS } from '../src/db.js';
import { makeRaceDb, RACE_PG_URL, raceNowMs, type RaceDb } from './race-kit.js';
import { builtAgainstFixed, NINE } from './fixed-reports.js';
import { trade, work } from './reports-kit.js';
import { reportViewSuite } from './report-views.js';

/**
 * Built reports on the PostgreSQL production runs, its schema owned by an ordinary role: the same suite as
 * reports-never.test.ts, and what the embedded database can't show: that a report is stopped in time, that
 * a connection the database ends takes nothing else with it, and how long big books take.
 */
describe.skipIf(!RACE_PG_URL)('on PostgreSQL', () => {
  reportViewSuite('the report views and their role', async () => {
    const db = await makeRaceDb({ ordinaryOwner: true });
    const clock = { ms: raceNowMs };
    const deps = { ...db.deps, now: () => new Date(clock.ms), session: { maxAgeMs: 400 * 86_400_000, idleMs: 400 * 86_400_000, secureCookie: true } };
    const app = buildApp(deps);
    await app.ready();
    return { kit: { app, deps, clock, pg: { query: (sql, params) => db.pool.query(sql, params) as never } }, ordinary: true, close: async () => { await app.close(); await db.close(); } };
  });

  describe('built reports and the fixed ones', () => {
    it('agree to the cent on a small company, as an ordinary owner has it', async () => {
      const db = await makeRaceDb({ ordinaryOwner: true });
      const clock = { ms: raceNowMs };
      const deps = { ...db.deps, now: () => new Date(clock.ms) };
      const app = buildApp(deps);
      try {
        await app.ready();
        const kit = { app, deps, clock, pg: { query: (sql: string, params?: unknown[]) => db.pool.query(sql, params) as never } };
        const o = await trade(kit, 'ian@same.co.ke', 'Same');
        await work(kit, o);
        expect((await builtAgainstFixed(deps, o.companyId, o.userId, NINE)).differ).toEqual([]);
      } finally { await app.close(); await db.close(); }
    }, 120_000);
  });

  describe('a report and time', () => {
    let db: RaceDb;
    const [A, B, U, W, S] = ['a1', 'b1', 'c1', 'd1', 'e1'].map((x) => `00000000-0000-4000-8000-0000000000${x}`) as [string, string, string, string, string];
    const who = { companyId: A, userId: U };
    const report = <T>(sql: string) => db.deps.db.run('axyon_reports', who, async (tx) => (await tx.query<T>(sql)).rows);
    const code = async (run: () => Promise<unknown>) => { try { await run(); return null; } catch (err) { return (err as { code?: string }).code ?? (err as Error).message; } };
    const modern = async () => Number((await db.pool.query<{ v: string }>(`select current_setting('server_version_num') as v`)).rows[0]!.v) >= 170000;

    beforeAll(async () => {
      db = await makeRaceDb({ ordinaryOwner: true });
      // Two companies with 100,000 entries of three lines each, put in past every guard.
      const c = await db.pool.connect();
      try {
        await c.query(`set session_replication_role = replica`);
        await c.query(`insert into users (id, email, display_name) values ($1, 'big@x.example', 'Big')`, [U]);
        await c.query(`insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) select x, $2, gen_random_uuid(), 'Big', $3 from unnest($1::uuid[]) x`, [[A, B], W, U]);
        await c.query(`insert into roles (id, company_id, name) values ($1, $2, 'Reader')`, [S, A]);
        await c.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'reports', 'view')`, [A, S]);
        await c.query(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [A, U, S]);
        await c.query(`insert into accounts (company_id, code, name, type, statement_line) select c, (4000 + g * 10)::text, 'Account ' || g, 'revenue', 'Revenue' from generate_series(0, 49) g, unnest($1::uuid[]) c`, [[A, B]]);
        await c.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by)
                       select gen_random_uuid(), c, g, date '2025-01-01' + (g % 720), 'm', 'journal', g::text, $2 from generate_series(1, 100000) g, unnest($1::uuid[]) c`, [[A, B], U]);
        await c.query(`insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor, division, client)
                       select e.id, e.company_id, n, (4000 + ((e.seq + n) % 50) * 10)::text, case when n < 3 then 100 else 0 end, case when n = 3 then 200 else 0 end, 'D' || (e.seq % 5), 'CL-26-' || lpad((e.seq % 300)::text, 4, '0')
                         from journal_entries e, generate_series(1, 3) n`);
        await c.query(`set session_replication_role = origin`);
        await c.query(`analyze`);
      } finally { c.release(); }
    }, 240_000);
    afterAll(async () => { await db?.close(); });

    it('adds up 300,000 lines, and a year by month, client and account, well inside its time', async () => {
      const timed = async (what: string, sql: string) => {
        const t = performance.now();
        const rows = await report<{ n: number }>(sql);
        const ms = Math.round(performance.now() - t);
        console.log(`report timing: ${what}: ${ms} ms`);
        expect(ms, what).toBeLessThan(REPORT_LIMITS.statement);
        return rows;
      };
      expect(await timed('all lines', `select count(*)::int as n from report_ledger where debit_minor + credit_minor > 0`)).toEqual([{ n: 300_000 }]);
      const [g] = await timed('a year by month, client and account', `select count(*)::int as n from (select to_char(day, 'YYYY-MM'), client_code, account_code, sum(debit_minor) from report_ledger where day between date '2026-01-01' and date '2026-12-31' group by 1, 2, 3 order by 4 desc) x`);
      expect(g!.n).toBeGreaterThan(5_000);
    }, 60_000);

    it('stops a statement that takes too long, and the next report is served', async () => {
      const t = performance.now();
      expect(await code(() => report(`select count(*) from report_ledger a, report_ledger b where a.debit_minor <> b.credit_minor`))).toBe('57014');
      expect(performance.now() - t).toBeLessThan(REPORT_LIMITS.statement + 2_000);
      expect(await report(`select 1 as x`)).toEqual([{ x: 1 }]);
    }, 30_000);

    it('ends a transaction that goes on too long, busy or idle: the connection is thrown away, and nothing else is touched', async () => {
      const pool = new pg.Pool({ connectionString: `${RACE_PG_URL!.replace(/\/[^/?]*(\?|$)/, `/${(db.pool.options as { connectionString: string }).connectionString.split('/').pop()!.split('?')[0]}$1`)}`, max: 1 });
      const errors: string[] = [];
      pool.on('error', (e) => errors.push(e.message));
      const { pgDatabase } = await import('../src/db.js');
      const own = pgDatabase(pool);
      const pid = async () => (await own.run('axyon_reports', who, async (tx) => (await tx.query<{ p: number }>(`select pg_backend_pid() as p`)).rows))[0]!.p;
      try {
        const first = await pid();
        // Asleep in the API, holding the connection.
        const t = performance.now();
        const idle = await code(() => own.run('axyon_reports', who, async (tx) => { await new Promise((r) => setTimeout(r, REPORT_LIMITS.transaction + 1_500)); return tx.query(`select 1`); }));
        expect(idle).not.toBeNull();
        const second = await pid();
        expect(second).not.toBe(first);
        // Busy, each statement inside its own limit: PostgreSQL 17 ends it all the same.
        if (await modern()) {
          const busy = await code(() => own.run('axyon_reports', who, async (tx) => { for (let i = 0; i < 6; i++) await tx.query(`select pg_sleep(2)`); }));
          expect(busy).toBe('25P04');
          expect(await pid()).not.toBe(second);
        }
        expect(performance.now() - t).toBeLessThan(30_000);
        expect(await own.run('axyon_reports', who, async (tx) => (await tx.query(`select count(*)::int as n from report_bills`)).rows)).toEqual([{ n: 0 }]);
      } finally { await pool.end(); }
    }, 60_000);

    it('leaves its limits behind with its transaction: the next work on the same connection has none of them', async () => {
      const pool = db.pool;
      await report(`select 1`);
      const { rows } = await pool.query(`select current_setting('statement_timeout') as s, current_setting('transaction_read_only') as ro, current_user = session_user as self, coalesce(current_setting('app.user_id', true), '') as who`);
      expect(rows).toEqual([{ s: '0', ro: 'off', self: true, who: '' }]);
    });
  });
});
