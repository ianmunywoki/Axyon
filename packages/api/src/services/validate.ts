import { badRequest } from '../errors.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** KES 10 billion in cents: far above any real invoice, well inside exact integer range. */
export const MAX_AMOUNT = 1_000_000_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

export function assertDate(value: unknown, label: string): string {
  // Round-trip check: 2026-02-31 must not quietly become 3 March.
  if (typeof value !== 'string' || !ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))
      || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value || value < '1990-01-01' || value > '2199-12-31') {
    throw badRequest('INVALID_DATE', `${label} must be a real date like 2026-11-19`);
  }
  return value;
}

export function assertAmount(value: unknown, label: string, allowZero = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value > MAX_AMOUNT) {
    throw badRequest('INVALID_AMOUNT', `${label} must be a whole number of cents${allowZero ? '' : ' above zero'}`);
  }
  return value;
}

export const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);


/** Optional free text: trimmed, empty becomes null, too long is refused. */
export function optionalText(value: unknown, max: number, label: string): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (s.length > max) throw badRequest('TOO_LONG', `${label} is too long (keep it under ${max} characters)`);
  return s;
}

/** One plain address: no list, no "Name <address>". client_contacts_email_shape (0030) says the same. */
export const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
export const KRA_PIN = /^[AP][0-9]{9}[A-Z]$/;

/** Today in Kenya (UTC+3), as YYYY-MM-DD. */
export const kenyaDate = (now: Date) => new Date(now.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);

/** A yes/no field: only true or false, never "false" turning into yes. */
export function optionalBool(value: unknown, label: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw badRequest('INVALID_FIELD', `${label} must be true or false`);
  return value;
}

/** A search term from the query string: only a single string counts. */
export const queryText = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : undefined);

/**
 * Quantity × price in whole cents, using integer maths so 1.15 × 333 is never off by a cent.
 * Quantities have at most two decimal places.
 */
export function lineNet(quantity: number, rateMinor: number): number | null {
  const q100 = Math.round(quantity * 100);
  if (!Number.isFinite(quantity) || quantity <= 0 || Math.abs(quantity * 100 - q100) > 1e-6) return null;
  const net = (BigInt(q100) * BigInt(rateMinor) + 50n) / 100n;
  return net > BigInt(MAX_AMOUNT) ? null : Number(net);
}
