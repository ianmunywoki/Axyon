-- 0070: what the report builder reads (design of waves 2 and 3, section 8, part RB-1; docs/DECISIONS.md,
-- "The report builder").
--
-- A built report runs in a role of its own, axyon_reports. It can read the views below and nothing else in
-- a company's books, and it can write nothing. So a slip in the catalogue of reports finds no table to
-- leak from. (It is no answer to SQL a stranger could write: the API's login may switch to any of its
-- roles. What holds that is the compiler, which takes no SQL from anyone, and the read-only transaction.)
--
-- THE VIEWS ARE THE CONTROL. A view is read with its owner's rights. Behind it stand the tables' company
-- rule and nothing more: most of them ask no permission, and the owner's own policies, each opened by a
-- setting (app.desk_watch and its like, which are there for the owner's functions), would widen it. So
-- every view, by itself:
--   * names the company on every table it reads;
--   * asks for reports:view and for its own area's grant, once for a query and not for every row. A column
--     that needs more is empty without it;
--   * shows all of what it is about or none of it, never one's own part (as time, requests and leave do),
--     and joins a name with a LEFT JOIN, so a row is never lost for want of a name;
--   * lists its columns. No contact detail, PIN, account number or note is in any.
--
-- FOR LATER MIGRATIONS:
--   * a view holds its columns in place. To change the type of one, or drop it, drop the view first and
--     make it again. packages/api/test/report-views.ts lists every column held.
--   * a new policy "to current_user" on a table a view reads is read against that view. A test fails until
--     it is on the list there.
--
-- SAVED REPORTS (saved_reports) are a person's own choices, or shared with the company: what to show, never
-- a figure. A shared one shows only to somebody who may see all it is about.
--
-- axyon_reports is made by deploy/postgres/bootstrap.sql. The migration owner may not create roles in
-- production, so on a database made before this migration, run bootstrap.sql again first.
--
-- Forward-safe: one role, views, grants and one new table. Nothing that is there is changed. Rollback: revoke
-- axyon_reports from axyon_api first, or the API from before this refuses to start (docs/DEPLOY.md).

begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'axyon_reports') then
    begin
      create role axyon_reports nologin;
    exception when insufficient_privilege then
      raise exception 'Role axyon_reports does not exist, and the migration owner may not create it. Run deploy/postgres/bootstrap.sql again (it adds axyon_reports), then migrate.'
        using errcode = '42501';
    end;
  end if;
end $$;

grant usage on schema public to axyon_reports;

-- app_can() reads these two as whoever asks it, under their own policies. Only what it reads: the end date
-- and the mark of an AI agent are there from 0065 on.
do $$
declare
  c text;
begin
  for c in
    select a.attname from pg_attribute a
     where a.attrelid = 'public.memberships'::regclass and a.attnum > 0 and not a.attisdropped
       and a.attname in ('company_id', 'user_id', 'role_id', 'status', 'expires_at', 'is_agent')
  loop
    execute format('grant select (%I) on memberships to axyon_reports', c);
  end loop;
end $$;
grant select (company_id, role_id, module, action, scope) on role_permissions to axyon_reports;

-- ------------------------------------------------------------------ the books: one row for each line

create view report_ledger with (security_barrier) as
select l.company_id, l.entry_id, e.seq as entry_no, l.line_no, e.entry_date as day, e.source_type, e.source_id, coalesce(l.memo, e.memo) as words,
       l.account_code, a.name as account_name, a.type as account_type, a.statement_line,
       l.division, l.client as client_code, c.name as client_name, l.project as project_code, l.service,
       -- Whose expense claim it paid: nothing else names a person on a line.
       case when (select public.app_can('claims', 'view')) then l.person end as claimed_by,
       l.debit_minor, l.credit_minor
  from public.journal_lines l
  join public.journal_entries e on e.id = l.entry_id and e.company_id = l.company_id
  left join public.accounts a on a.company_id = l.company_id and a.code = l.account_code
  left join public.clients c on c.company_id = l.company_id and c.code = l.client
 where l.company_id = (select public.app_company_id()) and e.company_id = (select public.app_company_id())
   and (select public.app_can('reports', 'view'));

-- --------------------------------------------- invoices, and the credit notes against them, each on its day

