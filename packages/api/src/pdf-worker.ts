import { readFileSync } from 'node:fs';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { inflateSync } from 'node:zlib';
import PDFDocument from 'pdfkit';

// Draws one document as a PDF, in a thread of its own (services/pdf.ts starts it, with a limit on its
// time and memory). It only ever writes: it is given blocks of plain text and the company's look, and
// opens no PDF and no address. Text is drawn letter by letter and never read as markup, so nothing in a
// client's name or a quote can change the file. The same input gives the same bytes: no clock, nothing
// at random. A change to anything drawn here needs a new DRAWING number (services/doc-merge.ts).
//
// One file, with no imports of ours: the tests run it straight from source.

/** What is drawn: every field already filled in. generated_documents.resolved keeps exactly this. */
/** A piece of a text, and whether it came from a record. */
export interface Run { text: string; filled: boolean }
/** `runs`, in a contract or an NDA: the same text in pieces, so that what came from a record is underlined. */
export type DrawnBlock =
  | { type: 'heading'; level: 1 | 2; text: string; runs?: Run[] }
  | { type: 'paragraph'; text: string; runs?: Run[] }
  | { type: 'list'; ordered: boolean; items: string[]; runs?: (Run[] | null)[] }
  | { type: 'lines'; currency: string; rows: { description: string; quantity: string; rate: string; vat: string; amount: string }[]; net: string; vat: string; total: string }
  | { type: 'signature'; party: 'company' | 'client'; for: string }
  | { type: 'page_break' };

export interface Margins { top: number; right: number; bottom: number; left: number }
export interface DrawnDoc {
  title: string;
  /** As printed: "24 December 2026". */
  date: string;
  /** YYYY-MM-DD: the file's own date, so that drawing it again gives the same bytes. */
  isoDate: string;
  company: { name: string; legalName: string | null; lines: string[] };
  look: { color: string; footer: string; margins: { first: Margins; next: Margins } | null };
  blocks: DrawnBlock[];
}
export interface DrawInput {
  doc: DrawnDoc;
  logo: { type: string; data: Uint8Array } | null;
  /** The letterhead's pages. With one, the company's name, address and footer are its own. */
  letterhead: { first: { type: string; data: Uint8Array }; next: { type: string; data: Uint8Array } | null } | null;
  maxPages: number;
  /** Most bytes the finished file may have. */
  maxBytes: number;
}
export type DrawOutput =
  | { ok: true; pdf: Uint8Array; pages: number }
  | { ok: false; reason: 'too_long' }
  | { ok: false; reason: 'too_big' }
  | { ok: false; reason: 'letterhead' }
  | { ok: false; reason: 'letters'; letters: string[] };

