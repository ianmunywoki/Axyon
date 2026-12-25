'use client';

import { useMemo } from 'react';
import '@/app/documents.css';
import { CountTo } from '@/components/viz/CountTo';
import { VizFrame } from '@/components/viz/VizFrame';
import type { Attachment } from '@/lib/attachments';
import type { Linked, Pick } from '@/lib/linked';
import { stagger } from '@/lib/motion';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { plural, VizKeys } from '@/lib/viz/format';
import { layoutShelf, TINTS, weekOf, weekWords } from '@/lib/viz/shelf';

// The shelf: every file in the table by the week it was added, over the last year. One block is one
// file, in four greys by kind (colour is for status). Click a week and the table shows that week.

export const SHELF_PICKS = ['week'] as const;

export function Shelf({ files, now, linked, onPick }: { files: Attachment[]; now: number; linked: Linked; onPick: (p: Pick | null) => void }) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const { hover, setHover, pick } = linked;
  const l = useMemo(() => layoutShelf(files, { now, width: W }), [files, now, W]);
  const full = l.weeks.filter((w) => w.count > 0);
  const { enter } = useEntrance('shelf', full.map((w) => w.week));
  if (!files.length) return null;

  const picked = pick?.kind === 'week' ? pick.id : null;
  // A row in the table lights its own week.
  const row = hover ? files.find((f) => f.id === hover) : undefined;
  const lit = row ? weekOf(row.addedAt) : hover;
  const focus = l.weeks.find((w) => w.week === lit) ?? l.weeks.find((w) => w.week === picked);
  const shown = focus ?? full.at(-1);
  const inWeek = shown ? files.filter((f) => weekOf(f.addedAt) === shown.week) : [];
  const choose = (week: string) => onPick({ kind: 'week', id: week, label: weekWords(week, now) });
  const older = files.length - l.shown;
  const names = inWeek.slice(0, 3).map((f) => f.name).join(' · ') + (inWeek.length > 3 ? ` · and ${inWeek.length - 3} more` : '');

  return (
    <VizFrame
      label="The shelf: files by the week they were added, over the last year"
      total={<><b><CountTo value={files.length} format={(n) => plural(n, 'file')} className="" /></b>{older > 0 && <> · {older} of them added more than a year ago</>}</>}
      aside={<span className="viz-key-row">
        {TINTS.map((t) => <span key={t.tint} className="viz-key"><svg width="10" height="10" aria-hidden><rect className={`sh-${t.tint}`} width="10" height="10" rx="2" /></svg>{t.label}</span>)}
      </span>}
      readout={shown ? {
        title: `${weekWords(shown.week, now)}: ${shown.count ? `${plural(shown.count, 'file')} added` : 'nothing added'}`,
        detail: names || undefined,
        action: shown.count && picked !== shown.week ? { label: 'Show these', onClick: () => choose(shown.week) } : null,
      } : { title: 'Nothing was added in the last year' }}
    >
      <div ref={box}>
        <svg className="viz-svg sh-svg" width={W} height={l.height} viewBox={`0 0 ${W} ${l.height}`} role="img" data-hovering={focus ? '' : undefined}
          aria-label={`${plural(l.shown, 'file')} added over the last year, by week.`} onPointerLeave={() => setHover(null)}>
          <line className="sh-line" x1={0} x2={W} y1={l.base + 0.5} y2={l.base + 0.5} />
          {l.months.map((m) => <text key={`${m.label}${m.x}`} className="sh-label" x={m.x} y={l.height - 5}>{m.label}</text>)}
          {l.weeks.map((w, i) => (
            <g key={w.week} className={enter(w.week) ? 'viz-enter-y' : undefined} style={{ '--d': stagger(i, 8, 52) } as React.CSSProperties}>
              <g className="viz-mark sh-week" data-hot={focus?.week === w.week || undefined} data-picked={picked === w.week || undefined}
                onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(w.week); }} onClick={() => { if (w.count) choose(w.week); }}>
                <rect className="sh-hit" x={(i * W) / l.weeks.length} width={W / l.weeks.length} y={0} height={l.base} data-empty={w.count ? undefined : ''} />
                {w.blocks.map((b, n) => <rect key={n} className={`sh-${b.tint}`} x={b.x} y={b.y} width={b.w} height={b.h} rx={Math.min(2, b.h / 3)} />)}
                {picked === w.week && <rect className="sh-under" x={w.x} width={w.w} y={l.base + 3} height={3} rx={1.5} />}
              </g>
            </g>
          ))}
        </svg>
      </div>
      <VizKeys label="Weeks with files, latest first" onHover={setHover} onActivate={choose}
        items={[...full].reverse().map((w) => ({ id: w.week, text: `${weekWords(w.week, now)}, ${plural(w.count, 'file')}`, pressed: picked === w.week }))} />
    </VizFrame>
  );
}
