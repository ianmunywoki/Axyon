import { LedgerError } from '../errors.js';
import { assertMinor, type Minor } from '../money.js';
import { MAX_BLIND_SETS, clientSums, expectedAmounts, lowerBound, mergeSums, setCost, tolerance, type OpenInvoice, type Sums } from './amounts.js';
import { dayNumber } from './days.js';
import { indexNumbers, type NumberIndex } from './numbers.js';
import { compact, indexNames, memoryPattern, type NameIndex } from './text.js';
import type { BookEntry, EarlierMoney, MatchAccount, MatchBill, MatchContext, MatchedLine, MatchSettlement, MirrorLine, ScopedReference } from './types.js';

/** The most of any one kind of candidate that is compared. Beyond it nothing rises above Possible. */
export const MAX_CANDIDATES = 5_000;

export interface Ref {
  scope: string;
  value: string;
}

/** One real movement in the books: an entry, or the entries of one group taken together. */
export interface BookItem {
  ids: string[];
  moneyAccountId: string;
  currency: string;
  amount: Minor;
  date: string;
  kind: BookEntry['kind'];
  refs: Ref[];
  /** The invoices it paid, as compact numbers. */
  invoices: Set<string>;
  clients: Set<string>;
}

export interface Hint {
  account: MatchAccount;
  /** The hint as joined capitals, and as the owner wrote it. */
  text: string;
  word: string;
}

export interface Prepared {
  accounts: Map<string, MatchAccount>;
  hints: Hint[];
  /** Hints that only count beside the company's own short code. */
  shortCodes: Map<string, string>;
  booksByRef: Map<string, BookItem[]>;
  booksByAmount: Map<string, BookItem[]>;
  settlements: Map<string, MatchSettlement[]>;
  mirrors: Map<string, MirrorLine[]>;
  earlierByRef: Map<string, EarlierMoney[]>;
  earlierByAmount: Map<string, EarlierMoney[]>;
  matchedByRef: Map<string, MatchedLine[]>;
  invoices: Map<string, OpenInvoice>;
  /** Each client's open invoices, oldest first, one list per currency. */
  byClient: Map<string, OpenInvoice[]>;
  invoiceNumbers: NumberIndex;
  clientNames: NameIndex;
  exact: Map<string, { amounts: Float64Array; ids: string[] }>;
  sumsOf: (clientKey: string) => Sums[];
  blind: (currency: string) => { sums: Sums[]; limited: boolean };
  bills: Map<string, MatchBill>;
  billsByAmount: Map<string, MatchBill[]>;
  billNumbers: NumberIndex;
  suppliers: NameIndex;
  payers: Map<string, Set<string>>;
  charges: Map<string, { pattern: string; largest: Minor | null }>;
  cap: (currency: string) => Minor;
  /** Some list was longer than MAX_CANDIDATES. */
  cut: boolean;
}

export const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const amountKey = (account: string, currency: string, amount: Minor) => `${account}\n${currency}\n${amount}`;
export const clientKey = (client: string, currency: string) => `${client}\n${currency}`;
export const cleanRefs = (refs: readonly ScopedReference[] | undefined): Ref[] =>
  (refs ?? []).map((r) => ({ scope: r.scope, value: compact(r.value) })).filter((r) => r.value.length >= 3);

