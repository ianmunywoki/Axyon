'use client';

import { useRef } from 'react';

// When marks play their entrance (rule 4 of the round-2 spec): every mark on the first load,
// once; after that only a mark that is new in the same view (a pay run just created, a leave
// request just recorded). A new range or subject (later weeks, another box) plays no entrance:
// the plot cross-fades instead (`.viz-swap`). Revalidating after an action replays nothing.

export interface EntranceState {
  subject: string | null;
  seen: Set<string>;
  entering: Set<string>;
  /** True once the subject has changed at least once: the plot fades in rather than drawing. */
  swapped: boolean;
}

export const newEntrance = (): EntranceState => ({ subject: null, seen: new Set(), entering: new Set(), swapped: false });

/** The next state for a render showing `ids` (null while loading) for `subject`. */
export function entranceStep(state: EntranceState, subject: string, ids: readonly string[] | null): EntranceState {
  if (!ids) return state;
  if (state.subject === null) return { subject, seen: new Set(ids), entering: new Set(ids), swapped: false };
  if (subject !== state.subject) return { subject, seen: new Set(ids), entering: new Set(), swapped: true };
  const fresh = ids.filter((id) => !state.seen.has(id));
  if (!fresh.length) return state;
  const seen = new Set(state.seen);
  const entering = new Set(state.entering);
  for (const id of fresh) {
    seen.add(id);
    entering.add(id);
  }
  return { subject, seen, entering, swapped: state.swapped };
}

/**
 * Which marks play their entrance class. `subject` names the view (the window's first day, the
 * box's id); `ids` are the marks drawn, null while loading. Returns `enter(id)` and whether the
 * view has changed since the first load (then wrap the plot in `<g key={subject} className="viz-swap">`).
 */
export function useEntrance(subject: string, ids: readonly string[] | null) {
  const state = useRef<EntranceState>(newEntrance());
  state.current = entranceStep(state.current, subject, ids);
  const s = state.current;
  return { enter: (id: string) => s.entering.has(id), swapped: s.swapped };
}
