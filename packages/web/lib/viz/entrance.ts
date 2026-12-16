'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * When a visual's marks play their entrance. `first` is true from the first render with data
 * until the entrance has had time to finish (then the entrance classes come off, so later changes
 * can transition instead of replaying it). After that, `fresh(id)` is true only for a mark that
 * was not there before: a payment just recorded drops in alone. A new `subject` (another box,
 * another month) counts every mark as already seen: the plot cross-fades instead.
 */
export function useEntrance(ready: boolean, ids: readonly string[], subject = '', ms = 1100): { first: boolean; fresh: (id: string) => boolean } {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const known = useRef(new Set<string>());
  const lastSubject = useRef(subject);

  useEffect(() => {
    if (!ready || timer.current || done) return;
    timer.current = setTimeout(() => setDone(true), ms);
  }, [ready, ms, done]);
  useEffect(() => () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, []);

  if (!done || lastSubject.current !== subject) {
    for (const id of ids) known.current.add(id);
    lastSubject.current = subject;
  }
  return { first: ready && !done, fresh: (id) => done && !known.current.has(id) };
}
