-- Axyon: clients, a catalogue of services, letterheads, brand control and accountant review.
--
-- Clients get an ID of the form CL-YY-NNNN: YY is the year they joined, NNNN restarts each year.
-- Every client has a KRA PIN; clients outside Kenya give their own tax number instead.
--
-- Brand control: only the company owner (the person who registered it), or one person the owner
-- appoints, can change the logo, colours, letterhead or document design. The API checks this, and
-- the database checks it again with triggers, so no other code path can get round it.

begin;

-- ------------------------------------------------------ owner and brand manager

alter table companies
  add column owner_user_id    uuid references users(id),
  add column brand_manager_id uuid references users(id);

-- Existing companies: the owner is whoever created the company, or failing that its first Owner.
update companies c set owner_user_id = coalesce(
  (select a.actor_id from audit_log a where a.company_id = c.id and a.action = 'company.created' order by a.id limit 1),
  (select m.user_id from memberships m join roles r on r.id = m.role_id
    where m.company_id = c.id and r.name = 'Owner' order by m.created_at limit 1)
);

grant update (brand_manager_id) on companies to axyon_app;

create or replace function guard_brand_manager() returns trigger
language plpgsql as $$
begin
  if current_user = 'axyon_app' and new.brand_manager_id is distinct from old.brand_manager_id
     and (app_user_id() is null or app_user_id() is distinct from old.owner_user_id) then
    raise exception 'Only the company owner can appoint the brand manager' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger companies_brand_manager before update on companies
  for each row execute function guard_brand_manager();

create or replace function assert_brand_keeper() returns trigger
language plpgsql as $$
declare
  allowed boolean;
begin
  if current_user <> 'axyon_app' then
    return coalesce(new, old);
  end if;
  select app_user_id() is not null and app_user_id() in (c.owner_user_id, c.brand_manager_id)
    into allowed
    from companies c where c.id = coalesce(new.company_id, old.company_id);
  if not coalesce(allowed, false) then
    raise exception 'Only the owner or the brand manager can change the company brand' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;

create trigger company_branding_keeper before insert or update or delete on company_branding
  for each row execute function assert_brand_keeper();

-- Which design documents use: Axyon's built-in design (logo and colours) or the uploaded letterhead.
alter table company_branding
  add column document_style text not null default 'axyon' check (document_style in ('axyon', 'letterhead'));

-- ------------------------------------------------------------------ clients

create table clients (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references companies(id),
  code                  text not null,
  joined_year           int  not null check (joined_year between 1990 and 2200),
  seq                   int  not null check (seq > 0),
  name                  text not null check (length(trim(name)) between 1 and 200),
  country               char(2) not null default 'KE' check (country ~ '^[A-Z]{2}$'),
  kra_pin               text check (kra_pin is null or kra_pin ~ '^[AP][0-9]{9}[A-Z]$'),
  tax_id                text check (tax_id is null or length(trim(tax_id)) between 1 and 50),
  email                 text check (email is null or length(email) <= 200),
  phone                 text check (phone is null or length(phone) <= 40),
  address               text check (address is null or length(address) <= 300),
  contact_name          text check (contact_name is null or length(contact_name) <= 120),
  payment_terms_days    int  not null default 30 check (payment_terms_days between 0 and 365),
  default_division      text check (default_division is null or length(default_division) <= 100),
  withholds_income_tax  boolean not null default false,
  withholds_vat         boolean not null default false,
  notes                 text check (notes is null or length(notes) <= 1000),
  archived_at           timestamptz,
  created_by            uuid not null references users(id),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (company_id, code),
  unique (company_id, joined_year, seq),
  unique (id, company_id),
  -- The ID always matches its year and number, e.g. CL-26-0001.
  check (code = 'CL-' || lpad((joined_year % 100)::text, 2, '0') || '-' || lpad(seq::text, 4, '0')),
  -- Kenyan clients need a KRA PIN; clients elsewhere need their own tax number.
  check ((country = 'KE' and kra_pin is not null) or (country <> 'KE' and tax_id is not null))
);
create unique index clients_kra_pin on clients (company_id, kra_pin) where kra_pin is not null;
create index clients_name on clients (company_id, lower(name));

-- ------------------------------------------------------- services catalogue

