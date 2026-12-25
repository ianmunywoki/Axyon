import { describe, expect, it } from 'vitest';
import {
  cleanMapping, cleanStatementText, dateOrdersFor, findHeadings, guessMapping, headingSignature, maskPhones, parseStatementAmount, parseStatementDate, readStatement, rowsToKeep, USUAL_LEAVE_OUT,
  type StatementMapping,
} from '../src/index.js';

// Reading a bank or M-Pesa statement: text to cents, text to dates, and rows to lines, with every row
// that can't be read named. Every name and figure is invented.

const TODAY = '2026-12-23';
const BANK = ['Date', 'Value Date', 'Narrative', 'Reference', 'Debit', 'Credit', 'Balance'];
const SIG = headingSignature(BANK);
const MAP: StatementMapping = {
  date: 0, dateOrder: 'dmy', valueDate: 1, description: [2], reference: 3, bankId: null, payer: null,
  amount: { kind: 'columns', out: 4, in: 5, outMinus: false }, balance: 6, decimal: '.', status: null, leaveOut: USUAL_LEAVE_OUT,
};
const ROWS = [
  ['Account statement'], ['Account', '***4410'], [],
  BANK,
  ['01/12/2026', '', 'Balance b/f', '', '', '', '100,000.00'],
  ['02/12/2026', '02/12/2026', 'EFT KILIMA LOGISTICS INV-2026-0041', 'FT26336A1', '', '46,400.00', '146,400.00'],
  ['03/12/2026', '03/12/2026', 'CHARGES', '', '55.00', '', '146,345.00'],
  ['', '', 'Total', '', '55.00', '46,400.00', ''],
];
const read = (rows: string[][], m: StatementMapping = MAP, sig = SIG, phoneInReference = false) => readStatement(rows, sig, m, { today: TODAY, phoneInReference })!;

describe('amounts', () => {
  it.each<[string, '.' | ',', number | null]>([
    ['46,400.00', '.', 4_640_000], ['46400', '.', 4_640_000], ['46400.5', '.', 4_640_050], ['.50', '.', 50], ['1 234 567.89', '.', 123_456_789], ["1'234.00", '.', 123_400],
    ['1.234,50', ',', 123_450], ['1234,5', ',', 123_450], ['12.345.678,90', ',', 1_234_567_890],
    ['-500.00', '.', -50_000], ['500.00-', '.', -50_000], ['(1,500.00)', '.', -150_000], ['1,500.00 DR', '.', -150_000], ['1,500.00CR', '.', 150_000], ['\u2212500', '.', -50_000],
    ['KES 1,000.00', '.', 100_000], ['-KSh 1,000', '.', -100_000], ['KES -1,000', '.', -100_000], ['(KES 20)', '.', -2_000],
    ['', '.', null], [' - ', '.', null], ['0.00', '.', 0], ['-0.00', '.', 0], ['10,000,000,000.00', '.', 1_000_000_000_000],
  ])('reads %j with %j as %j cents', (text, mark, cents) => {
    expect(parseStatementAmount(text, mark)).toEqual({ ok: true, value: cents });
  });

  it.each<[string, '.' | ',']>([
    ['1,23', '.'], ['1.234,50', '.'], ['1,234.50', ','], ['12,34,567.00', '.'], ['1.005', '.'], ['5.', '.'], ['--5', '.'], ['(-5)', '.'], ['-5 DR', '.'], ['5e3', '.'], ['0x10', '.'], ['5 USD', '.'],
    ['=5', '.'], ['NaN', '.'], ['Infinity', '.'], ['10,000,000,000.01', '.'], ['9'.repeat(40), '.'], ['1,234,56', '.'], ['٥٠٠', '.'], ['5 5', '.'],
  ])('refuses %j with %j rather than guess', (text, mark) => {
    expect(parseStatementAmount(text, mark).ok).toBe(false);
  });

  it('never passes an amount through a float', () => {
    // Each of these is wrong by a cent somewhere when multiplied by 100 as a float.
    for (const [t, c] of [['1.15', 115], ['8.2', 820], ['4.35', 435], ['1.10', 110], ['64.1', 6410], ['1001.15', 100_115], ['0.07', 7], ['0.29', 29], ['9999999999.99', 999_999_999_999]] as const) {
      expect(parseStatementAmount(t, '.')).toEqual({ ok: true, value: c });
    }
    // 0.10 and 0.20 make a balance of exactly 0.30.
    const r = read([BANK, ['01/12/2026', '', 'a', '', '', '0.10', '0.10'], ['01/12/2026', '', 'b', '', '', '0.20', '0.30']]);
    expect([r.chainBreak, r.closing]).toEqual([null, 30]);
  });
});

