/** The browser's client for the Axyon API. Same origin, cookie session, JSON only. */

import { endSession, endsSession } from './session';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** What some refusals add for the screen to act on (the payment already in the books, what is owed). */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? 'GET',
      credentials: 'same-origin',
      headers: init.body !== undefined ? { 'content-type': 'application/json' } : {},
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, 'OFFLINE', 'Axyon could not be reached. Check your connection and try again.');
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    const err = data?.error ?? {};
    const code = err.code ?? 'ERROR';
    // The session is gone (ran out, ended elsewhere): what this browser keeps for it goes too.
    if (endsSession(res.status, code)) endSession('ended');
    throw new ApiError(res.status, code, err.message ?? 'Something went wrong. Try again.', err.details && typeof err.details === 'object' ? err.details : undefined);
  }
  return data as T;
}

/** Where to send someone whose session is missing or half-finished. */
export function signInRedirect(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 401) return null;
  return err.code === 'MFA_REQUIRED' ? '/sign-in/verify' : '/sign-in';
}

export interface Me {
  id: string;
  email: string;
  name: string;
  companies: { id: string; legalName: string }[];
}

export type VatCode = 'standard' | 'reduced' | 'zero' | 'exempt';

/** What clients owe over every invoice, from the server (the list itself is cut at 500). */
export interface InvoicesTotals {
  /** Every invoice, of any status. */
  invoices: number;
  unpaid: number;
  owed: number;
  overdueCount: number;
  overdue: number;
}

export interface InvoiceSummary {
  id: string;
  number: string;
  client: string;
  clientId: string | null;
  clientCode: string | null;
  issueDate: string;
  dueDate: string;
  status: 'issued' | 'part_paid' | 'paid' | 'void' | 'credited';
  /** Before VAT, and the VAT: what the payment rule needs to recognise tax the client withheld. */
  net: number;
  vat: number;
  gross: number;
  outstanding: number;
  /** What should arrive: after the client's withholding while nothing is paid yet, else what is left. */
  expected: number;
  daysOverdue: number;
  /** Unpaid list only, for people who may see payments: how this client paid last. */
  lastChannel?: Channel | null;
}

export type Channel = 'mpesa' | 'bank' | 'wise' | 'paystack';
/** How a receipt settled its invoice: a way of paying, or the client's credit used on it. */
export type ReceiptChannel = Channel | 'credit';

export interface InvoiceLine {
  description: string;
  quantity?: number;
  rate?: number;
  net: number;
  vat: VatCode;
  revenueAccount: string;
  dimensions?: Record<string, string>;
  /** The goods item sold on this line, if any; where it left from and its serial numbers, as issued. */
  itemId?: string;
  locationId?: string;
  location?: string;
  serials?: string[];
  /** Printed under the description: serial numbers and place, where the company prints them. */
  detail?: string;
}

/** Goods an invoice took out of stock, by the place they left from, and how many have come back on credit notes. */
export interface InvoiceGoods {
  itemId: string; name: string; unit: string | null; sold: number; returned: number;
  places: { locationId: string; name: string; sold: number; returned: number; serials: { serial: string; returned: boolean }[] }[];
}

export interface Receipt {
  id: string;
  number: string | null;
  date: string;
  channel: ReceiptChannel;
  reference: string | null;
  amount: number;
  withheldIncomeTax: number;
  withheldVat: number;
  match: string;
  /** The client's credit used on the invoice: no money came in. `canTakeBack`: used after it was made, and this person may take it back. */
  fromCredit?: boolean;
  canTakeBack?: boolean;
  reversed: { at: string; reason: string | null } | null;
}

/** One line of Money in › Received. */
export interface ReceivedItem {
  id: string;
  /** `credit`: kept as the client's credit, so it has no invoice and no receipt of its own. */
  kind: 'invoice' | 'credit';
  number: string | null;
  date: string;
  channel: Channel;
  reference: string | null;
  amount: number;
  withheld: number;
  match: string;
  invoice: { id: string; number: string } | null;
  client: string;
  clientCode: string | null;
  clientId: string | null;
  recordedBy: string | null;
  online: boolean;
  reversed: { at: string; by: string | null; reason: string | null } | null;
  /** The money this row is part of: its whole amount, and how many invoices it paid (one transfer can pay several). */
  arrival?: { id: string; amount: number; invoices: number } | null;
}

export interface ReceivedList {
  items: ReceivedItem[];
  total: number;
  truncated: boolean;
  /** What came in over the last 30 days, over every payment. */
  last30: number;
  /** Paid back to clients, never taken off what was received: over the last 30 days, and each refund, newest first. */
  givenBack: { last30: number; total: number; items: { id: string; date: string; amount: number; reference: string; client: string; clientId: string; account: string }[] };
  asOf: string;
  /** The same 30 days (from..to, both counted) by day and method, over every payment, reversed ones left out. */
  arrivals: { from: string; to: string; byDay: { date: string; channel: ReceivedItem['channel']; amount: number; count: number }[] };
}

/** What a person can do with a payment that waits for them (services/inbox.ts says when). */
export type InboxAction = 'record' | 'same_payment' | 'reverse_first' | 'owner' | 'test_payment' | 'provider_says_not_paid';
export type WaitingCase = 'amount_differs' | 'mode_differs' | 'test_payment' | 'already_recorded' | 'could_not_post' | 'provider_disagrees' | 'not_confirmed' | 'unknown_charge';

