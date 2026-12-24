'use client';

import { useState } from 'react';
import type { Linked, Pick } from '@/lib/linked';
import { formatDate, formatMoney } from '@/lib/money';
import { monthName } from '@/lib/people';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { compactKes, fitText, markAt, plural, VizKeys, wholeKes } from '@/lib/viz/format';
import {
  changeFromBefore, headlineRun, partsText, payStackLayout, PS_GROUP_NAMES, PS_NARROW_RUNS, type PsGroup, type PsRun, runCost, runGroups, runsShown, spreadLabels,
} from '@/lib/viz/payStack';
import { keyOf, parseKey } from '@/lib/viz/pick';
import { CountTo } from './CountTo';
import { VizFrame } from './VizFrame';
import '@/app/viz-people.css';

// Pay Stack: what payroll costs each month and where the money goes. Shown only to people who
// may see payroll (the page checks payroll:view, and the runs come from an endpoint that refuses
// anyone else).

const NARROW = 720;
const d = (ms: number) => ({ '--d': `${ms}ms` }) as React.CSSProperties;
const month = (period: string) => monthName(period).split(' ')[0]!;
const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

export function PayStack({ runs, linked, onPick, runHref }: {
  /** Pay runs as GET /payroll/runs sends them (newest first), each with its `parts`. */
  runs: PsRun[];
  linked: Linked;
  onPick: (p: Pick | null) => void;
  runHref: (id: string) => string;
}) {
  const [box, measured] = useWidth<HTMLDivElement>(0);
  const W = measured;
  const narrow = W > 0 && W < NARROW;
  const { hover, setHover, pick } = linked;
  const [group, setGroup] = useState<PsGroup | null>(null);
  const ownPick = pick?.kind === 'run' ? pick : null;
  const hk = parseKey(hover);
  const hoverRun = hk?.kind === 'run' ? runs.find((r) => r.id === hk.id) : undefined;
  const key = hoverRun ? hoverRun.id : ownPick?.id ?? null;
  const shown = runsShown(runs, narrow ? PS_NARROW_RUNS : undefined);
  const dimming = !!key && shown.some((r) => r.id === key);
  const entrance = useEntrance('runs', shown.map((r) => r.id));

  const pickRun = (id: string) => {
    const r = runs.find((x) => x.id === id);
    if (r) onPick({ kind: 'run', id: r.id, label: monthName(r.period) });
  };

  // ------------------------------------------------------------ readout
  const groupDetail = (r: PsRun, g: PsGroup) => {
    const parts = runGroups(r);
    if (g === 'staff') return `Net pay to ${plural(r.employees, 'person', 'people')}: ${wholeKes(parts.staff)}`;
    if (g === 'taken') return partsText(parts.takenParts) || 'Nothing taken from pay';
    return partsText(parts.employerParts) || 'Nothing added';
  };
  const owing = (r: PsRun) => (r.status === 'approved' && r.stillToPay > 0 ? `${fig(r.stillToPay)} still to pay, taxes due ${formatDate(r.statutoryDue).replace(/ \d{4}$/, '')}` : '');
  const runReadout = (r: PsRun, g: PsGroup | null) => {
    const title = g ? `${monthName(r.period)} · ${PS_GROUP_NAMES[g]}${r.status === 'draft' ? ' · draft' : ''}` : `${monthName(r.period)}${r.status === 'draft' ? ' (draft)' : ''} · ${fig(runCost(r))}`;
    const parts = runGroups(r);
    const detail = g
      ? [groupDetail(r, g), owing(r)].filter(Boolean).join(' · ')
      : [`To staff ${wholeKes(parts.staff)}`, `taken from pay ${wholeKes(parts.taken)}`, `employer adds ${wholeKes(parts.employer)}`, owing(r)].filter(Boolean).join(' · ');
    return { title, detail, action: { label: 'Open pay run', href: runHref(r.id) } };
  };
  const focus = (hoverRun ?? (ownPick ? runs.find((r) => r.id === ownPick.id) : undefined)) ?? headlineRun(runs, null) ?? shown[shown.length - 1]!;
  const readout = runReadout(focus, hoverRun ? group : null);

  // ------------------------------------------------------------ total line
  const head = headlineRun(runs, ownPick?.id ?? null);
  const change = head ? changeFromBefore(runs, head) : null;
  const total = head
    ? <>Payroll cost <CountTo value={runCost(head)} format={(c) => fig(c)} step={100} /> in {month(head.period)}{head.status === 'draft' ? ' (draft)' : ''} · <CountTo value={head.employees} /> {head.employees === 1 ? 'person' : 'people'}</>
    : <>No pay run is approved yet</>;
  const aside = change
    ? <span className="ps-total-aside">{Math.round(Math.abs(change.share) * 100) === 0 ? `The same as ${month(change.period)}` : `${Math.round(Math.abs(change.share) * 100)}% ${change.share > 0 ? 'more' : 'less'} than ${month(change.period)}`}</span>
    : undefined;
  const latestApproved = headlineRun(runs, null);
  const sentence = `Payroll cost by month, split into pay to staff, deductions sent to KRA and funds, and employer costs.${latestApproved ? ` ${month(latestApproved.period)}: ${fig(runCost(latestApproved))}.` : ''}`;

  const keys = [...shown].reverse().map((r) => {
    const g = runGroups(r);
    return {
      id: keyOf('run', r.id),
      text: `${monthName(r.period)}${r.status === 'draft' ? ', draft' : ''}: payroll cost ${fig(runCost(r))}; to staff ${wholeKes(g.staff)}, taken from pay ${wholeKes(g.taken)}, employer adds ${wholeKes(g.employer)}`,
      pressed: ownPick?.id === r.id,
    };
  });

  const events = {
    onPointerMove: (e: React.PointerEvent) => {
      const id = markAt(e);
      if (id !== hover) setHover(id);
      const g = markAt(e, 'data-group') as PsGroup | null;
      if (g !== group) setGroup(g);
    },
    onPointerLeave: () => {
      setHover(null);
      setGroup(null);
    },
    onClick: (e: React.MouseEvent) => {
      const k = parseKey(markAt(e));
      if (k?.kind === 'run') pickRun(k.id);
    },
  };

  let chart: React.ReactNode = null;
  if (W > 0 && !narrow) {
    const L = payStackLayout(runs, W);
    const last = L.columns[L.columns.length - 1]!;
    const lg = runGroups(last.run);
    const segY = (g: PsGroup) => last.segments.find((s) => s.group === g);
    // Top to bottom: employer adds, gross pay (at its tick), taken from pay, to staff. Baselines sit 4px under the middle.
    const items = [
      ...(['employer'] as const).filter((g) => segY(g)).map((g) => ({ key: g, y: segY(g)!.y + segY(g)!.h / 2 + 4, text: PS_GROUP_NAMES[g], fig: wholeKes(lg[g]) })),
      { key: 'gross', y: last.grossY + 4, text: 'Gross', fig: wholeKes(last.run.gross) },
      ...(['taken', 'staff'] as const).filter((g) => segY(g)).map((g) => ({ key: g, y: segY(g)!.y + segY(g)!.h / 2 + 4, text: PS_GROUP_NAMES[g], fig: wholeKes(lg[g]) })),
    ];
    const labelYs = spreadLabels(items.map((i) => i.y), 16, L.plotTop + 22, L.plotBottom + 4);
    const few = L.columns.length <= 3;
    const listX = L.labelX + 186;
    const showList = few && W - listX >= 150;
    chart = (
      <svg className="viz-svg ps-svg" width={W} height={L.height} viewBox={`0 0 ${W} ${L.height}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined} {...events}>
        {L.ticks.map((t) => (
          <g key={t.value}>
            <line className="ps-grid" x1={L.axisW} x2={L.labelX - 6} y1={t.y} y2={t.y} />
            <text className="ps-tick" x={L.axisW - 4} y={t.y + 4} textAnchor="end">{compactKes(t.value)}</text>
          </g>
        ))}
        <line className="ps-grid" x1={L.axisW} x2={L.labelX - 6} y1={L.plotBottom} y2={L.plotBottom} />
        {L.columns.map((c, i) => {
          const id = keyOf('run', c.run.id);
          const on = key === c.run.id;
          const draft = c.run.status === 'draft';
          const enter = entrance.enter(c.run.id);
          const cls = (g: PsGroup) => (g === 'staff' ? 'ps-staff' : g === 'taken' ? 'ps-taken' : 'ps-employer');
          return (
            <g key={c.run.id} className="viz-mark ps-col" data-id={id} data-hot={on ? '' : undefined} data-picked={ownPick?.id === c.run.id ? '' : undefined} data-draft={draft ? '' : undefined}>
              <rect className="ps-hit" x={c.x - 6} y={L.plotTop} width={c.w + 12} height={L.plotBottom - L.plotTop + 40} rx={8} />
              <g className={`ps-fills${enter ? ' viz-enter-y' : ''}`} style={d(i * 18)}>
                {c.segments.filter((s) => s.group !== 'employer').map((s) => (
                  <g key={s.group}>
                    <rect className={`ps-seg ${cls(s.group)}`} data-group={s.group} data-group-hot={on && group === s.group ? '' : undefined} x={c.x} y={s.y} width={c.w} height={Math.max(0.5, s.h)} rx={Math.min(3, s.h / 2)} />
                    {s.hairlines.map((y) => <line key={y} className="ps-hairline" x1={c.x} x2={c.x + c.w} y1={y} y2={y} />)}
                  </g>
                ))}
              </g>
              {c.segments.filter((s) => s.group === 'employer').map((s) => (
                <rect key="employer" className={`ps-seg ps-employer${enter ? ' viz-enter-fade' : ''}`} data-group="employer" data-group-hot={on && group === 'employer' ? '' : undefined}
                  x={c.x + 0.75} y={s.y + 0.75} width={c.w - 1.5} height={Math.max(0.5, s.h - 1.5)} rx={Math.min(3, s.h / 2)} style={d(200 + i * 18)} />
              ))}
              <rect className="ps-draft-outline" x={c.x - 4} y={c.top - 4} width={c.w + 8} height={L.plotBottom - c.top + 8} rx={6} />
              <rect className="ps-col-ring" x={c.x - 3} y={c.top - 3} width={c.w + 6} height={L.plotBottom - c.top + 6} rx={5} />
              <text className="ps-month" x={c.x + c.w / 2} y={L.plotBottom + 17} textAnchor="middle">{c.w < 30 ? month(c.run.period).slice(0, 1) : month(c.run.period).replace(/ \d{4}$/, '')}</text>
              {draft && <text className="ps-month-draft" x={c.x + c.w / 2} y={L.plotBottom + 31} textAnchor="middle">Draft</text>}
            </g>
          );
        })}
        {/* Gross pay on the latest column */}
        <g className="ps-gross" aria-hidden>
          <line x1={last.x + last.w} x2={last.x + last.w + 10} y1={last.grossY} y2={last.grossY} />
        </g>
        {/* Direct labels for the latest column's groups, with gross pay */}
        <g aria-hidden>
          <text className="ps-label-head" x={L.labelX} y={Math.max(L.plotTop + 4, Math.min(...labelYs) - 20)}>{month(last.run.period)}{last.run.status === 'draft' ? ', draft' : ''}</text>
          {items.map((it, k) => {
            const y = labelYs[k]!;
            return (
              <g key={it.key}>
                {(Math.abs(y - it.y) > 3 || it.key === 'gross') && <line className={it.key === 'gross' ? 'ps-gross-lead' : 'ps-leader'} x1={last.x + last.w + (it.key === 'gross' ? 10 : 2)} x2={L.labelX - 3} y1={it.y - 4} y2={y - 4} />}
                <text className={it.key === 'gross' ? 'ps-label ps-label-gross' : 'ps-label'} x={L.labelX} y={y}>{it.text} <tspan className="ps-fig">{it.fig}</tspan></text>
              </g>
            );
          })}
        </g>
        {showList && (
          <g aria-hidden>
            <text className="ps-label-head" x={listX} y={L.plotTop + 4}>Taken from pay</text>
            {lg.takenParts.map((p, k) => <text key={p.label} className="ps-part" x={listX} y={L.plotTop + 22 + k * 15}>{p.label} {wholeKes(p.amount)}</text>)}
            <text className="ps-label-head" x={listX} y={L.plotTop + 30 + lg.takenParts.length * 15}>Employer adds</text>
            {lg.employerParts.map((p, k) => <text key={p.label} className="ps-part" x={listX} y={L.plotTop + 48 + (lg.takenParts.length + k) * 15}>{p.label} {wholeKes(p.amount)}</text>)}
          </g>
        )}
      </svg>
    );
  } else if (narrow) {
    // Below 720: one row per run, newest first, each a three-part bar on a shared scale.
    const rows = [...shown].reverse();
    const max = Math.max(1, ...rows.map((r) => {
      const g = runGroups(r);
      return g.staff + g.taken + g.employer;
    }));
    const RH = 44;
    const barW = W - 4;
    const h = rows.length * RH + 4;
    chart = (
      <svg className="viz-svg ps-svg" width={W} height={h} viewBox={`0 0 ${W} ${h}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined} {...events}>
        {rows.map((r, i) => {
          const g = runGroups(r);
          const y = i * RH;
          const sc = (barW - 4) / max;
          const parts: { group: PsGroup; w: number }[] = [
            { group: 'staff', w: g.staff * sc },
            { group: 'taken', w: g.taken * sc },
            { group: 'employer', w: g.employer * sc },
          ];
          let x = 2;
          const on = key === r.id;
          const draft = r.status === 'draft';
          const right = fig(runCost(r)).replace(/KES\s/, '');
          return (
            <g key={r.id} className="viz-mark ps-col" data-id={keyOf('run', r.id)} data-hot={on ? '' : undefined} data-picked={ownPick?.id === r.id ? '' : undefined} data-draft={draft ? '' : undefined}>
              <rect className="ps-hit" x={0} y={y} width={W} height={RH - 2} rx={8} />
              <text className="ps-row-label" x={2} y={y + 15}>{fitText(`${monthName(r.period)}${draft ? ' · draft' : ''}`, W * 0.6, 12) ?? ''}</text>
              <text className="ps-row-fig" x={W - 2} y={y + 15} textAnchor="end">{right}</text>
              <g className="ps-fills">
                {parts.map((p) => {
                  const px = x;
                  x += p.w + (p.w > 0 ? 2 : 0);
                  if (p.w <= 0) return null;
                  return <rect key={p.group} className={`ps-seg ${p.group === 'staff' ? 'ps-staff' : p.group === 'taken' ? 'ps-taken' : 'ps-employer'}`} data-group={p.group}
                    x={px} y={y + 22} width={Math.max(1, p.w)} height={10} rx={3} />;
                })}
              </g>
              <rect className="ps-draft-outline" x={0} y={y + 19} width={Math.min(W, x + 2)} height={16} rx={5} />
            </g>
          );
        })}
      </svg>
    );
  }

  return (
    <VizFrame label="Payroll cost by month" total={<span>{total}</span>} aside={aside} readout={readout}>
      {narrow && <p className="small muted" style={{ margin: 0 }}>Solid: to staff · lighter: taken from pay · outline: employer adds</p>}
      <div ref={box} className="ps-box" style={W === 0 ? { minHeight: 244 } : undefined}>{chart}</div>
      <VizKeys label="Pay runs, newest first" items={keys} onHover={setHover} onActivate={(id) => {
        const k = parseKey(id);
        if (k) pickRun(k.id);
      }} />
    </VizFrame>
  );
}
