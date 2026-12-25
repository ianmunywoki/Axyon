import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit } from './books.js';
import { type Block, FIELD, FIELDS, KINDS, LEGAL_KINDS, SOURCES, type SourceArea, STARTERS, type TemplateKind } from './doc-fields.js';
import { assertCan, type Actor } from './permissions.js';
import { assertDate, isUuid, kenyaDate } from './validate.js';

// Documents, part 2 (DOC-2; migration doc_templates): the templates. Making a document from one: services/doc-merge.ts.
// The database checks each rule here again, gives a version its number, and works out its fields itself.

export const TEMPLATE_LIMITS = { blocks: 300, heading: 200, paragraph: 8000, items: 60, item: 2000, all: 100_000 } as const;

/** At most eight accents on one letter: no writing needs more. */
const fewAccents = (s: string) => s.replace(/(\p{M}{8})\p{M}+/gu, '$1');
/**
 * One form for each accented letter. Putting a long run of accents in order takes time that grows with its
 * square, on the API's own thread, so they are cut first; and again after, because putting a letter in its
 * one form can add an accent. Nothing is taken out later that could bring two runs together, so text
 * cleaned twice is the same as cleaned once (review of 4018f35, N4).
 */
const inOneForm = (s: string) => fewAccents(fewAccents(s).normalize('NFC'));

/**
 * Text as Axyon keeps it for a document: one form for each accented letter, no control characters, and
 * none of the unseen ones that hide or turn text round. Line breaks stay, never more than one empty line.
 */
export function cleanText(value: string): string {
  return inOneForm(value
    .replace(/\r\n?|[\u2028\u2029\u0085\u000b\u000c]/g, '\n')
    .replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufe00-\ufe0f\ufeff\ufff9-\uffff]/g, '')
    // Half of a letter pair on its own is no letter.
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000e-\u001f\u007f-\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, ' '))
    .split('\n').map((line) => line.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
export const oneLine = (value: string) => cleanText(value).split('\n').map((line) => line.trim()).filter(Boolean).join(', ').replace(/ {2,}/g, ' ');

/**
 * A field as people write it. Every pattern run on people's text here and in doc-merge.ts reads each
 * letter once: two parts that can match the same letters would try every way to share them, and hold
 * the whole API for minutes over one line of spaces (review of 6e5988d, H1). The key is trimmed after.
 */
const MARK = /\{\{([^{}]*)\}\}/g;

/** A piece of a template's text: its fields written {{like.this}}, each one on the list. */
function templateText(value: unknown, most: number, what: string, lines: boolean): string {
  if (typeof value !== 'string') throw badRequest('INVALID_BLOCK', `${what} needs some text`);
  // Before anything reads it: cleaning only ever shortens text by its unseen letters and spaces.
  if (value.length > most * 4) throw badRequest('TOO_LONG', `${what} is too long (keep it under ${most.toLocaleString('en-KE')} characters)`);
  const clean = lines ? cleanText(value) : oneLine(value);
  if (!clean) throw badRequest('INVALID_BLOCK', `${what} is empty. Write something, or take it out.`);
  if (clean.length > most) throw badRequest('TOO_LONG', `${what} is too long (keep it under ${most.toLocaleString('en-KE')} characters)`);
  const text = clean.replace(MARK, (_, inside: string) => {
    const key = inside.trim();
    const known = FIELD.get(key);
    if (!known) throw badRequest('UNKNOWN_FIELD', `“${key}” isn’t a field Axyon can fill. Choose one from the list.`);
    if (key === 'quote.lines') throw badRequest('UNKNOWN_FIELD', 'The quote’s lines go in as a block of their own');
    return `{{${key}}}`;
  });
  if (/\{\{|\}\}/.test(text.replace(MARK, ''))) throw badRequest('UNKNOWN_FIELD', 'There is a {{ or }} with no field in it. Take it out, or choose a field from the list.');
  return text;
}

/** Check a template's blocks, and keep only what each kind of block holds. */
export function cleanBlocks(input: unknown): Block[] {
  if (!Array.isArray(input) || input.length === 0) throw badRequest('INVALID_BLOCK', 'A template needs at least one part');
  if (input.length > TEMPLATE_LIMITS.blocks) throw badRequest('TOO_LONG', `A template holds up to ${TEMPLATE_LIMITS.blocks} parts`);
  const L = TEMPLATE_LIMITS;
  const blocks = input.map((raw, i): Block => {
    const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const at = `Part ${i + 1}`;
    switch (b.type) {
      case 'heading': return { type: 'heading', level: b.level === 2 ? 2 : 1, text: templateText(b.text, L.heading, at, false) };
      case 'paragraph': return { type: 'paragraph', text: templateText(b.text, L.paragraph, at, true) };
      case 'list':
        if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > L.items) throw badRequest('INVALID_BLOCK', `${at}: a list has 1 to ${L.items} lines`);
        return { type: 'list', ordered: b.ordered === true, items: b.items.map((x) => templateText(x, L.item, at, false)) };
      case 'quote_lines': return { type: 'quote_lines' };
      case 'signature':
        if (b.party !== 'company' && b.party !== 'client') throw badRequest('INVALID_BLOCK', `${at}: say who signs`);
        return { type: 'signature', party: b.party };
      case 'page_break': return { type: 'page_break' };
      case 'ask': case 'gap': {
        // A question or a note to whoever writes: plain words, never filled in.
        const text = typeof b.text === 'string' ? oneLine(b.text).replace(/\{\{|\}\}/g, '') : '';
        if (!text || text.length > 500) throw badRequest('INVALID_BLOCK', `${at}: say what to write there (under 500 characters)`);
        return { type: b.type, text };
      }
      default: throw badRequest('INVALID_BLOCK', `${at} isn’t a part Axyon knows`);
    }
  });
  if (JSON.stringify(blocks).length > L.all) throw badRequest('TOO_LONG', 'The template is too long. Split it into two.');
  if (blocks.filter((b) => b.type === 'quote_lines').length > 1) throw badRequest('INVALID_BLOCK', 'The quote’s lines go in once');
  return blocks;
}

