import type { StatementImport, StatementsList } from '@/lib/statements';
import { addDays, dayNum, dayScale } from './time';

// Where each statement sits in the picture of dates covered: one lane an account, one bar a statement,
// overlapping statements one above the other, and a marked hole wherever lines are missing.

export interface ChainBar { id: string; accountId: string; x: number; y: number; w: number; cut: boolean }
export interface ChainGap { accountId: string; after: string; before: string; x: number; y: number; w: number; h: number; shows: boolean }
export interface ChainLane { accountId: string; name: string; top: number; height: number; closing: number | null; closingX: number; closingY: number }
export interface ChainLayout { from: string; to: string; lanes: ChainLane[]; bars: ChainBar[]; gaps: ChainGap[]; height: number }

export const BAR = 12;
const STEP = 16;
const PAD = 12;
/** At most a year is drawn; older statements are cut at its start, and the table has them all. */
const DAYS = 366;

export function layoutChain(list: Pick<StatementsList, 'accounts' | 'imports' | 'asOf'>, x0: number, x1: number, top: number): ChainLayout | null {
  const live = list.imports.filter((i) => i.status === 'live');
  if (!live.length) return null;
  const to = [list.asOf, ...live.map((i) => i.to)].sort().at(-1)!;
  const earliest = live.map((i) => i.from).sort()[0]!;
  const limit = addDays(to, 1 - DAYS);
  // Never less than a month, so one short statement isn't stretched across the page.
  const from = [earliest < limit ? limit : earliest, addDays(to, -29)].sort()[0]!;
  const s = dayScale(from, to, x0, x1);
  const lanes: ChainLane[] = [];
  const bars: ChainBar[] = [];
  const gaps: ChainGap[] = [];
  let y = top;
  for (const a of list.accounts) {
    const mine = live.filter((i) => i.accountId === a.id && i.to >= from).sort((p, q) => p.from.localeCompare(q.from) || p.to.localeCompare(q.to));
    if (!mine.length) continue;
    const ends: string[] = [];
    const level = new Map<string, number>();
    for (const i of mine) {
      let n = ends.findIndex((e) => e < i.from);
      if (n < 0) n = ends.length < 3 ? ends.length : ends.indexOf([...ends].sort()[0]!);
      ends[n] = i.to;
      level.set(i.id, n);
    }
    const height = PAD * 2 + ends.length * STEP - (STEP - BAR);
    const at = (i: StatementImport) => y + PAD + level.get(i.id)! * STEP;
    for (const i of mine) {
      const cut = i.from < from;
      const x = s.x(cut ? from : i.from);
      bars.push({ id: i.id, accountId: a.id, x, y: at(i), w: Math.max(4, (dayNum(i.to) - dayNum(cut ? from : i.from) + 1) * s.w), cut });
    }
    for (const g of a.coverage.gaps) {
      if (g.before < from) continue;
      const start = s.x(addDays(g.after < from ? from : g.after, 1));
      gaps.push({ accountId: a.id, after: g.after, before: g.before, x: start, y: y + PAD, w: Math.max(4, s.x(g.before) - start), h: BAR, shows: g.shows });
    }
    const last = mine.reduce((p, i) => (i.to >= p.to ? i : p));
    lanes.push({ accountId: a.id, name: a.name, top: y, height, closing: a.coverage.runs.at(-1)?.closing ?? null, closingX: s.x(last.to) + s.w, closingY: at(last) });
    y += height;
  }
  return { from, to, lanes, bars, gaps, height: y - top };
}
