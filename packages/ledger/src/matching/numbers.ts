import { DIGITS, hasDigit, hasLetter, isDigits, joins, readText, slips, type Joined } from './text.js';

/** M-Pesa's account field, as Axyon's own prompt fills it: the number without marks, cut to 12. */
const MPESA_ACCOUNT_LENGTH = 12;

interface Numbered {
  id: string;
  key: string;
  /** Where the number itself has a mark: INV-2026-0041 is 3 and 7. */
  breaks: Set<number>;
  lead: string;
  digits: string;
  /** Letters and at least two digits, five characters or more. A bare "1023" proves nothing. */
  proving: boolean;
}

export interface NumberIndex {
  byKey: Map<string, Numbered[]>;
  byCut: Map<string, Numbered[]>;
  byLastFour: Map<string, Numbered[]>;
  /** Numbers of the usual shape, letters then digits, by their digits, and by their letters and digits. */
  byDigits: Map<string, Numbered[]>;
  /** The same, by their letters. */
  byLead: Map<string, Numbered[]>;
  /** All of that shape. */
  shaped: Numbered[];
}

export interface NumbersFound {
  full: Set<string>;
  cut: Set<string>;
  lastFour: Set<string>;
  /** Twelve characters, or four digits, that more than MANY open numbers share. They name none of them. */
  wideCut: Set<string>;
  wideLastFour: Set<string>;
  short: Set<string>;
  nearly: Set<string>;
  /** Something written like one of our numbers that is none of the open ones. */
  others: string[];
}

/** More open numbers than this behind one cut form or one ending, and it says nothing about which. */
const MANY = 50;

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

export function indexNumbers(items: readonly { id: string; number: string }[]): NumberIndex {
  const index: NumberIndex = { byKey: new Map(), byCut: new Map(), byLastFour: new Map(), byDigits: new Map(), byLead: new Map(), shaped: [] };
  for (const { id, number } of items) {
    const words = readText(number).words;
    const key = words.join('');
    if (!key) continue;
    const breaks = new Set<number>();
    let at = 0;
    for (const w of words) breaks.add((at += w.length));
    const digitsAt = key.search(/[0-9]/);
    const lead = digitsAt < 0 ? key : key.slice(0, digitsAt);
    const digits = digitsAt < 0 ? '' : key.slice(digitsAt);
    const digitCount = key.replace(/[^0-9]/g, '').length;
    const n: Numbered = { id, key, breaks, lead, digits, proving: hasLetter(key) && digitCount >= 2 && key.length >= 5 };
    push(index.byKey, key, n);
    if (key.length > MPESA_ACCOUNT_LENGTH) push(index.byCut, key.slice(0, MPESA_ACCOUNT_LENGTH), n);
    const four = key.slice(-4);
    if (four.length === 4 && isDigits(four)) push(index.byLastFour, four, n);
    if (lead && isDigits(digits)) {
      push(index.byLead, lead, n);
      push(index.byDigits, digits, n);
      push(index.byDigits, `${lead}${digits}`, n);
      index.shaped.push(n);
    }
  }
  return index;
}

/** Hostile text can repeat "INV" hundreds of times: after this many strangers there is no more to learn. */
const MAX_OTHERS = 5;

export function numbersIn(fields: readonly { words: readonly string[]; joined: readonly Joined[] }[], index: NumberIndex): NumbersFound {
  const found: NumbersFound = { full: new Set(), cut: new Set(), lastFour: new Set(), wideCut: new Set(), wideLastFour: new Set(), short: new Set(), nearly: new Set(), others: [] };
  for (const { words, joined } of fields) {
    const used = new Set<number>();
    for (const j of joined) {
      for (const n of index.byKey.get(j.text) ?? []) {
        // "INV-2026-004 1" joins to INV20260041, but breaks where our number never does.
        if (n.proving && j.breaks.every((b) => n.breaks.has(b))) {
          found.full.add(n.id);
          for (let i = j.from; i <= j.to; i++) used.add(i);
        } else if (!n.proving && j.from === j.to) found.short.add(n.id);
      }
      if (j.from === j.to && j.text.length === MPESA_ACCOUNT_LENGTH && hasDigit(j.text)) {
        const cut = index.byCut.get(j.text);
        if (cut) {
          add(cut, found.cut, found.wideCut, j.text);
          used.add(j.from);
        }
      }
    }
    let spoken = 0;
    for (let i = 0; i < words.length; i++) {
      if (used.has(i)) continue;
      strangerAt(words, i, used, index, found);
      if (!used.has(i) && SAYS_INVOICE.has(words[i]!) && spoken++ < MAX_SPOKEN) spokenAt(words, i, used, index, found);
      if (!used.has(i) && words[i]!.length === 4) add(index.byLastFour.get(words[i]!) ?? [], found.lastFour, found.wideLastFour, words[i]!);
    }
  }
  // Once a number is there in full, stray digits say nothing about the others.
  if (found.full.size) {
    found.lastFour.clear();
    found.wideLastFour.clear();
    found.short.clear();
  }
  for (const id of found.full) for (const set of [found.cut, found.nearly]) set.delete(id);
  return found;
}

