import { badRequest } from '../errors.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** KES 10 billion in cents: far above any real invoice, well inside exact integer range. */
export const MAX_AMOUNT = 1_000_000_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

export function assertDate(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw badRequest('INVALID_DATE', `${label} must be a date like 2026-11-19`);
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

export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const KRA_PIN = /^[AP][0-9]{9}[A-Z]$/;

/** Today in Kenya (UTC+3), as YYYY-MM-DD. */
export const kenyaDate = (now: Date) => new Date(now.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);
