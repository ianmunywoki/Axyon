-- 0018: projects, tasks and time.
--
-- Who may do what is checked twice: in the API (assertCan) and here, with row-level security.
-- Everyone in a company may see and update the tasks assigned to them, and enter their own time,
-- whatever their role ("self-service"). Everything else needs the `projects` permission;
-- turning time into an invoice needs `invoices:create`.

begin;

-- What the signed-in person's role allows in the current company. Used by the policies below.
create or replace function app_can(p_module text, p_action text) returns boolean
language sql stable as $$
  select exists (
    select 1
      from memberships m
      join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id
     where m.company_id = app_company_id() and m.user_id = app_user_id() and m.status = 'active'
       and rp.module = p_module and rp.action in (p_action, 'admin')
  )
$$;

-- ---------------------------------------------------------------- projects

create table projects (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  code            text not null,
  year            int  not null check (year between 1990 and 2200),
  seq             int  not null check (seq > 0),
  name            text not null check (length(trim(name)) between 1 and 200),
  client_id       uuid,
  division        text check (division is null or length(division) <= 100),
  owner_id        uuid not null references users(id),
  start_date      date,
  end_date        date,
  status          text not null default 'planned' check (status in ('planned', 'active', 'on_hold', 'done', 'cancelled')),
  budget_minor    bigint check (budget_minor is null or budget_minor between 0 and 1000000000000),
  billing_type    text not null default 'fixed_price' check (billing_type in ('fixed_price', 'time_and_materials', 'not_billable')),
  -- Hourly rates for billing time: one for the project, and any per person ({"<user id>": cents}).
  rate_minor      bigint check (rate_minor is null or rate_minor between 0 and 1000000000000),
  person_rates    jsonb not null default '{}'::jsonb check (jsonb_typeof(person_rates) = 'object'),
  description     text check (description is null or length(description) <= 4000),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (company_id, code),
  unique (company_id, year, seq),
  unique (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  check (end_date is null or start_date is null or end_date >= start_date),
  check (code = 'PRJ-' || lpad((year % 100)::text, 2, '0') || '-' || lpad(seq::text, 4, '0'))
);

-- ------------------------------------------------------------------- tasks

create table tasks (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  -- Optional: a task without a project is a personal to-do.
  project_id    uuid,
  title         text not null check (length(trim(title)) between 1 and 200),
  description   text check (description is null or length(description) <= 4000),
  assignee_id   uuid references users(id),
  due_date      date,
  priority      text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  status        text not null default 'todo' check (status in ('todo', 'in_progress', 'waiting', 'done')),
  -- [{"text": "...", "done": false}], at most 50 items.
  checklist     jsonb not null default '[]'::jsonb check (jsonb_typeof(checklist) = 'array' and jsonb_array_length(checklist) <= 50),
  completed_at  timestamptz,
  created_by    uuid not null references users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (id, company_id),
  foreign key (project_id, company_id) references projects (id, company_id)
);
create index tasks_assignee on tasks (company_id, assignee_id, due_date) where status <> 'done';
create index tasks_project on tasks (company_id, project_id);

create table task_comments (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  task_id     uuid not null,
  author_id   uuid not null references users(id),
  body        text not null check (length(trim(body)) between 1 and 2000),
  created_at  timestamptz not null default now(),
  foreign key (task_id, company_id) references tasks (id, company_id)
);
create index task_comments_task on task_comments (company_id, task_id, created_at);

-- -------------------------------------------------------- billing time

-- Time picked for an invoice. A draft holds the entries until the invoice is issued (they are then
-- marked with it for good) or the draft is deleted (they are released, to be billed again).
create table time_bills (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  project_id  uuid not null,
  client_id   uuid not null,
  status      text not null default 'draft' check (status in ('draft', 'invoiced')),
  group_by    text not null check (group_by in ('task', 'person')),
  lines       jsonb not null check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) between 1 and 100),
  invoice_id  uuid,
  created_by  uuid not null references users(id),
  created_at  timestamptz not null default now(),
  unique (id, company_id),
  unique (company_id, invoice_id),
  check ((status = 'invoiced') = (invoice_id is not null)),
  foreign key (project_id, company_id) references projects (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (invoice_id, company_id) references invoices (id, company_id)
);

-- -------------------------------------------------------------------- time

