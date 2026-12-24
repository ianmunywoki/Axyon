import type { LedgerErrorCode } from '../errors.js';
import type { Minor } from '../money.js';
import type { ReceiptMatch } from '../posting.js';

/**
 * The matching engine's inputs and outputs (Gate 2 design, 5.6 and 5.7). Everything is plain data
 * the caller has already loaded for ONE company: the engine reads no database and no clock, and
 * changes nothing. It cannot tell one company's rows from another's, so the caller must.
 *
 * Amounts are whole cents (`Minor`). Where an amount is SIGNED, plus is money into the account and
 * minus is money out. Dates are 'YYYY-MM-DD', Nairobi days. Currencies are three capital letters.
 */

export type MoneyAccountKind = 'bank' | 'mpesa' | 'paystack' | 'wise';

/** An identifier in the scope where it is unique (design 2.2): 'mpesa', 'paystack', 'wise', 'bank:<money account id>'. */
export interface ScopedReference {
  scope: string;
  value: string;
}

/** What needs explaining: one bank statement line, or one arrival waiting in To confirm. */
export interface MatchLine {
  id: string;
  moneyAccountId: string;
  /** Signed, never nil. In the money account's own currency. */
  amount: Minor;
  currency: string;
  date: string;
  /** The bank's narration. Untrusted text, like every text field here. */
  description: string;
  /** Who paid, when the statement has a column for it (M-Pesa: Other Party Info). */
  payerText?: string | null;
  /** What the payer typed as the account (M-Pesa: A/C No.). */
  accountText?: string | null;
  /**
   * References from the statement's own columns, or already known for the arrival. One of these and
   * the same amount is enough to link with nobody asked, so pass only what the bank or the provider
   * wrote. A column the payer fills in belongs in `accountText`.
   */
  references?: readonly ScopedReference[];
  /** M-Pesa's Linked Transaction ID: the payment this line takes back. */
  linkedReference?: string | null;
  /** The last three digits of the payer's phone, when known. Never more. */
  phoneLast3?: string | null;
}

export interface MatchAccount {
  id: string;
  kind: MoneyAccountKind;
  currency: string;
  /** money_accounts.hint_words: words another bank prints when money moves from or to this account. */
  hintWords?: readonly string[];
  /** The company's own paybill or till number. Without it, "MPESA" alone never means own money. */
  shortCode?: string | null;
}

/** An entry already in the books on one of the company's money accounts, not yet matched to a statement line. */
export interface BookEntry {
  /** The journal line's id. */
  id: string;
  moneyAccountId: string;
  /** Signed: what is still unmatched on this journal line, in the account's currency. */
  amount: Minor;
  currency: string;
  date: string;
  kind: 'receipt' | 'credit' | 'bill_payment' | 'expense' | 'payroll' | 'transfer' | 'settlement' | 'charge' | 'journal' | 'other';
  references?: readonly ScopedReference[];
  /**
   * Entries that are parts of one real movement (one transfer that paid three invoices, or a
   * receipt and the charge the bank kept) share a group, and are matched by their total.
   */
  group?: string | null;
  /** Invoices the entry paid, and the client: used to notice that the line's text says otherwise. */
  invoiceNumbers?: readonly string[];
  clientId?: string | null;
}

/** A Paystack payout as Paystack reports it, not yet matched to a statement line. gross = fee + deductions + net. */
export interface MatchSettlement {
  id: string;
  /** The money account it is paid into. */
  moneyAccountId: string;
  currency: string;
  date: string;
  gross: Minor;
  fee: Minor;
  /** Refunds and chargebacks Paystack took out. */
  deductions?: Minor;
  net: Minor;
  /** The journal lines on the payout account, once booked. Empty while the settlement waits. */
  entryIds: readonly string[];
}

/** An issued invoice with something still owed. */
export interface MatchInvoice {
  id: string;
  number: string;
  clientId: string;
  clientName: string;
  clientPhoneLast3?: string | null;
  /**
   * The invoice's own currency, and ALL its amounts in that currency. For a USD invoice pass
   * fx_net_minor, fx_vat_minor and the foreign amount still owed, never the KES columns (3.5.2).
   */
  currency: string;
  issueDate: string;
  dueDate: string;
  net: Minor;
  vat: Minor;
  outstanding: Minor;
}

