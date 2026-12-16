'use client';

import { useEffect, useRef, useState } from 'react';
import { MOTION, tween } from '@/lib/motion';

/**
 * A figure that changes in front of you counts from its old value to the new one (240ms, eased
 * out) so you see that it changed and by how much. Never on first show, never with reduced motion.
 * Screen readers get only the final figure.
 */
export function CountUp({ value, format, className, style }: { value: number; format: (n: number) => string; className?: string; style?: React.CSSProperties }) {
  const [shown, setShown] = useState(value);
  // What is on screen now, so a change that arrives mid-count carries on from there.
  const onScreen = useRef(value);
  useEffect(() => {
    const start = onScreen.current;
    if (start === value || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      onScreen.current = value;
      setShown(value);
      return;
    }
    let frame = 0;
    const t0 = performance.now();
    const step = (now: number) => {
      const t = (now - t0) / MOTION.move;
      onScreen.current = tween(start, value, t);
      setShown(onScreen.current);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return (
    <span className={className} style={style}>
      <span aria-hidden>{format(shown)}</span>
      <span className="sr-only">{format(value)}</span>
    </span>
  );
}
