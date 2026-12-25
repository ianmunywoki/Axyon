'use client';

import { useMemo } from 'react';
import { CountTo } from '@/components/viz/CountTo';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import { type Asset, RENEWAL, type Renewal, type RenewalWhat, renewalWords } from '@/lib/assets';
import type { Linked, Pick } from '@/lib/linked';
import { formatDate } from '@/lib/money';
import { stagger } from '@/lib/motion';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { type KeyItem, plural, textWidth, VizKeys } from '@/lib/viz/format';
import { parseKey } from '@/lib/viz/pick';
import { layoutRenewals, RENEWAL_HORIZON, RENEWAL_LANES, renewalKey, renewalMatches, type RenewalMark } from '@/lib/viz/renewals';
import { fitLabels } from '@/lib/viz/spacing';
import '@/app/assets.css';

// Renewals: what falls due on the company's assets over the next 90 days. One lane each for
// insurance, inspection, service and warranty; a mark per asset at its day. Red is overdue, amber is
// within 30 days. A mark lights its asset's row; picking it (or a lane) filters the register.

type Read = { title: React.ReactNode; detail?: React.ReactNode; action?: ReadoutAction | null };

export function renewalPickLabel(pick: Pick | null, assets: readonly Asset[] | undefined): string | null {
  if (!pick) return null;
  if (pick.kind === 'renewal') return pick.id in RENEWAL ? `${RENEWAL[pick.id as RenewalWhat]} coming up` : null;
  const a = assets?.find((x) => x.id === pick.id);
  return pick.kind === 'asset' && a ? `${a.tag} · ${a.name}` : null;
}

