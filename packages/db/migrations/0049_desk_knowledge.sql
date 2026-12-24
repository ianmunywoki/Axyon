-- 0049: saved replies and help articles (design, section 4, part SD-3).
--
--   * canned_replies: text a person puts into a reply and can change before it goes. On screen a "saved
--     reply". One's own, or shared with everyone who answers requests. Plain text, with three names that
--     Axyon fills in (the client, the request's number, the writer) and no others.
--   * kb_articles and kb_article_versions: help articles, for staff or for clients. What an article says is
--     in its versions, which never change: a correction is a new version. Clients or staff read the one
--     version that was published, and nothing written later until that is published too.
--   * Publishing for clients needs desk:approve; for staff, desk:edit. The version a person names is the
--     version that is published, so nothing slips in between reading it and publishing it.
--   * kb_article_reads: how often each article was opened on each day. A count, never who.
--
-- Nothing here is open to clients yet: the portal (PT-2) adds its own way to read articles that are
-- published and for clients.
--
-- Forward-safe: new tables only, no grant to any role changes, nothing existing is re-created. Rollback:
-- revert the code; leaving 0049 applied is harmless.

begin;

-- ----------------------------------------------------------- saved replies

create table canned_replies (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  title        text not null check (length(btrim(title)) > 0 and length(title) <= 120 and title !~ '[[:cntrl:]]' and not has_hidden_characters(title)),
  -- Two curly brackets only ever mean one of the three names. Anything else would reach a client as typed.
  body         text not null check (length(btrim(body)) > 0 and length(body) <= 5000 and body !~ '[\u0001-\u0008\u000B-\u001F\u007F-\u009F]' and not has_hidden_characters(body)
                                    and replace(replace(replace(body, '{{client.name}}', ' '), '{{ticket.number}}', ' '), '{{my.name}}', ' ') !~ '\{\{|\}\}'),
  shared       boolean not null default false,
  owner_id     uuid not null,
  archived_at  timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (id, company_id),
  foreign key (company_id, owner_id) references memberships (company_id, user_id)
);
create index canned_replies_owner on canned_replies (company_id, owner_id);

-- ----------------------------------------------------------- help articles

create table kb_articles (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies(id),
  audience            text not null check (audience in ('staff', 'clients')),
  status              text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  -- The version people read, while the article is published.
  current_version_id  uuid,
  created_by          uuid not null references users(id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (id, company_id),
  check ((status = 'published') = (current_version_id is not null))
);
create index kb_articles_company on kb_articles (company_id, status);

create table kb_article_versions (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  article_id    uuid not null,
  number        int  not null check (number > 0),
  -- The title and category are part of what is published, so they can't change under a published article.
  title         text not null check (length(btrim(title)) > 0 and length(title) <= 200 and title !~ '[[:cntrl:]]' and not has_hidden_characters(title)),
  category      text check (category is null or (length(btrim(category)) > 0 and length(category) <= 60 and category !~ '[[:cntrl:]]' and not has_hidden_characters(category))),
  -- Text with a few marks (headings, lists, bold, links), turned into page elements by the web app. Never HTML.
  body          text not null check (length(btrim(body)) > 0 and length(body) <= 50000 and body !~ '[\u0001-\u0008\u000B-\u001F\u007F-\u009F]' and not has_hidden_characters(body)),
  created_by    uuid not null references users(id),
  created_at    timestamptz not null default now(),
  -- When it was last published and by whom. Written by stamp_published_version alone.
  published_by  uuid references users(id),
  published_at  timestamptz,
  unique (id, article_id, company_id),
  unique (article_id, number),
  foreign key (article_id, company_id) references kb_articles (id, company_id),
  check ((published_by is null) = (published_at is null))
);
create index kb_article_versions_by_author on kb_article_versions (company_id, created_by, created_at);

-- An article shows one of its own versions.
alter table kb_articles add constraint kb_articles_current_version
  foreign key (current_version_id, id, company_id) references kb_article_versions (id, article_id, company_id);

create table kb_article_reads (
  company_id  uuid not null references companies(id),
  article_id  uuid not null,
  day         date not null,
  opens       int  not null check (opens > 0),
  primary key (article_id, day),
  foreign key (article_id, company_id) references kb_articles (id, company_id)
);
create index kb_article_reads_day on kb_article_reads (company_id, day);

-- --------------------------------------------------------------- isolation

-- One's own, and the shared ones, for people who answer requests or look after the shared ones.
alter table canned_replies enable row level security;
alter table canned_replies force row level security;
create policy company_isolation on canned_replies
  using (company_id = app_company_id() and (owner_id = app_user_id() or shared) and (app_can('desk', 'create') or app_can('desk', 'edit')))
  with check (company_id = app_company_id() and (owner_id = app_user_id() or shared) and (app_can('desk', 'create') or app_can('desk', 'edit')));

-- Whoever sees the help desk reads what is published. Drafts and archived articles are for the people who
-- write and publish them.
alter table kb_articles enable row level security;
alter table kb_articles force row level security;
create policy company_isolation on kb_articles
  using (company_id = app_company_id() and app_can('desk', 'view') and (status = 'published' or app_can('desk', 'edit') or app_can('desk', 'approve')))
  with check (company_id = app_company_id() and app_can('desk', 'view') and (status = 'published' or app_can('desk', 'edit') or app_can('desk', 'approve')));

-- The subquery runs under the policy above. A reader sees the published version and no other.
alter table kb_article_versions enable row level security;
alter table kb_article_versions force row level security;
create policy company_isolation on kb_article_versions
  using (company_id = app_company_id() and exists (select 1 from kb_articles a where a.id = kb_article_versions.article_id
         and (a.current_version_id = kb_article_versions.id or app_can('desk', 'edit') or app_can('desk', 'approve'))))
  with check (company_id = app_company_id() and exists (select 1 from kb_articles a where a.id = kb_article_versions.article_id
         and (a.current_version_id = kb_article_versions.id or app_can('desk', 'edit') or app_can('desk', 'approve'))));

alter table kb_article_reads enable row level security;
alter table kb_article_reads force row level security;
create policy company_isolation on kb_article_reads
  using (company_id = app_company_id() and exists (select 1 from kb_articles a where a.id = kb_article_reads.article_id))
  with check (company_id = app_company_id() and exists (select 1 from kb_articles a where a.id = kb_article_reads.article_id));

-- The database gives every id, number and time. Versions and reads have no update at all, and nothing here
-- is ever deleted.
grant select on canned_replies, kb_articles, kb_article_versions, kb_article_reads to axyon_app;
grant insert (company_id, title, body, shared, owner_id), update (title, body, shared, archived_at) on canned_replies to axyon_app;
grant insert (company_id, audience, created_by), update (audience, status, current_version_id) on kb_articles to axyon_app;
grant insert (company_id, article_id, title, category, body, created_by) on kb_article_versions to axyon_app;

create trigger canned_replies_no_truncate before truncate on canned_replies for each statement execute function forbid_change();
create trigger kb_articles_no_truncate before truncate on kb_articles for each statement execute function forbid_change();
create trigger kb_article_versions_no_truncate before truncate on kb_article_versions for each statement execute function forbid_change();
create trigger kb_article_reads_no_truncate before truncate on kb_article_reads for each statement execute function forbid_change();
create trigger kb_articles_no_delete before delete on kb_articles for each row execute function forbid_change();
create trigger kb_article_versions_no_delete before delete on kb_article_versions for each row execute function forbid_change();

-- ------------------------------------------------------------------ guards

create or replace function guard_canned_reply() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if not app_can('desk', 'create') or new.owner_id is distinct from app_user_id() then
      raise exception 'A saved reply is made in your own name, by someone who answers requests' using errcode = '42501';
    end if;
    if new.shared and not app_can('desk', 'edit') then
      raise exception 'Your role does not allow sharing a saved reply' using errcode = '42501';
    end if;
    -- Counted under a lock of one's own, so two at once can't both be the last.
    perform pg_advisory_xact_lock(hashtextextended('canned-replies:' || new.company_id || ':' || new.owner_id, 0));
    if (select count(*) from canned_replies r where r.company_id = new.company_id and r.owner_id = new.owner_id and r.archived_at is null) >= 200 then
      raise exception 'One person can keep 200 saved replies' using errcode = 'P0001';
    end if;
    -- Removed ones stay in the table, so they count too: otherwise removing and saving again has no end.
    if (select count(*) from canned_replies r where r.company_id = new.company_id and r.owner_id = new.owner_id) >= 1000 then
      raise exception 'One person can make 1,000 saved replies, counting those removed' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if (new.id, new.company_id, new.owner_id, new.created_at) is distinct from (old.id, old.company_id, old.owner_id, old.created_at) then
    raise exception 'A saved reply keeps its owner' using errcode = '42501';
  end if;
  if old.archived_at is not null then
    raise exception 'This saved reply was removed' using errcode = 'P0001';
  end if;
  -- A shared one belongs to everyone who answers: desk:edit looks after it, whoever wrote it.
  if (old.shared or new.shared) and not app_can('desk', 'edit') then
    raise exception 'Your role does not allow changing shared replies' using errcode = '42501';
  end if;
  if not old.shared and old.owner_id is distinct from app_user_id() then
    raise exception 'This saved reply is someone else''s' using errcode = '42501';
  end if;
  -- Taking it back would take it from everyone else without a word: remove it instead.
  if old.shared and not new.shared then
    raise exception 'A shared reply stays shared' using errcode = 'P0001';
  end if;
  if new.archived_at is not null then
    new.archived_at := now();
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger canned_replies_guard before insert or update on canned_replies for each row execute function guard_canned_reply();

-- Who may move an article, and how.
--   draft -> published, archived · published -> draft (taken down), published (a newer version), archived
--   archived -> draft
create or replace function guard_kb_article() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if not app_can('desk', 'edit') or new.created_by is distinct from app_user_id() then
      raise exception 'An article is written in your own name, by someone who writes articles' using errcode = '42501';
    end if;
    if new.status <> 'draft' or new.current_version_id is not null then
      raise exception 'An article starts as a draft' using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.id, new.company_id, new.created_by, new.created_at) is distinct from (old.id, old.company_id, old.created_by, old.created_at) then
    raise exception 'An article keeps who started it' using errcode = '42501';
  end if;
  if not app_can('desk', 'edit') and not app_can('desk', 'approve') then
    raise exception 'Your role does not allow changing articles' using errcode = '42501';
  end if;
  if new.audience is distinct from old.audience then
    if not app_can('desk', 'edit') then
      raise exception 'Your role does not allow changing who an article is for' using errcode = '42501';
    end if;
    -- Otherwise a published staff article would be a client one without anyone publishing it to clients.
    if old.status = 'published' or new.status = 'published' then
      raise exception 'Take the article down before changing who it is for' using errcode = 'P0001';
    end if;
  end if;
  if old.status = 'archived' and new.status not in ('archived', 'draft') then
    raise exception 'Bring an archived article back before publishing it' using errcode = 'P0001';
  end if;
  if new.status = 'published' and (old.status <> 'published' or new.current_version_id is distinct from old.current_version_id)
     and not app_can('desk', case new.audience when 'clients' then 'approve' else 'edit' end) then
    raise exception 'Your role does not allow publishing this article' using errcode = '42501';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger kb_articles_guard before insert or update on kb_articles for each row execute function guard_kb_article();

create or replace function guard_kb_article_version() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  parent kb_articles%rowtype;
begin
  if tg_op = 'UPDATE' then
    -- Only the stamp of being published, and only by the owner of the tables (stamp_published_version).
    if not is_schema_admin()
       or (new.id, new.company_id, new.article_id, new.number, new.title, new.category, new.body, new.created_by, new.created_at)
          is distinct from (old.id, old.company_id, old.article_id, old.number, old.title, old.category, old.body, old.created_by, old.created_at) then
      raise exception 'A version stays as it was written' using errcode = '42501';
    end if;
    return new;
  end if;
  if not is_schema_admin() then
    if not app_can('desk', 'edit') or new.created_by is distinct from app_user_id() then
      raise exception 'An article is written in your own name, by someone who writes articles' using errcode = '42501';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('kb-versions:' || new.company_id || ':' || new.created_by, 0));
    if (select count(*) from kb_article_versions v where v.company_id = new.company_id and v.created_by = new.created_by and v.created_at > now() - interval '1 hour') >= 60 then
      raise exception 'One person can save 60 versions in an hour' using errcode = 'P0001';
    end if;
  end if;
  -- Held until this version is saved, so two at once take turns and get two numbers.
  select * into parent from kb_articles a where a.id = new.article_id for no key update;
  if parent.id is null then
    raise exception 'That article was not found' using errcode = '42501';
  end if;
  if parent.status = 'archived' then
    raise exception 'Bring an archived article back before changing it' using errcode = 'P0001';
  end if;
  new.number := 1 + coalesce((select max(v.number) from kb_article_versions v where v.article_id = new.article_id), 0);
  return new;
