import { startingVat, type VatCode } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { fileIds, postDrafts } from './attachments.js';
import { audit, lockCompany } from './books.js';
import { cleanCurrency } from './fx-documents.js';
import { createInvoice, type CreateInvoiceInput } from './invoicing.js';
import { assertCan, type Actor } from './permissions.js';
import { MAX_AMOUNT, addDays, assertDate, isUuid, kenyaDate, optionalBool, optionalText } from './validate.js';

// Projects, tasks and time. Row-level security (migration 0018) checks the same rules again:
// everyone may see and move along the tasks assigned to them and enter their own time.

export const PROJECT_STATUSES = ['planned', 'active', 'on_hold', 'done', 'cancelled'] as const;
export const BILLING_TYPES = ['fixed_price', 'time_and_materials', 'not_billable'] as const;
export const TASK_STATUSES = ['todo', 'in_progress', 'waiting', 'done'] as const;
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

type ProjectStatus = (typeof PROJECT_STATUSES)[number];
type BillingType = (typeof BILLING_TYPES)[number];

const oneOf = <T extends string>(list: readonly T[], value: unknown, code: string, message: string): T => {
  if (typeof value !== 'string' || !(list as readonly string[]).includes(value)) throw badRequest(code, message);
  return value as T;
};

function optionalDate(value: unknown, label: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  return assertDate(value, label);
}

function optionalMoney(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_AMOUNT) {
    throw badRequest('INVALID_AMOUNT', `${label} must be a whole number of cents, zero or more`);
  }
  return value;
}

/** An active, human member of this company. */
export async function assertMember(sql: Sql, userId: unknown, label: string): Promise<string> {
  if (!isUuid(userId)) throw badRequest('INVALID_PERSON', `Choose ${label} from your team`);
  const { rows } = await sql.query(
    `select 1 from memberships m join users u on u.id = m.user_id where m.user_id = $1::uuid and m.status = 'active' and not u.is_agent`,
    [userId],
  );
  if (!rows[0]) throw badRequest('INVALID_PERSON', `Choose ${label} from your team`);
  return userId;
}

async function assertClient(sql: Sql, clientId: unknown): Promise<string | null> {
  if (clientId === undefined || clientId === null || clientId === '') return null;
  if (!isUuid(clientId)) throw badRequest('INVALID_CLIENT', 'Choose a client from your list');
  const { rows } = await sql.query(`select 1 from clients where id = $1::uuid`, [clientId]);
  if (!rows[0]) throw badRequest('INVALID_CLIENT', 'Choose a client from your list');
  return clientId;
}

// ------------------------------------------------------------------ projects

export interface ProjectInput {
  name?: string;
  clientId?: string | null;
  division?: string | null;
  ownerId?: string;
  startDate?: string | null;
  endDate?: string | null;
  status?: string;
  /** Budget in cents (KES). */
  budget?: number | null;
  billingType?: string;
  /** Hourly rate for the project, in cents. */
  rate?: number | null;
  /** Hourly rates per person, in cents, by user id. */
  personRates?: Record<string, number>;
  description?: string | null;
}

interface ProjectRow {
  id: string; code: string; name: string; client_id: string | null; client_name: string | null; division: string | null;
  owner_id: string; owner_name: string; start_date: string | null; end_date: string | null; status: ProjectStatus;
  budget_minor: string | null; billing_type: BillingType; rate_minor: string | null; person_rates: Record<string, number>;
  description: string | null; created_at: string;
}

const PROJECT_SELECT = `select p.id, p.code, p.name, p.client_id, c.name as client_name, p.division, p.owner_id, u.display_name as owner_name,
    p.start_date::text as start_date, p.end_date::text as end_date, p.status, p.budget_minor::text as budget_minor, p.billing_type,
    p.rate_minor::text as rate_minor, p.person_rates, p.description, p.created_at::text as created_at
  from projects p
  left join clients c on c.id = p.client_id
  join users u on u.id = p.owner_id`;

const toProject = (r: ProjectRow) => ({
  id: r.id,
  code: r.code,
  name: r.name,
  clientId: r.client_id,
  clientName: r.client_name,
  division: r.division,
  ownerId: r.owner_id,
  ownerName: r.owner_name,
  startDate: r.start_date,
  endDate: r.end_date,
  status: r.status,
  budget: r.budget_minor === null ? null : Number(r.budget_minor),
  billingType: r.billing_type,
  rate: r.rate_minor === null ? null : Number(r.rate_minor),
  personRates: r.person_rates ?? {},
  description: r.description,
  createdAt: r.created_at,
});
export type Project = ReturnType<typeof toProject>;