/** A payment that arrived and waits for a person to say what it was for. */
export interface WaitingPayment {
  id: string;
  amount: number;
  arrivedOn: string;
  case: WaitingCase | null;
  account: { id: string; kind: Channel; name: string };
  reference: string | null;
  attemptId: string | null;
  asked: { invoice: { id: string; number: string }; amount: number; client: string; clientId: string | null } | null;
  holder: { arrivalId: string; state: string; amount: number; date: string; receipt: { id: string; number: string | null } | null } | null;
  providerConfirmed: boolean;
}

export interface ToConfirm {
  canConfirm: boolean;
  canSetAside: boolean;
  count: number;
  amount: number;
  truncated: boolean;
  items: (WaitingPayment & { actions: InboxAction[]; /** No client's payment link behind it. */ open: boolean; /** The opening balances hold it already: it is only set aside. */ beforeOpening: boolean; /** Two amounts with one reference: this person, the owner, may say which stands. */ ownerSays: boolean; couldBe: { arrivalId: string; date: string; receipt: { id: string; number: string | null } | null }[] })[];
  /** Held with no amount in shillings, or before Axyon could give it a place. */
  held: { attemptId: string; provider: 'mpesa' | 'paystack'; reference: string; asked: number; currency: string | null; at: string; reasons: ('test_payment' | 'provider_says_not_paid')[]; invoice: { id: string; number: string }; client: string }[];
  /** Set aside as never paid, and confirmed by the provider since. */
  confirmedSince: (WaitingPayment & { decidedBy: string | null; decidedAt: string | null })[];
}

/** What a decision would do, in words, and the stamp that says it is what was shown. */
export interface ArrivalPlan { arrivalId: string; outcome: string; amount: number; rest: number; needsCheck: boolean; needsWords: boolean; /** It would wait for a second person. */ waits: boolean; lines: string[]; stamp: string }

/** What the form that says what a payment was can offer. */
export interface ArrivalChoices {
  open: boolean;
  parked: boolean;
  bank: boolean;
  reasons: { key: string; words: string; accounts: { code: string; name: string }[] | null }[];
  from: { id: string; name: string }[];
  clients: { id: string; name: string }[];
  invoices: { id: string; number: string; client: string; owed: number }[];
}

/** Payments somebody has decided: waiting for a second person, parked, set aside, or recorded with no invoice. */
export interface DecidedPayments {
  canUndo: boolean;
  canApprove: boolean;
  canConfirm: boolean;
  items: {
    id: string; amount: number; date: string; account: { kind: Channel; name: string }; by: string; mine: boolean; at: string; words: string | null; paidOut: boolean;
    became?: string | null;
    reason?: 'duplicate_of' | 'test_payment' | 'provider_says_not_paid' | 'before_opening_date' | 'statement_withdrawn' | 'matched_elsewhere';
    sameAs?: { arrivalId: string; receipt: { id: string; number: string | null } | null } | null;
    canReopen?: boolean;
    ask: { id: string; outcome: 'other' | 'transfer' | 'bank_charge'; reasonWords: string | null; account: { code: string; name: string } | null; invoice: string | null; charge: number | null } | null;
  }[];
}
export interface UndoPlan { goes: 'to_confirm' | 'parked' | 'reversed'; amount: number; lines: string[]; stamp: string }

/** What the payment sheet's API answers. */
export interface RecordedPayment {
  receiptId: string;
  number: string | null;
  match: string;
  withheldIncomeTax: number;
  withheldVat: number;
  replayed: boolean;
  invoice: InvoiceDetail;
}

/** One payment's receipt. */
export interface ReceiptDetail {
  id: string;
  number: string | null;
  date: string;
  channel: ReceiptChannel;
  reference: string | null;
  amount: number;
  withheldIncomeTax: number;
  withheldVat: number;
  match: string;
  recordedAt: string;
  recordedBy: string | null;
  online: boolean;
  invoice: { id: string; number: string; issueDate: string; dueDate: string; gross: number; status: string };
  client: string;
  clientDetails: ClientOnInvoice | null;
  issuer: InvoiceDetail['issuer'];
  letterhead: LetterheadRef | null;
  balanceAfter: number | null;
  reversed: { at: string; by: string | null; reason: string | null; entryId: string | null } | null;
  journalEntryId: string;
  reversible: { ok: true } | { ok: false; code: string; why: string };
  canReverse: boolean;
  /** The payment to undo whole, when this can't be reversed by itself. */
  undo: string | null;
  /** The client's credit, used after it was made: it goes back by itself. */
  takeBack: boolean;
  /** Paid through Paystack: its fee on the whole payment (null when it isn't known), and when and where it paid the rest out. */
  paystack: { fee: number | null; paidOutOn: string | null; paidOutTo: string | null } | null;
}

/** A client's credit being paid back by hand (services/credits.ts). `can`: what this person may do about it now. */
export interface Refund {
  id: string;
  state: 'asked' | 'approved' | 'paid' | 'reversed' | 'declined' | 'withdrawn';
  amount: number;
  reason: string;
  client: { id: string; name: string };
  creditDate: string;
  account: { id: string; name: string; kind: Channel };
  asked: { by: string; mine: boolean; at: string };
  approved: { by: string; at: string; note: string | null; alone: boolean } | null;
  ended: { by: string; at: string; note: string | null } | null;
  paid: { by: string; on: string; reference: string; entryId: string } | null;
  reversed: { by: string; at: string; reason: string } | null;
  lapsed: boolean;
  earliest: string | null;
  can: { approve: boolean; alone: boolean; decline: boolean; withdraw: boolean; pay: boolean; takeBack: boolean };
}

