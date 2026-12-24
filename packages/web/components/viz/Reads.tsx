'use client';

import { useMemo } from 'react';
import '@/app/desk-knowledge.css';
import { CountTo } from '@/components/viz/CountTo';
import { VizFrame } from '@/components/viz/VizFrame';
import { type ArticleSummary, AUDIENCE_WORDS } from '@/lib/article';
import type { Linked, Pick } from '@/lib/linked';
import { stagger } from '@/lib/motion';
import { useEntrance } from '@/lib/viz/entrance';
import { plural } from '@/lib/viz/format';
import { layoutReads, READ_BAR } from '@/lib/viz/reads';

// Reads: the articles opened most in the last 13 weeks, a line each, a bar for each week. Every line is a
// button, so it works from the keyboard as it does with a pointer.

export const ARTICLE_PICKS = ['article'] as const;
const H = 26;

export function Reads({ articles, linked, onPick, hrefOf }: {
  /** The articles the table is showing. */
  articles: ArticleSummary[];
  linked: Linked;
  onPick: (p: Pick | null) => void;
  hrefOf: (id: string) => string;
}) {
  const { hover, setHover, pick } = linked;
  const l = useMemo(() => layoutReads(articles, { rows: 6, height: H }), [articles]);
  const { enter } = useEntrance('reads', l.rows.length ? l.rows.map((r) => r.id) : null);
  if (!l.rows.length) return null;

  const picked = pick?.kind === 'article' ? pick.id : null;
  const focus = [hover, picked].find((id) => id && l.rows.some((r) => r.id === id)) ?? null;
  const shown = l.rows.find((r) => r.id === focus) ?? l.rows[0]!;
  const about = articles.find((a) => a.id === shown.id)!;
  const last = shown.bars.at(-1)!.n;
  return (
    <VizFrame
      label="Reads: the articles opened most in the last 13 weeks"
      total={<><b><CountTo value={l.total} format={(n) => plural(n, 'open')} className="" /></b> in the last 13 weeks</>}
      aside={<span>{l.hidden > 0 ? `The ${l.rows.length} opened most. ` : ''}Each bar is a week, the latest at the right.</span>}
      readout={{
        title: focus ? shown.title : `Opened most: ${shown.title}`,
        detail: [AUDIENCE_WORDS[about.audience], about.category, `opened ${plural(shown.total, 'time')}`, last ? `${last} in the last 7 days` : 'not in the last 7 days'].filter(Boolean).join(' · '),
        action: { label: 'Open', href: hrefOf(shown.id) },
      }}
    >
      <div className="reads" data-hovering={focus ? '' : undefined} onPointerLeave={() => setHover(null)}>
        {l.rows.map((r, i) => (
          <button key={r.id} type="button" className="reads-row" data-hot={focus === r.id || undefined} aria-pressed={picked === r.id}
            aria-label={`${r.title}, opened ${plural(r.total, 'time')} in the last 13 weeks`}
            onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(r.id); }} onFocus={() => setHover(r.id)} onBlur={() => setHover(null)}
            onClick={() => onPick({ kind: 'article', id: r.id, label: r.title })}>
            <span className="reads-title">{r.title}</span>
            <svg className="reads-bars" viewBox={`0 0 100 ${H + 1}`} preserveAspectRatio="none" height={H + 1} aria-hidden>
              <g className={enter(r.id) ? 'viz-enter-y' : undefined} style={{ '--d': stagger(i) } as React.CSSProperties}>
                {r.bars.map((b) => <rect key={b.x} className={b.n ? 'reads-bar' : 'reads-none'} x={b.x} y={H - (b.h || 1)} width={READ_BAR} height={b.h || 1} />)}
              </g>
            </svg>
            <span className="reads-total">{r.total}</span>
          </button>
        ))}
      </div>
    </VizFrame>
  );
}
