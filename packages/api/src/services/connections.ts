import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { conflict, notFound } from '../errors.js';
import { audit } from './books.js';
import { RECEIVED, receivedBetween } from './money-in.js';
import { assertCan, type Actor } from './permissions.js';
import { createProject, type ProjectInput } from './projects.js';
import { isUuid, kenyaDate } from './validate.js';

// Where the modules meet: a client's deals, projects, quotes, invoices, payments, repeating invoices
// and activity; a project's client, deal, invoices and payments; an employee's tasks, time and claims.
// Each part is sent only to someone whose role may see it, and left out (not sent empty) otherwise,
// so the page can tell "nothing yet" from "not yours to see". Row-level security applies to every
// query as well: these are ordinary reads as axyon_app in the company's context.

/** How many records each short list shows. The page links to the full list for the rest. */
export const SHORT_LIST = 5;

const OUTSTANDING = `(i.gross_minor - i.credited_minor - coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor)
    from receipts r where r.invoice_id = i.id and r.reversed_at is null), 0))`;

type InvoiceRow = { id: string; number: string; issue_date: string; due_date: string; status: string; gross_minor: string; outstanding: string };
const invoiceItem = (today: string) => (r: InvoiceRow) => {
  const outstanding = r.status === 'void' ? 0 : Math.max(0, Number(r.outstanding));
  return {
    id: r.id, number: r.number, issueDate: r.issue_date, dueDate: r.due_date, status: r.status,
    gross: Number(r.gross_minor), outstanding, overdue: outstanding > 0 && r.due_date < today,
  };
};

type PaymentRow = { id: string; number: string | null; receipt_date: string; channel: string; amount_minor: string; invoice_id: string | null; invoice_number: string | null };
const paymentItem = (r: PaymentRow) => ({
  id: r.id, number: r.number, date: r.receipt_date, channel: r.channel, amount: Number(r.amount_minor), invoiceId: r.invoice_id, invoiceNumber: r.invoice_number,
  // The client's credit used on the invoice: no money came in, so no count or total has it.
  ...(r.channel === 'credit' ? { fromCredit: true } : {}),
});
const PAYMENT_COLUMNS = `r.id, r.number, r.receipt_date::text as receipt_date, r.channel, r.amount_minor::text as amount_minor, r.invoice_id, i.number as invoice_number`;

async function count(sql: Sql, text: string, params: unknown[]): Promise<{ n: number; v: number }> {
  const { rows } = await sql.query<{ n: number; v: string | null }>(text, params);
  return { n: Number(rows[0]?.n ?? 0), v: Number(rows[0]?.v ?? 0) };
}

// ------------------------------------------------------------------ client

