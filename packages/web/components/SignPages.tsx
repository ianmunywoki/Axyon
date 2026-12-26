'use client';

import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useRef, useState } from 'react';

/** Every page of a document, each drawn as it comes near the screen, so that a long one opens on a small phone. */
export function SignPages({ bytes }: { bytes: Uint8Array }) {
  const [doc, setDoc] = useState<{ pdf: PDFDocumentProxy; shape: number } | 'failed' | null>(null);
  useEffect(() => {
    let stop = false;
    let destroy: (() => Promise<void>) | null = null;
    (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';
        // Draw only: no forms, and pdf.js never runs a PDF's own scripts. It takes the bytes it is given, so it is given a copy.
        const task = pdfjs.getDocument({ data: bytes.slice(), enableXfa: false });
        destroy = () => task.destroy();
        const pdf = await task.promise;
        const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
        if (!stop) setDoc({ pdf, shape: first.height / first.width });
      } catch {
        if (!stop) setDoc('failed');
      }
    })();
    return () => { stop = true; void destroy?.(); };
  }, [bytes]);

  if (doc === 'failed') return <p className="muted">This browser couldn’t show the document. Download it to read it.</p>;
  if (!doc) return <p className="muted" aria-busy>Opening…</p>;
  return (
    <div className="sign-pages">
      {Array.from({ length: doc.pdf.numPages }, (_, i) => <OnePage key={i} pdf={doc.pdf} n={i + 1} shape={doc.shape} />)}
    </div>
  );
}

function OnePage({ pdf, n, shape }: { pdf: PDFDocumentProxy; n: number; shape: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const el = canvas.current!;
    const watch = new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) { setNear(true); watch.disconnect(); } }, { rootMargin: '800px' });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    if (!near) return;
    let stop = false;
    let cancel: (() => void) | null = null;
    (async () => {
      try {
        const page = await pdf.getPage(n);
        const el = canvas.current;
        if (stop || !el) return;
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: ((el.clientWidth || 600) / base.width) * Math.min(2, window.devicePixelRatio || 1) });
        el.width = Math.round(viewport.width);
        el.height = Math.round(viewport.height);
        el.style.aspectRatio = `${el.width} / ${el.height}`;
        const drawing = page.render({ canvas: el, canvasContext: el.getContext('2d')!, viewport });
        cancel = () => drawing.cancel();
        await drawing.promise;
      } catch {
        if (!stop) setFailed(true);
      }
    })();
    return () => { stop = true; cancel?.(); };
  }, [near, pdf, n]);
  return (
    <figure className="sign-page">
      <canvas ref={canvas} role="img" aria-label={`Page ${n} of ${pdf.numPages}`} style={{ aspectRatio: `1 / ${shape}` }} />
      <figcaption className="small muted">{failed ? `Page ${n} couldn’t be shown. Download the document to read it.` : `Page ${n} of ${pdf.numPages}`}</figcaption>
    </figure>
  );
}
