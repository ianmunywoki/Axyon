'use client';

/**
 * Turn whatever the company uploads (a PDF from Word, or an image) into clean A4 page images,
 * here in the browser. The server then only ever receives a JPEG it made no assumptions about:
 * it never opens a PDF, and re-drawing on a canvas drops any metadata or hidden data in the file.
 */

export const A4_PX = { width: 1240, height: 1754 }; // A4 at 150 dpi
const MAX_FILE = 20 * 1024 * 1024;

export interface PageImages {
  first: string;
  next: string | null;
  /** True when the file was not A4-shaped and was placed on an A4 page. */
  refitted: boolean;
  pages: number;
}

function toJpeg(canvas: HTMLCanvasElement): string {
  return canvas.toDataURL('image/jpeg', 0.9);
}

function a4Canvas(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = A4_PX.width;
  canvas.height = A4_PX.height;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return { canvas, ctx };
}

/** Draw a source onto an A4 page: filled exactly when it is A4-shaped, otherwise fitted inside. */
function placeOnA4(src: CanvasImageSource, w: number, h: number): { data: string; refitted: boolean } {
  const { canvas, ctx } = a4Canvas();
  const a4 = A4_PX.height / A4_PX.width;
  const ratio = h / w;
  const refitted = Math.abs(ratio - a4) / a4 > 0.03;
  if (!refitted) {
    ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
  } else {
    const scale = Math.min(canvas.width / w, canvas.height / h);
    const dw = w * scale;
    const dh = h * scale;
    ctx.drawImage(src, (canvas.width - dw) / 2, 0, dw, dh);
  }
  return { data: toJpeg(canvas), refitted };
}

async function fromPdf(file: File): Promise<PageImages> {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';
  // No forms, no scripts: pdf.js draws the page and nothing else.
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), enableXfa: false });
  const doc = await task.promise;
  try {
    const render = async (n: number) => {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: A4_PX.width / base.width });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport }).promise;
      return placeOnA4(canvas, canvas.width, canvas.height);
    };
    const first = await render(1);
    const second = doc.numPages > 1 ? await render(2) : null;
    return { first: first.data, next: second?.data ?? null, refitted: first.refitted, pages: doc.numPages };
  } finally {
    await task.destroy();
  }
}

async function fromImage(file: File): Promise<PageImages> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    if (img.naturalWidth > 12000 || img.naturalHeight > 17000) throw new Error('That image is too large. Export it at 150 to 300 dpi.');
    const placed = placeOnA4(img, img.naturalWidth, img.naturalHeight);
    return { first: placed.data, next: null, refitted: placed.refitted, pages: 1 };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function letterheadFromFile(file: File): Promise<PageImages> {
  if (file.size > MAX_FILE) throw new Error('That file is over 20 MB. Save your letterhead from Word as a PDF, or export a smaller image.');
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  const isPdf = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46; // %PDF
  if (isPdf) return fromPdf(file);
  if (['image/png', 'image/jpeg'].includes(file.type)) return fromImage(file);
  throw new Error('Upload your letterhead as a PDF (in Word: File › Save As › PDF), or as a PNG or JPEG.');
}