/** A supplier's bill approved and not yet paid. */
export interface MatchBill {
  id: string;
  /** The supplier's own invoice number, when recorded. */
  number?: string | null;
  supplierName: string;
  currency: string;
  dueDate: string;
  /** What should leave the bank: what is owed less any tax withheld. */
  toPay: Minor;
}

/** An unmatched statement line on ANOTHER of the company's accounts: the other half of a transfer. */
export interface MirrorLine {
  id: string;
  moneyAccountId: string;
  amount: Minor;
  currency: string;
  date: string;
}

/** Money already recorded, in or out, that a later line could take back. */
export interface EarlierMoney {
  id: string;
  moneyAccountId: string;
  amount: Minor;
  currency: string;
  date: string;
  references?: readonly ScopedReference[];
}

/** A statement line that already has its match: what shows that a new line is a repeat. */
export interface MatchedLine {
  id: string;
  moneyAccountId: string;
  amount: Minor;
  references: readonly ScopedReference[];
}

/** What people taught Axyon by confirming. `pattern` must come from memoryPattern(): for a payer, of payerText, or of the description when there is none; for a charge, of the description. */
export type MemoryItem =
  | { kind: 'payer'; pattern: string; clientId: string }
  | {
      kind: 'charge';
      moneyAccountId: string;
      pattern: string;
      /** The largest charge confirmed with this pattern: over twice that is no longer "as before". */
      largest?: Minor;
    };

/** Every list may be in any order: the answer is the same. Each is cut to its newest MAX_CANDIDATES. */
export interface MatchContext {
  accounts: readonly MatchAccount[];
  entries?: readonly BookEntry[];
  settlements?: readonly MatchSettlement[];
  invoices?: readonly MatchInvoice[];
  bills?: readonly MatchBill[];
  mirrorLines?: readonly MirrorLine[];
  earlierMoney?: readonly EarlierMoney[];
  matchedLines?: readonly MatchedLine[];
  memory?: readonly MemoryItem[];
  /**
   * The most a bank may be taken to have kept from a transfer (the company's `bank_charge_kept`
   * limit), by currency. It is also never more than 1% of the money. KES 500 when left out; a
   * currency with no figure gets no such suggestion.
   */
  bankChargeCap?: Readonly<Record<string, Minor>>;
}

/** Words with fixed rules, not percentages (design 5.7). */
export type MatchLevel = 'certain' | 'strong' | 'likely' | 'possible';

/** How an amount explains an invoice: the ledger's own words, plus a charge the bank kept. */
export type AmountVariant = ReceiptMatch['kind'] | 'full_less_charge';

/** What a payment would do to one invoice, in the invoice's currency. Nothing is posted. */
export interface InvoicePayment {
  invoiceId: string;
  number: string;
  clientId: string;
  variant: AmountVariant;
  /** This invoice's share of the money that arrived. Over a set, the shares add up to the line exactly. */
  amount: Minor;
  withheldIncomeTax: Minor;
  withheldVat: Minor;
  /** What the bank seems to have kept, when the money is short by a small charge. */
  charge: Minor;
  /** Part of the money beyond what is owed: the client's credit. */
  toCredit: Minor;
  /** Still owed afterwards. A difference inside the payer's rounding counts as nil. */
  leaves: Minor;
}

export type MatchTarget =
  | { kind: 'entry'; entryIds: string[] }
  | { kind: 'settlement'; settlementId: string; entryIds: string[] }
  | { kind: 'transfer'; moneyAccountId: string; mirrorLineId: string | null }
  | { kind: 'reversal'; earlierId: string }
  /** `payment` is null when the money and the invoice are in different currencies: a person says what it settles. */
  | { kind: 'invoice'; invoiceId: string; payment: InvoicePayment | null; creditFirst: boolean }
  | { kind: 'invoices'; clientId: string; payments: InvoicePayment[]; creditFirst: boolean }
  | { kind: 'bill'; billId: string }
  | { kind: 'charge'; pattern: string };

