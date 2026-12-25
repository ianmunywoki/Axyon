'use client';

import { ApiError } from './api';
import { endSession, endsSession } from './session';

/**
 * Files on tasks and their comments, on projects, on leads, deals and their notes, and on clients,
 * invoices, quotes, bills and suppliers, on requests and their messages, and in the library. Pictures are
 * redrawn here in the browser before upload, as the other picture uploads are: only plain pixels reach
 * the server, without the photo's location or anything hidden in the file. The server decides what
 * every file is from its bytes; the checks here only give a quicker, friendlier answer.
 */

export type FileKind = 'image' | 'pdf' | 'word' | 'excel' | 'powerpoint' | 'csv' | 'text' | 'email';
export type ParentType = 'project' | 'task' | 'lead' | 'deal' | 'client' | 'invoice' | 'quote' | 'bill' | 'supplier' | 'ticket' | 'ticket_message' | 'library';

export type From =
  | { type: 'comment'; id: string; taskId: string; label: string | null; detail: string | null }
  | { type: 'task'; id: string; taskId: string; label: string | null }
  | { type: 'activity'; id: string; leadId: string | null; dealId: string | null; label: string | null; on: string | null }
  | { type: 'deal'; id: string; label: string | null }
  | { type: 'lead'; id: string; label: string | null }
  | { type: 'ticket'; id: string; label: string | null }
  | { type: 'ticket_message'; id: string; ticketId: string | null; label: string | null; staffOnly: boolean }
  | { type: 'library'; id: null; label: null }
  | { type: 'project' | 'client' | 'invoice' | 'quote' | 'bill' | 'supplier'; id: string; label: string | null };

export interface Attachment {
  id: string;
  name: string;
  kind: FileKind;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  draft: boolean;
  commentId: string | null;
  activityId: string | null;
  addedBy: { id: string; name: string };
  addedAt: string;
  from: From;
  canRemove: boolean;
  /** Take this version back (24 hours), or take it out as a mistake (the owner): its contents go for good. */
  canTakeBack: boolean;
  canErase: boolean;
  /** Which version this is (the newest, in a list), and how many there are. */
  version: number;
  versions: number;
  folderId: string | null;
  keep: Keep;
  direct: boolean;
  canMove: boolean;
  canSeeOpens: boolean;
}

export type KeepKind = 'contract' | 'signed' | 'tax_record' | 'hr' | 'general';
/** What a file is kept as, until when, and whether it must stay for now. */
export interface Keep { kind: KeepKind; until: string | null; hold: boolean; kept: boolean }
export interface FileFolder { id: string; name: string; parentId: string | null; canEdit: boolean }

/** A file added by mistake and taken out: what stays of it. */
export interface Erased {
  id: string;
  how: 'taken_back' | 'mistake';
  /** Null where the name had to go too. */
  name: string | null;
  size: number;
  sha256: string;
  version: number;
  keptAs: KeepKind;
  reason: string | null;
  /** Who had the name removed, when and why. */
  nameRemoved: { by: string; at: string; reason: string } | null;
  addedBy: string;
  addedAt: string;
  removedBy: string;
  removedAt: string;
}

export interface AttachmentList {
  files: Attachment[];
  erased: Erased[];
  /** Your own files waiting for a comment or note on this record. */
  drafts: Attachment[];
  canAdd: boolean;
  folders: FileFolder[];
  canAddFolder: boolean;
  /** On invoices and bills: how many years a file added here must stay. */
  keptYears: number | null;
  maxBytes: number;
  maxPerPost: number;
}

export interface FoundFile { id: string; name: string; kind: FileKind; size: number; addedAt: string; from: From }

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PER_POST = 5;
/** The longest side a picture is redrawn at. */
const MAX_SIDE = 4000;

export const KIND_LABEL: Record<FileKind, string> = {
  image: 'Picture', pdf: 'PDF', word: 'Word', excel: 'Excel', powerpoint: 'PowerPoint', csv: 'CSV', text: 'Text', email: 'Email',
};

/** What the file picker offers. The server checks every file's bytes whatever is picked. */
export const ACCEPT = [
  '.png', '.jpg', '.jpeg', '.webp', '.heic', '.heif', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.txt', '.eml', '.msg',
  'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif',
].join(',');

const EXT_KIND: Record<string, FileKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', heic: 'image', heif: 'image', pdf: 'pdf', doc: 'word', docx: 'word',
  xls: 'excel', xlsx: 'excel', ppt: 'powerpoint', pptx: 'powerpoint', csv: 'csv', txt: 'text', eml: 'email', msg: 'email',
};

