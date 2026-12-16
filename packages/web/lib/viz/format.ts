// Words and figures on the visuals. The text helpers live in salesKit (Lifelines and the
// Decision Line use them) and are passed on from here, so new visuals import from one place.

export { barPath, fitText, markAt, plural, textWidth, VizKeys, wholeKes, type KeyItem } from '@/components/viz/salesKit';

/**
 * Short KES for labels on a chart, from cents: 1,234,500 shillings → "1.2m", 450,000 → "450k",
 * 8,400 → "8,400". Whole figures stay in the readout and the table.
 */
export function compactKes(cents: number): string {
  if (!Number.isFinite(cents)) return '–';
  const sign = cents < 0 ? '-' : '';
  const kes = Math.abs(cents) / 100;
  // From 999,500 a rounded "k" would read "1000k": it is "1m" instead.
  if (kes >= 999_500) {
    const m = kes / 1_000_000;
    const text = m >= 99.95 ? String(Math.round(m)) : (Math.round(m * 10) / 10).toFixed(1).replace(/\.0$/, '');
    return `${sign}${text}m`;
  }
  if (kes >= 10_000) return `${sign}${Math.round(kes / 1000)}k`;
  return `${sign}${Math.round(kes).toLocaleString('en-KE')}`;
}

/** "62%" from a share; null shows as "–". */
export const percent = (share: number | null): string => (share === null || !Number.isFinite(share) ? '–' : `${Math.round(share * 100)}%`);
