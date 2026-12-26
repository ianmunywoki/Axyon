import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { COLUMN, erasedWhere, foldersOn, keptError, NEWEST, parentFor, rowsWhere, type Attachment, type KeepKind } from './attachments.js';
import { audit } from './books.js';
import { madeFrom } from './doc-merge.js';
import { assertCan, type Actor } from './permissions.js';
import { assertDate, isUuid, kenyaDate } from './validate.js';

// Documents, part 1 (DOC-1; migration 0050): every file a person can see in one list, folders, a file's
// versions, how long each file is kept, legal holds, and who opened a file. Adding, reading and removing
// files stay in services/attachments.ts. The database checks every rule here again, and works out
// versions and dates itself.

export const KEEP_KINDS: readonly KeepKind[] = ['tax_record', 'contract', 'signed', 'hr', 'general'];
/**
 * The figures Axyon starts with, and the least the law allows where it sets one (docs/DECISIONS.md,
 * 24 Dec 2026, with the sources and what the accountant and advocate must confirm).
 */
export const KEEP_START: Record<KeepKind, number | null> = { tax_record: 7, contract: 7, signed: 7, hr: 5, general: null };
export const KEEP_LEAST: Record<KeepKind, number> = { tax_record: 5, contract: 1, signed: 1, hr: 5, general: 1 };
export const KEEP_MOST = 30;
/** Files the Files page lists, newest first. */
export const FILES_LISTED = 1000;
const FOLDER_DEPTH = 5;
/** Folders on one record, and made by one person in 24 hours (guard_file_folder, 0050). */
export const FOLDERS_MOST = 200;

const lockFiles = (sql: Sql, actor: Actor) => sql.query(`select pg_advisory_xact_lock(hashtext('attachments:' || $1::text))`, [actor.companyId]);

// ------------------------------------------------------------------- list

/** Every file this person can see, on any record or in the library, newest first. Never the bytes. */
export async function listFiles(sql: Sql, actor: Actor) {
  assertCan(actor, 'documents', 'view');
  const rows = await rowsWhere(sql, actor, `not a.draft and a.deleted_at is null and ${NEWEST}`, [], FILES_LISTED + 1);
  return { files: rows.slice(0, FILES_LISTED), more: rows.length > FILES_LISTED };
}

// ---------------------------------------------------------------- folders

