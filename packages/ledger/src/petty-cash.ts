import { ACCOUNTS } from './chart/kenya-services.js';
import { LedgerError } from './errors.js';
import { assertMinor, sum, type Minor } from './money.js';
import { rulesFor, type RulePack } from './rules/kenya.js';
import type { EntryInput, LineInput } from './types.js';

// Petty cash and staff expense claims. Every box posts to the one petty cash account (1030); each
// box keeps its own running record in Axyon, and the boxes together equal 1030.

export type CashSource = 'bank' | 'mpesa' | 'petty_cash';

const FROM: Record<CashSource, string> = {
  bank: ACCOUNTS.bankKes,
  mpesa: ACCOUNTS.mpesa,
  petty_cash: ACCOUNTS.pettyCash,
};

/**
 * The most VAT a cash amount can hold: the standard-rate share of a VAT-inclusive total, rounded up
 * to the cent (KES 116.00 holds at most KES 16.00).
 */
export function maxVatIn(amount: Minor, pack: RulePack): Minor {
  assertMinor(amount);
  const rate = pack.vat.standard;
  return Math.ceil((amount * rate) / (10_000 + rate));
}

export interface PettyCashVoucher {
  id: string;
  number: string;
  date: string;
  box: string;
  payee: string;
  description: string;
  expenseAccount: string;
  /** Cash paid out, VAT included. */
  amount: Minor;
  /** Input VAT inside the amount. Only with an eTIMS invoice number and the supplier's KRA PIN. */
  vat: Minor;
  etimsInvoiceNumber?: string;
  supplierPin?: string;
  preparedBy: string;
  approvedBy?: string;
}

/**
 * Paying out of a petty cash box: Dr expense (amount less VAT), Dr input VAT, Cr petty cash.
 * VAT is claimed only with an eTIMS invoice number and the supplier's PIN, as for bills.
 */
export function pettyCashVoucherEntry(v: PettyCashVoucher, pack: RulePack = rulesFor(v.date)): EntryInput {
  assertMinor(v.amount, 'amount');
  assertMinor(v.vat, 'VAT');
  if (v.amount <= 0) throw new LedgerError('INVALID_AMOUNT', 'A voucher pays out more than nothing');
  if (v.vat < 0 || v.vat >= v.amount) throw new LedgerError('INVALID_VAT', 'VAT is part of the amount paid');
  if (v.vat > 0 && (!v.etimsInvoiceNumber || !v.supplierPin)) {
    throw new LedgerError('VAT_NEEDS_ETIMS', 'VAT can be claimed only with the eTIMS invoice number and the supplier’s KRA PIN');
  }
  if (v.vat > maxVatIn(v.amount, pack)) throw new LedgerError('INVALID_VAT', 'The VAT is more than the amount can hold at the standard rate');
  const lines: LineInput[] = [
    { account: v.expenseAccount, debit: v.amount - v.vat, memo: `${v.payee}: ${v.description}`.slice(0, 300) },
    ...(v.vat > 0 ? [{ account: ACCOUNTS.inputVat, debit: v.vat, memo: `eTIMS ${v.etimsInvoiceNumber}` }] : []),
    { account: ACCOUNTS.pettyCash, credit: v.amount, memo: v.box },
  ];
  return {
    date: v.date,
    memo: `Petty cash ${v.number}: ${v.payee}`.slice(0, 300),
    lines,
    source: { type: 'petty_cash', id: v.id },
    preparedBy: v.preparedBy,
    ...(v.approvedBy ? { approvedBy: v.approvedBy } : {}),
  };
}

/** Topping up a box from the bank or M-Pesa: Dr petty cash, Cr bank or M-Pesa. A transfer. */
export function pettyCashTopUpEntry(t: { id: string; date: string; box: string; from: 'bank' | 'mpesa'; amount: Minor; preparedBy: string }): EntryInput {
  assertMinor(t.amount, 'amount');
  if (t.amount <= 0) throw new LedgerError('INVALID_AMOUNT', 'A top-up must be more than nothing');
  if (t.from !== 'bank' && t.from !== 'mpesa') throw new LedgerError('INVALID_SOURCE', 'Top up from the bank or M-Pesa');
  return {
    date: t.date,
    memo: `Top-up of ${t.box}`.slice(0, 300),
    lines: [
      { account: ACCOUNTS.pettyCash, debit: t.amount, memo: t.box },
      { account: FROM[t.from], credit: t.amount },
    ],
    source: { type: 'transfer', id: t.id },
    preparedBy: t.preparedBy,
  };
}

/**
 * Booking what a cash count found against the books. Short: Dr cash over and short, Cr petty cash.
 * Over: Dr petty cash, Cr cash over and short.
 */
export function cashCountEntry(c: { id: string; date: string; box: string; difference: Minor; reason: string; preparedBy: string; approvedBy?: string }): EntryInput {
  assertMinor(c.difference, 'difference');
  if (c.difference === 0) throw new LedgerError('NOTHING_TO_BOOK', 'The count matches the books');
  const amount = Math.abs(c.difference);
  const memo = `${c.difference < 0 ? 'Short' : 'Over'} at count of ${c.box}: ${c.reason}`.slice(0, 300);
  const cash: LineInput = c.difference < 0 ? { account: ACCOUNTS.pettyCash, credit: amount, memo: c.box } : { account: ACCOUNTS.pettyCash, debit: amount, memo: c.box };
  const diff: LineInput = c.difference < 0 ? { account: ACCOUNTS.cashOverShort, debit: amount, memo } : { account: ACCOUNTS.cashOverShort, credit: amount, memo };
  return {
    date: c.date,
    memo,
    lines: c.difference < 0 ? [diff, cash] : [cash, diff],
    source: { type: 'petty_cash', id: c.id },
    preparedBy: c.preparedBy,
    ...(c.approvedBy ? { approvedBy: c.approvedBy } : {}),
  };
}

export interface ExpenseClaimLine {
  description: string;
  account: string;
  amount: Minor;
}

/**
 * Paying a staff member's approved claim: the expenses and the payment in one entry.
 * Dr each expense, Cr bank, M-Pesa or petty cash. Tagged with the person.
 */
export function expenseClaimPaymentEntry(p: {
  id: string;
  number: string;
  date: string;
  claimant: string;
  from: CashSource;
  lines: ExpenseClaimLine[];
  preparedBy: string;
  approvedBy?: string;
}): EntryInput {
  if (!FROM[p.from]) throw new LedgerError('INVALID_SOURCE', 'Pay from the bank, M-Pesa or petty cash');
  if (p.lines.length === 0) throw new LedgerError('INVALID_DOCUMENT', 'A claim needs at least one line');
  for (const l of p.lines) {
    assertMinor(l.amount, 'amount');
    if (l.amount <= 0) throw new LedgerError('INVALID_AMOUNT', 'Each line must be more than nothing');
  }
  const total = sum(p.lines.map((l) => l.amount));
  const person = { person: p.claimant };
  return {
    date: p.date,
    memo: `Expense claim ${p.number}: ${p.claimant}`.slice(0, 300),
    lines: [
      ...p.lines.map((l) => ({ account: l.account, debit: l.amount, dimensions: person, memo: l.description.slice(0, 300) })),
      { account: FROM[p.from], credit: total, dimensions: person },
    ],
    source: { type: 'expense_claim', id: p.id },
    preparedBy: p.preparedBy,
    ...(p.approvedBy ? { approvedBy: p.approvedBy } : {}),
  };
}
