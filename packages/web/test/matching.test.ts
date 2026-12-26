import { describe, expect, it } from 'vitest';
import { asked, type BookMove, difference, lineSays } from '@/lib/matching';
import { layoutOpenLines } from '@/lib/viz/openLines';

// The browser's half of matching statement lines (G2-12): what is sent, what is said, and the picture.

const move = (o: Partial<BookMove>): BookMove => ({ key: 'x', arrivalId: null, entryId: null, lineNo: null, date: '2026-12-01', amount: 100, what: 'A journal', detail: null, href: null, waiting: false, ...o });

describe('matching', () => {
  it('sends ids and nothing about amounts or days', () => {
    expect(asked(['l1'], [move({ arrivalId: 'a1' }), move({ entryId: 'e1', lineNo: 2 })])).toEqual({ lineIds: ['l1'], moves: [{ arrivalId: 'a1' }, { entryId: 'e1', lineNo: 2 }] });
  });
  it('says how far apart the two sides are, whichever way the money goes', () => {
    expect([difference(-500, -500), difference(500, 100), difference(-500, -700)]).toEqual([{ even: true, left: 0 }, { even: false, left: 400 }, { even: false, left: -200 }]);
    expect(lineSays({ id: 'l', date: '2026-12-01', time: null, amount: 1, description: 'x', reference: 'R1', bankId: null, payer: 'P' })).toBe('R1 · P');
  });
});

describe('the lines still to explain, drawn', () => {
  const l = (id: string, date: string, amount: number) => ({ id, date, amount });
  it('puts money in above the rule and money out below, each on its day, sized by its amount', () => {
    const p = layoutOpenLines([l('a', '2026-12-01', 40_000), l('b', '2026-12-01', 10_000), l('c', '2026-12-10', -10_000)], 0, 280, 10)!;
    const at = Object.fromEntries(p.dots.map((d) => [d.id, d]));
    expect(at.a!.y).toBeLessThan(p.rule);
    expect(at.b!.y).toBeLessThan(at.a!.y);
    expect(at.c!.y).toBeGreaterThan(p.rule);
    expect(at.a!.x).toBe(at.b!.x);
    expect(at.c!.x).toBeGreaterThan(at.a!.x);
    expect(at.a!.r / at.b!.r).toBeCloseTo(2);
  });
  it('stays inside its frame with many lines on a day, one line alone, and years of them', () => {
    const many = layoutOpenLines(Array.from({ length: 60 }, (_, i) => l(`m${i}`, '2026-12-01', 5_000)), 0, 280, 10)!;
    for (const d of many.dots) expect(d.y).toBeGreaterThanOrEqual(10);
    expect(layoutOpenLines([l('a', '2026-12-01', 5)], 0, 280, 10)).toMatchObject({ days: 14, dots: [{ id: 'a' }] });
    const years = layoutOpenLines([l('old', '2024-01-01', 5), l('new', '2026-12-01', 5)], 0, 280, 10)!;
    expect([years.days, years.dots.map((d) => d.id)]).toEqual([184, ['new']]);
    expect(layoutOpenLines([], 0, 280, 10)).toBeNull();
  });
});
