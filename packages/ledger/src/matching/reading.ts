import { assertMinor } from '../money.js';
import { LedgerError } from '../errors.js';
import { dayNumber } from './days.js';
import { numbersIn, readField, type NumbersFound } from './numbers.js';
import { assertCurrency, cleanRefs, type Prepared, type Ref } from './prepare.js';
import { memoryPattern, namesIn, order, type Joined } from './text.js';
import type { MatchAccount, MatchLevel, MatchLine, MatchReason, MatchTarget, MoneyAccountKind, RaiseHint } from './types.js';

/** Everything the engine takes from a line's text, read once. */
export interface Reading {
  line: MatchLine;
  day: number;
  account: MatchAccount;
  moneyIn: boolean;
  fields: { words: string[]; joined: Joined[] }[];
  /** Every word, and every run of up to five neighbouring words, joined. */
  said: Set<string>;
  refs: Ref[];
  linked: string;
  invoices: NumbersFound;
  bills: NumbersFound;
  /** Clients whose whole name is in the text, and the words of that name. */
  clients: Map<string, string[]>;
  /** The same for suppliers with open bills. Each is known by its name, not by a bill. */
  suppliers: Map<string, string[]>;
  /** The one client people said this payer pays for. */
  learned: string | null;
  payerNamed: boolean;
  reversalWord: string | null;
  /** The line this one repeats, when its reference was already matched for the same money. */
  repeats: string | null;
  cut: boolean;
}

const REVERSAL_WORDS = ['REVERSAL', 'REVERSED', 'RETURNED', 'RVSL', 'BOUNCED', 'DISHONOURED'];

export function read(line: MatchLine, p: Prepared): Reading {
  assertMinor(line.amount);
  if (line.amount === 0) throw new LedgerError('INVALID_AMOUNT', 'A statement line of nil has nothing to match');
  const day = dayNumber(line.date);
  assertCurrency(line.currency);
  for (const text of [line.description, line.payerText, line.accountText, line.linkedReference, ...(line.references ?? []).map((r) => r.value)]) {
    if (text !== null && text !== undefined && typeof text !== 'string') throw new LedgerError('INVALID_LINE', 'The text of a statement line must be text');
  }
  const account = p.accounts.get(line.moneyAccountId);
  if (!account) throw new LedgerError('UNKNOWN_ACCOUNT', 'The line is on a money account that was not given');

  const stated = (line.references ?? []).slice(0, 10);
  const fields = [line.description, line.payerText, line.accountText, ...stated.map((r) => r.value)].map(readField);
  const refs = cleanRefs(stated);
  const said = new Set(fields.flatMap((f) => f.joined.map((j) => j.text)));
  const names = fields.slice(0, 3).map((f) => f.words);

  const payer = memoryPattern(line.payerText);
  const learned = p.payers.get(payer || memoryPattern(line.description));
  let repeats: string | null = null;
  for (const r of refs) {
    if (!isProof(r)) continue;
    repeats ??= p.matchedByRef.get(`${r.scope}\n${r.value}`)?.find((m) => m.id !== line.id && m.moneyAccountId === line.moneyAccountId && m.amount === line.amount)?.id ?? null;
  }
  return {
    line, day, account, moneyIn: line.amount > 0, fields, said, refs,
    linked: readField(line.linkedReference).words.join(''),
    invoices: numbersIn(fields, p.invoiceNumbers),
    bills: numbersIn(fields, p.billNumbers),
    clients: namesIn(names, p.clientNames),
    suppliers: namesIn(names, p.suppliers),
    // One payer taught for two clients teaches nothing.
    learned: learned?.size === 1 ? [...learned][0]! : null,
    payerNamed: payer !== '',
    reversalWord: REVERSAL_WORDS.find((w) => said.has(w)) ?? null,
    repeats,
    cut: fields.some((f) => f.cut),
  };
}

/** A reference from its own column proves a match when it is long enough not to be chance: a cheque number is 6 digits. */
export function isProof(ref: Ref): boolean {
  return ref.value.length >= 6 && /[0-9]/.test(ref.value);
}

/** Calendar days between the bank's date and the books' (design 5.6, step 1). A Paystack payout has five working days. */
export const WINDOW_DAYS: Readonly<Record<MoneyAccountKind, number>> = { mpesa: 1, bank: 3, paystack: 3, wise: 2 };
export const PAYOUT_WORKING_DAYS = 5;

/**
 * A list without what is spoken for. Worked out once for each list and each pass over the statement,
 * not once for each line.
 */
export function freeOf<T extends { claims: string[] }>(list: readonly T[] | undefined, control: Control): readonly T[] {
  if (!list || !control.taken.size) return list ?? [];
  const cache = (control.free ??= new Map());
  let got = cache.get(list) as readonly T[] | undefined;
  if (!got) cache.set(list, (got = list.filter((x) => !x.claims.some((c) => control.taken.has(c)))));
  return got;
}

/** What the lines around this one already settled (see suggestForAll). */
export interface Control {
  /** Kept by freeOf. */
  free?: Map<object, readonly unknown[]>;
  /** Spoken for by another line's proof: not offered here at all. */
  taken: ReadonlySet<string>;
  /** Wanted by several lines at once: held at Possible. */
  contested: ReadonlySet<string>;
}

/** The most suggestions of one kind worth writing out: more than a person is shown. */
export const WRITTEN = 10;

export interface Draft {
  key: string;
  level: MatchLevel;
  target: MatchTarget;
  reasons: MatchReason[];
  toRaise: RaiseHint[];
  /** What this suggestion would use up. */
  claims: string[];
  /** An entry the line's own reference points at, whatever the amount: its money is already recorded. */
  held?: boolean;
  /** Order among equals of one level: lower first, compared left to right. */
  rank: (number | string)[];
}

export const claim = {
  entry: (id: string) => `entry:${id}`,
  settlement: (id: string) => `settlement:${id}`,
  invoice: (id: string) => `invoice:${id}`,
  bill: (id: string) => `bill:${id}`,
  mirror: (id: string) => `mirror:${id}`,
  earlier: (id: string) => `earlier:${id}`,
};

/** Hold a suggestion at Possible, saying why. */
export function hold(d: Draft, reason: MatchReason): void {
  d.level = 'possible';
  if (!d.reasons.some((r) => r.code === reason.code)) d.reasons.push(reason);
  if (!d.toRaise.includes('person_decides')) d.toRaise.push('person_decides');
}

/** What holds any suggestion for this line back, whatever kind it is. */
export function settle(d: Draft, r: Reading, p: Prepared, control: Control): Draft {
  if (r.repeats) hold(d, { code: 'line_seen_before', lineId: r.repeats });
  if (d.claims.some((c) => control.contested.has(c))) hold(d, { code: 'another_line_fits_too' });
  if (p.cut) hold(d, { code: 'too_many_to_compare' });
  return d;
}

const LEVELS: readonly MatchLevel[] = ['certain', 'strong', 'likely', 'possible'];
export const levelRank = (l: MatchLevel): number => LEVELS.indexOf(l);

export function compareDrafts(a: Draft, b: Draft): number {
  const level = levelRank(a.level) - levelRank(b.level);
  if (level) return level;
  for (let i = 0; i < Math.min(a.rank.length, b.rank.length); i++) {
    const x = a.rank[i]!;
    const y = b.rank[i]!;
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : order(String(x), String(y));
    if (c) return c;
  }
  return order(a.key, b.key);
}
