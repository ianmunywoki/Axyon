import type { Attachment, ParentType } from './attachments';

// Templates and the documents made from them (DOC-2): shapes, words, and small helpers for the pages.

export type TemplateKind = 'proposal' | 'contract' | 'nda' | 'letter';
export type SourceType = 'client' | 'quote' | 'deal' | 'project';
export type Block =
  | { type: 'heading'; level: 1 | 2; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'quote_lines' }
  | { type: 'signature'; party: 'company' | 'client' }
  | { type: 'page_break' }
  | { type: 'ask'; text: string }
  | { type: 'gap'; text: string };

export interface Review { advocate: string; on: string; markedBy: string }
export interface Template {
  id: string; kind: TemplateKind; name: string; archived: boolean; version: number; versionId: string; savedAt: string; savedBy: string;
  from: SourceType[];
  /** What it is filled from that this person may not see, so they can't use it. */
  cannotSee: string[];
  gaps: number;
  asks: { at: number; text: string }[];
  /** Contracts and NDAs only. Null: no advocate has read this version. */
  review?: Review | null;
}
export interface TemplateList {
  templates: Template[]; canEdit: boolean; canMake: boolean; canReview: boolean;
  starters: { key: string; kind: TemplateKind; name: string; about: string }[];
}
export interface TemplateDetail extends Template {
  blocks: Block[]; newest: number; canEdit: boolean; canReview: boolean;
  versions: { version: number; savedAt: string; savedBy: string; review?: Review | null }[];
}
export interface Field { key: string; area: string; label: string; example: string }
export interface MadeFrom { id: string; template: { id: string; name: string; kind: TemplateKind; version: number }; unreviewed: boolean }
/** For one version of a file. `addedBy`: a later version, which someone added and Axyon did not draw, so nothing is said of an advocate, but that none had read the first version (`firstUnreviewed`). */
export type VersionMadeFrom = Omit<MadeFrom, 'unreviewed'> & { unreviewed: boolean | null; addedBy: string | null; firstUnreviewed: boolean };
export interface MadeList { documents: (MadeFrom & { file: Attachment })[]; more: boolean }
export interface Place { type: ParentType; id: string | null; label: string }
export interface Preview {
  title: string; pages: number; pdf: string; fingerprint: string; missing: { field: string; label: string }[]; unreviewed: boolean;
  places: Place[]; seenBy: string[]; quote: { number: string; state: string } | null;
}

export const KIND_WORDS: Record<TemplateKind, string> = { proposal: 'Proposal', contract: 'Contract', nda: 'NDA', letter: 'Letter' };
/** Said wherever a contract or an NDA shows inside Axyon. Never on the document itself. */
export const NOT_REVIEWED = 'Not reviewed by an advocate';

export const BLOCK_WORDS: Record<Block['type'], string> = {
  heading: 'Heading', paragraph: 'Text', list: 'List', quote_lines: 'The quote’s lines', signature: 'Signature', page_break: 'New page', ask: 'Ask each time', gap: 'Still to write',
};
export const AREA_WORDS: Record<string, string> = { company: 'Your company', clients: 'The client', invoices: 'The quote', crm: 'The deal', projects: 'The project' };

/** "a quote and a client": what a template is filled from. */
export function fromWords(from: readonly SourceType[]): string {
  return listWords(from.map((f) => `a ${f}`)) || 'Nothing else';
}
/** "a, b and c" */
export function listWords(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** A template's text with each field shown by an example, so it reads as the document will. */
export function withExamples(text: string, fields: readonly Field[]): string {
  return text.replace(/\{\{([^{}]*)\}\}/g, (whole, key: string) => fields.find((f) => f.key === key.trim())?.example || whole);
}
/** Put a field where the cursor is (or over what is selected); gives the text and where the cursor goes. */
export function insertField(text: string, start: number, end: number, key: string): { text: string; at: number } {
  const mark = `{{${key}}}`;
  return { text: text.slice(0, start) + mark + text.slice(end), at: start + mark.length };
}

/** A new, empty part of a kind. */
export function emptyBlock(type: Block['type']): Block {
  switch (type) {
    case 'heading': return { type, level: 1, text: '' };
    case 'list': return { type, ordered: false, items: [''] };
    case 'signature': return { type, party: 'company' };
    case 'quote_lines': case 'page_break': return { type };
    default: return { type, text: '' };
  }
}
export function moveBlock<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (to < 0 || to >= list.length) return out;
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x!);
  return out;
}

/** A PDF sent as text, as bytes for the viewer. */
export const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
