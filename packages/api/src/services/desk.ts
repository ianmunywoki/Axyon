import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, tooMany } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { workingMinutesBetween, type WeekHours } from './desk-clock.js';
import { ratingOf } from './desk-ratings.js';
import { timeOf } from './desk-time.js';
import { queueMessage } from './messages.js';
import { notify } from './notices.js';
import { assertCan, type Actor } from './permissions.js';
import { unfilled } from './placeholders.js';
import { isUuid } from './validate.js';

// The help desk's requests (migration 0044; "ticket" in code, "request" on screen). Who sees one is
// decided by row-level security: desk:view, or it is assigned to them, or they raised it. The database
// gives the number and every time, writes the events, and checks each rule here again.
//
// A message is a `reply` (to the client) or a `note` (staff only). Notes leave Axyon by no path: never
// put a message's text in an email, a report, a public route or the audit log without naming its kind.
// What a client writes is plain text: shown as text, never as Markdown or HTML, never used in a query.

export const PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const STATUSES = ['new', 'open', 'waiting_client', 'resolved', 'closed'] as const;
export type TicketStatus = (typeof STATUSES)[number];
/** Where a request may go from each status. The database has the same table (keep_ticket). */
export const MOVES: Record<TicketStatus, readonly TicketStatus[]> = {
  new: ['open', 'waiting_client', 'resolved', 'closed'],
  open: ['waiting_client', 'resolved', 'closed'],
  waiting_client: ['open', 'resolved', 'closed'],
  resolved: ['open', 'closed'],
  closed: [],
};
const STATUS_WORDS: Record<TicketStatus, string> = { new: 'new', open: 'open', waiting_client: 'waiting for the client', resolved: 'resolved', closed: 'closed' };

export const SUBJECT_MAX = 200;
export const TEXT_MAX = 10_000;
/** Requests one person may raise in an hour. */
export const REQUESTS_PER_HOUR = 30;
/** Replies and notes one person may write in an hour (limit_ticket_messages, 0045). */
export const MESSAGES_PER_HOUR = 200;
const LIST_LIMIT = 500;

// ------------------------------------------------------------------- input

/** Characters that can't be seen but turn text round or hide in it. Taken out; the database refuses them (has_hidden_characters, 0044). */
const HIDDEN = /[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** One line of text: control characters become spaces. */
export function line(value: unknown, max: number, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw badRequest('INVALID_FIELD', `${label} must be text`);
  // eslint-disable-next-line no-control-regex
  const s = value.replace(HIDDEN, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  if (s.length > max) throw badRequest('TOO_LONG', `${label} is too long (keep it under ${max} characters)`);
  return s || null;
}

/** Text of several lines, kept as typed. Only characters no keyboard types are taken out. */
export function text(value: unknown, label: string, max = TEXT_MAX): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw badRequest('INVALID_FIELD', `${label} must be text`);
  // Refused before the clean-up reads it.
  const tooLong = () => badRequest('TOO_LONG', `${label} is too long (keep it under ${max.toLocaleString('en-GB')} characters)`);
  if (value.length > max * 2) throw tooLong();
  // eslint-disable-next-line no-control-regex
  const s = value.replace(HIDDEN, '').replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();
  if (s.length > max) throw tooLong();
  return s || null;
}

function priorityOf(value: unknown): Priority {
  if (!(PRIORITIES as readonly unknown[]).includes(value)) throw badRequest('INVALID_PRIORITY', 'Choose urgent, high, normal or low');
  return value as Priority;
}

const optionalId = (value: unknown, code: string, message: string): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (!isUuid(value)) throw badRequest(code, message);
  return value.toLowerCase();
};
const clientId = (v: unknown) => optionalId(v, 'INVALID_CLIENT', 'Choose a client from the list');
const contactId = (v: unknown) => optionalId(v, 'INVALID_CONTACT', 'Choose one of the client’s people');
const assigneeId = (v: unknown) => optionalId(v, 'INVALID_ASSIGNEE', 'Choose someone from the list');

// ------------------------------------------------------------------ shapes

