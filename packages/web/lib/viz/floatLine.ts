// Float Line (petty cash): the cash in one box over the last 60 days, as a stepped line of its
// balance after each movement, under the box's float. Vouchers waiting for approval hang off the
// end as a drop to what the box would hold once they are paid. Pure: data in, positions out.

import { addDays, dayNum, dayScale } from './time';

export type MoveKind = 'topup' | 'voucher' | 'void' | 'count' | 'claim';

export interface FloatMove {
  id: string;
  date: string;
  kind: MoveKind;
  /** Cents in (+) or out (−). */
  amount: number;
  /** Cents in the box after it. */
  balance: number;
}

export interface FloatMark {
  id: string;
  date: string;
  kind: MoveKind;
  x: number;
  y: number;
  /** Drawing order, oldest first. */
  n: number;
}

export interface FloatLayout {
  from: string;
  to: string;
  x0: number;
  x1: number;
  /** Top and bottom of the plot. */
  y0: number;
  y1: number;
  /** The y of zero cash. */
  zeroY: number;
  floatY: number;
  /** The stepped line: points to join with horizontal-then-vertical steps. */
  points: { x: number; y: number }[];
  marks: FloatMark[];
  /** Balanced cash counts (nothing to book): ticks on the baseline. */
  ticks: { id: string; date: string; x: number }[];
  /** Vouchers waiting for approval, drawn right of Today. */
  waiting: { count: number; amount: number; x: number; fromY: number; toY: number; after: number } | null;
  /** Cents in the box at the start of the window (from movements before it). */
  opening: number;
  balance: number;
  y: (cents: number) => number;
}

export const FLOAT_DAYS = 60;

/**
 * `movements` are the box's own, oldest first, each with the running balance after it (as the API
 * sends them). Only those from `from` on are drawn; the line starts at the balance they left.
 */
export function layoutFloatLine(input: {
  movements: readonly FloatMove[];
  float: number;
  /** Balanced counts (no movement): their dates and ids. */
  balancedCounts?: readonly { id: string; date: string }[];
  waiting?: { count: number; amount: number };
  today: string;
  width: number;
  height: number;
  /** Room on the left for the y labels, and on the right for the waiting drop. */
  padLeft?: number;
  padRight?: number;
  padTop?: number;
  padBottom?: number;
}): FloatLayout {
  const { movements, float, today, width, height } = input;
  const padLeft = input.padLeft ?? 0;
  const padRight = input.padRight ?? 28;
  const padTop = input.padTop ?? 18;
  const padBottom = input.padBottom ?? 22;
  const earliest = addDays(today, -FLOAT_DAYS);
  const first = movements[0]?.date;
  const from = first && first > earliest ? (first > today ? today : first) : earliest;
  const to = today;
  const x0 = padLeft;
  const x1 = Math.max(x0 + 10, width - padRight);
  const y0 = padTop;
  const y1 = Math.max(y0 + 10, height - padBottom);
  const s = dayScale(from, to, x0, x1);
  const xOf = (iso: string) => s.x(iso) + s.w / 2;

  const before = movements.filter((m) => m.date < from);
  const inside = movements.filter((m) => m.date >= from && m.date <= to);
  const opening = before.length ? before[before.length - 1]!.balance : 0;
  const balance = movements.length ? movements[movements.length - 1]!.balance : 0;
  const waitingAmount = input.waiting?.amount ?? 0;

  const values = [0, float, opening, ...inside.map((m) => m.balance), balance - waitingAmount];
  const hi = Math.max(1, ...values) * 1.1;
  const lo = Math.min(0, ...values) * 1.1;
  const y = (c: number) => y1 - ((c - lo) / (hi - lo || 1)) * (y1 - y0);

  // The line runs from the left edge at the opening balance, steps at each movement, and carries
  // on to Today. Movements on one day share an x: the steps there are vertical.
  const points: { x: number; y: number }[] = [{ x: x0, y: y(opening) }];
  const marks: FloatMark[] = [];
  for (const m of inside) {
    const x = xOf(m.date);
    const last = points[points.length - 1]!;
    if (Math.abs(last.x - x) > 0.01) points.push({ x, y: last.y });
    points.push({ x, y: y(m.balance) });
    marks.push({ id: m.id, date: m.date, kind: m.kind, x, y: y(m.balance), n: marks.length });
  }
  const end = xOf(today);
  const last = points[points.length - 1]!;
  if (end > last.x + 0.01) points.push({ x: end, y: last.y });

  const ticks = (input.balancedCounts ?? [])
    .filter((c) => c.date >= from && c.date <= to)
    .map((c) => ({ id: c.id, date: c.date, x: xOf(c.date) }));

  const waiting = input.waiting && input.waiting.count > 0 && input.waiting.amount > 0
    ? { count: input.waiting.count, amount: input.waiting.amount, x: Math.min(width - 6, end + Math.max(12, s.w)), fromY: y(balance), toY: y(balance - input.waiting.amount), after: balance - input.waiting.amount }
    : null;

  return { from, to, x0, x1, y0, y1, zeroY: y(0), floatY: y(float), points, marks, ticks, waiting, opening, balance, y };
}

/** What went out of the box in the last `days` days (vouchers and claims, less any voided): cents, at least zero. */
export function spentOver(movements: readonly FloatMove[], today: string, days = 28): number {
  const since = dayNum(today) - days;
  const net = movements
    .filter((m) => dayNum(m.date) > since && dayNum(m.date) <= dayNum(today) && (m.kind === 'voucher' || m.kind === 'claim' || m.kind === 'void'))
    .reduce((t, m) => t + m.amount, 0);
  return Math.max(0, -net);
}

/** A stepped path through the points: across, then up or down. */
export function stepPath(points: readonly { x: number; y: number }[]): string {
  if (!points.length) return '';
  return points.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join('');
}
