import { ACCOUNTS } from './chart/kenya-services.js';
import { LedgerError } from './errors.js';
import { applyRate, assertMinor, sum, type Minor } from './money.js';
import { rulesFor, vatRate, type RulePack, type VatCode } from './rules/kenya.js';
import type { Dimensions, EntryInput, ForeignAmount, LineInput } from './types.js';

/* ------------------------------------------------------------------ Sales */

export interface InvoiceLine {
  description: string;
  /** Amount before VAT. */
  net: Minor;
  vat: VatCode;
  revenueAccount: string;
  dimensions?: Dimensions;
}

export interface Invoice {
  id: string;
  number: string;
  date: string;
  client: string;
  lines: InvoiceLine[];
  preparedBy: string;
  /** A document in dollars (part FX-2): what the client owes in them. Everything else here is shillings. */
  foreign?: ForeignAmount;
}

export interface DocumentTotals {
  net: Minor;
  vat: Minor;
  gross: Minor;
}

export function invoiceTotals(invoice: Invoice, pack: RulePack = rulesFor(invoice.date)): DocumentTotals {
  if (invoice.lines.length === 0) throw new LedgerError('INVALID_DOCUMENT', 'An invoice needs at least one line');
  let net = 0;
  let vat = 0;
  for (const line of invoice.lines) {
    assertMinor(line.net, `${line.description} amount`);
    net += line.net;
    vat += applyRate(line.net, vatRate(pack, line.vat));
  }
  return { net, vat, gross: net + vat };
}

/** Issuing an invoice: Dr receivables (gross), Cr revenue per line (net), Cr output VAT. */
export function invoiceEntry(invoice: Invoice, pack: RulePack = rulesFor(invoice.date)): EntryInput {
  const totals = invoiceTotals(invoice, pack);
  const lines: LineInput[] = [
    { account: ACCOUNTS.receivables, debit: totals.gross, dimensions: { client: invoice.client }, ...(invoice.foreign ? { fx: invoice.foreign } : {}) },
    ...invoice.lines.map((l) => ({
      account: l.revenueAccount,
      credit: l.net,
      dimensions: { client: invoice.client, ...(l.dimensions ?? {}) },
      memo: l.description,
    })),
  ];
  if (totals.vat > 0) lines.push({ account: ACCOUNTS.outputVat, credit: totals.vat, dimensions: { client: invoice.client } });
  return {
    date: invoice.date,
    memo: `Invoice ${invoice.number}`,
    lines: lines.filter((l) => (l.credit ?? l.debit ?? 0) > 0),
    source: { type: 'invoice', id: invoice.id },
    preparedBy: invoice.preparedBy,
  };
}

export type ReceiptMatch =
  | { kind: 'full'; withheldIncomeTax: 0; withheldVat: 0 }
  | { kind: 'full_less_wht'; withheldIncomeTax: Minor; withheldVat: 0 }
  | { kind: 'full_less_wht_and_whvat'; withheldIncomeTax: Minor; withheldVat: Minor }
  | { kind: 'full_less_whvat'; withheldIncomeTax: 0; withheldVat: Minor }
  | { kind: 'partial'; withheldIncomeTax: 0; withheldVat: 0 }
  | { kind: 'overpayment'; withheldIncomeTax: 0; withheldVat: 0 };

/**
 * Explain a payment against an invoice. Clients often pay the gross amount less 5% withholding
 * income tax (on the amount before VAT) and, for appointed agents, less 2% withholding VAT.
 * Those deductions are tax credits for the seller, not money still owed.
 */
/** A credit note's line. `vatMinor` only where the rate would take back more than the invoice's line has left (rounding, over several notes). */
export type CreditLine = Invoice['lines'][number] & { vatMinor?: Minor };

/** The VAT a credit note's line takes back. */
export const creditedVat = (l: Pick<CreditLine, 'net' | 'vat' | 'vatMinor'>, pack: RulePack): Minor => l.vatMinor ?? applyRate(l.net, vatRate(pack, l.vat));

/**
 * A credit note against an invoice: the mirror of the invoice entry. Revenue and output VAT come
 * back, and what the client owes goes down. Dr revenue (per line), Dr output VAT, Cr receivables.
 */
