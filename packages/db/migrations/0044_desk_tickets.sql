-- 0044: the help desk's requests (design, section 4, part SD-1).
--
--   * tickets, ticket_messages, ticket_events and desk_counters. On screen a ticket is a "request".
--     Who sees one is in the row-level policy: desk:view, or it is assigned to them, or they raised it.
--     Its messages, events and files follow it.
--   * A message is a reply (to the client), a note (staff only), from the client, or from the system. The
--     app's role writes replies and notes, as the person signed in. Client messages come from the
--     portal's own function (PT-3) and nothing else.
--   * Events are the record of every status move, assignment and edit. Triggers write them; nobody else
--     can, and nobody changes or removes one.
--   * Files on requests and messages: the foreign keys and the rules 0030 left for this part.
--   * Email to a request's contact (received, reply), queued only by writing the request or the reply
--     and saying exactly that, and a notice to whoever is given a request.
--   * The `desk` area, the standard Support agent role, and view for the Project manager.
--
-- Columns that later parts fill (targets and escalation in SD-2, the project for time in SD-4, who
-- raised it in the portal in PT-1) are made now and granted to nobody.
--
-- Forward-safe: new tables, two foreign keys on columns nothing could fill, and three functions that
-- answer as before for every other record. Rollback: revert the code; leaving 0044 applied is harmless.

begin;

-- ------------------------------------------------------------------ tables

-- Characters that can't be seen but change how text reads: they turn its direction round ("gpj.exe" shown
-- as "exe.jpg"), or hide inside a word. Refused in everything written here. The joiners that emoji and
-- some scripts need (U+200C, U+200D) are ordinary text.
create or replace function has_hidden_characters(p text) returns boolean
language sql immutable as $$
  select p ~ '[\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u2069\uFEFF]'
$$;

-- The last request number of each year. It moves only when a request is made (keep_ticket, below).
create table desk_counters (
  company_id  uuid not null references companies(id),
  year        int  not null check (year between 2020 and 2200),
  last        int  not null check (last > 0),
  primary key (company_id, year)
);

create table tickets (
  id                     uuid primary key default gen_random_uuid(),
  company_id             uuid not null references companies(id),
  year                   int  not null,
  seq                    int  not null check (seq > 0),
  number                 text not null check (number = 'TKT-' || year || '-' || lpad(seq::text, greatest(4, length(seq::text)), '0')),
  client_id              uuid,
  contact_id             uuid,
  subject                text not null check (length(btrim(subject)) > 0 and length(subject) <= 200 and subject !~ '[[:cntrl:]]'
                                                 and not has_hidden_characters(subject)),
  -- What was asked, as it was asked: plain text, never changed.
  description            text check (description is null or (length(btrim(description)) > 0 and length(description) <= 10000
                                                             and description !~ '[\u0001-\u0008\u000B-\u001F\u007F-\u009F]'
                                                             and not has_hidden_characters(description))),
  source                 text not null default 'staff' check (source in ('staff', 'portal', 'email')),
  priority               text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  status                 text not null default 'new' check (status in ('new', 'open', 'waiting_client', 'resolved', 'closed')),
  assignee_id            uuid,
  group_name             text check (group_name is null or (length(btrim(group_name)) > 0 and length(group_name) <= 60 and group_name !~ '[[:cntrl:]]' and not has_hidden_characters(group_name))),
  category               text check (category is null or (length(btrim(category)) > 0 and length(category) <= 60 and category !~ '[[:cntrl:]]' and not has_hidden_characters(category))),
  merged_into            uuid,
  opened_at              timestamptz not null default now(),
  first_responded_at     timestamptz,
  resolved_at            timestamptz,
  closed_at              timestamptz,
  created_by             uuid references users(id),
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  -- Granted to nobody yet: SD-2.
  plan_id                uuid,
  first_response_due     timestamptz,
  resolution_due         timestamptz,
  paused_minutes         int not null default 0 check (paused_minutes >= 0),
  escalation_level       int not null default 0 check (escalation_level between 0 and 2),
  breached_response      boolean not null default false,
  breached_resolution    boolean not null default false,
  -- SD-4.
  project_id             uuid,
  -- PT-1 adds the foreign key.
  created_by_portal_user uuid,
  unique (id, company_id),
  unique (company_id, number),
  unique (company_id, year, seq),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (contact_id, client_id, company_id) references client_contacts (id, client_id, company_id),
  foreign key (company_id, assignee_id) references memberships (company_id, user_id),
  foreign key (project_id, company_id) references projects (id, company_id),
  foreign key (merged_into, company_id) references tickets (id, company_id),
  check (contact_id is null or client_id is not null),
  check (num_nonnulls(created_by, created_by_portal_user) = 1),
  check (merged_into is null or (merged_into <> id and status = 'closed')),
  check (status <> 'resolved' or resolved_at is not null),
  check ((status = 'closed') = (closed_at is not null))
);
create index tickets_open on tickets (company_id, opened_at) where status <> 'closed';
create index tickets_assignee on tickets (company_id, assignee_id) where assignee_id is not null;
create index tickets_raised_by on tickets (company_id, created_by, created_at);
create index tickets_client on tickets (company_id, client_id) where client_id is not null;
create index tickets_merged on tickets (company_id, merged_into) where merged_into is not null;

