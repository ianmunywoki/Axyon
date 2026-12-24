import { randomBytes } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { ATTACHMENTS_PER_MINUTE, COMPANY_ATTACHMENTS_PER_MINUTE, FILE_READS_PER_MINUTE, UPLOAD_BODY_LIMIT } from '../src/routes/attachments.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { COMPANY_FILE_SPACE, MAX_FILE_BYTES, PERSON_FILES_PER_DAY } from '../src/services/attachments.js';
import { cleanName, dispositionName, hasMarkup, identifyFile, MAX_PICTURE_SIDE } from '../src/services/filetype.js';

// Files on tasks, comments, projects, leads, deals and notes (migration 0020): what is accepted, every
// refusal, who sees and adds what (API and row-level security), the download headers, removing, and the
// audit trail.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-10T08:00:00Z');
/** The app's clock. Each test starts a minute later, so the per-minute limits start afresh. */
let clock = nowMs;
let pg: PGlite;
let app: FastifyInstance;

class Client {
  cookie?: string;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method,
      url,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const json = (res.headers['content-type'] ?? '').toString().startsWith('application/json');
    return { status: res.statusCode, body: res.body && json ? res.json() : undefined, headers: res.headers, raw: res.rawPayload };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  del = (url: string) => this.req('DELETE', url);
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, clock) });
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
}

async function member(companyId: string, email: string, role: 'Accountant' | 'Viewer' | 'Employee' | 'Sales' | 'Owner') {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, clock) });
  return { c, id, secret: setup.body.secret as string };
}

/** The same person signed in a second time (the next authenticator code: a code is never taken twice). */
async function secondSession(email: string, secret: string) {
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  expect((await c.post('/v1/auth/mfa/verify', { code: totp(secret, clock + 30_000) })).status).toBe(200);
  return c;
}

/** Run SQL as the app role, as one person in one company: what row-level security lets through. */
async function asApp<T>(companyId: string, userId: string, fn: (tx: { query: PGlite['query'] }) => Promise<T>): Promise<T> {
  return pg.transaction(async (tx) => {
    await tx.query(`set local role axyon_app`);
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return fn(tx as unknown as { query: PGlite['query'] });
  });
}

