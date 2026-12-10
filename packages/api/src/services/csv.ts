import { ApiError, badRequest } from '../errors.js';
import { MAX_AMOUNT } from './validate.js';

// A strict CSV reader for files people bring in from spreadsheets (Settings › Bring in data).
//
// - RFC 4180: values separated by commas; a value in double quotes may hold commas, line breaks and
//   quote marks written twice (""). A quote mark anywhere else is refused, never guessed at.
// - A byte-order mark at the start is dropped. Lines may end in CRLF (Windows), LF or CR (old Mac).
// - At most 2 MB and 5,000 rows after the header. Blank lines are skipped.
// - Nothing here logs or keeps the file.

export const MAX_CSV_BYTES = 2 * 1024 * 1024;
export const MAX_CSV_ROWS = 5000;

export interface CsvRecord {
  /** Line of the file where this row starts, counting the header as line 1. */
  line: number;
  values: string[];
}

export interface CsvTable {
  header: string[];
  records: CsvRecord[];
}

const invalid = (message: string) => badRequest('INVALID_CSV', message);

/** The size limit, checked before anything is read. */
export function assertCsvSize(text: unknown): string {
  if (typeof text !== 'string' || text.trim() === '') throw badRequest('CSV_REQUIRED', 'Choose a CSV file, or paste its contents.');
  if (Buffer.byteLength(text, 'utf8') > MAX_CSV_BYTES) {
    throw new ApiError(413, 'FILE_TOO_LARGE', 'This file is larger than 2 MB. Split it into smaller files and bring them in one at a time.');
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Column names as people type them: "Legal name", "legal-name" and "LEGAL_NAME" are one column. */
export const normaliseHeader = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');

/**
 * Read a CSV file into its header and rows. Structure problems (a stray quote, a quote left open, too
 * many rows) refuse the whole file with the line they were found on: the rest can't be trusted.
 */
export function parseCsv(input: unknown): CsvTable {
  const text = assertCsvSize(input);
  if (text.includes('\u0000')) throw invalid('This does not look like a CSV file. Save it from your spreadsheet as CSV (comma-separated) and try again.');

  const records: CsvRecord[] = [];
  let values: string[] = [];
  let value = '';
  let quoted = false; // inside a quoted value
  let wasQuoted = false; // the current value was quoted and has closed
  let line = 1;
  let start = 1;

  const endValue = () => {
    values.push(value);
    value = '';
    wasQuoted = false;
  };
  const endRecord = () => {
    endValue();
    // A blank line is skipped, and so is a line of empty values (",,,,", which spreadsheets write for empty formatted rows).
    if (values.some((v) => v !== '')) {
      records.push({ line: start, values });
      if (records.length > MAX_CSV_ROWS + 1) {
        throw invalid(`This file has more than ${MAX_CSV_ROWS.toLocaleString('en-GB')} rows. Split it into smaller files and bring them in one at a time.`);
      }
    }
    values = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          value += '"';
          i++;
        } else {
          quoted = false;
          wasQuoted = true;
        }
      } else {
        if (ch === '\n' || (ch === '\r' && text[i + 1] !== '\n')) line++;
        value += ch;
      }
      continue;
    }
    if (ch === ',') {
      endValue();
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRecord();
      line++;
      start = line;
    } else if (ch === '"') {
      if (value !== '' || wasQuoted) {
        throw invalid(`Line ${line}: a value has a quote mark in the middle. Put the whole value in double quotes, and write each quote mark inside it twice ("").`);
      }
      quoted = true;
    } else {
      if (wasQuoted) {
        throw invalid(`Line ${line}: there is text after a closing quote mark. Put the whole value in double quotes, and write each quote mark inside it twice ("").`);
      }
      value += ch;
    }
  }
  if (quoted) throw invalid(`Line ${start}: a quote mark opens a value that never closes. Check for a missing closing quote mark.`);
  if (value !== '' || wasQuoted || values.length > 0) endRecord();

  const first = records.shift();
  if (!first) throw invalid('The file is empty. Start with a line of column names, then one line for each row.');
  if (records.length === 0) throw invalid('The file has column names but no rows below them.');
  if (records.length > MAX_CSV_ROWS) {
    throw invalid(`This file has more than ${MAX_CSV_ROWS.toLocaleString('en-GB')} rows. Split it into smaller files and bring them in one at a time.`);
  }
  // Spreadsheets often add empty columns at the end: drop them, and the empty values under them.
  const header = first.values.map(normaliseHeader);
  while (header.length > 1 && header[header.length - 1] === '') header.pop();
  for (const r of records) {
    if (r.values.length > header.length && r.values.slice(header.length).every((v) => v.trim() === '')) r.values.length = header.length;
  }
  return { header, records };
}

