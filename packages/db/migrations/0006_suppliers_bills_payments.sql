-- 0006: money out (suppliers, bills, paying bills) and money in online (Paystack, M-Pesa).

-- --------------------------------------------------------------- suppliers

create table suppliers (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references companies(id),
  code                  text not null,
  joined_year           int  not null check (joined_year between 1990 and 2200),
  seq                   int  not null check (seq > 0),
  name                  text not null check (length(trim(name)) between 1 and 200),
  country               char(2) not null default 'KE' check (country ~ '^[A-Z]{2}$'),
  -- Optional: a supplier without a PIN can still be paid, but its bills are flagged (expense may be disallowed).
  kra_pin               text check (kra_pin is null or kra_pin ~ '^[AP][0-9]{9}[A-Z]$'),
  tax_id                text check (tax_id is null or length(trim(tax_id)) between 1 and 50),
  email                 text check (email is null or length(email) <= 200),
  phone                 text check (phone is null or length(phone) <= 40),
  contact_name          text check (contact_name is null or length(contact_name) <= 120),
  -- Kenyan residence decides the withholding rate; the category decides whether tax is withheld at all.
  resident              boolean not null default true,
  wht_category          text not null default 'none' check (wht_category in ('none', 'professional', 'management', 'training')),
  default_account       text check (default_account is null or default_account ~ '^[0-9]{4}$'),
  payment_terms_days    int  not null default 30 check (payment_terms_days between 0 and 365),
  notes                 text check (notes is null or length(notes) <= 1000),
  archived_at           timestamptz,
  created_by            uuid not null references users(id),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (company_id, code),
  unique (company_id, joined_year, seq),
  unique (id, company_id),
  check (code = 'SUP-' || lpad((joined_year % 100)::text, 2, '0') || '-' || lpad(seq::text, 4, '0'))
);
-- One supplier per KRA PIN in a company, so the same supplier can't be set up twice under two names.
create unique index suppliers_kra_pin on suppliers (company_id, kra_pin) where kra_pin is not null;

-- ------------------------------------------------------------------- bills

