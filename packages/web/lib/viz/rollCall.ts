// Roll Call: who is away over the next six weeks, in which division, and what is waiting for an
// answer. One row per person (not those who have left), grouped by division; each leave request
// that touches the window is a bar across its days. Pure: data in, positions and words out.
// No pay data of any kind passes through here.

import { addDays, dateSpan, dayNum, dayScale, daysIn, mondayOf, shortDate, weekRows } from './time';
import { fitText } from './format';

export interface RcEmployee {
  id: string;
  name: string;
  division: string | null;
  status: 'active' | 'on_leave' | 'left';
  contractType: 'permanent' | 'fixed_term' | 'casual';
  startDate: string;
  endDate: string | null;
}

export interface RcLeave {
  id: string;
  employeeId: string;
  employee: string;
  typeName: string;
  startDate: string;
  endDate: string;
  days: number;
  status: 'pending' | 'approved' | 'declined' | 'cancelled';
  /** Sent with each request by the leave list: false on your own (someone else decides it). */
  canDecide?: boolean;
}

/** Six weeks from a Monday. */
export const RC_DAYS = 42;
/** Earlier and Later move the window this many weeks. */
export const RC_SHIFT_WEEKS = 4;
/** The pick id for people with no division. */
export const NO_DIVISION = 'none';
export const NO_DIVISION_NAME = 'No division';
/** Over this many people, divisions where nobody is away collapse to their header. */
export const RC_COLLAPSE_OVER = 12;
/** Person rows shown before "+ N more". */
export const RC_ROW_CAP = 14;

export const RC_PICKS = ['employee', 'division', 'day', 'week'] as const;
export const RC_LEAVE_PICKS = ['leave', 'employee', 'week'] as const;

/** The six weeks shown: from the Monday of this week, moved `shift` weeks. */
export function rcWindow(today: string, shift = 0): { from: string; to: string } {
  const from = addDays(mondayOf(today), shift * 7);
  return { from, to: addDays(from, RC_DAYS - 1) };
}

const overlaps = (l: { startDate: string; endDate: string }, from: string, to: string) => l.startDate <= to && l.endDate >= from;
const drawable = (l: RcLeave) => l.status === 'approved' || l.status === 'pending';
export const divisionKey = (e: { division: string | null }) => e.division ?? NO_DIVISION;
export const divisionName = (key: string) => (key === NO_DIVISION ? NO_DIVISION_NAME : key);

/** People still with the company. */
export const onTeam = (employees: readonly RcEmployee[]) => employees.filter((e) => e.status !== 'left');

/** Leave drawn in the window: approved or waiting, touching at least one of its days. */
export const drawnLeave = (leave: readonly RcLeave[], from: string, to: string) => leave.filter((l) => drawable(l) && overlaps(l, from, to));

/** Approved leave covering a day. */
export const awayOn = (leave: readonly RcLeave[], iso: string) => leave.filter((l) => l.status === 'approved' && l.startDate <= iso && l.endDate >= iso);

/** Whether an employee (a row of the people table) belongs to a pick or hover key. */
export function rcMatchesEmployee(key: { kind: string; id: string }, e: RcEmployee, leave: readonly RcLeave[]): boolean {
  switch (key.kind) {
    case 'employee':
      return e.id === key.id;
    case 'division':
      return divisionKey(e) === key.id;
    case 'day':
      return leave.some((l) => l.employeeId === e.id && drawable(l) && l.startDate <= key.id && l.endDate >= key.id);
    case 'week':
      return leave.some((l) => l.employeeId === e.id && drawable(l) && overlaps(l, key.id, addDays(key.id, 6)));
    case 'leave':
      return leave.some((l) => l.id === key.id && l.employeeId === e.id);
    default:
      return false;
  }
}

