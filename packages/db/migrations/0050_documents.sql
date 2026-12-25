-- 0050: documents, part 1 (DOC-1 of the waves 2 and 3 design, section 5): folders, versions, how long a
-- file is kept, legal holds, who opened a file, and the company library.
--
--   * A new version is a new row beside the old one. The database gives it its number.
--   * A folder belongs to one record (or the library) and follows that record's permissions, through the
--     same three attachment_parent_* functions as files.
--   * A file with a keep-until date still to come, an open contract, or a legal hold can't be removed in
--     the ordinary way by anyone. A date once set only ever moves later. Files on invoices and bills are
--     tax records.
--   * A file added by mistake can be (AP-026): within 24 hours by whoever added it or the company's owner,
--     after that by the owner alone, with a reason. Never one on hold. Its contents go for good and a
--     record that can't be changed stays (file_erasures). The owner may have its name removed too.
--   * Saying that a contract, or someone's employment, already ended frees a file at once or sooner, so it
--     is the owner's alone, with a reason, on record (file_past_ends).
--   * Who opened a file is kept, one row for each person, file and day.
--   * The area `documents`, which until now nobody held (docs/DECISIONS.md, W2-00, L4).
--
-- No PDF or Office file is ever opened by the server or the database.
--
-- Forward-safe: new tables, new columns with values filled in for files already there, stricter guards.
-- FORCE is lifted only inside this transaction, for the backfills, as 0024 does. No temporary table.
-- Rollback: revert the code; leaving 0050 applied is harmless (earlier code never names what is new, and
-- its uploads are shelved by the database all the same).

begin;

-- ------------------------------------------------------------ keeping: rules

-- How many years each kind of file is kept, where the company has changed it. No row: retention_years()
-- gives the starting figure. The least allowed for tax records and staff files is the law's own period
-- (docs/DECISIONS.md, 24 Dec 2026, with the sources; for the accountant and advocate to confirm).
create table retention_rules (
  company_id  uuid not null references companies(id),
  kind        text not null check (kind in ('contract', 'signed', 'tax_record', 'hr', 'general')),
  keep_years  int,
  updated_by  uuid not null references users(id),
  updated_at  timestamptz not null default now(),
  primary key (company_id, kind),
  constraint retention_rules_years check (
    case when keep_years is null then kind = 'general'
         else keep_years <= 30 and keep_years >= case when kind in ('tax_record', 'hr') then 5 else 1 end end)
);
alter table retention_rules enable row level security;
alter table retention_rules force row level security;
create policy company_isolation on retention_rules using (company_id = app_company_id()) with check (company_id = app_company_id());
grant select, insert on retention_rules to axyon_app;
grant update (keep_years, updated_by, updated_at) on retention_rules to axyon_app;

create or replace function guard_retention_rule() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('documents', 'admin') then
    raise exception 'Your role can''t change how long files are kept' using errcode = '42501';
  end if;
  new.updated_by := app_user_id();
  new.updated_at := now();
  return new;
end $$;
create trigger retention_rules_guard before insert or update on retention_rules for each row execute function guard_retention_rule();
create trigger retention_rules_no_truncate before truncate on retention_rules for each statement execute function forbid_change();

/** Years to keep a kind of file: the company's own figure, or the starting one. Null: no set time. */
create or replace function retention_years(p_company uuid, p_kind text) returns int
language sql stable as $$
  select case when exists (select 1 from retention_rules r where r.company_id = p_company and r.kind = p_kind)
              then (select r.keep_years from retention_rules r where r.company_id = p_company and r.kind = p_kind)
              else case p_kind when 'general' then null when 'hr' then 5 else 7 end end
$$;

/** Whole years after a day, never a day short: 29 February runs to 1 March, not back to 28 February. */
create or replace function retention_end(p_from date, p_years int) returns date
language sql immutable as $$
  select case when p_years is null then null
              when extract(day from p_from + make_interval(years => p_years)) <> extract(day from p_from) then (p_from + make_interval(years => p_years))::date + 1
              else (p_from + make_interval(years => p_years))::date end
$$;

/** Whether a file must stay: on hold, its date still to come, or a contract (or staff file) not yet ended. */
create or replace function attachment_kept(p_kind text, p_until date, p_hold boolean) returns boolean
language sql stable as $$
  select p_hold or coalesce(p_until > (now() at time zone 'Africa/Nairobi')::date, p_kind in ('contract', 'hr'))
$$;

-- ------------------------------------------------------------------ folders