export const fileUrl = (companyId: string, id: string, inline = false) =>
  `/v1/companies/${companyId}/attachments/${encodeURIComponent(id)}/file${inline ? '?inline=1' : ''}`;

/** Shown in Axyon's own viewer: pictures and PDFs. Everything else downloads. */
export const viewable = (f: Pick<Attachment, 'kind'>) => f.kind === 'image' || f.kind === 'pdf';

export function formatSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} bytes`;
  if (bytes < 1000 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Where a file came from, in a few words, and the page it belongs to. */
export function fromText(f: From): string {
  switch (f.type) {
    case 'comment': return `Comment on ${f.label ?? 'a task'}`;
    case 'task': return f.label ?? 'A task';
    case 'activity': return f.label ? `Note: ${f.label}` : 'A note';
    case 'deal': return f.label ?? 'The deal';
    case 'lead': return f.label ?? 'The lead';
    case 'project': return f.label ?? 'The project';
    case 'client': return f.label ?? 'The client';
    case 'invoice': return f.label ? `Invoice ${f.label}` : 'The invoice';
    case 'quote': return f.label ? `Quote ${f.label}` : 'The quote';
    case 'bill': return f.label ? `Bill ${f.label}` : 'The bill';
    case 'supplier': return f.label ?? 'The supplier';
    case 'library': return 'Library';
    case 'ticket': return f.label ? `Request ${f.label}` : 'The request';
    case 'ticket_message': return `${f.staffOnly ? 'Staff note on' : 'Message on'} ${f.label ?? 'a request'}`;
  }
}

export function fromHref(companyId: string, f: From): string | null {
  const c = `/c/${companyId}`;
  switch (f.type) {
    case 'comment': return `${c}/tasks/${f.taskId}#comment-${f.id}`;
    case 'task': return `${c}/tasks/${f.taskId}`;
    case 'activity': return f.dealId ? `${c}/pipeline/deals/${f.dealId}` : f.leadId ? `${c}/pipeline/leads/${f.leadId}` : null;
    case 'deal': return `${c}/pipeline/deals/${f.id}`;
    case 'lead': return `${c}/pipeline/leads/${f.id}`;
    case 'project': return `${c}/projects/${f.id}`;
    case 'client': return `${c}/clients/${f.id}`;
    case 'invoice': return `${c}/invoices/${f.id}`;
    case 'quote': return `${c}/quotes/${f.id}`;
    case 'bill': return `${c}/spend/bills/${f.id}`;
    case 'supplier': return `${c}/spend/suppliers/${f.id}`;
    case 'library': return `${c}/documents/library`;
    case 'ticket': return `${c}/help-desk/${f.id}`;
    case 'ticket_message': return f.ticketId ? `${c}/help-desk/${f.ticketId}#message-${f.id}` : null;
  }
}

// ---------------------------------------------------------- preparing

export class FileProblem extends Error {}

const extOf = (name: string) => /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase() ?? '';

/** A picture's kind from its first bytes (never the browser's guess). */
async function pictureKind(file: Blob): Promise<'png' | 'jpeg' | 'webp' | 'heic' | null> {
  const b = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(ascii(8, 12))) return 'heic';
  return null;
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new FileProblem('This picture couldn’t be prepared. Try again.'))), type, quality));
}

/**
 * Redraw a picture as PNG (a screenshot stays sharp) or JPEG (a photo stays small), at most 4,000
 * pixels on its longest side and under 10 MB. HEIC opens only where the browser can read it (Safari).
 */
async function redraw(file: Blob, kind: 'png' | 'jpeg' | 'webp' | 'heic'): Promise<{ blob: Blob; ext: 'png' | 'jpg' }> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new FileProblem(kind === 'heic'
      ? 'This browser can’t open HEIC photos. Try Safari, or export the photo as JPEG (on iPhone: Settings › Camera › Formats › Most Compatible).'
      : 'This picture couldn’t be read. Save it as PNG or JPEG and try again.');
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new FileProblem('This picture couldn’t be prepared. Try again.');
  if (kind === 'png') {
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const png = await toBlob(canvas, 'image/png');
    if (png.size <= MAX_FILE_BYTES) return { blob: png, ext: 'png' };
    // Too big as PNG: a JPEG on white instead.
    const flat = document.createElement('canvas');
    flat.width = w;
    flat.height = h;
    const f = flat.getContext('2d')!;
    f.fillStyle = '#ffffff';
    f.fillRect(0, 0, w, h);
    f.drawImage(canvas, 0, 0);
    return jpegUnder(flat);
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return jpegUnder(canvas);
}

