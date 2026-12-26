import { createHash } from 'node:crypto';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import type { DrawInput, DrawnBlock, DrawnDoc, Margins, Run } from '../pdf-worker.js';
import { type Attachment, parentFor, type ParentType, rowsWhere, uploadAttachment } from './attachments.js';
import { audit } from './books.js';
import { letterheadImage } from './brand.js';
import { type Block, FIELD, LEGAL_KINDS, SOURCES, type SourceArea } from './doc-fields.js';
import { areasOf, cleanText, oneLine, templateRow, type TemplateRow } from './doc-templates.js';
import { activeLetterheadId } from './documents.js';
import { drawPdf } from './pdf.js';
import { assertCan, type Actor } from './permissions.js';
import { getLogo, getLook } from './settings.js';
import { isUuid, kenyaDate } from './validate.js';

// Making a document from a template (DOC-2; migration doc_templates). Its fields are filled from records read as
// the person making it, through their own permissions; the result is frozen, drawn as a PDF, and filed
// like any other file, which then opens only for people who may see every kind of record it was filled
// from. Nothing is sent to anyone.

/** Which drawing this is: raised when pdf-worker.ts draws the same document differently. */
export const DRAWING = 1;
/** Letters a finished document may hold. */
export const DOCUMENT_LETTERS = 150_000;
/** Printed where a record has nothing to put, to be filled in by hand. */
export const BLANK = '____________';
/** What one answer may hold. */
const ANSWER_LETTERS = 8000;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "24 December 2026". */
export const longDate = (iso: string) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
/** "47,650.00": the figures exactly as the quote's own page shows them (a test compares the two). */
export function figure(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? '−' : ''}${String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+$)/g, ',')}.${String(abs % 100).padStart(2, '0')}`;
}
/** The currency and its figure never part at the end of a line (a no-break space, as on every page: the web's formatMoney). */
const kes = (cents: number) => `KES\u00a0${figure(cents)}`;
/** Written by Axyon from the quote's own figures, so not cleaned as people's text is. */
const AMOUNTS: ReadonlySet<string> = new Set(['quote.net', 'quote.vat', 'quote.total']);
const quantity = (q: number) => (Number.isInteger(q) ? String(q) : q.toFixed(2).replace(/0$/, ''));
const VAT_WORD: Record<string, string> = { standard: '16%', reduced: '8%', zero: '0%', exempt: 'Exempt' };

export interface MakeInput {
  templateId?: unknown;
  clientId?: unknown; quoteId?: unknown; dealId?: unknown; projectId?: unknown;
  title?: unknown;
  /** What was written for each part the template asks about, in order. */
  answers?: unknown;
}
export interface FileInput extends MakeInput {
  /** The fingerprint of the document as it was shown. */
  fingerprint?: unknown;
  /** Where to file it. */
  on?: unknown;
  /** Yes: some fields have nothing to show, and print as a line to fill in by hand. */
  blanksAreFine?: unknown;
  /** Yes: no advocate has read this contract or NDA. */
  unreviewedIsFine?: unknown;
}

interface QuoteRow {
  id: string; number: string; issue_date: string; expiry_date: string; client_id: string; client_details: { name: string }; po_number: string | null; notes: string | null;
  lines: { description: string; quantity?: number; rate?: number; net: number; vat: string }[]; net: string; vat: string; gross: string; status: string;
}

/** Everything a document is filled from, read as this person. */
async function readSources(sql: Sql, actor: Actor, t: TemplateRow, input: MakeInput) {
  const areas = areasOf(t.fields);
  const given: Record<SourceArea, unknown> = { clients: input.clientId ?? null, invoices: input.quoteId ?? null, crm: input.dealId ?? null, projects: input.projectId ?? null };
  const all = Object.keys(SOURCES) as SourceArea[];
  // Refused before any record is looked for: for what the template uses, and for what was named.
  for (const a of all) {
    if ((areas.includes(a) || given[a] !== null) && !actor.can(SOURCES[a].module, 'view')) {
      const field = t.fields.map((f) => FIELD.get(f)!).find((f) => f.area === a);
      throw forbidden(`This document is filled from ${SOURCES[a].the}${field ? ` (${field.label.charAt(0).toLowerCase()}${field.label.slice(1)})` : ''}, and your role does not allow you to see ${SOURCES[a].sees}.`);
    }
  }
  const one = async <T>(a: SourceArea, text: string): Promise<T | null> => {
    if (given[a] === null) return null;
    const { rows } = isUuid(given[a]) ? await sql.query<T>(text, [given[a]]) : { rows: [] };
    if (!rows[0]) throw notFound(SOURCES[a].type.charAt(0).toUpperCase() + SOURCES[a].type.slice(1));
    return rows[0];
  };
  const quote = await one<QuoteRow>('invoices',
    `select id, number, issue_date::text as issue_date, expiry_date::text as expiry_date, client_id, client_details, po_number, notes, lines,
            net_minor::text as net, vat_minor::text as vat, gross_minor::text as gross, status from quotes where id = $1::uuid`);
  const deal = await one<{ id: string; title: string; client_id: string | null; company: string | null; person: string | null }>('crm',
    `select d.id, d.title, d.client_id, coalesce(c.name, l.company_name) as company, l.person_name as person
       from crm_deals d left join crm_leads l on l.id = d.lead_id left join clients c on c.id = d.client_id where d.id = $1::uuid`);
  const project = await one<{ id: string; name: string; code: string; client_id: string | null; start_date: string | null; end_date: string | null; description: string | null }>('projects',
    `select id, name, code, client_id, start_date::text as start_date, end_date::text as end_date, description from projects where id = $1::uuid`);

  // The client: chosen, or the one the other records belong to. Never two.
  const theirs = [...new Set([quote?.client_id, deal?.client_id, project?.client_id].filter((x): x is string => Boolean(x)))];
  const named = typeof given.clients === 'string' ? given.clients.toLowerCase() : null;
  if (theirs.length > 1 || (named && theirs[0] && theirs[0] !== named)) throw badRequest('DIFFERENT_CLIENTS', 'These records belong to different clients. Choose records of one client.');
  if (given.clients === null && areas.includes('clients') && theirs[0]) given.clients = theirs[0];
  const client = await one<{ id: string; name: string; code: string; contact_name: string | null; address: string | null; kra_pin: string | null; tax_id: string | null; email: string | null; phone: string | null; country: string }>('clients',
    `select id, name, code, contact_name, address, kra_pin, tax_id, email, phone, country from clients where id = $1::uuid`);

  const have: Record<SourceArea, boolean> = { clients: Boolean(client), invoices: Boolean(quote), crm: Boolean(deal), projects: Boolean(project) };
  const lacking = areas.filter((a) => !have[a]);
  if (lacking.length) throw badRequest('RECORD_NEEDED', `Choose ${lacking.map((a) => SOURCES[a].the).join(' and ')} to fill this document from.`);
  return { areas: all.filter((a) => have[a]), client, quote, deal, project };
}
type Sources = Awaited<ReturnType<typeof readSources>>;

const country = (code: string) => {
  try { return /^[A-Z]{2}$/.test(code) ? new Intl.DisplayNames(['en-GB'], { type: 'region' }).of(code) ?? code : code; } catch { return code; }
};

interface CompanyRow { legal_name: string; trading_name: string | null; kra_pin: string | null; address: string | null; phone: string | null; email: string | null; website: string | null; payment_instructions: string | null; me: string }

/** What each field says. Null: the record has nothing there. */
function valuesOf(c: CompanyRow, today: string, s: Sources): Record<string, string | null> {
  const { client, quote, deal, project } = s;
  return {
    'company.name': c.trading_name || c.legal_name, 'company.legal_name': c.legal_name, 'company.kra_pin': c.kra_pin, 'company.address': c.address, 'company.phone': c.phone,
    'company.email': c.email, 'company.website': c.website, 'company.how_to_pay': c.payment_instructions, 'document.date': longDate(today), 'sender.name': c.me,
    ...(client && {
      'client.name': client.name, 'client.code': client.code, 'client.contact_name': client.contact_name, 'client.address': client.address, 'client.kra_pin': client.kra_pin,
      'client.tax_id': client.tax_id, 'client.email': client.email, 'client.phone': client.phone, 'client.country': country(client.country),
    }),
    ...(quote && {
      'quote.number': quote.number, 'quote.date': longDate(quote.issue_date), 'quote.valid_until': longDate(quote.expiry_date), 'quote.reference': quote.po_number, 'quote.notes': quote.notes,
      'quote.net': kes(Number(quote.net)), 'quote.vat': kes(Number(quote.vat)), 'quote.total': kes(Number(quote.gross)),
    }),
    ...(deal && { 'deal.title': deal.title, 'deal.company': deal.company, 'deal.person': deal.person }),
    ...(project && {
      'project.name': project.name, 'project.code': project.code, 'project.start': project.start_date && longDate(project.start_date), 'project.end': project.end_date && longDate(project.end_date),
      'project.description': project.description,
    }),
  };
}

const tooLong = () => new ApiError(422, 'DOCUMENT_TOO_LONG', 'This document is too long to make in one piece. Shorten it, or split it into two.');

/**
 * The template's blocks with every field filled in. Each field is replaced once, in one pass: what a
 * record or an answer says is text, whatever it looks like, and is never searched for fields itself.
 *
 * `legal`, for a contract or an NDA: an advocate read the template, not the records. So what comes from a
 * record is always on one line, and is underlined, as a form filled in by hand would be: it can't pass
 * for a term of its own (review of 6e5988d, M2).
 */
export function fillBlocks(blocks: readonly Block[], values: Record<string, string | null>, answers: readonly string[], lines: Extract<DrawnBlock, { type: 'lines' }> | null, legal = false) {
  const missing = new Set<string>();
  let letters = 0;
  const count = (text: string) => { if ((letters += text.length) > DOCUMENT_LETTERS) throw tooLong(); return text; };
  /** What a field says: on one line, unless it has a line to itself in a letter or a proposal. Never an empty line. */
  const value = (key: string, line: boolean) => {
    const raw = values[key];
    const text = raw === undefined || raw === null ? '' : AMOUNTS.has(key) ? raw : line || legal ? oneLine(raw) : cleanText(raw).replace(/\n{2,}/g, '\n');
    if (!text) missing.add(key);
    return count(text || BLANK);
  };
  const fill = (text: string, line: boolean): { text: string; runs?: Run[] } => {
    count(text);
    const runs: Run[] = [];
    let at = 0;
    for (const m of text.matchAll(/\{\{([a-z_.]+)\}\}/g)) {
      const end = m.index + m[0].length;
      const alone = (m.index === 0 || text[m.index - 1] === '\n') && (end === text.length || text[end] === '\n');
      if (m.index > at) runs.push({ text: text.slice(at, m.index), filled: false });
      runs.push({ text: value(m[1]!, line || !alone), filled: true });
      at = end;
    }
    if (at < text.length) runs.push({ text: text.slice(at), filled: false });
    const whole = runs.map((r) => r.text).join('');
    return legal && runs.some((r) => r.filled) ? { text: whole, runs } : { text: whole };
  };
  let asked = 0;
  const out: DrawnBlock[] = [];
  for (const b of blocks) {
    if (b.type === 'heading') out.push({ type: 'heading', level: b.level, ...fill(b.text, true) });
    else if (b.type === 'paragraph') out.push({ type: 'paragraph', ...fill(b.text, false) });
    else if (b.type === 'list') {
      const items = b.items.map((x) => fill(x, true));
      out.push({ type: 'list', ordered: b.ordered, items: items.map((x) => x.text), ...(items.some((x) => x.runs) ? { runs: items.map((x) => x.runs ?? null) } : {}) });
    }
    else if (b.type === 'page_break') out.push({ type: 'page_break' });
    else if (b.type === 'signature') out.push({ type: 'signature', party: b.party, for: value(b.party === 'client' ? 'client.name' : 'company.legal_name', true) });
    else if (b.type === 'quote_lines') { if (lines) { lines.rows.forEach((r) => count(r.description)); out.push(lines); } }
    // As typed: an empty line starts a new paragraph.
    else if (b.type === 'ask') for (const part of count(answers[asked++] ?? '').split('\n\n')) out.push({ type: 'paragraph', text: part });
  }
  return { blocks: out, missing: [...missing].map((key) => ({ field: key, label: FIELD.get(key)!.label })) };
}

function cleanAnswers(t: TemplateRow, input: unknown): string[] {
  const asks = t.blocks.filter((b) => b.type === 'ask');
  if (asks.length === 0) return [];
  if (!Array.isArray(input) || input.length !== asks.length) throw badRequest('ANSWERS_NEEDED', 'Write each part the template asks for.');
  return input.map((raw, i) => {
    const text = typeof raw === 'string' ? cleanText(raw) : '';
    if (!text) throw badRequest('ANSWERS_NEEDED', `Still to write: ${(asks[i] as { text: string }).text}`);
    if (text.length > ANSWER_LETTERS) throw badRequest('TOO_LONG', `Keep each part under ${ANSWER_LETTERS.toLocaleString('en-KE')} characters.`);
    return text;
  });
}

/** JSON with its keys in order, so the same document always has the same fingerprint. */
export function inOrder(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inOrder).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${inOrder(v)}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}
const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest();

/** The document as it would be made now: checked, filled in and frozen, but not yet drawn. */
async function prepare(sql: Sql, deps: Deps, actor: Actor, input: MakeInput) {
  assertCan(actor, 'documents', 'create');
  if (!input.templateId) throw badRequest('TEMPLATE_NEEDED', 'Choose a template');
  const t = await templateRow(sql, input.templateId);
  if (t.status === 'archived') throw conflict('TEMPLATE_ARCHIVED', 'This template is put away. Choose another, or bring it back first.');
  const s = await readSources(sql, actor, t, input);
  const gaps = t.blocks.filter((b) => b.type === 'gap').length;
  if (gaps) throw conflict('TEMPLATE_UNFINISHED', `This template still has ${gaps === 1 ? 'a part' : `${gaps} parts`} to write. Documents can be made once ${gaps === 1 ? 'it is' : 'they are'} written.`);
  const answers = cleanAnswers(t, input.answers);

  const { rows: [c] } = await sql.query<CompanyRow>(
    `select legal_name, trading_name, kra_pin, address, phone, email, website, payment_instructions, (select display_name from users where id = $1::uuid) as me from companies`, [actor.userId]);
  const company = c!;
  const today = kenyaDate(deps.now());
  const lines: Extract<DrawnBlock, { type: 'lines' }> | null = s.quote && {
    type: 'lines', currency: 'KES',
    rows: s.quote.lines.map((l) => ({ description: (LEGAL_KINDS.includes(t.kind) ? oneLine : cleanText)(l.description) || '–', quantity: quantity(l.quantity ?? 1), rate: figure(l.rate ?? l.net), vat: VAT_WORD[l.vat] ?? '', amount: figure(l.net) })),
    net: figure(Number(s.quote.net)), vat: figure(Number(s.quote.vat)), total: figure(Number(s.quote.gross)),
  };
  const { blocks, missing } = fillBlocks(t.blocks, valuesOf(company, today, s), answers, lines, LEGAL_KINDS.includes(t.kind));

  const whom = s.client?.name ?? s.quote?.client_details.name ?? s.deal?.company ?? s.deal?.person ?? s.project?.name ?? null;
  let title = typeof input.title === 'string' ? oneLine(input.title) : '';
  if (!title) title = oneLine(whom ? `${t.name} ${LEGAL_KINDS.includes(t.kind) ? 'with' : 'for'} ${whom}` : t.name).slice(0, 150).trim();
  if (title.length > 150) throw badRequest('TOO_LONG', 'The title is too long (keep it under 150 characters)');

  const look = await getLook(sql);
  const logo = await getLogo(sql);
  const letterheadId = await activeLetterheadId(sql);
  let letterhead: DrawInput['letterhead'] = null;
  let margins: { first: Margins; next: Margins } | null = null;
  if (letterheadId) {
    const { rows: [l] } = await sql.query<{ margins: { first: Margins; next: Margins }; has_next: boolean }>(`select margins, next_hash is not null as has_next from letterheads where id = $1::uuid`, [letterheadId]);
    margins = l!.margins;
    letterhead = { first: await letterheadImage(sql, letterheadId, 'first'), next: l!.has_next ? await letterheadImage(sql, letterheadId, 'next') : null };
  }
  const name = company.trading_name || company.legal_name;
  const doc: DrawnDoc = {
    title, date: longDate(today), isoDate: today,
    company: {
      name: oneLine(name), legalName: company.legal_name !== name ? oneLine(company.legal_name) : null,
      lines: [company.address, [company.phone, company.email].filter(Boolean).join(' · '), company.website, company.kra_pin && `KRA PIN ${company.kra_pin}`].filter((x): x is string => Boolean(x)).map(cleanText),
    },
    look: { color: look.primaryColor, footer: oneLine(look.documentFooter || [name, company.website, company.email, company.phone].filter(Boolean).join(' · ')), margins },
    blocks,
  };
  // All that decides what the file looks like, and what it was made from. Kept as it is (generated_documents.resolved).
  const resolved = {
    drawing: DRAWING, versionId: t.version_id, doc, letterheadId, logoSha256: logo && !letterhead ? sha256(logo.data).toString('hex') : null,
    from: { client: s.client?.id ?? null, quote: s.quote?.id ?? null, deal: s.deal?.id ?? null, project: s.project?.id ?? null },
  };
  return {
    companyId: actor.companyId, t, s, title, doc, resolved, missing, fingerprint: sha256(inOrder(resolved)).toString('hex'),
    pictures: { logo: letterhead ? null : logo, letterhead },
    unreviewed: LEGAL_KINDS.includes(t.kind) && !t.advocate, places: await placesFor(sql, actor, s),
  };
}

/** Where this person may file the document: a record it is filled from that they may add files to, or the library. The first is the usual place. */
async function placesFor(sql: Sql, actor: Actor, s: Sources) {
  const rows: [ParentType, string | undefined, string | null | undefined][] = [
    ['quote', s.quote?.id, s.quote && `Quote ${s.quote.number}`], ['deal', s.deal?.id, s.deal?.title], ['project', s.project?.id, s.project?.name], ['client', s.client?.id, s.client?.name]];
  const places: { type: ParentType; id: string | null; label: string }[] = [];
  for (const [type, id, label] of rows) if (id && (await parentFor(sql, actor, type, id)).canAdd) places.push({ type, id, label: label! });
  places.push({ type: 'library', id: null, label: 'The company library' });
  return places;
}

type InCompany = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * The document as it would be made, to look at first: the very file, not a likeness of it. Nothing is
 * kept. It is drawn after the records are read, so no database connection waits for the drawing.
 */
export async function previewDocument(deps: Deps, inCompany: InCompany, input: MakeInput) {
  const p = await inCompany((sql, actor) => prepare(sql, deps, actor, input));
  const { pdf, pages } = await drawPdf(p.companyId, p.doc, p.pictures);
  return {
    title: p.title, pages, pdf: pdf.toString('base64'), fingerprint: p.fingerprint, missing: p.missing, unreviewed: p.unreviewed, places: p.places,
    /** Who will be able to open the file, wherever it is filed. */
    seenBy: p.s.areas.map((a) => SOURCES[a].sees),
    quote: p.s.quote ? { number: p.s.quote.number, state: p.s.quote.status === 'open' && p.s.quote.expiry_date < kenyaDate(deps.now()) ? 'expired' : p.s.quote.status } : null,
  };
}

/** Make the document that was shown, and file it. Refused if anything it says has changed since. */
export async function makeDocument(deps: Deps, inCompany: InCompany, input: FileInput) {
  const check = async (sql: Sql, actor: Actor) => {
    const p = await prepare(sql, deps, actor, input);
    if (typeof input.fingerprint !== 'string') throw badRequest('LOOK_FIRST', 'Look at the document before it is made');
    if (input.fingerprint !== p.fingerprint) throw conflict('CHANGED_SINCE', 'Something in this document has changed since you looked at it. Look at it again, then make it.');
    if (p.missing.length && input.blanksAreFine !== true) throw badRequest('BLANKS', `Nothing to show for: ${p.missing.map((m) => m.label).join(', ')}. Add it to the record, or say that blanks are fine.`);
    if (p.unreviewed && input.unreviewedIsFine !== true) throw badRequest('CONFIRM_NEEDED', 'No advocate has read this template. Say that you want to make the document all the same.');
    const on = (input.on && typeof input.on === 'object' ? input.on : {}) as { type?: unknown; id?: unknown };
    const place = p.places.find((x) => x.type === on.type && (x.type === 'library' || x.id === on.id));
    if (!place) throw badRequest('INVALID_PARENT', 'File it on one of the records it is filled from, or in the library');
    return { p, place };
  };
  const { p: shown } = await inCompany(check);
  const { pdf, pages } = await drawPdf(shown.companyId, shown.doc, shown.pictures);
  return inCompany(async (sql, actor) => {
    // Nobody saves or puts away the template meanwhile. Then read again: only what was drawn is filed.
    await sql.query(`select pg_advisory_xact_lock(hashtext('doc_templates:' || $1::text))`, [actor.companyId]);
    const { p, place } = await check(sql, actor);
    const file = await uploadAttachment(sql, deps, actor, { on: place.type, id: place.id, name: `${p.title.replace(/\.[A-Za-z0-9]{1,8}$/, '')}.pdf`, data: pdf.toString('base64') }, p.s.areas);
    const id = deps.newId();
    await sql.query(
      `insert into generated_documents (id, company_id, version_id, client_id, quote_id, deal_id, project_id, resolved, resolved_sha256, attachment_id, created_by)
       values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7::uuid, $8::jsonb, decode($9, 'hex'), $10::uuid, $11::uuid)`,
      [id, actor.companyId, p.t.version_id, p.s.client?.id ?? null, p.s.quote?.id ?? null, p.s.deal?.id ?? null, p.s.project?.id ?? null, JSON.stringify(p.resolved), p.fingerprint, file.id, actor.userId]);
    // Not its title: like a file's name, that may one day have to go (AP-026).
    await audit(sql, actor, 'document.made', 'generated_document', id, { template: p.t.id, version: Number(p.t.version_no), attachment: file.id, on: place.type, onId: place.id, pages, blanks: p.missing.map((m) => m.field), unreviewed: p.unreviewed });
    return { id, pages, file };
  });
}

/**
 * Draw a document Axyon made again, from its frozen words and the pictures as they are now, and say whether it
 * is the very file that is stored. False when the logo or the drawing has changed since, or when the words
 * by SQL are not those of the file: then nobody can say what the file shows, and it isn't sent for signature.
 */
export async function drawsTheSame(inCompany: InCompany, attachmentId: string): Promise<boolean> {
  const { frozen, sha, companyId } = await inCompany(async (sql, actor) => {
    const { rows: [g] } = await sql.query<{ resolved: Frozen | null; sha: string }>(
      `select g.resolved, encode(a.sha256, 'hex') as sha from generated_documents g join attachments a on a.id = g.attachment_id where g.attachment_id = $1::uuid`, [attachmentId]);
    return { frozen: await withPictures(sql, g?.resolved ?? null), sha: g?.sha ?? '', companyId: actor.companyId };
  });
  return drawsAs(companyId, frozen, sha);
}

/** What generated_documents.resolved holds. */
export interface Frozen { drawing: number; doc: DrawnDoc; letterheadId: string | null; logoSha256: string | null }
/** A document's frozen words with the pictures it was drawn with, or null when this version can't draw it as it was. */
export async function withPictures(sql: Sql, frozen: Frozen | null) {
  if (!frozen || frozen.drawing !== DRAWING) return null;
  const { doc, letterheadId, logoSha256 } = frozen;
  const { rows: [l] } = letterheadId ? await sql.query<{ has_next: boolean }>(`select next_hash is not null as has_next from letterheads where id = $1::uuid`, [letterheadId]) : { rows: [] };
  const letterhead = letterheadId && l ? { first: await letterheadImage(sql, letterheadId, 'first'), next: l.has_next ? await letterheadImage(sql, letterheadId, 'next') : null } : null;
  const logo = logoSha256 ? await getLogo(sql) : null;
  if ((letterheadId && !letterhead) || (logoSha256 && (!logo || sha256(logo.data).toString('hex') !== logoSha256))) return null;
  return { doc, pictures: { logo, letterhead } };
}
/** Whether it comes out as the file with that fingerprint, byte for byte. */
export async function drawsAs(companyId: string, frozen: Awaited<ReturnType<typeof withPictures>>, sha: string): Promise<boolean> {
  return frozen !== null && sha256((await drawPdf(companyId, frozen.doc, frozen.pictures)).pdf).toString('hex') === sha;
}

interface MadeRow { id: string; attachment_id: string; template_id: string; template: string; kind: string; version_no: number; unreviewed: boolean }
const MADE = `select g.id, g.attachment_id, t.id as template_id, t.name as template, t.kind, v.version_no, g.unreviewed
  from generated_documents g join doc_template_versions v on v.id = g.version_id join doc_templates t on t.id = v.template_id`;
const made = (r: MadeRow) => ({ id: r.id, template: { id: r.template_id, name: r.template, kind: r.kind, version: Number(r.version_no) }, unreviewed: r.unreviewed });

/** Documents made from templates that this person can open, newest first. */
export async function listMade(sql: Sql, actor: Actor) {
  assertCan(actor, 'documents', 'view');
  const { rows } = await sql.query<MadeRow>(`${MADE} order by g.created_at desc, g.id limit 201`);
  const list = rows.slice(0, 200);
  const files = new Map<string, Attachment>((await rowsWhere(sql, actor, `a.id = any($1::uuid[]) and a.deleted_at is null`, [list.map((r) => r.attachment_id)])).map((f) => [f.id, f]));
  return { documents: list.filter((r) => files.has(r.attachment_id)).map((r) => ({ ...made(r), file: files.get(r.attachment_id)! })), more: rows.length > 200 };
}

/**
 * For a file's details: the template this version was made from. Only the first version is Axyon's own
 * drawing. A later one was added by someone and may say anything, so it is told apart by who added it,
 * and nothing is said of whether an advocate read it (review of 6e5988d, M1); only that none had read
 * the first, where that is so (N1). Null for any other file.
 */
export async function madeFrom(sql: Sql, attachmentId: string) {
  const { rows } = await sql.query<MadeRow & { added_by: string | null }>(
    `select m.*, case when a.version_of <> a.id then u.display_name end as added_by from (${MADE}) m join attachments a on a.version_of = m.attachment_id join users u on u.id = a.uploaded_by where a.id = $1::uuid`, [attachmentId]);
  const r = rows[0];
  return r ? { ...made(r), unreviewed: r.added_by ? null : r.unreviewed, addedBy: r.added_by, firstUnreviewed: r.unreviewed } : null;
}
