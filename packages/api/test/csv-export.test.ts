import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { csvCell, csvText, startsFormula } from '@axyon/ledger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadApiCsv, downloadCsv } from '@/lib/csv';
import { importTemplate } from '../src/services/imports.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const files = ['packages/api/src', 'packages/ledger/src', 'packages/web/app', 'packages/web/components', 'packages/web/lib'].flatMap((dir) =>
  readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' }).filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => relative(root, join(root, dir, f)).replaceAll('\\', '/')));

// The one way CSV leaves Axyon (finding F6): what it does to dangerous text, and that nothing else
// in the app builds a CSV file.

describe('a cell in a CSV file', () => {
  it('never starts a formula: every case in OWASP’s list, after spaces, and in full width', () => {
    const lead = ['', ' ', '   ', '\u00a0', '\u2003', '\u3000', '\u200b', '\u202e', '\ufeff', '\u0000', ' \u200f ', '\u{e0020}', '\u{e0100}', '\u3164', '\u115f', '\u1160', '\uffa0', '\u2800', '\u034f', '\ufe0f', '\u180b'];
    for (const sign of ['=', '+', '-', '@', '\uff1d', '\uff0b', '\uff0d', '\uff20']) {
      for (const l of lead) {
        const text = `${l}${sign}HYPERLINK("http://x")`;
        expect(startsFormula(text), JSON.stringify(text)).toBe(true);
        expect(csvCell(text).startsWith(`"'`), JSON.stringify(text)).toBe(true);
      }
    }
    for (const c of ['\t', '\r', '\n']) expect(csvCell(`${c}cmd`)).toBe(`"'${c}cmd"`);
    expect(csvCell('+254712')).toBe(`"'+254712"`);
    expect(csvCell('-500.00')).toBe(`"'-500.00"`);
  });

  it('quotes all text and doubles its quotes, so nothing inside can start another cell', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('Wanjiru, K')).toBe('"Wanjiru, K"');
    expect(csvCell('a",=1+1,"b')).toBe('"a"",=1+1,""b"');
    expect(csvCell('two\r\n=lines;x')).toBe('"two\r\n=lines;x"');
  });

  it('leaves ordinary text and Axyon’s own numbers as they are', () => {
    for (const t of ['Kilima Logistics', '3 - 4', 'a=b', '−5', "'quoted", '0712', ' plain']) expect(csvCell(t)).toBe(`"${t}"`);
    expect([csvCell(-12.5), csvCell(0), csvCell(Number.NaN), csvCell(null), csvCell(undefined), csvCell('')]).toEqual(['-12.5', '0', '', '', '', '']);
    expect(csvText([['A', 1], [], ['=x', null]])).toBe('\ufeff"A",1\r\n\r\n"\'=x",\r\n');
  });
});

describe('a file meant to be uploaded to a portal', () => {
  it('has no byte-order mark and quotes only what needs them, and still never starts a formula', () => {
    expect(csvText([['PIN', 'Name'], ['A1', 'Wanjiru, K'], ['=1+1', ' @SUM(A1)'], ['a "b" c', null], [12.5, '-5']], { upload: true }))
      .toBe(`PIN,Name\r\nA1,"Wanjiru, K"\r\n'=1+1,' @SUM(A1)\r\n"a ""b"" c",\r\n12.5,'-5\r\n`);
  });
  it('is asked for by the payroll returns alone', () => {
    expect(files.filter((f) => /upload: true/.test(readFileSync(join(root, f), 'utf8')))).toEqual(['packages/api/src/services/payroll.ts']);
  });
});

describe('downloads in the browser', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('save exactly what the helper wrote', async () => {
    const saved: { name: string; text: Promise<string>; type: string }[] = [];
    let blob: Blob;
    vi.stubGlobal('document', { createElement: () => { const a = { href: '', download: '', click: () => saved.push({ name: a.download, text: blob.text(), type: blob.type }) }; return a; } });
    vi.stubGlobal('URL', { createObjectURL: (b: Blob) => { blob = b; return 'blob:x'; }, revokeObjectURL: () => undefined });
    downloadCsv('lines.csv', [['Details'], ['=1+1'], [' @SUM(A1)', -5]]);
    downloadApiCsv({ filename: 'paye.csv', csv: csvText([['+x']]) });
    expect(saved.map((s) => s.name)).toEqual(['lines.csv', 'paye.csv']);
    // Blob.text() drops the byte-order mark.
    expect(await saved[0]!.text).toBe('"Details"\r\n"\'=1+1"\r\n"\' @SUM(A1)",-5\r\n');
    expect(await saved[1]!.text).toBe('"\'+x"\r\n');
  });
});

