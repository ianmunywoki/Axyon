'use client';

import { useState } from 'react';
import type { Linked, Pick } from '@/lib/linked';
import { formatDate, formatMoney } from '@/lib/money';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { barPath, fitText, markAt, plural, textWidth, VizKeys, wholeKes } from '@/lib/viz/format';
import {
  elapsedShare, hasLateTasks, isLate, isOver, lateTasksText, paceLabel, paceLayout, paceOrder, paceTotals, type PcProject, type PcTask, projectMatches, usedShare,
} from '@/lib/viz/pace';
import { keyOf, parseKey } from '@/lib/viz/pick';
import { CountTo } from './CountTo';
import { DayBand, TodayLine } from './DayBand';
import { type ReadoutAction, VizFrame } from './VizFrame';
import '@/app/viz-projects.css';

// Pace: one row per project on a shared calendar. The pale track is the plan (thicker for a bigger
// budget); the solid fill is the share of the budget used. Past the Today line, spending is ahead
// of time. Red fill: over budget. A red tail to Today: past its end date and still open.

const NARROW = 720;
const d = (ms: number) => ({ '--d': `${ms}ms` }) as React.CSSProperties;
const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');
const short = (iso: string) => formatDate(iso).replace(/ \d{4}$/, '');
export const OVER_PICK: Pick = { kind: 'state', id: 'over', label: 'Over budget' };
export const LATE_PICK: Pick = { kind: 'state', id: 'late', label: 'With late tasks' };
const KINDS = ['project', 'state', 'person'];

