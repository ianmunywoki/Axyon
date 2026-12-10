-- 0017: CRM. Leads, deals (opportunities) on a pipeline of stages, and the calls, meetings, notes
-- and follow-ups logged against them. A qualified lead becomes a client through the ordinary client
-- record (CL number, KRA PIN); a won deal can start an ordinary quote. Nothing here reaches the books.
--
-- Forward-safe: four new tables, a new system role ("Sales") and new grants on the standard roles.
-- No existing row is changed. Code from before this migration never names these tables.

begin;

-- ------------------------------------------------------------------ stages

-- Each company's pipeline. The six default stages are written by the API the first time a company
-- opens its pipeline; the owner (or anyone with crm admin) can rename, reorder, re-weight, add and
-- archive them. Exactly one live Won and one live Lost stage, so "won" and "lost" always mean one thing.
create table crm_stages (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  name         text not null check (length(trim(name)) between 1 and 60),
  position     int  not null check (position between 1 and 1000),
  -- The chance a deal at this stage is won, for the weighted total. Won is 100 and Lost 0, always.
  probability  int  not null check (probability between 0 and 100),
  outcome      text not null default 'open' check (outcome in ('open', 'won', 'lost')),
  archived_at  timestamptz,
  created_at   timestamptz not null default now(),
  unique (id, company_id),
  check (outcome = 'open' or (outcome = 'won' and probability = 100) or (outcome = 'lost' and probability = 0)),
  check (outcome = 'open' or archived_at is null)
);
create unique index crm_stages_name on crm_stages (company_id, lower(name)) where archived_at is null;
create unique index crm_stages_outcome on crm_stages (company_id, outcome) where outcome <> 'open';

-- ------------------------------------------------------------------- leads

create table crm_leads (
  id                   uuid primary key default gen_random_uuid(),
  company_id           uuid not null references companies(id),
  person_name          text check (person_name is null or length(trim(person_name)) between 1 and 120),
  company_name         text check (company_name is null or length(trim(company_name)) between 1 and 200),
  email                text check (email is null or (length(email) <= 200 and email = lower(email))),
  phone                text check (phone is null or length(phone) <= 40),
  -- The phone's digits only, last nine (0712 345 678 and +254 712 345 678 are one number), for the duplicate warning.
  phone_key            text check (phone_key is null or phone_key ~ '^[0-9]{6,9}$'),
  source               text not null check (source in ('referral', 'website', 'linkedin', 'event', 'other')),
  owner_id             uuid not null,
  status               text not null default 'new' check (status in ('new', 'contacted', 'qualified', 'disqualified')),
  disqualified_reason  text check (disqualified_reason is null or length(trim(disqualified_reason)) between 1 and 300),
  division             text check (division is null or length(trim(division)) between 1 and 100),
  notes                text check (notes is null or length(notes) <= 2000),
  -- Set once, when the lead becomes a client. The lead is kept, so where a client came from is never lost.
  client_id            uuid,
  converted_at         timestamptz,
  created_by           uuid not null references users(id),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (id, company_id),
  check (person_name is not null or company_name is not null),
  check ((status = 'disqualified') = (disqualified_reason is not null)),
  check ((client_id is null) = (converted_at is null)),
  check (client_id is null or status = 'qualified'),
  -- The owner is someone in this company (an active member when chosen: the API checks that).
  foreign key (company_id, owner_id) references memberships (company_id, user_id),
  foreign key (client_id, company_id) references clients (id, company_id)
);
create index crm_leads_email on crm_leads (company_id, email) where email is not null;
create index crm_leads_phone on crm_leads (company_id, phone_key) where phone_key is not null;
create unique index crm_leads_client on crm_leads (company_id, client_id) where client_id is not null;

-- ------------------------------------------------------------------- deals

