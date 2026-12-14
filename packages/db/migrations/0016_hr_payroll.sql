-- 0016: People (employees, leave) and Kenyan payroll (pay runs, payslips, paying what is owed).
--
-- HR data is sensitive personal data (Data Protection Act 2019), so these tables are guarded twice:
-- the API checks the role, and row-level security checks it again, per row:
--   * an employee record is read by people with hr:view, and by the employee it belongs to;
--   * salaries (employee_pay) are read only with payroll:view, and by the employee they belong to;
--   * pay runs, their lines and payments are read only with payroll:view; a payslip (one line of an
--     approved run) is also read by its own employee;
--   * leave requests are read with hr:view, and by the employee who made them.
-- An approved pay run and its lines never change again (triggers below). Nothing here is ever deleted,
-- except one-off items and lines of a pay run that is still a draft.

begin;

-- ------------------------------------------------------------ permissions

/** Does the signed-in person's role in the current company allow this? Used by the policies below. */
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

-- --------------------------------------------------------------- employees

create table employees (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies(id),
  employee_number     text not null check (employee_number ~ '^[A-Za-z0-9][A-Za-z0-9/_-]{0,19}$'),
  full_name           text not null check (length(trim(full_name)) between 1 and 200),
  id_type             text not null default 'national_id' check (id_type in ('national_id', 'passport')),
  id_number           text check (id_number is null or length(trim(id_number)) between 4 and 30),
  date_of_birth       date check (date_of_birth is null or date_of_birth between '1900-01-01' and '2100-01-01'),
  phone               text check (phone is null or length(phone) <= 40),
  email               text check (email is null or length(email) <= 200),
  next_of_kin_name    text check (next_of_kin_name is null or length(next_of_kin_name) <= 200),
  next_of_kin_phone   text check (next_of_kin_phone is null or length(next_of_kin_phone) <= 40),
  next_of_kin_relation text check (next_of_kin_relation is null or length(next_of_kin_relation) <= 60),
  job_title           text check (job_title is null or length(job_title) <= 120),
  division            text check (division is null or length(division) <= 100),
  start_date          date not null,
  contract_type       text not null default 'permanent' check (contract_type in ('permanent', 'fixed_term', 'casual')),
  end_date            date check (end_date is null or end_date >= start_date),
  kra_pin             text check (kra_pin is null or kra_pin ~ '^A[0-9]{9}[A-Z]$'),
  nssf_number         text check (nssf_number is null or length(trim(nssf_number)) between 3 and 30),
  shif_number         text check (shif_number is null or length(trim(shif_number)) between 3 and 30),
  pay_method          text check (pay_method is null or pay_method in ('bank', 'mpesa')),
  bank_name           text check (bank_name is null or length(bank_name) <= 100),
  bank_branch         text check (bank_branch is null or length(bank_branch) <= 100),
  bank_account        text check (bank_account is null or length(bank_account) <= 40),
  mpesa_phone         text check (mpesa_phone is null or length(mpesa_phone) <= 40),
  status              text not null default 'active' check (status in ('active', 'on_leave', 'left')),
  left_on             date,
  left_reason         text check (left_reason is null or length(left_reason) <= 300),
  -- The Axyon account this employee signs in with, for self-service. One employee per account.
  user_id             uuid references users(id),
  created_by          uuid not null references users(id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (company_id, employee_number),
  unique (id, company_id),
  check ((status = 'left') = (left_on is not null)),
  check (status = 'left' or left_reason is null)
);
create unique index employees_user on employees (company_id, user_id) where user_id is not null;
create unique index employees_kra_pin on employees (company_id, kra_pin) where kra_pin is not null;

/** Is the signed-in person the one who registered the current company? Nobody is above them. */
create or replace function app_is_company_owner() returns boolean
language sql stable as $$
  select exists (select 1 from companies c where c.id = app_company_id() and c.owner_user_id = app_user_id())
$$;

-- Linking an account to an employee shows that account the employee's pay and payslips, and the link is
-- what "nobody sets their own pay" and "nobody decides their own leave" rest on: unlinking your own
-- record, changing it and linking it again would get round both. So only the company owner links or
-- unlinks an account, and linking also needs payroll view (the owner's role has it unless changed).
create or replace function employee_link_guard() returns trigger
language plpgsql as $$
begin
  if ((tg_op = 'INSERT' and new.user_id is not null) or (tg_op = 'UPDATE' and new.user_id is distinct from old.user_id))
     and not is_schema_admin() then
    if not app_is_company_owner() then
      raise exception 'Axyon: only the company owner links or unlinks an employee''s account' using errcode = '42501';
    end if;
    if new.user_id is not null and not app_can('payroll', 'view') then
      raise exception 'Axyon: linking an account to an employee needs payroll view' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;
create trigger employees_link_guard before insert or update of user_id on employees for each row execute function employee_link_guard();

/** The signed-in person's own employee record in the current company, if they have one. */
create or replace function app_is_own_employee(p_employee uuid) returns boolean
language sql stable as $$
  select exists (select 1 from employees e where e.id = p_employee and e.company_id = app_company_id() and e.user_id = app_user_id())
$$;

-- Pay is kept apart from the record, so that reading a record never reads a salary.
create table employee_pay (
  employee_id         uuid primary key,
  company_id          uuid not null references companies(id),
  basic_salary_minor  bigint not null check (basic_salary_minor between 0 and 1000000000000),
  -- [{ "label": "House allowance", "amount": 1000000 }]: cash allowances paid every month, all taxable.
  allowances          jsonb not null default '[]'::jsonb check (jsonb_typeof(allowances) = 'array' and jsonb_array_length(allowances) <= 20),
  -- [{ "label": "HELB", "kind": "helb" | "advance" | "other", "amount": 300000 }]: taken from pay every month.
  deductions          jsonb not null default '[]'::jsonb check (jsonb_typeof(deductions) = 'array' and jsonb_array_length(deductions) <= 20),
  -- False for a second job: the relief is claimed with the main employer.
  personal_relief     boolean not null default true,
  updated_by          uuid not null references users(id),
  updated_at          timestamptz not null default now(),
  foreign key (employee_id, company_id) references employees (id, company_id)
);

-- ------------------------------------------------------------------- leave

create table leave_requests (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies(id),
  employee_id         uuid not null,
  leave_type          text not null check (leave_type in ('annual', 'sick', 'maternity', 'paternity', 'pre_adoptive', 'compassionate')),
  start_date          date not null,
  end_date            date not null check (end_date >= start_date and end_date <= start_date + 366),
  days                numeric(5,1) not null check (days > 0 and days <= 366),
  reason              text check (reason is null or length(reason) <= 500),
  status              text not null default 'pending' check (status in ('pending', 'approved', 'declined', 'cancelled')),
  requested_by        uuid not null references users(id),
  decided_by          uuid references users(id),
  decided_at          timestamptz,
  decision_note       text check (decision_note is null or length(decision_note) <= 500),
  created_at          timestamptz not null default now(),
  unique (id, company_id),
  foreign key (employee_id, company_id) references employees (id, company_id),
  check ((status in ('approved', 'declined')) = (decided_by is not null))
);
create index leave_requests_employee on leave_requests (company_id, employee_id, start_date);

-- ---------------------------------------------------------------- pay runs

create table pay_runs (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies(id),
  period              text not null check (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  pay_date            date not null,
  rule_pack           text not null check (length(rule_pack) between 3 and 40),
  status              text not null default 'draft' check (status in ('draft', 'approved', 'cancelled')),
  prepared_by         uuid not null references users(id),
  approved_by         uuid references users(id),
  approved_at         timestamptz,
  -- True only when the person who prepared the run is the only one who can approve payroll.
  self_approved       boolean not null default false,
  journal_entry_id    uuid,
  totals              jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now(),
  unique (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  check ((status = 'approved') = (approved_by is not null and approved_at is not null and journal_entry_id is not null)),
  -- Separation of duties: whoever prepared a run does not approve it, unless recorded as the only approver.
  check (approved_by is null or approved_by <> prepared_by or self_approved),
  check (not self_approved or approved_by = prepared_by)
);
-- One pay run for a month (a cancelled draft does not count).
create unique index pay_runs_period on pay_runs (company_id, period) where status <> 'cancelled';

-- One employee's pay in one run: this is the payslip.
create table pay_run_lines (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies(id),
  run_id              uuid not null,
  employee_id         uuid not null,
  period              text not null,
  pay_date            date not null,
  -- The employee as they were when the run was worked out (name, number, PIN, job), so a payslip never changes.
  employee            jsonb not null,
  basic_minor         bigint not null check (basic_minor >= 0),
  gross_minor         bigint not null check (gross_minor >= 0),
  nssf_employee_minor bigint not null check (nssf_employee_minor >= 0),
  nssf_employer_minor bigint not null check (nssf_employer_minor >= 0),
  shif_minor          bigint not null check (shif_minor >= 0),
  levy_employee_minor bigint not null check (levy_employee_minor >= 0),
  levy_employer_minor bigint not null check (levy_employer_minor >= 0),
  nita_minor          bigint not null check (nita_minor >= 0),
  taxable_minor       bigint not null check (taxable_minor >= 0),
  paye_minor          bigint not null check (paye_minor >= 0),
  other_deductions_minor bigint not null check (other_deductions_minor >= 0),
  net_minor           bigint not null,
  -- Earnings, deductions and the tax working, line by line, as printed on the payslip.
  detail              jsonb not null,
  -- Set when the run is approved: from then the employee can read their own payslip.
  released            boolean not null default false,
  unique (run_id, employee_id),
  unique (id, company_id),
  foreign key (run_id, company_id) references pay_runs (id, company_id),
  foreign key (employee_id, company_id) references employees (id, company_id),
  check (net_minor = gross_minor - paye_minor - nssf_employee_minor - shif_minor - levy_employee_minor - other_deductions_minor)
);
create index pay_run_lines_employee on pay_run_lines (company_id, employee_id);

-- One-off items added while a run is reviewed: overtime and bonus add to pay; a deduction or an advance taken back comes off.
create table pay_run_items (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies(id),
  run_id              uuid not null,
  employee_id         uuid not null,
  kind                text not null check (kind in ('overtime', 'bonus', 'deduction', 'advance')),
  label               text not null check (length(trim(label)) between 1 and 80),
  amount_minor        bigint not null check (amount_minor > 0 and amount_minor <= 1000000000000),
  created_by          uuid not null references users(id),
  created_at          timestamptz not null default now(),
  foreign key (run_id, company_id) references pay_runs (id, company_id),
  foreign key (employee_id, company_id) references employees (id, company_id)
);
create index pay_run_items_run on pay_run_items (run_id);

-- Paying net salaries and each amount owed from a run, later, possibly in parts.
create table payroll_payments (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies(id),
  run_id              uuid not null,
  kind                text not null check (kind in ('net_pay', 'paye', 'nssf', 'shif', 'housing_levy', 'nita', 'helb')),
  payment_date        date not null,
  channel             text not null check (channel in ('bank', 'mpesa')),
  reference           text check (reference is null or length(trim(reference)) between 1 and 80),
  amount_minor        bigint not null check (amount_minor > 0),
  journal_entry_id    uuid not null,
  created_by          uuid not null references users(id),
  created_at          timestamptz not null default now(),
  foreign key (run_id, company_id) references pay_runs (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create index payroll_payments_run on payroll_payments (run_id);

-- -------------------------------------------------- an approved run is final

create or replace function pay_run_guard() returns trigger
language plpgsql as $$
begin
  if old.status <> 'draft' then
    raise exception 'Axyon: pay run % is % and can no longer be changed; correct it in the next run', old.period, old.status
      using errcode = 'P0016';
  end if;
  if new.status = 'approved' and new.approved_by is distinct from app_user_id() and not is_schema_admin() then
    raise exception 'Axyon: a pay run is approved by the person signed in' using errcode = '42501';
  end if;
  if new.self_approved and not exists (select 1 from companies c where c.id = new.company_id and c.owner_user_id = new.approved_by) then
    raise exception 'Axyon: only the company owner can approve a pay run they prepared' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger pay_runs_guard before update on pay_runs for each row execute function pay_run_guard();
create trigger pay_runs_no_delete before delete on pay_runs for each row execute function forbid_change();

create or replace function pay_run_child_guard() returns trigger
language plpgsql as $$
declare
  s text;
  r uuid;
begin
  r := case when tg_op = 'DELETE' then old.run_id else new.run_id end;
  select status into s from pay_runs where id = r;
  if s is distinct from 'draft' then
    raise exception 'Axyon: this pay run is no longer a draft, so its lines can not be changed' using errcode = 'P0016';
  end if;
  if tg_op = 'UPDATE' and new.run_id <> old.run_id then
    raise exception 'Axyon: a pay run line stays in its run' using errcode = 'P0016';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger pay_run_lines_guard before insert or update or delete on pay_run_lines for each row execute function pay_run_child_guard();
create trigger pay_run_items_guard before insert or update or delete on pay_run_items for each row execute function pay_run_child_guard();
create trigger payroll_payments_append_only before update or delete on payroll_payments for each row execute function forbid_change();

-- ------------------------------------------- nobody changes their own pay

-- "Nobody sets their own pay, and nobody decides their own leave, except the owner" holds here as well
-- as in the API: an employee's pay, the one-off items on their line of a pay run (bonus, overtime,
-- deductions, advances) and decisions on their leave are refused when that employee is linked to the
-- person signed in, unless that person is the company owner. Only the owner links or unlinks an
-- account (above), so nobody can step out of their own record to change it.
create or replace function own_pay_guard() returns trigger
language plpgsql as $$
declare
  e uuid := case when tg_op = 'DELETE' then old.employee_id else new.employee_id end;
begin
  if app_is_own_employee(e) and not app_is_company_owner() and not is_schema_admin() then
    raise exception 'Axyon: nobody changes their own pay; someone else who runs payroll, or the owner, must' using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger employee_pay_not_own before insert or update on employee_pay for each row execute function own_pay_guard();
create trigger pay_run_items_not_own before insert or update or delete on pay_run_items for each row execute function own_pay_guard();

create or replace function own_leave_guard() returns trigger
language plpgsql as $$
begin
  if new.status in ('approved', 'declined') and new.status is distinct from old.status
     and app_is_own_employee(new.employee_id) and not app_is_company_owner() and not is_schema_admin() then
    raise exception 'Axyon: nobody decides their own leave; someone else who approves leave, or the owner, must' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger leave_requests_not_own before update on leave_requests for each row execute function own_leave_guard();

-- ------------------------------------------------------ row-level security

do $$
declare
  t text;
begin
  foreach t in array array['employees', 'employee_pay', 'leave_requests', 'pay_runs', 'pay_run_lines', 'pay_run_items', 'payroll_payments'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
  end loop;
end $$;

create policy employees_read on employees for select using (
  company_id = app_company_id() and (user_id = app_user_id() or (select app_can('hr', 'view'))));
create policy employees_add on employees for insert with check (
  company_id = app_company_id() and (select app_can('hr', 'create')));
create policy employees_change on employees for update
  using (company_id = app_company_id() and (select app_can('hr', 'edit')))
  with check (company_id = app_company_id() and (select app_can('hr', 'edit')));

create policy employee_pay_read on employee_pay for select using (
  company_id = app_company_id() and ((select app_can('payroll', 'view')) or app_is_own_employee(employee_id)));
create policy employee_pay_add on employee_pay for insert with check (
  company_id = app_company_id() and (select app_can('payroll', 'create')));
create policy employee_pay_change on employee_pay for update
  using (company_id = app_company_id() and (select app_can('payroll', 'create')))
  with check (company_id = app_company_id() and (select app_can('payroll', 'create')));

create policy leave_read on leave_requests for select using (
  company_id = app_company_id() and ((select app_can('hr', 'view')) or app_is_own_employee(employee_id)));
create policy leave_add on leave_requests for insert with check (
  company_id = app_company_id() and requested_by = app_user_id() and status = 'pending'
  and ((select app_can('hr', 'create')) or app_is_own_employee(employee_id)));
-- Deciding needs hr:approve. An employee can only withdraw their own request while it is still pending.
create policy leave_change on leave_requests for update
  using (company_id = app_company_id() and ((select app_can('hr', 'approve')) or (app_is_own_employee(employee_id) and status = 'pending')))
  with check (company_id = app_company_id() and ((select app_can('hr', 'approve')) or (app_is_own_employee(employee_id) and status = 'cancelled')));

create policy pay_runs_read on pay_runs for select using (
  company_id = app_company_id() and (select app_can('payroll', 'view')));
create policy pay_runs_add on pay_runs for insert with check (
  company_id = app_company_id() and status = 'draft' and prepared_by = app_user_id() and (select app_can('payroll', 'create')));
create policy pay_runs_change on pay_runs for update
  using (company_id = app_company_id() and ((select app_can('payroll', 'create')) or (select app_can('payroll', 'approve'))))
  with check (company_id = app_company_id() and (status <> 'approved' or (select app_can('payroll', 'approve'))));

create policy pay_run_lines_read on pay_run_lines for select using (
  company_id = app_company_id() and ((select app_can('payroll', 'view')) or (released and app_is_own_employee(employee_id))));
create policy pay_run_lines_add on pay_run_lines for insert with check (
  company_id = app_company_id() and (select app_can('payroll', 'create')));
-- The only column the app may update is `released`, set when a run is approved: so only an approver.
create policy pay_run_lines_change on pay_run_lines for update
  using (company_id = app_company_id() and (select app_can('payroll', 'approve')))
  with check (company_id = app_company_id());
create policy pay_run_lines_remove on pay_run_lines for delete using (
  company_id = app_company_id() and (select app_can('payroll', 'create')));

create policy pay_run_items_read on pay_run_items for select using (
  company_id = app_company_id() and (select app_can('payroll', 'view')));
create policy pay_run_items_add on pay_run_items for insert with check (
  company_id = app_company_id() and (select app_can('payroll', 'create')));
create policy pay_run_items_remove on pay_run_items for delete using (
  company_id = app_company_id() and (select app_can('payroll', 'create')));

create policy payroll_payments_read on payroll_payments for select using (
  company_id = app_company_id() and (select app_can('payroll', 'view')));
create policy payroll_payments_add on payroll_payments for insert with check (
  company_id = app_company_id() and (select app_can('payroll', 'approve')));

-- Only the application role, and only what it needs. No other role reads these tables.
grant select, insert on employees, employee_pay, leave_requests, pay_runs, pay_run_lines, pay_run_items, payroll_payments to axyon_app;
grant update (full_name, id_type, id_number, date_of_birth, phone, email, next_of_kin_name, next_of_kin_phone, next_of_kin_relation,
              job_title, division, start_date, contract_type, end_date, kra_pin, nssf_number, shif_number, pay_method, bank_name,
              bank_branch, bank_account, mpesa_phone, status, left_on, left_reason, user_id, updated_at) on employees to axyon_app;
grant update (basic_salary_minor, allowances, deductions, personal_relief, updated_by, updated_at) on employee_pay to axyon_app;
grant update (status, decided_by, decided_at, decision_note) on leave_requests to axyon_app;
grant update (status, pay_date, approved_by, approved_at, self_approved, journal_entry_id, totals) on pay_runs to axyon_app;
grant update (released) on pay_run_lines to axyon_app;
grant delete on pay_run_lines, pay_run_items to axyon_app;

-- ---------------------------------------------------- roles and permissions

-- New roles for existing companies. New companies get them at sign-up (SYSTEM_ROLES).
--   HR: runs people records and leave, and prepares payroll. It can not approve a pay run.
--   Employee: no permissions at all; a seat for someone who only sees their own record, payslips and leave.
-- A company that already has its own role called "HR" or "Employee" keeps it and gets no system one.
--
-- The migration runner's owner is an ordinary role, and FORCE ROW LEVEL SECURITY holds it to the
-- policies, under which it sees no company (and these inserts would add nothing). So, as in 0010 and
-- 0015, FORCE is lifted from exactly the three tables this block reads and writes, and put back before
-- it ends. ALTER TABLE keeps them locked until the transaction ends, so no other session ever sees them
-- without FORCE, and any failure rolls everything back, FORCE included.
do $$
begin
  alter table companies no force row level security;
  alter table roles no force row level security;
  alter table role_permissions no force row level security;

  insert into roles (company_id, name, is_system)
  select c.id, n.name, true from companies c cross join (values ('HR'), ('Employee')) as n(name)
   where not exists (select 1 from roles r where r.company_id = c.id and r.name = n.name);

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, g.module, g.action
    from roles r
    join (values
      ('Owner', 'hr', 'view'), ('Owner', 'hr', 'create'), ('Owner', 'hr', 'edit'), ('Owner', 'hr', 'approve'),
      ('Owner', 'hr', 'export'), ('Owner', 'hr', 'delete'), ('Owner', 'hr', 'admin'),
      ('Owner', 'payroll', 'view'), ('Owner', 'payroll', 'create'), ('Owner', 'payroll', 'edit'), ('Owner', 'payroll', 'approve'),
      ('Owner', 'payroll', 'export'), ('Owner', 'payroll', 'delete'), ('Owner', 'payroll', 'admin'),
      ('HR', 'hr', 'view'), ('HR', 'hr', 'create'), ('HR', 'hr', 'edit'), ('HR', 'hr', 'approve'),
      ('HR', 'payroll', 'view'), ('HR', 'payroll', 'create'),
      ('Accountant', 'payroll', 'view')
    ) as g(role_name, module, action) on g.role_name = r.name
   where r.is_system
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = g.module and p.action = g.action);

  alter table companies force row level security;
  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