// ----------------------------------------------------------------- files

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w = 4, h = 3, chunks: Buffer[] = []) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), ...chunks, chunk('IDAT', deflateSync(Buffer.alloc((w * 3 + 1) * h))), chunk('IEND', Buffer.alloc(0))]);
}
function jpeg(w = 4, h = 3, extra: Buffer = Buffer.alloc(0)) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0', 'latin1'), Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0]),
    extra,
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]),
    Buffer.from([0xff, 0xda, 0x00, 0x02, 0x12, 0x34, 0x56]),
    Buffer.from([0xff, 0xd9]),
  ]);
}
const comSegment = (text: string) => {
  const t = Buffer.from(text, 'latin1');
  const head = Buffer.from([0xff, 0xfe, 0, 0]);
  head.writeUInt16BE(t.length + 2, 2);
  return Buffer.concat([head, t]);
};
const pdf = (body = 'BT /F1 12 Tf 72 720 Td (Hello) Tj ET') => Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% ${body}\ntrailer << /Root 1 0 R >>\n%%EOF\n`, 'latin1');
function zip(entries: [string, string][]) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const n = Buffer.from(name);
    const d = Buffer.from(content);
    const c = crc32(d);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(c, 14); lh.writeUInt32LE(d.length, 18); lh.writeUInt32LE(d.length, 22); lh.writeUInt16LE(n.length, 26);
    locals.push(lh, n, d);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(c, 16); ch.writeUInt32LE(d.length, 20); ch.writeUInt32LE(d.length, 24);
    ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, n);
    offset += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
const docx = () => zip([['[Content_Types].xml', '<Types/>'], ['word/document.xml', '<w:document/>']]);
const xlsx = () => zip([['[Content_Types].xml', '<Types/>'], ['xl/workbook.xml', '<workbook/>']]);
const pptx = () => zip([['[Content_Types].xml', '<Types/>'], ['ppt/presentation.xml', '<presentation/>']]);
const OLE_SIG = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ole = (...streams: string[]) => Buffer.concat([OLE_SIG, Buffer.alloc(504), ...streams.map((s) => Buffer.from(`${s}\0`, 'utf16le')), Buffer.alloc(64)]);
const eml = () => Buffer.from('From: Grace Wanjiru <grace@kilima.example>\r\nTo: ian@radd.example\r\nSubject: Trip history\r\nDate: Thu, 10 Dec 2026 09:00:00 +0300\r\n\r\nPlease keep 90 days.\r\n');

// ----------------------------------------------------------- pure checks

describe('what a file is, from its bytes', () => {
  const kind = (buf: Buffer, name: string) => identifyFile(buf, name).kind;
  const code = (buf: Buffer, name: string) => {
    try {
      identifyFile(buf, name);
      return 'accepted';
    } catch (e) {
      return (e as { code: string }).code;
    }
  };

  it('accepts each kind, by its content', () => {
    expect(identifyFile(png(), 'shot.png')).toMatchObject({ kind: 'image', mime: 'image/png', width: 4, height: 3 });
    expect(identifyFile(jpeg(), 'photo.jpg')).toMatchObject({ kind: 'image', mime: 'image/jpeg', width: 4, height: 3 });
    // A HEIC or WebP picture arrives redrawn as a JPEG; its name is put right.
    expect(identifyFile(jpeg(), 'IMG_0042.heic')).toMatchObject({ kind: 'image', ext: 'jpg' });
    expect(kind(pdf(), 'quote.pdf')).toBe('pdf');
    expect(identifyFile(docx(), 'scope.docx')).toMatchObject({ kind: 'word', ext: 'docx' });
    expect(identifyFile(xlsx(), 'rates.xlsx')).toMatchObject({ kind: 'excel', ext: 'xlsx' });
    expect(identifyFile(pptx(), 'pitch.pptx')).toMatchObject({ kind: 'powerpoint', ext: 'pptx' });
    expect(identifyFile(ole('Root Entry', 'WordDocument'), 'old.doc')).toMatchObject({ kind: 'word', mime: 'application/msword' });
    expect(identifyFile(ole('Root Entry', 'Workbook'), 'old.xls')).toMatchObject({ kind: 'excel', mime: 'application/vnd.ms-excel' });
    expect(identifyFile(ole('Root Entry', 'PowerPoint Document'), 'old.ppt')).toMatchObject({ kind: 'powerpoint' });
    expect(identifyFile(ole('Root Entry', '__substg1.0_0037001F', '__properties_version1.0'), 'client.msg')).toMatchObject({ kind: 'email', mime: 'application/vnd.ms-outlook' });
    expect(identifyFile(eml(), 'client.eml')).toMatchObject({ kind: 'email', mime: 'message/rfc822' });
    expect(identifyFile(Buffer.from('date,amount\n2026-12-01,4500\n'), 'mpesa.csv')).toMatchObject({ kind: 'csv', mime: 'text/csv' });
    expect(identifyFile(Buffer.from('﻿Notes from the call'), 'notes.txt')).toMatchObject({ kind: 'text', mime: 'text/plain' });
    // Excel's plain CSV is Windows-1252: a smart quote is not UTF-8, and still text.
    expect(kind(Buffer.from([0x4e, 0x61, 0x6d, 0x65, 0x2c, 0x92, 0x0a]), 'list.csv')).toBe('csv');
    // UTF-16 text with its mark.
    expect(kind(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('a\tb\r\n', 'utf16le')]), 'tabs.txt')).toBe('text');
  });

  it('refuses type spoofing: a .png that is really HTML, SVG with script, and polyglots', () => {
    expect(code(Buffer.from('<!doctype html><script>alert(1)</script>'), 'shot.png')).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(code(Buffer.from('hello'), 'shot.png')).toBe('FILE_TYPE_MISMATCH');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>');
    expect(code(svg, 'logo.svg')).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(code(svg, 'logo.png')).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(code(svg, 'logo.txt')).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(code(svg, 'logo')).toBe('FILE_TYPE_NOT_ALLOWED');
    // Polyglots: a page after a picture's end, a script inside a JPEG comment, a ZIP after a PNG,
    // a page before a PDF, and a page after a PDF's end.
    expect(code(Buffer.concat([png(), Buffer.from('<html><script>alert(1)</script></html>')]), 'shot.png')).toBe('FILE_NOT_VALID');
    expect(code(jpeg(4, 3, comSegment('<script>alert(1)</script>')), 'photo.jpg')).toBe('FILE_NOT_VALID');
    expect(code(png(4, 3, [chunk('tEXt', Buffer.from('c\0<svg/onload=alert(1)>'))]), 'shot.png')).toBe('FILE_NOT_VALID');
    expect(code(Buffer.concat([png(), docx()]), 'shot.png')).toBe('FILE_NOT_VALID');
    expect(code(Buffer.concat([Buffer.from('<html><body>hi</body></html>\n'), pdf()]), 'quote.pdf')).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(code(Buffer.concat([pdf(), Buffer.from('<html><script>alert(1)</script></html>')]), 'quote.pdf')).toBe('FILE_NOT_VALID');
    // A real kind under another kind's name.
    expect(code(pdf(), 'photo.jpg')).toBe('FILE_TYPE_MISMATCH');
    expect(code(docx(), 'rates.xlsx')).toBe('FILE_TYPE_MISMATCH');
    expect(code(png(), 'notes.txt')).toBe('FILE_TYPE_MISMATCH');
    expect(code(Buffer.from('just words'), 'mail.eml')).toBe('FILE_TYPE_MISMATCH');
  });

  it('refuses code, macros, passwords, unprepared pictures and unknown files', () => {
    for (const n of ['run.exe', 'page.html', 'script.js', 'data.xml', 'setup.msi']) expect(code(Buffer.from('MZ\0\0'), n), n).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(code(docx(), 'macro.docm')).toBe('FILE_HAS_MACROS');
    expect(code(zip([['[Content_Types].xml', '<Types/>'], ['xl/workbook.xml', '<w/>'], ['xl/vbaProject.bin', 'x']]), 'rates.xlsx')).toBe('FILE_HAS_MACROS');
    expect(code(ole('Root Entry', 'WordDocument', 'Macros', '_VBA_PROJECT'), 'old.doc')).toBe('FILE_HAS_MACROS');
    expect(code(ole('Root Entry', 'EncryptionInfo', 'EncryptedPackage'), 'locked.docx')).toBe('FILE_PROTECTED');
    expect(code(Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1'), Buffer.alloc(20)]), 'p.webp')).toBe('IMAGE_NOT_PREPARED');
    expect(code(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic', 'latin1'), Buffer.alloc(40)]), 'IMG_1.heic')).toBe('HEIC_NOT_SUPPORTED');
    expect(code(Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0]), 'anim.gif')).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(code(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 1, 2, 3]), 'notes')).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(code(zip([['readme.txt', 'hi']]), 'archive.docx')).toBe('FILE_TYPE_NOT_ALLOWED');
    // A picture that doesn't end where it says.
    expect(code(png().subarray(0, 40), 'cut.png')).toBe('FILE_NOT_VALID');
  });

  it('checks a picture for markup in one pass: a 10 MB picture stuffed with tags is refused at once (review M2)', () => {
    const TEN_MB = MAX_FILE_BYTES;
    const time = (f: () => unknown) => {
      const t = performance.now();
      const r = f();
      return [performance.now() - t, r] as const;
    };
    // The review's crafted body: `<img ` over and over, in a PNG text chunk and as a bare JPEG.
    const stuffed = (n: number) => Buffer.alloc(n, '<img ');
    const pngOf = (body: Buffer) => {
      const head = png(4, 3, [chunk('tEXt', Buffer.alloc(0))]);
      return png(4, 3, [chunk('tEXt', body.subarray(0, TEN_MB - head.length))]);
    };
    const crafted = pngOf(stuffed(TEN_MB));
    expect(crafted.length).toBe(TEN_MB);
    const craftedJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), stuffed(TEN_MB - 5), Buffer.from([0xff, 0xd9])]);
    // Other shapes that cost the most to scan: every byte '<', and tags with long attributes and no '>'.
    const lt = pngOf(Buffer.alloc(TEN_MB, '<'));
    const attrs = pngOf(Buffer.alloc(TEN_MB, '<img onxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx '));
    const random = pngOf(randomBytes(TEN_MB));
    identifyFile(png(), 'warm-up.png');
    for (const [name, buf, outcome] of [['crafted', crafted, 'FILE_NOT_VALID'], ['crafted jpeg', craftedJpeg, 'FILE_NOT_VALID'], ['all <', lt, 'accepted'],
      ['long attributes', attrs, 'FILE_NOT_VALID'], ['random', random, 'accepted']] as const) {
      const [ms, result] = time(() => code(buf, name === 'crafted jpeg' ? 'photo.jpg' : 'shot.png'));
      expect(result, name).toBe(outcome);
      // A few milliseconds on a developer's machine; generous here for a busy CI runner.
      expect(ms, name).toBeLessThan(100);
    }

    // Still caught, however written.
    const markup = (s: string) => hasMarkup(Buffer.from(`\x89PNG junk ${s} more junk`, 'latin1'));
    for (const s of ['<IMG  ONerror  =alert(1)>', '<svg/onload=alert(1)>', `<body ${'x'.repeat(200)} onload=go()>`, '<SCRIPT>', '<iframe src=x>',
      '<object data=x>', '<embed src=x>', '<!DOCTYPE html>', '<html>', 'JavaScript:alert(1)', '<img/src=x\tonerror\n=1>']) {
      expect(markup(s), s).toBe(true);
    }
    // Not markup: a tag with no handler, a handler-like word inside another word, a handler past the tag's end or too far on.
    for (const s of ['<img src=x>', '<img dataonion=1>', '<img src=x> onload=1', `<img ${'x'.repeat(300)} onload=1>`, '<imgonload=1>', 'on load=']) {
      expect(markup(s), s).toBe(false);
    }
    // Sixteen harmless tags pass; a seventeenth is more than any real picture holds by chance.
    expect(hasMarkup(Buffer.from('<img a>'.repeat(16)))).toBe(false);
    expect(hasMarkup(Buffer.from('<img a>'.repeat(17)))).toBe(true);
    // Read a megabyte at a time: a pattern, or a tag and its handler, across the join is still found,
    // and a tag in the overlap is counted once.
    const MB = 1024 * 1024;
    const across = (s: string, at: number) => {
      const b = Buffer.alloc(3 * MB, 'x');
      b.write(s, at, 'latin1');
      return hasMarkup(b);
    };
    expect(across('<script>', MB - 3)).toBe(true);
    expect(across('javascript:', 2 * MB - 5)).toBe(true);
    expect(across(`<img ${'x'.repeat(240)} onload=1>`, MB - 10)).toBe(true);
    expect(across(`<img ${'x'.repeat(240)} onload=1>`, MB - 300)).toBe(true);
    const sixteen = Buffer.alloc(2 * MB, 'x');
    for (let n = 0; n < 16; n++) sixteen.write('<img a>', MB + 8 * n - 64, 'latin1');
    expect(hasMarkup(sixteen)).toBe(false);
  });

  it('refuses pictures over 4,096 pixels a side, which would use up colleagues’ browsers (review L6)', () => {
    expect(identifyFile(png(MAX_PICTURE_SIDE, 2), 'wide.png')).toMatchObject({ width: 4096, height: 2 });
    expect(code(png(MAX_PICTURE_SIDE + 1, 2), 'wider.png')).toBe('FILE_NOT_VALID');
    expect(code(jpeg(2, MAX_PICTURE_SIDE + 1), 'tall.jpg')).toBe('FILE_NOT_VALID');
    expect(() => identifyFile(png(10_000, 2), 'old limit.png')).toThrow(/4,096 pixels/);
  });

  it('refuses Excel macro sheets, ActiveX controls and embedded programs in Office files (review L2)', () => {
    const base = [['[Content_Types].xml', '<Types/>']] as [string, string][];
    expect(code(zip([...base, ['xl/workbook.xml', '<w/>'], ['xl/macrosheets/sheet1.xml', '<xm:macrosheet/>']]), 'rates.xlsx')).toBe('FILE_HAS_MACROS');
    expect(code(zip([...base, ['word/document.xml', '<w/>'], ['word/activeX/activeX1.xml', '<ax/>']]), 'form.docx')).toBe('FILE_HAS_MACROS');
    expect(code(zip([...base, ['ppt/presentation.xml', '<p/>'], ['ppt/embeddings/oleObject1.bin', 'x']]), 'deck.pptx')).toBe('FILE_HAS_MACROS');
    expect(() => identifyFile(zip([...base, ['word/document.xml', '<w/>'], ['word/activeX/activeX1.bin', 'x']]), 'form.docx')).toThrow(/controls or programs/);
    // An embedded workbook or picture is ordinary content.
    expect(code(zip([...base, ['word/document.xml', '<w/>'], ['word/embeddings/Microsoft_Excel_Worksheet.xlsx', 'x'], ['word/media/image1.png', 'x']]), 'report.docx')).toBe('accepted');
  });

  it('cleans names: no path, no control or direction-changing characters, the right extension', () => {
    expect(cleanName('../../etc/passwd.txt', 'txt')).toBe('etc-passwd.txt');
    expect(cleanName('invoice‮fdp.exe.pdf', 'pdf')).toBe('invoicefdp.exe.pdf');
    expect(cleanName('IMG_0042.HEIC', 'jpg')).toBe('IMG_0042.jpg');
    expect(cleanName('scan', 'pdf')).toBe('scan.pdf');
    expect(cleanName('  ', 'png')).toBe('file.png');
    expect(cleanName('a\r\nb:c?.csv', 'csv')).toBe('a b-c-.csv');
    expect(cleanName(`${'x'.repeat(300)}.pdf`, 'pdf')).toHaveLength(194);
    expect(dispositionName('Mkataba wa “Kilima”.pdf')).toBe(`filename="Mkataba wa _Kilima_.pdf"; filename*=UTF-8''Mkataba%20wa%20%E2%80%9CKilima%E2%80%9D.pdf`);
  });
});

// ------------------------------------------------------------ through the API

describe('attachments', () => {
  let owner: Awaited<ReturnType<typeof onboard>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let accountant: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let employee: Awaited<ReturnType<typeof member>>;
  let sales: Awaited<ReturnType<typeof member>>;
  let base: string;
  let projectId: string;
  let myTask: string; // the employee's
  let ownerTask: string; // not the employee's
  let leadId: string;
  let dealId: string;

  const file = (on: string, id: string, name: string, buf: Buffer, extra: object = {}) => ({ on, id, name, data: buf.toString('base64'), ...extra });
  const audits = async (action: string, id?: string) =>
    (await pg.query<{ n: number }>(`select count(*)::int as n from audit_log where action = $1 and ($2::text is null or target_id = $2)`, [action, id ?? null])).rows[0]!.n;

  beforeAll(async () => {
    pg = new PGlite();
    for (const m of migrations()) await pg.exec(m.sql);
    app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(clock), passwordParams: FAST }));
    await app.ready();

    owner = await onboard('ian@radd.co.ke', 'RADD Limited');
    other = await onboard('boss@other.co.ke', 'Other Limited');
    base = `/v1/companies/${owner.companyId}`;
    accountant = await member(owner.companyId, 'faith@radd.co.ke', 'Accountant');
    viewer = await member(owner.companyId, 'wanja@radd.co.ke', 'Viewer');

    // This company's owner has set its Accountant and Viewer as they were before 17 Dec 2026
    // (Settings › Roles), so these tests keep testing the module, not the defaults
    // (test/roles.test.ts and test/access-matrix.test.ts test the defaults).
    await pg.query(
      `insert into role_permissions (company_id, role_id, module, action)
       select $1, r.id, g.module, g.action from roles r
         join (values ('Accountant', 'crm', 'view'), ('Accountant', 'projects', 'create'), ('Accountant', 'payroll', 'view'),
                      ('Viewer', 'crm', 'view'), ('Viewer', 'projects', 'view')) as g(role_name, module, action) on g.role_name = r.name
        where r.company_id = $1
          and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = g.module and p.action = g.action)`,
      [owner.companyId],
    );
    // The other company's owner has set theirs the same way.
    await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, 'projects', 'view' from roles where company_id = $1 and name = 'Viewer'`, [other.companyId]);
    employee = await member(owner.companyId, 'kevin@radd.co.ke', 'Employee');
    sales = await member(owner.companyId, 'grant@radd.co.ke', 'Sales');
    projectId = (await owner.c.post(`${base}/projects`, { name: 'Fleet tracking', status: 'active' })).body.id;
    myTask = (await owner.c.post(`${base}/tasks`, { title: 'Driver app sign-in', projectId, assigneeId: employee.id })).body.id;
    ownerTask = (await owner.c.post(`${base}/tasks`, { title: 'Trip history API', projectId, assigneeId: owner.userId })).body.id;
    leadId = (await sales.c.post(`${base}/crm/leads`, { companyName: 'Kisima Water', personName: 'Lilian', source: 'linkedin' })).body.lead.id;
    dealId = (await sales.c.post(`${base}/crm/deals`, { title: 'Telemetry dashboards', leadId, value: 320_000_000 })).body.id;
  });
  afterAll(async () => {
    await app.close();
    await pg.close();
  });
  beforeEach(() => {
    clock += 61_000;
  });

  it('adds a screenshot to a task comment: drafted first, posted with the comment, shown in its thread', async () => {
    const before = await audits('attachment.uploaded');
    const up = await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'Screenshot 2026-12-10.png', png(), { draft: true, type: 'text/html' }));
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ name: 'Screenshot 2026-12-10.png', kind: 'image', mime: 'image/png', size: png().length, width: 4, height: 3, draft: true, canRemove: true });
    expect(await audits('attachment.uploaded', up.body.id)).toBe(1);
    expect(await audits('attachment.uploaded')).toBe(before + 1);
    // Only its owner sees a draft.
    expect((await owner.c.get(`${base}/attachments?on=task&id=${ownerTask}`)).body).toMatchObject({ files: [], drafts: [{ id: up.body.id }], canAdd: true });
    expect((await accountant.c.get(`${base}/attachments?on=task&id=${ownerTask}`)).body.drafts).toEqual([]);
    expect((await accountant.c.get(`${base}/attachments/${up.body.id}/file`)).status).toBe(404);

    const posted = await owner.c.post(`${base}/tasks/${ownerTask}/comments`, { body: 'Grace sent this from the dispatch screen.', attachmentIds: [up.body.id] });
    expect(posted.status).toBe(201);
    const commentId = posted.body.comments.at(-1).id;
    const list = (await accountant.c.get(`${base}/attachments?on=task&id=${ownerTask}`)).body;
    expect(list.files).toEqual([expect.objectContaining({ id: up.body.id, draft: false, commentId, from: expect.objectContaining({ type: 'comment', taskId: ownerTask, label: 'Trip history API' }), canRemove: false })]);
    // And on the project's Files.
    const onProject = (await viewer.c.get(`${base}/attachments?on=project&id=${projectId}`)).body;
    expect(onProject.files.map((f: { id: string }) => f.id)).toContain(up.body.id);
    expect(onProject.canAdd).toBe(false);
  });

  it('lets a comment be only files, but not empty; files go only onto the comment they were added for', async () => {
    const a = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'a.pdf', pdf(), { draft: true }))).body.id;
    const r = await owner.c.post(`${base}/tasks/${ownerTask}/comments`, { attachmentIds: [a] });
    expect(r.status).toBe(201);
    expect(r.body.comments.at(-1).body).toBe('');
    expect((await owner.c.post(`${base}/tasks/${ownerTask}/comments`, { body: '  ', attachmentIds: [] })).body.error.code).toBe('INVALID_COMMENT');
    // A draft for one task can't be posted on another, nor someone else's, nor one already posted.
    const b = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'b.pdf', pdf(), { draft: true }))).body.id;
    expect((await owner.c.post(`${base}/tasks/${myTask}/comments`, { body: 'x', attachmentIds: [b] })).body.error.code).toBe('FILE_NOT_READY');
    expect((await accountant.c.post(`${base}/tasks/${ownerTask}/comments`, { body: 'x', attachmentIds: [b] })).body.error.code).toBe('FILE_NOT_READY');
    expect((await owner.c.post(`${base}/tasks/${ownerTask}/comments`, { body: 'x', attachmentIds: [a] })).body.error.code).toBe('FILE_NOT_READY');
    expect((await owner.c.post(`${base}/tasks/${ownerTask}/comments`, { body: 'x', attachmentIds: [b, b] })).body.error.code).toBe('INVALID_FILE');
    expect((await owner.c.post(`${base}/tasks/${ownerTask}/comments`, { body: 'x', attachmentIds: 'nope' })).body.error.code).toBe('INVALID_FILE');
    // Nothing was posted by the refusals: the comment count is unchanged.
    expect((await owner.c.get(`${base}/tasks/${ownerTask}`)).body.comments).toHaveLength(2);
  });

  it('refuses a sixth file on one comment, in the API and in the database', async () => {
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) ids.push((await owner.c.post(`${base}/attachments`, file('task', myTask, `f${n}.txt`, Buffer.from(`note ${n}`), { draft: true }))).body.id);
    const sixth = await owner.c.post(`${base}/attachments`, file('task', myTask, 'f5.txt', Buffer.from('note 5'), { draft: true }));
    expect(sixth.status).toBe(400);
    expect(sixth.body.error.code).toBe('TOO_MANY_FILES');
    expect((await owner.c.post(`${base}/tasks/${myTask}/comments`, { body: 'six', attachmentIds: [...ids, '00000000-0000-4000-8000-000000000001'] })).body.error.code).toBe('TOO_MANY_FILES');
    const r = await owner.c.post(`${base}/tasks/${myTask}/comments`, { body: 'Five notes', attachmentIds: ids });
    expect(r.status).toBe(201);
    const commentId = r.body.comments.at(-1).id;
    // The database refuses a sixth on that comment too, whoever asks.
    const extra = (await owner.c.post(`${base}/attachments`, file('task', myTask, 'g.txt', Buffer.from('more'), { draft: true }))).body.id;
    await expect(asApp(owner.companyId, owner.userId, (tx) => tx.query(`update attachments set draft = false, comment_id = $1 where id = $2`, [commentId, extra]))).rejects.toThrow(/up to 5 files/);
  });

  it('refuses files that are too large, before reading the body where it can', async () => {
    const big = Buffer.alloc(MAX_FILE_BYTES + 1, 0x61);
    const r = await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'big.txt', big));
    expect(r.status).toBe(413);
    expect(r.body.error).toMatchObject({ code: 'FILE_TOO_LARGE', message: expect.stringContaining('10 MB') });
    // A body larger than any 10 MB file can be is refused from its declared length, before it is read.
    const huge = await app.inject({
      method: 'POST', url: `${base}/attachments`,
      headers: { cookie: `${SESSION_COOKIE}=${owner.c.cookie}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ on: 'task', id: ownerTask, name: 'x.txt', data: 'a'.repeat(UPLOAD_BODY_LIMIT) }),
    });
    expect(huge.statusCode).toBe(413);
    expect(huge.json().error.code).toBe('FILE_TOO_LARGE');
    // Exactly 10 MB is fine.
    const max = await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'max.txt', Buffer.alloc(MAX_FILE_BYTES, 0x62)));
    expect(max.status).toBe(201);
    expect(max.body.size).toBe(MAX_FILE_BYTES);
  });

  it('refuses spoofed and unsafe files through the API, storing nothing', async () => {
    const count = async () => (await pg.query<{ n: number }>(`select count(*)::int as n from attachments`)).rows[0]!.n;
    const before = await count();
    const refuse = async (name: string, buf: Buffer) => (await owner.c.post(`${base}/attachments`, file('task', ownerTask, name, buf))).body.error.code;
    expect(await refuse('shot.png', Buffer.from('<html><script>alert(document.cookie)</script></html>'))).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(await refuse('logo.svg', Buffer.from('<svg onload="alert(1)"/>'))).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(await refuse('shot.png', Buffer.concat([png(), Buffer.from('<script>alert(1)</script>')]))).toBe('FILE_NOT_VALID');
    expect(await refuse('quote.pdf', jpeg())).toBe('FILE_TYPE_MISMATCH');
    expect(await refuse('x.png', Buffer.alloc(0))).toBe('INVALID_FILE');
    expect((await owner.c.post(`${base}/attachments`, { on: 'task', id: ownerTask, name: 'x.txt', data: 'not base64!' })).body.error.code).toBe('INVALID_FILE');
    expect((await owner.c.post(`${base}/attachments`, { on: 'receipt', id: ownerTask, name: 'x.txt', data: 'aGk=' })).body.error.code).toBe('INVALID_PARENT');
    expect((await owner.c.post(`${base}/attachments`, { on: 'task', id: ownerTask, data: 'aGk=' })).body.error.code).toBe('INVALID_FILE');
    expect((await owner.c.post(`${base}/attachments`, file('project', projectId, 'p.txt', Buffer.from('hi'), { draft: true }))).body.error.code).toBe('INVALID_PARENT');
    expect(await count()).toBe(before);
  });

  it('keeps each company to itself', async () => {
    const theirs = `/v1/companies/${other.companyId}`;
    const mine = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'scope.docx', docx()))).body.id;
    // Not a member: the company itself is not found.
    expect((await other.c.get(`${base}/attachments/${mine}/file`)).status).toBe(404);
    expect((await other.c.get(`${base}/attachments?on=task&id=${ownerTask}`)).status).toBe(404);
    // Their own company, our ids: nothing is there.
    expect((await other.c.get(`${theirs}/attachments/${mine}/file`)).status).toBe(404);
    expect((await other.c.del(`${theirs}/attachments/${mine}`)).status).toBe(404);
    expect((await other.c.get(`${theirs}/attachments?on=task&id=${ownerTask}`)).status).toBe(404);
    expect((await other.c.get(`${theirs}/attachments?on=project&id=${projectId}`)).status).toBe(404);
    expect((await other.c.post(`${theirs}/attachments`, file('task', ownerTask, 'x.txt', Buffer.from('hi')))).status).toBe(404);
    expect((await other.c.post(`${theirs}/attachments`, file('deal', dealId, 'x.txt', Buffer.from('hi')))).status).toBe(404);
    expect((await other.c.get(`${theirs}/attachments/search?q=scope`)).body).toEqual([]);
    // And in the database: as the other company, none of our files or bytes, and none can be added to our records.
    await asApp(other.companyId, other.userId, async (tx) => {
      expect((await tx.query(`select count(*)::int as n from attachments`)).rows[0]).toEqual({ n: 0 });
      expect((await tx.query(`select count(*)::int as n from attachment_blobs`)).rows[0]).toEqual({ n: 0 });
    });
    await expect(asApp(other.companyId, other.userId, (tx) => tx.query(
      `insert into attachments (id, company_id, task_id, name, kind, mime, size_bytes, sha256, uploaded_by) values (gen_random_uuid(), $1, $2, 'x.txt', 'text', 'text/plain', 1, $3, $4)`,
      [owner.companyId, ownerTask, Buffer.alloc(32), other.userId],
    ))).rejects.toThrow();
    await expect(asApp(other.companyId, other.userId, (tx) => tx.query(
      `insert into attachments (id, company_id, task_id, name, kind, mime, size_bytes, sha256, uploaded_by) values (gen_random_uuid(), $1, $2, 'x.txt', 'text', 'text/plain', 1, $3, $4)`,
      [other.companyId, ownerTask, Buffer.alloc(32), other.userId],
    ))).rejects.toThrow();
  });

  it('lets whoever can comment or edit add files, and refuses everyone else', async () => {
    // Projects take files from people who edit projects; the Accountant and Viewer may only look.
    expect((await owner.c.post(`${base}/attachments`, file('project', projectId, 'Signed scope.pdf', pdf()))).status).toBe(201);
    expect((await accountant.c.post(`${base}/attachments`, file('project', projectId, 'x.pdf', pdf()))).status).toBe(403);
    expect((await viewer.c.post(`${base}/attachments`, file('project', projectId, 'x.pdf', pdf()))).status).toBe(403);
    // Anyone who sees a task may comment on it, and so add files.
    expect((await viewer.c.post(`${base}/attachments`, file('task', ownerTask, 'v.txt', Buffer.from('seen')))).status).toBe(201);
    // Leads and deals: people who may add notes (Sales, Owner), not those who only look.
    expect((await sales.c.post(`${base}/attachments`, file('lead', leadId, 'brief.docx', docx()))).status).toBe(201);
    expect((await viewer.c.post(`${base}/attachments`, file('deal', dealId, 'x.pdf', pdf()))).status).toBe(403);
    expect((await accountant.c.post(`${base}/attachments`, file('deal', dealId, 'x.pdf', pdf()))).status).toBe(403);
    expect((await employee.c.post(`${base}/attachments`, file('deal', dealId, 'x.pdf', pdf()))).status).toBe(403);
    expect((await employee.c.get(`${base}/attachments?on=lead&id=${leadId}`)).status).toBe(403);
    // The database says the same.
    await expect(asApp(owner.companyId, viewer.id, (tx) => tx.query(
      `insert into attachments (id, company_id, project_id, name, kind, mime, size_bytes, sha256, uploaded_by) values (gen_random_uuid(), $1, $2, 'x.txt', 'text', 'text/plain', 1, $3, $4)`,
      [owner.companyId, projectId, Buffer.alloc(32), viewer.id],
    ))).rejects.toThrow(/row-level security/);
    await expect(asApp(owner.companyId, accountant.id, (tx) => tx.query(
      `insert into attachments (id, company_id, deal_id, name, kind, mime, size_bytes, sha256, uploaded_by) values (gen_random_uuid(), $1, $2, 'x.txt', 'text', 'text/plain', 1, $3, $4)`,
      [owner.companyId, dealId, Buffer.alloc(32), accountant.id],
    ))).rejects.toThrow(/row-level security/);
    // Nobody adds a file in someone else's name.
    await expect(asApp(owner.companyId, viewer.id, (tx) => tx.query(
      `insert into attachments (id, company_id, task_id, name, kind, mime, size_bytes, sha256, uploaded_by) values (gen_random_uuid(), $1, $2, 'x.txt', 'text', 'text/plain', 1, $3, $4)`,
      [owner.companyId, ownerTask, Buffer.alloc(32), owner.userId],
    ))).rejects.toThrow(/row-level security/);
  });

  it('keeps an Employee to their own tasks', async () => {
    const onProject = (await owner.c.post(`${base}/attachments`, file('project', projectId, 'Budget.xlsx', xlsx()))).body.id;
    const onOwnerTask = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'Private notes.txt', Buffer.from('not for Kevin')))).body.id;
    const onMyTask = (await owner.c.post(`${base}/attachments`, file('task', myTask, 'Airtel test plan.pdf', pdf()))).body.id;

    // Their own task: see its files, open them, and add their own with a comment.
    const list = await employee.c.get(`${base}/attachments?on=task&id=${myTask}`);
    expect(list.status).toBe(200);
    expect(list.body.files.map((f: { id: string }) => f.id)).toContain(onMyTask);
    expect((await employee.c.get(`${base}/attachments/${onMyTask}/file`)).status).toBe(200);
    const draft = await employee.c.post(`${base}/attachments`, file('task', myTask, 'Airtel codes.png', png(), { draft: true }));
    expect(draft.status).toBe(201);
    expect((await employee.c.post(`${base}/tasks/${myTask}/comments`, { body: 'Codes arrive on Airtel too.', attachmentIds: [draft.body.id] })).status).toBe(201);

    // Nothing else: another person's task, the project's own files, the project's list, or a search hit.
    expect((await employee.c.get(`${base}/attachments?on=task&id=${ownerTask}`)).status).toBe(404);
    expect((await employee.c.get(`${base}/attachments/${onOwnerTask}/file`)).status).toBe(404);
    expect((await employee.c.get(`${base}/attachments/${onProject}/file`)).status).toBe(404);
    expect((await employee.c.get(`${base}/attachments?on=project&id=${projectId}`)).status).toBe(403);
    expect((await employee.c.post(`${base}/attachments`, file('task', ownerTask, 'x.txt', Buffer.from('hi')))).status).toBe(404);
    expect((await employee.c.post(`${base}/attachments`, file('project', projectId, 'x.txt', Buffer.from('hi')))).status).toBe(403);
    const found = (await employee.c.get(`${base}/attachments/search?q=e`)).body as { id: string }[];
    expect(found.length).toBe(0); // under two letters
    const named = (await employee.c.get(`${base}/attachments/search?q=airtel`)).body as { id: string }[];
    expect(named.map((f) => f.id).sort()).toEqual([onMyTask, draft.body.id].sort());
    expect(((await employee.c.get(`${base}/attachments/search?q=notes`)).body as unknown[]).length).toBe(0);
    expect(((await employee.c.get(`${base}/attachments/search?q=budget`)).body as unknown[]).length).toBe(0);
    // The database shows them the same: only files on their own task, and only those bytes.
    await asApp(owner.companyId, employee.id, async (tx) => {
      const { rows } = await tx.query<{ task_id: string | null }>(`select task_id from attachments where not draft`);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.task_id === myTask)).toBe(true);
      const { rows: blobs } = await tx.query<{ attachment_id: string }>(`select attachment_id from attachment_blobs`);
      expect(blobs.map((b) => b.attachment_id)).not.toContain(onOwnerTask);
      expect(blobs.map((b) => b.attachment_id)).not.toContain(onProject);
    });
    // They may remove their own file, but not one the owner added to their task.
    expect((await employee.c.del(`${base}/attachments/${onMyTask}`)).status).toBe(403);
    expect((await employee.c.del(`${base}/attachments/${draft.body.id}`)).status).toBe(200);
  });

  it('serves each file with safe headers: attachment unless a picture or PDF shown inline, nosniff, a sandbox, a safe name', async () => {
    const word = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'Mkataba wa “Kilima”‮.docx', docx()))).body;
    expect(word.name).toBe('Mkataba wa “Kilima”.docx');
    const shot = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'dispatch.png', png()))).body;
    const quote = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'quote.pdf', pdf()))).body;
    const mail = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'from grace.eml', eml()))).body;
    const get = (id: string, q = '') => owner.c.get(`${base}/attachments/${id}/file${q}`);

    const w = await get(word.id, '?inline=1');
    expect(w.status).toBe(200);
    expect(w.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(w.headers['content-disposition']).toBe(`attachment; filename="Mkataba wa _Kilima_.docx"; filename*=UTF-8''Mkataba%20wa%20%E2%80%9CKilima%E2%80%9D.docx`);
    expect(w.raw.equals(docx())).toBe(true);
    for (const r of [w, await get(shot.id, '?inline=1'), await get(quote.id), await get(mail.id)]) {
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['content-security-policy']).toBe("default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      expect(r.headers['cache-control']).toBe('private, no-store');
      expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(r.headers['x-frame-options']).toBe('DENY');
    }
    const s = await get(shot.id, '?inline=1');
    expect(s.headers['content-type']).toBe('image/png');
    expect(s.headers['content-disposition']).toMatch(/^inline; filename="dispatch.png"/);
    expect((await get(shot.id)).headers['content-disposition']).toMatch(/^attachment;/);
    expect((await get(quote.id, '?inline=1')).headers['content-disposition']).toMatch(/^inline;/);
    expect((await get(quote.id)).headers['content-type']).toBe('application/pdf');
    const m = await get(mail.id, '?inline=1');
    expect(m.headers['content-type']).toBe('message/rfc822');
    expect(m.headers['content-disposition']).toMatch(/^attachment; filename="from grace.eml"/);
    // Every other answer keeps the API's usual policy.
    expect((await owner.c.get(`${base}/attachments?on=task&id=${ownerTask}`)).headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    // Not a real id, or not a file: not found.
    expect((await get('not-an-id')).status).toBe(404);
    expect((await get('00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('records opening a document, not showing a picture, in the audit trail', async () => {
    const doc = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'audit.xlsx', xlsx()))).body.id;
    const pic = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'audit.png', png()))).body.id;
    const pdfId = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'audit.pdf', pdf()))).body.id;
    await viewer.c.get(`${base}/attachments/${doc}/file`);
    await viewer.c.get(`${base}/attachments/${pic}/file?inline=1`);
    await viewer.c.get(`${base}/attachments/${pdfId}/file?inline=1`);
    expect(await audits('attachment.downloaded', doc)).toBe(1);
    expect(await audits('attachment.downloaded', pic)).toBe(0);
    expect(await audits('attachment.downloaded', pdfId)).toBe(1);
    await viewer.c.get(`${base}/attachments/${pic}/file`);
    expect(await audits('attachment.downloaded', pic)).toBe(1);
    const { rows } = await pg.query<{ actor_id: string; detail: { name?: string; opened: string } }>(`select actor_id, detail from audit_log where action = 'attachment.downloaded' and target_id = $1`, [pdfId]);
    expect(rows[0]).toMatchObject({ actor_id: viewer.id, detail: { kind: 'pdf', opened: 'in the browser' } });
    // The log can't be changed and a name may have to go, so the name is on the file alone (AP-026).
    expect(rows[0]!.detail.name).toBeUndefined();
  });

  it('removes a file softly: hidden everywhere, kept in the record, audited, never undone', async () => {
    const id = (await accountant.c.post(`${base}/attachments`, file('task', ownerTask, 'wrong.pdf', pdf()))).body.id;
    // Someone who neither added it nor edits the task may not remove it.
    expect((await viewer.c.del(`${base}/attachments/${id}`)).status).toBe(403);
    const r = await owner.c.del(`${base}/attachments/${id}`); // projects:edit
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id, removed: true });
    expect(await audits('attachment.removed', id)).toBe(1);
    expect((await owner.c.get(`${base}/attachments/${id}/file`)).status).toBe(404);
    expect((await owner.c.del(`${base}/attachments/${id}`)).status).toBe(404);
    expect((await owner.c.get(`${base}/attachments?on=task&id=${ownerTask}`)).body.files.map((f: { id: string }) => f.id)).not.toContain(id);
    expect((await owner.c.get(`${base}/attachments/search?q=wrong`)).body).toEqual([]);
    // Still in the database, with who removed it; its bytes can't be read by the app.
    const { rows } = await pg.query<{ deleted_by: string; deleted_at: string | null }>(`select deleted_by, deleted_at from attachments where id = $1`, [id]);
    expect(rows[0]!.deleted_by).toBe(owner.userId);
    await asApp(owner.companyId, owner.userId, async (tx) => {
      expect((await tx.query(`select 1 from attachment_blobs where attachment_id = $1`, [id])).rows).toEqual([]);
    });
    // No way back, no deleting, and no removing in someone else's name.
    await expect(asApp(owner.companyId, owner.userId, (tx) => tx.query(`update attachments set deleted_at = null, deleted_by = null where id = $1`, [id]))).rejects.toThrow(/removed file/);
    await expect(asApp(owner.companyId, owner.userId, (tx) => tx.query(`delete from attachments where id = $1`, [id]))).rejects.toThrow(/permission denied/);
    await expect(asApp(owner.companyId, owner.userId, (tx) => tx.query(`delete from attachment_blobs`))).rejects.toThrow(/permission denied/);
    await expect(asApp(owner.companyId, owner.userId, (tx) => tx.query(`update attachment_blobs set bytes = 'x'`))).rejects.toThrow(/permission denied/);
    await expect(asApp(owner.companyId, owner.userId, (tx) => tx.query(`update attachments set name = 'renamed.pdf'`))).rejects.toThrow(/permission denied/);
    const live = (await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'live.pdf', pdf()))).body.id;
    await expect(asApp(owner.companyId, owner.userId, (tx) => tx.query(`update attachments set deleted_at = now(), deleted_by = $2 where id = $1`, [live, viewer.id]))).rejects.toThrow(/own name/);
    // A viewer can't remove it straight in the database either.
    const { rows: changed } = await asApp(owner.companyId, viewer.id, (tx) => tx.query(`update attachments set deleted_at = now(), deleted_by = $2 where id = $1 returning id`, [live, viewer.id]));
    expect(changed).toEqual([]);
  });

  it('puts files on lead and deal notes, and lists them on the deal and the lead', async () => {
    const draft = await sales.c.post(`${base}/attachments`, file('deal', dealId, 'Proposal v2.pdf', pdf(), { draft: true }));
    expect(draft.status).toBe(201);
    const note = await sales.c.post(`${base}/crm/activities`, { kind: 'note', subject: 'Sent the revised proposal', dealId, attachmentIds: [draft.body.id] });
    expect(note.status).toBe(201);
    const onDeal = (await viewer.c.get(`${base}/attachments?on=deal&id=${dealId}`)).body;
    expect(onDeal.files).toEqual([expect.objectContaining({ id: draft.body.id, activityId: note.body.id, from: expect.objectContaining({ type: 'activity', label: 'Sent the revised proposal' }) })]);
    expect(onDeal.canAdd).toBe(false);
    // The lead shows its own files and its deals'.
    const onLead = (await sales.c.get(`${base}/attachments?on=lead&id=${leadId}`)).body;
    expect(onLead.canAdd).toBe(true);
    expect(onLead.files.map((f: { name: string }) => f.name).sort()).toEqual(['Proposal v2.pdf', 'brief.docx']);
    // A draft for a deal can't go on a lead's note, and a note takes at most five.
    const d2 = (await sales.c.post(`${base}/attachments`, file('deal', dealId, 'x.pdf', pdf(), { draft: true }))).body.id;
    expect((await sales.c.post(`${base}/crm/activities`, { kind: 'note', subject: 'x', leadId, attachmentIds: [d2] })).body.error.code).toBe('FILE_NOT_READY');
    // Sales edits CRM records, so may remove anyone's file there; the Viewer may not.
    expect((await viewer.c.del(`${base}/attachments/${draft.body.id}`)).status).toBe(403);
    expect((await owner.c.del(`${base}/attachments/${draft.body.id}`)).status).toBe(200);
    expect(await audits('crm.activity_added', note.body.id)).toBe(1);
  });

  it('finds files by name for the command bar, with where they hang', async () => {
    const found = (await owner.c.get(`${base}/attachments/search?q=SCOPE`)).body as { name: string; from: { type: string; label: string } }[];
    expect(found.map((f) => f.name)).toEqual(expect.arrayContaining(['scope.docx', 'Signed scope.pdf']));
    expect(found.find((f) => f.name === 'Signed scope.pdf')!.from).toMatchObject({ type: 'project', label: 'Fleet tracking' });
    // % and _ are letters here, not wildcards.
    expect((await owner.c.get(`${base}/attachments/search?q=%25%25`)).body).toEqual([]);
    expect((await owner.c.get(`${base}/attachments/search?q=__`)).body).toEqual([]);
    // CRM files only for people who see the pipeline.
    expect(((await sales.c.get(`${base}/attachments/search?q=brief`)).body as unknown[]).length).toBe(1);
    expect(((await employee.c.get(`${base}/attachments/search?q=brief`)).body as unknown[]).length).toBe(0);
  });

  it('limits uploads per session', async () => {
    const tired = await member(owner.companyId, 'busy@radd.co.ke', 'Viewer');
    for (let n = 0; n < ATTACHMENTS_PER_MINUTE; n++) expect((await tired.c.post(`${base}/attachments`, {})).status).toBe(400);
    const r = await tired.c.post(`${base}/attachments`, file('task', ownerTask, 'late.txt', Buffer.from('hi')));
    expect(r.status).toBe(429);
    // Another session isn't held back.
    expect((await viewer.c.post(`${base}/attachments`, file('task', ownerTask, 'fine.txt', Buffer.from('hi')))).status).toBe(201);
  });

  it('stops at the company’s space for files, counting files removed in the last 30 days', async () => {
    const theirs = `/v1/companies/${other.companyId}`;
    const task = (await other.c.post(`${theirs}/tasks`, { title: 'Their task' })).body.id;
    // Fill the space with records of large files added over the autumn (no bytes needed to count them).
    const each = MAX_FILE_BYTES;
    const n = Math.floor(COMPANY_FILE_SPACE / each) + 1;
    await pg.query(
      `insert into attachments (id, company_id, task_id, name, kind, mime, size_bytes, sha256, uploaded_by, created_at, deleted_at, deleted_by)
       select gen_random_uuid(), $1, $2, 'filler.txt', 'text', 'text/plain', $3, decode(repeat('00', 32), 'hex'), $4, '2026-10-01T00:00:00Z',
              case when g <= 2 then now() - interval '5 days' end, case when g <= 2 then $4::uuid end
         from generate_series(1, $5::int) g`,
      [other.companyId, task, each, other.userId, n],
    );
    const full = await other.c.post(`${theirs}/attachments`, file('task', task, 'one more.txt', Buffer.from('hi')));
    expect(full.status).toBe(422);
    expect(full.body.error).toMatchObject({ code: 'FILE_SPACE_FULL', message: expect.stringContaining('2 GB') });
    // Files removed more than 30 days ago no longer count.
    await pg.query(`update attachments set deleted_at = now() - interval '31 days' where company_id = $1 and deleted_at is not null`, [other.companyId]);
    expect((await other.c.post(`${theirs}/attachments`, file('task', task, 'one more.txt', Buffer.from('hi')))).status).toBe(201);
    // The other company's space is its own.
    expect((await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'ours.txt', Buffer.from('hi')))).status).toBe(201);
    // The count is the caller's own company only.
    const used = await asApp(owner.companyId, owner.userId, async (tx) => Number((await tx.query<{ u: string }>(`select attachment_bytes_used()::text as u`)).rows[0]!.u));
    expect(used).toBeLessThan(100 * 1024 * 1024);
  });

  // ------------------------------------------- security review of UI round 2

  it('counts uploads per person in each company, every session together (review M2)', async () => {
    const busy = await member(owner.companyId, 'busy.two@radd.co.ke', 'Viewer');
    const again = await secondSession('busy.two@radd.co.ke', busy.secret);
    // Fifteen from each session: thirty in all, this person's minute.
    for (let n = 0; n < ATTACHMENTS_PER_MINUTE / 2; n++) {
      expect((await busy.c.post(`${base}/attachments`, {})).status).toBe(400);
      expect((await again.post(`${base}/attachments`, {})).status).toBe(400);
    }
    // The thirty-first waits, from either session: signing in again starts no fresh count.
    expect((await again.post(`${base}/attachments`, file('task', ownerTask, 'late.txt', Buffer.from('hi')))).status).toBe(429);
    expect((await busy.c.post(`${base}/attachments`, file('task', ownerTask, 'late.txt', Buffer.from('hi')))).status).toBe(429);
    // The same person has another company's own count there, and someone else here isn't held back.
    const theirs = `/v1/companies/${other.companyId}`;
    await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = 'Viewer'`, [other.companyId, busy.id]);
    const shared = (await other.c.post(`${theirs}/tasks`, { title: 'Shared with a visitor' })).body.id;
    expect((await again.post(`${theirs}/attachments`, file('task', shared, 'there.txt', Buffer.from('hi')))).status).toBe(201);
    expect((await viewer.c.post(`${base}/attachments`, file('task', ownerTask, 'fine.txt', Buffer.from('hi')))).status).toBe(201);
    // A minute later the person carries on.
    clock += 61_000;
    expect((await busy.c.post(`${base}/attachments`, file('task', ownerTask, 'next minute.txt', Buffer.from('hi')))).status).toBe(201);
  });

  it('reads no upload from outside the company, and counts the company’s minute only for its members (review M2)', async () => {
    const post = (cookie: string | undefined, url: string, payload: string) =>
      app.inject({ method: 'POST', url, headers: { cookie: `${SESSION_COOKIE}=${cookie}`, 'content-type': 'application/json' }, payload });
    // Someone not in the company is told it isn't there before the body is read: even a body that
    // isn't JSON gets "not found". A member's broken body is read, and refused as unreadable.
    expect((await post(other.c.cookie, `${base}/attachments`, '{not json')).statusCode).toBe(404);
    expect((await post(owner.c.cookie, `${base}/attachments`, '{not json')).statusCode).toBe(400);
    // Outsiders can't use up the company's minute: their own limit stops them, and nothing of theirs counts here.
    for (let n = 0; n < ATTACHMENTS_PER_MINUTE + 5; n++) expect([404, 429]).toContain((await other.c.post(`${base}/attachments`, {})).status);
    // Members together: four people at their own limit fill the company's minute (the owner's broken body counted).
    let sent = 1;
    for (const c of [owner.c, accountant.c, viewer.c, sales.c]) {
      for (let n = c === owner.c ? 1 : 0; n < ATTACHMENTS_PER_MINUTE; n++, sent++) expect((await c.post(`${base}/attachments`, {})).status).toBe(400);
    }
    expect(sent).toBe(COMPANY_ATTACHMENTS_PER_MINUTE);
    // A fifth person, who has added nothing, waits for the minute.
    const fifth = await employee.c.post(`${base}/attachments`, file('task', myTask, 'wait.txt', Buffer.from('hi')));
    expect(fifth.status).toBe(429);
    expect(fifth.body.error.message).toMatch(/^Your company has added a lot of files/);
    // Another company carries on (the outsider above has used their own minute, so a colleague of theirs).
    const theirs = `/v1/companies/${other.companyId}`;
    const colleague = await member(other.companyId, 'staff@other.co.ke', 'Viewer');
    const task = (await other.c.post(`${theirs}/tasks`, { title: 'Their own' })).body.id;
    expect((await colleague.c.post(`${theirs}/attachments`, file('task', task, 'ours.txt', Buffer.from('hi')))).status).toBe(201);
  });

  it('counts opening files per person in each company too (review L9)', async () => {
    const reader = await member(owner.companyId, 'reader@radd.co.ke', 'Viewer');
    const again = await secondSession('reader@radd.co.ke', reader.secret);
    const X = '00000000-0000-4000-8000-000000000000';
    for (let n = 0; n < FILE_READS_PER_MINUTE / 2; n++) {
      expect((await reader.c.get(`${base}/attachments/${X}/file`)).status).toBe(404);
      expect((await again.get(`${base}/attachments/${X}/file`)).status).toBe(404);
    }
    expect((await again.get(`${base}/attachments/${X}/file`)).status).toBe(429);
    expect((await viewer.c.get(`${base}/attachments/${X}/file`)).status).toBe(404);
  });

  it('holds each person to 250 MB of files a day, an Employee on a task of their own too (review M1)', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    // An Employee with no grants makes a task of their own and adds a file to it.
    const task = await employee.c.post(`${base}/tasks`, { title: 'My expenses' });
    expect(task.status).toBe(201);
    const add = (name: string, buf: Buffer, extra: object = {}) => employee.c.post(`${base}/attachments`, file('task', task.body.id, name, buf, extra));
    const first = await add('fuel.txt', Buffer.from('fuel 2,000'));
    expect(first.status).toBe(201);
    // Fill their day up to ten bytes short, with records of large files added an hour ago.
    const added = await asApp(owner.companyId, employee.id, async (tx) =>
      Number((await tx.query<{ n: string }>(`select attachment_bytes_added_since($1::timestamptz)::text as n`, [new Date(clock - DAY).toISOString()])).rows[0]!.n));
    expect(added).toBeGreaterThanOrEqual(10);
    const sizes: number[] = [];
    for (let left = PERSON_FILES_PER_DAY - added - 10; left > 0; left -= MAX_FILE_BYTES) sizes.push(Math.min(left, MAX_FILE_BYTES));
    await pg.query(
      `insert into attachments (id, company_id, task_id, name, kind, mime, size_bytes, sha256, uploaded_by, created_at)
       select gen_random_uuid(), $1, $2, 'site video.pdf', 'pdf', 'application/pdf', s, decode(repeat('00', 32), 'hex'), $3, $4 from unnest($5::int[]) s`,
      [owner.companyId, task.body.id, employee.id, new Date(clock - 60 * 60 * 1000).toISOString(), sizes],
    );
    // Ten bytes more fit exactly; one more doesn't, posted or waiting for a comment.
    expect((await add('ten.txt', Buffer.from('0123456789'))).status).toBe(201);
    const over = await add('one more.txt', Buffer.from('x'));
    expect(over.status).toBe(422);
    expect(over.body.error).toMatchObject({ code: 'FILE_SHARE_USED', message: expect.stringContaining('250 MB of files in the last 24 hours') });
    expect((await add('draft.txt', Buffer.from('x'), { draft: true })).body.error.code).toBe('FILE_SHARE_USED');
    // The company's space is far from full: everyone else adds files as before.
    expect((await owner.c.post(`${base}/attachments`, file('task', ownerTask, 'still fine.txt', Buffer.from('hi')))).status).toBe(201);
    expect((await viewer.c.post(`${base}/attachments`, file('task', ownerTask, 'me too.txt', Buffer.from('hi')))).status).toBe(201);
    // Removing what they added gives nothing back that day.
    expect((await employee.c.del(`${base}/attachments/${first.body.id}`)).status).toBe(200);
    await pg.query(`update attachments set deleted_at = now(), deleted_by = uploaded_by where uploaded_by = $1 and name = 'site video.pdf'`, [employee.id]);
    expect((await add('one more.txt', Buffer.from('x'))).body.error.code).toBe('FILE_SHARE_USED');
    // A day on, their share is back.
    await pg.query(`update attachments set created_at = created_at - interval '25 hours' where uploaded_by = $1`, [employee.id]);
    expect((await add('next day.txt', Buffer.from('x'))).status).toBe(201);
  });

  it('shows the owner who holds the space, and lets the owner alone free what removed and long-waiting files hold (review M1)', async () => {
    const third = await onboard('owner@third.co.ke', 'Third Limited');
    const tb = `/v1/companies/${third.companyId}`;
    const staff = await member(third.companyId, 'staff@third.co.ke', 'Employee');
    const partner = await member(third.companyId, 'partner@third.co.ke', 'Owner');
    const task = (await staff.c.post(`${tb}/tasks`, { title: 'Site photos' })).body.id;
    const ownTask = (await third.c.post(`${tb}/tasks`, { title: 'Owner’s own' })).body.id;
    const add = (name: string, text: string, extra: object = {}) => staff.c.post(`${tb}/attachments`, file('task', task, name, Buffer.from(text), extra));
    const shown = (await add('shown.txt', 'kept')).body.id;
    const oldDraft = (await add('old draft.txt', 'never posted', { draft: true })).body.id;
    const newDraft = (await add('new draft.txt', 'later', { draft: true })).body.id;
    const gone = (await add('gone.txt', 'mistake')).body.id;
    expect((await staff.c.del(`${tb}/attachments/${gone}`)).status).toBe(200);
    await pg.query(`update attachments set created_at = created_at - interval '2 days' where id = $1`, [oldDraft]);
    // The staff member also filled the space by adding and removing large files over recent weeks,
    // and removed one long ago whose bytes are still kept.
    const n = Math.floor(COMPANY_FILE_SPACE / MAX_FILE_BYTES) + 1;
    await pg.query(
      `insert into attachments (id, company_id, task_id, name, kind, mime, size_bytes, sha256, uploaded_by, created_at, deleted_at, deleted_by)
       select gen_random_uuid(), $1, $2, 'filler.pdf', 'pdf', 'application/pdf', $3, decode(repeat('00', 32), 'hex'), $4, '2026-11-20T08:00:00Z', now() - interval '5 days', $4
         from generate_series(1, $5::int)`,
      [third.companyId, task, MAX_FILE_BYTES, staff.id, n],
    );
    const ancient = '00000000-0000-4000-8000-0000000a0c1e';
    await pg.query(
      `insert into attachments (id, company_id, task_id, name, kind, mime, size_bytes, sha256, uploaded_by, created_at, deleted_at, deleted_by)
       values ($1, $2, $3, 'ancient.txt', 'text', 'text/plain', 3, decode(repeat('00', 32), 'hex'), $4, '2026-09-01T08:00:00Z', now() - interval '40 days', $4)`,
      [ancient, third.companyId, task, staff.id],
    );
    await pg.query(`insert into attachment_blobs (attachment_id, company_id, bytes) values ($1, $2, 'old')`, [ancient, third.companyId]);
    // Everyone is refused now, the owner included, and told who can help.
    const full = await third.c.post(`${tb}/attachments`, file('task', ownTask, 'board pack.pdf', pdf()));
    expect(full.body.error).toMatchObject({ code: 'FILE_SPACE_FULL', message: expect.stringContaining('ask the company owner to free the space') });

    // Only the owner who registered the company sees who holds it, or frees it: not the Employee,
    // and not a partner with the Owner role. The database says the same, whoever asks it directly.
    for (const c of [staff.c, partner.c]) {
      expect((await c.get(`${tb}/attachments/space`)).status).toBe(403);
      expect((await c.post(`${tb}/attachments/space/free`)).status).toBe(403);
    }
    await expect(asApp(third.companyId, partner.id, (tx) => tx.query(`select * from free_attachment_space(now())`))).rejects.toThrow(/owner/);
    await expect(asApp(third.companyId, staff.id, (tx) => tx.query(`select * from attachment_space_by_person(now())`))).rejects.toThrow(/owner/);
    // Not across companies either: our owner, their company.
    expect((await owner.c.get(`${tb}/attachments/space`)).status).toBe(404);

    const removed = n * MAX_FILE_BYTES + 'mistake'.length;
    const space = await third.c.get(`${tb}/attachments/space`);
    expect(space.status).toBe(200);
    expect(space.body).toMatchObject({ allowance: COMPANY_FILE_SPACE, perPersonPerDay: PERSON_FILES_PER_DAY, canFree: removed + 'never posted'.length });
    expect(space.body.used).toBeGreaterThan(COMPANY_FILE_SPACE);
    expect(space.body.people).toEqual([{
      id: staff.id, name: 'staff', shown: 4, waiting: 'never posted'.length + 'later'.length, removed, addedToday: 'kept'.length + 'later'.length + 'mistake'.length,
    }]);

    const freed = await third.c.post(`${tb}/attachments/space/free`);
    expect(freed.status).toBe(200);
    expect(freed.body).toEqual({ removedFiles: n + 2, waitingFiles: 1, freed: removed + 'never posted'.length, deleted: removed + 'never posted'.length + 3 });
    const { rows: trail } = await pg.query<{ actor_id: string; detail: object }>(`select actor_id, detail from audit_log where action = 'attachment.space_freed' and company_id = $1`, [third.companyId]);
    expect(trail).toEqual([{ actor_id: third.userId, detail: freed.body }]);
    // The space is back: the owner's file goes in.
    expect((await third.c.post(`${tb}/attachments`, file('task', ownTask, 'board pack.pdf', pdf()))).status).toBe(201);

    // The freed files' bytes are gone from the database; their rows stay, with who freed them. The
    // long-waiting draft is now removed, in the owner's name. Files shown and the recent draft are untouched.
    const { rows } = await pg.query<{ id: string; freed_by: string | null; deleted_by: string | null; has_bytes: boolean }>(
      `select a.id, a.space_freed_by as freed_by, a.deleted_by, exists (select 1 from attachment_blobs b where b.attachment_id = a.id) as has_bytes
         from attachments a where a.id = any($1::uuid[])`,
      [[shown, oldDraft, newDraft, gone, ancient]],
    );
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by[gone]).toMatchObject({ freed_by: third.userId, deleted_by: staff.id, has_bytes: false });
    expect(by[ancient]).toMatchObject({ freed_by: third.userId, has_bytes: false });
    expect(by[oldDraft]).toMatchObject({ freed_by: third.userId, deleted_by: third.userId, has_bytes: false });
    expect(by[shown]).toMatchObject({ freed_by: null, deleted_by: null, has_bytes: true });
    expect(by[newDraft]).toMatchObject({ freed_by: null, deleted_by: null, has_bytes: true });
    expect((await staff.c.get(`${tb}/attachments?on=task&id=${task}`)).body.drafts.map((d: { id: string }) => d.id)).toEqual([newDraft]);
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from attachment_blobs b join attachments a on a.id = b.attachment_id where a.space_freed_at is not null`)).rows[0]!.n).toBe(0);

    // Nothing more to free: nothing changes, and nothing is written to the audit trail.
    expect((await third.c.post(`${tb}/attachments/space/free`)).body).toEqual({ removedFiles: 0, waitingFiles: 0, freed: 0, deleted: 0 });
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from audit_log where action = 'attachment.space_freed' and company_id = $1`, [third.companyId])).rows[0]!.n).toBe(1);
    // Nobody marks space freed, or deletes bytes, by any other way.
    await expect(asApp(third.companyId, third.userId, (tx) => tx.query(`update attachments set space_freed_at = now(), space_freed_by = $1 where id = $2`, [third.userId, shown]))).rejects.toThrow(/permission denied/);
    await expect(asApp(third.companyId, third.userId, (tx) => tx.query(`delete from attachment_blobs where attachment_id = $1`, [shown]))).rejects.toThrow(/permission denied/);
  });

  it('posts a draft only onto the poster’s own comment or note, in the database too (review L3)', async () => {
    const theirComment = (await owner.c.post(`${base}/tasks/${myTask}/comments`, { body: 'Over to you, Kevin.' })).body.comments.at(-1).id;
    const draft = (await employee.c.post(`${base}/attachments`, file('task', myTask, 'mine.txt', Buffer.from('mine'), { draft: true }))).body.id;
    await expect(asApp(owner.companyId, employee.id, (tx) => tx.query(`update attachments set draft = false, comment_id = $1 where id = $2`, [theirComment, draft])))
      .rejects.toThrow(/your own comment or note/);
    const note = (await sales.c.post(`${base}/crm/activities`, { kind: 'note', subject: 'Called Lilian', dealId })).body.id;
    const ownerDraft = (await owner.c.post(`${base}/attachments`, file('deal', dealId, 'brief.txt', Buffer.from('brief'), { draft: true }))).body.id;
    await expect(asApp(owner.companyId, owner.userId, (tx) => tx.query(`update attachments set draft = false, activity_id = $1 where id = $2`, [note, ownerDraft])))
      .rejects.toThrow(/your own comment or note/);
    // Their own comment takes it, as the page does.
    expect((await employee.c.post(`${base}/tasks/${myTask}/comments`, { body: 'Done.', attachmentIds: [draft] })).status).toBe(201);
  });

  it('gives grants to the app role only, with row-level security forced', async () => {
    const { rows } = await pg.query<{ relname: string; force: boolean }>(`select relname, relforcerowsecurity as force from pg_class where relname in ('attachments', 'attachment_blobs')`);
    expect(rows.every((r) => r.force)).toBe(true);
    const { rows: grants } = await pg.query<{ grantee: string; privilege_type: string; table_name: string }>(
      `select grantee, privilege_type, table_name from information_schema.role_table_grants where table_name in ('attachments', 'attachment_blobs') and grantee <> current_user`,
    );
    expect(new Set(grants.map((g) => g.grantee))).toEqual(new Set(['axyon_app']));
    // Read and add only; the one update allowed is column by column on attachments (post, remove).
    expect(new Set(grants.map((g) => g.privilege_type))).toEqual(new Set(['SELECT', 'INSERT']));
    const { rows: cols } = await pg.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.column_privileges where table_name in ('attachments', 'attachment_blobs') and grantee = 'axyon_app' and privilege_type = 'UPDATE'`,
    );
    expect(cols.map((c) => `${c.table_name}.${c.column_name}`).sort()).toEqual(['attachments.activity_id', 'attachments.comment_id', 'attachments.deleted_at', 'attachments.deleted_by', 'attachments.draft',
      // Moving into a folder, and how long it is kept: each guarded (0050; document-store.test.ts).
      'attachments.folder_id', 'attachments.legal_hold', 'attachments.retention_kind', 'attachments.retention_until']);
  });
});