async function cleanProject(sql: Sql, input: ProjectInput, current?: Project) {
  const has = (k: keyof ProjectInput) => input[k] !== undefined;
  const name = String((has('name') ? input.name : current?.name) ?? '').trim();
  if (!name) throw badRequest('INVALID_NAME', 'Give the project a name');
  if (name.length > 200) throw badRequest('INVALID_NAME', 'Keep the name under 200 characters');
  const clientId = has('clientId') ? await assertClient(sql, input.clientId) : current?.clientId ?? null;
  const division = has('division') ? optionalText(input.division, 100, 'Division') : current?.division ?? null;
  const ownerId = has('ownerId') ? await assertMember(sql, input.ownerId, 'the project owner') : current?.ownerId;
  const startDate = has('startDate') ? optionalDate(input.startDate, 'Start date') : current?.startDate ?? null;
  const endDate = has('endDate') ? optionalDate(input.endDate, 'End date') : current?.endDate ?? null;
  if (startDate && endDate && endDate < startDate) throw badRequest('INVALID_DATE', 'The end date is before the start date');
  const status = has('status')
    ? oneOf(PROJECT_STATUSES, input.status, 'INVALID_STATUS', 'Status is planned, active, on hold, done or cancelled')
    : current?.status ?? 'planned';
  const budget = has('budget') ? optionalMoney(input.budget, 'Budget') : current?.budget ?? null;
  const billingType = has('billingType')
    ? oneOf(BILLING_TYPES, input.billingType, 'INVALID_BILLING', 'Billing is fixed price, time and materials, or not billable')
    : current?.billingType ?? 'fixed_price';
  const rate = has('rate') ? optionalMoney(input.rate, 'Hourly rate') : current?.rate ?? null;
  let personRates = current?.personRates ?? {};
  if (has('personRates')) {
    const pr = input.personRates;
    if (!pr || typeof pr !== 'object' || Array.isArray(pr)) throw badRequest('INVALID_RATES', 'Rates per person must be a list of people and amounts');
    const entries = Object.entries(pr);
    if (entries.length > 200) throw badRequest('INVALID_RATES', 'Too many rates');
    personRates = {};
    for (const [userId, amount] of entries) {
      await assertMember(sql, userId, 'each person with a rate');
      const cents = optionalMoney(amount, 'Each hourly rate');
      if (cents !== null) personRates[userId] = cents;
    }
  }
  return {
    name, clientId, division, ownerId, startDate, endDate, status, budget, billingType, rate, personRates,
    description: has('description') ? optionalText(input.description, 4000, 'Description') : current?.description ?? null,
  };
}

