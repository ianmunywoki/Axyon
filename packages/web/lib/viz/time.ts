// Dates for the visuals: whole days on ISO dates ("2026-12-14"), worked out in UTC so the
// answer never depends on the browser's time zone or locale. Day numbers count from 1 Jan 1970.

const DAY = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Day number of an ISO date: 1970-01-01 is 0. */
export const dayNum = (iso: string): number => Math.round(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / DAY);

/** ISO date of a day number. */
export const isoOf = (n: number): string => new Date(Math.round(n) * DAY).toISOString().slice(0, 10);

export const addDays = (iso: string, n: number): string => isoOf(dayNum(iso) + n);

/** 0 Sunday … 6 Saturday. */
const weekday = (iso: string) => new Date(dayNum(iso) * DAY).getUTCDay();

/** The Monday of the week that holds this date. */
export const mondayOf = (iso: string): string => {
  const w = weekday(iso);
  return addDays(iso, w === 0 ? -6 : 1 - w);
};

export const isWeekend = (iso: string): boolean => {
  const w = weekday(iso);
  return w === 0 || w === 6;
};

/** Every date from `from` to `to`, both included. Empty when `to` is before `from`. */
export function daysIn(from: string, to: string): string[] {
  const a = dayNum(from);
  const b = dayNum(to);
  const out: string[] = [];
  for (let d = a; d <= b; d++) out.push(isoOf(d));
  return out;
}

/** `n` months from "2026-11": ["2026-11", "2026-12", "2027-01", …]. A negative `n` counts back, oldest first. */
export function monthsFrom(ym: string, n: number): string[] {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7)) - 1;
  const count = Math.abs(n);
  const start = n < 0 ? m - count + 1 : m;
  return Array.from({ length: count }, (_, i) => {
    const at = new Date(Date.UTC(y, start + i, 1));
    return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}

export interface DayScale {
  /** Left edge of a day's column. Dates outside the range carry on at the same pitch. */
  x: (iso: string) => number;
  /** Width of one day's column. */
  w: number;
  /** The date under a pixel, kept inside the range. */
  at: (px: number) => string;
}

/** Days from `from` to `to` (both included) laid across `x0`…`x1`, one equal column each. */
export function dayScale(from: string, to: string, x0: number, x1: number): DayScale {
  const a = dayNum(from);
  const n = Math.max(1, dayNum(to) - a + 1);
  const w = (x1 - x0) / n;
  return {
    x: (iso) => x0 + (dayNum(iso) - a) * w,
    w,
    at: (px) => isoOf(a + Math.max(0, Math.min(n - 1, Math.floor(w > 0 ? (px - x0) / w : 0)))),
  };
}

/** The weeks (Monday first) that touch `from`…`to`, each with its days inside the range. */
export function weekRows(from: string, to: string): { monday: string; days: string[] }[] {
  const out: { monday: string; days: string[] }[] = [];
  if (dayNum(to) < dayNum(from)) return out;
  for (let monday = mondayOf(from); dayNum(monday) <= dayNum(to); monday = addDays(monday, 7)) {
    const first = dayNum(monday) < dayNum(from) ? from : monday;
    const last = dayNum(addDays(monday, 6)) > dayNum(to) ? to : addDays(monday, 6);
    out.push({ monday, days: daysIn(first, last) });
  }
  return out;
}

/** "14 Dec". */
export const shortDate = (iso: string): string => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;

/** "Dec", or "Jan 2027" for a January so the year turning is marked. */
export const shortMonth = (iso: string): string => {
  const m = Number(iso.slice(5, 7)) - 1;
  return m === 0 ? `Jan ${iso.slice(0, 4)}` : MONTHS[m]!;
};

/** "4 to 6 Jan", "28 Dec to 3 Jan", or "4 Jan" for one day. */
export function dateSpan(from: string, to: string): string {
  if (from === to) return shortDate(from);
  if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8, 10))} to ${shortDate(to)}`;
  return `${shortDate(from)} to ${shortDate(to)}`;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** "Monday". */
export const dayName = (iso: string): string => DAY_NAMES[weekday(iso)]!;

export interface BandTick {
  /** The date the tick marks: a Monday, the 1st of a month, or an end of the range. */
  iso: string;
  x: number;
  label: string;
  anchor: 'start' | 'end';
}

/**
 * Tick labels for a run of days: every Monday ("14 Dec"), every 1st of the month ("Dec",
 * "Jan 2027"), or the two ends. Ticks thin out (every 2nd week; every 2nd, 3rd, 6th or 12th
 * month) until each has `room` px; a label that would run past `x1` is dropped.
 */
export function bandTicks(from: string, to: string, x0: number, x1: number, labels: 'weeks' | 'months' | 'ends', room = 52): BandTick[] {
  const s = dayScale(from, to, x0, x1);
  if (labels === 'ends') {
    if (from === to) return [{ iso: from, x: x0, label: shortDate(from), anchor: 'start' }];
    return [
      { iso: from, x: x0, label: shortDate(from), anchor: 'start' },
      { iso: to, x: x1, label: shortDate(to), anchor: 'end' },
    ];
  }
  let marks: string[];
  if (labels === 'weeks') {
    marks = [];
    let monday = mondayOf(from);
    if (dayNum(monday) < dayNum(from)) monday = addDays(monday, 7);
    for (; dayNum(monday) <= dayNum(to); monday = addDays(monday, 7)) marks.push(monday);
    const pitch = s.w * 7;
    const every = [1, 2, 4, 8, 13, 26, 52].find((n) => pitch * n >= room) ?? 52;
    marks = marks.filter((_, i) => i % every === 0);
  } else {
    const firsts: string[] = [];
    const start = from.slice(8, 10) === '01' ? from.slice(0, 7) : monthsFrom(from.slice(0, 7), 2)[1]!;
    for (let ym = start; dayNum(`${ym}-01`) <= dayNum(to); ym = monthsFrom(ym, 2)[1]!) firsts.push(`${ym}-01`);
    const every = [1, 2, 3, 6, 12].find((n) => s.w * 30.4 * n >= room) ?? 12;
    // Keep months that fall on the chosen rhythm (January always does when thinning by 3, 6 or 12).
    marks = firsts.filter((iso, i) => (every <= 2 ? i % every === 0 : (Number(iso.slice(5, 7)) - 1) % every === 0));
  }
  return marks
    .map((iso): BandTick => ({ iso, x: s.x(iso), label: labels === 'weeks' ? shortDate(iso) : shortMonth(iso), anchor: 'start' }))
    .filter((t) => t.x >= x0 - 0.5 && t.x + 3 + t.label.length * 6.6 <= x1 + 0.5);
}
