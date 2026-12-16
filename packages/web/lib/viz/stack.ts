// Stacking marks along one axis (a column of blocks, a split bar): each block is as long as its
// value, blocks sit `gap` apart, and none is drawn thinner than `min`. When there are more than
// `max`, or a block would be too thin to see or point at, or the stack would run past `extent`,
// the smallest are pooled into one "+N more" block at the far end, so every block still drawn
// is true to scale and the pooled one says how many it holds.

export interface StackItem {
  id: string;
  /** Cents, hours, a count: anything at or above zero. Items of zero or less are not drawn. */
  value: number;
}

export interface StackOptions {
  /** Room along the axis, in px. When the stack would run past it, the smallest are pooled to save their gaps and minimums. */
  extent: number;
  /** Px per unit of value. Choose it so the largest total fits with its gaps: (extent − gaps) ÷ total. */
  scale: number;
  /** The thinnest a block may be, in px. Below this it is pooled. */
  min: number;
  /** Space between blocks, in px. */
  gap: number;
  /** The most blocks before the smallest are pooled (the pooled block not counted). */
  max: number;
}

export interface StackBlock {
  id: string;
  /** Distance from the baseline to the block's near edge, in px. */
  at: number;
  /** Length along the axis, in px. */
  size: number;
}

export interface StackResult {
  /** The blocks drawn, in the order given. */
  blocks: StackBlock[];
  /** The smallest items, pooled at the far end; null when nothing is pooled. */
  pooled: { count: number; value: number; at: number; size: number } | null;
}

export function stackBlocks(items: readonly StackItem[], { extent, scale, min, gap, max }: StackOptions): StackResult {
  const live = items.filter((it) => it.value > 0 && Number.isFinite(it.value));
  const size = (v: number) => Math.max(min, v * scale);
  // Smallest first, ties broken by the given order (the later one goes first), so pooling is stable.
  const order = live.map((it, i) => ({ it, i })).sort((a, b) => a.it.value - b.it.value || b.i - a.i);
  const pooled = new Set<string>();
  let pooledValue = 0;
  const poolNext = () => {
    const next = order.find((o) => !pooled.has(o.it.id));
    if (!next) return false;
    pooled.add(next.it.id);
    pooledValue += next.it.value;
    return true;
  };

  // Too many, or too thin to see.
  const cap = Math.max(0, Math.floor(max));
  while (live.length - pooled.size > cap && poolNext());
  for (const o of order) {
    if (pooled.has(o.it.id)) continue;
    if (o.it.value * scale >= min) break;
    poolNext();
  }
  // One thin block on its own reads better as itself than as "+1 more": keep it, at `min`.
  if (pooled.size === 1 && live.length - 1 < cap) {
    pooled.clear();
    pooledValue = 0;
  }

  const length = () => {
    const kept = live.filter((it) => !pooled.has(it.id));
    const n = kept.length + (pooled.size ? 1 : 0);
    return kept.reduce((t, it) => t + size(it.value), 0) + (pooled.size ? size(pooledValue) : 0) + Math.max(0, n - 1) * gap;
  };
  // Past the room there is: pooling the smallest saves their gaps and minimums, so pool until it
  // fits. Only when pooling can make it fit: a scale too large for the room is the caller's to fix.
  const total = live.reduce((t, it) => t + it.value, 0);
  if (length() > extent + 1e-6 && size(total) <= extent + 1e-6) {
    while (length() > extent + 1e-6 && poolNext());
  }

  const blocks: StackBlock[] = [];
  let at = 0;
  for (const it of live) {
    if (pooled.has(it.id)) continue;
    const s = size(it.value);
    blocks.push({ id: it.id, at, size: s });
    at += s + gap;
  }
  return {
    blocks,
    pooled: pooled.size ? { count: pooled.size, value: pooledValue, at, size: size(pooledValue) } : null,
  };
}
