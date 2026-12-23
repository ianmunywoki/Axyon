import { LedgerError } from '../errors.js';
import { applyRate, type Minor } from '../money.js';
import { matchPayment } from '../posting.js';
import { rulesFor } from '../rules/kenya.js';
import { order } from './text.js';
import type { InvoicePayment, MatchInvoice } from './types.js';

/** A client's sets are searched in full up to this many open invoices; beyond it, oldest first only. */
export const MAX_SET_INVOICES = 12;
/** Sets kept ready for lines that name nobody, over all clients together. */
export const MAX_BLIND_SETS = 200_000;

/** What the payer may round by: KES 1, as in matchReceipt. One cent in any other currency, where 100 is a whole dollar. */
export const tolerance = (currency: string): Minor => (currency === 'KES' ? 100 : 1);

export interface Expected {
  variant: 'full' | 'full_less_wht' | 'full_less_wht_and_whvat' | 'full_less_whvat';
  expected: Minor;
  withheldIncomeTax: Minor;
  withheldVat: Minor;
}

/**
 * The amounts that would settle an invoice, in the order matchReceipt tries them. The rates are the
 * rule pack's. An invoice older than the first rule pack can only be recognised in full.
 */
export function expectedAmounts(inv: MatchInvoice): Expected[] {
  const full: Expected = { variant: 'full', expected: inv.outstanding, withheldIncomeTax: 0, withheldVat: 0 };
  if (inv.outstanding !== inv.net + inv.vat) return [full];
  let wht: Minor;
  let whvat: Minor;
  try {
    const pack = rulesFor(inv.issueDate);
    wht = applyRate(inv.net, pack.withholdingIncomeTax.professionalResident);
    whvat = inv.vat > 0 ? applyRate(inv.net, pack.withholdingVat) : 0;
  } catch (err) {
    if (err instanceof LedgerError && err.code === 'NO_RULE_PACK') return [full];
    throw err;
  }
  const out = [full];
  if (wht) out.push({ variant: 'full_less_wht', expected: full.expected - wht, withheldIncomeTax: wht, withheldVat: 0 });
  if (wht && whvat) out.push({ variant: 'full_less_wht_and_whvat', expected: full.expected - wht - whvat, withheldIncomeTax: wht, withheldVat: whvat });
  if (whvat) out.push({ variant: 'full_less_whvat', expected: full.expected - whvat, withheldIncomeTax: 0, withheldVat: whvat });
  return out.filter((e) => e.expected > 0);
}

export interface Explained {
  payment: InvoicePayment;
  exact: boolean;
  /** For an exact amount: what was expected, and how far off the payer's rounding was. */
  expected: Minor;
  difference: Minor;
}

/** What `amount` does to an invoice in the same currency. In KES the answer is matchPayment's, and nothing else's. */
export function explain(amount: Minor, inv: MatchInvoice, expected: readonly Expected[]): Explained {
  let hit: Expected | undefined;
  if (inv.currency === 'KES' && expected.length > 1) {
    const kind = matchPayment(amount, { date: inv.issueDate, net: inv.net, vat: inv.vat, outstanding: inv.outstanding }).kind;
    hit = expected.find((e) => e.variant === kind);
  } else {
    hit = expected.find((e) => Math.abs(amount - e.expected) <= tolerance(inv.currency));
  }
  const base = { invoiceId: inv.id, number: inv.number, clientId: inv.clientId, amount, charge: 0 };
  if (hit) {
    return {
      payment: { ...base, variant: hit.variant, withheldIncomeTax: hit.withheldIncomeTax, withheldVat: hit.withheldVat, toCredit: 0, leaves: 0 },
      exact: true, expected: hit.expected, difference: amount - hit.expected,
    };
  }
  const over = amount - inv.outstanding;
  return {
    payment: { ...base, variant: over > 0 ? 'overpayment' : 'partial', withheldIncomeTax: 0, withheldVat: 0, toCredit: Math.max(over, 0), leaves: Math.max(-over, 0) },
    exact: false, expected: inv.outstanding, difference: over,
  };
}

/** The money is a little short of an exact amount, by no more than a bank might keep (design 3.2 and 6.4). */
export function shortByCharge(amount: Minor, inv: MatchInvoice, expected: readonly Expected[], cap: Minor): Explained | null {
  const most = Math.min(cap, Math.floor(amount / 100));
  let best: Expected | null = null;
  for (const e of expected) {
    const short = e.expected - amount;
    if (short > tolerance(inv.currency) && short <= most && (!best || e.expected < best.expected)) best = e;
  }
  if (!best) return null;
  return {
    payment: {
      invoiceId: inv.id, number: inv.number, clientId: inv.clientId, variant: 'full_less_charge', amount, charge: best.expected - amount,
      withheldIncomeTax: best.withheldIncomeTax, withheldVat: best.withheldVat, toCredit: 0, leaves: 0,
    },
    exact: false, expected: best.expected, difference: amount - best.expected,
  };
}

/* ----------------------------------------------- One amount, several invoices */

export interface OpenInvoice {
  inv: MatchInvoice;
  /** The number without marks. */
  key: string;
  /** The due date as a day number. */
  day: number;
  expected: Expected[];
}

export interface InvoiceSet {
  members: OpenInvoice[];
  variant: 'full' | 'full_less_wht';
  expected: Minor;
}