create table file_folders (
  id                uuid primary key,
  company_id        uuid not null references companies(id),
  project_id        uuid,
  task_id           uuid,
  lead_id           uuid,
  deal_id           uuid,
  client_id         uuid,
  invoice_id        uuid,
  quote_id          uuid,
  bill_id           uuid,
  supplier_id       uuid,
  ticket_id         uuid,
  in_library        boolean not null default false,
  name              text not null check (length(name) between 1 and 120 and name = btrim(name) and name !~ '[[:cntrl:]/\\]' and not has_hidden_characters(name)),
  parent_folder_id  uuid,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  archived_at       timestamptz,
  unique (id, company_id),
  constraint file_folders_one_parent check (
    num_nonnulls(project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id) + in_library::int = 1),
  foreign key (parent_folder_id, company_id) references file_folders (id, company_id),
  foreign key (project_id, company_id) references projects (id, company_id),
  foreign key (task_id, company_id) references tasks (id, company_id),
  foreign key (lead_id, company_id) references crm_leads (id, company_id),
  foreign key (deal_id, company_id) references crm_deals (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (invoice_id, company_id) references invoices (id, company_id),
  foreign key (quote_id, company_id) references quotes (id, company_id),
  foreign key (bill_id, company_id) references bills (id, company_id),
  foreign key (supplier_id, company_id) references suppliers (id, company_id),
  foreign key (ticket_id, company_id) references tickets (id, company_id)
);
-- One live folder of a name in one place. (Also finds a record's folders.)
create unique index file_folders_name on file_folders (company_id,
  coalesce(parent_folder_id, project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name))
  where archived_at is null;

alter table file_folders enable row level security;
alter table file_folders force row level security;
create policy folder_read on file_folders for select using (
  company_id = app_company_id()
  and attachment_parent_visible(project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id, null, in_library)
);
-- Whoever may add files there. In the library: documents:edit, for making, naming and putting away alike.
create policy folder_add on file_folders for insert with check (
  company_id = app_company_id() and created_by = app_user_id() and archived_at is null
  and attachment_parent_addable(project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id, null, in_library)
  and (not in_library or app_can('documents', 'edit'))
);
create policy folder_change on file_folders for update
  using (company_id = app_company_id() and ((created_by = app_user_id() and not in_library)
    or attachment_parent_editable(project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id, null, in_library)))
  with check (company_id = app_company_id());
grant select, insert on file_folders to axyon_app;
grant update (name, archived_at) on file_folders to axyon_app;

-- ------------------------------------------------------- files: new columns

alter table attachments
  add column folder_id        uuid,
  -- The first version's id (a first version names itself), and which version this is. Given by the database.
  add column version_of       uuid,
  add column version_no       int not null default 1 check (version_no >= 1),
  add column retention_kind   text not null default 'general' check (retention_kind in ('contract', 'signed', 'tax_record', 'hr', 'general')),
  add column retention_until  date,
  add column legal_hold       boolean not null default false,
  -- For the client portal (PT-2). No role of the app may set it yet.
  add column portal_visible   boolean not null default false,
  -- When it was added by the database's clock, which no statement can choose (created_at is the API's).
  add column added_at         timestamptz not null default now(),
  -- Set when a file added by mistake is taken out (file_erasures says the rest).
  add column erased           boolean not null default false;

-- Files already there: each is its own first version. Those on invoices and bills are tax records, kept
-- from the day they were added. One already removed gets no date, so its space can still be freed.
alter table attachments no force row level security;
update attachments set version_of = id, added_at = created_at,
  retention_kind = case when invoice_id is not null or bill_id is not null then 'tax_record' else 'general' end,
  retention_until = case when (invoice_id is not null or bill_id is not null) and deleted_at is null then retention_end((created_at at time zone 'Africa/Nairobi')::date, 7) end;
alter table attachments force row level security;

alter table attachments
  alter column version_of set not null,
  add constraint attachments_version unique (company_id, version_of, version_no),
  add constraint attachments_first_version foreign key (version_of, company_id) references attachments (id, company_id),
  add constraint attachments_version_first check ((version_no = 1) = (version_of = id)),
  add constraint attachments_folder foreign key (folder_id, company_id) references file_folders (id, company_id),
  -- Folders and versions are for files that stand on the record itself, not in a comment, note or message.
  add constraint attachments_direct check (
    (folder_id is null and version_no = 1) or (not draft and comment_id is null and activity_id is null and ticket_message_id is null));
create index attachments_in_folder on attachments (company_id, folder_id) where folder_id is not null;
create index attachments_newest on attachments (company_id, created_at desc) where deleted_at is null and not draft;

-- Adding files, versions and folders, removing files and putting folders away take turns in a company
-- (the lock the API already takes to count the space).
create or replace function lock_company_files(p_company uuid) returns void
language sql volatile as $$ select pg_advisory_xact_lock(hashtext('attachments:' || p_company::text)) $$;

/** Whether a file may be in a folder: a live one, of the very same record. */
create or replace function folder_holds(a attachments) returns boolean
language sql stable as $$
  select exists (
    select 1 from file_folders f
     where f.id = a.folder_id and f.company_id = a.company_id and f.archived_at is null
       and (f.project_id, f.task_id, f.lead_id, f.deal_id, f.client_id, f.invoice_id, f.quote_id, f.bill_id, f.supplier_id, f.ticket_id, f.in_library)
           is not distinct from
           (a.project_id, a.task_id, a.lead_id, a.deal_id, a.client_id, a.invoice_id, a.quote_id, a.bill_id, a.supplier_id, a.ticket_id, a.in_library))
$$;

-- What the database works out for every file added, whatever the statement says: its version, its folder
-- as a later version, and how long it is kept.
create or replace function shelve_attachment() returns trigger
language plpgsql as $$
declare
  old_one attachments%rowtype;
begin
  new.portal_visible := false;
  new.erased := false;
  new.added_at := now();
  new.legal_hold := false;
  new.retention_until := null;
  new.retention_kind := case when new.invoice_id is not null or new.bill_id is not null then 'tax_record' else 'general' end;
  if new.version_of is null or new.version_of = new.id then
    new.version_of := new.id;
    new.version_no := 1;
    if new.folder_id is not null then
      perform lock_company_files(new.company_id);
      if not folder_holds(new) then
        raise exception 'That folder isn''t on this record' using errcode = '23514';
      end if;
    end if;
  else
    perform lock_company_files(new.company_id);
    select * into old_one from attachments a where a.company_id = new.company_id and a.version_of = new.version_of and a.deleted_at is null order by a.version_no desc limit 1;
    if not found then
      raise exception 'There is no such file to add a version of' using errcode = '23514';
    end if;
    if (new.project_id, new.task_id, new.lead_id, new.deal_id, new.client_id, new.invoice_id, new.quote_id, new.bill_id, new.supplier_id, new.ticket_id, new.ticket_message_id, new.in_library)
       is distinct from
       (old_one.project_id, old_one.task_id, old_one.lead_id, old_one.deal_id, old_one.client_id, old_one.invoice_id, old_one.quote_id, old_one.bill_id, old_one.supplier_id, old_one.ticket_id, old_one.ticket_message_id, old_one.in_library)
       or old_one.draft or old_one.comment_id is not null or old_one.activity_id is not null then
      raise exception 'A new version goes where the file is' using errcode = '23514';
    end if;
    -- Whoever added the file, or someone who edits its record.
    if not is_schema_admin()
       and not exists (select 1 from attachments a where a.id = new.version_of and a.uploaded_by = app_user_id())
       and not attachment_parent_editable(new.project_id, new.task_id, new.lead_id, new.deal_id, new.client_id, new.invoice_id, new.quote_id, new.bill_id, new.supplier_id, new.ticket_id, new.ticket_message_id, new.in_library) then
      raise exception 'A new version is added by whoever added the file, or by someone who edits its record' using errcode = '42501';
    end if;
    -- After every version there ever was: a number is never used again, even after a version is taken out.
    new.version_no := (select max(a.version_no) + 1 from attachments a where a.company_id = new.company_id and a.version_of = new.version_of);
    new.folder_id := old_one.folder_id;
    new.legal_hold := old_one.legal_hold;
    new.retention_kind := old_one.retention_kind;
    new.retention_until := old_one.retention_until;
  end if;
  -- A contract and a staff file have no date until someone says when they end; a draft, until it is posted.
  if not new.draft and new.retention_kind not in ('contract', 'hr') then
    new.retention_until := greatest(new.retention_until,
      retention_end((now() at time zone 'Africa/Nairobi')::date, retention_years(new.company_id, new.retention_kind)));
  end if;
  return new;
end $$;
create trigger attachments_shelve before insert on attachments for each row execute function shelve_attachment();

-- As in 0030 (its order and its words), and: removing is refused while a file is kept, for every role
-- (a file added by mistake has its own two functions, below); moving, removing and keeping each ask for their own right here, because the policy below lets in both
-- people who edit the record and people who look after how long files are kept.
create or replace function guard_attachment_update() returns trigger
language plpgsql as $$
declare
  mine boolean;
  least_date date;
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
  if (new.version_of, new.version_no, new.portal_visible, new.added_at, new.erased) is distinct from (old.version_of, old.version_no, old.portal_visible, old.added_at, old.erased) then
    raise exception 'A file''s version can''t change' using errcode = '42501';
  end if;
  if new.draft and not old.draft then
    raise exception 'A posted file can''t go back to a draft' using errcode = '42501';
  end if;

  -- How long it is kept, and holds.
  if (new.retention_kind, new.retention_until, new.legal_hold) is distinct from (old.retention_kind, old.retention_until, old.legal_hold) then
    if not app_can('documents', 'admin') then
      raise exception 'Your role can''t change how long files are kept' using errcode = '42501';
    end if;
    -- A hold covers every version (spread_legal_hold, below): none is added meanwhile.
    if new.legal_hold is distinct from old.legal_hold then
      perform lock_company_files(new.company_id);
    end if;
    -- The API takes an end date up to 50 years ahead, and a rule 30 years at most.
    if new.retention_until is distinct from old.retention_until and (not isfinite(new.retention_until) or new.retention_until > current_date + interval '81 years') then
      raise exception 'That date is too far away' using errcode = '42501';
    end if;
    -- A contract, or a staff file, that ended before today: say_it_ended() alone.
    if new.retention_kind in ('contract', 'hr') and new.retention_until is not null
       and (new.retention_kind, new.retention_until) is distinct from (old.retention_kind, old.retention_until)
       and new.retention_until < retention_end((now() at time zone 'Africa/Nairobi')::date, retention_years(old.company_id, new.retention_kind)) then
      raise exception 'Only the company''s owner says that it has already ended' using errcode = '42501';
    end if;
    if old.draft then
      raise exception 'A file waiting to be posted has no date yet' using errcode = '42501';
    end if;
    if old.retention_until is not null and (new.retention_until is null or new.retention_until < old.retention_until) then
      raise exception 'A date already set never moves earlier' using errcode = '42501';
    end if;
    if old.retention_until is null and old.retention_kind in ('contract', 'hr') and new.retention_kind <> old.retention_kind then
      raise exception 'Say when it ends first' using errcode = '42501';
    end if;
    if (old.invoice_id is not null or old.bill_id is not null) and new.retention_kind <> 'tax_record' then
      raise exception 'Files on invoices and bills are tax records' using errcode = '42501';
    end if;
    if (new.retention_kind, new.retention_until) is distinct from (old.retention_kind, old.retention_until) and new.retention_kind not in ('contract', 'hr') then
      least_date := retention_end((old.added_at at time zone 'Africa/Nairobi')::date, retention_years(old.company_id, new.retention_kind));
      if least_date is not null and (new.retention_until is null or new.retention_until < least_date) then
        raise exception 'That is sooner than this kind of file may go' using errcode = '42501';
      end if;
    end if;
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
    new.retention_until := retention_end((now() at time zone 'Africa/Nairobi')::date, retention_years(new.company_id, new.retention_kind));
  elsif new.comment_id is distinct from old.comment_id or new.activity_id is distinct from old.activity_id then
    raise exception 'A file''s comment or note can''t change' using errcode = '42501';
  end if;

  -- Moving and removing: whoever added it, or whoever edits its record. In the library, removing is for
  -- documents:edit alone.
  mine := old.uploaded_by = app_user_id()
    or attachment_parent_editable(old.project_id, old.task_id, old.lead_id, old.deal_id, old.client_id, old.invoice_id, old.quote_id, old.bill_id, old.supplier_id, old.ticket_id, old.ticket_message_id, old.in_library);
  if new.folder_id is distinct from old.folder_id then
    if not mine then
      raise exception 'A file is moved by whoever added it, or by someone who edits its record' using errcode = '42501';
    end if;
    if new.folder_id is not null then
      perform lock_company_files(new.company_id);
      if not folder_holds(new) then
        raise exception 'That folder isn''t on this record' using errcode = '23514';
      end if;
    end if;
  end if;
  if new.deleted_at is not null then
    if new.deleted_by is distinct from app_user_id() then
      raise exception 'A file is removed in your own name' using errcode = '42501';
    end if;
    if attachment_kept(old.retention_kind, old.retention_until, old.legal_hold) or attachment_kept(new.retention_kind, new.retention_until, new.legal_hold) then
      raise exception 'This file is being kept and can''t be removed yet' using errcode = '42501';
    end if;
    if not mine or (old.in_library and not app_can('documents', 'edit')) then
      raise exception 'A file is removed by whoever added it, or by someone who edits its record' using errcode = '42501';
    end if;
    perform lock_company_files(new.company_id);
  end if;
  return new;
end $$;

-- The versions of a file go together or not at all, so removing never brings an old one back to the top
-- and never leaves a gap. Checked as the transaction ends. (One version added by mistake goes alone.)
create or replace function check_versions_together() returns trigger
language plpgsql as $$
begin
  if exists (select 1 from attachments a where a.company_id = new.company_id and a.version_of = new.version_of and a.deleted_at is null) then
    raise exception 'The versions of a file are removed together' using errcode = '42501';
  end if;
  return null;
end $$;
create constraint trigger attachments_versions_together after update of deleted_at on attachments
  deferrable initially deferred for each row
  when (old.deleted_at is null and new.deleted_at is not null and not new.erased) execute function check_versions_together();

-- A hold on one version is a hold on them all, and so is lifting it, whichever way it was set: otherwise
-- the others could still be taken out.
create or replace function spread_legal_hold() returns trigger
language plpgsql as $$
begin
  update attachments set legal_hold = new.legal_hold
   where company_id = new.company_id and version_of = new.version_of and id <> new.id and deleted_at is null and legal_hold is distinct from new.legal_hold;
  return null;
end $$;
create trigger attachments_hold_spreads after update of legal_hold on attachments for each row
  when (new.legal_hold is distinct from old.legal_hold and new.deleted_at is null) execute function spread_legal_hold();

-- As in 0030, and whoever looks after how long files are kept (documents:admin) reaches the files they
-- can see. What each may then change is the guard's to say.
drop policy attachment_change on attachments;
create policy attachment_change on attachments for update
  using (company_id = app_company_id() and (uploaded_by = app_user_id() or (not draft and app_can('documents', 'admin'))
    or attachment_parent_editable(project_id, task_id, lead_id, deal_id, client_id, invoice_id, quote_id, bill_id, supplier_id, ticket_id, ticket_message_id, in_library)))
  with check (company_id = app_company_id());
grant update (folder_id, retention_kind, retention_until, legal_hold) on attachments to axyon_app;

-- Removing a help desk message takes its files with it (0044), so it waits while one of them is kept.
create or replace function guard_message_with_kept_files() returns trigger
language plpgsql as $$
begin
  if not is_schema_admin() and exists (
    select 1 from attachments a
     where a.company_id = old.company_id and a.ticket_message_id = old.id and a.deleted_at is null
       and attachment_kept(a.retention_kind, a.retention_until, a.legal_hold)) then
    raise exception 'A file on this message is being kept' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger ticket_messages_kept_files before update of removed_at on ticket_messages for each row
  when (old.removed_at is null and new.removed_at is not null) execute function guard_message_with_kept_files();

-- As in 0023, and never a file that is being kept.
create or replace function free_attachment_space(p_drafts_before timestamptz)
returns table (removed_files int, waiting_files int, bytes bigint, counted_bytes bigint)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not app_is_company_owner() then
    raise exception 'Only the company owner can free the space for files' using errcode = '42501';
  end if;
  perform set_config('app.attachment_usage', 'on', true);
  perform set_config('app.attachment_space', 'on', true);
  return query
    with target as (
      select a.id, a.size_bytes, a.deleted_at is null as was_draft,
             (a.deleted_at is null or a.deleted_at > now() - interval '30 days') as counted
        from attachments a
       where a.company_id = app_company_id()
         and a.space_freed_at is null
         and not attachment_kept(a.retention_kind, a.retention_until, a.legal_hold)
         and (a.deleted_at is not null or (a.draft and a.created_at < p_drafts_before))
         for update
    ), freed as (
      update attachments a
         set space_freed_at = now(), space_freed_by = app_user_id(),
             deleted_at = coalesce(a.deleted_at, now()), deleted_by = coalesce(a.deleted_by, app_user_id())
        from target t
       where a.id = t.id and a.company_id = app_company_id()
      returning a.id
    ), purged as (
      delete from attachment_blobs b using target t
       where b.attachment_id = t.id and b.company_id = app_company_id()
      returning b.attachment_id
    )
    select (count(*) filter (where not t.was_draft))::int, (count(*) filter (where t.was_draft))::int,
           coalesce(sum(t.size_bytes), 0)::bigint, coalesce(sum(t.size_bytes) filter (where t.counted), 0)::bigint
      from target t;
  perform set_config('app.attachment_space', '', true);
  perform set_config('app.attachment_usage', '', true);
end $$;

-- ------------------------------------------------- files added by mistake
--
-- AP-026 (24 Dec 2026): personal data put in by mistake must be removable, kept file or not. What stays is
-- one row here for each file: what it was, who added it, who took it out, when and why. No role may write
-- it; the two functions below do, and nobody may change it after.
create table file_erasures (
  attachment_id  uuid primary key,
  company_id     uuid not null references companies(id),
  how            text not null check (how in ('taken_back', 'mistake')),
  -- Null where the name itself had to go: then who removed it, when and why.
  name           text check (length(name) between 1 and 200),
  size_bytes     int not null,
  sha256         bytea not null check (octet_length(sha256) = 32),
  version_no     int not null,
  -- What it was being kept as, and until when.
  kept_as        text not null,
  kept_until     date,
  added_by       uuid not null references users(id),
  added_at       timestamptz not null,
  removed_by     uuid not null references users(id),
  removed_at     timestamptz not null default now(),
  reason         text check (length(btrim(reason)) between 1 and 500),
  name_removed_by  uuid references users(id),
  name_removed_at  timestamptz,
  name_reason      text check (length(btrim(name_reason)) between 1 and 500),
  foreign key (attachment_id, company_id) references attachments (id, company_id),
  constraint file_erasures_says_why check (how = 'taken_back' or reason is not null),
  constraint file_erasures_name check (num_nonnulls(name_removed_by, name_removed_at, name_reason) = case when name is null then 3 else 0 end)
);
alter table file_erasures enable row level security;
alter table file_erasures force row level security;
-- Whoever sees the record the file was on.
create policy file_erasure_read on file_erasures for select using (
  company_id = app_company_id() and exists (select 1 from attachments a where a.id = file_erasures.attachment_id)
);
create policy file_erasure_write on file_erasures for insert to current_user
  with check (current_setting('app.attachment_space', true) = 'on');
create policy file_erasure_name on file_erasures for update to current_user
  using (current_setting('app.attachment_space', true) = 'on') with check (current_setting('app.attachment_space', true) = 'on');
grant select on file_erasures to axyon_app;
-- Final, for every role, but for one thing done once: the name goes, and says who did it, when and why.
create or replace function guard_file_erasure() returns trigger
language plpgsql as $$
begin
  if old.name is null or new.name is not null
     or (to_jsonb(new) - array['name', 'name_removed_by', 'name_removed_at', 'name_reason']) is distinct from (to_jsonb(old) - array['name', 'name_removed_by', 'name_removed_at', 'name_reason']) then
    raise exception 'Axyon: what is on record about a file taken out is not allowed to change' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger file_erasures_final before update on file_erasures for each row execute function guard_file_erasure();
create trigger file_erasures_no_delete before delete on file_erasures for each row execute function forbid_change();
create trigger file_erasures_no_truncate before truncate on file_erasures for each statement execute function forbid_change();

/** Whether a client has the file, or may: shown in their portal, or on a reply to them at the help desk. PT-2 and DOC-3 widen this. */
create or replace function attachment_sent(a attachments) returns boolean
language sql stable as $$
  -- On a message, sent unless it is plainly a staff note.
  select a.portal_visible or (a.ticket_message_id is not null and not exists (select 1 from ticket_messages m where m.id = a.ticket_message_id and m.kind = 'note'))
$$;

-- What both do once each has checked its own rule. Not for any role to call. The file's row stays (its
-- number, its place and who added it); its contents, and its name if asked, are gone for good.
create or replace function erase_file(p_file uuid, p_how text, p_reason text, p_blank_name boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into file_erasures (attachment_id, company_id, how, name, size_bytes, sha256, version_no, kept_as, kept_until, added_by, added_at, removed_by, reason, name_removed_by, name_removed_at, name_reason)
    select a.id, a.company_id, p_how, case when not p_blank_name then a.name end, a.size_bytes, a.sha256, a.version_no, a.retention_kind, a.retention_until, a.uploaded_by, a.added_at, app_user_id(), p_reason,
           case when p_blank_name then app_user_id() end, case when p_blank_name then now() end, case when p_blank_name then p_reason end
      from attachments a where a.id = p_file and a.company_id = app_company_id();
  delete from attachment_blobs b where b.attachment_id = p_file and b.company_id = app_company_id();
  update attachments a
     set erased = true, name = case when p_blank_name then 'Name removed' else a.name end,
         deleted_at = now(), deleted_by = app_user_id(), space_freed_at = now(), space_freed_by = app_user_id()
   where a.id = p_file and a.company_id = app_company_id();
end $$;
revoke all on function erase_file(uuid, text, text, boolean) from public;

-- The file, held still: posted, not removed, in the caller's own company, and not on hold.
create or replace function file_to_erase(p_file uuid) returns attachments
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  a attachments%rowtype;
begin
  if not exists (select 1 from memberships m where m.company_id = app_company_id() and m.user_id = app_user_id() and m.status = 'active') then
    raise exception 'Only someone in the company takes a file out' using errcode = '42501';
  end if;
  perform lock_company_files(app_company_id());
  select * into a from attachments x where x.id = p_file and x.company_id = app_company_id() and x.deleted_at is null and not x.draft for update;
  if not found then
    raise exception 'There is no such file' using errcode = '42501';
  end if;
  if exists (select 1 from attachments x where x.company_id = a.company_id and x.version_of = a.version_of and x.deleted_at is null and x.legal_hold) then
    raise exception 'A file on hold stays until the hold is lifted' using errcode = '42501';
  end if;
  return a;
end $$;
revoke all on function file_to_erase(uuid) from public;

/** Take back a file added in the last 24 hours: whoever added it, or the company's owner, unless it is on hold or a client has it. */
create or replace function take_back_file(p_file uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  a attachments%rowtype;
begin
  perform set_config('app.attachment_usage', 'on', true);
  perform set_config('app.attachment_space', 'on', true);
  -- No such file, somebody else's and one on hold all answer the same: this reads past the policies, so it
  -- must not tell anyone which ids are files. (The API says more to people who can see the file.)
  begin
    a := file_to_erase(p_file);
  exception when insufficient_privilege then
    a := null;
  end;
  if a.id is null or (a.uploaded_by <> app_user_id() and not app_is_company_owner()) then
    raise exception 'There is no such file for you to take back' using errcode = '42501';
  end if;
  if a.added_at <= now() - interval '24 hours' then
    raise exception 'A file can be taken back for 24 hours' using errcode = '42501';
  end if;
  if attachment_sent(a) then
    raise exception 'A client has this file' using errcode = '42501';
  end if;
  perform erase_file(p_file, 'taken_back', null, false);
  perform set_config('app.attachment_space', '', true);
  perform set_config('app.attachment_usage', '', true);
end $$;

/** Take out a file added by mistake, at any time: the company's owner alone, with a reason; and its name too, if the name is the trouble. */
create or replace function erase_mistaken_file(p_file uuid, p_reason text, p_blank_name boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not app_is_company_owner() then
    raise exception 'Only the company''s owner takes out a file added by mistake' using errcode = '42501';
  end if;
  if p_reason is null or length(btrim(p_reason)) not between 1 and 500 then
    raise exception 'Say why the file is taken out' using errcode = '23514';
  end if;
  perform set_config('app.attachment_usage', 'on', true);
  perform set_config('app.attachment_space', 'on', true);
  perform file_to_erase(p_file);
  perform erase_file(p_file, 'mistake', btrim(p_reason), coalesce(p_blank_name, false));
  perform set_config('app.attachment_space', '', true);
  perform set_config('app.attachment_usage', '', true);
end $$;
/** Remove the name of a file already taken out, because the name itself is personal: the company's owner alone, with a reason, once. */
create or replace function remove_file_name(p_file uuid, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not app_is_company_owner() then
    raise exception 'Only the company''s owner removes a file''s name' using errcode = '42501';
  end if;
  if p_reason is null or length(btrim(p_reason)) not between 1 and 500 then
    raise exception 'Say why the name is removed' using errcode = '23514';
  end if;
  perform set_config('app.attachment_usage', 'on', true);
  perform set_config('app.attachment_space', 'on', true);
  -- The file first: the record of it can be read only through it.
  update attachments a set name = 'Name removed' where a.id = p_file and a.company_id = app_company_id() and a.erased;
  update file_erasures e set name = null, name_removed_by = app_user_id(), name_removed_at = now(), name_reason = btrim(p_reason)
   where e.attachment_id = p_file and e.company_id = app_company_id() and e.name is not null;
  if not found then
    raise exception 'There is no such name to remove' using errcode = '42501';
  end if;
  perform set_config('app.attachment_space', '', true);
  perform set_config('app.attachment_usage', '', true);
end $$;
revoke all on function remove_file_name(uuid, text) from public;
grant execute on function remove_file_name(uuid, text) to axyon_app;
revoke all on function take_back_file(uuid) from public;
revoke all on function erase_mistaken_file(uuid, text, boolean) from public;
grant execute on function take_back_file(uuid) to axyon_app;
grant execute on function erase_mistaken_file(uuid, text, boolean) to axyon_app;

-- ------------------------------------------------ ended before it was said
--
-- Saying that a contract, or someone's employment, ended before today can free a file at once. So it is the
-- owner's alone, with a reason, and stays on record. Nobody writes here but say_it_ended().
create table file_past_ends (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  -- The file's first version: the date is for them all.
  file_id     uuid not null,
  kind        text not null check (kind in ('contract', 'hr')),
  ends_on     date not null,
  kept_until  date not null,
  reason      text not null check (length(btrim(reason)) between 1 and 500),
  said_by     uuid not null references users(id),
  said_at     timestamptz not null default now(),
  foreign key (file_id, company_id) references attachments (id, company_id)
);
create index file_past_ends_file on file_past_ends (company_id, file_id);
alter table file_past_ends enable row level security;
alter table file_past_ends force row level security;
create policy file_past_end_read on file_past_ends for select using (
  company_id = app_company_id() and exists (select 1 from attachments a where a.id = file_past_ends.file_id)
);
create policy file_past_end_write on file_past_ends for insert to current_user
  with check (current_setting('app.attachment_space', true) = 'on');
grant select on file_past_ends to axyon_app;
create trigger file_past_ends_final before update or delete on file_past_ends for each row execute function forbid_change();
create trigger file_past_ends_no_truncate before truncate on file_past_ends for each statement execute function forbid_change();

create or replace function say_it_ended(p_file uuid, p_kind text, p_ends_on date, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  a attachments%rowtype;
  until date;
begin
  if not app_is_company_owner() then
    raise exception 'Only the company''s owner says that it has already ended' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('contract', 'hr') or p_ends_on is null or not isfinite(p_ends_on) or p_ends_on < date '1990-01-01'
     or p_ends_on >= (now() at time zone 'Africa/Nairobi')::date or p_reason is null or length(btrim(p_reason)) not between 1 and 500 then
    raise exception 'Give the kind, the day it ended, and why it is only said now' using errcode = '23514';
  end if;
  perform set_config('app.attachment_usage', 'on', true);
  perform set_config('app.attachment_space', 'on', true);
  perform lock_company_files(app_company_id());
  select * into a from attachments x where x.id = p_file and x.company_id = app_company_id() and x.deleted_at is null and not x.draft for update;
  if not found or a.invoice_id is not null or a.bill_id is not null
     or (a.retention_until is null and a.retention_kind in ('contract', 'hr') and a.retention_kind <> p_kind) then
    raise exception 'There is no such contract or staff file' using errcode = '42501';
  end if;
  until := retention_end(p_ends_on, retention_years(a.company_id, p_kind));
  if exists (select 1 from attachments x where x.company_id = a.company_id and x.version_of = a.version_of and x.deleted_at is null and x.retention_until > until) then
    raise exception 'A date already set never moves earlier' using errcode = '42501';
  end if;
  update attachments x set retention_kind = p_kind, retention_until = until
   where x.company_id = a.company_id and x.version_of = a.version_of and x.deleted_at is null;
  insert into file_past_ends (company_id, file_id, kind, ends_on, kept_until, reason, said_by)
    values (a.company_id, a.version_of, p_kind, p_ends_on, until, btrim(p_reason), app_user_id());
  perform set_config('app.attachment_space', '', true);
  perform set_config('app.attachment_usage', '', true);
end $$;
revoke all on function say_it_ended(uuid, text, date, text) from public;
grant execute on function say_it_ended(uuid, text, date, text) to axyon_app;

-- ---------------------------------------------------------- folders: guard

-- Which ceiling one more folder would pass: 'record', 'person' or none. It counts past the policies, so what
-- someone can no longer see still counts, and answers nothing else.
create policy folder_tally on file_folders for select to current_user
  using (current_setting('app.attachment_usage', true) = 'on');
create or replace function folder_ceiling(n file_folders) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  hit text;
begin
  -- Only about the caller's own row: it says nothing of another company, or of what somebody else has made.
  if n.company_id is distinct from app_company_id() or n.created_by is distinct from app_user_id() then
    return null;
  end if;
  perform set_config('app.attachment_usage', 'on', true);
  if (select count(*) from file_folders f where f.company_id = n.company_id and f.archived_at is null
        and (f.project_id, f.task_id, f.lead_id, f.deal_id, f.client_id, f.invoice_id, f.quote_id, f.bill_id, f.supplier_id, f.ticket_id, f.in_library)
            is not distinct from
            (n.project_id, n.task_id, n.lead_id, n.deal_id, n.client_id, n.invoice_id, n.quote_id, n.bill_id, n.supplier_id, n.ticket_id, n.in_library)) >= 200 then
    hit := 'record';
  elsif (select count(*) from file_folders f where f.company_id = n.company_id and f.created_by = n.created_by and f.created_at > now() - interval '24 hours') >= 200 then
    hit := 'person';
  end if;
  perform set_config('app.attachment_usage', '', true);
  return hit;
end $$;
revoke all on function folder_ceiling(file_folders) from public;
grant execute on function folder_ceiling(file_folders) to axyon_app;

create or replace function guard_file_folder() returns trigger
language plpgsql as $$
declare
  up file_folders%rowtype;
  depth int := 1;
  ceiling text;
begin
  perform lock_company_files(new.company_id);
  if tg_op = 'INSERT' then
    -- Far more than anyone needs, and an end to filling the table: 200 folders on one record, and 200 made
    -- by one person in a day, put away or not.
    new.created_at := now();
    ceiling := folder_ceiling(new);
    if ceiling = 'record' then
      raise exception 'A record holds up to 200 folders' using errcode = '23514';
    elsif ceiling = 'person' then
      raise exception 'One person makes up to 200 folders in a day' using errcode = '23514';
    end if;
    if new.parent_folder_id is not null then
      select * into up from file_folders f where f.id = new.parent_folder_id and f.company_id = new.company_id;
      if not found or up.archived_at is not null
         or (new.project_id, new.task_id, new.lead_id, new.deal_id, new.client_id, new.invoice_id, new.quote_id, new.bill_id, new.supplier_id, new.ticket_id, new.in_library)
            is distinct from
            (up.project_id, up.task_id, up.lead_id, up.deal_id, up.client_id, up.invoice_id, up.quote_id, up.bill_id, up.supplier_id, up.ticket_id, up.in_library) then
        raise exception 'A folder goes inside a folder of the same record' using errcode = '23514';
      end if;
      -- A folder never moves, so going up always ends.
      loop
        depth := depth + 1;
        if depth > 5 then
          raise exception 'Folders go five deep at most' using errcode = '23514';
        end if;
        exit when up.parent_folder_id is null;
        select * into up from file_folders f where f.id = up.parent_folder_id and f.company_id = new.company_id;
      end loop;
    end if;
    return new;
  end if;
  if (to_jsonb(new) - array['name', 'archived_at']) is distinct from (to_jsonb(old) - array['name', 'archived_at']) then
    raise exception 'A folder keeps its place' using errcode = '42501';
  end if;
  if old.archived_at is not null then
    raise exception 'A folder that was put away can''t be changed' using errcode = '42501';
  end if;
  if new.archived_at is not null then
    if exists (select 1 from attachments a where a.company_id = new.company_id and a.folder_id = new.id and a.deleted_at is null)
       or exists (select 1 from file_folders f where f.company_id = new.company_id and f.parent_folder_id = new.id and f.archived_at is null) then
      raise exception 'Only an empty folder can be put away' using errcode = '23514';
    end if;
    new.archived_at := now();
  end if;
  return new;
end $$;
create trigger file_folders_guard before insert or update on file_folders for each row execute function guard_file_folder();
create trigger file_folders_no_truncate before truncate on file_folders for each statement execute function forbid_change();

-- ----------------------------------------------------------- who opened it

create table file_opens (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  attachment_id   uuid not null,
  user_id         uuid references users(id),
  -- PT-1 adds its key with its table. Until then nobody can write it.
  portal_user_id  uuid,
  day             date not null,
  opens           int not null default 1 check (opens >= 1),
  last_at         timestamptz not null default now(),
  foreign key (attachment_id, company_id) references attachments (id, company_id),
  unique (attachment_id, user_id, day),
  unique (attachment_id, portal_user_id, day),
  check (num_nonnulls(user_id, portal_user_id) = 1)
);
alter table file_opens enable row level security;
alter table file_opens force row level security;
-- Shown to whoever edits the file's record. A person's own rows too: counting the same day again needs it.
create policy file_open_read on file_opens for select using (
  company_id = app_company_id() and (user_id = app_user_id() or exists (
    select 1 from attachments a where a.id = file_opens.attachment_id
       and attachment_parent_editable(a.project_id, a.task_id, a.lead_id, a.deal_id, a.client_id, a.invoice_id, a.quote_id, a.bill_id, a.supplier_id, a.ticket_id, a.ticket_message_id, a.in_library)))
);
create policy file_open_add on file_opens for insert with check (
  company_id = app_company_id() and user_id = app_user_id()
  and exists (select 1 from attachments a where a.id = file_opens.attachment_id and a.deleted_at is null)
);
create policy file_open_count on file_opens for update
  using (company_id = app_company_id() and user_id = app_user_id()) with check (company_id = app_company_id() and user_id = app_user_id());
grant select on file_opens to axyon_app;
grant insert (company_id, attachment_id, user_id) on file_opens to axyon_app;
grant update (opens) on file_opens to axyon_app;

-- The day, the time and the count are the database's: a row counts up by one, today, and nothing else.
create or replace function guard_file_open() returns trigger
language plpgsql as $$
declare
  today date := (now() at time zone 'Africa/Nairobi')::date;
begin
  if tg_op = 'INSERT' then
    new.day := today;
    new.opens := 1;
  else
    if old.day <> today or (to_jsonb(new) - 'opens') is distinct from (to_jsonb(old) - 'opens') then
      raise exception 'What was opened, by whom and when, is never rewritten' using errcode = '42501';
    end if;
    new.opens := old.opens + 1;
  end if;
  new.last_at := now();
  return new;
end $$;
create trigger file_opens_guard before insert or update on file_opens for each row execute function guard_file_open();
create trigger file_opens_no_truncate before truncate on file_opens for each statement execute function forbid_change();

-- ------------------------------------------------- existing companies today
--
-- Exactly the new grants SYSTEM_ROLES gives each standard role (services/permissions.ts;
-- test/upgrade-backfill.test.ts checks it), as 0044 does. Only inserts.
do $$
declare
  grants text[] := array[
    'Accountant:documents:view', 'Accountant:documents:create', 'Billing:documents:view', 'Billing:documents:create',
    'Sales:documents:view', 'Sales:documents:create', 'Project manager:documents:view', 'Project manager:documents:create',
    'Support agent:documents:view', 'Support agent:documents:create', 'Viewer:documents:view',
    'Owner:documents:view', 'Owner:documents:create', 'Owner:documents:edit', 'Owner:documents:approve', 'Owner:documents:export', 'Owner:documents:delete', 'Owner:documents:admin'
  ];
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, split_part(g.x, ':', 2), split_part(g.x, ':', 3)
    from roles r join unnest(grants) as g(x) on split_part(g.x, ':', 1) = r.name
   where r.is_system
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = split_part(g.x, ':', 2) and p.action = split_part(g.x, ':', 3));

  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