/** A client's credit: what is left of each payment kept as credit, and where the rest went. */
export interface ClientCredit {
  client: { id: string; name: string };
  left: number;
  credits: { id: string; amount: number; left: number; date: string; channel: Channel; reference: string | null; invoice: string | null; arrivalId: string; refundable: boolean }[];
  uses: { receiptId: string; amount: number; date: string; by: string | null; invoice: { id: string; number: string }; reversed: { at: string; reason: string | null } | null; canTakeBack: boolean }[];
  refunds: Refund[];
  accounts: { id: string; kind: Channel; name: string }[];
  canUse: boolean;
}

/** What using credit on an invoice would do, and the stamp of it. */
export interface CreditUsePlan { invoice: { id: string; number: string }; amount: number; owed: number; available: number; leaves: number; date: string; from: { date: string; amount: number }[]; lines: string[]; stamp: string }

export type HeldReason = 'hand_differs' | 'changed_since' | 'unknown_charge' | 'charge_waiting' | 'charge_differs' | 'charge_settled' | 'deduction' | 'figures' | 'currency' | 'too_many' | 'no_payout_account' | 'not_posted';

/** What is not the same between a payout Paystack reports and the one recorded by hand. */
export type PayoutDifference = 'reference' | 'amount' | 'date' | 'account' | 'payments' | 'status';

/** One payment through Paystack, and the payout it went out in. */
export interface PayoutCharge {
  id: string;
  date: string;
  amount: number;
  /** Paystack's fee; null for a payment typed in by hand, until Paystack pays it out. */
  fee: number | null;
  reference: string | null;
  client: string | null;
  receiptId: string | null;
  invoice: string | null;
  payoutId: string | null;
}

export interface PayoutRow {
  id: string;
  /** Paystack's own number for it. */
  reference: string | null;
  state: 'pending' | 'held' | 'booked' | 'failed' | 'matched' | 'waiting' | 'declined';
  reason: HeldReason | null;
  date: string;
  entryDate: string | null;
  gross: number | null;
  fees: number | null;
  deductions: number | null;
  net: number | null;
  account: string | null;
  payments: number;
  /** Who recorded it, when a person did. */
  byHand: string | null;
  /** Recorded by hand and waiting for a second person: the payments it would hold. */
  holds: string[] | null;
  approvedBy: string | null;
  soleSigner: boolean;
  declined: { by: string | null; note: string | null } | null;
  /** Recorded by hand, and Paystack hasn't shown it yet; late after five working days while Paystack is asked. */
  unseen: boolean;
  /** Paystack reports one like it, and something differs: it waits for a person. */
  compared: boolean;
  late: boolean;
  /** A payout Paystack reports that is like one recorded by hand, and what differs. */
  differs: PayoutDifference[] | null;
  like: { id: string; date: string; net: number; account: string; reference: string; byHand: string | null } | null;
  /** What a person decided about it, with their note. */
  word: { kind: 'same' | 'closed' | 'looked_into'; note: string; by: string; on: string } | null;
  canApprove: boolean;
  /** Approving it would be the owner's own signature alone. */
  approvesOwn: boolean;
  canTakeBack: boolean;
  canSaySame: boolean;
  canClose: boolean;
  canSayLookedInto: boolean;
}

/** A payment a client's bank is questioning. */
export interface PayoutDispute {
  id: string;
  amount: number | null;
  currency: string | null;
  waitingForYou: boolean;
  dueAt: string | null;
  openedAt: string;
  reference: string | null;
  paidOn: string | null;
  receiptId: string | null;
  client: string | null;
}

export interface PayoutList {
  asOf: string;
  from: string;
  holding: { count: number; amount: number; net: number | null; expectedBy: string | null; late: { count: number; amount: number }; items: PayoutCharge[] };
  payouts: PayoutRow[];
  truncated: boolean;
  /** The payments inside the payouts listed. */
  charges: PayoutCharge[];
  disputes: PayoutDispute[];
  connected: boolean;
  /** When Paystack was last asked, and last answered; null while it is never asked. */
  asked: { at: string; answeredAt: string | null } | null;
  payoutAccount: { id: string; name: string } | null;
  canRecord: boolean;
  accounts: { id: string; name: string }[];
}

/** The line on Money in. */
export interface PayoutsGlance {
  show: boolean;
  holding: { count: number; amount: number; expectedBy: string | null };
  held: number;
  disputes: PayoutDispute[];
}

export interface Margins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface LetterheadRef {
  id: string;
  version: number;
  margins: { first: Margins; next: Margins };
  hasNext: boolean;
}

export interface ClientOnInvoice {
  id: string;
  code: string;
  name: string;
  country: string;
  kraPin: string | null;
  taxId: string | null;
  email: string | null;
  address: string | null;
  contactName: string | null;
  withholdsIncomeTax: boolean;
  withholdsVat: boolean;
}

