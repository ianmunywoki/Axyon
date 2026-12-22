// Renewals (assets): what falls due over the next 90 days, lane by lane. Pure layout, so it can be tested.

import type { Linked } from '@/lib/linked';
import { type Renewal, renewalTone, type RenewalWhat } from '@/lib/assets';

export const RENEWAL_LANES: RenewalWhat[] = ['insurance', 'inspection', 'service', 'warranty'];
export const RENEWAL_HORIZON = 90;
/** The kinds of pick the visual makes: one asset, or everything of one kind (all insurance, say). */
export const RENEWAL_PICKS = ['asset', 'renewal'] as const;

export interface RenewalMark {
  id: string;
  assetId: string;
  what: RenewalWhat;
  x: number;
  y: number;
  tone: 'critical' | 'warning' | 'neutral';
  renewal: Renewal;
}

export interface RenewalLayout {
  x0: number;
  xToday: number;
  x1: number;
  height: number;
  lanes: { what: RenewalWhat; top: number; mid: number; count: number }[];
  ticks: { days: number; x: number; label: string }[];
  marks: RenewalMark[];
  overdue: number;
}

export const renewalKey = (r: Pick<Renewal, 'assetId' | 'what'>) => `${r.assetId}.${r.what}`;

/**
 * Where each renewal sits. Overdue ones wait in a pocket left of today; one due by mileage sits at
 * today (it is due about now). Marks that would touch in a lane step up or down so each can be hit.
 */
export function layoutRenewals(renewals: readonly Renewal[], o: { width: number; gutter: number; laneH: number; pocket?: number; horizon?: number; gap?: number }): RenewalLayout {
  const horizon = o.horizon ?? RENEWAL_HORIZON;
  const pocket = o.pocket ?? 44;
  const gap = o.gap ?? 14;
  const x0 = o.gutter;
  const xToday = x0 + pocket;
  const x1 = Math.max(xToday + 40, o.width - 10);
  const lanes = RENEWAL_LANES.map((what, i) => ({ what, top: 4 + i * o.laneH, mid: 4 + i * o.laneH + o.laneH / 2, count: 0 }));
  const marks: RenewalMark[] = [];
  const STEP = [0, -1, 1];
  for (const lane of lanes) {
    const mine = renewals
      .filter((r) => r.what === lane.what && (r.days === null || r.days <= horizon))
      .map((r) => ({ r, x: r.days === null ? xToday : r.days < 0 ? x0 + pocket / 2 - 4 : xToday + (r.days / horizon) * (x1 - xToday) }))
      .sort((a, b) => a.x - b.x || a.r.tag.localeCompare(b.r.tag));
    lane.count = mine.length;
    let lastX = -Infinity;
    let row = 0;
    for (const m of mine) {
      row = m.x - lastX < gap ? (row + 1) % STEP.length : 0;
      lastX = m.x;
      marks.push({ id: renewalKey(m.r), assetId: m.r.assetId, what: lane.what, x: Math.round(m.x), y: Math.round(lane.mid + STEP[row]! * (o.laneH / 4)), tone: renewalTone(m.r), renewal: m.r });
    }
  }
  const ticks = [0, 30, 60, 90].filter((d) => d <= horizon).map((days) => ({ days, x: Math.round(xToday + (days / horizon) * (x1 - xToday)), label: days === 0 ? 'Today' : `${days} days` }));
  return { x0, xToday, x1, height: 4 + lanes.length * o.laneH + 18, lanes, ticks, marks, overdue: marks.filter((m) => m.tone === 'critical').length };
}

/** Whether an asset's row belongs to a pick made on the visual. */
export function renewalMatches(pick: { kind: string; id: string }, a: { id: string; renewals: readonly Renewal[] }): boolean {
  if (pick.kind === 'asset') return a.id === pick.id;
  if (pick.kind === 'renewal') return a.renewals.some((r) => r.what === pick.id);
  return false;
}

export type { Linked };
