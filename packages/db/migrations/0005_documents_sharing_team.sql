-- Axyon: quotes, credit notes, sharing documents with clients, withholding certificates, team
-- invitations and a brand background image.
--
-- Clients open a shared document without signing in. They never get table access: a separate
-- role, axyon_public, can only call a few SECURITY DEFINER functions that look up one link by the
-- hash of its token and return exactly what the client may see.

begin;

-- ---------------------------------------------------------- brand background

alter table company_branding drop constraint company_branding_pattern_check;
alter table company_branding add constraint company_branding_pattern_check check (pattern in ('none', 'dots', 'image'));
alter table company_branding
  add column pattern_strength      int not null default 22 check (pattern_strength between 5 and 60),
  -- Re-drawn as a JPEG in the browser before upload, so no metadata or hidden data reaches the server.
  add column background            bytea check (background is null or octet_length(background) <= 2097152),
  add column background_type       text check (background_type is null or background_type = 'image/jpeg'),
  add column background_updated_at timestamptz,
  add constraint company_branding_image_needs_background check (pattern <> 'image' or background is not null);

-- ------------------------------------------------------------- invoices

alter table invoices drop constraint invoices_status_check;
alter table invoices add constraint invoices_status_check check (status in ('issued', 'part_paid', 'paid', 'credited', 'void'));
alter table invoices
  -- Total of credit notes against the invoice: what is owed is gross less payments less credits.
  add column credited_minor bigint not null default 0,
  add column quote_id       uuid,
  add constraint invoices_credited_check check (credited_minor >= 0 and credited_minor <= gross_minor);
grant update (credited_minor) on invoices to axyon_app;

alter table journal_entries drop constraint journal_entries_source_type_check;
alter table journal_entries add constraint journal_entries_source_type_check check (source_type in
  ('invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal', 'credit_note'));

alter table receipts add constraint receipts_id_company_key unique (id, company_id);

-- ----------------------------------------------------------------- quotes

create table quotes (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  number          text not null,
  issue_date      date not null,
  expiry_date     date not null,
  client_id       uuid not null,
  client_details  jsonb not null,
  issuer_details  jsonb not null,
  po_number       text check (po_number is null or length(po_number) <= 60),
  notes           text check (notes is null or length(notes) <= 1000),
  lines           jsonb not null,
  net_minor       bigint not null check (net_minor >= 0),
  vat_minor       bigint not null check (vat_minor >= 0),
  gross_minor     bigint not null check (gross_minor = net_minor + vat_minor),
  status          text not null default 'open' check (status in ('open', 'accepted', 'declined', 'converted')),
  responded_at    timestamptz,
  responded_name  text check (responded_name is null or length(responded_name) between 1 and 120),
  responded_via   text check (responded_via is null or responded_via in ('client', 'staff')),
  invoice_id      uuid,
  letterhead_id   uuid,
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  unique (company_id, number),
  unique (id, company_id),
  check (expiry_date >= issue_date),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (letterhead_id, company_id) references letterheads (id, company_id),
  foreign key (invoice_id, company_id) references invoices (id, company_id)
);
alter table invoices add foreign key (quote_id, company_id) references quotes (id, company_id);

-- ----------------------------------------------------------- credit notes

