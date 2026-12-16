-- 0020: files on tasks and their comments, on projects, and on CRM leads, deals and their notes.
--
-- One shared feature for every module. A file hangs on exactly one record: a project, a task (directly,
-- or through one of its comments), a lead or a deal (directly, or through one of its calls, meetings,
-- notes or follow-ups). Whoever can see that record can see its files; whoever can comment on it or
-- edit it can add files. Checked twice: in the API and here, with row-level security.
--
-- The bytes live in their own table, so a list of files never reads them. Nothing is ever deleted:
-- removing a file marks it removed (who and when), and its bytes can then no longer be read.
--
-- Forward-safe: two new tables, three new unique keys on existing tables (each covering its primary
-- key, so no existing row can break them), and a looser check on comment text (a comment may now be
-- files only). No backfill.

begin;

-- So a file can point at a comment of the same task, and a note of the same lead or deal, in the same company.
alter table task_comments add constraint task_comments_id_task_company unique (id, task_id, company_id);
alter table crm_activities add constraint crm_activities_id_lead_company unique (id, lead_id, company_id);
alter table crm_activities add constraint crm_activities_id_deal_company unique (id, deal_id, company_id);

-- A comment may be only files (a pasted screenshot with nothing to add). The API still refuses a
-- comment with neither words nor files.
alter table task_comments drop constraint task_comments_body_check;
alter table task_comments add constraint task_comments_body_check check (length(body) <= 2000);

-- ------------------------------------------------------------- attachments

