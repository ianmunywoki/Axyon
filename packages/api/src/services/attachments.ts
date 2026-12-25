import { createHash } from 'node:crypto';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit } from './books.js';
import { cleanName, identifyFile, type FileKind } from './filetype.js';
import { assertCan, type Action, type Actor, type Module } from './permissions.js';
import { isUuid } from './validate.js';

// Files on tasks and their comments, on projects, on CRM leads, deals and their notes, and on clients,
// invoices, quotes, bills and suppliers, and on help desk requests and their messages, and in the
// company's library: one shared feature. Row-level security (migrations 0020, 0030, 0044 and 0050) checks
// the same rules again. Folders, versions and how long files are kept: services/document-store.ts.

/** The largest file, in bytes. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Files on one comment or note. */
export const MAX_FILES_PER_POST = 5;
/** Files one person may have added for comments or notes they haven't posted yet. */
export const MAX_WAITING_FILES = 20;
/** Space for files, per company: what is shown, drafts, and files removed in the last 30 days (unless the owner frees them). */
export const COMPANY_FILE_SPACE = 2 * 1024 * 1024 * 1024;
/**
 * What one person may add in any 24 hours, whatever then happens to the files (security review of UI
 * round 2, M1): nobody can fill the company's space in minutes, or keep it full by adding and removing.
 */
export const PERSON_FILES_PER_DAY = 250 * 1024 * 1024;
/** The owner may set the daily share anywhere from 10 MB to the whole company space (Settings › Company details). */
export const PERSON_FILES_PER_DAY_MIN = 10 * 1024 * 1024;

/** This company's daily share per person: the owner's setting, or 250 MB. */
async function personDailyShare(sql: Sql): Promise<number> {
  const { rows } = await sql.query<{ b: string }>(`select person_daily_bytes::text as b from file_space_policy`);
  return rows[0] ? Number(rows[0].b) : PERSON_FILES_PER_DAY;
}
const DAY_MS = 24 * 60 * 60 * 1000;

export type ParentType = 'project' | 'task' | 'lead' | 'deal' | 'client' | 'invoice' | 'quote' | 'bill' | 'supplier' | 'ticket' | 'ticket_message' | 'library';
/** Seen through the record's own policy, not a grant over all of them: each person's own count too. */
type OwnRules = 'task' | 'ticket' | 'ticket_message';
export const COLUMN: Record<ParentType, string> = {
  project: 'project_id', task: 'task_id', lead: 'lead_id', deal: 'deal_id',
  client: 'client_id', invoice: 'invoice_id', quote: 'quote_id', bill: 'bill_id', supplier: 'supplier_id',
  ticket: 'ticket_id', ticket_message: 'ticket_message_id',
  // A company file that hangs on no record: a yes, not an id.
  library: 'in_library',
};
const LABEL: Record<ParentType, string> = {
  project: 'Project', task: 'Task', lead: 'Lead', deal: 'Deal', client: 'Client', invoice: 'Invoice', quote: 'Quote', bill: 'Bill', supplier: 'Supplier',
  ticket: 'Request', ticket_message: 'Message', library: 'Library',
};
const PARENTS = Object.keys(COLUMN) as ParentType[];
/** What each record asks for before its files are seen, added to, or anyone's removed. A task's and a request's own rules are apart. */
const RIGHTS: Record<Exclude<ParentType, OwnRules>, { module: Module; add: Action }> = {
  project: { module: 'projects', add: 'edit' },
  lead: { module: 'crm', add: 'create' },
  deal: { module: 'crm', add: 'create' },
  client: { module: 'clients', add: 'edit' },
  invoice: { module: 'invoices', add: 'create' },
  quote: { module: 'invoices', add: 'create' },
  bill: { module: 'bills', add: 'create' },
  supplier: { module: 'bills', add: 'create' },
  library: { module: 'documents', add: 'create' },
};
/** Files on these wait as drafts for a comment or note; every other record takes files directly. */
const TAKES_DRAFTS: readonly ParentType[] = ['task', 'lead', 'deal'];

const gb = (n: number) => `${Math.round(n / 1024 ** 3)} GB`;
const mb = (n: number) => `${Math.round(n / 1024 ** 2)} MB`;

// ------------------------------------------------------------------ shapes

interface Row {
  id: string; name: string; kind: FileKind; mime: string; size_bytes: number; width: number | null; height: number | null;
  draft: boolean; project_id: string | null; task_id: string | null; lead_id: string | null; deal_id: string | null;
  client_id: string | null; invoice_id: string | null; quote_id: string | null; bill_id: string | null; supplier_id: string | null;
  ticket_id: string | null; ticket_message_id: string | null; on_ticket: string | null; ticket_number: string | null; ticket_status: string | null; message_kind: string | null;
  comment_id: string | null; activity_id: string | null; uploaded_by: string; uploader: string; created_at: string;
  task_title: string | null; task_created_by: string | null; task_project_id: string | null; task_assignee_id: string | null;
  project_name: string | null; project_code: string | null;
  lead_name: string | null; deal_title: string | null; activity_subject: string | null; comment_body: string | null;
  client_name: string | null; invoice_number: string | null; quote_number: string | null; bill_number: string | null; supplier_name: string | null;
  in_library: boolean; folder_id: string | null; version_of: string; version_no: number; versions: number; all_mine: boolean;
  retention_kind: KeepKind; retention_until: string | null; legal_hold: boolean; kept: boolean; fresh: boolean;
}
export type KeepKind = 'contract' | 'signed' | 'tax_record' | 'hr' | 'general';

