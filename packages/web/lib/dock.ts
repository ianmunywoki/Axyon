/**
 * The rail's Dock-style magnification, as plain numbers (RailDock in components/Shell.tsx draws it).
 *
 * Icons near the pointer grow: 1 + peak × cos² of the distance from each icon's resting centre,
 * out to `range` px, so the menu never chases the pointer. Resting centres are worked out from a
 * fixed point of the group: the main menu grows from its centre, the group at the foot of the rail
 * from its bottom edge (it sits on the Axyon mark, which never grows).
 */

export const DOCK_PITCH = 52; // resting slot (48) + gap (4)
export const DOCK_RANGE = 120;
export const DOCK_PEAK = 0.45; // pointer: an icon grows to 1.45
export const DOCK_FOCUS_PEAK = 0.25; // keyboard focus: a gentler 1.25

export type DockAnchor = 'centre' | 'end';

/** Each item's resting centre as an offset (px) from the group's anchor: its centre, or its bottom edge. */
export function restOffsets(count: number, anchor: DockAnchor, pitch = DOCK_PITCH): number[] {
  return Array.from({ length: count }, (_, i) =>
    anchor === 'centre' ? (i - (count - 1) / 2) * pitch : -((count - 1 - i) * pitch + (pitch - 4) / 2),
  );
}

/** Scale of an item whose resting centre is `distance` px from the pointer. */
export function dockScale(distance: number, peak = DOCK_PEAK, range = DOCK_RANGE): number {
  const d = Math.min(Math.abs(distance), range);
  return 1 + peak * Math.cos((d / range) * (Math.PI / 2)) ** 2;
}

/**
 * Target scales for every item, and which one is nearest (its name shows), for a pointer at
 * `pointer` px from the anchor. No pointer: everything at rest and nothing near.
 */
export function dockTargets(pointer: number | null, offsets: number[], peak = DOCK_PEAK, range = DOCK_RANGE): { scales: number[]; near: number } {
  let near = -1;
  let best = 1;
  const scales = offsets.map((o, i) => {
    const s = pointer === null ? 1 : dockScale(pointer - o, peak, range);
    if (s > best) {
      best = s;
      near = i;
    }
    return s;
  });
  return { scales, near };
}

/** How visible the name under an icon is at scale `s`: none at rest, all of it near the peak. */
export function labelOpacity(s: number): number {
  return Math.min(1, Math.max(0, (s - 1.15) / 0.15));
}

/** Height of a group of `count` icons at rest. */
export const restHeight = (count: number, pitch = DOCK_PITCH) => (count > 0 ? count * pitch - 4 : 0);

/**
 * How far icons may grow when the rail has `free` px to spare at rest. Growing pushes the group's
 * neighbours apart (by up to about 2.3 icon heights × peak, plus the name), so on a short screen the
 * icons grow less, and below about 40px to spare not at all (the side tooltips remain), so the
 * Axyon mark at the foot is never pushed off the screen.
 */
export function fitPeak(free: number, peak = DOCK_PEAK): number {
  const room = (free - 20) / (48 * 2.3);
  return room < 0.18 ? 0 : Math.min(peak, room);
}
