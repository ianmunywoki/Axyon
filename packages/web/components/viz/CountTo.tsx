'use client';

import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from '@/lib/linked';

/** How long a figure takes to count from its old value to its new one. */
export const COUNT_MS = 320;

/**
 * Where a count is at `t` (0 to 1) of the way from `from` to `to`, eased out, in whole `step`s
 * on the way (100 for cents, so money counts in whole shillings) and exactly `to` at the end.
 */
export function countAt(from: number, to: number, t: number, step = 1): number {
  const k = Math.max(0, Math.min(1, t));
  if (k >= 1) return to;
  const eased = 1 - (1 - k) ** 3;
  return Math.round((from + (to - from) * eased) / step) * step;
}

/**
 * A figure in a total line. On the first render it shows its value as it is; when the value
 * changes in front of the person (a pick, an approval) it counts from the old figure to the new
 * one in 320ms. With reduced motion it jumps. Tabular figures, so the line does not jiggle.
 */
export function CountTo({ value, format = (n) => n.toLocaleString('en-KE'), className = 'figure', step = 1 }: {
  value: number;
  format?: (n: number) => string;
  className?: string;
  /** Count in whole steps on the way (100 for cents); the figure always lands exactly on `value`. */
  step?: number;
}) {
  const reduce = useReducedMotion();
  const [shown, setShown] = useState(value);
  // What is on screen now: a change mid-count carries on from there.
  const now = useRef(value);
  const frame = useRef(0);

  useEffect(() => {
    const from = now.current;
    cancelAnimationFrame(frame.current);
    if (from === value || reduce || typeof requestAnimationFrame === 'undefined') {
      now.current = value;
      setShown(value);
      return;
    }
    const start = performance.now();
    const tick = (at: number) => {
      const t = (at - start) / COUNT_MS;
      now.current = countAt(from, value, t, step);
      setShown(now.current);
      if (t < 1) frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
    // A hidden tab runs no frames: the figure still lands on its true value.
    const land = setTimeout(() => {
      cancelAnimationFrame(frame.current);
      now.current = value;
      setShown(value);
    }, COUNT_MS + 80);
    return () => {
      cancelAnimationFrame(frame.current);
      clearTimeout(land);
    };
  }, [value, reduce, step]);

  return <span className={className}>{format(shown)}</span>;
}