/** Everything joined to one client, each part only for someone allowed to see it. */
export async function clientConnections(sql: Sql, deps: Deps, actor: Actor, clientId: string) {
  assertCan(actor, 'clients', 'view');
  if (!isUuid(clientId)) throw notFound('Client');
  const { rows: found } = await sql.query(`select 1 from clients where id = $1::uuid`, [clientId]);
  if (!found[0]) throw notFound('Client');
  const today = kenyaDate(deps.now());
  const out: Record<string, unknown> = {};

  if (actor.can('crm', 'view')) {
    type DealRow = { id: string; title: string; value_minor: string; stage: string; outcome: string; probability: number; expected_close: string | null; closed_at: string | null };
    const deals = async (outcome: 'open' | 'won') => {
      const { rows } = await sql.query<DealRow>(
        `select d.id, d.title, d.value_minor::text as value_minor, s.name as stage, s.outcome, s.probability,
                d.expected_close::text as expected_close, d.closed_at::text as closed_at
           from crm_deals d join crm_stages s on s.id = d.stage_id
          where d.client_id = $1::uuid and s.outcome = $2
          order by ${outcome === 'open' ? 'd.expected_close nulls last, d.created_at' : 'd.closed_at desc nulls last'} limit $3::int`,
        [clientId, outcome, SHORT_LIST],
      );
      const total = await count(sql,
        `select count(*)::int as n, coalesce(sum(d.value_minor), 0)::text as v from crm_deals d join crm_stages s on s.id = d.stage_id where d.client_id = $1::uuid and s.outcome = $2`,
        [clientId, outcome]);
      return {
        count: total.n,
        value: total.v,
        items: rows.map((r) => ({ id: r.id, title: r.title, value: Number(r.value_minor), stage: r.stage, probability: r.probability, expectedClose: r.expected_close, closedAt: r.closed_at })),
      };
    };
    out.deals = { open: await deals('open'), won: await deals('won') };

    // Calls, meetings, notes and follow-ups on this client's deals and on the lead that became it.
    const where = `(a.deal_id in (select id from crm_deals where client_id = $1::uuid) or a.lead_id in (select id from crm_leads where client_id = $1::uuid))`;
    const { rows } = await sql.query<{ id: string; kind: string; subject: string; due_date: string | null; done_at: string | null; owner: string; deal_id: string | null; lead_id: string | null; on_name: string | null }>(
      `select a.id, a.kind, a.subject, a.due_date::text as due_date, a.done_at::text as done_at, u.display_name as owner, a.deal_id, a.lead_id,
              coalesce(d.title, l.company_name, l.person_name) as on_name
         from crm_activities a join users u on u.id = a.owner_id
         left join crm_deals d on d.id = a.deal_id left join crm_leads l on l.id = a.lead_id
        where ${where}
        order by a.done_at is not null, a.due_date nulls last, coalesce(a.done_at, a.created_at) desc
        limit $2::int`,
      [clientId, SHORT_LIST],
    );
    const total = await count(sql, `select count(*)::int as n, count(*) filter (where a.done_at is null)::text as v from crm_activities a where ${where}`, [clientId]);
    out.activity = {
      count: total.n,
      open: total.v,
      items: rows.map((r) => ({
        id: r.id, kind: r.kind, subject: r.subject, dueDate: r.due_date, done: r.done_at !== null, doneAt: r.done_at, owner: r.owner,
        dealId: r.deal_id, leadId: r.lead_id, on: r.on_name, late: r.done_at === null && r.due_date !== null && r.due_date < today,
      })),
    };
  }

  if (actor.can('projects', 'view')) {
    const { rows } = await sql.query<{ id: string; code: string; name: string; status: string; end_date: string | null }>(
      `select id, code, name, status, end_date::text as end_date from projects where client_id = $1::uuid
        order by status in ('done', 'cancelled'), code desc limit $2::int`,
      [clientId, SHORT_LIST],
    );
    const total = await count(sql, `select count(*)::int as n, count(*) filter (where status in ('planned', 'active', 'on_hold'))::text as v from projects where client_id = $1::uuid`, [clientId]);
    out.projects = { count: total.n, open: total.v, items: rows.map((r) => ({ id: r.id, code: r.code, name: r.name, status: r.status, endDate: r.end_date })) };
  }

  if (actor.can('invoices', 'view')) {
    const { rows: quotes } = await sql.query<{ id: string; number: string; issue_date: string; expiry_date: string; status: string; gross_minor: string }>(
      `select id, number, issue_date::text as issue_date, expiry_date::text as expiry_date, status, gross_minor::text as gross_minor
         from quotes where client_id = $1::uuid order by issue_date desc, number desc limit $2::int`,
      [clientId, SHORT_LIST],
    );
    const qTotal = await count(sql, `select count(*)::int as n, count(*) filter (where status = 'open' and expiry_date >= $2::date)::text as v from quotes where client_id = $1::uuid`, [clientId, today]);
    out.quotes = {
      count: qTotal.n,
      open: qTotal.v,
      items: quotes.map((q) => ({
        id: q.id, number: q.number, issueDate: q.issue_date, expiryDate: q.expiry_date, gross: Number(q.gross_minor),
        // An open quote past its date reads as expired, as on the quotes list.
        status: q.status === 'open' && q.expiry_date < today ? 'expired' : q.status,
      })),
    };

    const { rows: invoices } = await sql.query<InvoiceRow>(
      `select i.id, i.number, i.issue_date::text as issue_date, i.due_date::text as due_date, i.status, i.gross_minor::text as gross_minor, ${OUTSTANDING}::text as outstanding
         from invoices i where i.client_id = $1::uuid order by i.issue_date desc, i.number desc limit $2::int`,
      [clientId, SHORT_LIST],
    );
    const { rows: owed } = await sql.query<{ n: number; owed: string; overdue: string }>(
      `select count(*)::int as n,
              coalesce(sum(greatest(o.v, 0)) filter (where o.status not in ('void', 'credited')), 0)::text as owed,
              coalesce(sum(greatest(o.v, 0)) filter (where o.status not in ('void', 'credited') and o.due_date < $2::date), 0)::text as overdue
         from (select i.status, i.due_date, ${OUTSTANDING} as v from invoices i where i.client_id = $1::uuid) o`,
      [clientId, today],
    );
    out.invoices = { count: owed[0]!.n, owed: Number(owed[0]!.owed), overdue: Number(owed[0]!.overdue), items: invoices.map(invoiceItem(today)) };

    const { rows: schedules } = await sql.query<{ id: string; frequency: string; status: string; next_date: string | null; made_count: number }>(
      `select id, frequency, status, next_date::text as next_date, made_count from recurring_invoices where client_id = $1::uuid
        order by status = 'ended', next_date nulls last limit $2::int`,
      [clientId, SHORT_LIST],
    );
    const rTotal = await count(sql, `select count(*)::int as n, count(*) filter (where status = 'active')::text as v from recurring_invoices where client_id = $1::uuid`, [clientId]);
    out.recurring = {
      count: rTotal.n,
      active: rTotal.v,
      items: schedules.map((s) => ({ id: s.id, frequency: s.frequency, status: s.status, nextDate: s.next_date, made: Number(s.made_count) })),
    };
  }

  // Payments need both, as on the client page itself: what was paid, and against which invoice. Money kept as credit has none.
  if (actor.can('invoices', 'view') && actor.can('payments', 'view')) {
    const { rows } = await sql.query<PaymentRow>(
      `${RECEIVED} select ${PAYMENT_COLUMNS} from received r left join invoices i on i.id = r.invoice_id
        where coalesce(i.client_id, r.client_id) = $1::uuid and r.reversed_at is null order by r.receipt_date desc, r.created_at desc limit $2::int`,
      [clientId, SHORT_LIST],
    );
    const total = await receivedBetween(sql, { clientId });
    out.payments = { count: total.count, total: total.amount, items: rows.map(paymentItem) };
  }

  return out;
}

