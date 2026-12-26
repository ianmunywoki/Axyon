import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { DrawnBlock, DrawnDoc } from '../src/pdf-worker.js';
import { placeable } from '../src/pdf-worker.js';
import { identifyFile } from '../src/services/filetype.js';
import { drawingTurns, drawPdf } from '../src/services/pdf.js';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { flat, pdfPages } from './pdf-text.js';

// The PDF writer (pdf-worker.ts) in its own thread: what it draws, and that nothing in the text can break
// the file, hold the server up or run it out of memory.

const doc = (blocks: DrawnBlock[], over: Partial<DrawnDoc> = {}): DrawnDoc => ({
  title: 'Proposal', date: '24 December 2026', isoDate: '2026-12-24', company: { name: 'Duka Works', legalName: 'Duka Works Limited', lines: ['Westlands, Nairobi', 'KRA PIN P051234567X'] },
  look: { color: '#26399B', footer: 'Duka Works · duka.example', margins: null }, blocks, ...over,
});
/** Another company each time: one company's share of drawing in a minute has its own tests, below. */
let companies = 0;
const co = () => `company-${++companies}`;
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
    const { pdf, pages } = await drawPdf(co(), d, none);
    expect(pages).toBe(1);
    const text = flat(await pdfPages(pdf));
    for (const part of [words, 'Kazi tutakayofanya', '1. Kwanza', 'Duka Works Limited', '24 December 2026', 'KRA PIN P051234567X', 'Duka Works · duka.example']) expect(text).toContain(part);
    expect(Buffer.compare((await drawPdf(co(), d, none)).pdf, pdf)).toBe(0);
    // Axyon takes it as a PDF like any other, and it holds no link, script or form.
    expect(identifyFile(pdf, 'a.pdf').kind).toBe('pdf');
    expect(pdf.toString('latin1')).not.toMatch(/\/(JavaScript|JS|URI|Launch|AcroForm|EmbeddedFile|OpenAction|Annots)\b/);
  });

  it('prints text that looks like markup, a field or part of a PDF as text, and nothing else', async () => {
    const nasty = ') Tj ET endstream endobj %%EOF << /S /JavaScript /JS (app.alert(1)) >> <b>bold</b> <script>x</script> {{client.name}} \\( \\n -> != 3x4 fi';
    const { pdf, pages } = await drawPdf(co(), doc([para(nasty), table([row(nasty)]), { type: 'signature', party: 'client', for: nasty }], { title: nasty.slice(0, 140), company: { name: nasty, legalName: null, lines: [nasty] } }), none);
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
    const { pdf, pages } = await drawPdf(co(), doc([...many, table(rows), { type: 'signature', party: 'company', for: 'Duka Works Limited' }, { type: 'signature', party: 'client', for: 'Kilima Traders Ltd' }]), none);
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
    const { pdf } = await drawPdf(co(), doc([para('x'.repeat(20_000)), table([row('One\n'.repeat(120).trim())]), { type: 'signature', party: 'client', for: name }], { title: name.slice(0, 150), company: { name, legalName: name, lines: [name, 'y'.repeat(300)] } }), none);
    const pages = await pdfPages(pdf);
    expect(flat(pages)).toContain(name);
    expect(pages.join('').replace(/[^x]/g, '').length).toBeGreaterThanOrEqual(20_000);
    expect(pages.join(' ').match(/One/g)).toHaveLength(120);
  });

  it('refuses letters it has no shape for, by name, rather than print boxes', async () => {
    await expect(drawPdf(co(), doc([para('Mteja: 北京 مرحبا 😀')]), none)).rejects.toMatchObject({ status: 422, code: 'LETTERS_NOT_SUPPORTED', message: expect.stringContaining('北 京') });
  });

  it('stops a document that is too long, too slow or too big, and goes on working', async () => {
    const big = doc(Array.from({ length: 300 }, () => para('Maneno mengi sana. '.repeat(400))));
    const stop = { status: 422, code: 'DOCUMENT_TOO_LONG' };
    await expect(drawPdf(co(), big, none, { pages: 3 })).rejects.toMatchObject(stop);
    await expect(drawPdf(co(), big, none, { ms: 400, pages: 10_000 })).rejects.toMatchObject(stop);
    await expect(drawPdf(co(), big, none, { mb: 12, pages: 10_000 })).rejects.toMatchObject(stop);
    const small = doc([para('Habari')]);
    expect((await drawPdf(co(), small, none)).pages).toBe(1);
  }, 60_000);

  it('draws the company’s logo and letterhead, and leaves out a picture that is not what it says', async () => {
    const clear = png(40, 20, 6, Buffer.alloc((40 * 4 + 1) * 20, 2));
    const paper = png(620, 877, 2, Buffer.alloc((620 * 3 + 1) * 877, 0));
    const at = { type: 'image/png', data: clear };
    expect((await drawPdf(co(), doc([para('Habari')]), { logo: at, letterhead: null })).pdf.toString('latin1')).toContain('/Subtype /Image');
    const margins = { first: { top: 60, right: 20, bottom: 40, left: 20 }, next: { top: 30, right: 20, bottom: 30, left: 20 } };
    const on = await drawPdf(co(), doc([para('Habari')], { look: { color: '#26399B', footer: 'Duka Works · duka.example', margins } }), { logo: null, letterhead: { first: { type: 'image/png', data: paper }, next: null } });
    const text = flat(await pdfPages(on.pdf));
    // The letterhead says who the company is.
    expect(text).toContain('Habari');
    expect(text).not.toContain('duka.example');
    // A small file that would swell into a huge one, one cut short, and one that is another kind.
    const bomb = png(100, 100, 6, Buffer.alloc(80_000_000));
    expect(bomb.length).toBeLessThan(200_000);
    for (const data of [bomb, png(100, 100, 6, Buffer.alloc(50)), png(40, 20, 6, Buffer.alloc((40 * 4 + 1) * 20, 9)), png(5000, 5000, 6, Buffer.alloc(50)), clear.subarray(0, 60), Buffer.from('nothing')]) expect(placeable({ type: 'image/png', data })).toBeNull();
    await expect(drawPdf(co(), doc([para('Habari')]), { logo: null, letterhead: { first: { type: 'image/png', data: bomb }, next: null } })).rejects.toMatchObject({ status: 422, code: 'LETTERHEAD_NOT_USABLE' });
    expect(placeable({ type: 'image/webp', data: clear })).toBeNull();
    expect((await drawPdf(co(), doc([para('Habari')]), { logo: { type: 'image/png', data: bomb }, letterhead: null })).pages).toBe(1);
  });

  it('stores the letterhead and the logo once, however many pages there are (review H2)', async () => {
    const margins = { first: { top: 60, right: 20, bottom: 40, left: 20 }, next: { top: 30, right: 20, bottom: 30, left: 20 } };
    // Noise, so it doesn't pack: about 1.6 MB, as in the review.
    const page = (extra: Buffer) => ({ type: 'image/png', data: png(620, 877, 2, Buffer.concat([...Array.from({ length: 877 }, () => Buffer.concat([Buffer.from([0]), randomBytes(620 * 3)])), extra]).subarray(0, (620 * 3 + 1) * 877)) });
    const first = page(Buffer.alloc(0));
    const long = (n: number) => doc(Array.from({ length: n }, (_, i): DrawnBlock[] => [para(`Page ${i}`), { type: 'page_break' }]).flat().slice(0, -1), { look: { color: '#26399B', footer: 'x', margins } });
    const images = (pdf: Buffer) => pdf.toString('latin1').match(/\/Subtype \/Image/g)?.length ?? 0;
    const one = await drawPdf(co(), long(1), { logo: null, letterhead: { first, next: null } });
    const forty = await drawPdf(co(), long(40), { logo: null, letterhead: { first, next: null } });
    expect([one.pages, forty.pages, images(one.pdf), images(forty.pdf)]).toEqual([1, 40, 1, 1]);
    expect(forty.pdf.length - one.pdf.length).toBeLessThan(100_000);
    expect(images((await drawPdf(co(), long(40), { logo: null, letterhead: { first, next: page(Buffer.alloc(0)) } })).pdf)).toBe(2);
    // Past the size a file may have it stops, before anything is handed back.
    await expect(drawPdf(co(), long(2), { logo: null, letterhead: { first, next: null } }, { bytes: 1_000_000 })).rejects.toMatchObject({ status: 422, code: 'DOCUMENT_TOO_LARGE' });
    // Memory outside the heap counts: the heap alone stays far under this limit.
    await expect(drawPdf(co(), long(90), { logo: null, letterhead: { first: { type: 'image/png', data: Buffer.concat([first.data, Buffer.alloc(0)]) }, next: { type: 'image/jpeg', data: Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(90_000_000)]) } } }, { mb: 64 })).rejects.toMatchObject({ code: 'DOCUMENT_TOO_LONG' });
  }, 60_000);

  it('refuses a letterhead it can’t read, leaves out such a logo, and never answers with a fault (review L2)', async () => {
    const cut = png(620, 877, 2, Buffer.alloc((620 * 3 + 1) * 877)).subarray(0, -12);
    // A size header cut short, no size and five colours, one colour that isn't told, and twelve bits a colour (N3).
    const sof = (...rest: number[]) => ({ type: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xc0, ...rest, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0, 0xff, 0xd9]) });
    const three = [1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0];
    expect(placeable(sof(0, 17, 8, 0, 9, 0, 9, 3, ...three))).not.toBeNull();
    const cutShort = { type: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0]) };
    for (const bad of [cutShort, sof(0, 23, 8, 0, 0, 0, 0, 5, ...three, ...three.slice(0, 6)), sof(0, 17, 8, 0, 9, 0, 0, 3, ...three), sof(0, 14, 8, 0, 9, 0, 9, 2, ...three.slice(0, 6)), sof(0, 14, 8, 0, 9, 0, 9, 3, ...three.slice(0, 6)), sof(0, 17, 12, 0, 9, 0, 9, 3, ...three), { type: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }, { type: 'image/jpeg', data: Buffer.concat([Buffer.from([0xff, 0xd8]), randomBytes(500)]) }, { type: 'image/png', data: cut }]) {
      await expect(drawPdf(co(), doc([para('Habari')]), { logo: null, letterhead: { first: bad, next: null } })).rejects.toMatchObject({ status: 422, code: 'LETTERHEAD_NOT_USABLE' });
      expect((await drawPdf(co(), doc([para('Habari')]), { logo: bad, letterhead: null })).pages).toBe(1);
    }
  });

  it('underlines what came from a record, and loses none of it over lines and pages', async () => {
    const filled = 'Shirika la Wakulima '.repeat(12).trim();
    const runs = [{ text: 'Between us and ', filled: false }, { text: filled, filled: true }, { text: ', of Nairobi.', filled: false }];
    const text = runs.map((r) => r.text).join('');
    const both = [{ type: 'paragraph', text, runs }, { type: 'heading', level: 1, text, runs }, { type: 'list', ordered: true, items: [text, 'Plain'], runs: [runs, null] }] as DrawnBlock[];
    const marked = flat(await pdfPages((await drawPdf(co(), doc(Array.from({ length: 12 }, () => both).flat()), none)).pdf));
    expect(marked.split(text).length - 1).toBe(36);
    const raw = async (b: DrawnBlock) => (await drawPdf(co(), doc([b]), none)).pdf;
    expect(Buffer.compare(await raw({ type: 'paragraph', text }), await raw({ type: 'paragraph', text, runs }))).not.toBe(0);
  });
});

