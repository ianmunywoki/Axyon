// Arrivals (money in): what came in over the last 30 days, one column per day. Each payment is a
// block on its date, as tall as its amount, stacked; its fill says how it was paid (M-Pesa solid,
// bank at 55%, Wise and Paystack hollow). When the list of payments is cut and some of the 30 days'
// payments are not in it, the server's day-by-method totals are drawn instead, one block per day
// and method. Either way the blocks add up to what came in. Pure: data in, positions out.

import { stackBlocks } from './stack';
import { dayNum, dayScale, daysIn, weekRows } from './time';

export const CHANNELS = ['mpesa', 'bank', 'wise', 'paystack'] as const;
export type Channel = (typeof CHANNELS)[number];
/** The tint each way of paying wears: solid, 55% or hollow. Never a second hue. */
export const CHANNEL_TINT: Record<Channel, 'solid' | 'tint' | 'hollow'> = { mpesa: 'solid', bank: 'tint', wise: 'hollow', paystack: 'hollow' };
/** The most blocks on one day before the smallest are pooled. */
export const ARRIVAL_MAX_BLOCKS = 12;

export interface ArrivalItem {
  /** A receipt's id, or "date|channel" for a day's total by one method. */
  id: string;
  date: string;
  channel: Channel;
  /** Cents. */
  amount: number;
  /** Payments it stands for: 1 for a receipt. */
  count: number;
}

export interface ArrivalReceipt {
  id: string;
  date: string;
  channel: string;
  amount: number;
  reversed: unknown;
}

export interface ArrivalsSource {
  items: readonly ArrivalReceipt[];
  truncated: boolean;
  arrivals: { from: string; to: string; byDay: readonly { date: string; channel: string; amount: number; count: number }[] };
}

const isChannel = (c: string): c is Channel => (CHANNELS as readonly string[]).includes(c);

/**
 * What to draw: one block per payment when every payment of the 30 days is in the list (it is not
 * cut, or the oldest one in it is from before the 30 days); otherwise one block per day and method.
 */
export function arrivalItems(src: ArrivalsSource): { mode: 'receipt' | 'day'; items: ArrivalItem[] } {
  const { from, to } = src.arrivals;
  const oldest = src.items.length ? src.items[src.items.length - 1]!.date : null;
  const whole = !src.truncated || (oldest !== null && oldest < from);
  if (whole) {
    return {
      mode: 'receipt',
      items: src.items
        .filter((r) => !r.reversed && r.date >= from && r.date <= to && isChannel(r.channel))
        .map((r) => ({ id: r.id, date: r.date, channel: r.channel as Channel, amount: r.amount, count: 1 })),
    };
  }
  return {
    mode: 'day',
    items: src.arrivals.byDay
      .filter((d) => isChannel(d.channel))
      .map((d) => ({ id: `${d.date}|${d.channel}`, date: d.date, channel: d.channel as Channel, amount: d.amount, count: d.count })),
  };
}

export interface ArrivalDay {
  date: string;
  x: number;
  w: number;
  total: number;
  count: number;
  ids: string[];
}

export interface ArrivalBlock {
  id: string;
  date: string;
  channel: Channel;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Order drawn: by date, then bottom up. */
  n: number;
}

export interface ArrivalsLayout {
  from: string;
  to: string;
  days: ArrivalDay[];
  blocks: ArrivalBlock[];
  pooled: { date: string; ids: string[]; count: number; amount: number; x: number; y: number; w: number; h: number }[];
  total: number;
  count: number;
  byChannel: { channel: Channel; amount: number; count: number }[];
  base: number;
  scale: number;
}

