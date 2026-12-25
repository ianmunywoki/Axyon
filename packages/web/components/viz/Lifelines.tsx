'use client';

import { useMemo, useState } from 'react';
import type { InvoiceSummary } from '@/lib/api';
import type { Linked, Pick } from '@/lib/linked';
import { formatDate, formatMoney } from '@/lib/money';
import { useWidth } from '@/lib/useWidth';
import { type ReadoutAction, VizFrame } from './VizFrame';
import { barPath, dayNum, fitText, type KeyItem, markAt, plural, textWidth, VizKeys, wholeKes } from './salesKit';

// Lifelines: one bar per unpaid invoice on a shared calendar. The pale part runs from the day
// it was issued to the day it is due (the credit given); a red tail runs on from the due date
// to today when it is late. Thicker bars are owed more. Red area is money times days waited,
// so the client using the business as a bank is the one with the biggest red shape.

/** Pick (and hover) for "every overdue invoice", from the axis left of Today. */
export const OVERDUE_PICK: Pick = { kind: 'overdue', id: 'all', label: 'Overdue invoices' };
const OVERDUE = 'overdue';

/** The kinds of pick Lifelines makes. */
export const INVOICE_PICKS = ['invoice', 'overdue'] as const;

export const isUnpaid = (i: InvoiceSummary) => i.outstanding > 0 && i.status !== 'void';
/** Days past due, counted to today in Kenya; 0 when not late or nothing is owed. */
export const lateDays = (i: InvoiceSummary, today: string) => (isUnpaid(i) && i.dueDate < today ? dayNum(today) - dayNum(i.dueDate) : 0);

export function invoiceInPick(i: InvoiceSummary, pick: Pick | null, today: string) {
  if (!pick) return true;
  if (pick.kind === 'invoice') return i.id === pick.id;
  if (pick.kind === 'overdue') return lateDays(i, today) > 0;
  return false;
}

/** The chip's name for a pick, from the loaded invoices (the address carries only kind and id). */
export function invoicePickLabel(pick: Pick | null, invoices: InvoiceSummary[] | undefined): string | null {
  if (!pick) return null;
  if (pick.kind === 'overdue') return OVERDUE_PICK.label;
  const i = pick.kind === 'invoice' ? invoices?.find((x) => x.id === pick.id) : undefined;
  return i ? `${i.number} · ${i.client}` : null;
}

/** A table row lights when its bar (or the overdue group it belongs to) is hovered. */
export const invoiceLit = (i: InvoiceSummary, hover: string | null, today: string) => hover === i.id || (hover === OVERDUE && lateDays(i, today) > 0);

const CAP = 10;
const NARROW = 720;
const X0 = 2;
const GAP = 10;
const TOP = 26;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface Line {
  inv: InvoiceSummary;
  late: number;
  start: number;
  due: number;
  end: number;
  paidShare: number;
}

const statusText = (l: Line, todayN: number) =>
  l.late ? `${plural(l.late, 'day')} late` : l.due <= todayN ? 'due today' : `due in ${plural(l.due - todayN, 'day')}`;

const d = (ms: number) => ({ '--d': `${ms}ms` }) as React.CSSProperties;

