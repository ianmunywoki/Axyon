-- 0030: the shared ground of wave 2 (design, section 2.3).
--
--   * client_contacts: the people at a client. One of them is the main contact, and the client's own
--     contact_name, email and phone mirror that person, both ways, kept by triggers. Everything that
--     prints or sends to those three columns works as before. Every client with a contact name or an
--     email gets its main contact here, and the migration stops if one is missed.
--   * Files on more records: clients, invoices, quotes, bills and suppliers. The columns for tickets
--     and their messages are made now; their tables, foreign keys and rules come with the help desk
--     (SD-1). The company library (a file on no record) is possible now and used from DOC-1.
--   * Journal source types: wave 1's twenty and fx_revaluation. Nothing posts it yet.
--
-- The approval limit keys are not touched here.
--
-- Forward-safe: a new table, new nullable columns and one with a default, wider checks, and policies
-- that say the same as before for the records files already hang on. Code from before this migration
-- never names the new columns; when it writes a client, the triggers keep the contact right.

begin;

-- --------------------------------------------------------- client contacts

create table client_contacts (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  client_id    uuid not null,
  name         text not null check (length(btrim(name)) between 1 and 120 and name !~ '[[:cntrl:]]'),
  -- One plain address, as the API takes them (EMAIL in services/validate.ts), in lower case: never a
  -- list, a "Name <address>", or anything a mail header could read as more than one.
  email        text constraint client_contacts_email_shape check (
                 email is null or (length(email) <= 200 and email = lower(email) and email !~ '[[:cntrl:]]'
                                   and email ~ '^[^[:space:]@,;<>"]+@[^[:space:]@,;<>"]+\.[^[:space:]@,;<>"]+$')),
  phone        text check (phone is null or (length(phone) between 1 and 40 and phone !~ '[[:cntrl:]]')),
  job_title    text check (job_title is null or (length(job_title) between 1 and 120 and job_title !~ '[[:cntrl:]]')),
  is_primary   boolean not null default false,
  -- What they are sent: a set, each at most once.
  gets         text[] not null default '{}' check (
                 array_position(gets, null) is null
                 and cardinality(gets) = ('quotes' = any(gets))::int + ('invoices' = any(gets))::int
                                       + ('statements' = any(gets))::int + ('tickets' = any(gets))::int),
  archived_at  timestamptz,
  created_by   uuid not null references users(id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (id, company_id),
  -- So a later record (a ticket, a signer, a portal person) can name a contact of the same client.
  unique (id, client_id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  check (not is_primary or archived_at is null)
);
create unique index client_contacts_one_primary on client_contacts (company_id, client_id) where is_primary;
create unique index client_contacts_email on client_contacts (company_id, client_id, email) where archived_at is null and email is not null;
create index client_contacts_client on client_contacts (company_id, client_id);

-- One line of text as a contact keeps it: no control characters, no outer spaces, empty is null.
create or replace function contact_text(p text) returns text
language sql immutable as $$
  select nullif(btrim(regexp_replace(p, '[[:cntrl:]]+', ' ', 'g')), '')
$$;

-- An email as a contact keeps it, or null when it isn't one plain address (client_contacts_email_shape).
create or replace function contact_email(p text) returns text
language sql immutable as $$
  select e from lower(contact_text(p)) as e where e ~ '^[^[:space:]@,;<>"]+@[^[:space:]@,;<>"]+\.[^[:space:]@,;<>"]+$'
$$;

-- The name a client's main contact goes by when the client has no contact name: the client's own,
-- or plain "Main contact" for a client whose name holds nothing readable (only SQL could have made one).
create or replace function contact_fallback_name(p_client_name text) returns text
language sql immutable as $$
  select coalesce(btrim(left(contact_text(p_client_name), 120)), 'Main contact')
$$;

-- The backfill, before the triggers below exist, so not one client row is written. FORCE on clients
-- is lifted only inside this transaction: ALTER TABLE keeps the table locked until it ends, and any
-- failure rolls everything back, FORCE included. The new table is put under its policies after.
do $$
declare
  missed int;
  odd int;
begin
  alter table clients no force row level security;

  insert into client_contacts (company_id, client_id, name, email, phone, is_primary, gets, created_by)
  select c.company_id, c.id, coalesce(contact_text(c.contact_name), contact_fallback_name(c.name)), contact_email(c.email),
         contact_text(c.phone), true, array['quotes', 'invoices', 'statements'], c.created_by
    from clients c
   where contact_text(c.contact_name) is not null or contact_text(c.email) is not null;

  -- The count check: every such client has its main contact, with that email.
  select count(*) into missed
    from clients c
   where (contact_text(c.contact_name) is not null or contact_text(c.email) is not null)
     and not exists (
       select 1 from client_contacts k
        where k.company_id = c.company_id and k.client_id = c.id and k.is_primary
          and k.email is not distinct from contact_email(c.email));
  if missed > 0 then
    raise exception 'Migration 0030 stopped: % client(s) with a contact or an email ended without a main contact', missed;
  end if;

  -- An older client email that isn't one plain address (a list, say) stays on the client as it is, and
  -- the contact starts without one.
  select count(*) into odd from clients c where contact_text(c.email) is not null and contact_email(c.email) is null;
  if odd > 0 then
    raise warning 'Migration 0030: % client(s) have an email that is not one plain address. It stays on the client, and their main contact has none until someone corrects it', odd;
  end if;
  select count(*) into odd from clients c
   where contact_text(c.name) is null and contact_text(c.contact_name) is null and contact_text(c.email) is not null;
  if odd > 0 then
    raise warning 'Migration 0030: % client(s) have no readable name. Their main contact is called "Main contact"; the client is left as it is', odd;
  end if;

  alter table clients force row level security;
end $$;

alter table client_contacts enable row level security;
alter table client_contacts force row level security;
create policy company_isolation on client_contacts
  using (company_id = app_company_id()) with check (company_id = app_company_id());

-- Archived, never deleted.
grant select, insert on client_contacts to axyon_app;
grant update (name, email, phone, job_title, is_primary, gets, archived_at, updated_at) on client_contacts to axyon_app;
create trigger client_contacts_no_truncate before truncate on client_contacts for each statement execute function forbid_change();

-- Who may do what. Adding: clients:create, as oneself. Changing: clients:edit. Being the main contact
-- changes the client's own details, and what someone gets decides where the client's papers go, so both
-- need clients:edit too (review of W2-00, M1 and L1). One exception: the main contact the mirror below
-- writes for a client created in this same transaction, saying exactly what the client's row says.
create or replace function guard_client_contact() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    -- Someone who may edit clients but not add them can still give a client its first contact name or
    -- email on the client itself: the mirror below then writes the contact (never a direct insert).
    if not app_can('clients', 'create') and not (new.is_primary and app_can('clients', 'edit') and pg_trigger_depth() > 1) then
      raise exception 'Your role does not allow adding people to clients' using errcode = '42501';
    end if;
    if new.created_by is distinct from app_user_id() then
      raise exception 'A contact is added in your own name' using errcode = '42501';
    end if;
    if new.archived_at is not null then
      raise exception 'A new contact is not archived' using errcode = '42501';
    end if;
    if (new.is_primary or new.gets <> '{}') and not app_can('clients', 'edit') and not (
      -- Written by the mirror's trigger, never by a statement of the caller's own.
      pg_trigger_depth() > 1
      and new.is_primary and new.gets = array['quotes', 'invoices', 'statements'] and new.job_title is null
      and exists (
        select 1 from clients c
         where c.id = new.client_id and c.company_id = new.company_id
           -- now() is the transaction's own start, and the app role can never change created_at.
           and c.created_at = now()
           and new.name = coalesce(contact_text(c.contact_name), contact_fallback_name(c.name))
           and new.email is not distinct from contact_email(c.email)
           and new.phone is not distinct from contact_text(c.phone))) then
      raise exception 'Your role does not allow choosing a client''s main contact or what its people get' using errcode = '42501';
    end if;
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;
  if not app_can('clients', 'edit') then
    raise exception 'Your role does not allow changing a client''s people' using errcode = '42501';
  end if;
  if (new.id, new.company_id, new.client_id, new.created_by, new.created_at)
     is distinct from (old.id, old.company_id, old.client_id, old.created_by, old.created_at) then
    raise exception 'A contact stays with its client' using errcode = '42501';
  end if;
  if old.archived_at is not null then
    raise exception 'An archived contact can''t be changed' using errcode = '42501';
  end if;
  -- The database's own clock, whatever was sent.
  new.updated_at := now();
  if new.archived_at is not null then
    new.archived_at := now();
  end if;
  return new;
end $$;

-- One main contact at a time, whoever writes. Choosing a new one steps the old one down in the same
-- statement; nobody simply stops being the main contact. The main contact is archived only when the
-- client has nobody else.
create or replace function keep_primary_contact() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' and old.is_primary then
    if new.archived_at is not null then
      -- Clearing the contact on the client itself (the mirror below) may leave its other people with nobody chosen.
      if pg_trigger_depth() < 2 and exists (select 1 from client_contacts k where k.client_id = old.client_id and k.id <> old.id and k.archived_at is null) then
        raise exception 'Choose another main contact before archiving this one' using errcode = '23514';
      end if;
      new.is_primary := false;
    elsif not new.is_primary and pg_trigger_depth() < 2 then
      raise exception 'Choose another main contact instead' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.is_primary then
    update client_contacts k set is_primary = false, updated_at = now()
     where k.client_id = new.client_id and k.company_id = new.company_id and k.id <> new.id and k.is_primary;
    -- The first main contact of a client that had only a phone number keeps that number.
    if not found and new.phone is null then
      select contact_text(c.phone) into new.phone from clients c where c.id = new.client_id and c.company_id = new.company_id;
    end if;
  end if;
  return new;
end $$;

-- The client's three columns follow the main contact. A contact that goes by the client's own name
-- leaves an empty contact_name empty, so a document never says "Attn: <the client itself>".
create or replace function mirror_contact_to_client() returns trigger
language plpgsql as $$
begin
  if new.is_primary then
    -- An older client email the contact couldn't take (see the backfill) stays until it is given a real one.
    if new.email is null and exists (
      select 1 from clients c where c.id = new.client_id and c.company_id = new.company_id and contact_text(c.email) is not null and contact_email(c.email) is null) then
      update clients c
         set contact_name = case when c.contact_name is null and new.name = contact_fallback_name(c.name) then null else new.name end,
             phone = new.phone, updated_at = now()
       where c.id = new.client_id and c.company_id = new.company_id;
      return null;
    end if;
    update clients c
       set contact_name = case when c.contact_name is null and new.name = contact_fallback_name(c.name) then null else new.name end,
           email = new.email, phone = new.phone, updated_at = now()
     where c.id = new.client_id and c.company_id = new.company_id
       and (c.email is distinct from new.email or c.phone is distinct from new.phone
            or (c.contact_name is distinct from new.name and not (c.contact_name is null and new.name = contact_fallback_name(c.name))));
  -- Archived by a person. Archived by the client's own mirror below, the client already says what it should.
  elsif tg_op = 'UPDATE' and old.is_primary and new.archived_at is not null and pg_trigger_depth() = 1 then
    update clients c set contact_name = null, email = null, phone = null, updated_at = now()
     where c.id = new.client_id and c.company_id = new.company_id;
  end if;
  return null;
end $$;

-- And the main contact follows the client's columns, however they are written: the client form, an
-- import, a lead turned into a client, or code from before this migration.
create or replace function mirror_client_to_contact() returns trigger
language plpgsql as $$
declare
  c_name text := coalesce(contact_text(new.contact_name), contact_fallback_name(new.name));
  c_email text := contact_email(new.email);
  c_phone text := contact_text(new.phone);
  kept text[];
begin
  if tg_op = 'UPDATE' then
    if (new.name, new.contact_name, new.email, new.phone) is not distinct from (old.name, old.contact_name, old.email, old.phone) then
      return null;
    end if;
    if (new.contact_name, new.email, new.phone) is distinct from (old.contact_name, old.email, old.phone)
       -- Written by the contact's own mirror above, the change was allowed there.
       and pg_trigger_depth() = 1 and not is_schema_admin() and not app_can('clients', 'edit') then
      raise exception 'Your role does not allow changing a client''s contact' using errcode = '42501';
    end if;
  end if;
  if c_email is null and contact_text(new.email) is not null and (tg_op = 'INSERT' or new.email is distinct from old.email) then
    raise exception 'A client''s email is one plain address' using errcode = '23514', constraint = 'client_contacts_email_shape';
  end if;
  if tg_op = 'UPDATE' then
    -- Clearing clears (review of W2-00, L6): a person's row is never renamed to the client. With the
    -- name gone, the person is archived as they were. If an email is left it stays the client's, under
    -- the client's own name, and is sent what it was sent before; if not, nobody is the main contact.
    -- Only for a change made on the client itself (depth 1). A change that arrives here through the
    -- contact's own mirror is that person being edited, and must not archive them (fix check, N1).
    if pg_trigger_depth() = 1
       and ((contact_text(old.contact_name) is not null and contact_text(new.contact_name) is null)
         or (contact_text(old.email) is not null and contact_text(new.email) is null and contact_text(new.contact_name) is null)) then
      update client_contacts k set archived_at = now()
       where k.client_id = new.id and k.company_id = new.company_id and k.is_primary
      returning k.gets into kept;
      if found and contact_text(new.email) is not null then
        insert into client_contacts (company_id, client_id, name, email, phone, is_primary, gets, created_by)
        values (new.company_id, new.id, c_name, c_email, c_phone, true, kept, coalesce(app_user_id(), new.created_by));
      end if;
      if found then
        return null;
      end if;
    end if;
    update client_contacts k set name = c_name, email = c_email, phone = c_phone, updated_at = now()
     where k.client_id = new.id and k.company_id = new.company_id and k.is_primary
       and (k.name, k.email, k.phone) is distinct from (c_name, c_email, c_phone);
    if found or exists (select 1 from client_contacts k where k.client_id = new.id and k.company_id = new.company_id and k.is_primary) then
      return null;
    end if;
  end if;
  if contact_text(new.contact_name) is not null or c_email is not null then
    insert into client_contacts (company_id, client_id, name, email, phone, is_primary, gets, created_by)
    values (new.company_id, new.id, c_name, c_email, c_phone, true, array['quotes', 'invoices', 'statements'], coalesce(app_user_id(), new.created_by));
  end if;
  return null;
end $$;

-- Triggers of one kind run in name order: who may, then one main contact.
create trigger client_contacts_1_guard before insert or update on client_contacts
  for each row execute function guard_client_contact();
create trigger client_contacts_2_primary before insert or update on client_contacts
  for each row execute function keep_primary_contact();
create trigger client_contacts_mirror after insert or update on client_contacts
  for each row execute function mirror_contact_to_client();
create trigger clients_mirror_contact after insert or update of name, contact_name, email, phone on clients
  for each row execute function mirror_client_to_contact();

-- --------------------------------------------------- files on more records

alter table attachments
  add column client_id          uuid,
  add column invoice_id         uuid,
  add column quote_id           uuid,
  add column bill_id            uuid,
  add column supplier_id        uuid,
  -- Foreign keys to these two come with their tables (SD-1). Until then nobody can add such a file.
  add column ticket_id          uuid,
  add column ticket_message_id  uuid,
  -- A company file that hangs on no record.
  add column in_library         boolean not null default false,
  add constraint attachments_client foreign key (client_id, company_id) references clients (id, company_id),
  add constraint attachments_invoice foreign key (invoice_id, company_id) references invoices (id, company_id),
  add constraint attachments_quote foreign key (quote_id, company_id) references quotes (id, company_id),
  add constraint attachments_bill foreign key (bill_id, company_id) references bills (id, company_id),
  add constraint attachments_supplier foreign key (supplier_id, company_id) references suppliers (id, company_id);

create index attachments_client on attachments (company_id, client_id) where client_id is not null;
create index attachments_invoice on attachments (company_id, invoice_id) where invoice_id is not null;
create index attachments_quote on attachments (company_id, quote_id) where quote_id is not null;
create index attachments_bill on attachments (company_id, bill_id) where bill_id is not null;
create index attachments_supplier on attachments (company_id, supplier_id) where supplier_id is not null;

-- 0020 left its "exactly one parent" and draft checks unnamed: find each by what it says, and stop if
-- it isn't there exactly once.
do $$
declare
  what text;
  names text[];
begin
  foreach what in array array['%num_nonnulls(project_id, task_id, lead_id, deal_id)%', '%NOT draft%'] loop
    select array_agg(conname::text) into names
      from pg_constraint where conrelid = 'attachments'::regclass and contype = 'c' and pg_get_constraintdef(oid) like what;
    if coalesce(cardinality(names), 0) <> 1 then
      raise exception 'Migration 0030 stopped: expected one check on attachments like %, found %', what, names;
    end if;
    execute format('alter table attachments drop constraint %I', names[1]);
  end loop;
end $$;
alter table attachments add constraint attachments_one_parent check (
  num_nonnulls(project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id, ticket_message_id)
  + in_library::int = 1);
-- Only comments (on a task) and notes (on a lead or deal) take files before they are posted.
alter table attachments add constraint attachments_draft check (
  not draft or (comment_id is null and activity_id is null and num_nonnulls(task_id, lead_id, deal_id) = 1));

-- The policies move to the wider functions; the narrow ones go. Every parent is named, tickets
-- included, so SD-1 and DOC-1 re-create a function's body and no policy.
drop policy attachment_read on attachments;
drop policy attachment_add on attachments;
drop policy attachment_change on attachments;
drop function attachment_parent_addable(uuid, uuid, uuid, uuid);
drop function attachment_parent_editable(uuid, uuid, uuid, uuid);
drop function attachment_parent_visible(uuid, uuid, uuid, uuid);

-- Whether the signed-in person can see the record a file hangs on. Runs as the caller, so each
-- record's own policies count too. For projects, tasks, leads and deals: as in 0020.
create or replace function attachment_parent_visible(
  p_project uuid, p_task uuid, p_lead uuid, p_deal uuid, p_client uuid, p_invoice uuid, p_quote uuid, p_bill uuid, p_supplier uuid,
  p_ticket uuid, p_ticket_message uuid, p_library boolean) returns boolean
language sql stable as $$
  select case
    when p_project is not null then app_can('projects', 'view') and exists (select 1 from projects p where p.id = p_project)
    when p_task is not null then exists (select 1 from tasks t where t.id = p_task)
    when p_lead is not null then app_can('crm', 'view') and exists (select 1 from crm_leads l where l.id = p_lead)
    when p_deal is not null then app_can('crm', 'view') and exists (select 1 from crm_deals d where d.id = p_deal)
    when p_client is not null then app_can('clients', 'view') and exists (select 1 from clients c where c.id = p_client)
    when p_invoice is not null then app_can('invoices', 'view') and exists (select 1 from invoices i where i.id = p_invoice)
    when p_quote is not null then app_can('invoices', 'view') and exists (select 1 from quotes q where q.id = p_quote)
    when p_bill is not null then app_can('bills', 'view') and exists (select 1 from bills b where b.id = p_bill)
    when p_supplier is not null then app_can('bills', 'view') and exists (select 1 from suppliers s where s.id = p_supplier)
    -- Set by SD-1.
    when p_ticket is not null or p_ticket_message is not null then false
    -- Nobody holds a documents grant until DOC-1 adds the area.
    when p_library then app_can('documents', 'view')
    else false
  end
$$;

-- Whether the signed-in person may add a file there: the right below, and seeing the record.
create or replace function attachment_parent_addable(
  p_project uuid, p_task uuid, p_lead uuid, p_deal uuid, p_client uuid, p_invoice uuid, p_quote uuid, p_bill uuid, p_supplier uuid,
  p_ticket uuid, p_ticket_message uuid, p_library boolean) returns boolean
language sql stable as $$
  select case
    when p_project is not null then app_can('projects', 'edit')
    when p_task is not null then true
    when p_lead is not null or p_deal is not null then app_can('crm', 'create')
    when p_client is not null then app_can('clients', 'edit')
    when p_invoice is not null or p_quote is not null then app_can('invoices', 'create')
    when p_bill is not null or p_supplier is not null then app_can('bills', 'create')
    when p_ticket is not null or p_ticket_message is not null then false
    when p_library then app_can('documents', 'create')
    else false
  end
  and attachment_parent_visible(p_project, p_task, p_lead, p_deal, p_client, p_invoice, p_quote, p_bill, p_supplier, p_ticket, p_ticket_message, p_library)
$$;

-- Whether the signed-in person edits that record, and so may remove anyone's file on it (whoever
-- added a file may always remove it).
create or replace function attachment_parent_editable(
  p_project uuid, p_task uuid, p_lead uuid, p_deal uuid, p_client uuid, p_invoice uuid, p_quote uuid, p_bill uuid, p_supplier uuid,
  p_ticket uuid, p_ticket_message uuid, p_library boolean) returns boolean
language sql stable as $$
  select case
    when p_project is not null then app_can('projects', 'edit')
    when p_task is not null then app_can('projects', 'edit') or exists (
      select 1 from tasks t
       where t.id = p_task and t.created_by = app_user_id()
         and (app_can('projects', 'create') or (t.project_id is null and t.assignee_id = app_user_id())))
    when p_lead is not null or p_deal is not null then app_can('crm', 'edit')
    when p_client is not null then app_can('clients', 'edit')
    when p_invoice is not null or p_quote is not null then app_can('invoices', 'edit')
    when p_bill is not null or p_supplier is not null then app_can('bills', 'edit')
    when p_ticket is not null or p_ticket_message is not null then false
    when p_library then app_can('documents', 'edit')
    else false
  end
$$;

create policy attachment_read on attachments for select using (
  company_id = app_company_id()
  and case when draft then uploaded_by = app_user_id()
      else attachment_parent_visible(project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id, ticket_message_id, in_library) end
);
create policy attachment_add on attachments for insert with check (
  company_id = app_company_id() and uploaded_by = app_user_id() and deleted_at is null and deleted_by is null
  and comment_id is null and activity_id is null
  and attachment_parent_addable(project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id, ticket_message_id, in_library)
);
create policy attachment_change on attachments for update
  using (company_id = app_company_id() and (uploaded_by = app_user_id()
    or attachment_parent_editable(project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id, ticket_message_id, in_library)))
  with check (company_id = app_company_id());

-- As in 0023, and the record a file is on never changes (the column grants already say so). Next to
-- re-create this: DOC-1.
create or replace function guard_attachment_update() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if old.deleted_at is not null then
    raise exception 'A removed file can''t be changed' using errcode = '42501';
  end if;
  if (new.project_id, new.task_id, new.lead_id, new.deal_id, new.client_id, new.invoice_id, new.quote_id, new.bill_id, new.supplier_id,
      new.ticket_id, new.ticket_message_id, new.in_library)
     is distinct from
     (old.project_id, old.task_id, old.lead_id, old.deal_id, old.client_id, old.invoice_id, old.quote_id, old.bill_id, old.supplier_id,
      old.ticket_id, old.ticket_message_id, old.in_library) then
    raise exception 'A file stays on the record it was added to' using errcode = '42501';
  end if;
  if new.draft and not old.draft then
    raise exception 'A posted file can''t go back to a draft' using errcode = '42501';
  end if;
  if old.draft and not new.draft then
    if old.uploaded_by <> app_user_id() then
      raise exception 'Only the person who added a file can post it' using errcode = '42501';
    end if;
    if new.comment_id is null and new.activity_id is null then
      raise exception 'A draft file is posted with a comment or a note' using errcode = '42501';
    end if;
    if (new.comment_id is not null and not exists (select 1 from task_comments c where c.id = new.comment_id and c.author_id = app_user_id()))
       or (new.activity_id is not null and not exists (select 1 from crm_activities x where x.id = new.activity_id and x.created_by = app_user_id())) then
      raise exception 'A file is posted on your own comment or note' using errcode = '42501';
    end if;
  elsif new.comment_id is distinct from old.comment_id or new.activity_id is distinct from old.activity_id then
    raise exception 'A file''s comment or note can''t change' using errcode = '42501';
  end if;
  if new.deleted_at is not null and new.deleted_by is distinct from app_user_id() then
    raise exception 'A file is removed in your own name' using errcode = '42501';
  end if;
  return new;
end $$;

-- ---------------------------------------------------- journal source types
--
-- Set here once for wave 2: wave 1's twenty and fx_revaluation.
alter table journal_entries drop constraint journal_entries_source_type_check;
alter table journal_entries add constraint journal_entries_source_type_check check (source_type in (
  'invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal',
  'credit_note', 'opening', 'petty_cash', 'transfer', 'expense_claim', 'other_receipt',
  'bank_charge', 'refund', 'credit_applied', 'stock', 'asset', 'depreciation', 'fx_revaluation'));

commit;
