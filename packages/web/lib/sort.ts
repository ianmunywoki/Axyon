'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

// The standard for every data table: click a column title to sort by it, click again to turn
// the order round. Text sorts A to Z first; amounts and dates sort largest or latest first.
// Codes sort the way people read them (INV-2026-0009 before INV-2026-0010). Blanks always
// go last, whichever way round. The choice is remembered for this browser tab.

export type SortDir = 'asc' | 'desc';
export type SortValue = string | number | boolean | null | undefined;
export interface Column<T> {
  /** What to sort by. Dates as ISO text sort correctly as text. */
  value: (row: T) => SortValue;
  /** Which way the first click sorts. Default: A to Z for text, largest first for numbers. */
  first?: SortDir;
}
export interface Sort<K extends string> {
  key: K;
  dir: SortDir;
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function compareValues(a: SortValue, b: SortValue): number {
  const blankA = a === null || a === undefined || a === '';
  const blankB = b === null || b === undefined || b === '';
  if (blankA || blankB) return blankA === blankB ? 0 : blankA ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return collator.compare(String(a), String(b));
}

/** Stable sort: rows that tie keep the order the server gave them. */
export function sortRows<T>(rows: readonly T[], col: Column<T>, dir: SortDir): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  return rows
    .map((row, i) => ({ row, i, v: col.value(row) }))
    .sort((x, y) => {
      const blankX = x.v === null || x.v === undefined || x.v === '';
      const blankY = y.v === null || y.v === undefined || y.v === '';
      if (blankX !== blankY) return blankX ? 1 : -1; // blanks last in both directions
      return compareValues(x.v, y.v) * sign || x.i - y.i;
    })
    .map((x) => x.row);
}

const read = (key: string) => {
  try {
    const v = sessionStorage.getItem(key);
    return v ? (JSON.parse(v) as { key: string; dir: SortDir }) : null;
  } catch {
    return null;
  }
};

/**
 * Sort a table's rows by the clicked column. `id` names the table so the choice is kept for
 * the tab; `initial` is the order the page opens in.
 */
export function useSort<T, K extends string>(id: string, rows: readonly T[] | undefined, columns: Record<K, Column<T>>, initial: Sort<NoInfer<K>>) {
  const [sort, setSort] = useState<Sort<K>>(initial);
  const storageKey = `axyon.sort.${id}`;
  // Pages may declare columns inline; the latest set is read when a header is clicked.
  const cols = useRef(columns);
  cols.current = columns;
  useEffect(() => {
    const saved = read(storageKey);
    if (saved && saved.key in cols.current && (saved.dir === 'asc' || saved.dir === 'desc')) setSort({ key: saved.key as K, dir: saved.dir });
  }, [storageKey]);

  const toggle = useCallback((key: K) => {
    setSort((cur) => {
      const col = cols.current[key];
      const next: Sort<K> = cur.key === key
        ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: col.first ?? 'asc' };
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        /* storage blocked: still sorts, just isn't remembered */
      }
      return next;
    });
  }, [storageKey]);

  const sorted = useMemo(() => (rows ? sortRows(rows, columns[sort.key], sort.dir) : []), [rows, columns, sort]);
  return { sorted, sort, toggle };
}

/**
 * When rows change places, slide each from where it was to where it is now (FLIP), so the eye
 * can follow a row through a re-sort or a filter. Rows need a `data-key`. Off when the person
 * asks for reduced motion, and only for rows on screen.
 */
export function useRowMotion(body: React.RefObject<HTMLElement | null>, order: string) {
  const last = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-key]'));
    const now = new Map<string, number>();
    for (const r of rows) now.set(r.dataset.key!, r.getBoundingClientRect().top);
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!reduce && last.current.size) {
      const viewport = window.innerHeight;
      let moved = 0;
      for (const r of rows) {
        const before = last.current.get(r.dataset.key!);
        const after = now.get(r.dataset.key!)!;
        if (after > viewport + 200 || after < -200) continue;
        if (before === undefined) {
          r.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
          continue;
        }
        const dy = before - after;
        if (Math.abs(dy) < 1 || moved++ > 60) continue;
        r.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], { duration: 320, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
      }
    }
    last.current = now;
  }, [body, order]);
}