create table crm_deals (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  title             text not null check (length(trim(title)) between 1 and 200),
  -- A deal belongs to a lead, an existing client, or both (a lead's deals gain its client when it converts).
  lead_id           uuid,
  client_id         uuid,
  value_minor       bigint not null check (value_minor between 0 and 1000000000000),
  expected_close    date,
  owner_id          uuid not null,
  division          text check (division is null or length(trim(division)) between 1 and 100),
  stage_id          uuid not null,
  lost_reason       text check (lost_reason is null or length(trim(lost_reason)) between 1 and 300),
  -- When the deal last reached Won or Lost; cleared if it is moved back to an open stage.
  closed_at         timestamptz,
  -- The quote a won deal started. One quote per deal.
  quote_id          uuid,
  notes             text check (notes is null or length(notes) <= 2000),
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (id, company_id),
  check (lead_id is not null or client_id is not null),
  foreign key (lead_id, company_id) references crm_leads (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (stage_id, company_id) references crm_stages (id, company_id),
  foreign key (quote_id, company_id) references quotes (id, company_id),
  foreign key (company_id, owner_id) references memberships (company_id, user_id)
);
create index crm_deals_stage on crm_deals (company_id, stage_id);
create unique index crm_deals_quote on crm_deals (company_id, quote_id) where quote_id is not null;

-- -------------------------------------------------------------- activities

create table crm_activities (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  kind        text not null check (kind in ('call', 'meeting', 'note', 'follow_up')),
  subject     text not null check (length(trim(subject)) between 1 and 200),
  notes       text check (notes is null or length(notes) <= 2000),
  due_date    date,
  done_at     timestamptz,
  lead_id     uuid,
  deal_id     uuid,
  owner_id    uuid not null,
  created_by  uuid not null references users(id),
  created_at  timestamptz not null default now(),
  -- On a lead or on a deal, never both and never neither.
  check (num_nonnulls(lead_id, deal_id) = 1),
  foreign key (lead_id, company_id) references crm_leads (id, company_id),
  foreign key (deal_id, company_id) references crm_deals (id, company_id),
  foreign key (company_id, owner_id) references memberships (company_id, user_id)
);
create index crm_activities_due on crm_activities (company_id, due_date) where done_at is null and due_date is not null;

-- ---------------------------------------------------------------- isolation

do $$
declare
  t text;
begin
  foreach t in array array['crm_stages', 'crm_leads', 'crm_deals', 'crm_activities'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

-- The app adds and changes; it never removes. Stages are archived, leads disqualified, deals lost.
grant select, insert on crm_stages, crm_leads, crm_deals, crm_activities to axyon_app;
grant update (name, position, probability, archived_at) on crm_stages to axyon_app;
grant update (person_name, company_name, email, phone, phone_key, source, owner_id, status, disqualified_reason, division, notes,
              client_id, converted_at, updated_at) on crm_leads to axyon_app;
grant update (title, client_id, value_minor, expected_close, owner_id, division, stage_id, lost_reason, closed_at, quote_id, notes,
              updated_at) on crm_deals to axyon_app;
grant update (done_at) on crm_activities to axyon_app;

-- ----------------------------------------------------- permissions and roles

-- For every company already here: crm on the standard roles (Owner everything, Accountant and Viewer
-- view), and the new system role "Sales" (crm view, create and edit; clients view and create). New
-- companies get the same at sign-up (SYSTEM_ROLES in the API). A company that already has its own
-- role called "Sales" keeps it unchanged and gets no system Sales role.
--
-- FORCE ROW LEVEL SECURITY holds the tables' owner to the policies, under which it sees no company
-- (see 0010). So the owner is let past the policy of `companies` only, to list them, and held to it
-- again before the block ends; the roles and grants are then written company by company, each under
-- its own company's policy. ALTER TABLE keeps `companies` locked until this transaction ends, and a
-- failure rolls everything back, FORCE included.
do $$
declare
  c uuid;
  ids uuid[];
begin
  alter table companies no force row level security;
  perform set_config('row_security', 'off', true);
  select coalesce(array_agg(id), '{}') into ids from companies;
  perform set_config('row_security', 'on', true);
  alter table companies force row level security;

  foreach c in array ids loop
    perform set_config('app.company_id', c::text, true);
    insert into roles (company_id, name, is_system)
    select c, 'Sales', true
     where not exists (select 1 from roles r where r.company_id = c and r.name = 'Sales');
    insert into role_permissions (company_id, role_id, module, action)
    select r.company_id, r.id, g.module, g.action
      from roles r
      join (values
        ('Owner', 'crm', 'view'), ('Owner', 'crm', 'create'), ('Owner', 'crm', 'edit'), ('Owner', 'crm', 'approve'),
        ('Owner', 'crm', 'export'), ('Owner', 'crm', 'delete'), ('Owner', 'crm', 'admin'),
        ('Accountant', 'crm', 'view'),
        ('Viewer', 'crm', 'view'),
        ('Sales', 'crm', 'view'), ('Sales', 'crm', 'create'), ('Sales', 'crm', 'edit'),
        ('Sales', 'clients', 'view'), ('Sales', 'clients', 'create')
      ) as g(role_name, module, action) on g.role_name = r.name
     where r.is_system and r.company_id = c
    on conflict do nothing;
  end loop;
  perform set_config('app.company_id', '', true);
end $$;

commit;
