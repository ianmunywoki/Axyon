'use client';

import { useRef } from 'react';

// Small helpers shared by the sales visuals (Lifelines, Decision Line): measuring text so
// labels are fitted rather than clipped, and the keyboard list that mirrors the marks.

let ctx: CanvasRenderingContext2D | null | undefined;
let family = 'system-ui, sans-serif';

/** Rendered width of a label in the page's sans, with a little room for tabular digits. */
export function textWidth(text: string, size = 12, weight = 400): number {
  if (typeof document === 'undefined') return text.length * size * 0.58;
  if (ctx === undefined) {
    ctx = document.createElement('canvas').getContext('2d');
    family = getComputedStyle(document.body).fontFamily || family;
  }
  if (!ctx) return text.length * size * 0.58;
  ctx.font = `${weight} ${size}px ${family}`;
  return ctx.measureText(text).width * 1.04;
}

/** The longest start of `text` (with an ellipsis if cut) that fits in `max` px; null if fewer than `minChars` would show. */
export function fitText(text: string, max: number, size = 12, weight = 400, minChars = 3): string | null {
  if (max <= 0) return null;
  if (textWidth(text, size, weight) <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(`${text.slice(0, mid).trimEnd()}…`, size, weight) <= max) lo = mid;
    else hi = mid - 1;
  }
  return lo >= minChars ? `${text.slice(0, lo).trimEnd()}…` : null;
}

/** Whole shillings with separators, for labels on a chart: 20300000 → "203,000". */
export const wholeKes = (cents: number) => Math.round(cents / 100).toLocaleString('en-KE');

export const dayNum = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);
export const daysBetween = (a: string, b: string) => dayNum(b) - dayNum(a);
export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** The id of the mark under a pointer event, from the nearest `data-id`. */
export const markAt = (e: { target: EventTarget | null }, attr = 'data-id') =>
  (e.target instanceof Element ? e.target.closest(`[${attr}]`)?.getAttribute(attr) : null) ?? null;

/**
 * Rounded bar whose ends can differ: a data end is rounded, a joint (where a late tail meets
 * its credit term) is square.
 */
export function barPath(x: number, y: number, w: number, h: number, rl: number, rr: number): string {
  const l = Math.max(0, Math.min(rl, h / 2, w / 2));
  const r = Math.max(0, Math.min(rr, h / 2, w / 2));
  return [
    `M${x + l},${y}`,
    `H${x + w - r}`,
    r ? `A${r},${r} 0 0 1 ${x + w},${y + r}V${y + h - r}A${r},${r} 0 0 1 ${x + w - r},${y + h}` : `V${y + h}`,
    `H${x + l}`,
    l ? `A${l},${l} 0 0 1 ${x},${y + h - l}V${y + l}A${l},${l} 0 0 1 ${x + l},${y}` : `V${y}`,
    'Z',
  ].join('');
}

export interface KeyItem {
  id: string;
  text: string;
  pressed?: boolean;
}

/**
 * The marks as buttons, in the order they are drawn: hidden until a keyboard reaches them.
 * Arrow keys move along the list, Enter or Space picks, focus lights the mark like a hover.
 */
export function VizKeys({ label, items, onHover, onActivate }: {
  label: string;
  items: KeyItem[];
  onHover: (id: string | null) => void;
  onActivate: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const move = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step && e.key !== 'Home' && e.key !== 'End') return;
    const buttons = Array.from(ref.current?.querySelectorAll('button') ?? []);
    if (!buttons.length) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, at + step));
    buttons[next]?.focus();
  };
  if (!items.length) return null;
  return (
    <div ref={ref} className="viz-keys" role="group" aria-label={label} onKeyDown={move}>
      {items.map((it) => (
        <button key={it.id} type="button" aria-pressed={it.pressed ?? undefined} onFocus={() => onHover(it.id)} onBlur={() => onHover(null)} onClick={() => onActivate(it.id)}>
          {it.text}
        </button>
      ))}
    </div>
  );
}
