'use client';

import { useMemo, useRef } from 'react';
import { DayBand } from '@/components/viz/DayBand';
import { StepLine } from '@/components/viz/StepLine';
import { CountTo } from '@/components/viz/CountTo';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import type { Linked, Pick } from '@/lib/linked';
import type { BoxDetail, Movement, Voucher } from '@/lib/pettycash';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { layoutFloatLine, spentOver } from '@/lib/viz/floatLine';
import { type KeyItem, plural, VizKeys, wholeKes } from '@/lib/viz/format';
import { dayName, shortDate } from '@/lib/viz/time';
import '@/app/viz-money.css';

// Float Line: how much is in the box, how fast it is going, and when to top it up. The box's cash
// after each movement as a stepped line under its float (dashed), over the last 60 days. Money out
// is a solid dot, a top-up a ring, a voided voucher a muted dot, a count that found a difference an
// amber dot; a count that matched is a small tick on the baseline. Vouchers waiting for approval
// hang off the end: what the box would hold once they are paid.

type Read = { title: React.ReactNode; detail?: React.ReactNode; action?: ReadoutAction | null };

const fig = (c: number) => wholeKes(c);
const kes = (c: number) => `KES\u00a0${wholeKes(c)}`;

/** The kinds of pick the Float Line makes: one movement, or a day. */
export const FLOAT_PICKS = ['move', 'day'] as const;

/** Whether a movement belongs to a pick. */
export function movementMatchesPick(pick: Pick, m: Movement) {
  return pick.kind === 'move' ? m.id === pick.id : pick.kind === 'day' ? m.date === pick.id : false;
}

/** Whether a voucher belongs to a pick: the voucher behind a picked movement, or one dated on a picked day. */
export function voucherMatchesPick(pick: Pick, v: Voucher, movements: readonly Movement[]) {
  if (pick.kind === 'day') return v.date === pick.id;
  if (pick.kind === 'move') return movements.some((m) => m.id === pick.id && m.sourceId === v.id);
  return false;
}