/** Whether a leave request (a row of the leave table) belongs to a pick or hover key. */
export function rcMatchesLeave(key: { kind: string; id: string }, l: RcLeave): boolean {
  switch (key.kind) {
    case 'leave':
      return l.id === key.id;
    case 'employee':
      return l.employeeId === key.id;
    case 'week':
      return overlaps(l, key.id, addDays(key.id, 6));
    case 'day':
      return l.startDate <= key.id && l.endDate >= key.id;
    default:
      return false;
  }
}

export interface RcTotals {
  people: number;
  divisions: number;
  /** People with approved leave on a day of this week. */
  awayThisWeek: number;
  /** Leave requests waiting for an answer. */
  waiting: number;
}

/** The total line, for the people given (the table's rows) and the leave loaded. */
export function rollCallTotals(people: readonly RcEmployee[], leave: readonly RcLeave[], today: string): RcTotals {
  const ids = new Set(people.map((e) => e.id));
  const monday = mondayOf(today);
  const sunday = addDays(monday, 6);
  const mine = leave.filter((l) => ids.has(l.employeeId));
  return {
    people: people.length,
    divisions: new Set(people.map(divisionKey)).size,
    awayThisWeek: new Set(mine.filter((l) => l.status === 'approved' && overlaps(l, monday, sunday)).map((l) => l.employeeId)).size,
    waiting: mine.filter((l) => l.status === 'pending').length,
  };
}

/** Divisions in drawing order (A to Z, "No division" last) with their people (A to Z). */
export function rcDivisions(people: readonly RcEmployee[]): { key: string; name: string; people: RcEmployee[] }[] {
  const by = new Map<string, RcEmployee[]>();
  for (const e of people) {
    const k = divisionKey(e);
    by.set(k, [...(by.get(k) ?? []), e]);
  }
  const name = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
  return [...by.entries()]
    .sort(([a], [b]) => (a === NO_DIVISION ? 1 : b === NO_DIVISION ? -1 : name.compare(a, b)))
    .map(([key, list]) => ({ key, name: divisionName(key), people: [...list].sort((a, b) => name.compare(a.name, b.name)) }));
}

// ---------------------------------------------------------------- the grid

export interface RcPin {
  id: string;
  kind: 'ends' | 'starts';
  employee: RcEmployee;
  iso: string;
  x: number;
  cy: number;
}

export interface RcBar {
  leave: RcLeave;
  x: number;
  w: number;
  y: number;
  h: number;
  /** Runs past the window's left or right edge: that end is square. */
  clipL: boolean;
  clipR: boolean;
}

export type RcRow =
  | { kind: 'division'; key: string; name: string; count: number; away: number; collapsed: boolean; y: number; h: number; label: string }
  | { kind: 'person'; employee: RcEmployee; y: number; h: number; cy: number; name: string }
  | { kind: 'more'; hidden: number; hiddenAway: number; y: number; h: number; label: string };

export interface RcLayout {
  from: string;
  to: string;
  rows: RcRow[];
  bars: RcBar[];
  pins: RcPin[];
  /** Days with two or more people away (approved), and how many. */
  counts: { iso: string; x: number; n: number }[];
  /** Top and bottom of the rows (the day band's plot). */
  plotTop: number;
  plotBottom: number;
  height: number;
  x0: number;
  x1: number;
  dayW: number;
  /** Person rows left out behind "+ N more". */
  hidden: number;
}

export const RC_GUTTER = 150;
const COUNT_LANE = 14;
const TOP = 20;
const HEADER_H = 20;
const BAR_H = 12;

/**
 * Lay out the grid. `expanded` shows every person row. Over 12 people, a division where nobody
 * is away (and nobody starts or ends a contract) in the window collapses to its header.
 */