-- A credit note is a row of its own on its own day, so sales after credit notes are month by month what the
-- books say. Invoices brought in from earlier records were sales of the old books: they are owed here and
-- are no sale. Void ones are not here at all. Still owed is as the invoice list works it out, today.
create view report_invoices with (security_barrier) as
select i.company_id, 'invoice'::text as kind, i.id as document_id, i.number, i.issue_date as day, i.client_id, coalesce(c.name, i.client) as client_name,
       i.status, i.currency::text as currency, i.import_batch_id is not null as brought_in,
       i.net_minor, i.vat_minor, i.gross_minor, 0::bigint as credited_net_minor,
       greatest(0, i.gross_minor - i.credited_minor - coalesce((
         select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from public.receipts r
          where r.invoice_id = i.id and r.company_id = i.company_id and r.reversed_at is null), 0))::bigint as owed_minor
  from public.invoices i
  left join public.clients c on c.id = i.client_id and c.company_id = i.company_id
 where i.company_id = (select public.app_company_id()) and i.status <> 'void'
   and (select public.app_can('reports', 'view')) and (select public.app_can('invoices', 'view'))
union all
select n.company_id, 'credit_note', n.id, n.number, n.issue_date, i.client_id, coalesce(c.name, i.client),
       i.status, i.currency::text, i.import_batch_id is not null,
       0, 0, 0, n.net_minor, 0
  from public.credit_notes n
  left join public.invoices i on i.id = n.invoice_id and i.company_id = n.company_id
  left join public.clients c on c.id = i.client_id and c.company_id = n.company_id
 where n.company_id = (select public.app_company_id())
   and (select public.app_can('reports', 'view')) and (select public.app_can('invoices', 'view'));

-- ----------------------------------------------------- money in: what the Money in page counts (money-in.ts)

-- Each invoice's share of a payment, and what was kept as a client's credit. Not here: a payment taken back,
-- and credit used on an invoice later, which moves no money.
create view report_money_in with (security_barrier) as
select r.company_id, 'payment'::text as kind, r.id as document_id, r.number, r.receipt_date as day, i.client_id, coalesce(c.name, i.client) as client_name,
       r.channel, m.id as money_account_id, m.name as money_account_name,
       r.amount_minor, (r.withheld_income_tax_minor + r.withheld_vat_minor)::bigint as withheld_minor
  from public.receipts r
  left join public.invoices i on i.id = r.invoice_id and i.company_id = r.company_id
  left join public.clients c on c.id = i.client_id and c.company_id = r.company_id
  left join public.arrivals v on v.id = r.arrival_id and v.company_id = r.company_id
  left join public.money_accounts m on m.id = v.money_account_id and m.company_id = r.company_id
 where r.company_id = (select public.app_company_id()) and r.reversed_at is null and r.channel <> 'credit'
   and (select public.app_can('reports', 'view')) and (select public.app_can('payments', 'view'))
union all
select k.company_id, 'credit', k.id, null, e.entry_date, k.client_id, c.name,
       k.channel, m.id, m.name, k.amount_minor, 0
  from public.client_credits k
  left join public.journal_entries e on e.id = k.journal_entry_id and e.company_id = k.company_id
  left join public.clients c on c.id = k.client_id and c.company_id = k.company_id
  left join public.arrivals v on v.id = k.arrival_id and v.company_id = k.company_id
  left join public.money_accounts m on m.id = v.money_account_id and m.company_id = k.company_id
 where k.company_id = (select public.app_company_id())
   and not exists (select 1 from public.arrival_allocations x where x.credit_id = k.id and x.company_id = k.company_id and x.reversed_at is not null)
   and (select public.app_can('reports', 'view')) and (select public.app_can('payments', 'view'));

-- ------------------------------------------------------------------------------------------- bills

-- Still to pay is what the supplier is paid: the tax kept back goes to KRA (spendSummary).
create view report_bills with (security_barrier) as
select b.company_id, b.id as document_id, b.number, b.bill_date as day, b.supplier_id, coalesce(s.name, b.supplier_details ->> 'name') as supplier_name, b.status,
       b.net_minor, b.vat_minor, b.gross_minor, case b.status when 'unpaid' then b.gross_minor - b.wht_minor else 0 end as owed_minor
  from public.bills b
  left join public.suppliers s on s.id = b.supplier_id and s.company_id = b.company_id
 where b.company_id = (select public.app_company_id())
   and (select public.app_can('reports', 'view')) and (select public.app_can('bills', 'view'));

-- -------------------------------------------------------------------------------------------- time

create view report_time with (security_barrier) as
select t.company_id, t.id as entry_id, t.entry_date as day, t.project_id, p.code as project_code, p.name as project_name, p.client_id, c.name as client_name,
       t.user_id as person_id, u.display_name as person_name, t.billable, t.hours, case when t.time_bill_id is not null then t.hours else 0 end as billed_hours
  from public.time_entries t
  left join public.projects p on p.id = t.project_id and p.company_id = t.company_id
  left join public.clients c on c.id = p.client_id and c.company_id = t.company_id
  left join public.users u on u.id = t.user_id
 where t.company_id = (select public.app_company_id())
   and (select public.app_can('reports', 'view')) and (select public.app_can('projects', 'view'));

