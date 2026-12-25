'use client';

import { useMemo } from 'react';
import '@/app/help-desk.css';
import { CountTo } from '@/components/viz/CountTo';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import { PRIORITY_WORDS, timingWords, type RequestSummary } from '@/lib/desk';
import type { Linked, Pick } from '@/lib/linked';
import { stagger } from '@/lib/motion';
import { useWidth } from '@/lib/useWidth';
import { layoutClockLine } from '@/lib/viz/clockLine';
import { useEntrance } from '@/lib/viz/entrance';
import { type KeyItem, plural, VizKeys } from '@/lib/viz/format';

// The clock line: each open request on a line from opened to due, by how much of its next target is used:
// the first reply until there is one, then resolving it. Solid once answered, hollow until then. Past due
// is red, and that is the only colour.

export const REQUEST_PICKS = ['request'] as const;

export function ClockLine({ requests, linked, onPick, hrefOf }: {
  /** The requests the table is showing. Those resolved or closed have no mark. */
  requests: RequestSummary[];
  linked: Linked;
  onPick: (p: Pick | null) => void;
  hrefOf: (id: string) => string;
}) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const { hover, setHover, pick } = linked;
  const open = useMemo(() => requests.filter((r) => r.timing && r.status !== 'resolved'), [requests]);
  const l = useMemo(() => layoutClockLine(open, { width: W, gap: W < 720 ? 13 : 15 }), [open, W]);
  const byId = useMemo(() => new Map(open.map((r) => [r.id, r])), [open]);
  const { enter } = useEntrance('requests', l.marks.length ? l.marks.map((m) => m.id) : null);
  if (!l.marks.length) return null;

  const picked = pick?.kind === 'request' && byId.has(pick.id) ? pick.id : null;
  const focus = hover && byId.has(hover) ? hover : picked;
  const first = byId.get(l.marks.reduce((a, b) => (b.used > a.used ? b : a)).id)!;
  const shown = focus ? byId.get(focus)! : first;
  const choose = (r: RequestSummary) => onPick({ kind: 'request', id: r.id, label: `${r.number} · ${r.subject}` });
  const action: ReadoutAction = { label: 'Open', href: hrefOf(shown.id) };
  const late = l.marks.filter((m) => m.late).length;
  const about = (r: RequestSummary) => [timingWords(r.timing!), r.client?.name, `${PRIORITY_WORDS[r.priority].toLowerCase()} priority`, r.assignee ? r.assignee.name : 'nobody has it'].filter(Boolean).join(' · ');
  const keys: KeyItem[] = [...l.marks].reverse().map((m) => {
    const r = byId.get(m.id)!;
    return { id: m.id, text: `${r.number} ${r.subject}. ${timingWords(r.timing!)}`, pressed: picked === m.id };
  });

  return (
    <VizFrame
      label="The clock line: open requests by how much of their target is used"
      total={<><b><CountTo value={l.marks.length} format={(n) => plural(n, 'request')} className="" /></b> open · {late > 0 ? <><CountTo value={late} format={String} className="" /> past due</> : 'none past due'}</>}
      aside={<span className="viz-key-row">
        <span className="viz-key"><svg width="12" height="12" aria-hidden><circle className="ck-dot" cx="6" cy="6" r="4.5" /></svg>Answered</span>
        <span className="viz-key"><svg width="12" height="12" aria-hidden><circle className="ck-dot ck-quiet" cx="6" cy="6" r="4.5" /></svg>No reply yet</span>
      </span>}
      readout={{ title: focus ? `${shown.number} · ${shown.subject}` : `${shown.timing!.late ? 'Furthest past its target' : 'Closest to its target'}: ${shown.number} · ${shown.subject}`, detail: about(shown), action }}
    >
      <div ref={box}>
        <svg className="viz-svg ck-svg" width={W} height={l.height} viewBox={`0 0 ${W} ${l.height}`} role="img" data-hovering={focus ? '' : undefined}
          aria-label={`${plural(l.marks.length, 'open request')}, ${late} past due. ${first.number}: ${timingWords(first.timing!)}.`}
          onPointerLeave={() => setHover(null)}>
          <line className="ck-line" x1={l.x0} x2={l.x1} y1={l.base + 10.5} y2={l.base + 10.5} />
          <line className="ck-due" x1={l.due + 0.5} x2={l.due + 0.5} y1={2} y2={l.base + 16} />
          {l.ticks.map((t) => (
            <g key={t.label}>
              {t.label !== 'Due' && <line className="ck-tick" x1={t.x} x2={t.x} y1={l.base + 7} y2={l.base + 14} />}
              <text className={`ck-label${t.label === 'Due' ? ' ck-label-due' : ''}`} x={t.anchor === 'start' ? l.x0 - 6 : t.anchor === 'end' ? l.x1 + 6 : t.x} y={l.height - 5} textAnchor={t.anchor}>{t.label}</text>
            </g>
          ))}
          {l.marks.map((m, i) => (
            <g key={m.id} className={enter(m.id) ? 'viz-enter-pop' : undefined} style={{ '--d': stagger(i) } as React.CSSProperties}>
              <g className="viz-move" style={{ transform: `translate(${m.x}px, ${m.y}px)` }}>
                <g className="viz-mark ck-mark" data-hot={focus === m.id || undefined} data-picked={picked === m.id || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(m.id); }} onPointerLeave={() => setHover(null)}
                  onClick={() => choose(byId.get(m.id)!)}>
                  <circle className="ck-hit" r={10} />
                  <circle className={`ck-dot${m.late ? ' ck-late' : ''}${m.answered ? '' : ' ck-quiet'}`} r={5.5} />
                </g>
              </g>
            </g>
          ))}
        </svg>
      </div>
      <VizKeys label="Open requests, closest to due first" items={keys} onHover={setHover} onActivate={(id) => { const r = byId.get(id); if (r) choose(r); }} />
    </VizFrame>
  );
}