export function rollCallLayout({ employees, leave, from, to, x1, expanded = false }: {
  employees: readonly RcEmployee[];
  leave: readonly RcLeave[];
  from: string;
  to: string;
  /** Right edge of the plot (the SVG's width). */
  x1: number;
  expanded?: boolean;
}): RcLayout {
  const x0 = RC_GUTTER;
  const people = onTeam(employees);
  const s = dayScale(from, to, x0, x1);
  const drawn = drawnLeave(leave, from, to).filter((l) => people.some((e) => e.id === l.employeeId));
  const inWindow = (iso: string | null) => !!iso && iso >= from && iso <= to;
  const pinsOf = (e: RcEmployee): { kind: 'ends' | 'starts'; iso: string }[] => [
    ...(inWindow(e.startDate) ? [{ kind: 'starts' as const, iso: e.startDate }] : []),
    ...(e.contractType === 'fixed_term' && inWindow(e.endDate) ? [{ kind: 'ends' as const, iso: e.endDate! }] : []),
  ];
  const busy = (e: RcEmployee) => drawn.some((l) => l.employeeId === e.id) || pinsOf(e).length > 0;

  const rowH = people.length <= 3 ? 26 : 22;
  const collapse = people.length > RC_COLLAPSE_OVER;
  const rows: RcRow[] = [];
  const bars: RcBar[] = [];
  const pins: RcPin[] = [];
  let y = TOP + COUNT_LANE + 4;
  let personRows = 0;
  let hidden = 0;
  let hiddenAway = 0;
  for (const d of rcDivisions(people)) {
    const away = new Set(drawn.filter((l) => l.status === 'approved' && d.people.some((e) => e.id === l.employeeId)).map((l) => l.employeeId)).size;
    const collapsed = collapse && !d.people.some(busy);
    const label = collapsed ? `${d.name} · ${d.people.length} · nobody away` : `${d.name} · ${d.people.length}`;
    rows.push({ kind: 'division', key: d.key, name: d.name, count: d.people.length, away, collapsed, y, h: HEADER_H, label });
    y += HEADER_H;
    if (collapsed) continue;
    for (const e of d.people) {
      if (!expanded && personRows >= RC_ROW_CAP) {
        hidden++;
        if (drawn.some((l) => l.employeeId === e.id)) hiddenAway++;
        continue;
      }
      personRows++;
      const cy = y + rowH / 2;
      rows.push({ kind: 'person', employee: e, y, h: rowH, cy, name: fitText(e.name, RC_GUTTER - 12, 12, 500) ?? e.name.slice(0, 1) });
      for (const l of drawn.filter((x) => x.employeeId === e.id).sort((a, b) => a.startDate.localeCompare(b.startDate))) {
        const a = l.startDate < from ? from : l.startDate;
        const b = l.endDate > to ? to : l.endDate;
        bars.push({ leave: l, x: s.x(a), w: Math.max(2, s.x(b) + s.w - s.x(a) - 1), y: cy - BAR_H / 2, h: BAR_H, clipL: l.startDate < from, clipR: l.endDate > to });
      }
      for (const p of pinsOf(e)) pins.push({ id: `${p.kind}:${e.id}`, kind: p.kind, employee: e, iso: p.iso, x: s.x(p.iso) + s.w / 2, cy });
      y += rowH;
    }
  }
  if (hidden > 0) {
    rows.push({ kind: 'more', hidden, hiddenAway, y, h: 24, label: `+ ${hidden} more${hiddenAway ? `, ${hiddenAway} with leave` : ''}` });
    y += 24;
  }

  const counts = daysIn(from, to)
    .map((iso) => ({ iso, x: s.x(iso) + s.w / 2, n: new Set(awayOn(drawn, iso).map((l) => l.employeeId)).size }))
    .filter((c) => c.n >= 2);

  const plotTop = TOP;
  const plotBottom = y + 2;
  return { from, to, rows, bars, pins, counts, plotTop, plotBottom, height: plotBottom + 24, x0, x1, dayW: s.w, hidden };
}

// ---------------------------------------------------------------- words

const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const shortDay = (iso: string) => SHORT_DAYS[new Date(dayNum(iso) * 86_400_000).getUTCDay()]!;
const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const longDay = (iso: string) => LONG_DAYS[new Date(dayNum(iso) * 86_400_000).getUTCDay()]!;