create table ticket_messages (
  id                     uuid primary key default gen_random_uuid(),
  company_id             uuid not null references companies(id),
  ticket_id              uuid not null,
  kind                   text not null check (kind in ('reply', 'note', 'client', 'system')),
  -- Empty once the message is removed: the words move to ticket_removed_words.
  body                   text check (body is null or (length(btrim(body)) > 0 and length(body) <= 10000
                                                      and body !~ '[\u0001-\u0008\u000B-\u001F\u007F-\u009F]' and not has_hidden_characters(body))),
  author_user_id         uuid references users(id),
  author_portal_user_id  uuid,
  created_at             timestamptz not null default now(),
  removed_at             timestamptz,
  removed_by             uuid references users(id),
  unique (id, company_id),
  foreign key (ticket_id, company_id) references tickets (id, company_id),
  check (case kind
           when 'client' then author_user_id is null and author_portal_user_id is not null
           when 'system' then author_user_id is null and author_portal_user_id is null
           else author_user_id is not null and author_portal_user_id is null end),
  check ((removed_at is null) = (removed_by is null)),
  check ((removed_at is null) = (body is not null))
);
create index ticket_messages_ticket on ticket_messages (company_id, ticket_id, created_at);

-- What a removed message said, kept as the record of what was removed. No role of the app's can read it.
create table ticket_removed_words (
  message_id  uuid primary key,
  company_id  uuid not null references companies(id),
  body        text not null,
  foreign key (message_id, company_id) references ticket_messages (id, company_id)
);

create table ticket_events (
  id          uuid primary key default gen_random_uuid(),
  -- The order things happened in: one statement can write several.
  seq         bigint generated always as identity,
  company_id  uuid not null references companies(id),
  ticket_id   uuid not null,
  kind        text not null check (kind in ('raised', 'status', 'assignment', 'priority', 'edited', 'merged', 'message_removed', 'escalation', 'target_missed', 'rated')),
  -- Which detail an edit changed.
  field       text check ((kind = 'edited') = (field is not null) and field in ('subject', 'client', 'contact', 'group', 'category')),
  from_value  text check (length(from_value) <= 200),
  to_value    text check (length(to_value) <= 200),
  -- Nobody, when the system or the client did it.
  actor_id    uuid references users(id),
  at          timestamptz not null default now(),
  foreign key (ticket_id, company_id) references tickets (id, company_id)
);
create index ticket_events_ticket on ticket_events (company_id, ticket_id, seq);

-- --------------------------------------------------------------- isolation

alter table desk_counters enable row level security;
alter table desk_counters force row level security;
-- The last number says how many requests there are: for people who raise or see them, not every member.
create policy company_isolation on desk_counters
  using (company_id = app_company_id() and (app_can('desk', 'create') or app_can('desk', 'view')))
  with check (company_id = app_company_id() and (app_can('desk', 'create') or app_can('desk', 'view')));

-- A person's scope is here, not only in the API: everything with desk:view, or what is theirs.
alter table tickets enable row level security;
alter table tickets force row level security;
create policy company_isolation on tickets
  using (company_id = app_company_id() and (app_can('desk', 'view') or assignee_id = app_user_id() or created_by = app_user_id()))
  with check (company_id = app_company_id() and (app_can('desk', 'view') or assignee_id = app_user_id() or created_by = app_user_id()));

-- The subquery runs under the policy above, so these follow their request.
alter table ticket_messages enable row level security;
alter table ticket_messages force row level security;
create policy company_isolation on ticket_messages
  using (company_id = app_company_id() and exists (select 1 from tickets t where t.id = ticket_messages.ticket_id))
  with check (company_id = app_company_id() and exists (select 1 from tickets t where t.id = ticket_messages.ticket_id));

alter table ticket_events enable row level security;
alter table ticket_events force row level security;
create policy company_isolation on ticket_events
  using (company_id = app_company_id() and exists (select 1 from tickets t where t.id = ticket_events.ticket_id))
  with check (company_id = app_company_id() and exists (select 1 from tickets t where t.id = ticket_events.ticket_id));

alter table ticket_removed_words enable row level security;
alter table ticket_removed_words force row level security;
create policy company_isolation on ticket_removed_words
  using (company_id = app_company_id()) with check (company_id = app_company_id());