const SELECT = `
  select a.id, a.name, a.kind, a.mime, a.size_bytes, a.width, a.height, a.draft, a.project_id, a.task_id, a.lead_id, a.deal_id,
         a.client_id, a.invoice_id, a.quote_id, a.bill_id, a.supplier_id,
         a.ticket_id, a.ticket_message_id, tk.id as on_ticket, tk.number as ticket_number, tk.status as ticket_status, tm.kind as message_kind,
         a.comment_id, a.activity_id, a.uploaded_by, u.display_name as uploader,
         to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at,
         t.title as task_title, t.created_by as task_created_by, t.project_id as task_project_id, t.assignee_id as task_assignee_id,
         p.name as project_name, p.code as project_code,
         coalesce(l.company_name, l.person_name) as lead_name, d.title as deal_title, ac.subject as activity_subject,
         left(c.body, 80) as comment_body,
         cl.name as client_name, i.number as invoice_number, q.number as quote_number, b.number as bill_number, s.name as supplier_name,
         a.in_library, a.folder_id, a.version_of, a.version_no, vs.versions, vs.all_mine,
         a.retention_kind, a.retention_until::text as retention_until, a.legal_hold, vs.kept,
         (a.added_at > now() - interval '24 hours' and not a.draft and not a.legal_hold and not attachment_sent(a)) as fresh
    from attachments a
    -- Its versions, removed ones left out: how many, whether they are all this person's, and whether any must stay.
    cross join lateral (
      select count(*)::int as versions, coalesce(bool_and(v.uploaded_by = app_user_id()), false) as all_mine,
             coalesce(bool_or(attachment_kept(v.retention_kind, v.retention_until, v.legal_hold)), false) as kept
        from attachments v where v.company_id = a.company_id and v.version_of = a.version_of and v.deleted_at is null) vs
    join users u on u.id = a.uploaded_by
    left join tasks t on t.id = a.task_id
    left join projects p on p.id = coalesce(a.project_id, t.project_id)
    left join crm_leads l on l.id = a.lead_id
    left join crm_deals d on d.id = a.deal_id
    left join crm_activities ac on ac.id = a.activity_id
    left join task_comments c on c.id = a.comment_id
    left join clients cl on cl.id = a.client_id
    left join invoices i on i.id = a.invoice_id
    left join quotes q on q.id = a.quote_id
    left join bills b on b.id = a.bill_id
    left join suppliers s on s.id = a.supplier_id
    left join ticket_messages tm on tm.id = a.ticket_message_id
    left join tickets tk on tk.id = coalesce(a.ticket_id, tm.ticket_id)`;

/** Only the newest version of each file: what every list and search shows. */
export const NEWEST = `not exists (select 1 from attachments n where n.company_id = a.company_id and n.version_of = a.version_of and n.version_no > a.version_no and n.deleted_at is null)`;

/** The kind of record a file hangs on. */
const parentOf = (r: Row): ParentType | null =>
  PARENTS.find((t) => (r as unknown as Record<string, string | boolean | null>)[COLUMN[t]]) ?? null;

/** Whether this person edits the record a file hangs on (and so may remove anyone's file there). */
function editsParent(actor: Actor, r: Row): boolean {
  const type = parentOf(r);
  if (!type) return false;
  if (type === 'ticket' || type === 'ticket_message') return actor.can('desk', 'edit');
  if (type !== 'task') return actor.can(RIGHTS[type].module, 'edit');
  return actor.can('projects', 'edit')
    || (r.task_created_by === actor.userId && (actor.can('projects', 'create') || (r.task_project_id === null && r.task_assignee_id === actor.userId)));
}

function from(r: Row) {
  if (r.comment_id) return { type: 'comment' as const, id: r.comment_id, taskId: r.task_id, label: r.task_title, detail: r.comment_body };
  if (r.task_id) return { type: 'task' as const, id: r.task_id, taskId: r.task_id, label: r.task_title };
  if (r.activity_id) return { type: 'activity' as const, id: r.activity_id, leadId: r.lead_id, dealId: r.deal_id, label: r.activity_subject, on: r.deal_title ?? r.lead_name };
  if (r.deal_id) return { type: 'deal' as const, id: r.deal_id, label: r.deal_title };
  if (r.lead_id) return { type: 'lead' as const, id: r.lead_id, label: r.lead_name };
  if (r.client_id) return { type: 'client' as const, id: r.client_id, label: r.client_name };
  if (r.invoice_id) return { type: 'invoice' as const, id: r.invoice_id, label: r.invoice_number };
  if (r.quote_id) return { type: 'quote' as const, id: r.quote_id, label: r.quote_number };
  if (r.bill_id) return { type: 'bill' as const, id: r.bill_id, label: r.bill_number };
  if (r.supplier_id) return { type: 'supplier' as const, id: r.supplier_id, label: r.supplier_name };
  if (r.ticket_id) return { type: 'ticket' as const, id: r.ticket_id, label: r.ticket_number };
  if (r.ticket_message_id) return { type: 'ticket_message' as const, id: r.ticket_message_id, ticketId: r.on_ticket, label: r.ticket_number, staffOnly: r.message_kind === 'note' };
  if (r.in_library) return { type: 'library' as const, id: null, label: null };
  return { type: 'project' as const, id: r.project_id, label: r.project_name };
}