async function projectRecord(sql: Sql, id: string): Promise<Project> {
  if (!isUuid(id)) throw notFound('Project');
  const { rows } = await sql.query<ProjectRow>(`${PROJECT_SELECT} where p.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Project');
  return toProject(rows[0]);
}

/**
 * Codes are PRJ-YY-NNNN: YY the year the project was set up, NNNN counting from 0001 each year.
 * `from.dealId` is set only by startProjectFromDeal (services/connections.ts), never from a request body:
 * the link is written once, here, and has no update right (migration 0021).
 */
export async function createProject(sql: Sql, deps: Deps, actor: Actor, input: ProjectInput, from: { dealId?: string } = {}) {
  assertCan(actor, 'projects', 'create');
  const p = await cleanProject(sql, { ownerId: actor.userId, ...(input ?? {}) });
  const year = Number(kenyaDate(deps.now()).slice(0, 4));
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ next: number }>(`select (coalesce(max(seq), 0) + 1)::int as next from projects where year = $1::int`, [year]);
  const seq = rows[0]!.next;
  if (seq > 9999) throw conflict('TOO_MANY_PROJECTS', `There are already 9,999 projects in ${year}`);
  const code = `PRJ-${String(year % 100).padStart(2, '0')}-${String(seq).padStart(4, '0')}`;
  const id = deps.newId();
  await sql.query(
    `insert into projects (id, company_id, code, year, seq, name, client_id, division, owner_id, start_date, end_date, status, budget_minor,
                           billing_type, rate_minor, person_rates, description, created_by, deal_id)
     values ($1::uuid, $2::uuid, $3, $4::int, $5::int, $6, $7::uuid, $8, $9::uuid, $10::date, $11::date, $12, $13::bigint, $14, $15::bigint, $16::jsonb, $17, $18::uuid, $19::uuid)`,
    [id, actor.companyId, code, year, seq, p.name, p.clientId, p.division, p.ownerId, p.startDate, p.endDate, p.status, p.budget,
      p.billingType, p.rate, JSON.stringify(p.personRates), p.description, actor.userId, from.dealId ?? null],
  );
  await audit(sql, actor, 'project.created', 'project', id, { code, name: p.name, ...(from.dealId ? { dealId: from.dealId } : {}) });
  return projectRecord(sql, id);
}

export async function updateProject(sql: Sql, actor: Actor, id: string, input: ProjectInput) {
  assertCan(actor, 'projects', 'edit');
  const current = await projectRecord(sql, id);
  const p = await cleanProject(sql, input ?? {}, current);
  await sql.query(
    `update projects set name = $2, client_id = $3::uuid, division = $4, owner_id = $5::uuid, start_date = $6::date, end_date = $7::date, status = $8,
            budget_minor = $9::bigint, billing_type = $10, rate_minor = $11::bigint, person_rates = $12::jsonb, description = $13, updated_at = now()
      where id = $1::uuid`,
    [id, p.name, p.clientId, p.division, p.ownerId, p.startDate, p.endDate, p.status, p.budget, p.billingType, p.rate, JSON.stringify(p.personRates), p.description],
  );
  const changed = (Object.keys(p) as (keyof typeof p)[]).filter((k) => JSON.stringify(p[k] ?? null) !== JSON.stringify((current as Record<string, unknown>)[k] ?? null));
  await audit(sql, actor, 'project.updated', 'project', id, { code: current.code, changed });
  return projectRecord(sql, id);
}

/** Hours and their value at the project's rates. Value is null where no rate applies. */
const TOTALS_SQL = `
  left join lateral (
    select coalesce(sum(te.hours), 0)::text as hours,
           coalesce(sum(te.hours) filter (where te.billable), 0)::text as billable_hours,
           coalesce(sum(te.hours) filter (where te.billable and te.time_bill_id is null), 0)::text as unbilled_hours,
           coalesce(sum(te.hours) filter (where te.invoice_id is not null), 0)::text as invoiced_hours,
           coalesce(sum(round(te.hours * coalesce((p.person_rates ->> te.user_id::text)::bigint, p.rate_minor))), 0)::text as value_minor,
           bool_or(coalesce((p.person_rates ->> te.user_id::text)::bigint, p.rate_minor) is null) as some_unrated
      from time_entries te where te.project_id = p.id
  ) t on true
  left join lateral (
    select count(*) filter (where tk.status <> 'done')::int as open_tasks,
           count(*) filter (where tk.status <> 'done' and tk.due_date < $1::date)::int as overdue_tasks
      from tasks tk where tk.project_id = p.id
  ) k on true`;

type TotalsRow = { hours: string; billable_hours: string; unbilled_hours: string; invoiced_hours: string; value_minor: string; some_unrated: boolean | null; open_tasks: number; overdue_tasks: number };
const toTotals = (r: TotalsRow) => ({
  hours: Number(r.hours),
  billableHours: Number(r.billable_hours),
  unbilledHours: Number(r.unbilled_hours),
  invoicedHours: Number(r.invoiced_hours),
  timeValue: Number(r.value_minor),
  someTimeUnrated: Boolean(r.some_unrated),
  openTasks: Number(r.open_tasks),
  overdueTasks: Number(r.overdue_tasks),
});

/** Hourly rates are for people who set them or bill with them. */
const ratesFor = (actor: Actor) => <T extends Project>(p: T): T =>
  actor.can('projects', 'edit') || actor.can('invoices', 'create') ? p : { ...p, rate: null, personRates: {} };

export async function listProjects(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'projects', 'view');
  const { rows } = await sql.query<ProjectRow & TotalsRow>(
    `select q.*, t.*, k.* from (${PROJECT_SELECT}) q
       join projects p on p.id = q.id ${TOTALS_SQL}
      order by q.code desc limit 1000`,
    [kenyaDate(deps.now())],
  );
  return rows.map((r) => ratesFor(actor)({ ...toProject(r), ...toTotals(r) }));
}

export async function getProject(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'projects', 'view');
  const project = await projectRecord(sql, id);
  const today = kenyaDate(deps.now());
  const { rows: totals } = await sql.query<TotalsRow>(`select t.*, k.* from projects p ${TOTALS_SQL} where p.id = $2::uuid`, [today, id]);
  const tasks = await taskRows(sql, `t.project_id = $1::uuid`, [id], 1000);
  const time = await timeRows(sql, `te.project_id = $1::uuid`, [id], 2000);
  const canBill = actor.can('invoices', 'create');
  const { rows: bills } = canBill
    ? await sql.query<{ id: string; status: string; created_at: string; invoice_id: string | null; number: string | null; gross_minor: string | null; hours: string }>(
        `select b.id, b.status, b.created_at::text as created_at, b.invoice_id, i.number, i.gross_minor::text as gross_minor,
                (select coalesce(sum(hours), 0)::text from time_entries te where te.time_bill_id = b.id) as hours
           from time_bills b left join invoices i on i.id = b.invoice_id
          where b.project_id = $1::uuid order by b.created_at desc`,
        [id],
      )
    : { rows: [] };
  return {
    ...ratesFor(actor)(project),
    ...toTotals(totals[0]!),
    tasks,
    time,
    canBill,
    bills: bills.map((b) => ({
      id: b.id, status: b.status, createdAt: b.created_at, invoiceId: b.invoice_id, invoiceNumber: b.number,
      invoiceTotal: b.gross_minor === null ? null : Number(b.gross_minor), hours: Number(b.hours),
    })),
  };
}

/**
 * What someone may pick when adding a task or logging time: projects they can see (all of them with
 * projects:view, otherwise those where a task is theirs), and the people in the company.
 */
export async function projectOptions(sql: Sql, actor: Actor) {
  const { rows: projects } = await sql.query<{ id: string; code: string; name: string; status: string }>(
    `select id, code, name, status from projects where status in ('planned', 'active', 'on_hold') order by name limit 1000`,
  );
  // Colleagues' names only for people who work with projects; anyone else picks only themselves.
  const everyone = actor.can('projects', 'view') || actor.can('projects', 'create') || actor.can('projects', 'edit');
  const { rows: people } = await sql.query<{ id: string; name: string }>(
    `select u.id, u.display_name as name from memberships m join users u on u.id = m.user_id
      where m.status = 'active' and not u.is_agent and ($1::boolean or u.id = $2::uuid) order by u.display_name`,
    [everyone, actor.userId],
  );
  return { projects, people, me: actor.userId };
}

// ------------------------------------------------------------------- tasks

export interface ChecklistItem { text: string; done: boolean }

export interface TaskInput {
  title?: string;
  description?: string | null;
  projectId?: string | null;
  assigneeId?: string | null;
  dueDate?: string | null;
  priority?: string;
  status?: string;
  checklist?: ChecklistItem[];
}

interface TaskRow {
  id: string; title: string; description: string | null; project_id: string | null; project_code: string | null; project_name: string | null;
  assignee_id: string | null; assignee_name: string | null; due_date: string | null; priority: string; status: string;
  checklist: ChecklistItem[]; created_by: string; created_at: string; completed_at: string | null; comments: number;
}

async function taskRows(sql: Sql, where: string, params: unknown[], limit: number) {
  const { rows } = await sql.query<TaskRow>(
    `select t.id, t.title, t.description, t.project_id, p.code as project_code, p.name as project_name, t.assignee_id, u.display_name as assignee_name,
            t.due_date::text as due_date, t.priority, t.status, t.checklist, t.created_by, t.created_at::text as created_at,
            t.completed_at::text as completed_at, (select count(*)::int from task_comments c where c.task_id = t.id) as comments
       from tasks t
       left join projects p on p.id = t.project_id
       left join users u on u.id = t.assignee_id
      where ${where}
      order by t.due_date nulls last, t.created_at
      limit ${limit}`,
    params,
  );
  return rows.map((r) => ({
    id: r.id, title: r.title, description: r.description, projectId: r.project_id, projectCode: r.project_code, projectName: r.project_name,
    assigneeId: r.assignee_id, assigneeName: r.assignee_name, dueDate: r.due_date, priority: r.priority, status: r.status,
    checklist: r.checklist ?? [], createdBy: r.created_by, createdAt: r.created_at, completedAt: r.completed_at, comments: Number(r.comments),
  }));
}
export type Task = Awaited<ReturnType<typeof taskRows>>[number];

function cleanChecklist(value: unknown): ChecklistItem[] {
  if (!Array.isArray(value) || value.length > 50) throw badRequest('INVALID_CHECKLIST', 'A checklist has at most 50 items');
  return value.map((item, i) => {
    if (!item || typeof item !== 'object') throw badRequest('INVALID_CHECKLIST', `Checklist item ${i + 1} is not valid`);
    const text = String((item as ChecklistItem).text ?? '').trim();
    if (!text || text.length > 200) throw badRequest('INVALID_CHECKLIST', `Checklist item ${i + 1} needs words (under 200 characters)`);
    const done = optionalBool((item as ChecklistItem).done, `Checklist item ${i + 1}`) ?? false;
    return { text, done };
  });
}

async function taskRecord(sql: Sql, id: string): Promise<Task> {
  if (!isUuid(id)) throw notFound('Task');
  const [task] = await taskRows(sql, `t.id = $1::uuid`, [id], 1);
  if (!task) throw notFound('Task');
  return task;
}

/** A project someone can see (row-level security decides) and that is still open for work. */
async function usableProject(sql: Sql, projectId: unknown): Promise<string> {
  if (!isUuid(projectId)) throw badRequest('INVALID_PROJECT', 'Choose a project');
  const { rows } = await sql.query<{ status: string }>(`select status from projects where id = $1::uuid`, [projectId]);
  if (!rows[0]) throw badRequest('INVALID_PROJECT', 'Choose a project');
  if (rows[0].status === 'done' || rows[0].status === 'cancelled') throw unprocessable('PROJECT_CLOSED', 'That project is closed. Reopen it first.');
  return projectId;
}

/**
 * Add a task. Anyone may add a personal task for themselves; a task in a project, or for someone
 * else, needs projects:create.
 */
export async function createTask(sql: Sql, deps: Deps, actor: Actor, input: TaskInput) {
  const i = input ?? {};
  const projectId = i.projectId === undefined || i.projectId === null || i.projectId === '' ? null : i.projectId;
  const assigneeId = i.assigneeId === undefined ? actor.userId : i.assigneeId === null || i.assigneeId === '' ? null : i.assigneeId;
  const personal = projectId === null && assigneeId === actor.userId;
  if (!personal) assertCan(actor, 'projects', 'create');
  const title = String(i.title ?? '').trim();
  if (!title || title.length > 200) throw badRequest('INVALID_TITLE', 'Give the task a title (under 200 characters)');
  if (projectId) await usableProject(sql, projectId);
  if (assigneeId) await assertMember(sql, assigneeId, 'who does the task');
  const status = i.status === undefined ? 'todo' : oneOf(TASK_STATUSES, i.status, 'INVALID_STATUS', 'Status is to do, in progress, waiting or done');
  const id = deps.newId();
  await sql.query(
    `insert into tasks (id, company_id, project_id, title, description, assignee_id, due_date, priority, status, checklist, completed_at, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7::date, $8, $9, $10::jsonb, case when $9 = 'done' then now() end, $11::uuid)`,
    [id, actor.companyId, projectId, title, optionalText(i.description, 4000, 'Description'), assigneeId, optionalDate(i.dueDate, 'Due date'),
      i.priority === undefined ? 'normal' : oneOf(PRIORITIES, i.priority, 'INVALID_PRIORITY', 'Priority is low, normal, high or urgent'),
      status, JSON.stringify(i.checklist === undefined ? [] : cleanChecklist(i.checklist)), actor.userId],
  );
  await audit(sql, actor, 'task.created', 'task', id, { title, projectId, assigneeId });
  return taskRecord(sql, id);
}

/**
 * Change a task. With projects:edit, or on a task you created, anything can change. On a task that
 * is only assigned to you, the status and checklist can.
 */
export async function updateTask(sql: Sql, actor: Actor, id: string, input: TaskInput) {
  const current = await taskRecord(sql, id);
  const i = input ?? {};
  const full = actor.can('projects', 'edit')
    || (current.createdBy === actor.userId && (actor.can('projects', 'create') || (current.projectId === null && current.assigneeId === actor.userId)));
  if (!full && current.assigneeId !== actor.userId) throw forbidden('Your role does not allow you to edit tasks. Ask your company admin.');
  const reshape = (['title', 'description', 'projectId', 'assigneeId', 'dueDate', 'priority'] as const).filter((k) => i[k] !== undefined);
  if (!full && reshape.length) throw forbidden('You can change the status and checklist of a task assigned to you. Ask the project owner to change the rest.');

  const title = i.title === undefined ? current.title : String(i.title).trim();
  if (!title || title.length > 200) throw badRequest('INVALID_TITLE', 'Give the task a title (under 200 characters)');
  const projectId = i.projectId === undefined ? current.projectId : i.projectId || null;
  if (projectId && projectId !== current.projectId) {
    assertCan(actor, 'projects', 'create');
    await usableProject(sql, projectId);
  }
  const assigneeId = i.assigneeId === undefined ? current.assigneeId : i.assigneeId || null;
  if (assigneeId && assigneeId !== current.assigneeId) await assertMember(sql, assigneeId, 'who does the task');
  if (projectId !== current.projectId || assigneeId !== current.assigneeId) {
    // Moving a task into a project, or giving it to someone else, is project work.
    if (!(projectId === null && assigneeId === actor.userId)) assertCan(actor, 'projects', 'create');
  }
  const status = i.status === undefined ? current.status : oneOf(TASK_STATUSES, i.status, 'INVALID_STATUS', 'Status is to do, in progress, waiting or done');
  await sql.query(
    `update tasks set title = $2, description = $3, project_id = $4::uuid, assignee_id = $5::uuid, due_date = $6::date, priority = $7, status = $8,
            checklist = $9::jsonb, completed_at = case when $8 = 'done' then coalesce(completed_at, now()) else null end, updated_at = now()
      where id = $1::uuid`,
    [id, title,
      i.description === undefined ? current.description : optionalText(i.description, 4000, 'Description'),
      projectId, assigneeId,
      i.dueDate === undefined ? current.dueDate : optionalDate(i.dueDate, 'Due date'),
      i.priority === undefined ? current.priority : oneOf(PRIORITIES, i.priority, 'INVALID_PRIORITY', 'Priority is low, normal, high or urgent'),
      status,
      JSON.stringify(i.checklist === undefined ? current.checklist : cleanChecklist(i.checklist))],
  );
  if (status !== current.status) await audit(sql, actor, 'task.status', 'task', id, { from: current.status, to: status });
  return taskRecord(sql, id);
}

export async function getTask(sql: Sql, actor: Actor, id: string) {
  const task = await taskRecord(sql, id);
  const { rows } = await sql.query<{ id: string; author_id: string; author_name: string; body: string; created_at: string }>(
    `select c.id, c.author_id, u.display_name as author_name, c.body, c.created_at::text as created_at
       from task_comments c join users u on u.id = c.author_id where c.task_id = $1::uuid order by c.created_at, c.id`,
    [id],
  );
  const full = actor.can('projects', 'edit')
    || (task.createdBy === actor.userId && (actor.can('projects', 'create') || (task.projectId === null && task.assigneeId === actor.userId)));
  return {
    ...task,
    canEdit: full,
    canMove: full || task.assigneeId === actor.userId,
    comments: rows.map((r) => ({ id: r.id, authorId: r.author_id, authorName: r.author_name, body: r.body, createdAt: r.created_at })),
  };
}

/** A comment: words, files (added first as drafts, see attachments.ts), or both. */
export async function addComment(sql: Sql, deps: Deps, actor: Actor, taskId: string, input: { body?: unknown; attachmentIds?: unknown }) {
  await taskRecord(sql, taskId);
  const body = String(input?.body ?? '').trim();
  const files = fileIds(input?.attachmentIds);
  if (!body && files.length === 0) throw badRequest('INVALID_COMMENT', 'Write a comment or add a file first');
  if (body.length > 2000) throw badRequest('INVALID_COMMENT', 'Keep a comment under 2,000 characters');
  const id = deps.newId();
  await sql.query(`insert into task_comments (id, company_id, task_id, author_id, body) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5)`,
    [id, actor.companyId, taskId, actor.userId, body]);
  await postDrafts(sql, actor, files, { taskId, commentId: id });
  return getTask(sql, actor, taskId);
}

/** All tasks (projects:view), or only the ones that are yours. */
export async function listTasks(sql: Sql, actor: Actor, opts: { mine?: boolean; open?: boolean } = {}) {
  const mine = opts.mine || !actor.can('projects', 'view');
  return taskRows(sql, `(not $1::boolean or t.assignee_id = $2::uuid) and (not $3::boolean or t.status <> 'done')`, [mine, actor.userId, Boolean(opts.open)], 2000);
}

/** The signed-in person's open tasks: overdue, due today, and the rest. */
export async function myTasks(sql: Sql, deps: Deps, actor: Actor) {
  const today = kenyaDate(deps.now());
  const open = await taskRows(sql, `t.assignee_id = $1::uuid and t.status <> 'done'`, [actor.userId], 1000);
  const done = await taskRows(sql, `t.assignee_id = $1::uuid and t.status = 'done' and t.completed_at > now() - interval '7 days'`, [actor.userId], 100);
  return {
    today,
    overdue: open.filter((t) => t.dueDate && t.dueDate < today),
    dueToday: open.filter((t) => t.dueDate === today),
    later: open.filter((t) => !t.dueDate || t.dueDate > today),
    recentlyDone: done,
  };
}

// -------------------------------------------------------------------- time

export interface TimeInput {
  userId?: string;
  projectId?: string;
  taskId?: string | null;
  date?: string;
  hours?: number;
  note?: string | null;
  billable?: boolean;
}

interface TimeRow {
  id: string; user_id: string; user_name: string; project_id: string; project_code: string; project_name: string; task_id: string | null; ticket_id: string | null; ticket_number: string | null;
  task_title: string | null; entry_date: string; hours: string; note: string | null; billable: boolean; time_bill_id: string | null;
  invoice_id: string | null; invoice_number: string | null;
}

async function timeRows(sql: Sql, where: string, params: unknown[], limit: number) {
  const { rows } = await sql.query<TimeRow>(
    `select te.id, te.user_id, u.display_name as user_name, te.project_id, coalesce(p.code, o.code) as project_code, coalesce(p.name, o.name) as project_name, te.task_id, t.title as task_title,
            te.ticket_id, r.number as ticket_number, te.entry_date::text as entry_date, te.hours::text as hours, te.note, te.billable, te.time_bill_id, te.invoice_id, i.number as invoice_number
       from time_entries te
       join users u on u.id = te.user_id
       left join projects p on p.id = te.project_id
       -- One's own time on a request is in a project one may not see: its name alone (0061).
       left join desk_my_time_projects() o on o.id = te.project_id and te.ticket_id is not null and te.user_id = app_user_id()
       left join tasks t on t.id = te.task_id
       left join tickets r on r.id = te.ticket_id
       left join invoices i on i.id = te.invoice_id
      where coalesce(p.id, o.id) is not null and ${where}
      order by te.entry_date desc, te.created_at desc
      limit ${limit}`,
    params,
  );
  return rows.map((r) => ({
    id: r.id, userId: r.user_id, userName: r.user_name, projectId: r.project_id, projectCode: r.project_code, projectName: r.project_name,
    taskId: r.task_id, taskTitle: r.task_title,
    /** The request it was spent on. No number: it has gone to someone else since, and this person no longer sees it. */
    request: r.ticket_id ? { id: r.ticket_id, number: r.ticket_number } : null,
    date: r.entry_date, hours: Number(r.hours), note: r.note, billable: r.billable,
    billing: r.invoice_id ? ('invoiced' as const) : r.time_bill_id ? ('draft' as const) : null, invoiceId: r.invoice_id, invoiceNumber: r.invoice_number,
  }));
}
export type TimeEntry = Awaited<ReturnType<typeof timeRows>>[number];

export function cleanHours(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 24 || Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) {
    throw badRequest('INVALID_HOURS', 'Hours are above zero, at most 24 a day, with up to two decimals (like 1.25)');
  }
  return Math.round(value * 100) / 100;
}

async function cleanTime(sql: Sql, deps: Deps, input: TimeInput, current?: TimeEntry) {
  const has = (k: keyof TimeInput) => input[k] !== undefined;
  if (!current && !has('projectId')) throw badRequest('INVALID_PROJECT', 'Choose a project');
  if (current?.request && ((has('projectId') && input.projectId !== current.projectId) || (has('taskId') && input.taskId))) {
    throw badRequest('TIME_ON_REQUEST', 'Time on a request stays with it and its project. Delete it and log it again.');
  }
  const projectId = has('projectId') && !current?.request ? await usableProject(sql, input.projectId) : current?.projectId ?? '';
  let taskId = has('taskId') ? (input.taskId || null) : current?.taskId ?? null;
  if (taskId) {
    if (!isUuid(taskId)) throw badRequest('INVALID_TASK', 'Choose a task in this project');
    const { rows } = await sql.query(`select 1 from tasks where id = $1::uuid and project_id = $2::uuid`, [taskId, projectId]);
    if (!rows[0]) throw badRequest('INVALID_TASK', 'Choose a task in this project');
  } else taskId = null;
  const date = has('date') ? assertDate(input.date, 'Date') : current?.date;
  if (!date) throw badRequest('INVALID_DATE', 'Choose the day');
  if (date > addDays(kenyaDate(deps.now()), 7)) throw badRequest('INVALID_DATE', 'Time can be entered at most a week ahead');
  const hours = has('hours') ? cleanHours(input.hours) : current?.hours;
  if (hours === undefined) throw badRequest('INVALID_HOURS', 'Enter the hours');
  return {
    projectId, taskId, date, hours,
    note: has('note') ? optionalText(input.note, 500, 'Note') : current?.note ?? null,
    billable: optionalBool(input.billable, 'Billable') ?? current?.billable
      ?? (await sql.query<{ billing_type: string }>(`select billing_type from projects where id = $1::uuid`, [projectId])).rows[0]!.billing_type !== 'not_billable',
  };
}

export async function timeRecord(sql: Sql, id: string): Promise<TimeEntry> {
  if (!isUuid(id)) throw notFound('Time entry');
  const [entry] = await timeRows(sql, `te.id = $1::uuid`, [id], 1);
  if (!entry) throw notFound('Time entry');
  return entry;
}

/** Log time. Your own needs no permission; someone else's needs projects:edit. */
export async function createTime(sql: Sql, deps: Deps, actor: Actor, input: TimeInput) {
  const i = input ?? {};
  const userId = i.userId === undefined || i.userId === actor.userId ? actor.userId : i.userId;
  if (userId !== actor.userId) {
    assertCan(actor, 'projects', 'edit');
    await assertMember(sql, userId, 'whose time it is');
  }
  const t = await cleanTime(sql, deps, i);
  const id = deps.newId();
  await sql.query(
    `insert into time_entries (id, company_id, user_id, project_id, task_id, entry_date, hours, note, billable, created_by)
     values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::date, $7::numeric, $8, $9, $10::uuid)`,
    [id, actor.companyId, userId, t.projectId, t.taskId, t.date, t.hours.toFixed(2), t.note, t.billable, actor.userId],
  );
  return timeRecord(sql, id);
}

function assertTimeEditable(actor: Actor, entry: TimeEntry) {
  if (entry.userId !== actor.userId && !actor.can('projects', 'edit')) throw forbidden('You can only change your own time. Ask your company admin.');
  if (entry.billing === 'invoiced') throw conflict('TIME_INVOICED', `This time is on invoice ${entry.invoiceNumber ?? ''} and can't be changed`);
  if (entry.billing === 'draft') throw conflict('TIME_ON_DRAFT', 'This time is on a draft invoice. Delete the draft first to change it.');
}