describe('dates', () => {
  it.each<[string, 'dmy' | 'mdy' | 'ymd', string | null, string | null]>([
    ['03/12/2026', 'dmy', '2026-12-03', null], ['3-12-26', 'dmy', '2026-12-03', null], ['03.12.2026', 'dmy', '2026-12-03', null], ['12/03/2026', 'mdy', '2026-12-03', null],
    ['2026-12-03', 'ymd', '2026-12-03', null], ['20261203', 'ymd', '2026-12-03', null], ['2026/12/3', 'ymd', '2026-12-03', null],
    ['03-Dec-2026', 'dmy', '2026-12-03', null], ['3 December 2026', 'mdy', '2026-12-03', null], ['03DEC26', 'dmy', '2026-12-03', null], ['Dec 3, 2026', 'dmy', '2026-12-03', null], ['1 Sept 2026', 'dmy', '2026-09-01', null],
    ['03/12/2026 14:05', 'dmy', '2026-12-03', '14:05:00'], ['2026-12-03T09:15:30.123', 'ymd', '2026-12-03', '09:15:30'], ['3/12/2026 12:01 AM', 'dmy', '2026-12-03', '00:01:00'], ['3/12/2026 1:30:09 p.m.', 'dmy', '2026-12-03', '13:30:09'],
    ['29/02/2028', 'dmy', '2028-02-29', null],
  ])('reads %j (%s) as %j', (text, order, date, time) => {
    expect(parseStatementDate(text, order)).toEqual({ date, time });
  });

  it.each<[string, 'dmy' | 'mdy' | 'ymd']>([
    ['31/02/2026', 'dmy'], ['29/02/2026', 'dmy'], ['12/25/2026', 'dmy'], ['25/12/2026', 'mdy'], ['2026-12-03', 'dmy'], ['03/12/2026', 'ymd'], ['03/12-2026', 'dmy'], ['03/12', 'dmy'], ['45999', 'dmy'],
    ['3 Foo 2026', 'dmy'], ['3 Dece 2026', 'dmy'], ['03/12/1999', 'dmy'], ['03/12/2026 25:00', 'dmy'], ['03/12/2026 13:00 PM', 'dmy'], ['0/12/2026', 'dmy'], ['', 'dmy'], ['=TODAY()', 'dmy'], ['03/12/026', 'dmy'],
  ])('refuses %j (%s)', (text, order) => {
    expect(parseStatementDate(text, order)).toBeNull();
  });

  it('says when a file can be read two ways, and never picks', () => {
    expect(dateOrdersFor(['03/12/2026', '04/12/2026'])).toEqual({ orders: ['dmy', 'mdy'], ambiguous: true });
    // A day above 12 settles it.
    expect(dateOrdersFor(['03/12/2026', '14/12/2026'])).toEqual({ orders: ['dmy'], ambiguous: false });
    expect(dateOrdersFor(['12/14/2026'])).toEqual({ orders: ['mdy'], ambiguous: false });
    // Either way the same day: nothing to ask.
    expect(dateOrdersFor(['12/12/2026']).ambiguous).toBe(false);
    expect(dateOrdersFor(['3 Dec 2026']).ambiguous).toBe(false);
    expect(dateOrdersFor(['2026-12-03'])).toEqual({ orders: ['ymd'], ambiguous: false });
    expect(dateOrdersFor(['nonsense'])).toEqual({ orders: [], ambiguous: false });
  });
});

