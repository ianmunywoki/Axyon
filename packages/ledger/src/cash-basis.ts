import { ACCOUNTS } from './chart/kenya-services.js';
import type { Ledger } from './ledger.js';
import type { Minor } from './money.js';
import type { Dimensions, PostedEntry, PostedLine } from './types.js';

// Profit on the cash basis, by one rule (AP-026; docs/DECISIONS.md, "The cash-basis rule"):
//
//   Every entry that moves money is explained by what it settles. Settling a document (an invoice, a
//   bill, a pay run) counts its income and cost lines in the proportion settled, each at most once.
//   Money that names no document counts by its own income and cost lines. What is left is money that
//   can't be traced: what came in and what went out, apart, in no income or cost, and never one less
//   the other. Money paid for stock is known, and apart too: nothing links it to the goods sold.
//
// It is worked out as where things stand at the end of a day, from the whole ledger up to that day. A
// period is the end of its last day less the end of the day before it, so periods always add up,
// to the cent, whatever order things were typed in.

/**
 * The chart's own cash accounts. A company can hold money in others too: every bank account or till
 * it adds posts to a ledger account of its own. The caller passes those as `cashAccounts`.
 */
export const CASH_ACCOUNTS: ReadonlySet<string> = new Set(['1010', '1015', '1020', '1025', '1030', '1035']);

/** Money already here, or already the client's: using it settles something as cash does. */
const HELD: ReadonlySet<string> = new Set([ACCOUNTS.clientCredits, ACCOUNTS.unidentifiedReceipts]);
const VAT: ReadonlySet<string> = new Set([ACCOUNTS.inputVat, ACCOUNTS.outputVat]);
/** What a pay run owes, or takes back: paying it settles the run. */
const PAYROLL: ReadonlySet<string> = new Set([
  ACCOUNTS.netSalariesPayable, ACCOUNTS.payePayable, ACCOUNTS.nssfPayable, ACCOUNTS.pensionSchemePayable, ACCOUNTS.shifPayable,
  ACCOUNTS.housingLevyPayable, ACCOUNTS.nitaPayable, ACCOUNTS.helbPayable, ACCOUNTS.accruedExpenses, ACCOUNTS.staffAdvances,
]);
/** Goods: held, and received before their bill. */
const STOCK: ReadonlySet<string> = new Set([ACCOUNTS.inventory, ACCOUNTS.goodsReceivedNotInvoiced]);
/**
 * Accounts that stand for an income or a cost to come, or gone by, elsewhere: money that meets one of
 * them can be explained only by the document behind it. (1110 unbilled, 1130 prepaid, 2010 accrued,
 * 2020 unearned; and stock, below, which has its own line.) Everything else money can meet, such as loans, owners'
 * money, assets, tax and advances to staff, is never income or cost.
 */
const NEEDS_DOCUMENT: ReadonlySet<string> = new Set([
  ACCOUNTS.receivables, '1110', '1130', ACCOUNTS.payables, '2020', ...STOCK, ACCOUNTS.unidentifiedReceipts,
  ...[...PAYROLL].filter((c) => c !== ACCOUNTS.staffAdvances),
]);
/** Income and cost accounts that no money ever stands behind: depreciation, bad debts, unrealised exchange, gains and losses on assets. */
const NEVER_MONEY: ReadonlySet<string> = new Set([ACCOUNTS.depreciation, '6800', '4515', '7015', ACCOUNTS.gainOnDisposal, ACCOUNTS.lossOnDisposal]);
/** An income or cost account. Income tax (8000 on) is paid to KRA: never a cost on this basis. */
const isIncomeOrCost = (code: string) => code >= '4000' && code < '8000';
const counts = (code: string) => isIncomeOrCost(code) && !NEVER_MONEY.has(code);

type Kind = 'invoice' | 'bill' | 'payroll' | 'opening';
type Weighted = { entry: PostedEntry; weight: number };
interface Amount { account: string; dimensions: Dimensions; /** Debits less credits. */ net: Minor }

/** What counts of one line's account and tags, for one document or one entry of its own. */
export interface CashLine {
  /** The document it belongs to, or the entry when it names none. */
  of: string;
  account: string;
  dimensions: Dimensions;
  /** Debits less credits: a cost is above zero, income below. */
  net: Minor;
}
/**
 * Money that can't be traced: one entry, or what goes beyond one document. `side` is which way the money
 * went and stays so: taken back later, the amount goes below zero on the same side.
 */
export interface Untraced {
  key: string;
  side: 'in' | 'out';
  amount: Minor;
  /** The entry, or the latest payment on the document. */
  entry: PostedEntry;
}
export interface CashPosition {
  lines: CashLine[];
  untraced: Untraced[];
  /** Money paid for stock, less any paid back. */
  stock: Minor;
}