end $$;
create trigger kb_article_versions_guard before insert or update on kb_article_versions for each row execute function guard_kb_article_version();

-- An article always says something: checked as the transaction ends, once its first version is in.
create or replace function check_article_has_version() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from kb_article_versions v where v.article_id = new.id) then
    raise exception 'An article needs its first version' using errcode = 'P0001';
  end if;
  return null;
end $$;
create constraint trigger kb_articles_has_version after insert on kb_articles
  deferrable initially deferred for each row execute function check_article_has_version();

-- Who published a version, and when: from the publishing itself. Runs with its owner's rights, because
-- the app's role can't change a version in any way.
create or replace function stamp_published_version() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update kb_article_versions set published_by = coalesce(app_user_id(), new.created_by), published_at = now()
   where id = new.current_version_id and article_id = new.id and company_id = new.company_id;
  return null;
end $$;
revoke all on function stamp_published_version() from public;
create trigger kb_articles_published after update on kb_articles for each row
  when (new.current_version_id is not null and new.current_version_id is distinct from old.current_version_id) execute function stamp_published_version();

-- Count that a published article was opened today (Nairobi). Says nothing about who, and answers nothing:
-- an article that isn't there, isn't published or isn't this company's is simply not counted.
create or replace function count_article_read(p_article uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not app_can('desk', 'view') then
    raise exception 'Your role does not show help articles' using errcode = '42501';
  end if;
  insert into kb_article_reads as r (company_id, article_id, day, opens)
  select a.company_id, a.id, (now() at time zone 'Africa/Nairobi')::date, 1
    from kb_articles a where a.id = p_article and a.company_id = app_company_id() and a.status = 'published'
  on conflict (article_id, day) do update set opens = least(r.opens + 1, 1000000);
end $$;
revoke all on function count_article_read(uuid) from public;
grant execute on function count_article_read(uuid) to axyon_app;

commit;
