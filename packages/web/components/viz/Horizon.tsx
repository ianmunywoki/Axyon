'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { CountTo, COUNT_MS, countAt } from '@/components/viz/CountTo';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import { type Deal, goneCold, type Stage } from '@/lib/crm';
import { type Linked, type Pick, useReducedMotion } from '@/lib/linked';
import { stagger } from '@/lib/motion';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { compactKes, fitText, type KeyItem, markAt, plural, VizKeys, wholeKes } from '@/lib/viz/format';
import { bucketLong, bucketOf, bucketShort, dealMatchesPick, dealPickLabel, type HorizonBlock, type HorizonPool, layoutHorizon } from '@/lib/viz/horizon';
import { shortDate } from '@/lib/viz/time';
import '@/app/viz-pipeline.css';

// Horizon: what should land each month, how sure we are, and which deals have gone cold. Open deals
// only, one block per deal in the column of the month it should close, as tall as its value on one
// scale. The solid part is the value weighted by the stage's chance, so a column's ink is its
// forecast and the outline above is hope. Blocks past their expected close are red; a deal that has
// sat in its stage for a month with no next step carries an amber edge.

const PLOT = 180;
const TOP = 36;
const H = TOP + PLOT + 26;

type Read = { title: React.ReactNode; detail?: React.ReactNode; action?: ReadoutAction | null };

const kes = (c: number) => `KES\u00a0${wholeKes(c)}`;

/** A shape with rounded bottom corners and a square top: the solid part, rising from the bottom. */
function fillPath(w: number, h: number, r: number) {
  const k = Math.max(0, Math.min(r, h, w / 2));
  return `M0,0H${w}V${h - k}${k ? `A${k},${k} 0 0 1 ${w - k},${h}` : ''}H${k}${k ? `A${k},${k} 0 0 1 0,${h - k}` : ''}Z`;
}

/**
 * A figure inside the SVG that counts from its old value to a new one, as CountTo does in the
 * total line (CountTo renders a <span>, which SVG text can't hold). Never on the first render.
 */
