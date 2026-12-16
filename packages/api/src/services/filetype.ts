import { badRequest } from '../errors.js';
import { imageSize } from './brand.js';

// What a file really is, from its bytes. The name's extension is only checked against what the bytes
// say, never trusted on its own, and the browser's claimed type is never even sent. Nothing here
// unpacks or runs a file: it reads fixed headers, the ZIP directory of Office files and the stream
// names of older Office and Outlook files, and refuses anything it can't place.

export type FileKind = 'image' | 'pdf' | 'word' | 'excel' | 'powerpoint' | 'csv' | 'text' | 'email';

export interface FileType {
  kind: FileKind;
  /** What the file is served as. */
  mime: string;
  /** The extension the stored name ends with. */
  ext: string;
  width?: number;
  height?: number;
}

/** The extensions a name may end with, and the kind each must hold. Pictures arrive redrawn as PNG or JPEG. */
const NAME_KIND: Record<string, FileKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', heic: 'image', heif: 'image',
  pdf: 'pdf',
  doc: 'word', docx: 'word',
  xls: 'excel', xlsx: 'excel',
  ppt: 'powerpoint', pptx: 'powerpoint',
  csv: 'csv',
  txt: 'text',
  eml: 'email', msg: 'email',
};

export const ACCEPTED = 'pictures (PNG, JPEG), PDFs, Word, Excel and PowerPoint files, CSV and text files, and emails (.eml, .msg)';

const refuse = (code: string, message: string) => badRequest(code, message);
const notAllowed = () => refuse('FILE_TYPE_NOT_ALLOWED', `That kind of file can’t be added. Axyon takes ${ACCEPTED}.`);

// ------------------------------------------------------------------- names

const BIDI_AND_INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const UNSAFE = /[\\/:*?"<>|]/g;

/** The extension as typed, lower case, or '' when the name has none. */
export function extensionOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
  return m ? m[1]!.toLowerCase() : '';
}

/**
 * A name that is safe to show and to offer as a download: no control or direction-changing
 * characters (which can make "fdp.exe" read as "exe.pdf"), no path, no characters Windows refuses,
 * at most 200 characters, ending in the extension that matches what the file really is.
 */
export function cleanName(raw: unknown, ext: string): string {
  let s = typeof raw === 'string' ? raw.normalize('NFC') : '';
  s = s.replace(BIDI_AND_INVISIBLE, '').replace(CONTROL, ' ').replace(UNSAFE, '-').replace(/\s+/g, ' ').trim();
  const typed = extensionOf(s);
  let base = typed ? s.slice(0, -(typed.length + 1)) : s;
  base = base.replace(/^[.\s-]+|[.\s]+$/g, '');
  if (!base) base = 'file';
  const keep = typed && (typed === ext || (ext === 'jpg' && typed === 'jpeg')) ? typed : ext;
  if (base.length > 190) base = base.slice(0, 190).trim();
  return `${base}.${keep}`;
}

