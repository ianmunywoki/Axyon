-- Axyon: company settings. Each company's look (logo, brand colours, button colour, background,
-- pattern, document footer) and its contact and tax details.

begin;

create table company_branding (
  company_id       uuid primary key references companies(id),
  primary_color    text not null default '#2D4BD8' check (primary_color ~ '^#[0-9A-F]{6}$'),
  secondary_color  text not null default '#2D4BD8' check (secondary_color ~ '^#[0-9A-F]{6}$'),
  ink_color        text not null default '#0A0A0C' check (ink_color ~ '^#[0-9A-F]{6}$'),
  neutral_color    text not null default '#E7E3DA' check (neutral_color ~ '^#[0-9A-F]{6}$'),
  -- Which brand colour buttons and links use. Axyon deepens it if it is too light to read.
  action_source    text not null default 'secondary' check (action_source in ('primary', 'secondary', 'ink')),
  warmth           int not null default 30 check (warmth between 0 and 100),
  pattern          text not null default 'none' check (pattern in ('none', 'dots')),
  document_footer  text check (document_footer is null or length(document_footer) <= 200),
  -- Raster images only (PNG, JPEG, WebP), checked by content in the API. SVG is refused: it can carry script.
  logo             bytea check (logo is null or octet_length(logo) <= 524288),
  logo_type        text check (logo_type in ('image/png', 'image/jpeg', 'image/webp')),
  logo_updated_at  timestamptz,
  updated_at       timestamptz not null default now(),
  updated_by       uuid references users(id),
  check ((logo is null) = (logo_type is null))
);

alter table company_branding enable row level security;
alter table company_branding force row level security;
create policy company_isolation on company_branding
  using (company_id = app_company_id()) with check (company_id = app_company_id());

grant select, insert, update on company_branding to axyon_app;

alter table companies
  add column trading_name   text check (trading_name is null or length(trading_name) <= 200),
  add column vat_registered boolean not null default false,
  add column address        text check (address is null or length(address) <= 300),
  add column phone          text check (phone is null or length(phone) <= 40),
  add column email          text check (email is null or length(email) <= 200),
  add column website        text check (website is null or length(website) <= 200);

-- A company can edit its own details (row-level security keeps it to its own row), but never
-- its workspace, subscription, reporting framework or eTIMS switch from here.
grant update (legal_name, trading_name, kra_pin, vat_registered, address, phone, email, website) on companies to axyon_app;

commit;