export function Renewals({ assets, linked, onPick, hrefOf }: {
  /** The register's assets; each carries what is due within 90 days. */
  assets: Asset[];
  linked: Linked;
  onPick: (p: Pick | null) => void;
  hrefOf: (assetId: string) => string;
}) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const narrow = W < 720;
  const { hover, setHover, pick } = linked;
  const all = useMemo(() => assets.filter((a) => a.status === 'active').flatMap((a) => a.renewals), [assets]);
  const laneH = narrow ? 24 : 28;
  const gutter = narrow ? 76 : 92;
  const l = useMemo(() => layoutRenewals(all, { width: W, gutter, laneH }), [all, W, gutter, laneH]);
  const { enter } = useEntrance('renewals', l.marks.length ? l.marks.map((m) => m.id) : null);
  if (!l.marks.length) return null;

  const hk = parseKey(hover);
  const ownPick = pick && (pick.kind === 'asset' || pick.kind === 'renewal') ? pick : null;
  const key = hk && (hk.kind === 'asset' || hk.kind === 'renewal') ? hk : ownPick;
  const lit = (m: RenewalMark) => !!key && (key.kind === 'asset' ? m.assetId === key.id : m.what === key.id);
  const dimming = !!key && l.marks.some(lit);
  const isPicked = (kind: string, id: string) => pick?.kind === kind && pick.id === id;
  const pickAsset = (r: Renewal) => onPick({ kind: 'asset', id: r.assetId, label: `${r.tag} · ${r.name}` });
  const pickLane = (what: RenewalWhat) => onPick({ kind: 'renewal', id: what, label: `${RENEWAL[what]} coming up` });

  const when = (r: Renewal) => (r.date ? ` · ${formatDate(r.date)}` : '');
  function assetRead(id: string): Read {
    const mine = l.marks.filter((m) => m.assetId === id).map((m) => m.renewal);
    const first = mine[0];
    if (!first) return { title: ' ' };
    return {
      title: `${first.tag} · ${first.name}`,
      detail: mine.map((r) => `${renewalWords(r)}${when(r)}`).join(' · '),
      action: { label: 'Open', href: hrefOf(id) },
    };
  }
  function laneRead(what: RenewalWhat): Read {
    const mine = l.marks.filter((m) => m.what === what);
    const late = mine.filter((m) => m.tone === 'critical').length;
    return {
      title: `${RENEWAL[what]} · ${plural(mine.length, 'asset')}`,
      detail: mine.length ? (late ? `${late} overdue` : `Next: ${renewalWords(mine[0]!.renewal).toLowerCase()}`) : `Nothing due in ${RENEWAL_HORIZON} days.`,
      action: mine.length && !isPicked('renewal', what) ? { label: 'Show these', onClick: () => pickLane(what) } : null,
    };
  }
  function idleRead(): Read {
    const first = [...l.marks].sort((a, b) => (a.renewal.days ?? 0) - (b.renewal.days ?? 0))[0]!.renewal;
    return { title: `${first.tag} · ${first.name}`, detail: `${renewalWords(first)}${when(first)}`, action: { label: 'Open', href: hrefOf(first.assetId) } };
  }
  const readout: Read = key?.kind === 'asset' && l.marks.some((m) => m.assetId === key.id)
    ? assetRead(key.id)
    : key?.kind === 'renewal' && RENEWAL_LANES.includes(key.id as RenewalWhat)
      ? laneRead(key.id as RenewalWhat)
      : idleRead();

  // With a pick, the count is what the table under it shows.
  const shownMarks = ownPick ? l.marks.filter((m) => renewalMatches(ownPick, { id: m.assetId, renewals: [m.renewal] })) : l.marks;
  const shownAssets = new Set(shownMarks.map((m) => m.assetId)).size;
  const shownLate = shownMarks.filter((m) => m.tone === 'critical').length;

  const keys: KeyItem[] = [...l.marks].sort((a, b) => (a.renewal.days ?? 0) - (b.renewal.days ?? 0)).map((m) => ({
    id: m.id, text: `${m.renewal.tag} ${m.renewal.name}: ${renewalWords(m.renewal)}`, pressed: isPicked('asset', m.assetId),
  }));
  const byId = new Map(l.marks.map((m) => [m.id, m]));
  const sentence = `Renewals over the next ${RENEWAL_HORIZON} days: ${RENEWAL_LANES.map((w) => `${RENEWAL[w].toLowerCase()} ${l.lanes.find((x) => x.what === w)!.count}`).join(', ')}; ${l.overdue} overdue.`;
  const H = l.height;
  // The first and last days are named first, then those between that have room.
  const byNeed = [...l.ticks].sort((a, b) => Number(b.days === 0) - Number(a.days === 0) || Number(b.days === RENEWAL_HORIZON) - Number(a.days === RENEWAL_HORIZON));
  const named = new Set(fitLabels(byNeed.map((t) => ({ days: t.days, x: t.x > l.x1 - 28 ? l.x1 : t.x, anchor: t.x > l.x1 - 28 ? 'end' as const : 'middle' as const, width: textWidth(t.label, 11) })), W, 6).map((t) => t.days));

  return (
    <VizFrame
      label={`Renewals: insurance, inspection, service and warranty over the next ${RENEWAL_HORIZON} days`}
      total={<><CountTo value={shownMarks.length} format={(n) => plural(n, 'renewal')} className="" /> on <b><CountTo value={shownAssets} format={(n) => plural(n, 'asset')} className="" /></b> in the next {RENEWAL_HORIZON} days{shownLate > 0 && <> · <span className="rn-late">{shownLate} overdue</span></>}</>}
      readout={readout}
    >
      <div ref={box} className="rn">
        <svg className="viz-svg rn-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined}
          onPointerLeave={() => setHover(null)}>
          {l.overdue > 0 && <rect className="rn-pocket" x={l.x0} y={4} width={l.xToday - l.x0 - 4} height={laneH * l.lanes.length} rx={6} />}
          {l.lanes.map((ln) => (
            <g key={ln.what} className="rn-lane" data-on={(hk?.kind === 'renewal' && hk.id === ln.what) || isPicked('renewal', ln.what) ? '' : undefined}
              onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`renewal:${ln.what}`); }} onPointerLeave={() => setHover(null)}
              onClick={() => ln.count && pickLane(ln.what)}>
              <rect className="rn-lane-hit" x={0} y={ln.top} width={gutter - 8} height={laneH} rx={6} />
              <text className="rn-lane-name" x={4} y={ln.mid + 4}>{RENEWAL[ln.what]}</text>
              <line className="rn-lane-base" x1={l.xToday} x2={l.x1} y1={ln.mid + 0.5} y2={ln.mid + 0.5} />
            </g>
          ))}
          {l.ticks.map((t) => (
            <g key={t.days}>
              <line className={t.days === 0 ? 'rn-tick rn-tick-today' : 'rn-tick'} x1={t.x} x2={t.x} y1={4} y2={4 + laneH * l.lanes.length} />
              {named.has(t.days) && <text className="rn-tick-label" x={t.x > l.x1 - 28 ? l.x1 : t.x} y={H - 3} textAnchor={t.x > l.x1 - 28 ? 'end' : 'middle'}>{t.label}</text>}
            </g>
          ))}
          {l.overdue > 0 && <text className="rn-tick-label rn-late" x={l.x0 + (l.xToday - l.x0 - 4) / 2} y={H - 3} textAnchor="middle">{narrow ? 'Late' : 'Overdue'}</text>}
          {l.marks.map((m, i) => (
            <g key={m.id} className={enter(m.id) ? 'rn-enter' : undefined} style={{ '--d': stagger(i) } as React.CSSProperties}>
              <g className="viz-move" style={{ transform: `translate(${m.x}px, ${m.y}px)` }}>
                <g className={`viz-mark rn-mark rn-${m.tone}`} data-id={m.id} data-hot={lit(m) || undefined} data-picked={isPicked('asset', m.assetId) || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`asset:${m.assetId}`); }} onPointerLeave={() => setHover(null)}
                  onClick={() => pickAsset(m.renewal)}>
                  <circle className="rn-hit" r={12} />
                  <circle className="rn-dot" r={narrow ? 4.5 : 5.5} />
                </g>
              </g>
            </g>
          ))}
        </svg>
        {!narrow && <p className="rn-note">Red: overdue. Amber: within 30 days, or a service due within 1,000 km.</p>}
      </div>
      <VizKeys label="Renewals, soonest first" items={keys} onHover={(id) => setHover(id && byId.has(id) ? `asset:${byId.get(id)!.assetId}` : null)}
        onActivate={(id) => { const m = byId.get(id); if (m) pickAsset(m.renewal); }} />
    </VizFrame>
  );
}

export { renewalKey };