create table bills (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references companies(id),
  number                text not null check (number ~ '^BILL-[0-9]{4}-[0-9]{4,}$'),
  supplier_id           uuid not null,
  supplier_details      jsonb not null,
  -- The supplier's own invoice number. The same one twice from the same supplier is refused (double entry, or a repeat claim).
  supplier_reference    text check (supplier_reference is null or length(trim(supplier_reference)) between 1 and 80),
  etims_invoice_number  text check (etims_invoice_number is null or length(trim(etims_invoice_number)) between 4 and 80),
  etims_exclusion       text check (etims_exclusion is null or length(trim(etims_exclusion)) between 3 and 300),
  bill_date             date not null,
  due_date              date not null check (due_date >= bill_date),
  lines                 jsonb not null check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) between 1 and 100),
  net_minor             bigint not null check (net_minor > 0),
  vat_minor             bigint not null check (vat_minor >= 0),
  gross_minor           bigint not null check (gross_minor = net_minor + vat_minor),
  vat_claimed           boolean not null,
  wht_category          text not null check (wht_category in ('none', 'professional', 'management', 'training')),
  wht_minor             bigint not null default 0 check (wht_minor >= 0 and wht_minor < gross_minor),
  flags                 jsonb not null default '[]'::jsonb,
  notes                 text check (notes is null or length(notes) <= 1000),
  status                text not null default 'unpaid' check (status in ('unpaid', 'paid')),
  journal_entry_id      uuid not null,
  created_by            uuid not null references users(id),
  created_at            timestamptz not null default now(),
  unique (company_id, number),
  unique (id, company_id),
  foreign key (supplier_id, company_id) references suppliers (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
-- The supplier's invoice number, compared without spaces, dashes or case: "INV-0042" and "inv 0042" are one bill.
create unique index bills_supplier_reference on bills (company_id, supplier_id, upper(regexp_replace(supplier_reference, '[^A-Za-z0-9]', '', 'g')))
  where supplier_reference is not null;
create index bills_open on bills (company_id, due_date) where status = 'unpaid';

create table bill_payments (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references companies(id),
  bill_id               uuid not null,
  payment_date          date not null,
  channel               text not null check (channel in ('bank', 'mpesa')),
  reference             text check (reference is null or length(trim(reference)) between 1 and 80),
  amount_minor          bigint not null check (amount_minor > 0),
  wht_minor             bigint not null default 0 check (wht_minor >= 0),
  journal_entry_id      uuid not null,
  created_by            uuid not null references users(id),
  created_at            timestamptz not null default now(),
  -- A bill is paid once, in full; withholding tax goes to KRA, the rest to the supplier.
  unique (company_id, bill_id),
  foreign key (bill_id, company_id) references bills (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create unique index bill_payments_reference on bill_payments (company_id, channel, reference) where reference is not null;

-- ---------------------------------------------------------- isolation

do $$
declare
  t text;
begin
  foreach t in array array['suppliers', 'bills', 'bill_payments'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

grant select, insert on suppliers, bills, bill_payments to axyon_app;
grant update (name, country, kra_pin, tax_id, email, phone, contact_name, resident, wht_category, default_account,
              payment_terms_days, notes, archived_at, updated_at) on suppliers to axyon_app;
grant update (status) on bills to axyon_app;

-- New permissions for existing companies' standard roles. New companies get them at sign-up.
-- Paying a bill ("approve") stays with the owner unless the owner gives it to a role.
insert into role_permissions (company_id, role_id, module, action)
select r.company_id, r.id, g.module, g.action
  from roles r
  join (values
    ('Owner', 'bills', 'view'), ('Owner', 'bills', 'create'), ('Owner', 'bills', 'edit'),
    ('Owner', 'bills', 'approve'), ('Owner', 'bills', 'export'), ('Owner', 'bills', 'delete'), ('Owner', 'bills', 'admin'),
    ('Accountant', 'bills', 'view'), ('Accountant', 'bills', 'create'), ('Accountant', 'bills', 'edit'), ('Accountant', 'bills', 'export'),
    ('Viewer', 'bills', 'view')
  ) as g(role_name, module, action) on g.role_name = r.name
 where not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = g.module and p.action = g.action);

-- ============================================================ money in online

-- How a company takes payments online. Owner only. Secrets are sealed (AES-GCM, bound to the
-- company) before they reach the database and are never sent back to a browser.
create table payment_settings (
  company_id               uuid primary key references companies(id),
  -- Webhook address id: random, so the URL reveals nothing about the company.
  hook_id                  text not null unique check (hook_id ~ '^[A-Za-z0-9_-]{24,64}$'),
  paystack_enabled         boolean not null default false,
  paystack_public_key      text check (paystack_public_key is null or paystack_public_key ~ '^pk_(test|live)_[A-Za-z0-9]{10,100}$'),
  paystack_secret_sealed   text,
  paystack_secret_last4    text check (paystack_secret_last4 is null or length(paystack_secret_last4) = 4),
  paystack_signing_sealed  text,
  -- Test or live, from each key. Both must agree; a public key alone can't switch the mode.
  paystack_live            boolean not null default false,
  paystack_secret_live     boolean not null default false,
  mpesa_enabled            boolean not null default false,
  mpesa_live               boolean not null default false,
  mpesa_type               text not null default 'paybill' check (mpesa_type in ('paybill', 'till')),
  mpesa_shortcode          text check (mpesa_shortcode is null or mpesa_shortcode ~ '^[0-9]{5,7}$'),
  mpesa_till               text check (mpesa_till is null or mpesa_till ~ '^[0-9]{5,7}$'),
  mpesa_key_sealed         text,
  mpesa_secret_sealed      text,
  mpesa_passkey_sealed     text,
  mpesa_key_last4          text check (mpesa_key_last4 is null or length(mpesa_key_last4) = 4),
  updated_by               uuid references users(id),
  updated_at               timestamptz not null default now(),
  check (not paystack_enabled or (paystack_public_key is not null and paystack_secret_sealed is not null)),
  check (not paystack_enabled or paystack_live = paystack_secret_live),
  check (not mpesa_enabled or (mpesa_shortcode is not null and mpesa_key_sealed is not null and mpesa_secret_sealed is not null and mpesa_passkey_sealed is not null)),
  check (mpesa_type = 'paybill' or mpesa_till is not null)
);

create or replace function assert_payment_owner() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return coalesce(new, old);
  end if;
  if not exists (select 1 from companies c where c.id = coalesce(new.company_id, old.company_id) and c.owner_user_id = app_user_id()) then
    raise exception 'Only the company owner can change how clients pay online' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;

create trigger payment_settings_owner before insert or update or delete on payment_settings
  for each row execute function assert_payment_owner();

-- One try by a client to pay an invoice online.
create table payment_attempts (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies(id),
  invoice_id          uuid not null,
  provider            text not null check (provider in ('paystack', 'mpesa')),
  -- Our reference, sent to the provider (Paystack reference; M-Pesa account reference is the invoice).
  reference           text not null check (reference ~ '^[A-Za-z0-9_-]{8,64}$'),
  amount_minor        bigint not null check (amount_minor > 0),
  status              text not null default 'created' check (status in ('created', 'pending', 'succeeded', 'failed', 'expired', 'needs_review')),
  checkout_id         text check (checkout_id is null or length(checkout_id) <= 100),
  -- M-Pesa: the callback address carries a one-off token; only its hash is kept.
  callback_hash       bytea unique,
  phone_masked        text check (phone_masked is null or length(phone_masked) <= 20),
  phone_key           bytea,
  provider_reference  text check (provider_reference is null or length(provider_reference) <= 100),
  detail              jsonb not null default '{}'::jsonb,
  receipt_id          uuid,
  queries             int not null default 0,
  last_query_at       timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (company_id, provider, reference),
  foreign key (invoice_id, company_id) references invoices (id, company_id)
);
-- At most one M-Pesa prompt waiting per invoice.
create unique index payment_attempts_one_mpesa on payment_attempts (company_id, invoice_id) where provider = 'mpesa' and status in ('created', 'pending');
create index payment_attempts_phone on payment_attempts (phone_key, created_at) where phone_key is not null;
-- A payment code typed in by hand is checked against codes already received online.
create index payment_attempts_provider_reference on payment_attempts (company_id, upper(provider_reference)) where provider_reference is not null;

-- Webhooks as they arrived, before anything is done with them: evidence, and safe to process twice.
create table payment_events (
  id            bigint generated always as identity primary key,
  company_id    uuid not null references companies(id),
  provider      text not null check (provider in ('paystack', 'mpesa')),
  event_key     text not null check (length(event_key) <= 200),
  body          jsonb not null,
  received_at   timestamptz not null default now(),
  processed_at  timestamptz,
  outcome       text check (outcome is null or length(outcome) <= 200),
  unique (company_id, provider, event_key)
);

-- Money a client paid beyond what an invoice still owed (paid twice, or paid after a credit note).
-- Held for the client until it is applied to another invoice or refunded.
create table client_credits (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  client_id         uuid,
  invoice_id        uuid not null,
  channel           text not null check (channel in ('bank', 'mpesa', 'paystack')),
  reference         text,
  amount_minor      bigint not null check (amount_minor > 0),
  journal_entry_id  uuid not null,
  created_at        timestamptz not null default now(),
  foreign key (invoice_id, company_id) references invoices (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create unique index client_credits_reference on client_credits (company_id, channel, reference) where reference is not null;

do $$
declare
  t text;
begin
  foreach t in array array['payment_settings', 'payment_attempts', 'payment_events', 'client_credits'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

grant select, insert, update, delete on payment_settings to axyon_app;
grant select, insert on payment_attempts, payment_events, client_credits to axyon_app;
grant update (status, checkout_id, provider_reference, detail, receipt_id, queries, last_query_at, updated_at) on payment_attempts to axyon_app;
grant update (processed_at, outcome) on payment_events to axyon_app;

-- ------------------------------------------- finding the company for a webhook

-- With FORCE row-level security the functions below see a row only through these narrow policies,
-- which open while the function has set the matching key, and close again before it returns. They
-- apply only to the role that owns the functions, so no other role can open them by setting the key.
create policy by_hook on payment_settings for select to current_user
  using (hook_id = nullif(current_setting('app.hook_id', true), ''));
create policy by_callback on payment_attempts for select to current_user
  using (callback_hash = decode(nullif(current_setting('app.callback_hash', true), ''), 'hex'));

/** Paystack webhook: the company whose hook id is in the address. The signature is checked after. */
create or replace function payment_hook_company(p_hook text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c uuid;
begin
  if p_hook !~ '^[A-Za-z0-9_-]{24,64}$' then
    return null;
  end if;
  perform set_config('app.hook_id', p_hook, true);
  select company_id into c from payment_settings where hook_id = p_hook;
  perform set_config('app.hook_id', '', true);
  return c;
end $$;

/** M-Pesa callback: the attempt whose one-off token hash is in the address. */
create or replace function payment_callback_attempt(p_hash bytea) returns table (company_id uuid, attempt_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c uuid;
  a uuid;
begin
  perform set_config('app.callback_hash', encode(p_hash, 'hex'), true);
  select x.company_id, x.id into c, a from payment_attempts x where x.callback_hash = p_hash and x.provider = 'mpesa';
  perform set_config('app.callback_hash', '', true);
  if a is null then
    return;
  end if;
  return query select c, a;
end $$;

/** A client link: which company and document it opens, if it is live. */
create or replace function public_link_target(p_hash bytea) returns table (company_id uuid, doc_type text, doc_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  l document_links;
begin
  l := link_for(p_hash);
  perform set_config('app.company_id', '', true);
  if l.id is null then
    return;
  end if;
  return query select l.company_id, l.doc_type, l.doc_id;
end $$;

/**
 * M-Pesa prompts to one phone number in the last hour and day, across every company, so no client
 * link can be used to flood someone's phone. Only the counts come back, never which companies.
 */
create policy by_phone on payment_attempts for select to current_user
  using (phone_key = decode(nullif(current_setting('app.phone_key', true), ''), 'hex'));

create or replace function payment_phone_recent(p_key bytea, p_now timestamptz) returns table (hour int, day int)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  h int;
  d int;
begin
  perform set_config('app.phone_key', encode(p_key, 'hex'), true);
  select count(*) filter (where x.created_at > p_now - interval '1 hour')::int, count(*)::int into h, d
    from payment_attempts x where x.phone_key = p_key and x.created_at > p_now - interval '1 day';
  perform set_config('app.phone_key', '', true);
  return query select h, d;
end $$;

revoke all on function payment_hook_company(text), payment_callback_attempt(bytea), public_link_target(bytea), payment_phone_recent(bytea, timestamptz) from public;
grant execute on function payment_hook_company(text), payment_callback_attempt(bytea), public_link_target(bytea) to axyon_public;
grant execute on function payment_phone_recent(bytea, timestamptz) to axyon_app;

-- The link and invitation lookups from 0005 get the same limit: only the owning role.
alter policy by_token on document_links to current_user;
alter policy by_token on invitations to current_user;
