// Pace: each project's plan from start to end on one calendar, thick where the budget is big,
// filled solid with the share of the budget used. Read the fill against the Today line: solid
// past Today means money is going faster than the calendar. Pure: projects in, shapes out.

import { addDays, dayNum, dayScale, shortDate } from './time';
import { fitText, textWidth, wholeKes } from './format';

export interface PcProject {
  id: string;
  name: string;
  clientName: string | null;
  status: 'planned' | 'active' | 'on_hold' | 'done' | 'cancelled';
  startDate: string | null;
  endDate: string | null;
  budget: number | null;
  timeValue: number;
  hours: number;
  openTasks: number;
  overdueTasks: number;
  someTimeUnrated: boolean;
}

/** An open task, for picking projects by the person who carries them. */
export interface PcTask { projectId: string | null; assigneeId: string | null }

export const PACE_CAP = 10;
export const PACE_PICKS = ['project', 'state', 'person'] as const;
/** The pick id for tasks nobody is assigned. */
export const NOBODY = 'none';

export const isOver = (p: PcProject) => !!p.budget && p.timeValue > p.budget;
export const hasLateTasks = (p: PcProject) => p.overdueTasks > 0 && p.status !== 'done' && p.status !== 'cancelled';
export const usedShare = (p: PcProject) => (p.budget ? p.timeValue / p.budget : null);
const dated = (p: PcProject) => !!p.startDate && !!p.endDate && p.endDate >= p.startDate;
/** Share of the plan's days gone by the middle of today, 0 to 1; null without dates. */
export function elapsedShare(p: PcProject, today: string): number | null {
  if (!dated(p)) return null;
  const a = dayNum(p.startDate!);
  const span = dayNum(p.endDate!) + 1 - a;
  return Math.max(0, Math.min(1, (dayNum(today) + 0.5 - a) / span));
}
/** Past its end date and still open. */
export const isLate = (p: PcProject, today: string) => !!p.endDate && today > p.endDate && (p.status === 'active' || p.status === 'on_hold');

/** Whether a project (a row of the table) belongs to a pick or hover key. */
export function projectMatches(key: { kind: string; id: string }, p: PcProject, tasks: readonly PcTask[] = []): boolean {
  switch (key.kind) {
    case 'project':
      return p.id === key.id;
    case 'state':
      return key.id === 'over' ? isOver(p) : key.id === 'late' ? hasLateTasks(p) : false;
    case 'person':
      return tasks.some((t) => t.projectId === p.id && (t.assigneeId ?? NOBODY) === key.id);
    default:
      return false;
  }
}

const RANK = (p: PcProject) => (isOver(p) ? 0 : p.status === 'active' || p.status === 'on_hold' ? 1 : p.status === 'planned' ? 2 : 3);

/** Drawing order: over budget, then furthest ahead of time, then planned, then done. Cancelled are left out. */
export function paceOrder(projects: readonly PcProject[], today: string): PcProject[] {
  const ahead = (p: PcProject) => {
    const u = usedShare(p);
    const e = elapsedShare(p, today);
    return u === null ? -Infinity : u - (e ?? 0);
  };
  return projects
    .filter((p) => p.status !== 'cancelled')
    .map((p, i) => ({ p, i }))
    .sort((a, b) => {
      const r = RANK(a.p) - RANK(b.p);
      if (r) return r;
      if (RANK(a.p) <= 1) return ahead(b.p) - ahead(a.p) || (a.p.endDate ?? '9').localeCompare(b.p.endDate ?? '9') || a.i - b.i;
      if (RANK(a.p) === 2) return (a.p.startDate ?? '9').localeCompare(b.p.startDate ?? '9') || a.i - b.i;
      return (b.p.endDate ?? '').localeCompare(a.p.endDate ?? '') || a.i - b.i;
    })
    .map((x) => x.p);
}

export interface PaceTotals { drawn: number; underWay: number; budgeted: number; used: number; cancelled: number }

