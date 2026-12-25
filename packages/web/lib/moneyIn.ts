import { matchPayment, type ReceiptMatch } from '@axyon/ledger';
import type { Channel, InvoiceSummary } from './api';
import { parseMoney } from './money';

// Money in: from what arrived to the invoice it pays. Everything here runs in the browser over the
// unpaid invoices the person may already see (H-021, section 9), with the ledger's own rule for
// recognising a payment in full, in part, or less the tax the client withheld.

export type OpenInvoice = Pick<InvoiceSummary,
  'id' | 'number' | 'client' | 'clientId' | 'clientCode' | 'issueDate' | 'dueDate' | 'status' | 'net' | 'vat' | 'gross' | 'outstanding' | 'expected' | 'daysOverdue'
> & { lastChannel?: Channel | null };

export type MatchKind = ReceiptMatch['kind'];

export interface Suggestion {
  invoice: OpenInvoice;
  /** The amount to fill in on the sheet. */
  amount: number;
  kind: MatchKind;
  /** Why it is suggested, in words: "the invoice less 5% withholding tax". */
  reason: string;
}

/** KES 111,000, or KES 111,000.50 when there are cents. */
export function kes(minor: number): string {
  const sign = minor < 0 ? '−' : '';
  const abs = Math.abs(minor);
  const cents = abs % 100;
  return `${sign}KES\u00a0${Math.floor(abs / 100).toLocaleString('en-KE')}${cents ? `.${String(cents).padStart(2, '0')}` : ''}`;
}

export const isUnpaid = (i: Pick<OpenInvoice, 'outstanding' | 'status'>) => i.outstanding > 0 && (i.status === 'issued' || i.status === 'part_paid');

/** The ledger's rule for this amount against this invoice, as it stands. */
export function matchFor(amount: number, inv: Pick<OpenInvoice, 'issueDate' | 'net' | 'vat' | 'outstanding'>): ReceiptMatch {
  return matchPayment(amount, { date: inv.issueDate, net: inv.net, vat: inv.vat, outstanding: inv.outstanding });
}

export function reasonFor(kind: MatchKind, inv: Pick<OpenInvoice, 'outstanding' | 'gross'>): string {
  switch (kind) {
    case 'full':
      return inv.outstanding === inv.gross ? 'the same amount' : 'what is still owed';
    case 'full_less_wht':
      return 'the invoice less 5% withholding tax';
    case 'full_less_whvat':
      return 'the invoice less 2% withholding VAT';
    case 'full_less_wht_and_whvat':
      return 'the invoice less 5% withholding tax and 2% withholding VAT';
    case 'partial':
      return 'part of what is owed';
    default:
      return 'more than is owed';
  }
}

const EXACT: ReadonlySet<MatchKind> = new Set(['full', 'full_less_wht', 'full_less_whvat', 'full_less_wht_and_whvat']);
const compact = (s: string) => s.toLowerCase().replace(/[\s\-/.]/g, '');
const byUrgency = (a: OpenInvoice, b: OpenInvoice) => b.daysOverdue - a.daysOverdue || a.dueDate.localeCompare(b.dueDate) || a.number.localeCompare(b.number);

/** An amount someone typed: "111,000", "111000", "KES 111,000.50". Not an invoice number like "0041". */
function amountIn(token: string): number | null {
  const t = token.replace(/^(kes|ksh|kshs)/i, '');
  if (!/^(\d{1,3}(,\d{3})+|[1-9]\d*)(\.\d{1,2})?$/.test(t)) return null;
  return parseMoney(t);
}

/**
 * "What arrived?": an amount, a client, an invoice number, or a client and an amount. Returns the
 * invoices it could be, most likely first: those the amount pays in full (with or without tax
 * withheld), then, when a client or number was typed too, a part payment of theirs.
 */
