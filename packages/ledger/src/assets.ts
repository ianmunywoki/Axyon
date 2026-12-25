import { ACCOUNTS } from './chart/kenya-services.js';
import { LedgerError } from './errors.js';
import { applyRate, assertMinor, type Minor } from './money.js';
import { rulesFor, vatRate, type RulePack, type VatCode } from './rules/kenya.js';
import type { EntryInput, LineInput } from './types.js';

// Fixed assets: depreciation by month, and the postings for capitalising, bringing in, depreciating
// and disposing of an asset. Pure functions; the API stores what they return.
//
// The convention (IFRS for SMEs s.17 leaves the pattern to the entity; recorded in docs/DECISIONS.md):
//   * depreciation is charged by whole months: a full month in the month an asset is acquired,
//     whatever the day, and none in the month it is sold or written off;
//   * straight line spreads cost less residual value evenly over the useful life in months, each
//     month taking what is left over the months left, so the last month lands exactly on the residual;
//   * reducing balance charges a twelfth of the annual rate on the book value at the start of each month;
//   * a change of life or rate applies from the next month on (a change in estimate, never restated).

export type DepreciationMethod = 'straight_line' | 'reducing_balance';

const YM = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** 'YYYY-MM' as a count of months, so months can be compared and added. */
export function monthIndex(month: string): number {
  const m = YM.exec(month);
  if (!m) throw new LedgerError('INVALID_DATE', `A month is written YYYY-MM, got "${month}"`);
  return Number(m[1]) * 12 + Number(m[2]) - 1;
}

