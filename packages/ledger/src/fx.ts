import { LedgerError } from './errors.js';
import type { Minor } from './money.js';

// Foreign money (part FX-1). The books are in KES; a foreign amount sits beside the KES one. A rate is
// KES for one unit, and is never a floating-point number: it is read as text and held in millionths, a
// whole number. fx_to_kes and fx_beyond (migration 0059) are the same rules in the database.

/** The most cents a foreign amount can be: the journal line's own limit. */
export const MAX_FOREIGN: Minor = 1_000_000_000_000;
const RATE = /^\d{1,6}(\.\d{1,6})?$/;
const MILLION = BigInt(1_000_000);

/** A rate as a person types it ("129.4") in millionths. Refuses anything but digits and one point, with up to six decimals. */
export function rateMillionths(rate: string): bigint {
  const bad = () => new LedgerError('INVALID_RATE', `A rate is a number like 129.4500, with up to six decimals, got "${String(rate).slice(0, 40)}"`);
  if (typeof rate !== 'string' || !RATE.test(rate)) throw bad();
  const [whole, part = ''] = rate.split('.');
  const millionths = BigInt(whole!) * MILLION + BigInt(part.padEnd(6, '0'));
  if (millionths <= BigInt(0)) throw bad();
  return millionths;
}

/** Foreign cents to KES cents at a rate: exact, once for each line, half away from zero. A total is the sum of its rounded lines. */
export function toKes(foreign: Minor, rate: string): Minor {
  if (!Number.isSafeInteger(foreign) || foreign < 0) {
    throw new LedgerError('INVALID_AMOUNT', `A foreign amount is a whole number of cents, zero or more, got ${foreign}`);
  }
  const kes = (BigInt(foreign) * rateMillionths(rate) + MILLION / BigInt(2)) / MILLION;
  if (kes > BigInt(Number.MAX_SAFE_INTEGER)) throw new LedgerError('INVALID_AMOUNT', 'That amount is too large');
  return Number(kes);
}

/** Is a figure more than `percent` away from the one it is compared with: |new - ref| × 100 > percent × ref. Exactly 5% is not over 5%. */
export function fxBeyond(value: bigint, ref: bigint, percent: number): boolean {
  const diff = value > ref ? value - ref : ref - value;
  return diff * BigInt(100) > BigInt(percent) * ref;
}

/** The same for a line: are its KES cents more than `percent` away from its foreign cents at a rate? */
export const kesBeyond = (kes: Minor, foreign: Minor, rate: string, percent: number): boolean =>
  fxBeyond(BigInt(kes) * MILLION, BigInt(foreign) * rateMillionths(rate), percent);

/** The KES for one unit that a line's two amounts imply, to so many decimals, half up. For reading: nothing is worked out from it. */
export function impliedRate(kes: Minor, foreign: Minor, decimals = 4): string {
  if (foreign <= 0) return '';
  const scale = BigInt(10) ** BigInt(decimals);
  const v = (BigInt(kes) * scale * BigInt(2) + BigInt(foreign)) / (BigInt(2) * BigInt(foreign));
  return `${v / scale}.${String(v % scale).padStart(decimals, '0')}`;
}
