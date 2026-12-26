import { foreignLine, LedgerError, rulesFor, type VatCode } from '@axyon/ledger';
import type { Sql } from '../db.js';
import { ApiError, badRequest, conflict, forbidden, unprocessable } from '../errors.js';
import type { CleanLine } from './documents.js';
import { CURRENCY, currencyOn, rateFor, type Rate } from './fx.js';
import type { Actor } from './permissions.js';

// Documents in dollars (part FX-2; docs/DECISIONS.md, "FX-2 Dollar documents"). Every figure that exists
// stays shillings; the dollars are beside it, in `foreign` on a document and `fx` on its lines. The
// database works all of it out again and refuses what doesn't agree; this file answers first, in words.

export type DocCurrency = 'KES' | 'USD';
/** The dollars on a stored line: the price of one (where there is one), the amount before VAT, and its VAT. */
export interface LineDollars { rate?: number; net: number; vat: number }
/** A line of an issued dollar document. `net` is shillings; there is no shilling price of one. */
export type DollarLine = Omit<CleanLine, 'rate'> & { fx: LineDollars };

export function cleanCurrency(value: unknown): DocCurrency {
  if (value === undefined || value === null || value === 'KES') return 'KES';
  if (value !== CURRENCY) throw badRequest('INVALID_CURRENCY', 'A document is in KES or USD.');
  return CURRENCY as DocCurrency;
}

export async function assertDollarsOn(sql: Sql): Promise<void> {
  if (!(await currencyOn(sql))) throw conflict('CURRENCY_OFF', 'US dollars are off. The company’s owner switches them on in Settings › Currencies. Nothing was saved.');
}

/** The rate a document is at, with where it came from. */
export interface DocRate extends Rate { source: 'cbk' | 'entered' }

/**
 * The rate a dollar document is written at: the one in force for its day. Never a guess. `seen` is the rate
 * the form showed: with another in force, nothing is saved and the new one is answered. Call with the
 * company's lock held.
 */
export async function rateForDocument(sql: Sql, actor: Actor, what: 'invoice' | 'quote', day: string, seen: unknown): Promise<DocRate> {
  const rate = await rateFor(sql, day);
  if (!rate) {
    throw new ApiError(422, 'RATE_NEEDED', `There is no exchange rate for ${day} or the five days before it. Enter that day’s rate first. Nothing was saved.`, { date: day });
  }
  if (seen !== undefined && seen !== null && seen !== rate.id) {
    throw new ApiError(409, 'RATE_CHANGED', `The rate for ${day} is ${rate.rate.replace(/(\.\d{2}\d*?)0+$/, '$1')} now, not the one you were shown. Nothing was saved. Look at the new figure, then send it again.`, { rate });
  }
  const { rows } = await sql.query<{ source: 'cbk' | 'entered'; twice: boolean; by: string }>(`select source, typed_twice as twice, entered_by as by from fx_rates where id = $1::uuid`, [rate.id]);
  const r = rows[0]!;
  if (what === 'invoice' && r.twice && r.by === actor.userId && !actor.isOwner) {
    throw forbidden('You entered this day’s rate, and it is more than 5% away from the days around it. Someone else issues invoices at it. Nothing was saved.');
  }
  return { ...rate, source: r.source };
}

/** A dollar document's lines with their shillings, and its totals in both. `lines` come in with their amounts in dollars. */
export function toDollarLines<L extends CleanLine>(lines: L[], rate: string, ruleDay: string): { lines: (Omit<L, 'rate'> & { fx: LineDollars })[]; totals: { net: number; vat: number; gross: number }; dollars: { net: number; vat: number; gross: number } } {
  const pack = rulesFor(ruleDay);
  const totals = { net: 0, vat: 0, gross: 0 };
  const dollars = { net: 0, vat: 0, gross: 0 };
  try {
    const out = lines.map(({ rate: price, ...l }) => {
      const f = foreignLine(l.net, l.vat, rate, pack);
      totals.net += f.net;
      totals.vat += f.vat;
      dollars.net += f.fxNet;
      dollars.vat += f.fxVat;
      return { ...l, net: f.net, fx: { ...(price === undefined ? {} : { rate: price }), net: f.fxNet, vat: f.fxVat } };
    });
    totals.gross = totals.net + totals.vat;
    dollars.gross = dollars.net + dollars.vat;
    if (dollars.gross > 1_000_000_000_000) throw new LedgerError('INVALID_AMOUNT', 'That amount is too large');
    return { lines: out, totals, dollars };
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
}

/** The dollar columns of a stored document, as they are read. */
export interface FxColumns { currency: string; fx_net: string | null; fx_vat: string | null; fx_gross: string | null }
export const fxColumns = (t: string) => `${t}.currency, ${t}.fx_net_minor::text as fx_net, ${t}.fx_vat_minor::text as fx_vat, ${t}.fx_gross_minor::text as fx_gross`;

/** What a page shows of a document's dollars: nothing at all for one in shillings. */
export function dollarsOf(r: FxColumns): { currency: 'USD'; foreign: { net: number; vat: number; gross: number } } | undefined {
  if (r.currency === 'KES') return undefined;
  return { currency: 'USD', foreign: { net: Number(r.fx_net), vat: Number(r.fx_vat), gross: Number(r.fx_gross) } };
}

/**
 * A list's dollars for each invoice `t` (an alias of `invoices`): what it says and what is still owed, or
 * null for one in shillings. The shillings beside it are at the invoice's own rate, so sums stay in KES.
 */
export const listDollars = (t: string) => `case when ${t}.currency <> 'KES' then json_build_object('gross', ${t}.fx_gross_minor,
  'owed', case when ${t}.status in ('void', 'credited') then 0 else ${t}.fx_gross_minor - ${t}.fx_credited_minor end) end as dollars`;
export interface ListDollars { dollars: { gross: number; owed: number } | null }
export const inDollars = (r: ListDollars) => (r.dollars ? { currency: 'USD' as const, foreign: { gross: Number(r.dollars.gross), owed: Number(r.dollars.owed) } } : {});
/** Dollars owed across a list, said only where there are some: "Includes USD 928.00". */
export const dollarsOwed = (rows: { foreign?: { owed: number } }[]): { foreignOwed?: number } => {
  const owed = rows.reduce((t, r) => t + (r.foreign?.owed ?? 0), 0);
  return owed > 0 ? { foreignOwed: owed } : {};
};

/** Why a dollar invoice can't be paid here yet: said by every way of paying one. */
export const dollarsNotPaidYet = (number: string) =>
  unprocessable('DOLLARS_NOT_PAID_YET', `${number} is in US dollars, and payments in dollars can’t be recorded in Axyon yet. Nothing was recorded.`);

/** The lines of a stored document as a form sends them, to make another from it: in the document's own currency. */
export function linesAgain(lines: (Omit<CleanLine, 'net'> & { net?: number; fx?: Partial<LineDollars> })[]) {
  return lines.map((l) => {
    const price = l.fx ? l.fx.rate : l.rate;
    return {
      description: l.description,
      ...(price !== undefined ? { quantity: l.quantity ?? 1, rate: price } : { net: (l.fx ? l.fx.net : l.net)! }),
      vat: l.vat as VatCode,
      account: l.revenueAccount,
      ...(l.dimensions?.division ? { division: l.dimensions.division } : {}),
      ...(l.dimensions?.project ? { project: l.dimensions.project } : {}),
      ...(l.dimensions?.service ? { service: l.dimensions.service } : {}),
    };
  });
}