export interface Sums {
  /** Ascending. */
  sums: Float64Array;
  pick: (at: number) => InvoiceSet;
}

/**
 * Every set of two or more of one client's invoices, all in full or all less withholding tax (never
 * a mix), sorted by what it adds up to. With more than 12 open invoices only the runs that start at
 * the oldest are kept: the oldest two, the oldest three, and so on.
 */
export function clientSums(open: readonly OpenInvoice[]): Sums[] {
  const out: Sums[] = [];
  for (const variant of ['full', 'full_less_wht'] as const) {
    const items = open.flatMap((o) => {
      const e = o.expected.find((x) => x.variant === variant);
      return e ? [{ o, amount: e.expected }] : [];
    });
    if (items.length < 2) continue;
    const rows: { sum: Minor; mask: number }[] = [];
    if (open.length <= MAX_SET_INVOICES) {
      const totals = new Float64Array(1 << items.length);
      for (let mask = 1; mask < totals.length; mask++) {
        const low = mask & -mask;
        totals[mask] = totals[mask ^ low]! + items[31 - Math.clz32(low)]!.amount;
        if (mask !== low) rows.push({ sum: totals[mask]!, mask });
      }
    } else {
      let sum = items[0]!.amount;
      for (let n = 2; n <= items.length; n++) rows.push({ sum: (sum += items[n - 1]!.amount), mask: n });
    }
    rows.sort((a, b) => a.sum - b.sum || a.mask - b.mask);
    const all = open.length <= MAX_SET_INVOICES;
    out.push({
      sums: Float64Array.from(rows, (r) => r.sum),
      pick: (at) => {
        const { sum, mask } = rows[at]!;
        const members = items.filter((_, i) => (all ? mask & (1 << i) : i < mask)).map((x) => x.o);
        return { members, variant, expected: sum };
      },
    });
  }
  return out;
}

/** How many sets a client costs, before building them. */
export const setCost = (n: number): number => (n < 2 ? 0 : n <= MAX_SET_INVOICES ? 2 * (1 << n) : 2 * n);

/** The first place in a sorted list at or above a value. */
export function lowerBound(sorted: ArrayLike<number>, value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface FoundSets {
  /** The best few, and how many add up in all. */
  best: { key: string; set: InvoiceSet }[];
  count: number;
}

/** Fewest invoices first, then the oldest, then by id. */
export function compareSets(a: FoundSets['best'][0], b: FoundSets['best'][0]): number {
  const [x, y] = [a.set.members, b.set.members];
  return x.length - y.length || order(x[0]!.inv.issueDate, y[0]!.inv.issueDate) || order(a.key, b.key);
}

export const setKey = (s: InvoiceSet): string => `invoices:${s.members.map((m) => m.inv.id).sort().join('+')}`;

/** Every set that adds up to an amount, within the payer's rounding on the whole: all ranked, then the best `keep` kept. */
export function setsFor(amount: Minor, currency: string, sums: readonly Sums[], keep: number): FoundSets {
  const near = tolerance(currency);
  const unique = new Map<string, InvoiceSet>();
  for (const s of sums) {
    for (let i = lowerBound(s.sums, amount - near); i < s.sums.length && s.sums[i]! <= amount + near; i++) {
      const set = s.pick(i);
      const key = setKey(set);
      if (!unique.has(key)) unique.set(key, set);
    }
  }
  const all = [...unique].map(([key, set]) => ({ key, set })).sort(compareSets);
  return { best: all.slice(0, keep), count: all.length };
}

/** These invoices together, when they add up to the amount in full or less withholding tax. */
export function exactlyThese(amount: Minor, currency: string, members: OpenInvoice[]): InvoiceSet | null {
  for (const variant of ['full', 'full_less_wht'] as const) {
    let expected = 0;
    for (const m of members) expected += m.expected.find((x) => x.variant === variant)?.expected ?? NaN;
    if (Math.abs(amount - expected) <= tolerance(currency)) return { members, variant, expected };
  }
  return null;
}

/** Each invoice's share. The payer's rounding goes on the largest one, so the shares are the money to the cent. */
export function sharesOf(set: InvoiceSet, amount: Minor): InvoicePayment[] {
  const amounts = set.members.map((m) => m.expected.find((x) => x.variant === set.variant)!.expected);
  const largest = amounts.indexOf(Math.max(...amounts));
  return set.members.map(({ inv, expected }, i) => {
    const e = expected.find((x) => x.variant === set.variant)!;
    const rounding = i === largest ? amount - set.expected : 0;
    return {
      invoiceId: inv.id, number: inv.number, clientId: inv.clientId, variant: set.variant, amount: e.expected + rounding,
      withheldIncomeTax: e.withheldIncomeTax, withheldVat: e.withheldVat, charge: 0, toCredit: 0, leaves: 0,
    };
  });
}

/** Many clients' sets as one sorted list, for a line that names nobody. */
export function mergeSums(lists: readonly Sums[]): Sums {
  const rows = lists.flatMap((list, l) => Array.from(list.sums, (sum, at) => ({ sum, l, at })));
  rows.sort((a, b) => a.sum - b.sum || a.l - b.l || a.at - b.at);
  return { sums: Float64Array.from(rows, (r) => r.sum), pick: (i) => lists[rows[i]!.l]!.pick(rows[i]!.at) };
}
