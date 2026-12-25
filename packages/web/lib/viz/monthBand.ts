// The month band (help desk): one line for each client across the days of a month, and a mark for each
// request on the day it was raised. Pure layout, so it can be tested.

import { isLate, lastDay, type ReportRow } from '@/lib/serviceReports';
import { dayScale } from '@/lib/viz/time';

export interface BandMark { key: string; clientId: string; x: number; y: number; late: boolean; /** Raised in an earlier month. */ carried: boolean; at: number }
export interface BandRow { clientId: string; name: string; y: number; top: number; height: number }
export interface MonthBandLayout { x0: number; x1: number; from: string; to: string; height: number; plotEnd: number; rows: BandRow[]; marks: BandMark[]; /** Clients with requests that did not fit. */ more: number }

/** As many marks as stand one above another on a day; more than that share the top place. */
const DEEP = 3;
const STEP = 11;

/**
 * The busiest clients first, in the order the page gives them when they tie. On a wide page each name stands
 * left of its line; on a narrow one, above it. A request from an earlier month stands before the first day.
 */
export function layoutMonthBand(rows: readonly Pick<ReportRow, 'clientId' | 'figures'>[], month: string, o: { width: number; most?: number }): MonthBandLayout {
  const wide = o.width >= 560;
  const from = `${month}-01`;
  const to = lastDay(month);
  const x0 = (wide ? Math.min(220, Math.round(o.width * 0.26)) : 0) + 22;
  const x1 = Math.max(x0 + 120, o.width - 4);
  const s = dayScale(from, to, x0, x1);
  const busy = rows.filter((r) => r.figures.requests.length > 0).sort((a, b) => b.figures.requests.length - a.figures.requests.length);
  const shown = busy.slice(0, o.most ?? 12);
  const out: MonthBandLayout = { x0, x1, from, to, height: 0, plotEnd: 0, rows: [], marks: [], more: busy.length - shown.length };
  let top = 4;
  for (const r of shown) {
    const seen = new Map<string, number>();
    const marks: Omit<BandMark, 'y'>[] = [];
    let deep = 0;
    r.figures.requests.forEach((q, at) => {
      const carried = q.raisedOn < from;
      const day = carried ? 'before' : q.raisedOn;
      const row = Math.min(seen.get(day) ?? 0, DEEP - 1);
      seen.set(day, row + 1);
      deep = Math.max(deep, row);
      marks.push({ key: `${r.clientId}/${q.number}`, clientId: r.clientId, x: Math.round(carried ? x0 - 10 : s.x(q.raisedOn) + s.w / 2), late: isLate(q), carried, at: row });
    });
    const label = wide ? 0 : 18;
    const height = label + 20 + deep * STEP;
    const y = top + height - 9;
    out.rows.push({ clientId: r.clientId, name: r.figures.client, y, top, height });
    for (const m of marks) out.marks.push({ ...m, y: y - m.at * STEP });
    top += height + 6;
  }
  out.plotEnd = top;
  out.height = top + 20;
  return out;
}
