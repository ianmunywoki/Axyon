import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, forbidden, notFound, unprocessable } from '../errors.js';
import { audit } from './books.js';
import { answers, getRequest, holdOpen, ticketRow } from './desk.js';
import { assertCan, type Actor } from './permissions.js';
import { assertMember, cleanHours } from './projects.js';
import { addDays, assertDate, isUuid, kenyaDate, optionalBool, optionalText } from './validate.js';

// Time spent on a request (migration 0061). It is ordinary time in the request's project, so the timesheet,
// the project and billing time have it already; changing or deleting an entry is the timesheet's
// (services/projects.ts). Whoever may answer a request logs their own time on it, and needs no sight of the
// project. Anyone else's needs projects:edit. Never shown to a client: who, how long, or the note.

interface GoesTo { id: string; name: string; is_open: boolean; is_billable: boolean }
const goesTo = async (sql: Sql, id: string) => (await sql.query<GoesTo>(`select id, name, is_open, is_billable from desk_time_project($1::uuid)`, [id])).rows[0] ?? null;

const ENTRIES = 200;

/** The time on one request as this person may see it: everyone's with projects:view, else their own (the policy on time). */
export async function timeOf(sql: Sql, actor: Actor, r: { id: string; closed: boolean; answers: boolean }) {
  const project = await goesTo(sql, r.id);
  const { rows } = await sql.query<{ id: string; date: string; hours: string; note: string | null; billable: boolean; billed: boolean; user_id: string; name: string; total: string }>(
    `select e.id, e.entry_date::text as date, e.hours::text as hours, e.note, e.billable, e.time_bill_id is not null as billed, e.user_id, u.display_name as name, (sum(e.hours) over ())::text as total
       from time_entries e join users u on u.id = e.user_id where e.ticket_id = $1::uuid order by e.entry_date desc, e.created_at desc limit ${ENTRIES}`, [r.id]);
  return {
    project: project && { id: actor.can('projects', 'view') ? project.id : null, name: project.name, open: project.is_open },
    /** Whether these are everyone's hours or only this person's. */
    everyones: actor.can('projects', 'view'),
    hours: Number(rows[0]?.total ?? 0),
    entries: rows.map((e) => ({
      id: e.id, date: e.date, hours: Number(e.hours), note: e.note, billable: e.billable, by: { id: e.user_id, name: e.name },
      canRemove: !e.billed && (e.user_id === actor.userId || actor.can('projects', 'edit')),
    })),
    canLog: Boolean(project?.is_open) && (r.answers || actor.can('projects', 'edit')),
    canChoose: !r.closed && actor.can('desk', 'edit') && actor.can('projects', 'view'),
  };
}

/** Log time on a request: one's own, or with projects:edit somebody else's. Also once it is closed, since the work is often written down after. */
export async function logRequestTime(sql: Sql, deps: Deps, actor: Actor, id: string, input: Record<string, unknown>) {
  const userId = input.userId === undefined || input.userId === actor.userId ? actor.userId : input.userId;
  if (userId !== actor.userId) assertCan(actor, 'projects', 'edit');
  const r = await ticketRow(sql, id);
  if (!answers(actor, r) && !actor.can('projects', 'edit')) throw forbidden('Your role does not allow logging time on this request.');
  if (userId !== actor.userId) {
    if (!isUuid(userId)) throw badRequest('INVALID_PERSON', 'Choose whose time it is');
    await assertMember(sql, userId, 'whose time it is');
  }
  const date = assertDate(input.date, 'Date');
  if (date > addDays(kenyaDate(deps.now()), 7)) throw badRequest('INVALID_DATE', 'Time can be entered at most a week ahead');
  const hours = cleanHours(input.hours);
  const note = optionalText(input.note, 500, 'Note');
  const project = await goesTo(sql, r.id);
  if (!project) throw unprocessable('NO_PROJECT', 'There is no project for this request’s time to go to. Choose one here, or on the client’s support plan.');
  if (!project.is_open) throw unprocessable('PROJECT_CLOSED', `${project.name} is closed, so time can’t go to it. Choose another project.`);
  const billable = optionalBool(input.billable, 'Billable') ?? project.is_billable;
  const { rows } = await sql.query<{ id: string }>(
    `insert into time_entries (company_id, user_id, project_id, ticket_id, entry_date, hours, note, billable, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::date, $6::numeric, $7, $8, $9::uuid) returning id`,
    [actor.companyId, userId, project.id, r.id, date, hours.toFixed(2), note, billable, actor.userId]);
  await audit(sql, actor, 'request.time_logged', 'ticket', r.id, { number: r.number, entryId: rows[0]!.id, userId, hours, date });
  return getRequest(sql, actor, r.id);
}

/** The open projects this request's time could go to: its client's. */
export async function projectChoices(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'desk', 'edit');
  assertCan(actor, 'projects', 'view');
  const r = await ticketRow(sql, id);
  const { rows } = await sql.query<{ id: string; name: string }>(
    `select id, name from projects where client_id is not distinct from $1::uuid and status not in ('done', 'cancelled') order by lower(name), id limit 200`, [r.client_id]);
  return { projects: rows };
}

/** Choose where this request's time goes from now on, or go back to its plan's project (null). Time already logged stays where it is. */
export async function setRequestProject(sql: Sql, actor: Actor, id: string, input: { projectId?: unknown }) {
  assertCan(actor, 'desk', 'edit');
  assertCan(actor, 'projects', 'view');
  const to = input?.projectId === null || input?.projectId === '' ? null : input?.projectId;
  if (to !== null && !isUuid(to)) throw badRequest('INVALID_PROJECT', 'Choose a project from the list');
  if (!isUuid(id)) throw notFound('Request');
  const r = await holdOpen(sql, id);
  if (to) {
    const { rows } = await sql.query(`select 1 from projects where id = $1::uuid and client_id is not distinct from $2::uuid and status not in ('done', 'cancelled')`, [to, r.client_id]);
    if (!rows[0]) throw badRequest('INVALID_PROJECT', 'Choose an open project of this request’s client');
  }
  const { rows: changed } = await sql.query(`update tickets set project_id = $2::uuid where id = $1::uuid and project_id is distinct from $2::uuid returning id`, [r.id, to]);
  if (changed[0]) await audit(sql, actor, 'request.project_chosen', 'ticket', r.id, { number: r.number, projectId: to });
  return getRequest(sql, actor, r.id);
}
