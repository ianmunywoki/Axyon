import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadActor } from '../src/services/permissions.js';
import { createMoneyAccount, updateMoneyAccount } from '../src/services/money-accounts.js';
import { postJournal } from '../src/services/reports.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// An account archived and used at the same moment, on real connections (0052). Whichever comes first
// wins and the other is refused: never an archived account with money or a journal waiting for it.
// By SQL on both sides, so it is the database's own lock that is tested and not the API's.

describe.skipIf(!RACE_PG_URL)('a money account archived while it is used, on PostgreSQL', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  type Run = Parameters<Parameters<RaceDb['deps']['db']['run']>[2]>[0];
  const run = <T>(fn: (sql: Run) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, fn as never) as Promise<T>;
  const account = (name: string) => run(async (sql) => createMoneyAccount(sql, db.deps, await loadActor(sql, companyId, userId), { kind: 'bank', name }));
  const archive = (sql: Run, id: string) => sql.query(`update money_accounts set archived_at = now(), updated_by = $2 where id = $1`, [id, userId]);
  const ask = (sql: Run, code: string) =>
    sql.query(`insert into journal_requests (company_id, entry_date, memo, lines, total_minor, reason, prepared_by) values ($1, '2026-12-05', 'By SQL', $2::jsonb, 100, 'control_account', $3)`,
      [companyId, JSON.stringify([{ account: code, debit: 100 }, { account: '1010', credit: 100 }]), userId]);
  const journal = async (sql: Run, debit: string, credit: string) =>
    postJournal(sql, db.deps, await loadActor(sql, companyId, userId), { date: '2026-12-05', memo: 'Moving money', lines: [{ account: debit, debit: 500 }, { account: credit, credit: 500 }] });
  const answer = (p: Promise<unknown>) => p.then(() => 'done', (e: { code?: string }) => e.code ?? 'error');

  /** Do `first`, keep its transaction open until `second` has had time to reach the lock, then let both end. */
  async function together(first: (sql: Run) => Promise<unknown>, second: (sql: Run) => Promise<unknown>) {
    let started!: () => void;
    let release!: () => void;
    const begun = new Promise<void>((r) => { started = r; });
    const hold = new Promise<void>((r) => { release = r; });
    const a = answer(run(async (sql) => { await first(sql); started(); await hold; }));
    await begun;
    let ended = false;
    const b = answer(run(second)).finally(() => { ended = true; });
    await new Promise((r) => setTimeout(r, 250));
    const waited = !ended;
    release();
    return { first: await a, second: await b, waited };
  }

  beforeAll(async () => {
    db = await makeRaceDb();
    const app = buildApp(db.deps);
    await app.ready();
    const s = (await app.inject({ method: 'POST', url: '/v1/signup', payload: { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@race.co.ke', password: 'Nairobi rains in November' } })).json();
    ({ companyId, userId } = s);
    await app.close();
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  it('a journal asked for by SQL waits for the archiving, then is refused', async () => {
    const a = await account('KCB');
    expect(await together((sql) => archive(sql, a.id), (sql) => ask(sql, a.ledgerAccount))).toEqual({ first: 'done', second: 'P0052', waited: true });
  });

  it('archiving by SQL waits for a journal under way, then is refused', async () => {
    const a = await account('Equity');
    expect(await together((sql) => ask(sql, a.ledgerAccount), (sql) => archive(sql, a.id))).toEqual({ first: 'done', second: 'P0052', waited: true });
    const b = await account('Stanbic');
    expect(await together((sql) => journal(sql, b.ledgerAccount, '1010'), (sql) => archive(sql, b.id))).toEqual({ first: 'done', second: 'P0052', waited: true });
    expect(await together((sql) => journal(sql, '1010', b.ledgerAccount), (sql) => archive(sql, b.id))).toEqual({ first: 'done', second: 'done', waited: true });
  });

  it('two accounts can’t take one name at the same moment, and nothing deadlocks', async () => {
    const [a, b] = [await account('Absa'), await account('Co-op')];
    const rename = (id: string) => (sql: Run) => sql.query(`update money_accounts set name = 'The same', updated_by = $2 where id = $1`, [id, userId]);
    expect(await together(rename(a.id), rename(b.id))).toEqual({ first: 'done', second: 'P0052', waited: true });
    // The API and SQL on one account, many times over: each ends one way or the other.
    const c = await account('Family');
    const api = (archived: boolean) => run(async (sql) => updateMoneyAccount(sql, await loadActor(sql, companyId, userId), c.id, { archived }));
    const all = await Promise.all(Array.from({ length: 24 }, (_, i) => answer(i % 3 === 0 ? api(i % 2 === 0) : i % 3 === 1 ? run((sql) => archive(sql, c.id)) : run((sql) => journal(sql, ...(i % 2 ? [c.ledgerAccount, '1010'] : ['1010', c.ledgerAccount]) as [string, string])))));
    expect(all.filter((x) => !['done', 'P0052', 'NOT_EMPTY', 'ACCOUNT_ARCHIVED'].includes(x))).toEqual([]);
    const { rows } = await db.pool.query(`select m.name from money_accounts m where m.archived_at is not null and (select coalesce(sum(debit_minor - credit_minor), 0) from journal_lines l where l.company_id = m.company_id and l.account_code = m.ledger_account) <> 0`);
    expect(rows).toEqual([]);
  });
});
