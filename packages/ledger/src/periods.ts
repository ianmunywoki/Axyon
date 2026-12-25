// The periods people pick for a report, worked out in one place: the pages and the API (built reports keep
// "this year", not its dates) must mean the same days by them. Dates are Nairobi's, as text; no clock here.

export type Preset = 'this_month' | 'last_month' | 'this_quarter' | 'last_quarter' | 'this_year' | 'last_year' | 'custom';

export const PRESETS: { value: Preset; label: string }[] = [
  { value: 'this_month', label: 'This month' },
  { value: 'last_month', label: 'Last month' },
  { value: 'this_quarter', label: 'This quarter' },
  { value: 'last_quarter', label: 'Last quarter' },
  { value: 'this_year', label: 'This year' },
  { value: 'last_year', label: 'Last year' },
  { value: 'custom', label: 'Pick dates' },
];

const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);

/** From and to dates for a preset, on a day in Nairobi. Years run January to December. */
export function presetRange(p: Preset, today: string): { from: string; to: string } {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7)) - 1;
  const q = Math.floor(m / 3) * 3;
  switch (p) {
    case 'last_month': return { from: iso(y, m - 1, 1), to: iso(y, m, 0) };
    case 'this_quarter': return { from: iso(y, q, 1), to: today };
    case 'last_quarter': return { from: iso(y, q - 3, 1), to: iso(y, q, 0) };
    case 'this_year': return { from: iso(y, 0, 1), to: today };
    case 'last_year': return { from: iso(y - 1, 0, 1), to: iso(y - 1, 11, 31) };
    default: return { from: iso(y, m, 1), to: today };
  }
}

const clampDay = (y: number, m: number, d: number) => iso(y, m, Math.min(d, new Date(Date.UTC(y, m + 1, 0)).getUTCDate()));

/** "The period before" in the sense people mean: last month to the same day, last quarter, last year. */
export function previousRange(p: Preset, r: { from: string; to: string }): { compareFrom: string; compareTo: string } | null {
  const y = Number(r.from.slice(0, 4));
  const m = Number(r.from.slice(5, 7)) - 1;
  const toDay = Number(r.to.slice(8, 10));
  const toMonth = Number(r.to.slice(5, 7)) - 1;
  const toYear = Number(r.to.slice(0, 4));
  const shift = (months: number) => ({ compareFrom: iso(y, m - months, 1), compareTo: clampDay(toYear, toMonth - months, toDay) });
  switch (p) {
    case 'this_month':
    case 'last_month': return shift(1);
    case 'this_quarter':
    case 'last_quarter': return shift(3);
    case 'this_year':
    case 'last_year': return shift(12);
    default: return null;
  }
}

const DAY = 86_400_000;
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** The period of the same length just before, or the same dates a year earlier. */
export function comparePeriod(from: string, to: string, compare: string): { from: string; to: string } | null {
  if (compare === 'last_year') {
    const back = (d: string) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`.replace(/-02-29$/, '-02-28');
    return { from: back(from), to: back(to) };
  }
  if (compare === 'previous') {
    // Whole months compare with the month(s) before; any other range with the same number of days before it.
    const isMonthStart = from.endsWith('-01');
    const nextDay = addDays(to, 1);
    if (isMonthStart && nextDay.endsWith('-01')) {
      const months = (Number(nextDay.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(nextDay.slice(5, 7)) - Number(from.slice(5, 7));
      const d = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1 - months, 1));
      return { from: d.toISOString().slice(0, 10), to: addDays(from, -1) };
    }
    const days = daysBetween(from, to) + 1;
    return { from: addDays(from, -days), to: addDays(from, -1) };
  }
  return null;
}