describe('text', () => {
  it('removes what hides or turns text, keeps what is honest, and is always storable', () => {
    expect(cleanStatementText('  PAY\u202e\u200b \r\n KILIMA\u0000\tLTD\u00a0 ')).toBe('PAY KILIMA LTD');
    expect(cleanStatementText('=1+1')).toBe('=1+1');
    expect(cleanStatementText('<b>&amp;</b>')).toBe('<b>&amp;</b>');
    expect(cleanStatementText('a\ud800b')).toBe('a\ufffdb');
    // Cutting never leaves half a character.
    expect(cleanStatementText(`${'x'.repeat(499)}😀`)).toBe(`${'x'.repeat(499)}\ufffd`);
    expect(cleanStatementText('y'.repeat(900))).toHaveLength(500);
  });

  it('removes what shows nothing: the tag block, Hangul fillers, the blank Braille cell, joiners and variation selectors', () => {
    for (const c of ['\u{e0001}', '\u{e0041}\u{e0042}', '\u034f', '\ufe0f', '\u{e0100}', '\u180b']) expect(cleanStatementText(`a${c}b`), JSON.stringify(c)).toBe('ab');
    for (const c of ['\u3164', '\u115f', '\u1160', '\uffa0', '\u2800']) expect(cleanStatementText(`a${c}b${c}`), JSON.stringify(c)).toBe('a b');
  });

  it('keeps only the last three digits of a phone number, and leaves references alone', () => {
    expect(maskPhones('Pay from 254712345678 - JANE')).toBe('Pay from ***678 - JANE');
    expect(maskPhones('0712 345 678, 0112345679, +254 700-000-123, +44 20 7946 0101')).toBe('***678, ***679, ***123, ***101');
    for (const t of ['0712.345.678', '(0712) 345678', '(0712) 345-678', '712345678', '+254 (0) 712 345 678', '254 (0)712345678', '07 12 34 56 78', '0712 34 56 78', '07-12-34-56-78', '110345678']) expect(maskPhones(`Pay ${t}, JANE`), t).toBe('Pay ***678, JANE');
    // A number the text itself calls a reference is one, unless it can only be a phone.
    expect(maskPhones('Ref 0100012345 / REF NO: 0110012345 / Reference 0112345678')).toBe('Ref 0100012345 / REF NO: 0110012345 / Reference 0112345678');
    expect(maskPhones('Ref 0712345678 and 0100012345')).toBe('Ref ***678 and ***345');
    for (const t of ['01-12-2026 10:15', '01.12.2026 10:15', '01 12 2026 10', '1,712345678.00', '512345678', '712345678.50', 'ID 28123456', '2026-07-12 34']) expect(maskPhones(t)).toBe(t);
    for (const t of ['2547***678', 'FT26336A1', 'INV-2026-0041', 'TLJ7123456', '1234567890123', 'A/C 0110000001234']) expect(maskPhones(t)).toBe(t);
  });
});