export function Lifelines({ invoices, outOf, today, base, linked, onPick, canSend, newHref }: {
  /** Every unpaid invoice (other invoices passed in are left out), oldest due date first. */
  invoices: InvoiceSummary[];
  /** How many invoices are unpaid in all, from the server: when more than were loaded, the visual says so. */
  outOf?: number;
  /** May send documents: the action for a late invoice is "Send reminder", otherwise "Open". */
  canSend: boolean;
  /** Today in Kenya (ISO date). */
  today: string;
  /** `/c/<id>/invoices` */
  base: string;
  linked: Linked;
  /** Pick (or clear) and filter the table. */
  onPick: (p: Pick | null) => void;
  /** Where "New invoice" goes in the empty state; omit when the page already offers it. */
  newHref?: string;
}) {
  const [box, measured] = useWidth<HTMLDivElement>(0);
  const [expanded, setExpanded] = useState(false);
  const { hover, setHover } = linked;
  const pick = linked.pick?.kind === 'invoice' || linked.pick?.kind === 'overdue' ? linked.pick : null;
  const todayN = dayNum(today);

  const lines = useMemo(() => {
    const out: Line[] = invoices.filter(isUnpaid).map((inv) => {
      const start = dayNum(inv.issueDate);
      const due = Math.max(start, dayNum(inv.dueDate));
      const late = lateDays(inv, today);
      const paidShare = inv.status === 'part_paid' && inv.gross > 0 ? Math.min(1, Math.max(0, (inv.gross - inv.outstanding) / inv.gross)) : 0;
      return { inv, late, start, due, end: late ? todayN : due, paidShare };
    });
    // The call to make first: longest red tail, then the next to fall due.
    return out.sort((a, b) => b.late - a.late || (a.late ? 0 : a.due - b.due) || b.inv.outstanding - a.inv.outstanding);
  }, [invoices, today, todayN]);

  const total = lines.reduce((t, l) => t + l.inv.outstanding, 0);
  const lateLines = lines.filter((l) => l.late > 0);
  const lateTotal = lateLines.reduce((t, l) => t + l.inv.outstanding, 0);
  const anyPaid = lines.some((l) => l.paidShare > 0);

  const pickedAt = pick?.kind === 'invoice' ? lines.findIndex((l) => l.inv.id === pick.id) : -1;
  const capped = lines.length > CAP + 1 && !expanded && pickedAt < CAP;
  const shown = capped ? lines.slice(0, CAP) : lines;
  const hidden = capped ? lines.slice(CAP) : [];
  const canCollapse = !capped && expanded && lines.length > CAP + 1 && pickedAt < CAP;

  // Hover from the visual or the table wins; otherwise the pick stays lit.
  const hoverLine = hover ? lines.find((l) => l.inv.id === hover) : undefined;
  const hoverHere = hover === OVERDUE ? lateLines.length > 0 : !!hoverLine && shown.includes(hoverLine);
  const lit = (l: Line) => (hoverHere ? hover === l.inv.id || (hover === OVERDUE && l.late > 0) : !!pick && invoiceInPick(l.inv, pick, today));
  const dimming = hoverHere || (!!pick && shown.some((l) => invoiceInPick(l.inv, pick, today)));
  const overduePicked = pick?.kind === 'overdue';
  const overdueHot = hover === OVERDUE || (!hover && overduePicked);

  const activate = (id: string) => {
    if (id === OVERDUE) return onPick(OVERDUE_PICK);
    const l = lines.find((x) => x.inv.id === id);
    if (l) onPick({ kind: 'invoice', id, label: `${l.inv.number} · ${l.inv.client}` });
  };

  // ---------------------------------------------------------------- readout
  const lineReadout = (l: Line, lead = false) => {
    const name = l.inv.client;
    const when = l.late ? `${plural(l.late, 'day')} late` : l.due <= todayN ? 'due today' : `due in ${plural(l.due - todayN, 'day')}`;
    const title = lead
      ? l.late ? `Most overdue: ${name}, ${when}` : `Due next: ${name}, ${when}`
      : l.late ? `${name} is ${when}` : `${name}: ${when}`;
    const owed = l.paidShare > 0 ? `${formatMoney(l.inv.outstanding)} still owed of ${formatMoney(l.inv.gross)} (paid, credited or withheld)` : `${formatMoney(l.inv.outstanding)} owed`;
    return {
      title,
      detail: `${l.inv.number} · ${owed} · ${l.late ? 'was due' : 'due'} ${formatDate(l.inv.dueDate)}`,
      action: (l.late && canSend
        ? { label: 'Send reminder', href: `${base}/${l.inv.id}?send=1` }
        : { label: 'Open', href: `${base}/${l.inv.id}` }) as ReadoutAction,
    };
  };
  const overdueReadout = () => {
    const oldest = lateLines[0]!;
    return {
      title: `${plural(lateLines.length, 'invoice is', 'invoices are')} overdue`,
      detail: lateLines.length === 1
        ? `${formatMoney(lateTotal)} · ${oldest.inv.client}, ${plural(oldest.late, 'day')} late`
        : `${formatMoney(lateTotal)} between them · the oldest is ${plural(oldest.late, 'day')} late`,
      action: overduePicked
        ? { label: 'Show all invoices', onClick: () => onPick(null) }
        : { label: 'Show only these', onClick: () => onPick(OVERDUE_PICK) },
    };
  };
  const pickedLine = pick?.kind === 'invoice' ? lines.find((l) => l.inv.id === pick.id) : undefined;
  const readout = lines.length === 0
    ? {
        title: 'How to read this',
        detail: 'Each unpaid invoice draws as a line from the day it was issued to the day it’s due. A late one grows a red tail up to today.',
        action: newHref ? { label: 'New invoice', href: newHref } : null,
      }
    : hover === OVERDUE && lateLines.length ? overdueReadout()
    : hoverLine ? lineReadout(hoverLine)
    : pickedLine ? lineReadout(pickedLine)
    : overduePicked && lateLines.length ? overdueReadout()
    : lineReadout(lines[0]!, true);

  // ---------------------------------------------------------------- layout
  const W = measured;
  const narrow = W > 0 && W < NARROW;
  const small = lines.length <= 3;
  const pitch = small ? 46 : shown.length <= 6 ? 34 : 28;
  const maxT = small ? 24 : 22;
  const maxOwed = Math.max(1, ...lines.map((l) => l.inv.outstanding));
  const thick = (l: Line) => (small ? maxT : Math.max(6, Math.round((maxT * l.inv.outstanding) / maxOwed)));
  const extraRow = capped || canCollapse ? 28 : 0;
  const rowsEnd = lines.length ? TOP + shown.length * pitch + extraRow : TOP + 64;
  const yAxis = rowsEnd + 6;
  const wideH = yAxis + 24;

  const sentence = lines.length === 0
    ? 'Timeline of unpaid invoices: nothing is owed.'
    : `${plural(lines.length, 'unpaid invoice')}, each drawn from the day it was issued to the day it is due, thicker where more is owed. ${
        lateLines.length
          ? `${plural(lateLines.length, 'is', 'are')} overdue, with a red tail up to today; the most overdue is ${lateLines[0]!.inv.client}, ${plural(lateLines[0]!.late, 'day')} late.`
          : 'None is overdue.'
      }`;

  const keys: KeyItem[] = [
    ...(lateLines.length ? [{ id: OVERDUE, text: `All ${plural(lateLines.length, 'overdue invoice')}, ${formatMoney(lateTotal)}`, pressed: overduePicked }] : []),
    ...shown.map((l) => ({ id: l.inv.id, text: `${l.inv.client}, ${l.inv.number}, ${formatMoney(l.inv.outstanding)} owed, ${statusText(l, todayN)}`, pressed: pick?.kind === 'invoice' && pick.id === l.inv.id })),
    ...(capped ? [{ id: 'more', text: `Show ${plural(hidden.length, 'more unpaid invoice')}` }] : []),
    ...(canCollapse ? [{ id: 'fewer', text: `Show the first ${CAP} only` }] : []),
  ];

  const onKey = (id: string) => {
    if (id === 'more') return setExpanded(true);
    if (id === 'fewer') return setExpanded(false);
    activate(id);
  };

  const svgEvents = {
    onPointerMove: (e: React.PointerEvent) => {
      const id = markAt(e);
      if (id !== hover) setHover(id);
    },
    onPointerLeave: () => setHover(null),
    onClick: (e: React.MouseEvent) => {
      const act = markAt(e, 'data-act');
      if (act) return setExpanded(act === 'more');
      const id = markAt(e);
      if (id) activate(id);
    },
  };

  const moreText = capped
    ? `+ ${hidden.length} more unpaid · KES\u00a0${wholeKes(hidden.reduce((t, l) => t + l.inv.outstanding, 0))}`
    : `Show the first ${CAP} only`;
  const moreHot = !!hover && hidden.some((l) => l.inv.id === hover);

  let chart: React.ReactNode = null;
  if (W > 0 && !narrow) {
    // ---- the time axis: oldest issue date to the latest due date, always including today
    let lo = Math.min(todayN, ...lines.map((l) => l.start));
    let hi = Math.max(todayN, ...lines.map((l) => l.due));
    if (!lines.length) {
      lo = todayN - 15;
      hi = todayN + 45;
    }
    if (hi - lo < 30) lo = hi - 30; // a week-old invoice shouldn't fill the width
    const padD = Math.max(1.5, (hi - lo) * 0.025);
    lo -= padD;
    hi += padD;

    // Leave room right of each bar for its label: shrink the plot until the widest fits,
    // but never below 58% of the width. A very long client name doesn't get to squeeze the
    // timeline: past a quarter of the width it is shortened (the readout shows it in full).
    const parts = shown.map((l) => ({ name: l.inv.client, amount: wholeKes(l.inv.outstanding), status: statusText(l, todayN) }));
    const nameCap = Math.min(260, W * 0.26);
    let xR = W - 2;
    shown.forEach((l, i) => {
      const f = (l.end - lo) / (hi - lo);
      const p = parts[i]!;
      const need = Math.min(nameCap, textWidth(p.name, 12, 600)) + textWidth(` · ${p.amount} · ${p.status}`, 12) + 2;
      if (f > 0) xR = Math.min(xR, X0 + (W - 2 - GAP - need - X0) / f);
    });
    xR = Math.max(xR, X0 + (W - X0) * 0.58);
    const x = (day: number) => X0 + ((day - lo) / (hi - lo)) * (xR - X0);
    const xT = x(todayN);

    const fitLabel = (p: (typeof parts)[number], avail: number): { name: string | null; rest: string } => {
      const rest = ` · ${p.amount} · ${p.status}`;
      const rw = textWidth(rest, 12);
      if (textWidth(p.name, 12, 600) + rw <= avail) return { name: p.name, rest };
      if (avail - rw >= 72) return { name: fitText(p.name, avail - rw, 12, 600), rest };
      const short = ` · ${p.amount}`;
      const name = fitText(p.name, avail - textWidth(short, 12), 12, 600);
      return name ? { name, rest: short } : { name: null, rest: p.amount };
    };

    const ticks = axisTicks(lo, hi, xR - X0);
    const todayW = textWidth('Today', 11, 600);
    const todayAnchor = xT + todayW / 2 > W ? 'end' : xT - todayW / 2 < 0 ? 'start' : 'middle';
    const overdueEnd = xT - todayW / 2 - 12;
    const overdueLabel = lateLines.length
      ? [`← ${lateLines.length} overdue · KES\u00a0${wholeKes(lateTotal)}`, `← ${lateLines.length} overdue`].find((t) => textWidth(t, 11, 600) <= overdueEnd - X0) ?? null
      : null;

    chart = (
      <svg className="viz-svg ll-svg" width={W} height={wideH} viewBox={`0 0 ${W} ${wideH}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined} {...svgEvents}>
        {/* grid: a hairline at each tick, inside the plot only */}
        {ticks.map((t) => <line key={t.d} x1={x(t.d)} x2={x(t.d)} y1={TOP - 6} y2={yAxis} className="ll-grid" />)}
        <line x1={X0} x2={xR} y1={yAxis} y2={yAxis} className="ll-grid" />

        {lateLines.length > 0 && (
          <rect className="ll-axis-hit" data-id={OVERDUE} data-hot={overdueHot ? '' : undefined} x={X0} y={yAxis - 4} width={Math.max(0, xT - X0)} height={26} rx={6}>
            <title>Show only the overdue invoices</title>
          </rect>
        )}
        {ticks.map((t) => {
          const tx = x(t.d) + (t.anchor === 'start' ? 4 : 0);
          const tw = textWidth(t.label, 11);
          if (t.anchor === 'start' ? tx + tw > W : tx + tw / 2 > W || tx - tw / 2 < 0) return null;
          return <text key={t.d} x={tx} y={yAxis + 16} textAnchor={t.anchor} className="ll-tick">{t.label}</text>;
        })}

        {lines.length === 0 && (
          <text x={X0 + (xR - X0) * 0.62} y={TOP + 36} textAnchor="middle" className="ll-empty viz-enter-fade">
            Nothing is owed. Your next invoice will appear here.
          </text>
        )}

        {shown.map((l, i) => {
          const top = TOP + i * pitch;
          const t = thick(l);
          const cy = top + pitch / 2;
          const y = cy - t / 2;
          const r = Math.min(4, t / 2);
          const x0 = x(l.start);
          const xDue = x(l.due);
          const termW = l.late ? Math.max(0, xDue - x0 - 1) : Math.max(4, xDue - x0);
          const tailX = termW > 0 ? xDue + 1 : x0;
          const tailW = Math.max(3, xT - tailX);
          const labelX = (l.late ? tailX + tailW : x0 + termW) + GAP;
          const lab = fitLabel(parts[i]!, W - 2 - labelX);
          const paidH = Math.max(2, Math.round(t * 0.3));
          const inset = (t - paidH) / 2;
          const on = lit(l);
          const picked = pick?.kind === 'invoice' && pick.id === l.inv.id;
          return (
            <g key={l.inv.id} className="viz-mark ll-row" data-id={l.inv.id} data-hot={on ? '' : undefined} data-picked={picked ? '' : undefined}>
              <rect className="ll-hit" x={0} y={top + 1} width={W} height={pitch - 2} rx={8} />
              {termW > 0 && (
                <path className="ll-bar ll-term viz-enter-x" d={barPath(x0, y, termW, t, r, l.late ? 0 : r)} style={d(Math.min(i, 12) * 18)} />
              )}
              {l.paidShare > 0 && termW >= 10 && (
                <rect className="ll-paid viz-enter-x" x={x0 + inset} y={cy - paidH / 2} width={Math.max(2, (termW - inset * 2) * l.paidShare)} height={paidH} rx={paidH / 2} style={d(Math.min(i, 12) * 18)} />
              )}
              {l.late > 0 && (
                <path className="ll-bar ll-tail viz-enter-x" d={barPath(tailX, y, tailW, t, termW > 0 ? 0 : r, r)} style={d(200 + Math.min(i, 12) * 18)} />
              )}
              <text className="ll-label viz-enter-fade" x={labelX} y={cy + 4} style={d(140 + Math.min(i, 12) * 18)}>
                {lab.name && <tspan className="ll-name">{lab.name}</tspan>}
                <tspan className="ll-rest">{lab.rest}</tspan>
              </text>
            </g>
          );
        })}

        {extraRow > 0 && (
          <g className="ll-more viz-enter-fade" data-act={capped ? 'more' : 'fewer'} data-hot={moreHot ? '' : undefined} style={d(Math.min(shown.length, 12) * 18)}>
            <rect className="ll-hit" x={0} y={TOP + shown.length * pitch + 1} width={W} height={26} rx={8} />
            <text x={X0 + 4} y={TOP + shown.length * pitch + 18}>{moreText}</text>
          </g>
        )}

        {/* Today: drawn last so it crosses the bars */}
        <line x1={xT} x2={xT} y1={18} y2={yAxis} className="ll-today" />
        <text x={xT} y={12} textAnchor={todayAnchor} className="ll-today-label">Today</text>
        {overdueLabel && (
          <g className="ll-overdue-link" data-id={OVERDUE} data-hot={overdueHot ? '' : undefined}>
            <rect className="ll-hit" x={overdueEnd - textWidth(overdueLabel, 11, 600) - 6} y={0} width={textWidth(overdueLabel, 11, 600) + 12} height={18} rx={6} />
            <text x={overdueEnd} y={12} textAnchor="end">{overdueLabel}</text>
          </g>
        )}
      </svg>
    );
  } else if (narrow) {
    // ---- narrow: no axis; name and amount, with a 6px bar under each (red share = days late)
    const NP = 44;
    const top0 = lateLines.length ? 26 : 4;
    const maxSpan = Math.max(1, ...lines.map((l) => l.end - l.start));
    const len = (days: number) => (days / maxSpan) * (W - 4);
    const h = lines.length ? top0 + shown.length * NP + extraRow + 4 : 64;
    const overdueText = `${plural(lateLines.length, 'invoice')} overdue · KES\u00a0${wholeKes(lateTotal)}`;
    chart = (
      <svg className="viz-svg ll-svg" width={W} height={h} viewBox={`0 0 ${W} ${h}`} role="img" aria-label={sentence} data-hovering={dimming ? '' : undefined} {...svgEvents}>
        {lines.length === 0 && (
          <text x={W / 2} y={26} textAnchor="middle" className="ll-empty">
            <tspan x={W / 2}>Nothing is owed.</tspan>
            <tspan x={W / 2} dy={18}>Your next invoice will appear here.</tspan>
          </text>
        )}
        {lateLines.length > 0 && (
          <g className="ll-overdue-link" data-id={OVERDUE} data-hot={overdueHot ? '' : undefined}>
            <rect className="ll-hit" x={0} y={0} width={Math.min(W, textWidth(overdueText, 11, 600) + 12)} height={22} rx={6} />
            <text x={2} y={14}>{fitText(overdueText, W - 4, 11, 600) ?? ''}</text>
          </g>
        )}
        {shown.map((l, i) => {
          const y0 = top0 + i * NP;
          const right = `${wholeKes(l.inv.outstanding)} · ${statusText(l, todayN)}`;
          const rightText = textWidth(right, 12) <= W * 0.5 ? right : wholeKes(l.inv.outstanding);
          const name = fitText(l.inv.client, W - textWidth(rightText, 12) - 14, 12, 600) ?? '';
          const termLen = len(l.due - l.start);
          const tail = l.late ? Math.max(3, len(l.late)) : 0;
          const termW = l.late ? Math.max(0, termLen - 1) : Math.max(4, termLen);
          const on = lit(l);
          const picked = pick?.kind === 'invoice' && pick.id === l.inv.id;
          return (
            <g key={l.inv.id} className="viz-mark ll-row" data-id={l.inv.id} data-hot={on ? '' : undefined} data-picked={picked ? '' : undefined}>
              <rect className="ll-hit" x={0} y={y0} width={W} height={NP - 2} rx={8} />
              <text x={2} y={y0 + 16} className="ll-label viz-enter-fade" style={d(Math.min(i, 12) * 18)}><tspan className="ll-name">{name}</tspan></text>
              <text x={W - 2} y={y0 + 16} textAnchor="end" className="ll-label viz-enter-fade" style={d(Math.min(i, 12) * 18)}><tspan className="ll-rest">{rightText}</tspan></text>
              {termW > 0 && <path className="ll-bar ll-term viz-enter-x" d={barPath(2, y0 + 24, termW, 6, 3, l.late ? 0 : 3)} style={d(Math.min(i, 12) * 18)} />}
              {tail > 0 && <path className="ll-bar ll-tail viz-enter-x" d={barPath(2 + termW + (termW > 0 ? 2 : 0), y0 + 24, tail, 6, termW > 0 ? 0 : 3, 3)} style={d(200 + Math.min(i, 12) * 18)} />}
            </g>
          );
        })}
        {extraRow > 0 && (
          <g className="ll-more" data-act={capped ? 'more' : 'fewer'} data-hot={moreHot ? '' : undefined}>
            <rect className="ll-hit" x={0} y={top0 + shown.length * NP} width={W} height={26} rx={8} />
            <text x={2} y={top0 + shown.length * NP + 17}>{fitText(moreText, W - 4, 12, 600) ?? ''}</text>
          </g>
        )}
      </svg>
    );
  }

  // More unpaid invoices than could be loaded (thousands): say so, never pass a part off as all.
  // The ones loaded are those due longest ago, so the most overdue are always here.
  const partial = outOf !== undefined && outOf > lines.length;

  return (
    <VizFrame
      label="Unpaid invoices from issue date to due date, and how late each is"
      total={lines.length
        ? partial
          ? <><b>{formatMoney(total)}</b> on the {plural(lines.length, 'unpaid invoice')} due longest ago, of {outOf!.toLocaleString('en-KE')}</>
          : <><b>{formatMoney(total)}</b> on {plural(lines.length, 'unpaid invoice')}</>
        : <>No unpaid invoices</>}
      aside={lines.length ? (
        <span className="ll-key" aria-hidden>
          <span><i className="ll-sw ll-sw-term" />Credit term</span>
          {lateLines.length > 0 && <span><i className="ll-sw ll-sw-late" />Days late</span>}
          {/* Payments, credit notes and tax the client withheld all count. */}
          {anyPaid && <span><i className="ll-sw ll-sw-paid" />Settled so far</span>}
          {!small && (
            <span>
              <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden><rect x="0" y="1" width="6" height="10" rx="2" className="ll-sw-svg" /><rect x="9" y="4" width="6" height="4" rx="1.5" className="ll-sw-svg" /></svg>
              Thicker means more owed
            </span>
          )}
        </span>
      ) : undefined}
      readout={readout}
    >
      <div ref={box} className="ll-box" style={W === 0 ? { height: wideH } : undefined}>{chart}</div>
      <VizKeys label="Unpaid invoices, most overdue first" items={keys} onHover={(id) => setHover(id === 'more' || id === 'fewer' ? null : id)} onActivate={onKey} />
    </VizFrame>
  );
}

/** Ticks for a day-number range: weeks when it is short, months (or every few) when long. */
function axisTicks(lo: number, hi: number, plotW: number) {
  const maxN = Math.max(2, Math.floor(plotW / 86));
  const at = (day: number) => new Date(day * 86_400_000);
  type Tick = { d: number; label: string; anchor: 'start' | 'middle' };
  const weeks = (n: number): Tick[] => {
    const out: Tick[] = [];
    let day = Math.ceil(lo);
    while (at(day).getUTCDay() !== 1) day++;
    for (; day <= hi; day += 7 * n) out.push({ d: day, label: `${at(day).getUTCDate()} ${MONTHS[at(day).getUTCMonth()]}`, anchor: 'middle' });
    return out;
  };
  const months = (n: number): Tick[] => {
    const out: Tick[] = [];
    const s = at(Math.ceil(lo));
    let m = s.getUTCMonth() + (s.getUTCDate() > 1 ? 1 : 0);
    while (m % n) m++;
    for (let guard = 0; guard < 400; guard++, m += n) {
      const day = Math.round(Date.UTC(s.getUTCFullYear(), m, 1) / 86_400_000);
      if (day > hi) break;
      const mo = at(day).getUTCMonth();
      out.push({ d: day, label: mo === 0 ? `Jan ${at(day).getUTCFullYear()}` : MONTHS[mo]!, anchor: 'start' });
    }
    return out;
  };
  for (const make of [() => weeks(1), () => weeks(2), () => months(1), () => months(2), () => months(3), () => months(6)]) {
    const t = make();
    if (t.length <= maxN) return t;
  }
  return months(12);
}
