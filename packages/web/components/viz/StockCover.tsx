'use client';

import type { Linked, Pick } from '@/lib/linked';
import { coverWords, qtyUnit } from '@/lib/stock';
import { COVER_WORDS, coverLayout, type CoverItem, type CoverState } from '@/lib/viz/stockCover';
import { VizFrame } from './VizFrame';
import '@/app/stock.css';

// Cover: how long each stocked item will last at the rate it sold over the last 90 days. One row per
// item, the ones to act on first: out of stock (red, dashed), at or below the reorder level (amber),
// then by days left; items that didn't sell are outlined. A row picks its item; the key picks a state.
// Hovering a row lights the table's row, and the reverse.

export function StockCover({ items, windowDays, linked, onPick, itemHref, orderHref, total }: {
  items: CoverItem[];
  windowDays: number;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  itemHref: (id: string) => string;
  /** Where to raise a purchase order, for people who can. */
  orderHref: string | null;
  /** The sentence that equals the table below. */
  total: React.ReactNode;
}) {
  const { hover, setHover, pick } = linked;
  const L = coverLayout(items);
  if (L.rows.length === 0) return null;
  const picked = (kind: string, id: string) => pick?.kind === kind && pick.id === id;
  const focus = hover ? L.rows.find((r) => r.item.id === hover) : pick?.kind === 'item' ? L.rows.find((r) => r.item.id === pick.id) : undefined;
  const first = L.rows[0]!;
  const words = (r: (typeof L.rows)[number]) => {
    const i = r.item;
    if (r.state === 'out') return `${i.name}: none left`;
    if (r.state === 'idle') return `${i.name}: ${qtyUnit(i.onHand, i.unit)} on hand, none sold in ${windowDays} days`;
    return `${i.name}: ${qtyUnit(i.onHand, i.unit)} on hand, ${coverWords(i.daysLeft ?? 0)} left`;
  };
  const detail = (r: (typeof L.rows)[number]) => {
    const i = r.item;
    return [
      i.reorderLevel !== null ? `Reorder at ${qtyUnit(i.reorderLevel, i.unit)}` : 'No reorder level set',
      i.onOrder > 0 ? `${qtyUnit(i.onOrder, i.unit)} on order` : r.state === 'out' || r.state === 'low' ? 'none on order' : '',
    ].filter(Boolean).join(' · ');
  };
  const needs = L.counts.out + L.counts.low;
  const readout = focus
    ? { title: words(focus), detail: detail(focus), action: { label: 'Open item', href: itemHref(focus.item.id) } }
    : needs > 0
      ? {
          title: `${needs} item${needs === 1 ? '' : 's'} to reorder${L.counts.out ? `, ${L.counts.out} out of stock` : ''}`,
          detail: `Soonest: ${words(first)}`,
          action: orderHref ? { label: 'Raise an order', href: orderHref } : { label: 'Show them', onClick: () => onPick({ kind: 'cover', id: L.counts.out ? 'out' : 'low', label: COVER_WORDS[L.counts.out ? 'out' : 'low'] }) },
        }
      : { title: 'Nothing needs reordering', detail: `Soonest to run out: ${words(first)}`, action: null };
  const key = (state: CoverState) => L.counts[state] > 0 && (
    <button type="button" className="cv-key" aria-pressed={picked('cover', state)} onClick={() => onPick({ kind: 'cover', id: state, label: COVER_WORDS[state] })}>
      <i className={`cv-${state}`} aria-hidden />{L.counts[state]} {COVER_WORDS[state].toLowerCase()}
    </button>
  );
  return (
    <VizFrame
      label={`Days of stock left for each item, from the last ${windowDays} days of sales: ${L.counts.out} out of stock, ${L.counts.low} at or below their reorder level.`}
      total={total}
      aside={<>{key('out')}{key('low')}{key('idle')}</>}
      readout={readout}
    >
      <div>
        <div className="cv-rows" data-dim={hover || pick?.kind === 'item' ? '' : undefined} onPointerLeave={() => setHover(null)}>
          {L.rows.map((r) => (
            <button key={r.item.id} type="button" className={`cv-row cv-${r.state}`} data-hot={hover === r.item.id || undefined} aria-pressed={picked('item', r.item.id)}
              aria-label={`${words(r)}. ${detail(r)}`}
              onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(r.item.id); }} onFocus={() => setHover(r.item.id)} onBlur={() => setHover(null)}
              onClick={() => onPick({ kind: 'item', id: r.item.id, label: r.item.name })}>
              <span className="cv-name">{r.item.name}</span>
              <span className="cv-track" aria-hidden>
                {r.share !== null && r.share > 0 && <span className={`cv-bar${r.state === 'low' ? ' cv-low' : ''}${r.capped ? ' cv-capped' : ''}`} style={{ width: `${Math.max(1, r.share * 100)}%` }} />}
              </span>
              <span className="cv-days">{r.state === 'out' ? 'None left' : r.state === 'idle' ? 'Not selling' : coverWords(r.item.daysLeft ?? 0)}</span>
            </button>
          ))}
        </div>
        <div className="cv-axis" aria-hidden><span /><span><span>Today</span><span>{L.scaleDays} days</span></span><span /></div>
        {L.more > 0 && <p className="cv-more">+ {L.more} more item{L.more === 1 ? '' : 's'} with longer cover, in the table below.</p>}
      </div>
    </VizFrame>
  );
}