describe('a file read with its mapping', () => {
  it('finds the headings below what the bank puts above them, leaves totals out by name, and checks every balance', () => {
    expect(findHeadings(ROWS, SIG)).toBe(3);
    const r = read(ROWS);
    expect(r).toMatchObject({ headingsRow: 4, newestFirst: false, problems: [], opening: 10_000_000, closing: 14_634_500, chainBreak: null, from: '2026-12-02', to: '2026-12-03' });
    expect(r.lines).toEqual([
      { row: 6, date: '2026-12-02', valueDate: '2026-12-02', time: null, amount: 4_640_000, balance: 14_640_000, description: 'EFT KILIMA LOGISTICS INV-2026-0041', reference: 'FT26336A1', bankId: null, payer: null },
      { row: 7, date: '2026-12-03', valueDate: '2026-12-03', time: null, amount: -5_500, balance: 14_634_500, description: 'CHARGES', reference: null, bankId: null, payer: null },
    ]);
    expect(r.leftOut).toEqual([{ row: 5, why: 'word', text: '01/12/2026 · Balance b/f · 100,000.00' }, { row: 8, why: 'word', text: 'Total · 55.00 · 46,400.00' }]);
  });

  it('refuses a changed heading, and takes case, spaces and empty cells at the end as the same', () => {
    expect(readStatement([['Date', 'Details', 'Amount']], SIG, MAP, { today: TODAY, phoneInReference: false })).toBeNull();
    expect(headingSignature([' DATE ', 'value  date', 'Narrative:', 'reference', 'debit', 'credit', 'Balance', '', ''])).toBe(SIG);
    expect(headingSignature(['Date', 'Value Date', 'Narrative', 'Reference', 'Credit', 'Debit', 'Balance'])).not.toBe(SIG);
  });

  it('names every row it can’t read, and never drops one', () => {
    const bad = (cells: string[]) => read([BANK, cells]).problems[0]?.message ?? '';
    const g = ['03/12/2026', '', 'x', '', '5.00', '', '95.00'];
    const put = (i: number, v: string) => g.map((c, n) => (n === i ? v : c));
    expect(bad(put(0, '12/25/2026'))).toMatch(/“12\/25\/2026” is not a date written day first/);
    expect(bad(put(0, ''))).toMatch(/no date/);
    expect(bad(put(0, '24/12/2026'))).toMatch(/in the future/);
    expect(bad(put(1, 'soon'))).toMatch(/not a value date/);
    expect(bad(put(4, '5.005'))).toMatch(/more than two decimal places/);
    expect(bad(put(4, '-5.00'))).toMatch(/money out column has a minus/);
    expect(bad(put(4, ''))).toMatch(/no amount/);
    expect(bad(put(5, '7.00'))).toMatch(/both the money out and the money in/);
    expect(bad(put(6, ''))).toMatch(/no balance/);
    expect(bad(put(6, 'n/a'))).toMatch(/The balance “n\/a”/);
    expect(bad([...g, 'moved'])).toMatch(/more cells than there are headings/);
    // Every row is accounted for: a line, a problem, or left out by name.
    const rows = [BANK, g, put(0, 'x'), [], ['', '', 'Grand Total', '', '5.00', '', ''], BANK, put(4, 'x')];
    const r = read(rows);
    expect([r.lines.length, r.problems.map((p) => p.row), r.leftOut.map((l) => [l.row, l.why])]).toEqual([1, [3, 7], [[5, 'word'], [6, 'headings']]]);
  });

  it('never leaves out a real line because of its words', () => {
    const r = read([BANK, ['03/12/2026', '', 'Total Energies fuel', '', '5.00', '', '95.00'], ['04/12/2026', '', 'Total Energies fuel', '', '5,0.00', '', '90.00']]);
    expect(r.lines.map((l) => l.description)).toEqual(['Total Energies fuel']);
    expect(r.problems.map((p) => p.row)).toEqual([3]);
    expect(r.leftOut).toEqual([]);
  });

  it('cuts a phone number before cutting the text, so a cut never leaves most of one', () => {
    const r = read([BANK, ['03/12/2026', '', `${'x'.repeat(489)} 0712345678`, '', '5.00', '', '95.00'], ['', '', `Total ${'y'.repeat(105)} 0712345678`, '', '', '', '']]);
    expect(r.lines[0]!.description.endsWith('x ***678')).toBe(true);
    expect(r.lines[0]!.description.length).toBeLessThanOrEqual(500);
    expect(r.leftOut[0]!.text).not.toContain('0712');
  });

  it('keeps every row it was read from, cleaned, with phone and account numbers cut and references whole', () => {
    const rows = [['Account No: 0110 2345 678901', '2026-11-01 to 2026-11-30'], BANK, ['03/12/2026', '', '=PAY\u202e 0712345678', '0712345678', '5.00', '', '95.00'], ['', '', 'Total  0712345678']];
    expect(rowsToKeep(rows, 2, MAP, { phoneInReference: false })).toEqual([
      ['Account No: ***8901', '2026-11-01 to 2026-11-30'], BANK, ['03/12/2026', '', '=PAY ***678', '0712345678', '5.00', '', '95.00'], ['', '', 'Total ***678']]);
    expect(rowsToKeep(rows, 2, MAP, { phoneInReference: true })[2]![3]).toBe('***678');
  });

  it('cuts an account number in any row it keeps, and leaves dates, amounts, ids and references whole', () => {
    const head = [...BANK, 'A/C No.', 'Posted'];
    const rows = [head, ['03/12/2026', '03/12/2026', 'TO 0110 2345 678901', '01102345678', '123456789.00', '', '-1234567890', '0110234567890', '03-12-2026 10:15:00'], ['', '', '0110234567890', '', 'A/C 0110234567890', '', '', '', '2026-12-03 10:15']];
    expect(rowsToKeep(rows, 1, MAP, { phoneInReference: false })).toEqual([
      head, ['03/12/2026', '03/12/2026', 'TO ***8901', '01102345678', '123456789.00', '', '-1234567890', '***7890', '03-12-2026 10:15:00'], ['', '', '***7890', '', 'A/C ***7890', '', '', '', '2026-12-03 10:15']]);
  });

  it('finds where the balances stop following, in the middle of a file', () => {
    const r = read([BANK, ['01/12/2026', '', 'a', '', '', '10.00', '110.00'], ['02/12/2026', '', 'b', '', '20.00', '', '90.00'], ['03/12/2026', '', 'c', '', '', '5.00', '96.00']]);
    expect(r.chainBreak).toEqual({ row: 4, expected: 9_500, found: 9_600 });
  });

  it('turns a newest-first file round, by its balances or its dates', () => {
    const r = read([BANK, ['02/12/2026', '', 'b', '', '20.00', '', '90.00'], ['02/12/2026', '', 'a', '', '', '10.00', '110.00']]);
    expect([r.newestFirst, r.chainBreak, r.opening, r.closing, r.lines.map((l) => l.description)]).toEqual([true, null, 10_000, 9_000, ['a', 'b']]);
    const none = { ...MAP, balance: null };
    const s = read([BANK, ['03/12/2026', '', 'c', '', '1.00', '', ''], ['02/12/2026', '', 'b', '', '1.00', '', ''], ['01/12/2026', '', 'a', '', '1.00', '', '']], none);
    expect([s.newestFirst, s.hasBalance, s.opening, s.lines.map((l) => l.row)]).toEqual([true, false, null, [4, 3, 2]]);
  });

  it('reads one signed column, and one with DR and CR beside it', () => {
    const H = ['Date', 'Details', 'Amount', 'Type'];
    const sig = headingSignature(H);
    const base = { ...MAP, valueDate: null, reference: null, description: [1], balance: null };
    const rows = [H, ['01/12/2026', 'in', '100.00', 'CR'], ['01/12/2026', 'out', '40.00', 'DR']];
    expect(read(rows, { ...base, amount: { kind: 'flagged', column: 2, flag: 3 } }, sig).lines.map((l) => l.amount)).toEqual([10_000, -4_000]);
    expect(read([H, ['01/12/2026', 'x', '40.00', 'REV']], { ...base, amount: { kind: 'flagged', column: 2, flag: 3 } }, sig).problems[0]!.message).toMatch(/doesn’t say whether/);
    expect(read([H, ['01/12/2026', 'in', '100.00'], ['01/12/2026', 'out', '(40.00)']], { ...base, amount: { kind: 'signed', column: 2 } }, sig).lines.map((l) => l.amount)).toEqual([10_000, -4_000]);
  });

  it('reads M-Pesa’s layout: receipt numbers, money out with a minus, failed payments left out, phones cut', () => {
    const H = ['Receipt No.', 'Completion Time', 'Details', 'Transaction Status', 'Paid In', 'Withdrawn', 'Balance', 'Other Party Info', 'A/C No.'];
    const rows = [H,
      ['tls3', '2026-12-03 16:00:00', 'Pay merchant charge', 'Completed', '', '-10.00', '1,490.00', '', ''],
      ['TLS3', '2026-12-03 16:00:00', 'Pay Bill from 254712345678', 'Completed', '500.00', '', '1,500.00', '254712345678 - JANE DOE', '0712345678'],
      ['TLS2', '2026-12-03 15:00:00', 'Pay Bill', 'Failed', '900.00', '', '', '', ''],
      ['TLS1', '2026-12-03 14:00:00', 'Pay Bill', 'Completed', '1,000.00', '', '1,000.00', '', 'INV-2026-0041']];
    const guess = guessMapping(rows)!;
    expect(guess).toMatchObject({ headings: 0, ambiguousDates: false, mapping: { date: 1, dateOrder: 'ymd', bankId: 0, payer: 7, reference: 8, amount: { kind: 'columns', out: 5, in: 4, outMinus: true }, status: { column: 3, keep: 'completed' } } });
    const m = cleanMapping(guess.mapping, H.length);
    if (!m.ok) throw new Error(m.problem);
    const r = read(rows, m.value, headingSignature(H), true);
    expect([r.problems, r.chainBreak, r.newestFirst]).toEqual([[], null, true]);
    expect(r.lines.map((l) => [l.bankId, l.amount, l.time])).toEqual([['TLS1', 100_000, '14:00:00'], ['TLS3', 50_000, '16:00:00'], ['TLS3', -1_000, '16:00:00']]);
    expect(r.lines[1]).toMatchObject({ description: 'Pay Bill from ***678', payer: '***678 - JANE DOE', reference: '***678' });
    expect(r.leftOut).toEqual([{ row: 4, why: 'status', text: expect.stringContaining('Failed') as string }]);
    expect(JSON.stringify(r)).not.toContain('254712345678');
  });
});

