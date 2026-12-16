-- 0023: space for files, shared fairly (security review of UI round 2, M1 and L3).
--
-- One member could fill the company's 2 GB of space for files in a few minutes and, by removing what
-- they added, keep everyone's uploads refused for 30 days, with nobody able to free the space. Now:
--   * each person may add at most 250 MB of files in any 24 hours, whatever happens to them after;
--     the API checks it under the same lock as the company's space, and this function counts it;
--   * the owner sees who holds the space, and may free the space held by removed files and by files
--     added for a comment or note that was never posted within a day. Their bytes are deleted from
--     the database; the file's row stays, with who added and removed it, and who freed it and when;
--   * a draft file can be posted only onto the poster's own comment or note (L3).
--
-- Forward-safe: two new nullable columns, a new check that every existing row meets (both null),
-- new functions and policies, and a stricter trigger. No backfill. Code from before this migration
-- never names the new columns and keeps working.

begin;

-- ---------------------------------------------------------- freed space

alter table attachments add column space_freed_at timestamptz;
alter table attachments add column space_freed_by uuid references users(id);
-- Only a removed file has its space freed (a stale draft is removed as its space is freed).
alter table attachments add constraint attachments_space_freed
  check ((space_freed_at is null) = (space_freed_by is null) and (space_freed_at is null or deleted_at is not null));

-- The company's count, as in 0020, leaving out files whose space the owner has freed.
create or replace function attachment_bytes_used() returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  used bigint;
begin
  perform set_config('app.attachment_usage', 'on', true);
  select coalesce(sum(a.size_bytes), 0) into used
    from attachments a
   where a.company_id = app_company_id()
     and a.space_freed_at is null
     and (a.deleted_at is null or a.deleted_at > now() - interval '30 days');
  perform set_config('app.attachment_usage', '', true);
  return used;
end $$;

-- What the signed-in person added since a moment (the API passes 24 hours ago, by its own clock, the
-- clock created_at is written with): every file, posted, waiting, removed or freed, whoever can see
-- it now. Only the caller's own total, in the caller's own company.
create or replace function attachment_bytes_added_since(p_since timestamptz) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  added bigint;
begin
  perform set_config('app.attachment_usage', 'on', true);
  select coalesce(sum(a.size_bytes), 0) into added
    from attachments a
   where a.company_id = app_company_id()
     and a.uploaded_by = app_user_id()
     and a.created_at > p_since;
  perform set_config('app.attachment_usage', '', true);
  return added;
end $$;

-- Who holds the space, for the owner alone: per person who ever added a file, the bytes in files
-- shown, in files waiting for a comment or note (and of those, waiting since before p_since), in
-- removed files still counted, and what they added since p_since. Nothing about any file itself.
create or replace function attachment_space_by_person(p_since timestamptz)
returns table (user_id uuid, shown bigint, waiting bigint, waiting_stale bigint, removed bigint, added_recently bigint)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not app_is_company_owner() then
    raise exception 'Only the company owner sees who uses the space for files' using errcode = '42501';
  end if;
  perform set_config('app.attachment_usage', 'on', true);
  return query
    select a.uploaded_by,
           coalesce(sum(a.size_bytes) filter (where a.deleted_at is null and not a.draft), 0)::bigint,
           coalesce(sum(a.size_bytes) filter (where a.deleted_at is null and a.draft), 0)::bigint,
           coalesce(sum(a.size_bytes) filter (where a.deleted_at is null and a.draft and a.created_at < p_since), 0)::bigint,
           coalesce(sum(a.size_bytes) filter (where a.deleted_at > now() - interval '30 days' and a.space_freed_at is null), 0)::bigint,
           coalesce(sum(a.size_bytes) filter (where a.created_at > p_since), 0)::bigint
      from attachments a
     where a.company_id = app_company_id()
     group by a.uploaded_by;
  perform set_config('app.attachment_usage', '', true);
end $$;

-- Free the space held by removed files (any age: their bytes are deleted too) and by drafts added
-- before p_drafts_before (the API passes a day ago) and never posted, which are removed as they are
-- freed. The owner alone. Returns what was freed, for the audit trail the API writes.
create policy attachment_space_free on attachments for update to current_user
  using (current_setting('app.attachment_space', true) = 'on')
  with check (current_setting('app.attachment_space', true) = 'on');
create policy attachment_blob_space_read on attachment_blobs for select to current_user
  using (current_setting('app.attachment_space', true) = 'on');
create policy attachment_blob_space_free on attachment_blobs for delete to current_user
  using (current_setting('app.attachment_space', true) = 'on');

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

revoke all on function attachment_bytes_added_since(timestamptz) from public;
revoke all on function attachment_space_by_person(timestamptz) from public;
revoke all on function free_attachment_space(timestamptz) from public;
grant execute on function attachment_bytes_added_since(timestamptz) to axyon_app;
grant execute on function attachment_space_by_person(timestamptz) to axyon_app;
grant execute on function free_attachment_space(timestamptz) to axyon_app;

-- ------------------------------------------------- posting a draft (L3)

-- As in 0020, and a draft goes only onto a comment or note its own poster wrote (the API never did
-- otherwise; now the database refuses it too).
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

commit;
