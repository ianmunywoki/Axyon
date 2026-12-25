// Settings › Help desk: what the API sends, and the small sums between what people type (08:00, 4 hours)
// and what is kept (minutes).

import type { Priority } from '@/lib/desk';

export type DayHours = { opens: number; closes: number } | null;
export interface Target { firstReply: number; resolve: number }
export type Targets = Record<Priority, Target>;
export type Repeats = 'monthly' | 'quarterly' | 'yearly';
export interface Plan {
  id: string;
  client: { id: string; name: string };
  name: string;
  invoice: { id: string; repeats: Repeats } | null;
  project: { id: string; name: string } | null;
  hoursIncluded: number | null;
  startsOn: string;
  endsOn: string | null;
  state: 'active' | 'coming' | 'ended';
  endedOn: string | null;
  /** Null: the company's own targets. */
  targets: Targets | null;
}
export interface DeskSetup { /** `runningOut`: the last year Axyon knows the public holidays of is nearly over, or past. */ holidays: { through: number; runningOut: boolean }; hours: DayHours[]; autoCloseDays: number;
  /** Whether clients are asked how it went. */
  ratingOn: boolean; targets: Targets; plans: Plan[]; can: { change: boolean } }

export const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** 480 is "08:00". Midnight at the end of a day is "24:00", which a time box can't hold, so it is shown as "23:59". */
export const clockText = (minutes: number) => {
  const m = Math.min(minutes, 1439);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
/** "08:00" is 480; anything else is null. "23:59" as an end means the whole day. */
export function clockMinutes(text: string, end = false): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!m) return null;
  const n = Number(m[1]) * 60 + Number(m[2]);
  return end && n === 1439 ? 1440 : n;
}

/** Minutes as the hours people type: 90 is "1.5", 50 is "0.83". */
export const hoursText = (minutes: number) => String(Math.round((minutes / 60) * 100) / 100);
/** "1.5" is 90 minutes; what isn't a number of hours above zero is null. */
export function hoursMinutes(text: string): number | null {
  const s = text.trim().replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const n = Math.round(Number(s) * 60);
  return n > 0 ? n : null;
}

/** "45 hours a week", for the line under the days. */
export function weekWords(hours: readonly DayHours[]): string {
  const total = hours.reduce((t, d) => t + (d ? d.closes - d.opens : 0), 0);
  const days = hours.filter(Boolean).length;
  return days === 0 ? 'Closed every day' : `${hoursText(total)} hours over ${days} day${days === 1 ? '' : 's'} a week`;
}
