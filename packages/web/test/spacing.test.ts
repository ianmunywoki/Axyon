import { describe, expect, it } from 'vitest';
import { collide, fitLabels, placeDots, readableDots } from '@/lib/viz/spacing';

describe('words and dots on a chart', () => {
  it('knows when two labels touch, whatever their anchor', () => {
    expect(collide([{ x: 0, width: 40, anchor: 'start' }, { x: 60, width: 40 }])).toBe(true);
    expect(collide([{ x: 0, width: 40, anchor: 'start' }, { x: 70, width: 40 }])).toBe(false);
    expect(collide([{ x: 100, width: 40, anchor: 'end' }, { x: 100, width: 40, anchor: 'start' }])).toBe(true);
  });
  it('keeps the first labels and drops those that would touch them or leave the chart', () => {
    const l = (x: number) => ({ x, width: 60 });
    expect(fitLabels([l(150), l(120), l(60), l(290), l(10)], 300).map((k) => k.x)).toEqual([150, 60]);
  });
  it('spreads dots that share a date, inside the band, the same way every time', () => {
    const dots = Array.from({ length: 6 }, () => ({ x: 100, r: 14 }));
    const ys = placeDots(dots, 20, 230);
    expect(placeDots(dots, 20, 230)).toEqual(ys);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(34);
    expect(Math.max(...ys)).toBeLessThanOrEqual(216);
    const sorted = [...ys].sort((a, b) => a - b);
    expect(sorted.every((y, i) => i === 0 || y - sorted[i - 1]! >= 25)).toBe(true);
  });
  it('writes a figure only on a dot nothing covers', () => {
    expect(readableDots([{ x: 0, y: 0, r: 16 }, { x: 10, y: 4, r: 16 }, { x: 80, y: 0, r: 16 }, { x: 120, y: 0, r: 8 }], 28)).toEqual([false, true, true, false]);
  });
});
