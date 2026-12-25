import { addMessage, assignRequest, createRequest, moveRequest, type Priority, type TicketStatus } from '../services/desk.js';
import { listContacts } from '../services/contacts.js';
import { createPlan } from '../services/desk-plans.js';
import { getServiceReport, issueServiceReport } from '../services/desk-reports.js';
import { logRequestTime } from '../services/desk-time.js';
import { addDays } from '../services/validate.js';
import { actIn, clientPicker, clientsOf, countFor, ensureStaff, type SeedContext } from './kit.js';

// Sample requests for the help desk (development only): a dozen, across clients, their people,
// statuses and ages. Made through the same service as the API, telling nobody, once: only while there are none.

type Who = 'owner' | 'kevin' | 'mercy';
/** What happened to it, and how many hours after it was raised. */
type Step = [after: number, who: Who, what: { reply: string } | { note: string } | { status: TicketStatus } | { assign: Who }];
interface Sample { client: string; hoursAgo: number; priority: Priority; subject: string; description: string; category: string; group?: string; steps: Step[] }

const SAMPLES: Sample[] = [
  { client: 'Kilima Logistics', hoursAgo: 2, priority: 'urgent', category: 'Email', subject: 'Nobody at the Mombasa office can send email',
    description: 'Started at about 8 this morning. They can receive but every message they send comes back. Nairobi is fine.', steps: [] },
  { client: 'Zuri Dental', hoursAgo: 5, priority: 'normal', category: 'Hardware', subject: 'Reception printer prints blank pages',
    description: 'The ink was changed yesterday. The scanner still works.', steps: [[1, 'owner', { assign: 'kevin' }]] },
  { client: 'Nyota Microfinance', hoursAgo: 22, priority: 'high', category: 'Security', group: 'Cybersecurity', subject: 'Three staff clicked a link in a strange email',
    description: 'The email said their mailbox was full. One of them typed her password before calling us.',
    steps: [[1, 'owner', { assign: 'mercy' }], [1, 'mercy', { reply: 'Thank you for telling us quickly. We have ended her sessions and reset her password. Please ask the other two not to use that email.' }],
      [2, 'mercy', { note: 'Sign-in log shows nothing from outside Kenya since Monday. Check the mailbox rules tomorrow as well.' }]] },
  { client: 'Mto Water', hoursAgo: 30, priority: 'normal', category: 'Accounts', subject: 'New starter needs a laptop account and email',
    description: 'Beatrice Wafula joins the billing team on Monday. Same access as the rest of billing.', steps: [[3, 'owner', { assign: 'kevin' }], [4, 'kevin', { reply: 'We will have both ready by Friday. Which laptop will she use?' }], [4, 'owner', { status: 'waiting_client' }]] },
  { client: 'Harbour Freight', hoursAgo: 52, priority: 'low', category: 'Website', group: 'Digital', subject: 'Change the opening hours on the website',
    description: 'We now close at 5 on Fridays. The footer and the contact page both say 6.', steps: [] },
  { client: 'Amani Schools', hoursAgo: 76, priority: 'high', category: 'Network', subject: 'Wi-Fi drops in the computer room every afternoon',
    description: 'From about 2 pm, whenever the second class comes in. Around 40 machines.', steps: [[2, 'owner', { assign: 'kevin' }], [5, 'kevin', { reply: 'We think there are too many devices for one access point. We will visit on Thursday with a second one.' }],
      [26, 'kevin', { note: 'The school’s switch has two free ports. Take the longer cable.' }]] },
  { client: 'Jua Solar', hoursAgo: 120, priority: 'normal', category: 'Website', group: 'Digital', subject: 'The savings calculator shows the old tariff',
    description: 'KPLC changed the tariff last month. The page is https://juasolar.example/savings and the figure is in the second box.', steps: [[4, 'owner', { reply: 'We can update it. Please send the new rate per unit, in writing.' }], [4, 'owner', { status: 'waiting_client' }]] },
  { client: 'Simba Ridge', hoursAgo: 190, priority: 'normal', category: 'Backup', subject: 'Restore a folder deleted from the shared drive',
    description: 'The folder is “2025 weddings”. It went some time last week.', steps: [[1, 'owner', { assign: 'mercy' }], [3, 'mercy', { reply: 'It is back, from Tuesday night’s copy. Please check that nothing is missing.' }], [27, 'owner', { status: 'resolved' }]] },
  { client: 'Tausi Fashion', hoursAgo: 260, priority: 'low', category: 'Website', group: 'Digital', subject: 'Can we add gift cards to the shop?',
    description: 'For Valentine’s Day, if there is time.', steps: [[20, 'owner', { reply: 'Yes. We will send a short quote this week.' }]] },
  { client: 'Kijani Agro', hoursAgo: 340, priority: 'high', category: 'Network', subject: 'The Nakuru site can’t open the accounts system',
    description: 'It says the page can’t be reached. The internet itself works.', steps: [[1, 'owner', { assign: 'kevin' }], [2, 'kevin', { reply: 'The firewall was blocking the new address. It is open now.' }], [3, 'owner', { status: 'resolved' }], [172, 'owner', { status: 'closed' }]] },
  { client: 'Baraka Health', hoursAgo: 500, priority: 'urgent', category: 'Automation', subject: 'Booking reminders went out twice',
    description: 'Patients got the same SMS two times this morning. About 60 people.', steps: [[1, 'owner', { reply: 'We have paused the reminders while we look.' }], [3, 'owner', { note: 'The job ran on both servers after the restart. Switched off on the old one.' }],
      [4, 'owner', { reply: 'Fixed. Tomorrow’s reminders will go out once.' }], [5, 'owner', { status: 'resolved' }], [173, 'owner', { status: 'closed' }]] },
  { client: 'Pwani Fresh', hoursAgo: 700, priority: 'normal', category: 'Email', subject: 'Add two people to the exports mailbox',
    description: 'Ali and Fatuma should both see it and reply from it.', steps: [[6, 'owner', { assign: 'mercy' }], [8, 'mercy', { reply: 'Done. It will show in their mail within the hour.' }], [9, 'owner', { status: 'resolved' }], [177, 'owner', { status: 'closed' }]] },
];