/** The kinds of record a template is filled from. */
export const areasOf = (fields: readonly string[]): SourceArea[] =>
  (Object.keys(SOURCES) as SourceArea[]).filter((a) => fields.some((f) => FIELD.get(f)?.area === a));

export interface TemplateRow {
  id: string; kind: TemplateKind; name: string; status: 'active' | 'archived';
  version_id: string; version_no: number; fields: string[]; blocks: Block[]; saved_at: string; saved_by: string;
  advocate: string | null; reviewed_on: string | null; marked_by: string | null;
}
const at = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const SELECT = `
  select t.id, t.kind, t.name, t.status, v.id as version_id, v.version_no, v.fields, v.blocks, ${at('v.created_at')} as saved_at, u.display_name as saved_by,
         r.advocate, r.reviewed_on::text as reviewed_on, m.display_name as marked_by
    from doc_templates t join doc_template_versions v on v.template_id = t.id and v.company_id = t.company_id
    join users u on u.id = v.created_by left join doc_template_reviews r on r.version_id = v.id left join users m on m.id = r.marked_by`;
const NEWEST = `not exists (select 1 from doc_template_versions n where n.company_id = v.company_id and n.template_id = v.template_id and n.version_no > v.version_no)`;

const reviewOf = (r: TemplateRow) => (r.advocate ? { advocate: r.advocate, on: r.reviewed_on!, markedBy: r.marked_by! } : null);
const shape = (actor: Actor) => (r: TemplateRow) => {
  const areas = areasOf(r.fields);
  return {
    id: r.id, kind: r.kind, name: r.name, archived: r.status === 'archived',
    version: Number(r.version_no), versionId: r.version_id, savedAt: r.saved_at, savedBy: r.saved_by,
    /** The records a document is filled from, and those this person may not see (so can't make one). */
    from: areas.map((a) => SOURCES[a].type), cannotSee: areas.filter((a) => !actor.can(SOURCES[a].module, 'view')).map((a) => SOURCES[a].sees),
    /** Parts still to be written before anyone can use it, and parts written each time. */
    gaps: r.blocks.filter((b) => b.type === 'gap').length,
    asks: r.blocks.flatMap((b, i) => (b.type === 'ask' ? [{ at: i, text: b.text }] : [])),
    /** A contract or an NDA: who has read this version. Null: nobody has. Undefined for the other kinds. */
    review: LEGAL_KINDS.includes(r.kind) ? reviewOf(r) : undefined,
  };
};

