-- 0062: documents, part 2 (DOC-2 of the waves 2 and 3 design, section 5): templates, and documents made
-- from them. The API fills a template's fields from a client, a quote, a deal or a project, draws the PDF
-- itself (packages/api/src/pdf-worker.ts) and files it like any other file.
--
--   * A template's text is a list of blocks. Changing it adds a version: versions never change. An `ask`
--     is answered by whoever makes the document; a `gap` is still to be written in the template itself,
--     and until it is, no document can be made.
--   * Its fields come from a closed list, kept here too (doc_field_area). Anything else is refused.
--   * A document may be made only by someone who may see every record it is filled from, and the file is
--     then seen only by people who may see every one of those kinds of record too, wherever it is filed
--     (attachments.drawn_from). A quote's figures filed on a client, or in the library, stay with sales.
--   * What a document says is frozen when it is made. Nothing changes it. It is cleared only when the
--     file's own contents are deleted (AP-026: personal data put in by mistake must be removable).
--   * A contract or NDA says whether an advocate has read that version. The company's owner alone says so.
--
-- Forward-safe: new tables, one new column with a default, one stricter read rule that touches no file
-- already there. Rollback: revert the code; leaving 0062 applied is harmless (files made from a template
-- stay limited to people who may see what they were made from).

begin;

-- ------------------------------------------------------------ the fields

/** The part of Axyon a field is read from: null for one that isn't on the list. The API's own list is services/doc-fields.ts; a test compares them. */
create or replace function doc_field_area(p_field text) returns text
language sql immutable as $$
  select case
    when p_field in ('company.name', 'company.legal_name', 'company.kra_pin', 'company.address', 'company.phone', 'company.email', 'company.website', 'company.how_to_pay',
                     'document.date', 'sender.name') then 'company'
    when p_field in ('client.name', 'client.code', 'client.contact_name', 'client.address', 'client.kra_pin', 'client.tax_id', 'client.email', 'client.phone', 'client.country') then 'clients'
    when p_field in ('quote.number', 'quote.date', 'quote.valid_until', 'quote.reference', 'quote.notes', 'quote.net', 'quote.vat', 'quote.total', 'quote.lines') then 'invoices'
    when p_field in ('deal.title', 'deal.company', 'deal.person') then 'crm'
    when p_field in ('project.name', 'project.code', 'project.start', 'project.end', 'project.description') then 'projects'
  end
$$;

/** Every field a template's blocks use: those written {{like.this}}, the quote's lines, and the client's name under "Signed for". */
create or replace function doc_block_fields(p_blocks jsonb) returns text[]
language sql immutable as $$
  select coalesce(array_agg(distinct f order by f), '{}') from (
    select m[1] as f from regexp_matches(p_blocks::text, '\{\{([^{}]*)\}\}', 'g') m
    union all
    select case when b ->> 'type' = 'quote_lines' then 'quote.lines'
                when b ->> 'type' = 'signature' and b ->> 'party' = 'client' then 'client.name'
                when b ->> 'type' = 'signature' then 'company.legal_name' end
      from jsonb_array_elements(p_blocks) b where b ->> 'type' in ('quote_lines', 'signature')
  ) x
$$;

-- --------------------------------------------------------------- templates

create table doc_templates (
  id          uuid primary key,
  company_id  uuid not null references companies(id),
  kind        text not null check (kind in ('proposal', 'contract', 'nda', 'letter')),
  name        text not null check (length(name) between 1 and 120 and name = btrim(name) and name !~ '[[:cntrl:]]' and not has_hidden_characters(name)),
  status      text not null default 'active' check (status in ('active', 'archived')),
  created_by  uuid not null references users(id),
  created_at  timestamptz not null default now(),
  unique (id, company_id)
);
create unique index doc_templates_name on doc_templates (company_id, lower(name)) where status = 'active';

create table doc_template_versions (
  id           uuid primary key,
  company_id   uuid not null references companies(id),
  template_id  uuid not null,
  -- Both given by the database, whatever the statement says.
  version_no   int not null default 1 check (version_no >= 1),
  fields       text[] not null default '{}',
  blocks       jsonb not null check (jsonb_typeof(blocks) = 'array' and jsonb_array_length(blocks) between 1 and 300 and octet_length(blocks::text) <= 400000),
  created_by   uuid not null references users(id),
  created_at   timestamptz not null default now(),
  unique (id, company_id),
  unique (company_id, template_id, version_no),
  foreign key (template_id, company_id) references doc_templates (id, company_id)
);

