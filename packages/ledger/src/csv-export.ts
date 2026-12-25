// The one way a CSV file is made in Axyon (Gate 2 design, 9.1; finding F6). Every download, in the
// API and in the browser, goes through csvText. A test reads the source and fails if any other file
// builds CSV (packages/api/test/csv-export.test.ts).
//
// A spreadsheet runs a cell as a formula when it starts with = + - or @ (or their full-width forms,
// which some versions read the same way), also after spaces, or when it starts with a tab, a carriage
// return or a line feed (OWASP, "CSV Injection"). Much of what Axyon exports was typed by someone
// else: whoever pays KES 1 to a paybill chooses words on the company's statement. So any text like
// that gets an apostrophe in front, which a spreadsheet shows as plain text. Text is always quoted,
// so a separator or a line break inside it can never start a new cell.
//
// A number (typeof number) is written as it is: Axyon worked it out itself. Text that only looks like
// a number is still text.

export type CsvValue = string | number | null | undefined;

// "Spaces" here is anything a spreadsheet may skip or not show: spaces of every width, control
// characters, zero-width and direction marks, characters drawn as nothing, and the byte-order mark.
const SKIPPED = '\\s\\u0000-\\u001f\\u007f-\\u00a0\\u00ad\\u034f\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u2028-\\u202f\\u2060-\\u206f\\u2800\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\u{e0000}-\\u{e0fff}';
const DANGEROUS = new RegExp(`^(?:[\\t\\r\\n]|[${SKIPPED}]*[=+\\-@\\uff1d\\uff0b\\uff0d\\uff20])`, 'u');

/** Whether a spreadsheet could run this text as a formula. */
export const startsFormula = (text: string): boolean => DANGEROUS.test(text);

/** One cell: text quoted, and never the start of a formula; a number bare; nothing for null. */
export function csvCell(value: CsvValue): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  const safe = startsFormula(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** The same guard, with quotes only around a cell that a comma, a quote or a line break would split. */
function plainCell(value: CsvValue): string {
  const cell = csvCell(value);
  return typeof value === 'string' && cell !== '' && !/[",\r\n]/.test(value) ? cell.slice(1, -1) : cell;
}

/**
 * A whole CSV file as text, with the byte-order mark that makes Excel read it as UTF-8.
 * `upload`: for a file a portal takes (the payroll returns), whose reader is not known. No mark, and
 * quotes only where a cell needs them: the form every reader of CSV takes. The formula guard stays.
 */
export const csvText = (rows: readonly (readonly CsvValue[])[], opts: { upload?: boolean } = {}): string =>
  `${opts.upload ? '' : '\ufeff'}${rows.map((r) => r.map(opts.upload ? plainCell : csvCell).join(',')).join('\r\n')}\r\n`;