export function monthAt(index: number): string {
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

export const monthOf = (date: string): string => date.slice(0, 7);
export const addMonths = (month: string, n: number): string => monthAt(monthIndex(month) + n);

/** The last day of a month, as YYYY-MM-DD. */
export function monthEnd(month: string): string {
  const i = monthIndex(month) + 1;
  return new Date(Date.UTC(Math.floor(i / 12), i % 12, 0)).toISOString().slice(0, 10);
}

export interface DepreciableAsset {
  cost: Minor;
  /** What the asset is expected to fetch at the end of its life. Never depreciated. */
  residual: Minor;
  method: DepreciationMethod;
  /** Straight line: the useful life in months, counted from the month of acquisition. */
  lifeMonths?: number | null;
  /** Reducing balance: the yearly rate in basis points (2500 = 25%). */
  rateBp?: number | null;
  /** The month of acquisition: depreciation starts here, for the whole month. */
  firstMonth: string;
}

function assertAsset(a: DepreciableAsset): void {
  assertMinor(a.cost, 'cost');
  assertMinor(a.residual, 'residual value');
  if (a.cost <= 0) throw new LedgerError('INVALID_AMOUNT', 'An asset costs more than nothing');
  if (a.residual < 0 || a.residual >= a.cost) throw new LedgerError('INVALID_AMOUNT', 'The residual value is less than the cost');
  if (a.method === 'straight_line' && !(Number.isInteger(a.lifeMonths) && a.lifeMonths! >= 1 && a.lifeMonths! <= 1200)) {
    throw new LedgerError('INVALID_LIFE', 'Straight line needs a useful life of 1 to 1,200 months');
  }
  if (a.method === 'reducing_balance' && !(Number.isInteger(a.rateBp) && a.rateBp! >= 1 && a.rateBp! <= 10_000)) {
    throw new LedgerError('INVALID_RATE', 'Reducing balance needs a yearly rate between 0.01% and 100%');
  }
  monthIndex(a.firstMonth);
}

/**
 * One month's depreciation, given what is already charged. Never takes the book value below the
 * residual value, and nothing before the month of acquisition.
 */
export function monthlyCharge(a: DepreciableAsset, month: string, accumulatedBefore: Minor): Minor {
  assertAsset(a);
  assertMinor(accumulatedBefore, 'accumulated depreciation');
  const used = monthIndex(month) - monthIndex(a.firstMonth);
  if (used < 0) return 0;
  const left = a.cost - a.residual - accumulatedBefore;
  if (left <= 0) return 0;
  if (a.method === 'straight_line') {
    const remaining = a.lifeMonths! - used;
    if (remaining <= 1) return left;
    return Math.min(left, Math.round(left / remaining));
  }
  // Book value × yearly rate ÷ 12, rounded half up, in integers so large costs stay exact.
  const nbv = BigInt(a.cost - accumulatedBefore);
  const charge = Number((nbv * BigInt(a.rateBp!) + 60_000n) / 120_000n);
  return Math.max(0, Math.min(left, charge));
}

/**
 * The charge for every month after `chargedThrough` (or from the month of acquisition) up to and
 * including `through`. Months with nothing to charge are left out.
 */
export function chargesThrough(a: DepreciableAsset, accumulated: Minor, chargedThrough: string | null, through: string): { month: string; amount: Minor }[] {
  assertAsset(a);
  const from = Math.max(monthIndex(a.firstMonth), chargedThrough ? monthIndex(chargedThrough) + 1 : -Infinity);
  const to = monthIndex(through);
  const out: { month: string; amount: Minor }[] = [];
  let acc = accumulated;
  for (let i = from; i <= to; i++) {
    const amount = monthlyCharge(a, monthAt(i), acc);
    if (amount > 0) out.push({ month: monthAt(i), amount });
    acc += amount;
  }
  return out;
}

/** The whole plan from acquisition, month by month, for a schedule on screen (at most `limit` months). */
export function schedule(a: DepreciableAsset, limit = 600): { month: string; amount: Minor; bookValue: Minor }[] {
  assertAsset(a);
  const out: { month: string; amount: Minor; bookValue: Minor }[] = [];
  let acc = 0;
  for (let i = monthIndex(a.firstMonth); out.length < limit; i++) {
    const amount = monthlyCharge(a, monthAt(i), acc);
    if (amount === 0) break;
    acc += amount;
    out.push({ month: monthAt(i), amount, bookValue: a.cost - acc });
  }
  return out;
}

// --------------------------------------------------------------- postings

export interface AssetAccounts {
  /** The asset's cost account (1500, 1510, ...). */
  asset: string;
  /** Its accumulated depreciation (contra) account. */
  accumulated: string;
  /** Where depreciation is charged (6700 by default). */
  expense: string;
}

function positive(amount: Minor, label: string): void {
  assertMinor(amount, label);
  if (amount <= 0) throw new LedgerError('INVALID_AMOUNT', `${label} must be more than nothing`);
}

/**
 * Making a bill line an asset: its cost moves from where the bill put it (an expense, or another
 * asset account) to the category's asset account. Dr asset, Cr the line's account.
 */
export function capitaliseEntry(input: { id: string; date: string; name: string; amount: Minor; toAccount: string; fromAccount: string; billId: string; preparedBy: string }): EntryInput {
  positive(input.amount, 'The cost');
  if (input.toAccount === input.fromAccount) throw new LedgerError('INVALID_LINE', 'The cost is already in that account');
  return {
    date: input.date,
    memo: `Made an asset: ${input.name}`.slice(0, 500),
    lines: [
      { account: input.toAccount, debit: input.amount, memo: input.name.slice(0, 300) },
      { account: input.fromAccount, credit: input.amount, memo: input.name.slice(0, 300) },
    ],
    source: { type: 'asset', id: input.id, documentId: input.billId },
    preparedBy: input.preparedBy,
  };
}

/**
 * An asset the company owned before Axyon: its cost, less the depreciation already charged, comes in
 * against opening balance equity. Dr asset (cost), Cr accumulated depreciation, Cr 3400 (book value).
 */
export function openingAssetEntry(input: { id: string; date: string; name: string; cost: Minor; accumulated: Minor; accounts: AssetAccounts; preparedBy: string }): EntryInput {
  positive(input.cost, 'The cost');
  assertMinor(input.accumulated, 'Depreciation already charged');
  if (input.accumulated < 0 || input.accumulated > input.cost) throw new LedgerError('INVALID_AMOUNT', 'Depreciation already charged is between nothing and the cost');
  const lines: LineInput[] = [{ account: input.accounts.asset, debit: input.cost, memo: input.name.slice(0, 300) }];
  if (input.accumulated > 0) lines.push({ account: input.accounts.accumulated, credit: input.accumulated, memo: 'Depreciation to date' });
  if (input.cost - input.accumulated > 0) lines.push({ account: ACCOUNTS.openingBalanceEquity, credit: input.cost - input.accumulated, memo: 'Brought in from earlier records' });
  return {
    date: input.date,
    memo: `Asset brought in: ${input.name}`.slice(0, 500),
    lines,
    source: { type: 'asset', id: input.id },
    preparedBy: input.preparedBy,
  };
}

/**
 * An asset with no bill: its cost against what paid for it. From the owners, against capital they
 * introduced (3050); paid for straight away, off the money account it was paid from. Depreciation
 * starts from nothing, in the month it was acquired.
 */
export function unbilledAssetEntry(input: {
  id: string; date: string; name: string; cost: Minor; account: string; from: { kind: 'owner' } | { kind: 'paid'; account: string }; reference?: string | null; preparedBy: string; approvedBy?: string;
}): EntryInput {
  positive(input.cost, 'The cost');
  const owner = input.from.kind === 'owner';
  const credit = input.from.kind === 'owner' ? ACCOUNTS.capitalIntroduced : input.from.account;
  if (credit === input.account) throw new LedgerError('INVALID_LINE', 'An asset is not paid for from its own account');
  return {
    date: input.date,
    memo: `${owner ? 'Asset brought in by the owners' : 'Asset paid for'}: ${input.name}`.slice(0, 500),
    lines: [
      { account: input.account, debit: input.cost, memo: input.name.slice(0, 300) },
      { account: credit, credit: input.cost, memo: (owner ? 'Brought in by the owners' : `Paid, no bill${input.reference ? ` · ${input.reference}` : ''}`).slice(0, 300) },
    ],
    source: { type: 'asset', id: input.id },
    preparedBy: input.preparedBy,
    ...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
  };
}

/**
 * One month's depreciation over the register, as one journal on the month's last day: Dr each
 * expense account, Cr each accumulated depreciation account, added up by account. Null when there
 * is nothing to charge (the run is still recorded, with no journal).
 */
export function depreciationEntry(input: { id: string; month: string; charges: { accounts: AssetAccounts; amount: Minor }[]; preparedBy: string }): EntryInput | null {
  const debit = new Map<string, Minor>();
  const credit = new Map<string, Minor>();
  for (const c of input.charges) {
    assertMinor(c.amount, 'depreciation');
    if (c.amount < 0) throw new LedgerError('INVALID_AMOUNT', 'Depreciation is never negative');
    if (c.amount === 0) continue;
    debit.set(c.accounts.expense, (debit.get(c.accounts.expense) ?? 0) + c.amount);
    credit.set(c.accounts.accumulated, (credit.get(c.accounts.accumulated) ?? 0) + c.amount);
  }
  if (debit.size === 0) return null;
  const lines: LineInput[] = [
    ...[...debit].sort(([a], [b]) => a.localeCompare(b)).map(([account, amount]) => ({ account, debit: amount, memo: 'Depreciation' })),
    ...[...credit].sort(([a], [b]) => a.localeCompare(b)).map(([account, amount]) => ({ account, credit: amount, memo: 'Depreciation' })),
  ];
  return {
    date: monthEnd(input.month),
    memo: `Depreciation for ${input.month}`,
    lines,
    source: { type: 'depreciation', id: input.id },
    preparedBy: input.preparedBy,
  };
}

export type DisposalChannel = 'bank' | 'mpesa';
const CHANNEL: Record<DisposalChannel, string> = { bank: ACCOUNTS.bankKes, mpesa: ACCOUNTS.mpesa };

export interface Disposal {
  id: string;
  date: string;
  name: string;
  cost: Minor;
  /** Depreciation in the books before the disposal. */
  accumulated: Minor;
  /** Depreciation still to charge up to the month before the disposal, posted in the same journal. */
  catchUp: Minor;
  accounts: AssetAccounts;
  /** Sale price before VAT; 0 for a write-off. */
  proceeds: Minor;
  vat: VatCode;
  /** Where the money went. Required for a sale. */
  channel: DisposalChannel | null;
  preparedBy: string;
  approvedBy?: string;
}

/**
 * Selling or writing off an asset. Any depreciation still due is charged first; then the cost and its
 * accumulated depreciation leave the books, the money received comes in (with output VAT where the
 * sale carries it), and the difference from book value is a gain (4520) or a loss (7020).
 */
export function disposalEntry(d: Disposal, pack: RulePack = rulesFor(d.date)): { entry: EntryInput; gain: Minor; vat: Minor; bookValue: Minor } {
  positive(d.cost, 'The cost');
  for (const [v, label] of [[d.accumulated, 'Accumulated depreciation'], [d.catchUp, 'Depreciation still due'], [d.proceeds, 'The sale price']] as const) {
    assertMinor(v, label);
    if (v < 0) throw new LedgerError('INVALID_AMOUNT', `${label} is never negative`);
  }
  if (d.accumulated + d.catchUp > d.cost) throw new LedgerError('INVALID_AMOUNT', 'Depreciation can’t be more than the cost');
  if (d.proceeds > 0 && !d.channel) throw new LedgerError('INVALID_LINE', 'Say where the money from the sale went');
  const vat = d.proceeds > 0 ? applyRate(d.proceeds, vatRate(pack, d.vat)) : 0;
  const bookValue = d.cost - d.accumulated - d.catchUp;
  const gain = d.proceeds - bookValue;
  const lines: LineInput[] = [];
  if (d.catchUp > 0) lines.push({ account: d.accounts.expense, debit: d.catchUp, memo: 'Depreciation up to the disposal' });
  if (d.accumulated > 0) lines.push({ account: d.accounts.accumulated, debit: d.accumulated, memo: 'Depreciation taken out' });
  if (d.proceeds > 0) lines.push({ account: CHANNEL[d.channel!], debit: d.proceeds + vat, memo: `Sale of ${d.name}`.slice(0, 300) });
  if (gain < 0) lines.push({ account: ACCOUNTS.lossOnDisposal, debit: -gain, memo: d.proceeds > 0 ? 'Loss on sale' : 'Written off' });
  lines.push({ account: d.accounts.asset, credit: d.cost, memo: d.name.slice(0, 300) });
  if (vat > 0) lines.push({ account: ACCOUNTS.outputVat, credit: vat, memo: `VAT on the sale of ${d.name}`.slice(0, 300) });
  if (gain > 0) lines.push({ account: ACCOUNTS.gainOnDisposal, credit: gain, memo: 'Gain on sale' });
  return {
    entry: {
      date: d.date,
      memo: `${d.proceeds > 0 ? 'Sold' : 'Written off'}: ${d.name}`.slice(0, 500),
      lines,
      source: { type: 'asset', id: d.id },
      preparedBy: d.preparedBy,
      ...(d.approvedBy ? { approvedBy: d.approvedBy } : {}),
    },
    gain,
    vat,
    bookValue,
  };
}
