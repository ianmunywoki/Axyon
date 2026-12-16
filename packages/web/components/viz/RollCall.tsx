'use client';

import { useRef, useState } from 'react';
import { Mark } from '@/components/PeopleTabs';
import type { Linked, Pick } from '@/lib/linked';
import { useRoving } from '@/lib/roving';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { barPath, fitText, markAt, plural, textWidth, VizKeys } from '@/lib/viz/format';
import { keyOf, parseKey } from '@/lib/viz/pick';
import {
  awayOn, divisionKey, drawnLeave, leaveWords, nameList, onTeam, othersAway, type RcBar, type RcEmployee, type RcLeave, rcDivisions,
  rcMatchesEmployee, rcMatchesLeave, rollCallKeys, rollCallLayout, rollCallTotals, rollCallWeeks, RC_SHIFT_WEEKS, weekName, whenThisWeek,
} from '@/lib/viz/rollCall';
import { addDays, dateSpan, dayName, mondayOf, shortDate } from '@/lib/viz/time';
import { CountTo } from './CountTo';
import { DayBand, TodayLine } from './DayBand';
import { type ReadoutAction, VizFrame } from './VizFrame';
import '@/app/viz-people.css';

// Roll Call: who is away over six weeks, by division, and what is waiting for an answer.
// On People the rows of the table are employees; on Leave (mode "leave") they are requests.
// It carries no pay data at all, so anyone who may see people (hr:view) sees all of it.

const NARROW = 720;
const d = (ms: number) => ({ '--d': `${ms}ms` }) as React.CSSProperties;