export interface InvoiceDetail {
  id: string;
  number: string;
  client: string;
  clientDetails: ClientOnInvoice | null;
  /** The company's details as printed when issued. */
  issuer: (Partial<CompanyDetails> & { documentFooter?: string | null }) | null;
  issueDate: string;
  dueDate: string;
  termsDays: number | null;
  poNumber: string | null;
  notes: string | null;
  status: 'issued' | 'part_paid' | 'paid' | 'void' | 'credited';
  lines: InvoiceLine[];
  net: number;
  vat: number;
  gross: number;
  credited: number;
  creditNotes: { id: string; number: string; date: string; gross: number; reason: string }[];
  goods?: InvoiceGoods[];
  /** Lines (from 0) that charge for trips; freed once a credit note took the line back. */
  mileage?: { line: number; trips: number; km: number; amount: number; freed: boolean }[];
  quote: { id: string; number: string } | null;
  timeline: TimelineEvent[];
  outstanding: number;
  expected: { incomeTax: number; vat: number; receive: number } | null;
  letterhead: LetterheadRef | null;
  journalEntryId: string;
  /** Brought in from the company's earlier records (Settings › Bring in data), not issued in Axyon. */
  imported?: boolean;
  receipts?: Receipt[];
  /** What the client has in credit, while the invoice owes something and this person may use it. */
  credit?: { available: number } | null;
  /** eTIMS: where the invoice stands with KRA, or the number recorded from KRA's portal. */
  etims?: import('./etims').EtimsOnDocument;
}

export interface Client {
  id: string;
  code: string;
  joinedYear: number;
  name: string;
  country: string;
  kraPin: string | null;
  taxId: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  contactName: string | null;
  paymentTermsDays: number;
  defaultDivision: string | null;
  withholdsIncomeTax: boolean;
  withholdsVat: boolean;
  notes: string | null;
  archived: boolean;
  createdAt: string;
}

export interface ClientSummary extends Client {
  owed: number;
  overdue: number;
  invoiceCount: number;
  lastInvoiceDate: string | null;
}

export interface ClientDetail {
  client: Client;
  invoices: { id: string; number: string; issueDate: string; dueDate: string; status: string; gross: number; outstanding: number; overdue: boolean }[];
  payments?: { /** Their credit used on the invoice: no money came in. */ fromCredit?: boolean; id: string; invoiceId: string; invoiceNumber: string; date: string; channel: string; reference: string | null; amount: number; withheldIncomeTax: number; withheldVat: number }[];
  totals: { invoiced: number; received?: number; withheld?: number; owed: number; overdue: number };
}

export interface CatalogueItem {
  id: string;
  name: string;
  description: string | null;
  unit: string | null;
  unitPrice: number;
  vat: VatCode;
  revenueAccount: string;
  division: string | null;
  active: boolean;
  /** KRA's codes for eTIMS, once set. */
  kra?: import('./etims').KraCodes | null;
  /** Goods (stocked or not) are kept under Stock and sold from this same list. */
  kind?: 'service' | 'stocked' | 'non_stocked';
  sku?: string | null;
}

export interface TrialBalanceRow {
  code: string;
  name: string;
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  contra: boolean;
  opening: number;
  debit: number;
  credit: number;
  closing: number;
  adjustments: number;
  unadjusted: number;
  compare: number | null;
  review: { by: string; at: string; note: string | null; stale: boolean } | null;
  /** A dollar account's own money, beside its KES. */
  foreign?: { currency: string; amount: number };
}

export interface ReportNote {
  tone: 'warning' | 'critical' | 'info';
  account?: string;
  text: string;
  invoices?: { id: string; number: string }[];
}

export interface TrialBalance {
  from: string;
  to: string;
  compare: { from: string; to: string } | null;
  lines: TrialBalanceRow[];
  totals: {
    closingDebit: number; closingCredit: number; openingDebit: number; openingCredit: number; periodDebit: number; periodCredit: number;
    unadjustedDebit: number; unadjustedCredit: number; adjustmentsDebit: number; adjustmentsCredit: number; compareDebit: number | null; compareCredit: number | null;
  };
  balanced: boolean;
  notes: ReportNote[];
  lockedThrough: string | null;
  reviewedCount: number;
  canReview: boolean;
  canLock: boolean;
}

export interface AccountTransactions {
  account: { code: string; name: string; type: string };
  from: string;
  to: string;
  opening: number;
  closing: number;
  transactions: {
    entryId: string; seq: number; date: string; memo: string; entryMemo: string; source: string; adjusting: boolean;
    /** Why the entry's dollars are not at the day's rate. */
    valueReason?: string;
    invoice: { id: string; number: string } | null; client: { code: string; name: string } | null; division: string | null;
    debit: number; credit: number; balance: number;
  }[];
  truncated: boolean;
}

export interface JournalRequest {
  id: string;
  date: string;
  memo: string;
  lines: { account: string; name: string; debit?: number; credit?: number; dimensions?: { division?: string }; foreign?: { currency: string; amount: number } }[];
  /** For one waiting with dollars in it: the day's rate, to read beside the rate its lines imply. */
  dayRate?: { date: string; rate: string; /** Who typed it, when it is more than 5% from the nearest day before or after it. */ typed?: { by: string; at: string; byPreparer: boolean; near: { date: string; rate: string } } } | null;
  /** The reader entered the rate it uses: someone else approves it ('no'), or the owner with a note while nobody else can. */
  rateApproval?: 'no' | 'note';
  /** Approved by the owner alone, who had also entered its rate. */
  oneSigner?: boolean;
  total: number;
  reason: 'control_account' | 'over_limit';
  status: 'pending' | 'approved' | 'rejected';
  preparedBy: string;
  preparedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  note: string | null;
  canDecide: boolean;
}

/** Untraced money one way, with the entries behind it (the first 200). */
export interface UntracedSide { amount: number; compare: number | null; count: number; entries: { date: string; memo: string; source: string; amount: number }[] }

