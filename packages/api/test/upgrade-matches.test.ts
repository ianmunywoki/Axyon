import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { SecretBox } from '../src/security/crypto.js';
import { lookOverAll } from '../src/services/statement-links.js';
import { onboard, type Kit } from './gate2-kit.js';
import { putLine } from './inbox-kit.js';

/**
 * Migration 0068 on a database that holds statements, payments and entries, upgraded the way production
 * is: by the runner, as an ordinary owner role. What was there stays to the letter, nothing is matched by
 * the upgrade itself, and the first look afterwards makes payments of the lines the books don't hold. It
 * stops where money already waits from a statement with no line behind it.
 */
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const open: { close: () => Promise<void> }[] = [];
afterAll(async () => { for (const x of open) await x.close(); });
const files = loadMigrations();
const NAME = files.find((f) => f.name.endsWith('_statement_matches.sql'))!.name;
async function run(pg: PGlite, upTo: (name: string) => boolean) {
  await pg.exec('set role axyon_owner');
  try {
    return await applyMigrations(asClient(pg), { files: files.filter((f) => upTo(f.name)), log: () => undefined });
  } finally {
    await pg.exec('reset role');
  }
}

async function before() {
  const pg = new PGlite();
  await pg.exec(`create role axyon_owner nosuperuser nocreatedb nocreaterole nobypassrls; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin;
                 create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; alter schema public owner to axyon_owner;`);
  await run(pg, (n) => n < NAME);
  const clock = { ms: Date.parse('2026-12-10T08:00:00Z') };
  const deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(clock.ms), passwordParams: { N: 2 ** 10, r: 8, p: 1 } });
  const app = buildApp(deps);
  await app.ready();
  open.push({ close: async () => { await app.close(); await pg.close(); } });
  const o = await onboard({ app, clock, pg } as unknown as Kit, 'ian@had.co.ke', 'Had Statements Ltd');
  const bank = (await pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [o.companyId])).rows[0]!.id;
  const clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).body.id as string;
  const inv = (await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 100_000, vat: 'standard', account: '4010' }] })).body as { id: string };
  return { pg, deps, o, bank, inv };
}

describe('upgrading to matching', () => {
  it('keeps every line, payment, entry and grant as it was, and starts with nothing matched', async () => {
    const { pg, deps, o, bank, inv } = await before();
    // Today's API records it; the older database is lent the two things 0068 brings that it asks for.
    await pg.exec(`alter table arrivals add column another_payment boolean not null default false; create function statement_payment_like(uuid, date, bigint, uuid) returns uuid language sql as 'select null::uuid'`);
    // Typed by hand before the upgrade, and on the statement too; and money nobody typed.
    const paid = await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, { date: '2026-12-04', channel: 'bank', amount: 40_000, reference: 'HADTYPED1', requestKey: randomUUID() });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    await pg.exec(`drop function statement_payment_like(uuid, date, bigint, uuid); alter table arrivals drop column another_payment`);
    const ask = (sql: string, params: unknown[]) => pg.query(sql, params);
    const seen = await putLine(ask, o.companyId, bank, 40_000, '2026-12-05');
    const fresh = await putLine(ask, o.companyId, bank, 7_700, '2026-12-05');
    const out = await putLine(ask, o.companyId, bank, -900, '2026-12-05');
    const kept = async () => {
      const of = async (sql: string) => (await pg.query(sql)).rows;
      return {
        lines: await of(`select * from statement_lines order by id`), imports: await of(`select * from statement_imports order by id`), arrivals: await of(`select to_jsonb(a) - 'another_payment' as a from arrivals a order by id`),
        refs: await of(`select * from arrival_refs order by id`), evidence: await of(`select id, arrival_id, kind, rank, attempt_id, event_id, added_by, added_at from arrival_evidence order by id`),
        entries: await of(`select * from journal_entries order by id`), journal: await of(`select * from journal_lines order by entry_id, line_no`), grants: await of(`select * from role_permissions order by role_id, module, action`),
        audit: await of(`select * from audit_log order by id`),
      };
    };
    const was = await kept();
    expect(await run(pg, (n) => n <= NAME)).toMatchObject({ applied: [NAME] });
    expect(await kept()).toEqual(was);
    for (const t of ['statement_matches', 'statement_match_lines', 'statement_match_moves']) expect((await pg.query(`select 1 from ${t}`)).rows, t).toEqual([]);
    const { rows: loose } = await pg.query(`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not (relrowsecurity and relforcerowsecurity)
      and relname in ('statement_matches', 'statement_match_lines', 'statement_match_moves', 'statement_passes', 'statement_lines', 'statement_imports', 'arrivals', 'arrival_evidence', 'journal_lines')`);
    expect(loose).toEqual([]);

    // Matches of every kind made before the part after this one (0069) stay as they were; today's code looks with it in place.
    const heads = async () => (await pg.query(`select to_jsonb(h) as h from statement_matches h order by id`)).rows;
    await pg.exec('set session_replication_role = replica');
    for (const [door, by] of [['person', o.userId], ['arrived', null], ['arrived', o.userId]]) await pg.query(`insert into statement_matches (company_id, money_account_id, door, made_by, ended_by, ended_at, end_note) values ($1, $2, $3, $4, $5, now(), 'Over')`, [o.companyId, bank, door, by, o.userId]);
    await pg.exec('set session_replication_role = origin');
    const made = await heads();
    await run(pg, () => true);
    expect(await heads()).toEqual(made);
    // The next look: the accounts that hold statements are due, and only what the books don't hold waits.
    expect((await lookOverAll(deps)).changed).toBe(1);
    const state = async (l: { line: string }) => (await pg.query<{ s: string }>(`select state as s from statement_lines where id = $1`, [l.line])).rows[0]!.s;
    expect([await state(seen), await state(fresh), await state(out)]).toEqual(['open', 'matched', 'open']);
  }, 120_000);

  it('stops, and changes nothing, where a payment from a statement has no line behind it', async () => {
    const { pg, o, bank } = await before();
    await pg.query(`insert into arrivals (company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, 5000, '2026-12-05', 'to_confirm', 'statement')`, [o.companyId, bank]);
    await expect(run(pg, (n) => n <= NAME)).rejects.toThrow(/no line behind it/);
    expect((await pg.query(`select to_regclass('statement_matches') as t`)).rows).toEqual([{ t: null }]);
  }, 120_000);
});