/** Every template, with its newest version, and what a new one may start from. */
export async function listTemplates(sql: Sql, actor: Actor) {
  assertCan(actor, 'documents', 'view');
  const { rows } = await sql.query<TemplateRow>(`${SELECT} where ${NEWEST} order by lower(t.name), t.id`);
  return {
    templates: rows.map(shape(actor)), canEdit: actor.can('documents', 'edit'), canMake: actor.can('documents', 'create'), canReview: actor.isOwner,
    starters: STARTERS.map(({ key, kind, name, about }) => ({ key, kind, name, about })),
  };
}

/** The fields to choose from, by the record they come from. */
export function fieldCatalogue(actor: Actor) {
  assertCan(actor, 'documents', 'view');
  return { fields: FIELDS };
}

/** A template's newest version, or "not found". */
export async function templateRow(sql: Sql, id: unknown): Promise<TemplateRow> {
  const { rows } = isUuid(id) ? await sql.query<TemplateRow>(`${SELECT} where t.id = $1::uuid and ${NEWEST}`, [id]) : { rows: [] };
  if (!rows[0]) throw notFound('Template');
  return rows[0];
}

export async function getTemplate(sql: Sql, actor: Actor, id: string, version?: string) {
  assertCan(actor, 'documents', 'view');
  const newest = await templateRow(sql, id);
  const { rows } = await sql.query<TemplateRow>(`${SELECT} where t.id = $1::uuid order by v.version_no desc`, [id]);
  const shown = version === undefined ? newest : rows.find((r) => String(r.version_no) === version);
  if (!shown) throw notFound('Version');
  return {
    ...shape(actor)(shown), blocks: shown.blocks, newest: Number(newest.version_no),
    versions: rows.map((r) => ({ version: Number(r.version_no), savedAt: r.saved_at, savedBy: r.saved_by, review: LEGAL_KINDS.includes(r.kind) ? reviewOf(r) : undefined })),
    canEdit: actor.can('documents', 'edit'), canReview: actor.isOwner,
  };
}

function templateName(value: unknown): string {
  const name = typeof value === 'string' ? oneLine(value) : '';
  if (!name) throw badRequest('INVALID_NAME', 'Give the template a name');
  if (name.length > 120) throw badRequest('TOO_LONG', 'The name is too long (keep it under 120 characters)');
  return name;
}
const lock = (sql: Sql, actor: Actor) => sql.query(`select pg_advisory_xact_lock(hashtext('doc_templates:' || $1::text))`, [actor.companyId]);

async function assertFreeName(sql: Sql, name: string, except: string | null) {
  const { rows } = await sql.query(`select 1 from doc_templates where lower(name) = lower($1) and status = 'active' and id is distinct from $2::uuid`, [name, except]);
  if (rows[0]) throw conflict('TEMPLATE_EXISTS', `There is already a template called “${name}”`);
}

async function addVersion(sql: Sql, deps: Deps, actor: Actor, templateId: string, blocks: Block[]) {
  const { rows } = await sql.query<{ version_no: number }>(
    `insert into doc_template_versions (id, company_id, template_id, blocks, created_by) values ($1::uuid, $2::uuid, $3::uuid, $4::jsonb, $5::uuid) returning version_no`,
    [deps.newId(), actor.companyId, templateId, JSON.stringify(blocks), actor.userId]);
  return Number(rows[0]!.version_no);
}

/** A new template: from one of Axyon's starting ones, or from blocks. */
export async function createTemplate(sql: Sql, deps: Deps, actor: Actor, input: { kind?: unknown; name?: unknown; starter?: unknown; blocks?: unknown }) {
  assertCan(actor, 'documents', 'edit');
  const starter = input.starter === undefined ? null : STARTERS.find((s) => s.key === input.starter);
  if (starter === undefined) throw badRequest('INVALID_STARTER', 'Choose one of the starting templates');
  const kind = starter?.kind ?? (KINDS as readonly unknown[]).find((k) => k === input.kind) as TemplateKind | undefined;
  if (!kind) throw badRequest('INVALID_KIND', 'Choose what kind of document this is');
  const name = templateName(input.name ?? starter?.name);
  const blocks = cleanBlocks(starter?.blocks ?? input.blocks);
  await lock(sql, actor);
  await assertFreeName(sql, name, null);
  const id = deps.newId();
  await sql.query(`insert into doc_templates (id, company_id, kind, name, created_by) values ($1::uuid, $2::uuid, $3, $4, $5::uuid)`, [id, actor.companyId, kind, name, actor.userId]);
  await addVersion(sql, deps, actor, id, blocks);
  await audit(sql, actor, 'doc_template.created', 'doc_template', id, { kind, name, starter: starter?.key ?? null });
  return getTemplate(sql, actor, id);
}