export interface ProfitAndLoss {
  from: string;
  to: string;
  basis: 'accrual' | 'cash';
  division: string | null;
  compare: { from: string; to: string } | null;
  sections: { key: string; label: string; accounts: { code: string; name: string; amount: number; compare: number | null }[]; total: number; compareTotal: number | null }[];
  /** Cash basis only: what is kept out of the result. For the whole company, whatever division is chosen. */
  cash: {
    moneyIn: number;
    /** Money that can't be traced to an income or a cost. `large`: over 1% of the money that came in. */
    untraced: { in: UntracedSide; out: UntracedSide; large: boolean } | null;
    /** A company that has held stock: the result has no cost of goods in it, so it isn't a profit. */
    goods: { costOfGoodsSold: number; paidForStock: number; comparePaid: number | null } | null;
  } | null;
  totals: { revenue: number; grossProfit: number; operatingProfit: number; profitBeforeTax: number; profitAfterTax: number };
  compareTotals: ProfitAndLoss['totals'] | null;
  byDivision: { key: string; revenue: number; directCost: number; margin: number }[];
}

export interface AgedReceivables {
  asOf: string;
  clients: { clientId: string | null; code: string | null; name: string; total: number; buckets: Record<AgeBucket, number>; invoices: { id: string; number: string; dueDate: string; outstanding: number; bucket: AgeBucket }[] }[];
  totals: Record<AgeBucket, number>;
  total: number;
}
export type AgeBucket = 'current' | 'd1_30' | 'd31_60' | 'd61_90' | 'd90plus';

export interface LetterheadInfo {
  id: string;
  version: number;
  sourceName: string | null;
  margins: { first: Margins; next: Margins };
  hasNext: boolean;
  createdAt: string;
  createdBy: string;
}

export interface BrandControl {
  owner: { id?: string; name: string } | null;
  brandManager: { id?: string; name: string } | null;
  canBrand: boolean;
  isOwner: boolean;
}

