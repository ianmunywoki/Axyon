import { guessMapping, headingSignature, readStatement } from '@axyon/ledger';
import { describe, expect, it } from 'vitest';
import { decodeStatement, guessSeparator, parseRows, readStatementCsv, StatementFileProblem } from '@/lib/statementCsv';
import { assignRole, choicesFrom, coverageWords, dateChoices, datesIn, emptyChoices, mappingFrom, readAs } from '@/lib/statements';
import { layoutChain } from '@/lib/viz/statementChain';

// The browser's half of statement import: a file into rows, rows into choices a person checks, and
// the picture of what is covered. Every name and figure is invented.

const bytes = (s: string) => new TextEncoder().encode(s);
const read = (s: string) => readStatementCsv(bytes(s));

describe('a CSV file into rows', () => {
  it('reads quotes, doubled quotes, line breaks and separators inside a cell, and every line ending', () => {
    expect(parseRows('a,"b, c","say ""hi""","two\r\nlines"\r\n1,2,3,4', ',')).toEqual([['a', 'b, c', 'say "hi"', 'two\r\nlines'], ['1', '2', '3', '4']]);
    for (const end of ['\n', '\r\n', '\r']) expect(parseRows(`a,b${end}${end}c,d${end}`, ','), JSON.stringify(end)).toEqual([['a', 'b'], [], ['c', 'd']]);
    // A stray quote inside a cell is text; spaces before an opening one don't matter.
    expect(parseRows('5" pipe, "x, y" ,z', ',')).toEqual([['5" pipe', 'x, y ', 'z']]);
    expect(parseRows('"",a', ',')).toEqual([['', 'a']]);
  });

  it('keeps empty rows in the middle, so a row has the number a spreadsheet shows, and drops the empty end', () => {
    expect(parseRows('a,b,,\n\n,,\nc\n,,\n\n', ',')).toEqual([['a', 'b'], [], [], ['c']]);
  });

  it('works out the separator from how the rows split', () => {
    expect(guessSeparator('Date;Details;Amount\n03/12/2026;Pay, then more;1.234,50\n04/12/2026;x;2,00')).toBe(';');
    expect(guessSeparator('Date\tDetails\tAmount\n1\tx, y; z\t2')).toBe('\t');
    expect(guessSeparator('Example bank\nDate,Details,Amount\n03/12/2026,"a;b",1\n04/12/2026,c;d;e,2')).toBe(',');
    expect(guessSeparator('one column\nonly')).toBe(',');
    expect(readStatementCsv(bytes('a;b,c'), ',').rows).toEqual([['a;b', 'c']]);
  });

  it('takes UTF-8 with and without its mark, Windows-1252 and UTF-16', () => {
    expect(read('\ufeffDate,b\n1,2').rows[0]).toEqual(['Date', 'b']);
    expect(decodeStatement(bytes('Café'))).toBe('Café');
    expect(decodeStatement(new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x20, 0x96]))).toBe('Café –');
    expect(decodeStatement(new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00, 0x62, 0x00]))).toBe('a,b');
  });

  it('refuses what isn’t a CSV by what is in it, not its name', () => {
    const no = (b: Uint8Array | string) => {
      try {
        readStatementCsv(typeof b === 'string' ? bytes(b) : b);
        return null;
      } catch (err) {
        expect(err).toBeInstanceOf(StatementFileProblem);
        return (err as Error).message;
      }
    };
    expect(no('%PDF-1.7 …')).toMatch(/This is a PDF/);
    expect(no(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0]))).toMatch(/Excel file/);
    expect(no(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1]))).toMatch(/Excel file/);
    expect(no('<html><table><tr><td>Date</td></tr></table></html>')).toMatch(/web page/);
    expect(no(new Uint8Array([0x61, 0, 0x62]))).toMatch(/not a text file/);
    expect(no('')).toMatch(/empty/);
    expect(no('\n , \n')).toMatch(/nothing in this file/);
    expect(no(new Uint8Array(10 * 1024 * 1024 + 1))).toMatch(/larger than 10 MB/);
  });

  it('stops at its limits and says where, never cutting a file short quietly', () => {
    expect(read(Array(5000).fill('a,b').join('\n')).rows).toHaveLength(5000);
    expect(read(`${Array(5000).fill('a,b').join('\n')}${'\n'.repeat(50)}`).rows).toHaveLength(5000);
    expect(() => read(Array(5001).fill('a,b').join('\n'))).toThrow(/more than 5,000 rows/);
    expect(read(`x\n${Array(40).fill('a').join(',')}${','.repeat(30)}`).rows[1]).toHaveLength(40);
    expect(() => read(`x,y\n${Array(41).fill('a').join(',')}`)).toThrow(/Row 2 has 41 columns/);
    expect(read(`a,${'x'.repeat(500)}`).rows[0]![1]).toHaveLength(500);
    expect(() => read(`a,b\nc,${'x'.repeat(501)}`)).toThrow(/Row 2 has a cell of more than 500 characters/);
    expect(() => read('a,b\n"never closed,c')).toThrow(/Row 2 has a quotation mark that is never closed/);
    expect(() => read(`a,b\n"never closed,${'c\n'.repeat(400)}`)).toThrow(/Row 2 has a quotation mark/);
  });

  it('leaves dangerous text exactly as it is: the server keeps it as text and the CSV helper makes it safe', () => {
    expect(read('=1+1,+2,-3,@x').rows).toEqual([['=1+1', '+2', '-3', '@x']]);
  });
});

