import { presetRange as rangeOn, type Preset } from '@axyon/ledger';
import { todayIso } from './money';

export { PRESETS, previousRange, type Preset } from '@axyon/ledger';

/** From and to dates for a preset, in Kenyan time. */
export const presetRange = (p: Preset, today = todayIso()): { from: string; to: string } => rangeOn(p, today);

export const shortDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** Plain figures for report columns: 1,234,567.00, with a real minus sign. */
export const amt = (cents: number) => `${cents < 0 ? '−' : ''}${Math.floor(Math.abs(cents) / 100).toLocaleString('en-KE')}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