// ----------------------------------------------------------------- project

/** A project's client, the deal it came from, its invoices and payments, and where its time stands. */
export async function projectConnections(sql: Sql, deps: Deps, actor: Actor, projectId: string) {
  assertCan(actor, 'projects', 'view');
  if (!isUuid(projectId)) throw notFound('Project');
  const { rows: found } = await sql.query<{ client_id: string | null; client_name: string | null; client_code: string | null; deal_id: string | null }>(
    `select p.client_id, c.name as client_name, c.code as client_code, p.deal_id from projects p left join clients c on c.id = p.client_id where p.id = $1::uuid`,
    [projectId],
  );
  const p = found[0];
  if (!p) throw notFound('Project');
  const today = kenyaDate(deps.now());
  const out: Record<string, unknown> = {
    // The name is on the project itself; the page links to the client only for people who may open it.
    client: p.client_id ? { id: p.client_id, name: p.client_name, code: p.client_code } : null,
  };

  // Where the project's time stands. Everyone who may see the project sees its hours.
  const { rows: t } = await sql.query<{ total: string; not_billable: string; unbilled: string; on_draft: string; invoiced: string }>(
    `select coalesce(sum(te.hours), 0)::text as total,
            coalesce(sum(te.hours) filter (where not te.billable), 0)::text as not_billable,
            coalesce(sum(te.hours) filter (where te.billable and te.time_bill_id is null), 0)::text as unbilled,
            coalesce(sum(te.hours) filter (where te.time_bill_id is not null and te.invoice_id is null), 0)::text as on_draft,
            coalesce(sum(te.hours) filter (where te.invoice_id is not null), 0)::text as invoiced
       from time_entries te where te.project_id = $1::uuid`,
    [projectId],
  );
  out.time = { hours: Number(t[0]!.total), notBillable: Number(t[0]!.not_billable), unbilled: Number(t[0]!.unbilled), onDraft: Number(t[0]!.on_draft), invoiced: Number(t[0]!.invoiced) };

  let quoteId: string | null = null;
  if (p.deal_id && actor.can('crm', 'view')) {
    const { rows } = await sql.query<{ id: string; title: string; value_minor: string; stage: string; outcome: string; closed_at: string | null; quote_id: string | null }>(
      `select d.id, d.title, d.value_minor::text as value_minor, s.name as stage, s.outcome, d.closed_at::text as closed_at, d.quote_id
         from crm_deals d join crm_stages s on s.id = d.stage_id where d.id = $1::uuid`,
      [p.deal_id],
    );
    const d = rows[0];
    if (d) {
      out.deal = { id: d.id, title: d.title, value: Number(d.value_minor), stage: d.stage, outcome: d.outcome, closedAt: d.closed_at };
      quoteId = d.quote_id;
    }
  } else if (p.deal_id) {
    // Without crm:view the deal is not shown, but its quote's invoice is still this project's.
    const { rows } = await sql.query<{ quote_id: string | null }>(`select quote_id from crm_deals where id = $1::uuid`, [p.deal_id]);
    quoteId = rows[0]?.quote_id ?? null;
  }

  if (actor.can('invoices', 'view')) {
    // The project's invoices: those made from its time, and the one its deal's quote became.
    const { rows } = await sql.query<InvoiceRow & { source: string }>(
      `select i.id, i.number, i.issue_date::text as issue_date, i.due_date::text as due_date, i.status, i.gross_minor::text as gross_minor,
              ${OUTSTANDING}::text as outstanding,
              case when exists (select 1 from time_bills b where b.invoice_id = i.id and b.project_id = $1::uuid) then 'time' else 'quote' end as source
         from invoices i
        where i.id in (select b.invoice_id from time_bills b where b.project_id = $1::uuid and b.invoice_id is not null)
           or ($2::uuid is not null and i.quote_id = $2::uuid)
        order by i.issue_date desc, i.number desc limit 200`,
      [projectId, quoteId],
    );
    const items = rows.map((r) => ({ ...invoiceItem(today)(r), source: r.source as 'time' | 'quote' }));
    const live = items.filter((i) => i.status !== 'void' && i.status !== 'credited');
    out.invoices = { count: items.length, invoiced: live.reduce((s, i) => s + i.gross, 0), owed: live.reduce((s, i) => s + i.outstanding, 0), items };

    if (actor.can('payments', 'view')) {
      const ids = items.map((i) => i.id);
      const { rows: pay } = ids.length
        ? await sql.query<PaymentRow>(
            `select ${PAYMENT_COLUMNS} from receipts r join invoices i on i.id = r.invoice_id
              where r.invoice_id = any($1::uuid[]) and r.reversed_at is null order by r.receipt_date desc, r.created_at desc limit 200`,
            [ids],
          )
        : { rows: [] as PaymentRow[] };
      const list = pay.map(paymentItem);
      const total = ids.length ? await receivedBetween(sql, { invoiceIds: ids }) : { count: 0, amount: 0 };
      out.payments = { count: total.count, total: total.amount, items: list };
    }
  }
  return out;
}

