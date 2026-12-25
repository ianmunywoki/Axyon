'use client';

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CountTo } from '@/components/viz/CountTo';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import type { Linked, Pick } from '@/lib/linked';
import type { Claim } from '@/lib/pettycash';
import { stagger } from '@/lib/motion';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { fitText, type KeyItem, plural, textWidth, VizKeys, wholeKes } from '@/lib/viz/format';
import { shortDate } from '@/lib/viz/time';
import { CLAIM_SLOW_DAYS, kenyaDay, type Lane, layoutWaitingLine, type WaitingBlock } from '@/lib/viz/waitingLine';
import '@/app/viz-money.css';

// Waiting Line (claims, for approvers): who has waited longest for their money, and whether it is a
// decision or a payment they are waiting for. Each claim still waiting is a block as wide as its
// total, its right end at the days since it was sent; red from two weeks.

type Read = { title: React.ReactNode; detail?: React.ReactNode; action?: ReadoutAction | null };

const kes = (c: number) => `KES\u00a0${wholeKes(c)}`;
const LANE_WORDS: Record<Lane, string> = { submitted: 'To approve', approved: 'To pay' };

/** The kinds of pick the Waiting Line makes: one claim, or a lane. */
export const CLAIM_PICKS = ['claim', 'lane'] as const;

export function claimMatchesPick(pick: Pick, c: Claim) {
  if (pick.kind === 'claim') return c.id === pick.id;
  if (pick.kind === 'lane') return (pick.id === 'submitted' || pick.id === 'approved') && c.status === pick.id;
  return false;
}

export function claimPickLabel(pick: Pick | null, claims: readonly Claim[] | undefined): string | null {
  if (!pick) return null;
  if (pick.kind === 'lane') return pick.id === 'submitted' ? 'Claims to approve' : pick.id === 'approved' ? 'Claims to pay' : null;
  const c = claims?.find((x) => x.id === pick.id);
  return pick.kind === 'claim' && c ? `${c.number} · ${c.claimant}` : null;
}

