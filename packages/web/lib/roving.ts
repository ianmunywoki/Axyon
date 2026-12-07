'use client';

import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * One Tab stop for a list of buttons (the keyboard lists under the visuals): Tab reaches the list
 * once, at the button last used, and the arrow keys, Home and End move inside it. With 200 quotes
 * on the line that is one press of Tab past the visual, not 200.
 */

/** Where focus goes from button `at` of `length` on this key, or null if the key isn't one of ours. */
export function rovingTarget(key: string, at: number, length: number): number | null {
  if (length <= 0) return null;
  const clamp = (i: number) => Math.max(0, Math.min(length - 1, i));
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return clamp(at + 1);
    case 'ArrowLeft':
    case 'ArrowUp':
      return clamp(at - 1);
    case 'Home':
      return 0;
    case 'End':
      return length - 1;
    default:
      return null;
  }
}

/** Spread the result on the element that holds the buttons. */
export function useRoving<T extends HTMLElement>(ref: React.RefObject<T | null>) {
  const current = useRef(0);
  const buttons = useCallback(() => Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button') ?? []), [ref]);
  const mark = useCallback((list: HTMLButtonElement[], i: number) => {
    list.forEach((b, j) => {
      const t = j === i ? 0 : -1;
      if (b.tabIndex !== t) b.tabIndex = t;
    });
  }, []);

  // After every render: the buttons may have changed (a pick, more rows shown).
  useLayoutEffect(() => {
    const list = buttons();
    if (list.length) mark(list, Math.min(current.current, list.length - 1));
  });

  const onFocus = useCallback((e: React.FocusEvent<T>) => {
    const list = buttons();
    const i = list.indexOf(e.target as unknown as HTMLButtonElement);
    if (i < 0) return;
    current.current = i;
    mark(list, i);
  }, [buttons, mark]);

  const onKeyDown = useCallback((e: React.KeyboardEvent<T>) => {
    const list = buttons();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const to = rovingTarget(e.key, at, list.length);
    if (to === null) return;
    e.preventDefault();
    list[to]?.focus();
  }, [buttons]);

  return { onFocus, onKeyDown };
}
