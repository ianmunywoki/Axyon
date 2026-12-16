// Waiting Line (claims, for approvers): every claim still waiting, placed by how many days ago it
// was sent, in two lanes: waiting for a decision, and approved but not yet paid. Each claim is a
// block as wide as its total; its right end sits at its age, so the further right, the longer
// someone has waited for their money. Pure: data in, positions out.

import { dayNum } from './time';

/** From this many days, a claim has waited too long: its block turns red. */
export const CLAIM_SLOW_DAYS = 14;
/** The axis always shows at least three weeks. */
export const WAITING_MIN_DAYS = 21;
/** Rows a lane may stack before the rest are pooled. */
export const WAITING_ROWS = 3;

export type Lane = 'submitted' | 'approved';

export interface WaitingClaim {
  id: string;
  status: Lane;
  /** Cents. */
  total: number;
  /** The day it was sent, in Kenya (YYYY-MM-DD). */
  sentOn: string;
}

export interface WaitingBlock {
  id: string;
  lane: Lane;
  days: number;
  slow: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  row: number;
  /** A label beside it ("Kevin · 4,800 · 16 days"), when it is one of the three oldest and there is room. */
  label: { x: number; anchor: 'start' | 'end' } | null;
}

export interface WaitingLayout {
  x0: number;
  x1: number;
  maxDays: number;
  x: (days: number) => number;
  lanes: { lane: Lane; base: number; top: number; label: string; count: number; total: number }[];
  blocks: WaitingBlock[];
  /** Claims that would not fit in a lane's rows: one "+N more" per lane, in the gutter under the lane's name. */
  pooled: { lane: Lane; ids: string[]; count: number; total: number; x: number; y: number; w: number; h: number }[];
  ticks: { days: number; x: number; label: string; slow: boolean }[];
  count: number;
  total: number;
  oldest: number;
}

const LANES: { lane: Lane; label: string }[] = [
  { lane: 'submitted', label: 'To approve' },
  { lane: 'approved', label: 'To pay' },
];

/** Whole days from the day it was sent to today, never below zero. */
export const daysWaiting = (sentOn: string, today: string) => Math.max(0, dayNum(today) - dayNum(sentOn));

