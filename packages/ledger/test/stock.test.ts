import { describe, expect, it } from 'vitest';
import { emptyStock, KENYA_SERVICES_CHART, Ledger, share, stockEntry, stockIn, stockOut, toMilli, valueAtCost, type StockState, type Valuation } from '../src/index.js';

// Stock valuation (IFRS for SMEs s.13): weighted average and FIFO, goods going out with nothing on
// hand and the true-up when they arrive, and the postings, which always balance.

const U = (n: number) => n * 1000;
const run = (method: Valuation, steps: (['in', number, number] | ['out', number])[]) => {
  let s: StockState = emptyStock();
  const costs: number[] = [];
  const trueUps: number[] = [];
  for (const step of steps) {
    if (step[0] === 'in') {
      const r = stockIn(s, method, U(step[1]), step[2], { receipt: true });
      s = r.state;
      trueUps.push(r.trueUp);
    } else {
      const r = stockOut(s, method, U(step[1]));
      s = r.state;
      costs.push(r.cost);
    }
  }
  return { s, costs, trueUps };
};

describe('stock valuation', () => {
  it('weighted average: each issue at the average of what is on hand, and the last unit takes what is left', () => {
    // 10 at 100.00, then 10 at 130.00: average 115.00.
    const { s, costs } = run('average', [['in', 10, 100_000], ['in', 10, 130_000], ['out', 5], ['out', 15]]);
    expect(costs).toEqual([57_500, 172_500]);
    expect(s).toMatchObject({ qty: 0, value: 0, layers: [] });
  });

  it('weighted average rounds each issue to the cent and never leaves a stray cent behind', () => {
    // 3 at 100.00 total: 33.33, then 33.34 (half of the 66.67 left), then the last unit takes 33.33.
    const { s, costs } = run('average', [['in', 3, 10_000], ['out', 1], ['out', 1], ['out', 1]]);
    expect(costs).toEqual([3_333, 3_334, 3_333]);
    expect(costs.reduce((a, b) => a + b, 0)).toBe(10_000);
    expect(s.value).toBe(0);
  });

  it('FIFO: issues come from the oldest layer first', () => {
    const { s, costs } = run('fifo', [['in', 10, 100_000], ['in', 10, 130_000], ['out', 12], ['out', 3]]);
    // 10 × 100 + 2 × 130, then 3 × 130.
    expect(costs).toEqual([126_000, 39_000]);
    expect(s).toMatchObject({ qty: U(5), value: 65_000, layers: [{ qty: U(5), value: 65_000 }] });
  });

  it('FIFO and average agree when every receipt has the same price', () => {
    const steps: (['in', number, number] | ['out', number])[] = [['in', 4, 40_000], ['out', 3], ['in', 6, 60_000], ['out', 5]];
    expect(run('fifo', steps).costs).toEqual(run('average', steps).costs);
  });

  it('going below zero costs at the last receipt, and the next receipt trues it up through cost of sales', () => {
    // 2 on hand at 100 each; 5 go out: 2 at 100, 3 at the last cost of 100.
    let r = run('average', [['in', 2, 20_000], ['out', 5]]);
    expect(r.costs).toEqual([50_000]);
    expect(r.s).toMatchObject({ qty: U(-3), value: -30_000 });
    // 5 arrive at 120 each: 3 fill the gap (costed at 100, really 120: 60.00 more to cost of sales).
    const after = stockIn(r.s, 'average', U(5), 60_000, { receipt: true });
    expect(after.trueUp).toBe(6_000);
    expect(after.state).toMatchObject({ qty: U(2), value: 24_000 });
    // FIFO: the same, and the two left make one layer.
    r = run('fifo', [['in', 2, 20_000], ['out', 5]]);
    const f = stockIn(r.s, 'fifo', U(5), 60_000, { receipt: true });
    expect(f.trueUp).toBe(6_000);
    expect(f.state).toMatchObject({ qty: U(2), value: 24_000, layers: [{ qty: U(2), value: 24_000 }] });
    // A receipt that fills only part of the gap leaves the rest of it waiting.
    const part = stockIn(r.s, 'fifo', U(1), 9_000, { receipt: true });
    expect(part.trueUp).toBe(-1_000);
    expect(part.state).toMatchObject({ qty: U(-2), value: -20_000, layers: [] });
  });

  it('with nothing ever received, goods go out at nothing and the first receipt carries their cost', () => {
    const out = stockOut(emptyStock(), 'average', U(2));
    expect(out.cost).toBe(0);
    const back = stockIn(out.state, 'average', U(2), 30_000, { receipt: true });
    expect(back.trueUp).toBe(30_000);
    expect(back.state).toMatchObject({ qty: 0, value: 0 });
  });

  it('a return or a count surplus does not change the last receipt cost', () => {
    const s = stockIn(emptyStock(), 'average', U(1), 10_000, { receipt: true }).state;
    const after = stockIn(s, 'average', U(1), 50_000).state;
    expect(after.last).toEqual({ qty: U(1), value: 10_000 });
    expect(valueAtCost(after, U(1))).toBe(30_000);
    expect(valueAtCost(emptyStock(), U(1))).toBe(0);
  });

  it('works in thousandths, and refuses anything else', () => {
    expect(toMilli(2.5)).toBe(2500);
    expect(toMilli(0.001)).toBe(1);
    expect(toMilli(1.0005)).toBeNull();
    expect(toMilli('2')).toBeNull();
    expect(() => stockOut(emptyStock(), 'fifo', 0)).toThrow();
    expect(() => stockIn(emptyStock(), 'fifo', 1.5, 100)).toThrow();
    expect(() => stockIn(emptyStock(), 'fifo', 1000, -1)).toThrow();
    expect(share(-10_001, 1, 2)).toBe(-5_001);
    expect(share(10_001, 1, 2)).toBe(5_001);
  });

  it('stock postings always balance and post through the ledger', () => {
    const ledger = new Ledger({ companyId: 'radd', accounts: KENYA_SERVICES_CHART, now: () => '2026-12-17T00:00:00Z' });
    const entry = stockEntry({
      id: 'grn1', date: '2026-12-17', memo: 'Goods received', preparedBy: 'u1',
      legs: [
        { debit: '1200', credit: '2005', amount: 100_000 },
        { debit: '5050', credit: '1200', amount: -2_500 },
        { debit: '5060', credit: '1200', amount: 0 },
      ],
    })!;
    expect(entry.source).toEqual({ type: 'stock', id: 'grn1' });
    expect(entry.lines).toEqual([
      { account: '1200', debit: 100_000 }, { account: '2005', credit: 100_000 },
      { account: '1200', debit: 2_500 }, { account: '5050', credit: 2_500 },
    ]);
    expect(() => ledger.post(entry)).not.toThrow();
    expect(stockEntry({ id: 'x', date: '2026-12-17', memo: 'Nothing', preparedBy: 'u1', legs: [{ debit: '1200', credit: '2005', amount: 0 }] })).toBeNull();
  });
});
