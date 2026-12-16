import { describe, expect, it } from 'vitest';
import { arrivalItems, arrivalWeeks, layoutArrivals, type ArrivalItem } from '@/lib/viz/arrivals';
import { railSummary, repeatingSummary } from '@/lib/viz/closeRail';
import { layoutFloatLine, spentOver, stepPath, type FloatMove } from '@/lib/viz/floatLine';
import { bucketOf, horizonBuckets, layoutHorizon, type HorizonDeal } from '@/lib/viz/horizon';
import { addDays } from '@/lib/viz/time';
import { CLAIM_SLOW_DAYS, daysWaiting, kenyaDay, layoutWaitingLine, type WaitingClaim } from '@/lib/viz/waitingLine';

// The round-2 visuals for the pipeline and the cash modules: their layouts are pure, so each is
// checked here for what it promises: totals equal the input, pooling, empty, one, and 500 items.

const TODAY = '2026-12-17';
const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);

// ------------------------------------------------------------------ Horizon

const deal = (n: number, o: Partial<HorizonDeal> = {}): HorizonDeal => {
  const value = o.value ?? 1_000_000_00;
  const probability = o.probability ?? 50;
  return { id: `d${n}`, value, weighted: Math.round((value * probability) / 100), probability, expectedClose: '2027-01-06', rank: 3, cold: false, ...o };
};

