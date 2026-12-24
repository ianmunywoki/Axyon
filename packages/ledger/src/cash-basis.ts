import { ACCOUNTS } from './chart/kenya-services.js';
import type { Ledger } from './ledger.js';
import type { Minor } from './money.js';
import type { Dimensions, PostedEntry, PostedLine } from './types.js';

// Profit on the cash basis, by one rule (AP-026; docs/DECISIONS.md, "The cash-basis rule"):
//
//   Every entry that moves money is explained by what it settles. Settling a document (an invoice, a
//   bill, a pay run) counts its income and cost lines in the proportion settled, each at most once.
//   Money that names no document counts by its own income and cost lines. What is left is money that
//   can't be traced: one figure, apart, in no income or cost.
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
/**
 * Accounts that stand for an income or a cost to come, or gone by, elsewhere: money that meets one of
 * them can be explained only by the document behind it. (1110 unbilled, 1130 prepaid, 1200 goods, 2005
 * goods not billed, 2010 accrued, 2020 unearned.) Everything else money can meet, such as loans, owners'
 * money, assets, tax and advances to staff, is never income or cost.
 */
const NEEDS_DOCUMENT: ReadonlySet<string> = new Set([
  ACCOUNTS.receivables, '1110', '1130', ACCOUNTS.inventory, ACCOUNTS.payables, ACCOUNTS.goodsReceivedNotInvoiced, '2020', ACCOUNTS.unidentifiedReceipts,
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
export interface CashPosition {
  lines: CashLine[];
  /** Money that can't be traced, by the account it met: debits less credits, so money out is above zero. */
  untraced: Map<string, Minor>;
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
  const untraced = new Map<string, Minor>();
  const addUntraced = (code: string, amount: Minor) => { if (amount) untraced.set(code, (untraced.get(code) ?? 0) + amount); };
  /** Count what is income or cost; what stands for one elsewhere can't be traced; the rest is neither. */
  const count = (of: string, amounts: Amount[]) => {
    for (const a of amounts) {
      if (counts(a.account)) lines.push({ of, account: a.account, dimensions: a.dimensions, net: a.net });
      else if (NEEDS_DOCUMENT.has(a.account)) addUntraced(a.account, a.net);
    }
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
      count(id, ownLines(entry, weight, isCash, () => false));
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
    count(id, ownLines(entry, weight, isCash, own));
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
    count(of, counted);
    // More than the document, or less than nothing.
    const beyond = settled - kept - owedBack;
    addUntraced(g.kind === 'invoice' ? ACCOUNTS.receivables : g.kind === 'bill' ? ACCOUNTS.payables : ACCOUNTS.netSalariesPayable, -side * beyond);
  }
  return { lines, untraced };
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

/** What a period adds: where it ends less where it began. */
export function cashPeriod(ledger: Ledger, from: string, to: string, cashAccounts?: ReadonlySet<string>): { lines: CashLine[]; untraced: { in: Minor; out: Minor } } {
  const [start, end] = [cashPosition(ledger, dayBefore(from), cashAccounts), cashPosition(ledger, to, cashAccounts)];
  const lines = [...end.lines, ...start.lines.map((l) => ({ ...l, net: -l.net }))];
  const untraced = { in: 0, out: 0 };
  for (const code of new Set([...end.untraced.keys(), ...start.untraced.keys()])) {
    const v = (end.untraced.get(code) ?? 0) - (start.untraced.get(code) ?? 0);
    if (v > 0) untraced.out += v;
    else untraced.in -= v;
  }
  return { lines, untraced };
}