export function creditNoteEntry(note: { id: string; number: string; date: string; client: string; invoiceId: string; lines: CreditLine[]; preparedBy: string; foreign?: ForeignAmount }, pack: RulePack = rulesFor(note.date)): EntryInput {
  if (note.lines.length === 0) throw new LedgerError('INVALID_DOCUMENT', 'A credit note needs at least one line');
  const net = sum(note.lines.map((l) => l.net));
  const vat = sum(note.lines.map((l) => creditedVat(l, pack)));
  const totals = { net, vat, gross: net + vat };
  const lines: LineInput[] = [
    ...note.lines.map((l) => ({
      account: l.revenueAccount,
      debit: l.net,
      dimensions: { client: note.client, ...(l.dimensions ?? {}) },
      memo: l.description,
    })),
    { account: ACCOUNTS.receivables, credit: totals.gross, dimensions: { client: note.client }, ...(note.foreign ? { fx: note.foreign } : {}) },
  ];
  if (totals.vat > 0) lines.push({ account: ACCOUNTS.outputVat, debit: totals.vat, dimensions: { client: note.client } });
  return {
    date: note.date,
    memo: `Credit note ${note.number}`,
    lines: lines.filter((l) => (l.credit ?? l.debit ?? 0) > 0),
    source: { type: 'credit_note', id: note.id, documentId: note.invoiceId },
    preparedBy: note.preparedBy,
  };
}

export function matchReceipt(
  amount: Minor,
  invoice: Invoice,
  options: { whtRate?: number; outstanding?: Minor } = {},
): ReceiptMatch {
  const pack = rulesFor(invoice.date);
  const totals = invoiceTotals(invoice, pack);
  return matchPayment(amount, { date: invoice.date, net: totals.net, vat: totals.vat, outstanding: options.outstanding ?? totals.gross }, options);
}

/**
 * The same rule as matchReceipt, from an invoice's totals rather than its lines: what the screens
 * hold for an unpaid invoice (its date, amount before VAT, VAT and what is still owed). The
 * payment sheet uses it to say what will happen before anything is saved, and Money in uses it to
 * find the invoices a payment could be for.
 */
export function matchPayment(
  amount: Minor,
  invoice: { date: string; net: Minor; vat: Minor; outstanding: Minor },
  options: { whtRate?: number } = {},
): ReceiptMatch {
  assertMinor(amount);
  const pack = rulesFor(invoice.date);
  const gross = invoice.net + invoice.vat;
  const outstanding = invoice.outstanding;
  const wht = applyRate(invoice.net, options.whtRate ?? pack.withholdingIncomeTax.professionalResident);
  const whvat = invoice.vat > 0 ? applyRate(invoice.net, pack.withholdingVat) : 0;
  const tolerance = 100; // KES 1 for rounding by the payer

  const near = (target: Minor) => Math.abs(amount - target) <= tolerance;
  if (outstanding !== gross) {
    if (near(outstanding)) return { kind: 'full', withheldIncomeTax: 0, withheldVat: 0 };
    return amount > outstanding
      ? { kind: 'overpayment', withheldIncomeTax: 0, withheldVat: 0 }
      : { kind: 'partial', withheldIncomeTax: 0, withheldVat: 0 };
  }
  if (near(gross)) return { kind: 'full', withheldIncomeTax: 0, withheldVat: 0 };
  if (near(gross - wht)) return { kind: 'full_less_wht', withheldIncomeTax: wht, withheldVat: 0 };
  if (whvat && near(gross - wht - whvat)) {
    return { kind: 'full_less_wht_and_whvat', withheldIncomeTax: wht, withheldVat: whvat };
  }
  if (whvat && near(gross - whvat)) return { kind: 'full_less_whvat', withheldIncomeTax: 0, withheldVat: whvat };
  if (amount > gross) return { kind: 'overpayment', withheldIncomeTax: 0, withheldVat: 0 };
  return { kind: 'partial', withheldIncomeTax: 0, withheldVat: 0 };
}

export type Channel = 'bank' | 'mpesa' | 'paystack' | 'wise';

const CHANNEL_ACCOUNT: Record<Channel, string> = {
  bank: ACCOUNTS.bankKes,
  mpesa: ACCOUNTS.mpesa,
  paystack: ACCOUNTS.paystackClearing,
  wise: ACCOUNTS.wise,
};

export interface Receipt {
  id: string;
  date: string;
  channel: Channel;
  /** Money actually received (for Paystack: the gross the customer paid, before fees). */
  amount: Minor;
  /** Part of the amount beyond what the invoice still owed: held as the client's credit. */
  excess?: Minor;
  /**
   * The ledger account of the money account it arrived in, when that is not the channel's standard
   * one (a company's second bank account). The API takes it from its own records, never from a request.
   */
  cashAccount?: string;
  preparedBy: string;
}

/**
 * Receiving a payment. Withheld taxes found by matchReceipt settle the rest of the invoice:
 * Dr cash/clearing, Dr WHT recoverable (certificate pending), Dr VAT withheld by agents, Cr receivables.
 */