create table catalogue_items (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references companies(id),
  name             text not null check (length(trim(name)) between 1 and 200),
  description      text check (description is null or length(description) <= 500),
  unit             text check (unit is null or length(unit) <= 20),
  unit_price_minor bigint not null check (unit_price_minor >= 0),
  vat              text not null default 'standard' check (vat in ('standard', 'reduced', 'zero', 'exempt')),
  revenue_account  text not null default '4000' check (revenue_account ~ '^[0-9]{4}$'),
  division         text check (division is null or length(division) <= 100),
  active           boolean not null default true,
  created_by       uuid not null references users(id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index catalogue_items_company on catalogue_items (company_id, lower(name));

-- ---------------------------------------------------------------- letterheads

-- Each change makes a new version, so an issued invoice always shows the letterhead it went out on.
-- Images only (PNG or JPEG, checked by content in the API). A PDF is turned into an image in the
-- uploader's own browser, so the server never has to open a PDF.
create table letterheads (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  version      int  not null check (version > 0),
  first_image  bytea not null check (octet_length(first_image) <= 4194304),
  first_type   text  not null check (first_type in ('image/png', 'image/jpeg')),
  next_image   bytea check (next_image is null or octet_length(next_image) <= 4194304),
  next_type    text  check (next_type in ('image/png', 'image/jpeg')),
  source_name  text  check (source_name is null or length(source_name) <= 200),
  -- Writing area in millimetres from each edge of an A4 page: {"first": {...}, "next": {...}}.
  margins      jsonb not null,
  active       boolean not null default true,
  created_by   uuid not null references users(id),
  created_at   timestamptz not null default now(),
  unique (company_id, version),
  unique (id, company_id),
  check ((next_image is null) = (next_type is null))
);
create unique index letterheads_one_active on letterheads (company_id) where active;

create trigger letterheads_keeper before insert or update or delete on letterheads
  for each row execute function assert_brand_keeper();

-- ------------------------------------------------------------------ invoices

alter table invoices
  add column client_id      uuid,
  add column client_details jsonb,
  add column po_number      text check (po_number is null or length(po_number) <= 60),
  add column terms_days     int  check (terms_days is null or terms_days between 0 and 365),
  add column notes          text check (notes is null or length(notes) <= 1000),
  add column letterhead_id  uuid,
  add foreign key (client_id, company_id) references clients (id, company_id),
  add foreign key (letterhead_id, company_id) references letterheads (id, company_id);
create index invoices_client on invoices (company_id, client_id);

-- ------------------------------------------------------- accountant review

alter table journal_entries add column is_adjusting boolean not null default false;

create table account_reviews (
  company_id    uuid not null references companies(id),
  period_end    date not null,
  account_code  text not null,
  reviewed_by   uuid not null references users(id),
  reviewed_at   timestamptz not null default now(),
  note          text check (note is null or length(note) <= 500),
  primary key (company_id, period_end, account_code),
  foreign key (company_id, account_code) references accounts (company_id, code)
);

-- ---------------------------------------------------------- isolation & grants

do $$
declare
  t text;
begin
  foreach t in array array['clients', 'catalogue_items', 'letterheads', 'account_reviews'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

grant select, insert on clients to axyon_app;
grant update (name, country, kra_pin, tax_id, email, phone, address, contact_name, payment_terms_days,
              default_division, withholds_income_tax, withholds_vat, notes, archived_at, updated_at) on clients to axyon_app;
grant select, insert on catalogue_items to axyon_app;
grant update (name, description, unit, unit_price_minor, vat, revenue_account, division, active, updated_at) on catalogue_items to axyon_app;
grant select, insert on letterheads to axyon_app;
grant update (active) on letterheads to axyon_app;
grant select, insert, update, delete on account_reviews to axyon_app;

-- New permissions for existing companies' standard roles. New companies get them at sign-up.
insert into role_permissions (company_id, role_id, module, action)
select r.company_id, r.id, g.module, g.action
  from roles r
  join (values
    ('Owner', 'clients', 'view'), ('Owner', 'clients', 'create'), ('Owner', 'clients', 'edit'),
    ('Owner', 'clients', 'approve'), ('Owner', 'clients', 'export'), ('Owner', 'clients', 'delete'), ('Owner', 'clients', 'admin'),
    ('Owner', 'journals', 'view'), ('Owner', 'journals', 'create'), ('Owner', 'journals', 'edit'),
    ('Owner', 'journals', 'approve'), ('Owner', 'journals', 'export'), ('Owner', 'journals', 'delete'), ('Owner', 'journals', 'admin'),
    ('Accountant', 'clients', 'view'), ('Accountant', 'clients', 'create'), ('Accountant', 'clients', 'edit'),
    ('Accountant', 'journals', 'view'), ('Accountant', 'journals', 'create'),
    ('Accountant', 'reports', 'edit'),
    ('Viewer', 'clients', 'view')
  ) as g(role_name, module, action) on g.role_name = r.name
 where r.is_system
on conflict do nothing;

commit;