export async function updateTime(sql: Sql, deps: Deps, actor: Actor, id: string, input: TimeInput) {
  const current = await timeRecord(sql, id);
  assertTimeEditable(actor, current);
  if (input?.userId !== undefined && input.userId !== current.userId) throw badRequest('INVALID_PERSON', "Time can't be moved to someone else. Delete it and add it again.");
  const t = await cleanTime(sql, deps, input ?? {}, current);
  await sql.query(
    `update time_entries set project_id = $2::uuid, task_id = $3::uuid, entry_date = $4::date, hours = $5::numeric, note = $6, billable = $7, updated_at = now()
      where id = $1::uuid`,
    [id, t.projectId, t.taskId, t.date, t.hours.toFixed(2), t.note, t.billable],
  );
  return timeRecord(sql, id);
}

export async function deleteTime(sql: Sql, actor: Actor, id: string) {
  const current = await timeRecord(sql, id);
  assertTimeEditable(actor, current);
  await sql.query(`delete from time_entries where id = $1::uuid`, [id]);
  return { deleted: true };
}

/** Monday of the week that holds `date`. */
const mondayOf = (date: string) => {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, day === 0 ? -6 : 1 - day);
};

/** One person's week, Monday to Sunday: yours, or anyone's with projects:view. */
export async function timesheet(sql: Sql, deps: Deps, actor: Actor, opts: { week?: string; userId?: string }) {
  const userId = opts.userId && opts.userId !== actor.userId ? opts.userId : actor.userId;
  if (userId !== actor.userId) {
    assertCan(actor, 'projects', 'view');
    if (!isUuid(userId)) throw notFound('Person');
  }
  const start = mondayOf(opts.week ? assertDate(opts.week, 'Week') : kenyaDate(deps.now()));
  const end = addDays(start, 6);
  const entries = await timeRows(sql, `te.user_id = $1::uuid and te.entry_date between $2::date and $3::date`, [userId, start, end], 1000);
  const days = Array.from({ length: 7 }, (_, n) => addDays(start, n));
  const rowsByKey = new Map<string, { projectId: string; projectCode: string; projectName: string; taskId: string | null; taskTitle: string | null; request: TimeEntry['request']; hours: number[]; total: number }>();
  for (const e of entries) {
    const key = `${e.projectId}:${e.taskId ?? e.request?.id ?? ''}`;
    let row = rowsByKey.get(key);
    if (!row) {
      row = { projectId: e.projectId, projectCode: e.projectCode, projectName: e.projectName, taskId: e.taskId, taskTitle: e.taskTitle, request: e.request, hours: days.map(() => 0), total: 0 };
      rowsByKey.set(key, row);
    }
    const d = days.indexOf(e.date);
    row.hours[d] = Math.round((row.hours[d]! + e.hours) * 100) / 100;
    row.total = Math.round((row.total + e.hours) * 100) / 100;
  }
  const dayTotals = days.map((_, d) => Math.round([...rowsByKey.values()].reduce((s, r) => s + r.hours[d]!, 0) * 100) / 100);
  return {
    userId,
    weekStart: start,
    days,
    rows: [...rowsByKey.values()].sort((a, b) => a.projectName.localeCompare(b.projectName) || (a.taskTitle ?? a.request?.number ?? '').localeCompare(b.taskTitle ?? b.request?.number ?? '')),
    dayTotals,
    total: Math.round(dayTotals.reduce((s, h) => s + h, 0) * 100) / 100,
    entries,
  };
}