interface Row {
  id: string; number: string; subject: string; description: string | null; source: 'staff' | 'portal' | 'email'; priority: Priority; status: TicketStatus;
  client_id: string | null; client_name: string | null; contact_id: string | null; contact_name: string | null; contact_job: string | null;
  contact_email: string | null; contact_phone: string | null; emails: boolean | null; assignee_id: string | null; assignee_name: string | null;
  group_name: string | null; category: string | null; created_by: string | null; raised_by: string | null;
  merged_into: string | null; merged_number: string | null; opens: (number | null)[]; closes: (number | null)[]; at: Date;
  plan_id: string | null; first_response_minutes: number; resolution_minutes: number; first_response_due: Date; resolution_due: Date; paused_minutes: number; paused_since: Date | null;
  breached_response: boolean; breached_resolution: boolean; opened_at: Date; first_responded_at: Date | null; resolved_at: Date | null; closed_at: Date | null;
}

const SELECT = `
  select t.id, t.number, t.subject, t.description, t.source, t.priority, t.status, t.client_id, c.name as client_name,
         t.contact_id, k.name as contact_name, k.job_title as contact_job, k.email as contact_email, k.phone as contact_phone,
         (k.archived_at is null and mail_address_ok(k.email)) as emails,
         t.assignee_id, a.display_name as assignee_name, t.group_name, t.category, t.created_by, r.display_name as raised_by,
         t.merged_into, m.number as merged_number, now() as at, to_jsonb(t.clock_opens) as opens, to_jsonb(t.clock_closes) as closes, t.plan_id, t.first_response_minutes, t.resolution_minutes,
         t.first_response_due, t.resolution_due, t.paused_minutes, t.paused_since, t.breached_response, t.breached_resolution, t.opened_at, t.first_responded_at, t.resolved_at, t.closed_at
    from tickets t
    left join clients c on c.id = t.client_id
    left join client_contacts k on k.id = t.contact_id
    left join users a on a.id = t.assignee_id
    left join users r on r.id = t.created_by
    left join tickets m on m.id = t.merged_into`;

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** A company's hours as the database keeps them, as the clock reads them. */
export const weekOf = (opens: (number | null)[], closes: (number | null)[]): WeekHours => opens.map((o, i) => (o === null ? null : { opens: o, closes: closes[i]! }));

/**
 * How a request stands against its targets now. `next`: the first reply until there is one, then resolving
 * it. Minutes are working minutes. Time waiting for the client, or resolved, doesn't count toward resolving.
 * The due times and the misses are the database's (time_ticket, 0045); this only measures against them.
 */
function timing(r: Row) {
  if (r.status === 'closed' || !r.resolution_due) return null;
  const week = weekOf(r.opens, r.closes);
  const now = new Date(r.at);
  const reply = !r.first_responded_at;
  const paused = !reply && r.paused_since !== null;
  const until = paused ? new Date(r.paused_since!) : now;
  const due = new Date(reply ? r.first_response_due : r.resolution_due);
  const target = reply ? r.first_response_minutes : r.resolution_minutes;
  const spent = workingMinutesBetween(new Date(r.opened_at), until, week) - (reply ? 0 : r.paused_minutes);
  const late = paused ? r.breached_resolution : now > due;
  return {
    next: reply ? ('first_reply' as const) : ('resolution' as const),
    // While it stands still the due time moves with the clock, so none is given.
    dueAt: paused ? null : due.toISOString(),
    /** Working minutes left; below zero, how far past. */
    left: paused ? Math.max(0, target - spent) * (late ? 0 : 1) : late ? -Math.max(1, workingMinutesBetween(due, now, week)) : workingMinutesBetween(now, due, week),
    used: Math.round((late ? Math.max(1.001, spent / target) : Math.min(1, Math.max(0, spent / target))) * 1000) / 1000,
    paused, late,
  };
}

const shape = (r: Row) => ({
  id: r.id,
  number: r.number,
  subject: r.subject,
  source: r.source,
  priority: r.priority,
  status: r.status,
  client: r.client_id ? { id: r.client_id, name: r.client_name } : null,
  contact: r.contact_id ? { id: r.contact_id, name: r.contact_name } : null,
  assignee: r.assignee_id ? { id: r.assignee_id, name: r.assignee_name ?? 'Someone who has left' } : null,
  group: r.group_name,
  category: r.category,
  raisedBy: r.created_by ? { id: r.created_by, name: r.raised_by ?? 'Someone who has left' } : null,
  openedAt: iso(r.opened_at)!,
  firstRespondedAt: iso(r.first_responded_at),
  resolvedAt: iso(r.resolved_at),
  closedAt: iso(r.closed_at),
  timing: timing(r),
  missed: { firstReply: r.breached_response, resolution: r.breached_resolution },
});

