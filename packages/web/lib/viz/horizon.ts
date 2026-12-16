// Horizon (the pipeline): open deals by the month they should close. One column per bucket: "Past
// its date", this month and the next five, "Later", "No date". Each deal is a block as tall as its
// value, on one scale across every column; inside it, a solid fill as tall as its stage's chance, so
// the ink in a column is that month's weighted forecast and the empty outline is hope. Pure: data in,
// positions out. The component only draws.

import { stackBlocks } from './stack';
import { monthsFrom, shortMonth } from './time';

export const HORIZON_MONTHS = 6;
/** The most blocks in one column before the smallest are pooled into "+N more". */
export const HORIZON_MAX_BLOCKS = 12;

export interface HorizonDeal {
  id: string;
  /** Cents. A deal of zero still gets a block, at the minimum height. */
  value: number;
  /** Cents: value × the stage's chance, rounded as the server rounds it. */
  weighted: number;
  /** The stage's chance of winning, 0 to 100. */
  probability: number;
  expectedClose: string | null;
  /** The stage's place in the pipeline: higher is nearer to winning, and sits lower in its column. */
  rank: number;
  /** In its stage for the gone-cold number of days or more, with no next step. */
  cold: boolean;
}

/** "past", "later", "none", or a month "YYYY-MM". */
export type BucketKey = string;

export interface HorizonColumn {
  key: BucketKey;
  index: number;
  x: number;
  w: number;
  /** Every deal in the bucket, the stage nearest to winning first (as stacked from the bottom). */
  ids: string[];
  count: number;
  value: number;
  weighted: number;
  cold: number;
}

export interface HorizonBlock {
  id: string;
  column: BucketKey;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Height of the solid (weighted) part, from the block's bottom. */
  fill: number;
  past: boolean;
  cold: boolean;
  /** Order drawn: column by column, left to right, bottom up. */
  n: number;
}