create table time_entries (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  user_id       uuid not null references users(id),
  project_id    uuid not null,
  task_id       uuid,
  entry_date    date not null,
  hours         numeric(4, 2) not null check (hours > 0 and hours <= 24),
  note          text check (note is null or length(note) <= 500),
  billable      boolean not null default true,
  time_bill_id  uuid,
  invoice_id    uuid,
  created_by    uuid not null references users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (invoice_id is null or time_bill_id is not null),
  check (billable or time_bill_id is null),
  foreign key (project_id, company_id) references projects (id, company_id),
  foreign key (task_id, company_id) references tasks (id, company_id),
  foreign key (time_bill_id, company_id) references time_bills (id, company_id),
  foreign key (invoice_id, company_id) references invoices (id, company_id)
);
create index time_entries_person on time_entries (company_id, user_id, entry_date);
create index time_entries_project on time_entries (company_id, project_id, entry_date);
create index time_entries_unbilled on time_entries (company_id, project_id) where billable and time_bill_id is null;

-- ------------------------------------------------------------ guards

-- Someone working only on their own tasks may move them along (status, checklist), not reshape them.
-- Whoever created a task may change it, within what they could create: a project task, or a personal one.
create or replace function guard_task_update() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() or app_can('projects', 'edit') then
    return new;
  end if;
  if old.created_by = app_user_id()
     and (app_can('projects', 'create') or (new.project_id is null and new.assignee_id = app_user_id())) then
    return new;
  end if;
  if new.title is distinct from old.title or new.description is distinct from old.description
     or new.project_id is distinct from old.project_id or new.assignee_id is distinct from old.assignee_id
     or new.due_date is distinct from old.due_date or new.priority is distinct from old.priority
     or new.created_by is distinct from old.created_by then
    raise exception 'Only the status and checklist of a task assigned to you can be changed' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger tasks_guard before update on tasks for each row execute function guard_task_update();

-- Billed time is final, time in a draft invoice is held, and an entry is billed once.
create or replace function guard_time_entry() returns trigger
language plpgsql as $$
declare
  changed_work boolean;
  changed_billing boolean;
begin
  if tg_op = 'DELETE' then
    if old.time_bill_id is not null then
      raise exception 'This time is on an invoice and cannot be deleted' using errcode = 'P0001';
    end if;
    if not is_schema_admin() and old.user_id <> app_user_id() and not app_can('projects', 'edit') then
      raise exception 'You can only delete your own time' using errcode = '42501';
    end if;
    return old;
  end if;

  changed_work := new.user_id is distinct from old.user_id or new.project_id is distinct from old.project_id
    or new.task_id is distinct from old.task_id or new.entry_date is distinct from old.entry_date
    or new.hours is distinct from old.hours or new.note is distinct from old.note or new.billable is distinct from old.billable
    or new.created_by is distinct from old.created_by;
  changed_billing := new.time_bill_id is distinct from old.time_bill_id or new.invoice_id is distinct from old.invoice_id;

  if old.invoice_id is not null and (changed_work or changed_billing) then
    raise exception 'This time has been invoiced and cannot be changed' using errcode = 'P0001';
  end if;
  if old.time_bill_id is not null and changed_work then
    raise exception 'This time is on a draft invoice. Delete the draft first' using errcode = 'P0001';
  end if;
  if old.time_bill_id is not null and new.time_bill_id is not null and new.time_bill_id <> old.time_bill_id then
    raise exception 'This time is already on another invoice' using errcode = 'P0001';
  end if;
  if new.invoice_id is not null and new.time_bill_id is distinct from old.time_bill_id then
    raise exception 'Time is marked as invoiced only through its draft' using errcode = 'P0001';
  end if;
  if is_schema_admin() then
    return new;
  end if;
  if changed_work and old.user_id <> app_user_id() and not app_can('projects', 'edit') then
    raise exception 'You can only change your own time' using errcode = '42501';
  end if;
  if changed_work and new.user_id <> old.user_id and not app_can('projects', 'edit') then
    raise exception 'You can only change your own time' using errcode = '42501';
  end if;
  if changed_billing and not app_can('invoices', 'create') then
    raise exception 'Billing time needs permission to create invoices' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger time_entries_guard before update or delete on time_entries for each row execute function guard_time_entry();

-- ---------------------------------------------------------- isolation

alter table projects enable row level security;
alter table projects force row level security;
-- Projects: the permission, or a task of yours in the project (so you can log time on it).
create policy project_read on projects for select using (
  company_id = app_company_id()
  and (app_can('projects', 'view')
       or exists (select 1 from tasks t where t.project_id = projects.id and t.assignee_id = app_user_id()))
);
create policy project_create on projects for insert with check (company_id = app_company_id() and app_can('projects', 'create'));
create policy project_edit on projects for update
  using (company_id = app_company_id() and app_can('projects', 'edit'))
  with check (company_id = app_company_id() and app_can('projects', 'edit'));