/** Whether this person may answer a request they can see. */
export const answers = (actor: Actor, r: { assignee_id: string | null }) => actor.can('desk', 'create') || r.assignee_id === actor.userId;

/** One request, if this person can see it: to anyone else it does not exist. */
export async function ticketRow(sql: Sql, id: string, hold = false): Promise<Row> {
  if (!isUuid(id)) throw notFound('Request');
  const { rows } = await sql.query<Row>(`${SELECT} where t.id = $1::uuid${hold ? ' for update of t' : ''}`, [id]);
  if (!rows[0]) throw notFound('Request');
  return rows[0];
}

/** Hold one that is about to change. A closed one stays as it is. */
export async function holdOpen(sql: Sql, id: string): Promise<Row> {
  const r = await ticketRow(sql, id, true);
  if (r.status === 'closed') throw conflict('REQUEST_CLOSED', `${r.number} is closed and stays as it is. Raise a new request instead.`);
  return r;
}

// ------------------------------------------------------------------- lists

/**
 * The requests this person can see: `open` (everything not closed, oldest first) or `closed` (latest
 * first). At most 500, and `more` says when there are others.
 */
export async function listRequests(sql: Sql, actor: Actor, q: { show?: unknown }) {
  if (!(await seesRequests(sql, actor)).any) throw forbidden('Your role does not show clients’ requests, and none is assigned to you.');
  const show = q.show ?? 'open';
  if (show !== 'open' && show !== 'closed') throw badRequest('INVALID_FILTER', 'Show open or closed requests');
  const { rows } = await sql.query<Row>(
    `${SELECT} where t.status ${show === 'open' ? '<>' : '='} 'closed' order by ${show === 'open' ? 't.opened_at' : 't.closed_at desc'}, t.id limit ${LIST_LIMIT + 1}`,
  );
  return { requests: rows.slice(0, LIST_LIMIT).map(shape), more: rows.length > LIST_LIMIT, seesAll: actor.can('desk', 'view') };
}

/** Whether this person has any request to see, for the menu: every one with desk:view, or their own (assigned to them, or raised by them). */
export async function seesRequests(sql: Sql, actor: Actor) {
  if (actor.can('desk', 'view')) return { any: true };
  const { rows } = await sql.query<{ any: boolean }>(`select exists (select 1 from tickets where assignee_id = $1::uuid or created_by = $1::uuid) as any`, [actor.userId]);
  return { any: rows[0]!.any };
}

/** The people a request can be assigned to: anyone active in the company, whatever their role. */
export async function assignable(sql: Sql, actor: Actor) {
  assertCan(actor, 'desk', 'edit');
  const { rows } = await sql.query<{ id: string; name: string }>(
    `select u.id, u.display_name as name from memberships m join users u on u.id = m.user_id
      where m.status = 'active' and not u.is_agent order by lower(u.display_name), u.id`,
  );
  return { people: rows };
}

/** What became of an email, as its writer and the owner may see it. */
const EMAIL_STATE: Record<string, 'waiting' | 'sent' | 'not_sent'> = { queued: 'waiting', sent: 'sent', held: 'not_sent', failed: 'not_sent', cancelled: 'not_sent' };

interface MessageRow { mail_status: string | null; id: string; kind: 'reply' | 'note' | 'client' | 'system'; body: string | null; author_user_id: string | null; author: string | null; created_at: Date; removed_at: Date | null; remover: string | null }
interface EventRow { kind: string; field: string | null; from_value: string | null; to_value: string | null; actor_id: string | null; actor: string | null; at: Date }

/**
 * The plan a request is covered by, for people who see the whole help desk. `owesLate`: the client has an
 * invoice more than 30 days late. Staff are told, and nothing is refused (decision W2-D9). Never which one
 * or how much: that needs invoices:view, on the client's own page.
 */