describe('Horizon: open deals by the month they should close', () => {
  it('puts each deal in its bucket: past its date, this month and the next five, later, no date', () => {
    expect(horizonBuckets(TODAY)).toEqual(['past', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05', 'later', 'none']);
    expect(bucketOf('2026-12-16', TODAY)).toBe('past');
    expect(bucketOf('2026-11-30', TODAY)).toBe('past');
    expect(bucketOf(TODAY, TODAY)).toBe('2026-12');
    expect(bucketOf('2027-05-31', TODAY)).toBe('2027-05');
    expect(bucketOf('2027-06-01', TODAY)).toBe('later');
    expect(bucketOf(null, TODAY)).toBe('none');
  });

  it('adds up to the deals given, column by column, with the weighted fill inside each block', () => {
    const deals = [
      deal(1, { value: 3_200_000_00, probability: 75, expectedClose: '2027-01-06', rank: 4 }),
      deal(2, { value: 1_500_000_00, probability: 75, expectedClose: '2026-12-11', rank: 4 }),
      deal(3, { value: 4_500_000_00, probability: 50, expectedClose: '2027-01-20', rank: 3, cold: true }),
      deal(4, { value: 450_000_00, probability: 10, expectedClose: null, rank: 1 }),
      deal(5, { value: 1_800_000_00, probability: 10, expectedClose: '2027-04-06', rank: 1 }),
    ];
    const l = layoutHorizon(deals, { today: TODAY, width: 900, height: 180 });
    expect(l.count).toBe(5);
    expect(l.value).toBe(sum(deals.map((d) => d.value)));
    expect(l.weighted).toBe(sum(deals.map((d) => d.weighted)));
    expect(sum(l.columns.map((c) => c.value))).toBe(l.value);
    expect(sum(l.columns.map((c) => c.weighted))).toBe(l.weighted);
    const jan = l.columns.find((c) => c.key === '2027-01')!;
    expect(jan).toMatchObject({ count: 2, value: 7_700_000_00, weighted: 4_650_000_00, cold: 1 });
    // The stage nearest to winning stands at the bottom of its column.
    expect(jan.ids).toEqual(['d1', 'd3']);
    const [b1, b3] = ['d1', 'd3'].map((id) => l.blocks.find((b) => b.id === id)!);
    expect(b1!.y + b1!.h).toBeCloseTo(l.base);
    expect(b3!.y + b3!.h).toBeCloseTo(b1!.y - 2);
    expect(b1!.fill).toBeCloseTo(b1!.h * 0.75);
    expect(b3!.cold).toBe(true);
    expect(l.blocks.find((b) => b.id === 'd2')!.past).toBe(true);
    // One scale for every column: the tallest fills the height, with its gap.
    expect(b1!.h + 2 + b3!.h).toBeCloseTo(180);
    expect(l.blocks.find((b) => b.id === 'd5')!.h / b1!.h).toBeCloseTo(1_800_000 / 3_200_000);
    // Blocks are the column less 6 each side.
    expect(b1!.w).toBeCloseTo(900 / 9 - 12);
  });

  it('draws nothing for no deals, and gives one to three deals blocks tall enough for a name', () => {
    const empty = layoutHorizon([], { today: TODAY, width: 900 });
    expect(empty.blocks).toEqual([]);
    expect(empty.columns).toHaveLength(9);
    expect(empty.value).toBe(0);
    const one = layoutHorizon([deal(1, { value: 100_00 }), deal(2, { value: 5_000_000_00 })], { today: TODAY, width: 900 });
    expect(Math.min(...one.blocks.map((b) => b.h))).toBeGreaterThanOrEqual(28);
    // A deal of zero is still a deal: drawn at the minimum.
    const zero = layoutHorizon([deal(1, { value: 0, weighted: 0 })], { today: TODAY, width: 900 });
    expect(zero.blocks).toHaveLength(1);
    expect(zero.blocks[0]!.h).toBeGreaterThanOrEqual(28);
  });

  it('pools the smallest past twelve in a column into "+N more", and still adds up with 500 deals', () => {
    const deals = Array.from({ length: 500 }, (_, i) => deal(i, {
      value: (i + 1) * 10_000_00,
      expectedClose: i % 10 === 0 ? null : addDays(TODAY, (i % 200) - 20),
      probability: [10, 25, 50, 75][i % 4]!,
      rank: (i % 4) + 1,
    }));
    const l = layoutHorizon(deals, { today: TODAY, width: 900, height: 180 });
    for (const c of l.columns) {
      const drawn = l.blocks.filter((b) => b.column === c.key);
      const pool = l.pooled.find((p) => p.column === c.key);
      expect(drawn.length).toBeLessThanOrEqual(12);
      expect(drawn.length + (pool?.count ?? 0)).toBe(c.count);
      // Every deal is drawn or pooled, never both.
      expect(new Set([...drawn.map((b) => b.id), ...(pool?.ids ?? [])]).size).toBe(c.count);
      if (pool) expect(pool.value + sum(drawn.map((b) => deals.find((d) => d.id === b.id)!.value))).toBe(c.value);
      // Nothing runs above the top.
      for (const b of drawn) expect(b.y).toBeGreaterThanOrEqual(-0.01);
      if (pool) expect(pool.y).toBeGreaterThanOrEqual(-0.01);
    }
    expect(sum(l.columns.map((c) => c.count))).toBe(500);
    expect(l.value).toBe(sum(deals.map((d) => d.value)));
  });
});

// --------------------------------------------------------------- Float Line

const move = (n: number, date: string, kind: FloatMove['kind'], amount: number, balance: number): FloatMove => ({ id: String(n), date, kind, amount, balance });

describe('Float Line: the cash in a box over 60 days', () => {
  const moves = [
    move(1, '2026-11-17', 'topup', 2_000_000, 2_000_000),
    move(2, '2026-11-18', 'voucher', -185_000, 1_815_000),
    move(3, '2026-11-20', 'voucher', -120_000, 1_695_000),
    move(4, '2026-11-20', 'void', 120_000, 1_815_000),
    move(5, '2026-12-01', 'topup', 185_000, 2_000_000),
    move(6, '2026-12-09', 'count', -15_000, 1_985_000),
  ];

  it('steps through the balance after each movement and ends at the box’s balance, at Today', () => {
    const l = layoutFloatLine({ movements: moves, float: 2_000_000, today: TODAY, width: 600, height: 200, waiting: { count: 1, amount: 780_000 } });
    expect(l.from).toBe('2026-11-17');
    expect(l.opening).toBe(0);
    expect(l.balance).toBe(1_985_000);
    expect(l.marks.map((m) => m.id)).toEqual(['1', '2', '3', '4', '5', '6']);
    // Each mark sits on the line at its balance; the line ends level with the last.
    for (const m of l.marks) expect(l.points.some((p) => Math.abs(p.x - m.x) < 0.01 && Math.abs(p.y - m.y) < 0.01)).toBe(true);
    const end = l.points[l.points.length - 1]!;
    expect(end.y).toBeCloseTo(l.y(1_985_000));
    // Steps only: each segment is level or upright.
    for (let i = 1; i < l.points.length; i++) {
      const [a, b] = [l.points[i - 1]!, l.points[i]!];
      expect(Math.abs(a.x - b.x) < 0.01 || Math.abs(a.y - b.y) < 0.01).toBe(true);
    }
    // Two on one day share an x.
    expect(l.marks[2]!.x).toBeCloseTo(l.marks[3]!.x);
    // The waiting drop: from the balance to what it would leave.
    expect(l.waiting).toMatchObject({ count: 1, amount: 780_000, after: 1_205_000 });
    expect(l.waiting!.toY).toBeGreaterThan(l.waiting!.fromY);
    expect(l.waiting!.x).toBeGreaterThan(end.x);
    // The float and zero: the float is under the top (10% headroom), zero is the bottom.
    expect(l.floatY).toBeGreaterThan(l.y0);
    expect(l.zeroY).toBeCloseTo(l.y1);
    expect(stepPath(l.points).startsWith('M')).toBe(true);
  });

  it('starts 60 days back at the balance older movements left', () => {
    const old = [move(1, '2026-08-01', 'topup', 2_000_000, 2_000_000), move(2, '2026-09-01', 'voucher', -500_000, 1_500_000), move(3, '2026-12-10', 'voucher', -100_000, 1_400_000)];
    const l = layoutFloatLine({ movements: old, float: 2_000_000, today: TODAY, width: 600, height: 200 });
    expect(l.from).toBe(addDays(TODAY, -60));
    expect(l.opening).toBe(1_500_000);
    expect(l.marks.map((m) => m.id)).toEqual(['3']);
    expect(l.points[0]!.y).toBeCloseTo(l.y(1_500_000));
  });

  it('draws the float and an empty baseline with no movements, and one step for one', () => {
    const none = layoutFloatLine({ movements: [], float: 2_000_000, today: TODAY, width: 600, height: 200 });
    expect(none.marks).toEqual([]);
    expect(none.balance).toBe(0);
    expect(none.waiting).toBeNull();
    expect(none.points.every((p) => Math.abs(p.y - none.zeroY) < 0.01)).toBe(true);
    const one = layoutFloatLine({ movements: [moves[0]!], float: 2_000_000, today: TODAY, width: 600, height: 200 });
    expect(one.marks).toHaveLength(1);
    expect(one.balance).toBe(2_000_000);
  });

  it('keeps 500 movements on the plot, in order, ending at the balance', () => {
    let bal = 0;
    const many = Array.from({ length: 500 }, (_, i) => {
      const amount = i % 25 === 0 ? 2_000_000 : -((i % 7) + 1) * 1_000;
      bal += amount;
      return move(i + 1, addDays(TODAY, -Math.floor((500 - i) / 9)), i % 25 === 0 ? 'topup' : 'voucher', amount, bal);
    });
    const l = layoutFloatLine({ movements: many, float: 2_000_000, today: TODAY, width: 600, height: 200 });
    expect(l.balance).toBe(bal);
    for (const m of l.marks) {
      expect(m.x).toBeGreaterThanOrEqual(l.x0);
      expect(m.x).toBeLessThanOrEqual(l.x1);
      expect(m.y).toBeGreaterThanOrEqual(l.y0 - 0.01);
      expect(m.y).toBeLessThanOrEqual(l.y1 + 0.01);
    }
    expect(l.marks.length + many.filter((m) => m.date < l.from).length).toBe(500);
  });

  it('says what went out over the last 28 days: vouchers and claims, less voids', () => {
    // 28 days to 10 Dec: the tea on 18 Nov, and a taxi voided the day it was paid.
    expect(spentOver(moves, '2026-12-10')).toBe(185_000);
    // 28 days to 17 Dec start on 20 Nov: only the voided taxi, so nothing went out.
    expect(spentOver(moves, TODAY)).toBe(0);
    expect(spentOver([...moves, move(7, '2026-12-16', 'claim', -80_000, 1_905_000)], TODAY)).toBe(80_000);
    expect(spentOver([], TODAY)).toBe(0);
  });
});

// -------------------------------------------------------------- Waiting Line

const claim = (n: number, status: WaitingClaim['status'], total: number, sentOn: string): WaitingClaim => ({ id: `c${n}`, status, total, sentOn });

describe('Waiting Line: claims waiting, by days since they were sent', () => {
  it('places each claim by its age, in its lane, red from two weeks', () => {
    const claims = [claim(1, 'submitted', 480_000, '2026-12-01'), claim(2, 'submitted', 100_000, '2026-12-15'), claim(3, 'approved', 320_000, '2026-12-11')];
    const l = layoutWaitingLine(claims, { today: TODAY, width: 700, labelOf: (c, d) => `${c.id} · ${d} days` });
    expect(l).toMatchObject({ count: 3, total: 900_000, oldest: 16, maxDays: 21 });
    const b1 = l.blocks.find((b) => b.id === 'c1')!;
    expect(b1).toMatchObject({ lane: 'submitted', days: 16, slow: true });
    expect(b1.x + b1.w).toBeCloseTo(l.x(16));
    expect(b1.w).toBeCloseTo(64);
    const b2 = l.blocks.find((b) => b.id === 'c2')!;
    expect(b2.slow).toBe(false);
    expect(b2.w).toBeCloseTo(8 + (100_000 / 480_000) * 56);
    expect(l.blocks.find((b) => b.id === 'c3')!.lane).toBe('approved');
    expect(daysWaiting('2026-12-03', TODAY)).toBe(CLAIM_SLOW_DAYS);
    expect(l.lanes.map((x) => [x.label, x.count, x.total])).toEqual([['To approve', 2, 580_000], ['To pay', 1, 320_000]]);
    expect(l.ticks.find((t) => t.slow)!.label).toBe('2 weeks');
    // The three oldest carry labels where there is room.
    expect(l.blocks.filter((b) => b.label).length).toBe(3);
  });

  it('stacks claims that would overlap, up to three rows, then pools the rest', () => {
    const same = Array.from({ length: 5 }, (_, i) => claim(i, 'submitted', 300_000, '2026-12-10'));
    const l = layoutWaitingLine(same, { today: TODAY, width: 700 });
    expect(l.blocks.map((b) => b.row).sort()).toEqual([0, 1, 2]);
    expect(l.pooled).toHaveLength(1);
    expect(l.pooled[0]).toMatchObject({ lane: 'submitted', count: 2, total: 600_000 });
    // No two blocks in a row overlap.
    for (const a of l.blocks) for (const b of l.blocks) if (a !== b && a.row === b.row && a.lane === b.lane) expect(a.x + a.w <= b.x || b.x + b.w <= a.x).toBe(true);
  });

  it('draws nothing for nothing waiting, one block for one, and stretches past three weeks for the oldest', () => {
    const none = layoutWaitingLine([], { today: TODAY, width: 700 });
    expect(none).toMatchObject({ count: 0, total: 0, blocks: [], maxDays: 21 });
    const old = layoutWaitingLine([claim(1, 'approved', 50_000, '2026-11-01')], { today: TODAY, width: 700 });
    expect(old.maxDays).toBe(46);
    expect(old.blocks[0]!.x + old.blocks[0]!.w).toBeCloseTo(old.x1);
  });

  it('reads the day a claim was sent in Kenya, from the database’s timestamp', () => {
    expect(kenyaDay('2026-12-15 08:00:00.123456+00')).toBe('2026-12-15');
    expect(kenyaDay('2026-12-15 22:30:00+00')).toBe('2026-12-16');
    expect(kenyaDay('2026-12-16 00:30:00+03')).toBe('2026-12-16');
    expect(kenyaDay('2026-12-15T21:00:00.000Z')).toBe('2026-12-16');
    expect(kenyaDay('2026-12-15')).toBe('2026-12-15');
  });

  it('keeps 500 claims to the lanes and adds them all up', () => {
    const many = Array.from({ length: 500 }, (_, i) => claim(i, i % 3 ? 'submitted' : 'approved', 10_000 + (i % 37) * 1_000, addDays(TODAY, -(i % 30))));
    const l = layoutWaitingLine(many, { today: TODAY, width: 700 });
    expect(l.blocks.length + sum(l.pooled.map((p) => p.count))).toBe(500);
    expect(l.total).toBe(sum(many.map((c) => c.total)));
    for (const b of l.blocks) {
      expect(b.row).toBeLessThan(3);
      expect(b.x).toBeGreaterThanOrEqual(l.x0);
      expect(b.x + b.w).toBeLessThanOrEqual(l.x1 + 0.01);
    }
  });
});

// ----------------------------------------------------------------- Arrivals

const FROM = addDays(TODAY, -29);
const receipt = (n: number, date: string, channel: string, amount: number, reversed = false) => ({ id: `r${n}`, date, channel, amount, reversed: reversed ? { at: date } : null });

describe('Arrivals: what came in over 30 days, by day and method', () => {
  const items = [
    receipt(1, '2026-12-15', 'mpesa', 40_000_00), receipt(2, '2026-12-15', 'mpesa', 20_000_00),
    receipt(3, '2026-12-09', 'bank', 203_000_00), receipt(4, '2026-12-09', 'mpesa', 115_000_00),
    receipt(5, '2026-12-08', 'bank', 7_000_00, true), receipt(6, '2026-11-18', 'wise', 60_000_00), receipt(7, '2026-11-17', 'bank', 99_000_00),
  ];
  const arrivals = {
    from: FROM, to: TODAY,
    byDay: [
      { date: '2026-11-18', channel: 'wise', amount: 60_000_00, count: 1 },
      { date: '2026-12-09', channel: 'bank', amount: 203_000_00, count: 1 },
      { date: '2026-12-09', channel: 'mpesa', amount: 115_000_00, count: 1 },
      { date: '2026-12-15', channel: 'mpesa', amount: 60_000_00, count: 2 },
    ],
  };

  it('draws one block per payment when the list holds the whole 30 days, leaving out reversed ones', () => {
    const { mode, items: drawn } = arrivalItems({ items, truncated: false, arrivals });
    expect(mode).toBe('receipt');
    expect(drawn.map((d) => d.id)).toEqual(['r1', 'r2', 'r3', 'r4', 'r6']);
    const l = layoutArrivals(drawn, { from: FROM, to: TODAY, x0: 0, x1: 900, top: 10, height: 160 });
    expect(l.total).toBe(438_000_00);
    expect(l.count).toBe(5);
    expect(l.total).toBe(sum(arrivals.byDay.map((d) => d.amount)));
    expect(l.days).toHaveLength(30);
    expect(l.byChannel).toEqual([
      { channel: 'mpesa', amount: 175_000_00, count: 3 },
      { channel: 'bank', amount: 203_000_00, count: 1 },
      { channel: 'wise', amount: 60_000_00, count: 1 },
    ]);
    // M-Pesa at the bottom of its day, then bank.
    const [m, b] = ['r4', 'r3'].map((id) => l.blocks.find((k) => k.id === id)!);
    expect(m!.y + m!.h).toBeCloseTo(l.base);
    expect(b!.y + b!.h).toBeCloseTo(m!.y - 2);
    // The tallest day fills the height.
    expect(m!.h + 2 + b!.h).toBeCloseTo(160);
  });

  it('draws the server’s day totals when the cut list misses some of the 30 days, and still adds up', () => {
    const cut = items.slice(0, 2);
    const { mode, items: drawn } = arrivalItems({ items: cut, truncated: true, arrivals });
    expect(mode).toBe('day');
    expect(drawn.map((d) => d.id)).toEqual(['2026-11-18|wise', '2026-12-09|bank', '2026-12-09|mpesa', '2026-12-15|mpesa']);
    const l = layoutArrivals(drawn, { from: FROM, to: TODAY, x0: 0, x1: 900, top: 10, height: 160 });
    expect(l.total).toBe(438_000_00);
    expect(l.count).toBe(5);
    // A cut list that still reaches back before the 30 days holds them all.
    expect(arrivalItems({ items, truncated: true, arrivals }).mode).toBe('receipt');
  });

  it('draws nothing in an empty month, and one block for one payment', () => {
    const none = layoutArrivals([], { from: FROM, to: TODAY, x0: 0, x1: 900, top: 10, height: 160 });
    expect(none).toMatchObject({ total: 0, count: 0, blocks: [], byChannel: [] });
    expect(none.days).toHaveLength(30);
    const one = layoutArrivals([{ id: 'r1', date: TODAY, channel: 'bank', amount: 5_000_00, count: 1 }], { from: FROM, to: TODAY, x0: 0, x1: 900, top: 10, height: 160 });
    expect(one.blocks).toHaveLength(1);
    expect(one.blocks[0]!.h).toBeCloseTo(160);
  });

  it('pools a busy day past twelve, and adds up 500 payments', () => {
    const many: ArrivalItem[] = Array.from({ length: 500 }, (_, i) => ({
      id: `r${i}`, date: addDays(TODAY, -(i % 30)), channel: (['mpesa', 'bank', 'wise', 'paystack'] as const)[i % 4]!, amount: 1_000_00 + (i % 13) * 2_500_00, count: 1,
    }));
    const l = layoutArrivals(many, { from: FROM, to: TODAY, x0: 0, x1: 900, top: 10, height: 160 });
    expect(l.total).toBe(sum(many.map((m) => m.amount)));
    expect(l.count).toBe(500);
    for (const d of l.days) {
      const drawn = l.blocks.filter((b) => b.date === d.date);
      const pool = l.pooled.find((p) => p.date === d.date);
      expect(drawn.length).toBeLessThanOrEqual(12);
      expect(drawn.length + (pool?.ids.length ?? 0)).toBe(d.ids.length);
      for (const b of drawn) expect(b.y).toBeGreaterThanOrEqual(10 - 0.01);
    }
    // Weeks, newest first, add up too.
    const weeks = arrivalWeeks(many, FROM, TODAY, 300);
    expect(sum(weeks.map((w) => w.total))).toBe(l.total);
    expect(weeks[0]!.to).toBe(TODAY);
    expect(Math.max(...weeks.map((w) => sum(w.parts.map((p) => p.w))))).toBeCloseTo(300);
  });
});

// ------------------------------------------------- close rail and repeating

describe('the month-end rail and the repeating invoices sentence', () => {
  it('counts the steps by state, leaving out what is zero', () => {
    const steps = (s: string) => s.split('').map((c) => ({ state: (c === 'd' ? 'done' : c === 's' ? 'skipped' : 'open') as 'done' | 'skipped' | 'open' }));
    expect(railSummary(steps('dddddsoo'))).toBe('5 done · 1 skipped · 2 open');
    expect(railSummary(steps('dddddddd'))).toBe('8 done');
    expect(railSummary(steps('oooooooo'))).toBe('0 done · 8 open');
  });

  it('works out about what running schedules bill a month, and the next one', () => {
    const s = repeatingSummary([
      { status: 'active', frequency: 'monthly', gross: 2_784_000, nextDate: '2027-01-01', client: 'Kijani' },
      { status: 'active', frequency: 'quarterly', gross: 6_264_000, nextDate: '2027-01-15', client: 'Amani' },
      { status: 'active', frequency: 'yearly', gross: 12_000_000, nextDate: '2027-03-01', client: 'Simba' },
      { status: 'paused', frequency: 'monthly', gross: 99_999_999, nextDate: '2026-12-20', client: 'Paused Ltd' },
    ]);
    expect(s.count).toBe(3);
    expect(s.monthly).toBe(2_784_000 + 2_088_000 + 1_000_000);
    expect(s.next?.client).toBe('Kijani');
    expect(repeatingSummary([])).toEqual({ count: 0, monthly: 0, next: null });
  });
});
