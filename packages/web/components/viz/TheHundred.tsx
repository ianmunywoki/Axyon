'use client';

import { useMemo, useRef } from 'react';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import type { SupplierSummary } from '@/lib/api';
import type { Linked, Pick } from '@/lib/linked';
import { formatMoney } from '@/lib/money';
import { useRoving } from '@/lib/roving';
import { useWidth } from '@/lib/useWidth';

// A hundred dots, each one per cent of what suppliers billed this year, grouped by supplier,
// largest first. Hollow dots are the part of those bills still unpaid. "43 of every 100 shillings go to one
// supplier" needs no chart literacy, and the dots reuse RADD's halftone as data.

export interface HundredGroup {
  /** Supplier id, or "others" for the pooled small suppliers. */
  key: string;
  ids: string[];
  name: string;
  billed: number;
  /** What will be paid to them, after withholding tax: the same "you owe" as the bills page. */
  owed: number;
  /** The same bills before withholding: the share of the year's (gross) spend still unpaid. */
  owedGross: number;
  dots: number;
  hollow: number;
  start: number;
  pooled: boolean;
  shade: 0 | 1;
}

const money = (c: number) => formatMoney(c).replace(/\.00$/, '');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** "Dynamics Cloud Distributors" → "Dynamics Cloud"; "Mwangi and Partners CPA" → "Mwangi and Partners". */
export function shortName(name: string) {
  const words = name.replace(/\b(Ltd|Limited|PLC|Plc|LLP|Inc|Company)\b\.?/g, '').replace(/\s{2,}/g, ' ').trim().split(' ');
  const out: string[] = [];
  let real = 0;
  for (const w of words) {
    out.push(w);
    if (!/^(and|&|of|the)$/i.test(w)) real++;
    if (real === 2) break;
  }
  return out.join(' ') || name;
}

/**
 * Split this year's spend into exactly 100 dots. Suppliers under 1% each pool into "Others";
 * largest-remainder rounding makes the dots total 100 while staying as close as possible to the
 * real shares (the precise figures stay in the table and the readout).
 */
