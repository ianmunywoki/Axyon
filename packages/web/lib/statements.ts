import {
  cleanMapping, cleanStatementText, dateOrdersFor, parseStatementAmount, parseStatementDate, USUAL_LEAVE_OUT, type AmountColumns, type DateOrder, type DecimalMark, type Parsed, type StatementGuess,
  type StatementLine, type StatementMapping,
} from '@axyon/ledger';
import { formatDate } from './money';
import { amt } from './periods';

// Statements (G2-10): what the API sends, and the work of saying which column is which.

export interface StatementAccount { id: string; name: string; kind: 'bank' | 'mpesa' | 'paystack' | 'wise'; lastFour: string | null }

export interface StatementImport {
  id: string; accountId: string; fileName: string; from: string; to: string; lines: number; added: number; seen: number; leftOut: number;
  opening: number | null; closing: number | null; status: 'live' | 'withdrawn'; by: string; at: string; withdrawn: { by: string | null; at: string; reason: string | null } | null;
}

export interface StatementRun { from: string; to: string; opening: number | null; closing: number | null; imports: string[] }
export interface StatementGap { after: string; before: string; closing: number | null; opening: number | null; shows: boolean }

export interface StatementsList {
  asOf: string;
  accounts: (StatementAccount & { archived: boolean; mapped: boolean; hasBalance: boolean; coverage: { runs: StatementRun[]; gaps: StatementGap[] }; /** Lines nothing in the books answers for yet. */ toExplain: number })[];
  /** `own`: lines counted under this statement and no other, so they add up to what the account holds. */
  imports: (StatementImport & { own: number })[];
  total: number;
  canImport: boolean;
  canMap: boolean;
}

export interface StatementProfile { account: StatementAccount; profile: { version: number; headings: string[]; mapping: StatementMapping; savedBy: string; savedAt: string } | null; canImport: boolean; canMap: boolean }

export interface StatementPreview {
  already: { id: string; at: string; by: string } | null;
  profileVersion: number;
  counts: { rows: number; lines: number; added: number; seen: number; leftOut: number; problems: number };
  headingsRow: number; newestFirst: boolean; hasBalance: boolean; from: string | null; to: string | null; opening: number | null; closing: number | null;
  problems: { row: number; message: string }[]; stops: string[]; leftOut: { row: number; why: 'word' | 'status' | 'headings'; text: string }[]; repeats: number[]; notes: string[];
  lines: (StatementLine & { state: 'new' | 'seen' })[];
  canImport: boolean;
  digest: string;
}

export interface StatementDetail {
  import: StatementImport; account: StatementAccount; held: 'matched' | 'decided' | 'owner' | null; canWithdraw: boolean;
  lines: (Omit<StatementLine, 'time'> & { id: string; position: number; time: string | null; again: boolean; state: string; explained: boolean })[];
}

/** "Bank", or "Equity current ··4410". */
export const accountName = (a: Pick<StatementAccount, 'name' | 'lastFour'>) => (a.lastFour ? `${a.name} ··${a.lastFour}` : a.name);

/** What an account's statements cover, in a sentence. */
export function coverageWords(c: { runs: StatementRun[]; gaps: StatementGap[] }, hasBalance: boolean): string {
  if (!c.runs.length) return 'No statements yet.';
  const from = formatDate(c.runs[0]!.from);
  const to = formatDate(c.runs[c.runs.length - 1]!.to);
  if (!c.gaps.length) return `Statements cover ${from} to ${to}${hasBalance ? ', and every balance follows from the one before' : '. They have no balances, so Axyon can’t check that nothing is missing'}.`;
  const g = c.gaps.map((x) => `between ${formatDate(x.after)} and ${formatDate(x.before)}`);
  return `Statements cover ${from} to ${to}, with ${g.length === 1 ? 'a gap' : `${g.length} gaps`} ${g.slice(0, 3).join(', ')}${g.length > 3 ? ' and more' : ''}.`;
}

// ------------------------------------------------------------ the columns

export type ColumnRole = '' | 'date' | 'valueDate' | 'description' | 'reference' | 'bankId' | 'payer' | 'out' | 'in' | 'amount' | 'flag' | 'balance' | 'status';
export const COLUMN_ROLES: { value: ColumnRole; label: string }[] = [
  { value: '', label: 'Not used' }, { value: 'date', label: 'Date' }, { value: 'description', label: 'Details' }, { value: 'out', label: 'Money out' }, { value: 'in', label: 'Money in' },
  { value: 'amount', label: 'Amount, in or out' }, { value: 'flag', label: 'DR or CR' }, { value: 'balance', label: 'Balance' }, { value: 'reference', label: 'Reference' },
  { value: 'bankId', label: 'Transaction id' }, { value: 'payer', label: 'Who paid' }, { value: 'valueDate', label: 'Value date' }, { value: 'status', label: 'Status' },
];

/** What a person has chosen so far. `dateOrder` stays null until they, or an unmistakable file, say. */
export interface ColumnChoices { roles: ColumnRole[]; dateOrder: DateOrder | null; decimal: DecimalMark; outMinus: boolean; keep: string; leaveOut: string }

const width = (rows: readonly (readonly string[])[], headings: number) => rows[headings]?.length ?? 0;

