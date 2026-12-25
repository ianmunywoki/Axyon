import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultDeps } from '../src/deps.js';
import { SAMPLE_NAME, seedSample } from '../src/sample/company.js';
import { actIn, type SeedContext } from '../src/sample/kit.js';
import { SecretBox } from '../src/security/crypto.js';
import { enterRate, foreignBalances, setCurrency } from '../src/services/fx.js';
import { goldenReports } from './fx-golden-reports.js';
import { tickingDatabase } from './ticking-db.js';
import { createMoneyAccount } from '../src/services/money-accounts.js';
import { balanceSheet, postJournal, trialBalance } from '../src/services/reports.js';

// Part FX-1: every KES figure that exists stays as it is, to the cent. The sample company's reports as
// JSON, before USD is switched on and after, byte for byte. (Against the code before 0059 the same JSON
// was compared once, by hand: docs/DECISIONS.md, "FX-1 Currency foundation", Tests.)

const TODAY = '2026-12-17';
let pg: PGlite;
let ctx: SeedContext;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${TODAY}T06:00:00Z`), shouldAdvanceTime: true });
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ('owner@golden.test', 'Sample Owner') returning id`);
  const owner = { id: rows[0]!.id, email: 'owner@golden.test', name: 'Sample Owner' };
  const deps = defaultDeps(tickingDatabase(pg), new SecretBox(randomBytes(32)), { onlinePayments: true });
  await seedSample(pg, deps);
  ctx = { pg, deps, owner, today: TODAY, companyId: (await pg.query<{ id: string }>(`select id from companies where legal_name = $1`, [SAMPLE_NAME])).rows[0]!.id };
}, 600_000);
afterAll(async () => {
  vi.useRealTimers();
  await pg.close();
});

describe('the sample company’s figures with US dollars', () => {
  it('are the same, byte for byte, once USD is on; and a dollar account adds its own line and moves no other', async () => {
    const own = <T>(fn: Parameters<ReturnType<typeof actIn>>[1]) => actIn(ctx)(ctx.owner.id, fn) as Promise<T>;
    const before = await goldenReports(ctx);
    expect(Object.keys(before)).toHaveLength(12);
    for (const [name, json] of Object.entries(before)) expect(json.length, name).toBeGreaterThan(50);
    await own(async (sql, a) => {
      await setCurrency(sql, ctx.deps, a, 'USD', { on: true, paymentInstructions: 'Equity Bank' });
      await enterRate(sql, ctx.deps, a, 'USD', { rate: '129', date: TODAY, source: 'cbk' });
    });
    const after = await goldenReports(ctx);
    for (const name of Object.keys(before)) expect(after[name] === before[name], name).toBe(true);

    const tb = () => own<Awaited<ReturnType<typeof trialBalance>>>((sql, a) => trialBalance(sql, ctx.deps, a));
    const was = await tb();
    const account = await own<{ ledgerAccount: string }>((sql, a) => createMoneyAccount(sql, ctx.deps, a, { kind: 'bank', name: 'Equity dollars', currency: 'USD' }));
    expect(account.ledgerAccount).toBe('1015');
    await own((sql, a) => postJournal(sql, ctx.deps, a, { date: TODAY, memo: 'Dollars', lines: [{ account: '1015', debit: 64_500_000, foreign: { currency: 'USD', amount: 500_000 } }, { account: '3400', credit: 64_500_000 }] }));
    const now = await tb();
    const others = (t: typeof was) => t.lines.filter((l) => l.code !== '1015' && l.code !== '3400');
    expect(others(now)).toEqual(others(was));
    expect(now.lines.find((l) => l.code === '1015')).toMatchObject({ closing: 64_500_000, foreign: { currency: 'USD', amount: 500_000 } });
    expect((await own<Awaited<ReturnType<typeof balanceSheet>>>((sql, a) => balanceSheet(sql, ctx.deps, a))).balanced).toBe(true);
    expect((await own<Awaited<ReturnType<typeof foreignBalances>>>((sql, a) => foreignBalances(sql, a, 'USD'))).items).toHaveLength(1);
  }, 300_000);
});