const MM = 72 / 25.4;
const PAGE = { w: 595.28, h: 841.89 };
const INK = '#0a0a0c';
const SOFT = '#5a5d66';
const LABEL = '#6b6e76';
const BUILT_IN: Margins = { top: 16, right: 16, bottom: 22, left: 16 };
const BODY = 10;
const GAP = 3.2;
/** The file's own details (its title) hold plain words only: they are written into the file outside its pages. */
const detail = (s: string) => s.replace(/[<>()[\]{}\\/%&"'\u0000-\u001f\u200b]+/g, ' ').replace(/ +/g, ' ').trim();
/** Letters as typed: Inter would otherwise draw "->" as an arrow. */
const FEATURES = { calt: false, clig: false, dlig: false } as unknown as PDFKit.Mixins.OpenTypeFeatures[];
/** Figures in the table are all of one width, so they line up. (In a sentence that would also widen every hyphen.) */
const FIGURES = { calt: false, clig: false, dlig: false, tnum: true } as unknown as PDFKit.Mixins.OpenTypeFeatures[];

class TooLong extends Error {}
class TooBig extends Error {}
type Image = { type: string; data: Uint8Array };
/** A picture the writer has read. */
type Opened = { width: number; height: number };

/** Whether a JPEG's own header gives a size and the colours a PDF can hold: grey, three or four. */
function plainJpeg(buf: Buffer): boolean {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  for (let i = 2; i + 4 <= buf.length;) {
    if (buf[i] !== 0xff) return false;
    const marker = buf[i + 1]!;
    // Padding, and marks with nothing behind them.
    if (marker === 0xff) { i += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) return false;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (len < 8) return false;
      const colours = buf[i + 9]!;
      return buf[i + 4] === 8 && buf.readUInt16BE(i + 5) > 0 && buf.readUInt16BE(i + 7) > 0 && [1, 3, 4].includes(colours) && len === 8 + 3 * colours;
    }
    // The picture itself begins, or it ends, with no size said.
    if (marker === 0xda || marker === 0xd9) return false;
    i += 2 + len;
  }
  return false;
}

/**
 * A picture the writer can place, or null. JPEGs and plain PNGs go in as they are, never decoded. A
 * see-through PNG must be unpacked, so first it is unpacked here with a hard stop at the size its own
 * header gives: a small file that swells into a huge one is left out.
 */
export function placeable(image: Image | null): Buffer | null {
  if (!image) return null;
  const buf = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);
  if (image.type === 'image/jpeg') return plainJpeg(buf) ? buf : null;
  if (image.type !== 'image/png' || buf.length < 45 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  const [w, h, bits, kind, interlaced] = [buf.readUInt32BE(16), buf.readUInt32BE(20), buf[24]!, buf[25]!, buf[28]!];
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[kind];
  if (!channels || interlaced || w < 1 || h < 1 || w > 4096 || h > 6000) return null;
  const parts: Buffer[] = [];
  let whole = false;
  let seeThrough = kind === 4 || kind === 6;
  for (let i = 8; i + 12 <= buf.length;) {
    const len = buf.readUInt32BE(i);
    const name = buf.toString('latin1', i + 4, i + 8);
    if (i + 12 + len > buf.length) return null;
    if (name === 'IDAT') parts.push(buf.subarray(i + 8, i + 8 + len));
    if (name === 'tRNS') seeThrough = true;
    if (name === 'IEND') whole = true;
    i += 12 + len;
  }
  if (!whole || !parts.length) return null;
  if (!seeThrough) return buf;
  if (bits > 8 || w * h > 4_000_000) return null;
  const expected = (Math.ceil((w * channels * bits) / 8) + 1) * h;
  try {
    const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: expected });
    if (raw.length !== expected) return null;
    // Each row begins with one of five filters: the writer stops at any other.
    for (let y = 0; y < h; y++) if (raw[y * (expected / h)]! > 4) return null;
  } catch {
    return null;
  }
  return buf;
}

/**
 * A run of 60 letters or more with no space gets places it may break (a zero-width space, which shows
 * nothing). Without them the writer measures such a run again letter by letter, and one of 20,000 held it for 12 seconds.
 */
const breakable = (s: string) => s.replace(/\S{60,}/g, (run) => (run.match(/.{1,30}/gsu) ?? []).join('\u200b'));

const breakRuns = (runs: Run[] | null | undefined) => runs?.map((r) => ({ ...r, text: breakable(r.text) }));

/** The same document with every text made breakable. */
function withBreaks(d: DrawnDoc): DrawnDoc {
  return {
    ...d, title: breakable(d.title),
    company: { name: breakable(d.company.name), legalName: d.company.legalName && breakable(d.company.legalName), lines: d.company.lines.map(breakable) },
    blocks: d.blocks.map((b): DrawnBlock => {
      if (b.type === 'heading') return { ...b, text: breakable(b.text), runs: breakRuns(b.runs) };
      if (b.type === 'paragraph') return { ...b, text: breakable(b.text), runs: breakRuns(b.runs) };
      if (b.type === 'list') return { ...b, items: b.items.map(breakable), runs: b.runs?.map((r) => breakRuns(r) ?? null) };
      if (b.type === 'signature') return { ...b, for: breakable(b.for) };
      if (b.type === 'lines') return { ...b, rows: b.rows.map((r) => ({ ...r, description: breakable(r.description) })) };
      return b;
    }),
  };
}

