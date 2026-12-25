import { KENYA_PUBLIC_HOLIDAYS } from '@axyon/ledger';

// The help desk's clock (design, section 4.2): given when something started, how much working time is
// allowed, and a company's hours, when is it due; and how much working time lies between two moments.
// Nights, closed days and Kenyan public holidays don't count. Pure: no database and no clock of its own.
//
// The database keeps the due times itself (desk_work_add and desk_work_between, migration 0045), so that
// no statement can move one. This is the same arithmetic for the screen: how long is left, how much is
// used. desk-clock.test.ts runs both over the same cases and fails if they ever differ.

/** Working hours, Monday first: the minutes of the day work starts and ends, or null on a closed day. */
export type WeekHours = readonly ({ readonly opens: number; readonly closes: number } | null)[];

const MINUTE = 60_000;
const DAY = 86_400_000;
/** Nairobi is three hours ahead of UTC all year. */
const NAIROBI = 3 * 60 * MINUTE;

/** Monday to Friday, 08:00 to 17:00 (decision W2-D10). */
export const DEFAULT_HOURS: WeekHours = [1, 2, 3, 4, 5, 6, 7].map((d) => (d <= 5 ? { opens: 480, closes: 1020 } : null));
/** The days nobody works. A year the list doesn't cover yet has none, which can only make a due time earlier. */
export const HOLIDAYS: ReadonlySet<string> = new Set(KENYA_PUBLIC_HOLIDAYS.map((h) => h.date));

/** Midnight in Nairobi at the start of the day `ms` falls on. */
const dayOf = (ms: number) => Math.floor((ms + NAIROBI) / DAY) * DAY - NAIROBI;

/** When work starts and ends on the day that begins at `day`, or null if nobody works. */
function window(day: number, hours: WeekHours, holidays: ReadonlySet<string>): readonly [number, number] | null {
  const local = new Date(day + NAIROBI);
  const h = hours[(local.getUTCDay() + 6) % 7];
  if (!h || holidays.has(local.toISOString().slice(0, 10))) return null;
  return [day + h.opens * MINUTE, day + h.closes * MINUTE];
}

/** The moment `minutes` of working time after `from`. */
export function addWorkingMinutes(from: Date, minutes: number, hours: WeekHours, holidays: ReadonlySet<string> = HOLIDAYS): Date {
  const start = from.getTime();
  let left = minutes * MINUTE;
  for (let i = 0, day = dayOf(start); i <= 7300; i++, day += DAY) {
    const w = window(day, hours, holidays);
    if (!w) continue;
    const a = Math.max(start, w[0]);
    if (a >= w[1]) continue;
    if (left <= w[1] - a) return new Date(a + left);
    left -= w[1] - a;
  }
  throw new RangeError('addWorkingMinutes: no due time within twenty years');
}

/** Minutes of working time from `from` to `to`, part of a minute counted as one. */
export function workingMinutesBetween(from: Date, to: Date, hours: WeekHours, holidays: ReadonlySet<string> = HOLIDAYS): number {
  const [a, b] = [from.getTime(), to.getTime()];
  let ms = 0;
  for (let day = dayOf(a); day <= b; day += DAY) {
    const w = window(day, hours, holidays);
    if (w) ms += Math.max(0, Math.min(b, w[1]) - Math.max(a, w[0]));
  }
  return Math.ceil(ms / MINUTE);
}