/** One support plan, paid for by one of the sample company's repeating invoices, with targets of its own. */
export async function addPlanSample(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'support_plans')) > 0) return false;
  const { rows: [invoice] } = await ctx.pg.query<{ id: string; client_id: string; since: string }>(
    // A client with a request open, so the plan is seen on its page.
    `select r.id, r.client_id, (least(r.start_date, current_date) - 90)::text as since from recurring_invoices r join clients c on c.id = r.client_id
      where r.company_id = $1::uuid and r.status = 'active' order by c.name ilike '%amani%' desc, r.created_at limit 1`, [ctx.companyId]);
  if (!invoice) return false;
  await actIn(ctx)(ctx.owner.id, (sql, a) => createPlan(sql, ctx.deps, a, {
    clientId: invoice.client_id, name: 'Managed security', recurringInvoiceId: invoice.id, hoursIncluded: 10, startsOn: invoice.since,
    targets: { urgent: { firstReply: 30, resolve: 180 }, high: { firstReply: 120, resolve: 480 }, normal: { firstReply: 240, resolve: 960 }, low: { firstReply: 480, resolve: 1920 } },
  }));
  // And one whose time goes to the client's own project, so that hours can be logged and counted.
  const { rows: [work] } = await ctx.pg.query<{ id: string; client_id: string }>(
    `select p.id, p.client_id from projects p join clients c on c.id = p.client_id and c.archived_at is null
      where p.company_id = $1::uuid and p.status = 'active' and p.client_id <> $2::uuid order by c.name ilike '%baraka%' desc, p.created_at limit 1`, [ctx.companyId, invoice.client_id]);
  if (work) await actIn(ctx)(ctx.owner.id, (sql, a) => createPlan(sql, ctx.deps, a, { clientId: work.client_id, name: 'IT care', projectId: work.id, hoursIncluded: 8, startsOn: addDays(ctx.today, -100) }));
  return true;
}