async function coverOf(sql: Sql, id: string) {
  const { rows } = await sql.query<{ name: string; frequency: 'monthly' | 'quarterly' | 'yearly' | null; owes_late: boolean }>(
    `select p.name, i.frequency,
            exists (select 1 from invoices v
                     where v.client_id = p.client_id and v.status in ('issued', 'part_paid') and v.due_date < (now() at time zone 'Africa/Nairobi')::date - 30
                       and v.gross_minor - v.credited_minor > (select coalesce(sum(x.amount_minor + x.withheld_income_tax_minor + x.withheld_vat_minor), 0) from receipts x where x.invoice_id = v.id and x.reversed_at is null)) as owes_late
       from support_plans p left join recurring_invoices i on i.id = p.recurring_invoice_id where p.id = $1::uuid`, [id]);
  const p = rows[0];
  return p ? { name: p.name, invoiceRepeats: p.frequency, owesLate: p.owes_late } : null;
}

/** One request with its conversation and what has happened to it. */
export async function getRequest(sql: Sql, actor: Actor, id: string) {
  const r = await ticketRow(sql, id);
  const { rows: messages } = await sql.query<MessageRow>(
    `select m.id, m.kind, m.body, m.author_user_id, u.display_name as author, m.created_at, m.removed_at, x.display_name as remover, o.status as mail_status
       from ticket_messages m left join users u on u.id = m.author_user_id left join users x on x.id = m.removed_by
       -- The outbox shows each person their own messages, and the owner every one.
       left join outbound_messages o on o.kind = 'ticket_reply' and o.related_id = m.id
      where m.ticket_id = $1::uuid order by m.created_at, m.id`,
    [r.id],
  );
  // People, clients, contacts and other requests are kept by id, and shown by name to whoever may see them.
  const { rows: events } = await sql.query<EventRow>(
    `select e.kind, e.field, e.actor_id, u.display_name as actor, e.at,
            case when e.kind = 'assignment' then (select display_name from users where id = e.from_value::uuid)
                 when e.kind = 'merged' and e.from_value is not null then coalesce((select number from tickets where id = e.from_value::uuid), 'another request')
                 when e.field = 'client' then (select name from clients where id = e.from_value::uuid)
                 when e.field = 'contact' then (select name from client_contacts where id = e.from_value::uuid)
                 when e.field = 'project' and e.from_value is not null then coalesce((select name from projects where id = e.from_value::uuid), 'another project')
                 else e.from_value end as from_value,
            case when e.kind = 'assignment' then (select display_name from users where id = e.to_value::uuid)
                 when e.kind = 'merged' and e.to_value is not null then coalesce((select number from tickets where id = e.to_value::uuid), 'another request')
                 when e.field = 'client' then (select name from clients where id = e.to_value::uuid)
                 when e.field = 'contact' then (select name from client_contacts where id = e.to_value::uuid)
                 when e.field = 'project' and e.to_value is not null then coalesce((select name from projects where id = e.to_value::uuid), 'another project')
                 else e.to_value end as to_value
       from ticket_events e left join users u on u.id = e.actor_id
      where e.ticket_id = $1::uuid order by e.at, e.seq`,
    [r.id],
  );
  const plan = r.plan_id && actor.can('desk', 'view') ? await coverOf(sql, r.plan_id) : null;
  const canEdit = actor.can('desk', 'edit');
  const open = r.status !== 'closed';
  return {
    request: {
      ...shape(r),
      description: r.description,
      // How to reach the contact is part of the client's record: with clients:view, not by being assigned.
      contact: r.contact_id
        ? { id: r.contact_id, name: r.contact_name, ...(actor.can('clients', 'view') ? { jobTitle: r.contact_job, email: r.contact_email, phone: r.contact_phone } : {}) }
        : null,
      plan,
      // Named only to someone who can see that one too.
      mergedInto: r.merged_into ? { id: r.merged_number ? r.merged_into : null, number: r.merged_number } : null,
    },
    messages: messages.map((m) => ({
      id: m.id,
      kind: m.kind,
      // A removed message keeps its place, not its words (the database has already put them away).
      body: m.body,
      author: m.author_user_id ? { id: m.author_user_id, name: m.author ?? 'Someone who has left' } : null,
      at: iso(m.created_at)!,
      email: m.mail_status ? EMAIL_STATE[m.mail_status] ?? null : null,
      removed: m.removed_at ? { at: iso(m.removed_at)!, by: m.remover ?? 'Someone who has left' } : null,
    })),
    events: events.map((e) => ({ kind: e.kind, field: e.field, from: e.from_value, to: e.to_value, by: e.actor_id ? (e.actor ?? 'Someone who has left') : null, at: iso(e.at)! })),
    time: await timeOf(sql, actor, { id: r.id, closed: !open, answers: answers(actor, r) }),
    rating: await ratingOf(sql, r.id),
    moves: canEdit ? MOVES[r.status] : [],
    can: { answer: open && answers(actor, r), edit: open && canEdit, removeMessages: canEdit, email: Boolean(r.emails), openClient: actor.can('clients', 'view') },
  };
}