/** The most days `timeByPerson` adds up in one request. */
export const TIME_BY_PERSON_DAYS = 92;

/**
 * Hours logged by each person between two dates (both included): who is carrying what, for the
 * projects page. Needs projects:view; row-level security keeps it to this company.
 */
export async function timeByPerson(sql: Sql, actor: Actor, opts: { from?: string; to?: string }) {
  assertCan(actor, 'projects', 'view');
  const from = assertDate(opts.from, 'From');
  const to = assertDate(opts.to, 'To');
  if (to < from) throw badRequest('INVALID_DATE', 'To must be on or after From');
  if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > (TIME_BY_PERSON_DAYS - 1) * 86_400_000) {
    throw badRequest('INVALID_DATE', `Add up at most ${TIME_BY_PERSON_DAYS} days of time at once`);
  }
  const { rows } = await sql.query<{ user_id: string; name: string; hours: string; billable_hours: string }>(
    `select te.user_id, u.display_name as name, sum(te.hours)::text as hours, coalesce(sum(te.hours) filter (where te.billable), 0)::text as billable_hours
       from time_entries te join users u on u.id = te.user_id
      where te.entry_date between $1::date and $2::date
      group by 1, 2 order by 3 desc, 2`,
    [from, to],
  );
  return rows.map((r) => ({ userId: r.user_id, name: r.name, hours: Number(r.hours), billableHours: Number(r.billable_hours) }));
}

