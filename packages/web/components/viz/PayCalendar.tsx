'use client';

import { useMemo, useRef, useState } from 'react';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import type { BillSummary, SpendSummary } from '@/lib/api';
import type { Linked, Pick } from '@/lib/linked';
import { stagger } from '@/lib/motion';
import { addDaysIso, formatMoney } from '@/lib/money';
import { useRoving } from '@/lib/roving';
import { useWidth } from '@/lib/useWidth';

// What must leave the bank, and when. The next five weeks as day columns; each unpaid bill is a
// block on its due date, as tall as the money that will actually go out (the bill less any
// withholding tax kept back for KRA). Overdue bills wait in a wide column at the left and bills
// due further out in a column at the right, so the total always equals the table. Pins mark the
// days withholding tax kept back from suppliers is due to KRA: five working days after each payment.

const DAYS = 35;
// Vertical layout in px: captions, the running-total band, the blocks, the day numbers.
const LABEL_Y = 12;
const STEP_TOP = 30;
const STEP_BOT = 78;
const BLOCK_TOP = 92;
const BASE = 196;
const DAY_Y = 212;
const H = 220;

type ColKind = 'overdue' | 'day' | 'later';
interface Col { i: number; kind: ColKind; from: string; to: string; bills: BillSummary[]; total: number; cum: number; x: number; w: number }
interface Block { b: BillSummary; col: number; x: number; y: number; w: number; h: number; n: number }
interface Seg { kind: ColKind; from: string; to: string; x: number; w: number; full: string; fit: string }
/** Withholding tax due to KRA on one date, kept back from the payments made on `paidOn`. */
interface Pin { date: string; amount: number; payments: number; paidOn: string[] }
type Read = { title: React.ReactNode; detail?: React.ReactNode; action?: ReadoutAction | null };

export const toPay = (b: BillSummary) => b.gross - b.wht;
const money = (c: number) => formatMoney(c).replace(/\.00$/, '');
const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Fixed abbreviations: the browser's en-GB gives "Sept", which is wider than a day column.
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayNum = (iso: string) => Number(iso.slice(8, 10));
const mon = (iso: string) => MON[Number(iso.slice(5, 7)) - 1] ?? '';
const dm = (iso: string) => `${dayNum(iso)} ${mon(iso)}`;
const wdm = (iso: string) => `${WD[new Date(`${iso}T00:00:00Z`).getUTCDay()]} ${dm(iso)}`;
const daysFrom = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const span = (from: string, to: string) => (from.slice(0, 7) === to.slice(0, 7) ? `${dayNum(from)}–${dm(to)}` : `${dm(from)} – ${dm(to)}`);
const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();

let ctx: CanvasRenderingContext2D | null = null;
function textWidth(s: string, px: number, weight = 400) {
  if (typeof document === 'undefined') return s.length * px * 0.56;
  ctx ??= document.createElement('canvas').getContext('2d');
  if (!ctx) return s.length * px * 0.56;
  ctx.font = `${weight} ${px}px ${getComputedStyle(document.body).fontFamily}`;
  return ctx.measureText(s).width;
}

const RANGE = /^(\d{4}-\d{2}-\d{2})?\.\.(\d{4}-\d{2}-\d{2})?$/;

/** A range of due dates is "from..to"; a blank end is open, so "..2026-12-11" is everything due by the 11th, overdue included. */
function inRange(range: string, due: string) {
  const [from = '', to = ''] = range.split('..');
  return (!from || due >= from) && (!to || due <= to);
}

/** The kinds of pick the Pay Calendar makes. */
export const BILL_PICKS = ['bill', 'due'] as const;

/** Whether a bill belongs to a pick made in the Pay Calendar (one bill, or a range of due dates). */
export function billMatchesPick(pick: Pick, b: BillSummary) {
  if (pick.kind === 'bill') return b.id === pick.id;
  if (pick.kind === 'due') return RANGE.test(pick.id) && b.status === 'unpaid' && inRange(pick.id, b.dueDate);
  return false;
}

/** Whether a bill is in focus: hovered itself, or inside a hovered day or week. */
export function billInFocus(hover: string | null, b: BillSummary) {
  if (!hover) return false;
  if (hover === b.id) return true;
  return hover.startsWith('due:') && b.status === 'unpaid' && inRange(hover.slice(4), b.dueDate);
}

/** "Overdue", "Due by 11 Dec", "Due 7–13 Dec", "Due Fri 4 Dec", "Due 6 Jan or later". */
export function dueLabel(range: string, today: string) {
  const [from = '', to = ''] = range.split('..');
  if (!from && !to) return 'All bills to pay';
  if (!from) return to === addDaysIso(today, -1) ? 'Overdue' : `Due by ${dm(to)}`;
  if (!to) return `Due ${dm(from)} or later`;
  return from === to ? `Due ${wdm(from)}` : `Due ${span(from, to)}`;
}

