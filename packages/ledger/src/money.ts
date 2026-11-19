import { LedgerError } from './errors.js';

/** Money is always stored as a whole number of minor units (cents), never as a float. */
export type Minor = number;

export function assertMinor(value: number, label = 'amount'): void {
  if (!Number.isSafeInteger(value)) {
    throw new LedgerError('INVALID_AMOUNT', `${label} must be a whole number of minor units, got ${value}`);
  }
}

/** Convert a shilling amount to minor units: kes(1500.5) === 150050. */
export function kes(major: number): Minor {
  return Math.round(major * 100);
}

/**
 * Apply a rate in basis points (1600 = 16%) and round half away from zero
 * to the nearest minor unit.
 */
export function applyRate(amount: Minor, basisPoints: number): Minor {
  assertMinor(amount);
  const raw = (amount * basisPoints) / 10_000;
  return Math.sign(raw) * Math.round(Math.abs(raw));
}

export function sum(values: readonly Minor[]): Minor {
  return values.reduce((a, b) => a + b, 0);
}

export function formatKes(amount: Minor): string {
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  const whole = Math.floor(abs / 100).toLocaleString('en-KE');
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign}KES ${whole}.${cents}`;
}
