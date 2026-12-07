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
  /**
   * Which way the first click sorts. Default: ascending (A to Z, smallest or earliest first), so
   * every money, count and date column gives 'desc' to open largest or latest first.
   */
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

/**
 * A sort choice kept in this tab's storage, if it is still one of this table's columns. Only the
 * table's own columns count (never `constructor` or `toString`), so a stale or tampered value is
 * ignored rather than breaking the table.
 */
export function restoreSort<K extends string>(raw: string | null, columns: Record<K, unknown>): Sort<K> | null {
  if (!raw) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const { key, dir } = v as { key?: unknown; dir?: unknown };
  if (typeof key !== 'string' || !Object.hasOwn(columns, key) || (dir !== 'asc' && dir !== 'desc')) return null;
  return { key: key as K, dir };
}

const read = (key: string) => {
  try {
    return sessionStorage.getItem(key);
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
    const saved = restoreSort(read(storageKey), cols.current);
    if (saved) setSort(saved);
  }, [storageKey]);

  const remember = useCallback((next: Sort<K>) => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* storage blocked: still sorts, just isn't remembered */
    }
  }, [storageKey]);

  const toggle = useCallback((key: K) => {
    setSort((cur) => {
      const col = cols.current[key];
      const next: Sort<K> = cur.key === key
        ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: col.first ?? 'asc' };
      remember(next);
      return next;
    });
  }, [remember]);

  /** Sort by a column and direction the page chooses (a view that has a natural order). */
  const set = useCallback((next: Sort<K>) => {
    setSort(next);
    remember(next);
  }, [remember]);

  const sorted = useMemo(() => (rows ? sortRows(rows, columns[sort.key], sort.dir) : []), [rows, columns, sort]);
  return { sorted, sort, toggle, set };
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
          // Fade in to the row's own opacity (a hidden service sits at 55%), never past it.
          const to = getComputedStyle(r).opacity || '1';
          r.animate([{ opacity: 0 }, { opacity: to }], { duration: 180, easing: 'ease-out' });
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