-- ------------------------------------------------------------------------------ requests for help

-- By the day each was raised, in Kenya. One merged into another is not here, nor is the time spent on it.
-- What was asked is not here either.
create view report_requests with (security_barrier) as
select t.company_id, t.id as request_id, t.number, (t.opened_at at time zone 'Africa/Nairobi')::date as day, t.client_id, c.name as client_name,
       t.priority, t.status, t.assignee_id, u.display_name as assignee_name, t.breached_response as late_reply, t.breached_resolution as late_end,
       -- Time is the projects area's, on a request too.
       case when (select public.app_can('projects', 'view')) then coalesce((
         select sum(e.hours) from public.time_entries e where e.ticket_id = t.id and e.company_id = (select public.app_company_id())), 0) end as hours
  from public.tickets t
  left join public.clients c on c.id = t.client_id and c.company_id = t.company_id
  left join public.users u on u.id = t.assignee_id
 where t.company_id = (select public.app_company_id()) and t.merged_into is null
   and (select public.app_can('reports', 'view')) and (select public.app_can('desk', 'view'));

-- ------------------------------------------------------------------------------------------- deals

-- The likely value is rounded for each deal, as the pipeline does it.
create view report_deals with (security_barrier) as
select d.company_id, d.id as deal_id, d.title, (d.created_at at time zone 'Africa/Nairobi')::date as day, d.stage_id, s.name as stage_name, s.outcome,
       d.owner_id, u.display_name as owner_name, d.division, d.value_minor, round(d.value_minor * coalesce(s.probability, 0) / 100.0)::bigint as likely_minor
  from public.crm_deals d
  left join public.crm_stages s on s.id = d.stage_id and s.company_id = d.company_id
  left join public.users u on u.id = d.owner_id
 where d.company_id = (select public.app_company_id())
   and (select public.app_can('reports', 'view')) and (select public.app_can('crm', 'view'));

-- ------------------------------------------------------------------------------------------- goods

-- Only where the company holds goods, as every page of the stock area.
create view report_stock with (security_barrier) as
select m.company_id, m.id as movement_id, m.moved_on as day, m.item_id, i.name as item_name, i.sku, m.location_id, l.name as location_name, m.kind, m.quantity, m.value_minor
  from public.stock_movements m
  left join public.catalogue_items i on i.id = m.item_id and i.company_id = m.company_id
  left join public.stock_locations l on l.id = m.location_id and l.company_id = m.company_id
 where m.company_id = (select public.app_company_id())
   and (select g.enabled from public.stock_settings g where g.company_id = (select public.app_company_id()))
   and (select public.app_can('reports', 'view')) and (select public.app_can('inventory', 'view'));

-- ---------------------------------------------------------------------------------------- pay runs

-- Approved runs, added up by the division on the payslips as it was then. Never a person, and never how many:
-- but a division of one is still one person's pay, and whoever may read this may open every payslip.
-- A run counts on the first day of the month it pays for.
create view report_payroll with (security_barrier) as
select l.company_id, l.run_id, r.period, make_date(left(r.period, 4)::int, right(r.period, 2)::int, 1) as day, nullif(btrim(l.employee ->> 'division'), '') as division,
       sum(l.gross_minor)::bigint as gross_minor,
       sum(l.paye_minor + l.nssf_employee_minor + l.shif_minor + l.levy_employee_minor + l.other_deductions_minor)::bigint as deductions_minor,
       sum(l.net_minor)::bigint as net_minor,
       sum(l.nssf_employer_minor + l.levy_employer_minor + l.nita_minor)::bigint as employer_minor
  from public.pay_run_lines l
  join public.pay_runs r on r.id = l.run_id and r.company_id = l.company_id
 where l.company_id = (select public.app_company_id()) and r.company_id = (select public.app_company_id()) and r.status = 'approved'
   and (select public.app_can('reports', 'view')) and (select public.app_can('payroll', 'view'))
 group by l.company_id, l.run_id, r.period, nullif(btrim(l.employee ->> 'division'), '');

grant select on report_ledger, report_invoices, report_money_in, report_bills, report_time, report_requests, report_deals, report_stock, report_payroll to axyon_reports;

-- ---------------------------------------------------------------------------------- saved reports

