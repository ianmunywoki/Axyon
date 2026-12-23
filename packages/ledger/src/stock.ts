import { LedgerError } from './errors.js';
import { assertMinor, type Minor } from './money.js';
import type { EntryInput, LineInput } from './types.js';

// Stock: what goods on hand are worth, and the postings that move them (IFRS for SMEs section 13).
//
// Quantities are whole thousandths of a unit ("milli"), so 2.5 kg is 2500 and nothing is ever a
// float. Values are cents. Each item has one valuation state for the whole company: the quantity on
// hand, its value, and (FIFO only) the layers it was received in, oldest first. Locations hold
// quantities only; moving goods between them moves no value.
//
// Two methods, chosen per company before the first movement: weighted average cost (the default) and
// first in, first out. Never LIFO: IFRS for SMEs 13.18 does not permit it.

export type Valuation = 'average' | 'fifo';
export const VALUATIONS: readonly Valuation[] = ['average', 'fifo'];

/** A batch of goods received at one cost (FIFO). `qty` in thousandths, `value` in cents. */
export interface StockLayer {
  qty: number;
  value: Minor;
}

export interface StockState {
  /** On hand, in thousandths. Below zero only where the company allows selling stock it hasn't recorded. */
  qty: number;
  /** What the quantity on hand is worth. Below zero while goods have gone out that were never received. */
  value: Minor;
  /** FIFO only: what is on hand, oldest first. Empty for average cost, and while the quantity is not above zero. */
  layers: StockLayer[];
  /** The last receipt (quantity and value), to cost goods that go out with nothing on hand. */
  last: StockLayer | null;
}

export const emptyStock = (): StockState => ({ qty: 0, value: 0, layers: [], last: null });

/** `value × part / whole`, rounded half away from zero, in integer maths. */
export function share(value: Minor, part: number, whole: number): Minor {
  if (whole === 0) return 0;
  const n = BigInt(value) * BigInt(part);
  const d = BigInt(whole);
  const q = n / d;
  const r = n % d;
  const twice = (r < 0n ? -r : r) * 2n;
  const away = twice >= (d < 0n ? -d : d) ? (n < 0n === d < 0n ? 1n : -1n) : 0n;
  return Number(q + away);
}

function assertQty(qty: number, label: string) {
  if (!Number.isSafeInteger(qty) || qty <= 0) throw new LedgerError('INVALID_AMOUNT', `${label} must be a whole number of thousandths above zero, got ${qty}`);
}

/** What `qty` would be worth at today's cost: the average on hand, or the last receipt when nothing is. */
export function valueAtCost(state: StockState, qty: number): Minor {
  assertQty(qty, 'Quantity');
  if (state.qty > 0 && state.value >= 0) return share(state.value, qty, state.qty);
  if (state.last && state.last.qty > 0) return share(state.last.value, qty, state.last.qty);
  return 0;
}

const copy = (s: StockState): StockState => ({ qty: s.qty, value: s.value, layers: s.layers.map((l) => ({ ...l })), last: s.last ? { ...s.last } : null });

/**
 * Goods coming in (a receipt, a return, a count that found more, opening stock) at `value`.
 *
 * Where goods went out with nothing on hand (the quantity below zero), the units that fill that gap
 * now have a real cost: the difference between it and what they went out at is `trueUp`, moved
 * between inventory and cost of sales (above zero: Dr cost of sales, Cr inventory; below: the reverse).
 * `receipt` marks a purchase, whose cost then becomes the last known cost.
 */
