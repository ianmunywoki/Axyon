import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { clientAddress } from '../src/security/client-address.js';
import { signUp } from '../src/services/onboarding.js';
import { importStatement, previewStatement, saveStatementProfile, withdrawStatement } from '../src/services/statements.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Statements imported at the same moment, on real PostgreSQL (design section 10, R3; migration 0044a):
// one line at the bank is one line here, whoever sends it and however.

const HEAD = ['Date', 'Details', 'Amount', 'Balance'];
const MAP = { date: 0, dateOrder: 'ymd', valueDate: null, description: [1], reference: null, bankId: null, payer: null, amount: { kind: 'signed', column: 2 }, balance: 3, decimal: '.', status: null, leaveOut: [] };

describe.skipIf(!RACE_PG_URL)('statements imported at once', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  const act = <T>(fn: (sql: Sql, a: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  let n = 0;
  async function account(balances = true): Promise<string> {
    const { rows } = await db.pool.query(
      `with a as (insert into accounts (company_id, code, name, type, statement_line) values ($1, $2, 'Race bank', 'asset', 'Cash and cash equivalents') returning code)
       insert into money_accounts (company_id, kind, name, ledger_account) select $1, 'bank', $3, code from a returning id`, [companyId, String(9100 + ++n), `Race bank ${n}`]);
    await db.pool.query(`update statement_imports set imported_at = imported_at - interval '2 hours'`);
    await act((sql, a) => saveStatementProfile(sql, a, rows[0].id, { headings: HEAD, mapping: { ...MAP, balance: balances ? 3 : null }, version: 0 }));
    return rows[0].id as string;
  }
  /** Days `from` to `to` of December, one line of KES 10 each day, with the balance they all share. */
  const days = (from: number, to: number, times = 1) => [HEAD, ...Array.from({ length: to - from + 1 }, (_, i) => from + i).flatMap((d) =>
    Array.from({ length: times }, () => [`2026-12-${String(d).padStart(2, '0')}`, 'Daily', '10.00', `${d * 10}.00`]))];
  const file = { name: 'a.csv', size: 10, sha256: 'a'.repeat(64) };
  const digest = async (id: string, rows: string[][]) => (await act((sql, a) => previewStatement(sql, db.deps, a, id, { file, rows }))).digest;
  const bring = (id: string, rows: string[][], d: string, extra: object = {}) => act((sql, a) => importStatement(sql, db.deps, a, id, { file, rows, digest: d, ...extra }));
  const live = async (id: string) => (await db.pool.query(`select line_date::text as d, occurrence as o from statement_lines where money_account_id = $1 and state <> 'withdrawn' order by 1, 2`, [id])).rows;

  beforeAll(async () => {
    db = await makeRaceDb();
    ({ companyId, userId } = await signUp(db.deps, { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'race@x.example', password: 'Nairobi rains in November' }, clientAddress(undefined)));
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });

  it('the same file sent by eight at once is one import, and all are told of it', async () => {
    const id = await account();
    const rows = days(1, 5);
    const d = await digest(id, rows);
    const results = await Promise.all(Array.from({ length: 8 }, () => bring(id, rows, d)));
    expect(new Set(results.map((r) => r.import.id)).size).toBe(1);
    expect(results.filter((r) => !r.already)).toHaveLength(1);
    expect(await live(id)).toHaveLength(5);
  });

  it('two files that overlap never bring a shared line in twice', async () => {
    for (let i = 0; i < 6; i++) {
      const id = await account();
      const files = [days(1, 6), days(4, 10), days(3, 8)];
      const checked = await Promise.all(files.map((f) => digest(id, f)));
      const results = await Promise.allSettled(files.map((f, k) => bring(id, f, checked[k]!)));
      // Each was checked against an empty account: the first in wins, the others are asked to check again.
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'CHECK_AGAIN' });
      for (const f of files) {
        try {
          await bring(id, f, await digest(id, f));
        } catch (err) {
          expect(err).toMatchObject({ code: 'NOT_IMPORTED' });
        }
      }
      expect((await live(id)).map((l) => l.d)).toEqual(Array.from({ length: 10 }, (_, k) => `2026-12-${String(k + 1).padStart(2, '0')}`));
    }
  });

  it('lines that look the same, without balances, are counted once each', async () => {
    const id = await account(false);
    const [a, b] = [days(4, 5, 2), days(5, 6, 3)];
    const [da, dbl] = [await digest(id, a), await digest(id, b)];
    await Promise.allSettled([bring(id, a, da), bring(id, b, dbl)]);
    for (const f of [a, b]) await bring(id, f, await digest(id, f), { repeatsChecked: true }).catch(() => undefined);
    expect((await live(id)).filter((l) => l.d === '2026-12-05').map((l) => l.o)).toEqual([1, 2, 3]);
  });

  it('holds against SQL that never goes through the API', async () => {
    const id = await account();
    const profile = (await db.pool.query(`select id from statement_profiles where money_account_id = $1`, [id])).rows[0].id;
    // The same line written by two connections as the app's role, each a complete import with other rows.
    const byHand = (hash: string) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => {
      const imp = randomUUID();
      await sql.query(`insert into statement_imports (id, company_id, money_account_id, profile_id, file_name, file_size, file_hash, rows_hash, row_count, line_count, new_count, seen_count, left_out_count, first_date, last_date, opening_minor, closing_minor, imported_by)
        values ($1, $2, $3, $4, 'x', 1, repeat('a', 64), repeat($5, 64), 2, 1, 1, 0, 0, '2026-12-01', '2026-12-01', 0, 100, $6)`, [imp, companyId, id, profile, hash, userId]);
      await sql.query(`insert into statement_import_rows (import_id, company_id, money_account_id, rows) values ($1, $2, $3, '[[], []]')`, [imp, companyId, id]);
      await sql.query(`insert into statement_lines (company_id, money_account_id, import_id, position, row_no, line_date, amount_minor, balance_minor, description, fingerprint, occurrence)
        values ($1, $2, $3, 1, 2, '2026-12-01', 100, 100, 'Same', repeat('0', 64), 1)`, [companyId, id, imp]);
      await sql.query(`update statement_imports set status = 'live' where id = $1`, [imp]);
    });
    const results = await Promise.allSettled(['1', '2', '3', '4'].map(byHand));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: '23505' });
    expect(await live(id)).toHaveLength(1);
  });

  it('withdrawing one statement while another brings its lines in again never loses or doubles a line', async () => {
    for (let i = 0; i < 6; i++) {
      const id = await account();
      const [a, b] = [days(1, 6), days(4, 9)];
      const first = await bring(id, a, await digest(id, a));
      const d = await digest(id, b);
      const [out, into] = await Promise.allSettled([act((sql, x) => withdrawStatement(sql, db.deps, x, first.import.id, { reason: 'A race test' })), bring(id, b, d)]);
      expect(out.status).toBe('fulfilled');
      // Second in after the withdrawal: told to check again, and then every line is its own.
      if (into.status === 'rejected') {
        expect(into.reason).toMatchObject({ code: 'CHECK_AGAIN' });
        await bring(id, b, await digest(id, b));
      }
      expect((await live(id)).map((l) => l.d)).toEqual([4, 5, 6, 7, 8, 9].map((k) => `2026-12-0${k}`));
    }
  });
});