create table credit_notes (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references companies(id),
  number           text not null,
  issue_date       date not null,
  invoice_id       uuid not null,
  client_details   jsonb not null,
  issuer_details   jsonb not null,
  reason           text not null check (length(trim(reason)) between 3 and 500),
  lines            jsonb not null,
  net_minor        bigint not null check (net_minor >= 0),
  vat_minor        bigint not null check (vat_minor >= 0),
  gross_minor      bigint not null check (gross_minor > 0 and gross_minor = net_minor + vat_minor),
  journal_entry_id uuid not null,
  letterhead_id    uuid,
  created_by       uuid not null references users(id),
  created_at       timestamptz not null default now(),
  unique (company_id, number),
  unique (id, company_id),
  foreign key (invoice_id, company_id) references invoices (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  foreign key (letterhead_id, company_id) references letterheads (id, company_id)
);

-- ------------------------------------------------- timeline and sharing

create table document_events (
  id          bigint generated always as identity primary key,
  company_id  uuid not null references companies(id),
  doc_type    text not null check (doc_type in ('invoice', 'quote', 'credit_note')),
  doc_id      uuid not null,
  kind        text not null check (kind in ('issued', 'shared', 'viewed', 'accepted', 'declined', 'converted', 'credited', 'paid', 'part_paid', 'link_revoked')),
  channel     text check (channel is null or channel in ('email', 'whatsapp', 'link')),
  detail      jsonb not null default '{}'::jsonb,
  actor_id    uuid references users(id),
  at          timestamptz not null default now()
);
create index document_events_doc on document_events (company_id, doc_type, doc_id, at);

-- A client link: found by the SHA-256 of its token. The token itself is kept only sealed with the
-- server key (AES-256-GCM), so the team can copy the same link again without it being readable here.
create table document_links (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references companies(id),
  doc_type         text not null check (doc_type in ('invoice', 'quote', 'credit_note')),
  doc_id           uuid not null,
  token_hash       bytea not null unique check (octet_length(token_hash) = 32),
  token_sealed     text not null check (length(token_sealed) <= 200),
  created_by       uuid not null references users(id),
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  revoked_at       timestamptz,
  first_viewed_at  timestamptz,
  last_viewed_at   timestamptz,
  view_count       int not null default 0
);
create unique index document_links_one_live on document_links (company_id, doc_type, doc_id) where revoked_at is null;

-- ------------------------------------------------- withholding certificates

create table wht_certificates (
  company_id          uuid not null references companies(id),
  receipt_id          uuid not null,
  certificate_number  text not null check (length(trim(certificate_number)) between 3 and 60),
  certificate_date    date not null,
  amount_minor        bigint not null check (amount_minor > 0),
  journal_entry_id    uuid not null,
  recorded_by         uuid not null references users(id),
  recorded_at         timestamptz not null default now(),
  primary key (company_id, receipt_id),
  unique (company_id, certificate_number),
  foreign key (receipt_id, company_id) references receipts (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);

-- ------------------------------------------------------------ invitations

create table invitations (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  email             text not null check (email = lower(email) and length(email) between 3 and 200),
  role_id           uuid not null,
  token_hash        bytea not null unique check (octet_length(token_hash) = 32),
  invited_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  expires_at        timestamptz not null,
  accepted_at       timestamptz,
  accepted_user_id  uuid references users(id),
  revoked_at        timestamptz,
  foreign key (role_id, company_id) references roles (id, company_id)
);
create unique index invitations_one_pending on invitations (company_id, email) where accepted_at is null and revoked_at is null;

-- ---------------------------------------------------------- isolation

do $$
declare
  t text;
begin
  foreach t in array array['quotes', 'credit_notes', 'document_events', 'document_links', 'wht_certificates', 'invitations'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

grant select, insert on quotes, credit_notes, document_events, document_links, wht_certificates, invitations to axyon_app;
grant update (status, responded_at, responded_name, responded_via, invoice_id) on quotes to axyon_app;
grant update (revoked_at) on document_links, invitations to axyon_app;
-- Joining a company from an invitation happens inside that company, as the provisioner.
grant select on invitations, roles to axyon_provisioner;
grant update (accepted_at, accepted_user_id) on invitations to axyon_provisioner;

-- Links and invitations are found by token hash only inside the functions below: these policies
-- open exactly one row, and only while the function has set the hash it was given.
create policy by_token on document_links for select
  using (token_hash = decode(nullif(current_setting('app.token_hash', true), ''), 'hex'));
create policy by_token on invitations for select
  using (token_hash = decode(nullif(current_setting('app.token_hash', true), ''), 'hex'));

-- ----------------------------------------------- what a client can see

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'axyon_public') then
    create role axyon_public nologin;
  end if;
end $$;
grant usage on schema public to axyon_public;

/** Find a live link by its token hash and switch to its company. Null if unknown, revoked or expired. */
create or replace function link_for(p_hash bytea) returns document_links
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  l document_links;
begin
  perform set_config('app.token_hash', encode(p_hash, 'hex'), true);
  select * into l from document_links where token_hash = p_hash and revoked_at is null and expires_at > now();
  perform set_config('app.token_hash', '', true);
  if l.id is null then
    return null;
  end if;
  perform set_config('app.company_id', l.company_id::text, true);
  return l;
end $$;

/** Lines as the client sees them: what was sold and for how much, never how it was booked (accounts, divisions). */
create or replace function public_lines(p_lines jsonb) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
           'description', e->'description', 'quantity', e->'quantity', 'rate', e->'rate', 'net', e->'net', 'vat', e->'vat'))), '[]'::jsonb)
    from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) e
