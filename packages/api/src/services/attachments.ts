import { createHash } from 'node:crypto';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit } from './books.js';
import { cleanName, identifyFile, type FileKind } from './filetype.js';
import { assertCan, type Action, type Actor, type Module } from './permissions.js';
import { isUuid } from './validate.js';

// Files on tasks and their comments, on projects, on CRM leads, deals and their notes, and on clients,
// invoices, quotes, bills and suppliers, and on help desk requests and their messages: one shared
// feature. Row-level security (migrations 0020, 0030 and 0044) checks the same rules again.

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

export type ParentType = 'project' | 'task' | 'lead' | 'deal' | 'client' | 'invoice' | 'quote' | 'bill' | 'supplier' | 'ticket' | 'ticket_message';
/** Seen through the record's own policy, not a grant over all of them: each person's own count too. */
type OwnRules = 'task' | 'ticket' | 'ticket_message';
const COLUMN: Record<ParentType, string> = {
  project: 'project_id', task: 'task_id', lead: 'lead_id', deal: 'deal_id',
  client: 'client_id', invoice: 'invoice_id', quote: 'quote_id', bill: 'bill_id', supplier: 'supplier_id',
  ticket: 'ticket_id', ticket_message: 'ticket_message_id',
};
const LABEL: Record<ParentType, string> = {
  project: 'Project', task: 'Task', lead: 'Lead', deal: 'Deal', client: 'Client', invoice: 'Invoice', quote: 'Quote', bill: 'Bill', supplier: 'Supplier',
  ticket: 'Request', ticket_message: 'Message',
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
}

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
         cl.name as client_name, i.number as invoice_number, q.number as quote_number, b.number as bill_number, s.name as supplier_name
    from attachments a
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

/** The kind of record a file hangs on. */
const parentOf = (r: Row): ParentType | null =>
  PARENTS.find((t) => (r as unknown as Record<string, string | null>)[COLUMN[t]]) ?? null;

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
  canRemove: (r.uploaded_by === actor.userId && r.ticket_status !== 'closed') || (!r.draft && editsParent(actor, r)),
});
export type Attachment = ReturnType<ReturnType<typeof shape>>;

// ------------------------------------------------------------- the parent

/**
 * The record a file goes on, if this person can see it, and whether they may add files to it:
 * whoever may comment on it or edit it. A task: anyone who sees it (they may comment). A project:
 * projects:edit. A lead or deal: crm:create, the right to add a note to it. A client: clients:edit. An
 * invoice or quote: invoices:create. A bill or supplier: bills:create. A help
 * desk request: whoever may answer it, until it is closed; its messages: their author. When `adding`, someone without
 * that right is refused before the record is even looked for.
 */