export function choicesFrom(m: StatementGuess['mapping'] | StatementMapping, columns: number): ColumnChoices {
  const roles: ColumnRole[] = Array(columns).fill('');
  const put = (c: number | null, r: ColumnRole) => {
    if (c !== null && c < columns) roles[c] = r;
  };
  for (const c of m.description) put(c, 'description');
  put(m.valueDate, 'valueDate');
  put(m.reference, 'reference');
  put(m.bankId, 'bankId');
  put(m.payer, 'payer');
  put(m.balance, 'balance');
  put(m.status?.column ?? null, 'status');
  if (m.amount?.kind === 'columns') {
    put(m.amount.out, 'out');
    put(m.amount.in, 'in');
  } else if (m.amount) {
    put(m.amount.column, 'amount');
    if (m.amount.kind === 'flagged') put(m.amount.flag, 'flag');
  }
  put(m.date, 'date');
  return { roles, dateOrder: m.dateOrder, decimal: m.decimal, outMinus: m.amount?.kind === 'columns' && m.amount.outMinus, keep: m.status?.keep ?? 'completed', leaveOut: m.leaveOut.join(', ') };
}

export const emptyChoices = (columns: number): ColumnChoices => ({ roles: Array(columns).fill(''), dateOrder: null, decimal: '.', outMinus: false, keep: 'completed', leaveOut: USUAL_LEAVE_OUT.join(', ') });

/** Give a column a job. Every job but "Details" belongs to one column, so the one that had it lets go. */
export function assignRole(c: ColumnChoices, column: number, role: ColumnRole, rows: readonly (readonly string[])[], headings: number): ColumnChoices {
  const roles = c.roles.map((r, i): ColumnRole => (i === column ? role : r === role && role !== 'description' ? '' : r));
  const next = { ...c, roles };
  if (role === 'date') return { ...next, dateOrder: settledOrder(datesIn(next, rows, headings)) };
  if (role === 'out') return { ...next, outMinus: outHasMinus(next, rows, headings) };
  return next;
}

const cells = (rows: readonly (readonly string[])[], headings: number, column: number) => (column < 0 ? [] : rows.slice(headings + 1).map((r) => r[column] ?? ''));

/** The cells of the date column that look like dates (a total at the bottom has none). */
export const datesIn = (c: ColumnChoices, rows: readonly (readonly string[])[], headings: number) => cells(rows, headings, c.roles.indexOf('date')).filter((v) => /\d/.test(v));
const settledOrder = (dates: string[]): DateOrder | null => {
  const { orders, ambiguous } = dateOrdersFor(dates);
  return ambiguous ? null : orders[0] ?? null;
};
function outHasMinus(c: ColumnChoices, rows: readonly (readonly string[])[], headings: number): boolean {
  const outs = cells(rows, headings, c.roles.indexOf('out')).map((v) => parseStatementAmount(v, c.decimal)).flatMap((p) => (p.ok && p.value ? [p.value] : []));
  return outs.length > 0 && outs.every((v) => v < 0);
}

/** The ways this file's dates can be read, each with its first date as an example. */
export function dateChoices(dates: readonly string[]): { ambiguous: boolean; options: { value: DateOrder; label: string }[] } {
  const { orders, ambiguous } = dateOrdersFor(dates);
  const NAMES: Record<DateOrder, string> = { dmy: 'Day first', ymd: 'Year first', mdy: 'Month first' };
  // The first date the orders disagree about says most.
  const example = dates.find((d) => new Set(orders.map((o) => parseStatementDate(d, o)?.date)).size > 1) ?? dates[0] ?? '';
  return { ambiguous, options: orders.map((o) => ({ value: o, label: `${NAMES[o]}: ${cleanStatementText(example, 20)} is ${formatDate(parseStatementDate(example, o)!.date)}` })) };
}

/** The choices as a mapping, checked by the same rules as the API; or what is still to say. */
export function mappingFrom(c: ColumnChoices): Parsed<StatementMapping> {
  const at = (r: ColumnRole) => (c.roles.includes(r) ? c.roles.indexOf(r) : null);
  let amount: AmountColumns | null = null;
  if (at('amount') !== null) {
    if (at('out') !== null || at('in') !== null) return { ok: false, problem: 'Choose either “Money out” and “Money in”, or one “Amount, in or out”.' };
    amount = at('flag') !== null ? { kind: 'flagged', column: at('amount')!, flag: at('flag')! } : { kind: 'signed', column: at('amount')! };
  } else if (at('out') !== null && at('in') !== null) amount = { kind: 'columns', out: at('out')!, in: at('in')!, outMinus: c.outMinus };
  return cleanMapping({
    date: at('date'), dateOrder: c.dateOrder, valueDate: at('valueDate'), description: c.roles.flatMap((r, i) => (r === 'description' ? [i] : [])), reference: at('reference'), bankId: at('bankId'),
    payer: at('payer'), amount, balance: at('balance'), decimal: c.decimal, status: at('status') === null ? null : { column: at('status'), keep: c.keep },
    leaveOut: c.leaveOut.split(',').map((w) => w.trim()).filter(Boolean),
  }, c.roles.length);
}

/** "3 Dec 2026 · money in 46,400.00 · balance 212,950.00 · EFT KILIMA". */
export const readAs = (l: Pick<StatementLine, 'date' | 'amount' | 'balance' | 'description'>) =>
  [formatDate(l.date), `money ${l.amount > 0 ? 'in' : 'out'} ${amt(Math.abs(l.amount))}`, ...(l.balance === null ? [] : [`balance ${amt(l.balance)}`]), l.description || 'no details'].join(' · ');

export { width as headingsWidth };