grant select on desk_counters, tickets, ticket_messages, ticket_events to axyon_app;
-- The counter's and the events' rows are written by triggers, which run as whoever caused them; their
-- guards refuse every other writer.
grant insert, update (last) on desk_counters to axyon_app;
grant insert (company_id, ticket_id, kind, field, from_value, to_value, actor_id) on ticket_events to axyon_app;
-- The database gives the id: whoever could name one could learn whether it exists in another company, and
-- an insert that then does nothing would use up a number.
grant insert (company_id, client_id, contact_id, subject, description, source, priority, assignee_id, group_name, category, created_by) on tickets to axyon_app;
grant update (subject, priority, status, assignee_id, group_name, category, client_id, contact_id, merged_into) on tickets to axyon_app;
grant insert (company_id, ticket_id, kind, body, author_user_id) on ticket_messages to axyon_app;
-- Written by the guard on messages alone (guard_removed_words), and read by nobody.
grant insert (message_id, company_id, body) on ticket_removed_words to axyon_app;
grant update (removed_at, removed_by) on ticket_messages to axyon_app;

create trigger desk_counters_no_truncate before truncate on desk_counters for each statement execute function forbid_change();
create trigger tickets_no_truncate before truncate on tickets for each statement execute function forbid_change();
create trigger ticket_messages_no_truncate before truncate on ticket_messages for each statement execute function forbid_change();
create trigger ticket_removed_words_no_truncate before truncate on ticket_removed_words for each statement execute function forbid_change();
create trigger ticket_events_no_truncate before truncate on ticket_events for each statement execute function forbid_change();

-- ------------------------------------------------------------------ guards

-- A counter starts at 1 and goes up one at a time, and only from inside the trigger that numbers a
-- request, so no number is skipped or used twice.
create or replace function guard_desk_counter() returns trigger
language plpgsql as $$
begin
  if not is_schema_admin() and pg_trigger_depth() < 2 then
    raise exception 'Request numbers are given by Axyon' using errcode = '42501';
  end if;
  if (tg_op = 'INSERT' and new.last <> 1)
     or (tg_op = 'UPDATE' and (new.last <> old.last + 1 or new.year <> old.year or new.company_id <> old.company_id)) then
    raise exception 'Request numbers go up one at a time' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger desk_counters_guard before insert or update on desk_counters for each row execute function guard_desk_counter();

-- Who may raise and change a request.
create or replace function guard_ticket() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if not app_can('desk', 'create') then
      raise exception 'Your role does not allow raising requests' using errcode = '42501';
    end if;
    if new.created_by is distinct from app_user_id() or new.source <> 'staff' then
      raise exception 'A request is raised in your own name' using errcode = '42501';
    end if;
    if new.assignee_id is not null and not app_can('desk', 'edit') then
      raise exception 'Your role does not allow assigning requests' using errcode = '42501';
    end if;
  elsif not app_can('desk', 'edit') then
    -- One change is allowed without desk:edit: a request that has been answered has its first reply
    -- timed (keep_ticket), and becomes open if it was new. It is what answering does
    -- (record_first_reply), and says nothing the reply doesn't.
    if old.first_responded_at is null and (new.status = old.status or (old.status = 'new' and new.status = 'open'))
       and (new.subject, new.priority, new.assignee_id, new.group_name, new.category, new.client_id, new.contact_id, new.merged_into)
           is not distinct from
           (old.subject, old.priority, old.assignee_id, old.group_name, old.category, old.client_id, old.contact_id, old.merged_into)
       and exists (select 1 from ticket_messages m where m.ticket_id = old.id and m.kind = 'reply') then
      return new;
    end if;
    raise exception 'Your role does not allow changing requests' using errcode = '42501';
  end if;

  if new.assignee_id is not null and (tg_op = 'INSERT' or new.assignee_id is distinct from old.assignee_id)
     and not exists (select 1 from memberships m join users u on u.id = m.user_id
                      where m.company_id = new.company_id and m.user_id = new.assignee_id and m.status = 'active' and not u.is_agent) then
    raise exception 'A request is assigned to someone active in the company' using errcode = '42501';
  end if;
  if new.client_id is not null and (tg_op = 'INSERT' or new.client_id is distinct from old.client_id) then
    if not app_can('clients', 'view') then
      raise exception 'Your role does not allow choosing a client' using errcode = '42501';
    end if;
    if not exists (select 1 from clients c where c.id = new.client_id and c.archived_at is null) then
      raise exception 'Choose a client that is not archived' using errcode = '42501';
    end if;
  end if;
  if new.contact_id is not null and (tg_op = 'INSERT' or new.contact_id is distinct from old.contact_id) then
    if not app_can('clients', 'view') then
      raise exception 'Your role does not allow choosing a contact' using errcode = '42501';
    end if;
    if not exists (select 1 from client_contacts k where k.id = new.contact_id and k.client_id = new.client_id and k.archived_at is null) then
      raise exception 'Choose one of the client''s own people' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

