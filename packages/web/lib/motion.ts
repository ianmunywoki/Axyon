'use client';

import { useEffect, useRef } from 'react';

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
