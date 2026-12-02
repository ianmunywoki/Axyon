'use client';

import { useCallback, useEffect, useState } from 'react';

// One protocol joins every page's visual to its table:
//  - hover or focus a mark (or a table row) and the other side lights up;
//  - click a mark to pick it: the table filters to it, a chip appears, and the pick goes in
//    the address (?pick=kind:id) so it survives a reload and can be shared; Esc clears it.
// A pick can be one document, a client, a status group, a month or a date range: `kind` says
// which, and the page decides how its table filters.

export interface Pick {
  kind: string;
  id: string;
  label: string;
}

function readPick(): Pick | null {
  if (typeof window === 'undefined') return null;
  const raw = new URLSearchParams(window.location.search).get('pick');
  if (!raw) return null;
  const at = raw.indexOf(':');
  if (at < 1) return null;
  // Only the kind and id come from the address. The label is never taken from it (a crafted link
  // could otherwise put any words on screen); the page names the pick from its own data.
  return { kind: raw.slice(0, at), id: raw.slice(at + 1, at + 101), label: '' };
}

function writePick(p: Pick | null) {
  const url = new URL(window.location.href);
  if (p) {
    url.searchParams.set('pick', `${p.kind}:${p.id}`);
  } else {
    url.searchParams.delete('pick');
  }
  window.history.replaceState(window.history.state, '', url);
}

export function useLinked() {
  const [hover, setHover] = useState<string | null>(null);
  const [pick, setPickState] = useState<Pick | null>(null);

  useEffect(() => setPickState(readPick()), []);

  const setPick = useCallback((p: Pick | null) => {
    setPickState((cur) => {
      // Picking the same thing again lets it go.
      const next = p && cur && cur.kind === p.kind && cur.id === p.id ? null : p;
      writePick(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!pick) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || (e.target as HTMLElement)?.closest('dialog, input, textarea, select')) return;
      setPick(null);
    };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [pick, setPick]);

  return { hover, setHover, pick, setPick };
}

export type Linked = ReturnType<typeof useLinked>;

/** True when the person asked the system for less motion. Safe on the server (false). */
export function useReducedMotion() {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduce(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return reduce;
}