/** Check the column names against what a kind of import takes. */
export function checkColumns(header: string[], columns: { required: readonly string[]; optional: readonly string[] }): void {
  const known = new Set([...columns.required, ...columns.optional]);
  const seen = new Set<string>();
  for (const h of header) {
    if (h === '') throw invalid('A column has no name. Every column needs a name in the first line.');
    if (!known.has(h)) {
      throw invalid(`"${h.slice(0, 40)}" is not a column Axyon knows here. The columns are: ${[...columns.required, ...columns.optional].join(', ')}. Download the template to see them.`);
    }
    if (seen.has(h)) throw invalid(`The column "${h}" appears twice.`);
    seen.add(h);
  }
  const missing = columns.required.filter((c) => !seen.has(c));
  if (missing.length) throw invalid(`The file needs ${missing.length === 1 ? 'a column' : 'columns'} called ${missing.join(', ')}. Download the template to see them.`);
}

// ----------------------------------------------------------- value checks

/** A problem with one value: the row is marked with it and the rest of the file is still checked. */
export class CellProblem extends Error {}
const problem = (message: string): never => {
  throw new CellProblem(message);
};

/** Values starting with these can run as a formula when the data is later opened in a spreadsheet. */
const FORMULA_START = /^[=+\-@]/;
/** Control characters (tabs and line breaks included), which have no place in a name or a code. */
const CONTROL = /[\u0000-\u001f\u007f]/;
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]/;

/**
 * A text value: trimmed, empty becomes null. Refused if too long, if it holds a hidden character, or
 * if it starts with = + - or @ (a spreadsheet could run it as a formula when it is exported later).
 */
export function cellText(raw: string | undefined, label: string, max: number, opts: { multiline?: boolean } = {}): string | null {
  const v = (raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!v) return null;
  if (v.length > max) problem(`${label} is too long: keep it under ${max} characters.`);
  if ((opts.multiline ? CONTROL_EXCEPT_NEWLINE : CONTROL).test(v)) problem(`${label} has a hidden character in it, such as a tab${opts.multiline ? '' : ' or a line break'}. Remove it.`);
  if (FORMULA_START.test(v)) problem(`${label} starts with ${v[0]}. A spreadsheet could run that as a formula, so remove the first character.`);
  return v;
}

/** A phone number: digits, spaces and + ( ) - only, starting with + or a digit (so never a formula). */
export function cellPhone(raw: string | undefined): string | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  if (v.length > 40 || !/^[+(0-9][0-9 ()\-]*$/.test(v)) problem('A phone number can have only digits, spaces and + ( ) -, like +254 722 000 111.');
  return v;
}

/** Dates in one form only: year-month-day, like 2026-11-15. */
export function cellDate(raw: string | undefined, label: string): string | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  if (!ok) problem(`${label} must be a real date written year-month-day, like 2026-11-15 (not "${v.slice(0, 20)}").`);
  if (v < '1990-01-01' || v > '2199-12-31') problem(`${label} must be between 1990 and 2199.`);
  return v;
}

/**
 * An amount in Kenyan shillings: digits with up to two decimals, commas allowed only between
 * thousands ("116,000.50" in quotes, or 116000.50). No currency sign, no minus. Returned in cents.
 */
export function cellAmount(raw: string | undefined, label: string): number | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  const m = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(v);
  if (!m) problem(`${label} must be an amount in KES like 116000.50: digits, at most two decimals, no currency sign and no minus.`);
  const whole = m![1]!.replace(/,/g, '').replace(/^0+(?=\d)/, '');
  if (whole.length > 13) problem(`${label} is too large.`);
  const cents = Number(whole) * 100 + Number((m![2] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents > MAX_AMOUNT) problem(`${label} is too large.`);
  return cents;
}

/** A whole number within a range. */
export function cellInteger(raw: string | undefined, label: string, min: number, max: number): number | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  if (!/^\d{1,6}$/.test(v) || Number(v) < min || Number(v) > max) problem(`${label} must be a whole number from ${min} to ${max}.`);
  return Number(v);
}
