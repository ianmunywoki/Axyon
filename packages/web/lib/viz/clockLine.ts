// The clock line (help desk): every open request as a mark, by how long it has been open. Pure
// layout, so it can be tested. Targets come with SD-2: the line then runs to when each is due.

import type { RequestSummary } from '@/lib/desk';

export interface ClockMark { id: string; x: number; y: number; days: number; answered: boolean }
export interface ClockLayout { x0: number; x1: number; base: number; height: number; span: number; ticks: { x: number; label: string }[]; marks: ClockMark[] }

/** The line's length in days: the oldest request, rounded up to a length people know. */
export const spanFor = (oldest: number) => [1, 3, 7, 14, 30, 60, 90, 180, 365].find((d) => oldest <= d) ?? Math.ceil(oldest / 365) * 365;

const tickDays = (span: number) => (span === 1 ? [0, 0.25, 0.5, 0.75, 1] : span === 3 ? [0, 1, 2, 3] : span === 7 ? [0, 1, 3, 5, 7] : [0, 0.25, 0.5, 0.75, 1].map((s) => Math.round(span * s)));
const tickLabel = (d: number, span: number) => (d === 0 ? 'Just opened' : span === 1 ? `${d * 24} hours` : `${d} day${d === 1 ? '' : 's'}`);

/**
 * Newest at the left, longest open at the right. Marks that would touch are stacked upward, so each
 * can be hovered and clicked; past `rows` high they share the top place.
 */
export function layoutClockLine(requests: readonly Pick<RequestSummary, 'id' | 'openedAt' | 'firstRespondedAt'>[], o: { now: number; width: number; gap: number; rows?: number }): ClockLayout {
  const rows = o.rows ?? 5;
  const days = (r: { openedAt: string }) => Math.max(0, (o.now - Date.parse(r.openedAt)) / 86_400_000);
  const span = spanFor(Math.max(0, ...requests.map(days)));
  const x0 = 10;
  const x1 = Math.max(x0 + 60, o.width - 10);
  const at = (d: number) => x0 + (Math.min(d, span) / span) * (x1 - x0);
  const placed: { x: number; row: number; r: (typeof requests)[number]; d: number }[] = [];
  let top = 0;
  for (const r of [...requests].sort((a, b) => days(a) - days(b) || a.id.localeCompare(b.id))) {
    const x = at(days(r));
    const taken = new Set(placed.filter((p) => Math.abs(p.x - x) < o.gap).map((p) => p.row));
    let row = 0;
    while (taken.has(row) && row < rows - 1) row++;
    top = Math.max(top, row);
    placed.push({ x, row, r, d: days(r) });
  }
  const base = 14 + top * o.gap;
  return {
    x0, x1, base, span, height: base + 34,
    // On a phone five labels would touch: the first, the middle and the last stay.
    ticks: tickDays(span).filter((_, i, all) => o.width >= 480 || all.length < 5 || i % 2 === 0).map((d) => ({ x: Math.round(at(d)), label: tickLabel(d, span) })),
    marks: placed.map((p) => ({ id: p.r.id, x: Math.round(p.x), y: base - p.row * o.gap, days: p.d, answered: Boolean(p.r.firstRespondedAt) })),
  };
}