create table attachments (
  id           uuid primary key,
  company_id   uuid not null references companies(id),
  -- Where it hangs: exactly one of project, task, lead and deal.
  project_id   uuid,
  task_id      uuid,
  lead_id      uuid,
  deal_id      uuid,
  -- Optionally, the comment (on a task) or the note, call, meeting or follow-up (on a lead or deal).
  comment_id   uuid,
  activity_id  uuid,
  -- Uploaded for a comment or note not posted yet: only the person who added it sees it.
  draft        boolean not null default false,
  -- The name shown, cleaned on the way in. The type comes from the bytes, never from the name.
  name         text not null check (length(name) between 1 and 200 and name !~ '[[:cntrl:]/\\]'),
  kind         text not null check (kind in ('image', 'pdf', 'word', 'excel', 'powerpoint', 'csv', 'text', 'email')),
  mime         text not null check (mime in (
                 'image/png', 'image/jpeg', 'application/pdf',
                 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                 'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                 'text/csv', 'text/plain', 'message/rfc822', 'application/vnd.ms-outlook')),
  size_bytes   int  not null check (size_bytes between 1 and 10485760),
  sha256       bytea not null check (octet_length(sha256) = 32),
  width        int check (width is null or width between 1 and 10000),
  height       int check (height is null or height between 1 and 10000),
  uploaded_by  uuid not null references users(id),
  created_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  deleted_by   uuid references users(id),
  unique (id, company_id),
  foreign key (project_id, company_id) references projects (id, company_id),
  foreign key (task_id, company_id) references tasks (id, company_id),
  foreign key (lead_id, company_id) references crm_leads (id, company_id),
  foreign key (deal_id, company_id) references crm_deals (id, company_id),
  foreign key (comment_id, task_id, company_id) references task_comments (id, task_id, company_id),
  foreign key (activity_id, lead_id, company_id) references crm_activities (id, lead_id, company_id),
  foreign key (activity_id, deal_id, company_id) references crm_activities (id, deal_id, company_id),
  check (num_nonnulls(project_id, task_id, lead_id, deal_id) = 1),
  check (comment_id is null or task_id is not null),
  check (activity_id is null or lead_id is not null or deal_id is not null),
  check (not draft or (comment_id is null and activity_id is null and project_id is null)),
  check ((deleted_at is null) = (deleted_by is null)),
  check ((kind = 'image') = (width is not null and height is not null))
);
create index attachments_project on attachments (company_id, project_id) where project_id is not null;
create index attachments_task on attachments (company_id, task_id) where task_id is not null;
create index attachments_lead on attachments (company_id, lead_id) where lead_id is not null;
create index attachments_deal on attachments (company_id, deal_id) where deal_id is not null;
create index attachments_comment on attachments (company_id, comment_id) where comment_id is not null;
create index attachments_activity on attachments (company_id, activity_id) where activity_id is not null;
create index attachments_drafts on attachments (company_id, uploaded_by) where draft and deleted_at is null;

-- The bytes, one row per file, never changed.
create table attachment_blobs (
  attachment_id  uuid primary key,
  company_id     uuid not null references companies(id),
  bytes          bytea not null check (octet_length(bytes) between 1 and 10485760),
  foreign key (attachment_id, company_id) references attachments (id, company_id)
);

-- ------------------------------------------------------------------ rules

-- Whether the signed-in person can see the record a file hangs on. Runs as the caller, so the
-- projects' and tasks' own policies decide (a task is visible to people with projects:view, its
-- assignee and its creator). Files directly on a project need projects:view: someone who sees a
-- project only because a task in it is theirs sees its name, not its files.
create or replace function attachment_parent_visible(p_project uuid, p_task uuid, p_lead uuid, p_deal uuid) returns boolean
language sql stable as $$
  select case
    when p_project is not null then app_can('projects', 'view') and exists (select 1 from projects p where p.id = p_project)
    when p_task is not null then exists (select 1 from tasks t where t.id = p_task)
    when p_lead is not null then app_can('crm', 'view') and exists (select 1 from crm_leads l where l.id = p_lead)
    when p_deal is not null then app_can('crm', 'view') and exists (select 1 from crm_deals d where d.id = p_deal)
    else false
  end
$$;

-- Whether the signed-in person may add a file there: whoever may comment on it or edit it. Anyone who
-- sees a task may comment on it; a project needs projects:edit; a lead or deal needs crm:create (the
-- right to add a note to it).
create or replace function attachment_parent_addable(p_project uuid, p_task uuid, p_lead uuid, p_deal uuid) returns boolean
language sql stable as $$
  select case
    when p_project is not null then app_can('projects', 'edit') and attachment_parent_visible(p_project, null, null, null)
    when p_task is not null then attachment_parent_visible(null, p_task, null, null)
    when p_lead is not null or p_deal is not null then app_can('crm', 'create') and attachment_parent_visible(null, null, p_lead, p_deal)
    else false
  end
$$;

-- Whether the signed-in person edits that record, and so may remove anyone's file on it (the person
-- who added a file may always remove it). A task: projects:edit, or its creator as the API decides.
create or replace function attachment_parent_editable(p_project uuid, p_task uuid, p_lead uuid, p_deal uuid) returns boolean
language sql stable as $$
  select case
    when p_project is not null then app_can('projects', 'edit')
    when p_task is not null then app_can('projects', 'edit') or exists (
      select 1 from tasks t
       where t.id = p_task and t.created_by = app_user_id()
         and (app_can('projects', 'create') or (t.project_id is null and t.assignee_id = app_user_id())))
    when p_lead is not null or p_deal is not null then app_can('crm', 'edit')
    else false
  end
$$;

-- What may change on a file: a draft is posted once, by the person who added it, onto a comment or
-- note; a file is removed once, by someone allowed to, and stays removed. Nothing else (the column
-- grants below already keep the file itself, its name and its place unchangeable).
create or replace function guard_attachment_update() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if old.deleted_at is not null then
    raise exception 'A removed file can''t be changed' using errcode = '42501';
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
  elsif new.comment_id is distinct from old.comment_id or new.activity_id is distinct from old.activity_id then
    raise exception 'A file''s comment or note can''t change' using errcode = '42501';
  end if;
  if new.deleted_at is not null and new.deleted_by is distinct from app_user_id() then
    raise exception 'A file is removed in your own name' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger attachments_guard before update on attachments
  for each row execute function guard_attachment_update();

-- At most five files on one comment or note, as the API says.
create or replace function limit_attachments_per_post() returns trigger
language plpgsql as $$
begin
  if new.deleted_at is null and new.comment_id is not null
     and (select count(*) from attachments a where a.comment_id = new.comment_id and a.id <> new.id and a.deleted_at is null) >= 5 then
    raise exception 'A comment can carry up to 5 files' using errcode = '23514';
  end if;
  if new.deleted_at is null and new.activity_id is not null
     and (select count(*) from attachments a where a.activity_id = new.activity_id and a.id <> new.id and a.deleted_at is null) >= 5 then
    raise exception 'A note can carry up to 5 files' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger attachments_per_post before insert or update of comment_id, activity_id on attachments
  for each row execute function limit_attachments_per_post();

-- -------------------------------------------------------------- isolation

alter table attachments enable row level security;
alter table attachments force row level security;
-- Drafts: only the person who added them. Posted files: whoever sees the record. Removed files stay
-- listed here (who removed what), but their bytes can't be read (see attachment_blobs).
create policy attachment_read on attachments for select using (
  company_id = app_company_id()
  and case when draft then uploaded_by = app_user_id() else attachment_parent_visible(project_id, task_id, lead_id, deal_id) end
);
create policy attachment_add on attachments for insert with check (
  company_id = app_company_id() and uploaded_by = app_user_id() and deleted_at is null and deleted_by is null
  and comment_id is null and activity_id is null
  and attachment_parent_addable(project_id, task_id, lead_id, deal_id)
);
create policy attachment_change on attachments for update
  using (company_id = app_company_id() and (uploaded_by = app_user_id() or attachment_parent_editable(project_id, task_id, lead_id, deal_id)))
  with check (company_id = app_company_id());

alter table attachment_blobs enable row level security;
alter table attachment_blobs force row level security;
-- The bytes follow their file, and only while it isn't removed.
create policy attachment_blob_read on attachment_blobs for select using (
  company_id = app_company_id()
  and exists (select 1 from attachments a where a.id = attachment_blobs.attachment_id and a.deleted_at is null)
);
create policy attachment_blob_add on attachment_blobs for insert with check (
  company_id = app_company_id()
  and exists (select 1 from attachments a where a.id = attachment_blobs.attachment_id and a.uploaded_by = app_user_id() and a.deleted_at is null)
);

-- Read and add; post a draft and remove a file. No delete, and the bytes never change.
grant select, insert on attachments, attachment_blobs to axyon_app;
grant update (draft, comment_id, activity_id, deleted_at, deleted_by) on attachments to axyon_app;

-- ------------------------------------------------------------ space used

-- How many bytes the current company's files take, every file counted whoever can see it: what is
-- shown, drafts, and files removed in the last 30 days (so adding and removing can't fill the
-- database faster than the allowance). Returns one number for the caller's own company only. As in
-- 0019, the function's owner reads past the policies through one setting it switches on and off.
create policy attachment_usage on attachments for select to current_user
  using (current_setting('app.attachment_usage', true) = 'on');

create or replace function attachment_bytes_used() returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  used bigint;
begin
  perform set_config('app.attachment_usage', 'on', true);
  select coalesce(sum(a.size_bytes), 0) into used
    from attachments a
   where a.company_id = app_company_id()
     and (a.deleted_at is null or a.deleted_at > now() - interval '30 days');
  perform set_config('app.attachment_usage', '', true);
  return used;
end $$;

revoke all on function attachment_bytes_used() from public;
grant execute on function attachment_bytes_used() to axyon_app;

commit;