export interface Member {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface Look {
  primaryColor: string;
  secondaryColor: string;
  inkColor: string;
  neutralColor: string;
  actionSource: 'primary' | 'secondary' | 'ink';
  actionColor: string;
  warmth: number;
  pattern: 'none' | 'dots' | 'image';
  patternStrength: number;
  /** The dots in Axyon's blue (default) or the company's primary colour. */
  patternTone: 'axyon' | 'brand';
  /** How big the dots are and how far apart: the owner's choice (medium and normal to start with). */
  patternDotSize: 'small' | 'medium' | 'large';
  patternSpacing: 'tight' | 'normal' | 'airy';
  hasBackground: boolean;
  backgroundVersion: string | null;
  documentFooter: string | null;
  documentStyle: 'axyon' | 'letterhead';
  hasLogo: boolean;
  logoVersion: string | null;
}

export interface CompanyDetails {
  legalName: string;
  tradingName: string | null;
  kraPin: string | null;
  vatRegistered: boolean;
  address: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  paymentInstructions: string | null;
  reportingFramework: string;
  baseCurrency: string;
}

export interface OpenInvoice {
  id: string;
  number: string;
  client: string;
  dueDate: string;
  outstanding: number;
  daysToDue: number;
  status: string;
}

export interface Attention {
  kind: 'overdue' | 'due_soon' | 'wht_certificates' | 'vat_return' | 'arrivals_to_confirm' | 'bills_due' | 'crm_followups' | 'my_tasks' | 'recurring_drafts'
    | 'quotes_accepted' | 'pay_run_waiting' | 'claims_waiting' | 'claims_to_pay' | 'petty_cash_waiting' | 'leave_waiting' | 'journals_waiting'
    | 'vat_not_registered' | 'roles_review' | 'limit_change_waiting' | 'etims_waiting'
    | 'orders_to_approve' | 'bills_to_match' | 'stock_counts_waiting'
    | 'asset_renewals' | 'asset_disposals_waiting' | 'asset_additions_waiting' | 'depreciation_ready' | 'requests_late'
    | 'settlement_held' | 'payment_disputed' | 'payouts_to_approve' | 'payout_unseen'
    | 'money_in_waiting_approval' | 'money_parked' | 'refunds_to_approve' | 'refunds_to_pay' | 'refund_taken_back';
  tone: 'critical' | 'warning';
  count?: number;
  overdue?: number;
  /** vat_not_registered: repeating invoices, their waiting drafts and open quotes that charge VAT, and assets sold with it (`count`: invoices issued). */
  repeating?: number;
  quotes?: number;
  drafts?: number;
  assets?: number;
  /** requests_late: whether these are the person's own, and the one longest past its target. */
  mine?: boolean;
  request?: { id: string; number: string };
  /** Not sent for crm_followups. */
  amount: number;
  dueDate?: string;
  days?: number;
  month?: string;
  /** pay_run_waiting: the run's pay date. */
  payDate?: string;
  /** etims_waiting: how many of the count failed, and how many reached KRA today. */
  failed?: number;
  sentToday?: number;
  /** payment_disputed: the first answer Paystack is waiting for, when it says. */
  dueAt?: string | null;
  /** roles_review: when the owner last reviewed who can do what, if ever. */
  lastAt?: string | null;
  invoices?: { id: string; number: string; client: string; days: number; outstanding: number }[];
  /** asset_renewals: the first few, soonest first. `days` is negative when overdue, null when due by mileage. */
  renewals?: { assetId: string; tag: string; name: string; what: 'insurance' | 'inspection' | 'service' | 'warranty'; date: string | null; days: number | null; km?: number }[];
}

export interface HomeData {
  today: string;
  company: string;
  canEditSettings: boolean;
  receivables: { total: number; overdue: number; next14: number; later: number; count: number; invoices: OpenInvoice[] } | null;
  attention: Attention[];
  /** This person's own unread notices, newest first, at most ten. */
  forYou: import('./notices').Notice[];
  cash: { today: number; forecast: { date: string; balance: number }[]; basis: string } | null;
  flow: { month: string; quotesWon: number | null; invoiced: number; paid: number; owed: number; overdue: number } | null;
  divisions: { month: string; total: number; rows: { name: string; amount: number; lastMonth: number }[] } | null;
  calendar: { date: string; days: number; title: string; kind: string; amount?: number }[];
  recent: ({ type: string; at: string; subjectId: string } & Record<string, unknown>)[];
  setup: { logo: boolean; kraPin: boolean; firstInvoice: boolean; firstPayment: boolean; team: boolean };
}

export interface SessionInfo {
  id: string;
  current: boolean;
  createdAt: string;
  lastSeenAt: string;
  ip: string | null;
  device: string;
  /** How the session passed two-step sign-in, and when. */
  secondStep: 'totp' | 'recovery_code' | null;
  secondStepAt: string | null;
}

/** The second step of sign-in. Codes come only when that code finished setting up the authenticator. */
export interface MfaVerifyResult {
  next: 'done';
  recoveryCodes?: string[];
  /** Only at sign-in, when there were any: wrong codes entered since this person last signed in. */
  sinceLastSignIn?: SinceLastSignIn;
}

/** Wrong codes (authenticator or recovery) entered for the account since its last sign-in, and the pauses they caused. */
export interface SinceLastSignIn {
  wrongCodes: number;
  pauses: number;
}

/** Sign-in with a recovery code instead of the authenticator. */
export interface RecoverySignInResult {
  next: 'done';
  recoveryCodesLeft: number;
  /** Other sessions ended by this sign-in. */
  signedOutOthers: number;
  sinceLastSignIn?: SinceLastSignIn;
}

/** Moving to a new phone, step 1: the new key, staged until a code from it is confirmed. */
export interface NewPhoneStart {
  secret: string;
  otpauthUri: string;
  expiresAt: string;
  via: 'totp' | 'recovery_code' | 'recent_recovery_sign_in';
}

/** Moving to a new phone, step 2: done. New recovery codes, shown once. */
export interface NewPhoneDone {
  recoveryCodes: string[];
  createdAt: string;
  signedOutOthers: number;
}

/** How many recovery codes are left; never the codes. `total` 0 means none were ever made. */
export interface RecoveryCodeStatus {
  remaining: number;
  total: number;
  createdAt: string | null;
}

/** GET /v1/me/password: when the password was set, and whether a change needs an authenticator code too. */
export interface PasswordStatus {
  setAt: string | null;
  /** This session passed its second step over 10 minutes ago. */
  codeNeeded: boolean;
  /** Seconds until a code is needed (0 once it is). */
  codeFreeForSeconds: number;
}

/** POST /v1/me/password: done. Every other session has ended; this one has a new cookie. */
export interface PasswordChanged {
  signedOutOthers: number;
}

// ------------------------------------------------------- documents, phase 3

export interface TimelineEvent {
  kind: 'issued' | 'shared' | 'viewed' | 'accepted' | 'declined' | 'converted' | 'credited' | 'paid' | 'part_paid' | 'link_revoked' | 'payment_reversed';
  channel: 'email' | 'whatsapp' | 'link' | null;
  detail: Record<string, unknown>;
  at: string;
  by: string | null;
}

export type QuoteStatus = 'open' | 'accepted' | 'declined' | 'converted' | 'expired';

export interface QuoteSummary {
  id: string;
  number: string;
  client: string;
  clientCode: string | null;
  clientId: string;
  issueDate: string;
  expiryDate: string;
  gross: number;
  status: QuoteStatus;
  invoiceId: string | null;
}

export interface QuoteDetail {
  id: string;
  number: string;
  issueDate: string;
  expiryDate: string;
  client: string;
  clientDetails: ClientOnInvoice;
  issuer: InvoiceDetail['issuer'];
  poNumber: string | null;
  notes: string | null;
  lines: InvoiceLine[];
  net: number;
  vat: number;
  gross: number;
  status: QuoteStatus;
  response: { at: string; name: string | null; via: 'client' | 'staff' | null } | null;
  invoice: { id: string; number: string } | null;
  letterhead: LetterheadRef | null;
  timeline: TimelineEvent[];
}

export interface CreditNoteDetail {
  id: string;
  number: string;
  issueDate: string;
  invoice: { id: string; number: string };
  client: string;
  clientDetails: ClientOnInvoice;
  issuer: InvoiceDetail['issuer'];
  reason: string;
  lines: InvoiceLine[];
  net: number;
  vat: number;
  gross: number;
  letterhead: LetterheadRef | null;
  timeline: TimelineEvent[];
  etims?: import('./etims').EtimsOnDocument;
}

export interface LinkInfo {
  token: string;
  createdAt: string;
  expiresAt: string;
  firstViewedAt: string | null;
  lastViewedAt: string | null;
  views: number;
}

export interface PublicDoc {
  type: 'invoice' | 'quote' | 'credit_note';
  number: string;
  issueDate: string;
  dueDate: string;
  expiryDate?: string;
  termsDays?: number | null;
  poNumber: string | null;
  client: ClientOnInvoice | null;
  issuer: InvoiceDetail['issuer'];
  lines: { description: string; detail?: string; quantity?: number; rate?: number; net: number; vat: VatCode }[];
  net: number;
  vat: number;
  gross: number;
  credited?: number;
  paid?: number;
  notes?: string | null;
  reason?: string;
  invoiceNumber?: string | null;
  status: string;
  respondedAt?: string | null;
  respondedName?: string | null;
  letterhead: { id: string; margins: { first: Margins; next: Margins }; hasNext: boolean } | null;
  look: { primaryColor: string; secondaryColor: string; inkColor: string; neutralColor: string; actionSource: 'primary' | 'secondary' | 'ink'; actionColor: string; warmth: number; documentFooter: string | null; hasLogo: boolean } | null;
  expiresAt: string;
}

export interface TeamData {
  members: { id: string; name: string; email: string; role: string; roleId: string; status: string; joined: string; isOwner: boolean; isBrandManager: boolean; isYou: boolean }[];
  invitations: { id: string; email: string; role: string; createdAt: string; expiresAt: string; by: string; /** Sent to an address no longer accepted here: its link doesn't work. */ closed?: boolean }[];
  /** grants: "module:action", for the role's plain-English description (lib/access.ts describeRole). */
  roles: { id: string; name: string; isSystem: boolean; grants: string[] }[];
  canInvite: boolean;
  canManage: boolean;
}

export interface RoleConflict { id: string; level: 'stopped' | 'watch' | 'privileged'; words: string }
export interface RoleRecord {
  id: string;
  name: string;
  isSystem: boolean;
  /** The Owner role: always everything. */
  locked: boolean;
  members: number;
  invited: number;
  grants: string[];
  conflicts: RoleConflict[];
  /** A standard role the owner has changed from the recommended setting. */
  changed: boolean;
}
export interface RolesData {
  roles: RoleRecord[];
  editable: Record<string, string[]>;
  /** A grant that opens nothing without another, from a different area. */
  grantNeeds: Record<string, string>;
  conflictRules: (RoleConflict & { needs: string[] })[];
  lastReview: { at: string; by: string } | null;
  reviewEveryDays: number;
}

export interface LimitChange {
  id: string; key: string; from: number; to: number; reason: string; status: 'pending' | 'applied' | 'declined' | 'withdrawn';
  soleSigner: boolean; proposedBy: string; proposedAt: string; decidedBy: string | null; decidedAt: string | null; note: string | null;
  mine: boolean; canDecide: boolean; canWithdraw: boolean;
}
export interface LimitsData {
  limits: { key: string; amount: number; recommended: number }[];
  pending: LimitChange[];
  history: LimitChange[];
  canPropose: boolean;
  canCosign: boolean;
}

export interface BalanceSheetData {
  asOf: string;
  assets: BsGroup[];
  liabilities: BsGroup[];
  equity: BsGroup[];
  totals: { assets: number; liabilities: number; equity: number };
  balanced: boolean;
}
export interface BsGroup { line: string; total: number; accounts: { code: string; name: string; amount: number; foreign?: { currency: string; amount: number } }[] }

export interface VatSummaryData {
  from: string;
  to: string;
  months: { month: string; standard: number; reduced: number; zero: number; exempt: number; outputVat: number; inputVat: number; withheld: number; payable: number; dueDate: string }[];
  totals: { outputVat: number; inputVat: number; withheld: number; payable: number };
}

export interface WhtData {
  items: { receiptId: string; date: string; amount: number; invoice: { id: string; number: string }; client: string; clientCode: string | null; certificate: { number: string; date: string } | null }[];
  pendingTotal: number;
  pendingCount: number;
  canRecord: boolean;
}

/** One live figure per report for the Reports page. A field is missing when the person cannot open that report. */
export interface ReportGlimpse {
  asOf: string;
  /** Profit after tax this month so far, accrual basis. Negative is a loss. */
  profit?: { from: string; to: string; amount: number };
  cash?: { amount: number };
  overdue?: { amount: number; invoices: number };
  /** The next VAT return. Negative payable is a credit carried forward. `soFar` while its month is not over. */
  vat?: { month: string; dueDate: string; payable: number; soFar?: boolean };
  withholding?: { count: number; amount: number };
  netAssets?: { amount: number };
  /** Difference is debits less credits. */
  trialBalance?: { balanced: boolean; difference: number };
  journals?: { waiting: number };
}

// --------------------------------------------------------------- money out

export interface Supplier {
  id: string;
  code: string;
  name: string;
  country: string;
  kraPin: string | null;
  taxId: string | null;
  email: string | null;
  phone: string | null;
  contactName: string | null;
  resident: boolean;
  whtCategory: 'none' | 'professional' | 'management' | 'training';
  defaultAccount: string | null;
  paymentTermsDays: number;
  notes: string | null;
  archived: boolean;
}
/** `owed` is what will be paid to the supplier, after withholding tax; `owedGross` is before it. */
export interface SupplierSummary extends Supplier { owed: number; owedGross: number; billedThisYear: number; bills: number }

export interface BillSummary {
  id: string;
  number: string;
  supplier: string;
  supplierCode: string;
  supplierId: string;
  supplierReference: string | null;
  billDate: string;
  dueDate: string;
  net: number;
  vat: number;
  gross: number;
  wht: number;
  status: 'unpaid' | 'paid';
  overdue: boolean;
  flagged: boolean;
}
export interface BillDetail extends BillSummary {
  /** Paying needs payment approval, and never on a bill you recorded (the owner excepted). */
  canPay: boolean;
  recordedByYou: boolean;
  supplierDetails: { id: string; code: string; name: string; kraPin: string | null; country: string; resident: boolean };
  etimsInvoiceNumber: string | null;
  etimsExclusion: string | null;
  lines: { description: string; net: number; vat: VatCode; expenseAccount: string; accountName: string; dimensions: { division?: string } }[];
  vatClaimed: boolean;
  whtCategory: Supplier['whtCategory'];
  toPay: number;
  flags: { code: string; message: string; amount?: number }[];
  notes: string | null;
  payment: { id: string; date: string; channel: 'bank' | 'mpesa'; reference: string | null; amount: number; wht: number; by: string } | null;
  /** A bill made from a purchase order: whether it matches what was ordered and received. */
  matchStatus?: 'matched' | 'needs_approval' | 'approved' | null;
  purchaseOrder?: { id: string; number: string } | null;
  matchFlags?: { code: string; line: number; message: string }[];
  matchNote?: string | null;
  matchApprovedBy?: string | null;
  canApproveMatch?: boolean;
  /** Approved by the owner alone, as the only person who could. */
  matchSoleSigner?: boolean;
  /** Approving it would be the owner's signature alone (nobody else can): a note is required. */
  matchApprovalAlone?: boolean;
}
/** Withholding tax kept back from suppliers, due to KRA on one date (five working days after the payments). */
export interface WhtDue { dueDate: string; amount: number; payments: number; paidOn: string[] }
/** Amounts owed are after withholding tax: what will be paid to suppliers. */
export interface SpendSummary {
  owed: number;
  owedGross: number;
  overdue: number;
  dueThisWeek: number;
  unpaid: number;
  whtUpcoming: WhtDue[];
  /** Withholding tax whose date to KRA has passed (last two weeks, or entered late). Not known to be paid. */
  whtPast: WhtDue[];
  whtThisMonth: number;
}
export interface ChartAccount { code: string; name: string; type: string; control: boolean; contra: boolean }

// ------------------------------------------------------- bringing data in

export type ImportKind = 'clients' | 'invoices' | 'opening_balances' | 'numbering';

/** One row of a checked file: what will happen to it, or the problem to fix first. */
export interface ImportRow {
  line: number;
  status: 'add' | 'skip' | 'error';
  values: Record<string, string | number | null>;
  message: string | null;
}

/** POST …/imports/:kind/preview. Nothing has been written. */
export interface ImportPreview {
  kind: ImportKind;
  fileHash: string;
  rows: ImportRow[];
  counts: { add: number; skip: number; error: number };
  problems: string[];
  notes: string[];
  totals: Record<string, number>;
  canConfirm: boolean;
}

export interface ImportStatus {
  batches: { id: string; kind: ImportKind; at: string; by: string; rows: number; added: number; skipped: number; openingDate: string | null; reversedAt: string | null }[];
  opening: { batchId: string; openingDate: string; at: string; by: string } | null;
  importedInvoices: { count: number; total: number };
  numbers: { document: 'invoice' | 'quote' | 'credit_note'; year: number; next: string }[];
  lockedThrough: string | null;
  can: Record<ImportKind, boolean>;
}

// ------------------------------------------------- recurring invoices, month end

export interface RecurringSchedule {
  id: string;
  clientId: string;
  client: string;
  frequency: 'monthly' | 'quarterly' | 'yearly';
  dayOfMonth: number | null;
  lastDay: boolean;
  startDate: string;
  endDate: string | null;
  times: number | null;
  nextDate: string | null;
  made: number;
  status: 'active' | 'paused' | 'ended';
  /** Drafts made and waiting to be checked. */
  ready: number;
  termsDays: number;
  poNumber: string | null;
  notes: string | null;
  lines: InvoiceLine[];
  net: number;
  vat: number;
  gross: number;
  fromInvoiceId: string | null;
  createdBy: string | null;
  createdAt: string;
  /** It charges VAT and the company isn't registered: no draft is made until that changes. */
  waitsForVat: boolean;
  history?: { id: string; date: string; status: 'ready' | 'issued' | 'skipped'; invoiceId: string | null; invoiceNumber: string | null; madeAt: string; decidedBy: string | null; decidedAt: string | null }[];
}

export interface RecurringDraft {
  id: string;
  scheduleId: string;
  date: string;
  clientId: string;
  client: string;
  frequency: RecurringSchedule['frequency'];
  lines: InvoiceLine[];
  termsDays: number;
  poNumber: string | null;
  notes: string | null;
  status: 'ready' | 'issued' | 'skipped';
  invoiceId: string | null;
  net: number;
  vat: number;
  gross: number;
  /** Made with VAT, and the company isn't registered now. */
  waitsForVat: boolean;
}

export type MonthEndStepKey = 'unpaid_invoices' | 'bills_entered' | 'bank_mpesa' | 'petty_cash' | 'payroll' | 'journals' | 'vat' | 'withholding';

export interface MonthEndStep {
  key: MonthEndStepKey;
  state: 'done' | 'skipped' | 'open';
  /** Done by the books themselves (nothing left waiting). */
  auto: boolean;
  live: Record<string, unknown> | null;
  by: string | null;
  at: string | null;
  note: string | null;
  figures: { bank?: number; mpesa?: number } | null;
}

export interface MonthEnd {
  month: string;
  from: string;
  to: string;
  today: string;
  closed: boolean;
  lockedThrough: string | null;
  monthOver: boolean;
  open: number;
  steps: MonthEndStep[];
  canTick: boolean;
  canClose: boolean;
  canReopen: boolean;
  /** Clients' credit now: account 2025 against the credits themselves. Null when this person may not see payments. */
  credit: { books: number; credits: number; agree: boolean; clients: string[] } | null;
}