export function hundred(suppliers: SupplierSummary[]) {
  const spenders = suppliers.filter((s) => s.billedThisYear > 0).sort((a, b) => b.billedThisYear - a.billedThisYear || collator.compare(a.name, b.name));
  const total = spenders.reduce((t, s) => t + s.billedThisYear, 0);
  if (!total) return { groups: [] as HundredGroup[], total: 0, spenders: 0 };
  const big = spenders.filter((s) => s.billedThisYear * 100 >= total);
  const small = spenders.filter((s) => s.billedThisYear * 100 < total);
  const pool = small.length > 1;
  const raw = [...(pool ? big : spenders).map((s) => ({ key: s.id, ids: [s.id], name: s.name, billed: s.billedThisYear, owed: s.owed, owedGross: s.owedGross, pooled: false }))];
  if (pool) {
    raw.push({
      key: 'others', ids: small.map((s) => s.id), name: 'Others', billed: small.reduce((t, s) => t + s.billedThisYear, 0),
      owed: small.reduce((t, s) => t + s.owed, 0), owedGross: small.reduce((t, s) => t + s.owedGross, 0), pooled: true,
    });
  }

  const exact = raw.map((g) => (g.billed * 100) / total);
  const dots = exact.map(Math.floor);
  let left = 100 - dots.reduce((t, d) => t + d, 0);
  const byRemainder = exact.map((e, i) => ({ i, r: e - Math.floor(e) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of byRemainder) {
    if (left <= 0) break;
    dots[i]! += 1;
    left -= 1;
  }

  let start = 0;
  let shade: 0 | 1 = 0;
  const groups: HundredGroup[] = raw.map((g, i) => {
    const d = dots[i]!;
    // Hollow dots: the share of the year's spend still unpaid, before withholding like the spend
    // itself (capped, as unpaid bills can be from an earlier year).
    const out = { ...g, dots: d, hollow: Math.min(d, Math.round((g.owedGross * 100) / total)), start, shade };
    start += d;
    if (!g.pooled && d > 0) shade = shade ? 0 : 1;
    return out;
  });
  return { groups, total, spenders: spenders.length };
}

/** The kinds of pick The Hundred makes. */
export const SUPPLIER_PICKS = ['supplier', 'suppliers'] as const;

/** Whether a supplier is part of a pick made in The Hundred. */
export function supplierMatchesPick(pick: Pick, id: string, groups: HundredGroup[]) {
  if (pick.kind === 'supplier') return pick.id === id;
  if (pick.kind === 'suppliers') return groups.find((g) => g.key === pick.id)?.ids.includes(id) ?? false;
  return false;
}

/** The chip's words for the current pick, from the suppliers themselves (never from the address). */
export function supplierPickLabel(pick: Pick | null, suppliers: SupplierSummary[] | undefined, groups: HundredGroup[]): string | null {
  if (!pick) return null;
  if (pick.kind === 'supplier') return suppliers?.find((s) => s.id === pick.id)?.name ?? null;
  const g = pick.kind === 'suppliers' ? groups.find((x) => x.key === pick.id && x.pooled) : undefined;
  return g ? `Others: ${plural(g.ids.length, 'supplier')} under 1% each` : null;
}

let ctx: CanvasRenderingContext2D | null = null;
function textWidth(s: string, px: number, weight = 400) {
  if (typeof document === 'undefined') return s.length * px * 0.56;
  ctx ??= document.createElement('canvas').getContext('2d');
  if (!ctx) return s.length * px * 0.56;
  ctx.font = `${weight} ${px}px ${getComputedStyle(document.body).fontFamily}`;
  return ctx.measureText(s).width;
}

export function TheHundred({ suppliers, linked, onPick, supplierHref, newBillHref }: {
  /** Undefined while loading. */
  suppliers: SupplierSummary[] | undefined;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  supplierHref: (id: string) => string;
  newBillHref: string | null;
}) {
  const [box, W] = useWidth<HTMLDivElement>(980);
  const narrow = W < 720;
  const { hover, setHover, pick } = linked;
  const keys = useRef<HTMLDivElement>(null);
  const roving = useRoving(keys);
  const { groups, total, spenders } = useMemo(() => hundred(suppliers ?? []), [suppliers]);
  const drawn = useMemo(() => groups.filter((g) => g.dots > 0), [groups]);

  const COLS = narrow ? 10 : 20;
  const ROWS = narrow ? 10 : 5;
  const LEGEND = narrow ? 0 : 240;
  const p = Math.max(16, Math.min(narrow ? 30 : 40, Math.floor((W - LEGEND) / COLS)));
  const r = p * 0.3;
  const gridW = COLS * p;
  const gridH = ROWS * p;
  // Desktop: columns of five fill left to right, so each supplier is a band of columns and its
  // name can sit under (or over) it. Narrow: ten rows of ten, read like text.
  const lane = narrow ? 0 : 26;
  const top = lane;
  const svgH = gridH + lane * 2;
  const pos = (i: number) => (narrow ? { c: i % COLS, r: Math.floor(i / COLS) } : { c: Math.floor(i / ROWS), r: i % ROWS });

  const groupOf = (i: number) => drawn.find((g) => i >= g.start && i < g.start + g.dots);
  const hoverGroup = hover ? groups.find((g) => g.key === hover || g.ids.includes(hover)) : undefined;
  const pickGroup = pick && (pick.kind === 'supplier' || pick.kind === 'suppliers') ? groups.find((g) => g.key === pick.id) : undefined;
  const focus = hoverGroup ?? pickGroup;
  const picked = (g: HundredGroup) => pickGroup?.key === g.key;
  const choose = (g: HundredGroup) => onPick({ kind: g.pooled ? 'suppliers' : 'supplier', id: g.key, label: g.pooled ? `Others: ${plural(g.ids.length, 'supplier')} under 1% each` : g.name });

  // Names for the five largest groups: under the grid first, over it if that lane is taken.
  const labels = useMemo(() => {
    if (narrow) return [];
    const ends = { below: -Infinity, above: -Infinity };
    const out: { g: HundredGroup; lane: 'below' | 'above'; x1: number; x2: number; tx: number; anchor: 'start' | 'end'; text: string }[] = [];
    for (const g of drawn.slice(0, 5)) {
      const x1 = (g.start / ROWS) * p + 3;
      const x2 = ((g.start + g.dots) / ROWS) * p - 3;
      const text = `${g.pooled ? 'Others' : shortName(g.name)} · ${g.dots}`;
      const tw = textWidth(text, 12, 500);
      const fitsRight = x1 + tw <= gridW;
      const from = fitsRight ? x1 : Math.max(0, x2 - tw);
      const to = fitsRight ? x1 + tw : x2;
      const laneFor = from >= ends.below + 8 ? 'below' : from >= ends.above + 8 ? 'above' : null;
      if (!laneFor) continue;
      ends[laneFor] = Math.max(to, x2);
      out.push({ g, lane: laneFor, x1, x2: Math.max(x1 + 2, x2), tx: fitsRight ? x1 : x2, anchor: fitsRight ? 'start' : 'end', text });
    }
    return out;
  }, [drawn, narrow, p, ROWS, gridW]);

  const pct = (v: number) => `${((100 * v) / (total || 1)).toFixed(1)}%`;
  function read(g: HundredGroup): { title: React.ReactNode; detail: React.ReactNode; action: ReadoutAction | null } {
    return {
      title: g.pooled ? `Others · ${plural(g.ids.length, 'supplier')} under 1% each` : `${g.name} · ${g.dots} of every 100 shillings`,
      detail: `${money(g.billed)} billed this year (${pct(g.billed)}) · ${g.owed ? `you owe ${money(g.owed)}${g.owedGross > g.owed ? ' after withholding tax' : ''}` : 'nothing owed'}`,
      action: picked(g)
        ? g.pooled ? null : { label: 'Open supplier', href: supplierHref(g.key) }
        : { label: g.pooled ? 'Show these suppliers' : 'Show this supplier', onClick: () => choose(g) },
    };
  }
  const readout = !suppliers
    ? { title: ' ' }
    : focus
      ? read(focus)
      : drawn[0]
        ? read(drawn[0])
        : { title: 'No bills recorded this year', detail: 'Each dot will be one per cent of what you spend, grouped by supplier.', action: newBillHref ? { label: 'Record a bill', href: newBillHref } : null };

  const sentence = !suppliers
    ? 'This year’s spend as 100 dots. Loading.'
    : !total
      ? 'No spend recorded this year: 100 empty dots.'
      : `This year’s spend as 100 dots, one per cent each. ${drawn.slice(0, 5).map((g) => `${g.pooled ? 'Others' : g.name}, ${g.dots}`).join('; ')}. Hollow dots are still unpaid.`;
  const pooled = groups.find((g) => g.pooled);

  const legend = (
    <div className="hd-legend">
      {total > 0 ? (
        <>
          <div><svg width="12" height="12" aria-hidden><circle cx="6" cy="6" r="5" className="hd-dot hd-s0" /></svg><span>Each dot is about <b className="figure">{money(Math.round(total / 10_000) * 100)}</b>, one per cent of this year’s spend.</span></div>
          <div><svg width="12" height="12" aria-hidden><circle cx="6" cy="6" r="4.5" className="hd-dot hd-s0 hd-hollow" /></svg><span>Hollow dots are the share still unpaid.</span></div>
          {pooled && <div><svg width="12" height="12" aria-hidden><circle cx="6" cy="6" r="5" className="hd-dot hd-pool" /></svg><span>Others: {plural(pooled.ids.length, 'supplier')} under 1% each{pooled.dots === 0 ? ', too small to fill a dot' : ''}.</span></div>}
        </>
      ) : suppliers ? (
        <div className="hd-empty"><span>Record a bill and your spend fills in here.</span></div>
      ) : null}
    </div>
  );

  return (
    <VizFrame
      label="The Hundred: this year’s spend by supplier, as 100 dots"
      total={!suppliers ? ' ' : total ? <><b className="figure">{money(total)}</b> billed this year by {plural(spenders, 'supplier')}</> : 'Nothing billed this year yet'}
      readout={readout}
    >
      <div ref={box} className={narrow ? 'hd hd-narrow' : 'hd'}>
        <svg className="viz-svg hd-svg" width={gridW} height={svgH} viewBox={`0 0 ${gridW} ${svgH}`} role="img" aria-label={sentence}
          data-hovering={focus ? true : undefined} onPointerLeave={() => setHover(null)}>
          {suppliers && Array.from({ length: 100 }, (_, i) => {
            const g = total ? groupOf(i) : undefined;
            const { c, r: row } = pos(i);
            const cx = c * p + p / 2;
            const cy = top + row * p + p / 2;
            const hollow = !g || i >= g.start + g.dots - g.hollow;
            const tone = !g ? 'hd-none' : g.pooled ? 'hd-pool' : g.shade ? 'hd-s1' : 'hd-s0';
            return (
              <g key={i} className={g ? 'viz-mark' : undefined} data-hot={(g && focus?.key === g.key) || undefined}
                onPointerEnter={g ? (e) => { if (e.pointerType !== 'touch') setHover(g.key); } : undefined}
                onClick={g ? () => choose(g) : undefined}>
                {g && <rect x={c * p} y={top + row * p} width={p} height={p} fill="transparent" />}
                <circle className={`hd-dot hd-in ${tone}${hollow ? ' hd-hollow' : ''}`} cx={cx} cy={cy} r={hollow ? r - 1 : r}
                  style={{ '--d': `${Math.round(i * 4.4)}ms` } as React.CSSProperties} />
              </g>
            );
          })}
          {labels.map((l) => {
            const below = l.lane === 'below';
            const y = below ? top + gridH + 6 : top - 6;
            const tick = below ? -4 : 4;
            const hot = focus?.key === l.g.key;
            return (
              <g key={l.g.key} className="hd-label" data-hot={hot || undefined} aria-hidden>
                <path d={`M ${l.x1} ${y + tick} V ${y} H ${l.x2} V ${y + tick}`} className="hd-bracket" />
                <text x={l.tx} y={below ? y + 15 : y - 6} textAnchor={l.anchor}>
                  <tspan className="hd-name">{l.text.slice(0, l.text.lastIndexOf(' · '))}</tspan>
                  <tspan className="hd-count"> · {l.g.dots}</tspan>
                </text>
              </g>
            );
          })}
        </svg>
        {legend}
        <div className="viz-keys" ref={keys} role="group" aria-label="Suppliers by share of this year’s spend" {...roving}>
          {drawn.map((g) => (
            <button key={g.key} type="button" aria-pressed={picked(g)} onFocus={() => setHover(g.key)} onBlur={() => setHover(null)} onClick={() => choose(g)}>
              {g.pooled ? `Others, ${plural(g.ids.length, 'supplier')}` : g.name}: {g.dots} of 100, {money(g.billed)}{g.owed ? `, you owe ${money(g.owed)}` : ''}
            </button>
          ))}
        </div>
      </div>
    </VizFrame>
  );
}