/** Save a template: a new name, new text, or both. New text is a new version, which no advocate has read yet. */
export async function saveTemplate(sql: Sql, deps: Deps, actor: Actor, id: string, input: { name?: unknown; blocks?: unknown; from?: unknown }) {
  assertCan(actor, 'documents', 'edit');
  const name = input.name === undefined ? undefined : templateName(input.name);
  const blocks = input.blocks === undefined ? undefined : cleanBlocks(input.blocks);
  await lock(sql, actor);
  const t = await templateRow(sql, id);
  if (t.status === 'archived') throw conflict('TEMPLATE_ARCHIVED', 'This template is put away. Bring it back first.');
  if (name !== undefined && name !== t.name) {
    await assertFreeName(sql, name, id);
    await sql.query(`update doc_templates set name = $2 where id = $1::uuid`, [id, name]);
    await audit(sql, actor, 'doc_template.renamed', 'doc_template', id, { from: t.name, to: name });
  }
  // As the database reads it back, so an unchanged text never makes a version (and loses its review).
  if (blocks !== undefined && JSON.stringify(blocks) !== JSON.stringify(cleanBlocks(t.blocks))) {
    if (input.from !== Number(t.version_no)) throw conflict('TEMPLATE_CHANGED', `${t.saved_by} saved another version while you were writing. Copy your changes, open the template again and add them.`);
    const version = await addVersion(sql, deps, actor, id, blocks);
    await audit(sql, actor, 'doc_template.version_added', 'doc_template', id, { version });
  }
  return getTemplate(sql, actor, id);
}

/** Put a template away, or bring it back. Documents already made from it are not touched. */
export async function archiveTemplate(sql: Sql, actor: Actor, id: string, away: boolean) {
  assertCan(actor, 'documents', 'edit');
  await lock(sql, actor);
  const t = await templateRow(sql, id);
  if ((t.status === 'archived') === away) return getTemplate(sql, actor, id);
  if (!away) await assertFreeName(sql, t.name, id);
  await sql.query(`update doc_templates set status = $2 where id = $1::uuid`, [id, away ? 'archived' : 'active']);
  await audit(sql, actor, away ? 'doc_template.archived' : 'doc_template.restored', 'doc_template', id, { name: t.name });
  return getTemplate(sql, actor, id);
}

/** The owner says which advocate has read this version, and when. It is for this version alone, and stays. */
export async function reviewTemplate(sql: Sql, deps: Deps, actor: Actor, id: string, input: { version?: unknown; advocate?: unknown; on?: unknown }) {
  if (!actor.isOwner) throw forbidden('Only the company owner can say that an advocate has read a template.');
  const advocate = typeof input.advocate === 'string' ? oneLine(input.advocate) : '';
  if (!advocate || advocate.length > 120) throw badRequest('INVALID_NAME', 'Give the advocate’s name (under 120 characters)');
  const on = assertDate(input.on, 'The day they read it');
  if (on > kenyaDate(deps.now()) || on < '2000-01-01') throw badRequest('INVALID_DATE', 'Give the day the advocate read it');
  await lock(sql, actor);
  const t = await templateRow(sql, id);
  if (!LEGAL_KINDS.includes(t.kind)) throw badRequest('INVALID_KIND', 'Only a contract or an NDA is marked as read by an advocate');
  if (input.version !== Number(t.version_no)) throw conflict('TEMPLATE_CHANGED', 'The template has changed since. Check that the advocate read the newest version.');
  if (t.blocks.some((b) => b.type === 'gap')) throw conflict('TEMPLATE_UNFINISHED', 'Write the parts that are still missing first');
  if (t.advocate) throw conflict('ALREADY_REVIEWED', `This version is already marked as read by ${t.advocate}`);
  await sql.query(`insert into doc_template_reviews (version_id, company_id, advocate, reviewed_on, marked_by) values ($1::uuid, $2::uuid, $3, $4::date, $5::uuid)`, [t.version_id, actor.companyId, advocate, on, actor.userId]);
  await audit(sql, actor, 'doc_template.reviewed', 'doc_template', id, { version: Number(t.version_no), advocate, on });
  return getTemplate(sql, actor, id);
}
