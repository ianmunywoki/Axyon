import { describe, expect, it } from 'vitest';
import { canOpen, describeRole, PAGES, railItems, ROLE_ORDER, ROLE_SUMMARY } from '@/lib/access';
import { coverWords, parseQuantity, qty, qtyUnit } from '@/lib/stock';
import { coverLayout, coverMatches, coverState, type CoverItem } from '@/lib/viz/stockCover';

// Stock in the web app: the Cover visual's layout (pure), quantities as people write them, and who
// sees the stock pages (none of them until the API counts the grants, which waits for the company
// to hold goods).

const item = (over: Partial<CoverItem>): CoverItem => ({ id: 'a', name: 'A', unit: null, kind: 'stocked', onHand: 10, daysLeft: 30, belowReorder: false, reorderLevel: null, onOrder: 0, ...over });

describe('Cover: days of stock left', () => {
  it('puts what needs acting on first: out, low, soonest to run out, then what didn’t sell', () => {
    const items = [
      item({ id: 'idle', name: 'Idle', daysLeft: null }),
      item({ id: 'ok90', name: 'Slow', daysLeft: 90 }),
      item({ id: 'low', name: 'Low', daysLeft: 12, belowReorder: true }),
      item({ id: 'out', name: 'Out', onHand: 0, daysLeft: 0, belowReorder: true }),
      item({ id: 'ok9', name: 'Fast', daysLeft: 9 }),
      item({ id: 'bags', name: 'Bags', kind: 'non_stocked', daysLeft: null }),
    ];
    const l = coverLayout(items);
    expect(l.rows.map((r) => `${r.item.id} ${r.state}`)).toEqual(['out out', 'low low', 'ok9 ok', 'ok90 ok', 'idle idle']);
    expect(l.counts).toEqual({ out: 1, low: 1, ok: 2, idle: 1 });
    expect(l.scaleDays).toBe(90);
    expect(l.rows.map((r) => r.share)).toEqual([0, 12 / 90, 0.1, 1, null]);
    expect(l.more).toBe(0);
  });

  it('keeps the scale between 30 and 180 days, cuts longer bars and counts what it leaves out', () => {
    expect(coverLayout([item({ daysLeft: 3 })]).scaleDays).toBe(30);
    const long = coverLayout([item({ daysLeft: 900 })]);
    expect([long.scaleDays, long.rows[0]!.share, long.rows[0]!.capped]).toEqual([180, 1, true]);
    const many = coverLayout(Array.from({ length: 40 }, (_, n) => item({ id: `i${n}`, name: `Item ${String(n).padStart(2, '0')}`, daysLeft: n + 1 })), 12);
    expect([many.rows.length, many.more]).toEqual([12, 28]);
    expect(many.rows[0]!.item.id).toBe('i0');
    expect(coverLayout([])).toMatchObject({ rows: [], more: 0, scaleDays: 30 });
  });

  it('matches table rows to a pick: one item, or a state', () => {
    const low = item({ id: 'low', belowReorder: true });
    expect(coverState(low)).toBe('low');
    expect(coverMatches({ kind: 'item', id: 'low' }, low)).toBe(true);
    expect(coverMatches({ kind: 'cover', id: 'low' }, low)).toBe(true);
    expect(coverMatches({ kind: 'cover', id: 'out' }, low)).toBe(false);
    expect(coverMatches({ kind: 'cover', id: 'idle' }, item({ kind: 'non_stocked', daysLeft: null }))).toBe(false);
    expect(coverMatches({ kind: 'client', id: 'low' }, low)).toBe(false);
  });
});

describe('quantities and words', () => {
  it('reads and writes quantities to three decimal places', () => {
    expect([parseQuantity('2.5'), parseQuantity('1,200'), parseQuantity('0'), parseQuantity('1.0005'), parseQuantity('-1'), parseQuantity('')]).toEqual([2.5, 1200, 0, null, null, null]);
    expect([qty(2.5), qty(1200), qtyUnit(12, 'ream'), qtyUnit(3, null)]).toEqual(['2.5', '1,200', '12 reams', '3']);
    expect([qtyUnit(1, 'piece'), qtyUnit(3, 'piece'), qtyUnit(0, 'card'), qtyUnit(2, 'Box'), qtyUnit(2.5, 'kg'), qtyUnit(4, 'pieces')]).toEqual(['1 piece', '3 pieces', '0 cards', '2 Boxes', '2.5 kg', '4 pieces']);
    expect([coverWords(0), coverWords(1), coverWords(9), coverWords(21), coverWords(120), coverWords(900)]).toEqual(['none left', '1 day', '9 days', 'about 3 weeks', 'about 4 months', 'over 2 years']);
  });
});

describe('who sees stock', () => {
  const can = (grants: string[]) => (p: string) => grants.includes(p);
  it('shows nothing of stock without its grants, which the API gives only once the company holds goods', () => {
    const off = can(['bills:view', 'bills:create']);
    for (const key of ['stock', 'newStockItem', 'stockReceive', 'stockCounts', 'stockMovements', 'stockLocations', 'purchaseOrders', 'newPurchaseOrder'] as const) {
      expect(canOpen(key, off), key).toBe(false);
      expect(PAGES[key].path.startsWith('/stock') || PAGES[key].path.startsWith('/spend/orders')).toBe(true);
    }
    expect(railItems(off).map((i) => i.key)).not.toContain('stock');
  });

  it('gives the storekeeper the store, and the buyer orders under Spend', () => {
    const keeper = can(['inventory:view', 'inventory:create']);
    expect(railItems(keeper).map((i) => `${i.label} ${i.path}`)).toEqual(['Home ', 'Stock /stock', 'My tasks /tasks']);
    expect([canOpen('stockReceive', keeper), canOpen('newStockItem', keeper), canOpen('purchaseOrders', keeper)]).toEqual([true, false, false]);
    // Someone who only receives goods lands on Receive.
    expect(railItems(can(['inventory:create'])).find((i) => i.key === 'stock')?.path).toBe('/stock/receive');
    expect(railItems(can(['purchasing:view'])).find((i) => i.key === 'spend')?.path).toBe('/spend/orders');
    expect(ROLE_ORDER).toContain('Storekeeper');
    expect(ROLE_SUMMARY.Storekeeper).toMatch(/no prices/i);
    const words = describeRole(['inventory:view', 'inventory:create']);
    expect(words.can).toEqual(['See goods and how many are where', 'Receive goods, move stock and count it']);
    // A role without stock isn't described as missing it: most companies never switch it on.
    expect(describeRole(['invoices:view']).cannotSee).not.toContain('Stock');
  });
});