function add(list: readonly Numbered[], to: Set<string>, wide: Set<string>, key: string): void {
  if (list.length > MANY) wide.add(key);
  else for (const n of list) to.add(n.id);
}

function addNearly(found: NumbersFound, list: readonly Numbered[] | undefined): void {
  for (const n of list ?? []) {
    if (found.nearly.size >= MANY) return;
    found.nearly.add(n.id);
  }
}

/** Our letters followed by digits that are no open number: another invoice, or a slip in ours. */
function strangerAt(words: readonly string[], i: number, used: Set<number>, index: NumberIndex, found: NumbersFound): void {
  let lead = '';
  for (let k = i; k < words.length && k < i + 3; k++) {
    const word = words[k]!;
    const at = word.search(/[0-9]/);
    lead += at < 0 ? word : word.slice(0, at);
    if (lead.length > 24 || at === 0) return;
    const ours = index.byLead.get(lead);
    let next = k + 1;
    let digits = at < 0 ? '' : word.slice(at);
    if (at < 0 && ours && next < words.length && isDigits(words[next]!)) digits = words[next++]!;
    if (!digits) {
      if (at < 0) continue;
      return;
    }
    if (!ours || !isDigits(digits)) return;

    const first = digits;
    const longest = Math.max(...lengthsOf(ours));
    while (digits.length < longest && next < words.length && isDigits(words[next]!) && digits.length + words[next]!.length <= longest) digits += words[next++]!;
    const whole = lengthsOf(ours).has(digits.length) ? digits : first;
    if (whole === first && first.length <= 4) {
      // "INV 41" and "INV-0041": the end of a number, when an open one ends that way.
      const ends = (index.byLastFour.get(first.padStart(4, '0')) ?? []).filter((n) => n.lead === lead);
      if (ends.length) {
        add(ends, found.lastFour, found.wideLastFour, first.padStart(4, '0'));
        for (let u = i; u < next; u++) used.add(u);
        return;
      }
    }
    if (found.others.length >= MAX_OTHERS) return;
    for (let u = i; u < next; u++) used.add(u);
    found.others.push((lead + whole).slice(0, 24));
    if (lengthsOf(ours).has(whole.length)) for (const d of [whole, ...slips(whole, DIGITS)]) addNearly(found, index.byDigits.get(lead + d));
    return;
  }
}

const SAYS_INVOICE = new Set(['INV', 'INVOICE', 'INVOICES']);
/** How many times one field may say "invoice" before the rest is ignored. */
const MAX_SPOKEN = 10;
const SAYS_NUMBER = new Set(['NO', 'NUMBER', 'NUM', 'REF']);

/** "Invoice no. 41" and "INVOICE 2026 0041": weak when an open number ends that way, a stranger when none does. */
function spokenAt(words: readonly string[], i: number, used: Set<number>, index: NumberIndex, found: NumbersFound): void {
  if (!index.shaped.length) return;
  const start = SAYS_NUMBER.has(words[i + 1] ?? '') ? i + 2 : i + 1;
  const first = words[start] ?? '';
  if (!isDigits(first) || first.length > 20) return;
  const all = index.shaped;
  const next = words[start + 1] ?? '';
  const pair = isDigits(next) ? first + next : first;
  const written = [...new Set([first, pair])].flatMap((d) => index.byDigits.get(d) ?? []);
  const ends = written.length ? written : first.length <= 4 ? index.byLastFour.get(first.padStart(4, '0')) ?? [] : [];
  add(ends, found.lastFour, found.wideLastFour, first.padStart(4, '0').slice(-4));
  used.add(i).add(start);
  if (written.some((n) => n.digits !== first)) used.add(start + 1);
  if (ends.length || found.others.length >= MAX_OTHERS) return;
  const whole = lengthsOf(all).has(pair.length) ? pair : first;
  found.others.push(whole.slice(0, 24));
  if (lengthsOf(all).has(whole.length)) for (const d of slips(whole, DIGITS)) addNearly(found, index.byDigits.get(d));
  if (first.length === 4) for (const d of slips(first, DIGITS)) addNearly(found, index.byLastFour.get(d));
}

const lengths = new WeakMap<readonly Numbered[], Set<number>>();
function lengthsOf(list: readonly Numbered[]): Set<number> {
  let set = lengths.get(list);
  if (!set) lengths.set(list, (set = new Set(list.map((n) => n.digits.length))));
  return set;
}

export const readField = (value: string | null | undefined) => {
  const { words, cut } = readText(value);
  return { words, cut, joined: joins(words) };
};
