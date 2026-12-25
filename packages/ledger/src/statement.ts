// Reading a bank or M-Pesa statement (Gate 2 design, 5.3 to 5.5): rows of text cells in, statement
// lines out. Pure: no database, no clock, no network. The API decides with it, from rows it treats as
// untrusted; the browser uses the same code to show "Read as" while a person sets the columns.
//
// Rules it keeps:
//  - Money goes from text to whole cents as digits. No floating point anywhere.
//  - A date is read only in the order the mapping states. Nothing guesses day-first or month-first.
//  - A row that can't be read is named with its reason. A row left out (a total, a failed payment) is
//    listed too. No row disappears.

export const STATEMENT_LIMITS = {
  /** Rows in one file, headings and everything above them included. */
  rows: 5000,
  columns: 40,
  /** Characters in one cell. */
  cell: 500,
  /** How far down the headings may be: banks put the account's name and dates above them. */
  headingsWithin: 50,
  descriptionColumns: 5,
  leaveOut: 12,
  leaveOutWord: 40,
  /** KES 10 billion in cents, the most any amount in Axyon may be. */
  amount: 1_000_000_000_000,
} as const;

// ------------------------------------------------------------------ text

const HIDDEN = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u034f\u17b4\u17b5\u180b-\u180d\u180f\ufe00-\ufe0f\u{e0000}-\u{e0fff}]/gu;
/** Controls, and characters drawn as an empty space. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u115f\u1160\u2800\u3164\uffa0]/g;
const LONE_SURROGATE = /\p{Surrogate}/gu;

/**
 * Statement text as Axyon keeps it: one line, with no control, zero-width or direction-changing
 * characters (which can make text read as something else), spaces collapsed, at most 500 characters.
 * A first character like "=" stays: it is honest bank text, and csvText makes it safe on the way out.
 */
export function cleanStatementText(raw: string, max: number = STATEMENT_LIMITS.cell): string {
  return raw.replace(HIDDEN, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max).replace(LONE_SURROGATE, '\ufffd').trim();
}

