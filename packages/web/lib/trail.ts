'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { onSessionEnd } from './session';

// The way back. Every page visited in this tab goes on a short trail; a detail page names itself on
// it once loaded (an invoice by its number, a client by name). A detail page's back link then goes to
// the record you came from ("← Pwani Hotels") when you came from one, and to its own list otherwise
// ("← Invoices"). Coming back to a page cuts the trail there, so the links never loop.
//
// Kept in memory only, never in storage, and dropped when the session ends: names stay on screen,
// not on the device (as the command bar's recents keep ids only).

interface Step { path: string; label: string | null }
let trail: Step[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const MAX = 12;

if (typeof window !== 'undefined') {
  onSessionEnd(() => {
    trail = [];
    emit();
  });
}

/** Called by the Shell on every page change. */
export function visit(path: string) {
  const at = trail.findIndex((s) => s.path === path);
  trail = at >= 0 ? trail.slice(0, at + 1) : [...trail, { path, label: null }].slice(-MAX);
  emit();
}

/** A detail page names itself once its record has loaded. */
export function useTrailName(path: string, label: string | null | undefined) {
  useEffect(() => {
    if (!label) return;
    const step = trail.find((s) => s.path === path);
    if (step && step.label !== label) {
      step.label = label;
      trail = [...trail];
      emit();
    }
  }, [path, label]);
}

/** The named page just before this one on the trail, if there is one. */
export function useCameFrom(path: string): { path: string; label: string } | null {
  const snapshot = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    () => trail,
    () => trail,
  );
  const at = snapshot.findIndex((s) => s.path === path);
  const before = at > 0 ? snapshot[at - 1] : undefined;
  return before?.label ? { path: before.path, label: before.label } : null;
}

/** For tests: start again. */
export function resetTrail() {
  trail = [];
  emit();
}

/** For tests: the trail as it stands. */
export const currentTrail = () => trail.map((s) => ({ ...s }));
