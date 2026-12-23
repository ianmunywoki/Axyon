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

/**
 * Working days between two dates, whichever comes first. Weekends never count; Kenyan public
 * holidays are left out for the years the ledger has a list for. Stops counting at 30 days apart.
 */
export function workingDaysApart(a: string, b: string): number {
  const from = Math.min(dayNumber(a), dayNumber(b));
  const to = Math.max(dayNumber(a), dayNumber(b));
  if (to - from > 30) return to - from;
  let count = 0;
  for (let d = from + 1; d <= to; d++) {
    const day = new Date(d * 86_400_000);
    const weekday = day.getUTCDay();
    const listed = KENYA_HOLIDAY_YEARS.includes(day.getUTCFullYear());
    if (listed ? isKenyanWorkingDay(day.toISOString().slice(0, 10)) : weekday !== 0 && weekday !== 6) count++;
  }
  return count;
}