const net = (l: PostedLine) => l.debit - l.credit;

/** Lines of the same account and tags, added up. */
function merge(parts: Weighted[], skip: (code: string) => boolean): Amount[] {
  const out = new Map<string, Amount>();
  for (const { entry, weight } of parts) {
    for (const l of entry.lines) {
      if (skip(l.account)) continue;
      const key = l.account + JSON.stringify(Object.entries(l.dimensions).sort());
      const a = out.get(key);
      if (a) a.net += weight * net(l);
      else out.set(key, { account: l.account, dimensions: l.dimensions, net: weight * net(l) });
    }
  }
  return [...out.values()].filter((a) => a.net !== 0);
}

/**
 * Share `part` of `whole` over the lines, in proportion, in whole cents. What rounding leaves goes to
 * the lines that lost most by it, so the shares add up to the part of their total, and all of it at the end.
 */
function share(lines: Amount[], part: Minor, whole: Minor): Amount[] {
  if (part === 0 || whole === 0) return [];
  if (part === whole) return lines;
  const [p, w] = [BigInt(Math.abs(part)), BigInt(Math.abs(whole))]; // both on the same side of nothing
  const floor = (n: bigint) => (n >= 0n ? n / w : -((-n + w - 1n) / w));
  const total = lines.reduce((a, l) => a + BigInt(l.net) * p, 0n);
  const rows = lines.map((line, i) => {
    const exact = BigInt(line.net) * p;
    return { line, i, got: floor(exact), lost: exact - floor(exact) * w };
  });
  // The total to the nearest cent, half away from nothing.
  const target = total >= 0n ? (2n * total + w) / (2n * w) : -((-2n * total + w) / (2n * w));
  let left = Number(target - rows.reduce((a, r) => a + r.got, 0n));
  for (const r of [...rows].sort((a, b) => (a.lost === b.lost ? a.i - b.i : a.lost > b.lost ? -1 : 1))) {
    if (left <= 0) break;
    r.got += 1n;
    left -= 1;
  }
  return rows.map(({ line, got }) => ({ ...line, net: Number(got) }));
}

/** A document and everything that names it. */
interface Group {
  kind: Kind;
  /** What it says: itself, and changes to it (a line made an asset). */
  says: Weighted[];
  /** What was taken back from it: its credit notes. */
  credits: Weighted[];
  /** How much of it money, tax withheld or a client's credit has settled. */
  settled: Minor;
  /** The latest payment on it. */
  last?: PostedEntry;
}