const shape = (actor: Actor) => (r: Row) => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  mime: r.mime,
  size: Number(r.size_bytes),
  width: r.width,
  height: r.height,
  draft: r.draft,
  commentId: r.comment_id,
  activityId: r.activity_id,
  addedBy: { id: r.uploaded_by, name: r.uploader },
  addedAt: r.created_at,
  from: from(r),
  // A closed request keeps its files, but for desk:edit (guard_ticket_file_removal, 0044).
  // Never while it is kept, whoever asks; in the library, only with documents:edit (guard_attachment_update, 0050).
  // Every version goes with it, so all of them must be this person's.
  canRemove: !r.kept && ((r.all_mine && r.ticket_status !== 'closed' && !r.in_library) || (!r.draft && editsParent(actor, r))),
  /** This one version, for good: whoever added it, or the owner, for 24 hours; then the owner alone, if it was a mistake. Never on hold (AP-026). */
  canTakeBack: r.fresh && (r.uploaded_by === actor.userId || actor.isOwner),
  canErase: actor.isOwner && !r.draft && !r.legal_hold,
  version: Number(r.version_no),
  versions: Number(r.versions),
  folderId: r.folder_id,
  /** What it is kept as, until when (null: no date), and whether it can't be removed now. */
  keep: { kind: r.retention_kind, until: r.retention_until, hold: r.legal_hold, kept: r.kept },
  /** Whether it stands on the record itself (not in a comment, note or message), and so takes versions and folders. */
  direct: standsAlone(r),
  /** Whoever added it, or edits its record: moving it, and adding a version (which also needs the right to add files). */
  canMove: standsAlone(r) && (r.uploaded_by === actor.userId || editsParent(actor, r)),
  /** Whoever edits its record sees who opened it. */
  canSeeOpens: !r.draft && editsParent(actor, r),
});
const standsAlone = (r: Row) => !r.draft && !r.comment_id && !r.activity_id && !r.ticket_message_id;
export type Attachment = ReturnType<ReturnType<typeof shape>>;

// ------------------------------------------------------------- the parent

/**
 * The record a file goes on, if this person can see it, and whether they may add files to it:
 * whoever may comment on it or edit it. A task: anyone who sees it (they may comment). A project:
 * projects:edit. A lead or deal: crm:create, the right to add a note to it. A client: clients:edit. An
 * invoice or quote: invoices:create. A bill or supplier: bills:create. The library: documents:create. A help
 * desk request: whoever may answer it, until it is closed; its messages: their author. When `adding`, someone without
 * that right is refused before the record is even looked for.
 */
