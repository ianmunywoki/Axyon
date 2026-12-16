import { describe, expect, it } from 'vitest';
import { countAt } from '../components/viz/CountTo';
import { compactKes, percent } from '../lib/viz/format';
import { stackBlocks } from '../lib/viz/stack';
import {
  addDays, bandTicks, dateSpan, dayName, dayNum, dayScale, daysIn, isoOf, isWeekend, mondayOf, monthsFrom, shortDate, shortMonth, weekRows,
} from '../lib/viz/time';

// The shared kit for the round-2 visuals: dates, scales, stacking and short figures.

describe('viz kit: dates in UTC', () => {
  it('counts days and turns them back into dates', () => {
    expect(dayNum('1970-01-01')).toBe(0);
    expect(isoOf(dayNum('2026-12-14'))).toBe('2026-12-14');
    expect(addDays('2026-12-28', 7)).toBe('2027-01-04');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('finds the Monday of a week, and weekends', () => {
    expect(mondayOf('2026-12-17')).toBe('2026-12-14'); // Thursday
    expect(mondayOf('2026-12-14')).toBe('2026-12-14');
    expect(mondayOf('2026-12-20')).toBe('2026-12-14'); // Sunday belongs to the week before
    expect(mondayOf('2027-01-01')).toBe('2026-12-28');
    expect(['2026-12-19', '2026-12-20'].map(isWeekend)).toEqual([true, true]);
    expect(['2026-12-18', '2026-12-21'].map(isWeekend)).toEqual([false, false]);
    expect(dayName('2026-12-14')).toBe('Monday');
  });

  it('lists days, months and weeks', () => {
    expect(daysIn('2026-12-30', '2027-01-02')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
    expect(daysIn('2026-12-02', '2026-12-01')).toEqual([]);
    expect(monthsFrom('2026-11', 4)).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(monthsFrom('2027-02', -3)).toEqual(['2026-12', '2027-01', '2027-02']);
    const weeks = weekRows('2026-12-14', addDays('2026-12-14', 41));
    expect(weeks).toHaveLength(6);
    expect(weeks.map((w) => w.days.length)).toEqual([7, 7, 7, 7, 7, 7]);
    expect(weeks[5]!.monday).toBe('2027-01-18');
    // A range starting mid-week keeps only its own days in the first and last week.
    const part = weekRows('2026-12-17', '2026-12-22');
    expect(part.map((w) => w.monday)).toEqual(['2026-12-14', '2026-12-21']);
    expect(part[0]!.days).toEqual(['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
    expect(part[1]!.days).toEqual(['2026-12-21', '2026-12-22']);
    expect(weekRows('2026-12-22', '2026-12-21')).toEqual([]);
  });

  it('writes short dates and spans', () => {
    expect(shortDate('2027-01-04')).toBe('4 Jan');
    expect(shortMonth('2026-12-01')).toBe('Dec');
    expect(shortMonth('2027-01-01')).toBe('Jan 2027');
    expect(dateSpan('2027-01-04', '2027-01-06')).toBe('4 to 6 Jan');
    expect(dateSpan('2026-12-28', '2027-01-03')).toBe('28 Dec to 3 Jan');
    expect(dateSpan('2027-01-04', '2027-01-04')).toBe('4 Jan');
  });
});

describe('viz kit: a scale of days', () => {
  it('gives each day an equal column and finds the day under a pixel', () => {
    const s = dayScale('2026-12-14', '2027-01-24', 150, 570); // 42 days over 420px
    expect(s.w).toBe(10);
    expect(s.x('2026-12-14')).toBe(150);
    expect(s.x('2026-12-15')).toBe(160);
    expect(s.x('2027-01-24')).toBe(560);
    expect(s.x('2027-01-25')).toBe(570); // past the end carries on at the same pitch
    expect(s.at(150)).toBe('2026-12-14');
    expect(s.at(569.9)).toBe('2027-01-24');
    expect(s.at(-40)).toBe('2026-12-14');
    expect(s.at(9999)).toBe('2027-01-24');
  });

  it('copes with a single day', () => {
    const s = dayScale('2026-12-14', '2026-12-14', 0, 100);
    expect(s.w).toBe(100);
    expect(s.at(50)).toBe('2026-12-14');
  });

  it('labels Mondays, firsts of the month, or the two ends, thinning when tight', () => {
    const weeks = bandTicks('2026-12-14', '2027-01-24', 0, 840, 'weeks');
    expect(weeks.map((t) => t.label)).toEqual(['14 Dec', '21 Dec', '28 Dec', '4 Jan', '11 Jan', '18 Jan']);
    expect(weeks[1]!.x).toBe(140);
    const tight = bandTicks('2026-12-14', '2027-01-24', 0, 240, 'weeks');
    expect(tight.length).toBeLessThan(6);
    expect(tight[0]!.label).toBe('14 Dec');
    const months = bandTicks('2026-10-15', '2027-03-10', 0, 900, 'months');
    expect(months.map((t) => t.label)).toEqual(['Nov', 'Dec', 'Jan 2027', 'Feb', 'Mar']);
    const year = bandTicks('2026-01-01', '2028-12-31', 0, 300, 'months');
    expect(year.length).toBeGreaterThan(1);
    expect(year.every((t) => ['Jan', 'Jul', 'Apr', 'Oct'].some((m) => t.label.startsWith(m)))).toBe(true);
    expect(bandTicks('2026-10-17', '2026-12-15', 0, 600, 'ends')).toEqual([
      { iso: '2026-10-17', x: 0, label: '17 Oct', anchor: 'start' },
      { iso: '2026-12-15', x: 600, label: '15 Dec', anchor: 'end' },
    ]);
  });
});

describe('viz kit: stacking blocks', () => {
  const opts = { extent: 200, scale: 1, min: 8, gap: 2, max: 12 };

  it('stacks in the given order with gaps, each block true to its value', () => {
    const r = stackBlocks([{ id: 'a', value: 50 }, { id: 'b', value: 30 }, { id: 'c', value: 20 }], opts);
    expect(r.blocks).toEqual([{ id: 'a', at: 0, size: 50 }, { id: 'b', at: 52, size: 30 }, { id: 'c', at: 84, size: 20 }]);
    expect(r.pooled).toBeNull();
  });

  it('is empty for nothing, and leaves out values of zero or less', () => {
    expect(stackBlocks([], opts)).toEqual({ blocks: [], pooled: null });
    expect(stackBlocks([{ id: 'a', value: 0 }, { id: 'b', value: -5 }], opts)).toEqual({ blocks: [], pooled: null });
  });

  it('draws one thin block at the minimum rather than as "+1 more"', () => {
    const r = stackBlocks([{ id: 'a', value: 3 }], opts);
    expect(r.blocks).toEqual([{ id: 'a', at: 0, size: 8 }]);
    expect(r.pooled).toBeNull();
  });

  it('pools the smallest past the most blocks allowed, keeping the totals', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, value: 10 + i }));
    const r = stackBlocks(items, { ...opts, extent: 10_000 });
    expect(r.blocks).toHaveLength(12);
    expect(r.pooled!.count).toBe(8);
    const drawn = r.blocks.reduce((t, b) => t + items.find((i) => i.id === b.id)!.value, 0);
    expect(drawn + r.pooled!.value).toBe(items.reduce((t, i) => t + i.value, 0));
    // The largest are the ones kept, still in the order given.
    expect(r.blocks.map((b) => b.id)).toEqual(items.slice(8).map((i) => i.id));
    expect(r.pooled!.at).toBe(r.blocks[11]!.at + r.blocks[11]!.size + 2);
  });

  it('pools blocks too thin to see when there are several', () => {
    const r = stackBlocks([{ id: 'big', value: 100 }, { id: 't1', value: 2 }, { id: 't2', value: 3 }], opts);
    expect(r.blocks.map((b) => b.id)).toEqual(['big']);
    expect(r.pooled).toEqual({ count: 2, value: 5, at: 102, size: 8 });
  });

  it('pools more when the stack would run past the room there is', () => {
    // 190 of value fits 195px, but not with four gaps between five blocks.
    const items = [{ id: 'a', value: 120 }, { id: 'b', value: 54 }, { id: 'c', value: 9 }, { id: 'd', value: 4 }, { id: 'e', value: 3 }];
    const r = stackBlocks(items, { ...opts, min: 2, extent: 195 });
    const end = r.pooled ? r.pooled.at + r.pooled.size : r.blocks[r.blocks.length - 1]!.at + r.blocks[r.blocks.length - 1]!.size;
    expect(end).toBeLessThanOrEqual(195);
    expect(r.blocks[0]).toEqual({ id: 'a', at: 0, size: 120 });
    expect(r.blocks.reduce((t, b) => t + items.find((i) => i.id === b.id)!.value, 0) + r.pooled!.value).toBe(190);
  });

  it('does not pool everything when the scale itself is too large for the room', () => {
    const r = stackBlocks([{ id: 'a', value: 150 }, { id: 'b', value: 100 }], { ...opts, extent: 200 });
    expect(r.blocks).toHaveLength(2);
    expect(r.pooled).toBeNull();
  });

  it('handles 500 items within the room and the cap', () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ id: `r${i}`, value: 1 + ((i * 7919) % 97) }));
    const total = items.reduce((t, i) => t + i.value, 0);
    const r = stackBlocks(items, { extent: 180, scale: 180 / total, min: 8, gap: 2, max: 12 });
    expect(r.blocks.length).toBeLessThanOrEqual(12);
    const drawn = r.blocks.reduce((t, b) => t + items.find((i) => i.id === b.id)!.value, 0);
    expect(drawn + (r.pooled?.value ?? 0)).toBe(total);
    const end = r.pooled ? r.pooled.at + r.pooled.size : 0;
    expect(end).toBeLessThanOrEqual(180 + 1e-6);
  });
});

