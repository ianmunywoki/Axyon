'use client';

import { useMemo } from 'react';
import { DayBand } from '@/components/viz/DayBand';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import type { Linked, Pick } from '@/lib/linked';
import type { OpenLine } from '@/lib/matching';
import { HELD } from '@/lib/matching';
import { stagger } from '@/lib/motion';
import { amt, shortDate } from '@/lib/periods';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { type KeyItem, markAt, plural, VizKeys } from '@/lib/viz/format';
import { layoutOpenLines } from '@/lib/viz/openLines';
import '@/app/matching.css';

// Still to explain: one dot for each statement line nothing in the books answers for, on its day, money
// in above the rule and money out below it, its area as its amount. Filled is in, hollow is out.

export const OPEN_PICKS = ['line', 'side'] as const;
export const openMatches = (p: Pick, l: OpenLine) => (p.kind === 'line' ? l.id === p.id : p.kind === 'side' && (p.id === 'in' ? l.amount > 0 : p.id === 'out' && l.amount < 0));

const TOP = 18;

export function OpenLines({ lines, asOf, linked, onOpen, canMatch }: { lines: OpenLine[]; asOf: string; linked: Linked; onOpen: (l: OpenLine) => void; canMatch: boolean }) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const narrow = W < 720;
  const { hover, setHover, pick, setPick } = linked;
  const left = 44;
  const l = useMemo(() => layoutOpenLines(lines, left, Math.max(left + 160, W - 8), TOP), [lines, W]);
  const byId = useMemo(() => new Map(lines.map((x) => [x.id, x])), [lines]);
  const { enter } = useEntrance('open-lines', l ? l.dots.map((d) => d.id) : null);
  const inn = lines.filter((x) => x.amount > 0);
  const out = lines.filter((x) => x.amount < 0);
  const sum = (xs: OpenLine[]) => xs.reduce((t, x) => t + Math.abs(x.amount), 0);
  const focus = byId.get(hover ?? '') ?? (pick?.kind === 'line' ? byId.get(pick.id) : undefined);
  const action: ReadoutAction | null = focus && canMatch && focus.held !== 'opening' ? { label: 'Match it', onClick: () => onOpen(focus) } : null;
  const readout = focus
    ? { title: `${shortDate(focus.date)} · KES\u00a0${amt(Math.abs(focus.amount))} ${focus.amount > 0 ? 'in' : 'out'}`, detail: focus.held ? HELD[focus.held] : focus.description || 'No details', action }
    : { title: `${plural(inn.length, 'line')} in, ${plural(out.length, 'line')} out`, detail: 'The bank shows these, and nothing in your books answers for them yet.', action: null };
  const items: KeyItem[] = l ? l.dots.map((d) => {
    const x = byId.get(d.id)!;
    return { id: d.id, text: `${shortDate(x.date)}, KES\u00a0${amt(Math.abs(x.amount))} ${x.amount > 0 ? 'in' : 'out'}`, pressed: pick?.kind === 'line' && pick.id === d.id };
  }) : [];
  const choose = (id: string) => setPick({ kind: 'line', id, label: '' });

  return (
    <VizFrame label="Statement lines still to explain, by day" total={<><b>KES&nbsp;{amt(sum(inn))}</b> in and <b>KES&nbsp;{amt(sum(out))}</b> out, on {plural(lines.length, 'line')}</>} readout={readout}>
      <div ref={box} className="ml">
        {!narrow && l && (
          <svg className="viz-svg ml-svg" width={W} height={TOP + l.height + 24} viewBox={`0 0 ${W} ${TOP + l.height + 24}`} role="img" data-hovering={hover || pick ? '' : undefined}
            aria-label={`${plural(inn.length, 'line')} of money in and ${plural(out.length, 'line')} of money out still to explain, from ${shortDate(l.from)} to ${shortDate(l.to)}.`}
            onPointerMove={(e) => {
              if (e.pointerType === 'touch') return;
              const id = markAt(e);
              if (id !== hover) setHover(id);
            }}
            onPointerLeave={() => setHover(null)}>
            <DayBand from={l.from} to={l.to} today={asOf} x0={left} x1={Math.max(left + 160, W - 8)} y0={TOP} y1={TOP + l.height} labels={l.days > 100 ? 'months' : 'weeks'} />
            <line className="ml-axis" x1={left} x2={W} y1={l.rule + 0.5} y2={l.rule + 0.5} />
            {inn.length > 0 && <text x={0} y={l.rule - 8}>In</text>}
            {out.length > 0 && <text x={0} y={l.rule + 18}>Out</text>}
            {l.dots.map((d, n) => (
              <g key={d.id} className={enter(d.id) ? 'viz-enter-fade' : undefined} style={{ '--d': stagger(n) } as React.CSSProperties}>
                <circle className="viz-mark ml-dot" data-id={d.id} data-out={d.out || undefined} data-hot={hover === d.id || (!hover && pick && openMatches(pick, byId.get(d.id)!)) || undefined} data-picked={(pick?.kind === 'line' && pick.id === d.id) || undefined}
                  cx={d.x} cy={d.y} r={d.r} onClick={() => choose(d.id)} />
              </g>
            ))}
          </svg>
        )}
      </div>
      <VizKeys label="Lines still to explain" items={items} onHover={setHover} onActivate={choose} />
    </VizFrame>
  );
}
