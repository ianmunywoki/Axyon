import type { Prepared } from './prepare.js';
import type { Draft, Reading } from './reading.js';
import { hasDigit, hasLetter, isDigits } from './text.js';
import type { MatchReason } from './types.js';

/**
 * What in a line's text speaks against a match that would otherwise be Certain. Certain links with
 * nobody asked, so these look for the shape of a thing, not only for things that are open today: a
 * paid invoice, or a client with nothing owing, is not among the candidates and still says "not this".
 */

/** Bring Certain down to Strong, saying why. A lower level stays where it is. */
export function doubt(d: Draft, reason: MatchReason): void {
  if (d.level !== 'certain') return;
  d.level = 'strong';
  d.reasons.push(reason);
  d.toRaise = ['person_decides'];
}

const INVOICE_WORD = /^INV(?:OICES?)?$/;
const INVOICE_NUMBER = /^INV(?:OICES?)?(?:NO)?([0-9].*)$/;
const NUMBER_WORDS = new Set(['NO', 'NUMBER', 'NUM', 'REF']);
const digitsOf = (s: string) => s.replace(/[^0-9]/g, '');

/**
 * Everything written like an invoice number, whether or not it is one of ours: each as the digits it
 * could be, shortest first ("INV 2026 0041" is 2026 or 20260041).
 */
export function invoiceLike(r: Reading): string[][] {
  const out = r.invoices.others.map((s) => [digitsOf(s)]);
  for (const { words } of r.fields) {
    for (let i = 0; i < words.length && out.length < 20; i++) {
      const said = INVOICE_NUMBER.exec(words[i]!);
      let at = i + 1;
      let digits = said ? digitsOf(said[1]!) : '';
      if (!said) {
        if (!INVOICE_WORD.test(words[i]!)) continue;
        if (NUMBER_WORDS.has(words[at] ?? '')) at++;
        if (!hasDigit(words[at] ?? '')) continue;
        digits = digitsOf(words[at++]!);
      }
      const forms = [digits];
      for (let n = 0; n < 2 && isDigits(words[at] ?? ''); n++) forms.push((digits += words[at++]!));
      out.push(forms);
    }
  }
  return out;
}

/** The text holds something that reads as an invoice number, in any form. */
export function namesAnInvoice(r: Reading): boolean {
  const { full, cut, lastFour, short, nearly } = r.invoices;
  return full.size + cut.size + lastFour.size + short.size + nearly.size > 0 || invoiceLike(r).length > 0;
}

/** Words shaped like an M-Pesa code: ten letters and digits, starting with a letter. Other references look like that too. */
export const mpesaLike = (r: Reading): string[] => r.fields.flatMap((f) => f.words).filter((w) => w.length === 10 && hasDigit(w) && hasLetter(w[0]!));

/** A Kenyan mobile number, however it is written: 0712..., 254712..., 712... */
export const isPhone = (s: string): boolean => /^(?:0|(?:00)?254)?[17][0-9]{8}$/.test(s);

/** What a bank prints on any credit. None of it says who paid. */
const BANK_WORDS = new Set(['CREDIT', 'CR', 'DIRECT', 'DEPOSIT', 'DEP', 'EFT', 'RTGS', 'PESALINK', 'TRF', 'TFR', 'TRANSFER', 'INWARD', 'INCOMING', 'FUNDS', 'PAYMENT', 'PAYOUT', 'SETTLEMENT', 'BANK', 'KES', 'KSH', 'REF']);

/** The bank's narration or the payer's name says Paystack, or the words the owner gave that account. */
export function saysPaystack(r: Reading, p: Prepared, fields = r.fields.slice(0, 2)): boolean {
  return fields.some((f) => f.joined.some((j) => j.text === 'PAYSTACK' || p.hints.some((h) => h.account.kind === 'paystack' && h.text === j.text)));
}

/**
 * Why a line that is exactly a Paystack payout's net may still be somebody else's money. Null when
 * the line either says Paystack or says nothing at all, and nothing in it points elsewhere.
 */
export function notPaystack(r: Reading, p: Prepared): MatchReason | null {
  const says: MatchReason = { code: 'text_says_otherwise' };
  if (r.cut || namesAnInvoice(r)) return says;
  if (r.refs.some((x) => x.scope === 'mpesa') || mpesaLike(r).length) return says;
  if (r.fields.some((f) => f.joined.some((j) => isPhone(j.text)))) return says;
  // Who paid, and what they typed as the account.
  for (const f of r.fields.slice(1, 3)) if (f.words.length && !saysPaystack(r, p, [f])) return says;
  // Another of the company's own accounts is named.
  if (p.hints.some((h) => h.account.kind !== 'paystack' && h.account.id !== r.account.id && r.said.has(h.text))) return says;
  if (saysPaystack(r, p)) return null;
  const own = new Set(r.refs.map((x) => x.value));
  const left = r.fields[0]!.words.filter((w) => !BANK_WORDS.has(w));
  return left.length && !own.has(left.join('')) ? says : null;
}