-- An advocate has read a version of a contract or an NDA: who, and when. No row: nobody has.
create table doc_template_reviews (
  version_id   uuid primary key,
  company_id   uuid not null references companies(id),
  advocate     text not null check (length(advocate) between 1 and 120 and advocate = btrim(advocate) and advocate !~ '[[:cntrl:]]' and not has_hidden_characters(advocate)),
  reviewed_on  date not null,
  marked_by    uuid not null references users(id),
  marked_at    timestamptz not null default now(),
  foreign key (version_id, company_id) references doc_template_versions (id, company_id)
);

alter table doc_templates enable row level security;
alter table doc_templates force row level security;
alter table doc_template_versions enable row level security;
alter table doc_template_versions force row level security;
alter table doc_template_reviews enable row level security;
alter table doc_template_reviews force row level security;
create policy company_isolation on doc_templates using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy company_isolation on doc_template_versions using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy company_isolation on doc_template_reviews using (company_id = app_company_id()) with check (company_id = app_company_id());
grant select, insert on doc_templates, doc_template_versions, doc_template_reviews to axyon_app;
grant update (name, status) on doc_templates to axyon_app;

create or replace function guard_doc_template() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('documents', 'edit') then
    raise exception 'Your role can''t change templates' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    if (to_jsonb(new) - array['name', 'status']) is distinct from (to_jsonb(old) - array['name', 'status']) then
      raise exception 'A template keeps its kind and who made it' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.created_by is distinct from app_user_id() then
    raise exception 'A template is made in your own name' using errcode = '42501';
  end if;
  new.created_at := now();
  new.status := 'active';
  perform pg_advisory_xact_lock(hashtext('doc_templates:' || new.company_id::text));
  if (select count(*) from doc_templates t where t.company_id = new.company_id) >= 500 then
    raise exception 'A company holds up to 500 templates' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger doc_templates_guard before insert or update on doc_templates for each row execute function guard_doc_template();
create trigger doc_templates_no_truncate before truncate on doc_templates for each statement execute function forbid_change();

create or replace function guard_doc_template_version() returns trigger
language plpgsql as $$
declare
  odd text;
begin
  -- For every writer: what a template may hold.
  if exists (select 1 from jsonb_array_elements(new.blocks) b
              where jsonb_typeof(b) <> 'object' or coalesce(b ->> 'type', '') not in ('heading', 'paragraph', 'list', 'quote_lines', 'signature', 'page_break', 'ask', 'gap')
                 or (b ->> 'type' = 'signature' and coalesce(b ->> 'party', '') not in ('company', 'client'))) then
    raise exception 'A template is made of headings, paragraphs, lists, quote lines, signatures, page breaks, questions and parts still to write' using errcode = '23514';
  end if;
  new.fields := doc_block_fields(new.blocks);
  select f into odd from unnest(new.fields) f where doc_field_area(f) is null limit 1;
  if odd is not null or regexp_replace(new.blocks::text, '\{\{[^{}]*\}\}', '', 'g') ~ '\{\{' then
    raise exception 'That field isn''t one Axyon can fill' using errcode = '23514';
  end if;
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('documents', 'edit') then
    raise exception 'Your role can''t change templates' using errcode = '42501';
  end if;
  if new.created_by is distinct from app_user_id() then
    raise exception 'A template is changed in your own name' using errcode = '42501';
  end if;
  new.created_at := now();
  -- Two people saving at once take turns, and each gets a number of their own.
  perform pg_advisory_xact_lock(hashtext('doc_templates:' || new.company_id::text));
  if not exists (select 1 from doc_templates t where t.id = new.template_id and t.company_id = new.company_id and t.status = 'active') then
    raise exception 'There is no such template in use' using errcode = '23514';
  end if;
  new.version_no := (select coalesce(max(v.version_no), 0) + 1 from doc_template_versions v where v.company_id = new.company_id and v.template_id = new.template_id);
  if new.version_no > 500 then
    raise exception 'A template holds up to 500 versions' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger doc_template_versions_guard before insert on doc_template_versions for each row execute function guard_doc_template_version();
create trigger doc_template_versions_final before update or delete on doc_template_versions for each row execute function forbid_change();
create trigger doc_template_versions_no_truncate before truncate on doc_template_versions for each statement execute function forbid_change();

create or replace function guard_doc_template_review() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_is_company_owner() or new.marked_by is distinct from app_user_id() then
    raise exception 'Only the company''s owner says that an advocate has read a template' using errcode = '42501';
  end if;
  new.marked_at := now();
  if new.reviewed_on > (now() at time zone 'Africa/Nairobi')::date or new.reviewed_on < date '2000-01-01' then
    raise exception 'Give the day the advocate read it' using errcode = '23514';
  end if;
  if not exists (select 1 from doc_template_versions v join doc_templates t on t.id = v.template_id and t.company_id = v.company_id
                  where v.id = new.version_id and v.company_id = new.company_id and t.kind in ('contract', 'nda')) then
    raise exception 'Only a contract or an NDA is marked as read by an advocate' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger doc_template_reviews_guard before insert on doc_template_reviews for each row execute function guard_doc_template_review();