create table saved_reports (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references companies(id),
  owner_id           uuid not null,
  name               text not null check (length(btrim(name)) between 1 and 120 and length(name) <= 120 and name !~ '[[:cntrl:]]' and not has_hidden_characters(name)),
  -- The choices, as the compiler read them: names from the catalogue and values to look for. Never SQL.
  definition         jsonb not null check (jsonb_typeof(definition) = 'object' and octet_length(definition::text) <= 16384),
  catalogue_version  int not null check (catalogue_version > 0),
  -- Every grant it needs, 'module:action'. Who may see a shared one is asked of this.
  needs              text[] not null check (cardinality(needs) between 1 and 12 and needs @> array['reports:view'] and array_position(needs, null) is null),
  shared             text not null default 'private' check (shared in ('private', 'company')),
  -- One more at each change: the database's own count.
  revision           int not null default 1,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  archived_at        timestamptz,
  archived_by        uuid references users(id),
  unique (id, company_id),
  foreign key (company_id, owner_id) references memberships (company_id, user_id),
  check ((archived_at is null) = (archived_by is null))
);
create index saved_reports_owner on saved_reports (company_id, owner_id) where archived_at is null;
create index saved_reports_shared on saved_reports (company_id) where archived_at is null and shared = 'company';

/** The person signed in holds every one of these grants. */
create or replace function app_holds_all(p_needs text[]) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select not exists (select 1 from unnest(p_needs) n where not app_can(split_part(n, ':', 1), split_part(n, ':', 2)))
$$;

alter table saved_reports enable row level security;
alter table saved_reports force row level security;
-- One's own, always. Somebody else's: shared, not put away (but by oneself, just now), and nothing in it one may not see.
create policy saved_reports_seen on saved_reports for select using (
  company_id = app_company_id()
  and (owner_id = app_user_id() or (shared = 'company' and (archived_at is null or archived_by = app_user_id()) and app_holds_all(needs))));
create policy saved_reports_add on saved_reports for insert with check (company_id = app_company_id() and owner_id = app_user_id());
create policy saved_reports_change on saved_reports for update using (company_id = app_company_id()) with check (company_id = app_company_id());
grant select on saved_reports to axyon_app;
grant insert (id, company_id, owner_id, name, definition, catalogue_version, needs, shared) on saved_reports to axyon_app;
grant update (name, definition, catalogue_version, needs, shared, archived_at) on saved_reports to axyon_app;

/**
 * A report is saved by the person it belongs to, for grants they hold, and changed by them alone. Somebody
 * with reports:edit may put a shared one away, for a colleague who has left. One put away stays so.
 */
create or replace function guard_saved_report() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if me is null or not app_can('reports', 'view') or exists (select 1 from users u where u.id = me and u.is_agent) then
    raise exception 'Your role does not allow you to save reports' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if new.owner_id is distinct from me or not app_holds_all(new.needs) then
      raise exception 'A report is saved in the name of the person saving it, who may see all it is about' using errcode = '42501';
    end if;
    if (select count(*) from saved_reports s where s.company_id = new.company_id and s.owner_id = me and s.archived_at is null) >= 50 then
      raise exception 'Axyon: fifty saved reports at most' using errcode = 'P0070';
    end if;
    new.revision := 1;
    new.created_at := now();
    new.updated_at := now();
    new.archived_at := null;
    new.archived_by := null;
    return new;
  end if;
  if (new.id, new.company_id, new.owner_id, new.created_at) is distinct from (old.id, old.company_id, old.owner_id, old.created_at) or old.archived_at is not null then
    raise exception 'A saved report keeps its owner, and one put away stays so' using errcode = '42501';
  end if;
  new.revision := old.revision + 1;
  new.updated_at := now();
  if new.archived_at is not null then
    if (new.name, new.definition, new.catalogue_version, new.needs, new.shared) is distinct from (old.name, old.definition, old.catalogue_version, old.needs, old.shared) then
      raise exception 'A report is put away as it is' using errcode = '42501';
    end if;
    if old.owner_id <> me and not (old.shared = 'company' and app_can('reports', 'edit')) then
      raise exception 'Only its owner puts a report away, or someone who looks after reports a shared one' using errcode = '42501';
    end if;
    new.archived_at := now();
    new.archived_by := me;
    return new;
  end if;
  new.archived_by := null;
  if old.owner_id <> me or not app_holds_all(new.needs) then
    raise exception 'A saved report is changed by its owner, who may see all it is about' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger saved_reports_guard before insert or update on saved_reports for each row execute function guard_saved_report();
create trigger saved_reports_no_truncate before truncate on saved_reports for each statement execute function forbid_change();

commit;