export function FloatLine({ box, today, linked, onPick, onShowVoucher, topUp }: {
  box: BoxDetail;
  /** Today in Kenya. */
  today: string;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  onShowVoucher: (v: Voucher) => void;
  /** Opens the top-up sheet, when the person may top up. */
  topUp: (() => void) | null;
}) {
  const [frame, W] = useWidth<HTMLDivElement>(800);
  const narrow = W < 720;
  const H = narrow ? 160 : 200;
  const { hover, setHover, pick } = linked;

  const waiting = useMemo(() => box.vouchers.filter((v) => v.status === 'awaiting_approval'), [box.vouchers]);
  const waitingSum = waiting.reduce((t, v) => t + v.amount, 0);
  const balanced = useMemo(() => box.counts.filter((c) => c.status === 'balanced').map((c) => ({ id: c.id, date: c.date })), [box.counts]);
  const l = useMemo(
    () => layoutFloatLine({ movements: box.movements, float: box.float, balancedCounts: balanced, waiting: { count: waiting.length, amount: waitingSum }, today, width: W, height: H, padRight: waiting.length ? 32 : 10 }),
    [box.movements, box.float, balanced, waiting.length, waitingSum, today, W, H],
  );
  const byId = useMemo(() => new Map(box.movements.map((m) => [m.id, m])), [box.movements]);
  const voucherOf = (m: Movement) => (m.kind === 'voucher' || m.kind === 'void' ? box.vouchers.find((v) => v.id === m.sourceId) ?? null : null);
  // The first load draws the line, then its marks; later, only what is new. Another box cross-fades.
  const { enter, swapped } = useEntrance(box.id, ['line', ...l.marks.map((m) => m.id), ...l.ticks.map((t) => `t:${t.id}`), ...(l.waiting ? ['wait'] : [])]);
  const first = enter('line');

  // A new movement at the end: only the new step draws on.
  const prev = useRef<{ box: string; ids: string[]; points: number; growFrom: number | null }>({ box: box.id, ids: box.movements.map((m) => m.id), points: l.points.length, growFrom: null });
  const ids = box.movements.map((m) => m.id);
  if (prev.current.box !== box.id) prev.current = { box: box.id, ids, points: l.points.length, growFrom: null };
  else if (ids.length > prev.current.ids.length && prev.current.ids.every((id, i) => ids[i] === id)) {
    prev.current = { box: box.id, ids, points: l.points.length, growFrom: prev.current.points - 2 };
  } else if (ids.join() !== prev.current.ids.join()) prev.current = { box: box.id, ids, points: l.points.length, growFrom: null };

  const hoverMove = hover?.startsWith('m:') ? byId.get(hover.slice(2)) : undefined;
  const hoverDay = hover?.startsWith('day:') ? hover.slice(4) : null;
  const lit: ((m: { id: string; date: string }) => boolean) | null = hoverMove
    ? (m) => m.id === hoverMove.id
    : hoverDay
      ? (m) => m.date === hoverDay
      : hover === 'wait'
        ? () => false
        : pick && (pick.kind === 'move' || pick.kind === 'day')
          ? (m) => (pick.kind === 'move' ? m.id === pick.id : m.date === pick.id)
          : null;

  const pickMove = (m: Movement) => onPick({ kind: 'move', id: m.id, label: m.memo });
  const pickDay = (iso: string) => onPick({ kind: 'day', id: iso, label: `${dayName(iso)} ${shortDate(iso)}` });

  // ------------------------------------------------------------- readout

  const out = spentOver(box.movements, today, 28);
  function moveRead(m: Movement): Read {
    const v = voucherOf(m);
    const when = shortDate(m.date);
    const left = `${fig(m.balance)} left`;
    if (m.kind === 'voucher' && v) return { title: `${v.number} · ${v.description}`, detail: `${fig(-m.amount)} out to ${v.payee} · ${left} · ${when}`, action: { label: 'Show voucher', onClick: () => onShowVoucher(v) } };
    if (m.kind === 'void' && v) return { title: `${v.number} voided`, detail: `${fig(m.amount)} back in the box · ${left} · ${when}`, action: { label: 'Show voucher', onClick: () => onShowVoucher(v) } };
    if (m.kind === 'topup') return { title: m.memo, detail: `${fig(m.amount)} in · ${left} · ${when}`, action: null };
    if (m.kind === 'count') return { title: `Cash count: ${fig(Math.abs(m.amount))} ${m.amount < 0 ? 'short' : 'over'}`, detail: `${left} · ${when}`, action: null };
    return { title: m.memo, detail: `${fig(Math.abs(m.amount))} ${m.amount < 0 ? 'out' : 'in'} · ${left} · ${when}`, action: null };
  }
  function dayRead(iso: string): Read {
    const list = box.movements.filter((m) => m.date === iso);
    const counted = balanced.some((c) => c.date === iso);
    if (!list.length) return { title: `${dayName(iso)} ${shortDate(iso)}`, detail: counted ? 'Counted: the cash matched the books.' : 'Nothing in or out.', action: null };
    const outs = list.filter((m) => m.amount < 0).reduce((t, m) => t - m.amount, 0);
    const ins = list.filter((m) => m.amount > 0).reduce((t, m) => t + m.amount, 0);
    return {
      title: `${dayName(iso)} ${shortDate(iso)} · ${plural(list.length, 'movement')}`,
      detail: [outs ? `${fig(outs)} out` : null, ins ? `${fig(ins)} in` : null, `${fig(list[list.length - 1]!.balance)} left`].filter(Boolean).join(' · '),
      action: pick?.kind === 'day' && pick.id === iso ? null : { label: 'Show these', onClick: () => pickDay(iso) },
    };
  }
  function waitRead(): Read {
    const names = waiting.map((v) => `${v.number} ${v.payee}`).join(', ');
    return { title: `${plural(waiting.length, 'voucher')} waiting for approval · would leave ${fig(box.balance - waitingSum)}`, detail: names, action: waiting.length === 1 ? { label: 'Show voucher', onClick: () => onShowVoucher(waiting[0]!) } : null };
  }
  function idleRead(): Read {
    if (!box.movements.length) return { title: 'No cash has moved yet', detail: 'Top up the box to start.', action: topUp ? { label: 'Top up', onClick: topUp } : null };
    return {
      title: `${kes(out)} went out in the last 28 days${out ? `, about ${fig(Math.round(out / 4))} a week` : ''}.`,
      detail: box.toTopUp > 0 ? `A top-up of ${fig(box.toTopUp)} fills it to the float.` : 'The box holds its full float.',
      action: topUp && box.toTopUp > 0 ? { label: 'Top up', onClick: topUp } : null,
    };
  }
  const readout: Read = hoverMove
    ? moveRead(hoverMove)
    : hoverDay
      ? dayRead(hoverDay)
      : hover === 'wait' && waiting.length
        ? waitRead()
        : pick?.kind === 'move' && byId.has(pick.id)
          ? moveRead(byId.get(pick.id)!)
          : pick?.kind === 'day'
            ? dayRead(pick.id)
            : idleRead();

  // ------------------------------------------------------------- keys

  const keys: KeyItem[] = [
    ...(waiting.length ? [{ id: 'wait', text: `${plural(waiting.length, 'voucher')} waiting for approval, ${kes(waitingSum)}, would leave ${kes(box.balance - waitingSum)}` }] : []),
    ...[...l.marks].reverse().map((mk) => {
      const m = byId.get(mk.id)!;
      return { id: `m:${m.id}`, text: `${shortDate(m.date)}: ${m.memo}, ${fig(Math.abs(m.amount))} ${m.amount < 0 ? 'out' : 'in'}, ${fig(m.balance)} left`, pressed: pick?.kind === 'move' && pick.id === m.id };
    }),
  ];
  const activate = (id: string) => {
    if (id === 'wait') return waiting.length === 1 ? onShowVoucher(waiting[0]!) : undefined;
    const m = byId.get(id.slice(2));
    if (m) pickMove(m);
  };

  const sentence = `Cash in ${box.name} over ${l.from === today ? 'today' : `the days since ${shortDate(l.from)}`} against its ${kes(box.float)} float. ${kes(box.balance)} now.`;

  // ------------------------------------------------------------- drawing

  const r = narrow ? 4.5 : 3.5;
  const hit = narrow ? 14 : 9;
  const area = l.points.length > 1 ? `M${l.points[0]!.x},${l.zeroY}${l.points.map((p) => `L${p.x},${p.y}`).join('')}L${l.points[l.points.length - 1]!.x},${l.zeroY}Z` : '';
  const lineDone = 420;
  const floatLabel = `Float ${fig(box.float)}`;

  const svg = (
    <svg className="viz-svg fl-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={sentence} data-hovering={lit || hover === 'wait' ? '' : undefined}
      onPointerLeave={() => setHover(null)}>
      <DayBand from={l.from} to={l.to} today={today} x0={l.x0} x1={l.x1} y0={l.y0} y1={l.y1} labels="ends" labelY={H - 4}
        onDayHover={(d) => setHover(d ? `day:${d}` : null)} onDayPick={pickDay} hotDay={hoverDay} pickedDay={pick?.kind === 'day' ? pick.id : null} />
      <line className="fl-float" x1={l.x0} x2={W - 4} y1={l.floatY} y2={l.floatY} />
      <line className="fl-zero" x1={l.x0} x2={l.x1} y1={l.zeroY + 0.5} y2={l.zeroY + 0.5} />
      {box.movements.length === 0 ? (
        <text className="fl-empty" x={(l.x0 + l.x1) / 2} y={(l.floatY + l.zeroY) / 2 + 4} textAnchor="middle">No cash has moved yet. Top up the box to start.</text>
      ) : (
        <>
          <path className={`fl-area${first ? ' viz-enter-fade' : ''}`} d={area} />
          <StepLine points={l.points} className="fl-line" first={first} growFrom={prev.current.growFrom} />
        </>
      )}
      {l.ticks.map((t, i) => (
        <g key={t.id} className={enter(`t:${t.id}`) ? 'viz-enter-fade' : undefined} style={{ '--d': `${lineDone + Math.min(i, 12) * 18}ms` } as React.CSSProperties}>
          <line className="fl-tick" x1={t.x} x2={t.x} y1={l.zeroY - 6} y2={l.zeroY} />
        </g>
      ))}
      {l.marks.map((mk, i) => {
        const m = byId.get(mk.id)!;
        // A movement just added pops in as its step finishes drawing; on the first load, after the line.
        const added = prev.current.growFrom !== null && i === l.marks.length - 1;
        return (
          <g key={mk.id} className={enter(mk.id) ? 'viz-enter-pop' : undefined} style={{ '--d': added ? '240ms' : `${lineDone + Math.min(i, 12) * 18}ms` } as React.CSSProperties}>
            <g className={`viz-mark fl-mark fl-${m.kind}${m.kind === 'count' && m.amount !== 0 ? ' fl-diff' : ''}`} data-hot={lit?.(m) || undefined}
              data-picked={(pick?.kind === 'move' && pick.id === m.id) || undefined}
              onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`m:${m.id}`); }} onPointerLeave={() => setHover(null)}
              onClick={(e) => { e.stopPropagation(); pickMove(m); }}>
              <circle className="fl-hit" cx={mk.x} cy={mk.y} r={hit} />
              <circle className="fl-dot" cx={mk.x} cy={mk.y} r={m.kind === 'topup' ? r - 0.75 : r} />
            </g>
          </g>
        );
      })}
      {l.waiting && (
        <g className={enter('wait') ? 'viz-enter-fade' : undefined} style={{ '--d': `${lineDone + Math.min(l.marks.length, 12) * 18 + 120}ms` } as React.CSSProperties}>
          <g className="viz-mark fl-wait" data-hot={hover === 'wait' || undefined}
            onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover('wait'); }} onPointerLeave={() => setHover(null)}
            onClick={() => (waiting.length === 1 ? onShowVoucher(waiting[0]!) : undefined)}>
            <line className="fl-wait-hit" x1={l.waiting.x} x2={l.waiting.x} y1={l.waiting.fromY} y2={l.waiting.toY} />
            <path className="fl-wait-line" d={`M${l.points[l.points.length - 1]!.x},${l.waiting.fromY}H${l.waiting.x}V${l.waiting.toY}`} />
            <circle className="fl-wait-dot" cx={l.waiting.x} cy={l.waiting.toY} r={r} />
            {!narrow && (
              <text className="fl-wait-label" x={Math.min(l.waiting.x - 9, l.points[l.points.length - 1]!.x - 7)} y={l.waiting.toY + 4} textAnchor="end">
                {waiting.length} waiting · would leave {fig(l.waiting.after)}
              </text>
            )}
          </g>
        </g>
      )}
      {/* Last, so the line never runs over it. */}
      <text className="fl-float-label" x={l.x0 + 2} y={l.floatY - 5}>{floatLabel}</text>
    </svg>
  );

  return (
    <VizFrame
      label={`Float Line: the cash in ${box.name} over time, against its float`}
      total={<><b><CountTo value={box.balance} format={kes} /></b> in {box.name}{box.toTopUp > 0 && <> · <b><CountTo value={box.toTopUp} format={kes} /></b> to top up to the float</>}</>}
      aside={(
        <span className="viz-key-row">
          <span className="viz-key"><svg width="10" height="10" aria-hidden><circle cx="5" cy="5" r="3.5" className="fl-key-out" /></svg>Out</span>
          <span className="viz-key"><svg width="10" height="10" aria-hidden><circle cx="5" cy="5" r="3" className="fl-key-in" /></svg>Top-up</span>
          {waiting.length > 0 && <span className="viz-key"><svg width="10" height="12" aria-hidden><path d="M5,1V8" className="fl-wait-line" /><circle cx="5" cy="9" r="2.5" className="fl-wait-dot" /></svg>Waiting for approval</span>}
        </span>
      )}
      readout={readout}
    >
      <div ref={frame} className="fl">
        {/* Another box: the plot cross-fades rather than drawing again. */}
        <div key={box.id} className={swapped ? 'viz-swap' : undefined}>{svg}</div>
      </div>
      <VizKeys label={`Movements in ${box.name}, newest first`} items={keys} onHover={setHover} onActivate={activate} />
    </VizFrame>
  );
}
