import { kesBeyond, toKes } from '@axyon/ledger';
import { formatDate } from './money';

// Foreign money on screen (part FX-1). The sums are the ledger package's own, so a figure shown before
// saving is the figure the books get.

export interface Rate { id: string; date: string; version: number; rate: string }
export interface Currency {
  currency: string; on: boolean; used: boolean; since: string | null; offSince: string | null;
  paymentInstructions?: string | null; defaultAccountId: string | null; rate: Rate | null;
  can: { change: boolean; type: boolean; correct: boolean; far: boolean; balances: boolean };
}
export interface RateRow extends Rate { source: 'cbk' | 'entered'; note: string | null; by: string; at: string; current: boolean }
export interface ForeignBalance { id: string; kind: 'bank' | 'wise'; name: string; code: string; lastFour: string | null; archived: boolean; foreign: number; kes: number; uneven: boolean }
export interface Foreign { currency: string; amount: number }

export const CBK_RATES = 'https://www.centralbank.go.ke/rates/forex-exchange-rates/';

/** "129.500000" → "129.50", "129.123456" as it is: at least two decimals, and no trailing noughts after them. */
export function showRate(rate: string): string {
  const [whole, part = ''] = rate.split('.');
  return `${whole}.${part.replace(/0+$/, '').padEnd(2, '0')}`;
}

/** Is it a rate a person could mean: digits and one point, up to six decimals? */
export const isRate = (text: string): boolean => /^\d{1,3}(\.\d{1,6})?$/.test(text.trim());

/** The Central Bank publishes no rate on a Saturday or a Sunday. */
export const isWeekend = (iso: string): boolean => [0, 6].includes(new Date(`${iso}T00:00:00Z`).getUTCDay());

/** The KES cents a dollar amount comes to at a rate, or null when it can't be worked out. */
export function kesAt(dollars: number, rate: string): number | null {
  try {
    return toKes(dollars, rate);
  } catch {
    return null;
  }
}

/** Are a line's shillings its dollars at the day's rate, within one cent? */
export function atRate(kes: number, dollars: number, rate: string): boolean {
  const v = kesAt(dollars, rate);
  return v !== null && Math.abs(kes - v) <= 1;
}

/** Are a line's shillings more than 5% away from its dollars at the day's rate? */
export const farFromRate = (kes: number, dollars: number, rate: string): boolean => kesBeyond(kes, dollars, rate, 5);

/** The shillings to the dollar that a line's two amounts imply, for reading, to four decimals. */
export function impliedRate(kes: number, dollars: number): string {
  if (dollars <= 0) return '';
  const tenThousandths = (BigInt(kes) * BigInt(20_000) + BigInt(dollars)) / (BigInt(2) * BigInt(dollars));
  return `${tenThousandths / BigInt(10_000)}.${String(tenThousandths % BigInt(10_000)).padStart(4, '0')}`;
}

/** Which day's rate is in force, in words: today's, or an earlier day's. */
export const rateDay = (r: Rate, today: string): string => (r.date === today ? 'today' : `from ${formatDate(r.date)}`);
