import type { Sql } from '../db.js';
import { notFound } from '../errors.js';
import { isUuid } from './validate.js';

// Telling a member something inside Axyon (waves 2 and 3 design, 2.4; migration 0031). Notices show
// on Home under "For you", until the member has dealt with them. A member reads only their own: the
// database's policy says so, for the owner and for system work too.

/** The kinds there are: the rows of `notice_kinds`. The words for each are in the web app (lib/notices.ts). */
export const NOTICE_KINDS = ['mail_over_limit', 'mail_failed', 'mail_trouble', 'request_assigned',
  'request_reply_soon', 'request_due_soon', 'request_reply_late', 'request_late', 'request_unassigned', 'signing_address',
  'signing_all_signed', 'signing_declined', 'signing_expired', 'signing_stopped', 'signing_link_trouble', 'signing_drawn_other'] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

export interface NewNotice {
  /** An active member of the company. */
  userId: string;
  kind: NoticeKind;
  /** The record it is about. */
  subject?: { type: string; id: string };
  /** Ids and numbers only (INV-2026-0001, 3): never a name or anything a person wrote. */
  params?: Record<string, string | number>;
}

/**
 * Tell one member something, inside the caller's transaction. Give only what they may already know:
 * a notice names a record by id, and opening it asks for permission as always.
 */
export async function notify(sql: Sql, n: NewNotice): Promise<void> {
  await sql.query(
    `insert into notices (company_id, user_id, kind, subject_type, subject_id, params) values (app_company_id(), $1::uuid, $2, $3, $4::uuid, $5::jsonb)`,
    [n.userId, n.kind, n.subject?.type ?? null, n.subject?.id ?? null, JSON.stringify(n.params ?? {})],
  );
}

/** "For you" on Home: the member's own unread notices, newest first, at most ten. */
export async function unreadNotices(sql: Sql, userId: string) {
  const { rows } = await sql.query<{ id: string; kind: string; subject_type: string | null; subject_id: string | null; params: Record<string, string | number>; created_at: Date }>(
    `select id, kind, subject_type, subject_id, params, created_at from notices where user_id = $1::uuid and read_at is null order by created_at desc, id limit 10`, [userId]);
  return rows.map((n) => ({ id: n.id, kind: n.kind, subject: n.subject_type ? { type: n.subject_type, id: n.subject_id! } : null, params: n.params, at: new Date(n.created_at).toISOString() }));
}

/** Mark one's own notice read. Somebody else's is "not found", like one that isn't there. */
export async function readNotice(sql: Sql, id: string) {
  if (!isUuid(id)) throw notFound('That notice');
  const { rows } = await sql.query(`update notices set read_at = coalesce(read_at, now()) where id = $1::uuid returning id`, [id]);
  if (!rows[0]) throw notFound('That notice');
  return { ok: true };
}