/** One line of text for a folder's name: what the database accepts (file_folders, 0050). */
function folderName(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('INVALID_FOLDER', 'Give the folder a name');
  // eslint-disable-next-line no-control-regex
  const name = value.replace(/[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  if (!name) throw badRequest('INVALID_FOLDER', 'Give the folder a name');
  if (name.length > 120) throw badRequest('TOO_LONG', 'The folder’s name is too long (keep it under 120 characters)');
  if (/[/\\]/.test(name)) throw badRequest('INVALID_FOLDER', 'A folder’s name can’t have / or \\ in it');
  return name;
}

interface FolderRow { id: string; name: string; parent_folder_id: string | null; created_by: string; in_library: boolean; can_edit: boolean }

async function folderFor(sql: Sql, actor: Actor, id: unknown): Promise<FolderRow> {
  const { rows } = isUuid(id) ? await sql.query<FolderRow>(
    `select f.id, f.name, f.parent_folder_id, f.created_by, f.in_library,
            attachment_parent_editable(f.project_id, f.task_id, f.lead_id, f.deal_id, f.client_id, f.invoice_id, f.quote_id, f.bill_id, f.supplier_id, f.ticket_id, null, f.in_library) as can_edit
       from file_folders f where f.id = $1::uuid and f.archived_at is null`, [id]) : { rows: [] };
  const f = rows[0];
  if (!f) throw notFound('Folder');
  if (!f.can_edit && (f.in_library || f.created_by !== actor.userId)) throw forbidden('You can change folders you made. Ask someone who can edit this to change others.');
  return f;
}

/** Whether a live folder of this name is already in that place (the database's own unique index decides). */
async function assertFreeName(sql: Sql, column: string, parentId: string | true, up: string | null, name: string, except: string | null) {
  const { rows } = await sql.query(
    `select 1 from file_folders where ${column} = $1 and parent_folder_id is not distinct from $2::uuid and lower(name) = lower($3) and archived_at is null and id is distinct from $4::uuid`,
    [parentId, up, name, except]);
  if (rows[0]) throw conflict('FOLDER_EXISTS', `There is already a folder called “${name}” here`);
}

/** Make a folder on a record, or inside one of its folders: whoever may add files there; in the library, documents:edit. */
export async function createFolder(sql: Sql, deps: Deps, actor: Actor, input: { on?: unknown; id?: unknown; name?: unknown; parentId?: unknown }) {
  if (input.on === 'library') assertCan(actor, 'documents', 'edit');
  const parent = await parentFor(sql, actor, input.on, input.id, input.on !== 'library');
  if (parent.type === 'ticket_message') throw badRequest('INVALID_PARENT', 'Messages have no folders. Make one on the request.');
  const name = folderName(input.name);
  const column = COLUMN[parent.type];
  await lockFiles(sql, actor);
  let up: string | null = null;
  if (input.parentId !== undefined && input.parentId !== null) {
    if (!isUuid(input.parentId)) throw notFound('Folder');
    up = input.parentId;
    let at: string | null = up;
    for (let depth = 2; at; depth++) {
      const { rows }: { rows: { up: string | null }[] } = await sql.query<{ up: string | null }>(`select parent_folder_id as up from file_folders where id = $1::uuid and ${column} = $2 and archived_at is null`, [at, parent.id]);
      if (!rows[0]) throw notFound('Folder');
      if (depth > FOLDER_DEPTH) throw badRequest('TOO_DEEP', `Folders go ${FOLDER_DEPTH} deep at most`);
      at = rows[0].up;
    }
  }
  await assertFreeName(sql, column, parent.id, up, name, null);
  const { rows: [made] } = await sql.query<{ here: number; mine: number }>(
    `select (select count(*) from file_folders where ${column} = $1 and archived_at is null)::int as here,
            (select count(*) from file_folders where created_by = $2::uuid and created_at > now() - interval '24 hours')::int as mine`, [parent.id, actor.userId]);
  if (made!.here >= FOLDERS_MOST) throw conflict('TOO_MANY_FOLDERS', `There are already ${FOLDERS_MOST} folders here, the most there can be. Remove empty ones first.`);
  if (made!.mine >= FOLDERS_MOST) throw conflict('TOO_MANY_FOLDERS', `You have made ${FOLDERS_MOST} folders in the last 24 hours, the most one person can. Try again tomorrow.`);
  const id = deps.newId();
  await sql.query(
    `insert into file_folders (id, company_id, ${column}, name, parent_folder_id, created_by) values ($1::uuid, $2::uuid, $3::${parent.type === 'library' ? 'boolean' : 'uuid'}, $4, $5::uuid, $6::uuid)`,
    [id, actor.companyId, parent.id, name, up, actor.userId]);
  await audit(sql, actor, 'folder.created', 'file_folder', id, { name, on: parent.type, onId: parent.id === true ? null : parent.id, inside: up });
  return { id, name, parentId: up, canEdit: true };
}

/** A folder on one record, whichever column names it. */
async function placeOf(sql: Sql, id: string): Promise<{ column: string; parentId: string | true }> {
  const { rows } = await sql.query<Record<string, string | boolean | null>>(`select * from file_folders where id = $1::uuid`, [id]);
  const column = Object.values(COLUMN).find((c) => rows[0]![c])!;
  return { column, parentId: rows[0]![column] as string | true };
}

export async function renameFolder(sql: Sql, actor: Actor, id: string, input: { name?: unknown }) {
  const f = await folderFor(sql, actor, id);
  const name = folderName(input.name);
  await lockFiles(sql, actor);
  const { column, parentId } = await placeOf(sql, id);
  await assertFreeName(sql, column, parentId, f.parent_folder_id, name, id);
  await sql.query(`update file_folders set name = $2 where id = $1::uuid`, [id, name]);
  if (name !== f.name) await audit(sql, actor, 'folder.renamed', 'file_folder', id, { from: f.name, to: name });
  return { id, name, parentId: f.parent_folder_id, canEdit: true };
}

/** Put an empty folder away. Files are never lost with a folder: they are moved out first. */
export async function archiveFolder(sql: Sql, actor: Actor, id: string) {
  const f = await folderFor(sql, actor, id);
  await lockFiles(sql, actor);
  const { rows } = await sql.query<{ n: number }>(
    `select (select count(*) from attachments where folder_id = $1::uuid and deleted_at is null)::int + (select count(*) from file_folders where parent_folder_id = $1::uuid and archived_at is null)::int as n`, [id]);
  if (rows[0]!.n > 0) throw conflict('FOLDER_NOT_EMPTY', 'Move what is in this folder first. Only an empty folder can be removed.');
  await sql.query(`update file_folders set archived_at = now() where id = $1::uuid`, [id]);
  await audit(sql, actor, 'folder.archived', 'file_folder', id, { name: f.name });
  return { id, removed: true };
}

// --------------------------------------------------------------- one file

/** A posted file this person can see, or "not found". */
async function fileFor(sql: Sql, actor: Actor, id: unknown): Promise<Attachment> {
  const [file] = isUuid(id) ? await rowsWhere(sql, actor, `a.id = $1::uuid and a.deleted_at is null and not a.draft`, [id], 1) : [];
  if (!file) throw notFound('File');
  return file;
}
/** Every version of the file an id belongs to. */
const VERSIONS = `company_id = $2::uuid and version_of = (select version_of from attachments where id = $1::uuid) and deleted_at is null`;

/** Every version of a file, newest first, and for whoever edits its record, who opened it. */
export async function fileDetails(sql: Sql, actor: Actor, id: string) {
  const file = await fileFor(sql, actor, id);
  const versions = await rowsWhere(sql, actor, `a.company_id = $2::uuid and a.version_of = (select version_of from attachments where id = $1::uuid) and a.deleted_at is null`, [id, actor.companyId]);
  versions.sort((a, b) => b.version - a.version);
  const newest = versions[0]!;
  // What this person may do with it here, so a page never offers what would be refused.
  const { rows: [first] } = await sql.query<{ mine: boolean }>(`select uploaded_by = $2::uuid as mine from attachments where id = (select version_of from attachments where id = $1::uuid)`, [id, actor.userId]);
  const parent = newest.direct ? await parentFor(sql, actor, newest.from.type, newest.from.id) : null;
  return {
    file: newest, versions,
    /** Versions added by mistake and taken out: part of the file's history. */
    erased: await erasedWhere(sql, `a.version_of = (select version_of from attachments where id = $1::uuid)`, [id]),
    /** Where the owner said it had ended before that day, and why. */
    pastEnds: await pastEndsOf(sql, id),
    opens: file.canSeeOpens ? await opensOf(sql, actor, id) : null,
    /** The template the version shown was made from, if it was. */
    madeFrom: await madeFrom(sql, newest.id),
    canKeep: actor.can('documents', 'admin'),
    canVersion: Boolean(parent?.canAdd) && (file.canSeeOpens || first!.mine),
    folders: parent ? (await foldersOn(sql, actor, parent)).folders : [],
  };
}

async function pastEndsOf(sql: Sql, id: string) {
  const { rows } = await sql.query<{ kind: KeepKind; ends_on: string; reason: string; by: string; at: string }>(
    `select e.kind, e.ends_on::text as ends_on, e.reason, u.display_name as by, to_char(e.said_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
       from file_past_ends e join users u on u.id = e.said_by where e.file_id = (select version_of from attachments where id = $1::uuid) order by e.said_at desc`, [id]);
  return rows.map((r) => ({ kind: r.kind, endsOn: r.ends_on, reason: r.reason, by: r.by, at: r.at }));
}

/** Who opened a file, any version of it, latest first: on how many days, when last, and which version then. */
async function opensOf(sql: Sql, actor: Actor, id: string) {
  const { rows } = await sql.query<{ user_id: string; name: string; days: number; last_at: string; version: number }>(
    `select o.user_id, u.display_name as name, count(distinct o.day)::int as days,
            to_char(max(o.last_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as last_at, (array_agg(a.version_no order by o.last_at desc))[1] as version
       from file_opens o join attachments a on a.id = o.attachment_id join users u on u.id = o.user_id
      where a.company_id = $2::uuid and a.version_of = (select version_of from attachments where id = $1::uuid)
      group by o.user_id, u.display_name order by max(o.last_at) desc limit 100`, [id, actor.companyId]);
  return rows.map((r) => ({ id: r.user_id, name: r.name, days: Number(r.days), lastAt: r.last_at, version: Number(r.version) }));
}

/** Move a file, every version with it, into a folder of the same record, or out of its folder (null). */
export async function moveFile(sql: Sql, actor: Actor, id: string, input: { folderId?: unknown }) {
  const file = await fileFor(sql, actor, id);
  if (!file.direct) throw badRequest('INVALID_FILE', 'Files on comments, notes and messages have no folders');
  if (!file.canMove) throw forbidden('You can move files you added. Ask someone who can edit this to move others.');
  const to = input.folderId ?? null;
  await lockFiles(sql, actor);
  let name: string | null = null;
  if (to !== null) {
    const same = Object.values(COLUMN).filter((c) => c !== 'ticket_message_id').map((c) => `f.${c} is not distinct from a.${c}`).join(' and ');
    const { rows } = isUuid(to) ? await sql.query<{ name: string }>(
      `select f.name from file_folders f join attachments a on a.id = $1::uuid where f.id = $2::uuid and f.archived_at is null and ${same}`, [id, to]) : { rows: [] };
    if (!rows[0]) throw notFound('Folder');
    name = rows[0].name;
  }
  await sql.query(`update attachments set folder_id = $3::uuid where ${VERSIONS}`, [id, actor.companyId, to]);
  await audit(sql, actor, 'attachment.moved', 'attachment', id, { from: file.folderId, to, folder: name });
  return fileFor(sql, actor, id);
}

// ---------------------------------------------------------------- keeping

/** documents:admin, refused in words of its own. */
function assertKeeper(actor: Actor): void {
  if (!actor.can('documents', 'admin')) throw forbidden('Your role does not allow you to say how long files are kept. Ask your company admin.');
}

const isKind = (v: unknown): v is KeepKind => typeof v === 'string' && (KEEP_KINDS as readonly string[]).includes(v);

/** How long the company keeps each kind of file: its own figure, the one Axyon starts with, and the least allowed. */
export async function retentionRules(sql: Sql, actor: Actor) {
  assertKeeper(actor);
  const { rows } = await sql.query<{ kind: KeepKind; keep_years: number | null; by: string; updated_at: string }>(
    `select r.kind, r.keep_years, u.display_name as by, to_char(r.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as updated_at from retention_rules r join users u on u.id = r.updated_by`);
  const held = await sql.query<{ kind: KeepKind; files: number; holds: number }>(
    `select a.retention_kind as kind, count(*)::int as files, count(*) filter (where a.legal_hold)::int as holds
       from attachments a where not a.draft and a.deleted_at is null and ${NEWEST} group by 1`);
  return {
    most: KEEP_MOST,
    rules: KEEP_KINDS.map((kind) => {
      const own = rows.find((r) => r.kind === kind);
      const n = held.rows.find((r) => r.kind === kind);
      return {
        kind, years: own ? own.keep_years : KEEP_START[kind], start: KEEP_START[kind], least: KEEP_LEAST[kind],
        changed: own ? { by: own.by, at: own.updated_at } : null, files: Number(n?.files ?? 0), holds: Number(n?.holds ?? 0),
      };
    }),
  };
}

/** Change how long one kind of file is kept, for files added or marked from now on. No date already set moves. */
export async function setRetentionRule(sql: Sql, actor: Actor, kind: string, input: { years?: unknown }) {
  assertKeeper(actor);
  if (!isKind(kind)) throw notFound('Kind of file');
  const years = input.years;
  if (years === null ? kind !== 'general' : typeof years !== 'number' || !Number.isInteger(years) || years < KEEP_LEAST[kind] || years > KEEP_MOST) {
    throw badRequest('INVALID_YEARS', `Choose between ${KEEP_LEAST[kind]} and ${KEEP_MOST} years`);
  }
  const before = (await retentionRules(sql, actor)).rules.find((r) => r.kind === kind)!;
  await sql.query(
    `insert into retention_rules (company_id, kind, keep_years, updated_by) values ($1::uuid, $2, $3::int, $4::uuid)
     on conflict (company_id, kind) do update set keep_years = excluded.keep_years`, [actor.companyId, kind, years, actor.userId]);
  if (before.years !== years) await audit(sql, actor, 'retention.rule_changed', 'company', actor.companyId, { kind, from: before.years, to: years });
  return retentionRules(sql, actor);
}

/**
 * Say what kind of file this is, and so how long it is kept: every version alike. For a contract (or a
 * staff file), `endsOn` is the day it ended or will end; until that is given it is kept with no date. A
 * date already set only ever moves later. A day already past can free the file at once, so only the
 * company's owner gives one, with a reason that stays on record.
 */
export async function keepFile(sql: Sql, deps: Deps, actor: Actor, id: string, input: { kind?: unknown; endsOn?: unknown; reason?: unknown }) {
  assertKeeper(actor);
  const file = await fileFor(sql, actor, id);
  const kind = input.kind;
  if (!isKind(kind)) throw badRequest('INVALID_KIND', 'Choose what kind of file this is');
  if ((file.from.type === 'invoice' || file.from.type === 'bill') && kind !== 'tax_record') throw conflict('TAX_RECORD', 'Files on invoices and bills are always kept as tax records');
  const byEnd = kind === 'contract' || kind === 'hr';
  if (input.endsOn !== undefined && input.endsOn !== null && !byEnd) throw badRequest('INVALID_DATE', 'Only a contract or a staff file has an end date');
  const endsOn = byEnd && input.endsOn ? assertDate(input.endsOn, 'The end date') : null;
  if (endsOn && endsOn > `${Number(kenyaDate(deps.now()).slice(0, 4)) + 50}-12-31`) throw badRequest('INVALID_DATE', 'That end date is too far away');
  const past = endsOn !== null && endsOn < kenyaDate(new Date());
  const reason = past && typeof input.reason === 'string' ? input.reason.trim() : '';
  if (past) {
    if (!actor.isOwner) throw forbidden('Only the company owner can say that it ended before today, because that can let the file go.');
    if (!reason) throw badRequest('REASON_NEEDED', 'Say why it ended then, for the record');
    if (reason.length > 500) throw badRequest('TOO_LONG', 'Keep the reason under 500 characters');
  }
  const open = file.keep.until === null && (file.keep.kind === 'contract' || file.keep.kind === 'hr');
  if (open && kind !== file.keep.kind) throw conflict('NO_END_DATE', 'Say when it ends first. It is kept until then.');
  // With a date already there, "not ended yet" would be lost: the old date would pass and let the file go.
  if (byEnd && !endsOn && file.keep.until !== null && kind !== file.keep.kind) throw badRequest('END_DATE_NEEDED', 'This file already has a date. Say when the contract ends, or the person leaves.');
  await lockFiles(sql, actor);
  // Each version from the day it was added, or all from the end date; never earlier than the date already there.
  const from = endsOn ? `$4::date` : byEnd ? `null::date` : `(added_at at time zone 'Africa/Nairobi')::date`;
  const { rows } = await sql.query<{ earlier: boolean }>(
    `select coalesce(bool_or(retention_until > retention_end($3::date, retention_years($2::uuid, $4))), false) as earlier from attachments where ${VERSIONS}`, [id, actor.companyId, endsOn, kind]);
  if (endsOn && rows[0]!.earlier) throw conflict('KEPT_LONGER', 'This file already has a later date, and a date only ever moves later.');
  if (past) await sql.query(`select say_it_ended($1::uuid, $2, $3::date, $4)`, [id, kind, endsOn, reason]);
  else await sql.query(
    `update attachments set retention_kind = $3, retention_until = greatest(retention_until, retention_end(${from}, retention_years($2::uuid, $3))) where ${VERSIONS}`,
    [id, actor.companyId, kind, ...(endsOn ? [endsOn] : [])]);
  const after = await fileFor(sql, actor, id);
  await audit(sql, actor, 'attachment.keeping_changed', 'attachment', id, { from: file.keep.kind, to: kind, until: after.keep.until, was: file.keep.until, ...(endsOn ? { endsOn } : {}), ...(past ? { reason } : {}) });
  return after;
}

/** Put a file on hold, every version of it, or lift the hold: always with a reason, which the audit trail keeps. */
export async function holdFile(sql: Sql, actor: Actor, id: string, input: { on?: unknown; reason?: unknown }) {
  assertKeeper(actor);
  const file = await fileFor(sql, actor, id);
  if (typeof input.on !== 'boolean') throw badRequest('INVALID_FIELD', 'Say whether to put the file on hold or lift the hold');
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason) throw badRequest('REASON_NEEDED', 'Say why, for the record');
  if (reason.length > 500) throw badRequest('TOO_LONG', 'Keep the reason under 500 characters');
  await lockFiles(sql, actor);
  await sql.query(`update attachments set legal_hold = $3::boolean where ${VERSIONS}`, [id, actor.companyId, input.on]);
  await audit(sql, actor, input.on ? 'attachment.held' : 'attachment.hold_lifted', 'attachment', id, { reason });
  return fileFor(sql, actor, id);
}

// ------------------------------------------------- files added by mistake

/**
 * Take back one version of a file within 24 hours of adding it: whoever added it, or the company's owner,
 * kept file or not (AP-026). Not on hold, and not once a client has it. Its contents go for good; what it
 * was, and who added and took it back, stays.
 */
export async function takeBackFile(sql: Sql, actor: Actor, id: string) {
  const file = await fileFor(sql, actor, id);
  if (file.addedBy.id !== actor.userId && !actor.isOwner) throw forbidden('A file is taken back by whoever added it, or by the company owner.');
  if (file.keep.hold) throw keptError(file.keep);
  if (!file.canTakeBack) {
    const { rows } = await sql.query<{ sent: boolean }>(`select attachment_sent(a) as sent from attachments a where a.id = $1::uuid`, [id]);
    throw rows[0]!.sent ? conflict('FILE_SENT', 'A client has this file, so it can’t be taken back. The company owner can still take it out if it was added by mistake.')
      : conflict('TOO_LATE', 'A file can be taken back for 24 hours after it is added. After that, only the company owner can take it out, if it was added by mistake.');
  }
  await sql.query(`select take_back_file($1::uuid)`, [id]);
  await audit(sql, actor, 'attachment.taken_back', 'attachment', id, { on: file.from.type, version: file.version, keptAs: file.keep.kind });
  return { id, removed: true };
}

/**
 * Take out one version of a file that was added by mistake, at any time: the company's owner alone, with a
 * reason, having confirmed that it is not a record the company must keep. Its name goes too if asked.
 */
export async function eraseMistake(sql: Sql, actor: Actor, id: string, input: { reason?: unknown; confirmed?: unknown; blankName?: unknown }) {
  if (!actor.isOwner) throw forbidden('Only the company owner can take out a file that was added by mistake.');
  const file = await fileFor(sql, actor, id);
  if (file.keep.hold) throw keptError(file.keep);
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason) throw badRequest('REASON_NEEDED', 'Say why, for the record');
  if (reason.length > 500) throw badRequest('TOO_LONG', 'Keep the reason under 500 characters');
  if (input.blankName !== undefined && typeof input.blankName !== 'boolean') throw badRequest('INVALID_FIELD', 'Say whether the name goes too');
  if (input.confirmed !== true) throw badRequest('CONFIRM_NEEDED', 'Confirm that this file was added by mistake. Tax records must be kept for at least five years.');
  await sql.query(`select erase_mistaken_file($1::uuid, $2, $3::boolean)`, [id, reason, input.blankName === true]);
  await audit(sql, actor, 'attachment.mistake_removed', 'attachment', id, { on: file.from.type, version: file.version, keptAs: file.keep.kind, keptUntil: file.keep.until, reason, nameRemoved: input.blankName === true });
  return { id, removed: true };
}

/**
 * Remove the name of a file that was already taken out, because the name itself is personal: the company's
 * owner alone, with a reason. The rest of what is on record about the file stays as it was.
 */
export async function removeFileName(sql: Sql, actor: Actor, id: string, input: { reason?: unknown }) {
  if (!actor.isOwner) throw forbidden('Only the company owner can remove a file’s name.');
  const [gone] = isUuid(id) ? await erasedWhere(sql, `e.attachment_id = $1::uuid`, [id]) : [];
  if (!gone) throw notFound('File');
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason) throw badRequest('REASON_NEEDED', 'Say why, for the record');
  if (reason.length > 500) throw badRequest('TOO_LONG', 'Keep the reason under 500 characters');
  if (gone.name === null) throw conflict('NAME_REMOVED', 'The name has already been removed');
  await sql.query(`select remove_file_name($1::uuid, $2)`, [id, reason]);
  await audit(sql, actor, 'attachment.name_removed', 'attachment', id, { reason });
  return (await erasedWhere(sql, `e.attachment_id = $1::uuid`, [id]))[0]!;
}
