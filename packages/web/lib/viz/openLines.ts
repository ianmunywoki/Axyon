import { addDays, dayNum, dayScale } from './time';

// Where each line still to explain sits: on its day, money in stacked up from the rule and money out
// down from it, the largest nearest the rule, its area as its amount.

export interface OpenDot { id: string; x: number; y: number; r: number; out: boolean }
export interface OpenLayout { from: string; to: string; days: number; rule: number; height: number; dots: OpenDot[] }

const MAX_R = 13;
const MIN_R = 3.5;
/** No side is drawn taller than this: a day with many lines has its dots overlap. */
const SIDE = 96;
/** At most half a year is drawn; the table has every line. */
const DAYS = 184;

export function layoutOpenLines(lines: readonly { id: string; date: string; amount: number }[], x0: number, x1: number, top: number): OpenLayout | null {
  if (!lines.length) return null;
  const dates = lines.map((l) => l.date).sort();
  const to = dates[dates.length - 1]!;
  let from = dates[0]!;
  if (dayNum(to) - dayNum(from) >= DAYS) from = addDays(to, 1 - DAYS);
  // A few days on their own would each be as wide as a month.
  if (dayNum(to) - dayNum(from) < 13) from = addDays(to, -13);
  const scale = dayScale(from, to, x0, x1);
  const shown = lines.filter((l) => l.date >= from);
  const most = Math.max(...shown.map((l) => Math.abs(l.amount)));
  const size = (a: number) => Math.max(MIN_R, MAX_R * Math.sqrt(Math.abs(a) / most));
  const stacks = new Map<string, { id: string; r: number }[]>();
  for (const l of [...shown].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || a.id.localeCompare(b.id))) {
    const key = `${l.amount > 0 ? 'in' : 'out'}:${l.date}`;
    stacks.set(key, [...(stacks.get(key) ?? []), { id: l.id, r: size(l.amount) }]);
  }
  const tall = (side: string) => Math.min(SIDE, Math.max(0, ...[...stacks].filter(([k]) => k.startsWith(`${side}:`)).map(([, s]) => s.reduce((t, d) => t + d.r * 2 + 2, 4))));
  const [up, down] = [Math.max(24, tall('in')), Math.max(24, tall('out'))];
  const rule = top + up;
  const dots: OpenDot[] = [];
  for (const [key, stack] of stacks) {
    const out = key.startsWith('out:');
    const need = stack.reduce((t, d) => t + d.r * 2 + 2, 4);
    const squeeze = Math.min(1, (out ? down : up) / need);
    let at = 4;
    for (const d of stack) {
      const mid = (at + d.r) * squeeze;
      dots.push({ id: d.id, x: scale.x(key.slice(key.indexOf(':') + 1)) + scale.w / 2, y: out ? rule + mid : rule - mid, r: d.r, out });
      at += d.r * 2 + 2;
    }
  }
  return { from, to, days: dayNum(to) - dayNum(from) + 1, rule, height: up + down, dots };
}
