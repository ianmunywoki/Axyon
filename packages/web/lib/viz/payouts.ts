import type { PayoutCharge, PayoutRow } from '@/lib/api';
import { dayScale } from '@/lib/viz/time';

// The picture on Paystack payouts: what clients paid stands above the line on its day, what Paystack
// paid out hangs below it on its day. One scale for both, so the two can be compared by eye.

export interface PayBlock { id: string; kind: 'charge' | 'payout'; date: string; x: number; y: number; w: number; h: number; amount: number; waiting: boolean; state?: PayoutRow['state'] }

export interface PayLayout { up: PayBlock[]; down: PayBlock[]; base: number; height: number; paid: { amount: number; count: number }; out: { amount: number; count: number } }

/** What a payout put in the company's account, or would have: only one with a figure can be drawn, and one that stands beside the same payout recorded by hand is drawn once. */
export const drawn = (p: PayoutRow, from: string, to: string): p is PayoutRow & { net: number } => p.state !== 'failed' && p.state !== 'declined' && p.state !== 'matched' && !p.like && p.net !== null && p.net > 0 && p.date >= from && p.date <= to;

export function layoutPayouts(charges: readonly PayoutCharge[], payouts: readonly PayoutRow[], o: { from: string; to: string; width: number; top: number; plot: number }): PayLayout {
  const s = dayScale(o.from, o.to, 0, o.width);
  const inn = charges.filter((c) => c.date >= o.from && c.date <= o.to);
  const out = payouts.filter((p) => drawn(p, o.from, o.to));
  // The figure above the picture counts only what Paystack says it paid out, never a person's word for it.
  const sure = out.filter((p) => p.state !== 'waiting' && !p.unseen);
  const perDay = (items: readonly { date: string; amount: number }[]) => {
    const m = new Map<string, number>();
    for (const i of items) m.set(i.date, (m.get(i.date) ?? 0) + i.amount);
    return Math.max(0, ...m.values());
  };
  const maxUp = perDay(inn);
  const maxDown = perDay(out.map((p) => ({ date: p.date, amount: p.net })));
  const scale = maxUp + maxDown > 0 ? o.plot / (maxUp + maxDown) : 0;
  const base = o.top + (maxUp + maxDown > 0 ? maxUp * scale : o.plot / 2);
  const gap = Math.min(3, s.w * 0.15);
  const w = Math.min(26, Math.max(2, s.w - gap * 2));
  const stack = (dir: -1 | 1) => {
    const at = new Map<string, number>();
    return (date: string, amount: number) => {
      const h = Math.max(2, amount * scale);
      const used = at.get(date) ?? 0;
      at.set(date, used + h);
      return { x: s.x(date) + (s.w - w) / 2, w, h, y: dir < 0 ? base - used - h : base + used };
    };
  };
  const above = stack(-1);
  const below = stack(1);
  // Paid out first, so what is still with Paystack sits on top of each day.
  const ordered = [...inn].sort((a, b) => Number(!a.payoutId) - Number(!b.payoutId) || b.amount - a.amount || a.id.localeCompare(b.id));
  return {
    up: ordered.map((c) => ({ id: c.id, kind: 'charge', date: c.date, amount: c.amount, waiting: !c.payoutId, ...above(c.date, c.amount) })),
    down: out.map((p) => ({ id: p.id, kind: 'payout', date: p.date, amount: p.net, waiting: p.state !== 'booked' || p.unseen, state: p.state, ...below(p.date, p.net) })),
    base,
    height: o.top + o.plot,
    paid: { amount: inn.reduce((t, c) => t + c.amount, 0), count: inn.length },
    out: { amount: sure.reduce((t, p) => t + p.net, 0), count: sure.length },
  };
}
