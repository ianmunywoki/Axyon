import type { Attachment, Erased, FileKind, Keep, KeepKind } from './attachments';
import { formatDate } from './money';
import type { VersionMadeFrom } from './templates';

// Words and groups for the Documents pages, and for a file's folders, versions and keeping.

export interface FileList { files: Attachment[]; more: boolean }

/** Who opened a file: on how many days, when last, and which version that was. */
export interface Opened { id: string; name: string; days: number; lastAt: string; version: number }
export interface FileDetails {
  file: Attachment;
  /** Newest first. */
  versions: Attachment[];
  /** Versions added by mistake and taken out. */
  erased: Erased[];
  /** Where the owner said it had already ended, and why. */
  pastEnds: { kind: KeepKind; endsOn: string; reason: string; by: string; at: string }[];
  /** Null for someone who doesn't edit the record the file is on. */
  opens: Opened[] | null;
  /** The template it was made from. Null for a file someone added. */
  madeFrom: VersionMadeFrom | null;
  canKeep: boolean;
  canVersion: boolean;
  folders: { id: string; name: string; parentId: string | null; canEdit: boolean }[];
}

export interface KeepRule {
  kind: KeepKind;
  years: number | null;
  /** The figure Axyon starts with, and the least it allows. */
  start: number | null;
  least: number;
  changed: { by: string; at: string } | null;
  files: number;
  holds: number;
}
export interface KeepRules { most: number; rules: KeepRule[] }

/** Kinds as people group them, and how each is tinted on the shelf (greys: colour is for status). */
export const GROUPS: { key: string; label: string; kinds: FileKind[] }[] = [
  { key: 'image', label: 'Pictures', kinds: ['image'] },
  { key: 'pdf', label: 'PDFs', kinds: ['pdf'] },
  { key: 'doc', label: 'Documents', kinds: ['word', 'text'] },
  { key: 'sheet', label: 'Spreadsheets', kinds: ['excel', 'csv'] },
  { key: 'slides', label: 'Slides', kinds: ['powerpoint'] },
  { key: 'email', label: 'Emails', kinds: ['email'] },
];

export const KEEP_WORDS: Record<KeepKind, { title: string; what: string; from: string }> = {
  tax_record: { title: 'Tax records', what: 'Every file on an invoice or a bill, and any other you mark.', from: 'from the day the file is added' },
  contract: { title: 'Contracts', what: 'Agreements you mark as a contract.', from: 'after the contract ends' },
  signed: { title: 'Signed documents', what: 'Papers signed by both sides, that aren’t a running contract.', from: 'from the day the file is added' },
  hr: { title: 'Staff files', what: 'Papers about someone who works for you.', from: 'after they leave' },
  general: { title: 'Everything else', what: 'Files nobody has marked.', from: 'from the day the file is added' },
};

/** What one file is called in the choice of kinds. */
export const KEEP_CHOICE: Record<KeepKind, string> = {
  general: 'Nothing special', tax_record: 'A tax record', contract: 'A contract', signed: 'A signed document', hr: 'A staff file',
};

/** A file's keeping in a few words for a table: nothing if it can be removed at any time. */
export function keepShort(k: Keep): string | null {
  if (k.hold) return 'On hold';
  if (!k.kept) return null;
  return k.until ? `Until ${formatDate(k.until)}` : k.kind === 'hr' ? 'Until they leave' : 'Until it ends';
}

/** The same in a sentence. */
export function keepSentence(k: Keep): string {
  const what = k.kind === 'general' ? 'This file' : `Kept as ${KEEP_CHOICE[k.kind].toLowerCase()}. It`;
  if (k.hold) return `On hold: this file can’t be removed until the hold is lifted.${k.until ? ` Without the hold, it stays until ${formatDate(k.until)}.` : ''}`;
  if (k.kept) return `${what} can’t be removed ${k.until ? `before ${formatDate(k.until)}` : k.kind === 'hr' ? 'yet: say when the person leaves' : 'yet: say when the contract ends'}.`;
  return k.until ? `${what} was kept until ${formatDate(k.until)}, and can be removed now.` : `${what} can be removed at any time.`;
}

/**
 * What "deleted" can't reach, said wherever it is offered. The figure is deploy/backup.sh's own (8 weekly
 * backups; docs/DEPLOY.md), and copies kept elsewhere have a time of their own.
 */
export const BACKUP_WORDS = 'Copies can stay in Axyon’s backups until those expire: about two months, or longer in any backup made by hand or kept elsewhere.';

export const yearsWord = (n: number | null) => (n === null ? 'No set time' : `${n} ${n === 1 ? 'year' : 'years'}`);

/** A folder's name with those above it: "Contracts › 2026". */
export function folderPath(folders: { id: string; name: string; parentId: string | null }[], id: string): string {
  const names: string[] = [];
  for (let at = folders.find((f) => f.id === id), n = 0; at && n < 6; at = folders.find((f) => f.id === at!.parentId), n++) names.unshift(at.name);
  return names.join(' › ');
}
