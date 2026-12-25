'use client';

import { File as FileGeneric, FileImage, FileSpreadsheet, FileText, LoaderCircle, Mail, Paperclip, Presentation, X, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import '@/app/attachments.css';
import { api, ApiError } from '@/lib/api';
import {
  ACCEPT, fileUrl, formatSize, KIND_LABEL, MAX_PER_POST, prepareFile, problemText, uploadFile, viewable,
  type Attachment, type FileKind, type ParentType, type UploadHandle,
} from '@/lib/attachments';

// The pieces every page uses for files: the drop zone around a comment or note box, the file button,
// the files waiting to be posted (with progress and a clear reason when one can't be added), and the
// posted files shown as thumbnails and chips. Motion only for the drop highlight and the progress bar.

const ICON: Record<FileKind, LucideIcon> = {
  image: FileImage, pdf: FileText, word: FileText, excel: FileSpreadsheet, powerpoint: Presentation, csv: FileSpreadsheet, text: FileGeneric, email: Mail,
};

export function FileIcon({ kind, size = 18 }: { kind: FileKind; size?: number }) {
  const Icon = ICON[kind] ?? FileGeneric;
  return <Icon size={size} strokeWidth={1.6} aria-hidden className={`file-icon file-icon-${kind}`} />;
}

// ------------------------------------------------------------- drafts

export interface DraftItem {
  key: string;
  name: string;
  size: number | null;
  kind: FileKind | null;
  /** A local picture of an image being added, until the page is left. */
  preview: string | null;
  state: 'preparing' | 'uploading' | 'done' | 'failed';
  progress: number;
  error: string | null;
  /** The file's id once the server has it. */
  id: string | null;
}

/**
 * Files added to one record: as drafts for a comment or note (posted with it), or straight onto the
 * record. Each is prepared and sent at once, with its own progress and its own error.
 */
export function useFileUploads(companyId: string, target: { on: ParentType; id: string; folderId?: string | null }, opts: { draft: boolean; existing?: Attachment[]; limit?: number; onUploaded?: (a: Attachment) => void }) {
  const [items, setItems] = useState<DraftItem[]>([]);
  const [announce, setAnnounce] = useState('');
  // The list as it is now, so adding and removing never run their work inside a state update.
  const current = useRef<DraftItem[]>([]);
  const handles = useRef(new Map<string, UploadHandle>());
  const seq = useRef(0);
  const limit = opts.limit ?? (opts.draft ? MAX_PER_POST : 20);
  const onUploaded = useRef(opts.onUploaded);
  onUploaded.current = opts.onUploaded;

  const update = useCallback((fn: (cur: DraftItem[]) => DraftItem[]) => {
    current.current = fn(current.current);
    setItems(current.current);
  }, []);
  const patch = useCallback((key: string, p: Partial<DraftItem>) => update((cur) => cur.map((i) => (i.key === key ? { ...i, ...p } : i))), [update]);
  const dropPreview = (i: DraftItem) => {
    if (i.preview?.startsWith('blob:')) URL.revokeObjectURL(i.preview);
  };

  // Drafts already on the server (added before the page was reloaded) come back into the box.
  const existingKey = (opts.existing ?? []).map((a) => a.id).join();
  useEffect(() => {
    if (!opts.draft || !opts.existing?.length) return;
    const have = new Set(current.current.map((i) => i.id));
    const back = opts.existing.filter((a) => !have.has(a.id)).map((a): DraftItem => ({
      key: `s-${a.id}`, name: a.name, size: a.size, kind: a.kind, preview: a.kind === 'image' ? fileUrl(companyId, a.id, true) : null,
      state: 'done', progress: 1, error: null, id: a.id,
    }));
    if (back.length) update((cur) => [...cur, ...back]);
  }, [existingKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    for (const h of handles.current.values()) h.abort();
    for (const i of current.current) dropPreview(i);
  }, []);

  async function send(key: string, file: File, pasted: boolean) {
    try {
      const ready = await prepareFile(file, pasted);
      if (!current.current.some((i) => i.key === key)) return; // taken out while preparing
      const preview = ready.kind === 'image' ? URL.createObjectURL(ready.blob) : null;
      patch(key, { name: ready.name, size: ready.blob.size, kind: ready.kind, preview, state: 'uploading' });
      const handle = uploadFile(companyId, { ...target, draft: opts.draft }, ready, (share) => patch(key, { progress: share }));
      handles.current.set(key, handle);
      const a = await handle.done;
      handles.current.delete(key);
      if (!current.current.some((i) => i.key === key)) {
        // Taken out just as it finished: don't leave it waiting on the server.
        if (opts.draft) void api(`/v1/companies/${companyId}/attachments/${a.id}`, { method: 'DELETE' }).catch(() => undefined);
        return;
      }
      patch(key, { state: 'done', progress: 1, id: a.id, name: a.name, size: a.size, kind: a.kind });
      setAnnounce(`${a.name} added.`);
      onUploaded.current?.(a);
    } catch (err) {
      handles.current.delete(key);
      if (err instanceof ApiError && err.code === 'ABORTED') return;
      const why = problemText(err);
      patch(key, { state: 'failed', error: why });
      setAnnounce(`${pasted ? 'The pasted picture' : file.name} couldn’t be added. ${why}`);
    }
  }

  const add = (files: File[], pasted = false) => {
    const live = current.current.filter((i) => i.state !== 'failed').length;
    const fresh: DraftItem[] = [];
    const start: [string, File][] = [];
    files.forEach((file, n) => {
      const key = `l-${++seq.current}`;
      const name = pasted ? 'Pasted picture' : file.name || 'File';
      if (live + n >= limit) {
        fresh.push({ key, name, size: file.size, kind: null, preview: null, state: 'failed', progress: 0, error: `Up to ${limit} files at a time.`, id: null });
        return;
      }
      fresh.push({ key, name, size: file.size, kind: null, preview: null, state: 'preparing', progress: 0, error: null, id: null });
      start.push([key, file]);
    });
    update((cur) => [...cur, ...fresh]);
    for (const [key, file] of start) void send(key, file, pasted);
  };

  /** Take a file out before posting: stops its upload, or removes the draft from the server. */
  const remove = (key: string) => {
    const item = current.current.find((i) => i.key === key);
    if (!item) return;
    handles.current.get(key)?.abort();
    handles.current.delete(key);
    dropPreview(item);
    if (item.id && opts.draft) void api(`/v1/companies/${companyId}/attachments/${item.id}`, { method: 'DELETE' }).catch(() => undefined);
    update((cur) => cur.filter((i) => i.key !== key));
    setAnnounce(`${item.name} taken out.`);
  };

  /** After posting: the box starts empty again. */
  const clear = () => {
    for (const i of current.current) dropPreview(i);
    update(() => []);
  };

  /** Clear the finished ones (straight uploads, once the list shows them). */
  const settle = () => {
    for (const i of current.current) if (i.state === 'done') dropPreview(i);
    update((cur) => cur.filter((i) => i.state !== 'done'));
  };

  const ids = items.filter((i) => i.state === 'done' && i.id).map((i) => i.id!);
  const busy = items.some((i) => i.state === 'preparing' || i.state === 'uploading');
  return { items, add, remove, clear, settle, ids, busy, announce };
}

export type FileUploads = ReturnType<typeof useFileUploads>;

// --------------------------------------------------------- drop zone

/** True when what is dragged holds files (not text being moved inside the page). */
const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

/**
 * Wraps a comment or note box: drop files onto it, or paste a screenshot into it. Text pasted with a
 * picture (as from Word) stays text. Lit only while files are dragged over it.
 */
export function AttachZone({ onFiles, disabled, children, label = 'Drop files to add them' }: {
  onFiles: (files: File[], pasted?: boolean) => void;
  disabled?: boolean;
  children: React.ReactNode;
  label?: string;
}) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  // A file dropped just outside the box would otherwise open in the tab, leaving the page.
  useEffect(() => {
    if (disabled) return;
    const guard = (e: DragEvent) => {
      if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
    };
  }, [disabled]);
  if (disabled) return <>{children}</>;
  return (
    <div
      className="attach-zone"
      data-over={over || undefined}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current += 1;
        setOver(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current = 0;
        setOver(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length) onFiles(files);
      }}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData?.files ?? []);
        if (!files.length || e.clipboardData.getData('text/plain')) return;
        e.preventDefault();
        onFiles(files, true);
      }}
    >
      {children}
      <div className="attach-zone-hint" aria-hidden>{label}</div>
    </div>
  );
}

