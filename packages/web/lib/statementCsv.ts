import { STATEMENT_LIMITS as L } from '@axyon/ledger';

// A bank's CSV file into rows of text cells, in the browser (Gate 2 design, 5.3). The file is never
// sent anywhere: only the rows are. Written here and small, so that no library reads a stranger's file.
// Banks' files are not strict, so a stray quote inside a cell is text; but nothing is ever dropped to
// make a file fit: too many rows, too many columns or too long a cell refuses the file and says where.

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export type Separator = ',' | ';' | '\t';
export const SEPARATORS: readonly { value: Separator; label: string }[] = [{ value: ',', label: 'Comma' }, { value: ';', label: 'Semicolon' }, { value: '\t', label: 'Tab' }];

/** Why a file can't be read, in words for the person who chose it. */
export class StatementFileProblem extends Error {}

const starts = (b: Uint8Array, ...sig: number[]) => sig.every((v, i) => b[i] === v);

/** The file's text. What it is goes by its content, never by its name. */
export function decodeStatement(bytes: Uint8Array): string {
  if (bytes.length === 0) throw new StatementFileProblem('This file is empty.');
  if (bytes.length > MAX_FILE_BYTES) throw new StatementFileProblem('This file is larger than 10 MB. Download the statement for a shorter time.');
  if (starts(bytes, 0x25, 0x50, 0x44, 0x46)) throw new StatementFileProblem('This is a PDF. Axyon doesn’t read PDF statements, because a misread column could change an amount. Download the statement again as CSV.');
  if (starts(bytes, 0x50, 0x4b) || starts(bytes, 0xd0, 0xcf, 0x11, 0xe0)) throw new StatementFileProblem('This is an Excel file. Open it and save it as CSV, or download the statement again as CSV.');
  let text: string;
  if (starts(bytes, 0xff, 0xfe)) text = new TextDecoder('utf-16le').decode(bytes);
  else if (starts(bytes, 0xfe, 0xff)) text = new TextDecoder('utf-16be').decode(bytes);
  else {
    if (bytes.includes(0)) throw new StatementFileProblem('This is not a text file. Download the statement again as CSV.');
    try {
      // Takes the byte-order mark off, if there is one.
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder('windows-1252').decode(bytes);
    }
  }
  if (/^\s*<(!doctype|html|table|\?xml|style|meta)/i.test(text)) throw new StatementFileProblem('This is a web page saved with a spreadsheet’s name, as some banks send. Open it in Excel and save it as CSV.');
  return text;
}

/**
 * Split text into rows of cells. A cell in quotes may hold separators, line breaks and doubled quotes.
 * Lines may end in \r\n, \n or \r. Empty rows are kept, so that row numbers are the ones a spreadsheet
 * shows; empty cells at the end of a row, and empty rows at the end of the file, are not.
 * `sample`: read only this many rows, and refuse nothing (to compare separators).
 */
export function parseRows(text: string, separator: Separator, sample?: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let lastFull = 0;
  const no = (message: string): never => {
    throw new StatementFileProblem(message);
  };
  const endCell = () => {
    row.push(cell);
    cell = '';
  };
  const endRow = () => {
    endCell();
    while (row.length && row[row.length - 1]!.trim() === '') row.pop();
    rows.push(row);
    if (row.length) lastFull = rows.length;
    if (sample === undefined) {
      if (row.length > L.columns) no(`Row ${rows.length} has ${row.length} columns, and a statement can have up to ${L.columns}. Check that the right separator is chosen.`);
      if (lastFull > L.rows) no(`This file has more than ${L.rows.toLocaleString('en-GB')} rows. Download the statement for a shorter time, and import the parts one after another.`);
    }
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell.trim() === '') {
      quoted = true;
      cell = '';
    } else if (c === separator) endCell();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
      if (sample !== undefined && rows.length >= sample) return rows;
    } else cell += c;
    if (cell.length > L.cell) {
      if (sample !== undefined) return rows;
      no(quoted
        ? `Row ${rows.length + 1} has a quotation mark that is never closed, or a cell of more than ${L.cell} characters.`
        : `Row ${rows.length + 1} has a cell of more than ${L.cell} characters. Check that the right separator is chosen.`);
    }
  }
  if (quoted && sample === undefined) no(`Row ${rows.length + 1} has a quotation mark that is never closed.`);
  if (cell !== '' || row.length) endRow();
  rows.length = lastFull;
  return rows;
}

/** The separator that splits the most rows the same way. A tie goes to the one that finds more columns. */
export function guessSeparator(text: string): Separator {
  let best: { separator: Separator; rows: number; width: number } = { separator: ',', rows: 0, width: 0 };
  for (const { value } of SEPARATORS) {
    const widths = new Map<number, number>();
    for (const r of parseRows(text.slice(0, 200_000), value, 60)) if (r.length > 1) widths.set(r.length, (widths.get(r.length) ?? 0) + 1);
    // Rows often end in empty cells, so widths near each other count together.
    for (const width of widths.keys()) {
      const n = [...widths].reduce((t, [w, k]) => t + (w <= width && w >= width - 2 ? k : 0), 0);
      if (n > best.rows || (n === best.rows && width > best.width)) best = { separator: value, rows: n, width };
    }
  }
  return best.separator;
}

/** A whole file: its rows, and the separator they were split on. */
export function readStatementCsv(bytes: Uint8Array, separator?: Separator): { rows: string[][]; separator: Separator } {
  const text = decodeStatement(bytes);
  const by = separator ?? guessSeparator(text);
  const rows = parseRows(text, by);
  if (!rows.length) throw new StatementFileProblem('There is nothing in this file.');
  return { rows, separator: by };
}
