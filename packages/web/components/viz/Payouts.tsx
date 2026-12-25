'use client';

import { useMemo } from 'react';
import { DayBand } from '@/components/viz/DayBand';
import { VizFrame } from '@/components/viz/VizFrame';
import type { PayoutList } from '@/lib/api';
import type { Linked, Pick } from '@/lib/linked';
import { kes } from '@/lib/moneyIn';
import { payoutState } from '@/lib/payouts';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { type KeyItem, markAt, plural, VizKeys } from '@/lib/viz/format';
import { layoutPayouts } from '@/lib/viz/payouts';
import { shortDate } from '@/lib/viz/time';

const TOP = 18;
const PLOT = 168;

/** The kinds of pick this picture makes: one payout (its payments), or one payment. */
export const PAYOUT_PICKS = ['payout', 'charge'] as const;

/**
 * In and out of Paystack over 30 days: each payment stands above the line on the day the client paid,
 * each payout hangs below it on the day it was paid out. Solid is done; hollow is still with
 * Paystack, not in the books yet, or recorded by hand and not seen at Paystack yet. Pointing at a payout lights the payments it held.
 */
export function Payouts({ list, linked }: { list: PayoutList; linked: Linked }) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const { hover, setHover, pick, setPick } = linked;
  const charges = useMemo(() => [...list.holding.items, ...list.charges], [list]);
  const l = useMemo(() => layoutPayouts(charges, list.payouts, { from: list.from, to: list.asOf, width: W, top: TOP, plot: PLOT }), [charges, list, W]);
  const marks = useMemo(() => [...l.up, ...l.down], [l]);
  const { enter } = useEntrance(list.from, marks.map((m) => m.id));
  const payoutOf = useMemo(() => new Map(charges.map((c) => [c.id, c.payoutId])), [charges]);
  const chargeOf = useMemo(() => new Map(charges.map((c) => [c.id, c])), [charges]);
  const rowOf = useMemo(() => new Map(list.payouts.map((p) => [p.id, p])), [list.payouts]);

  const focus = hover ?? pick?.id ?? null;
  const known = focus && (chargeOf.has(focus) || rowOf.has(focus)) ? focus : null;
  // A payout lights its payments; a payment lights itself and the payout it went out in.
  const lit = (id: string) => id === known || payoutOf.get(id) === known || (known !== null && payoutOf.get(known) === id);
  const choose = (id: string) => {
    const p = rowOf.get(id);
    const c = chargeOf.get(id);
    const next: Pick | null = p ? { kind: 'payout', id, label: payoutLabel(p) } : c ? { kind: 'charge', id, label: c.client ?? 'Payment' } : null;
    if (next) setPick(next);
  };

  const p = known ? rowOf.get(known) : undefined;
  const c = known ? chargeOf.get(known) : undefined;
  const readout = p
    ? { title: `${payoutLabel(p)} · ${p.net === null ? '' : kes(p.net)}`, detail: `${payoutState(p).label}${p.payments ? ` · ${plural(p.payments, 'payment')}` : ''}${p.fees !== null ? ` · Paystack kept ${kes(p.fees)}` : ''}`,
        action: p.payments && !(pick?.id === p.id) ? { label: 'Show its payments', onClick: () => choose(p.id) } : null }
    : c
      ? { title: `${c.client ?? 'A payment'} · ${kes(c.amount)}`, detail: `Paid ${shortDate(c.date)} · ${c.payoutId ? `paid out ${shortDate(rowOf.get(c.payoutId)?.date ?? c.date)}` : 'still with Paystack'}${c.fee !== null ? ` · Paystack’s fee ${kes(c.fee)}` : ''}`, action: null }
      : { title: l.up.length || l.down.length ? 'Choose a payout to see the payments it held.' : 'No payments through Paystack in the last 30 days.', action: null };

  const keys: KeyItem[] = [...l.down].reverse().map((m) => ({ id: m.id, text: `${payoutLabel(rowOf.get(m.id)!)}: ${kes(m.amount)}, ${payoutState(rowOf.get(m.id)!).label.toLowerCase()}`, pressed: pick?.id === m.id }));
  const sentence = `Through Paystack in 30 days: ${kes(l.paid.amount)} paid by clients on ${plural(l.paid.count, 'payment')}, ${kes(l.out.amount)} paid out in ${plural(l.out.count, 'payout')}.`;

  return (
    <VizFrame
      label="In and out of Paystack over 30 days"
      total={<><b>{kes(l.paid.amount)}</b> paid by clients over 30 days, <b>{kes(l.out.amount)}</b> paid out to you</>}
      aside={(
        <>
          <span className="po-key"><svg width="10" height="10" aria-hidden><rect x={0.75} y={0.75} width={8.5} height={8.5} rx={2.5} className="po-solid" /></svg> Paid out</span>
          <span className="po-key"><svg width="10" height="10" aria-hidden><rect x={0.75} y={0.75} width={8.5} height={8.5} rx={2.5} className="viz-hollow" /></svg> Not yet</span>
        </>
      )}
      readout={readout}
    >
      <div ref={box} className="po">
        <svg className="viz-svg po-svg" width={W} height={l.height + 24} viewBox={`0 0 ${W} ${l.height + 24}`} role="img" aria-label={sentence} data-hovering={known ? '' : undefined}
          onPointerMove={(e) => { if (e.pointerType === 'touch') return; const id = markAt(e); if (id && id !== hover) setHover(id); }} onPointerLeave={() => setHover(null)}>
          <DayBand from={list.from} to={list.asOf} today={list.asOf} x0={0} x1={W} y0={TOP} y1={l.height} labels="weeks" />
          <line className="po-base" x1={0} x2={W} y1={l.base} y2={l.base} />
          {marks.map((m) => {
            const inset = m.waiting ? 0.75 : 0;
            return (
              <rect key={`${m.kind}-${m.id}`} className={`viz-mark ${m.waiting ? 'viz-hollow' : 'po-solid'}${enter(m.id) ? ' viz-swap' : ''}`} data-id={m.id} data-hot={(known && lit(m.id)) || undefined} data-picked={pick?.id === m.id || undefined}
                x={m.x + inset} y={m.y + inset + (m.kind === 'payout' ? 1 : -1)} width={Math.max(1, m.w - inset * 2)} height={Math.max(1, m.h - inset * 2)} rx={Math.min(3, m.w / 2, m.h / 2)}
                onPointerLeave={() => setHover(null)} onClick={() => choose(m.id)} />
            );
          })}
        </svg>
      </div>
      <VizKeys label="Payouts, newest first" items={keys} onHover={setHover} onActivate={choose} />
    </VizFrame>
  );
}

export const payoutLabel = (p: { date: string }) => `Payout of ${shortDate(p.date)}`;