export function Pace({ projects, tasks, today, linked, onPick, base, tableProjects }: {
  /** Every project from GET /projects. Cancelled ones are counted, not drawn. */
  projects: PcProject[];
  /** Open tasks, for "person" picks from Load. */
  tasks: PcTask[];
  today: string;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  /** `/c/<id>/projects` */
  base: string;
  /** The table's rows (after any pick), for the total line. */
  tableProjects: PcProject[];
}) {
  const [box, measured] = useWidth<HTMLDivElement>(0);
  const W = measured;
  const narrow = W > 0 && W < NARROW;
  const [expanded, setExpanded] = useState(false);
  const { hover, setHover, pick } = linked;
  const ownPick = pick && KINDS.includes(pick.kind) ? pick : null;
  const hk = parseKey(hover);
  const key = hk && KINDS.includes(hk.kind) ? hk : ownPick ? { kind: ownPick.kind, id: ownPick.id } : null;
  const order = paceOrder(projects, today);
  const lit = (p: PcProject) => !!key && projectMatches(key, p, tasks);
  const dimming = !!key && order.some(lit);
  const over = projects.filter(isOver);
  const lateTasks = projects.filter(hasLateTasks);
  const entrance = useEntrance('projects', order.map((p) => p.id));

  const activate = (id: string) => {
    const k = parseKey(id);
    if (!k) return;
    if (k.kind === 'more') return setExpanded(true);
    if (k.kind === 'fewer') return setExpanded(false);
    const p = projects.find((x) => x.id === k.id);
    if (k.kind === 'project' && p) onPick({ kind: 'project', id: p.id, label: p.name });
  };

  // ------------------------------------------------------------ readout
  const projectReadout = (p: PcProject, lead = false) => {
    const used = usedShare(p);
    const when = p.endDate ? (isLate(p, today) ? `was due to end ${short(p.endDate)}` : `ends ${short(p.endDate)}`) : 'no end date';
    const money = p.budget ? `${fig(p.timeValue)} of ${wholeKes(p.budget)} used` : `${Math.round(p.hours * 10) / 10} h logged, no budget`;
    const title = lead
      ? isOver(p) ? `${p.name} is over budget by ${fig(p.timeValue - p.budget!)}`
        : used !== null && elapsedShare(p, today) !== null && used > elapsedShare(p, today)! ? `${p.name} is spending ahead of time`
        : `${p.name} · ${p.clientName ?? 'Internal'}`
      : `${p.name} · ${p.clientName ?? 'Internal'}`;
    const detail = [money, when, lateTasksText(p), p.someTimeUnrated ? 'some time has no rate, so it is not counted' : ''].filter(Boolean).join(' · ');
    const action: ReadoutAction = isOver(p) ? { label: 'See the time', href: `${base}/${p.id}#time-h` } : { label: 'Open project', href: `${base}/${p.id}` };
    return { title, detail, action };
  };
  const stateReadout = (id: string) => {
    const list = id === 'over' ? over : lateTasks;
    const picked = ownPick?.kind === 'state' && ownPick.id === id;
    return {
      title: id === 'over'
        ? `${plural(list.length, 'project is', 'projects are')} over budget`
        : `${plural(list.length, 'project has', 'projects have')} late tasks`,
      detail: list.slice(0, 3).map((p) => p.name).join(', ') + (list.length > 3 ? ` and ${list.length - 3} more` : ''),
      action: picked ? { label: 'Show every project', onClick: () => onPick(null) } : { label: 'Show only these', onClick: () => onPick(id === 'over' ? OVER_PICK : LATE_PICK) },
    };
  };
  const readoutFor = (k: { kind: string; id: string } | null) => {
    if (!k) return null;
    if (k.kind === 'project') {
      const p = projects.find((x) => x.id === k.id);
      return p ? projectReadout(p) : null;
    }
    if (k.kind === 'state') return stateReadout(k.id);
    return null;
  };
  const readout = readoutFor(hk && KINDS.includes(hk.kind) ? hk : null) ?? readoutFor(ownPick) ?? (order[0]
    ? projectReadout(order[0], true)
    : { title: 'Every project is cancelled', detail: undefined, action: null });

  // ------------------------------------------------------------ total line
  const t = paceTotals(tableProjects);
  const total = (
    <>
      {t.drawn === t.underWay
        ? <><CountTo value={t.underWay} /> {t.underWay === 1 ? 'project' : 'projects'} under way</>
        : <><CountTo value={t.drawn} /> {t.drawn === 1 ? 'project' : 'projects'}, <CountTo value={t.underWay} /> under way</>}
      {' · '}<CountTo value={t.budgeted} format={fig} step={100} /> budgeted · <CountTo value={t.used} format={fig} step={100} /> used
      {t.cancelled > 0 && <> ({plural(t.cancelled, 'cancelled')} not drawn)</>}
    </>
  );
  const asidePick = (p: Pick, n: number, text: string) => (
    <button type="button" className="viz-aside-pick" aria-pressed={ownPick?.kind === p.kind && ownPick.id === p.id}
      onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(keyOf(p.kind, p.id)); }} onPointerLeave={() => setHover(null)}
      onClick={() => onPick(p)}>{n} {text}</button>
  );
  const aside = over.length || lateTasks.length ? (
    <span className="pc-aside">
      {over.length > 0 && asidePick(OVER_PICK, over.length, 'over budget')}
      {lateTasks.length > 0 && asidePick(LATE_PICK, lateTasks.length, 'with late tasks')}
    </span>
  ) : undefined;
  const sentence = `Each project's plan from start to end with the share of budget used. ${plural(over.length, 'is', 'are')} over budget, ${lateTasks.length} ${lateTasks.length === 1 ? 'has' : 'have'} late tasks.`;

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

  let chart: React.ReactNode = null;
  let keys: { id: string; text: string; pressed?: boolean }[] = [];
  if (W > 0 && !narrow) {
    const L = paceLayout(projects, today, W, expanded);
    keys = [
      ...L.rows.map((r) => ({ id: keyOf('project', r.project.id), text: `${r.project.name}: ${paceLabel(r.project, today)}${lateTasksText(r.project) ? `, ${lateTasksText(r.project)}` : ''}`, pressed: ownPick?.kind === 'project' && ownPick.id === r.project.id })),
      ...(L.more && !L.more.collapse ? [{ id: 'more:', text: `Show ${plural(L.more.hidden, 'more project')}` }] : []),
      ...(L.more?.collapse ? [{ id: 'fewer:', text: 'Show the first ten only' }] : []),
    ];
    const bandBottom = L.noDatesY ?? L.plotBottom;
    chart = (
      <svg className="viz-svg pc-svg" width={W} height={L.height} viewBox={`0 0 ${W} ${L.height}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined} {...svgEvents}>
        <DayBand from={L.from} to={L.to} today={today} x0={L.x0} x1={L.x1} y0={L.plotTop} y1={bandBottom} labels="months" labelY={L.plotBottom + 16} todayOver />
        {L.noDatesY !== null && <text className="pc-group" x={L.x0} y={L.noDatesY + 15}>No dates</text>}
        {L.rows.map((r, i) => {
          const p = r.project;
          const id = keyOf('project', p.id);
          const on = lit(p);
          const picked = ownPick?.kind === 'project' && ownPick.id === p.id;
          const y = r.cy - r.thick / 2;
          const rad = Math.min(4, r.thick / 2);
          const enter = entrance.enter(p.id);
          const trackCls = p.status === 'planned' ? 'pc-track pc-planned' : p.status === 'on_hold' ? 'pc-track pc-hold' : 'pc-track';
          const burnCls = isOver(p) ? 'pc-burn viz-late' : p.status === 'done' ? 'pc-burn pc-done' : 'pc-burn';
          return (
            <g key={p.id} className="viz-mark pc-row" data-id={id} data-hot={on ? '' : undefined} data-picked={picked ? '' : undefined}>
              <rect className="pc-hit" x={0} y={r.y + 1} width={W} height={(r.cy - r.y) * 2 - 2} rx={8} />
              <path className={`${trackCls}${enter ? ' viz-enter-x' : ''}`} d={barPath(r.trackX, y, r.trackW, r.thick, rad, rad)} style={d(Math.min(i, 12) * 18)} />
              {r.burnW > 0.5 && (
                <path className={`${burnCls} viz-change${enter ? ' viz-enter-x' : ''}`} d={barPath(r.trackX, y, r.burnW, r.thick, rad, r.burnW >= r.trackW - 0.5 ? rad : 0)} style={d(200 + Math.min(i, 12) * 18)} />
              )}
              {r.late && <line className={`pc-late viz-late${enter ? ' viz-enter-x' : ''}`} x1={r.late.x} x2={r.late.x + r.late.w} y1={r.cy} y2={r.cy} style={d(400 + Math.min(i, 12) * 18)} />}
            </g>
          );
        })}
        <TodayLine from={L.from} to={L.to} today={today} x0={L.x0} x1={L.x1} y0={L.plotTop} y1={bandBottom} />
        {/* Labels last, with a halo, so the Today line never runs through the words. */}
        {L.rows.map((r, i) => {
          const p = r.project;
          const enter = entrance.enter(p.id);
          return (
            <g key={p.id} className="viz-mark pc-label-g" data-id={keyOf('project', p.id)} data-hot={lit(p) ? '' : undefined}>
              <text className={`pc-label pc-halo${enter ? ' viz-enter-fade' : ''}`} x={r.labelX} y={r.cy + 4} style={d(140 + Math.min(i, 12) * 18)}>
                {r.name && <tspan className="pc-name">{r.name}</tspan>}
                {r.rest && <tspan>{r.rest}</tspan>}
                {r.lateText && <tspan className="pc-late-text"> · {r.lateText}</tspan>}
              </text>
            </g>
          );
        })}
        {L.more && (
          <g className="pc-more" data-act={L.more.collapse ? 'fewer' : 'more'}>
            <rect className="pc-hit" x={0} y={L.more.y + 1} width={W} height={26} rx={8} />
            <text x={L.x0 + 4} y={L.more.y + 18}>{L.more.collapse ? 'Show the first ten only' : `+ ${plural(L.more.hidden, 'more project')}`}</text>
          </g>
        )}
      </svg>
    );
  } else if (narrow) {
    // Below 720: no shared calendar. A short track per project with the share used, and a notch for
    // how much of its time has gone, so the pace still reads.
    const rows = expanded || order.length <= 11 ? order : order.slice(0, 10);
    const RH = 48;
    const h = rows.length * RH + (order.length > 11 ? 28 : 0) + 4;
    keys = rows.map((p) => ({ id: keyOf('project', p.id), text: `${p.name}: ${paceLabel(p, today)}`, pressed: ownPick?.kind === 'project' && ownPick.id === p.id }));
    chart = (
      <svg className="viz-svg pc-svg" width={W} height={h} viewBox={`0 0 ${W} ${h}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined} {...svgEvents}>
        {rows.map((p, i) => {
          const y = i * RH;
          const used = usedShare(p);
          const gone = elapsedShare(p, today);
          const tw = W - 4;
          const bw = used === null ? 0 : Math.min(1, used) * tw;
          const right = [used === null ? 'no budget' : `${Math.round(used * 100)}% used`, gone === null ? 'no dates' : `${Math.round(gone * 100)}% of time gone`].join(' · ');
          const rightFit = textWidth(right, 12) <= W * 0.55 ? right : used === null ? 'no budget' : `${Math.round(used * 100)}%`;
          const name = fitText(p.name, W - textWidth(rightFit, 12) - 14, 12, 600) ?? '';
          const on = lit(p);
          return (
            <g key={p.id} className="viz-mark pc-row" data-id={keyOf('project', p.id)} data-hot={on ? '' : undefined} data-picked={ownPick?.kind === 'project' && ownPick.id === p.id ? '' : undefined}>
              <rect className="pc-hit" x={0} y={y} width={W} height={RH - 4} rx={8} />
              <text className="pc-label" x={2} y={y + 16}><tspan className="pc-name">{name}</tspan></text>
              <text className={`pc-label${isOver(p) ? ' pc-late-text' : ''}`} x={W - 2} y={y + 16} textAnchor="end">{rightFit}</text>
              <path className={p.status === 'planned' ? 'pc-track pc-planned' : 'pc-track'} d={barPath(2, y + 26, tw, 6, 3, 3)} />
              {bw > 0.5 && <path className={isOver(p) ? 'pc-burn viz-late' : p.status === 'done' ? 'pc-burn pc-done' : 'pc-burn'} d={barPath(2, y + 26, bw, 6, 3, bw >= tw - 0.5 ? 3 : 0)} />}
              {gone !== null && <rect className="pc-notch" x={2 + gone * tw - 1} y={y + 22} width={2} height={14} />}
            </g>
          );
        })}
        {order.length > 11 && (
          <g className="pc-more" data-act={expanded ? 'fewer' : 'more'}>
            <rect className="pc-hit" x={0} y={rows.length * RH} width={W} height={26} rx={8} />
            <text x={2} y={rows.length * RH + 17}>{expanded ? 'Show the first ten only' : `+ ${plural(order.length - 10, 'more project')}`}</text>
          </g>
        )}
      </svg>
    );
  }

  return (
    <VizFrame label="Projects: plan, time gone and budget used" total={<span>{total}</span>} aside={aside} readout={readout}>
      <div ref={box} className="pc-box" style={W === 0 ? { minHeight: 200 } : undefined}>{chart}</div>
      {order.length > 0 && (
        <p className="pc-key small muted">
          {narrow ? 'Solid is budget used. The dark notch is how much of the time has gone.' : 'Solid is budget used. Past the Today line, spending is ahead of time.'}
        </p>
      )}
      <VizKeys label="Projects, most behind first" items={keys} onHover={(id) => setHover(id && !id.startsWith('more:') && !id.startsWith('fewer:') ? id : null)} onActivate={activate} />
    </VizFrame>
  );
}