/** The chip's words for the current pick, from the bills themselves (never from the address). */
export function billPickLabel(pick: Pick | null, bills: BillSummary[] | undefined, today: string): string | null {
  if (!pick) return null;
  if (pick.kind === 'bill') {
    const b = bills?.find((x) => x.id === pick.id);
    return b ? `${b.supplier} · ${b.number}` : null;
  }
  return pick.kind === 'due' && RANGE.test(pick.id) ? dueLabel(pick.id, today) : null;
}

export function PayCalendar({ bills, summary, today, linked, onPick, onShow, billHref, newBillHref, canPay }: {
  /** Every bill the page loaded (only unpaid ones are drawn); undefined while loading. */
  bills: BillSummary[] | undefined;
  summary: SpendSummary | undefined;
  /** Today in Kenya, YYYY-MM-DD. */
  today: string;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  /** Bring the table, filtered to the pick, into view. */
  onShow: () => void;
  billHref: (id: string) => string;
  newBillHref: string | null;
  canPay: boolean;
}) {
  const [box, W] = useWidth<HTMLDivElement>(980);
  const narrow = W < 720;
  const { hover, setHover, pick } = linked;
  const svg = useRef<SVGSVGElement>(null);
  const keys = useRef<HTMLDivElement>(null);
  const roving = useRoving(keys);
  const [drag, setDrag] = useState<{ a: number; b: number; bill: string | null } | null>(null);

  const yesterday = addDaysIso(today, -1);
  const lastDay = addDaysIso(today, DAYS - 1);
  const laterFrom = addDaysIso(today, DAYS);
  const unpaid = useMemo(() => (bills ?? []).filter((b) => b.status === 'unpaid'), [bills]);
  const byId = useMemo(() => new Map(unpaid.map((b) => [b.id, b])), [unpaid]);

  const cols = useMemo(() => {
    const largestFirst = (l: BillSummary[]) => [...l].sort((p, q) => toPay(q) - toPay(p) || p.number.localeCompare(q.number));
    const overdue: BillSummary[] = [];
    const later: BillSummary[] = [];
    const days: BillSummary[][] = Array.from({ length: DAYS }, () => []);
    for (const b of unpaid) {
      if (b.dueDate < today) overdue.push(b);
      else if (b.dueDate > lastDay) later.push(b);
      else days[daysFrom(today, b.dueDate)]?.push(b);
    }
    const ow = W < 960 ? 56 : 68;
    const gap = 10;
    const lw = later.length ? 56 : 0;
    const dayW = (W - ow - gap - (lw ? gap + lw : 0)) / DAYS;
    const out: Col[] = [{ i: 0, kind: 'overdue', from: '', to: yesterday, bills: largestFirst(overdue), total: 0, cum: 0, x: 0, w: ow }];
    days.forEach((l, d) => {
      const date = addDaysIso(today, d);
      out.push({ i: d + 1, kind: 'day', from: date, to: date, bills: largestFirst(l), total: 0, cum: 0, x: ow + gap + d * dayW, w: dayW });
    });
    if (lw) out.push({ i: DAYS + 1, kind: 'later', from: laterFrom, to: '', bills: largestFirst(later), total: 0, cum: 0, x: W - lw, w: lw });
    let cum = 0;
    for (const c of out) {
      c.total = sum(c.bills.map(toPay));
      cum += c.total;
      c.cum = cum;
    }
    return out;
  }, [unpaid, today, lastDay, laterFrom, yesterday, W]);

  const total = cols[cols.length - 1]?.cum ?? 0;
  const overdueCol = cols[0]!;
  const later = cols.find((c) => c.kind === 'later');

  // Stacked blocks, largest at the bottom, a 2px surface gap between them.
  const blocks = useMemo(() => {
    const band = BASE - BLOCK_TOP;
    const max = Math.max(1, ...cols.map((c) => c.total));
    const out: Block[] = [];
    for (const c of cols) {
      const w = c.kind === 'day' ? Math.min(24, Math.max(4, c.w - 4)) : Math.min(44, c.w - 16);
      let hs = c.bills.map((b) => Math.max(5, (toPay(b) / max) * band));
      const t = sum(hs);
      if (t > band) hs = hs.map((h) => (h * band) / t);
      let y = BASE;
      c.bills.forEach((b, j) => {
        const h = hs[j]!;
        y -= h;
        out.push({ b, col: c.i, x: c.x + (c.w - w) / 2, y: y + 2, w, h: Math.max(1.5, h - 2), n: out.length });
      });
    }
    return out;
  }, [cols]);

  // Week brackets under the days (plus Overdue and Later): click one to pick that week.
  const segs = useMemo(() => {
    const out: Seg[] = [{ kind: 'overdue', from: '', to: yesterday, x: overdueCol.x, w: overdueCol.w, full: 'Overdue', fit: 'Overdue' }];
    const days = cols.filter((c) => c.kind === 'day');
    let start: Col | null = null;
    for (let k = 0; k < days.length; k++) {
      const c = days[k]!;
      start ??= c;
      const next = days[k + 1];
      if (next && weekday(next.from) !== 1) continue;
      const w = c.x + c.w - start.x;
      const thisWeek = start.from === today;
      const full = thisWeek ? 'This week' : start.from === c.to ? dm(c.to) : span(start.from, c.to);
      const short = start.from === c.to ? String(dayNum(c.to)) : `${dayNum(start.from)}–${dayNum(c.to)}`;
      const fit = textWidth(full, 11.5) + 12 <= w ? full : textWidth(short, 11.5) + 6 <= w ? short : '';
      out.push({ kind: 'day', from: start.from, to: c.to, x: start.x, w, full, fit });
      start = null;
    }
    if (later) out.push({ kind: 'later', from: laterFrom, to: '', x: later.x, w: later.w, full: `${dm(laterFrom)} on`, fit: 'Later' });
    return out;
  }, [cols, overdueCol, later, today, yesterday, laterFrom]);

  // Withholding tax kept back from suppliers is due to KRA five working days after each payment
  // (KRA's rule since the Finance Act 2023), worked out by the server. Only dates still to come.
  const pins = useMemo<Pin[]>(
    () => (summary?.whtUpcoming ?? [])
      .filter((w) => w.dueDate >= today && w.dueDate <= lastDay)
      .map((w) => ({ date: w.dueDate, amount: w.amount, payments: w.payments, paidOn: w.paidOn })),
    [today, lastDay, summary],
  );

  // Hovering a day asks "what must be paid by then": everything due up to it, overdue included.
  const cumRange = (c: Col) => (c.kind === 'later' ? `${laterFrom}..` : `..${c.to}`);
  const dragRange = drag && drag.a !== drag.b
    ? `${cols[Math.min(drag.a, drag.b)]!.from}..${cols[Math.max(drag.a, drag.b)]!.to}`
    : null;

  const pickBill = (b: BillSummary) => onPick({ kind: 'bill', id: b.id, label: `${b.supplier} · ${b.number}` });
  const pickedRange = pick?.kind === 'due' && RANGE.test(pick.id) ? pick.id : null;
  const isPicked = (range: string) => pickedRange === range;
  const pickRange = (range: string) => onPick({ kind: 'due', id: range, label: dueLabel(range, today) });

  // What is lit: a drag in progress, then what is hovered (here or in the table), then the pick.
  const hoverHere = !!hover && (hover.startsWith('due:') || byId.has(hover));
  const focus: ((b: BillSummary) => boolean) | null = dragRange
    ? (b) => inRange(dragRange, b.dueDate)
    : hoverHere
      ? (b) => billInFocus(hover, b)
      : pick && (pick.kind === 'bill' || pickedRange)
        ? (b) => billMatchesPick(pick, b)
        : null;

  // The column whose running total is being asked about (hovered day, or the end of a drag).
  const askCol = drag && drag.a !== drag.b
    ? cols[Math.max(drag.a, drag.b)]
    : hover?.startsWith('due:')
      ? cols.find((c) => `due:${cumRange(c)}` === hover)
      : undefined;
  const selRange = dragRange ?? pickedRange;

  // ------------------------------------------------------------- readout

  const dueText = (b: BillSummary) => {
    const d = daysFrom(today, b.dueDate);
    return d < 0 ? `${plural(-d, 'day')} overdue` : d === 0 ? 'due today' : d === 1 ? 'due tomorrow' : `due ${wdm(b.dueDate)}`;
  };
  const payAction = (b: BillSummary): ReadoutAction => ({ label: canPay ? 'Record payment' : 'Open bill', href: billHref(b.id) });

  function billRead(b: BillSummary): Read {
    return {
      title: `${b.supplier} · ${money(toPay(b))}`,
      detail: [
        `${b.number}${b.supplierReference ? ` (their ${b.supplierReference})` : ''}`,
        dueText(b),
        b.wht ? `after ${money(b.wht)} withholding tax` : null,
        b.flagged ? 'tax flag to check' : null,
      ].filter(Boolean).join(' · '),
      action: payAction(b),
    };
  }

  function rangeRead(range: string): Read {
    const list = unpaid.filter((b) => inRange(range, b.dueDate));
    const [from = '', to = ''] = range.split('..');
    const label = dueLabel(range, today);
    if (!list.length) return { title: label === 'Overdue' ? 'Nothing is overdue' : 'Nothing to pay', detail: label, action: null };
    const phrase = label === 'Overdue' ? 'overdue' : !from && to ? `to pay by ${dm(to)}` : label.replace(/^Due/, 'due');
    const late = from ? 0 : sum(list.filter((b) => b.dueDate < today).map(toPay));
    const wht = sum(list.map((b) => b.wht));
    const names = [...new Set([...list].sort((p, q) => toPay(q) - toPay(p)).map((b) => b.supplier))];
    const who = names.length <= 2 ? names.join(' and ') : `${names.slice(0, 2).join(', ')} and ${plural(names.length - 2, 'other')}`;
    return {
      title: `${plural(list.length, 'bill')} · ${money(sum(list.map(toPay)))} ${phrase}`,
      detail: [
        late && label !== 'Overdue' ? `${money(late)} of it is already overdue` : null,
        wht ? `${money(wht)} withholding tax kept back for KRA` : null,
      ].filter(Boolean).join(' · ') || who,
      action: {
        label: 'Show these',
        onClick: () => {
          if (!isPicked(range)) pickRange(range);
          onShow();
        },
      },
    };
  }

  function pinRead(date: string): Read {
    const p = pins.find((q) => q.date === date);
    if (!p) return { title: `Withholding tax to KRA by ${wdm(date)}`, action: null };
    const when = p.paidOn.map(wdm);
    const paid = when.length === 1 ? when[0] : `${when.slice(0, -1).join(', ')} and ${when[when.length - 1]}`;
    return {
      title: `Withholding tax to KRA · ${money(p.amount)} by ${wdm(date)}`,
      detail: `Kept back when you paid ${plural(p.payments, 'bill')} on ${paid}. KRA expects it within five working days of each payment.`,
      action: null,
    };
  }

  function defaultRead(): Read {
    if (!bills) return { title: ' ' };
    if (!unpaid.length) return { title: 'Record bills as they arrive', detail: 'Each lands here on its due date, so you can see what must leave the bank, and when.', action: newBillHref ? { label: 'Record a bill', href: newBillHref } : null };
    const over = overdueCol.bills;
    if (over.length) {
      const oldest = [...over].sort((p, q) => p.dueDate.localeCompare(q.dueDate))[0]!;
      return {
        title: `${plural(over.length, 'bill')} overdue · ${money(overdueCol.total)}`,
        detail: `${over.length > 1 ? 'The oldest is ' : ''}${oldest.supplier}, ${plural(-daysFrom(today, oldest.dueDate), 'day')} late. Pay overdue bills first.`,
        action: over.length === 1 ? payAction(oldest) : { label: 'Show these', onClick: () => { if (!isPicked(`..${yesterday}`)) pickRange(`..${yesterday}`); onShow(); } },
      };
    }
    const next = [...unpaid].sort((p, q) => p.dueDate.localeCompare(q.dueDate) || toPay(q) - toPay(p))[0]!;
    return { title: `Next to pay: ${next.supplier} · ${money(toPay(next))}`, detail: `${next.number} · ${dueText(next)}`, action: payAction(next) };
  }

  const readout: Read = dragRange
    ? rangeRead(dragRange)
    : hover?.startsWith('kra:')
      ? pinRead(hover.slice(4))
      : hover?.startsWith('due:')
        ? rangeRead(hover.slice(4))
        : hover && byId.has(hover)
          ? billRead(byId.get(hover)!)
          : pick?.kind === 'bill' && byId.has(pick.id)
            ? billRead(byId.get(pick.id)!)
            : pickedRange
              ? rangeRead(pickedRange)
              : defaultRead();

  // ------------------------------------------------------------- pointer: hover, click, drag

  const locate = (e: React.PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    const px = e.clientX - r.left;
    let i = cols.length - 1;
    for (const c of cols) if (px < c.x + c.w + 5) { i = c.i; break; }
    return { i, py: e.clientY - r.top };
  };
  const blockAt = (i: number, py: number) => (py >= BLOCK_TOP - 8 ? blocks.find((k) => k.col === i && py >= k.y - 2 && py <= k.y + k.h + 1) ?? null : null);
  const onPin = (e: React.PointerEvent) => !!(e.target as Element).closest?.('[data-pin]');
  const setHoverTo = (next: string | null) => { if (next !== hover) setHover(next); };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || onPin(e)) return;
    const { i, py } = locate(e);
    if (py < STEP_TOP - 8) return;
    svg.current?.setPointerCapture(e.pointerId);
    // A drag speaks for itself: drop the hover so the range being drawn (then picked) is what's lit.
    setHoverTo(null);
    setDrag({ a: i, b: i, bill: blockAt(i, py)?.b.id ?? null });
  };
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const { i, py } = locate(e);
    if (drag) {
      if (i !== drag.b) setDrag({ ...drag, b: i });
      return;
    }
    if (e.pointerType === 'touch' || onPin(e)) return;
    if (py < STEP_TOP - 8) return setHoverTo(null);
    const blk = blockAt(i, py);
    setHoverTo(blk ? blk.b.id : `due:${cumRange(cols[i]!)}`);
  };
  const onPointerUp = () => {
    if (!drag) return;
    const { a, b, bill } = drag;
    setDrag(null);
    if (a !== b && dragRange) return pickRange(dragRange);
    if (bill && byId.has(bill)) return pickBill(byId.get(bill)!);
    const c = cols[a];
    if (c && c.cum > 0) pickRange(cumRange(c));
  };

  // ------------------------------------------------------------- drawing

  const ys = (v: number) => STEP_BOT - (total ? (v / total) * (STEP_BOT - STEP_TOP - 4) : 0);
  let stepPath = `M ${overdueCol.x} ${STEP_BOT}`;
  for (const c of cols) stepPath += ` H ${c.x.toFixed(1)} V ${ys(c.cum).toFixed(1)} H ${(c.x + c.w).toFixed(1)}`;
  const anyFlag = unpaid.some((b) => b.flagged);
  const whtAll = sum(unpaid.map((b) => b.wht));
  const nextPin = pins[0];

  const covers = (c: Col, range: string) => {
    const [f = '', t = ''] = range.split('..');
    return (!t || !c.from || c.from <= t) && (!f || !c.to || c.to >= f);
  };
  const sel = selRange ? cols.filter((c) => covers(c, selRange)) : [];
  const selFirst = sel[0];
  const selLast = sel[sel.length - 1];

  const emptyText = `No bills to pay.${nextPin ? ` Withholding tax of ${money(nextPin.amount)} is due to KRA by ${wdm(nextPin.date)}.` : ''}`;
  const sentence = !bills
    ? 'Bills to pay, by due date. Loading.'
    : unpaid.length === 0
      ? emptyText
      : `${plural(unpaid.length, 'bill')} to pay, ${money(total)} in all, placed on their due dates over the next five weeks.${overdueCol.bills.length ? ` ${overdueCol.bills.length} ${overdueCol.bills.length === 1 ? 'is' : 'are'} overdue, ${money(overdueCol.total)}.` : ''}${nextPin ? ` Withholding tax is due to KRA by ${wdm(nextPin.date)}.` : ''}`;

  // Weekends as one band per Saturday–Sunday, so they read as calendar shading, not as empty bars.
  const weekends: { key: string; x: number; w: number }[] = [];
  for (const c of cols) {
    if (c.kind !== 'day' || (weekday(c.from) !== 0 && weekday(c.from) !== 6)) continue;
    const prev = weekends[weekends.length - 1];
    if (prev && weekday(c.from) === 0 && Math.abs(prev.x + prev.w - c.x) < 1) prev.w += c.w;
    else weekends.push({ key: c.from, x: c.x, w: c.w });
  }

  // Narrow: one bar per week on a shared scale (the largest week fills the row).
  const weekMax = Math.max(1, ...segs.map((t) => sum(unpaid.filter((b) => inRange(`${t.from}..${t.to}`, b.dueDate)).map(toPay))));

  const stepDelay = `${Math.min(blocks.length, 12) * 18 + 140}ms`;
  const pinLabel = (p: Pin) => `Withholding tax to KRA · ${money(p.amount)}`;
  const pinX = (p: Pin) => { const c = cols[daysFrom(today, p.date) + 1]; return c ? c.x + c.w / 2 : null; };
  const pinClash = pins.some((p) => { const x = pinX(p); return x !== null && x < 150; });
  // Pins can fall a few days apart. Pins close enough that a label would run over the next dot share
  // one label, written after the last of them ("… on 2 dates"); each pin keeps its own dot, line,
  // readout and place in the keyboard list.
  const pinLabels = (() => {
    const out: { key: string; x0: number; x1: number; text: string; amount: string; lx: number; right: boolean; lw: number }[] = [];
    const placed = pins.map((p) => ({ p, x: pinX(p) })).filter((q): q is { p: Pin; x: number } => q.x !== null);
    const when = (group: Pin[]) => {
      if (group.length === 1) return '';
      const [a, b] = [group[0]!.date, group[group.length - 1]!.date];
      if (group.length > 2) return ` on ${group.length} dates from ${dm(a)}`;
      return ` due ${a.slice(0, 7) === b.slice(0, 7) ? dayNum(a) : dm(a)} and ${dm(b)}`;
    };
    const textFor = (group: Pin[]) => ({
      text: 'Withholding tax to KRA',
      amount: ` · ${money(sum(group.map((q) => q.amount)))}${when(group)}`,
    });
    let end = -Infinity;
    for (let i = 0; i < placed.length; ) {
      const group = [placed[i]!];
      let j = i + 1;
      for (; j < placed.length; j++) {
        const t = textFor([...group, placed[j]!].map((q) => q.p));
        const lw = textWidth(t.text + t.amount, 11.5);
        // The next dot would sit under this label: take it into the group.
        if (placed[j]!.x <= group[group.length - 1]!.x + 9 + lw + 8 && placed[j]!.x - group[0]!.x < W / 2) group.push(placed[j]!);
        else break;
      }
      i = j;
      const t = textFor(group.map((q) => q.p));
      const lw = textWidth(t.text + t.amount, 11.5);
      const x0 = group[0]!.x;
      const x1 = group[group.length - 1]!.x;
      const right = x1 + 10 + lw <= W;
      const from = right ? x0 - 8 : x0 - lw - 14;
      if (from < end + 8) continue;
      out.push({ key: group.map((q) => q.p.date).join(','), x0, x1, ...t, lx: right ? x1 + 9 : x0 - 9, right, lw });
      end = right ? x1 + 9 + lw : x1 + 8;
    }
    return out;
  })();

  const keyList = (
    <div className="viz-keys" ref={keys} role="group" aria-label="Bills to pay, by due date" {...roving}>
      {blocks.map((k) => (
        <button key={k.b.id} type="button" aria-pressed={pick?.kind === 'bill' && pick.id === k.b.id}
          onFocus={() => setHover(k.b.id)} onBlur={() => setHover(null)} onClick={() => pickBill(k.b)}>
          {k.b.supplier}, {money(toPay(k.b))}, {dueText(k.b)}
        </button>
      ))}
      {pins.map((p) => (
        <button key={p.date} type="button" onFocus={() => setHover(`kra:${p.date}`)} onBlur={() => setHover(null)}>
          {pinLabel(p)}, due {wdm(p.date)}
        </button>
      ))}
    </div>
  );

  const weekButton = (s: Seg, stacked = false) => {
    const range = `${s.from}..${s.to}`;
    const list = unpaid.filter((b) => inRange(range, b.dueDate));
    return (
      <button key={range} type="button" className="pc-week" aria-pressed={isPicked(range)}
        style={stacked ? undefined : { left: s.x, width: s.w }}
        aria-label={`${dueLabel(range, today)}: ${list.length ? `${plural(list.length, 'bill')}, ${money(sum(list.map(toPay)))}` : 'nothing to pay'}`}
        onClick={() => pickRange(range)}
        onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`due:${range}`); }}
        onPointerLeave={() => setHover(null)}
        onFocus={() => setHover(`due:${range}`)} onBlur={() => setHover(null)}>
        {stacked ? s.full : s.fit}
      </button>
    );
  };

  return (
    <VizFrame
      label="Pay calendar: bills to pay over the next five weeks, by due date"
      total={!bills ? ' ' : unpaid.length ? (
        <><b className="figure">{money(total)}</b> to pay on {plural(unpaid.length, 'bill')}{whtAll ? <>, after <span className="figure">{money(whtAll)}</span> withholding tax</> : null}</>
      ) : 'Nothing to pay'}
      aside={unpaid.length ? (
        <>
          {overdueCol.bills.length > 0 && <span className="viz-key"><svg width="10" height="10" aria-hidden><rect width="10" height="10" rx="3" className="pc-over" /></svg>Overdue</span>}
          <span className="viz-key"><svg width="10" height="10" aria-hidden><rect width="10" height="10" rx="3" className="pc-due" /></svg>To pay</span>
          {anyFlag && <span className="viz-key"><svg width="10" height="10" aria-hidden><rect x="1" y="1" width="8" height="8" rx="2.5" className="pc-due pc-flag" /></svg>Tax flag</span>}
          {!narrow && <span className="viz-key"><svg width="14" height="10" aria-hidden><path d="M1 9 H5 V3 H13" className="pc-step" /></svg>Running total</span>}
          {!narrow && <span className="pc-hint">Drag across days to add them up</span>}
        </>
      ) : null}
      readout={readout}
    >
      <div ref={box} className="pc">
        {narrow ? (
          <div className="pc-list">
            {bills && unpaid.length === 0 && <p className="pc-empty-note">{emptyText}</p>}
            {segs.map((s) => {
              const range = `${s.from}..${s.to}`;
              const list = unpaid.filter((b) => inRange(range, b.dueDate)).sort((p, q) => p.dueDate.localeCompare(q.dueDate) || toPay(q) - toPay(p));
              const max = weekMax;
              const barW = Math.max(60, W - 84 - 92 - 24);
              const tot = sum(list.map(toPay));
              const weekPins = s.kind === 'day' ? pins.filter((p) => inRange(range, p.date)) : [];
              const pin = weekPins[0];
              let x = 0;
              return (
                <div key={range} className="pc-wrow">
                  {weekButton({ ...s, full: textWidth(s.full, 12) > 66 && s.kind === 'day' && s.from !== s.to ? `${dm(s.from)}–${dm(s.to)}` : s.full }, true)}
                  <svg className="viz-svg" width={barW} height={14} viewBox={`0 0 ${barW} 14`} role="img" data-hovering={focus ? true : undefined}
                    aria-label={`${dueLabel(range, today)}: ${list.length ? `${plural(list.length, 'bill')}, ${money(tot)}` : 'nothing to pay'}`}>
                    {list.length === 0 && <line x1="0" x2={barW} y1="7" y2="7" className="pc-hair" />}
                    {list.map((b, n) => {
                      const w = Math.max(5, (toPay(b) / max) * barW);
                      const at = x;
                      x += w;
                      return (
                        <rect key={b.id} className={`viz-mark viz-enter-x pc-block ${b.dueDate < today ? 'pc-over' : 'pc-due'}${b.flagged ? ' pc-flag' : ''}`}
                          x={at} y={1} width={Math.max(2, w - 2)} height={12} rx={3}
                          data-hot={focus?.(b) || undefined} data-picked={(pick?.kind === 'bill' && pick.id === b.id) || undefined}
                          style={{ '--d': stagger(n) } as React.CSSProperties}
                          onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(b.id); }} onPointerLeave={() => setHover(null)}
                          onClick={() => pickBill(b)} />
                      );
                    })}
                  </svg>
                  <span className="pc-wtotal">{tot ? money(tot) : '–'}</span>
                  {pin && (
                    <span className="pc-wpin">
                      <svg width="8" height="8" aria-hidden><circle cx="4" cy="4" r="4" className="pc-pin-dot" /></svg>
                      {weekPins.length === 1
                        ? <>{dm(pin.date)} · {pinLabel(pin)}</>
                        : <>From {dm(pin.date)} · Withholding tax to KRA · {money(sum(weekPins.map((p) => p.amount)))} on {weekPins.length} dates</>}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <>
            <svg ref={svg} className="viz-svg pc-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={sentence}
              data-hovering={focus ? true : undefined} data-dragging={drag ? true : undefined}
              onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
              onPointerCancel={() => setDrag(null)} onPointerLeave={() => { if (!drag) setHoverTo(null); }}>
              {weekends.map((w) => (
                <rect key={w.key} className="pc-weekend" x={w.x} y={BLOCK_TOP - 8} width={w.w} height={DAY_Y + 6 - (BLOCK_TOP - 8)} rx={6} />
              ))}
              {selFirst && selLast && (
                <rect className={drag ? 'pc-sel pc-sel-live' : 'pc-sel'} x={selFirst.x - 3} y={BLOCK_TOP - 10} width={selLast.x + selLast.w - selFirst.x + 6} height={DAY_Y + 7 - (BLOCK_TOP - 10)} rx={8} />
              )}
              {cols.filter((c) => c.kind === 'day' && c.from.endsWith('-01') && c.from !== today).map((c) => (
                <line key={c.from} className="pc-hair" x1={c.x} x2={c.x} y1={BLOCK_TOP - 8} y2={BASE} />
              ))}
              <line className="pc-hair" x1={0} x2={W} y1={STEP_BOT + 0.5} y2={STEP_BOT + 0.5} />
              <line className="pc-hair" x1={0} x2={W} y1={BASE + 0.5} y2={BASE + 0.5} />

              {pins.map((p) => {
                const c = cols[daysFrom(today, p.date) + 1];
                if (!c) return null;
                const x = c.x + c.w / 2;
                return <line key={p.date} className="pc-pin-line" x1={x} x2={x} y1={16} y2={BASE} />;
              })}

              {blocks.map((k) => {
                const flag = k.b.flagged && k.h > 4;
                return (
                  <rect key={k.b.id}
                    className={`viz-mark viz-enter-drop pc-block ${k.col === 0 ? 'pc-over' : 'pc-due'}${flag ? ' pc-flag' : ''}`}
                    x={k.x + (flag ? 1 : 0)} y={k.y + (flag ? 1 : 0)} width={k.w - (flag ? 2 : 0)} height={k.h - (flag ? 2 : 0)}
                    rx={Math.min(4, k.h / 2, k.w / 2)}
                    data-hot={focus?.(k.b) || undefined} data-picked={(pick?.kind === 'bill' && pick.id === k.b.id) || undefined}
                    style={{ '--d': stagger(k.n) } as React.CSSProperties} />
                );
              })}

              {total > 0 && <path d={stepPath} pathLength={1} className="pc-step viz-enter-draw" style={{ '--d': stepDelay } as React.CSSProperties} />}
              {askCol && total > 0 && (() => {
                const x = askCol.x + askCol.w / 2;
                const y = ys(askCol.cum);
                const label = money(askCol.cum);
                const tw = textWidth(label, 11.5, 600);
                const right = x + 14 + tw < W;
                const lx = right ? x + 8 : x - 8 - tw - 8;
                const ly = Math.max(2, y - 22);
                return (
                  <g className="pc-ask" aria-hidden>
                    <line className="pc-ask-line" x1={x} x2={x} y1={y} y2={STEP_BOT} />
                    <rect className="pc-ask-back" x={lx} y={ly} width={tw + 8} height={17} rx={5} />
                    <text x={lx + 4} y={ly + 12.5} className="pc-ask-label">{label}</text>
                    <circle cx={x} cy={y} r={4} className="pc-ask-dot" />
                  </g>
                );
              })()}

              {!pinClash && <text x={0} y={LABEL_Y} className="pc-caption">Running total to pay</text>}
              {total > 0 && (
                <text x={W} y={ys(total) - 8} textAnchor="end" className="pc-caption viz-enter-fade" style={{ '--d': stepDelay } as React.CSSProperties}>
                  <tspan className="pc-strong">{money(total)}</tspan> {later ? 'in all' : `by ${dm(lastDay)}`}
                </text>
              )}

              {pinLabels.map((l) => {
                const first = l.key.split(',')[0]!;
                return (
                  <g key={l.key} data-pin className="pc-pin" aria-hidden onPointerEnter={() => setHover(`kra:${first}`)} onPointerLeave={() => setHover(null)}>
                    <rect x={l.right ? l.lx - 2 : l.lx - l.lw - 2} y={0} width={l.lw + 4} height={22} fill="transparent" />
                    <text x={l.lx} y={LABEL_Y + 1} textAnchor={l.right ? 'start' : 'end'} className="pc-caption">
                      {l.text}<tspan className="pc-strong">{l.amount}</tspan>
                    </text>
                  </g>
                );
              })}
              {pins.map((p) => {
                const x = pinX(p);
                if (x === null) return null;
                return (
                  <g key={p.date} data-pin className="pc-pin" onPointerEnter={() => setHover(`kra:${p.date}`)} onPointerLeave={() => setHover(null)}>
                    <rect x={x - 8} y={0} width={16} height={22} fill="transparent" />
                    <circle cx={x} cy={9} r={4} className="pc-pin-dot" />
                  </g>
                );
              })}

              {cols.filter((c) => c.kind === 'day').map((c) => {
                const first = c.from === today;
                const month = c.from.endsWith('-01');
                return (
                  <text key={c.from} x={c.x + c.w / 2} y={DAY_Y} textAnchor="middle" className={`pc-day${first || month ? ' pc-strong' : ''}`}>
                    {first ? 'Today' : month ? mon(c.from) : dayNum(c.from)}
                  </text>
                );
              })}

              {bills && unpaid.length === 0 && (() => {
                const msg = emptyText;
                const mw = textWidth(msg, 13);
                const pinX = pins[0] ? (cols[daysFrom(today, pins[0].date) + 1]?.x ?? 0) + (cols[1]?.w ?? 0) / 2 : Infinity;
                // Beside the KRA pin, never across it.
                const start = (cols[1]?.x ?? 0) + 2;
                const x = start + mw + 16 < pinX ? start : pinX + 14 + mw < W ? pinX + 14 : Math.max(start, pinX - 14 - mw);
                return <text x={x} y={(BLOCK_TOP + BASE) / 2 + 4} className="pc-empty" aria-hidden>{msg}</text>;
              })()}
            </svg>
            <div className="pc-weeks">{segs.map((s) => weekButton(s))}</div>
          </>
        )}
        {keyList}
      </div>
    </VizFrame>
  );
}