const digitsLeft = (m: string) => `***${m.replace(/\D/g, '').slice(-3)}`;
/** The ways a Kenyan number is written: after 254, after 0 (also in brackets, or in pairs), or with neither. Never one that could be a date. */
const KENYAN = new RegExp([
  '(?<!\\w)\\+?254[ .-]?(?:\\(0\\)[ .-]?)?[17]\\d{2}[ .-]?\\d{3}[ .-]?\\d{3}(?!\\w)',
  '(?<!\\w)(?:0[ -]?[17]\\d{2}|\\(0[17]\\d{2}\\))[ .-]?(?:\\d{3}[ .-]?\\d{3}|\\d{2}[ .-]\\d{2}[ .-]\\d{2})(?!\\w)',
  '(?<!\\w)0[17]([ .-])\\d{2}\\1\\d{2}\\1\\d{2}\\1\\d{2}(?!\\w)',
  '(?<![\\w.,-])(?:7\\d{8}|1[01]\\d{7})(?![\\w-]|[.,]\\d)',
].join('|'), 'g');
const CALLED_REFERENCE = /\bref(?:erence)?\.?(?: ?(?:no|number)\.?)?[ :#]*$/i;

/**
 * Phone numbers cut to their last three digits: 0712 345 678 and +254712345678 become ***678. A
 * 10-digit number starting 01 stays when the text itself calls it a reference ("Ref 0100012345").
 */
export function maskPhones(text: string): string {
  return text
    .replace(KENYAN, (m, _pair, at: number, whole: string) => (/^01\d{8}$/.test(m) && CALLED_REFERENCE.test(whole.slice(Math.max(0, at - 24), at)) ? m : digitsLeft(m)))
    .replace(/(?<![\w+])\+\d[\d -]{7,15}\d(?!\w)/g, digitsLeft);
}

// ----------------------------------------------------------------- money

export type DecimalMark = '.' | ',';
export type Parsed<T> = { ok: true; value: T } | { ok: false; problem: string };

const GROUPED: Record<DecimalMark, RegExp> = {
  '.': /^(\d{1,3}(?:,\d{3})+|\d{1,3}(?: \d{3})+|\d{1,3}(?:'\d{3})+|\d*)(?:\.(\d+))?$/,
  ',': /^(\d{1,3}(?:\.\d{3})+|\d{1,3}(?: \d{3})+|\d{1,3}(?:'\d{3})+|\d*)(?:,(\d+))?$/,
};

/**
 * An amount as a statement writes it, in cents, or null for an empty cell (or a lone dash). Takes
 * thousands separators, KES or KSh in front, and a negative as a minus before or after, brackets, or a
 * trailing DR (a trailing CR is a plus). Anything else is a problem, never a guess.
 */
export function parseStatementAmount(raw: string, decimal: DecimalMark): Parsed<number | null> {
  const shown = cleanStatementText(raw, 60);
  let s = shown.replace(/[\u2012-\u2015\u2212\uff0d]/g, '-').replace(/\u2019/g, "'");
  if (s === '' || s === '-') return { ok: true, value: null };
  const bad = (why: string): Parsed<number | null> => ({ ok: false, problem: `“${shown.slice(0, 30)}” ${why}` });
  const signs: number[] = [];
  const brackets = /^\((.*)\)$/.exec(s);
  if (brackets) {
    signs.push(-1);
    s = brackets[1]!.trim();
  }
  const word = /^(.*\d)\s*(DR|CR)\.?$/i.exec(s);
  if (word) {
    signs.push(word[2]!.toUpperCase() === 'DR' ? -1 : 1);
    s = word[1]!;
  }
  const lead = (): void => {
    const m = /^([+-])\s*/.exec(s);
    if (m) {
      signs.push(m[1] === '-' ? -1 : 1);
      s = s.slice(m[0].length);
    }
  };
  lead();
  s = s.replace(/^(?:KES|KSHS?)\b\.?\s*/i, '');
  lead();
  if (/\d-$/.test(s)) {
    signs.push(-1);
    s = s.slice(0, -1);
  }
  if (signs.length > 1) return bad('has more than one sign');
  const m = GROUPED[decimal].exec(s.trim());
  if (!m || (!m[1] && !m[2])) return bad(`is not an amount written like ${decimal === '.' ? '1,234.50' : '1.234,50'}`);
  if ((m[2] ?? '').length > 2) return bad('has more than two decimal places');
  const whole = (m[1] ?? '').replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  if (whole.length > 11) return bad('is larger than Axyon can hold');
  const cents = Number(`${whole || '0'}${(m[2] ?? '').padEnd(2, '0')}`);
  if (cents > STATEMENT_LIMITS.amount) return bad('is larger than Axyon can hold');
  return { ok: true, value: cents === 0 ? 0 : cents * (signs[0] ?? 1) };
}

// ----------------------------------------------------------------- dates

/** The order a statement writes its dates in: day, month, year; month, day, year; or year, month, day. */
export type DateOrder = 'dmy' | 'mdy' | 'ymd';
export const DATE_ORDERS: readonly DateOrder[] = ['dmy', 'ymd', 'mdy'];
export interface StatementDate { date: string; time: string | null }

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const monthOf = (word: string): number => {
  const w = word.toLowerCase();
  return w === 'sept' ? 9 : w.length === 3 || MONTHS.includes(w) ? MONTHS.findIndex((m) => m.startsWith(w)) + 1 : 0;
};
const TIME = /[ T,]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?: ?([AP])\.?M\.?)?$/i;

/** A date (and its time, if there) read in one stated order, or null. A month written as a word needs no order. */
export function parseStatementDate(raw: string, order: DateOrder): StatementDate | null {
  let s = cleanStatementText(raw, 60);
  let time: string | null = null;
  const t = TIME.exec(s);
  if (t) {
    let h = Number(t[1]);
    if (t[4]) {
      if (h < 1 || h > 12) return null;
      h = (h % 12) + (t[4].toUpperCase() === 'P' ? 12 : 0);
    }
    if (h > 23 || Number(t[2]) > 59 || Number(t[3] ?? 0) > 59) return null;
    time = `${String(h).padStart(2, '0')}:${t[2]}:${t[3] ?? '00'}`;
    s = s.slice(0, t.index);
  }
  let y = '';
  let m = 0;
  let d = 0;
  const words = /^(\d{1,2})[ /.-]?([A-Za-z]{3,9})\.?,?[ /.-]?(\d{4}|\d{2})$/.exec(s);
  const american = /^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/.exec(s);
  const figures = /^(\d{1,4})([ /.-])(\d{1,2})\2(\d{1,4})$/.exec(s);
  const joined = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (words) [y, m, d] = [words[3]!, monthOf(words[2]!), Number(words[1])];
  else if (american) [y, m, d] = [american[3]!, monthOf(american[1]!), Number(american[2])];
  else if (joined && order === 'ymd') [y, m, d] = [joined[1]!, Number(joined[2]), Number(joined[3])];
  else if (figures) {
    const [a, b, c] = [figures[1]!, figures[3]!, figures[4]!];
    if (order === 'ymd') {
      if (a.length !== 4 || c.length > 2) return null;
      [y, m, d] = [a, Number(b), Number(c)];
    } else {
      if (a.length > 2 || (c.length !== 2 && c.length !== 4)) return null;
      [y, m, d] = order === 'dmy' ? [c, Number(b), Number(a)] : [c, Number(a), Number(b)];
    }
  } else return null;
  const year = y.length === 2 ? 2000 + Number(y) : Number(y);
  if (year < 2000 || year > 2099 || m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(year, m, 0)).getUTCDate()) return null;
  return { date: `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, time };
}

/**
 * The orders that read every one of these dates, and whether the choice between them changes a date.
 * When it does (a file where no day is above 12), a person must say which: Axyon never picks.
 */
export function dateOrdersFor(values: readonly string[]): { orders: DateOrder[]; ambiguous: boolean } {
  const cells = values.filter((v) => cleanStatementText(v) !== '');
  if (!cells.length) return { orders: [], ambiguous: false };
  const read = DATE_ORDERS.map((o) => ({ o, dates: cells.map((v) => parseStatementDate(v, o)?.date ?? null) })).filter((r) => r.dates.every((d) => d !== null));
  return { orders: read.map((r) => r.o), ambiguous: new Set(read.map((r) => r.dates.join())).size > 1 };
}

// --------------------------------------------------------------- mapping

export type AmountColumns =
  /** Two columns. `outMinus`: money out is written with a minus (M-Pesa does); then every one must be. */
  | { kind: 'columns'; out: number; in: number; outMinus: boolean }
  /** One column with a sign: minus, brackets or DR for money out. */
  | { kind: 'signed'; column: number }
  /** One column without a sign, and another that says DR or CR. */
  | { kind: 'flagged'; column: number; flag: number };

/** How one money account's file is read. Columns count from 0. */
export interface StatementMapping {
  date: number;
  dateOrder: DateOrder;
  valueDate: number | null;
  description: number[];
  reference: number | null;
  /** The bank's own id for a transaction (M-Pesa's Receipt No.). */
  bankId: number | null;
  payer: number | null;
  amount: AmountColumns;
  balance: number | null;
  decimal: DecimalMark;
  /** Only rows whose status is this word are money that moved (M-Pesa lists failed payments too). */
  status: { column: number; keep: string } | null;
  /** Words that start a row that isn't a line: a total, a balance brought forward. */
  leaveOut: string[];
}

export const USUAL_LEAVE_OUT = ['total', 'totals', 'grand total', 'sub total', 'opening balance', 'closing balance', 'balance b f', 'balance c f', 'balance brought forward', 'balance carried forward'];

/** A heading (or a word to match) with only its letters and digits, in lower case. */
export const plainWords = (s: string): string => cleanStatementText(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The headings of a file, in order: a mapping is used only for a file with exactly these. */
export function headingSignature(cells: readonly string[]): string {
  const plain = cells.map(plainWords);
  while (plain.length && plain[plain.length - 1] === '') plain.pop();
  return plain.join('|');
}

/** The row holding these headings, near the top of the file, or -1. */
export function findHeadings(rows: readonly (readonly string[])[], signature: string): number {
  if (!signature) return -1;
  return rows.slice(0, STATEMENT_LIMITS.headingsWithin).findIndex((r) => headingSignature(r) === signature);
}

/** Check a mapping sent by anyone, and build it again from only what is known. `columns`: how many headings there are. */
export function cleanMapping(input: unknown, columns: number): Parsed<StatementMapping> {
  const no = (problem: string): Parsed<StatementMapping> => ({ ok: false, problem });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return no('Say which column is which.');
  const v = input as Record<string, unknown>;
  const col = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < columns;
  const orNone = (x: unknown): number | null | undefined => (x === null || x === undefined ? null : col(x) ? x : undefined);
  if (!col(v.date)) return no('Choose the column with the date.');
  if (!DATE_ORDERS.includes(v.dateOrder as DateOrder)) return no('Say how the dates are written: day first, year first or month first.');
  if (v.decimal !== '.' && v.decimal !== ',') return no('Say how amounts are written: 1,234.50 or 1.234,50.');
  if (!Array.isArray(v.description) || v.description.length < 1 || v.description.length > STATEMENT_LIMITS.descriptionColumns || !v.description.every(col)
      || new Set(v.description).size !== v.description.length) return no(`Choose the column with the details (up to ${STATEMENT_LIMITS.descriptionColumns}).`);
  const optional = { valueDate: orNone(v.valueDate), reference: orNone(v.reference), bankId: orNone(v.bankId), payer: orNone(v.payer), balance: orNone(v.balance) };
  if (Object.values(optional).includes(undefined)) return no('One of the columns chosen is not in this file.');
  const a = v.amount as Record<string, unknown> | null | undefined;
  let amount: AmountColumns;
  if (a?.kind === 'columns' && col(a.out) && col(a.in) && typeof a.outMinus === 'boolean') amount = { kind: 'columns', out: a.out, in: a.in, outMinus: a.outMinus };
  else if (a?.kind === 'signed' && col(a.column)) amount = { kind: 'signed', column: a.column };
  else if (a?.kind === 'flagged' && col(a.column) && col(a.flag)) amount = { kind: 'flagged', column: a.column, flag: a.flag };
  else return no('Choose the column or columns with the amounts.');
  let status: StatementMapping['status'] = null;
  if (v.status !== null && v.status !== undefined) {
    const st = v.status as Record<string, unknown>;
    const keep = typeof st.keep === 'string' ? plainWords(st.keep).slice(0, 40) : '';
    if (!col(st.column) || !keep) return no('Say which word in the status column means the payment went through.');
    status = { column: st.column, keep };
  }
  if (!Array.isArray(v.leaveOut) || v.leaveOut.length > STATEMENT_LIMITS.leaveOut) return no(`Up to ${STATEMENT_LIMITS.leaveOut} words for rows to leave out.`);
  const leaveOut: string[] = [];
  for (const w of v.leaveOut) {
    const plain = typeof w === 'string' && w.length <= STATEMENT_LIMITS.leaveOutWord ? plainWords(w) : '';
    if (plain.length < 3) return no(`A word for rows to leave out is 3 to ${STATEMENT_LIMITS.leaveOutWord} characters.`);
    if (!leaveOut.includes(plain)) leaveOut.push(plain);
  }
  // One column, one job: the same column as money out and balance would read, and be wrong.
  const single = [v.date, optional.valueDate, optional.balance, status?.column ?? null, ...Object.values(amount).filter((x) => typeof x === 'number')].filter((x) => x !== null) as number[];
  const figures = [optional.balance, ...Object.values(amount).filter((x) => typeof x === 'number')] as (number | null)[];
  if (new Set(single).size !== single.length) return no('One column is chosen for two different things.');
  if ([...v.description as number[], optional.reference, optional.bankId, optional.payer].some((c) => c !== null && figures.includes(c as number))) return no('A column of amounts can’t also be the details or a reference.');
  return {
    ok: true,
    value: {
      date: v.date, dateOrder: v.dateOrder as DateOrder, description: [...v.description as number[]], ...(optional as { valueDate: number | null; reference: number | null; bankId: number | null; payer: number | null; balance: number | null }),
      amount, decimal: v.decimal, status, leaveOut,
    },
  };
}

// --------------------------------------------------------------- reading

export interface StatementLine {
  /** Its row in the file, counting from 1 as a spreadsheet does. */
  row: number;
  date: string;
  valueDate: string | null;
  time: string | null;
  /** Cents: money in is above zero, money out below. */
  amount: number;
  balance: number | null;
  description: string;
  reference: string | null;
  bankId: string | null;
  payer: string | null;
}

export interface StatementReading {
  /** The row of the headings, counting from 1. */
  headingsRow: number;
  /** Oldest first, whichever way the file ran. */
  lines: StatementLine[];
  newestFirst: boolean;
  problems: { row: number; message: string }[];
  leftOut: { row: number; why: 'word' | 'status' | 'headings'; text: string }[];
  hasBalance: boolean;
  /** The balance before the first line and after the last, when every balance was read. */
  opening: number | null;
  closing: number | null;
  /** The first line whose balance doesn't follow from the one before it. */
  chainBreak: { row: number; expected: number; found: number } | null;
  from: string | null;
  to: string | null;
}

function firstBreak(lines: readonly StatementLine[]): StatementReading['chainBreak'] {
  for (let i = 1; i < lines.length; i++) {
    const expected = lines[i - 1]!.balance! + lines[i]!.amount;
    if (lines[i]!.balance !== expected) return { row: lines[i]!.row, expected, found: lines[i]!.balance! };
  }
  return null;
}

/** A whole row's text, before it is cut to what is kept. */
const L_JOINED = STATEMENT_LIMITS.columns * (STATEMENT_LIMITS.cell + 3);
const FLAG_OUT = new Set(['dr', 'd', 'debit', 'withdrawal', 'out']);
const FLAG_IN = new Set(['cr', 'c', 'credit', 'deposit', 'in']);

function readAmount(cell: (i: number) => string, m: StatementMapping): Parsed<number | null> {
  const a = m.amount;
  if (a.kind === 'signed') return parseStatementAmount(cell(a.column), m.decimal);
  if (a.kind === 'flagged') {
    const n = parseStatementAmount(cell(a.column), m.decimal);
    if (!n.ok || n.value === null || n.value === 0) return n;
    if (n.value < 0) return { ok: false, problem: 'The amount has a sign, and so does the column beside it' };
    const flag = plainWords(cell(a.flag));
    if (FLAG_OUT.has(flag)) return { ok: true, value: -n.value };
    if (FLAG_IN.has(flag)) return { ok: true, value: n.value };
    return { ok: false, problem: `“${cleanStatementText(cell(a.flag), 20)}” doesn’t say whether the money went out (DR) or came in (CR)` };
  }
  const out = parseStatementAmount(cell(a.out), m.decimal);
  if (!out.ok) return out;
  const inn = parseStatementAmount(cell(a.in), m.decimal);
  if (!inn.ok) return inn;
  if (out.value && inn.value) return { ok: false, problem: 'There is an amount in both the money out and the money in column' };
  if (inn.value) return inn.value > 0 ? inn : { ok: false, problem: 'The money in column has a minus' };
  if (out.value) {
    if (a.outMinus !== out.value < 0) return { ok: false, problem: a.outMinus ? 'Money out is set to be written with a minus, and this one has none' : 'The money out column has a minus' };
    return { ok: true, value: -Math.abs(out.value) };
  }
  return { ok: true, value: out.value ?? inn.value };
}

/**
 * Read a file's rows with a mapping. Null when the headings the mapping was made for aren't there:
 * the bank changed its layout, and a mapping is never stretched to fit.
 * `phoneInReference`: for M-Pesa, where the payer types the reference and often types a phone number.
 */
export function readStatement(
  rows: readonly (readonly string[])[], signature: string, m: StatementMapping, opts: { today: string; phoneInReference: boolean },
): StatementReading | null {
  const at = findHeadings(rows, signature);
  if (at < 0) return null;
  const columns = signature.split('|').length;
  const out: StatementReading = {
    headingsRow: at + 1, lines: [], newestFirst: false, problems: [], leftOut: [], hasBalance: m.balance !== null, opening: null, closing: null, chainBreak: null, from: null, to: null,
  };
  // Phone numbers go before the text is cut, so that a cut never leaves most of one behind.
  const plainText = (s: string, max: number) => cleanStatementText(maskPhones(cleanStatementText(s, L_JOINED)), max);
  for (let i = at + 1; i < rows.length; i++) {
    const r = rows[i]!;
    const row = i + 1;
    const cell = (c: number) => r[c] ?? '';
    if (r.every((c) => cleanStatementText(c) === '')) continue;
    const said = plainText(r.filter((c) => cleanStatementText(c) !== '').join(' · '), 120);
    // Some banks print the headings again on each page.
    if (headingSignature(r) === signature) {
      out.leftOut.push({ row, why: 'headings', text: said });
      continue;
    }
    const wrong = (message: string) => void out.problems.push({ row, message });
    const amount = readAmount(cell, m);
    const dateText = cleanStatementText(cell(m.date));
    // A row is left out for its words only when it also has no date or no amount. A real line that
    // happens to say "Total Energies" is still a line, and one that can't be read is still a problem.
    const plain = r.map(plainWords);
    const word = m.leaveOut.find((w) => plain.some((c) => c === w || c.startsWith(`${w} `)));
    const startsDate = word !== undefined && (plain[m.date] === word || (plain[m.date] ?? '').startsWith(`${word} `));
    if (word !== undefined && (dateText === '' || startsDate || (amount.ok && !amount.value))) {
      out.leftOut.push({ row, why: 'word', text: said });
      continue;
    }
    if (m.status) {
      const st = plainWords(cell(m.status.column));
      if (!st) {
        wrong('There is no status on this row.');
        continue;
      }
      if (st !== m.status.keep) {
        out.leftOut.push({ row, why: 'status', text: said });
        continue;
      }
    }
    if (r.slice(columns).some((c) => cleanStatementText(c) !== '')) {
      wrong('This row has more cells than there are headings, so its columns may have moved.');
      continue;
    }
    const date = parseStatementDate(cell(m.date), m.dateOrder);
    if (!date) {
      wrong(dateText ? `“${dateText.slice(0, 30)}” is not a date written ${ORDER_WORDS[m.dateOrder]}.` : 'There is no date on this row.');
      continue;
    }
    if (date.date > opts.today) {
      wrong(`${date.date} is in the future. Check that the dates are written ${ORDER_WORDS[m.dateOrder]}.`);
      continue;
    }
    let valueDate: string | null = null;
    if (m.valueDate !== null && cleanStatementText(cell(m.valueDate)) !== '') {
      valueDate = parseStatementDate(cell(m.valueDate), m.dateOrder)?.date ?? null;
      if (!valueDate) {
        wrong(`“${cleanStatementText(cell(m.valueDate), 30)}” is not a value date written ${ORDER_WORDS[m.dateOrder]}.`);
        continue;
      }
    }
    if (!amount.ok) {
      wrong(`${amount.problem}.`);
      continue;
    }
    if (!amount.value) {
      wrong('There is no amount on this row.');
      continue;
    }
    let balance: number | null = null;
    if (m.balance !== null) {
      const b = parseStatementAmount(cell(m.balance), m.decimal);
      if (!b.ok || b.value === null) {
        wrong(b.ok ? 'There is no balance on this row.' : `The balance ${b.problem}.`);
        continue;
      }
      balance = b.value;
    }
    const ref = m.reference === null ? '' : opts.phoneInReference ? plainText(cell(m.reference), 100) : cleanStatementText(cell(m.reference), 100);
    out.lines.push({
      row, date: date.date, valueDate, time: date.time, amount: amount.value, balance,
      description: plainText(m.description.map((c) => cleanStatementText(cell(c))).filter(Boolean).join(' '), STATEMENT_LIMITS.cell),
      reference: ref || null,
      bankId: m.bankId === null ? null : cleanStatementText(cell(m.bankId), 100).toUpperCase() || null,
      payer: m.payer === null ? null : plainText(cell(m.payer), 200) || null,
    });
    if (m.bankId !== null && !out.lines[out.lines.length - 1]!.bankId) {
      out.lines.pop();
      wrong('There is no transaction id on this row.');
    }
  }

  const { lines } = out;
  if (lines.length) {
    // Oldest first. The balances say which way the file runs; without them, the dates do.
    const downhill = lines[0]!.date > lines[lines.length - 1]!.date;
    const back = [...lines].reverse();
    if (out.hasBalance) {
      const forward = firstBreak(lines);
      const backward = firstBreak(back);
      out.newestFirst = backward === null && forward === null ? downhill : backward === null || (forward !== null && downhill);
      out.chainBreak = out.newestFirst ? backward : forward;
    } else out.newestFirst = downhill;
    if (out.newestFirst) out.lines = back;
    const dates = out.lines.map((l) => l.date).sort();
    out.from = dates[0]!;
    out.to = dates[dates.length - 1]!;
    if (out.hasBalance) {
      out.opening = out.lines[0]!.balance! - out.lines[0]!.amount;
      out.closing = out.lines[out.lines.length - 1]!.balance!;
    }
  }
  return out;
}

/** Long runs of digits are account numbers: Axyon keeps the last four, never the whole (0027). A date with dashes is not one. */
const cutAccounts = (s: string) => s.replace(/\b(?:\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{4})\b(?!-)|\d(?:[ -]?\d){8,}/g, (d) => (/^(?:\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{4})$/.test(d) ? d : `***${d.replace(/\D/g, '').slice(-4)}`));

/**
 * The rows as they are kept, for the record of what an import was read from (design 9.1, D5): every
 * row sent, those left out included, cleaned as a line's text is, with phone and account numbers cut.
 * The bank's own reference and transaction id stay whole, as they do on the line, and so do the dates
 * and amounts it was read by.
 */
export function rowsToKeep(rows: readonly (readonly string[])[], headingsRow: number, m: StatementMapping, opts: { phoneInReference: boolean }): string[][] {
  const dates = new Set([m.date, m.valueDate]);
  const money = new Set<number | null>([m.balance, ...(m.amount.kind === 'columns' ? [m.amount.out, m.amount.in] : [m.amount.column])]);
  return rows.map((r, i) => r.map((c, n) => {
    const text = cleanStatementText(c);
    if (i + 1 > headingsRow && (n === m.bankId || (n === m.reference && !opts.phoneInReference)
      || (dates.has(n) && parseStatementDate(text, m.dateOrder)) || (money.has(n) && parseStatementAmount(text, m.decimal).ok))) return text;
    return cutAccounts(maskPhones(text));
  }));
}

export const ORDER_WORDS: Record<DateOrder, string> = { dmy: 'day first, like 31/12/2026', ymd: 'year first, like 2026-12-31', mdy: 'month first, like 12/31/2026' };

// -------------------------------------------------------------- guessing

/** Headings banks use, as far as is commonly known: no Kenyan bank publishes its layout, and none has been checked. */
const KNOWN: Record<'date' | 'valueDate' | 'description' | 'reference' | 'bankId' | 'payer' | 'out' | 'in' | 'amount' | 'flag' | 'balance' | 'status', RegExp> = {
  valueDate: /^val(ue)? (date|dt)$/,
  date: /^(date|tran(s|saction)? date|txn date|posting date|post date|book(ing)? date|entry date|completion time|transaction time)$/,
  description: /^(description|narrative|narration|particulars|details|transaction (details|description|narrative|particulars)|remarks)$/,
  bankId: /^(receipt no|receipt number|transaction id|txn id)$/,
  reference: /^((bank |transaction |customer |cheque )?ref(erence)?( (no|number))?|cheque (no|number)|chq no|a c no|instrument (no|id))$/,
  payer: /^(other party info|payer|counterparty|paid by)$/,
  out: /^(debits?|withdrawn|withdrawals?|paid out|money out|debit amount)$/,
  in: /^(credits?|deposits?|paid in|money in|lodgements?|credit amount)$/,
  amount: /^(amount|transaction amount)$/,
  flag: /^(dr cr|cr dr|d c|c d|type|debit credit)$/,
  balance: /^((running |book |ledger |account |available |closing )?balance)$/,
  status: /^(transaction status|status)$/,
};

export interface StatementGuess {
  /** The row Axyon takes for the headings, counting from 0. */
  headings: number;
  mapping: Omit<StatementMapping, 'date' | 'dateOrder' | 'amount'> & { date: number | null; dateOrder: DateOrder | null; amount: AmountColumns | null };
  /** The dates can be read two ways, and only a person can say which. */
  ambiguousDates: boolean;
}

/** What Axyon can tell from a file it hasn't seen before: a starting point a person checks, never a decision. */
export function guessMapping(rows: readonly (readonly string[])[], headings?: number): StatementGuess | null {
  const roles = (r: readonly string[]) => {
    const found: Partial<Record<keyof typeof KNOWN, number>> = {};
    r.forEach((c, i) => {
      // "Balance (KES)" is still the balance.
      const plain = plainWords(c.replace(/\((?:KES|KSHS?)\)/i, '')).replace(/ (kes|kshs?)$/, '');
      for (const k of Object.keys(KNOWN) as (keyof typeof KNOWN)[]) if (found[k] === undefined && KNOWN[k].test(plain)) {
        found[k] = i;
        break;
      }
    });
    return found;
  };
  let at = headings ?? -1;
  if (at < 0) {
    let best = 1;
    rows.slice(0, STATEMENT_LIMITS.headingsWithin).forEach((r, i) => {
      const n = Object.keys(roles(r)).length;
      if (n > best) [best, at] = [n, i];
    });
  }
  if (at < 0 || !rows[at]) return null;
  const f = roles(rows[at]!);
  const body = rows.slice(at + 1);
  const column = (i: number | undefined) => (i === undefined ? [] : body.map((r) => r[i] ?? ''));
  // Dates from rows that look like lines: a total at the bottom has none.
  const dates = column(f.date).filter((v) => /\d/.test(v));
  const { orders, ambiguous } = dateOrdersFor(dates);
  const figures = [f.out, f.in, f.amount, f.balance].flatMap(column).map((v) => cleanStatementText(v)).filter(Boolean);
  const reads = (d: DecimalMark) => figures.filter((v) => parseStatementAmount(v, d).ok).length;
  const decimal: DecimalMark = reads(',') > reads('.') ? ',' : '.';
  let amount: AmountColumns | null = null;
  if (f.out !== undefined && f.in !== undefined) {
    const outs = column(f.out).map((v) => parseStatementAmount(v, decimal)).flatMap((p) => (p.ok && p.value ? [p.value] : []));
    amount = { kind: 'columns', out: f.out, in: f.in, outMinus: outs.length > 0 && outs.every((v) => v < 0) };
  } else if (f.amount !== undefined) amount = f.flag !== undefined && column(f.flag).some((v) => FLAG_OUT.has(plainWords(v)) || FLAG_IN.has(plainWords(v))) ? { kind: 'flagged', column: f.amount, flag: f.flag } : { kind: 'signed', column: f.amount };
  const completed = column(f.status).some((v) => plainWords(v) === 'completed');
  return {
    headings: at,
    ambiguousDates: ambiguous,
    mapping: {
      date: f.date ?? null, dateOrder: ambiguous ? null : orders[0] ?? null, valueDate: f.valueDate ?? null, description: f.description === undefined ? [] : [f.description],
      reference: f.reference ?? null, bankId: f.bankId ?? null, payer: f.payer ?? null, amount, balance: f.balance ?? null, decimal,
      status: f.status !== undefined && completed ? { column: f.status, keep: 'completed' } : null, leaveOut: [...USUAL_LEAVE_OUT],
    },
  };
}