/** Where the cash basis stands at the end of `asOf`: everything counted so far, and everything that can't be traced. */
export function cashPosition(ledger: Ledger, asOf: string, cashAccounts?: ReadonlySet<string>): CashPosition {
  const isCash = (code: string) => CASH_ACCOUNTS.has(code) || !!cashAccounts?.has(code);

  // An entry and its reversal cancel out, from the day of the reversal: neither is read by itself.
  const undoneOn = new Map<string, string>();
  const documents = new Map<string, { id: string; kind: Kind }>();
  for (const e of ledger.journal) {
    if (e.reversalOf) undoneOn.set(e.reversalOf, e.date);
    const { type, id, documentId } = e.source;
    if (type === 'invoice' || type === 'bill' || type === 'opening' || (type === 'payroll' && !documentId)) documents.set(id, { id, kind: type });
  }
  for (const e of ledger.journal) {
    if (e.source.type !== 'credit_note') continue;
    const of = e.source.documentId;
    documents.set(e.source.id, (of && documents.get(of)) || { id: e.source.id, kind: 'invoice' });
  }

  const groups = new Map<string, Group>();
  const group = (d: { id: string; kind: Kind }) => {
    let g = groups.get(d.id);
    if (!g) groups.set(d.id, (g = { kind: d.kind, says: [], credits: [], settled: 0 }));
    return g;
  };
  const lines: CashLine[] = [];
  const untraced = new Map<string, Untraced>();
  let stock = 0;
  /** `amount`: debits less credits, so money out is above zero. */
  const addUntraced = (of: string, side: 'in' | 'out', amount: Minor, entry: PostedEntry | undefined) => {
    if (!amount || !entry) return;
    const key = `${of} ${side}`;
    const u = untraced.get(key) ?? { key, side, amount: 0, entry };
    u.amount += side === 'out' ? amount : -amount;
    untraced.set(key, u);
  };
  /** Count what is income or cost, and stock apart; what stands for one elsewhere can't be traced; the rest is neither. */
  const count = (of: string, amounts: Amount[], entry: PostedEntry | undefined, side: (a: Amount) => 'in' | 'out') => {
    for (const a of amounts) {
      if (counts(a.account)) lines.push({ of, account: a.account, dimensions: a.dimensions, net: a.net });
      else if (STOCK.has(a.account)) stock += a.net;
      else if (NEEDS_DOCUMENT.has(a.account)) addUntraced(of, side(a), a.net, entry);
    }
  };
  /** Which way an entry's own untraced money went. Money identified later comes off what came in. */
  const sideOf = (entry: PostedEntry) => {
    const cash = entry.lines.some((l) => isCash(l.account));
    const debits = new Map<string, Minor>();
    for (const l of entry.lines) debits.set(l.account, (debits.get(l.account) ?? 0) + net(l));
    const unidentified = !cash && debits.has(ACCOUNTS.unidentifiedReceipts);
    return (a: Amount) => (unidentified || (debits.get(a.account) ?? 0) < 0 ? 'in' as const : 'out' as const);
  };

  for (const entry of ledger.journal) {
    if (entry.reversalOf) continue;
    const undone = undoneOn.get(entry.id);
    const weight = (entry.date <= asOf ? 1 : 0) - (undone !== undefined && undone <= asOf ? 1 : 0);
    if (weight === 0) continue;
    const { type, id, documentId } = entry.source;
    const doc = documents.get(documentId ?? id);
    // Figures from earlier books, the asset register's own entries and stock's own: never income or cost here.
    if (type === 'opening' || (type === 'asset' && doc?.kind !== 'bill') || type === 'stock' || type === 'depreciation') continue;
    if (type === 'invoice' || type === 'bill' || (type === 'payroll' && !documentId)) {
      group(doc!).says.push({ entry, weight });
      continue;
    }
    const credit = type === 'credit_note' ? documents.get(id)! : null;
    const target = credit ?? doc;
    if (!target) {
      count(id, ownLines(entry, weight, isCash, () => false), entry, sideOf(entry));
      continue;
    }
    const g = group(target);
    const own = controls(g.kind);
    if (credit) {
      g.credits.push({ entry, weight });
      // The part put into the client's credit is no longer the company's.
      g.settled += weight * entry.lines.reduce((a, l) => a + (l.account === ACCOUNTS.clientCredits ? net(l) : 0), 0);
      continue;
    }
    const money = entry.lines.some((l) => isCash(l.account) || HELD.has(l.account));
    const changes = !money && (type === 'asset' || entry.lines.some((l) => isIncomeOrCost(l.account) || VAT.has(l.account)));
    const moved = weight * entry.lines.reduce((a, l) => a + (own(l.account) ? net(l) : 0), 0);
    if (changes) {
      // The document itself changed, with no money: a line made an asset, a supplier's credit. A bad debt changes nothing.
      if (entry.lines.some((l) => NEVER_MONEY.has(l.account))) continue;
      const less = g.kind === 'invoice' ? moved < 0 : moved > 0;
      (less ? g.credits : g.says).push({ entry, weight });
      continue;
    }
    g.settled += g.kind === 'invoice' || g.kind === 'opening' ? -moved : moved;
    if (!g.last || g.last.date <= entry.date) g.last = entry;
    count(id, ownLines(entry, weight, isCash, own), entry, sideOf(entry));
  }

  for (const [of, g] of groups) {
    if (g.kind === 'opening') continue; // Owed since before these books: never income here.
    const own = controls(g.kind);
    const side = g.kind === 'invoice' ? 1 : -1;
    const sum = (parts: Weighted[]) => parts.reduce((a, p) => a + p.weight * p.entry.lines.reduce((x, l) => x + (own(l.account) || (p.entry.source.type === 'credit_note' && l.account === ACCOUNTS.clientCredits) ? net(l) : 0), 0), 0);
    const paper = (code: string) => own(code) || code === ACCOUNTS.clientCredits;
    let settled = g.settled;
    let gross = side * sum(g.says);
    if (g.kind === 'payroll') {
      // Advances taken back were paid out earlier: that part of the run is settled as it is made.
      const back = g.says.reduce((a, p) => a + p.weight * p.entry.lines.reduce((x, l) => x + (l.account === ACCOUNTS.staffAdvances ? l.credit - l.debit : 0), 0), 0);
      settled += back;
    }
    gross = Math.max(0, gross);
    const credited = Math.max(0, -side * sum(g.credits));
    // What the document comes to. Below nothing when it was undone and its credit note stands: then it is owed to the client.
    const asked = gross - credited;
    // Money covers what is still asked for first, then what was credited since: that part is owed back.
    const kept = asked >= 0 ? Math.max(0, Math.min(settled, asked)) : Math.min(0, Math.max(settled, asked));
    const owedBack = Math.max(0, Math.min(settled - kept, credited, gross));
    const counted = [
      ...share(merge([...g.says, ...g.credits], paper), kept, asked),
      ...share(merge(g.credits, paper).map((a) => ({ ...a, net: -a.net })), owedBack, credited),
    ];
    count(of, counted, g.last, () => (side > 0 ? 'in' : 'out'));
    // More than the document, or less than nothing.
    const beyond = settled - kept - owedBack;
const over = side * beyond > 0 ? 'in' : 'out';
    addUntraced(`${of} beyond`, over, -side * beyond, g.last);
  }
  return { lines, untraced: [...untraced.values()].filter((u) => u.amount !== 0), stock };
}

