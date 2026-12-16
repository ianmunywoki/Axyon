'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';

/**
 * A section below the fold rises in once as it scrolls into view. Returns a ref to put on the
 * section. Nothing hides when the person asks for reduced motion or the browser can't observe.
 */
export function useReveal<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const box = el.getBoundingClientRect();
    if (box.top < window.innerHeight * 0.92) return; // already on screen: never hide what's visible
    el.dataset.reveal = 'hidden';
    const io = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      el.dataset.reveal = 'shown';
      io.disconnect();
    }, { threshold: 0.15, rootMargin: '0px 0px -8% 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return ref;
}

/** Stagger delay for the i-th mark: `step` ms apart, capped so the last arrives with the cap. */
export const stagger = (i: number, step = 18, cap = 12) => `${Math.min(i, cap) * step}ms`;

/** The motion tokens of globals.css, in milliseconds, for animations started from script. */
export const MOTION = { fast: 120, base: 180, slow: 240, move: 240 } as const;
export const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

const reduced = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** Strong ease-out (cubic), 0 to 1. */
export const easeOut = (t: number) => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3;

/**
 * A whole-number step between `from` and `to` at progress t (0 to 1), eased out. Money is in
 * cents, so every step is a real amount, and the last step is exactly `to`.
 */
export function tween(from: number, to: number, t: number): number {
  if (t >= 1) return to;
  if (t <= 0) return from;
  return Math.round(from + (to - from) * easeOut(t));
}

/** Keys that were there before and are gone now, in their old order (the rows that leave). */
export function leftKeys(before: readonly string[], after: readonly string[]): string[] {
  const now = new Set(after);
  return before.filter((k) => !now.has(k));
}

interface Spot { x: number; y: number; w: number; h: number; el: HTMLElement }

/**
 * Motion that explains a change in a list: every element inside `box` with a `data-key` that moves
 * slides from where it was (FLIP), across columns too; a new one fades and rises into place; one that
 * leaves fades out where it was while the rest close up. Runs when `order` changes (a sort, a filter,
 * a new item, a card moved to another stage), never on first load, never with reduced motion, and
 * never in the way of a click: everything is a transform or opacity on the elements themselves.
 *
 * `land`, if set to a key before the change, makes that element settle in place instead of sliding
 * (a card dropped with the mouse is already where the pointer left it).
 */
export function useFlip(box: React.RefObject<HTMLElement | null>, order: string, opts: { exits?: boolean; land?: React.RefObject<string | null> } = {}) {
  const last = useRef<{ root: HTMLElement | null; spots: Map<string, Spot>; keys: string[] }>({ root: null, spots: new Map(), keys: [] });
  const exits = opts.exits ?? true;
  const land = opts.land;
  useLayoutEffect(() => {
    const root = box.current;
    const prev = last.current;
    if (!root) {
      last.current = { root: null, spots: new Map(), keys: [] };
      return;
    }
    const origin = root.getBoundingClientRect();
    const els = Array.from(root.querySelectorAll<HTMLElement>('[data-key]'));
    const spots = new Map<string, Spot>();
    const keys: string[] = [];
    for (const el of els) {
      const r = el.getBoundingClientRect();
      const k = el.dataset.key!;
      keys.push(k);
      // Relative to the list itself, so scrolling the page between two changes moves nothing.
      spots.set(k, { x: r.left - origin.left + root.scrollLeft, y: r.top - origin.top + root.scrollTop, w: r.width, h: r.height, el });
    }
    last.current = { root, spots, keys };
    // First load, a list that was swapped for another, or reduced motion: just show it.
    if (prev.root !== root || prev.spots.size === 0 || reduced()) return;

    const landing = land?.current ?? null;
    if (land) land.current = null;
    const view = window.innerHeight;
    let moved = 0;
    for (const [k, now] of spots) {
      const live = now.el.getBoundingClientRect();
      if (live.top > view + 200 || live.bottom < -200) continue;
      const before = prev.spots.get(k);
      if (k === landing) {
        now.el.animate([{ transform: 'scale(1.04)' }, { transform: 'none' }], { duration: MOTION.slow, easing: EASE_OUT });
        continue;
      }
      if (!before) {
        // Fade in to the element's own opacity (a hidden service sits at 55%), never past it.
        const to = getComputedStyle(now.el).opacity || '1';
        now.el.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: to, transform: 'none' }], { duration: MOTION.base, easing: EASE_OUT });
        continue;
      }
      const dx = before.x - now.x;
      const dy = before.y - now.y;
      if ((Math.abs(dx) < 1 && Math.abs(dy) < 1) || moved++ > 60) continue;
      now.el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: MOTION.move, easing: EASE_OUT });
    }

    if (!exits) return;
    let ghosts = 0;
    for (const k of leftKeys(prev.keys, keys)) {
      const old = prev.spots.get(k);
      if (!old || old.el.isConnected || ghosts >= 12) continue;
      const top = origin.top - root.scrollTop + old.y;
      if (top > view || top + old.h < 0) continue;
      ghost(root, old, origin.left - root.scrollLeft + old.x, top);
      ghosts++;
    }
  }, [box, order, exits, land]);
}

/**
 * Shows a row that has just left the list fading out where it was. The row's own element (already
 * taken out of the page by React, never touched by it again) is placed over the page for a moment,
 * fixed at its last spot, and then removed. It can't be clicked or read: it is only a picture.
 */
function ghost(root: HTMLElement, old: Spot, left: number, top: number) {
  let layer: HTMLElement = old.el;
  if (old.el.tagName === 'TR') {
    // A table row needs a table round it: the same classes, and the same column widths as now.
    const table = root.closest('table');
    const ghostTable = document.createElement('table');
    ghostTable.className = table?.className ?? '';
    ghostTable.style.tableLayout = 'fixed';
    const cols = document.createElement('colgroup');
    for (const th of Array.from(table?.tHead?.rows[0]?.cells ?? [])) {
      const col = document.createElement('col');
      col.style.width = `${th.getBoundingClientRect().width}px`;
      cols.append(col);
    }
    const body = document.createElement('tbody');
    body.append(old.el);
    ghostTable.append(cols, body);
    layer = ghostTable;
  }
  const holder = document.createElement('div');
  holder.className = 'flip-ghost';
  holder.setAttribute('aria-hidden', 'true');
  holder.inert = true;
  Object.assign(holder.style, { left: `${left}px`, top: `${top}px`, width: `${old.w}px`, height: `${old.h}px` });
  holder.append(layer);
  document.body.append(holder);
  const a = holder.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(0.98)' }], { duration: MOTION.base, easing: EASE_OUT, fill: 'forwards' });
  a.onfinish = () => holder.remove();
  a.oncancel = () => holder.remove();
}
