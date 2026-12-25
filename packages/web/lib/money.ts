/** Money in the interface: cents in, "KES 47,650.00" out, and back again from what people type. */

/** The figure alone, for where the currency is written beside it in its own style: "47,650.00". */
export function moneyDigits(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? '−' : ''}${Math.floor(abs / 100).toLocaleString('en-KE')}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * The space between the currency and the figure is one that never breaks across lines: an amount is
 * read as one thing. Wherever "KES" is written by hand it takes the same space (\u00a0, or &nbsp; in
 * a page's text); money.test.ts looks for any that doesn't.
 */
export function formatMoney(cents: number, currency = 'KES'): string {
  return `${cents < 0 ? '−' : ''}${currency}\u00a0${moneyDigits(Math.abs(cents))}`;
}

/**
 * Read an amount someone typed ("47,650", "47650.5", "KES 1,200.00") as cents.
 * Returns null for anything that is not a plain positive amount with at most two decimals.
 */
export function parseMoney(input: string): number | null {
  const clean = input.trim().replace(/^(KES|KSH|KSHS)\s*/i, '').replace(/,/g, '').replace(/\s/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const [whole, fraction = ''] = clean.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

export function formatDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** Today's date in Kenya (UTC+3 all year, no daylight saving), whatever the browser's locale. */
export const todayIso = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);

export function addDaysIso(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
