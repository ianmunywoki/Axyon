'use client';

import { Repeat as RepeatIcon } from 'lucide-react';
import '@/app/recurring-month-end.css';

/** How a repeating invoice repeats, as the editor holds it. */
export interface Repeat {
  frequency: 'monthly' | 'quarterly' | 'yearly';
  /** '1' to '31', or 'last'. */
  day: string;
  startDate: string;
  ends: 'never' | 'date' | 'times';
  endDate: string;
  times: string;
}

export const FREQUENCY_LABEL = { monthly: 'Every month', quarterly: 'Every three months', yearly: 'Every year' } as const;

export const startRepeat = (today: string): Repeat => ({ frequency: 'monthly', day: String(Number(today.slice(8, 10))), startDate: today, ends: 'never', endDate: '', times: '12' });

export function repeatProblem(r: Repeat): string | false {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.startDate)) return 'Choose when the invoices start.';
  if (r.ends === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(r.endDate)) return 'Choose the end date, or let it run until you end it.';
  if (r.ends === 'date' && r.endDate < r.startDate) return 'The end date is before the start.';
  if (r.ends === 'times' && !(Number.isInteger(Number(r.times)) && Number(r.times) >= 1 && Number(r.times) <= 1000)) return 'Say how many times, from 1 to 1,000.';
  return false;
}

export function repeatBody(r: Repeat) {
  return {
    frequency: r.frequency,
    ...(r.day === 'last' ? { lastDay: true } : { dayOfMonth: Number(r.day) }),
    startDate: r.startDate,
    ...(r.ends === 'date' ? { endDate: r.endDate } : r.ends === 'times' ? { times: Number(r.times) } : {}),
  };
}

const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

/** "Every month on the 31st (the last day in shorter months)". */
export function describeRepeat(frequency: Repeat['frequency'], dayOfMonth: number | null, lastDay: boolean) {
  const on = lastDay ? 'on the last day' : `on the ${ordinal(dayOfMonth ?? 1)}${(dayOfMonth ?? 1) > 28 ? ' (the last day in shorter months)' : ''}`;
  return `${FREQUENCY_LABEL[frequency]} ${on}`;
}

/** The "Repeat this invoice" choice in the invoice editor. Off: an ordinary one-off invoice. */
export function RepeatFields({ value, onChange, today }: { value: Repeat | null; onChange: (r: Repeat | null) => void; today: string }) {
  const set = (patch: Partial<Repeat>) => value && onChange({ ...value, ...patch });
  return (
    <section className="repeat-box stack" style={{ gap: 12 }} aria-labelledby="repeat-h">
      <label className="row" style={{ gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
        <input type="checkbox" checked={value !== null} onChange={(e) => onChange(e.target.checked ? startRepeat(today) : null)} style={{ marginTop: 3 }} />
        <span>
          <b id="repeat-h"><RepeatIcon size={14} aria-hidden style={{ verticalAlign: -2 }} /> Repeat this invoice</b>
          <span className="small muted" style={{ display: 'block' }}>On each date Axyon prepares a draft for you to check and issue. It never issues one by itself.</span>
        </span>
      </label>
      {value && (
        <div className="editor-meta">
          <div className="field">
            <label htmlFor="rp-freq">How often</label>
            <select id="rp-freq" className="select" value={value.frequency} onChange={(e) => set({ frequency: e.target.value as Repeat['frequency'] })}>
              {Object.entries(FREQUENCY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="rp-day">On</label>
            <select id="rp-day" className="select" value={value.day} onChange={(e) => set({ day: e.target.value })}>
              {Array.from({ length: 31 }, (_, i) => <option key={i + 1} value={String(i + 1)}>the {ordinal(i + 1)}</option>)}
              <option value="last">the last day</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="rp-start">Starting</label>
            <input id="rp-start" type="date" className="input" value={value.startDate} onChange={(e) => set({ startDate: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="rp-ends">Ends</label>
            <select id="rp-ends" className="select" value={value.ends} onChange={(e) => set({ ends: e.target.value as Repeat['ends'] })}>
              <option value="never">When I end it</option>
              <option value="date">On a date</option>
              <option value="times">After a number of times</option>
            </select>
          </div>
          {value.ends === 'date' && (
            <div className="field">
              <label htmlFor="rp-end">End date</label>
              <input id="rp-end" type="date" className="input" value={value.endDate} min={value.startDate} onChange={(e) => set({ endDate: e.target.value })} />
            </div>
          )}
          {value.ends === 'times' && (
            <div className="field">
              <label htmlFor="rp-times">Times</label>
              <input id="rp-times" className="input mono num" inputMode="numeric" value={value.times} onChange={(e) => set({ times: e.target.value.replace(/[^0-9]/g, '') })} />
            </div>
          )}
        </div>
      )}
      {value && Number(value.day) > 28 && <p className="small muted">In shorter months, the draft comes on the last day.</p>}
    </section>
  );
}