/** Lay the items out by day: methods stacked in ladder order (M-Pesa at the bottom), the larger first within each. */
export function layoutArrivals(items: readonly ArrivalItem[], opts: { from: string; to: string; x0: number; x1: number; top: number; height: number; gap?: number; min?: number }): ArrivalsLayout {
  const { from, to, x0, x1, top, height } = opts;
  const gap = opts.gap ?? 2;
  const min = opts.min ?? 3;
  const base = top + height;
  const s = dayScale(from, to, x0, x1);
  const dates = daysIn(from, to);
  const inside = items.filter((it) => it.date >= from && it.date <= to && it.amount > 0);
  const byDate = new Map<string, ArrivalItem[]>(dates.map((d) => [d, []]));
  for (const it of inside) byDate.get(it.date)!.push(it);
  const rank = (c: Channel) => CHANNELS.indexOf(c);
  for (const list of byDate.values()) list.sort((a, b) => rank(a.channel) - rank(b.channel) || b.amount - a.amount || a.id.localeCompare(b.id));

  let scale = Infinity;
  for (const list of byDate.values()) {
    if (!list.length) continue;
    const n = Math.min(list.length, ARRIVAL_MAX_BLOCKS + 1);
    const t = list.reduce((sum, it) => sum + it.amount, 0);
    scale = Math.min(scale, Math.max(0, height - (n - 1) * gap) / t);
  }
  if (!Number.isFinite(scale)) scale = 0;

  const bw = Math.max(2, Math.min(28, s.w - Math.max(2, Math.min(8, s.w * 0.25))));
  const days: ArrivalDay[] = [];
  const blocks: ArrivalBlock[] = [];
  const pooled: ArrivalsLayout['pooled'] = [];
  for (const date of dates) {
    const list = byDate.get(date)!;
    const x = s.x(date);
    days.push({ date, x, w: s.w, total: list.reduce((t, it) => t + it.amount, 0), count: list.reduce((t, it) => t + it.count, 0), ids: list.map((it) => it.id) });
    if (!list.length) continue;
    const stack = stackBlocks(list.map((it) => ({ id: it.id, value: it.amount })), { extent: height, scale, min, gap, max: ARRIVAL_MAX_BLOCKS });
    const byId = new Map(list.map((it) => [it.id, it]));
    const bx = x + (s.w - bw) / 2;
    for (const b of stack.blocks) {
      const it = byId.get(b.id)!;
      blocks.push({ id: it.id, date, channel: it.channel, x: bx, y: base - b.at - b.size, w: bw, h: b.size, n: blocks.length });
    }
    if (stack.pooled) {
      const kept = new Set(stack.blocks.map((b) => b.id));
      const rest = list.filter((it) => !kept.has(it.id));
      pooled.push({ date, ids: rest.map((it) => it.id), count: rest.reduce((t, it) => t + it.count, 0), amount: stack.pooled.value, x: bx, y: base - stack.pooled.at - stack.pooled.size, w: bw, h: stack.pooled.size });
    }
  }

  const byChannel = CHANNELS.map((channel) => {
    const mine = inside.filter((it) => it.channel === channel);
    return { channel, amount: mine.reduce((t, it) => t + it.amount, 0), count: mine.reduce((t, it) => t + it.count, 0) };
  }).filter((c) => c.count > 0);

  return {
    from, to, days, blocks, pooled,
    total: inside.reduce((t, it) => t + it.amount, 0),
    count: inside.reduce((t, it) => t + it.count, 0),
    byChannel, base, scale,
  };
}

export interface ArrivalWeek {
  monday: string;
  from: string;
  to: string;
  total: number;
  count: number;
  /** Each method's share of the week, as lengths on a shared scale (the largest week fills `width`). */
  parts: { channel: Channel; amount: number; x: number; w: number }[];
}

/** For narrow screens: the weeks of the 30 days, newest first, each split by method on one scale. */
export function arrivalWeeks(items: readonly ArrivalItem[], from: string, to: string, width: number): ArrivalWeek[] {
  const weeks = weekRows(from, to).map((wk) => {
    const first = wk.days[0]!;
    const last = wk.days[wk.days.length - 1]!;
    const mine = items.filter((it) => it.date >= first && it.date <= last && it.amount > 0);
    return { monday: wk.monday, from: first, to: last, mine, total: mine.reduce((t, it) => t + it.amount, 0), count: mine.reduce((t, it) => t + it.count, 0) };
  });
  const max = Math.max(1, ...weeks.map((w) => w.total));
  return weeks
    .map((wk) => {
      let x = 0;
      const parts = CHANNELS.map((channel) => {
        const amount = wk.mine.filter((it) => it.channel === channel).reduce((t, it) => t + it.amount, 0);
        const w = (amount / max) * width;
        const part = { channel, amount, x, w };
        x += w;
        return part;
      }).filter((p) => p.amount > 0);
      return { monday: wk.monday, from: wk.from, to: wk.to, total: wk.total, count: wk.count, parts };
    })
    .sort((a, b) => dayNum(b.monday) - dayNum(a.monday));
}
