'use client';

import { useMemo } from 'react';
import { CountTo } from '@/components/viz/CountTo';
import { DayBand } from '@/components/viz/DayBand';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import type { ReceivedItem, ReceivedList } from '@/lib/api';
import { CHANNEL_SHORT } from '@/lib/labels';
import type { Linked, Pick } from '@/lib/linked';
import { stagger } from '@/lib/motion';
import { useWidth } from '@/lib/useWidth';
import { type ArrivalBlock, arrivalItems, arrivalWeeks, CHANNEL_TINT, type Channel, layoutArrivals } from '@/lib/viz/arrivals';
import { useEntrance } from '@/lib/viz/entrance';
import { compactKes, fitText, type KeyItem, markAt, plural, VizKeys, wholeKes } from '@/lib/viz/format';
import { addDays, dateSpan, dayName, mondayOf, shortDate } from '@/lib/viz/time';
import '@/app/viz-money.css';

// Arrivals (money in): what came in over the last 30 days, on which days, and how. One column per
// day; each payment a block on its date as tall as its amount, stacked. M-Pesa is solid, bank 55%,
// Wise and Paystack hollow: one hue, three steps, named in the key beside the total.

type Read = { title: React.ReactNode; detail?: React.ReactNode; action?: ReadoutAction | null };

const kes = (c: number) => `KES\u00a0${wholeKes(c)}`;
const TOP = 18;
const PLOT = 176;
const H = TOP + PLOT + 24;

/** The kinds of pick Arrivals makes: one payment, a day, a week, a way of paying. */
export const ARRIVAL_PICKS = ['receipt', 'day', 'week', 'channel'] as const;

/** Whether a payment in the table belongs to a pick. A way of paying means its payments in the 30 days. */
export function receivedMatchesPick(pick: Pick, r: ReceivedItem, from: string, to: string): boolean {
  switch (pick.kind) {
    case 'receipt':
      return r.id === pick.id;
    case 'day':
      return r.date === pick.id;
    case 'week':
      // The days of that week inside the 30 days, as the picture shows them.
      return r.date >= pick.id && r.date <= addDays(pick.id, 6) && r.date >= from && r.date <= to;
    case 'channel':
      return r.channel === pick.id && r.date >= from && r.date <= to;
    default:
      return false;
  }
}

/** Whether a payment is in focus: hovered itself, or on a hovered day, week or way of paying. */
export function receivedInFocus(hover: string | null, r: ReceivedItem, from: string, to: string): boolean {
  if (!hover) return false;
  if (hover === r.id) return true;
  const at = hover.indexOf(':');
  return at > 0 && receivedMatchesPick({ kind: hover.slice(0, at), id: hover.slice(at + 1), label: '' }, r, from, to);
}

export function receivedPickLabel(pick: Pick | null, list: ReceivedList | undefined): string | null {
  if (!pick || !list) return null;
  switch (pick.kind) {
    case 'receipt': {
      const r = list.items.find((x) => x.id === pick.id);
      return r ? `${r.number ?? 'Payment'} · ${r.client}` : null;
    }
    case 'day':
      return /^\d{4}-\d{2}-\d{2}$/.test(pick.id) ? `${dayName(pick.id)} ${shortDate(pick.id)}` : null;
    case 'week':
      return /^\d{4}-\d{2}-\d{2}$/.test(pick.id) ? `Week of ${dateSpan(pick.id, addDays(pick.id, 6))}` : null;
    case 'channel':
      return pick.id in CHANNEL_SHORT ? `${CHANNEL_SHORT[pick.id as Channel]}, last 30 days` : null;
    default:
      return null;
  }
}

const tintClass = (c: Channel) => (CHANNEL_TINT[c] === 'solid' ? 'ar-solid' : CHANNEL_TINT[c] === 'tint' ? 'viz-tint' : 'viz-hollow');

function Swatch({ channel }: { channel: Channel }) {
  return <svg width="10" height="10" aria-hidden><rect x={0.75} y={0.75} width={8.5} height={8.5} rx={2.5} className={tintClass(channel)} /></svg>;
}