export function receiptEntry(receipt: Receipt, invoice: Invoice, match: ReceiptMatch = matchReceipt(receipt.amount, invoice)): EntryInput {
  const excess = receipt.excess ?? 0;
  if (excess < 0 || excess > receipt.amount) throw new LedgerError('INVALID_AMOUNT', 'The excess must be part of the amount received');
  const settled = receipt.amount - excess + match.withheldIncomeTax + match.withheldVat;
  const client = { client: invoice.client };
  const lines: LineInput[] = [{ account: receipt.cashAccount ?? CHANNEL_ACCOUNT[receipt.channel], debit: receipt.amount, dimensions: client }];
  if (match.withheldIncomeTax > 0) {
    lines.push({ account: ACCOUNTS.whtRecoverablePending, debit: match.withheldIncomeTax, dimensions: client, memo: 'Withholding tax certificate to collect' });
  }
  if (match.withheldVat > 0) {
    lines.push({ account: ACCOUNTS.vatWithheldByAgents, debit: match.withheldVat, dimensions: client });
  }
  if (settled > 0) lines.push({ account: ACCOUNTS.receivables, credit: settled, dimensions: client });
  if (excess > 0) lines.push({ account: ACCOUNTS.clientCredits, credit: excess, dimensions: client, memo: `Paid beyond what ${invoice.number} owed` });
  return {
    date: receipt.date,
    memo: `Payment for invoice ${invoice.number}`,
    lines,
    source: { type: 'receipt', id: receipt.id, documentId: invoice.id },
    preparedBy: receipt.preparedBy,
  };
}

/** When the client's withholding certificate arrives, move the credit from pending to received. */
export function whtCertificateEntry(args: { id: string; date: string; amount: Minor; client: string; preparedBy: string }): EntryInput {
  return {
    date: args.date,
    memo: `Withholding tax certificate received from ${args.client}`,
    lines: [
      { account: ACCOUNTS.whtRecoverableReceived, debit: args.amount, dimensions: { client: args.client } },
      { account: ACCOUNTS.whtRecoverablePending, credit: args.amount, dimensions: { client: args.client } },
    ],
    source: { type: 'journal', id: args.id },
    preparedBy: args.preparedBy,
    approvedBy: 'system:certificate-match',
  };
}

/**
 * A Paystack payout: the full sales were recorded in the clearing account when paid; the payout
 * clears it. Dr bank (net), Dr payment processing fees, Cr Paystack clearing (gross).
 */
export function paystackSettlementEntry(args: {
  id: string;
  date: string;
  gross: Minor;
  fee: Minor;
  net: Minor;
  preparedBy: string;
  /** The ledger account of the bank or M-Pesa account Paystack pays into. Left out: the standard bank account. */
  payoutAccount?: string;
  /** Paystack's own number for the payout, for the memo. Left out: `id`. */
  reference?: string;
}): EntryInput {
  assertMinor(args.gross);
  assertMinor(args.fee);
  assertMinor(args.net);
  if (args.gross !== args.net + args.fee) {
    throw new LedgerError('SETTLEMENT_MISMATCH', `Payout ${args.net} plus fee ${args.fee} does not equal gross ${args.gross}`);
  }
  return {
    date: args.date,
    memo: `Paystack settlement ${args.reference ?? args.id}`,
    lines: [
      { account: args.payoutAccount ?? ACCOUNTS.bankKes, debit: args.net },
      { account: ACCOUNTS.paymentProcessingFees, debit: args.fee, memo: 'Paystack fees' },
      { account: ACCOUNTS.paystackClearing, credit: args.gross },
    ].filter((l) => (l.debit ?? l.credit ?? 0) > 0),
    source: { type: 'settlement', id: args.id },
    preparedBy: args.preparedBy,
  };
}

/* -------------------------------------------------------------- Purchases */

export interface BillLine {
  description: string;
  net: Minor;
  vat: VatCode;
  expenseAccount: string;
  dimensions?: Dimensions;
}

export type WhtCategory = 'none' | 'professional' | 'management' | 'training';

export interface Bill {
  id: string;
  date: string;
  supplier: string;
  supplierPin?: string;
  etimsInvoiceNumber?: string;
  /** A documented legal reason this purchase has no eTIMS invoice (e.g. imported service). */
  etimsExclusion?: string;
  supplierResident: boolean;
  wht: WhtCategory;
  lines: BillLine[];
  preparedBy: string;
  /** False for a company that isn't registered for VAT: the VAT stays in the cost. Left out, it is claimed where the papers allow it. */
  claimsVat?: boolean;
}

