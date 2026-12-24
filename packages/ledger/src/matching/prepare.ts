import { LedgerError } from '../errors.js';
import { assertMinor, type Minor } from '../money.js';
import { MAX_BLIND_SETS, clientSums, expectedAmounts, lowerBound, mergeSums, setCost, setsFor, tolerance, type FoundSets, type OpenInvoice, type Sums } from './amounts.js';
import { dayNumber } from './days.js';
import { indexNumbers, type NumberIndex } from './numbers.js';
import { compact, indexNames, memoryPattern, nameWords, order, readText, type NameIndex } from './text.js';
import type { BookEntry, EarlierMoney, MatchAccount, MatchBill, MatchContext, MatchedLine, MatchSettlement, MirrorLine, ScopedReference } from './types.js';

/** The most of any one kind of candidate that is compared: the newest. Beyond it nothing rises above Possible. */
export const MAX_CANDIDATES = 5_000;

/** Sets shown for one line. */
export const MAX_SETS_SHOWN = 5;

export interface Ref {
  scope: string;
  value: string;
  /** As it was written, in words. */
  words: string[];
}

/** One real movement in the books: an entry, or the entries of one group taken together. */
export interface BookItem {
  ids: string[];
  moneyAccountId: string;
  currency: string;
  amount: Minor;
  date: string;
  day: number;
  kind: BookEntry['kind'];
  refs: Ref[];
  /** Its M-Pesa codes. */
  codes: string[];
  /** What linking it would use up. */
  claims: string[];
  /** The invoices it paid, as compact numbers. */
  invoices: Set<string>;
  clients: Set<string>;
}

/** A row with its date as a day number. Every list of these is oldest first. */
export type Dated<T> = T & { day: number };
export interface Payout {
  s: MatchSettlement;
  day: number;
  claims: string[];
}

/** The entries of one amount on one account, each list oldest first. */
export interface BooksOfAmount {
  /** Everything but payouts, which have working days instead of days. */
  entries: BookItem[];
  /** Those of them without an M-Pesa code. */
  uncoded: BookItem[];
  payouts: BookItem[];
}

export interface Hint {
  account: MatchAccount;
  /** The hint as joined capitals, and as the owner wrote it. */
  text: string;
  word: string;
}

export interface OpenBill {
  b: MatchBill;
  day: number;
  /** The supplier's name as `suppliers` knows it: one supplier may have thousands of bills. */
  supplier: string;
}

export interface Prepared {
  accounts: Map<string, MatchAccount>;
  hints: Hint[];
  /** Hints that only count beside the company's own short code. */
  shortCodes: Map<string, string>;
  /** Every entry given, as it was given. */
  entries: Map<string, BookEntry>;
  booksByRef: Map<string, BookItem[]>;
  /** By refKey: one reference and one amount. */
  booksByRefAmount: Map<string, BookItem[]>;
  booksByAmount: Map<string, BooksOfAmount>;
  settlements: Map<string, Payout[]>;
  mirrors: Map<string, Dated<MirrorLine>[]>;
  earlierByRef: Map<string, Dated<EarlierMoney>[]>;
  earlierByAmount: Map<string, Dated<EarlierMoney>[]>;
  matchedByRef: Map<string, MatchedLine[]>;
  invoices: Map<string, OpenInvoice>;
  /** Each client's open invoices, oldest first, one list per currency. */
  byClient: Map<string, OpenInvoice[]>;
  invoiceNumbers: NumberIndex;
  clientNames: NameIndex;
  /** Invoices an amount pays exactly, by any variant, by due date. */
  exact: (currency: string, amount: Minor) => readonly OpenInvoice[];
  /** Those of one client. */
  clientExact: (client: string, currency: string, amount: Minor) => readonly OpenInvoice[];
  /** Open invoices whose number starts with these twelve characters, by due date. */
  cutNumbers: (key: string) => readonly OpenInvoice[];
  /** One client's sets that add up to an amount. */
  clientSets: (client: string, currency: string, amount: Minor) => FoundSets;
  /** The same over every client within the ceiling. */
  blindSets: (currency: string, amount: Minor) => FoundSets & { limited: boolean };
  bills: Map<string, OpenBill>;
  billsByAmount: Map<string, OpenBill[]>;
  billNumbers: NumberIndex;
  suppliers: NameIndex;
  payers: Map<string, Set<string>>;
  charges: Map<string, { pattern: string; largest: Minor | null }>;
  cap: (currency: string) => Minor;
  /** Some list was longer than MAX_CANDIDATES. */
  cut: boolean;
}

