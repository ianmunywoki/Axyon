'use client';

import { ChevronLeft, ChevronRight, Download, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import '@/app/attachments.css';
import { fileUrl, formatSize, type Attachment } from '@/lib/attachments';

/** How many pages of a PDF the viewer draws. The rest is a download away. */
const PDF_PAGES = 20;

/**
 * Axyon's own viewer for pictures and PDFs. Left and right arrows move between the files given;
 * Escape closes it and focus returns to what opened it. PDFs are drawn here by pdf.js (no scripts, no
 * forms), never by a browser plug-in, so the file itself always downloads with a strict policy.
 */
export function FileViewer({ companyId, files, index, onIndex, onClose }: {
  companyId: string;
  files: Attachment[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const opener = useRef<Element | null>(null);
  const file = files[index];
  const many = files.length > 1;

  useEffect(() => {
    opener.current = document.activeElement;
    if (ref.current && !ref.current.open) ref.current.showModal();
    closeBtn.current?.focus();
    return () => {
      const el = opener.current;
      if (el instanceof HTMLElement && el.isConnected) el.focus({ preventScroll: true });
    };
  }, []);

  if (!file) return null;
  const go = (step: number) => onIndex((index + step + files.length) % files.length);

  return (
    <dialog
      ref={ref}
      className="file-viewer"
      aria-label={`${file.name}${many ? `, ${index + 1} of ${files.length}` : ''}`}
      onClose={onClose}
      onKeyDown={(e) => {
        if (!many) return;
        if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
        if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
      }}
      onClick={(e) => { if (e.target === e.currentTarget) ref.current?.close(); }}
    >
      <div className="file-viewer-bar">
        <span className="file-viewer-title">
          <b title={file.name}>{file.name}</b>
          <span className="muted">{many ? `${index + 1} of ${files.length} · ` : ''}{formatSize(file.size)} · added by {file.addedBy.name}</span>
        </span>
        <a className="btn btn-sm" href={fileUrl(companyId, file.id)} download={file.name}><Download size={15} aria-hidden /> Download</a>
        <button ref={closeBtn} type="button" className="btn btn-sm btn-icon" onClick={() => ref.current?.close()} aria-label="Close (Esc)"><X size={16} aria-hidden /></button>
      </div>
      <div className="file-viewer-stage">
        {many && <button type="button" className="file-viewer-step prev" onClick={() => go(-1)} aria-label="Previous file (left arrow)"><ChevronLeft size={22} aria-hidden /></button>}
        {file.kind === 'image'
          ? <img key={file.id} className="file-viewer-img" src={fileUrl(companyId, file.id, true)} alt={file.name} />
          : <PdfPages key={file.id} name={file.id} load={async () => {
            const res = await fetch(fileUrl(companyId, file.id, true), { credentials: 'same-origin', cache: 'no-store' });
            if (!res.ok) throw new Error('not loaded');
            return new Uint8Array(await res.arrayBuffer());
          }} />}
        {many && <button type="button" className="file-viewer-step next" onClick={() => go(1)} aria-label="Next file (right arrow)"><ChevronRight size={22} aria-hidden /></button>}
      </div>
    </dialog>
  );
}

/** A PDF's first pages, drawn to fit the width they are given. `name` says which PDF: another name draws it again. */
export function PdfPages({ name, load }: { name: string; load: () => Promise<Uint8Array> }) {
  const box = useRef<HTMLDivElement>(null);
  const read = useRef(load);
  read.current = load;
  const [state, setState] = useState<{ status: 'loading' | 'ready' | 'failed'; pages: number }>({ status: 'loading', pages: 0 });

  useEffect(() => {
    let stop = false;
    let destroy: (() => Promise<void>) | null = null;
    (async () => {
      try {
        const data = await read.current();
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';
        // Draw only: no forms, and pdf.js never runs a PDF's own scripts.
        const task = pdfjs.getDocument({ data, enableXfa: false });
        destroy = () => task.destroy();
        const doc = await task.promise;
        const el = box.current;
        if (stop || !el) return;
        const width = Math.min(el.clientWidth || 800, 900);
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        const count = Math.min(doc.numPages, PDF_PAGES);
        for (let n = 1; n <= count && !stop; n++) {
          const page = await doc.getPage(n);
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: (width / base.width) * ratio });
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          canvas.style.width = `${Math.round(viewport.width / ratio)}px`;
          canvas.setAttribute('role', 'img');
          canvas.setAttribute('aria-label', `Page ${n} of ${doc.numPages}`);
          const ctx = canvas.getContext('2d')!;
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvas, canvasContext: ctx, viewport }).promise;
          if (stop) return;
          el.appendChild(canvas);
          setState({ status: 'ready', pages: doc.numPages });
        }
      } catch {
        if (!stop) setState({ status: 'failed', pages: 0 });
      }
    })();
    return () => {
      stop = true;
      void destroy?.();
    };
  }, [name]);

  return (
    <div className="file-viewer-pdf">
      <div ref={box} className="file-viewer-pages" />
      {state.status === 'loading' && <p className="muted">Opening…</p>}
      {state.status === 'failed' && <p className="muted">This PDF couldn’t be shown here. Use Download to open it.</p>}
      {state.status === 'ready' && state.pages > PDF_PAGES && <p className="small muted">Showing the first {PDF_PAGES} of {state.pages} pages. Download it to see the rest.</p>}
    </div>
  );
}