// -------------------------------------------------------- billing time

interface BillLine { description: string; quantity: number; rate: number; vat: VatCode; account: string; division?: string; project?: string }

/**
 * Put unbilled, billable time from a time-and-materials project on a draft invoice. One line per task
 * or per person (and per rate). Each entry is held by the draft, so it can't be billed twice.
 */
export async function billTime(sql: Sql, deps: Deps, actor: Actor, projectId: string, input: { entryIds?: unknown; groupBy?: unknown }) {
  assertCan(actor, 'invoices', 'create');
  assertCan(actor, 'projects', 'view');
  const project = await projectRecord(sql, projectId);
  if (project.billingType !== 'time_and_materials') throw unprocessable('NOT_TIME_BILLED', 'Only time-and-materials projects bill their time');
  if (!project.clientId) throw unprocessable('NO_CLIENT', 'Choose the client for this project before billing its time');
  const groupBy = oneOf(['task', 'person'] as const, input?.groupBy ?? 'task', 'INVALID_GROUPING', 'Make one line per task or per person');
  const ids = input?.entryIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || !ids.every(isUuid)) throw badRequest('INVALID_ENTRIES', 'Choose the time to bill');
  const unique = [...new Set(ids as string[])];

  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ id: string; user_id: string; user_name: string; task_id: string | null; task_title: string | null; hours: string; billable: boolean; time_bill_id: string | null }>(
    `select te.id, te.user_id, u.display_name as user_name, te.task_id, t.title as task_title, te.hours::text as hours, te.billable, te.time_bill_id
       from time_entries te join users u on u.id = te.user_id left join tasks t on t.id = te.task_id
      where te.id = any($1::uuid[]) and te.project_id = $2::uuid
      for update of te`,
    [unique, projectId],
  );
  if (rows.length !== unique.length) throw badRequest('INVALID_ENTRIES', 'Some of that time is not on this project');
  if (rows.some((r) => !r.billable)) throw unprocessable('NOT_BILLABLE', 'Some of that time is marked as not billable');
  if (rows.some((r) => r.time_bill_id)) throw conflict('ALREADY_BILLED', 'Some of that time is already on an invoice or a draft');

  const rateFor = (userId: string) => project.personRates[userId] ?? project.rate;
  const unrated = rows.find((r) => rateFor(r.user_id) == null);
  if (unrated) throw unprocessable('NO_RATE', `Set an hourly rate for the project or for ${unrated.user_name} first`);

  const groups = new Map<string, { label: string; rate: number; centiHours: number }>();
  for (const r of rows) {
    const rate = rateFor(r.user_id)!;
    const label = groupBy === 'task' ? r.task_title ?? 'Other work' : r.user_name;
    const key = `${groupBy === 'task' ? r.task_id ?? '' : r.user_id}:${rate}`;
    const g = groups.get(key) ?? { label, rate, centiHours: 0 };
    g.centiHours += Math.round(Number(r.hours) * 100);
    groups.set(key, g);
  }
  if (groups.size > 100) throw unprocessable('TOO_MANY_LINES', 'That makes more than 100 lines. Bill less time at once, or group by person.');
  const lines: BillLine[] = [...groups.values()]
    .sort((a, b) => a.label.localeCompare(b.label) || a.rate - b.rate)
    .map((g) => ({
      description: `${project.name}: ${g.label}`.slice(0, 500),
      quantity: g.centiHours / 100,
      rate: g.rate,
      vat: startingVat(actor.vatRegistered),
      account: '4000',
      ...(project.division ? { division: project.division } : {}),
      project: project.code,
    }));

  const id = deps.newId();
  await sql.query(
    `insert into time_bills (id, company_id, project_id, client_id, group_by, lines, created_by) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::jsonb, $7::uuid)`,
    [id, actor.companyId, projectId, project.clientId, groupBy, JSON.stringify(lines), actor.userId],
  );
  // Only time nobody has billed yet. A second request at the same moment finds nothing left and stops here.
  const { rows: held } = await sql.query<{ id: string }>(
    `update time_entries set time_bill_id = $1::uuid where id = any($2::uuid[]) and project_id = $3::uuid and billable and time_bill_id is null returning id`,
    [id, unique, projectId],
  );
  if (held.length !== unique.length) throw conflict('ALREADY_BILLED', 'Some of that time is already on an invoice or a draft');
  await audit(sql, actor, 'time.draft_created', 'time_bill', id, { project: project.code, entries: unique.length });
  return getTimeBill(sql, actor, id);
}