export interface HorizonPool {
  column: BucketKey;
  ids: string[];
  count: number;
  value: number;
  weighted: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface HorizonLayout {
  columns: HorizonColumn[];
  blocks: HorizonBlock[];
  pooled: HorizonPool[];
  /** Px per cent of value, shared by every column. */
  scale: number;
  count: number;
  value: number;
  weighted: number;
  /** The baseline the blocks stand on. */
  base: number;
}

/** The buckets, in order: past, this month and the next five, later, no date. */
export function horizonBuckets(today: string): BucketKey[] {
  return ['past', ...monthsFrom(today.slice(0, 7), HORIZON_MONTHS), 'later', 'none'];
}

/** Which bucket an expected close date falls in. A date earlier in this month is past it. */
export function bucketOf(expectedClose: string | null, today: string): BucketKey {
  if (!expectedClose) return 'none';
  if (expectedClose < today) return 'past';
  const ym = expectedClose.slice(0, 7);
  const months = monthsFrom(today.slice(0, 7), HORIZON_MONTHS);
  return months.includes(ym) ? ym : 'later';
}

/**
 * Lay the open deals out. `top` is where the tallest column may reach; `height` is the room for
 * blocks (the tallest column fills it). With three deals or fewer, blocks are at least 28 high so
 * each can carry its name.
 */
export function layoutHorizon(deals: readonly HorizonDeal[], opts: { today: string; width: number; top?: number; height?: number; gap?: number; inset?: number }): HorizonLayout {
  const { today, width } = opts;
  const top = opts.top ?? 0;
  const height = opts.height ?? 180;
  const gap = opts.gap ?? 2;
  const inset = opts.inset ?? 6;
  const min = deals.length <= 3 ? 28 : 8;
  const base = top + height;
  const keys = horizonBuckets(today);
  const colW = width / keys.length;

  const byKey = new Map<BucketKey, HorizonDeal[]>(keys.map((k) => [k, []]));
  for (const d of deals) byKey.get(bucketOf(d.expectedClose, today))!.push(d);
  // Nearest to winning at the bottom; then the larger first, then a stable order.
  for (const list of byKey.values()) list.sort((a, b) => b.rank - a.rank || b.value - a.value || a.id.localeCompare(b.id));

  const columns: HorizonColumn[] = keys.map((key, index) => {
    const list = byKey.get(key)!;
    return {
      key,
      index,
      x: index * colW,
      w: colW,
      ids: list.map((d) => d.id),
      count: list.length,
      value: list.reduce((t, d) => t + d.value, 0),
      weighted: list.reduce((t, d) => t + d.weighted, 0),
      cold: list.filter((d) => d.cold).length,
    };
  });

  // One scale: the tallest column, with its gaps, fills the height. A deal of zero is drawn at the minimum.
  const drawnValue = (d: HorizonDeal) => Math.max(1, d.value);
  let scale = Infinity;
  for (const key of keys) {
    const list = byKey.get(key)!;
    if (!list.length) continue;
    const n = Math.min(list.length, HORIZON_MAX_BLOCKS + 1);
    const total = list.reduce((t, d) => t + drawnValue(d), 0);
    scale = Math.min(scale, Math.max(0, height - (n - 1) * gap) / total);
  }
  if (!Number.isFinite(scale)) scale = 0;

  const blocks: HorizonBlock[] = [];
  const pooled: HorizonPool[] = [];
  for (const col of columns) {
    const list = byKey.get(col.key)!;
    if (!list.length) continue;
    const byId = new Map(list.map((d) => [d.id, d]));
    const stack = stackBlocks(list.map((d) => ({ id: d.id, value: drawnValue(d) })), { extent: height, scale, min, gap, max: HORIZON_MAX_BLOCKS });
    const x = col.x + inset;
    const w = Math.max(4, col.w - inset * 2);
    for (const b of stack.blocks) {
      const d = byId.get(b.id)!;
      const p = Math.max(0, Math.min(100, d.probability)) / 100;
      blocks.push({ id: d.id, column: col.key, x, y: base - b.at - b.size, w, h: b.size, fill: b.size * p, past: col.key === 'past', cold: d.cold, n: blocks.length });
    }
    if (stack.pooled) {
      const kept = new Set(stack.blocks.map((b) => b.id));
      const rest = list.filter((d) => !kept.has(d.id));
      pooled.push({
        column: col.key,
        ids: rest.map((d) => d.id),
        count: rest.length,
        value: rest.reduce((t, d) => t + d.value, 0),
        weighted: rest.reduce((t, d) => t + d.weighted, 0),
        x,
        y: base - stack.pooled.at - stack.pooled.size,
        w,
        h: stack.pooled.size,
      });
    }
  }

  return {
    columns,
    blocks,
    pooled,
    scale,
    count: deals.length,
    value: deals.reduce((t, d) => t + d.value, 0),
    weighted: deals.reduce((t, d) => t + d.weighted, 0),
    base,
  };
}

// ------------------------------------------------------------------ picks

/** The kinds of pick the pipeline page knows: one deal, a close-month bucket, a stage, gone cold. */
export const DEAL_PICKS = ['deal', 'month', 'stage', 'state'] as const;

export interface PickableDeal {
  id: string;
  stage: { id: string; outcome: string };
  expectedClose: string | null;
  daysInStage: number;
  nextDue: string | null;
}

/** Whether a deal belongs to a pick. Month and gone cold are about open deals only, as Horizon draws them. */
export function dealMatchesPick(pick: { kind: string; id: string }, d: PickableDeal, today: string, stuckDays: number): boolean {
  const open = d.stage.outcome === 'open';
  switch (pick.kind) {
    case 'deal':
      return d.id === pick.id;
    case 'month':
      return open && bucketOf(d.expectedClose, today) === pick.id;
    case 'stage':
      return d.stage.id === pick.id;
    case 'state':
      return pick.id === 'cold' && open && d.daysInStage >= stuckDays && d.nextDue === null;
    default:
      return false;
  }
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "Past its date", "Dec", "Jan 2027", "Later", "No date": a column's label. */
export function bucketShort(key: BucketKey): string {
  if (key === 'past') return 'Past its date';
  if (key === 'later') return 'Later';
  if (key === 'none') return 'No date';
  return shortMonth(`${key}-01`);
}

/** "January 2027", "Past its date", "After May 2027", "No date set": a column in words. */
export function bucketLong(key: BucketKey, today: string): string {
  if (key === 'past') return 'Past its date';
  if (key === 'later') return `After ${bucketLong(monthsFrom(today.slice(0, 7), HORIZON_MONTHS)[HORIZON_MONTHS - 1]!, today)}`;
  if (key === 'none') return 'No date set';
  return `${MONTH_NAMES[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
}

/** The chip's words for a pick, from the page's own data (never from the address); null if it names nothing here. */
export function dealPickLabel(pick: { kind: string; id: string } | null, lookup: { deal: (id: string) => string | null; stage: (id: string) => string | null }, today: string): string | null {
  if (!pick) return null;
  switch (pick.kind) {
    case 'deal':
      return lookup.deal(pick.id);
    case 'stage': {
      const name = lookup.stage(pick.id);
      return name ? `Deals in ${name}` : null;
    }
    case 'state':
      return pick.id === 'cold' ? 'Deals gone cold' : null;
    case 'month':
      if (pick.id === 'past') return 'Open deals past their date';
      if (pick.id === 'none') return 'Open deals with no close date';
      if (pick.id === 'later') return `Open deals closing after ${bucketLong(monthsFrom(today.slice(0, 7), HORIZON_MONTHS)[HORIZON_MONTHS - 1]!, today)}`;
      return horizonBuckets(today).includes(pick.id) ? `Open deals closing in ${bucketLong(pick.id, today)}` : null;
    default:
      return null;
  }
}
