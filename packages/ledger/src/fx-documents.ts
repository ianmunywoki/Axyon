import { LedgerError } from './errors.js';
import { toKes } from './fx.js';
import { applyRate, type Minor } from './money.js';
import { rulesFor, vatRate, type RulePack, type VatCode } from './rules/kenya.js';

// A document in dollars (part FX-2). Its shillings are worked out from its dollars, line by line, and
// nowhere else. The database works the same figures out for itself (fx_line_figures, in the migration of
// dollar documents) and refuses any other; a test holds the two equal.

/** The most shillings one line can come to, in cents (KES 50 billion): above it VAT could not be worked out exactly. */
const MAX_LINE = 5_000_000_000_000;

/** One line's four figures, in cents: dollars before VAT, the VAT on them, shillings before VAT, the VAT on those. */
export interface ForeignLine { fxNet: Minor; fxVat: Minor; net: Minor; vat: Minor }

/**
 * So many dollars of a line, at a rate. Shillings before VAT are the dollars at the rate; VAT is the code's
 * rate on each currency's own amount before VAT. NOT SETTLED by an accountant: the other way, the dollar VAT
 * at the rate, differs by up to about half the rate in cents on a line. This is the one place it is decided.
 */
export function foreignLine(dollars: Minor, vat: VatCode, rate: string, pack: RulePack): ForeignLine {
  const net = toKes(dollars, rate);
  if (net > MAX_LINE) throw new LedgerError('INVALID_AMOUNT', 'That amount is too large');
  const bp = vatRate(pack, vat);
  return { fxNet: dollars, fxVat: applyRate(dollars, bp), net, vat: applyRate(net, bp) };
}

/**
 * Crediting part of a line: what it had left before, less what it has left after, counted in dollars. Each
 * part turned into shillings by itself would not add up to the line; these always do, in all four figures.
 */
export function creditForeign(left: Minor, taken: Minor, vat: VatCode, rate: string, pack: RulePack): ForeignLine {
  if (!Number.isSafeInteger(taken) || taken < 1 || taken > left) throw new LedgerError('INVALID_AMOUNT', 'That is more than the line has left to credit');
  const before = foreignLine(left, vat, rate, pack);
  const after = foreignLine(left - taken, vat, rate, pack);
  return { fxNet: taken, fxVat: before.fxVat - after.fxVat, net: before.net - after.net, vat: before.vat - after.vat };
}

/** The four figures of a whole document: the sums of its lines, never a rounded total. */
export const sumForeign = (lines: readonly ForeignLine[]): ForeignLine =>
  lines.reduce((t, l) => ({ fxNet: t.fxNet + l.fxNet, fxVat: t.fxVat + l.fxVat, net: t.net + l.net, vat: t.vat + l.vat }), { fxNet: 0, fxVat: 0, net: 0, vat: 0 });

/** What a repeating invoice in dollars comes to in dollars, with VAT by the rules of its day. It has no shillings until it is issued. */
export function dollarTotals(lines: readonly { fx?: { net: Minor }; vat: VatCode }[], date: string): { net: Minor; vat: Minor; gross: Minor } {
  const pack = rulesFor(date);
  const net = lines.reduce((t, l) => t + (l.fx?.net ?? 0), 0);
  const vat = lines.reduce((t, l) => t + applyRate(l.fx?.net ?? 0, vatRate(pack, l.vat)), 0);
  return { net, vat, gross: net + vat };
}