export function Arrivals({ list, linked, onPick, receiptHref }: {
  list: ReceivedList;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  receiptHref: (id: string) => string;
}) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const narrow = W < 720;
  const { hover, setHover, pick } = linked;
  const { from, to } = list.arrivals;
  const today = list.asOf;

  const { mode, items } = useMemo(() => arrivalItems(list), [list]);
  const l = useMemo(() => layoutArrivals(items, { from, to, x0: 0, x1: W, top: TOP, height: PLOT }), [items, from, to, W]);
  const weeks = useMemo(() => arrivalWeeks(items, from, to, Math.max(60, W - 104 - 84)), [items, from, to, W]);
  const receipts = useMemo(() => new Map(list.items.map((r) => [r.id, r])), [list.items]);
  const itemOf = useMemo(() => new Map(items.map((it) => [it.id, it])), [items]);
  // Blocks drop in by date on the first load; after that only a payment just recorded.
  const { enter, swapped } = useEntrance(from, [...l.blocks.map((b) => b.id), ...l.pooled.map((p) => `pool:${p.date}`)]);
  const reversed = mode === 'receipt' ? list.items.filter((r) => r.reversed && r.date >= from && r.date <= to).length : 0;

  const hoverDay = hover?.startsWith('day:') ? hover.slice(4) : null;
  const hoverWeek = hover?.startsWith('week:') ? hover.slice(5) : null;
  const hoverChannel = hover?.startsWith('channel:') ? hover.slice(8) : null;
  const inPick = (b: { id: string; date: string; channel: Channel }) => {
    if (!pick) return false;
    if (pick.kind === 'receipt') return b.id === pick.id;
    if (pick.kind === 'day') return b.date === pick.id;
    if (pick.kind === 'week') return b.date >= pick.id && b.date <= addDays(pick.id, 6);
    if (pick.kind === 'channel') return b.channel === pick.id;
    return false;
  };
  // A payment hovered in the table, when the picture shows day totals: its day and way of paying.
  const hoverGroup = hover && mode === 'day' && receipts.has(hover) ? `${receipts.get(hover)!.date}|${receipts.get(hover)!.channel}` : null;
  const lit: ((b: ArrivalBlock) => boolean) | null = hover && (itemOf.has(hover) || hoverGroup || hoverDay || hoverWeek || hoverChannel)
    ? (b) => b.id === hover || b.id === hoverGroup || b.date === hoverDay || (!!hoverWeek && b.date >= hoverWeek && b.date <= addDays(hoverWeek, 6)) || b.channel === hoverChannel
    : pick && (ARRIVAL_PICKS as readonly string[]).includes(pick.kind)
      ? inPick
      : null;

  const isPicked = (kind: string, id: string) => pick?.kind === kind && pick.id === id;
  const pickDay = (iso: string) => onPick({ kind: 'day', id: iso, label: `${dayName(iso)} ${shortDate(iso)}` });
  const pickWeek = (monday: string) => onPick({ kind: 'week', id: monday, label: `Week of ${dateSpan(monday, addDays(monday, 6))}` });
  const pickChannel = (c: Channel) => onPick({ kind: 'channel', id: c, label: `${CHANNEL_SHORT[c]}, last 30 days` });
  const pickBlock = (id: string) => {
    const r = receipts.get(id);
    if (mode === 'receipt' && r) return onPick({ kind: 'receipt', id, label: `${r.number ?? 'Payment'} · ${r.client}` });
    const it = itemOf.get(id);
    if (it) pickDay(it.date);
  };

  // With a pick, the total line is what the table under it shows (inside the 30 days, reversed ones left out).
  const shownTotal = pick && (ARRIVAL_PICKS as readonly string[]).includes(pick.kind)
    ? (() => {
        if (pick.kind === 'receipt') {
          const r = receipts.get(pick.id);
          return { amount: r && !r.reversed ? r.amount : 0, count: r && !r.reversed ? 1 : 0 };
        }
        const mine = items.filter((it) => it.date >= from && it.date <= to && inPick(it));
        return { amount: mine.reduce((t, it) => t + it.amount, 0), count: mine.reduce((t, it) => t + it.count, 0) };
      })()
    : null;

  // ------------------------------------------------------------- readout

  const dayTotals = (iso: string) => l.days.find((d) => d.date === iso);
  function receiptRead(r: ReceivedItem): Read {
    return {
      title: `${r.number ?? 'Payment'} · ${r.client}`,
      detail: `${kes(r.amount)} by ${CHANNEL_SHORT[r.channel].replace(/^Bank$/, 'bank')} · ${r.invoice ? `invoice ${r.invoice.number}` : 'kept as the client’s credit'} · ${shortDate(r.date)}`,
      action: r.invoice ? { label: 'Open receipt', href: receiptHref(r.id) } : null,
    };
  }
  function groupRead(id: string): Read {
    const it = itemOf.get(id)!;
    return {
      title: `${dayName(it.date)} ${shortDate(it.date)} · ${CHANNEL_SHORT[it.channel]}`,
      detail: `${plural(it.count, 'payment')} · ${kes(it.amount)}`,
      action: isPicked('day', it.date) ? null : { label: 'Show these', onClick: () => pickDay(it.date) },
    };
  }
  function dayRead(iso: string): Read {
    const d = dayTotals(iso);
    if (!d || !d.count) return { title: `${dayName(iso)} ${shortDate(iso)}`, detail: 'Nothing came in.', action: null };
    return { title: `${dayName(iso)} ${shortDate(iso)} · ${plural(d.count, 'payment')} · ${kes(d.total)}`, action: isPicked('day', iso) ? null : { label: 'Show these', onClick: () => pickDay(iso) } };
  }
  function weekRead(monday: string): Read {
    const w = weeks.find((x) => x.monday === monday);
    if (!w || !w.count) return { title: `Week of ${dateSpan(monday, addDays(monday, 6))}`, detail: 'Nothing came in.', action: null };
    return { title: `${dateSpan(w.from, w.to)} · ${plural(w.count, 'payment')} · ${kes(w.total)}`, action: isPicked('week', monday) ? null : { label: 'Show these', onClick: () => pickWeek(monday) } };
  }
  function channelRead(c: string): Read {
    const x = l.byChannel.find((k) => k.channel === c);
    if (!x) return { title: ' ' };
    return { title: `${CHANNEL_SHORT[x.channel]} · ${plural(x.count, 'payment')} · ${kes(x.amount)}`, detail: 'Over the last 30 days.', action: isPicked('channel', c) ? null : { label: 'Show these', onClick: () => pickChannel(x.channel) } };
  }
  function idleRead(): Read {
    if (!l.count) return { title: 'Nothing has come in during the last 30 days.', action: null };
    const best = [...l.days].sort((a, b) => b.total - a.total || b.date.localeCompare(a.date))[0]!;
    return { title: `Best day: ${dayName(best.date)} ${shortDate(best.date)} · ${plural(best.count, 'payment')} · ${kes(best.total)}`, action: isPicked('day', best.date) ? null : { label: 'Show these', onClick: () => pickDay(best.date) } };
  }
  const readout: Read = hover && receipts.has(hover) && mode === 'receipt'
    ? receiptRead(receipts.get(hover)!)
    : hover && itemOf.has(hover)
      ? groupRead(hover)
      : hoverDay
        ? dayRead(hoverDay)
        : hoverWeek
          ? weekRead(hoverWeek)
          : hoverChannel
            ? channelRead(hoverChannel)
            : pick?.kind === 'receipt' && receipts.has(pick.id)
              ? receiptRead(receipts.get(pick.id)!)
              : pick?.kind === 'day'
                ? dayRead(pick.id)
                : pick?.kind === 'week'
                  ? weekRead(pick.id)
                  : pick?.kind === 'channel'
                    ? channelRead(pick.id)
                    : idleRead();

  // ------------------------------------------------------------- keys

  const keys: KeyItem[] = [...l.days].filter((d) => d.count).reverse().map((d) => ({
    id: `day:${d.date}`,
    text: `${dayName(d.date)} ${shortDate(d.date)}: ${plural(d.count, 'payment')}, ${kes(d.total)}`,
    pressed: isPicked('day', d.date),
  }));

  const sentence = `Payments received each day for 30 days, by method. ${kes(list.last30)} on ${plural(l.count, 'payment')}.`;

  // ------------------------------------------------------------- pointer

  const onMove = (e: React.PointerEvent) => {
    if (e.pointerType === 'touch') return;
    const id = markAt(e);
    if (id && id !== hover) setHover(id);
  };

  const blocksEl = l.blocks.map((b) => {
    return (
      <g key={b.id} className={enter(b.id) ? 'viz-enter-drop' : undefined} style={{ '--d': stagger(l.days.findIndex((d) => d.date === b.date)) } as React.CSSProperties}>
        <rect className={`viz-mark ar-block ${tintClass(b.channel)}`} data-id={b.id} data-hot={lit?.(b) || undefined} data-picked={isPicked('receipt', b.id) || undefined}
          x={b.x + (CHANNEL_TINT[b.channel] === 'hollow' ? 0.75 : 0)} y={b.y + (CHANNEL_TINT[b.channel] === 'hollow' ? 0.75 : 0)}
          width={Math.max(1, b.w - (CHANNEL_TINT[b.channel] === 'hollow' ? 1.5 : 0))} height={Math.max(1, b.h - (CHANNEL_TINT[b.channel] === 'hollow' ? 1.5 : 0))}
          rx={Math.min(3, b.w / 2, b.h / 2)}
          onPointerLeave={() => setHover(null)} onClick={(e) => { e.stopPropagation(); pickBlock(b.id); }} />
      </g>
    );
  });

  const wide = (
    <svg className="viz-svg ar-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={sentence} data-hovering={lit ? '' : undefined}
      onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
      <DayBand from={from} to={to} today={today} x0={0} x1={W} y0={TOP} y1={l.base} labels="weeks"
        onDayHover={(d) => setHover(d ? `day:${d}` : null)} onDayPick={pickDay} hotDay={hoverDay} pickedDay={pick?.kind === 'day' ? pick.id : null}
        onTickPick={(iso) => pickWeek(mondayOf(iso))} hotTick={hoverWeek} pickedTick={pick?.kind === 'week' ? pick.id : null} />
      <line className="ar-base" x1={0} x2={W} y1={l.base + 0.5} y2={l.base + 0.5} />
      {l.count === 0 && <text className="ar-empty" x={W / 2} y={TOP + PLOT / 2} textAnchor="middle">Nothing has come in during the last 30 days.</text>}
      {blocksEl}
      {l.pooled.map((p) => (
        <g key={`pool-${p.date}`} className={enter(`pool:${p.date}`) ? 'viz-enter-drop' : undefined} style={{ '--d': stagger(l.days.findIndex((d) => d.date === p.date)) } as React.CSSProperties}>
          <rect className="viz-mark ar-pool" data-hot={(lit && p.ids.some((id) => { const b = l.blocks.find((k) => k.id === id); return b ? lit(b) : false; })) || undefined}
            x={p.x + 0.75} y={p.y + 0.75} width={Math.max(1, p.w - 1.5)} height={Math.max(1, p.h - 1.5)} rx={Math.min(3, p.w / 2)}
            onClick={() => pickDay(p.date)} />
        </g>
      ))}
    </svg>
  );

  const list5 = (
    <ul className="ar-weeks" aria-label={sentence}>
      {l.count === 0 && <li className="ar-empty-note">Nothing has come in during the last 30 days.</li>}
      {l.count > 0 && weeks.map((w) => {
        const barW = Math.max(60, W - 104 - 84);
        return (
          <li key={w.monday}>
            <button type="button" className="ar-week" aria-pressed={isPicked('week', w.monday)} disabled={!w.count}
              data-hot={hoverWeek === w.monday || undefined}
              aria-label={`${dateSpan(w.from, w.to)}: ${w.count ? `${plural(w.count, 'payment')}, ${kes(w.total)}` : 'nothing came in'}`}
              onClick={() => pickWeek(w.monday)}>
              <span className="ar-week-label">{fitText(dateSpan(w.from, w.to), 100, 13, 500) ?? shortDate(w.from)}</span>
              <svg width={barW} height={14} aria-hidden className="ar-week-bar">
                {w.parts.length ? w.parts.map((p) => (
                  <rect key={p.channel} className={tintClass(p.channel)} x={p.x + (CHANNEL_TINT[p.channel] === 'hollow' ? 0.75 : 0)} y={1.75}
                    width={Math.max(1.5, p.w - 2)} height={10.5} rx={3} />
                )) : <line className="ar-base" x1={0} x2={barW} y1={7} y2={7} />}
              </svg>
              <span className="ar-week-total">{w.total ? compactKes(w.total) : '–'}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <VizFrame
      label="Arrivals: payments received each day for 30 days, by method"
      total={shownTotal ? (
        <><b><CountTo value={shownTotal.amount} format={kes} /></b> came in on <CountTo value={shownTotal.count} format={(n) => plural(n, 'payment')} className="" /> · of <span className="figure">{kes(list.last30)}</span> over 30 days</>
      ) : (
        <><b><CountTo value={list.last30} format={kes} /></b> came in over 30 days on <CountTo value={l.count} format={(n) => plural(n, 'payment')} className="" />{reversed > 0 && <span className="muted"> · {plural(reversed, 'reversed payment')} not shown</span>}</>
      )}
      aside={l.byChannel.length ? l.byChannel.map((c) => (
        <button key={c.channel} type="button" className="viz-aside-pick ar-channel" aria-pressed={isPicked('channel', c.channel)}
          onClick={() => pickChannel(c.channel)} onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`channel:${c.channel}`); }} onPointerLeave={() => setHover(null)}
          onFocus={() => setHover(`channel:${c.channel}`)} onBlur={() => setHover(null)}>
          <Swatch channel={c.channel} /> {CHANNEL_SHORT[c.channel]} <span className="figure">{wholeKes(c.amount)}</span>
        </button>
      )) : null}
      readout={readout}
    >
      <div ref={box} className="ar">
        {/* A new day moves the 30 days on: the picture cross-fades rather than dropping in again. */}
        <div key={from} className={swapped ? 'viz-swap' : undefined}>{narrow ? list5 : wide}</div>
      </div>
      {mode === 'day' && <p className="small muted">The list below shows the newest payments only, so each block here is a day’s total by one way of paying.</p>}
      <VizKeys label="Days with money in, newest first" items={keys} onHover={setHover} onActivate={(id) => pickDay(id.slice(4))} />
    </VizFrame>
  );
}
