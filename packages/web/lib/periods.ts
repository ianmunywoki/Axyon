import { todayIso } from './money';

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

/** From and to dates for a preset, in Kenyan time. Years run January to December. */
export function presetRange(p: Preset, today = todayIso()): { from: string; to: string } {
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

export const shortDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** Plain figures for report columns: 1,234,567.00, with a real minus sign. */
export const amt = (cents: number) => `${cents < 0 ? '−' : ''}${Math.floor(Math.abs(cents) / 100).toLocaleString('en-KE')}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;

/** Download rows as a CSV file Excel opens directly. Cells starting with = + - @ are quoted as text, so a spreadsheet never runs them. */
export function downloadCsv(name: string, rows: (string | number)[][]) {
  const cell = (v: string | number) => {
    let s = String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const blob = new Blob([`﻿${rows.map((r) => r.map(cell).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
