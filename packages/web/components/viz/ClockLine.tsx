'use client';

import { useMemo } from 'react';
import '@/app/help-desk.css';
import { CountTo } from '@/components/viz/CountTo';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import { ageWords, PRIORITY_WORDS, type RequestSummary } from '@/lib/desk';
import type { Linked, Pick } from '@/lib/linked';
import { stagger } from '@/lib/motion';
import { useWidth } from '@/lib/useWidth';
import { layoutClockLine } from '@/lib/viz/clockLine';
import { useEntrance } from '@/lib/viz/entrance';
import { type KeyItem, plural, VizKeys } from '@/lib/viz/format';

// The clock line: each open request at the time since it was opened, longest open at the right.
// Solid once answered, hollow until then. No colour yet: red is for past its target, and targets
// come with the next part of the help desk.

export const REQUEST_PICKS = ['request'] as const;

export function ClockLine({ requests, now, linked, onPick, hrefOf }: {
  /** The open requests the table is showing. */
  requests: RequestSummary[];
  now: number;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  hrefOf: (id: string) => string;
}) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const { hover, setHover, pick } = linked;
  const l = useMemo(() => layoutClockLine(requests, { now, width: W, gap: W < 720 ? 13 : 15 }), [requests, now, W]);
  const byId = useMemo(() => new Map(requests.map((r) => [r.id, r])), [requests]);
  const { enter } = useEntrance('requests', l.marks.length ? l.marks.map((m) => m.id) : null);
  if (!l.marks.length) return null;

  const picked = pick?.kind === 'request' && byId.has(pick.id) ? pick.id : null;
  const focus = hover && byId.has(hover) ? hover : picked;
  const oldest = byId.get(l.marks.reduce((a, b) => (b.days > a.days ? b : a)).id)!;
  const shown = focus ? byId.get(focus)! : oldest;
  const choose = (r: RequestSummary) => onPick({ kind: 'request', id: r.id, label: `${r.number} · ${r.subject}` });
  const action: ReadoutAction = { label: 'Open', href: hrefOf(shown.id) };
  const resolved = requests.filter((r) => r.status === 'resolved').length;
  const quiet = l.marks.filter((m) => !m.answered).length;
  const about = (r: RequestSummary) => [r.client?.name, `opened ${ageWords(r.openedAt, now)}`, PRIORITY_WORDS[r.priority].toLowerCase(), r.assignee ? r.assignee.name : 'nobody has it', r.firstRespondedAt ? null : 'no reply yet'].filter(Boolean).join(' · ');
  const keys: KeyItem[] = [...l.marks].reverse().map((m) => {
    const r = byId.get(m.id)!;
    return { id: m.id, text: `${r.number} ${r.subject}, opened ${ageWords(r.openedAt, now)}${m.answered ? '' : ', no reply yet'}`, pressed: picked === m.id };
  });

  return (
    <VizFrame
      label="The clock line: open requests by how long they have been open"
      total={<><b><CountTo value={l.marks.length} format={(n) => plural(n, 'request')} className="" /></b> not closed{resolved > 0 && <> · <CountTo value={resolved} format={String} className="" /> resolved</>}{quiet > 0 && <> · <CountTo value={quiet} format={String} className="" /> with no reply yet</>}</>}
      aside={<span className="viz-key-row">
        <span className="viz-key"><svg width="12" height="12" aria-hidden><circle className="ck-dot" cx="6" cy="6" r="4.5" /></svg>Answered</span>
        <span className="viz-key"><svg width="12" height="12" aria-hidden><circle className="ck-dot ck-quiet" cx="6" cy="6" r="4.5" /></svg>No reply yet</span>
      </span>}
      readout={{ title: focus ? `${shown.number} · ${shown.subject}` : `Open longest: ${shown.number} · ${shown.subject}`, detail: about(shown), action }}
    >
      <div ref={box}>
        <svg className="viz-svg ck-svg" width={W} height={l.height} viewBox={`0 0 ${W} ${l.height}`} role="img" data-hovering={focus ? '' : undefined}
          aria-label={`${plural(l.marks.length, 'request')} by time since opened. ${quiet} with no reply yet. The oldest was opened ${ageWords(oldest.openedAt, now)}.`}
          onPointerLeave={() => setHover(null)}>
          <line className="ck-line" x1={l.x0} x2={l.x1} y1={l.base + 10.5} y2={l.base + 10.5} />
          {l.ticks.map((t, i) => (
            <g key={t.label}>
              <line className="ck-tick" x1={t.x} x2={t.x} y1={l.base + 7} y2={l.base + 14} />
              <text className="ck-label" x={i === 0 ? l.x0 - 6 : i === l.ticks.length - 1 ? l.x1 + 6 : t.x} y={l.height - 5} textAnchor={i === 0 ? 'start' : i === l.ticks.length - 1 ? 'end' : 'middle'}>{t.label}</text>
            </g>
          ))}
          {l.marks.map((m, i) => (
            <g key={m.id} className={enter(m.id) ? 'viz-enter-pop' : undefined} style={{ '--d': stagger(i) } as React.CSSProperties}>
              <g className="viz-move" style={{ transform: `translate(${m.x}px, ${m.y}px)` }}>
                <g className="viz-mark ck-mark" data-hot={focus === m.id || undefined} data-picked={picked === m.id || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(m.id); }} onPointerLeave={() => setHover(null)}
                  onClick={() => choose(byId.get(m.id)!)}>
                  <circle className="ck-hit" r={10} />
                  <circle className={`ck-dot${m.answered ? '' : ' ck-quiet'}`} r={5.5} />
                </g>
              </g>
            </g>
          ))}
        </svg>
      </div>
      <VizKeys label="Open requests, longest open first" items={keys} onHover={setHover} onActivate={(id) => { const r = byId.get(id); if (r) choose(r); }} />
    </VizFrame>
  );
}