$$;

/** The shared document as the client sees it, and record the view. Every read names the link's company. */
create or replace function public_document(p_hash bytea, p_count_view boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  l document_links;
  doc jsonb;
  lh uuid;
begin
  l := link_for(p_hash);
  if l.id is null then
    return null;
  end if;
  if l.doc_type = 'invoice' then
    select jsonb_build_object(
             'type', 'invoice', 'number', i.number, 'issueDate', i.issue_date, 'dueDate', i.due_date, 'termsDays', i.terms_days,
             'poNumber', i.po_number, 'client', i.client_details - 'id' - 'withholdsIncomeTax' - 'withholdsVat', 'issuer', i.issuer_details, 'lines', public_lines(i.lines),
             'net', i.net_minor, 'vat', i.vat_minor, 'gross', i.gross_minor, 'credited', i.credited_minor, 'notes', i.notes, 'status', i.status,
             'paid', coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id and r.company_id = l.company_id), 0)),
           i.letterhead_id
      into doc, lh from invoices i where i.id = l.doc_id and i.company_id = l.company_id;
  elsif l.doc_type = 'quote' then
    select jsonb_build_object(
             'type', 'quote', 'number', q.number, 'issueDate', q.issue_date, 'dueDate', q.expiry_date, 'expiryDate', q.expiry_date,
             'poNumber', q.po_number, 'client', q.client_details - 'id' - 'withholdsIncomeTax' - 'withholdsVat', 'issuer', q.issuer_details, 'lines', public_lines(q.lines),
             'net', q.net_minor, 'vat', q.vat_minor, 'gross', q.gross_minor, 'notes', q.notes, 'status', q.status,
             'respondedAt', q.responded_at, 'respondedName', q.responded_name),
           q.letterhead_id
      into doc, lh from quotes q where q.id = l.doc_id and q.company_id = l.company_id;
  else
    select jsonb_build_object(
             'type', 'credit_note', 'number', c.number, 'issueDate', c.issue_date, 'dueDate', c.issue_date, 'reason', c.reason,
             'invoiceNumber', (select number from invoices where id = c.invoice_id and company_id = l.company_id),
             'client', c.client_details - 'id' - 'withholdsIncomeTax' - 'withholdsVat', 'issuer', c.issuer_details, 'lines', public_lines(c.lines),
             'net', c.net_minor, 'vat', c.vat_minor, 'gross', c.gross_minor, 'status', 'issued'),
           c.letterhead_id
      into doc, lh from credit_notes c where c.id = l.doc_id and c.company_id = l.company_id;
  end if;
  if doc is null then
    return null;
  end if;
  doc := doc
    || jsonb_build_object('letterhead', (select jsonb_build_object('id', x.id, 'margins', x.margins, 'hasNext', x.next_hash is not null) from letterheads x where x.id = lh and x.company_id = l.company_id))
    || jsonb_build_object('look', (select jsonb_build_object('primaryColor', b.primary_color, 'secondaryColor', b.secondary_color, 'inkColor', b.ink_color,
                                                           'neutralColor', b.neutral_color, 'actionSource', b.action_source, 'warmth', b.warmth,
                                                           'documentFooter', b.document_footer, 'hasLogo', b.logo is not null)
                                   from company_branding b where b.company_id = l.company_id))
    || jsonb_build_object('expiresAt', l.expires_at);
  if p_count_view then
    update document_links set view_count = view_count + 1, last_viewed_at = now(), first_viewed_at = coalesce(first_viewed_at, now()) where id = l.id;
    if l.first_viewed_at is null then
      insert into document_events (company_id, doc_type, doc_id, kind) values (l.company_id, l.doc_type, l.doc_id, 'viewed');
    end if;
  end if;
  return doc;
end $$;

/** The logo or a letterhead page for a shared document: only the ones that document uses. */
create or replace function public_image(p_hash bytea, p_kind text) returns table (type text, data bytea)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  l document_links;
  lh uuid;