-- What holds whoever writes: the number, the times, the moves a status may make, and that a closed
-- request stays as it is.
create or replace function keep_ticket() returns trigger
language plpgsql as $$
declare
  into_ticket tickets%rowtype;
begin
  if tg_op = 'INSERT' then
    if not is_schema_admin() then
      new.created_at := now();
      new.opened_at := now();
    end if;
    new.updated_at := now();
    new.year := extract(year from new.opened_at at time zone 'Africa/Nairobi')::int;
    -- The row stays locked until this request is saved or undone: two at once take turns, and a
    -- request that fails gives its number back.
    insert into desk_counters as c (company_id, year, last) values (new.company_id, new.year, 1)
      on conflict (company_id, year) do update set last = c.last + 1
      returning c.last into new.seq;
    new.number := 'TKT-' || new.year || '-' || lpad(new.seq::text, greatest(4, length(new.seq::text)), '0');
    -- Counted after the lock, so two at once can't both be the thirtieth.
    if not is_schema_admin()
       and (select count(*) from tickets t where t.created_by = app_user_id() and t.created_at > now() - interval '1 hour') >= 30 then
      raise exception 'One person can raise 30 requests in an hour' using errcode = 'P0001';
    end if;
    return new;
  end if;

  if old.status = 'closed' and
     (new.subject, new.priority, new.status, new.assignee_id, new.group_name, new.category, new.client_id, new.contact_id, new.merged_into)
     is distinct from
     (old.subject, old.priority, old.status, old.assignee_id, old.group_name, old.category, old.client_id, old.contact_id, old.merged_into) then
    raise exception 'A closed request can''t be changed' using errcode = 'P0001';
  end if;
  if new.status <> old.status then
    if not (case old.status
              when 'new' then new.status in ('open', 'waiting_client', 'resolved', 'closed')
              when 'open' then new.status in ('waiting_client', 'resolved', 'closed')
              when 'waiting_client' then new.status in ('open', 'resolved', 'closed')
              when 'resolved' then new.status in ('open', 'closed')
              else false end) then
      raise exception 'A request can''t go from % to %', old.status, new.status using errcode = 'P0001';
    end if;
    if new.status = 'resolved' then new.resolved_at := now(); end if;
    if new.status = 'open' then new.resolved_at := null; end if;
    if new.status = 'closed' then new.closed_at := now(); end if;
  end if;
  if new.merged_into is distinct from old.merged_into then
    -- Held, so the other request can't be closed or merged away at the same moment.
    select * into into_ticket from tickets t where t.id = new.merged_into for share;
    if into_ticket.id is null or into_ticket.status = 'closed' then
      raise exception 'Merge into a request that is still open' using errcode = 'P0001';
    end if;
    -- One client's request never ends inside another's.
    if new.client_id is distinct from old.client_id or (new.client_id is not null and into_ticket.client_id is distinct from new.client_id) then
      raise exception 'Both requests must be from the same client' using errcode = 'P0001';
    end if;
  end if;
  if old.first_responded_at is null then
    new.first_responded_at := coalesce(new.first_responded_at, (select min(m.created_at) from ticket_messages m where m.ticket_id = new.id and m.kind = 'reply'));
  end if;
  new.updated_at := now();
  return new;
end $$;

create trigger tickets_1_guard before insert or update on tickets for each row execute function guard_ticket();
create trigger tickets_2_keep before insert or update on tickets for each row execute function keep_ticket();

-- Who may write in a request, and as whom.
create or replace function guard_ticket_message() returns trigger
language plpgsql as $$
declare
  parent tickets%rowtype;
begin
  if tg_op = 'INSERT' then
    -- Held until this message is saved, so a request can't be closed at the same moment.
    select * into parent from tickets t where t.id = new.ticket_id for no key update;
    if parent.id is null then
      raise exception 'That request was not found' using errcode = '42501';
    end if;
    if parent.status = 'closed' then
      raise exception 'A closed request takes no more messages' using errcode = 'P0001';
    end if;
    if is_schema_admin() then
      return new;
    end if;
    -- A client's words come from the client's own sign-in, through the portal's function, or not at all.
    if new.kind not in ('reply', 'note') then
      raise exception 'Only replies and staff notes are written here' using errcode = '42501';
    end if;
    if new.author_user_id is distinct from app_user_id() then
      raise exception 'A message is written in your own name' using errcode = '42501';
    end if;
    if not app_can('desk', 'create') and parent.assignee_id is distinct from app_user_id() then
      raise exception 'Your role does not allow answering this request' using errcode = '42501';
    end if;
    new.created_at := now();
    return new;
  end if;
  if (new.id, new.company_id, new.ticket_id, new.kind, new.body, new.author_user_id, new.author_portal_user_id, new.created_at)
     is distinct from (old.id, old.company_id, old.ticket_id, old.kind, old.body, old.author_user_id, old.author_portal_user_id, old.created_at)
     and not is_schema_admin() then
    raise exception 'What was written stays as it was written' using errcode = '42501';
  end if;
  if old.removed_at is not null then
    raise exception 'This message has already been removed' using errcode = 'P0001';
  end if;
  if is_schema_admin() then
    if new.removed_at is not null then
      insert into ticket_removed_words (message_id, company_id, body) values (old.id, old.company_id, old.body);
      new.body := null;
    end if;
    return new;
  end if;
  if not app_can('desk', 'edit') then
    raise exception 'Your role does not allow removing messages' using errcode = '42501';
  end if;
  if new.removed_at is null or new.removed_by is distinct from app_user_id() then
    raise exception 'A message is removed in your own name' using errcode = '42501';
  end if;
  new.removed_at := now();
  -- Its words go out of everyone's reach, in the database too.
  insert into ticket_removed_words (message_id, company_id, body) values (old.id, old.company_id, old.body);
  new.body := null;
  return new;
