import type { Sql } from '../db.js';
import { notFound } from '../errors.js';
import { isUuid } from './validate.js';

// Telling a member something inside Axyon (waves 2 and 3 design, 2.4; migration 0031). Notices show
// on Home under "For you", until the member has dealt with them. A member reads only their own: the
// database's policy says so, for the owner and for system work too.

/** The kinds there are: the rows of `notice_kinds`. The words for each are in the web app (lib/notices.ts). */
export const NOTICE_KINDS = ['mail_over_limit', 'mail_failed', 'mail_trouble', 'request_assigned',
  'request_reply_soon', 'request_due_soon', 'request_reply_late', 'request_late', 'request_unassigned',
  // From companies' own rules (0066): one for each thing a rule can wait for, then those about rules themselves.
  'rule_invoice_issued', 'rule_invoice_paid', 'rule_invoice_overdue', 'rule_quote_accepted', 'rule_quote_declined', 'rule_bill_recorded', 'rule_bill_due',
  'rule_deal_moved', 'rule_request_opened', 'rule_request_late', 'rule_stopped', 'rule_held', 'rules_full'] as const;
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

/** The notices rules raise are shown apart, and fewer, so a busy rule never pushes "your email failed" off the page. */
export const FROM_RULES_SHOWN = 5;

/** "For you" on Home: the member's own unread notices, newest first, at most ten; and after them at most five from rules, with whose rule it was and how many more there are. */
export async function unreadNotices(sql: Sql, userId: string) {
  type Row = { id: string; kind: string; subject_type: string | null; subject_id: string | null; params: Record<string, string | number>; created_at: Date; by_name: string | null };
  const read = async (rules: boolean, limit: number) => (await sql.query<Row>(
    `select n.id, n.kind, n.subject_type, n.subject_id, n.params, n.created_at, u.display_name as by_name
       from notices n left join users u on is_run_notice(n.kind) and u.id::text = n.params->>'by'
      where n.user_id = $1::uuid and n.read_at is null and is_run_notice(n.kind) = $2 order by n.created_at desc, n.id limit $3::int`, [userId, rules, limit])).rows;
  const view = (n: Row) => ({ id: n.id, kind: n.kind, subject: n.subject_type ? { type: n.subject_type, id: n.subject_id! } : null, params: n.params, at: new Date(n.created_at).toISOString(), ...(n.by_name ? { by: n.by_name } : {}) });
  const others = await read(false, 10);
  const rules = await read(true, FROM_RULES_SHOWN);
  const more = rules.length < FROM_RULES_SHOWN ? 0
    : (await sql.query<{ n: number }>(`select count(*)::int as n from notices n where n.user_id = $1::uuid and n.read_at is null and is_run_notice(n.kind)`, [userId])).rows[0]!.n - rules.length;
  return { forYou: [...others, ...rules].map(view), moreFromRules: more };
}

/** Mark one's own notice read. Somebody else's is "not found", like one that isn't there. */
export async function readNotice(sql: Sql, id: string) {
  if (!isUuid(id)) throw notFound('That notice');
  const { rows } = await sql.query(`update notices set read_at = coalesce(read_at, now()) where id = $1::uuid returning id`, [id]);
  if (!rows[0]) throw notFound('That notice');
  return { ok: true };
}