describe('guessing and checking a mapping', () => {
  it('fills in what the headings say, and asks when dates can be read two ways', () => {
    const g = guessMapping(ROWS)!;
    expect(g).toMatchObject({ headings: 3, ambiguousDates: true, mapping: { date: 0, valueDate: 1, description: [2], reference: 3, dateOrder: null, balance: 6, decimal: '.', amount: { kind: 'columns', out: 4, in: 5, outMinus: false } } });
    // An undecided date order is not a mapping yet.
    expect(cleanMapping(g.mapping, 7)).toMatchObject({ ok: false, problem: expect.stringContaining('day first') as string });
    expect(guessMapping([['hello'], ['world']])).toBeNull();
    expect(guessMapping([['Date', 'Details', 'Amount (KES)'], ['14.12.2026', 'x', '1.234,50']])).toMatchObject({ mapping: { decimal: ',', dateOrder: 'dmy', amount: { kind: 'signed', column: 2 } } });
  });

  it('builds a mapping again from only what it knows, and refuses the rest', () => {
    const ok = cleanMapping({ ...MAP, extra: 'x', amount: { ...MAP.amount, extra: 1 } }, 7);
    expect(ok).toEqual({ ok: true, value: MAP });
    const bad: [object | null, RegExp][] = [
      [null, /which column/], [{ ...MAP, date: 7 }, /date/], [{ ...MAP, date: '0' }, /date/], [{ ...MAP, date: -1 }, /date/], [{ ...MAP, dateOrder: 'auto' }, /day first/], [{ ...MAP, decimal: ';' }, /written/],
      [{ ...MAP, description: [] }, /details/], [{ ...MAP, description: [2, 2] }, /details/], [{ ...MAP, balance: 1.5 }, /not in this file/], [{ ...MAP, amount: { kind: 'columns', out: 4, in: 5 } }, /amounts/],
      [{ ...MAP, amount: { kind: 'columns', out: 4, in: 4, outMinus: false } }, /two different things/], [{ ...MAP, balance: 5 }, /two different things/], [{ ...MAP, description: [4] }, /can’t also be/],
      [{ ...MAP, leaveOut: ['a'] }, /leave out/], [{ ...MAP, leaveOut: Array(13).fill('total') }, /Up to 12/], [{ ...MAP, status: { column: 3, keep: '' } }, /status/],
    ];
    for (const [m, why] of bad) expect(cleanMapping(m, 7), JSON.stringify(m)).toMatchObject({ ok: false, problem: expect.stringMatching(why) as string });
  });
});