end $$;

create or replace function guard_removed_words() returns trigger
language plpgsql as $$
begin
  if not is_schema_admin() and pg_trigger_depth() < 2 then
    raise exception 'Kept by Axyon when a message is removed' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger ticket_removed_words_guard before insert on ticket_removed_words for each row execute function guard_removed_words();
create trigger ticket_removed_words_append_only before update or delete on ticket_removed_words for each row execute function forbid_change();
create trigger ticket_messages_guard before insert or update on ticket_messages for each row execute function guard_ticket_message();

-- Answering a new request opens it. keep_ticket stamps the first reply.
create or replace function record_first_reply() returns trigger
language plpgsql as $$
begin
  if new.kind = 'reply' then
    update tickets t set status = case when t.status = 'new' then 'open' else t.status end
     where t.id = new.ticket_id and (t.status = 'new' or t.first_responded_at is null);
  end if;
  return null;
end $$;

-- ------------------------------------------------------------------ events

create or replace function guard_ticket_event() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if pg_trigger_depth() < 2 then
    raise exception 'The record of a request is written by Axyon' using errcode = '42501';
  end if;
  new.actor_id := app_user_id();
  new.at := now();
  return new;
end $$;
create trigger ticket_events_guard before insert on ticket_events for each row execute function guard_ticket_event();
-- Never changed or removed, by any role.
create trigger ticket_events_append_only before update or delete on ticket_events for each row execute function forbid_change();

create or replace function record_ticket_events() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    insert into ticket_events (company_id, ticket_id, kind, to_value, actor_id) values (new.company_id, new.id, 'raised', new.source, app_user_id());
    if new.assignee_id is not null then
      insert into ticket_events (company_id, ticket_id, kind, to_value, actor_id) values (new.company_id, new.id, 'assignment', new.assignee_id::text, app_user_id());
    end if;
    return null;
  end if;
  insert into ticket_events (company_id, ticket_id, kind, field, from_value, to_value, actor_id)
  select new.company_id, new.id, e.kind, e.field, e.was, e.is_now, app_user_id()
    from (values
      (1, 'edited', 'subject', old.subject, new.subject),
      (2, 'edited', 'client', old.client_id::text, new.client_id::text),
      (3, 'edited', 'contact', old.contact_id::text, new.contact_id::text),
      (4, 'edited', 'group', old.group_name, new.group_name),
      (5, 'edited', 'category', old.category, new.category),
      (6, 'priority', null, old.priority, new.priority),
      (7, 'assignment', null, old.assignee_id::text, new.assignee_id::text),
      (8, 'merged', null, null, new.merged_into::text),
      (9, 'status', null, old.status, new.status)
    ) as e(n, kind, field, was, is_now)
   where e.was is distinct from e.is_now and (e.kind <> 'merged' or new.merged_into is distinct from old.merged_into)
   order by e.n;
  -- The request it was merged into says so too.
  if new.merged_into is distinct from old.merged_into then
    insert into ticket_events (company_id, ticket_id, kind, from_value, actor_id) values (new.company_id, new.merged_into, 'merged', new.id::text, app_user_id());
  end if;
  return null;
end $$;
create trigger tickets_events after insert or update on tickets for each row execute function record_ticket_events();

create or replace function record_message_removed() returns trigger
language plpgsql as $$
begin
  if old.removed_at is null and new.removed_at is not null then
    insert into ticket_events (company_id, ticket_id, kind, from_value, actor_id) values (new.company_id, new.ticket_id, 'message_removed', new.kind, app_user_id());
  end if;
  return null;
end $$;
create trigger ticket_messages_first_reply after insert on ticket_messages for each row execute function record_first_reply();
create trigger ticket_messages_removed after update on ticket_messages for each row execute function record_message_removed();

-- ------------------------------------------------------------------- files

alter table attachments
  add constraint attachments_ticket foreign key (ticket_id, company_id) references tickets (id, company_id),
  add constraint attachments_ticket_message foreign key (ticket_message_id, company_id) references ticket_messages (id, company_id);
