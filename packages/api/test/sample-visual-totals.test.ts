import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { arrivalItems, layoutArrivals } from '@/lib/viz/arrivals';
import { railSummary } from '@/lib/viz/closeRail';
import { layoutFloatLine } from '@/lib/viz/floatLine';
import { dealMatchesPick, layoutHorizon } from '@/lib/viz/horizon';
import { kenyaDay, layoutWaitingLine } from '@/lib/viz/waitingLine';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SAMPLE_NAME, seedSample } from '../src/sample/company.js';
import { actIn, type SeedContext } from '../src/sample/kit.js';
import { SecretBox } from '../src/security/crypto.js';
import { listClaims } from '../src/services/claims.js';
import { pipeline } from '../src/services/crm.js';
import { listPayments } from '../src/services/money-in.js';
import { monthEnd } from '../src/services/month-end.js';
import { getBox, listBoxes } from '../src/services/pettycash.js';

// The round-2 visuals on the sample company (npm run dev:seed): each one's total line, worked out by
// the same pure layout the page draws with, equals the server's own total or the footer of the table
// under it. And the sample shows what the visuals are for: deals gone cold, one past its date.

const TODAY = '2026-12-17';
let pg: PGlite;
let ctx: SeedContext;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${TODAY}T06:00:00Z`), shouldAdvanceTime: true });
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ('owner@visuals.test', 'Sample Owner') returning id`);
  const owner = { id: rows[0]!.id, email: 'owner@visuals.test', name: 'Sample Owner' };
  const deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { onlinePayments: true });
  await seedSample(pg, deps);
  const companyId = (await pg.query<{ id: string }>(`select id from companies where legal_name = $1`, [SAMPLE_NAME])).rows[0]!.id;
  ctx = { pg, deps, owner, today: TODAY, companyId, named: SAMPLE_NAME };
}, 600_000);

afterAll(async () => {
  vi.useRealTimers();
  await pg.close();
});

const asOwner = <T>(fn: Parameters<ReturnType<typeof actIn>>[1]) => actIn(ctx)(ctx.owner.id, fn) as Promise<T>;
const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);

describe('the round-2 visuals on the sample company', () => {
  it('Horizon: its total is the server’s open total, and the sample has deals gone cold and one past its date', async () => {
    const p = await asOwner<Awaited<ReturnType<typeof pipeline>>>((sql, a) => pipeline(sql, ctx.deps, a));
    const open = p.deals.filter((d) => d.stage.outcome === 'open');
    const rank = new Map(p.stages.map((s) => [s.id, s.position]));
    const l = layoutHorizon(open.map((d) => ({
      id: d.id, value: d.value, weighted: d.weighted, probability: d.stage.probability, expectedClose: d.expectedClose, rank: rank.get(d.stage.id)!,
      cold: d.daysInStage >= p.stuckDays && d.nextDue === null,
    })), { today: p.today, width: 900 });
    expect(p.cut).toBe(false);
    expect({ count: l.count, value: l.value, weighted: l.weighted }).toEqual(p.open);
    expect(sum(l.columns.map((c) => c.weighted))).toBe(p.open.weighted);
    // The table under a picked month adds up to its column.
    for (const c of l.columns) {
      const rows = p.deals.filter((d) => dealMatchesPick({ kind: 'month', id: c.key }, d, p.today, p.stuckDays));
      expect(sum(rows.map((d) => d.value)), c.key).toBe(c.value);
      expect(sum(rows.map((d) => d.weighted)), c.key).toBe(c.weighted);
    }
    expect(l.columns.find((c) => c.key === 'past')!.count).toBe(1);
    expect(sum(l.columns.map((c) => c.cold))).toBe(2);
    expect(open.map((d) => d.daysInStage).sort((a, b) => b - a).slice(0, 4)).toEqual([52, 41, 34, 12]);
  });

  it('Arrivals: its total is what came in over 30 days, and the Received table’s footer for those days', async () => {
    const list = await asOwner<Awaited<ReturnType<typeof listPayments>>>((sql, a) => listPayments(sql, ctx.deps, a));
    const { mode, items } = arrivalItems(list);
    expect(mode).toBe('receipt');
    const l = layoutArrivals(items, { from: list.arrivals.from, to: list.arrivals.to, x0: 0, x1: 900, top: 18, height: 176 });
    expect(l.total).toBe(list.last30);
    expect(l.total).toBeGreaterThan(0);
    const inWindow = list.items.filter((r) => !r.reversed && r.date >= list.arrivals.from && r.date <= list.arrivals.to);
    expect(sum(inWindow.map((r) => r.amount))).toBe(list.last30);
    expect(l.count).toBe(inWindow.length);
    // The sample's reversed payment is not drawn.
    expect(list.items.some((r) => r.reversed && r.date >= list.arrivals.from)).toBe(true);
  });

  it('Float Line: it ends at the box’s balance, the top-up is the float less it, and a voucher waits', async () => {
    const { boxes } = await asOwner<Awaited<ReturnType<typeof listBoxes>>>((sql, a) => listBoxes(sql, a));
    const box = await asOwner<Awaited<ReturnType<typeof getBox>>>((sql, a) => getBox(sql, a, boxes[0]!.id));
    const waiting = box.vouchers.filter((v) => v.status === 'awaiting_approval');
    const l = layoutFloatLine({
      movements: box.movements.map((m) => ({ ...m, kind: m.kind as 'voucher' })), float: box.float, today: TODAY, width: 800, height: 200,
      waiting: { count: waiting.length, amount: sum(waiting.map((v) => v.amount)) },
    });
    expect(l.balance).toBe(box.balance);
    expect(box.toTopUp).toBe(Math.max(0, box.float - box.balance));
    expect(l.waiting?.count).toBe(1);
    expect(l.marks.length).toBe(box.movements.filter((m) => m.date >= l.from).length);
  });

  it('Waiting Line: its total is the waiting list’s, claim by claim', async () => {
    const claims = await asOwner<Awaited<ReturnType<typeof listClaims>>>((sql, a) => listClaims(sql, a, 'waiting'));
    const l = layoutWaitingLine(claims.map((c) => ({ id: c.id, status: c.status as 'submitted', total: c.total, sentOn: kenyaDay(c.submittedAt) })), { today: TODAY, width: 760 });
    expect(l.count).toBe(claims.length);
    expect(l.total).toBe(sum(claims.map((c) => c.total)));
    expect(l.lanes.map((x) => x.count)).toEqual([2, 1]);
    // The approved claim not yet paid has waited past two weeks.
    expect(l.oldest).toBe(16);
    expect(l.blocks.filter((b) => b.slow).map((b) => b.lane)).toEqual(['approved']);
  });

  it('The close rail: last month’s close, part done', async () => {
    const m = await asOwner<Awaited<ReturnType<typeof monthEnd>>>((sql, a) => monthEnd(sql, ctx.deps, a, '2026-11'));
    expect(m.steps).toHaveLength(8);
    expect(railSummary(m.steps)).toBe('5 done · 1 skipped · 2 open');
  });
});