export async function parentFor(sql: Sql, actor: Actor, type: unknown, id: unknown, adding = false): Promise<{ type: ParentType; id: string | true; canAdd: boolean }> {
  if (typeof type !== 'string' || !(PARENTS as readonly string[]).includes(type)) {
    throw badRequest('INVALID_PARENT', 'Say what the file is for: a project, task, lead, deal, client, invoice, quote, bill, supplier, request or the library');
  }
  const t = type as ParentType;
  if (t === 'ticket' || t === 'ticket_message') return ticketParent(sql, actor, t, id, adding);
  const canAdd = t === 'task' || actor.can(RIGHTS[t].module, RIGHTS[t].add);
  if (t !== 'task') assertCan(actor, RIGHTS[t].module, 'view');
  if (adding && !canAdd) {
    throw forbidden(t === 'project' ? 'Your role does not allow adding files to projects. Add them to a task instead.' : 'Your role does not allow adding files here.');
  }
  if (t === 'library') return { type: t, id: true, canAdd };
  if (!isUuid(id)) throw notFound(LABEL[t]);
  const table = {
    project: 'projects', task: 'tasks', lead: 'crm_leads', deal: 'crm_deals', client: 'clients', invoice: 'invoices', quote: 'quotes', bill: 'bills', supplier: 'suppliers',
  }[t];
  const { rows } = await sql.query(`select 1 from ${table} where id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound(LABEL[t]);
  return { type: t, id, canAdd };
}

/** A help desk request or one of its messages: whoever sees the request, by its own policy. */
async function ticketParent(sql: Sql, actor: Actor, type: 'ticket' | 'ticket_message', id: unknown, adding: boolean) {
  if (!isUuid(id)) throw notFound(LABEL[type]);
  const { rows } = await sql.query<{ status: string; assignee_id: string | null; author: string | null }>(
    type === 'ticket'
      ? `select status, assignee_id, null::uuid as author from tickets where id = $1::uuid`
      : `select t.status, t.assignee_id, m.author_user_id as author from ticket_messages m join tickets t on t.id = m.ticket_id where m.id = $1::uuid and m.removed_at is null`,
    [id],
  );
  const r = rows[0];
  if (!r) throw notFound(LABEL[type]);
  const canAdd = r.status !== 'closed' && (actor.can('desk', 'create') || r.assignee_id === actor.userId) && (type === 'ticket' || r.author === actor.userId);
  if (adding && r.status === 'closed') throw conflict('REQUEST_CLOSED', 'A closed request takes no more files');
  if (adding && !canAdd) throw forbidden(type === 'ticket' ? 'You can see this request but not add to it.' : 'Files go on your own messages.');
  return { type, id, canAdd };
}

// ------------------------------------------------------------------ upload

export interface UploadInput {
  on?: unknown;
  id?: unknown;
  name?: unknown;
  /** The file, base64. No type is sent: the bytes say what it is. */
  data?: unknown;
  /** For a comment or note not posted yet. */
  draft?: unknown;
  /** The folder on that record to put it in. */
  folderId?: unknown;
  /** The file this is a new version of: any version of it. */
  versionOf?: unknown;
}

/** Decode the file, refusing anything too large before decoding it. */
export function decodeFile(data: unknown): Buffer {
  if (typeof data !== 'string' || data.length === 0) throw badRequest('INVALID_FILE', 'Choose a file to add');
  if (data.length > Math.ceil((MAX_FILE_BYTES * 4) / 3) + 4) throw tooLarge();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw badRequest('INVALID_FILE', 'The file could not be read. Add it again.');
  const buf = Buffer.from(data, 'base64');
  if (buf.length > MAX_FILE_BYTES) throw tooLarge();
  if (buf.length === 0) throw badRequest('INVALID_FILE', 'That file is empty');
  return buf;
}

export const tooLarge = () => new ApiError(413, 'FILE_TOO_LARGE', 'That file is over 10 MB. Keep each file under 10 MB.');

/**
 * Add one file to a record, or as a draft for a comment or note about to be posted. `drawnFrom`, for a
 * document Axyon made (services/doc-merge.ts), names the areas it was filled from: only people who may
 * see them all can open it (doc_templates). Never taken from a request.
 */
export async function uploadAttachment(sql: Sql, deps: Deps, actor: Actor, input: UploadInput, drawnFrom: readonly string[] = []) {
  const i = input ?? {};
  const parent = await parentFor(sql, actor, i.on, i.id, true);
  if (i.draft !== undefined && typeof i.draft !== 'boolean') throw badRequest('INVALID_FILE', 'Draft must be true or false');
  const draft = i.draft === true;
  if (draft && !TAKES_DRAFTS.includes(parent.type)) throw badRequest('INVALID_PARENT', `${LABEL[parent.type]}s take files directly, not on comments`);
  if (typeof i.name !== 'string' || !i.name.trim() || i.name.length > 255) throw badRequest('INVALID_FILE', 'Give the file a name (under 255 characters)');

  const place = await placeFor(sql, actor, parent, draft, i);

  const buf = decodeFile(i.data);
  const type = identifyFile(buf, i.name);
  const name = cleanName(i.name, type.ext);

  // One upload at a time per company while the space is counted, so two can't both squeeze in.
  await sql.query(`select pg_advisory_xact_lock(hashtext('attachments:' || $1::text))`, [actor.companyId]);
  if (draft) {
    const { rows } = await sql.query<{ here: number; all: number }>(
      `select count(*) filter (where ${COLUMN[parent.type]} = $2::uuid)::int as here, count(*)::int as all
         from attachments where draft and deleted_at is null and uploaded_by = $1::uuid`,
      [actor.userId, parent.id],
    );
    if (rows[0]!.here >= MAX_FILES_PER_POST) throw badRequest('TOO_MANY_FILES', `A comment or note can carry up to ${MAX_FILES_PER_POST} files.`);
    if (rows[0]!.all >= MAX_WAITING_FILES) {
      throw badRequest('TOO_MANY_FILES', `You have ${MAX_WAITING_FILES} files waiting to be posted. Post those comments or notes, or remove the files, first.`);
    }
  }
  if (parent.type === 'ticket_message') {
    const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from attachments where ticket_message_id = $1::uuid and deleted_at is null`, [parent.id]);
    if (rows[0]!.n >= MAX_FILES_PER_POST) throw badRequest('TOO_MANY_FILES', `A message can carry up to ${MAX_FILES_PER_POST} files.`);
  }
  // This person's share first: everything they added in the last 24 hours, removed files included.
  const since = new Date(deps.now().getTime() - DAY_MS).toISOString();
  const { rows: mine } = await sql.query<{ added: string }>(`select attachment_bytes_added_since($1::timestamptz)::text as added`, [since]);
  const share = await personDailyShare(sql);
  if (Number(mine[0]!.added) + buf.length > share) {
    throw new ApiError(422, 'FILE_SHARE_USED', `You’ve added ${mb(share)} of files in the last 24 hours, the most one person can add in a day. Try again tomorrow.`);
  }
  const { rows: used } = await sql.query<{ used: string }>(`select attachment_bytes_used()::text as used`);
  if (Number(used[0]!.used) + buf.length > COMPANY_FILE_SPACE) {
    throw new ApiError(422, 'FILE_SPACE_FULL', `Your company’s ${gb(COMPANY_FILE_SPACE)} of space for files is full. Remove files you no longer need, and ask the company owner to free the space they held (Settings › Company details).`);
  }

  const id = deps.newId();
  // Read again under the lock: the file may have been removed, or its folder put away, while this one was on its way.
  if (place.versionOf || place.folderId) await placeFor(sql, actor, parent, draft, i);
  const sha256 = createHash('sha256').update(buf).digest();
  await sql.query(
    `insert into attachments (id, company_id, ${COLUMN[parent.type]}, draft, name, kind, mime, size_bytes, sha256, width, height, uploaded_by, created_at, version_of, folder_id, drawn_from)
     values ($1::uuid, $2::uuid, $3::${parent.type === 'library' ? 'boolean' : 'uuid'}, $4::boolean, $5, $6, $7, $8::int, $9::bytea, $10::int, $11::int, $12::uuid, $13::timestamptz, $14::uuid, $15::uuid, $16::text[])`,
    [id, actor.companyId, parent.id, draft, name, type.kind, type.mime, buf.length, sha256, type.width ?? null, type.height ?? null, actor.userId, deps.now().toISOString(), place.versionOf, place.folderId, drawnFrom],
  );
  await sql.query(`insert into attachment_blobs (attachment_id, company_id, bytes) values ($1::uuid, $2::uuid, $3::bytea)`, [id, actor.companyId, buf]);
  await audit(sql, actor, 'attachment.uploaded', 'attachment', id, {
    // Not its name: the audit log can't be changed, and a name may have to go (AP-026). It is on the file itself.
    kind: type.kind, bytes: buf.length, sha256: sha256.toString('hex'), on: parent.type, onId: parent.id === true ? null : parent.id, draft,
    ...(place.folderId ? { folder: place.folderId } : {}), ...(place.versionOf ? { versionOf: place.versionOf } : {}),
  });
  return (await rowsWhere(sql, actor, `a.id = $1::uuid`, [id]))[0]!;
}

