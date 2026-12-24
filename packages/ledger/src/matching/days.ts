import { LedgerError } from '../errors.js';
import { KENYA_HOLIDAY_YEARS, isKenyanWorkingDay } from '../rules/kenya-holidays.js';

/** A date as a whole number of days, refusing anything that is not a real YYYY-MM-DD day. */
export function dayNumber(date: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : NaN;
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== date) {
    throw new LedgerError('INVALID_DATE', `Not a date: ${String(date).slice(0, 20)}`);
  }
  return ms / 86_400_000;
}

/** Days from a to b: plus when b is later. */
export const daysBetween = (a: string, b: string): number => dayNumber(b) - dayNumber(a);

const workingDays = new Map<number, number>();

/**
 * Working days between two day numbers, whichever comes first. Weekends never count; Kenyan public
 * holidays are left out for the years the ledger has a list for. Stops counting at 30 days apart.
 */
export function workingDaysApart(a: number, b: number): number {
  const from = Math.min(a, b);
  const apart = Math.max(a, b) - from;
  if (apart > 30) return apart;
  // Remembered, because a statement asks for the same few pairs thousands of times. A date's answer never changes.
  const key = from * 32 + apart;
  let count = workingDays.get(key);
  if (count !== undefined) return count;
  count = 0;
  for (let d = from + 1; d <= from + apart; d++) {
    const day = new Date(d * 86_400_000);
    const weekday = day.getUTCDay();
    const listed = KENYA_HOLIDAY_YEARS.includes(day.getUTCFullYear());
    if (listed ? isKenyanWorkingDay(day.toISOString().slice(0, 10)) : weekday !== 0 && weekday !== 6) count++;
  }
  if (workingDays.size > 50_000) workingDays.clear();
  workingDays.set(key, count);
  return count;
}

/** The first place in a list sorted by day at or after a day. */
export function placeOf(list: readonly { day: number }[], day: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.day < day) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The few candidates nearest a day, found by walking outwards from it and stopping as soon as there
 * are enough, so thousands of candidates of one amount cost no more than ten. Of two equally near,
 * the earlier day first, then the order of the list.
 */
export function closest<T extends { day: number }>(list: readonly T[], day: number, within: number, keep: number, accept?: (item: T) => boolean): T[] {
  const out: T[] = [];
  let right = placeOf(list, day);
  let left = right;
  while (out.length < keep) {
    const before = left > 0 ? day - list[left - 1]!.day : Infinity;
    const after = right < list.length ? list[right]!.day - day : Infinity;
    if (Math.min(before, after) > within || (before === Infinity && after === Infinity)) break;
    if (before <= after) {
      const from = placeOf(list, list[left - 1]!.day);
      for (let i = from; i < left && out.length < keep; i++) if (!accept || accept(list[i]!)) out.push(list[i]!);
      left = from;
    } else {
      if (!accept || accept(list[right]!)) out.push(list[right]!);
      right++;
    }
  }
  return out;
}

export interface Nearest<T> {
  /** The nearest few, nearest first; equals keep the order of the list. */
  best: { item: T; days: number }[];
  /** How many there are in all. */
  count: number;
}

/**
 * The same where the distance is not plain days, or each candidate has to be asked: looks at every
 * candidate within the days, counts them, and keeps the few nearest. `distance` gives a candidate's
 * distance from the line, or null to leave it out.
 */
export function nearest<T extends { day: number }>(list: readonly T[] | undefined, day: number, within: number, keep: number, distance: (item: T) => number | null): Nearest<T> {
  const best: Nearest<T>['best'] = [];
  let count = 0;
  if (!list) return { best, count };
  for (let i = placeOf(list, day - within); i < list.length && list[i]!.day <= day + within; i++) {
    const item = list[i]!;
    const days = distance(item);
    if (days === null) continue;
    count++;
    if (best.length === keep && days >= best[keep - 1]!.days) continue;
    let at = best.length;
    while (at > 0 && best[at - 1]!.days > days) at--;
    best.splice(at, 0, { item, days });
    if (best.length > keep) best.pop();
  }
  return { best, count };
}