export function WaitingLine({ claims, today, linked, onPick, onOpen }: {
  /** Claims waiting: sent (to approve) and approved (to pay). */
  claims: Claim[];
  today: string;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  /** Opens the claim's sheet, where it is decided or paid. */
  onOpen: (c: Claim) => void;
}) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const narrow = W < 720;
  const { hover, setHover, pick } = linked;
  const live = useMemo(() => claims.filter((c) => c.status === 'submitted' || c.status === 'approved'), [claims]);
  const byId = useMemo(() => new Map(live.map((c) => [c.id, c])), [live]);
  const firstName = (c: Claim) => c.claimant.split(' ')[0] ?? c.claimant;
  const blockH = narrow ? 12 : 16;
  const rowGap = narrow ? 2 : 3;
  const laneH = narrow ? 44 : 56;
  const gutter = narrow ? 72 : 84;
  const H = 4 + laneH * 2 + 18;
  const l = useMemo(
    () => layoutWaitingLine(live.map((c) => ({ id: c.id, status: c.status as Lane, total: c.total, sentOn: kenyaDay(c.submittedAt) })), {
      today, width: W, gutter, laneH, blockH, rowGap,
      measure: (t) => textWidth(t, 11),
      labelOf: narrow ? undefined : (c, days) => `${firstName(byId.get(c.id)!)} · ${wholeKes(c.total)} · ${plural(days, 'day')}`,
    }),
    [live, byId, today, W, gutter, laneH, blockH, rowGap, narrow],
  );
  const { enter } = useEntrance('claims', live.length ? l.blocks.map((b) => b.id) : null);

  // A claim paid (or turned down) fades out where it was, rather than vanishing.
  const [ghosts, setGhosts] = useState<WaitingBlock[]>([]);
  const last = useRef(new Map<string, WaitingBlock>());
  // Before paint, so the claim never blinks out first.
  useLayoutEffect(() => {
    const now = new Map(l.blocks.map((b) => [b.id, b]));
    const gone = [...last.current.values()].filter((b) => !now.has(b.id) && !byId.has(b.id));
    last.current = now;
    if (!gone.length) return;
    setGhosts(gone);
    const t = setTimeout(() => setGhosts([]), 400);
    return () => clearTimeout(t);
  }, [l.blocks, byId]);

  const hoverLane = hover?.startsWith('lane:') ? (hover.slice(5) as Lane) : null;
  const lit: ((id: string) => boolean) | null = hover && (byId.has(hover) || hoverLane)
    ? (id) => id === hover || byId.get(id)?.status === hoverLane
    : pick && (pick.kind === 'claim' || pick.kind === 'lane')
      ? (id) => { const c = byId.get(id); return !!c && claimMatchesPick(pick, c); }
      : null;

  const pickClaim = (c: Claim) => onPick({ kind: 'claim', id: c.id, label: `${c.number} · ${c.claimant}` });
  const pickLane = (lane: Lane) => onPick({ kind: 'lane', id: lane, label: lane === 'submitted' ? 'Claims to approve' : 'Claims to pay' });
  const isPicked = (kind: string, id: string) => pick?.kind === kind && pick.id === id;

  // ------------------------------------------------------------- readout

  const daysOf = (c: Claim) => l.blocks.find((b) => b.id === c.id)?.days ?? Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${kenyaDay(c.submittedAt)}T00:00:00Z`)) / 86_400_000));
  const act = (c: Claim): ReadoutAction => ({ label: c.status === 'submitted' ? 'Decide' : 'Pay', onClick: () => onOpen(c) });
  function claimRead(c: Claim): Read {
    const d = daysOf(c);
    return {
      title: `${c.number} · ${c.claimant}`,
      detail: `${c.title} · ${kes(c.total)} · sent ${shortDate(kenyaDay(c.submittedAt))}, ${d === 0 ? 'today' : `${plural(d, 'day')} ago`} · ${c.status === 'submitted' ? 'waiting for a decision' : 'approved, waiting to be paid'}`,
      action: act(c),
    };
  }
  function laneRead(lane: Lane): Read {
    const x = l.lanes.find((k) => k.lane === lane)!;
    return {
      title: `${LANE_WORDS[lane]} · ${plural(x.count, 'claim')}`,
      detail: x.count ? kes(x.total) : 'Nothing here.',
      action: x.count && !isPicked('lane', lane) ? { label: 'Show these', onClick: () => pickLane(lane) } : null,
    };
  }
  function idleRead(): Read {
    const oldest = [...l.blocks].sort((a, b) => b.days - a.days)[0];
    const c = oldest ? byId.get(oldest.id) : undefined;
    if (!c || !oldest) return { title: ' ' };
    return {
      title: `${c.claimant} has waited longest: ${plural(oldest.days, 'day')}`,
      detail: `${c.number} · ${kes(c.total)} · ${c.status === 'submitted' ? 'waiting for a decision' : 'approved, waiting to be paid'}`,
      action: act(c),
    };
  }
  const readout: Read = hover && byId.has(hover)
    ? claimRead(byId.get(hover)!)
    : hoverLane
      ? laneRead(hoverLane)
      : pick?.kind === 'claim' && byId.has(pick.id)
        ? claimRead(byId.get(pick.id)!)
        : pick?.kind === 'lane' && (pick.id === 'submitted' || pick.id === 'approved')
          ? laneRead(pick.id)
          : idleRead();

  if (!live.length && !ghosts.length) return null;

  // With a pick, the total line is what the table under it shows.
  const pickedClaims = pick && (pick.kind === 'claim' || pick.kind === 'lane') ? live.filter((c) => claimMatchesPick(pick, c)) : null;
  const shown = pickedClaims
    ? { count: pickedClaims.length, total: pickedClaims.reduce((t, c) => t + c.total, 0), oldest: Math.max(0, ...pickedClaims.map(daysOf)) }
    : { count: live.length, total: l.total, oldest: l.oldest };

  const keys: KeyItem[] = [...l.blocks].sort((a, b) => b.days - a.days).map((b) => {
    const c = byId.get(b.id)!;
    return { id: b.id, text: `${c.claimant}, ${kes(c.total)}, ${plural(b.days, 'day')}, ${c.status === 'submitted' ? 'to approve' : 'to pay'}`, pressed: isPicked('claim', c.id) };
  });
  const toApprove = l.lanes[0]!.count;
  const toPay = l.lanes[1]!.count;
  const sentence = `Claims waiting by days since they were sent: ${toApprove} to approve, ${toPay} to pay, oldest ${plural(l.oldest, 'day')}.`;

  const blockEl = (b: WaitingBlock, i: number, ghost = false) => {
    const c = byId.get(b.id);
    const name = c ? `${firstName(c)} · ${wholeKes(c.total)} · ${plural(b.days, 'day')}` : '';
    const on = !ghost && enter(b.id);
    const pad = Math.max(0, (28 - b.h) / 2);
    return (
      <g key={b.id} className={ghost ? 'wl-leave' : on ? 'wl-enter' : undefined}
        style={{ '--d': stagger(i), '--from': `${-(b.x - l.x0)}px` } as React.CSSProperties}>
        <g className="viz-move" style={{ transform: `translate(${b.x}px, ${b.y}px)` }}>
          <g className={`viz-mark wl-block${b.slow ? ' wl-slow' : ''}`} data-id={b.id} data-hot={lit?.(b.id) || undefined} data-picked={isPicked('claim', b.id) || undefined}
            onPointerEnter={(e) => { if (e.pointerType !== 'touch' && c) setHover(b.id); }} onPointerLeave={() => setHover(null)}
            onClick={() => c && pickClaim(c)}>
            <rect className="wl-hit" x={-2} y={-pad} width={b.w + 4} height={b.h + pad * 2} />
            <rect className="wl-rect" width={b.w} height={b.h} rx={4} />
          </g>
          {b.label && c && (
            <text className="wl-label" x={b.label.x - b.x} y={b.h - 4} textAnchor={b.label.anchor}>{fitText(name, 200, 11) ?? ''}</text>
          )}
        </g>
      </g>
    );
  };

  return (
    <VizFrame
      label="Waiting Line: claims waiting, by days since they were sent"
      total={<><CountTo value={shown.count} format={(n) => plural(n, 'claim')} className="" /> waiting · <b><CountTo value={shown.total} format={kes} /></b>{shown.count > 0 && <> · oldest <CountTo value={shown.oldest} format={(n) => plural(n, 'day')} className="" /></>}</>}
      readout={readout}
    >
      <div ref={box} className="wl">
        <svg className="viz-svg wl-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={sentence} data-hovering={lit ? '' : undefined}
          onPointerLeave={() => setHover(null)}>
          {l.lanes.map((ln) => (
            <g key={ln.lane} className="wl-lane" data-on={hoverLane === ln.lane || isPicked('lane', ln.lane) ? '' : undefined}
              onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`lane:${ln.lane}`); }} onPointerLeave={() => setHover(null)}
              onClick={() => ln.count && pickLane(ln.lane)}>
              <rect className="wl-lane-hit" x={0} y={ln.top} width={gutter - 8} height={laneH} rx={6} />
              <text className="wl-lane-name" x={0} y={ln.base - (narrow ? 2 : 4)}>{LANE_WORDS[ln.lane]}</text>
              <line className="wl-lane-base" x1={l.x0} x2={l.x1} y1={ln.base + 0.5} y2={ln.base + 0.5} />
            </g>
          ))}
          {l.ticks.map((t) => (
            <g key={t.days}>
              <line className={t.slow ? 'wl-tick wl-tick-slow' : 'wl-tick'} x1={t.x} x2={t.x} y1={4} y2={l.lanes[1]!.base} />
              <text className={t.slow ? 'wl-tick-label wl-tick-slow' : 'wl-tick-label'} x={t.x > l.x1 - 24 ? l.x1 : t.x} y={H - 3} textAnchor={t.x > l.x1 - 24 ? 'end' : 'middle'}>{t.label}</text>
            </g>
          ))}
          {/* Where the days start, when there is room beside the first tick. */}
          {(l.ticks[0]?.x ?? Infinity) - l.x0 >= 90 && <text className="wl-tick-label" x={l.x0} y={H - 3}>Sent today</text>}
          {l.blocks.map((b, i) => blockEl(b, i))}
          {ghosts.map((b, i) => blockEl(b, i, true))}
          {l.pooled.map((p) => (
            <text key={p.lane} className="wl-more" x={0} y={p.y + p.h - (narrow ? 14 : 18)}
              onClick={() => pickLane(p.lane)}>+{p.count} more · {wholeKes(p.total)}</text>
          ))}
        </svg>
        {!narrow && <p className="wl-note">Red: waiting {CLAIM_SLOW_DAYS} days or more.</p>}
      </div>
      <VizKeys label="Claims waiting, oldest first" items={keys} onHover={setHover} onActivate={(id) => { const c = byId.get(id); if (c) pickClaim(c); }} />
    </VizFrame>
  );
}