/** The name for a Content-Disposition header: plain ASCII, plus the full name encoded (RFC 6266 / 5987). */
export function dispositionName(name: string): string {
  const ascii = name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '_').replace(/["\\%;]/g, '_').slice(0, 150) || 'file';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// ---------------------------------------------------------------- pictures

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Walks every chunk: the file must start with IHDR and end exactly where IEND ends. */
function pngIsWhole(buf: Buffer): boolean {
  let i = 8;
  let first = true;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.subarray(i + 4, i + 8).toString('latin1');
    if (!/^[A-Za-z]{4}$/.test(type) || len > buf.length) return false;
    if (first && type !== 'IHDR') return false;
    first = false;
    const end = i + 12 + len;
    if (end > buf.length) return false;
    if (type === 'IEND') return end === buf.length;
    i = end;
  }
  return false;
}

/**
 * Markup that could run if a picture were ever read as a page: a picture never holds it. Only long or
 * specific patterns, so the random-looking bytes of a real photo don't match by chance.
 *
 * One pass over the bytes that never backtracks (security review of UI round 2, M2: the old single
 * pattern looked up to 200 bytes ahead from every `<img `, so a picture stuffed with them held the
 * server for a second). Every pattern here is fixed text. A tag that may carry an event handler
 * (`<svg `, `<img `, `<body `) is followed by one bounded look at its attributes, and a picture with
 * more of those tags than any real one could hold by chance is refused outright.
 */
const MARKUP = /<(?:script|iframe|object|embed[\s>/]|!doctype\s|html[\s>]|(svg|img|body)[\s/])|javascript:/gi;
/** How far past such a tag its attributes are looked at (up to the tag's end). */
const TAG_ATTRIBUTES = 256;
/** Such tags a picture may hold before it is refused. Random bytes hold one in about 1 in 800 photos of 10 MB; never 17. */
const MAX_TAGS = 16;
/** An event handler among those attributes: `onload=`, `ONERROR =`. Linear in the (bounded) text it is given. */
const HANDLER = /(?:^|[^a-z0-9_])on[a-z]+\s*=/i;

/** The bytes are read a megabyte at a time, each piece overlapping the next by more than any pattern and its look ahead. */
const SCAN_STEP = 1024 * 1024;
const SCAN_OVERLAP = 512;

/**
 * Whether a picture's bytes hold markup that could run if they were ever read as a page. Linear in
 * the size, and it stops at the first sign: the review's crafted 10 MB picture is refused within its
 * first megabyte.
 */
export function hasMarkup(buf: Buffer): boolean {
  const find = new RegExp(MARKUP.source, MARKUP.flags);
  let tags = 0;
  for (let at = 0; at < buf.length; at += SCAN_STEP) {
    const text = buf.toString('latin1', at, Math.min(buf.length, at + SCAN_STEP + SCAN_OVERLAP));
    find.lastIndex = 0;
    for (let m = find.exec(text); m; m = find.exec(text)) {
      if (!m[1]) return true;
      // Counted once: a tag in the overlap belongs to the next piece.
      if (m.index < SCAN_STEP && ++tags > MAX_TAGS) return true;
      const after = text.slice(find.lastIndex, find.lastIndex + TAG_ATTRIBUTES);
      const end = after.indexOf('>');
      if (HANDLER.test(end === -1 ? after : after.slice(0, end))) return true;
    }
  }
  return false;
}

/** The longest side of a picture, in pixels. The browser redraws every picture at 4,000 at most. */
export const MAX_PICTURE_SIDE = 4096;

function picture(buf: Buffer, type: 'image/png' | 'image/jpeg'): FileType {
  const whole = type === 'image/png' ? pngIsWhole(buf) : buf.length > 4 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
  if (!whole) throw refuse('FILE_NOT_VALID', 'That picture looks damaged or has something hidden in it. Take the screenshot or photo again.');
  if (hasMarkup(buf)) throw refuse('FILE_NOT_VALID', 'That picture has something hidden in it, so it can’t be added.');
  const size = imageSize(buf, type);
  // Colleagues' browsers draw every picture in a thread: a huge one could use up their memory (review L6).
  if (!size || size.width < 1 || size.height < 1 || size.width > MAX_PICTURE_SIDE || size.height > MAX_PICTURE_SIDE) {
    throw refuse('FILE_NOT_VALID', 'That picture is too large to show. Keep it under 4,096 pixels each way.');
  }
  return type === 'image/png'
    ? { kind: 'image', mime: 'image/png', ext: 'png', ...size }
    : { kind: 'image', mime: 'image/jpeg', ext: 'jpg', ...size };
}

const isHeic = (buf: Buffer) => buf.length > 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp'
  && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif)$/.test(buf.subarray(8, 12).toString('latin1'));

// ------------------------------------------------------------------- PDFs

function pdf(buf: Buffer): FileType {
  // From the very first byte, and nothing after the last end-of-file mark but blank space.
  if (!/^%PDF-[12]\.\d/.test(buf.subarray(0, 8).toString('latin1'))) throw notAllowed();
  const tail = buf.subarray(Math.max(0, buf.length - 2048)).toString('latin1');
  const at = tail.lastIndexOf('%%EOF');
  if (at === -1 || tail.slice(at + 5).replace(/[\r\n\t \0]/g, '') !== '') {
    throw refuse('FILE_NOT_VALID', 'That PDF looks damaged or has something added after its end. Save or print it to PDF again.');
  }
  return { kind: 'pdf', mime: 'application/pdf', ext: 'pdf' };
}

