'use client';

import { stepPath } from '@/lib/viz/floatLine';

/**
 * A stepped line through points already laid out as steps (across, then up or down). On its first
 * draw it draws itself from left to right (pathLength 1, so the dash trick needs no measuring).
 * When steps are added at the end, `growFrom` is the point the old line ended at: the line up to
 * there stays still and only the new part draws on (this wins over `first`, which only says the
 * line is still the one first drawn). Reduced motion shows the final line.
 */
export function StepLine({ points, className, first, growFrom }: {
  points: readonly { x: number; y: number }[];
  className: string;
  first: boolean;
  growFrom?: number | null;
}) {
  if (points.length < 2) return null;
  if (growFrom !== null && growFrom !== undefined && growFrom > 0 && growFrom < points.length - 1) {
    return (
      <>
        <path className={className} d={stepPath(points.slice(0, growFrom + 1))} />
        <path key={points.length} className={`${className} step-grow`} d={stepPath(points.slice(growFrom))} pathLength={1} />
      </>
    );
  }
  return <path className={first ? `${className} viz-enter-draw` : className} d={stepPath(points)} pathLength={first ? 1 : undefined} />;
}