export function stockIn(state: StockState, method: Valuation, qty: number, value: Minor, opts: { receipt?: boolean } = {}): { state: StockState; trueUp: Minor } {
  assertQty(qty, 'Quantity in');
  assertMinor(value, 'Value in');
  if (value < 0) throw new LedgerError('INVALID_AMOUNT', 'Goods come in at a value of zero or more');
  const s = copy(state);
  let trueUp = 0;
  let inQty = qty;
  let inValue = value;
  if (s.qty < 0) {
    const gap = -s.qty;
    const fill = Math.min(gap, qty);
    const fillValue = share(value, fill, qty);
    // s.value is what the missing units went out at, as a negative amount.
    const wentOutAt = share(s.value, fill, gap);
    trueUp = fillValue + wentOutAt;
    s.qty += fill;
    s.value -= wentOutAt;
    inQty = qty - fill;
    inValue = value - fillValue;
  }
  if (inQty > 0) {
    s.qty += inQty;
    s.value += inValue;
    if (method === 'fifo') s.layers.push({ qty: inQty, value: inValue });
  }
  if (opts.receipt) s.last = { qty, value };
  return { state: s, trueUp };
}

/**
 * Goods going out (a sale, a count that found fewer, a write-off) and what they cost. Past what is on
 * hand (only where the company allows it), the rest is costed at the last receipt, or at nothing if
 * none, and set right by the next receipt (see stockIn).
 */
export function stockOut(state: StockState, method: Valuation, qty: number): { state: StockState; cost: Minor } {
  assertQty(qty, 'Quantity out');
  const s = copy(state);
  let left = qty;
  let cost = 0;
  if (s.qty > 0) {
    const take = Math.min(left, s.qty);
    if (method === 'fifo') {
      let need = take;
      while (need > 0 && s.layers.length) {
        const layer = s.layers[0]!;
        const t = Math.min(need, layer.qty);
        const c = t === layer.qty ? layer.value : share(layer.value, t, layer.qty);
        layer.qty -= t;
        layer.value -= c;
        cost += c;
        need -= t;
        if (layer.qty === 0) s.layers.shift();
      }
    } else {
      cost += take === s.qty ? s.value : share(s.value, take, s.qty);
    }
    left -= take;
    s.qty -= take;
    s.value -= cost;
  }
  if (left > 0) {
    const extra = s.last && s.last.qty > 0 ? share(s.last.value, left, s.last.qty) : 0;
    cost += extra;
    s.qty -= left;
    s.value -= extra;
    s.layers = [];
  }
  return { state: s, cost };
}

/* ------------------------------------------------------------------ postings */

/** One move of value: `amount` from `credit` to `debit`, with the item it was for. */
export interface StockLeg {
  debit: string;
  credit: string;
  amount: Minor;
  memo?: string;
}

/**
 * A stock posting: each leg is a debit and a credit of the same amount, so the entry always balances.
 * Legs of zero are left out; legs below zero swap sides. Returns null when nothing is left to post.
 */
export function stockEntry(args: { id: string; date: string; memo: string; legs: StockLeg[]; preparedBy: string; documentId?: string; approvedBy?: string }): EntryInput | null {
  const lines: LineInput[] = [];
  for (const leg of args.legs) {
    assertMinor(leg.amount, 'Stock value');
    if (leg.amount === 0) continue;
    const [dr, cr, amount] = leg.amount > 0 ? [leg.debit, leg.credit, leg.amount] : [leg.credit, leg.debit, -leg.amount];
    lines.push({ account: dr, debit: amount, ...(leg.memo ? { memo: leg.memo } : {}) });
    lines.push({ account: cr, credit: amount, ...(leg.memo ? { memo: leg.memo } : {}) });
  }
  if (!lines.length) return null;
  return {
    date: args.date,
    memo: args.memo,
    lines,
    source: { type: 'stock', id: args.id, ...(args.documentId ? { documentId: args.documentId } : {}) },
    preparedBy: args.preparedBy,
    ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
  };
}

/** Thousandths from a quantity typed as a number (at most three decimal places), or null. */
export function toMilli(qty: unknown): number | null {
  if (typeof qty !== 'number' || !Number.isFinite(qty)) return null;
  const m = Math.round(qty * 1000);
  if (Math.abs(qty * 1000 - m) > 1e-6 || !Number.isSafeInteger(m)) return null;
  return m;
}

/** The quantity as a number of units again: 2500 → 2.5. */
export const fromMilli = (m: number): number => m / 1000;