/**
 * Where on its record a file goes: a folder of that record, or as the next version of a file already
 * there (which decides the folder). The database checks both again and gives the number (0050).
 */
async function placeFor(sql: Sql, actor: Actor, parent: { type: ParentType; id: string | true }, draft: boolean, i: UploadInput): Promise<{ versionOf: string | null; folderId: string | null }> {
  const versionOf = i.versionOf ?? null;
  const folderId = i.folderId ?? null;
  if (versionOf === null && folderId === null) return { versionOf: null, folderId: null };
  if (versionOf !== null && folderId !== null) throw badRequest('INVALID_FILE', 'A new version stays in the folder its file is in');
  if (draft || parent.type === 'ticket_message') throw badRequest('INVALID_FILE', 'Files on comments, notes and messages have no folders or versions');
  if (folderId !== null) {
    const { rows } = isUuid(folderId)
      ? await sql.query(`select 1 from file_folders where id = $1::uuid and ${COLUMN[parent.type]} = $2 and archived_at is null`, [folderId, parent.id]) : { rows: [] };
    if (!rows[0]) throw notFound('Folder');
    return { versionOf: null, folderId: folderId as string };
  }
  if (!isUuid(versionOf)) throw notFound('File');
  const [file] = await rowsWhere(sql, actor, `a.id = $1::uuid and a.deleted_at is null and not a.draft and a.${COLUMN[parent.type]} = $2`, [versionOf, parent.id], 1);
  if (!file || !file.direct) throw notFound('File');
  const { rows } = await sql.query<{ id: string; mine: boolean }>(
    `select f.id, f.uploaded_by = $2::uuid as mine from attachments f where f.id = (select version_of from attachments where id = $1::uuid)`, [versionOf, actor.userId]);
  // Whoever first added the file, or edits its record (canSeeOpens is that same right).
  if (!rows[0]!.mine && !file.canSeeOpens) throw forbidden('A new version is added by whoever added the file, or by someone who can edit this.');
  return { versionOf: rows[0]!.id, folderId: null };
}

export async function rowsWhere(sql: Sql, actor: Actor, where: string, params: unknown[], limit = 500) {
  const { rows } = await sql.query<Row>(`${SELECT} where ${where} order by a.created_at desc, a.id limit ${limit}`, params);
  return rows.map(shape(actor));
}

// --------------------------------------------------------------- posting

/**
 * Put the files this person added as drafts onto the comment or note they are posting, in the same
 * transaction. Refused unless every file is theirs, still a draft, and for this same record.
 */
export async function postDrafts(sql: Sql, actor: Actor, ids: unknown, target: { taskId: string; commentId: string } | { leadId: string | null; dealId: string | null; activityId: string }): Promise<number> {
  const list = fileIds(ids);
  if (list.length === 0) return 0;
  const [column, parentId, postColumn, postId] = 'commentId' in target
    ? ['task_id', target.taskId, 'comment_id', target.commentId]
    : target.dealId ? ['deal_id', target.dealId, 'activity_id', target.activityId] : ['lead_id', target.leadId!, 'activity_id', target.activityId];
  const { rows } = await sql.query<{ id: string }>(
    `update attachments set draft = false, ${postColumn} = $4::uuid
      where id = any($1::uuid[]) and draft and deleted_at is null and uploaded_by = $2::uuid and ${column} = $3::uuid
      returning id`,
    [list, actor.userId, parentId, postId],
  );
  if (rows.length !== list.length) throw badRequest('FILE_NOT_READY', 'One of the files was removed or hasn’t finished adding. Add it again, then post.');
  return rows.length;
}