describe('viz kit: short figures and counting', () => {
  it('writes KES short for chart labels, from cents', () => {
    expect(compactKes(123_450_000)).toBe('1.2m');
    expect(compactKes(100_000_000)).toBe('1m');
    expect(compactKes(1_576_000_000)).toBe('15.8m');
    expect(compactKes(45_000_000)).toBe('450k');
    expect(compactKes(1_250_000)).toBe('13k');
    expect(compactKes(840_000)).toBe('8,400');
    expect(compactKes(85_000)).toBe('850');
    expect(compactKes(0)).toBe('0');
    expect(compactKes(99_960_000)).toBe('1m'); // never "1000k"
    expect(compactKes(-45_000_000)).toBe('-450k');
    expect(compactKes(25_000_000_000)).toBe('250m');
    expect(percent(0.624)).toBe('62%');
    expect(percent(null)).toBe('–');
  });

  it('counts from the old figure to the new one, whole, ending exactly on it', () => {
    expect(countAt(100, 200, 0)).toBe(100);
    expect(countAt(100, 200, 1)).toBe(200);
    expect(countAt(100, 200, 2)).toBe(200);
    const mid = countAt(100, 200, 0.5);
    expect(mid).toBeGreaterThan(150); // eased out: most of the way by half time
    expect(Number.isInteger(countAt(0, 7, 0.33))).toBe(true);
    expect(countAt(500, 300, 1)).toBe(300);
    // Money counts in whole shillings on the way, and lands on the exact cents.
    expect(countAt(85_126_040, 81_966_000, 0.4, 100) % 100).toBe(0);
    expect(countAt(85_126_040, 81_966_055, 1, 100)).toBe(81_966_055);
  });
});