create index attachments_ticket on attachments (company_id, ticket_id) where ticket_id is not null;
create index attachments_ticket_message on attachments (company_id, ticket_message_id) where ticket_message_id is not null;

-- A closed request keeps its files: from then on only desk:edit removes one, as with a message. A trigger
-- of its own, so guard_attachment_update stays as it is.
create or replace function guard_ticket_file_removal() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() or app_can('desk', 'edit') then
    return new;
  end if;
  if not exists (
    select 1 from tickets t
     where t.status <> 'closed'
       and t.id = coalesce(old.ticket_id, (select m.ticket_id from ticket_messages m where m.id = old.ticket_message_id))) then
    raise exception 'A closed request keeps its files' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger attachments_ticket_removal before update of deleted_at on attachments for each row
  when (coalesce(old.ticket_id, old.ticket_message_id) is not null and new.deleted_at is distinct from old.deleted_at)
  execute function guard_ticket_file_removal();

-- The three functions of 0030, whose bodies it left for this part to widen. Only the ticket lines are
-- new. The policies that call them, and guard_attachment_update, stay as they are.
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
    -- Whoever sees the request, by its own policy. A removed message takes its files with it.
    when p_ticket is not null then exists (select 1 from tickets t where t.id = p_ticket)
    when p_ticket_message is not null then exists (select 1 from ticket_messages m where m.id = p_ticket_message and m.removed_at is null)
    -- Nobody holds a documents grant until DOC-1 adds the area.
    when p_library then app_can('documents', 'view')
    else false
  end
$$;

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
    -- Whoever may answer the request, until it is closed. On a message, its author alone.
    when p_ticket is not null then exists (
      select 1 from tickets t where t.id = p_ticket and t.status <> 'closed' and (app_can('desk', 'create') or t.assignee_id = app_user_id()))
    when p_ticket_message is not null then exists (
      select 1 from ticket_messages m join tickets t on t.id = m.ticket_id
       where m.id = p_ticket_message and m.author_user_id = app_user_id() and t.status <> 'closed'
         and (app_can('desk', 'create') or t.assignee_id = app_user_id()))
    when p_library then app_can('documents', 'create')
    else false
  end
  and attachment_parent_visible(p_project, p_task, p_lead, p_deal, p_client, p_invoice, p_quote, p_bill, p_supplier, p_ticket, p_ticket_message, p_library)
$$;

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
    when p_ticket is not null or p_ticket_message is not null then app_can('desk', 'edit')
    when p_library then app_can('documents', 'edit')
    else false
  end
$$;

-- --------------------------------------------------------- email and notices
--
-- Two emails go to the person at the client whom a request names: that it was received, and each reply.
-- Writing the request or the reply is what allows its email, whoever wrote it, and nothing else does:
-- message_kinds stays as 0031 left it, so no grant lets anyone queue one by hand. The database works
-- out the address, the subject and the text itself, and takes a message only if it says exactly that.
-- A staff note has no row here, so nothing can be queued for one.

-- One line as a message carries it: control characters are spaces, no outer spaces of any kind, and
-- never the mark that stands for a token.
create or replace function desk_mail_line(p text) returns text
language sql immutable as $$
  select replace(regexp_replace(regexp_replace(p, '[\u0001-\u001F\u007F-\u009F\u2028\u2029]+', ' ', 'g'),
                 '^[\u0020\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]+|[\u0020\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]+$', '', 'g'),
                 '[[axyon:secret]]', '[axyon:secret]')
$$;

/**
 * The email that goes with a request or a reply the signed-in person has written in this very
 * transaction (now() is its start, and nobody can write created_at): to whom, and what it says. No row
 * for anything else: a note, a client's words, somebody else's reply, an older one, or a request whose
 * contact has no usable address. The words are those of mail/layouts.ts; desk-mail.test.ts holds the
 * two together. Runs as the caller, under the policies on requests.
 */