/** The ids of files sent with a comment or note: at most five, each once. */
export function fileIds(ids: unknown): string[] {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids) || !ids.every(isUuid)) throw badRequest('INVALID_FILE', 'The files sent were not understood. Add them again.');
  if (new Set(ids).size !== ids.length) throw badRequest('INVALID_FILE', 'The same file was sent twice');
  if (ids.length > MAX_FILES_PER_POST) throw badRequest('TOO_MANY_FILES', `A comment or note can carry up to ${MAX_FILES_PER_POST} files.`);
  return ids as string[];
}

// ----------------------------------------------------------------- lists

/**
 * Every file on a record and what hangs under it: a project and its tasks and their comments; a task
 * and its comments; a deal and its notes; a lead, its notes, and its deals and theirs. A client, invoice,
 * quote, bill or supplier, and the library: its own files alone. A request and its messages. Never the bytes.
 * `drafts` are this person's own files waiting for a comment or note on the record.
 */
export async function listAttachments(sql: Sql, actor: Actor, q: { on?: unknown; id?: unknown }) {
  const parent = await parentFor(sql, actor, q.on, q.id);
  const nested: Partial<Record<ParentType, string>> = {
    project: `(a.project_id = $1::uuid or a.task_id in (select id from tasks where project_id = $1::uuid))`,
    lead: `(a.lead_id = $1::uuid or a.deal_id in (select id from crm_deals where lead_id = $1::uuid))`,
    ticket: `(a.ticket_id = $1::uuid or a.ticket_message_id in (select id from ticket_messages where ticket_id = $1::uuid))`,
  };
  const where = nested[parent.type] ?? `a.${COLUMN[parent.type]} = $1::${parent.type === 'library' ? 'boolean' : 'uuid'}`;
  const files = await rowsWhere(sql, actor, `${where} and not a.draft and a.deleted_at is null and ${NEWEST}`, [parent.id]);
  const drafts = !TAKES_DRAFTS.includes(parent.type) ? [] : await rowsWhere(sql, actor, `a.${COLUMN[parent.type]} = $1::uuid and a.draft and a.deleted_at is null and a.uploaded_by = $2::uuid`, [parent.id, actor.userId], MAX_FILES_PER_POST * 4);
  // Files here are tax records, which nobody can remove for this many years: said before one is added.
  const taxed = parent.type === 'invoice' || parent.type === 'bill';
  const { rows: [tax] } = taxed ? await sql.query<{ y: number }>(`select retention_years($1::uuid, 'tax_record') as y`, [actor.companyId]) : { rows: [] };
  const erased = await erasedWhere(sql, `(${where})`, [parent.id]);
  return { files, drafts, erased, canAdd: parent.canAdd, keptYears: tax ? Number(tax.y) : null, ...(await foldersOn(sql, actor, parent)), maxBytes: MAX_FILE_BYTES, maxPerPost: MAX_FILES_PER_POST };
}

/**
 * Files added by mistake that were taken out, newest first, for whoever sees the record they were on: what
 * each was, who added it, who took it out, when and why. Their contents are gone; this can't be changed.
 */
export async function erasedWhere(sql: Sql, where: string, params: unknown[]) {
  const { rows } = await sql.query<{ id: string; how: 'taken_back' | 'mistake'; name: string | null; size_bytes: number; sha: string; version_no: number; kept_as: KeepKind; reason: string | null; name_by: string | null; name_reason: string | null; name_at: string | null; added_by: string; added_at: string; removed_by: string; removed_at: string }>(
    `select e.attachment_id as id, e.how, e.name, e.size_bytes, encode(e.sha256, 'hex') as sha, e.version_no, e.kept_as, e.reason, z.display_name as name_by, e.name_reason, to_char(e.name_removed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as name_at, x.display_name as added_by, y.display_name as removed_by,
            to_char(e.added_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as added_at, to_char(e.removed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as removed_at
       from file_erasures e join attachments a on a.id = e.attachment_id join users x on x.id = e.added_by join users y on y.id = e.removed_by left join users z on z.id = e.name_removed_by
      where ${where} order by e.removed_at desc, e.attachment_id limit 200`, params);
  return rows.map((r) => ({
    id: r.id, how: r.how, name: r.name, size: Number(r.size_bytes), sha256: r.sha, version: Number(r.version_no), keptAs: r.kept_as, reason: r.reason,
    nameRemoved: r.name_by ? { by: r.name_by, at: r.name_at!, reason: r.name_reason! } : null,
    addedBy: r.added_by, addedAt: r.added_at, removedBy: r.removed_by, removedAt: r.removed_at,
  }));
}