export async function getTimeBill(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'create');
  if (!isUuid(id)) throw notFound('Draft invoice');
  const { rows } = await sql.query<{ id: string; project_id: string; project_code: string; project_name: string; client_id: string; status: string; group_by: string; lines: BillLine[]; invoice_id: string | null; hours: string; entries: number }>(
    `select b.id, b.project_id, p.code as project_code, p.name as project_name, b.client_id, b.status, b.group_by, b.lines, b.invoice_id,
            (select coalesce(sum(hours), 0)::text from time_entries te where te.time_bill_id = b.id) as hours,
            (select count(*)::int from time_entries te where te.time_bill_id = b.id) as entries
       from time_bills b join projects p on p.id = b.project_id where b.id = $1::uuid`,
    [id],
  );
  const b = rows[0];
  if (!b) throw notFound('Draft invoice');
  return {
    id: b.id, projectId: b.project_id, projectCode: b.project_code, projectName: b.project_name, clientId: b.client_id, status: b.status,
    groupBy: b.group_by, lines: b.lines, invoiceId: b.invoice_id, hours: Number(b.hours), entries: Number(b.entries),
  };
}

/** Delete a draft: its time is released, ready to bill again. An issued invoice keeps its time. */
export async function deleteTimeBill(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'invoices', 'create');
  if (!isUuid(id)) throw notFound('Draft invoice');
  const { rows } = await sql.query<{ status: string }>(`select status from time_bills where id = $1::uuid for update`, [id]);
  if (!rows[0]) throw notFound('Draft invoice');
  if (rows[0].status !== 'draft') throw conflict('ALREADY_INVOICED', 'This time has been invoiced. Use a credit note to correct the invoice.');
  const { rows: released } = await sql.query(`update time_entries set time_bill_id = null where time_bill_id = $1::uuid returning id`, [id]);
  await sql.query(`delete from time_bills where id = $1::uuid`, [id]);
  await audit(sql, actor, 'time.draft_deleted', 'time_bill', id, { released: released.length });
  return { released: released.length };
}