// ------------------------------------------------------ Office (ZIP based)

/** The names in a ZIP file's central directory, read without unpacking anything. Null if not a whole ZIP. */
function zipNames(buf: Buffer): string[] | null {
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) return null;
  // The end-of-directory record sits in the last 22 bytes plus at most a 65,535-byte comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  const size = buf.readUInt32LE(eocd + 12);
  let at = buf.readUInt32LE(eocd + 16);
  if (count === 0 || count > 20000 || at + size > eocd) return null;
  const names: string[] = [];
  for (let n = 0; n < count; n++) {
    if (at + 46 > eocd || buf.readUInt32LE(at) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    names.push(buf.subarray(at + 46, at + 46 + nameLen).toString('utf8'));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

const MACROS = 'This file has macros, which can carry harmful code, so it can’t be added. Save it as a normal .docx, .xlsx or .pptx and add that.';
const ACTIVE = 'This file has controls or programs built into it, which can carry harmful code, so it can’t be added. Remove them, or save it as a PDF, and add that.';

function office(names: string[]): FileType {
  const has = (n: string) => names.includes(n);
  if (!has('[Content_Types].xml')) throw notAllowed();
  if (names.some((n) => /(^|\/)vbaProject\.bin$/i.test(n) || /(^|\/)vbaData\.xml$/i.test(n) || /^xl\/macrosheets\//i.test(n))) throw refuse('FILE_HAS_MACROS', MACROS);
  if (names.some((n) => /(^|\/)activeX\//i.test(n) || /(^|\/)embeddings\/[^/]*\.bin$/i.test(n))) throw refuse('FILE_HAS_MACROS', ACTIVE);
  if (has('word/document.xml')) return { kind: 'word', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' };
  if (has('xl/workbook.xml')) return { kind: 'excel', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' };
  if (has('ppt/presentation.xml')) return { kind: 'powerpoint', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx' };
  throw notAllowed();
}

// ---------------------------------------- older Office and Outlook files

const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const utf16 = (s: string) => Buffer.from(s, 'utf16le');

/**
 * Older Word, Excel and PowerPoint files and Outlook messages share one container. What is inside
 * shows in the names of its streams, stored as UTF-16 text: those are looked for, nothing is unpacked.
 */
function compound(buf: Buffer, wanted: FileKind | undefined): FileType {
  const contains = (s: string) => buf.includes(utf16(s));
  if (contains('EncryptedPackage') || contains('EncryptionInfo')) {
    throw refuse('FILE_PROTECTED', 'That file has a password, so Axyon can’t check it. Remove the password and add it again.');
  }
  if (contains('_VBA_PROJECT')) throw refuse('FILE_HAS_MACROS', MACROS);
  const found: FileType[] = [];
  if (contains('__substg1.0_')) found.push({ kind: 'email', mime: 'application/vnd.ms-outlook', ext: 'msg' });
  if (contains('WordDocument')) found.push({ kind: 'word', mime: 'application/msword', ext: 'doc' });
  if (contains('Workbook')) found.push({ kind: 'excel', mime: 'application/vnd.ms-excel', ext: 'xls' });
  if (contains('PowerPoint Document')) found.push({ kind: 'powerpoint', mime: 'application/vnd.ms-powerpoint', ext: 'ppt' });
  // An Outlook message can carry an older Office file inside: the name says which one this is.
  const match = found.find((f) => f.kind === wanted) ?? found[0];
  if (!match) throw notAllowed();
  return match;
}

// --------------------------------------------------------- text and email

/** Readable text: UTF-8 (or another single-byte set, as Excel saves CSV), or UTF-16 with its mark. No binary. */
function textOf(buf: Buffer): string | null {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    const le = buf[0] === 0xff;
    const body = buf.subarray(2, buf.length - (buf.length % 2));
    const swapped = le ? body : Buffer.from(body).swap16();
    const s = swapped.toString('utf16le');
    return /[\u0000-\u0008\u000e-\u001f]/.test(s) ? null : s;
  }
  // No NUL and almost no control bytes: binary files are full of both.
  let control = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    if (b === 0) return null;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) control++;
  }
  if (control > buf.length / 1000) return null;
  const start = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  return buf.subarray(start).toString('utf8');
}

/** An email file starts with mail headers: who it is from, and its date, subject, recipients or id. */
function looksLikeEmail(text: string): boolean {
  const head = text.slice(0, 65536).split(/\r?\n\r?\n/, 1)[0]!;
  const names = new Set(head.split(/\r?\n/).filter((l) => !/^[ \t]/.test(l)).map((l) => /^([A-Za-z0-9-]{1,76}):/.exec(l)?.[1]?.toLowerCase()));
  if (names.has(undefined)) return false;
  return names.has('from') && ['date', 'subject', 'to', 'message-id'].some((n) => names.has(n));
}

// -------------------------------------------------------------------- all

/**
 * What a file is, from its bytes, checked against its name. Throws a plain refusal for anything that
 * isn't one of the accepted kinds, or isn't what its name says.
 */
export function identifyFile(buf: Buffer, rawName: unknown): FileType {
  const typed = extensionOf(typeof rawName === 'string' ? rawName : '');
  const wanted = typed ? NAME_KIND[typed] : undefined;
  if (typed && !wanted) {
    if (['svg', 'html', 'htm', 'xhtml', 'xml', 'js', 'mjs', 'exe', 'bat', 'cmd', 'sh', 'ps1', 'vbs', 'jar', 'scr', 'msi', 'dll', 'apk', 'app'].includes(typed)) {
      throw refuse('FILE_TYPE_NOT_ALLOWED', `.${typed} files can’t be added, as they can carry code. Axyon takes ${ACCEPTED}.`);
    }
    if (['docm', 'xlsm', 'pptm', 'dotm', 'xltm', 'potm'].includes(typed)) throw refuse('FILE_HAS_MACROS', MACROS);
    throw notAllowed();
  }

  let found: FileType;
  if (buf.length > 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) found = picture(buf, 'image/png');
  else if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) found = picture(buf, 'image/jpeg');
  else if (buf.length > 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    throw refuse('IMAGE_NOT_PREPARED', 'Add WebP pictures from the Axyon page, which turns them into JPEG or PNG first.');
  } else if (isHeic(buf)) {
    throw refuse('HEIC_NOT_SUPPORTED', 'This browser couldn’t turn the HEIC photo into a JPEG. Open it on your Mac or iPhone, export it as JPEG, and add that.');
  } else if (buf.subarray(0, 5).toString('latin1') === '%PDF-') found = pdf(buf);
  else if (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const names = zipNames(buf);
    if (!names) throw refuse('FILE_NOT_VALID', 'That file looks damaged. Save it again and add it.');
    found = office(names);
  } else if (buf.length > 8 && buf.subarray(0, 8).equals(OLE_SIGNATURE)) found = compound(buf, wanted);
  else {
    const text = textOf(buf);
    if (text === null) throw notAllowed();
    if (/^\s*</.test(text.slice(0, 4096))) {
      throw refuse('FILE_TYPE_NOT_ALLOWED', 'Web pages, SVG and XML files can’t be added, as they can carry code. Save it as a PDF or plain text instead.');
    }
    if (wanted === 'email' || (!wanted && looksLikeEmail(text))) {
      if (!looksLikeEmail(text)) throw mismatch(typed, 'text');
      found = { kind: 'email', mime: 'message/rfc822', ext: 'eml' };
    } else if (wanted === 'csv') found = { kind: 'csv', mime: 'text/csv', ext: 'csv' };
    else found = { kind: 'text', mime: 'text/plain', ext: 'txt' };
  }

  // The bytes decide; the name only has to agree on the kind (a .msg that is plain mail text is kept as .eml).
  if (wanted && wanted !== found.kind) throw mismatch(typed, found.kind);
  return found;
}

const KIND_WORDS: Record<FileKind, string> = {
  image: 'a picture', pdf: 'a PDF', word: 'a Word file', excel: 'an Excel file', powerpoint: 'a PowerPoint file', csv: 'a CSV file', text: 'a text file', email: 'an email',
};

function mismatch(typed: string, actual: FileKind) {
  return refuse('FILE_TYPE_MISMATCH', `That file’s name ends in .${typed}, but it is ${KIND_WORDS[actual]} inside. Check the file and add it again.`);
}