/** Hours on a request, what two clients said of theirs, and last month's report for one: once, and only over requests that are there. */
export async function addServiceSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'ticket_ratings')) > 0 || (await countFor(ctx, 'service_reports')) > 0) return false;
  const { rows: [r] } = await ctx.pg.query<{ id: string; client_id: string; day: string }>(
    `select t.id, t.client_id, (t.opened_at at time zone 'Africa/Nairobi')::date::text as day from tickets t join support_plans p on p.id = t.plan_id and p.project_id is not null
      where t.company_id = $1::uuid order by t.opened_at limit 1`, [ctx.companyId]);
  if (!r) return false;
  const act = actIn(ctx);
  const mercy = await ensureStaff(ctx, 'mercy');
  await act(ctx.owner.id, async (sql, a) => {
    await logRequestTime(sql, ctx.deps, a, r.id, { date: r.day, hours: 1.5, note: 'Paused the job and read the logs' });
    await logRequestTime(sql, ctx.deps, a, r.id, { date: r.day, hours: 2.25, note: 'Took it off the old server, tried it twice', userId: mercy });
  });
  // Nobody in the company can write a rating, so these go in as the times above do.
  const { rows: closed } = await ctx.pg.query<{ id: string }>(
    `select id from tickets where company_id = $1::uuid and status = 'closed' and merged_into is null and closed_at < now() - interval '1 day' order by opened_at desc limit 2`, [ctx.companyId]);
  await ctx.pg.transaction(async (tx) => {
    await tx.query(`set local session_replication_role = replica`);
    for (const [i, t] of closed.entries()) {
      const [score, comment] = i === 0 ? [5, 'Quick, and they told us what went wrong.'] : [4, null];
      await tx.query(
        `insert into ticket_ratings (ticket_id, company_id, token_hash, asked_at, expires_at, score, comment, rated_at, via)
         select id, company_id, sha256(convert_to(id::text || gen_random_uuid()::text, 'UTF8')), closed_at, closed_at + interval '30 days', $2::int, $3::text, closed_at + interval '3 hours', 'link' from tickets where id = $1::uuid`, [t.id, score, comment]);
      await tx.query(`insert into ticket_events (company_id, ticket_id, kind, to_value, at) select company_id, id, 'rated', $2::text, closed_at + interval '3 hours' from tickets where id = $1::uuid`, [t.id, String(score)]);
    }
  });
  const month = addDays(`${ctx.today.slice(0, 7)}-01`, -1).slice(0, 7);
  await act(ctx.owner.id, async (sql, a) => issueServiceReport(sql, ctx.deps, a, r.client_id, month, { seal: (await getServiceReport(sql, ctx.deps, a, r.client_id, month)).seal }));
  return true;
}

export async function addDeskSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'tickets')) > 0) return false;
  const clients = await clientsOf(ctx);
  if (clients.length === 0) return false;
  const pick = clientPicker(clients);
  const act = actIn(ctx);
  const id: Record<Who, string> = { owner: ctx.owner.id, kevin: await ensureStaff(ctx, 'kevin'), mercy: await ensureStaff(ctx, 'mercy') };
  const nowMs = ctx.deps.now().getTime();

  // Oldest first, so the numbers follow the dates.
  for (const [i, s] of [...SAMPLES].sort((a, b) => b.hoursAgo - a.hoursAgo).entries()) {
    const client = pick(s.client, i);
    const { request } = await act(id.owner, async (sql, a) => {
      const { contacts } = await listContacts(sql, a, client.id);
      const asker = contacts.find((c) => c.gets.includes('tickets')) ?? contacts[0];
      return createRequest(sql, ctx.deps, a, {
        subject: s.subject, description: s.description, clientId: client.id, contactId: asker?.id ?? null, priority: s.priority, category: s.category, group: s.group ?? null,
      }, { quiet: true });
    });
    const at = (hours: number) => new Date(Math.min(nowMs, nowMs - (s.hoursAgo - hours) * 3_600_000)).toISOString();
    const times: { hours: number; messageId?: string; events: number }[] = [];
    const eventsSoFar = () => countFor(ctx, 'ticket_events', 'ticket_id = $2::uuid', [request.id]);
    let seen = await eventsSoFar();
    times.push({ hours: 0, events: seen });
    for (const [hours, who, what] of s.steps) {
      const messageId = await act(id[who], async (sql, a) => {
        if ('assign' in what) await assignRequest(sql, a, request.id, { assigneeId: id[what.assign] }, { quiet: true });
        else if ('status' in what) await moveRequest(sql, a, request.id, { status: what.status });
        else return (await addMessage(sql, ctx.deps, a, request.id, 'reply' in what ? { kind: 'reply', body: what.reply } : { kind: 'note', body: what.note }, { quiet: true })).messageId;
        return undefined;
      });
      const total = await eventsSoFar();
      times.push({ hours, messageId, events: total - seen });
      seen = total;
    }
    await backdate(ctx, request.id, times.map((t) => ({ ...t, at: at(t.hours) })));
  }
  return true;
}

