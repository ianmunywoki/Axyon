/**
 * Reading hostile text. Everything here is a plain walk over characters or a lookup in a table: no
 * pattern is ever built from a statement's text, and the work per line has a fixed ceiling.
 */

/** Characters of one text field that are read. The import keeps 500; the rest is ignored and noted. */
export const MAX_TEXT = 1_000;
/** The most words joined to find a reference or a number written with spaces or dashes. */
const MAX_JOIN = 5;
const MAX_JOINED = 48;

export interface ReadText {
  /** Capital letters and digits, split at everything else. A letter of another alphabet stays in its word. */
  words: string[];
  cut: boolean;
}

/** Characters that vanish instead of splitting a word: accents, apostrophes, and invisible marks. */
function vanishes(c: number): boolean {
  return (c >= 0x300 && c <= 0x36f) || c === 0x27 || c === 0x60 || c === 0x2bc || c === 0x2018 || c === 0x2019
    || c === 0xad || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2060 && c <= 0x2069) || c === 0xfeff;
}

const isLetter = (text: string, i: number): boolean => /^[\p{L}\p{N}]$/u.test(String.fromCodePoint(text.codePointAt(i)!));

export function readText(value: string | null | undefined): ReadText {
  if (!value) return { words: [], cut: false };
  let cut = value.length > MAX_TEXT;
  // Cut first: decomposing can make text up to 18 times longer, so the result is cut as well.
  let text = (cut ? value.slice(0, MAX_TEXT) : value).normalize('NFKD').toUpperCase();
  if (text.length > MAX_TEXT * 2) {
    text = text.slice(0, MAX_TEXT * 2);
    cut = true;
  }
  const words: string[] = [];
  let word = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90)) word += text[i];
    // Kept, never folded: INV-2026-004 and a Cyrillic letter that looks like a 3 is not INV-2026-004.
    else if (c > 127 && !vanishes(c) && isLetter(text, i)) {
      word += text[i];
      if (c >= 0xd800 && c <= 0xdbff) word += text[++i] ?? '';
    }
    else if (word && !vanishes(c)) {
      words.push(word);
      word = '';
    }
  }
  // A word at the cut may be only half there: INV-2026-00411 must never read as INV-2026-0041.
  if (word && !cut) words.push(word);
  return { words, cut };
}

export const compact = (value: string): string => readText(value).words.join('');

export const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const hasDigit = (s: string): boolean => /[0-9]/.test(s);
export const hasLetter = (s: string): boolean => /[A-Z]/.test(s);
export const isDigits = (s: string): boolean => /^[0-9]+$/.test(s);

export interface Joined {
  text: string;
  /** Where the words met, as positions in `text`. */
  breaks: number[];
  from: number;
  to: number;
}

/** Every run of one to five neighbouring words, joined. At most five per word. */
export function joins(words: readonly string[]): Joined[] {
  const out: Joined[] = [];
  for (let i = 0; i < words.length; i++) {
    let text = '';
    const breaks: number[] = [];
    for (let j = i; j < words.length && j < i + MAX_JOIN; j++) {
      if (j > i) breaks.push(text.length);
      text += words[j];
      if (text.length > MAX_JOINED) break;
      out.push({ text, breaks: [...breaks], from: i, to: j });
    }
  }
  return out;
}

/** Do these words, joined, hold this text from the start of one word to the end of another? For text longer than joins() reaches. */
export function holds(words: readonly string[], text: string): boolean {
  for (let i = 0; i < words.length; i++) {
    let at = 0;
    for (let j = i; j < words.length && at < text.length && text.startsWith(words[j]!, at); j++) at += words[j]!.length;
    if (at === text.length) return true;
  }
  return false;
}

/** Marks the words that, joined, make up one of these texts. */
export function cover(words: readonly string[], text: string, used: Set<number>): void {
  if (!text) return;
  for (let i = 0; i < words.length; i++) {
    let at = 0;
    let j = i;
    for (; j < words.length && at < text.length && text.startsWith(words[j]!, at); j++) at += words[j]!.length;
    if (at === text.length) for (let k = i; k < j; k++) used.add(k);
  }
}