async function parentFor(sql: Sql, actor: Actor, type: unknown, id: unknown, adding = false): Promise<{ type: ParentType; id: string; canAdd: boolean }> {
  if (typeof type !== 'string' || !(PARENTS as readonly string[]).includes(type)) {
    throw badRequest('INVALID_PARENT', 'Say what the file is for: a project, task, lead, deal, client, invoice, quote, bill, supplier or request');
  }
  const t = type as ParentType;
  if (t === 'ticket' || t === 'ticket_message') return ticketParent(sql, actor, t, id, adding);
  const canAdd = t === 'task' || actor.can(RIGHTS[t].module, RIGHTS[t].add);
  if (t !== 'task') assertCan(actor, RIGHTS[t].module, 'view');
  if (adding && !canAdd) {
    throw forbidden(t === 'project' ? 'Your role does not allow adding files to projects. Add them to a task instead.' : 'Your role does not allow adding files here.');
  }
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

/** Add one file to a record, or as a draft for a comment or note about to be posted. */
export async function uploadAttachment(sql: Sql, deps: Deps, actor: Actor, input: UploadInput) {
  const i = input ?? {};
  const parent = await parentFor(sql, actor, i.on, i.id, true);
  if (i.draft !== undefined && typeof i.draft !== 'boolean') throw badRequest('INVALID_FILE', 'Draft must be true or false');
  const draft = i.draft === true;
  if (draft && !TAKES_DRAFTS.includes(parent.type)) throw badRequest('INVALID_PARENT', `${LABEL[parent.type]}s take files directly, not on comments`);
  if (typeof i.name !== 'string' || !i.name.trim() || i.name.length > 255) throw badRequest('INVALID_FILE', 'Give the file a name (under 255 characters)');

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
  const sha256 = createHash('sha256').update(buf).digest();
  await sql.query(
    `insert into attachments (id, company_id, ${COLUMN[parent.type]}, draft, name, kind, mime, size_bytes, sha256, width, height, uploaded_by, created_at)
     values ($1::uuid, $2::uuid, $3::uuid, $4::boolean, $5, $6, $7, $8::int, $9::bytea, $10::int, $11::int, $12::uuid, $13::timestamptz)`,
    [id, actor.companyId, parent.id, draft, name, type.kind, type.mime, buf.length, sha256, type.width ?? null, type.height ?? null, actor.userId, deps.now().toISOString()],
  );
  await sql.query(`insert into attachment_blobs (attachment_id, company_id, bytes) values ($1::uuid, $2::uuid, $3::bytea)`, [id, actor.companyId, buf]);
  await audit(sql, actor, 'attachment.uploaded', 'attachment', id, {
    name, kind: type.kind, bytes: buf.length, sha256: sha256.toString('hex'), on: parent.type, onId: parent.id, draft,
  });
  return (await rowsWhere(sql, actor, `a.id = $1::uuid`, [id]))[0]!;
}

async function rowsWhere(sql: Sql, actor: Actor, where: string, params: unknown[], limit = 500) {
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
 * quote, bill or supplier: its own files alone. A request and its messages. Never the bytes.
 * `drafts` are this person's own files waiting for a comment or note on the record.
 */
export async function listAttachments(sql: Sql, actor: Actor, q: { on?: unknown; id?: unknown }) {
  const parent = await parentFor(sql, actor, q.on, q.id);
  const nested: Partial<Record<ParentType, string>> = {
    project: `(a.project_id = $1::uuid or a.task_id in (select id from tasks where project_id = $1::uuid))`,
    lead: `(a.lead_id = $1::uuid or a.deal_id in (select id from crm_deals where lead_id = $1::uuid))`,
    ticket: `(a.ticket_id = $1::uuid or a.ticket_message_id in (select id from ticket_messages where ticket_id = $1::uuid))`,
  };
  const where = nested[parent.type] ?? `a.${COLUMN[parent.type]} = $1::uuid`;
  const files = await rowsWhere(sql, actor, `${where} and not a.draft and a.deleted_at is null`, [parent.id]);
  const drafts = !TAKES_DRAFTS.includes(parent.type) ? [] : await rowsWhere(sql, actor, `a.${COLUMN[parent.type]} = $1::uuid and a.draft and a.deleted_at is null and a.uploaded_by = $2::uuid`, [parent.id, actor.userId], MAX_FILES_PER_POST * 4);
  return { files, drafts, canAdd: parent.canAdd, maxBytes: MAX_FILE_BYTES, maxPerPost: MAX_FILES_PER_POST };
}

/** Files whose name holds what was typed, newest first, among those this person can see. For the command bar. */
export async function searchAttachments(sql: Sql, actor: Actor, text: unknown) {
  const q = typeof text === 'string' ? text.trim().toLowerCase() : '';
  if (q.length < 2) return [];
  if (q.length > 100) throw badRequest('INVALID_SEARCH', 'Search for under 100 characters');
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await rowsWhere(sql, actor, `lower(a.name) like $1 escape '\\' and not a.draft and a.deleted_at is null`, [like], 8);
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
    await audit(sql, actor, 'attachment.downloaded', 'attachment', id, { name: file.name, kind: file.kind, opened: shown ? 'in the browser' : 'downloaded' });
  }
  return { name: file.name, mime: file.mime, kind: file.kind, inline: shown, bytes: Buffer.from(rows[0].b64, 'base64') };
}

// ---------------------------------------------------------------- remove

/** Remove a file: by the person who added it, or by someone who edits its record. It stays in the record of who did what. */
export async function removeAttachment(sql: Sql, actor: Actor, id: string) {
  if (!isUuid(id)) throw notFound('File');
  const [file] = await rowsWhere(sql, actor, `a.id = $1::uuid and a.deleted_at is null`, [id], 1);
  if (!file) throw notFound('File');
  if (!file.canRemove) throw forbidden('You can remove files you added. Ask someone who can edit this to remove others.');
  const { rows } = await sql.query(`update attachments set deleted_at = now(), deleted_by = $2::uuid where id = $1::uuid and deleted_at is null returning id`, [id, actor.userId]);
  if (!rows[0]) throw notFound('File');
  await audit(sql, actor, 'attachment.removed', 'attachment', id, { name: file.name, kind: file.kind, on: file.from.type, draft: file.draft });
  return { id, removed: true };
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