create trigger doc_template_reviews_final before update or delete on doc_template_reviews for each row execute function forbid_change();
create trigger doc_template_reviews_no_truncate before truncate on doc_template_reviews for each statement execute function forbid_change();

-- ------------------------------------------ files made from other records

-- The kinds of record a file was filled from. Whoever opens it may see every one of them, as well as the
-- record it is filed on. Empty for every file someone added themselves.
alter table attachments add column drawn_from text[] not null default '{}'
  constraint attachments_drawn_from check (drawn_from <@ array['clients', 'invoices', 'crm', 'projects'] and array_position(drawn_from, null) is null);

-- Restrictive: on top of 0020's rule, never instead of it. For the app's role: the functions that count
-- space and take files out run as the tables' owner and check who is asking themselves. (Nobody may
-- change the column: 0020 grants the app's role an update of a few named columns only.)
create policy attachment_drawn_from on attachments as restrictive for select to axyon_app
  using (drawn_from = '{}' or not exists (select 1 from unnest(drawn_from) area where not app_can(area, 'view')));

-- A new version (a signed copy, say) tells no less than the one before it.
create or replace function keep_drawn_from() returns trigger
language plpgsql as $$
begin
  if new.version_of is not null and new.version_of <> new.id then
    select a.drawn_from into new.drawn_from from attachments a where a.id = new.version_of and a.company_id = new.company_id;
    if new.drawn_from is null then
      raise exception 'There is no such file to add a version of' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
create trigger attachments_drawn_from before insert on attachments for each row execute function keep_drawn_from();

-- --------------------------------------------------------- documents made