// ------------------------------------------------------------------ checks

async function checkClient(sql: Sql, actor: Actor, client: string | null, contact: string | null) {
  if (contact && !client) throw badRequest('INVALID_CONTACT', 'Choose the client first, then one of its people');
  if (!client) return;
  // Refused before anything is looked for, so nobody learns which clients exist.
  assertCan(actor, 'clients', 'view');
  const { rows } = await sql.query(`select 1 from clients where id = $1::uuid and archived_at is null`, [client]);
  if (!rows[0]) throw badRequest('INVALID_CLIENT', 'Choose a client from the list');
  if (!contact) return;
  const { rows: k } = await sql.query(`select 1 from client_contacts where id = $1::uuid and client_id = $2::uuid and archived_at is null`, [contact, client]);
  if (!k[0]) throw badRequest('INVALID_CONTACT', 'Choose one of the client’s people');
}

async function checkAssignee(sql: Sql, id: string) {
  const { rows } = await sql.query(
    `select 1 from memberships m join users u on u.id = m.user_id where m.user_id = $1::uuid and m.status = 'active' and not u.is_agent`, [id]);
  if (!rows[0]) throw badRequest('INVALID_ASSIGNEE', 'Choose someone active in the company');
}

// ------------------------------------------------------- email and notices

/** Whether an email went into the outbox: `queued`, `held` (email is off, or a limit is reached), `failed` (it couldn't be written), or null: the request names nobody with an address. */
export type RequestMail = 'queued' | 'held' | 'failed' | null;

/**
 * Email a request's contact about what this person has just written: the request, or one reply. The
 * database says to whom and with what words (desk_mail_for, 0044), and takes nothing else; for a staff
 * note it has nothing to say. Needs the company's lock, which the caller already holds. Whatever goes
 * wrong with the email, what was written is saved.
 */
async function tellContact(sql: Sql, deps: Deps, kind: 'ticket_received' | 'ticket_reply', id: string): Promise<RequestMail> {
  const type = kind === 'ticket_reply' ? 'ticket_message' : 'ticket';
  const { rows } = await sql.query<{ to_address: string; to_name: string; number: string; title: string; author: string | null; reply: string | null }>(
    `select to_address, to_name, number, title, author, reply from desk_mail_for($1, $2, $3::uuid)`, [kind, type, id]);
  const m = rows[0];
  if (!m) return null;
  await sql.query('savepoint desk_mail');
  try {
    const { status } = await queueMessage(sql, deps, {
      kind, to: { address: m.to_address, name: m.to_name }, related: { type, id },
      params: { number: m.number, title: m.title, ...(kind === 'ticket_reply' ? { author: m.author!, reply: m.reply! } : {}) },
    });
    await sql.query('release savepoint desk_mail');
    return status === 'held' ? 'held' : 'queued';
  } catch {
    await sql.query('rollback to savepoint desk_mail');
    return 'failed';
  }
}

/** Tell someone a request is now theirs. Nobody is told what they did themselves. */
async function tellAssignee(sql: Sql, actor: Actor, request: { id: string; number: string }, assignee: string | null) {
  if (assignee && assignee !== actor.userId) await notify(sql, { userId: assignee, kind: 'request_assigned', subject: { type: 'ticket', id: request.id }, params: { number: request.number } });
}

/** `quiet`: nobody is emailed or told (sample data). */
export interface Telling { quiet?: boolean }

// ------------------------------------------------------------------ writes

export interface RequestInput {
  subject?: unknown;
  description?: unknown;
  clientId?: unknown;
  contactId?: unknown;
  priority?: unknown;
  group?: unknown;
  category?: unknown;
  assigneeId?: unknown;
}