/** The total line over the table's rows: cancelled projects are counted apart, not drawn. */
export function paceTotals(projects: readonly PcProject[]): PaceTotals {
  const drawn = projects.filter((p) => p.status !== 'cancelled');
  return {
    drawn: drawn.length,
    underWay: drawn.filter((p) => p.status === 'active' || p.status === 'on_hold').length,
    budgeted: drawn.reduce((t, p) => t + (p.budget ?? 0), 0),
    used: drawn.reduce((t, p) => t + p.timeValue, 0),
    cancelled: projects.length - drawn.length,
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** The words beside a bar, without the late tasks (drawn apart, in the late colour). */
export function paceLabel(p: PcProject, today: string): string {
  const used = usedShare(p);
  const gone = elapsedShare(p, today);
  const time = gone === null ? 'no dates' : `${pct(gone)} of the time gone`;
  if (p.status === 'planned') return p.startDate ? `planned, starts ${shortDate(p.startDate)}` : 'planned';
  if (p.status === 'done') return used === null ? 'done · no budget' : `done · ${pct(used)} used`;
  if (used === null) return `${Math.round(p.hours * 10) / 10} h logged · no budget`;
  if (isOver(p)) return `over by KES\u00a0${wholeKes(p.timeValue - p.budget!)}, ${time}`;
  return `${pct(used)} used, ${time}`;
}

export const lateTasksText = (p: PcProject) => (hasLateTasks(p) ? `${p.overdueTasks} late ${p.overdueTasks === 1 ? 'task' : 'tasks'}` : '');

export interface PaceRow {
  project: PcProject;
  y: number;
  cy: number;
  thick: number;
  /** The plan: start to end (or a fixed 160 for projects without dates). */
  trackX: number;
  trackW: number;
  /** The solid share of the budget used, from the track's left end. 0 when there is no budget. */
  burnW: number;
  /** From the track's end to Today, when the project is past its end and still open. */
  late: { x: number; w: number } | null;
  labelX: number;
  name: string | null;
  rest: string;
  lateText: string;
  undated: boolean;
}

export interface PaceLayout {
  from: string;
  to: string;
  rows: PaceRow[];
  /** Header for the projects without dates, when there are any shown. */
  noDatesY: number | null;
  more: { y: number; hidden: number; collapse: boolean } | null;
  x0: number;
  x1: number;
  plotTop: number;
  plotBottom: number;
  height: number;
}

const TOP = 22;
const X0 = 2;
const GAP = 10;
const UNDATED_W = 160;

export function paceLayout(projects: readonly PcProject[], today: string, width: number, expanded = false): PaceLayout {
  const order = paceOrder(projects, today);
  const withDates = order.filter(dated);
  const without = order.filter((p) => !dated(p));
  const all = [...withDates, ...without];
  const capped = all.length > PACE_CAP + 1 && !expanded;
  const shown = capped ? all.slice(0, PACE_CAP) : all;
  const small = order.length <= 3;
  const pitch = small ? 46 : 34;
  const maxBudget = Math.max(0, ...order.map((p) => p.budget ?? 0));
  const thick = (p: PcProject) => (small ? 22 : p.budget && maxBudget ? Math.round(8 + (14 * p.budget) / maxBudget) : 8);

  // The calendar: earliest start to the later of the latest end and today, padded 5% each side.
  let lo = withDates.length ? withDates.reduce((m, p) => (p.startDate! < m ? p.startDate! : m), withDates[0]!.startDate!) : addDays(today, -30);
  let hi = withDates.reduce((m, p) => (p.endDate! > m ? p.endDate! : m), today);
  if (dayNum(hi) - dayNum(lo) < 28) lo = addDays(hi, -28);
  const pad = Math.max(2, Math.round((dayNum(hi) - dayNum(lo)) * 0.05));
  lo = addDays(lo, -pad);
  hi = addDays(hi, pad);

  // Leave room right of the bars for their labels, but never shrink the plot below 58% of the width.
  const nameCap = Math.min(240, width * 0.26);
  const parts = shown.map((p) => ({ name: p.name, rest: ` · ${paceLabel(p, today)}`, late: lateTasksText(p) }));
  const need = (i: number) => Math.min(nameCap, textWidth(parts[i]!.name, 12, 600)) + textWidth(parts[i]!.rest + (parts[i]!.late ? ` · ${parts[i]!.late}` : ''), 12) + 2;
  let xR = width - 2;
  const span = dayNum(hi) + 1 - dayNum(lo);
  shown.forEach((p, i) => {
    if (!dated(p)) return;
    const endDay = isLate(p, today) ? dayNum(today) + 0.5 : dayNum(p.endDate!) + 1;
    const f = (endDay - dayNum(lo)) / span;
    if (f > 0) xR = Math.min(xR, X0 + (width - 2 - GAP - need(i) - X0) / f);
  });
  xR = Math.max(xR, X0 + (width - X0) * 0.58);
  const s = dayScale(lo, hi, X0, xR);
  const xToday = s.x(today) + s.w / 2;

  const rows: PaceRow[] = [];
  let y = TOP;
  let noDatesY: number | null = null;
  shown.forEach((p, i) => {
    const undated = !dated(p);
    if (undated && noDatesY === null) {
      noDatesY = y;
      y += 22;
    }
    const t = thick(p);
    const cy = y + pitch / 2;
    const trackX = undated ? X0 : s.x(p.startDate!);
    const trackW = undated ? UNDATED_W : Math.max(4, s.x(p.endDate!) + s.w - trackX);
    const used = usedShare(p);
    const burnW = used === null ? 0 : Math.min(1, Math.max(0, used)) * trackW;
    const late = !undated && isLate(p, today) ? { x: trackX + trackW, w: Math.max(2, xToday - (trackX + trackW)) } : null;
    const labelX = (late ? late.x + late.w : trackX + trackW) + GAP;
    const avail = width - 2 - labelX;
    const lateText = parts[i]!.late;
    const restFull = parts[i]!.rest;
    const lateW = lateText ? textWidth(` · ${lateText}`, 12) : 0;
    let name: string | null = p.name;
    let rest = restFull;
    if (textWidth(p.name, 12, 600) + textWidth(rest, 12) + lateW > avail) {
      name = fitText(p.name, Math.min(nameCap, avail - textWidth(rest, 12) - lateW), 12, 600);
      if (!name) {
        rest = '';
        name = fitText(p.name, avail - lateW, 12, 600);
      }
    }
    rows.push({ project: p, y, cy, thick: t, trackX, trackW, burnW, late, labelX, name, rest, lateText, undated });
    y += pitch;
  });
  const more = capped ? { y, hidden: all.length - PACE_CAP, collapse: false } : expanded && all.length > PACE_CAP + 1 ? { y, hidden: 0, collapse: true } : null;
  if (more) y += 28;
  const plotBottom = Math.max(y, TOP + 40);
  return { from: lo, to: hi, rows, noDatesY, more, x0: X0, x1: xR, plotTop: TOP - 6, plotBottom, height: plotBottom + 24 };
}