describe('fonts (pdfkit 0.21.0: CVE-2026-151173, a font the attacker supplies)', () => {
  const src = new URL('../src/', import.meta.url);
  const used = (pdf: Buffer) => [...new Set([...pdf.toString('latin1').matchAll(/\/(?:BaseFont|FontName) \/(?:[A-Z]{6}\+)?([^\s/>]+)/g)].map((m) => m[1]))].sort();

  it('are the two files that came with Axyon, whatever a person, a setting, an upload or a picture says', async () => {
    const fontFile = readFileSync(new URL('../assets/fonts/Inter-Regular.otf', import.meta.url));
    // A font sent as every picture there is, and named in every place that takes words or an extra setting.
    const say = '/etc/fonts/evil.ttf';
    const sly = { ...doc([{ ...para(say), font: say } as DrawnBlock, { type: 'heading', level: 1, text: say, font: fontFile } as unknown as DrawnBlock], { title: say, company: { name: say, legalName: say, lines: [say] } }), font: say, fonts: { body: say } } as unknown as DrawnDoc;
    Object.assign(sly.look, { font: say, color: '#26399B', footer: say });
    for (const type of ['image/png', 'image/jpeg', 'font/otf', 'font/ttf']) {
      expect(placeable({ type, data: fontFile })).toBeNull();
      expect(used((await drawPdf(co(), sly, { logo: { type, data: fontFile }, letterhead: null })).pdf)).toEqual(['Inter-Regular', 'Inter-SemiBold']);
      await expect(drawPdf(co(), sly, { logo: null, letterhead: { first: { type, data: fontFile }, next: null } })).rejects.toMatchObject({ code: 'LETTERHEAD_NOT_USABLE' });
    }
  });

  it('are the files on record, and one file alone speaks to the writer', () => {
    const at = new URL('../assets/fonts/', import.meta.url);
    const said = [...readFileSync(new URL('README.txt', at), 'utf8').matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)].map((m) => [m[2], m[1]]);
    expect(readdirSync(at).filter((f) => !/\.txt$/.test(f)).sort()).toEqual(said.map(([f]) => f).sort());
    for (const [file, sha] of said) expect(createHash('sha256').update(readFileSync(new URL(file!, at))).digest('hex'), file).toBe(sha);
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    const naming = (re: RegExp) => files.filter((f) => re.test(readFileSync(new URL(f, src), 'utf8')));
    expect(naming(/pdfkit'|fontkit'|registerFont|\.openImage\(/)).toEqual(['pdf-worker.ts']);
    // In it, a font is only ever one of the two names, and both come from fixed files.
    const text = readFileSync(new URL('pdf-worker.ts', src), 'utf8');
    expect([...text.matchAll(/registerFont\(([^;]+)\);/g)].map((m) => m[1])).toEqual([`'body', regular`, `'strong', font('Inter-SemiBold.otf')`]);
    expect([...text.matchAll(/(?<![A-Za-z])font\('([^']+)'\)/g)].map((m) => m[1]).sort()).toEqual(['Inter-Regular.otf', 'Inter-SemiBold.otf', 'body']);
    expect([...text.matchAll(/pdf\.font\(([^)]+)\)/g)].map((m) => m[1])).toEqual([`'body'`, 'f']);
    expect(text).toContain(`const style = (f: 'body' | 'strong',`);
  });
});

describe('turns at the writer (review M3)', () => {
  // Long enough that nobody gives up on a busy machine; the test about waiting says how long itself.
  const limits = { atOnce: 2, each: 3, all: 5, waitMs: 20_000, shareMs: 1000 };
  const tick = () => new Promise((r) => setTimeout(r, 1));
  function desk(over: object = {}) {
    let clock = 0;
    const turns = drawingTurns({ ...limits, ...over }, () => clock);
    const begun: string[] = [];
    const ends: Record<string, () => void> = {};
    const draw = (co: string, n: number, ms = 0) => turns(co, () => new Promise<void>((r) => { begun.push(co + n); ends[co + n] = () => { clock += ms; r(); }; }));
    return { draw, begun, end: async (x: string) => { ends[x]!(); await tick(); }, later: (ms: number) => { clock += ms; } };
  }

  it('gives one company one place at a time, and the next place to whoever has waited behind it', async () => {
    const d = desk();
    const all = [d.draw('a', 1), d.draw('a', 2), d.draw('a', 3), d.draw('a', 4)];
    await tick();
    expect(d.begun).toEqual(['a1']);
    all.push(d.draw('b', 1), d.draw('c', 1));
    await tick();
    expect(d.begun).toEqual(['a1', 'b1']);
    await d.end('a1');
    // c came after three of a's, and goes before the rest of them.
    expect(d.begun).toEqual(['a1', 'b1', 'a2']);
    await d.end('b1');
    expect(d.begun).toEqual(['a1', 'b1', 'a2', 'c1']);
    for (const x of ['a2', 'c1', 'a3', 'a4']) await d.end(x);
    await Promise.all(all);
  });

  it('serves first whoever has drawn least in the last minute (N2)', async () => {
    const d = desk({ shareMs: 60_000 });
    const all = [d.draw('a', 1, 10_000), d.draw('b', 1, 1), d.draw('a', 2), d.draw('b', 2), d.draw('c', 1, 5000), d.draw('d', 1)];
    await tick();
    await d.end('a1');
    // a and b were waiting before c and d, which have drawn nothing yet.
    expect(d.begun).toEqual(['a1', 'b1', 'c1']);
    await d.end('b1');
    expect(d.begun.at(-1)).toBe('d1');
    all.push(d.draw('c', 2));
    await d.end('c1');
    // c has drawn five seconds, the others ten.
    expect(d.begun.at(-1)).toBe('c2');
    for (const x of ['d1', 'c2', 'a2', 'b2']) await d.end(x);
    await Promise.all(all);
  });

  it('has room for so many, waits so long, and draws so much a minute for each company', async () => {
    const d = desk({ waitMs: 300 });
    const kept = [d.draw('a', 1), d.draw('a', 2), d.draw('a', 3), d.draw('a', 4)].map((p) => p.catch((e: { code: string }) => e.code));
    // A fourth waiting for the same company is told to come back; another company is served.
    await expect(d.draw('a', 5)).rejects.toMatchObject({ status: 503, code: 'BUSY' });
    const b = d.draw('b', 1);
    await tick();
    expect(d.begun).toEqual(['a1', 'b1']);
    // Nobody waits for ever.
    expect(await kept[1]).toBe('BUSY');
    d.later(0);
    await d.end('a1'); await d.end('b1'); await b;
    const long = desk();
    const one = long.draw('a', 1, 1200);
    await tick(); await long.end('a1'); await one;
    // With nobody else about it may go on; while another company is at the writer it may not, until a minute is past.
    const alone = long.draw('a', 2); await tick(); await long.end('a2'); await alone;
    const other = long.draw('b', 1);
    await expect(long.draw('a', 3)).rejects.toMatchObject({ status: 429, code: 'TOO_MANY_REQUESTS' });
    long.later(60_001);
    const again = long.draw('a', 4); await tick(); await long.end('a4'); await again;
    await long.end('b1'); await other;
    // A drawing that fails gives its place back.
    const turns = drawingTurns(limits);
    await expect(turns('a', async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(await turns('a', async () => 'yes')).toBe('yes');
  });
});
