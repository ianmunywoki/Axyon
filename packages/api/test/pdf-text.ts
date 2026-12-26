import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/** The words on each page of a PDF, as a reader sees them (pdf.js, which the web app shows files with). */
export async function pdfPages(pdf: Uint8Array): Promise<string[]> {
  const task = getDocument({ data: new Uint8Array(pdf), enableXfa: false, verbosity: 0 });
  const doc = await task.promise;
  const pages: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const { items } = await (await doc.getPage(n)).getTextContent();
    pages.push(items.map((i) => ('str' in i ? i.str + (i.hasEOL ? '\n' : '') : '')).join('').replace(/\u200b/g, ''));
  }
  await task.destroy();
  return pages;
}
/** All of it on one line, line breaks as spaces. */
export const flat = (pages: string[]) => pages.join(' ').replace(/\s+/g, ' ');
