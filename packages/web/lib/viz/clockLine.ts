// The clock line (help desk): every open request as a mark on a line running from opened to due, placed by
// how much of its next target is used. Pure layout, so it can be tested.

import type { RequestSummary } from '@/lib/desk';

export interface ClockMark { id: string; x: number; y: number; used: number; late: boolean; answered: boolean }
export interface ClockLayout { x0: number; x1: number; due: number; base: number; height: number; end: number; ticks: { x: number; label: string; anchor: 'start' | 'middle' | 'end' }[]; marks: ClockMark[] }

/** How far the line runs, in targets: a little past due, and up to twice as long when something is that late. */
export const endFor = (most: number) => (most <= 1 ? 1.25 : most <= 1.5 ? 1.5 : 2);

/**
 * Just opened at the left, due where the line is marked, past it to the right. Marks that would touch are
 * stacked upward, so each can be hovered and clicked; past `rows` high they share the top place. What is
 * more than twice its target late stands at the end.
 */
export function layoutClockLine(requests: readonly Pick<RequestSummary, 'id' | 'timing'>[], o: { width: number; gap: number; rows?: number }): ClockLayout {
  const rows = o.rows ?? 5;
  const open = requests.filter((r) => r.timing).map((r) => ({ id: r.id, t: r.timing! }));
  const end = endFor(Math.max(0, ...open.map((r) => r.t.used)));
  const x0 = 10;
  const x1 = Math.max(x0 + 60, o.width - 10);
  const at = (used: number) => x0 + (Math.min(used, end) / end) * (x1 - x0);
  const due = Math.round(at(1));
  const placed: { x: number; row: number; r: (typeof open)[number] }[] = [];
  let top = 0;
  for (const r of [...open].sort((a, b) => a.t.used - b.t.used || a.id.localeCompare(b.id))) {
    // What is past due never stands on or before the mark for it, however little it is over, nor the other way round.
    const x = r.t.late ? Math.max(at(r.t.used), due + 7) : Math.min(at(r.t.used), due - 7);
    const taken = new Set(placed.filter((p) => Math.abs(p.x - x) < o.gap).map((p) => p.row));
    let row = 0;
    while (taken.has(row) && row < rows - 1) row++;
    top = Math.max(top, row);
    placed.push({ x, row, r });
  }
  const base = 14 + top * o.gap;
  return {
    x0, x1, due, base, end, height: base + 34,
    ticks: [
      { x: x0, label: 'Opened', anchor: 'start' },
      ...(o.width >= 420 ? [{ x: Math.round(at(0.5)), label: 'Half its time', anchor: 'middle' as const }] : []),
      { x: due, label: 'Due', anchor: 'middle' },
      ...(end === 2 ? [{ x: x1, label: 'Twice its time', anchor: 'end' as const }] : []),
    ],
    marks: placed.map((p) => ({ id: p.r.id, x: Math.round(p.x), y: base - p.row * o.gap, used: p.r.t.used, late: p.r.t.late, answered: p.r.t.next !== 'first_reply' })),
  };
}
