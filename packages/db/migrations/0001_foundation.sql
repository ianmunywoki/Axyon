-- Axyon foundation schema
-- Workspaces, companies and subscriptions; people, roles and permissions; the append-only ledger;
-- the audit log and the activity outbox. Every company-owned row carries company_id and is
-- protected by row-level security, so one company can never read or write another's data even
-- if application code has a bug.
--
-- The application connects as the role axyon_app and sets, per transaction:
--   select set_config('app.company_id', '<company uuid>', true);
--   select set_config('app.user_id', '<user uuid>', true);

begin;

-- ----------------------------------------------------------------- roles

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'axyon_app') then
    create role axyon_app nologin;
  end if;
end $$;

create or replace function app_company_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.company_id', true), '')::uuid
$$;

-- ------------------------------------------------- workspaces & companies

create table workspaces (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(trim(name)) > 0),
  created_at  timestamptz not null default now()
);

create table subscriptions (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id),
  plan          text not null check (plan in ('starter', 'growth', 'business', 'enterprise')),
  status        text not null default 'trialing'
                check (status in ('trialing', 'active', 'past_due', 'cancelled')),
  billing_email text not null,
  trial_ends_at date,
  created_at    timestamptz not null default now(),
  unique (id, workspace_id)
);

-- One subscription runs exactly one company (unique subscription_id), and the company must sit in
-- the same workspace as the subscription that pays for it (composite foreign key).
create table companies (
  id                   uuid primary key default gen_random_uuid(),
  workspace_id         uuid not null references workspaces(id),
  subscription_id      uuid not null unique,
  legal_name           text not null,
  kra_pin              text check (kra_pin is null or kra_pin ~ '^[AP][0-9]{9}[A-Z]$'),
  base_currency        char(3) not null default 'KES',
  reporting_framework  text not null default 'ifrs_sme'
                       check (reporting_framework in ('ifrs_sme', 'ifrs_full', 'ipsas_accrual', 'non_profit')),
  tax_regime           text not null default 'vat' check (tax_regime in ('vat', 'turnover_tax', 'none')),
  etims_enabled        boolean not null default false,
  created_at           timestamptz not null default now(),
  foreign key (subscription_id, workspace_id) references subscriptions (id, workspace_id)
);

-- --------------------------------------------------- people & permissions

create table users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null unique check (email = lower(email) and email like '%@%'),
  display_name  text not null,
  is_agent      boolean not null default false,  -- AI agents are users with their own roles
  created_at    timestamptz not null default now()
);

create table roles (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  name        text not null,
  is_system   boolean not null default false,
  unique (company_id, name),
  unique (id, company_id)
);

create table role_permissions (
  company_id           uuid not null,
  role_id              uuid not null,
  module               text not null,
  action               text not null check (action in ('view', 'create', 'edit', 'approve', 'export', 'delete', 'admin')),
  scope                text not null default 'all' check (scope in ('own', 'team', 'division', 'all')),
  approval_limit_minor bigint check (approval_limit_minor is null or approval_limit_minor >= 0),
  primary key (role_id, module, action),
  foreign key (role_id, company_id) references roles (id, company_id)
);

create table masked_fields (
  company_id  uuid not null,
  role_id     uuid not null,
  field       text not null,           -- e.g. 'employee.salary', 'supplier.bank_account'
  primary key (role_id, field),
  foreign key (role_id, company_id) references roles (id, company_id)
);

create table memberships (
  company_id  uuid not null references companies(id),
  user_id     uuid not null references users(id),
  role_id     uuid not null,
  status      text not null default 'active' check (status in ('invited', 'active', 'removed')),
  created_at  timestamptz not null default now(),
  primary key (company_id, user_id),
  foreign key (role_id, company_id) references roles (id, company_id)
);

-- ------------------------------------------------------------------ ledger

create table accounts (
  company_id      uuid not null references companies(id),
  code            text not null check (code ~ '^[0-9]{4}$'),
  name            text not null,
  type            text not null check (type in ('asset', 'liability', 'equity', 'revenue', 'expense')),
  statement_line  text not null,
  is_contra       boolean not null default false,
  is_active       boolean not null default true,
  primary key (company_id, code)
);

create table period_locks (
  company_id      uuid primary key references companies(id),
  locked_through  date not null,
  locked_by       uuid not null references users(id),
  locked_at       timestamptz not null default now()
);

create table journal_entries (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  seq           bigint not null,
  entry_date    date not null,
  memo          text not null,
  source_type   text not null check (source_type in
                ('invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal')),
  source_id     text not null,
  document_id   text,
  prepared_by   uuid not null references users(id),
  approved_by   uuid references users(id),
  reversal_of   uuid,
  posted_at     timestamptz not null default now(),
  unique (company_id, seq),
  unique (id, company_id),
  check (approved_by is null or approved_by <> prepared_by),
  foreign key (reversal_of, company_id) references journal_entries (id, company_id)
);