/** The folders on a record, and whether this person may make one there: whoever may add files; in the library, documents:edit. */
export async function foldersOn(sql: Sql, actor: Actor, parent: { type: ParentType; id: string | true; canAdd: boolean }) {
  const canAddFolder = parent.type === 'library' ? actor.can('documents', 'edit') : parent.canAdd && parent.type !== 'ticket_message';
  if (parent.type === 'ticket_message') return { folders: [], canAddFolder };
  const { rows } = await sql.query<{ id: string; name: string; parent_id: string | null; created_by: string; can_edit: boolean }>(
    `select f.id, f.name, f.parent_folder_id as parent_id, f.created_by,
            attachment_parent_editable(f.project_id, f.task_id, f.lead_id, f.deal_id, f.client_id, f.invoice_id, f.quote_id, f.bill_id, f.supplier_id, f.ticket_id, null, f.in_library) as can_edit
       from file_folders f where f.${COLUMN[parent.type]} = $1 and f.archived_at is null order by lower(f.name), f.id`, [parent.id]);
  return {
    folders: rows.map((f) => ({ id: f.id, name: f.name, parentId: f.parent_id, canEdit: f.can_edit || (parent.type !== 'library' && f.created_by === actor.userId) })),
    canAddFolder,
  };
}

/** Files whose name holds what was typed, newest first, among those this person can see. For the command bar. */
export async function searchAttachments(sql: Sql, actor: Actor, text: unknown) {
  const q = typeof text === 'string' ? text.trim().toLowerCase() : '';
  if (q.length < 2) return [];
  if (q.length > 100) throw badRequest('INVALID_SEARCH', 'Search for under 100 characters');
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await rowsWhere(sql, actor, `lower(a.name) like $1 escape '\\' and not a.draft and a.deleted_at is null and ${NEWEST}`, [like], 8);
  return rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, size: r.size, addedAt: r.addedAt, from: r.from }));
}

// ------------------------------------------------------------- the bytes

/**
 * One file's bytes, if this person can see the record it hangs on (and, for a draft, added it). Opening
 * a document is recorded in the audit trail; a picture is recorded only when downloaded, not when shown.
 */