create or replace function desk_mail_for(p_kind text, p_type text, p_id uuid)
returns table (to_address text, to_name text, number text, title text, author text, reply text, subject text, body text)
language sql stable as $$
  with company as (
    select desk_mail_line(coalesce(c.trading_name, c.legal_name)) as name from companies c where c.id = app_company_id()
  ), about as (
    select t.contact_id, t.client_id, t.number, desk_mail_line(t.subject) as title, null::text as author, null::text as reply
      from tickets t
     where p_kind = 'ticket_received' and p_type = 'ticket' and t.id = p_id and t.created_by = app_user_id() and t.created_at = now()
    union all
    select t.contact_id, t.client_id, t.number, desk_mail_line(t.subject), desk_mail_line(u.display_name), replace(m.body, '[[axyon:secret]]', '[axyon:secret]')
      from ticket_messages m join tickets t on t.id = m.ticket_id join users u on u.id = m.author_user_id
     where p_kind = 'ticket_reply' and p_type = 'ticket_message' and m.id = p_id and m.kind = 'reply' and m.removed_at is null
       and m.author_user_id = app_user_id() and m.created_at = now()
  )
  select k.email, desk_mail_line(k.name), a.number, a.title, a.author, a.reply,
         case p_kind when 'ticket_reply' then 'Reply from ' || c.name || ' (' || a.number || '): ' || a.title
                     else 'We have your message (' || a.number || '): ' || a.title end,
         case p_kind when 'ticket_reply' then a.author || ' at ' || c.name || ' replied:' || E'\n\n' || a.reply
                     else 'Thank you. ' || c.name || ' has your message “' || a.title || '”. Its number is ' || a.number || '.' end
           || E'\n\n' || c.name || E'\nSent with Axyon'
    from about a cross join company c
    join client_contacts k on k.id = a.contact_id and k.client_id = a.client_id
   where k.archived_at is null and mail_address_ok(k.email)
$$;

-- As in 0031, with one more way to be allowed. Whoever re-creates this next starts from here.
create or replace function guard_outbound_message() returns trigger
language plpgsql as $$
declare
  k message_kinds%rowtype;
begin
  if is_schema_admin() then
    return new;
  end if;
  if new.company_id is distinct from app_company_id() then
    raise exception 'A message belongs to the company that sends it' using errcode = '42501';
  end if;
  select * into k from message_kinds where kind = new.kind;
  if not found then
    raise exception 'Axyon sends no such message' using errcode = '23514';
  end if;
  if app_user_id() is not null and not app_is_company_owner()
     and not coalesce(app_can(k.person_module, k.person_action), false)
     -- New here: the message that goes with a request or reply this person has just written (0044).
     and not (tg_op = 'INSERT' and exists (select 1 from desk_mail_for(new.kind, new.related_type, new.related_id))) then
    raise exception 'Your role can''t send this kind of message' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    -- What the database can judge of the message itself it does here and in the table's checks: the
    -- kind and its permission, one plain address, one-line names and subject, lengths, plain text.
    -- Whether the address is one the company knows is for the part whose kind it is (docs/DECISIONS.md).
    if new.status not in ('draft', 'queued') then
      raise exception 'A message starts as a draft or queued' using errcode = '42501';
    end if;
    -- A test goes to the owner who asks for it, at their own address, and to nobody else.
    if new.kind = 'mail_test' and not (app_is_company_owner() and new.status = 'queued'
         and exists (select 1 from users u where u.id = app_user_id() and lower(u.email) = lower(new.to_address))) then
      raise exception 'A test message goes to the company owner''s own address' using errcode = '42501';
    end if;
    new.needs_secret := new.secret_sealed is not null;
    if (k.secret = 'always' and not new.needs_secret) or (k.secret = 'never' and new.needs_secret) then
      raise exception 'This kind of message % a token', case when k.secret = 'always' then 'needs' else 'never carries' end using errcode = '23514';
    end if;
    if new.needs_secret and new.status = 'draft' then
      raise exception 'A message with a token is queued at once, never kept as a draft' using errcode = '23514';
    end if;
    new.created_by := app_user_id();
    new.created_at := now();
    new.attempts := 0;
    new.next_attempt_at := null;
    new.claimed_until := null;
    new.claim_token := null;
    new.last_error := null;
    new.held_reason := null;
    new.queued_at := null;
    new.tried_at := null;
    new.sent_at := null;
  else
    -- What the app's role may do to a message is move it, and only these ways.
    if (to_jsonb(new) - 'status') is distinct from (to_jsonb(old) - 'status') then
      raise exception 'A message keeps what it says and who it is for' using errcode = '42501';
    end if;
    if new.status = old.status then
      return new;
    end if;
    if not ((new.status = 'queued' and old.status in ('draft', 'held', 'failed'))
         or (new.status = 'held' and old.status = 'queued')
         or (new.status = 'cancelled' and old.status in ('draft', 'queued', 'held', 'failed'))) then
      raise exception 'A message can''t go from % to %', old.status, new.status using errcode = '42501';
    end if;
    if old.claimed_until is not null and old.claimed_until > now() then
      raise exception 'This message is being sent right now' using errcode = '55006';
    end if;
    if new.status = 'queued' and (old.needs_secret or new.kind = 'mail_test') then
      raise exception 'This message is not sent again: ask for a new one' using errcode = '42501';
    end if;
    new.held_reason := case when new.status = 'held' then 'person' end;
    new.claimed_until := null;
    new.claim_token := null;
    new.next_attempt_at := null;
  end if;

  if new.status = 'queued' then
    new.held_reason := mail_admit(new.kind, new.to_address);
    if new.held_reason is not null then
      new.status := 'held';
    else
      new.attempts := 0;
      new.last_error := null;
      new.queued_at := now();
      -- The kind's life, or less when the sender says so (a token that ends sooner). Never more.
      new.send_before := least(case when tg_op = 'INSERT' then new.send_before end, now() + k.life);
    end if;
  end if;
  if new.status <> 'queued' then
    new.secret_sealed := null;
  end if;
  return new;
