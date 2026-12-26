import { Worker } from 'node:worker_threads';
import { ApiError } from '../errors.js';
import type { DrawInput, DrawnDoc, DrawOutput } from '../pdf-worker.js';
import { MAX_FILE_BYTES } from './attachments.js';

// Starts the PDF writer (pdf-worker.ts) in a thread of its own, so that a huge document can't hold up
// anyone else's request, and stops it when it takes too long, too much memory, or grows too big. Companies
// take turns at it: one document at a time each, and so much drawing a minute each.

/** Most pages one document may have. */
export const PDF_MAX_PAGES = 100;
/** How long one document may take to draw. An ordinary one takes about half a second. */
export const PDF_TIME_MS = 15_000;
/** Memory for one drawing, in MB: the heap and the bytes outside it (pictures, the file itself) together. */
export const PDF_MEMORY_MB = 256;
/** Drawn at the same time on this server: never two for one company. */
export const PDF_AT_ONCE = 2;
/** How many of one company's may wait, and of everyone's together. */
export const PDF_WAITING_EACH = 3;
export const PDF_WAITING = 30;
/** How long one waits for its turn. */
export const PDF_WAIT_MS = 20_000;
/** Drawing one company may use in any minute, of the two a server has, while another company needs the writer. */
export const PDF_SHARE_MS = 30_000;

const tooLong = () => new ApiError(422, 'DOCUMENT_TOO_LONG', `This document is too long to make in one piece. Keep it under ${PDF_MAX_PAGES} pages.`);
const busy = () => new ApiError(503, 'BUSY', 'Many documents are being made just now. Try again in a minute.');

/**
 * Whose turn it is. Each company has a line of its own. The next place goes to the company that has drawn
 * the least in the last minute, and between equals to the one that has waited longest: whoever sends one
 * short document goes ahead of those on their second long one (reviews of 6e5988d, M3, and 4018f35, N2).
 */
export function drawingTurns(limits = { atOnce: PDF_AT_ONCE, each: PDF_WAITING_EACH, all: PDF_WAITING, waitMs: PDF_WAIT_MS, shareMs: PDF_SHARE_MS }, now: () => number = () => performance.now()) {
  const drawing = new Set<string>();
  // In the order they are served: a company goes to the back once it has had a turn.
  const lines = new Map<string, (() => void)[]>();
  const used = new Map<string, { at: number; ms: number }[]>();
  let waiting = 0;
  const spent = (company: string) => {
    const recent = (used.get(company) ?? []).filter((u) => now() - u.at < 60_000);
    if (recent.length) used.set(company, recent); else used.delete(company);
    return recent.reduce((n, u) => n + u.ms, 0);
  };
  const next = () => {
    while (drawing.size < limits.atOnce) {
      let company: string | null = null;
      let least = Infinity;
      for (const c of lines.keys()) {
        const ms = drawing.has(c) ? Infinity : spent(c);
        if (ms < least) [company, least] = [c, ms];
      }
      if (company === null) return;
      const line = lines.get(company)!;
      const go = line.shift()!;
      lines.delete(company);
      if (line.length) lines.set(company, line);
      waiting -= 1;
      drawing.add(company);
      go();
    }
  };
  return async function inTurn<T>(company: string, work: () => Promise<T>): Promise<T> {
    // Forget companies that have drawn nothing for a minute, now and then.
    if (used.size > 1000) for (const c of [...used.keys()]) spent(c);
    // Only while somebody else is drawing or waiting: a server with nothing else to draw turns nobody away.
    if (spent(company) >= limits.shareMs && [...drawing, ...lines.keys()].some((c) => c !== company)) throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Your company has made a lot of long documents in the last minute. Wait a minute and try again.');
    if (drawing.size < limits.atOnce && !drawing.has(company) && !lines.has(company)) drawing.add(company);
    else {
      const line = lines.get(company) ?? [];
      if (line.length >= limits.each || waiting >= limits.all) throw busy();
      await new Promise<void>((resolve, reject) => {
        const go = () => { clearTimeout(clock); resolve(); };
        const clock = setTimeout(() => {
          line.splice(line.indexOf(go), 1);
          if (!line.length) lines.delete(company);
          waiting -= 1;
          reject(busy());
        }, limits.waitMs);
        line.push(go);
        lines.set(company, line);
        waiting += 1;
      });
    }
    const from = now();
    try {
      return await work();
    } finally {
      used.set(company, [...(used.get(company) ?? []), { at: now(), ms: now() - from }]);
      drawing.delete(company);
      next();
    }
  };
}
const inTurn = drawingTurns();