/** Raise a request. The number and the time are the database's. */
export async function createRequest(sql: Sql, deps: Deps, actor: Actor, input: RequestInput, { quiet }: Telling = {}) {
  assertCan(actor, 'desk', 'create');
  const i = input ?? {};
  const assignee = assigneeId(i.assigneeId);
  if (assignee) assertCan(actor, 'desk', 'edit');
  const client = clientId(i.clientId);
  const contact = contactId(i.contactId);
  if (client) assertCan(actor, 'clients', 'view');
  const subject = line(i.subject, SUBJECT_MAX, 'Subject');
  if (!subject) throw badRequest('INVALID_SUBJECT', 'Say in a few words what is needed');
  const description = text(i.description, 'The details');
  const priority = i.priority === undefined ? 'normal' : priorityOf(i.priority);
  const group = line(i.group, 60, 'Group');
  const category = line(i.category, 60, 'Category');
  await checkClient(sql, actor, client, contact);
  if (assignee) await checkAssignee(sql, assignee);

  await lockCompany(sql, actor.companyId);
  const { rows: lately } = await sql.query<{ n: number }>(`select count(*)::int as n from tickets where created_by = $1::uuid and created_at > now() - interval '1 hour'`, [actor.userId]);
  if (lately[0]!.n >= REQUESTS_PER_HOUR) throw tooMany(`You’ve raised ${REQUESTS_PER_HOUR} requests in the last hour, the most one person can. Try again later.`);

  const { rows: [row] } = await sql.query<{ id: string }>(
    `insert into tickets (company_id, client_id, contact_id, subject, description, source, priority, assignee_id, group_name, category, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'staff', $6, $7::uuid, $8, $9, $10::uuid) returning id`,
    [actor.companyId, client, contact, subject, description, priority, assignee, group, category, actor.userId],
  );
  const id = row!.id;
  const made = await getRequest(sql, actor, id);
  await audit(sql, actor, 'request.raised', 'ticket', id, { number: made.request.number, priority, clientId: client, assigneeId: assignee });
  const mail = quiet ? null : await tellContact(sql, deps, 'ticket_received', id);
  if (!quiet) await tellAssignee(sql, actor, made.request, assignee);
  return { ...made, mail };
}

/** Change a request's details. What is left out keeps its value; what was asked (the description) never changes. */
export async function updateRequest(sql: Sql, actor: Actor, id: string, input: RequestInput) {
  assertCan(actor, 'desk', 'edit');
  const i = input ?? {};
  if (i.description !== undefined) throw badRequest('INVALID_FIELD', 'What was asked stays as it was written. Add a note instead.');
  if (i.assigneeId !== undefined) throw badRequest('INVALID_FIELD', 'Assign the request on its own');
  if (i.clientId !== undefined || i.contactId !== undefined) assertCan(actor, 'clients', 'view');
  const r = await holdOpen(sql, id);
  const next = {
    subject: i.subject === undefined ? r.subject : line(i.subject, SUBJECT_MAX, 'Subject'),
    priority: i.priority === undefined ? r.priority : priorityOf(i.priority),
    group: i.group === undefined ? r.group_name : line(i.group, 60, 'Group'),
    category: i.category === undefined ? r.category : line(i.category, 60, 'Category'),
    client: i.clientId === undefined ? r.client_id : clientId(i.clientId),
    contact: i.contactId === undefined ? r.contact_id : contactId(i.contactId),
  };
  if (!next.subject) throw badRequest('INVALID_SUBJECT', 'Say in a few words what is needed');
  // Another client: the old client's person doesn't come along.
  if (next.client !== r.client_id && i.contactId === undefined) next.contact = null;
  if (next.client !== r.client_id || next.contact !== r.contact_id) await checkClient(sql, actor, next.client, next.contact);
  const was = { subject: r.subject, priority: r.priority, group: r.group_name, category: r.category, client: r.client_id, contact: r.contact_id };
  const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== was[k]);
  if (changed.length > 0) {
    await sql.query(
      `update tickets set subject = $2, priority = $3, group_name = $4, category = $5, client_id = $6::uuid, contact_id = $7::uuid where id = $1::uuid`,
      [r.id, next.subject, next.priority, next.group, next.category, next.client, next.contact],
    );
    await audit(sql, actor, 'request.changed', 'ticket', r.id, { number: r.number, changed });
  }
  return getRequest(sql, actor, r.id);
}