end $$;

-- Holds for everyone, the owner and system work included: a request's or a reply's email is the one
-- worked out above, once. (Runs after outbound_messages_guard: triggers go by name.)
create or replace function guard_desk_mail() returns trigger
language plpgsql as $$
declare
  d record;
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.status = 'queued' and old.status <> 'queued' and new.kind = 'ticket_reply'
       and not exists (select 1 from ticket_messages m where m.id = new.related_id and m.kind = 'reply' and m.removed_at is null) then
      raise exception 'That reply was removed, so it is not sent' using errcode = '42501';
    end if;
    return new;
  end if;
  select * into d from desk_mail_for(new.kind, new.related_type, new.related_id);
  if not found or new.status = 'draft' or new.to_address is distinct from d.to_address or new.to_name is distinct from d.to_name
     or new.body_text is distinct from d.body
     -- A subject over the length a message can carry ends in "…".
     or not (new.subject = d.subject or (length(new.subject) >= 100 and right(new.subject, 1) = '…' and left(new.subject, -1) = left(d.subject, length(new.subject) - 1))) then
    raise exception 'This email goes only with the request or reply it is about, as it was written' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger outbound_messages_ticket before insert or update on outbound_messages for each row
  when (new.kind in ('ticket_received', 'ticket_reply')) execute function guard_desk_mail();
create unique index outbound_messages_ticket_once on outbound_messages (company_id, kind, related_id) where kind in ('ticket_received', 'ticket_reply');

-- A removed reply that hasn't gone yet doesn't go. Whoever removes it may not see the outbox, so this runs
-- with its owner's rights, through 0031's own policy for that; it reads no message and answers nothing.
create or replace function cancel_removed_reply_mail() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.mail', true), '');
begin
  perform set_config('app.mail', 'on', true);
  update outbound_messages
     set status = 'cancelled', held_reason = null, secret_sealed = null, next_attempt_at = null, claimed_until = null, claim_token = null
   where company_id = new.company_id and kind = 'ticket_reply' and related_id = new.id
     and status in ('queued', 'held', 'failed') and (claimed_until is null or claimed_until < now());
  perform set_config('app.mail', kept, true);
  return null;
end $$;
revoke all on function cancel_removed_reply_mail() from public;
create trigger ticket_messages_cancel_mail after update on ticket_messages for each row
  when (old.removed_at is null and new.removed_at is not null) execute function cancel_removed_reply_mail();

-- Telling someone that a request is now theirs: only as it is given to them, and only its number.
-- 0031 forces its policies on the owner too, and none allows writing a kind: lifted for this one row.
alter table notice_kinds no force row level security;
insert into notice_kinds (kind, from_people) values ('request_assigned', true);
alter table notice_kinds force row level security;
create or replace function guard_request_notice() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('desk', 'edit') or new.subject_type is distinct from 'ticket' or not exists (
       select 1 from tickets t
        where t.id = new.subject_id and t.assignee_id = new.user_id and t.updated_at = now()
          and new.params = jsonb_build_object('number', t.number)) then
    raise exception 'This notice goes only to whoever a request has just been given to' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger notices_request before insert on notices for each row
  when (new.kind = 'request_assigned') execute function guard_request_notice();

-- ------------------------------------------------- existing companies today
--
-- The Support agent role, and exactly the new grants SYSTEM_ROLES gives each standard role
-- (services/permissions.ts; test/upgrade-backfill.test.ts checks it). A company's own role called
-- Support agent is kept, and no standard one is made beside it. FORCE is lifted only inside this
-- transaction, as 0024 and 0028 do. Only inserts: nothing an owner changed is changed back.
do $$
declare
  grants text[] := array[
    'Support agent:desk:view', 'Support agent:desk:create', 'Support agent:desk:edit', 'Support agent:clients:view',
    'Project manager:desk:view',
    'Owner:desk:view', 'Owner:desk:create', 'Owner:desk:edit', 'Owner:desk:approve', 'Owner:desk:export', 'Owner:desk:delete', 'Owner:desk:admin'
  ];
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;

  insert into roles (company_id, name, is_system)
  select c.company_id, 'Support agent', true
    from (select distinct company_id from roles) c
   where not exists (select 1 from roles r where r.company_id = c.company_id and lower(btrim(r.name)) = 'support agent');

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, split_part(g.x, ':', 2), split_part(g.x, ':', 3)
    from roles r join unnest(grants) as g(x) on split_part(g.x, ':', 1) = r.name
   where r.is_system
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = split_part(g.x, ':', 2) and p.action = split_part(g.x, ':', 3));

  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
