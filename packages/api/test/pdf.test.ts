import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { DrawnBlock, DrawnDoc } from '../src/pdf-worker.js';
import { placeable } from '../src/pdf-worker.js';
import { identifyFile } from '../src/services/filetype.js';
import { drawPdf } from '../src/services/pdf.js';
import { flat, pdfPages } from './pdf-text.js';

// The PDF writer (pdf-worker.ts) in its own thread: what it draws, and that nothing in the text can break
// the file, hold the server up or run it out of memory.

const doc = (blocks: DrawnBlock[], over: Partial<DrawnDoc> = {}): DrawnDoc => ({
  title: 'Proposal', date: '24 December 2026', isoDate: '2026-12-24', company: { name: 'Duka Works', legalName: 'Duka Works Limited', lines: ['Westlands, Nairobi', 'KRA PIN P051234567X'] },
  look: { color: '#26399B', footer: 'Duka Works · duka.example', margins: null }, blocks, ...over,
});
const none = { logo: null, letterhead: null };
const para = (text: string): DrawnBlock => ({ type: 'paragraph', text });
const row = (description: string, amount = '100,000.00') => ({ description, quantity: '1', rate: amount, vat: '16%', amount });
const table = (rows: ReturnType<typeof row>[]): DrawnBlock => ({ type: 'lines', currency: 'KES', rows, net: '100,000.00', vat: '16,000.00', total: '116,000.00' });

/** A PNG with these header bytes and this unpacked content. */
function png(w: number, h: number, kind: number, raw: Buffer) {
  const chunk = (name: string, data: Buffer) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length); b.write(name, 4, 'latin1'); data.copy(b, 8); return b; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = kind;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