const push = <V>(map: Map<string, V[]>, key: string, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

function assertCurrency(currency: string): void {
  if (!/^[A-Z]{3}$/.test(currency)) throw new LedgerError('INVALID_AMOUNT', `Not a currency: ${String(currency).slice(0, 10)}`);
}

/** Words every account of a kind is known by, on top of the owner's own hint words. */
const KIND_WORDS = { bank: [], mpesa: ['M-PESA', 'MPESA', 'SAFARICOM'], paystack: ['PAYSTACK'], wise: ['WISE', 'TRANSFERWISE'] } as const;
const GENERIC = new Set<string>(KIND_WORDS.mpesa.map(compact));

export function prepare(ctx: MatchContext): Prepared {
  let cut = false;
  /** One order whatever order the caller used, one row per id, and never more than the cap. */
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
    return out.slice(0, MAX_CANDIDATES);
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
  const items = new Map<string, BookItem>();
  for (const e of tidy(ctx.entries, (x) => x.id, (x) => x.date)) {
    check(e, [e.amount], e.date);
    const key = e.group ? `group\n${e.group}\n${e.moneyAccountId}\n${e.currency}` : `entry\n${e.id}`;
    let item = items.get(key);
    if (!item) items.set(key, (item = { ids: [], moneyAccountId: e.moneyAccountId, currency: e.currency, amount: 0, date: e.date, kind: e.kind, refs: [], invoices: new Set(), clients: new Set() }));
    item.ids.push(e.id);
    item.amount += e.amount;
    for (const r of cleanRefs(e.references)) if (!item.refs.some((x) => x.scope === r.scope && x.value === r.value)) item.refs.push(r);
    for (const n of e.invoiceNumbers ?? []) item.invoices.add(compact(n));
    if (e.clientId) item.clients.add(e.clientId);
  }
  const booksByRef = new Map<string, BookItem[]>();
  const booksByAmount = new Map<string, BookItem[]>();
  for (const item of items.values()) {
    if (item.amount === 0) continue;
    item.ids.sort(order);
    push(booksByAmount, amountKey(item.moneyAccountId, item.currency, item.amount), item);
    for (const value of new Set(item.refs.map((r) => r.value))) push(booksByRef, value, item);
  }

  /* Step 2: our own money. */
  const settlements = new Map<string, MatchSettlement[]>();
  for (const s of tidy(ctx.settlements, (x) => x.id, (x) => x.date)) {
    check(s, [s.gross, s.fee, s.deductions ?? 0, s.net], s.date);
    if (s.net > 0) push(settlements, amountKey(s.moneyAccountId, s.currency, s.net), s);
  }
  const mirrors = new Map<string, MirrorLine[]>();
  for (const m of tidy(ctx.mirrorLines, (x) => x.id, (x) => x.date)) {
    check(m, [m.amount], m.date);
    push(mirrors, amountKey('', m.currency, m.amount), m);
  }

  /* Step 3: what could be taken back, and what was seen before. */
  const earlierByRef = new Map<string, EarlierMoney[]>();
  const earlierByAmount = new Map<string, EarlierMoney[]>();
  for (const e of tidy(ctx.earlierMoney, (x) => x.id, (x) => x.date)) {
    check(e, [e.amount], e.date);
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
    const open: OpenInvoice = { inv, expected: expectedAmounts(inv) };
    invoices.set(inv.id, open);
    push(byClient, clientKey(inv.clientId, inv.currency), open);
    for (const e of open.expected) push(exactRows, inv.currency, { amount: e.expected, id: inv.id });
  }
  const exact = new Map<string, { amounts: Float64Array; ids: string[] }>();
  for (const [currency, rows] of exactRows) {
    rows.sort((a, b) => a.amount - b.amount || order(a.id, b.id));
    exact.set(currency, { amounts: Float64Array.from(rows, (r) => r.amount), ids: rows.map((r) => r.id) });
  }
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

  /* Step 5: money out. */
  const billList = tidy(ctx.bills?.filter((b) => b.toPay > 0), (x) => x.id, (x) => x.dueDate);
  const billsByAmount = new Map<string, MatchBill[]>();
  for (const b of billList) {
    check(b, [b.toPay], b.dueDate);
    push(billsByAmount, amountKey('', b.currency, b.toPay), b);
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
    accounts, hints, shortCodes, booksByRef, booksByAmount, settlements, mirrors, earlierByRef, earlierByAmount, matchedByRef,
    invoices, byClient, exact, sumsOf, blind,
    invoiceNumbers: indexNumbers(list.map((i) => ({ id: i.id, number: i.number }))),
    clientNames: indexNames(list.map((i) => ({ id: i.clientId, name: i.clientName }))),
    bills: new Map(billList.map((b) => [b.id, b])),
    billsByAmount,
    billNumbers: indexNumbers(billList.flatMap((b) => (b.number ? [{ id: b.id, number: b.number }] : []))),
    suppliers: indexNames(billList.map((b) => ({ id: b.id, name: b.supplierName }))),
    payers, charges,
    cap: (currency) => (Object.hasOwn(caps, currency) ? Math.max(caps[currency]!, 0) : 0),
    cut,
  };
}

export const isGenericMpesa = (text: string): boolean => GENERIC.has(text);

/** Invoices an amount pays exactly, by any variant. */
export function exactInvoices(p: Prepared, currency: string, amount: Minor): OpenInvoice[] {
  const rows = p.exact.get(currency);
  if (!rows) return [];
  const near = tolerance(currency);
  const ids = new Set<string>();
  for (let i = lowerBound(rows.amounts, amount - near); i < rows.ids.length && rows.amounts[i]! <= amount + near; i++) ids.add(rows.ids[i]!);
  return [...ids].sort(order).map((id) => p.invoices.get(id)!);
}

