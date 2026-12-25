'use client';

import { useMemo } from 'react';
import type { QuoteSummary } from '@/lib/api';
import type { Linked, Pick } from '@/lib/linked';
import { formatDate, formatMoney } from '@/lib/money';
import { useWidth } from '@/lib/useWidth';
import { type ReadoutAction, VizFrame } from './VizFrame';
import { daysBetween, fitText, type KeyItem, markAt, plural, textWidth, VizKeys, wholeKes } from './salesKit';

// The Decision Line: every quote is a block on one shilling scale, as wide as its value, in
// three zones. Lost on the left, waiting in the middle, won on the right. An open quote has an
// underline that shortens as its expiry nears; an accepted quote that hasn't been invoiced is
// drawn as an outline: money won but not yet billed.

export type Zone = 'lost' | 'waiting' | 'won';
const ZONES: Zone[] = ['lost', 'waiting', 'won'];
const NARROW_ORDER: Zone[] = ['waiting', 'won', 'lost'];
const ZONE_NAME: Record<Zone, string> = { lost: 'Lost', waiting: 'Waiting', won: 'Won' };
const ZONE_PICK: Record<Zone, string> = {
  lost: 'Lost quotes (declined or expired)',
  waiting: 'Quotes waiting for an answer',
  won: 'Won quotes (accepted or invoiced)',
};

export const zoneOf = (q: QuoteSummary): Zone =>
  q.status === 'open' ? 'waiting' : q.status === 'accepted' || q.status === 'converted' ? 'won' : 'lost';
export const zonePick = (z: Zone): Pick => ({ kind: 'zone', id: z, label: ZONE_PICK[z] });

export function quoteInPick(q: QuoteSummary, pick: Pick | null) {
  if (!pick) return true;
  if (pick.kind === 'quote') return q.id === pick.id;
  if (pick.kind === 'zone') return zoneOf(q) === pick.id;
  return false;
}
/** The chip's name for a pick, from the loaded quotes (the address carries only kind and id). */
export function quotePickLabel(pick: Pick | null, quotes: QuoteSummary[] | undefined): string | null {
  if (!pick) return null;
  if (pick.kind === 'zone') return ZONES.includes(pick.id as Zone) ? ZONE_PICK[pick.id as Zone] : null;
  const q = pick.kind === 'quote' ? quotes?.find((x) => x.id === pick.id) : undefined;
  return q ? `${q.number} · ${q.client}` : null;
}

/** A table row lights when its block, or its zone, is hovered. */
export const quoteLit = (q: QuoteSummary, hover: string | null) => hover === q.id || hover === `zone:${zoneOf(q)}`;

const GZ = 24; // between zones
const GB = 2; // between blocks: the surface gap
const EMPTY_W = 84;
const BAND = 64;
const BAND_Y = 50;
const WARN_DAYS = 5;
const NARROW = 720;

const d = (ms: number, dx?: number) => ({ '--d': `${ms}ms`, ...(dx !== undefined ? { '--dx': `${dx}px` } : {}) }) as React.CSSProperties;

/** Widths proportional to value on one scale, with a floor so the smallest quote stays touchable. */
function solveWidths(values: number[], avail: number, min: number): number[] {
  const n = values.length;
  if (!n) return [];
  if (n * min >= avail) return values.map(() => avail / n);
  const v = values.map((x) => Math.max(0, x));
  const order = v.map((_, i) => i).sort((a, b) => v[a]! - v[b]!);
  let rest = v.reduce((t, x) => t + x, 0);
  let clamped = 0;
  let k = 0;
  for (const i of order) {
    if (rest <= 0) break;
    k = (avail - clamped * min) / rest;
    if (v[i]! * k >= min) break;
    clamped++;
    rest -= v[i]!;
  }
  if (rest <= 0) return v.map(() => avail / n);
  return v.map((x) => Math.max(min, x * k));
}

