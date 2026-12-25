import { csvText, type CsvValue } from '@axyon/ledger';

// The only place the browser saves a CSV file. The text is always made by the ledger package's
// csvText, which stops any cell from running as a formula (packages/ledger/src/csv-export.ts).

function save(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Download rows as a CSV file Excel opens directly. */
export const downloadCsv = (name: string, rows: readonly (readonly CsvValue[])[]) => save(name, csvText(rows));

/** Save a CSV file the API made (the payroll returns): it uses the same csvText. */
export const downloadApiCsv = (file: { filename: string; csv: string }) => save(file.filename, file.csv);

/** Save a built report's file, as the API made it. */
export const downloadBuiltReport = (today: string, csv: string) => save(`axyon-report-${today}.csv`, csv);