function CountText({ value, format }: { value: number; format: (n: number) => string }) {
  const reduce = useReducedMotion();
  const [shown, setShown] = useState(value);
  const now = useRef(value);
  useEffect(() => {
    const from = now.current;
    if (from === value || reduce) {
      now.current = value;
      setShown(value);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const step = (at: number) => {
      const t = (at - start) / COUNT_MS;
      now.current = countAt(from, value, t);
      setShown(now.current);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value, reduce]);
  return <>{format(shown)}</>;
}

export function Horizon({ deals, stages, open, today, stuckDays, linked, onPick, dealHref }: {
  /** Every deal the page loaded; only open ones are drawn. */
  deals: Deal[];
  stages: Stage[];
  /** The server's open totals (true even when the list is cut). */
  open: { count: number; value: number; weighted: number };
  today: string;
  stuckDays: number;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  dealHref: (id: string) => string;
}) {
  const [box, W] = useWidth<HTMLDivElement>(900);
  const narrow = W < 720;
  const { hover, setHover, pick } = linked;

  const rank = useMemo(() => new Map(stages.map((s) => [s.id, s.position])), [stages]);
  const live = useMemo(() => deals.filter((d) => d.stage.outcome === 'open'), [deals]);
  const byId = useMemo(() => new Map(live.map((d) => [d.id, d])), [live]);
  const l = useMemo(
    () => layoutHorizon(live.map((d) => ({
      id: d.id, value: d.value, weighted: d.weighted, probability: d.stage.probability, expectedClose: d.expectedClose,
      rank: rank.get(d.stage.id) ?? 0, cold: goneCold(d, stuckDays),
    })), { today, width: W, top: TOP, height: PLOT }),
    [live, rank, stuckDays, today, W],
  );
  // Every block drops in on the first load; after that only a deal that is new here.
  const { enter } = useEntrance('pipeline', live.length ? [...l.blocks.map((b) => b.id), ...l.pooled.map((p) => `pool:${p.column}`)] : null);

  const matches = (d: Deal) => !!pick && dealMatchesPick(pick, d, today, stuckDays);
  const hoverKey = hover?.startsWith('month:') ? hover.slice(6) : null;
  const pooledFor = (id: string | null) => (id ? l.pooled.find((p) => `pool:${p.column}` === id) : undefined);
  const hoverPool = pooledFor(hover);
  // What is lit: what is hovered (here, on the board or in the table), else the pick.
  const lit: ((id: string) => boolean) | null = hover && (byId.has(hover) || hoverKey || hoverPool)
    ? (id) => id === hover || (!!hoverKey && bucketOf(byId.get(id)?.expectedClose ?? null, today) === hoverKey) || !!hoverPool?.ids.includes(id)
    : pick
      ? (id) => { const d = byId.get(id); return !!d && matches(d); }
      : null;

  const past = l.columns[0]!;
  const cold = live.filter((d) => goneCold(d, stuckDays));
  const picked = pick ? live.filter(matches) : null;
  const shown = picked
    ? { count: picked.length, value: picked.reduce((t, d) => t + d.value, 0), weighted: picked.reduce((t, d) => t + d.weighted, 0) }
    : open;

  const labelOf = (p: { kind: string; id: string }) =>
    dealPickLabel(p, { deal: (id) => byId.get(id)?.title ?? null, stage: (id) => stages.find((s) => s.id === id)?.name ?? null }, today) ?? '';
  const pickMonth = (key: string) => onPick({ kind: 'month', id: key, label: labelOf({ kind: 'month', id: key }) });
  const pickCold = () => onPick({ kind: 'state', id: 'cold', label: labelOf({ kind: 'state', id: 'cold' }) });
  const pickDeal = (d: Deal) => onPick({ kind: 'deal', id: d.id, label: d.title });
  const isPicked = (kind: string, id: string) => pick?.kind === kind && pick.id === id;

  // ------------------------------------------------------------- readout

  const closes = (d: Deal) => (d.expectedClose ? `${d.expectedClose < today ? 'was due to close' : 'closes'} ${shortDate(d.expectedClose)}` : 'no close date');
  function dealRead(d: Deal): Read {
    return {
      title: `${d.title} · ${d.with}`,
      detail: [
        `${kes(d.value)} at ${d.stage.probability}% is ${wholeKes(d.weighted)}`,
        closes(d),
        `${plural(d.daysInStage, 'day')} in ${d.stage.name}`,
        d.nextDue ? `next step ${shortDate(d.nextDue)}` : 'no next step',
      ].join(' · '),
      action: { label: goneCold(d, stuckDays) ? 'Add a follow-up' : 'Open deal', href: dealHref(d.id) },
    };
  }
  function columnRead(key: string): Read {
    const c = l.columns.find((x) => x.key === key);
    if (!c || !c.count) return { title: `${bucketLong(key, today)} · nothing expected`, action: null };
    return {
      title: `${bucketLong(key, today)} · ${plural(c.count, 'deal')}`,
      detail: [`${kes(c.weighted)} weighted of ${wholeKes(c.value)}`, c.cold ? `${c.cold} gone cold` : null].filter(Boolean).join(' · '),
      action: isPicked('month', key) ? null : { label: 'Show these', onClick: () => pickMonth(key) },
    };
  }
  function poolRead(p: HorizonPool): Read {
    return {
      title: `${plural(p.count, 'smaller deal')} · ${bucketLong(p.column, today)}`,
      detail: `${kes(p.value)} · ${wholeKes(p.weighted)} weighted`,
      action: isPicked('month', p.column) ? null : { label: 'Show these', onClick: () => pickMonth(p.column) },
    };
  }
  function idleRead(): Read {
    if (past.count) {
      const d = byId.get(past.ids[0]!)!;
      return past.count === 1
        ? { title: `${d.title} is past its expected close`, detail: `${d.with} · ${closes(d)}. Move the date or close the deal.`, action: { label: 'Open deal', href: dealHref(d.id) } }
        : { title: `${past.count} deals are past their expected close`, detail: `${kes(past.value)} in all. Move their dates or close them.`, action: { label: 'Show these', onClick: () => pickMonth('past') } };
    }
    if (cold.length) {
      return {
        title: `${plural(cold.length, 'deal')} ${cold.length === 1 ? 'has' : 'have'} gone cold`,
        detail: `No next step, and ${stuckDays} days or more in the same stage.`,
        action: { label: 'Show these', onClick: pickCold },
      };
    }
    const next = l.columns.find((c) => c.count && c.key !== 'past');
    return next ? { title: `Next to land: ${bucketLong(next.key, today)}`, detail: `${plural(next.count, 'deal')} · ${kes(next.weighted)} weighted of ${wholeKes(next.value)}`, action: null } : { title: ' ' };
  }

  const readout: Read = hover && byId.has(hover)
    ? dealRead(byId.get(hover)!)
    : hoverKey
      ? columnRead(hoverKey)
      : hoverPool
        ? poolRead(hoverPool)
        : pick?.kind === 'deal' && byId.has(pick.id)
          ? dealRead(byId.get(pick.id)!)
          : pick?.kind === 'month'
            ? columnRead(pick.id)
            : idleRead();

  if (!live.length) return null;

  // ------------------------------------------------------------- keys

  const keys: KeyItem[] = [
    ...l.columns.filter((c) => c.count).map((c) => ({
      id: `month:${c.key}`,
      text: `${bucketLong(c.key, today)}: ${plural(c.count, 'deal')}, ${compactKes(c.weighted)} weighted of ${compactKes(c.value)}${c.cold ? `, ${c.cold} gone cold` : ''}`,
      pressed: isPicked('month', c.key),
    })),
    ...l.blocks.map((b) => {
      const d = byId.get(b.id)!;
      return {
        id: d.id,
        text: `${d.title}, ${d.with}, ${compactKes(d.value)} at ${d.stage.probability}%, ${closes(d)}${b.cold ? ', gone cold' : ''}`,
        pressed: isPicked('deal', d.id),
      };
    }),
    ...l.pooled.map((p) => ({ id: `pool:${p.column}`, text: `${plural(p.count, 'smaller deal')} in ${bucketLong(p.column, today)}, ${compactKes(p.value)}` })),
  ];
  const activate = (id: string) => {
    if (id.startsWith('month:')) return pickMonth(id.slice(6));
    if (id.startsWith('pool:')) return pickMonth(id.slice(5));
    const d = byId.get(id);
    if (d) pickDeal(d);
  };

  const sentence = `Open deals by the month they should close. Solid shows value weighted by stage. ${kes(open.weighted)} weighted of ${wholeKes(open.value)}.`;

  // ------------------------------------------------------------- pointer

  const targetOf = (e: { target: EventTarget | null }) => {
    const id = markAt(e);
    if (id) return id;
    const col = markAt(e, 'data-col');
    return col ? `month:${col}` : null;
  };
  const onMove = (e: React.PointerEvent) => {
    if (e.pointerType === 'touch') return;
    const next = targetOf(e);
    if (next !== hover) setHover(next);
  };
  const onClick = (e: React.MouseEvent) => {
    const id = targetOf(e);
    if (!id) return;
    if (id.startsWith('month:') && !l.columns.find((c) => `month:${c.key}` === id)?.count) return;
    activate(id);
  };

  // ------------------------------------------------------------- drawing

  const blockEl = (b: HorizonBlock) => {
    const d = byId.get(b.id)!;
    // The name sits in the empty (hope) part when there is room for it, else on the solid part.
    const hope = b.h - b.fill;
    const onSolid = hope < 19;
    const name = b.h >= 28 && (!onSolid || b.fill >= 19) ? fitText(d.with, b.w - (b.cold ? 13 : 10), 11, 500) : null;
    const nameY = onSolid ? hope + 14 : 14;
    const col = l.columns.find((c) => c.key === b.column)!;
    const on = enter(b.id);
    return (
      <g key={b.id} className={on ? 'viz-enter-drop' : undefined} style={{ '--d': stagger(col.index) } as React.CSSProperties}>
        <g className="viz-move" style={{ transform: `translate(${b.x}px, ${b.y}px)` }}>
          <g className={`viz-mark hz-block${b.past ? ' hz-past' : ''}`} data-id={b.id} data-hot={lit?.(b.id) || undefined} data-picked={isPicked('deal', b.id) || undefined}>
            <rect className="hz-bg" width={b.w} height={b.h} rx={4} />
            <g className={on ? 'viz-enter-y' : undefined} style={{ '--d': `${200 + Math.min(col.index, 12) * 18}ms` } as React.CSSProperties}>
              <path className="hz-fill" d={fillPath(b.w, b.h, 4)} style={{ transform: `scaleY(${b.h ? b.fill / b.h : 0})` }} />
            </g>
            <rect className="hz-outline" x={0.75} y={0.75} width={Math.max(0, b.w - 1.5)} height={Math.max(0, b.h - 1.5)} rx={3.5} />
            {b.cold && <rect className="hz-cold" x={0} y={0} width={3} height={b.h} rx={1.5} />}
            {name && <text className={onSolid ? 'hz-name hz-name-on' : 'hz-name'} x={b.cold ? 9 : 6} y={nameY}>{name}</text>}
          </g>
        </g>
      </g>
    );
  };

  const poolEl = (p: HorizonPool) => {
    const col = l.columns.find((c) => c.key === p.column)!;
    const id = `pool:${p.column}`;
    const text = p.h >= 14 ? fitText(`+${p.count} more · ${compactKes(p.value)}`, p.w - 8, 11) ?? fitText(`+${p.count}`, p.w - 4, 11, 400, 2) : null;
    return (
      <g key={id} className={enter(id) ? 'viz-enter-drop' : undefined} style={{ '--d': stagger(col.index) } as React.CSSProperties}>
        <g className="viz-mark hz-pool" data-id={id} data-hot={(lit && p.ids.some((x) => lit(x))) || undefined}>
          <rect x={p.x + 0.75} y={p.y + 0.75} width={Math.max(0, p.w - 1.5)} height={Math.max(0, p.h - 1.5)} rx={3.5} />
          {text && <text x={p.x + p.w / 2} y={p.y + Math.min(p.h / 2 + 4, 15)} textAnchor="middle">{text}</text>}
        </g>
      </g>
    );
  };

  const wide = (
    <svg className="viz-svg hz-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={sentence} data-hovering={lit ? '' : undefined}
      onPointerMove={onMove} onPointerLeave={() => setHover(null)} onClick={onClick}>
      {l.columns.map((c) => {
        const on = hoverKey === c.key || isPicked('month', c.key);
        const late = c.key === 'past' && c.count > 0;
        const label = fitText(bucketShort(c.key), c.w - 6, 11.5, late ? 600 : 400) ?? (c.key === 'past' ? 'Past' : '');
        return (
          <g key={c.key} className={`hz-col${c.count ? ' hz-col-live' : ''}`} data-col={c.key} data-on={on ? '' : undefined}>
            <rect className="hz-col-hit" x={c.x + 1} y={2} width={Math.max(0, c.w - 2)} height={H - 4} rx={8} />
            {c.count > 0 && (
              <>
                <text className="hz-weighted" x={c.x + c.w / 2} y={13} textAnchor="middle"><CountText value={c.weighted} format={compactKes} /></text>
                <text className="hz-of" x={c.x + c.w / 2} y={27} textAnchor="middle">of <CountText value={c.value} format={compactKes} /></text>
              </>
            )}
            <text className={`hz-label${late ? ' hz-label-late' : ''}`} x={c.x + c.w / 2} y={l.base + 17} textAnchor="middle">{label}</text>
          </g>
        );
      })}
      <line className="hz-base" x1={0} x2={W} y1={l.base + 0.5} y2={l.base + 0.5} />
      {l.blocks.map(blockEl)}
      {l.pooled.map(poolEl)}
    </svg>
  );

  // Narrow: one row per column, a bar on a shared scale (outline the value, solid the weighted).
  const rowMax = Math.max(1, ...l.columns.map((c) => c.value));
  const barW = Math.max(40, W - 92 - 64);
  const list = (
    <ul className="hz-list" aria-label={sentence}>
      {l.columns.map((c) => {
        const vw = c.value ? Math.max(6, (c.value / rowMax) * barW) : 0;
        const ww = c.value ? (c.weighted / c.value) * vw : 0;
        const late = c.key === 'past';
        return (
          <li key={c.key}>
            <button type="button" className="hz-row" aria-pressed={isPicked('month', c.key)} disabled={!c.count}
              data-hot={(lit && c.ids.some((id) => lit(id))) || undefined}
              aria-label={`${bucketLong(c.key, today)}: ${c.count ? `${plural(c.count, 'deal')}, ${kes(c.weighted)} weighted of ${wholeKes(c.value)}${c.cold ? `, ${c.cold} gone cold` : ''}` : 'nothing expected'}`}
              onClick={() => pickMonth(c.key)}>
              <span className={`hz-row-label${late && c.count ? ' hz-label-late' : ''}`}>{bucketShort(c.key)}</span>
              <svg width={barW} height={14} aria-hidden className="hz-row-bar">
                {c.value > 0 ? (
                  <>
                    <rect className={`hz-row-value${late ? ' hz-past' : ''}`} x={0.75} y={1.75} width={Math.max(0, vw - 1.5)} height={10.5} rx={3} />
                    {ww > 0 && <rect className={`hz-row-weighted${late ? ' hz-past' : ''}`} x={0} y={1} width={Math.max(2, ww)} height={12} rx={3} />}
                  </>
                ) : <line className="hz-base" x1={0} x2={barW} y1={7} y2={7} />}
              </svg>
              <span className="hz-row-figure">{c.count ? compactKes(c.weighted) : '–'}</span>
              {c.cold > 0 && <span className="hz-row-cold">{c.cold} gone cold</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <VizFrame
      label="Horizon: open deals by the month they should close"
      total={<><CountTo value={shown.count} format={String} className="" /> open deal{shown.count === 1 ? '' : 's'} worth <b><CountTo value={shown.value} format={kes} /></b> · <b><CountTo value={shown.weighted} format={kes} /></b> weighted</>}
      aside={(past.count > 0 || cold.length > 0) ? (
        <>
          {past.count > 0 && <button type="button" className="viz-aside-pick" aria-pressed={isPicked('month', 'past')} onClick={() => pickMonth('past')}>{past.count} past {past.count === 1 ? 'its' : 'their'} date</button>}
          {cold.length > 0 && <button type="button" className="viz-aside-pick" aria-pressed={isPicked('state', 'cold')} onClick={pickCold}>{cold.length} gone cold</button>}
        </>
      ) : null}
      readout={readout}
    >
      <div ref={box} className="hz">
        {narrow ? list : wide}
        {!narrow && (
          <div className="viz-key-row hz-key">
            <span className="viz-key">
              <svg width="22" height="14" aria-hidden>
                <g transform="translate(0,7)"><path className="hz-fill" d={fillPath(22, 7, 3)} /></g>
                <rect className="hz-outline" x={0.75} y={0.75} width={20.5} height={12.5} rx={3} />
              </svg>
              Outline is the deal’s value. Solid is value × the stage’s chance.
            </span>
            {cold.length > 0 && <span className="viz-key"><svg width="6" height="14" aria-hidden><rect className="hz-cold" width={3} height={14} rx={1.5} /></svg>Amber edge: no next step, and {stuckDays} days or more in one stage.</span>}
          </div>
        )}
      </div>
      <VizKeys label="Open deals by close month" items={keys} onHover={setHover} onActivate={activate} />
    </VizFrame>
  );
}