/** The days of a week a request covers: "Mon to Fri", "Wed", "all week". */
export function daysInWeek(l: { startDate: string; endDate: string }, monday: string): string {
  const sunday = addDays(monday, 6);
  const a = l.startDate < monday ? monday : l.startDate;
  const b = l.endDate > sunday ? sunday : l.endDate;
  if (a === monday && b === sunday) return 'all week';
  return a === b ? shortDay(a) : `${shortDay(a)} to ${shortDay(b)}`;
}

/** "Monday to Friday", or a date span when it is not inside this week. */
export function whenThisWeek(l: { startDate: string; endDate: string }, today: string): string {
  const monday = mondayOf(today);
  const sunday = addDays(monday, 6);
  if (l.startDate >= monday && l.endDate <= sunday) return l.startDate === l.endDate ? `on ${longDay(l.startDate)}` : `${longDay(l.startDate)} to ${longDay(l.endDate)}`;
  return dateSpan(l.startDate, l.endDate);
}

/** "This week", "Next week", "Week of 28 Dec". */
export function weekName(monday: string, today: string): string {
  const now = mondayOf(today);
  if (monday === now) return 'This week';
  if (monday === addDays(now, 7)) return 'Next week';
  if (monday === addDays(now, -7)) return 'Last week';
  return `Week of ${shortDate(monday)}`;
}

/** Names joined for a sentence: "Mercy", "Mercy and Kevin", "Mercy, Kevin and Collins". */
export function nameList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Others with approved leave on any day of a request (not the person themselves). */
export function othersAway(l: RcLeave, leave: readonly RcLeave[]): string[] {
  return [...new Set(leave.filter((o) => o.status === 'approved' && o.employeeId !== l.employeeId && overlaps(o, l.startDate, l.endDate)).map((o) => o.employee))];
}

/** The narrow form: one row per week, with the names of who is away (or asking) and on which days. */
export function rollCallWeeks(people: readonly RcEmployee[], leave: readonly RcLeave[], from: string, to: string, today: string) {
  const ids = new Set(onTeam(people).map((e) => e.id));
  const drawn = drawnLeave(leave, from, to).filter((l) => ids.has(l.employeeId));
  return weekRows(from, to).map((w) => {
    const sunday = addDays(w.monday, 6);
    const entries = drawn
      .filter((l) => overlaps(l, w.monday, sunday))
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.employee.localeCompare(b.employee))
      .map((l) => ({ leave: l, text: `${l.employee}, ${daysInWeek(l, w.monday)}`, waiting: l.status === 'pending' }));
    const away = new Set(entries.filter((e) => !e.waiting).map((e) => e.leave.employeeId)).size;
    return { monday: w.monday, label: weekName(w.monday, today), away, entries };
  });
}

/** The keyboard list, in drawn order: each row's bars, then its pins. */
export function rollCallKeys(layout: RcLayout, describe: (b: RcBar) => string): { id: string; text: string }[] {
  const out: { id: string; text: string }[] = [];
  for (const r of layout.rows) {
    if (r.kind !== 'person') continue;
    for (const b of layout.bars.filter((x) => x.leave.employeeId === r.employee.id)) out.push({ id: `leave:${b.leave.id}`, text: describe(b) });
    for (const p of layout.pins.filter((x) => x.employee.id === r.employee.id)) {
      out.push({ id: `pin:${p.id}`, text: `${p.employee.name}, ${p.kind === 'ends' ? 'contract ends' : 'starts'} ${shortDate(p.iso)}` });
    }
  }
  return out;
}

/** A leave bar in words, for the keyboard list and the readout. */
export function leaveWords(l: RcLeave): string {
  return `${l.employee}, ${l.typeName.toLowerCase()}, ${dateSpan(l.startDate, l.endDate)}${l.status === 'pending' ? ', waiting' : ''}`;
}