const ROWS = [['Example bank'], ['Date', 'Details', 'Out', 'In', 'Balance'], ['03/12/2026', 'EFT KILIMA', '', '46,400.00', '212,950.00'], ['04/12/2026', 'Charges', '55.00', '', '212,895.00'], ['', 'Total', '55.00', '46,400.00', '']];

describe('saying which column is which', () => {
  it('starts from what the headings say, asks how to read dates, then reads the file as the server will', () => {
    const c0 = assignRole(emptyChoices(5), 0, 'date', ROWS, 1);
    expect(c0.dateOrder).toBeNull();
    expect(dateChoices(datesIn(c0, ROWS, 1))).toEqual({ ambiguous: true, options: [{ value: 'dmy', label: 'Day first: 03/12/2026 is 3 Dec 2026' }, { value: 'mdy', label: 'Month first: 03/12/2026 is 12 Mar 2026' }] });
    let c = assignRole(assignRole(assignRole(assignRole(c0, 1, 'description', ROWS, 1), 2, 'out', ROWS, 1), 3, 'in', ROWS, 1), 4, 'balance', ROWS, 1);
    expect(mappingFrom(c)).toMatchObject({ ok: false, problem: expect.stringMatching(/how the dates are written/) as string });
    c = { ...c, dateOrder: 'dmy' };
    const m = mappingFrom(c);
    if (!m.ok) throw new Error(m.problem);
    const r = readStatement(ROWS, headingSignature(ROWS[1]!), m.value, { today: '2026-12-23', phoneInReference: false })!;
    expect([r.problems, r.chainBreak, r.leftOut.length]).toEqual([[], null, 1]);
    expect(r.lines.map(readAs)).toEqual(['3 Dec 2026 · money in 46,400.00 · balance 212,950.00 · EFT KILIMA', '4 Dec 2026 · money out 55.00 · balance 212,895.00 · Charges']);
    // There and back: a saved mapping shows as the same choices.
    expect(mappingFrom(choicesFrom(m.value, 5))).toEqual(m);
  });

  it('moves a job from one column to another, and notices money out written with a minus', () => {
    const rows = [['When', 'What', 'Withdrawn', 'Paid in'], ['2026-12-03', 'x', '-5.00', ''], ['2026-12-03', 'y', '', '7.00']];
    let c = assignRole(emptyChoices(4), 0, 'date', rows, 0);
    expect(c.dateOrder).toBe('ymd');
    c = assignRole(c, 2, 'out', rows, 0);
    expect(c.outMinus).toBe(true);
    c = assignRole(assignRole(c, 1, 'out', rows, 0), 2, 'description', rows, 0);
    expect(c.roles).toEqual(['date', 'out', 'description', '']);
    expect(mappingFrom(c)).toMatchObject({ ok: false, problem: expect.stringMatching(/amounts/) as string });
    expect(mappingFrom(assignRole(c, 3, 'amount', rows, 0))).toMatchObject({ ok: false, problem: expect.stringMatching(/Choose either/) as string });
  });

  it('shows a guess with nothing it isn’t sure of', () => {
    const g = guessMapping([['Date', 'Amount'], ['03/12/2026', '5']])!;
    expect(choicesFrom(g.mapping, 2)).toMatchObject({ roles: ['date', 'amount'], dateOrder: null });
  });
});