/** One slip of the finger apart: a single character changed, or two neighbours swapped. */
export function nearlySame(a: string, b: string): boolean {
  if (a.length !== b.length || a === b) return false;
  let first = -1;
  let second = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (first < 0) first = i;
    else if (second < 0) second = i;
    else return false;
  }
  return second < 0 || (second === first + 1 && a[first] === b[second] && a[second] === b[first]);
}

/** Every string nearlySame would accept for a code: letters and digits, one changed or two neighbours swapped. */
export function slips(code: string, alphabet: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < code.length; i++) {
    for (const c of alphabet) if (code[i] !== c) out.push(code.slice(0, i) + c + code.slice(i + 1));
    if (i + 1 < code.length && code[i] !== code[i + 1]) out.push(code.slice(0, i) + code[i + 1]! + code[i]! + code.slice(i + 2));
  }
  return out;
}
export const DIGITS = '0123456789';
export const LETTERS_AND_DIGITS = `ABCDEFGHIJKLMNOPQRSTUVWXYZ${DIGITS}`;

/**
 * The form in which a payer or a charge is remembered: the cleaned text without the words that hold
 * digits (references, dates and phone numbers change every time). Empty when too little is left to
 * be worth remembering; an empty pattern never matches anything.
 */
export function memoryPattern(value: string | null | undefined): string {
  const kept = readText(value).words.filter((w) => !hasDigit(w)).join(' ').slice(0, 120).trim();
  return kept.replaceAll(' ', '').length >= 4 ? kept : '';
}

/* ---------------------------------------------------------------- Names */

export const NAME_NOISE = new Set(['LTD', 'LIMITED', 'PLC', 'LLP', 'INC', 'CO', 'COMPANY', 'THE', 'AND', 'OF', 'KENYA', 'KE', 'MR', 'MRS', 'MS', 'DR']);

/** The words of a name that say who it is. Empty when nothing is left that could prove anything. */
export function nameWords(name: string): string[] {
  const words = [...new Set(readText(name).words.filter((w) => !NAME_NOISE.has(w)))];
  return words.join('').length >= 4 ? words : [];
}

export interface NameIndex {
  /** Each name once, under its rarest word: half the clients of a school may start with "St". */
  byWord: Map<string, { id: string; words: string[] }[]>;
}

export function indexNames(named: readonly { id: string; name: string }[]): NameIndex {
  const names = new Map<string, { id: string; words: string[] }>();
  for (const { id, name } of named) {
    const words = nameWords(name);
    if (words.length) names.set(`${id}\n${words.join(' ')}`, { id, words });
  }
  const uses = new Map<string, number>();
  for (const { words } of names.values()) for (const w of words) uses.set(w, (uses.get(w) ?? 0) + 1);
  const byWord: NameIndex['byWord'] = new Map();
  for (const n of names.values()) {
    // Never under the last of several words: a bank may have cut that one.
    const sure = n.words.length > 1 ? n.words.slice(0, -1) : n.words;
    const rarest = sure.reduce((a, b) => (uses.get(b)! < uses.get(a)! ? b : a));
    const list = byWord.get(rarest);
    if (list) list.push(n);
    else byWord.set(rarest, [n]);
  }
  return { byWord };
}

/**
 * Whose whole name is in one of the fields, in any order. A bank that cuts the narration may cut
 * the name's last word: four letters of it, at the very end of the field, are enough.
 */
export function namesIn(fields: readonly (readonly string[])[], index: NameIndex): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const words of fields) {
    const here = new Set(words);
    const end = words[words.length - 1] ?? '';
    for (const w of here) {
      for (const named of index.byWord.get(w) ?? []) {
        const last = named.words.length - 1;
        const agrees = named.words.every((n, i) => here.has(n) || (i === last && i > 0 && end.length >= 4 && n.startsWith(end)));
        if (agrees) found.set(named.id, named.words);
      }
    }
  }
  return found;
}
