import { Worker } from 'node:worker_threads';
import { ApiError } from '../errors.js';
import type { DrawInput, DrawnDoc, DrawOutput } from '../pdf-worker.js';

// Starts the PDF writer (pdf-worker.ts) in a thread of its own, so that a huge document can't hold up
// anyone else's request, and stops it when it takes too long or too much memory.

/** Most pages one document may have. */
export const PDF_MAX_PAGES = 100;
/** How long one document may take to draw. An ordinary one takes about half a second. */
export const PDF_TIME_MS = 15_000;
/** Memory for the drawing thread, in MB. */
export const PDF_MEMORY_MB = 256;
/** Drawn at the same time on this server, and how many may wait their turn. */
export const PDF_AT_ONCE = 2;
export const PDF_WAITING = 10;

const tooLong = () => new ApiError(422, 'DOCUMENT_TOO_LONG', `This document is too long to make in one piece. Keep it under ${PDF_MAX_PAGES} pages.`);

let running = 0;
const waiting: (() => void)[] = [];
async function turn(): Promise<void> {
  if (running < PDF_AT_ONCE) { running += 1; return; }
  if (waiting.length >= PDF_WAITING) throw new ApiError(503, 'BUSY', 'Many documents are being made just now. Try again in a minute.');
  // Whoever finishes hands over their place, so the count stays as it is.
  await new Promise<void>((resolve) => waiting.push(resolve));
}
function done(): void {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}

/** The writer beside this file: compiled in production, straight from source in the tests. */
const SOURCE = import.meta.url.endsWith('.ts');
const WORKER = new URL(SOURCE ? '../pdf-worker.ts' : '../pdf-worker.js', import.meta.url);

/** Draw a document. The same document and pictures give the same bytes. */
export async function drawPdf(doc: DrawnDoc, pictures: Pick<DrawInput, 'logo' | 'letterhead'>, limits: { ms?: number; pages?: number; mb?: number } = {}): Promise<{ pdf: Buffer; pages: number }> {
  await turn();
  try {
    const out = await new Promise<DrawOutput>((resolve, reject) => {
      const input: DrawInput = { doc, ...pictures, maxPages: limits.pages ?? PDF_MAX_PAGES };
      const worker = new Worker(WORKER, {
        workerData: { axyonDraw: input },
        // Nothing of the server's settings or secrets reaches the thread.
        env: {},
        execArgv: SOURCE ? ['--disable-warning=ExperimentalWarning'] : [],
        resourceLimits: { maxOldGenerationSizeMb: limits.mb ?? PDF_MEMORY_MB },
      });
      const clock = setTimeout(() => { reject(tooLong()); void worker.terminate(); }, limits.ms ?? PDF_TIME_MS);
      worker.once('message', (m: DrawOutput) => { resolve(m); void worker.terminate(); });
      worker.once('error', (err) => reject((err as { code?: string }).code === 'ERR_WORKER_OUT_OF_MEMORY' ? tooLong() : err));
      worker.once('exit', () => { clearTimeout(clock); reject(new Error('The PDF writer stopped without an answer')); });
    });
    if (out.ok) return { pdf: Buffer.from(out.pdf), pages: out.pages };
    if (out.reason === 'too_long') throw tooLong();
    if (out.reason === 'letterhead') throw new ApiError(422, 'LETTERHEAD_NOT_USABLE', 'Your letterhead’s picture can’t be put in a PDF. Upload it again under Settings › Letterhead.');
    throw new ApiError(422, 'LETTERS_NOT_SUPPORTED', `The PDF can’t show these letters yet: ${out.letters.join(' ')}. It covers Latin, Greek and Cyrillic writing, Kiswahili and Kenya’s other languages included. Change them in the template or the record.`);
  } finally {
    done();
  }
}