-- A posted entry can be reversed once.
create unique index journal_entries_one_reversal on journal_entries (reversal_of) where reversal_of is not null;

create table journal_lines (
  entry_id      uuid not null,
  company_id    uuid not null,
  line_no       int not null check (line_no > 0),
  account_code  text not null,
  debit_minor   bigint not null default 0 check (debit_minor >= 0),
  credit_minor  bigint not null default 0 check (credit_minor >= 0),
  division      text,
  client        text,
  project       text,
  service       text,
  person        text,
  cost_centre   text,
  memo          text,
  primary key (entry_id, line_no),
  check ((debit_minor > 0) <> (credit_minor > 0)),
  foreign key (entry_id, company_id) references journal_entries (id, company_id),
  foreign key (company_id, account_code) references accounts (company_id, code)
);

create index journal_lines_account on journal_lines (company_id, account_code);
create index journal_entries_date on journal_entries (company_id, entry_date);

-- ----------------------------------------------- audit log & activity outbox

create table audit_log (
  id          bigint generated always as identity primary key,
  company_id  uuid not null references companies(id),
  actor_id    uuid references users(id),
  action      text not null,
  target_type text not null,
  target_id   text not null,
  detail      jsonb not null default '{}'::jsonb,
  at          timestamptz not null default now()
);

create table activity_events (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  type          text not null,
  subject_type  text not null,
  subject_id    text not null,
  payload       jsonb not null default '{}'::jsonb,
  occurred_at   timestamptz not null default now(),
  published_at  timestamptz
);

-- -------------------------------------------------------------- guarantees

-- The ledger and the audit log are append-only.
create or replace function forbid_change() returns trigger
language plpgsql as $$
begin
  raise exception 'Axyon: % on % is not allowed; post a reversal instead', tg_op, tg_table_name
    using errcode = 'P0001';
end $$;

create trigger journal_entries_append_only before update or delete on journal_entries
  for each row execute function forbid_change();
create trigger journal_lines_append_only before update or delete on journal_lines
  for each row execute function forbid_change();
create trigger audit_log_append_only before update or delete on audit_log
  for each row execute function forbid_change();

-- Every entry balances, checked when the transaction commits so all its lines are present.
create or replace function check_entry_balanced() returns trigger
language plpgsql as $$
declare
  d bigint;
  c bigint;
  n int;
begin
  select coalesce(sum(debit_minor), 0), coalesce(sum(credit_minor), 0), count(*)
    into d, c, n
    from journal_lines where entry_id = new.entry_id;
  if n < 2 then
    raise exception 'Axyon: journal entry % needs at least two lines', new.entry_id using errcode = 'P0002';
  end if;
  if d <> c then
    raise exception 'Axyon: journal entry % is unbalanced (debits %, credits %)', new.entry_id, d, c
      using errcode = 'P0002';
  end if;
  return null;
end $$;

create constraint trigger journal_lines_balanced
  after insert on journal_lines deferrable initially deferred
  for each row execute function check_entry_balanced();

-- Entries in a locked period are refused.
create or replace function check_period_open() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  locked date;
begin
  select locked_through into locked from period_locks where company_id = new.company_id;
  if locked is not null and new.entry_date <= locked then
    raise exception 'Axyon: the books are locked through %', locked using errcode = 'P0003';
  end if;
  return new;
end $$;

create trigger journal_entries_period_open before insert on journal_entries
  for each row execute function check_period_open();

-- ------------------------------------------------------ row-level security

do $$
declare
  t text;
begin
  foreach t in array array[
    'roles', 'role_permissions', 'masked_fields', 'memberships', 'accounts', 'period_locks',
    'journal_entries', 'journal_lines', 'audit_log', 'activity_events'
  ] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

alter table companies enable row level security;
alter table companies force row level security;
create policy company_isolation on companies using (id = app_company_id());

-- People, workspaces and subscriptions are visible only through the current company.
create or replace function app_user_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

alter table users enable row level security;
alter table users force row level security;
create policy visible_members on users using (
  id = app_user_id()
  or exists (select 1 from memberships m where m.user_id = users.id and m.company_id = app_company_id())
);

alter table workspaces enable row level security;
alter table workspaces force row level security;
create policy own_workspace on workspaces using (
  exists (select 1 from companies c where c.workspace_id = workspaces.id and c.id = app_company_id())
);

alter table subscriptions enable row level security;
alter table subscriptions force row level security;
create policy own_subscription on subscriptions using (
  exists (select 1 from companies c where c.subscription_id = subscriptions.id and c.id = app_company_id())
);

-- The app may read and add, never alter or remove, ledger and audit rows.
grant usage on schema public to axyon_app;
grant select on workspaces, subscriptions, companies, users to axyon_app;
grant select, insert, update on roles, role_permissions, masked_fields, memberships, accounts, period_locks to axyon_app;
grant select, insert on journal_entries, journal_lines, audit_log to axyon_app;
grant select, insert, update on activity_events to axyon_app;

commit;
