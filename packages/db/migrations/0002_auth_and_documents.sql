-- Axyon: sign-in, sessions and the first business documents (invoices and receipts).
--
-- Three database roles keep duties apart. The API connects as one login role that is a member of
-- all three and switches with `set local role` per transaction:
--   axyon_auth         sign-in and sessions only. The only role that can read password hashes.
--   axyon_provisioner  creates a new workspace, subscription and company at sign-up.
--   axyon_app          everything a signed-in person does, always inside one company (RLS).
-- Tenant code running as axyon_app can never read credentials or sessions.

begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'axyon_auth') then
    create role axyon_auth nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'axyon_provisioner') then
    create role axyon_provisioner nologin;
  end if;
end $$;

-- ------------------------------------------------------------- credentials

create table user_credentials (
  user_id          uuid primary key references users(id),
  password_hash    text not null,
  -- TOTP secret, sealed with AES-256-GCM using a key the database never sees.
  totp_secret      text,
  totp_enabled     boolean not null default false,
  totp_last_step   bigint,                       -- blocks reuse of a code already accepted
  failed_attempts  int not null default 0,
  locked_until     timestamptz,
  password_set_at  timestamptz not null default now(),
  check (not totp_enabled or totp_secret is not null)
);

create table sessions (
  id            uuid primary key default gen_random_uuid(),
  token_hash    bytea not null unique,             -- SHA-256 of the token; the token itself is never stored
  user_id       uuid not null references users(id),
  mfa_passed    boolean not null default false,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  ip            text,
  user_agent    text
);
create index sessions_user on sessions (user_id) where revoked_at is null;

alter table user_credentials enable row level security;
alter table user_credentials force row level security;
create policy auth_only on user_credentials to axyon_auth using (true) with check (true);

alter table sessions enable row level security;
alter table sessions force row level security;
create policy auth_only on sessions to axyon_auth using (true) with check (true);

-- Sign-in looks a person up by email before any company is chosen.
create policy auth_lookup on users for select to axyon_auth using (true);
create policy auth_memberships on memberships for select to axyon_auth using (true);
create policy auth_companies on companies for select to axyon_auth using (true);

grant usage on schema public to axyon_auth, axyon_provisioner;
grant select on users, memberships, companies to axyon_auth;
grant select, insert, update on user_credentials, sessions to axyon_auth;

-- ------------------------------------------------------------ provisioning

create policy provision on workspaces for all to axyon_provisioner using (true) with check (true);
create policy provision on subscriptions for all to axyon_provisioner using (true) with check (true);
create policy provision on companies for all to axyon_provisioner using (true) with check (true);
create policy provision on users for all to axyon_provisioner using (true) with check (true);
create policy provision on user_credentials for insert to axyon_provisioner with check (true);

grant select, insert on workspaces, subscriptions, companies, users to axyon_provisioner;
grant insert on user_credentials to axyon_provisioner;
-- Inside the new company (app.company_id set) the company_isolation policies apply as usual.
grant select, insert on roles, role_permissions, memberships, accounts, audit_log to axyon_provisioner;

-- ------------------------------------------------------- business documents

create table invoices (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  number            text not null,
  issue_date        date not null,
  due_date          date not null,
  client            text not null check (length(trim(client)) > 0),
  currency          char(3) not null default 'KES',
  lines             jsonb not null,
  net_minor         bigint not null check (net_minor >= 0),
  vat_minor         bigint not null check (vat_minor >= 0),
  gross_minor       bigint not null check (gross_minor = net_minor + vat_minor),
  status            text not null default 'issued' check (status in ('issued', 'part_paid', 'paid', 'void')),
  journal_entry_id  uuid not null,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  unique (company_id, number),
  unique (id, company_id),
  check (due_date >= issue_date),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);

create table receipts (
  id                        uuid primary key default gen_random_uuid(),
  company_id                uuid not null references companies(id),
  invoice_id                uuid not null,
  receipt_date              date not null,
  channel                   text not null check (channel in ('bank', 'mpesa', 'paystack')),
  -- M-Pesa code, bank reference or Paystack reference. Unique per channel, so one payment is never recorded twice.
  reference                 text,
  amount_minor              bigint not null check (amount_minor > 0),
  withheld_income_tax_minor bigint not null default 0 check (withheld_income_tax_minor >= 0),
  withheld_vat_minor        bigint not null default 0 check (withheld_vat_minor >= 0),
  match_kind                text not null,
  journal_entry_id          uuid not null,
  created_by                uuid not null references users(id),
  created_at                timestamptz not null default now(),
  foreign key (invoice_id, company_id) references invoices (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create unique index receipts_reference on receipts (company_id, channel, reference) where reference is not null;
create index receipts_invoice on receipts (company_id, invoice_id);

do $$
declare
  t text;
begin
  foreach t in array array['invoices', 'receipts'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

-- Documents are kept; only an invoice's payment status moves.
grant select, insert on invoices, receipts to axyon_app;
grant update (status) on invoices to axyon_app;

commit;