describe('the helper is the only way a CSV leaves the app', () => {
  /** Where each sign of a CSV file may appear, and why. Anywhere else fails the build. */
  const SIGNS: { what: string; sign: RegExp; allowed: Record<string, string> }[] = [
    { what: 'the CSV file type', sign: /text\/csv/, allowed: {
      'packages/web/lib/csv.ts': 'the one place the browser saves a CSV',
      'packages/api/src/app.ts': 'the import templates, made by csvText (checked below)',
      'packages/api/src/routes/built-reports.ts': 'a built report, made by csvText (checked below)',
      'packages/api/src/services/filetype.ts': 'recognising a file somebody uploaded; nothing is built',
      'packages/web/app/c/[companyId]/settings/import/page.tsx': 'the file picker’s list of types',
      'packages/web/app/c/[companyId]/money-in/statements/import/page.tsx': 'the file picker’s list of types',
    } },
    { what: 'cells joined with a comma, semicolon or tab and lines with a line break', sign: /\.join\((['"`])(?:,|;|\\t)\1\)[\s\S]{0,80}\.join\((['"`])\\r?\\?n?\2\)/, allowed: { 'packages/ledger/src/csv-export.ts': 'the helper itself' } },
    { what: 'quotes doubled, as CSV does', sign: /replace(?:All)?\((?:\/"\/g|'"'|"\\""), ?(?:'""'|`""`|"\\"\\"")\)/, allowed: {
      'packages/ledger/src/csv-export.ts': 'the helper itself',
      'packages/api/src/startup.ts': 'quoting a database name in the start-up message about the TEMP right; no file is made',
    } },
    { what: 'a file named .csv given to a download', sign: /filename[^\n]*\.csv|\.download\s*=[^\n]*\.csv|\bdownload:[^\n]*\.csv/, allowed: {
      'packages/web/lib/csv.ts': 'saving a payroll return the API made with csvText',
      'packages/api/src/services/payroll.ts': 'the payroll returns, made by csvText (checked below)',
      'packages/api/src/services/built-reports.ts': 'a built report, made by csvText (checked below)',
      'packages/api/src/services/imports.ts': 'the import templates, made by csvText (checked below)',
    } },
  ];

  it('finds no other file that builds one', () => {
    expect(files.length).toBeGreaterThan(200);
    const strays: string[] = [];
    for (const f of files) {
      const text = readFileSync(join(root, f), 'utf8');
      for (const s of SIGNS) if (s.sign.test(text) && !(f in s.allowed)) strays.push(`${f}: ${s.what}`);
    }
    expect(strays, 'use csvText or downloadCsv instead').toEqual([]);
  });

  it('and would notice one', () => {
    const byHand = ["new Blob([rows.map((r) => r.join(',')).join('\\n')])", "reply.header('content-type', 'text/csv')", 'const cell = (s) => `"${s.replace(/"/g, \'""\')}"`', "a.download = `lines-${id}.csv`"];
    for (const code of byHand) expect(SIGNS.some((s) => s.sign.test(code)), code).toBe(true);
  });

  it('is what the API’s own files are made with', () => {
    for (const f of ['services/payroll.ts', 'services/imports.ts', 'services/built-reports.ts']) {
      const text = readFileSync(join(root, 'packages/api/src', f), 'utf8');
      for (const line of text.split('\n').filter((l) => /filename[^\n]*\.csv/.test(l))) expect(line, f).toContain('csvText(');
    }
    for (const kind of ['clients', 'invoices', 'opening_balances', 'numbering'] as const) {
      const cells = importTemplate(kind).body.slice(1).trimEnd().split('\r\n').flatMap((l) => l.split(',')).filter(Boolean);
      for (const c of cells) expect(c, kind).toMatch(/^("[^'=+\-@].*|.*")$/);
    }
  });
});