/**
 * The database stamps every time itself and never lets an event change, which is right everywhere but
 * here: sample requests must be days old. So the local database's superuser moves their times back,
 * with the triggers off for this one transaction. Nothing but the development seed does this.
 */
async function backdate(ctx: SeedContext, ticketId: string, steps: { at: string; messageId?: string; events: number }[]) {
  await ctx.pg.transaction(async (tx) => {
    await tx.query(`set local session_replication_role = replica`);
    const { rows } = await tx.query<{ id: string }>(`select id from ticket_events where ticket_id = $1::uuid and company_id = $2::uuid order by seq`, [ticketId, ctx.companyId]);
    let n = 0;
    for (const s of steps) {
      for (const e of rows.slice(n, n + s.events)) await tx.query(`update ticket_events set at = $2::timestamptz where id = $1::uuid`, [e.id, s.at]);
      n += s.events;
      if (s.messageId) await tx.query(`update ticket_messages set created_at = $2::timestamptz where id = $1::uuid`, [s.messageId, s.at]);
    }
    await tx.query(
      `update tickets t set opened_at = $2::timestamptz, created_at = $2::timestamptz, updated_at = $3::timestamptz,
              first_responded_at = (select min(m.created_at) from ticket_messages m where m.ticket_id = t.id and m.kind = 'reply'),
              resolved_at = case when t.resolved_at is null then null else (select max(e.at) from ticket_events e where e.ticket_id = t.id and e.kind = 'status' and e.to_value = 'resolved') end,
              closed_at = case when t.closed_at is null then null else (select max(e.at) from ticket_events e where e.ticket_id = t.id and e.kind = 'status' and e.to_value = 'closed') end
        where t.id = $1::uuid`,
      [ticketId, steps[0]!.at, steps.at(-1)!.at],
    );
    // The clock, as if it had run since then: how long it stood still, when things were due, and what was missed.
    // The marks are set too, so that the worker's first look doesn't tell anyone about the sample past.
    await tx.query(
      `update tickets t set paused_since = case when t.status in ('waiting_client', 'resolved') then m.last end, paused_time = m.paused, paused_minutes = floor(extract(epoch from m.paused) / 60)::int
         from (select (select max(e.at) from ticket_events e where e.ticket_id = $1::uuid and e.kind = 'status') as last, desk_paused_time($1::uuid, h.opens, h.closes) as paused from desk_hours($2::uuid) h) m
        where t.id = $1::uuid`, [ticketId, ctx.companyId]);
    await tx.query(
      `update tickets t set first_response_due = desk_work_add(t.opened_at, t.first_response_minutes, h.opens, h.closes), resolution_due = desk_work_add(t.opened_at, make_interval(mins => t.resolution_minutes) + t.paused_time, h.opens, h.closes),
              first_response_warn_at = desk_work_add(t.opened_at, ceil(t.first_response_minutes * 0.75)::int, h.opens, h.closes), resolution_warn_at = desk_work_add(t.opened_at, make_interval(mins => ceil(t.resolution_minutes * 0.75)::int) + t.paused_time, h.opens, h.closes),
              unassigned_warn_at = case when t.assignee_id is null then desk_work_add(t.opened_at, 30, h.opens, h.closes) end
         from desk_hours($2::uuid) h where t.id = $1::uuid`, [ticketId, ctx.companyId]);
    await tx.query(
      `update tickets t set breached_response = x.reply, breached_resolution = x.done, escalation_level = case when x.reply or x.done then 2 else 0 end,
              warned_response = true, warned_resolution = true, told_unassigned = true, told_late_response = true, told_late_resolution = true
         from (select id, coalesce(first_responded_at, closed_at, now()) > first_response_due as reply, coalesce(resolved_at, closed_at, paused_since, now()) > resolution_due as done from tickets where id = $1::uuid) x where t.id = x.id`, [ticketId]);
    await tx.query(
      `insert into ticket_events (company_id, ticket_id, kind, to_value, at)
       select t.company_id, t.id, 'target_missed', x.what, x.at from tickets t, lateral (values ('first_reply', t.breached_response, t.first_response_due), ('resolution', t.breached_resolution, t.resolution_due)) as x(what, missed, at)
        where t.id = $1::uuid and x.missed`, [ticketId]);
  });
}