export type BillFlag =
  | { code: 'ETIMS_MISSING'; message: string }
  | { code: 'PIN_MISSING'; message: string }
  | { code: 'INPUT_VAT_NOT_CLAIMED'; message: string; amount: Minor };

export function billTotals(bill: Bill, pack: RulePack = rulesFor(bill.date)): DocumentTotals {
  if (bill.lines.length === 0) throw new LedgerError('INVALID_DOCUMENT', 'A bill needs at least one line');
  const net = sum(bill.lines.map((l) => l.net));
  const vat = sum(bill.lines.map((l) => applyRate(l.net, vatRate(pack, l.vat))));
  return { net, vat, gross: net + vat };
}

/** Compliance checks KRA's iTax will apply: expenses without an eTIMS invoice are disallowed. */
export function checkBill(bill: Bill): BillFlag[] {
  const flags: BillFlag[] = [];
  if (bill.etimsExclusion) return flags;
  if (!bill.supplierPin) flags.push({ code: 'PIN_MISSING', message: `${bill.supplier}: no supplier KRA PIN` });
  if (!bill.etimsInvoiceNumber) {
    flags.push({ code: 'ETIMS_MISSING', message: `${bill.supplier}: no eTIMS invoice number, so this expense may be disallowed for income tax` });
  }
  return flags;
}

/**
 * Recording a bill. Input VAT is only claimed when the bill is eTIMS-valid; otherwise the VAT is
 * part of the cost and flagged. Dr expense, Dr input VAT, Cr payables (gross).
 */
export function billEntry(bill: Bill, pack: RulePack = rulesFor(bill.date)): { entry: EntryInput; flags: BillFlag[] } {
  const totals = billTotals(bill, pack);
  const flags = checkBill(bill);
  const registered = bill.claimsVat !== false;
  const vatClaimable = registered && !flags.some((f) => f.code === 'ETIMS_MISSING' || f.code === 'PIN_MISSING');
  const lines: LineInput[] = bill.lines.map((l) => {
    const lineVat = applyRate(l.net, vatRate(pack, l.vat));
    return {
      account: l.expenseAccount,
      debit: vatClaimable ? l.net : l.net + lineVat,
      ...(l.dimensions ? { dimensions: l.dimensions } : {}),
      memo: l.description,
    };
  });
  if (totals.vat > 0) {
    if (vatClaimable) {
      lines.push({ account: ACCOUNTS.inputVat, debit: totals.vat });
    } else if (registered) {
      flags.push({ code: 'INPUT_VAT_NOT_CLAIMED', message: 'Input VAT left in the cost until a valid eTIMS invoice is attached', amount: totals.vat });
    }
  }
  lines.push({ account: ACCOUNTS.payables, credit: totals.gross });

  return {
    entry: {
      date: bill.date,
      memo: `Bill from ${bill.supplier}`,
      lines: lines.filter((l) => (l.debit ?? l.credit ?? 0) > 0),
      source: { type: 'bill', id: bill.id },
      preparedBy: bill.preparedBy,
    },
    flags,
  };
}

export function withholdingOnBill(bill: Bill, pack: RulePack = rulesFor(bill.date)): Minor {
  if (bill.wht === 'none') return 0;
  const { net } = billTotals(bill, pack);
  const w = pack.withholdingIncomeTax;
  if (!bill.supplierResident) return applyRate(net, w.professionalNonResident);
  const rate = bill.wht === 'management' ? w.managementResident : bill.wht === 'training' ? w.trainingResident : w.professionalResident;
  return applyRate(net, rate);
}

/**
 * Paying a bill: withholding income tax is deducted from the payment and owed to KRA.
 * Dr payables (gross), Cr bank (gross less WHT), Cr WHT payable.
 */
export function billPaymentEntry(bill: Bill, payment: { id: string; date: string; from?: Channel; preparedBy: string; approvedBy?: string }): EntryInput {
  const pack = rulesFor(bill.date);
  const { gross } = billTotals(bill, pack);
  const wht = withholdingOnBill(bill, pack);
  const lines: LineInput[] = [
    { account: ACCOUNTS.payables, debit: gross },
    { account: CHANNEL_ACCOUNT[payment.from ?? 'bank'], credit: gross - wht },
  ];
  if (wht > 0) lines.push({ account: ACCOUNTS.whtPayable, credit: wht, memo: `Withholding tax on ${bill.supplier}` });
  return {
    date: payment.date,
    memo: `Payment to ${bill.supplier}`,
    lines,
    source: { type: 'bill_payment', id: payment.id, documentId: bill.id },
    preparedBy: payment.preparedBy,
    ...(payment.approvedBy ? { approvedBy: payment.approvedBy } : {}),
  };
}