export function DecisionLine({ quotes, today, base, linked, onPick, canCreate, newHref }: {
  quotes: QuoteSummary[];
  /** Today in Kenya (ISO date). */
  today: string;
  /** `/c/<id>` */
  base: string;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  canCreate: boolean;
  /** Where "New quote" goes when nothing is waiting; omit when the page already offers it. */
  newHref?: string;
}) {
  const [box, measured] = useWidth<HTMLDivElement>(0);
  const { hover, setHover, pick } = linked;

  const zones = useMemo(() => {
    const by: Record<Zone, QuoteSummary[]> = { lost: [], waiting: [], won: [] };
    for (const q of quotes) by[zoneOf(q)].push(q);
    // Oldest losses far left; the open quote closest to lapsing sits next to Lost; won but not
    // yet invoiced sits next to Waiting, where it still needs a hand.
    by.lost.sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.number.localeCompare(b.number));
    by.waiting.sort((a, b) => a.expiryDate.localeCompare(b.expiryDate) || b.gross - a.gross);
    by.won.sort((a, b) => Number(a.status !== 'accepted') - Number(b.status !== 'accepted') || b.issueDate.localeCompare(a.issueDate));
    return by;
  }, [quotes]);

  const sum = (list: QuoteSummary[]) => list.reduce((t, q) => t + q.gross, 0);
  const sums = { lost: sum(zones.lost), waiting: sum(zones.waiting), won: sum(zones.won) };
  const total = sums.lost + sums.waiting + sums.won;
  const decided = sums.lost + sums.won;
  const rate = decided ? Math.round((sums.won / decided) * 100) : null;
  // Never print 0% (or 100%) when the true share isn't.
  const rateText = rate === null ? '' : rate === 0 && sums.won > 0 ? 'under 1%' : rate === 100 && sums.lost > 0 ? 'over 99%' : `${rate}%`;
  const accepted = zones.won.filter((q) => q.status === 'accepted');
  const leftOf = (q: QuoteSummary) => daysBetween(today, q.expiryDate);
  const validity = (q: QuoteSummary) => Math.max(1, daysBetween(q.issueDate, q.expiryDate));
  const soon = zones.waiting.filter((q) => leftOf(q) <= WARN_DAYS);

  const zoneHover = hover?.startsWith('zone:') && ZONES.includes(hover.slice(5) as Zone) ? (hover.slice(5) as Zone) : null;
  const hoverQuote = hover && !zoneHover ? quotes.find((q) => q.id === hover) : undefined;
  const hoverHere = (zoneHover && zones[zoneHover]?.length > 0) || !!hoverQuote;
  const pickHere = pick?.kind === 'quote' || pick?.kind === 'zone' ? pick : null;
  const lit = (q: QuoteSummary) => (hoverHere ? quoteLit(q, hover) : !!pickHere && quoteInPick(q, pickHere));
  const dimming = !!hoverHere || (!!pickHere && quotes.some((q) => quoteInPick(q, pickHere)));

  const activate = (id: string) => {
    if (id.startsWith('zone:')) return onPick(zonePick(id.slice(5) as Zone));
    const q = quotes.find((x) => x.id === id);
    if (q) onPick({ kind: 'quote', id, label: `${q.number} · ${q.client}` });
  };

  // ---------------------------------------------------------------- readout
  const open = (q: QuoteSummary) => `${base}/quotes/${q.id}`;
  const blockReadout = (q: QuoteSummary, lead = false) => {
    const left = leftOf(q);
    const money = formatMoney(q.gross);
    const requote: ReadoutAction = canCreate ? { label: 'Requote', href: `${base}/quotes/new?from=${q.id}&fromQuote=1` } : { label: 'Open', href: open(q) };
    switch (q.status) {
      case 'open':
        return {
          title: lead
            ? `Answer due soonest: ${q.client}, ${left <= 0 ? 'last day' : `${plural(left, 'day')} left`}`
            : left <= 0 ? `${q.client}: last day to answer` : `${q.client}: ${plural(left, 'day')} left to answer`,
          detail: `${q.number} · ${money} · sent ${formatDate(q.issueDate)} · valid until ${formatDate(q.expiryDate)}`,
          action: { label: 'Follow up', href: open(q) },
        };
      case 'accepted':
        return {
          title: lead ? `Ready to invoice: ${q.client} accepted` : `${q.client} accepted, not yet invoiced`,
          detail: `${q.number} · ${money} · quoted ${formatDate(q.issueDate)}`,
          action: { label: 'Turn into invoice', href: open(q) },
        };
      case 'converted':
        return {
          title: `${q.client}: won and invoiced`,
          detail: `${q.number} · ${money} · quoted ${formatDate(q.issueDate)}`,
          action: q.invoiceId ? { label: 'Open invoice', href: `${base}/invoices/${q.invoiceId}` } : { label: 'Open', href: open(q) },
        };
      case 'declined':
        return { title: `${q.client} declined`, detail: `${q.number} · ${money} · quoted ${formatDate(q.issueDate)}`, action: requote };
      default:
        return { title: `${q.client}: expired without an answer`, detail: `${q.number} · ${money} · lapsed ${formatDate(q.expiryDate)}`, action: requote };
    }
  };
  const zoneReadout = (z: Zone) => {
    const list = zones[z];
    const picked = pickHere?.kind === 'zone' && pickHere.id === z;
    let detail: string;
    if (z === 'lost') {
      const expired = list.filter((q) => q.status === 'expired').length;
      const declined = list.length - expired;
      detail = [expired && `${expired} expired without an answer`, declined && `${declined} declined`].filter(Boolean).join(', ');
    } else if (z === 'waiting') {
      detail = soon.length
        ? `${plural(soon.length, 'expires', 'expire')} within ${WARN_DAYS} days`
        : `The soonest lapses in ${plural(leftOf(list[0]!), 'day')}`;
    } else {
      detail = accepted.length ? `${formatMoney(sum(accepted))} accepted and not yet invoiced` : 'Every won quote is invoiced';
    }
    return {
      title: `${ZONE_NAME[z]} · ${plural(list.length, 'quote')} · ${formatMoney(sums[z])}`,
      detail,
      action: picked ? { label: 'Show all quotes', onClick: () => onPick(null) } : { label: 'Show only these', onClick: () => onPick(zonePick(z)) },
    };
  };
  const pickedQuote = pickHere?.kind === 'quote' ? quotes.find((q) => q.id === pickHere.id) : undefined;
  const leadQuote = [...accepted].sort((a, b) => b.gross - a.gross)[0] ?? zones.waiting[0];
  const readout = quotes.length === 0
    ? {
        title: 'How the line works',
        detail: 'Lost on the left, waiting in the middle, won on the right. Each quote is a block as wide as its value.',
        action: null,
      }
    : zoneHover && zones[zoneHover].length ? zoneReadout(zoneHover)
    : hoverQuote ? blockReadout(hoverQuote)
    : pickedQuote ? blockReadout(pickedQuote)
    : pickHere?.kind === 'zone' && ZONES.includes(pickHere.id as Zone) && zones[pickHere.id as Zone].length ? zoneReadout(pickHere.id as Zone)
    : leadQuote ? blockReadout(leadQuote, true)
    : {
        title: 'Nothing is waiting for an answer',
        detail: `${plural(zones.won.length, 'quote')} won, ${zones.lost.length} lost.`,
        action: newHref ? { label: 'New quote', href: newHref } : null,
      };

  const sentence = quotes.length === 0
    ? 'The decision line: no quotes yet.'
    : `${plural(quotes.length, 'quote')} on one scale by value. Lost: ${formatMoney(sums.lost)}. Waiting: ${formatMoney(sums.waiting)}. Won: ${formatMoney(sums.won)}${
        accepted.length ? `, of which ${formatMoney(sum(accepted))} is accepted and not yet invoiced` : ''
      }.`;

  const keys: KeyItem[] = ZONES.flatMap((z) => (zones[z].length ? [
    { id: `zone:${z}`, text: `${ZONE_NAME[z]}: ${plural(zones[z].length, 'quote')}, ${formatMoney(sums[z])}`, pressed: pickHere?.kind === 'zone' && pickHere.id === z },
    ...zones[z].map((q) => ({ id: q.id, text: `${q.client}, ${q.number}, ${formatMoney(q.gross)}, ${q.status === 'converted' ? 'invoiced' : q.status}`, pressed: pickHere?.kind === 'quote' && pickHere.id === q.id })),
  ] : []));

  const svgEvents = {
    onPointerMove: (e: React.PointerEvent) => {
      const id = markAt(e);
      if (id !== hover) setHover(id);
    },
    onPointerLeave: () => setHover(null),
    onClick: (e: React.MouseEvent) => {
      const id = markAt(e);
      if (id) activate(id);
    },
  };

  const hasAccepted = accepted.length > 0;
  const hasOpen = zones.waiting.length > 0;
  const keyH = hasAccepted || hasOpen ? 24 : 0;
  const wideH = BAND_Y + BAND + 5 + 3 + 6 + keyH;
  const W = measured;
  const narrow = W > 0 && W < NARROW;
  const n = quotes.length;

  const blockShape = (q: QuoteSummary) => (q.status === 'accepted' ? 'dl-accepted' : `dl-${zoneOf(q)}`);
  const inkOn = (q: QuoteSummary) => (q.status === 'open' ? 'dl-on-axis' : q.status === 'converted' ? 'dl-on-success' : 'dl-on-plain');

  const block = (q: QuoteSummary, x: number, w: number, y: number, h: number, enter: { cls: string; style: React.CSSProperties }, twoLines: boolean) => {
    const on = lit(q);
    const picked = pickHere?.kind === 'quote' && pickHere.id === q.id;
    const name = w >= 48 ? fitText(q.client, w - 16, 12, 600, 5) : null;
    const amount = twoLines && name && textWidth(wholeKes(q.gross), 11) <= w - 16 ? wholeKes(q.gross) : null;
    const left = leftOf(q);
    const share = Math.max(0, Math.min(1, left / validity(q)));
    const inset = q.status === 'accepted' ? 0.75 : 0;
    return (
      <g key={q.id} className="viz-mark dl-block" data-id={q.id} data-hot={on ? '' : undefined} data-picked={picked ? '' : undefined}>
        <g className={enter.cls} style={enter.style}>
          <rect className={`dl-shape ${blockShape(q)}`} x={x + inset} y={y + inset} width={Math.max(1, w - inset * 2)} height={h - inset * 2} rx={4} />
          {name && (
            <text className={`dl-in ${inkOn(q)}`} x={x + 8} y={amount ? y + h / 2 - 3 : y + h / 2 + 4}>
              {name}
              {amount && <tspan className="dl-in-amount" x={x + 8} dy={16}>{amount}</tspan>}
            </text>
          )}
          {q.status === 'open' && (
            <rect className={`dl-left ${left <= WARN_DAYS ? 'dl-left-warn' : ''}`} x={x} y={y + h + 5} width={Math.max(3, w * share)} height={3} rx={1.5} />
          )}
        </g>
        <rect className="dl-hit" x={x - 1} y={y - 2} width={w + 2} height={h + 12} />
      </g>
    );
  };

  const keyRow = (y: number) => {
    const items: { swatch: React.ReactNode; text: string }[] = [];
    if (hasAccepted) items.push({ swatch: <rect x={0.75} y={-8.25} width={14.5} height={9.5} rx={2.5} className="dl-shape dl-accepted" />, text: 'Accepted, not yet invoiced' });
    if (hasOpen) items.push({ swatch: <rect x={0} y={-3} width={16} height={3} rx={1.5} className="dl-left" />, text: 'Time left to answer' });
    if (soon.length) items.push({ swatch: <rect x={0} y={-3} width={16} height={3} rx={1.5} className="dl-left dl-left-warn" />, text: `${WARN_DAYS} days or less` });
    let cx = 0;
    return (
      <g className="dl-key" aria-hidden>
        {items.map((it) => {
          const at = cx;
          cx += 22 + textWidth(it.text, 11.5) + 18;
          return (
            <g key={it.text} transform={`translate(${at},${y})`}>
              {it.swatch}
              <text x={22} y={0}>{it.text}</text>
            </g>
          );
        })}
      </g>
    );
  };

  let chart: React.ReactNode = null;
  if (W > 0 && !narrow) {
    // ---- one line, three zones, one scale
    const filled = ZONES.filter((z) => zones[z].length);
    const minW = n <= 12 ? 28 : n <= 40 ? 6 : 3;
    const emptyW = n === 0 ? (W - GZ * 2) / 3 : EMPTY_W;
    const avail = W - GZ * 2 - (3 - filled.length) * emptyW - filled.reduce((t, z) => t + (zones[z].length - 1) * GB, 0);
    const ordered = ZONES.flatMap((z) => zones[z]);
    const widths = solveWidths(ordered.map((q) => q.gross), avail, minW);
    const pos = new Map<string, { x: number; w: number }>();
    const span = {} as Record<Zone, { x0: number; x1: number }>;
    let cx = 0;
    let wi = 0;
    for (const z of ZONES) {
      const x0 = cx;
      if (!zones[z].length) cx += emptyW;
      zones[z].forEach((q, i) => {
        const w = widths[wi++]!;
        pos.set(q.id, { x: cx, w });
        cx += w + (i < zones[z].length - 1 ? GB : 0);
      });
      span[z] = { x0, x1: cx };
      cx += GZ;
    }
    const mid = (span.waiting.x0 + span.waiting.x1) / 2;

    // Titles: Lost from the left edge, Won to the right edge, Waiting centred over its zone
    // but kept clear of the other two. Each has a bracket over its zone's true extent.
    const sub = (z: Zone) => (zones[z].length ? `KES\u00a0${wholeKes(sums[z])} · ${plural(zones[z].length, 'quote')}` : 'None yet');
    const tw = (z: Zone) => Math.max(textWidth(ZONE_NAME[z], 12, 600), textWidth(sub(z), 12));
    const lostR = span.lost.x0 + tw('lost');
    const wonL = span.won.x1 - tw('won');
    const ww = tw('waiting');
    const lo = lostR + 20 + ww / 2;
    const hi = wonL - 20 - ww / 2;
    const waitC = lo > hi ? (lo + hi) / 2 : Math.max(lo, Math.min(hi, mid));
    const title = {
      lost: { x: span.lost.x0, anchor: 'start' as const, left: span.lost.x0 },
      waiting: { x: waitC, anchor: 'middle' as const, left: waitC - ww / 2 },
      won: { x: span.won.x1, anchor: 'end' as const, left: wonL },
    };

    // Lost and won blocks travel out from the middle of Waiting: every quote starts undecided.
    const enterFor = (q: QuoteSummary, x: number, w: number, rank: number) => {
      const z = zoneOf(q);
      if (z === 'waiting') return { cls: 'viz-enter-fade', style: d(Math.min(rank, 12) * 12) };
      return { cls: 'dl-from-centre', style: d(80 + Math.min(rank, 12) * 18, Math.round(mid - (x + w / 2))) };
    };

    chart = (
      <svg className="viz-svg dl-svg" width={W} height={wideH} viewBox={`0 0 ${W} ${wideH}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined} {...svgEvents}>
        {ZONES.map((z) => {
          const t = title[z];
          const s = span[z];
          const has = zones[z].length > 0;
          const hot = zoneHover === z || (!hover && pickHere?.kind === 'zone' && pickHere.id === z);
          const tc = t.left + tw(z) / 2;
          const sc = (s.x0 + s.x1) / 2;
          const detached = tc < s.x0 - 4 || tc > s.x1 + 4;
          return (
            <g key={z} className={`dl-zone${has ? '' : ' dl-zone-empty'}`} data-id={has ? `zone:${z}` : undefined} data-hot={hot ? '' : undefined}
              data-picked={pickHere?.kind === 'zone' && pickHere.id === z ? '' : undefined}>
              {has && <rect className="dl-hit" x={Math.min(t.left, s.x0) - 4} y={0} width={Math.max(t.left + tw(z), s.x1) - Math.min(t.left, s.x0) + 8} height={BAND_Y - 4} />}
              <text x={t.x} y={13} textAnchor={t.anchor} className="dl-zone-name">{ZONE_NAME[z]}</text>
              <text x={t.x} y={29} textAnchor={t.anchor} className="dl-zone-sum">{sub(z)}</text>
              <path className="dl-bracket" d={`M${s.x0 + 0.5},${BAND_Y - 6}V${BAND_Y - 10}H${s.x1 - 0.5}V${BAND_Y - 6}`} />
              {detached && <path className="dl-bracket" d={`M${tc},${34}L${sc},${BAND_Y - 10}`} />}
              {!has && (
                <>
                  <rect className="dl-placeholder" x={s.x0 + 0.5} y={BAND_Y + 0.5} width={Math.max(0, s.x1 - s.x0 - 1)} height={BAND - 1} rx={4} />
                  {n === 0 && z === 'waiting' && (() => {
                    const line = fitText('Send your first quote to start the line.', s.x1 - s.x0 - 20, 12, 400, 12);
                    return line ? <text x={sc} y={BAND_Y + BAND / 2 + 4} textAnchor="middle" className="dl-empty">{line}</text> : null;
                  })()}
                </>
              )}
            </g>
          );
        })}
        {ZONES.flatMap((z) =>
          zones[z].map((q, i) => {
            const p = pos.get(q.id)!;
            const rank = z === 'lost' ? zones.lost.length - 1 - i : i;
            return block(q, p.x, p.w, BAND_Y, BAND, enterFor(q, p.x, p.w, rank), true);
          }),
        )}
        {keyH > 0 && keyRow(wideH - 6)}
      </svg>
    );
  } else if (narrow) {
    // ---- narrow: one row per zone, the most useful first, on one shared scale
    const NB = 36;
    const minW = n <= 12 ? 24 : 4;
    const filled = NARROW_ORDER.filter((z) => zones[z].length);
    const k = filled.length ? Math.min(...filled.map((z) => (W - (zones[z].length - 1) * GB) / Math.max(1, sums[z]))) : 0;
    let y = 0;
    const rows = NARROW_ORDER.map((z) => {
      const list = zones[z];
      const top = y;
      const availZ = W - (list.length - 1) * GB;
      const widths = solveWidths(list.map((q) => q.gross), Math.min(availZ, Math.max(sums[z] * k, list.length * minW)), minW);
      y += 20 + NB + (z === 'waiting' && list.length ? 12 : 6) + 12;
      const head = `${ZONE_NAME[z]}`;
      const rest = list.length ? ` · KES\u00a0${wholeKes(sums[z])} · ${plural(list.length, 'quote')}` : ' · none yet';
      const hot = zoneHover === z || (!hover && pickHere?.kind === 'zone' && pickHere.id === z);
      let cx = 0;
      return (
        <g key={z}>
          <g className="dl-zone" data-id={list.length ? `zone:${z}` : undefined} data-hot={hot ? '' : undefined} data-picked={pickHere?.kind === 'zone' && pickHere.id === z ? '' : undefined}>
            {list.length > 0 && <rect className="dl-hit" x={0} y={top} width={W} height={18} />}
            <text x={0} y={top + 13} className="dl-zone-name">{head}<tspan className="dl-zone-sum">{fitText(rest, W - textWidth(head, 12, 600) - 4, 12, 400, 4) ?? ''}</tspan></text>
          </g>
          {!list.length && <rect className="dl-placeholder" x={0.5} y={top + 20.5} width={W - 1} height={NB - 1} rx={4} />}
          {list.map((q, i) => {
            const w = widths[i]!;
            const at = cx;
            cx += w + GB;
            return block(q, at, w, top + 20, NB, { cls: 'viz-enter-fade', style: d(Math.min(i, 12) * 18) }, false);
          })}
        </g>
      );
    });
    const h = y + keyH;
    chart = (
      <svg className="viz-svg dl-svg" width={W} height={h} viewBox={`0 0 ${W} ${h}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined} {...svgEvents}>
        {rows}
        {n === 0 && <text x={W / 2} y={20 + NB / 2 + 4} textAnchor="middle" className="dl-empty">{fitText('Send your first quote to start the line.', W - 20, 12, 400, 12) ?? ''}</text>}
        {keyH > 0 && keyRow(h - 8)}
      </svg>
    );
  }

  return (
    <VizFrame
      label="Every quote by value: lost, waiting for an answer, or won"
      total={n ? <><b>{formatMoney(total)}</b> on {plural(n, 'quote')}</> : <>No quotes yet</>}
      aside={n ? (
        <span className="dl-aside">
          {rate === null
            ? 'No quote has an answer yet'
            : <>Won <b>KES&nbsp;{wholeKes(sums.won)}</b> of {wholeKes(decided)} decided · <b>{rateText}</b> by value</>}
        </span>
      ) : undefined}
      readout={readout}
    >
      <div ref={box} className="dl-box" style={W === 0 ? { height: wideH } : undefined}>{chart}</div>
      <VizKeys label="Quotes on the decision line" items={keys} onHover={setHover} onActivate={activate} />
    </VizFrame>
  );
}