export function layoutWaitingLine(claims: readonly WaitingClaim[], opts: {
  today: string;
  width: number;
  /** Left gutter for the lane names. */
  gutter?: number;
  /** Height of each lane (its rows stack upward from its base). */
  laneH?: number;
  blockH?: number;
  rowGap?: number;
  top?: number;
  /** Measures a label's width in px, to place it only where it fits. */
  measure?: (text: string) => number;
  labelOf?: (c: WaitingClaim, days: number) => string;
}): WaitingLayout {
  const { today, width } = opts;
  const gutter = opts.gutter ?? 84;
  const blockH = opts.blockH ?? 16;
  const rowGap = opts.rowGap ?? 3;
  const laneH = opts.laneH ?? WAITING_ROWS * (blockH + rowGap) + 4;
  const top = opts.top ?? 4;
  const measure = opts.measure ?? ((t: string) => t.length * 6.4);
  const x0 = gutter;
  const x1 = Math.max(x0 + 40, width - 8);
  const ages = claims.map((c) => daysWaiting(c.sentOn, today));
  const oldest = ages.length ? Math.max(...ages) : 0;
  const maxDays = Math.max(WAITING_MIN_DAYS, oldest);
  const x = (d: number) => x0 + (Math.min(d, maxDays) / maxDays) * (x1 - x0);
  const maxTotal = Math.max(1, ...claims.map((c) => c.total));
  const widthOf = (total: number) => 8 + (Math.max(0, total) / maxTotal) * 56;

  const lanes = LANES.map((l, i) => {
    const mine = claims.filter((c) => c.status === l.lane);
    const base = top + (i + 1) * laneH;
    return { ...l, base, top: base - laneH, count: mine.length, total: mine.reduce((t, c) => t + c.total, 0) };
  });

  const blocks: WaitingBlock[] = [];
  const pooled: WaitingLayout['pooled'] = [];
  // The three oldest get a label, where there is room for one.
  const oldestIds = new Set([...claims].map((c, i) => ({ c, d: ages[i]! })).sort((a, b) => b.d - a.d || b.c.total - a.c.total || a.c.id.localeCompare(b.c.id)).slice(0, 3).map((o) => o.c.id));

  for (const lane of lanes) {
    // Oldest first, so the claims that waited longest always find a row.
    const mine = claims
      .map((c, i) => ({ c, d: ages[i]! }))
      .filter((o) => o.c.status === lane.lane)
      .sort((a, b) => b.d - a.d || b.c.total - a.c.total || a.c.id.localeCompare(b.c.id));
    // Each row remembers the spans taken (blocks and labels), as [left, right].
    const rows: [number, number][][] = Array.from({ length: WAITING_ROWS }, () => []);
    const free = (row: [number, number][], l: number, r: number) => row.every(([a, b]) => r + 2 <= a || l >= b + 2);
    const left: typeof mine = [];
    for (const o of mine) {
      const w = widthOf(o.c.total);
      const right = x(o.d);
      const bx = Math.max(x0, right - w);
      const row = rows.findIndex((rw) => free(rw, bx, bx + w));
      if (row < 0) {
        left.push(o);
        continue;
      }
      rows[row]!.push([bx, bx + w]);
      blocks.push({
        id: o.c.id, lane: lane.lane, days: o.d, slow: o.d >= CLAIM_SLOW_DAYS,
        x: bx, y: lane.base - (row + 1) * (blockH + rowGap) + rowGap, w, h: blockH, row, label: null,
      });
    }
    // Labels last, so they never push a block out of its row.
    if (opts.labelOf) {
      for (const b of blocks.filter((k) => k.lane === lane.lane && oldestIds.has(k.id))) {
        const c = claims.find((k) => k.id === b.id)!;
        const lw = measure(opts.labelOf(c, b.days));
        const row = rows[b.row]!;
        if (b.x + b.w + 6 + lw <= width && free(row, b.x + b.w + 4, b.x + b.w + 6 + lw)) {
          row.push([b.x + b.w + 4, b.x + b.w + 6 + lw]);
          b.label = { x: b.x + b.w + 6, anchor: 'start' };
        } else if (b.x - 6 - lw >= x0 && free(row, b.x - 6 - lw, b.x - 4)) {
          row.push([b.x - 6 - lw, b.x - 4]);
          b.label = { x: b.x - 6, anchor: 'end' };
        }
      }
    }
    // The rest are named under the lane's name, in the gutter, where no block can be.
    if (left.length) {
      const total = left.reduce((t, o) => t + o.c.total, 0);
      pooled.push({ lane: lane.lane, ids: left.map((o) => o.c.id), count: left.length, total, x: 0, y: lane.base - blockH, w: gutter - 8, h: blockH });
    }
  }

  const ticks = [7, 14, 21, 28, 35, 42, 49, 56].filter((d) => d <= maxDays).map((d) => ({ days: d, x: x(d), label: d % 7 === 0 ? `${d / 7} week${d === 7 ? '' : 's'}` : `${d} days`, slow: d === CLAIM_SLOW_DAYS }));
  // Long waits: keep the ticks apart.
  const spaced = ticks.filter((t, i) => i === 0 || t.slow || t.x - ticks[i - 1]!.x >= 56);

  return {
    x0, x1, maxDays, x, lanes, blocks, pooled, ticks: spaced,
    count: claims.length,
    total: claims.reduce((t, c) => t + c.total, 0),
    oldest,
  };
}

/**
 * The day in Kenya of a database timestamp as the API sends it ("2026-12-15 08:00:00.123456+00", or
 * an ISO string). Falls back to its first ten characters if it can't be read.
 */
export function kenyaDay(ts: string): string {
  const iso = ts.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1').replace(/([+-]\d{2})$/, '$1:00');
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return ts.slice(0, 10);
  return new Date(ms + 3 * 3_600_000).toISOString().slice(0, 10);
}