/** Every piece of text in a document. */
function* texts(d: DrawnDoc): Generator<string> {
  yield d.title; yield d.date; yield d.company.name; yield d.company.legalName ?? ''; yield d.look.footer;
  yield* d.company.lines;
  for (const b of d.blocks) {
    if (b.type === 'heading' || b.type === 'paragraph') yield b.text;
    if (b.type === 'list') yield* b.items;
    if (b.type === 'signature') yield b.for;
    if (b.type === 'lines') for (const r of b.rows) yield r.description;
  }
}

export async function draw(input: DrawInput): Promise<DrawOutput> {
  const { maxPages } = input;
  const d = withBreaks(input.doc);
  const font = (name: string) => readFileSync(new URL(`../assets/fonts/${name}`, import.meta.url));
  const regular = font('Inter-Regular.otf');
  const lh = input.letterhead;
  const margins = lh && d.look.margins ? d.look.margins : { first: BUILT_IN, next: BUILT_IN };
  // One width for the whole document, so a paragraph can run from the first page to the next.
  const left = Math.max(margins.first.left, margins.next.left) * MM;
  const right = Math.max(margins.first.right, margins.next.right) * MM;
  const width = PAGE.w - left - right;
  // 7 mm above the bottom margin are the page number's, as on an invoice.
  const box = (m: Margins, extra = 0) => ({ top: (m.top + extra) * MM, bottom: (m.bottom + 7) * MM, left, right });

  const at = new Date(`${d.isoDate}T00:00:00Z`);
  const options = {
    size: 'A4', margins: box(margins.first), autoFirstPage: false, bufferPages: true, pdfVersion: '1.7', lang: 'en-GB', displayTitle: true,
    font: regular as unknown as string,
    info: { Title: detail(input.doc.title), Author: detail(input.doc.company.name), Creator: 'Axyon', Producer: 'Axyon', CreationDate: at, ModDate: at },
  } as PDFKit.PDFDocumentOptions;
  const pdf = new PDFDocument(options);
  pdf.registerFont('body', regular);
  pdf.registerFont('strong', font('Inter-SemiBold.otf'));
  const chunks: Buffer[] = [];
  let bytes = 0;
  let tooBig = () => {};
  const finished = new Promise<void>((resolve, reject) => { pdf.on('end', resolve); pdf.on('error', reject); tooBig = () => reject(new TooBig()); });
  finished.catch(() => undefined);
  pdf.on('data', (c: Buffer) => {
    // Counted as it is written, and let go of as soon as it is too much.
    if ((bytes += c.length) > input.maxBytes) { chunks.length = 0; tooBig(); } else chunks.push(c);
  });
  const fits = () => { if (bytes > input.maxBytes) throw new TooBig(); };

  // Letters the font doesn't have would print as empty boxes: say which, rather than send that out.
  const drawn = (pdf.font('body') as unknown as { _font: { font: { hasGlyphForCodePoint(c: number): boolean } } })._font.font;
  const missing = new Set<string>();
  for (const text of texts(d)) for (const c of text) if (c !== '\n' && !drawn.hasGlyphForCodePoint(c.codePointAt(0)!)) missing.add(c);
  if (missing.size) return { ok: false, reason: 'letters', letters: [...missing].slice(0, 20) };

  // Each picture is opened once and that same one is placed on every page it is on: given as bytes, the
  // writer would store it again each time (review of 6e5988d, H2). One it can't read is left out.
  const open = (image: Image | null) => {
    const buf = placeable(image);
    try { return buf && (pdf as unknown as { openImage(b: Buffer): Opened }).openImage(buf); } catch { return null; }
  };
  const first = open(lh?.first ?? null);
  const paper = { first, next: lh?.next ? open(lh.next) : first };
  const name = d.company.name;
  // Without its letterhead a page would not say who sent it.
  if (lh && !(paper.first && paper.next)) return { ok: false, reason: 'letterhead' };
  let pages = 0;
  pdf.on('pageAdded', () => {
    if (++pages > maxPages) throw new TooLong();
    fits();
    const { x, y } = pdf;
    const back = pages === 1 ? paper.first : paper.next;
    if (back) pdf.image(back as unknown as Buffer, 0, 0, { width: PAGE.w, height: PAGE.h });
    if (!lh) pdf.save().rect(0, 0, PAGE.w, 3 * MM).fill(d.look.color).restore();
    pdf.fillColor(INK);
    pdf.x = x;
    pdf.y = y;
    // Every later page has the later pages' margins.
    (pdf.options as { margins: Margins }).margins = box(margins.next);
  });
  const bottom = () => PAGE.h - pdf.page.margins.bottom;
  const room = (h: number) => { if (pdf.y + h > bottom() && pdf.y > pdf.page.margins.top + 1) pdf.addPage(); };
  const style = (f: 'body' | 'strong', size: number, color = INK) => pdf.font(f).fontSize(size).fillColor(color);
  const base = { width, lineGap: GAP, features: FEATURES };
  /** Text, or its pieces one after the other with what came from a record underlined. */
  const say = (text: string, runs: Run[] | null | undefined, x: number, y: number, o: PDFKit.Mixins.TextOptions) => {
    const pieces = runs?.filter((r) => r.text) ?? [];
    if (!pieces.length) { pdf.text(text, x, y, o); return; }
    pieces.forEach((r, n) => {
      const how = { ...o, underline: r.filled, continued: n < pieces.length - 1 };
      if (n === 0) pdf.text(r.text, x, y, how); else pdf.text(r.text, how);
    });
  };

  try {
    pdf.addPage();

    // ---- the company, as on its invoices (a letterhead already says it)
    if (!lh) {
      const top = pdf.y;
      const rightW = width * 0.44;
      const img = open(input.logo);
      let nameX = left;
      let brandH = 14 * MM;
      if (img) {
        const s = Math.min((40 * MM) / img.width, (14 * MM) / img.height);
        pdf.image(img as unknown as Buffer, left, top + (14 * MM - img.height * s) / 2, { width: img.width * s });
        nameX = left + img.width * s + 4 * MM;
      }
      const nameW = left + width - rightW - 6 * MM - nameX;
      const nameH = style('strong', 13).heightOfString(name, { width: nameW, features: FEATURES });
      const legalH = d.company.legalName ? style('body', 8.5).heightOfString(d.company.legalName, { width: nameW, features: FEATURES }) : 0;
      brandH = Math.max(brandH, nameH + legalH);
      const nameY = top + (brandH - nameH - legalH) / 2;
      style('strong', 13).text(name, nameX, nameY, { width: nameW, features: FEATURES });
      if (d.company.legalName) style('body', 8.5, SOFT).text(d.company.legalName, nameX, nameY + nameH, { width: nameW, features: FEATURES });
      const lines = d.company.lines.join('\n');
      style('body', 8.5, SOFT);
      const linesH = lines ? pdf.heightOfString(lines, { width: rightW, align: 'right', lineGap: 1.5, features: FEATURES }) : 0;
      if (lines) pdf.text(lines, left + width - rightW, top, { width: rightW, align: 'right', lineGap: 1.5, features: FEATURES });
      const under = top + Math.max(brandH, linesH) + 6 * MM;
      pdf.moveTo(left, under).lineTo(left + width, under).lineWidth(0.3 * MM).strokeColor('#e4e4e7').stroke();
      pdf.x = left;
      pdf.y = under + 7 * MM;
    }

    // ---- title and date
    style('strong', 21).text(d.title, left, pdf.y, { width, lineGap: 1, features: FEATURES, characterSpacing: -0.3 });
    style('body', 9, SOFT).text(d.date, left, pdf.y + 5, { width, features: FEATURES });
    pdf.y += 7 * MM;

    // ---- blocks
    for (let i = 0; i < d.blocks.length; i++) {
      const b = d.blocks[i]!;
      if (b.type === 'page_break') {
        // Not when the text before it has just ended a page: that would leave an empty one.
        if (i < d.blocks.length - 1 && pdf.y > pdf.page.margins.top + 1) pdf.addPage();
      } else if (b.type === 'heading') {
        const size = b.level === 1 ? 13 : 10.5;
        const h = style('strong', size).heightOfString(b.text, { width, lineGap: 1.5, features: FEATURES });
        if (pdf.y > pdf.page.margins.top + 1) pdf.y += b.level === 1 ? 10 : 5;
        // Never alone at the foot of a page: two lines of what follows come with it.
        room(h + 5 + 2 * (BODY * 1.21 + GAP));
        style('strong', size);
        say(b.text, b.runs, left, pdf.y, { width, lineGap: 1.5, features: FEATURES });
        pdf.y += b.level === 1 ? 5 : 3;
      } else if (b.type === 'paragraph') {
        style('body', BODY);
        room(Math.min(2, Math.ceil(pdf.heightOfString(b.text.slice(0, 400), base) / (BODY * 1.21 + GAP))) * (BODY * 1.21 + GAP) - GAP);
        say(b.text, b.runs, left, pdf.y, base);
        pdf.y += 6;
      } else if (b.type === 'list') {
        style('body', BODY);
        const indent = b.ordered ? 20 : 14;
        b.items.forEach((item, n) => {
          room(BODY * 1.21);
          const y = pdf.y;
          if (b.ordered) pdf.text(`${n + 1}.`, left, y, { width: indent, lineBreak: false, features: FEATURES });
          else pdf.circle(left + 4, y + 6.4, 1.5).fill(INK);
          style('body', BODY);
          say(item, b.runs?.[n], left + indent, y, { ...base, width: width - indent });
          pdf.y += 2;
        });
        pdf.x = left;
        pdf.y += 5;
      } else if (b.type === 'signature') {
        // Our side and theirs, side by side when one follows the other.
        const pair = [b];
        const nextOne = d.blocks[i + 1];
        if (nextOne?.type === 'signature') { pair.push(nextOne); i++; }
        signatures(pair);
      } else {
        table(b);
      }
      pdf.x = left;
    }

    // ---- page numbers, and the company's footer
    const range = pdf.bufferedPageRange();
    for (let n = 0; n < range.count; n++) {
      pdf.switchToPage(n);
      const m = n === 0 ? margins.first : margins.next;
      pdf.page.margins.bottom = 0;
      if (range.count > 1) style('body', 7.5, '#6b6e76').text(`Page ${n + 1} of ${range.count}`, left, PAGE.h - m.bottom * MM - 10, { width, align: 'right', lineBreak: false, features: FEATURES });
      if (!lh) {
        const y = PAGE.h - 15 * MM;
        pdf.moveTo(left, y).lineTo(left + width, y).lineWidth(0.5 * MM).strokeColor(d.look.color).stroke();
        style('body', 7.5, SOFT).text(d.look.footer, left, y + 2 * MM, { width, align: 'center', height: 9 * MM, ellipsis: true, features: FEATURES });
      }
    }
    pdf.end();
    await finished;
    fits();
    return { ok: true, pdf: new Uint8Array(Buffer.concat(chunks)), pages: range.count };
  } catch (err) {
    if (err instanceof TooBig) return { ok: false, reason: 'too_big' };
    if (err instanceof TooLong) return { ok: false, reason: 'too_long' };
    throw err;
  }

  function signatures(pair: Extract<DrawnBlock, { type: 'signature' }>[]) {
    const gap = 10 * MM;
    const colW = pair.length === 2 ? (width - gap) / 2 : Math.min(width, 85 * MM);
    const heads = pair.map((s) => `Signed for ${s.for}`);
    const headH = Math.max(...heads.map((h) => style('strong', BODY).heightOfString(h, { width: colW, features: FEATURES })));
    const row = 11 * MM;
    const all = headH + 4 * row + 4;
    pdf.y += 8;
    // Together, or on the next page together.
    room(all);
    const top = pdf.y;
    pair.forEach((_, n) => {
      const x = left + n * (colW + gap);
      style('strong', BODY).text(heads[n]!, x, top, { width: colW, features: FEATURES });
      ['Signature', 'Name', 'Position', 'Date'].forEach((word, k) => {
        const y = top + headH + (k + 1) * row;
        pdf.moveTo(x, y).lineTo(x + colW, y).lineWidth(0.6).strokeColor('#8a8d95').stroke();
        style('body', 7.5, LABEL).text(word, x, y + 2.5, { width: colW, lineBreak: false, features: FEATURES });
      });
    });
    pdf.y = top + all + 12;
  }

  function table(b: Extract<DrawnBlock, { type: 'lines' }>) {
    // Every row takes a line at the least: a table that can't fit is refused before it is measured.
    if ((b.rows.length * 22) / (PAGE.h - Math.min(margins.next.top + margins.next.bottom, 150) * MM) > maxPages) throw new TooLong();
    const pad = 3 * MM;
    const right4 = [['quantity', 'Qty', 16], ['rate', 'Rate', 29], ['vat', 'VAT', 16], ['amount', 'Amount', 31]] as const;
    // A figure is never cut: a column grows to its widest.
    style('body', BODY - 0.5);
    const widths = right4.map(([key, , mm]) => Math.max(mm * MM, ...b.rows.map((r) => pdf.widthOfString(r[key], { features: FIGURES }) + pad)));
    const descW = width - widths.reduce((a, c) => a + c, 0);
    const xs = widths.map((_, k) => left + descW + widths.slice(0, k).reduce((a, c) => a + c, 0));
    const rule = (y: number, color: string, w: number) => pdf.moveTo(left, y).lineTo(left + width, y).lineWidth(w).strokeColor(color).stroke();
    const head = () => {
      const y = pdf.y;
      style('strong', 7.5, LABEL).text('Description', left, y, { width: descW, lineBreak: false, features: FEATURES });
      right4.forEach(([, word], k) => pdf.text(word, xs[k]!, y, { width: widths[k]!, align: 'right', lineBreak: false, features: FEATURES }));
      rule(y + 14, INK, 0.3 * MM);
      pdf.y = y + 14 + 2.2 * MM;
    };
    const cell = { width: descW - pad, lineGap: 2, features: FEATURES };
    pdf.y += 4;
    room(24 + 30);
    head();
    for (const r of b.rows) {
      const h = style('body', BODY - 0.5).heightOfString(r.description, cell);
      const full = bottom() - pdf.page.margins.top - 30;
      if (pdf.y + Math.min(h, full) > bottom()) { pdf.addPage(); head(); }
      const y = pdf.y;
      style('body', BODY - 0.5);
      right4.forEach(([key], k) => pdf.text(r[key], xs[k]!, y, { width: widths[k]!, align: 'right', lineBreak: false, features: FIGURES }));
      // One description longer than a page runs on to the next by itself.
      pdf.text(r.description, left, y, cell);
      const end = pdf.y + 1.4 * MM;
      rule(end, '#dcdce0', 0.25 * MM);
      pdf.y = end + 2.2 * MM;
    }
    const totals: [string, string, boolean][] = [['Subtotal', b.net, false], ['VAT', b.vat, false], [`Total ${b.currency}`, b.total, true]];
    style('strong', 11);
    const totalW = Math.max(66 * MM, pdf.widthOfString(b.total, { features: FIGURES }) + pdf.widthOfString(totals[2]![0], { features: FEATURES }) + 6 * MM);
    room(3 * 17 + 8);
    pdf.y += 2;
    for (const [word, amount, strong] of totals) {
      const x = left + width - totalW;
      if (strong) { pdf.moveTo(x, pdf.y + 1).lineTo(left + width, pdf.y + 1).lineWidth(0.35 * MM).strokeColor(INK).stroke(); pdf.y += 6; }
      const y = pdf.y;
      style(strong ? 'strong' : 'body', strong ? 11 : BODY - 0.5);
      pdf.text(word, x, y, { width: totalW, lineBreak: false, features: FEATURES });
      pdf.text(amount, x, y, { width: totalW, align: 'right', lineBreak: false, features: FIGURES });
      pdf.y = y + 17;
    }
    pdf.y += 8;
  }
}

if (!isMainThread && parentPort && (workerData as { axyonDraw?: DrawInput } | null)?.axyonDraw) {
  const port = parentPort;
  void draw((workerData as { axyonDraw: DrawInput }).axyonDraw).then((out) => port.postMessage(out, out.ok ? [out.pdf.buffer as ArrayBuffer] : []));
}