/** The writer beside this file: compiled in production, straight from source in the tests. */
const SOURCE = import.meta.url.endsWith('.ts');
const WORKER = new URL(SOURCE ? '../pdf-worker.ts' : '../pdf-worker.js', import.meta.url);

/** Draw a document for a company. The same document and pictures give the same bytes. */
export async function drawPdf(companyId: string, doc: DrawnDoc, pictures: Pick<DrawInput, 'logo' | 'letterhead'>, limits: { ms?: number; pages?: number; mb?: number; bytes?: number } = {}): Promise<{ pdf: Buffer; pages: number }> {
  return inTurn(companyId, async () => {
    const mb = limits.mb ?? PDF_MEMORY_MB;
    const out = await new Promise<DrawOutput>((resolve, reject) => {
      const input: DrawInput = { doc, ...pictures, maxPages: limits.pages ?? PDF_MAX_PAGES, maxBytes: limits.bytes ?? MAX_FILE_BYTES };
      const worker = new Worker(WORKER, {
        workerData: { axyonDraw: input },
        // Nothing of the server's settings or secrets reaches the thread.
        env: {},
        execArgv: SOURCE ? ['--disable-warning=ExperimentalWarning'] : [],
        resourceLimits: { maxOldGenerationSizeMb: mb },
      });
      let watch: NodeJS.Timeout;
      const stop = (settle: () => void) => { clearTimeout(clock); clearInterval(watch); settle(); void worker.terminate(); };
      const clock = setTimeout(() => stop(() => reject(tooLong())), limits.ms ?? PDF_TIME_MS);
      // The limit above counts the heap alone. Pictures and the file itself are outside it, so they are
      // counted from here, whatever the thread is busy with, and the thread is stopped past the limit.
      watch = setInterval(() => {
        // (Node 22.16 and later. The container runs 26.)
        worker.getHeapStatistics?.().then((h) => {
          if (h.used_heap_size + h.external_memory > mb * 1024 * 1024) stop(() => reject(tooLong()));
        }, () => undefined);
      }, 50);
      worker.once('message', (m: DrawOutput) => stop(() => resolve(m)));
      worker.once('error', (err) => stop(() => reject((err as { code?: string }).code === 'ERR_WORKER_OUT_OF_MEMORY' ? tooLong() : err)));
      worker.once('exit', () => stop(() => reject(new Error('The PDF writer stopped without an answer'))));
    });
    if (out.ok) return { pdf: Buffer.from(out.pdf.buffer, out.pdf.byteOffset, out.pdf.byteLength), pages: out.pages };
    if (out.reason === 'too_long') throw tooLong();
    if (out.reason === 'too_big') throw new ApiError(422, 'DOCUMENT_TOO_LARGE', 'The PDF would be over 10 MB. If your letterhead is a large picture, save a smaller one under Settings › Letterhead. Otherwise split the document into two.');
    if (out.reason === 'letterhead') throw new ApiError(422, 'LETTERHEAD_NOT_USABLE', 'Your letterhead’s picture can’t be put in a PDF. Upload it again under Settings › Letterhead.');
    throw new ApiError(422, 'LETTERS_NOT_SUPPORTED', `The PDF can’t show these letters yet: ${out.letters.join(' ')}. It covers Latin, Greek and Cyrillic writing, Kiswahili and Kenya’s other languages included. Change them in the template or the record.`);
  });
}
