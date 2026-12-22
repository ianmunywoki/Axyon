// Cover: how long each stocked item will last at the rate it sold over the last 90 days. Pure layout
// for components/viz/StockCover.tsx: which items are drawn, in what order, how long each bar is.

export type CoverState = 'out' | 'low' | 'ok' | 'idle';
export interface CoverItem { id: string; name: string; unit: string | null; kind: string; onHand: number; daysLeft: number | null; belowReorder: boolean; reorderLevel: number | null; onOrder: number }
export interface CoverRow { item: CoverItem; state: CoverState; /** 0 to 1 of the scale; 0 for nothing on hand, null where nothing sold. */ share: number | null; capped: boolean }

/** Out: nothing on hand. Low: at or below its reorder level. Idle: on hand, but nothing sold in the window. */
export function coverState(i: CoverItem): CoverState {
  if (i.onHand <= 0) return 'out';
  if (i.belowReorder) return 'low';
  return i.daysLeft === null ? 'idle' : 'ok';
}

const RANK: Record<CoverState, number> = { out: 0, low: 1, ok: 2, idle: 3 };

/**
 * Stocked items, the ones to act on first: out, then low, then by days left, then those that didn't
 * sell. At most `max` rows; the rest are counted. The scale is the longest cover drawn, at least 30
 * days and at most 180 (longer bars are cut and marked).
 */
export function coverLayout(items: readonly CoverItem[], max = 12): { rows: CoverRow[]; more: number; scaleDays: number; counts: Record<CoverState, number> } {
  const stocked = items.filter((i) => i.kind === 'stocked');
  const counts: Record<CoverState, number> = { out: 0, low: 0, ok: 0, idle: 0 };
  const all = stocked.map((item) => {
    const state = coverState(item);
    counts[state] += 1;
    return { item, state };
  }).sort((a, b) => RANK[a.state] - RANK[b.state] || (a.item.daysLeft ?? Infinity) - (b.item.daysLeft ?? Infinity) || a.item.name.localeCompare(b.item.name));
  const shown = all.slice(0, max);
  const longest = Math.max(0, ...shown.map((r) => r.item.daysLeft ?? 0));
  const scaleDays = Math.min(180, Math.max(30, longest));
  return {
    rows: shown.map(({ item, state }) => ({
      item, state,
      share: item.onHand <= 0 ? 0 : item.daysLeft === null ? null : Math.min(1, item.daysLeft / scaleDays),
      capped: (item.daysLeft ?? 0) > scaleDays,
    })),
    more: all.length - shown.length,
    scaleDays,
    counts,
  };
}

/** Whether a table row belongs to a pick made on the visual: one item, or everything in a state. */
export function coverMatches(pick: { kind: string; id: string }, i: CoverItem): boolean {
  if (pick.kind === 'item') return i.id === pick.id;
  if (pick.kind === 'cover') return i.kind === 'stocked' && coverState(i) === pick.id;
  return false;
}
export const COVER_PICKS = ['item', 'cover'] as const;
export const COVER_WORDS: Record<CoverState, string> = { out: 'Out of stock', low: 'At or below reorder level', ok: 'In stock', idle: 'Not sold in 90 days' };