alter table tasks enable row level security;
alter table tasks force row level security;
create policy task_read on tasks for select using (
  company_id = app_company_id()
  and (app_can('projects', 'view') or assignee_id = app_user_id() or created_by = app_user_id())
);
-- A personal task for yourself needs no permission; anything else needs projects:create.
create policy task_create on tasks for insert with check (
  company_id = app_company_id() and created_by = app_user_id()
  and (app_can('projects', 'create') or (project_id is null and assignee_id = app_user_id()))
);
create policy task_update on tasks for update
  using (company_id = app_company_id() and (app_can('projects', 'edit') or assignee_id = app_user_id() or created_by = app_user_id()))
  with check (company_id = app_company_id() and (app_can('projects', 'edit') or assignee_id = app_user_id()
                                                 or (created_by = app_user_id() and app_can('projects', 'create'))));

alter table task_comments enable row level security;
alter table task_comments force row level security;
-- Comments follow their task: whoever can see the task can read and add to them.
create policy comment_read on task_comments for select using (
  company_id = app_company_id() and exists (select 1 from tasks t where t.id = task_comments.task_id)
);
create policy comment_create on task_comments for insert with check (
  company_id = app_company_id() and author_id = app_user_id() and exists (select 1 from tasks t where t.id = task_comments.task_id)
);

alter table time_entries enable row level security;
alter table time_entries force row level security;
create policy time_read on time_entries for select using (
  company_id = app_company_id() and (user_id = app_user_id() or app_can('projects', 'view'))
);
-- Your own time, on a project you can see. Someone else's needs projects:edit.
create policy time_create on time_entries for insert with check (
  company_id = app_company_id() and created_by = app_user_id() and time_bill_id is null and invoice_id is null
  and (user_id = app_user_id() or app_can('projects', 'edit'))
  and exists (select 1 from projects p where p.id = time_entries.project_id)
);
create policy time_update on time_entries for update
  using (company_id = app_company_id() and (user_id = app_user_id() or app_can('projects', 'edit') or app_can('invoices', 'create')))
  with check (company_id = app_company_id() and (user_id = app_user_id() or app_can('projects', 'edit') or app_can('invoices', 'create')));
create policy time_delete on time_entries for delete using (
  company_id = app_company_id() and (user_id = app_user_id() or app_can('projects', 'edit'))
);

alter table time_bills enable row level security;
alter table time_bills force row level security;
create policy time_bill_access on time_bills
  using (company_id = app_company_id() and app_can('invoices', 'create'))
  with check (company_id = app_company_id() and app_can('invoices', 'create'));

grant select, insert on projects, tasks, task_comments, time_entries, time_bills to axyon_app;
grant update (name, client_id, division, owner_id, start_date, end_date, status, budget_minor, billing_type, rate_minor,
              person_rates, description, updated_at) on projects to axyon_app;
grant update (title, description, project_id, assignee_id, due_date, priority, status, checklist, completed_at, updated_at) on tasks to axyon_app;
grant update (project_id, task_id, entry_date, hours, note, billable, time_bill_id, invoice_id, updated_at) on time_entries to axyon_app;
grant update (status, invoice_id) on time_bills to axyon_app;
grant delete on time_entries, time_bills to axyon_app;

-- The `projects` permission for existing companies' standard roles (never a company's own role that
-- happens to share a name). New companies get it at sign-up.
--
-- The migration runner's owner is an ordinary role, and FORCE ROW LEVEL SECURITY holds it to the
-- policies, under which it sees no role (and this insert would add nothing). So, as in 0010 and 0015,
-- FORCE is lifted from exactly the two tables this block reads and writes, and put back before it
-- ends. ALTER TABLE keeps them locked until the transaction ends, so no other session ever sees them
-- without FORCE, and any failure rolls everything back, FORCE included.
do $$
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, g.module, g.action
    from roles r
    join (values
      ('Owner', 'projects', 'view'), ('Owner', 'projects', 'create'), ('Owner', 'projects', 'edit'), ('Owner', 'projects', 'approve'),
      ('Owner', 'projects', 'export'), ('Owner', 'projects', 'delete'), ('Owner', 'projects', 'admin'),
      ('Accountant', 'projects', 'view'), ('Accountant', 'projects', 'create'),
      ('Viewer', 'projects', 'view')
    ) as g(role_name, module, action) on g.role_name = r.name and r.is_system
   where not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = g.module and p.action = g.action);

  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