begin
  l := link_for(p_hash);
  if l.id is null then
    return;
  end if;
  if p_kind = 'logo' then
    return query select b.logo_type, b.logo from company_branding b where b.company_id = l.company_id and b.logo is not null;
    return;
  end if;
  if p_kind not in ('first', 'next') then
    return;
  end if;
  lh := case l.doc_type
          when 'invoice' then (select letterhead_id from invoices where id = l.doc_id and company_id = l.company_id)
          when 'quote' then (select letterhead_id from quotes where id = l.doc_id and company_id = l.company_id)
          else (select letterhead_id from credit_notes where id = l.doc_id and company_id = l.company_id) end;
  return query
    select i.type, i.image from letterheads x
      join letterhead_images i on i.company_id = x.company_id
       and i.sha256 = case when p_kind = 'next' then coalesce(x.next_hash, x.first_hash) else x.first_hash end
     where x.id = lh and x.company_id = l.company_id;
end $$;

/** A client accepts or declines a quote from its link. */
create or replace function public_respond_quote(p_hash bytea, p_accept boolean, p_name text, p_meta jsonb) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  l document_links;
  q quotes;
  today date := (now() at time zone 'Africa/Nairobi')::date;
begin
  l := link_for(p_hash);
  if l.id is null or l.doc_type <> 'quote' then
    return 'not_found';
  end if;
  if p_name is null or length(trim(p_name)) not between 1 and 120 then
    return 'name_required';
  end if;
  select * into q from quotes where id = l.doc_id and company_id = l.company_id for update;
  if q.status <> 'open' then
    return 'already_' || q.status;
  end if;
  if q.expiry_date < today then
    return 'expired';
  end if;
  update quotes set status = case when p_accept then 'accepted' else 'declined' end,
                    responded_at = now(), responded_name = trim(p_name), responded_via = 'client'
   where id = q.id;
  insert into document_events (company_id, doc_type, doc_id, kind, detail)
  values (l.company_id, 'quote', q.id, case when p_accept then 'accepted' else 'declined' end,
          jsonb_build_object('name', trim(p_name), 'via', 'client') || jsonb_strip_nulls(jsonb_build_object(
            'role', left(p_meta->>'role', 80), 'reason', left(p_meta->>'reason', 500))));
  insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
  values (l.company_id, null, case when p_accept then 'quote.accepted' else 'quote.declined' end, 'quote', q.id::text,
          jsonb_build_object('number', q.number, 'name', trim(p_name), 'via', 'client link') || jsonb_strip_nulls(jsonb_build_object(
            'role', left(p_meta->>'role', 80), 'reason', left(p_meta->>'reason', 500), 'authorised', (p_meta->>'authorised')::boolean,
            'ip', left(p_meta->>'ip', 64), 'userAgent', left(p_meta->>'userAgent', 300))));
  return case when p_accept then 'accepted' else 'declined' end;
end $$;

/** An invitation, for the join page: which company, which role, for which email. */
create or replace function public_invitation(p_hash bytea) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v invitations;
  out jsonb;
begin
  perform set_config('app.token_hash', encode(p_hash, 'hex'), true);
  select * into v from invitations where token_hash = p_hash and accepted_at is null and revoked_at is null and expires_at > now();
  perform set_config('app.token_hash', '', true);
  if v.id is null then
    return null;
  end if;
  perform set_config('app.company_id', v.company_id::text, true);
  select jsonb_build_object(
           'id', v.id, 'companyId', v.company_id, 'email', v.email, 'roleId', v.role_id, 'expiresAt', v.expires_at,
           'company', coalesce(c.trading_name, c.legal_name), 'role', r.name, 'invitedBy', u.display_name)
    into out
    from companies c, roles r, users u
   where c.id = v.company_id and r.id = v.role_id and u.id = v.invited_by;
  -- Leave no company switched on for the rest of the caller's transaction.
  perform set_config('app.company_id', '', true);
  return out;
end $$;

revoke all on function link_for(bytea), public_document(bytea, boolean), public_image(bytea, text),
                       public_respond_quote(bytea, boolean, text, jsonb), public_invitation(bytea) from public;
grant execute on function public_document(bytea, boolean), public_image(bytea, text), public_respond_quote(bytea, boolean, text, jsonb),
                          public_invitation(bytea) to axyon_public;
grant execute on function public_invitation(bytea) to axyon_provisioner;
-- Re-joining after removal reactivates the membership with the invited role.
grant update (status, role_id) on memberships to axyon_provisioner;

commit;