// --------------------------------------------------------------- employee

/** An employee's open tasks, time this month and recent claims, through their linked sign-in. */
export async function employeeConnections(sql: Sql, deps: Deps, actor: Actor, employeeId: string) {
  assertCan(actor, 'hr', 'view');
  if (!isUuid(employeeId)) throw notFound('Employee');
  const { rows: found } = await sql.query<{ user_id: string | null }>(`select user_id from employees where id = $1::uuid`, [employeeId]);
  if (!found[0]) throw notFound('Employee');
  const userId = found[0].user_id;
  const today = kenyaDate(deps.now());
  const monthStart = `${today.slice(0, 7)}-01`;
  const out: Record<string, unknown> = { linked: userId !== null };
  if (!userId) return out;

  // The Axyon sign-in itself (name, email, role) for people who may see the team.
  if (actor.can('users', 'view')) {
    const { rows } = await sql.query<{ name: string; email: string; role: string; status: string }>(
      `select u.display_name as name, u.email, r.name as role, m.status from memberships m join users u on u.id = m.user_id join roles r on r.id = m.role_id where m.user_id = $1::uuid`,
      [userId],
    );
    if (rows[0]) out.account = { userId, name: rows[0].name, email: rows[0].email, role: rows[0].role, active: rows[0].status === 'active' };
  }

  if (actor.can('projects', 'view')) {
    const { rows } = await sql.query<{ id: string; title: string; due_date: string | null; priority: string; status: string; project_id: string | null; project_code: string | null }>(
      `select t.id, t.title, t.due_date::text as due_date, t.priority, t.status, t.project_id, p.code as project_code
         from tasks t left join projects p on p.id = t.project_id
        where t.assignee_id = $1::uuid and t.status <> 'done'
        order by t.due_date nulls last, t.created_at limit $2::int`,
      [userId, SHORT_LIST],
    );
    const total = await count(sql,
      `select count(*)::int as n, count(*) filter (where due_date < $2::date)::text as v from tasks where assignee_id = $1::uuid and status <> 'done'`,
      [userId, today]);
    out.tasks = {
      count: total.n,
      late: total.v,
      items: rows.map((r) => ({ id: r.id, title: r.title, dueDate: r.due_date, priority: r.priority, status: r.status, projectId: r.project_id, projectCode: r.project_code, late: r.due_date !== null && r.due_date < today })),
    };

    const { rows: time } = await sql.query<{ project_id: string; code: string; name: string; hours: string; billable: string }>(
      `select te.project_id, coalesce(p.code, o.code) as code, coalesce(p.name, o.name) as name, sum(te.hours)::text as hours, coalesce(sum(te.hours) filter (where te.billable), 0)::text as billable
         from time_entries te left join projects p on p.id = te.project_id
         left join desk_my_time_projects() o on o.id = te.project_id and te.ticket_id is not null and te.user_id = app_user_id()
        where te.user_id = $1::uuid and te.entry_date >= $2::date and te.entry_date <= $3::date and coalesce(p.id, o.id) is not null
        group by 1, 2, 3 order by sum(te.hours) desc`,
      [userId, monthStart, today],
    );
    const byProject = time.map((r) => ({ projectId: r.project_id, code: r.code, name: r.name, hours: Number(r.hours), billable: Number(r.billable) }));
    out.time = {
      // For the link to their timesheet, which people with projects:view can open for anyone.
      userId,
      month: today.slice(0, 7),
      hours: byProject.reduce((s, x) => s + x.hours, 0),
      billable: byProject.reduce((s, x) => s + x.billable, 0),
      byProject: byProject.slice(0, SHORT_LIST),
    };
  }

  // Claims: the same people who see everyone's claims (the claims policy in 0015).
  if (actor.can('claims', 'view') || actor.can('claims', 'approve')) {
    const { rows } = await sql.query<{ id: string; number: string; title: string; total_minor: string; status: string; created_at: string }>(
      `select id, number, title, total_minor::text as total_minor, status, created_at::text as created_at
         from expense_claims where claimant_id = $1::uuid order by created_at desc limit $2::int`,
      [userId, SHORT_LIST],
    );
    const total = await count(sql,
      `select count(*)::int as n, count(*) filter (where status in ('submitted', 'approved'))::text as v from expense_claims where claimant_id = $1::uuid`,
      [userId]);
    out.claims = {
      count: total.n,
      open: total.v,
      items: rows.map((r) => ({ id: r.id, number: r.number, title: r.title, total: Number(r.total_minor), status: r.status, date: r.created_at.slice(0, 10) })),
    };
  }
  return out;
}