/** "Add files": a real button that opens the file picker. */
export function AttachButton({ onFiles, label = 'Add files', disabled, compact }: { onFiles: (files: File[]) => void; label?: string; disabled?: boolean; compact?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className={`btn btn-sm${compact ? ' btn-ghost' : ''}`} disabled={disabled} onClick={() => input.current?.click()} title="Pictures, PDFs, Word, Excel, PowerPoint, CSV, text and emails, up to 10 MB each">
        <Paperclip size={15} aria-hidden /> {label}
      </button>
      <input
        ref={input}
        type="file"
        multiple
        accept={ACCEPT}
        hidden
        tabIndex={-1}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
}

/** The files waiting to be posted, or being added: progress, a reason when one fails, and a way to take each out. */
export function UploadList({ uploads, hideDone }: { uploads: FileUploads; hideDone?: boolean }) {
  const id = useId();
  const items = hideDone ? uploads.items.filter((i) => i.state !== 'done') : uploads.items;
  return (
    <>
      {items.length > 0 && (
        <ul className="upload-list" aria-label="Files to add">
          {items.map((i) => (
            <li key={i.key} className="upload-item" data-state={i.state}>
              <span className="upload-thumb" aria-hidden>
                {i.preview ? <img src={i.preview} alt="" /> : i.state === 'preparing' ? <LoaderCircle size={16} className="spin" /> : <FileIcon kind={i.kind ?? 'text'} size={16} />}
              </span>
              <span className="upload-body">
                <span className="upload-name" title={i.name}>{i.name}</span>
                {i.state === 'failed' ? (
                  <span className="upload-error" id={`${id}-${i.key}`}>{i.error}</span>
                ) : (
                  <span className="upload-meta">
                    {i.state === 'preparing' ? 'Preparing…' : i.state === 'uploading' ? `Adding… ${Math.round(i.progress * 100)}%` : i.size !== null ? formatSize(i.size) : ''}
                  </span>
                )}
                {(i.state === 'uploading' || i.state === 'preparing') && (
                  <span className="upload-bar" role="progressbar" aria-label={`Adding ${i.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(i.progress * 100)}>
                    <span style={{ transform: `scaleX(${i.state === 'preparing' ? 0.04 : Math.max(0.04, i.progress)})` }} />
                  </span>
                )}
              </span>
              <button type="button" className="upload-remove" onClick={() => uploads.remove(i.key)} aria-label={i.state === 'failed' ? `Dismiss ${i.name}` : `Take out ${i.name}`}>
                <X size={14} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      <span className="sr-only" role="status" aria-live="polite">{uploads.announce}</span>
    </>
  );
}

// ------------------------------------------------------------ posted

/**
 * Posted files: pictures as thumbnails, everything else as a chip. A picture or PDF opens in Axyon's
 * viewer; other files download.
 */
export function FileChips({ companyId, files, onOpen }: { companyId: string; files: Attachment[]; onOpen: (file: Attachment) => void }) {
  if (!files.length) return null;
  const pictures = files.filter((f) => f.kind === 'image');
  const others = files.filter((f) => f.kind !== 'image');
  return (
    <div className="file-chips">
      {pictures.length > 0 && (
        <div className="file-thumbs">
          {pictures.map((f) => (
            <button key={f.id} type="button" className="file-thumb" onClick={() => onOpen(f)} aria-label={`Open picture ${f.name}`} title={f.name}>
              <img src={fileUrl(companyId, f.id, true)} alt="" loading="lazy" decoding="async" width={f.width ?? undefined} height={f.height ?? undefined} />
            </button>
          ))}
        </div>
      )}
      {others.map((f) =>
        viewable(f) ? (
          <button key={f.id} type="button" className="file-chip" onClick={() => onOpen(f)} title={`${f.name} · ${formatSize(f.size)}`}>
            <FileIcon kind={f.kind} size={16} />
            <span className="file-chip-name">{f.name}</span>
            <span className="file-chip-size">{formatSize(f.size)}</span>
          </button>
        ) : (
          <a key={f.id} className="file-chip" href={fileUrl(companyId, f.id)} download={f.name} title={`Download ${f.name} · ${formatSize(f.size)}`}>
            <FileIcon kind={f.kind} size={16} />
            <span className="file-chip-name">{f.name}</span>
            <span className="file-chip-size">{KIND_LABEL[f.kind]} · {formatSize(f.size)}</span>
          </a>
        ),
      )}
    </div>
  );
}