describe('the PDF writer', () => {
  it('writes Kiswahili, Gĩkũyũ and other accented names as they are, and the same bytes each time', async () => {
    const words = 'Ng’ombe wa ng’ambo. Wanjirũ wa Gĩthĩnji, Kĩambu. Łódź, Žižek, Nguyễn, Çelik, Ærø, Ħamrun, José Ñandú, Αθήνα, Київ. “Bei” – 50% – €20.';
    const d = doc([{ type: 'heading', level: 1, text: 'Kazi tutakayofanya' }, para(words), { type: 'list', ordered: true, items: ['Kwanza', 'Pili'] }]);
    const { pdf, pages } = await drawPdf(d, none);
    expect(pages).toBe(1);
    const text = flat(await pdfPages(pdf));
    for (const part of [words, 'Kazi tutakayofanya', '1. Kwanza', 'Duka Works Limited', '24 December 2026', 'KRA PIN P051234567X', 'Duka Works · duka.example']) expect(text).toContain(part);
    expect(Buffer.compare((await drawPdf(d, none)).pdf, pdf)).toBe(0);
    // Axyon takes it as a PDF like any other, and it holds no link, script or form.
    expect(identifyFile(pdf, 'a.pdf').kind).toBe('pdf');
    expect(pdf.toString('latin1')).not.toMatch(/\/(JavaScript|JS|URI|Launch|AcroForm|EmbeddedFile|OpenAction|Annots)\b/);
  });

  it('prints text that looks like markup, a field or part of a PDF as text, and nothing else', async () => {
    const nasty = ') Tj ET endstream endobj %%EOF << /S /JavaScript /JS (app.alert(1)) >> <b>bold</b> <script>x</script> {{client.name}} \\( \\n -> != 3x4 fi';
    const { pdf, pages } = await drawPdf(doc([para(nasty), table([row(nasty)]), { type: 'signature', party: 'client', for: nasty }], { title: nasty.slice(0, 140), company: { name: nasty, legalName: null, lines: [nasty] } }), none);
    expect(pages).toBe(1);
    expect(flat(await pdfPages(pdf)).split('<script>x</script> {{client.name}} \\( \\n -> != 3x4 fi').length).toBeGreaterThanOrEqual(5);
    expect(identifyFile(pdf, 'a.pdf').kind).toBe('pdf');
    const raw = pdf.toString('latin1');
    // The file's own details hold plain words only, so the one end of the file is its own.
    expect(raw.match(/%%EOF/g)).toHaveLength(1);
    expect(raw).toContain('Tj ET endstream endobj EOF');
    expect(raw).not.toMatch(/\) Tj ET|<script>/);
  });

  it('breaks pages without losing a word: rows whole, headings with what follows, signatures together', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => row(`Line ${i + 1} of the quote.`, `${i + 1},000.00`));
    const many = Array.from({ length: 40 }, (_, i): DrawnBlock[] => [{ type: 'heading', level: 1, text: `Heading ${i + 1}` }, para(`Body ${i + 1}. ${'Maneno mengi hapa. '.repeat(18)}End ${i + 1}.`)]).flat();
    const { pdf, pages } = await drawPdf(doc([...many, table(rows), { type: 'signature', party: 'company', for: 'Duka Works Limited' }, { type: 'signature', party: 'client', for: 'Kilima Traders Ltd' }]), none);
    const text = await pdfPages(pdf);
    expect(text).toHaveLength(pages);
    for (let i = 1; i <= 200; i++) expect(text.some((t) => t.includes(`Line ${i} of the quote.`) && t.includes(` ${i},000.00`) || t.includes(`Line ${i} of the quote.`)), `row ${i}`).toBe(true);
    for (let i = 1; i <= 40; i++) expect(text.find((t) => t.includes(`Heading ${i}\n`) || t.includes(`Heading ${i} `) || t.includes(`Heading ${i}B`)), `heading ${i}`).toContain(`Body ${i}.`);
    const last = text.find((t) => t.includes('Signed for Duka Works Limited'))!;
    expect(last).toContain('Signed for Kilima Traders Ltd');
    text.forEach((t, i) => expect(t).toContain(`Page ${i + 1} of ${pages}`));
    // The table's heading is on every page it runs over.
    expect(text.filter((t) => /Line \d+ of the quote/.test(t)).every((t) => t.includes('Description'))).toBe(true);
  });

  it('keeps long names, one unbroken run and a description longer than a page on the paper', async () => {
    const name = 'Shirika la Maendeleo ya Wakulima wa Kaunti ya '.repeat(5).slice(0, 200).trim();
    const { pdf } = await drawPdf(doc([para('x'.repeat(20_000)), table([row('One\n'.repeat(120).trim())]), { type: 'signature', party: 'client', for: name }], { title: name.slice(0, 150), company: { name, legalName: name, lines: [name, 'y'.repeat(300)] } }), none);
    const pages = await pdfPages(pdf);
    expect(flat(pages)).toContain(name);
    expect(pages.join('').replace(/[^x]/g, '').length).toBeGreaterThanOrEqual(20_000);
    expect(pages.join(' ').match(/One/g)).toHaveLength(120);
  });

  it('refuses letters it has no shape for, by name, rather than print boxes', async () => {
    await expect(drawPdf(doc([para('Mteja: 北京 مرحبا 😀')]), none)).rejects.toMatchObject({ status: 422, code: 'LETTERS_NOT_SUPPORTED', message: expect.stringContaining('北 京') });
  });

  it('stops a document that is too long, too slow or too big, and goes on working', async () => {
    const big = doc(Array.from({ length: 300 }, () => para('Maneno mengi sana. '.repeat(400))));
    const stop = { status: 422, code: 'DOCUMENT_TOO_LONG' };
    await expect(drawPdf(big, none, { pages: 3 })).rejects.toMatchObject(stop);
    await expect(drawPdf(big, none, { ms: 400, pages: 10_000 })).rejects.toMatchObject(stop);
    await expect(drawPdf(big, none, { mb: 12, pages: 10_000 })).rejects.toMatchObject(stop);
    // Two at a time, ten waiting, and the rest are told to come back. Everyone else is served.
    const small = doc([para('Habari')]);
    const all = await Promise.allSettled(Array.from({ length: 16 }, () => drawPdf(small, none)));
    expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(12);
    expect(all.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(Array(4).fill('BUSY'));
    expect((await drawPdf(small, none)).pages).toBe(1);
  }, 60_000);

  it('draws the company’s logo and letterhead, and leaves out a picture that is not what it says', async () => {
    const clear = png(40, 20, 6, Buffer.alloc((40 * 4 + 1) * 20, 2));
    const paper = png(620, 877, 2, Buffer.alloc((620 * 3 + 1) * 877, 0));
    const at = { type: 'image/png', data: clear };
    expect((await drawPdf(doc([para('Habari')]), { logo: at, letterhead: null })).pdf.toString('latin1')).toContain('/Subtype /Image');
    const margins = { first: { top: 60, right: 20, bottom: 40, left: 20 }, next: { top: 30, right: 20, bottom: 30, left: 20 } };
    const on = await drawPdf(doc([para('Habari')], { look: { color: '#26399B', footer: 'Duka Works · duka.example', margins } }), { logo: null, letterhead: { first: { type: 'image/png', data: paper }, next: null } });
    const text = flat(await pdfPages(on.pdf));
    // The letterhead says who the company is.
    expect(text).toContain('Habari');
    expect(text).not.toContain('duka.example');
    // A small file that would swell into a huge one, one cut short, and one that is another kind.
    const bomb = png(100, 100, 6, Buffer.alloc(80_000_000));
    expect(bomb.length).toBeLessThan(200_000);
    for (const data of [bomb, png(100, 100, 6, Buffer.alloc(50)), png(40, 20, 6, Buffer.alloc((40 * 4 + 1) * 20, 9)), png(5000, 5000, 6, Buffer.alloc(50)), clear.subarray(0, 60), Buffer.from('nothing')]) expect(placeable({ type: 'image/png', data })).toBeNull();
    await expect(drawPdf(doc([para('Habari')]), { logo: null, letterhead: { first: { type: 'image/png', data: bomb }, next: null } })).rejects.toMatchObject({ status: 422, code: 'LETTERHEAD_NOT_USABLE' });
    expect(placeable({ type: 'image/webp', data: clear })).toBeNull();
    expect((await drawPdf(doc([para('Habari')]), { logo: { type: 'image/png', data: bomb }, letterhead: null })).pages).toBe(1);
  });
});