create table generated_documents (
  id               uuid primary key,
  company_id       uuid not null references companies(id),
  version_id       uuid not null,
  client_id        uuid,
  quote_id         uuid,
  deal_id          uuid,
  project_id       uuid,
  -- The whole document with every field filled in, exactly as it was drawn. Null once its file's contents are deleted.
  resolved         jsonb check (jsonb_typeof(resolved) = 'object' and octet_length(resolved::text) <= 1500000),
  resolved_sha256  bytea not null check (octet_length(resolved_sha256) = 32),
  -- The PDF, filed like any other file.
  attachment_id    uuid not null unique,
  -- A contract or an NDA made while no advocate had read that version. Worked out by the database.
  unreviewed       boolean not null default false,
  created_by       uuid not null references users(id),
  created_at       timestamptz not null default now(),
  cleared_at       timestamptz,
  unique (id, company_id),
  constraint generated_documents_cleared check ((resolved is null) = (cleared_at is not null)),
  foreign key (version_id, company_id) references doc_template_versions (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (quote_id, company_id) references quotes (id, company_id),
  foreign key (deal_id, company_id) references crm_deals (id, company_id),
  foreign key (project_id, company_id) references projects (id, company_id),
  foreign key (attachment_id, company_id) references attachments (id, company_id)
);
create index generated_documents_newest on generated_documents (company_id, created_at desc);
alter table generated_documents enable row level security;
alter table generated_documents force row level security;
-- Whoever can open the file.
create policy generated_read on generated_documents for select to axyon_app using (
  company_id = app_company_id() and exists (select 1 from attachments a where a.id = generated_documents.attachment_id and a.deleted_at is null)
);
create policy generated_add on generated_documents for insert to axyon_app with check (company_id = app_company_id() and created_by = app_user_id());
-- The tables' owner, inside the functions below and in 0050's that delete a file's contents.
create policy generated_tally on generated_documents for select to current_user
  using (company_id = app_company_id() and current_setting('app.attachment_space', true) = 'on');
create policy generated_clear on generated_documents for update to current_user
  using (company_id = app_company_id() and current_setting('app.attachment_space', true) = 'on') with check (company_id = app_company_id());
grant select, insert on generated_documents to axyon_app;

/** Documents the person signed in made in the last 24 hours, removed ones included. Says nothing about anyone else. */
create or replace function my_documents_today() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  n int;
begin
  perform set_config('app.attachment_space', 'on', true);
  select count(*)::int into n from generated_documents g where g.company_id = app_company_id() and g.created_by = app_user_id() and g.created_at > now() - interval '24 hours';
  perform set_config('app.attachment_space', '', true);
  return n;
end $$;
revoke all on function my_documents_today() from public;
grant execute on function my_documents_today() to axyon_app;

create or replace function guard_generated_document() returns trigger
language plpgsql as $$
declare
  v record;
  areas text[];
  clients_named uuid[];
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('documents', 'create') then
    raise exception 'Your role can''t make documents' using errcode = '42501';
  end if;
  if new.created_by is distinct from app_user_id() then
    raise exception 'A document is made in your own name' using errcode = '42501';
  end if;
  new.created_at := now();
  if new.resolved is null then
    raise exception 'A document keeps what it says' using errcode = '23514';
  end if;

  -- The template as it is now: in use, its newest version, with nothing left to write.
  select t.kind, x.fields, x.blocks into v
    from doc_template_versions x join doc_templates t on t.id = x.template_id and t.company_id = x.company_id
   where x.id = new.version_id and x.company_id = new.company_id and t.status = 'active'
     and not exists (select 1 from doc_template_versions n where n.company_id = x.company_id and n.template_id = x.template_id and n.version_no > x.version_no);
  if not found or v.blocks @> '[{"type": "gap"}]' then
    raise exception 'Documents are made from the newest version of a template in use, once every part is written' using errcode = '23514';
  end if;
  new.unreviewed := v.kind in ('contract', 'nda') and not exists (select 1 from doc_template_reviews r where r.version_id = new.version_id);

  -- Every record it is filled from: named here, and one this person may see.
  areas := array_remove(array[
    case when new.client_id is not null then 'clients' end, case when new.deal_id is not null then 'crm' end,
    case when new.quote_id is not null then 'invoices' end, case when new.project_id is not null then 'projects' end], null);
  if exists (select 1 from unnest(v.fields) f where doc_field_area(f) <> 'company' and not doc_field_area(f) = any (areas)) then
    raise exception 'Say which records the document is filled from' using errcode = '23514';
  end if;
  if exists (select 1 from unnest(areas) area where not app_can(area, 'view')) then
    raise exception 'Your role can''t see everything this document is filled from' using errcode = '42501';
  end if;
  -- All of one client.
  clients_named := array(select distinct c from (
    select new.client_id as c
    union all select q.client_id from quotes q where q.id = new.quote_id
    union all select d.client_id from crm_deals d where d.id = new.deal_id
    union all select p.client_id from projects p where p.id = new.project_id) x where c is not null);
  if cardinality(clients_named) > 1 then
    raise exception 'The records a document is filled from belong to one client' using errcode = '23514';
  end if;

  -- Its file: a PDF this person added in this very step, marked with all it was filled from, on one of
  -- those records or in the library.
  if not exists (
    select 1 from attachments a
     where a.id = new.attachment_id and a.company_id = new.company_id and a.uploaded_by = app_user_id() and a.kind = 'pdf'
       and a.added_at = now() and a.deleted_at is null and a.version_no = 1 and not a.draft
       and a.drawn_from @> areas and a.drawn_from <@ areas
       and (a.in_library or a.client_id = new.client_id or a.quote_id = new.quote_id or a.deal_id = new.deal_id or a.project_id = new.project_id)) then
    raise exception 'A document is filed as it is made, on a record it is filled from or in the library' using errcode = '23514';
  end if;
  perform pg_advisory_xact_lock(hashtext('generated:' || app_user_id()::text));
  if my_documents_today() >= 200 then
    raise exception 'One person makes up to 200 documents in a day' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger generated_documents_guard before insert on generated_documents for each row execute function guard_generated_document();

-- Nothing about a document made ever changes, but for one thing: its words go when its file's contents do.
create or replace function keep_generated_document() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' and is_schema_admin() and old.resolved is not null and new.resolved is null
     and (to_jsonb(new) - array['resolved', 'cleared_at']) = (to_jsonb(old) - array['resolved', 'cleared_at']) then
    new.cleared_at := now();
    return new;
  end if;
  raise exception 'A document that was made never changes. Make a new one instead.' using errcode = '42501';
end $$;
create trigger generated_documents_final before update or delete on generated_documents for each row execute function keep_generated_document();
create trigger generated_documents_no_truncate before truncate on generated_documents for each statement execute function forbid_change();

-- Taken back, taken out as a mistake, or removed and its space freed: 0050's functions delete the
-- contents, and this deletes the same words here, in the same step. Without it they would stay readable
-- in the database after the owner had been told they were gone.
create or replace function clear_generated_document() returns trigger
language plpgsql as $$
begin
  update generated_documents set resolved = null where attachment_id = new.id and company_id = new.company_id and resolved is not null;
  return null;
end $$;
create trigger attachments_clear_generated after update of space_freed_at on attachments for each row
  when (old.space_freed_at is null and new.space_freed_at is not null) execute function clear_generated_document();

commit;
