import type { DocData, DocLine } from '@/components/InvoiceDocument';
import { formatDate, formatMoney } from './money';

// Documents in US dollars (part FX-2). Every figure Axyon always had stays shillings; a dollar document
// carries its dollars beside them, in `foreign`. What a client is given is in dollars throughout.

/** The dollars on one line: the price of one, the amount before VAT, and its VAT. */
export interface LineDollars { rate?: number; net: number; vat?: number }
export interface DocDollars {
  net: number;
  vat: number;
  gross: number;
  credited?: number;
  owed?: number;
  /** Shillings to the dollar, as text, and the day it is for. Not on a quote: its invoice takes its own day's. */
  rate?: string | null;
  rateDate?: string | null;
  rateSource?: 'cbk' | 'entered' | null;
  /** The day's rate was corrected after this invoice took it. */
  rateSince?: string | null;
}
/** What a document or a row of a list adds when it is in dollars, and nothing when it isn't. */
export interface InDollars<T = DocDollars> { currency?: 'USD'; foreign?: T }

/** An amount as its document has it: dollars where it is in dollars, else the shillings. */
export const own = (kes: number, dollars: number | undefined): string => (dollars === undefined ? formatMoney(kes) : formatMoney(dollars, 'USD'));

/** What a repeating invoice comes to, in its own currency. One in dollars has no shillings until it is issued. */
export const comesTo = (r: { gross: number | null; foreign?: { gross: number } }): string => (r.foreign ? formatMoney(r.foreign.gross, 'USD') : formatMoney(r.gross ?? 0));

/** "129.0000": a rate with at least four decimals, as banks print it. */
export function rateWords(rate: string): string {
  const [whole, part = ''] = rate.split('.');
  return `${whole}.${part.replace(/0+$/, '').padEnd(4, '0')}`;
}

/** The figures and lines of a paper in dollars, from a document's shillings and the dollars beside them. */
export function onPaper(d: { net: number; vat: number; gross: number; lines: (DocLine & { fx?: LineDollars })[] } & InDollars): Pick<DocData, 'net' | 'vat' | 'gross' | 'lines' | 'currency' | 'tax'> {
  const f = d.foreign;
  if (!f) return { net: d.net, vat: d.vat, gross: d.gross, lines: d.lines };
  return {
    currency: 'USD',
    net: f.net, vat: f.vat, gross: f.gross,
    lines: d.lines.map((l) => (l.fx ? { ...l, rate: l.fx.rate, net: l.fx.net } : l)),
    ...(f.rate && f.rateDate ? { tax: { net: d.net, vat: d.vat, gross: d.gross, rate: f.rate, day: f.rateDate, centralBank: f.rateSource === 'cbk' } } : {}),
  };
}

/**
 * The one line of shillings on a dollar invoice or credit note, for the client's tax in Kenya. A DRAFT until
 * an accountant has answered (docs/DECISIONS.md, FX-2). It says whose rate it is only where a person read it
 * at the Central Bank; Axyon doesn't check.
 */
export function taxLine(t: NonNullable<DocData['tax']>, vat: boolean): string {
  const kes = vat ? `before VAT ${formatMoney(t.net)}, VAT ${formatMoney(t.vat)}, total ${formatMoney(t.gross)}` : `total ${formatMoney(t.gross)}`;
  return `For tax in Kenya: ${kes}, at KES\u00a0${rateWords(t.rate)} to the dollar, the ${t.centralBank ? 'Central Bank of Kenya ' : ''}rate for ${formatDate(t.day)}.`;
}
