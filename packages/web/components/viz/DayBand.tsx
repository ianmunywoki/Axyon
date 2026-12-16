'use client';

import { bandTicks, dayScale, daysIn, isWeekend } from '@/lib/viz/time';

// The backdrop for a run of days, drawn first inside a visual's SVG: weekends tinted, a hairline
// and label at each week or month, a dotted Today line, and (when asked) one hit column per day
// so a day can be hovered and picked. Marks drawn after it sit on top and keep their own events.

export interface DayBandProps {
  from: string;
  to: string;
  /** Today in Kenya. No line when it is outside the range. */
  today: string;
  x0: number;
  x1: number;
  /** Top and bottom of the plot. */
  y0: number;
  y1: number;
  labels: 'weeks' | 'months' | 'ends';
  /** Hovering a day's column (null on leaving the band). Turns the day columns on. */
  onDayHover?: (iso: string | null) => void;
  /** Clicking a day's column. Turns the day columns on. */
  onDayPick?: (iso: string) => void;
  hotDay?: string | null;
  pickedDay?: string | null;
  /** Baseline of the tick labels; default 16 below the plot. */
  labelY?: number;
  /** Baseline of the "Today" label; default 7 above the plot. Null hides the label (the line stays). */
  todayY?: number | null;
  /** Clicking a tick label (a Monday, or the 1st of a month) picks it. */
  onTickPick?: (iso: string) => void;
  hotTick?: string | null;
  pickedTick?: string | null;
  /** Leave the Today line out of the backdrop, to draw it over the marks with <TodayLine>. */
  todayOver?: boolean;
}

export function DayBand({
  from, to, today, x0, x1, y0, y1, labels, onDayHover, onDayPick, hotDay, pickedDay, labelY, todayY, onTickPick, hotTick, pickedTick, todayOver,
}: DayBandProps) {
  const s = dayScale(from, to, x0, x1);
  const days = daysIn(from, to);
  const ticks = bandTicks(from, to, x0, x1, labels);
  const ly = labelY ?? y1 + 16;
  const columns = !!(onDayHover || onDayPick);

  // Weekends as runs (Saturday and Sunday together), only where a day is wide enough to tint.
  const weekends: { x: number; w: number }[] = [];
  if (s.w >= 3) {
    for (const d of days) {
      if (!isWeekend(d)) continue;
      const last = weekends[weekends.length - 1];
      const x = s.x(d);
      if (last && Math.abs(last.x + last.w - x) < 0.5) last.w += s.w;
      else weekends.push({ x, w: s.w });
    }
  }

  const dayAt = (e: { target: EventTarget | null }) => (e.target instanceof Element ? e.target.closest('[data-day]')?.getAttribute('data-day') : null) ?? null;
  const tickAt = (e: { target: EventTarget | null }) => (e.target instanceof Element ? e.target.closest('[data-tick]')?.getAttribute('data-tick') : null) ?? null;

  return (
    <g className="day-band">
      {weekends.map((w) => <rect key={w.x} className="db-weekend" x={w.x} y={y0} width={w.w} height={Math.max(0, y1 - y0)} />)}
      {[hotDay, pickedDay].map((d, i) => d && d >= from && d <= to
        ? <rect key={i} className={i ? 'db-picked' : 'db-hot'} x={s.x(d)} y={y0} width={Math.max(1, s.w)} height={Math.max(0, y1 - y0)} rx={Math.min(4, s.w / 2)} />
        : null)}
      {labels !== 'ends' && ticks.map((t) => <line key={t.iso} className="db-grid" x1={t.x} x2={t.x} y1={y0} y2={y1} />)}

      {columns && (
        <g
          className="db-columns"
          onPointerMove={(e) => {
            e.stopPropagation();
            const d = dayAt(e);
            if (d !== (hotDay ?? null)) onDayHover?.(d);
          }}
          onPointerLeave={() => onDayHover?.(null)}
          onClick={(e) => {
            const d = dayAt(e);
            if (!d) return;
            e.stopPropagation();
            onDayPick?.(d);
          }}
        >
          {days.map((d) => <rect key={d} data-day={d} className="db-hit" x={s.x(d)} y={y0} width={Math.max(1, s.w)} height={Math.max(0, y1 - y0)} />)}
        </g>
      )}

      <g
        className={onTickPick ? 'db-ticks db-ticks-pick' : 'db-ticks'}
        onClick={onTickPick ? (e) => {
          const t = tickAt(e);
          if (!t) return;
          e.stopPropagation();
          onTickPick(t);
        } : undefined}
      >
        {ticks.map((t) => {
          const on = t.iso === pickedTick || t.iso === hotTick;
          return (
            <g key={t.iso} data-tick={onTickPick ? t.iso : undefined} data-on={on ? '' : undefined}>
              {onTickPick && <rect className="db-tick-hit" x={t.anchor === 'end' ? t.x - 64 : t.x - 2} y={ly - 13} width={64} height={20} rx={6} />}
              <text className="db-tick" x={t.anchor === 'start' ? t.x + 3 : t.x} y={ly} textAnchor={t.anchor}>{t.label}</text>
            </g>
          );
        })}
      </g>

      {!todayOver && <TodayLine from={from} to={to} today={today} x0={x0} x1={x1} y0={y0} y1={y1} todayY={todayY} />}
    </g>
  );
}

/** The dotted Today line, at the middle of today's column, with its label above the plot. */
export function TodayLine({ from, to, today, x0, x1, y0, y1, todayY }: Pick<DayBandProps, 'from' | 'to' | 'today' | 'x0' | 'x1' | 'y0' | 'y1' | 'todayY'>) {
  if (today < from || today > to) return null;
  const s = dayScale(from, to, x0, x1);
  const ty = todayY === undefined ? y0 - 7 : todayY;
  const xT = s.x(today) + s.w / 2;
  const anchor = xT + 18 > x1 ? 'end' : xT - 18 < x0 ? 'start' : 'middle';
  return (
    <g className="db-today-mark" aria-hidden>
      <line className="db-today" x1={xT} x2={xT} y1={ty === null ? y0 : y0 - 2} y2={y1} />
      {ty !== null && <text className="db-today-label" x={xT} y={ty} textAnchor={anchor}>Today</text>}
    </g>
  );
}
