-- Axyon: Money in (H-021, Option B, part 1).
--
-- Payments recorded by hand:
--   - Wise is a way to pay, with its own account in the books (1035).
--   - Each submission carries a one-time key, so a double press or a retry records once.
--   - A receipt gets its own number and keeps the company's details and letterhead as they were
--     when it was recorded, like an issued invoice.
--   - A payment recorded by mistake can be reversed, never deleted: a reversing journal entry, the
--     receipt marked reversed with who, when and why, and its reference free to be recorded again.
--     Only someone whose role allows payments:edit can do it, checked here as well as in the API.
--   - A receipt written by a person needs payments:create, checked here as well as in the API.
--     Payments confirmed online are written with no person set, and are not affected.
--   - The reference stays unique per way of paying, for each invoice, among live payments. The API
--     refuses the same reference on a second invoice unless the person says it is one transfer
--     paying both.
-- Online payments held for review can be closed: recorded by hand ('resolved') or dismissed with a
-- reason ('dismissed').
--
-- Forward-safe: new columns are nullable or have defaults; constraints are only widened, except the
-- reference index, which now ignores reversed payments and counts per invoice. Code from before this
-- migration keeps working against it: it never reverses, so every payment stays live.

begin;

-- ------------------------------------------------------------------ Wise

alter table receipts drop constraint receipts_channel_check;
alter table receipts add constraint receipts_channel_check check (channel in ('bank', 'mpesa', 'paystack', 'wise'));

-- Every company's chart gets the Wise account (new companies get it from the chart in the code).
-- FORCE ROW LEVEL SECURITY holds the tables' owner to the policies, under which it sees no company.
-- As in migration 0010, the owner is let past the policies of these two tables only for this insert,
-- and held to them again before the block ends. ALTER TABLE locks both tables until this transaction
-- ends, so no other session ever sees them without FORCE; if anything fails, all of it is rolled
-- back, FORCE included. Only the tables' owner (or an administrator) can do this.
do $$
begin
  alter table companies no force row level security;
  alter table accounts no force row level security;
  -- With row security off, a role that still cannot read every row gets an error, not a short list.
  perform set_config('row_security', 'off', true);
  insert into accounts (company_id, code, name, type, statement_line)
    select id, '1035', 'Wise', 'asset', 'Cash and cash equivalents' from companies
    on conflict (company_id, code) do nothing;
  perform set_config('row_security', 'on', true);
  alter table companies force row level security;
  alter table accounts force row level security;
end $$;

-- ---------------------------------------------------- receipts: new columns

alter table receipts
  -- The one-time key of the submission that recorded it (by hand only).
  add column request_key uuid,
  -- RCT-2026-0001, restarting each year.
  add column number text check (number is null or number ~ '^RCT-[0-9]{4}-[0-9]{4,}$'),
  -- The company as printed on the receipt, kept so a later change never rewrites it.
  add column issuer_details jsonb,
  add column letterhead_id uuid,
  add column reversed_at timestamptz,
  add column reversed_by uuid references users(id),
  add column reversal_reason text check (reversal_reason is null or length(trim(reversal_reason)) between 3 and 500),
  add column reversal_entry_id uuid,
  add constraint receipts_letterhead foreign key (letterhead_id, company_id) references letterheads (id, company_id),
  add constraint receipts_reversal_entry foreign key (reversal_entry_id, company_id) references journal_entries (id, company_id),
  -- A reversal is all four together, or none of them.
  add constraint receipts_reversal_complete check (
    (reversed_at is null) = (reversed_by is null)
    and (reversed_at is null) = (reversal_reason is null)
    and (reversed_at is null) = (reversal_entry_id is null)
  );

-- A reference is counted once for each invoice among live payments. A reversed payment frees its
-- reference, so the corrected payment can be recorded with it.
drop index receipts_reference;
create unique index receipts_reference on receipts (company_id, channel, reference, invoice_id) where reference is not null and reversed_at is null;
create unique index receipts_request_key on receipts (company_id, request_key) where request_key is not null;
create unique index receipts_number on receipts (company_id, number) where number is not null;
create index receipts_date on receipts (company_id, receipt_date);
create index receipts_reference_lookup on receipts (company_id, reference) where reference is not null and reversed_at is null;

-- The app may mark a payment reversed, and nothing else about it.
grant update (reversed_at, reversed_by, reversal_reason, reversal_entry_id) on receipts to axyon_app;

-- ------------------------------------------------- role checks in the database

-- Whether the person this transaction runs for holds a permission in the current company: an active
-- member whose role grants it, or grants the module's admin.
create or replace function app_user_can(p_module text, p_action text) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (
    select 1 from memberships m
      join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id
     where m.company_id = app_company_id() and m.user_id = app_user_id() and m.status = 'active'
       and rp.module = p_module and rp.action in (p_action, 'admin')
  )
$$;

-- A payment written by a person needs payments:create. Online payments are confirmed by the
-- provider and written with no person set.
create or replace function guard_receipt_insert() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() or app_user_id() is null then
    return new;
  end if;
  if not app_user_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  if new.created_by is distinct from app_user_id() then
    raise exception 'A payment is recorded in the name of the person recording it' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger receipts_recorded_by before insert on receipts
  for each row execute function guard_receipt_insert();

-- A payment is reversed once, by someone allowed to, in their own name. Nothing else about it changes
-- (the column grants above already stop that for the app).
create or replace function guard_receipt_reversal() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if old.reversed_at is not null or new.reversed_at is null then
    raise exception 'Axyon: a payment is reversed once, and a reversal stays' using errcode = 'P0012';
  end if;
  if not app_user_can('payments', 'edit') then
    raise exception 'Your role does not allow reversing payments' using errcode = '42501';
  end if;
  if new.reversed_by is distinct from app_user_id() then
    raise exception 'A payment is reversed in the name of the person reversing it' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger receipts_reversal before update on receipts
  for each row execute function guard_receipt_reversal();

-- ------------------------------------------------------- the invoice's story

alter table document_events drop constraint document_events_kind_check;
alter table document_events add constraint document_events_kind_check check (kind in
  ('issued', 'shared', 'viewed', 'accepted', 'declined', 'converted', 'credited', 'paid', 'part_paid', 'link_revoked', 'payment_reversed'));

-- ---------------------------------------------- online payments held for review

alter table payment_attempts drop constraint payment_attempts_status_check;
alter table payment_attempts add constraint payment_attempts_status_check check (status in
  ('created', 'pending', 'succeeded', 'failed', 'expired', 'needs_review', 'resolved', 'dismissed'));

-- ------------------------------------------------------ the client's own link

-- As in migration 0005, except that a reversed payment no longer counts as paid.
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
             'paid', coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r
                                where r.invoice_id = i.id and r.company_id = l.company_id and r.reversed_at is null), 0)),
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

commit;