describe('what is covered', () => {
  const imp = (id: string, from: string, to: string, status: 'live' | 'withdrawn' = 'live') => ({
    id, accountId: 'a', fileName: 'x.csv', from, to, lines: 3, own: 3, added: 3, seen: 0, leftOut: 0, opening: 0, closing: 300, status, by: 'Ian', at: '2026-12-10T08:00:00Z', withdrawn: null });
  const list = (imports: ReturnType<typeof imp>[], gaps: { after: string; before: string; closing: number; opening: number; shows: boolean }[] = []) => ({
    asOf: '2026-12-23', imports,
    accounts: [{ id: 'a', name: 'Bank', kind: 'bank' as const, lastFour: null, archived: false, mapped: true, hasBalance: true, coverage: { runs: [{ from: imports[0]?.from ?? '', to: imports.at(-1)?.to ?? '', opening: 0, closing: 300, imports: [] }], gaps } }],
  });

  it('says it in words', () => {
    const run = (from: string, to: string) => ({ from, to, opening: 0, closing: 1, imports: [] });
    expect(coverageWords({ runs: [], gaps: [] }, true)).toBe('No statements yet.');
    expect(coverageWords({ runs: [run('2026-11-01', '2026-12-09')], gaps: [] }, true)).toBe('Statements cover 1 Nov 2026 to 9 Dec 2026, and every balance follows from the one before.');
    expect(coverageWords({ runs: [run('2026-11-01', '2026-12-09')], gaps: [] }, false)).toMatch(/can’t check that nothing is missing/);
    expect(coverageWords({ runs: [run('2026-11-01', '2026-11-05'), run('2026-11-09', '2026-12-09')], gaps: [{ after: '2026-11-05', before: '2026-11-09', closing: 1, opening: 2, shows: true }] }, true))
      .toBe('Statements cover 1 Nov 2026 to 9 Dec 2026, with a gap between 5 Nov 2026 and 9 Nov 2026.');
  });

  it('draws one bar a live statement, overlaps apart, and the hole between', () => {
    const l = layoutChain(list([imp('1', '2026-11-01', '2026-11-20'), imp('2', '2026-11-18', '2026-11-30'), imp('3', '2026-12-10', '2026-12-20'), imp('4', '2026-12-01', '2026-12-02', 'withdrawn')],
      [{ after: '2026-11-30', before: '2026-12-10', closing: 1, opening: 2, shows: true }]), 0, 530, 20)!;
    expect([l.from, l.to]).toEqual(['2026-11-01', '2026-12-23']);
    expect(l.bars.map((b) => b.id)).toEqual(['1', '2', '3']);
    // 53 days over 530 px: ten a day.
    expect([l.bars[0]!.x, l.bars[0]!.w]).toEqual([0, 200]);
    expect(l.bars[1]!.y).toBeGreaterThan(l.bars[0]!.y);
    expect(l.bars[2]!.y).toBe(l.bars[0]!.y);
    expect([l.gaps[0]!.x, l.gaps[0]!.w]).toEqual([300, 90]);
    expect(layoutChain(list([]), 0, 500, 0)).toBeNull();
    // A year at most, cut at its start.
    const old = layoutChain(list([imp('1', '2024-01-01', '2026-12-01')]), 0, 366, 0)!;
    expect([old.from, old.bars[0]!.cut, old.bars[0]!.x]).toEqual(['2025-12-23', true, 0]);
  });
});