/** Issue the invoice for a draft, through the same checks as any invoice, and mark its time with it for good. */
export async function invoiceTimeBill(sql: Sql, deps: Deps, actor: Actor, id: string, input: Omit<CreateInvoiceInput, 'clientId'>) {
  assertCan(actor, 'invoices', 'create');
  if (!isUuid(id)) throw notFound('Draft invoice');
  const { rows } = await sql.query<{ status: string; client_id: string }>(`select status, client_id from time_bills where id = $1::uuid for update`, [id]);
  if (!rows[0]) throw notFound('Draft invoice');
  if (rows[0].status !== 'draft') throw conflict('ALREADY_INVOICED', 'This time has already been invoiced');
  // The client is the project's, whatever the request says.
  if (cleanCurrency(input?.currency) !== 'KES') throw unprocessable('TIME_IN_SHILLINGS', 'Time is charged at rates in shillings, so its invoice is in KES. Nothing was issued.');
  const invoice = await createInvoice(sql, deps, actor, { ...(input ?? {}), clientId: rows[0].client_id } as CreateInvoiceInput);
  try {
    await sql.query(`update time_bills set status = 'invoiced', invoice_id = $2::uuid where id = $1::uuid`, [id, invoice.id]);
    await sql.query(`update time_entries set invoice_id = $2::uuid where time_bill_id = $1::uuid`, [id, invoice.id]);
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('ALREADY_INVOICED', 'This time has already been invoiced');
    throw err;
  }
  await audit(sql, actor, 'time.invoiced', 'time_bill', id, { invoice: invoice.number });
  return invoice;
}