/** Give a request to someone, or to nobody. */
export async function assignRequest(sql: Sql, actor: Actor, id: string, input: { assigneeId?: unknown }, { quiet }: Telling = {}) {
  assertCan(actor, 'desk', 'edit');
  if (input?.assigneeId === undefined) throw badRequest('INVALID_ASSIGNEE', 'Choose someone from the list');
  const to = assigneeId(input.assigneeId);
  const r = await holdOpen(sql, id);
  if (to !== r.assignee_id) {
    if (to) await checkAssignee(sql, to);
    // Someone who only sees their own would lose sight of it, and the database refuses that.
    if (!actor.can('desk', 'view') && to !== actor.userId && r.created_by !== actor.userId) {
      throw forbidden('Only someone who sees every request can hand this one to someone else.');
    }
    await sql.query(`update tickets set assignee_id = $2::uuid where id = $1::uuid`, [r.id, to]);
    await audit(sql, actor, 'request.assigned', 'ticket', r.id, { number: r.number, from: r.assignee_id, to });
    if (!quiet) await tellAssignee(sql, actor, r, to);
  }
  return getRequest(sql, actor, r.id);
}

/** Move a request along. */
export async function moveRequest(sql: Sql, actor: Actor, id: string, input: { status?: unknown }) {
  assertCan(actor, 'desk', 'edit');
  const to = input?.status as TicketStatus;
  if (!STATUSES.includes(to)) throw badRequest('INVALID_STATUS', 'Choose open, waiting for the client, resolved or closed');
  const r = await holdOpen(sql, id);
  if (!MOVES[r.status].includes(to)) throw conflict('INVALID_MOVE', `${r.number} is ${STATUS_WORDS[r.status]} and can’t become ${STATUS_WORDS[to]}`);
  await sql.query(`update tickets set status = $2 where id = $1::uuid`, [r.id, to]);
  await audit(sql, actor, 'request.moved', 'ticket', r.id, { number: r.number, from: r.status, to });
  return getRequest(sql, actor, r.id);
}

/** Close a request because another one covers it. Both keep their own conversations, and each names the other. */
export async function mergeRequest(sql: Sql, actor: Actor, id: string, input: { into?: unknown }) {
  assertCan(actor, 'desk', 'edit');
  const into = input?.into;
  if (!isUuid(into)) throw badRequest('INVALID_REQUEST', 'Choose the request to merge into');
  // One merge at a time in a company, so two requests can't be merged into each other.
  await lockCompany(sql, actor.companyId);
  const r = await holdOpen(sql, id);
  if (into.toLowerCase() === r.id) throw badRequest('INVALID_REQUEST', 'Choose another request to merge into');
  const target = await ticketRow(sql, into);
  if (target.status === 'closed') throw conflict('REQUEST_CLOSED', `${target.number} is closed. Choose one that is still open.`);
  if (r.client_id && target.client_id !== r.client_id) throw conflict('DIFFERENT_CLIENT', `${target.number} is not from the same client`);
  await sql.query(`update tickets set status = 'closed', merged_into = $2::uuid where id = $1::uuid`, [r.id, target.id]);
  await audit(sql, actor, 'request.merged', 'ticket', r.id, { number: r.number, into: target.number });
  return getRequest(sql, actor, r.id);
}