export function suggest(text: string, invoices: readonly OpenInvoice[], max = 8): { amount: number | null; suggestions: Suggestion[] } {
  const raw = text.trim();
  if (!raw) return { amount: null, suggestions: [] };
  const tokens = raw.split(/\s+/);
  // "KES 111,000" is one amount.
  const joined = raw.replace(/^(kes|ksh|kshs)\s+/i, '');
  let amount = amountIn(joined);
  let words: string[] = [];
  if (amount === null) {
    let at = -1;
    tokens.forEach((t, i) => { if (amountIn(t) !== null) at = i; });
    if (at >= 0) {
      amount = amountIn(tokens[at]!);
      words = tokens.filter((_, i) => i !== at && !/^(kes|ksh|kshs)$/i.test(tokens[i]!));
    } else words = tokens;
  }
  const open = invoices.filter(isUnpaid);
  const named = (i: OpenInvoice) => words.every((w) => [i.client, i.number, i.clientCode ?? ''].some((f) => compact(f).includes(compact(w))));
  const pool = words.length ? open.filter(named) : open;
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  const add = (s: Suggestion) => {
    if (seen.has(s.invoice.id)) return;
    seen.add(s.invoice.id);
    out.push(s);
  };
  if (amount !== null) {
    const a = amount;
    const scored = pool.map((inv) => ({ inv, m: matchFor(a, inv) }));
    for (const { inv, m } of scored.filter((x) => EXACT.has(x.m.kind)).sort((x, y) => byUrgency(x.inv, y.inv))) {
      add({ invoice: inv, amount: a, kind: m.kind, reason: reasonFor(m.kind, inv) });
    }
    if (words.length) {
      for (const { inv, m } of scored.filter((x) => x.m.kind === 'partial').sort((x, y) => byUrgency(x.inv, y.inv))) {
        add({ invoice: inv, amount: a, kind: m.kind, reason: reasonFor(m.kind, inv) });
      }
    }
    // Digits alone may also be the end of an invoice number: "41" finds INV-2026-0041.
    if (!words.length && /^\d+$/.test(raw)) {
      for (const inv of open.filter((i) => Number(/\d+$/.exec(i.number)?.[0]) === Number(raw)).sort(byUrgency)) {
        const m = matchFor(inv.expected, inv);
        add({ invoice: inv, amount: inv.expected, kind: m.kind, reason: `invoice ${inv.number}` });
      }
    }
  } else {
    for (const inv of [...pool].sort(byUrgency)) {
      const m = matchFor(inv.expected, inv);
      // The amount shown is what Axyon expects to arrive; the reason says why it is that.
      add({ invoice: inv, amount: inv.expected, kind: m.kind, reason: m.kind === 'full' && inv.outstanding === inv.gross ? 'the whole invoice' : reasonFor(m.kind, inv) });
    }
  }
  return { amount, suggestions: out.slice(0, max) };
}

/** Up to three unpaid invoices most likely to be paid next: the most overdue first, then the soonest due. */
export function likelyNext(invoices: readonly OpenInvoice[], n = 3): OpenInvoice[] {
  return invoices.filter(isUnpaid).sort(byUrgency).slice(0, n);
}

const ARRIVES: Record<Channel, string> = { bank: 'arrives in the bank', mpesa: 'arrives on M-Pesa', wise: 'arrives in Wise', paystack: 'arrives through Paystack' };

/**
 * What recording this amount will do, in words, before anything is saved: the same rule the server
 * uses. `ok` is false when the server would refuse it (more than is owed).
 */
export function whatWillHappen(amount: number, inv: Pick<OpenInvoice, 'number' | 'issueDate' | 'net' | 'vat' | 'gross' | 'outstanding'>, channel: Channel): { ok: boolean; kind: MatchKind; lines: string[]; withheld: number } {
  const m = matchFor(amount, inv);
  if (m.kind === 'overpayment') {
    return { ok: false, kind: m.kind, withheld: 0, lines: [`This is ${kes(amount - inv.outstanding)} more than the ${kes(inv.outstanding)} still owed on ${inv.number}.`] };
  }
  const lines = [`${kes(amount)} ${ARRIVES[channel]}.`];
  if (m.withheldIncomeTax) lines.push(`${kes(m.withheldIncomeTax)} stays with the client as withholding tax until their certificate comes.`);
  if (m.withheldVat) lines.push(`${kes(m.withheldVat)} stays with the client as withholding VAT until their certificate comes.`);
  const left = inv.outstanding - amount - m.withheldIncomeTax - m.withheldVat;
  lines.push(m.kind === 'partial' ? `${inv.number} then still has ${kes(left)} to pay.` : `${inv.number} is then paid in full.`);
  return { ok: true, kind: m.kind, lines, withheld: m.withheldIncomeTax + m.withheldVat };
}