export async function readAttachment(sql: Sql, actor: Actor, id: string, inline: boolean) {
  if (!isUuid(id)) throw notFound('File');
  const [file] = await rowsWhere(sql, actor, `a.id = $1::uuid and a.deleted_at is null`, [id], 1);
  if (!file) throw notFound('File');
  // The same rule as the database's: the record's own permission, or the draft's owner.
  // A task's title and a request's number are never empty, so a missing one means the record itself isn't visible to this person.
  const f = file.from;
  const allowed = file.draft
    ? file.addedBy.id === actor.userId
    : f.type === 'task' || f.type === 'comment' || f.type === 'ticket' || f.type === 'ticket_message' ? f.label !== null
      : actor.can(f.type === 'activity' ? 'crm' : RIGHTS[f.type].module, 'view');
  if (!allowed) throw notFound('File');
  const { rows } = await sql.query<{ b64: string }>(`select encode(bytes, 'base64') as b64 from attachment_blobs where attachment_id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('File');
  const shown = inline && (file.kind === 'image' || file.kind === 'pdf');
  if (file.kind !== 'image' || !shown) {
    await audit(sql, actor, 'attachment.downloaded', 'attachment', id, { kind: file.kind, opened: shown ? 'in the browser' : 'downloaded', ...(file.versions > 1 ? { version: file.version } : {}) });
    // Who opened it: one row a day for each person, counted by the database (0050). The same openings as above.
    if (!file.draft) {
      await sql.query(
        `insert into file_opens (company_id, attachment_id, user_id) values ($1::uuid, $2::uuid, $3::uuid)
         on conflict (attachment_id, user_id, day) do update set opens = file_opens.opens + 1`, [actor.companyId, id, actor.userId]);
    }
  }
  return { name: file.name, mime: file.mime, kind: file.kind, inline: shown, bytes: Buffer.from(rows[0].b64, 'base64') };
}

// ---------------------------------------------------------------- remove

/**
 * Remove a file, every version with it: by the person who added it, or by someone who edits its record.
 * Never while it is kept (a date still to come, an open contract, a legal hold), whoever asks: a file added
 * by mistake is taken out another way (services/document-store.ts). It stays in the record of who did what.
 */
export async function removeAttachment(sql: Sql, actor: Actor, id: string) {
  if (!isUuid(id)) throw notFound('File');
  const [file] = await rowsWhere(sql, actor, `a.id = $1::uuid and a.deleted_at is null`, [id], 1);
  if (!file) throw notFound('File');
  if (file.keep.kept) throw keptError(file.keep);
  if (!file.canRemove) throw forbidden('You can remove files you added. Ask someone who can edit this to remove others.');
  // The same lock as uploads: no version is added while the others go.
  await sql.query(`select pg_advisory_xact_lock(hashtext('attachments:' || $1::text))`, [actor.companyId]);
  const { rows } = await sql.query<{ id: string }>(
    `update attachments set deleted_at = now(), deleted_by = $2::uuid
      where company_id = $3::uuid and version_of = (select version_of from attachments where id = $1::uuid) and deleted_at is null returning id`, [id, actor.userId, actor.companyId]);
  if (!rows[0]) throw notFound('File');
  await audit(sql, actor, 'attachment.removed', 'attachment', id, { kind: file.kind, on: file.from.type, draft: file.draft, ...(rows.length > 1 ? { versions: rows.length } : {}) });
  return { id, removed: true };
}

/** Why a kept file can't be removed, in words. */
export function keptError(keep: { kind: KeepKind; until: string | null; hold: boolean }): ApiError {
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  return conflict('FILE_KEPT', keep.hold ? 'This file is on hold, so it can’t be removed until the hold is lifted.'
    : keep.until ? `This file is kept until ${day(keep.until)}, so it can’t be removed before then.`
      : `This file is kept until ${keep.kind === 'hr' ? 'some years after the person leaves' : 'some years after the contract ends'}, so it can’t be removed yet.`);
}

// ------------------------------------------------------- space for files

const countOf = (v: string | number | null | undefined) => Number(v ?? 0);

/**
 * How the company's space for files is used, and by whom: for the owner alone. Per person, the bytes
 * in files shown, waiting for a comment or note, and removed but still counted, and what they added
 * in the last 24 hours. `canFree` is what freeing would give back: removed files still counted, and
 * files waiting more than a day.
 */
export async function fileSpace(sql: Sql, deps: Deps, actor: Actor) {
  if (!actor.isOwner) throw forbidden('Only the company owner can see who uses the space for files.');
  const dayAgo = new Date(deps.now().getTime() - DAY_MS).toISOString();
  const { rows } = await sql.query<{ user_id: string; name: string | null; shown: string; waiting: string; stale: string; removed: string; added_recently: string }>(
    `select s.user_id, u.display_name as name, s.shown::text, s.waiting::text, s.waiting_stale::text as stale, s.removed::text, s.added_recently::text
       from attachment_space_by_person($1::timestamptz) s
       left join users u on u.id = s.user_id`,
    [dayAgo],
  );
  const { rows: used } = await sql.query<{ used: string }>(`select attachment_bytes_used()::text as used`);
  const people = rows
    .map((r) => ({
      id: r.user_id,
      name: r.name ?? 'Someone who has left',
      shown: countOf(r.shown),
      waiting: countOf(r.waiting),
      removed: countOf(r.removed),
      addedToday: countOf(r.added_recently),
    }))
    .filter((p) => p.shown + p.waiting + p.removed + p.addedToday > 0)
    .sort((a, b) => b.shown + b.waiting + b.removed - (a.shown + a.waiting + a.removed) || a.name.localeCompare(b.name));
  return {
    allowance: COMPANY_FILE_SPACE,
    used: countOf(used[0]?.used),
    perPersonPerDay: await personDailyShare(sql),
    perPersonPerDayLimits: { min: PERSON_FILES_PER_DAY_MIN, max: COMPANY_FILE_SPACE, recommended: PERSON_FILES_PER_DAY },
    canFree: rows.reduce((n, r) => n + countOf(r.removed) + countOf(r.stale), 0),
    people,
  };
}

/** The owner sets how much one person may add in 24 hours: 10 MB up to the company's whole space. */
export async function setPersonDailyShare(sql: Sql, deps: Deps, actor: Actor, input: { bytes?: unknown }) {
  if (!actor.isOwner) throw forbidden('Only the company owner can change how much each person may add.');
  const bytes = input?.bytes;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < PERSON_FILES_PER_DAY_MIN || bytes > COMPANY_FILE_SPACE) {
    throw badRequest('INVALID_LIMIT', `Choose between ${mb(PERSON_FILES_PER_DAY_MIN)} and ${gb(COMPANY_FILE_SPACE)} a day`);
  }
  const before = await personDailyShare(sql);
  await sql.query(
    `insert into file_space_policy (company_id, person_daily_bytes, updated_by, updated_at) values ($1::uuid, $2::bigint, $3::uuid, $4::timestamptz)
     on conflict (company_id) do update set person_daily_bytes = excluded.person_daily_bytes, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    [actor.companyId, bytes, actor.userId, deps.now().toISOString()],
  );
  if (before !== bytes) await audit(sql, actor, 'attachment.daily_share_changed', 'company', actor.companyId, { from: before, to: bytes });
  return fileSpace(sql, deps, actor);
}

/**
 * Free the space held by removed files and by files waiting more than a day for a comment or note
 * that was never posted: for the owner alone, and recorded in the audit trail. Their bytes are deleted
 * from the database for good; who added and removed each file stays, with who freed it and when.
 */
export async function freeFileSpace(sql: Sql, deps: Deps, actor: Actor) {
  if (!actor.isOwner) throw forbidden('Only the company owner can free the space for files.');
  // The same lock as uploads, so an upload's count never sees half of it.
  await sql.query(`select pg_advisory_xact_lock(hashtext('attachments:' || $1::text))`, [actor.companyId]);
  const dayAgo = new Date(deps.now().getTime() - DAY_MS).toISOString();
  const { rows } = await sql.query<{ removed_files: number; waiting_files: number; bytes: string; counted_bytes: string }>(
    `select removed_files, waiting_files, bytes::text, counted_bytes::text from free_attachment_space($1::timestamptz)`,
    [dayAgo],
  );
  const r = rows[0]!;
  const result = { removedFiles: Number(r.removed_files), waitingFiles: Number(r.waiting_files), freed: countOf(r.counted_bytes), deleted: countOf(r.bytes) };
  if (result.removedFiles + result.waitingFiles > 0) {
    await audit(sql, actor, 'attachment.space_freed', 'company', actor.companyId, result);
  }
  return result;
}
