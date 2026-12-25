import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultDeps } from '../src/deps.js';
import { seedSample } from '../src/sample/company.js';
import { SecretBox } from '../src/security/crypto.js';
import { builtAgainstFixed, NINE } from './fixed-reports.js';
import { makeKit, onboard, type Kit } from './gate2-kit.js';
import { putHistory } from './made-up-books.js';
import { TODAY, trade, work } from './reports-kit.js';
import { tickingDatabase } from './ticking-db.js';

/**
 * A built report gives the same figures as the fixed ones, to the cent (what a wrong report looks like: the
 * reviews of the cash basis, 24 Dec 2026). Three books: a small company, the sample company with goods, and
 * made-up histories of every kind of entry in any order. Nine periods each.
 */
describe('built reports and the fixed ones', () => {
  let kit: Kit;
  beforeAll(async () => { kit = await makeKit(Date.parse(`${TODAY}T08:00:00Z`)); }, 120_000);
  afterAll(async () => { await kit?.close(); });
  afterEach(() => { vi.useRealTimers(); });

  it('agree on a small company', async () => {
    const o = await trade(kit, 'ian@same.co.ke', 'Same');
    await work(kit, o);
    const { differ, checked } = await builtAgainstFixed(kit.deps, o.companyId, o.userId, NINE);
    expect(differ).toEqual([]);
    expect(checked).toBeGreaterThan(200);
  }, 120_000);

  const RUNS = Number(process.env.AXYON_BOOKS ?? 12);
  it(`agree on ${RUNS} made-up histories`, async () => {
    const o = await onboard(kit, 'ann@madeup.co.ke', 'Made Up Ltd');
    let entries = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      entries += await putHistory((s, p) => kit.pg.query(s, p), o.companyId, o.userId, seed);
      const { differ } = await builtAgainstFixed(kit.deps, o.companyId, o.userId, seed % 4 === 1 ? NINE : NINE.slice(seed % 3, (seed % 3) + 2), false);
      expect(differ, `history ${seed}`).toEqual([]);
    }
    expect(entries).toBeGreaterThan(RUNS * 15);
  }, 240_000);

  it('would show a difference: each of these, put in on purpose, is found', async () => {
    const o = await onboard(kit, 'eve@wrong.co.ke', 'Wrong Ltd');
    await putHistory((s, p) => kit.pg.query(s, p), o.companyId, o.userId, 3);
    const real = kit.deps.db.run;
    // The reports role is given a view with one thing wrong in it.
    const broken = async (from: string, to: string) => {
      const def = (await kit.pg.query<{ d: string }>(`select pg_get_viewdef('report_ledger'::regclass) as d`)).rows[0]!.d;
      expect(def, from).toContain(from);
      await kit.pg.exec(`create or replace view report_ledger with (security_barrier) as ${def.replace(from, to)}`);
      try { return (await builtAgainstFixed(kit.deps, o.companyId, o.userId, [NINE[3]!], false)).differ.length; } finally { await kit.pg.exec(`create or replace view report_ledger with (security_barrier) as ${def}`); }
    };
    const end = 'WHERE (';
    expect(await broken(end, `WHERE (e.source_type <> 'opening') AND (`)).toBeGreaterThan(0);
    expect(await broken(end, `WHERE (e.reversal_of is null) AND (`)).toBeGreaterThan(0);
    expect(await broken(end, `WHERE (l.line_no < 4) AND (`)).toBeGreaterThan(0);
    expect(await broken('e.entry_date AS day', `(e.entry_date + 1) AS day`)).toBeGreaterThan(0);
    expect((await builtAgainstFixed(kit.deps, o.companyId, o.userId, [NINE[3]!], false)).differ).toEqual([]);
    expect(kit.deps.db.run).toBe(real);
  }, 120_000);

  it('agree on the sample company, with goods, pay runs, assets and everything else', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T06:00:00Z'), shouldAdvanceTime: true });
    const pg = new PGlite();
    try {
      for (const m of migrations()) await pg.exec(m.sql);
      const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ('owner@seed.test', 'Sample Owner') returning id`);
      const deps = defaultDeps(tickingDatabase(pg), new SecretBox(randomBytes(32)), { onlinePayments: true });
      await seedSample(pg, deps);
      await seedSample(pg, deps, { goods: true });
      const company = (await pg.query<{ id: string }>(`select id from companies`)).rows[0]!.id;
      const { differ, checked } = await builtAgainstFixed(deps, company, rows[0]!.id, NINE);
      expect(differ).toEqual([]);
      expect(checked).toBeGreaterThan(300);
    } finally { await pg.close(); }
  }, 240_000);
});