/** A closed list. The page turns each into words; the values are what justifies it. */
export type MatchReason =
  /** payer: only in a field the payer fills in, so it is never proof. */
  | { code: 'reference_held'; reference: string; where: 'column' | 'text' | 'payer' }
  | { code: 'reference_nearly'; reference: string; seen: string }
  | { code: 'reference_short'; reference: string }
  /** The reference is an invoice number or a phone number, which come back with the next payment. */
  | { code: 'reference_typed'; reference: string }
  /** Seen only in the narration, where a payer can type anything: a person confirms (AP-025). */
  | { code: 'reference_in_text_only' }
  | { code: 'same_amount'; amount: Minor; currency: string }
  | { code: 'amount_differs'; expected: Minor; difference: Minor }
  | { code: 'days_apart'; days: number }
  | { code: 'working_days_apart'; days: number }
  | { code: 'outside_window'; days: number }
  | { code: 'several_fit'; count: number }
  | { code: 'text_says_otherwise' }
  | { code: 'settlement_net'; gross: Minor; fee: Minor; deductions: Minor; net: Minor }
  | { code: 'settlement_not_booked' }
  /** The line is dated this many days before the payout was made. */
  | { code: 'before_payout_date'; days: number }
  /** An open invoice or another account's line explains the amount as well. */
  | { code: 'may_be_other_money' }
  | { code: 'settlement_figures_differ'; difference: Minor }
  | { code: 'own_account_words'; word: string }
  | { code: 'mirror_line'; days: number }
  | { code: 'reversal_link'; reference: string }
  | { code: 'reversal_word'; word: string }
  /** full: the whole number. cut: M-Pesa's 12 characters. last_four and short: weak. nearly: one slip away. */
  | { code: 'number_in_text'; number: string; form: 'full' | 'cut' | 'last_four' | 'short' | 'nearly' }
  | { code: 'other_number_in_text'; seen: string }
  | { code: 'amount_variant'; variant: AmountVariant; expected: Minor; difference: Minor }
  | { code: 'part_amount'; owed: Minor; leaves: Minor }
  | { code: 'more_than_owed'; owed: Minor; over: Minor }
  | { code: 'set_adds_up'; count: number; expected: Minor; difference: Minor }
  | { code: 'payer_name'; name: string }
  | { code: 'payer_learned' }
  | { code: 'payer_differs' }
  | { code: 'payer_blank' }
  | { code: 'phone_ending'; last3: string }
  | { code: 'before_issue_date'; days: number }
  /** Plus: after the due date. Minus: before it. */
  | { code: 'days_from_due'; days: number }
  | { code: 'currency_differs'; line: string; invoice: string }
  | { code: 'charge_as_before'; pattern: string }
  | { code: 'charge_unusual_amount'; largest: Minor }
  | { code: 'raised_by_memory'; from: MatchLevel }
  /** Why a suggestion was held at Possible. */
  | { code: 'may_be_recorded_already' }
  | { code: 'may_be_own_money' }
  | { code: 'says_reversal'; word: string }
  | { code: 'line_seen_before'; lineId: string }
  | { code: 'another_line_fits_too' }
  /** The line was asked about on its own, so nobody looked for a second copy of it. */
  | { code: 'asked_alone' }
  | { code: 'too_many_to_compare' };

/** What would lift a suggestion a level. Empty only for Certain. */
export type RaiseHint =
  | 'reference_in_books'
  | 'entry_in_books'
  | 'settlement_booked'
  | 'mirror_line'
  | 'own_account_words'
  | 'invoice_number_in_text'
  | 'exact_amount'
  | 'payer_known'
  | 'only_one_that_fits'
  | 'day_in_window'
  | 'whole_statement'
  | 'person_decides';

export interface MatchSuggestion {
  /** Stable for the same target, so a page or a stamp can name it. */
  key: string;
  level: MatchLevel;
  target: MatchTarget;
  reasons: MatchReason[];
  toRaise: RaiseHint[];
}

export type MatchNote =
  | 'text_cut'
  | 'candidates_cut'
  | 'sets_oldest_first'
  | 'sets_limited'
  | 'more_suggestions';

export interface MatchResult {
  lineId: string;
  /** The best suggestion's level, or none: "Axyon can't tell what this is." */
  level: MatchLevel | 'none';
  /** Best first. Only `suggestions[0]`, and only when Strong or Certain, may be preselected. */
  suggestions: MatchSuggestion[];
  /** Why no invoice is offered for money in, when that was a choice. */
  invoicesWithheld: 'already_recorded' | 'own_money' | 'reversal' | null;
  /** Bounds that were reached, so the page can say so. */
  notes: MatchNote[];
  /** Why this line could not be read (a nil amount, a day that does not exist). Null for every other line. */
  problem: LedgerErrorCode | null;
}