export function RollCall({ mode, employees, leave, from, to, today, shift, onShift, linked, onPick, base, canDecide, tableEmployees, tableLeave }: {
  mode: 'people' | 'leave';
  /** Everyone on the employees list (those who have left are not drawn). */
  employees: RcEmployee[];
  /** Leave touching the window, from GET /people/leave?from&to. Undefined while loading. */
  leave: RcLeave[] | undefined;
  from: string;
  to: string;
  today: string;
  /** Weeks moved from this week (0 = this week). */
  shift: number;
  onShift: (weeks: number) => void;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  /** `/c/<id>/people` */
  base: string;
  /** May approve or decline leave (hr:approve). */
  canDecide: boolean;
  /** People mode: the table's rows (after any pick), for the total line. */
  tableEmployees?: RcEmployee[];
  /** Leave mode: the table's rows (after any pick), for the total line. */
  tableLeave?: RcLeave[];
}) {
  const [box, measured] = useWidth<HTMLDivElement>(0);
  const W = measured;
  const narrow = W > 0 && W < NARROW;
  const { hover, setHover, pick } = linked;
  const people = onTeam(employees);
  const all = leave ?? [];
  const drawn = drawnLeave(all, from, to).filter((l) => people.some((e) => e.id === l.employeeId));
  const kinds = mode === 'people' ? ['employee', 'division', 'day', 'week', 'leave', 'pin'] : ['leave', 'employee', 'week', 'pin'];
  const ownPick = pick && kinds.includes(pick.kind) ? pick : null;

  const [expanded, setExpanded] = useState(false);

  const layout = W > 0 && !narrow ? rollCallLayout({ employees, leave: all, from, to, x1: W - 2, expanded }) : null;
  const entrance = useEntrance(from, leave ? [...drawn.map((l) => `leave:${l.id}`), ...(layout?.pins.map((p) => `pin:${p.id}`) ?? [])] : null);

  // Bars drawn earlier in this window that have since gone (declined, withdrawn): they fade out where they were.
  const ghosts = useRef<{ from: string; bars: Map<string, RcBar> }>({ from, bars: new Map() });
  if (ghosts.current.from !== from) ghosts.current = { from, bars: new Map() };
  const gone: RcBar[] = [];
  if (layout) {
    const now = new Set(layout.bars.map((b) => b.leave.id));
    for (const [id, b] of ghosts.current.bars) if (!now.has(id)) gone.push(b);
    for (const b of layout.bars) ghosts.current.bars.set(b.leave.id, b);
  }

  // ------------------------------------------------------------ what is lit
  const hk = parseKey(hover);
  const key = hk && kinds.includes(hk.kind) ? hk : ownPick ? { kind: ownPick.kind, id: ownPick.id } : null;
  const leaveOf = (id: string) => drawn.find((l) => l.id === id) ?? all.find((l) => l.id === id) ?? tableLeave?.find((l) => l.id === id);
  const barLit = (l: RcLeave) => {
    if (!key) return false;
    if (key.kind === 'pin') return key.id.endsWith(`:${l.employeeId}`);
    if (key.kind === 'division') return people.some((e) => e.id === l.employeeId && divisionKey(e) === key.id);
    return rcMatchesLeave(key, l);
  };
  const personLit = (e: RcEmployee) => {
    if (!key) return false;
    if (key.kind === 'pin') return key.id.endsWith(`:${e.id}`);
    return rcMatchesEmployee(key, e, drawn);
  };
  const dimming = !!key && (drawn.some(barLit) || people.some(personLit));

  // ------------------------------------------------------------ picking
  const activate = (id: string) => {
    const k = parseKey(id);
    if (!k) return;
    if (k.kind === 'more') return setExpanded(true);
    if (k.kind === 'fewer') return setExpanded(false);
    const named = (eid: string) => people.find((e) => e.id === eid)?.name ?? '';
    if (k.kind === 'leave') {
      const l = leaveOf(k.id);
      if (!l) return;
      return mode === 'leave'
        ? onPick({ kind: 'leave', id: l.id, label: `${l.employee}, ${dateSpan(l.startDate, l.endDate)}` })
        : onPick({ kind: 'employee', id: l.employeeId, label: l.employee });
    }
    if (k.kind === 'pin') {
      const eid = k.id.slice(k.id.indexOf(':') + 1);
      return onPick({ kind: 'employee', id: eid, label: named(eid) });
    }
    if (k.kind === 'employee') return onPick({ kind: 'employee', id: k.id, label: named(k.id) });
    if (k.kind === 'division' && mode === 'people') return onPick({ kind: 'division', id: k.id, label: k.id === 'none' ? 'No division' : k.id });
    if (k.kind === 'day' && mode === 'people') return onPick({ kind: 'day', id: k.id, label: `Away on ${shortDate(k.id)}` });
    if (k.kind === 'week') return onPick({ kind: 'week', id: k.id, label: weekName(k.id, today) });
  };

  // ------------------------------------------------------------ readout
  const decideAction = (l: RcLeave): ReadoutAction | null => {
    if (l.status === 'pending' && canDecide && l.canDecide !== false) {
      return mode === 'leave'
        ? { label: 'Decide', onClick: () => onPick({ kind: 'leave', id: l.id, label: `${l.employee}, ${dateSpan(l.startDate, l.endDate)}` }) }
        : { label: 'Decide', href: `${base}/leave?pick=leave:${l.id}` };
    }
    return { label: 'Open record', href: `${base}/${l.employeeId}` };
  };
  const barReadout = (l: RcLeave) => {
    // Who else is away is known only inside the six weeks loaded.
    const inside = l.startDate >= from && l.endDate <= to;
    const others = othersAway(l, all);
    return {
      title: `${l.employee} · ${l.typeName} · ${dateSpan(l.startDate, l.endDate)}`,
      detail: [
        plural(l.days, 'day'),
        l.status === 'pending' ? 'waiting' : l.status === 'approved' ? 'approved' : l.status === 'declined' ? 'declined' : 'withdrawn',
        !inside && !(l.startDate <= to && l.endDate >= from) ? 'outside these six weeks'
          : others.length ? `${plural(others.length, 'other')} away then: ${nameList(others)}`
          : inside ? 'nobody else away then' : '',
      ].filter(Boolean).join(' · '),
      action: decideAction(l),
    };
  };
  const waitingAll = drawn.filter((l) => l.status === 'pending');
  const idleReadout = () => {
    const away = drawn.filter((l) => l.status === 'approved' && l.startDate <= addDays(mondayOf(today), 6) && l.endDate >= mondayOf(today));
    const decide: ReadoutAction | null = waitingAll.some((l) => l.canDecide !== false) && canDecide && mode === 'people' ? { label: 'Decide leave', href: `${base}/leave` } : null;
    const next = drawn.filter((l) => l.startDate > addDays(mondayOf(today), 6)).sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
    const nextText = next ? `Next: ${next.employee}, ${dateSpan(next.startDate, next.endDate)}${next.status === 'pending' ? ' (waiting)' : ''}` : undefined;
    if (shift !== 0) {
      return {
        title: `${shortDate(from)} to ${shortDate(to)}: ${drawn.length ? `${plural(new Set(drawn.map((l) => l.employeeId)).size, 'person has', 'people have')} leave` : 'nobody has leave'}`,
        detail: waitingAll.length ? `${plural(waitingAll.length, 'request')} waiting for an answer` : undefined,
        action: decide,
      };
    }
    if (!away.length) return { title: 'Nobody is away this week.', detail: nextText, action: decide };
    const title = away.length === 1
      ? `This week: ${away[0]!.employee} is away ${whenThisWeek(away[0]!, today)}.`
      : `This week: ${nameList([...new Set(away.map((l) => l.employee))])} are away.`;
    return { title, detail: nextText, action: decide };
  };
  const dayReadout = (iso: string) => {
    const off = awayOn(drawn, iso);
    const asking = drawn.filter((l) => l.status === 'pending' && l.startDate <= iso && l.endDate >= iso);
    return {
      title: `${dayName(iso)} ${shortDate(iso)} · ${off.length ? `${off.length} away` : 'nobody away'}`,
      detail: [off.length ? nameList(off.map((l) => l.employee)) : '', asking.length ? `waiting: ${nameList(asking.map((l) => l.employee))}` : ''].filter(Boolean).join(' · ') || undefined,
      action: mode === 'people' ? { label: 'Show them', onClick: () => onPick({ kind: 'day', id: iso, label: `Away on ${shortDate(iso)}` }) } : null,
    };
  };
  const weekReadout = (monday: string) => {
    const sunday = addDays(monday, 6);
    const inWeek = drawn.filter((l) => l.startDate <= sunday && l.endDate >= monday);
    const off = [...new Set(inWeek.filter((l) => l.status === 'approved').map((l) => l.employee))];
    const asking = [...new Set(inWeek.filter((l) => l.status === 'pending').map((l) => l.employee))];
    return {
      title: `${weekName(monday, today)} · ${off.length ? `${off.length} away` : 'nobody away'}`,
      detail: [off.length ? nameList(off) : '', asking.length ? `waiting: ${nameList(asking)}` : ''].filter(Boolean).join(' · ') || undefined,
      action: { label: 'Show that week', onClick: () => onPick({ kind: 'week', id: monday, label: weekName(monday, today) }) },
    };
  };
  const readoutFor = (k: { kind: string; id: string }) => {
    if (k.kind === 'leave') {
      const l = leaveOf(k.id);
      if (l) return barReadout(l);
    }
    if (k.kind === 'employee') {
      const e = people.find((x) => x.id === k.id);
      const first = drawn.filter((l) => l.employeeId === k.id).sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
      if (first) return barReadout(first);
      if (e) return { title: `${e.name} · ${e.division ?? 'No division'}`, detail: 'No leave in these six weeks', action: { label: 'Open record', href: `${base}/${e.id}` } };
    }
    if (k.kind === 'pin') {
      const eid = k.id.slice(k.id.indexOf(':') + 1);
      const e = people.find((x) => x.id === eid);
      if (e) {
        const ends = k.id.startsWith('ends:');
        return {
          title: `${e.name} · ${ends ? `contract ends ${shortDate(e.endDate!)}` : `starts ${shortDate(e.startDate)}`}`,
          detail: e.division ?? 'No division',
          action: { label: 'Open record', href: `${base}/${e.id}` },
        };
      }
    }
    if (k.kind === 'division') {
      const div = rcDivisions(people).find((x) => x.key === k.id);
      if (div) {
        const away = new Set(drawn.filter((l) => div.people.some((e) => e.id === l.employeeId)).map((l) => l.employeeId)).size;
        return {
          title: `${div.name} · ${plural(div.people.length, 'person', 'people')}`,
          detail: away ? `${away} with leave in these six weeks` : 'Nobody away in these six weeks',
          action: { label: 'Show them', onClick: () => onPick({ kind: 'division', id: div.key, label: div.name }) },
        };
      }
    }
    if (k.kind === 'day') return dayReadout(k.id);
    if (k.kind === 'week') return weekReadout(k.id);
    return null;
  };
  const readout = (hk && kinds.includes(hk.kind) ? readoutFor(hk) : null) ?? (ownPick ? readoutFor(ownPick) : null) ?? idleReadout();

  // ------------------------------------------------------------ totals
  const totalLine = (() => {
    if (mode === 'people') {
      const t = rollCallTotals(tableEmployees ?? people, all, today);
      return (
        <>
          <CountTo value={t.people} /> {t.people === 1 ? 'person' : 'people'} in <CountTo value={t.divisions} /> {t.divisions === 1 ? 'division' : 'divisions'}
          {' · '}<CountTo value={t.awayThisWeek} /> away this week
          {t.waiting > 0 && <>{' · '}<CountTo value={t.waiting} /> {t.waiting === 1 ? 'request' : 'requests'} waiting</>}
        </>
      );
    }
    const rows = tableLeave ?? [];
    const ids = new Set(drawn.map((l) => l.id));
    const here = rows.filter((l) => ids.has(l.id)).length;
    const waiting = rows.filter((l) => l.status === 'pending').length;
    return (
      <>
        <CountTo value={here} /> {here === 1 ? 'request' : 'requests'} in these six weeks{rows.length !== here && <>, of <CountTo value={rows.length} /></>}
        {waiting > 0 && <>{' · '}<CountTo value={waiting} /> waiting</>}
      </>
    );
  })();
  const sentence = (() => {
    const t = rollCallTotals(people, all, today);
    return `Leave over six weeks from ${shortDate(from)}: ${plural(t.awayThisWeek, 'person', 'people')} away this week, ${plural(t.waiting, 'request')} waiting.`;
  })();

  const aside = (
    <span className="rc-shift">
      <button type="button" className="viz-aside-pick" onClick={() => onShift(shift - RC_SHIFT_WEEKS)}>Earlier</button>
      {shift !== 0 && <button type="button" className="viz-aside-pick" onClick={() => onShift(0)}>This week</button>}
      <button type="button" className="viz-aside-pick" onClick={() => onShift(shift + RC_SHIFT_WEEKS)}>Later</button>
    </span>
  );

  // ------------------------------------------------------------ keyboard
  const keys = layout
    ? [
        ...rollCallKeys(layout, (b) => leaveWords(b.leave)).map((k) => ({
          ...k,
          pressed: !!ownPick && ((k.id.startsWith('leave:') && (mode === 'leave' ? ownPick.kind === 'leave' && `leave:${ownPick.id}` === k.id : ownPick.kind === 'employee' && leaveOf(k.id.slice(6))?.employeeId === ownPick.id))),
        })),
        ...(layout.hidden > 0 ? [{ id: 'more:', text: `Show ${plural(layout.hidden, 'more person', 'more people')}` }] : []),
        ...(expanded && !layout.hidden && people.length > 14 ? [{ id: 'fewer:', text: 'Show fewer people' }] : []),
      ]
    : [];

  // ------------------------------------------------------------ drawing
  let chart: React.ReactNode = null;
  if (layout) {
    const L = layout;
    const svgEvents = {
      onPointerMove: (e: React.PointerEvent) => {
        const id = markAt(e);
        if (id !== hover) setHover(id);
      },
      onPointerLeave: () => setHover(null),
      onClick: (e: React.MouseEvent) => {
        const act = markAt(e, 'data-act');
        if (act) return setExpanded(act === 'more');
        const id = markAt(e);
        if (id) activate(id);
      },
    };
    const hotDay = hk?.kind === 'day' ? hk.id : null;
    const pickedDay = ownPick?.kind === 'day' ? ownPick.id : null;
    const hotWeek = hk?.kind === 'week' ? hk.id : null;
    const pickedWeek = ownPick?.kind === 'week' ? ownPick.id : null;
    const plot = (
      <>
        <DayBand
          from={from} to={to} today={today} x0={L.x0} x1={L.x1} y0={L.plotTop} y1={L.plotBottom} labels="weeks" todayOver
          onDayHover={mode === 'people' ? (iso) => setHover(iso ? keyOf('day', iso) : null) : undefined}
          onDayPick={mode === 'people' ? (iso) => activate(keyOf('day', iso)) : undefined}
          hotDay={hotDay} pickedDay={pickedDay}
          onTickPick={(iso) => activate(keyOf('week', iso))} hotTick={hotWeek} pickedTick={pickedWeek}
        />
        {L.counts.map((c) => (
          <text key={c.iso} className="rc-count" x={c.x} y={L.plotTop + 11} textAnchor="middle">{c.n}</text>
        ))}
        {!drawn.length && (
          <text className="rc-empty" x={(L.x0 + L.x1) / 2} y={L.plotTop + 11} textAnchor="middle">
            {shift === 0 ? 'Nobody is away in the next six weeks.' : 'Nobody is away in these six weeks.'}
          </text>
        )}
        {L.rows.map((r) => {
          if (r.kind === 'division') {
            const on = !!key && key.kind === 'division' && key.id === r.key;
            return (
              <g key={`d:${r.key}`} className="viz-mark rc-division" data-id={mode === 'people' ? keyOf('division', r.key) : undefined} data-hot={on ? '' : undefined}>
                <rect className="rc-hit" x={0} y={r.y} width={L.x0 - 6} height={r.h} rx={6} />
                <text x={4} y={r.y + 14}>{fitText(r.label, mode === 'people' && r.collapsed ? L.x1 - 8 : L.x0 - 10, 12) ?? ''}</text>
              </g>
            );
          }
          if (r.kind === 'more') {
            return (
              <g key="more" className="rc-more" data-act="more">
                <rect className="rc-hit" x={0} y={r.y} width={L.x1} height={r.h} rx={6} />
                <text x={4} y={r.y + 16}>{r.label}</text>
              </g>
            );
          }
          const e = r.employee;
          const on = personLit(e);
          return (
            <g key={`p:${e.id}`} className="rc-row" data-hot={on ? '' : undefined}>
              <rect className="rc-band" x={0} y={r.y + 1} width={L.x1} height={r.h - 2} rx={6} />
              <g className="viz-mark rc-name" data-id={keyOf('employee', e.id)} data-hot={on ? '' : undefined}>
                <rect className="rc-hit" x={0} y={r.y} width={L.x0 - 6} height={r.h} rx={6} />
                <text x={4} y={r.cy + 4}>{r.name}</text>
              </g>
            </g>
          );
        })}
        <g className="rc-bars">
          {[...L.bars, ...gone].map((b, i) => {
            const l = b.leave;
            const isGone = !L.bars.includes(b);
            const id = keyOf('leave', l.id);
            const on = !isGone && barLit(l);
            const picked = !!ownPick && (mode === 'leave' ? ownPick.kind === 'leave' && ownPick.id === l.id : ownPick.kind === 'employee' && ownPick.id === l.employeeId);
            const r = Math.min(4, b.h / 2);
            const cls = [
              'viz-mark rc-bar viz-change',
              l.status === 'pending' ? 'viz-waiting' : 'rc-approved',
              entrance.enter(id) && !entrance.swapped ? 'viz-enter-x' : '',
              isGone ? 'viz-gone' : '',
            ].filter(Boolean).join(' ');
            return (
              <path
                key={l.id} className={cls} data-id={isGone ? undefined : id} data-hot={on ? '' : undefined} data-picked={picked ? '' : undefined}
                d={barPath(b.x + 0.5, b.y, b.w - 1, b.h, b.clipL ? 0 : r, b.clipR ? 0 : r)} style={d(Math.min(i, 12) * 18)}
                aria-hidden={isGone || undefined}
              />
            );
          })}
        </g>
        <g className="rc-pins">
          {L.pins.map((p) => {
            const id = keyOf('pin', p.id);
            const on = !!key && (key.kind === 'pin' ? key.id === p.id : rcMatchesEmployee(key, p.employee, drawn));
            const label = p.kind === 'ends' ? 'contract ends' : 'starts';
            const room = L.x1 - p.x - 8 >= textWidth(label, 11);
            const enter = entrance.enter(id) && !entrance.swapped ? 'viz-enter-fade' : '';
            return (
              <g key={p.id} className={`viz-mark rc-pin rc-pin-${p.kind} ${enter}`} data-id={id} data-hot={on ? '' : undefined} style={d(200 + Math.min(L.bars.length, 12) * 18)}>
                <rect className="rc-hit" x={p.x - 8} y={p.cy - 10} width={room ? textWidth(label, 11) + 20 : 16} height={20} rx={6} />
                {p.kind === 'ends'
                  ? <line x1={p.x} x2={p.x} y1={p.cy - 8} y2={p.cy + 8} />
                  : <circle cx={p.x} cy={p.cy} r={3.5} />}
                {room && <text x={p.x + 7} y={p.cy + 4}>{label}</text>}
              </g>
            );
          })}
        </g>
        <TodayLine from={from} to={to} today={today} x0={L.x0} x1={L.x1} y0={L.plotTop} y1={L.plotBottom} />
      </>
    );
    chart = (
      <svg className="viz-svg rc-svg" width={W} height={L.height} viewBox={`0 0 ${W} ${L.height}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined} {...svgEvents}>
        {entrance.swapped ? <g key={from} className="viz-swap">{plot}</g> : plot}
      </svg>
    );
  } else if (narrow) {
    chart = <RollCallNarrow {...{ employees, all, from, to, today, linked, activate, ownPick, swapKey: entrance.swapped ? from : null }} />;
  }

  const divisionsLine = narrow ? rcDivisions(people).map((dv) => `${dv.name} ${dv.people.length}`).join(' · ') : null;

  return (
    <VizFrame label="Who is away over six weeks, by division" total={<span>{totalLine}</span>} aside={aside} readout={readout}>
      {divisionsLine && <p className="rc-divisions small muted">{divisionsLine}</p>}
      <div ref={box} className="rc-box" style={W === 0 ? { minHeight: 200 } : undefined}>{chart}</div>
      {layout && (
        <VizKeys
          label="Leave over six weeks, person by person"
          items={keys}
          onHover={(id) => setHover(id && !id.startsWith('more:') && !id.startsWith('fewer:') ? id : null)}
          onActivate={activate}
        />
      )}
    </VizFrame>
  );
}

/** Below 720 wide: no grid. Six week rows, each a button that picks its week, with names as words. */
function RollCallNarrow({ employees, all, from, to, today, linked, activate, ownPick, swapKey }: {
  employees: RcEmployee[];
  all: RcLeave[];
  from: string;
  to: string;
  today: string;
  linked: Linked;
  activate: (id: string) => void;
  ownPick: Pick | null;
  swapKey: string | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const roving = useRoving(ref);
  const weeks = rollCallWeeks(employees, all, from, to, today);
  const { hover, setHover } = linked;
  return (
    <div ref={ref} key={swapKey ?? undefined} className={`rc-weeks${swapKey ? ' viz-swap' : ''}`} role="group" aria-label="Leave week by week" {...roving}>
      {weeks.map((w, i) => {
        const id = keyOf('week', w.monday);
        const picked = ownPick?.kind === 'week' && ownPick.id === w.monday;
        return (
          <button
            key={w.monday} type="button" className="rc-week viz-enter-fade" style={d(Math.min(i, 12) * 18)}
            aria-pressed={picked} data-hot={hover === id ? '' : undefined}
            onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(id); }} onPointerLeave={() => setHover(null)}
            onFocus={() => setHover(id)} onBlur={() => setHover(null)}
            onClick={() => activate(id)}
          >
            <span className="rc-week-head"><b>{w.label}</b> · {w.away ? `${w.away} away` : 'nobody away'}</span>
            {w.entries.length > 0 && (
              <span className="rc-week-names">
                {w.entries.map((en) => (
                  <span key={en.leave.id} className="rc-week-name">{en.text}{en.waiting && <> <Mark tone="warning">waiting</Mark></>}</span>
                ))}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