export const amountKey = (account: string, currency: string, amount: Minor) => `${account}\n${currency}\n${amount}`;
export const refKey = (value: string, i: { moneyAccountId: string; currency: string; amount: Minor }) => `${value}\n${amountKey(i.moneyAccountId, i.currency, i.amount)}`;
export const clientKey = (client: string, currency: string) => `${client}\n${currency}`;
export const cleanRefs = (refs: readonly ScopedReference[] | undefined): Ref[] =>
  (refs ?? []).map((r) => ({ scope: r.scope, words: readText(r.value).words })).map((r) => ({ ...r, value: r.words.join('') })).filter((r) => r.value.length >= 3);

const push = <V>(map: Map<string, V[]>, key: string, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

export function assertCurrency(currency: string): void {
  if (!/^[A-Z]{3}$/.test(currency)) throw new LedgerError('INVALID_AMOUNT', `Not a currency: ${String(currency).slice(0, 10)}`);
}

/** Words every account of a kind is known by, on top of the owner's own hint words. */
const KIND_WORDS = { bank: [], mpesa: ['M-PESA', 'MPESA', 'SAFARICOM'], paystack: ['PAYSTACK'], wise: ['WISE', 'TRANSFERWISE'] } as const;
const GENERIC = new Set<string>(KIND_WORDS.mpesa.map(compact));

export function prepare(ctx: MatchContext): Prepared {
  let cut = false;
  /** One order whatever order the caller used, oldest first, one row per id, and never more than the cap: the oldest go. */
  const tidy = <T>(list: readonly T[] | undefined, id: (t: T) => string, date: (t: T) => string): T[] => {
    const keyed = (list ?? []).map((t) => ({ t, id: id(t), sort: `${date(t)}\n${id(t)}\n` }));
    keyed.sort((a, b) => order(a.sort, b.sort) || order(JSON.stringify(a.t), JSON.stringify(b.t)));
    const seen = new Set<string>();
    const out: T[] = [];
    for (const k of keyed) {
      if (seen.has(k.id)) continue;
      seen.add(k.id);
      out.push(k.t);
    }
    if (out.length > MAX_CANDIDATES) cut = true;
    return out.slice(-MAX_CANDIDATES);
  };
  const check = (row: { currency: string }, amounts: readonly Minor[], ...dates: string[]) => {
    assertCurrency(row.currency);
    for (const a of amounts) assertMinor(a);
    for (const d of dates) dayNumber(d);
  };

  const accountList = tidy(ctx.accounts, (a) => a.id, () => '');
  const accounts = new Map(accountList.map((a) => [a.id, a]));
  const hints: Hint[] = [];
  const shortCodes = new Map<string, string>();
  for (const account of accountList) {
    for (const word of [...KIND_WORDS[account.kind], ...(account.hintWords ?? []).slice(0, 10)]) {
      const text = compact(word);
      if (text.length >= 3 && !hints.some((h) => h.account === account && h.text === text)) hints.push({ account, text, word: word.slice(0, 40) });
    }
    if (account.shortCode && compact(account.shortCode).length >= 4) shortCodes.set(account.id, compact(account.shortCode));
  }

  /* Step 1: what is in the books. */
  const entries = new Map<string, BookEntry>();
  const items = new Map<string, BookItem>();
  for (const e of tidy(ctx.entries, (x) => x.id, (x) => x.date)) {
    check(e, [e.amount], e.date);
    entries.set(e.id, e);
    const key = e.group ? `group\n${e.group}\n${e.moneyAccountId}\n${e.currency}` : `entry\n${e.id}`;
    let item = items.get(key);
    if (!item) items.set(key, (item = { ids: [], moneyAccountId: e.moneyAccountId, currency: e.currency, amount: 0, date: e.date, day: dayNumber(e.date), codes: [], claims: [], kind: e.kind, refs: [], invoices: new Set(), clients: new Set() }));
    item.ids.push(e.id);
    item.amount += e.amount;
    for (const r of cleanRefs(e.references)) if (!item.refs.some((x) => x.scope === r.scope && x.value === r.value)) item.refs.push(r);
    for (const n of e.invoiceNumbers ?? []) item.invoices.add(compact(n));
    if (e.clientId) item.clients.add(e.clientId);
  }
  const booksByRef = new Map<string, BookItem[]>();
  const booksByRefAmount = new Map<string, BookItem[]>();
  const booksByAmount = new Map<string, BooksOfAmount>();
  // A group is dated by its first entry, so these are already oldest first.
  for (const item of items.values()) {
    if (item.amount === 0) continue;
    item.ids.sort(order);
    item.claims = item.ids.map((id) => `entry:${id}`);
    item.codes = item.refs.filter((r) => r.scope === 'mpesa').map((r) => r.value);
    const key = amountKey(item.moneyAccountId, item.currency, item.amount);
    let of = booksByAmount.get(key);
    if (!of) booksByAmount.set(key, (of = { entries: [], uncoded: [], payouts: [] }));
    (item.kind === 'settlement' ? of.payouts : of.entries).push(item);
    if (item.kind !== 'settlement' && !item.codes.length) of.uncoded.push(item);
    for (const value of new Set(item.refs.map((r) => r.value))) {
      push(booksByRef, value, item);
      push(booksByRefAmount, refKey(value, item), item);
    }
  }

  /* Step 2: our own money. */
  const settlements = new Map<string, Payout[]>();
  for (const s of tidy(ctx.settlements, (x) => x.id, (x) => x.date)) {
    check(s, [s.gross, s.fee, s.deductions ?? 0, s.net], s.date);
    if (s.net > 0) push(settlements, amountKey(s.moneyAccountId, s.currency, s.net), { s, day: dayNumber(s.date), claims: [`settlement:${s.id}`, ...s.entryIds.map((id) => `entry:${id}`)] });
  }
  const mirrors = new Map<string, Dated<MirrorLine>[]>();
  for (const m of tidy(ctx.mirrorLines, (x) => x.id, (x) => x.date)) {
    check(m, [m.amount], m.date);
    push(mirrors, amountKey('', m.currency, m.amount), { ...m, day: dayNumber(m.date) });
  }

  /* Step 3: what could be taken back, and what was seen before. */
  const earlierByRef = new Map<string, Dated<EarlierMoney>[]>();
  const earlierByAmount = new Map<string, Dated<EarlierMoney>[]>();
  for (const row of tidy(ctx.earlierMoney, (x) => x.id, (x) => x.date)) {
    check(row, [row.amount], row.date);
    const e = { ...row, day: dayNumber(row.date) };
    push(earlierByAmount, amountKey(e.moneyAccountId, e.currency, e.amount), e);
    for (const value of new Set(cleanRefs(e.references).map((r) => r.value))) push(earlierByRef, value, e);
  }
  const matchedByRef = new Map<string, MatchedLine[]>();
  for (const m of tidy(ctx.matchedLines, (x) => x.id, () => '')) {
    assertMinor(m.amount);
    for (const r of cleanRefs(m.references)) push(matchedByRef, `${r.scope}\n${r.value}`, m);
  }

  /* Step 4: open invoices. Nothing owed means nothing to suggest. */
  const invoices = new Map<string, OpenInvoice>();
  const byClient = new Map<string, OpenInvoice[]>();
  const exactRows = new Map<string, { amount: Minor; id: string }[]>();
  for (const inv of tidy(ctx.invoices?.filter((i) => i.outstanding > 0), (x) => x.id, (x) => x.issueDate)) {
    check(inv, [inv.net, inv.vat, inv.outstanding], inv.issueDate, inv.dueDate);
    const open: OpenInvoice = { inv, key: compact(inv.number), day: dayNumber(inv.dueDate), expected: expectedAmounts(inv) };
    invoices.set(inv.id, open);
    push(byClient, clientKey(inv.clientId, inv.currency), open);
    for (const e of open.expected) push(exactRows, inv.currency, { amount: e.expected, id: inv.id });
  }
  const amounts = new Map<string, { sorted: Float64Array; ids: string[] }>();
  for (const [currency, rows] of exactRows) {
    rows.sort((a, b) => a.amount - b.amount || order(a.id, b.id));
    amounts.set(currency, { sorted: Float64Array.from(rows, (r) => r.amount), ids: rows.map((r) => r.id) });
  }
  /** Read once for each amount: a school's statement asks for the same fee thousands of times. */
  const exactCache = new Map<string, OpenInvoice[]>();
  const exact = (currency: string, amount: Minor): readonly OpenInvoice[] => {
    const key = amountKey('', currency, amount);
    let got = exactCache.get(key);
    if (!got) {
      const rows = amounts.get(currency);
      const near = tolerance(currency);
      const ids = new Set<string>();
      if (rows) for (let i = lowerBound(rows.sorted, amount - near); i < rows.ids.length && rows.sorted[i]! <= amount + near; i++) ids.add(rows.ids[i]!);
      got = [...ids].map((id) => invoices.get(id)!).sort((a, b) => a.day - b.day || order(a.inv.id, b.inv.id));
      exactCache.set(key, got);
    }
    return got;
  };
  const list = [...invoices.values()].map((o) => o.inv);

  const sumsCache = new Map<string, Sums[]>();
  const sumsOf = (key: string): Sums[] => {
    let sums = sumsCache.get(key);
    if (!sums) sumsCache.set(key, (sums = clientSums(byClient.get(key) ?? [])));
    return sums;
  };
  const blindCache = new Map<string, { sums: Sums[]; limited: boolean }>();
  /** The clients with the fewest open invoices first, so the ceiling leaves out as few clients as it can. */
  const blind = (currency: string) => {
    let got = blindCache.get(currency);
    if (!got) {
      const keys = [...byClient].filter(([, open]) => open.length > 1 && open[0]!.inv.currency === currency)
        .map(([key, open]) => ({ key, cost: setCost(open.length) }))
        .sort((a, b) => a.cost - b.cost || order(a.key, b.key));
      let spent = 0;
      const kept = keys.filter((k) => (spent += k.cost) <= MAX_BLIND_SETS);
      got = { sums: [mergeSums(kept.flatMap((k) => sumsOf(k.key)))], limited: kept.length < keys.length };
      blindCache.set(currency, got);
    }
    return got;
  };

  const clientExactCache = new Map<string, OpenInvoice[]>();
  const clientExact = (client: string, currency: string, amount: Minor): readonly OpenInvoice[] => {
    const key = amountKey(client, currency, amount);
    let got = clientExactCache.get(key);
    if (!got) {
      const near = tolerance(currency);
      got = (byClient.get(clientKey(client, currency)) ?? []).filter((o) => o.expected.some((e) => Math.abs(amount - e.expected) <= near))
        .sort((a, b) => a.day - b.day || order(a.inv.id, b.inv.id));
      clientExactCache.set(key, got);
    }
    return got;
  };
  const setCache = new Map<string, FoundSets>();
  const once = (key: string, currency: string, amount: Minor, sums: () => Sums[]): FoundSets => {
    const at = `${key}\n${amount}`;
    let got = setCache.get(at);
    if (!got) setCache.set(at, (got = setsFor(amount, currency, sums(), MAX_SETS_SHOWN)));
    return got;
  };
  const clientSets = (client: string, currency: string, amount: Minor) => once(clientKey(client, currency), currency, amount, () => sumsOf(clientKey(client, currency)));
  const blindSets = (currency: string, amount: Minor) => ({ ...once(`any\n\n${currency}`, currency, amount, () => blind(currency).sums), limited: blind(currency).limited });

  const cutCache = new Map<string, OpenInvoice[]>();
  const cutNumbers = (key: string): readonly OpenInvoice[] => {
    let got = cutCache.get(key);
    if (!got) cutCache.set(key, (got = [...invoices.values()].filter((o) => o.key.startsWith(key)).sort((a, b) => a.day - b.day || order(a.inv.id, b.inv.id))));
    return got;
  };

  /* Step 5: money out. */
  const billList = tidy(ctx.bills?.filter((b) => b.toPay > 0), (x) => x.id, (x) => x.dueDate);
  const bills = new Map<string, OpenBill>();
  const billsByAmount = new Map<string, OpenBill[]>();
  for (const b of billList) {
    check(b, [b.toPay], b.dueDate);
    const open: OpenBill = { b, day: dayNumber(b.dueDate), supplier: nameWords(b.supplierName).join(' ') };
    bills.set(b.id, open);
    push(billsByAmount, amountKey('', b.currency, b.toPay), open);
  }
  const payers = new Map<string, Set<string>>();
  const charges = new Map<string, { pattern: string; largest: Minor | null }>();
  for (const m of tidy(ctx.memory, (x) => JSON.stringify(x), () => '')) {
    // Taken through the same cleaning again, so a pattern typed or stored any other way still means the same.
    const pattern = memoryPattern(m.pattern);
    if (!pattern) continue;
    if (m.kind === 'payer') payers.set(pattern, (payers.get(pattern) ?? new Set()).add(m.clientId));
    else {
      if (m.largest !== undefined) assertMinor(m.largest);
      const key = `${m.moneyAccountId}\n${pattern}`;
      const before = charges.get(key);
      const largest = m.largest === undefined ? null : Math.abs(m.largest);
      charges.set(key, { pattern, largest: before ? Math.max(before.largest ?? 0, largest ?? 0) || null : largest });
    }
  }

  const caps = ctx.bankChargeCap ?? { KES: 50_000 };
  for (const c of Object.values(caps)) assertMinor(c);

  return {
    accounts, hints, shortCodes, entries, booksByRef, booksByRefAmount, booksByAmount, settlements, mirrors, earlierByRef, earlierByAmount, matchedByRef,
    invoices, byClient, exact, clientExact, clientSets, blindSets, cutNumbers,
    invoiceNumbers: indexNumbers(list.map((i) => ({ id: i.id, number: i.number }))),
    clientNames: indexNames(list.map((i) => ({ id: i.clientId, name: i.clientName }))),
    bills,
    billsByAmount,
    billNumbers: indexNumbers(billList.flatMap((b) => (b.number ? [{ id: b.id, number: b.number }] : []))),
    suppliers: indexNames([...new Set([...bills.values()].map((o) => o.supplier))].map((name) => ({ id: name, name }))),
    payers, charges,
    cap: (currency) => (Object.hasOwn(caps, currency) ? Math.max(caps[currency]!, 0) : 0),
    cut,
  };
}

export const isGenericMpesa = (text: string): boolean => GENERIC.has(text);
