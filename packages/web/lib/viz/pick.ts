'use client';

import { useMemo, useRef } from 'react';
import { type Linked, type Pick, pickMatches, useCheckedPick } from '@/lib/linked';

/**
 * The page side of a pick: keep only the kinds this page knows, filter the table's rows by it
 * (before they are sorted), drop a pick from the address that matches nothing once the rows have
 * loaded, and name the chip from the page's own data (never from the address).
 */
export function usePickFilter<T>(linked: Linked, opts: {
  /** The kinds of pick this page's visual makes, e.g. ['employee', 'division', 'day', 'week']. */
  kinds: readonly string[];
  /** The table's rows; undefined while loading. */
  rows: readonly T[] | undefined;
  /** Whether a row belongs to a pick. */
  matches: (pick: Pick, row: T) => boolean;
  /** The chip's words for a pick, from loaded data; null falls back to the chip's own words. */
  label: (pick: Pick) => string | null;
  /** When the pick can be checked; default: once `rows` has loaded. Pass false while other data `matches` needs is loading. */
  ready?: boolean;
  /** Anything else `matches` reads (other loaded data): when it changes, the rows are filtered again. */
  depends?: unknown;
}): { rows: T[] | undefined; chipLabel: string | null; pick: Pick | null } {
  const { kinds, rows, label } = opts;
  // Pages pass `matches` inline: the latest is used, and the rows and the pick decide when to filter again.
  const matches = useRef(opts.matches);
  matches.current = opts.matches;
  const pick = linked.pick && kinds.includes(linked.pick.kind) ? linked.pick : null;
  useCheckedPick(linked, (opts.ready ?? true) && rows !== undefined, (p) => pickMatches(p, kinds, rows ?? [], matches.current));
  const kind = pick?.kind;
  const id = pick?.id;
  const filtered = useMemo(() => {
    if (!rows) return undefined;
    if (!kind || id === undefined) return [...rows];
    const p: Pick = { kind, id, label: '' };
    return rows.filter((r) => matches.current(p, r));
  }, [rows, kind, id, opts.depends]);
  return { rows: filtered, chipLabel: pick ? label(pick) : null, pick };
}

/** A hover or pick key, "kind:id", as the visuals and tables share it through `linked.hover`. */
export const keyOf = (kind: string, id: string) => `${kind}:${id}`;

/** "employee:4f…" → { kind: 'employee', id: '4f…' }; null for anything else. */
export function parseKey(key: string | null | undefined): { kind: string; id: string } | null {
  if (!key) return null;
  const at = key.indexOf(':');
  return at > 0 ? { kind: key.slice(0, at), id: key.slice(at + 1) } : null;
}