/** The accounts a kind of document is owed through. */
function controls(kind: Kind): (code: string) => boolean {
  if (kind === 'bill') return (c) => c === ACCOUNTS.payables;
  if (kind === 'payroll') return (c) => PAYROLL.has(c);
  return (c) => c === ACCOUNTS.receivables;
}

/**
 * What an entry that moves money says by itself, apart from the document it settles. A part left
 * owing in the same entry isn't paid: half of a cost paid and half accrued counts half.
 */
function ownLines(entry: PostedEntry, weight: number, isCash: (code: string) => boolean, own: (code: string) => boolean): Amount[] {
  if (!entry.lines.some((l) => isCash(l.account) || HELD.has(l.account))) return [];
  const all = merge([{ entry, weight }], (c) => own(c) || isCash(c));
  const said = all.filter((a) => counts(a.account) || VAT.has(a.account));
  const owing = all.filter((a) => NEEDS_DOCUMENT.has(a.account));
  const total = said.reduce((a, l) => a + l.net, 0);
  const against = owing.filter((l) => l.account !== ACCOUNTS.unidentifiedReceipts && Math.sign(l.net) === -Math.sign(total));
  const againstTotal = against.reduce((a, l) => a + l.net, 0);
  const unpaid = Math.min(Math.abs(total), Math.abs(againstTotal));
  if (unpaid === 0) return [...said, ...owing];
  return [
    ...share(said, Math.abs(total) - unpaid, Math.abs(total)),
    ...owing.filter((l) => !against.includes(l)),
    ...share(against, Math.abs(againstTotal) - unpaid, Math.abs(againstTotal)),
  ];
}

/** The day before, as YYYY-MM-DD. */
const dayBefore = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

export interface CashPeriod {
  lines: CashLine[];
  /** Money that can't be traced, each way, with the entries behind it. Never one less the other. */
  untraced: { in: Minor; out: Minor; entries: Untraced[] };
  /** Paid for stock, less any paid back. */
  stock: Minor;
  /** All the money that came in from outside: what the untraced is measured against. */
  moneyIn: Minor;
}

/** What a period adds: where it ends less where it began. */
export function cashPeriod(ledger: Ledger, from: string, to: string, cashAccounts?: ReadonlySet<string>): CashPeriod {
  const [start, end] = [cashPosition(ledger, dayBefore(from), cashAccounts), cashPosition(ledger, to, cashAccounts)];
  const lines = [...end.lines, ...start.lines.map((l) => ({ ...l, net: -l.net }))];
  const entries = new Map(end.untraced.map((u) => [u.key, { ...u }]));
  for (const u of start.untraced) {
    const e = entries.get(u.key);
    if (e) e.amount -= u.amount;
    else entries.set(u.key, { ...u, amount: -u.amount });
  }
  const untraced = { in: 0, out: 0, entries: [...entries.values()].filter((u) => u.amount !== 0).sort((a, b) => (a.entry.date < b.entry.date ? -1 : a.entry.date > b.entry.date ? 1 : a.entry.seq - b.entry.seq)) };
  for (const u of untraced.entries) untraced[u.side] += u.amount;

  const undone = new Map<string, string>();
  for (const e of ledger.journal) if (e.reversalOf) undone.set(e.reversalOf, e.date);
  let moneyIn = 0;
  for (const e of ledger.journal) {
    if (e.date < from || e.date > to || e.reversalOf || e.source.type === 'opening' || (undone.get(e.id) ?? '9999') <= to) continue;
    moneyIn += Math.max(0, e.lines.reduce((a, l) => a + (CASH_ACCOUNTS.has(l.account) || cashAccounts?.has(l.account) ? net(l) : 0), 0));
  }
  return { lines, untraced, stock: end.stock - start.stock, moneyIn };
}

/** Has the company held, bought or sold stock by this day? Then the cash basis has a cost missing: that of its goods. */
export function hasStock(ledger: Ledger, asOf: string): boolean {
  return ledger.journal.some((e) => e.date <= asOf && (e.source.type === 'stock' || e.lines.some((l) => STOCK.has(l.account) || l.account === ACCOUNTS.costOfGoodsSold)));
}