/** Answer the client, or leave a note for staff. The first reply opens a new request (in the database). */
export async function addMessage(sql: Sql, deps: Deps, actor: Actor, id: string, input: { kind?: unknown; body?: unknown }, { quiet }: Telling = {}) {
  const mayAnswer = (x: Row) => {
    if (!answers(actor, x)) throw forbidden('You can see this request but not answer it. Ask for it to be assigned to you.');
    return x;
  };
  mayAnswer(await ticketRow(sql, id));
  // The company's lock (a reply's email needs it) before the request's own, as everywhere, so two people can't wait for each other.
  await lockCompany(sql, actor.companyId);
  const r = mayAnswer(await ticketRow(sql, id, true));
  // No default: a note sent as a reply by mistake can't be taken back.
  const kind = input?.kind;
  if (kind !== 'reply' && kind !== 'note') throw badRequest('INVALID_KIND', 'Say whether this is a reply to the client or a note for staff');
  const body = text(input?.body, 'The message');
  if (!body) throw badRequest('INVALID_MESSAGE', 'Write something first');
  // A saved reply's mark with nothing put in for it never goes to a client.
  const gap = kind === 'reply' ? unfilled(body) : null;
  if (gap) throw badRequest('UNFILLED_NAME', `${gap} is still to be filled in. Write it yourself or take it out.`);
  if (r.status === 'closed') throw conflict('REQUEST_CLOSED', `${r.number} is closed and takes no more messages. Raise a new request instead.`);
  const { rows: lately } = await sql.query<{ n: number }>(`select desk_messages_lately() as n`);
  if (lately[0]!.n >= MESSAGES_PER_HOUR) throw tooMany(`You’ve written ${MESSAGES_PER_HOUR} replies and notes in the last hour, the most one person can. Try again later.`);
  const { rows: [row] } = await sql.query<{ id: string }>(
    `insert into ticket_messages (company_id, ticket_id, kind, body, author_user_id) values ($1::uuid, $2::uuid, $3, $4, $5::uuid) returning id`,
    [actor.companyId, r.id, kind, body, actor.userId],
  );
  const messageId = row!.id;
  // The kind, never the words.
  await audit(sql, actor, kind === 'reply' ? 'request.replied' : 'request.noted', 'ticket', r.id, { number: r.number, messageId });
  const mail = kind === 'reply' && !quiet ? await tellContact(sql, deps, 'ticket_reply', messageId) : null;
  return { messageId, mail, ...(await getRequest(sql, actor, r.id)) };
}

/** Call off the email of one's own reply while it waits. The reply itself stays. */
export async function cancelReplyMail(sql: Sql, actor: Actor, id: string, messageId: string) {
  const r = await ticketRow(sql, id);
  if (!isUuid(messageId)) throw notFound('That email');
  const { rows } = await sql.query<{ id: string; status: string; sending: boolean }>(
    `select o.id, o.status, coalesce(o.claimed_until > now(), false) as sending from outbound_messages o join ticket_messages m on m.id = o.related_id
      where o.kind = 'ticket_reply' and m.id = $1::uuid and m.ticket_id = $2::uuid and o.created_by = $3::uuid for update of o`, [messageId, r.id, actor.userId]);
  const o = rows[0];
  if (!o) throw notFound('That email');
  if (o.status === 'sent' || o.sending) throw conflict('EMAIL_GONE', 'That email has already gone.');
  if (o.status !== 'cancelled') {
    await sql.query(`update outbound_messages set status = 'cancelled' where id = $1::uuid`, [o.id]);
    await audit(sql, actor, 'request.email_called_off', 'ticket', r.id, { number: r.number, messageId });
  }
  return getRequest(sql, actor, r.id);
}

/** Take a message out of the conversation, and its files with it. Its place, author and time stay. */
export async function removeMessage(sql: Sql, actor: Actor, id: string, messageId: string) {
  assertCan(actor, 'desk', 'edit');
  const r = await ticketRow(sql, id, true);
  if (!isUuid(messageId)) throw notFound('Message');
  const { rows } = await sql.query<{ kind: string; removed_at: Date | null }>(
    `select kind, removed_at from ticket_messages where id = $1::uuid and ticket_id = $2::uuid for update`, [messageId, r.id]);
  if (!rows[0]) throw notFound('Message');
  if (rows[0].removed_at) throw conflict('ALREADY_REMOVED', 'That message has already been removed');
  // Its files go with it, so it waits while one of them must stay (guard_message_with_kept_files, 0050).
  const { rows: kept } = await sql.query(
    `select 1 from attachments where ticket_message_id = $1::uuid and deleted_at is null and attachment_kept(retention_kind, retention_until, legal_hold) limit 1`, [messageId]);
  if (kept[0]) throw conflict('FILE_KEPT', 'A file on this message is being kept, so the message can’t be removed yet');
  const { rows: files } = await sql.query(
    `update attachments set deleted_at = now(), deleted_by = $2::uuid where ticket_message_id = $1::uuid and deleted_at is null returning id`, [messageId, actor.userId]);
  await sql.query(`update ticket_messages set removed_at = now(), removed_by = $2::uuid where id = $1::uuid`, [messageId, actor.userId]);
  await audit(sql, actor, 'request.message_removed', 'ticket', r.id, { number: r.number, messageId, kind: rows[0].kind, files: files.length });
  return getRequest(sql, actor, r.id);
}
