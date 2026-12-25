'use client';

import { useMemo, useState } from 'react';
import '@/app/help-desk.css';
import '@/app/desk-reports.css';
import { CountTo } from '@/components/viz/CountTo';
import { DayBand } from '@/components/viz/DayBand';
import { VizFrame } from '@/components/viz/VizFrame';
import type { Linked, Pick } from '@/lib/linked';
import { formatDate, todayIso } from '@/lib/money';
import { stagger } from '@/lib/motion';
import { isLate, lateWords, targetWords, targets, titleOf, type ReportRequest, type ReportRow } from '@/lib/serviceReports';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { fitText, type KeyItem, plural, VizKeys } from '@/lib/viz/format';
import { layoutMonthBand } from '@/lib/viz/monthBand';

// The month band: a line for each client, and each of their requests on the day it was raised. Hollow when
// it was carried over from an earlier month. One that missed a target in the month is red, the only colour.

export const BAND_PICKS = ['client'] as const;

export function MonthBand({ rows, month, linked, onPick, hrefOf }: {
  rows: ReportRow[];
  month: string;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  hrefOf: (clientId: string) => string;
}) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const { hover, setHover, pick } = linked;
  // The one request under the pointer; its client lights the table through `linked`.
  const [mark, setMark] = useState<string | null>(null);
  const l = useMemo(() => layoutMonthBand(rows, month, { width: W }), [rows, month, W]);
  const byId = useMemo(() => new Map(rows.map((r) => [r.clientId, r])), [rows]);
  const requests = useMemo(() => new Map<string, { r: ReportRow; q: ReportRequest }>(rows.flatMap((r) => r.figures.requests.map((q) => [`${r.clientId}/${q.number}`, { r, q }] as const))), [rows]);
  const { enter } = useEntrance(`month-${month}`, l.marks.length ? l.marks.map((m) => m.key) : null);
  if (!l.marks.length) return null;

  const picked = pick?.kind === 'client' && l.rows.some((r) => r.clientId === pick.id) ? pick.id : null;
  const focus = hover && l.rows.some((r) => r.clientId === hover) ? hover : picked;
  const missed = [...requests.values()].filter(({ q }) => isLate(q)).length;
  const worst = [...l.rows].sort((a, b) => targets(byId.get(b.clientId)!.figures).missed - targets(byId.get(a.clientId)!.figures).missed)[0]!;
  const shown = byId.get(focus ?? worst.clientId)!;
  const one = mark && focus ? requests.get(mark) : undefined;
  const choose = (id: string) => onPick({ kind: 'client', id, label: byId.get(id)!.figures.client });
  const about = (r: ReportRow) => [plural(r.figures.requests.length, 'request'), targetWords(targets(r.figures)) ? `targets: ${targetWords(targets(r.figures))!.toLowerCase()}` : null].filter(Boolean).join(' · ');
  const keys: KeyItem[] = l.rows.map((r) => ({ id: r.clientId, text: `${r.name}. ${about(byId.get(r.clientId)!)}`, pressed: picked === r.clientId }));
  const over = (id: string | null, key: string | null = null) => { setHover(id); setMark(key); };

  return (
    <VizFrame
      label="The month band: each client’s requests across the days of the month"
      total={<><b><CountTo value={requests.size} format={(n) => plural(n, 'request')} className="" /></b> · {missed > 0 ? <><CountTo value={missed} format={String} className="" /> past a target</> : 'none past a target'}</>}
      aside={<span className="viz-key-row">
        <span className="viz-key"><svg width="12" height="12" aria-hidden><circle className="ck-dot" cx="6" cy="6" r="4.5" /></svg>Raised in the month</span>
        <span className="viz-key"><svg width="12" height="12" aria-hidden><circle className="ck-dot ck-quiet" cx="6" cy="6" r="4.5" /></svg>Open from before</span>
      </span>}
      readout={one
        ? { title: `${one.q.number} · ${titleOf(one.q)}`, detail: [one.r.figures.client, `raised ${formatDate(one.q.raisedOn)}`, one.q.closedOn ? `closed ${formatDate(one.q.closedOn)}` : null, lateWords(one.q) ? `late: ${lateWords(one.q)!.toLowerCase()}` : null].filter(Boolean).join(' · '), action: { label: 'Open report', href: hrefOf(one.r.clientId) } }
        : { title: focus || targets(shown.figures).missed === 0 ? shown.figures.client : `Most past a target: ${shown.figures.client}`, detail: about(shown), action: { label: 'Open report', href: hrefOf(shown.clientId) } }}
    >
      <div ref={box}>
        <svg className="viz-svg mb-svg" width={W} height={l.height} viewBox={`0 0 ${W} ${l.height}`} role="img" data-hovering={focus ? '' : undefined}
          aria-label={`${plural(requests.size, 'request')} from ${plural(l.rows.length + l.more, 'client')}, ${missed} past a target.`} onPointerLeave={() => over(null)}>
          <DayBand from={l.from} to={l.to} today={todayIso()} x0={l.x0} x1={l.x1} y0={0} y1={l.plotEnd} labels="weeks" todayY={null} />
          {l.rows.map((r) => (
            <g key={r.clientId} className="mb-row" data-hot={focus === r.clientId || undefined}
              onPointerEnter={(e) => { if (e.pointerType !== 'touch') over(r.clientId); }} onClick={() => choose(r.clientId)}>
              <rect className="mb-hit" x={0} y={r.top - 3} width={W} height={r.height + 6} />
              <line className="ck-line" x1={l.x0 - 16} x2={l.x1} y1={r.y + 0.5} y2={r.y + 0.5} />
              <text className="mb-name" x={0} y={W >= 560 ? r.y + 4 : r.top + 11}>{fitText(r.name, W >= 560 ? l.x0 - 34 : W - 8, 12.5, 500) ?? ''}</text>
            </g>
          ))}
          {l.marks.map((m, i) => (
            <g key={m.key} className={enter(m.key) ? 'viz-enter-pop' : undefined} style={{ '--d': stagger(i) } as React.CSSProperties}>
              <g className="viz-move" style={{ transform: `translate(${m.x}px, ${m.y}px)` }}>
                <g className="viz-mark ck-mark" data-hot={(mark ? mark === m.key : focus === m.clientId) || undefined} data-picked={picked === m.clientId || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') over(m.clientId, m.key); }} onPointerLeave={() => setMark(null)} onClick={() => choose(m.clientId)}>
                  <circle className="ck-hit" r={8} />
                  <circle className={`ck-dot${m.late ? ' ck-late' : ''}${m.carried ? ' ck-quiet' : ''}`} r={4.75} />
                </g>
              </g>
            </g>
          ))}
        </svg>
      </div>
      {l.more > 0 && <p className="small muted" style={{ margin: 0 }}>The {l.rows.length} clients with the most requests. {plural(l.more, 'more is', 'more are')} in the table.</p>}
      <VizKeys label="Clients, most requests first" items={keys} onHover={(id) => over(id)} onActivate={choose} />
    </VizFrame>
  );
}