// ---------------------------------------------------- won deal to project

/**
 * Start a project from a won deal: the client is always the deal's, whatever is sent; the budget is
 * the deal's value and the division the deal's, unless the form says otherwise. The project is made
 * by the ordinary createProject (its own checks and numbering) with the deal written into the same
 * insert. One project per deal (a unique index). Needs projects:create, and crm:view to read the deal.
 */
export async function startProjectFromDeal(sql: Sql, deps: Deps, actor: Actor, dealId: string, input: ProjectInput) {
  assertCan(actor, 'projects', 'create');
  assertCan(actor, 'crm', 'view');
  if (!isUuid(dealId)) throw notFound('Deal');
  const { rows } = await sql.query<{ id: string; title: string; client_id: string | null; value_minor: string; division: string | null; outcome: string }>(
    `select d.id, d.title, d.client_id, d.value_minor::text as value_minor, d.division, s.outcome
       from crm_deals d join crm_stages s on s.id = d.stage_id where d.id = $1::uuid for update of d`,
    [dealId],
  );
  const deal = rows[0];
  if (!deal) throw notFound('Deal');
  if (deal.outcome !== 'won') throw conflict('DEAL_NOT_WON', 'Only a won deal can start a project');
  if (!deal.client_id) throw conflict('CLIENT_REQUIRED', 'Turn the lead into a client first, then start the project');
  const { rows: had } = await sql.query<{ code: string }>(`select code from projects where deal_id = $1::uuid`, [dealId]);
  if (had[0]) throw conflict('DEAL_HAS_PROJECT', `This deal already has project ${had[0].code}`);
  const body = (input && typeof input === 'object' ? input : {}) as ProjectInput;
  const project = await createProject(sql, deps, actor, {
    ...body,
    name: body.name ?? deal.title,
    clientId: deal.client_id,
    budget: body.budget === undefined ? Number(deal.value_minor) : body.budget,
    division: body.division === undefined ? deal.division : body.division,
  }, { dealId }).catch((err: unknown) => {
    // Someone else started one at the same moment, or one this person can't see already exists.
    if (pgCode(err) === '23505') throw conflict('DEAL_HAS_PROJECT', 'This deal already has a project');
    throw err;
  });
  await audit(sql, actor, 'crm.deal_project_started', 'crm_deal', dealId, { title: deal.title, project: project.code });
  return project;
}