async function jpegUnder(canvas: HTMLCanvasElement): Promise<{ blob: Blob; ext: 'jpg' }> {
  for (const q of [0.9, 0.8, 0.65]) {
    const blob = await toBlob(canvas, 'image/jpeg', q);
    if (blob.size <= MAX_FILE_BYTES) return { blob, ext: 'jpg' };
  }
  throw new FileProblem('This picture is over 10 MB even when made smaller. Crop it and try again.');
}

const stamp = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} at ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
};

/**
 * Ready a file for upload: pictures redrawn, everything checked for size and kind. A pasted picture
 * (the clipboard calls every one "image.png") is named after the moment it was pasted.
 */
export async function prepareFile(file: File, pasted = false): Promise<{ blob: Blob; name: string; kind: FileKind }> {
  const picture = await pictureKind(file);
  const ext = extOf(file.name);
  if (picture) {
    if (file.size > 40 * 1024 * 1024) throw new FileProblem('This picture is too large to prepare. Keep it under 40 MB.');
    const { blob, ext: out } = await redraw(file, picture);
    const base = pasted ? `Screenshot ${stamp()}` : (file.name.replace(/\.[A-Za-z0-9]{1,8}$/, '') || 'Picture');
    return { blob, name: `${base}.${out}`, kind: 'image' };
  }
  if (ext && EXT_KIND[ext] === 'image') throw new FileProblem(`That file’s name ends in .${ext}, but it isn’t a picture, so it can’t be added.`);
  const kind = EXT_KIND[ext];
  if (!kind) throw new FileProblem('That kind of file can’t be added. Add pictures, PDFs, Word, Excel, PowerPoint, CSV or text files, or emails (.eml, .msg).');
  if (file.size === 0) throw new FileProblem('That file is empty.');
  if (file.size > MAX_FILE_BYTES) throw new FileProblem(`That file is ${formatSize(file.size)}. Keep each file under 10 MB.`);
  return { blob: file, name: file.name, kind };
}

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result ?? '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    r.onerror = () => reject(new FileProblem('That file couldn’t be read. Try again.'));
    r.readAsDataURL(blob);
  });
}

// ------------------------------------------------------------- upload

/** Where a file goes: a record, or the library (whose id is empty); in one of its folders, or as a new version of a file there. */
export interface UploadTarget { on: ParentType; id: string; draft?: boolean; folderId?: string | null; versionOf?: string }
export interface UploadHandle { done: Promise<Attachment>; abort: () => void }

/**
 * Send one prepared file, reporting progress (0 to 1). Only the name and the bytes are sent: no type,
 * as the server reads that from the bytes.
 */
export function uploadFile(companyId: string, target: UploadTarget, file: { blob: Blob; name: string }, onProgress: (share: number) => void): UploadHandle {
  const xhr = new XMLHttpRequest();
  let aborted = false;
  const done = (async () => {
    const data = await base64(file.blob);
    if (aborted) throw new ApiError(0, 'ABORTED', 'Stopped.');
    const body = JSON.stringify({ on: target.on, id: target.id, name: file.name, data, ...(target.draft ? { draft: true } : {}),
      ...(target.folderId ? { folderId: target.folderId } : {}), ...(target.versionOf ? { versionOf: target.versionOf } : {}) });
    return new Promise<Attachment>((resolve, reject) => {
      xhr.open('POST', `/v1/companies/${companyId}/attachments`);
      xhr.setRequestHeader('content-type', 'application/json');
      xhr.responseType = 'text';
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.min(1, e.loaded / e.total));
      xhr.onerror = () => reject(new ApiError(0, 'OFFLINE', 'Axyon could not be reached. Check your connection and try again.'));
      xhr.onabort = () => reject(new ApiError(0, 'ABORTED', 'Stopped.'));
      xhr.onload = () => {
        let parsed: { error?: { code?: string; message?: string } } & Partial<Attachment> = {};
        try {
          parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
        } catch {
          /* not JSON: a proxy's own page */
        }
        if (xhr.status >= 200 && xhr.status < 300) return resolve(parsed as Attachment);
        const code = parsed.error?.code ?? (xhr.status === 413 ? 'FILE_TOO_LARGE' : 'ERROR');
        if (endsSession(xhr.status, code)) endSession('ended');
        reject(new ApiError(xhr.status, code, parsed.error?.message ?? (xhr.status === 413 ? 'That file is too large. Keep each file under 10 MB.' : 'The file couldn’t be added. Try again.')));
      };
      xhr.send(body);
    });
  })();
  return { done, abort: () => { aborted = true; xhr.abort(); } };
}

/** Plain words for whatever went wrong with one file. */
export function problemText(err: unknown): string {
  if (err instanceof FileProblem || err instanceof ApiError) return err.message;
  return 'The file couldn’t be added. Try again.';
}
