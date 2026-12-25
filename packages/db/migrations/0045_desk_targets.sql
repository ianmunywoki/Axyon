-- 0045: the help desk's targets and support plans (design, section 4, part SD-2), and five small fixes
-- to 0044 from its review (fix check of 3ed18a8).
--
-- From the review:
--   * F1: an email still waiting follows its contact. A new address is used; an archived contact, or a
--     request that now names someone else, calls it off.
--   * F2: the mark that stands for a token can no longer fold back together out of typed text.
--   * F3: "a request was given to you" is said only when it was, and once.
--   * F4: replies and notes are limited in the database too: 200 an hour for one person, on every request
--     together.
--   * F5: whoever wrote a request or reply may call off its email while it waits.
--
-- Forward-safe. Rollback: revert the code; leaving 0045 applied is harmless.

begin;

-- ------------------------------------------------------ the review of 0044

-- F2. As in 0044, but the mark becomes "(axyon:secret)": with square brackets, "[[[axyon:secret]]]"
-- turned into the mark itself. mail/layouts.ts does the same.
create or replace function desk_mail_line(p text) returns text
language sql immutable as $$
  select replace(regexp_replace(regexp_replace(p, '[\u0001-\u001F\u007F-\u009F\u2028\u2029]+', ' ', 'g'),
                 '^[\u0020\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]+|[\u0020\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]+$', '', 'g'),
                 '[[axyon:secret]]', '(axyon:secret)')
$$;

-- As in 0044, with the same change, and it says which request and contact the email is about.
drop function desk_mail_for(text, text, uuid);
create function desk_mail_for(p_kind text, p_type text, p_id uuid)
returns table (to_address text, to_name text, number text, title text, author text, reply text, subject text, body text, ticket_id uuid, contact_id uuid)
language sql stable as $$
  with company as (
    select desk_mail_line(coalesce(c.trading_name, c.legal_name)) as name from companies c where c.id = app_company_id()
  ), about as (
    select t.id as ticket_id, t.contact_id, t.client_id, t.number, desk_mail_line(t.subject) as title, null::text as author, null::text as reply
      from tickets t
     where p_kind = 'ticket_received' and p_type = 'ticket' and t.id = p_id and t.created_by = app_user_id() and t.created_at = now()
    union all
    select t.id as ticket_id, t.contact_id, t.client_id, t.number, desk_mail_line(t.subject), desk_mail_line(u.display_name), replace(m.body, '[[axyon:secret]]', '(axyon:secret)')
      from ticket_messages m join tickets t on t.id = m.ticket_id join users u on u.id = m.author_user_id
     where p_kind = 'ticket_reply' and p_type = 'ticket_message' and m.id = p_id and m.kind = 'reply' and m.removed_at is null
       and m.author_user_id = app_user_id() and m.created_at = now()
  )
  select k.email, desk_mail_line(k.name), a.number, a.title, a.author, a.reply,
         case p_kind when 'ticket_reply' then 'Reply from ' || c.name || ' (' || a.number || '): ' || a.title
                     else 'We have your message (' || a.number || '): ' || a.title end,
         case p_kind when 'ticket_reply' then a.author || ' at ' || c.name || ' replied:' || E'\n\n' || a.reply
                     else 'Thank you. ' || c.name || ' has your message “' || a.title || '”. Its number is ' || a.number || '.' end
           || E'\n\n' || c.name || E'\nSent with Axyon',
         a.ticket_id, a.contact_id
    from about a cross join company c
    join client_contacts k on k.id = a.contact_id and k.client_id = a.client_id
   where k.archived_at is null and mail_address_ok(k.email)
$$;

-- F5. As in 0044, with one more way to be allowed. Whoever re-creates this next starts from here.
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
     -- The message that goes with a request or reply this person has just written (0044).
     and not (tg_op = 'INSERT' and exists (select 1 from desk_mail_for(new.kind, new.related_type, new.related_id)))
     -- New here: calling off the email of one's own request or reply, and nothing else.
     and not (tg_op = 'UPDATE' and new.status = 'cancelled' and new.kind in ('ticket_received', 'ticket_reply') and old.created_by = app_user_id()) then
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

-- F3.
create or replace function guard_request_notice() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('desk', 'edit') or new.subject_type is distinct from 'ticket' or not exists (
       select 1 from tickets t
        where t.id = new.subject_id and t.assignee_id = new.user_id
          -- Given to them in this very transaction, by whoever is telling them.
          and exists (select 1 from ticket_events e where e.ticket_id = t.id and e.kind = 'assignment' and e.to_value = new.user_id::text and e.actor_id = app_user_id() and e.at = now())
          and new.params = jsonb_build_object('number', t.number)) then
    raise exception 'This notice goes only to whoever a request has just been given to' using errcode = '42501';
  end if;
  return new;
end $$;
create unique index notices_request_assigned_once on notices (company_id, user_id, subject_id, created_at) where kind = 'request_assigned';

-- F1. Which request and contact a request's email is about, set by the guard below and by nobody else
-- (no grant).
alter table outbound_messages
  add column desk_ticket_id uuid,
  add column desk_contact_id uuid,
  add constraint outbound_messages_desk_ticket foreign key (desk_ticket_id, company_id) references tickets (id, company_id),
  add constraint outbound_messages_desk_contact foreign key (desk_contact_id, company_id) references client_contacts (id, company_id);
create index outbound_messages_desk_waiting on outbound_messages (company_id, desk_contact_id) where desk_contact_id is not null and status in ('queued', 'held', 'failed');
-- As in 0044, and it writes those two down.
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
  new.desk_ticket_id := d.ticket_id;
  new.desk_contact_id := d.contact_id;
  return new;
end $$;

-- Runs with its owner's rights, through 0031's own policy for that: whoever changes a contact or a request
-- may not see the outbox. It answers nothing. A message being sent at that moment is left alone.
create or replace function desk_mail_follow() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.mail', true), '');
  go_to text;
  their_name text;
  o record;
  held text;
begin
  -- Apart, because a request's row has none of a contact's columns.
  if tg_table_name = 'client_contacts' then
    if new.archived_at is null and mail_address_ok(new.email) then
      go_to := new.email;
      their_name := desk_mail_line(new.name);
    end if;
  end if;
  perform set_config('app.mail', 'on', true);
  for o in
    select m.id, m.kind, m.status from outbound_messages m
     where m.company_id = new.company_id and m.status in ('queued', 'held', 'failed') and (m.claimed_until is null or m.claimed_until < now())
       and case tg_table_name when 'tickets' then m.desk_ticket_id = new.id else m.desk_contact_id = new.id end
     order by m.queued_at, m.id for update
  loop
    if go_to is null then
      update outbound_messages set status = 'cancelled', held_reason = null, next_attempt_at = null where id = o.id;
      continue;
    end if;
    -- One in the queue joins the new address's queue as any message would, one at a time: past ten in an
    -- hour, it is held and the owner is told.
    held := case when o.status = 'queued' then mail_admit(o.kind, go_to) end;
    update outbound_messages
       set to_address = go_to, to_name = their_name, status = case when held is null then status else 'held' end, held_reason = coalesce(held, held_reason)
     where id = o.id;
  end loop;
  perform set_config('app.mail', kept, true);
  return null;
end $$;
revoke all on function desk_mail_follow() from public;
create trigger client_contacts_desk_mail after update on client_contacts for each row
  when (old.email is distinct from new.email or old.archived_at is distinct from new.archived_at) execute function desk_mail_follow();
create trigger tickets_desk_mail after update on tickets for each row
  when (old.contact_id is distinct from new.contact_id) execute function desk_mail_follow();

-- F4. The API holds a person to 20 a minute; this is the ceiling whatever writes. Counted under a lock of
-- their own, so two at once can't both be the last.
--
-- How many the signed-in person has written in the last hour, on requests they no longer see as well. It runs
-- with its owner's rights, and answers with that number and nothing else.
create policy desk_count on ticket_messages for select to current_user using (current_setting('app.desk_count', true) = 'on');
create or replace function desk_messages_lately() returns int
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  n int;
begin
  perform set_config('app.desk_count', 'on', true);
  select count(*) into n from ticket_messages m
   where m.company_id = app_company_id() and m.author_user_id = app_user_id() and m.created_at > now() - interval '1 hour';
  perform set_config('app.desk_count', '', true);
  return n;
end $$;
revoke all on function desk_messages_lately() from public;
grant execute on function desk_messages_lately() to axyon_app;

create or replace function limit_ticket_messages() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('desk-messages:' || new.company_id || ':' || app_user_id(), 0));
  if desk_messages_lately() >= 200 then
    raise exception 'One person can write 200 replies and notes in an hour' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger ticket_messages_limit before insert on ticket_messages for each row execute function limit_ticket_messages();
create index ticket_messages_by_author on ticket_messages (company_id, author_user_id, created_at) where author_user_id is not null;

-- ============================================================ SD-2: targets and support plans
--
--   * desk_settings: each company's working hours by weekday (Nairobi time), and how many days after a
--     request is resolved it closes by itself. No row: Monday to Friday, 08:00 to 17:00, 7 days (W2-D10).
--   * support_plans: what a client is promised. It may point at the repeating invoice that pays for it and
--     the project its time goes to. One active plan for each client; ended, never deleted.
--   * desk_targets: minutes of working time to the first reply and to resolving, by priority, for the company
--     or one plan. No row: the starting targets of W2-D10.
--   * The clock. Working time only: nights, closed days and Kenyan public holidays don't count, and nor does
--     time spent waiting for the client. The database works out every due time as a request is raised or
--     changed, and marks a missed target; nobody has a grant on those columns. (services/desk-clock.ts is the
--     same clock for the screen; desk-clock.test.ts holds the two together.)
--   * desk_watch: what the worker does every five minutes. Warns at 75% of a target, marks one missed, says
--     when a request has lain unassigned for 30 working minutes, and closes what has stayed resolved. Each
--     once. Only axyon_worker may call it.

-- --------------------------------------------------------------- the clock

-- The days nobody works. The same list as the ledger's (kenya-holidays.ts); a test compares the two. A year
-- it doesn't cover yet has none, which can only make a due time earlier.
create table kenya_holidays (
  day   date primary key,
  name  text not null
);
insert into kenya_holidays (day, name) values
  ('2026-01-01', 'New Year’s Day'), ('2026-03-20', 'Idd-ul-Fitr'), ('2026-04-03', 'Good Friday'), ('2026-04-06', 'Easter Monday'),
  ('2026-05-01', 'Labour Day'), ('2026-05-27', 'Idd-ul-Adha'), ('2026-06-01', 'Madaraka Day'), ('2026-10-10', 'Mazingira Day'),
  ('2026-10-20', 'Mashujaa Day'), ('2026-12-12', 'Jamhuri Day'), ('2026-12-25', 'Christmas Day'), ('2026-12-26', 'Boxing Day'),
  ('2027-01-01', 'New Year’s Day'), ('2027-03-26', 'Good Friday'), ('2027-03-29', 'Easter Monday'), ('2027-05-01', 'Labour Day'),
  ('2027-06-01', 'Madaraka Day'), ('2027-10-10', 'Mazingira Day'), ('2027-10-11', 'Mazingira Day (day in place of Sunday)'), ('2027-10-20', 'Mashujaa Day'),
  ('2027-12-12', 'Jamhuri Day'), ('2027-12-13', 'Jamhuri Day (day in place of Sunday)'), ('2027-12-25', 'Christmas Day'), ('2027-12-26', 'Boxing Day'),
  ('2027-12-27', 'Boxing Day (day in place of Sunday)');
alter table kenya_holidays enable row level security;
alter table kenya_holidays force row level security;
create policy anyone on kenya_holidays for select using (true);
grant select on kenya_holidays to axyon_app;
create trigger kenya_holidays_no_truncate before truncate on kenya_holidays for each statement execute function forbid_change();

-- Hours as two lists, Monday first: the minute of the day work starts and ends, both empty on a closed day.
-- At least five hours a week, so that a due time is always found.
create or replace function desk_hours_ok(p_opens int[], p_closes int[]) returns boolean
language sql immutable as $$
  select array_ndims(p_opens) = 1 and array_ndims(p_closes) = 1 and array_lower(p_opens, 1) = 1 and array_lower(p_closes, 1) = 1
     and array_length(p_opens, 1) = 7 and array_length(p_closes, 1) = 7
     and (select bool_and((o is null) = (c is null) and (o is null or (o >= 0 and o < c and c <= 1440))) and coalesce(sum(c - o), 0) >= 300
            from unnest(p_opens, p_closes) as h(o, c))
$$;

/** The moment `p_time` of working time after `p_from`. */
create or replace function desk_work_add(p_from timestamptz, p_time interval, p_opens int[], p_closes int[]) returns timestamptz
language plpgsql stable as $$
declare
  that date := (p_from at time zone 'Africa/Nairobi')::date;
  left_over interval := p_time;
  starts timestamptz;
  ends timestamptz;
  n int;
begin
  for i in 0..7300 loop
    n := extract(isodow from that)::int;
    if p_opens[n] is not null and not exists (select 1 from kenya_holidays h where h.day = that) then
      starts := greatest(p_from, (that + make_interval(mins => p_opens[n])) at time zone 'Africa/Nairobi');
      ends := (that + make_interval(mins => p_closes[n])) at time zone 'Africa/Nairobi';
      if starts < ends then
        if left_over <= ends - starts then
          return starts + left_over;
        end if;
        left_over := left_over - (ends - starts);
      end if;
    end if;
    that := that + 1;
  end loop;
  raise exception 'Axyon: no due time within twenty years' using errcode = '22008';
end $$;

create or replace function desk_work_add(p_from timestamptz, p_minutes int, p_opens int[], p_closes int[]) returns timestamptz
language sql stable as $$ select desk_work_add(p_from, make_interval(mins => p_minutes), p_opens, p_closes) $$;

/** The working time between two moments, exactly: added up over many short stops, nothing is gained. */
create or replace function desk_work_time(p_from timestamptz, p_to timestamptz, p_opens int[], p_closes int[]) returns interval
language sql stable as $$
  select coalesce(sum(greatest(interval '0',
           least(p_to, (d.day + make_interval(mins => p_closes[d.n])) at time zone 'Africa/Nairobi')
           - greatest(p_from, (d.day + make_interval(mins => p_opens[d.n])) at time zone 'Africa/Nairobi'))), interval '0')
    from (select g::date as day, extract(isodow from g)::int as n
            from generate_series((p_from at time zone 'Africa/Nairobi')::date::timestamp, (p_to at time zone 'Africa/Nairobi')::date::timestamp, interval '1 day') g) d
   where p_opens[d.n] is not null and not exists (select 1 from kenya_holidays h where h.day = d.day)
$$;

/** The same in minutes, part of a minute counted as one: for showing, never for adding up. */
create or replace function desk_work_between(p_from timestamptz, p_to timestamptz, p_opens int[], p_closes int[]) returns int
language sql stable as $$ select ceil(extract(epoch from desk_work_time(p_from, p_to, p_opens, p_closes)) / 60)::int $$;

-- ------------------------------------------------------------------ tables

create table desk_settings (
  company_id       uuid primary key references companies(id),
  opens            int[] not null,
  closes           int[] not null,
  auto_close_days  int not null default 7 check (auto_close_days between 1 and 90),
  -- SD-4: whether a client is asked how it went.
  rating_on        boolean not null default false,
  updated_by       uuid references users(id),
  updated_at       timestamptz not null default now(),
  constraint desk_settings_hours check (coalesce(desk_hours_ok(opens, closes), false))
);

create table support_plans (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references companies(id),
  client_id             uuid not null,
  name                  text not null check (length(btrim(name)) between 1 and 120 and name !~ '[[:cntrl:]]' and not has_hidden_characters(name)),
  recurring_invoice_id  uuid,
  project_id            uuid,
  -- Each month. Empty: no limit is agreed.
  hours_included        numeric(6, 2) check (hours_included > 0 and hours_included <= 1000),
  starts_on             date not null check (starts_on between date '2000-01-01' and date '2200-01-01'),
  ends_on               date check (ends_on <= date '2200-01-01'),
  status                text not null default 'active' check (status in ('active', 'ended')),
  created_by            uuid not null references users(id),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  ended_by              uuid references users(id),
  ended_at              timestamptz,
  unique (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (recurring_invoice_id, company_id) references recurring_invoices (id, company_id),
  foreign key (project_id, company_id) references projects (id, company_id),
  check (ends_on is null or ends_on >= starts_on),
  check ((status = 'ended') = (ended_at is not null)),
  check ((ended_at is null) = (ended_by is null))
);
create unique index support_plans_one_active on support_plans (company_id, client_id) where status = 'active';

create table desk_targets (
  id                      uuid primary key default gen_random_uuid(),
  company_id              uuid not null references companies(id),
  -- Empty: the company's own.
  plan_id                 uuid,
  priority                text not null check (priority in ('low', 'normal', 'high', 'urgent')),
  -- Working time. 240 hours is the longest.
  first_response_minutes  int not null check (first_response_minutes between 5 and 14400),
  resolution_minutes      int not null check (resolution_minutes between 5 and 14400),
  updated_by              uuid references users(id),
  updated_at              timestamptz not null default now(),
  unique nulls not distinct (company_id, plan_id, priority),
  foreign key (plan_id, company_id) references support_plans (id, company_id),
  check (resolution_minutes >= first_response_minutes)
);

do $$
declare
  t text;
begin
  foreach t in array array['desk_settings', 'support_plans', 'desk_targets'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
  end loop;
end $$;
-- Hours and targets are read by the clock, for whoever changes a request.
create policy company_isolation on desk_settings using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy company_isolation on desk_targets using (company_id = app_company_id()) with check (company_id = app_company_id());
-- A plan says what a client pays for: for people at the help desk.
create policy company_isolation on support_plans
  using (company_id = app_company_id() and (app_can('desk', 'view') or app_can('desk', 'create') or app_can('desk', 'edit')))
  with check (company_id = app_company_id() and (app_can('desk', 'view') or app_can('desk', 'create') or app_can('desk', 'edit')));

grant select on desk_settings, desk_targets, support_plans to axyon_app;
grant insert (company_id, opens, closes, auto_close_days), update (opens, closes, auto_close_days) on desk_settings to axyon_app;
grant insert (company_id, plan_id, priority, first_response_minutes, resolution_minutes), update (first_response_minutes, resolution_minutes) on desk_targets to axyon_app;
-- A plan's own targets can be taken away, so that the company's apply again.
grant delete on desk_targets to axyon_app;
grant insert (company_id, client_id, name, recurring_invoice_id, project_id, hours_included, starts_on, ends_on, created_by),
      update (name, recurring_invoice_id, project_id, hours_included, starts_on, ends_on, status) on support_plans to axyon_app;

-- Who may set what a client is promised: desk:admin.
create or replace function guard_desk_setup() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return coalesce(new, old);
  end if;
  if not app_can('desk', 'admin') then
    raise exception 'Your role does not allow setting up the help desk' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    if old.plan_id is null then
      raise exception 'The company''s own targets are changed, not removed' using errcode = '42501';
    end if;
    return old;
  end if;
  new.updated_by := app_user_id();
  new.updated_at := now();
  return new;
end $$;
create trigger desk_settings_guard before insert or update on desk_settings for each row execute function guard_desk_setup();
create trigger desk_targets_guard before insert or update or delete on desk_targets for each row execute function guard_desk_setup();

create or replace function guard_support_plan() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('desk', 'admin') then
    raise exception 'Your role does not allow changing support plans' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if new.created_by is distinct from app_user_id() then
      raise exception 'A plan is added in your own name' using errcode = '42501';
    end if;
    if not exists (select 1 from clients c where c.id = new.client_id and c.archived_at is null) then
      raise exception 'Choose a client that is not archived' using errcode = '42501';
    end if;
  elsif old.status = 'ended' then
    raise exception 'A plan that has ended stays as it was' using errcode = '42501';
  end if;
  if new.recurring_invoice_id is not null and (tg_op = 'INSERT' or new.recurring_invoice_id is distinct from old.recurring_invoice_id)
     and not exists (select 1 from recurring_invoices r where r.id = new.recurring_invoice_id and r.client_id = new.client_id and r.status <> 'ended') then
    raise exception 'Choose one of this client''s own repeating invoices' using errcode = '42501';
  end if;
  if new.project_id is not null and (tg_op = 'INSERT' or new.project_id is distinct from old.project_id)
     and not exists (select 1 from projects p where p.id = new.project_id and p.client_id = new.client_id) then
    raise exception 'Choose one of this client''s own projects' using errcode = '42501';
  end if;
  new.updated_at := now();
  if new.status = 'ended' then
    new.ended_by := app_user_id();
    new.ended_at := now();
  end if;
  return new;
end $$;
create trigger support_plans_guard before insert or update on support_plans for each row execute function guard_support_plan();
create trigger support_plans_no_delete before delete on support_plans for each row execute function forbid_change();

-- A company's hours, or the ones every company starts with.
create or replace function desk_hours(p_company uuid, out opens int[], out closes int[])
language sql stable as $$
  select coalesce(s.opens, array[480, 480, 480, 480, 480, null, null]), coalesce(s.closes, array[1020, 1020, 1020, 1020, 1020, null, null])
    from (select 1) x left join desk_settings s on s.company_id = p_company
$$;

/** What is promised for a request of this client and priority today: by its plan, else by the company, else as every company starts. */
create or replace function desk_promise(p_company uuid, p_client uuid, p_priority text, out plan uuid, out first_minutes int, out resolution_minutes int)
language sql stable as $$
  with covered as (
    select p.id from support_plans p
     where p.company_id = p_company and p.client_id = p_client and p.status = 'active'
       and (now() at time zone 'Africa/Nairobi')::date between p.starts_on and coalesce(p.ends_on, date 'infinity')
  )
  select (select id from covered), t.first_response_minutes, t.resolution_minutes
    from (
      select 1 as rank, d.first_response_minutes, d.resolution_minutes from desk_targets d where d.company_id = p_company and d.priority = p_priority and d.plan_id = (select id from covered)
      union all
      select 2, d.first_response_minutes, d.resolution_minutes from desk_targets d where d.company_id = p_company and d.priority = p_priority and d.plan_id is null
      union all
      select 3, s.f, s.r from (values ('urgent', 60, 240), ('high', 240, 480), ('normal', 480, 1440), ('low', 960, 2400)) as s(priority, f, r) where s.priority = p_priority
    ) t
   order by t.rank limit 1
$$;

-- ----------------------------------------------------- the clock on a request

alter table tickets
  -- What was promised when it was raised, or when its priority or client last changed.
  add column first_response_minutes  int check (first_response_minutes > 0),
  add column resolution_minutes      int check (resolution_minutes > 0),
  -- Since when it has been waiting for the client, or resolved: the clock stands still.
  add column paused_since            timestamptz,
  -- How long it has stood still, exactly. paused_minutes (0044) is the same in whole minutes.
  add column paused_time             interval not null default interval '0' check (paused_time >= interval '0'),
  -- The working hours it was raised under. It keeps them, whatever the company's hours become.
  add column clock_opens             int[],
  add column clock_closes            int[],
  -- When 75% of each target is used, and when it will have lain unassigned for 30 working minutes.
  add column first_response_warn_at  timestamptz,
  add column resolution_warn_at      timestamptz,
  add column unassigned_warn_at      timestamptz,
  add column warned_response         boolean not null default false,
  add column warned_resolution       boolean not null default false,
  add column told_unassigned         boolean not null default false,
  -- Whether the help desk has been told of each miss, whoever marked it.
  add column told_late_response      boolean not null default false,
  add column told_late_resolution    boolean not null default false,
  add constraint tickets_clock_hours check (clock_opens is null or coalesce(desk_hours_ok(clock_opens, clock_closes), false)),
  add constraint tickets_plan foreign key (plan_id, company_id) references support_plans (id, company_id);
-- What the worker looks through: open requests, and closed ones with a miss not told yet.
create index tickets_watch on tickets (company_id, opened_at)
  where status <> 'closed' or (breached_response and not told_late_response) or (breached_resolution and not told_late_resolution);

/** How long a request has stood still so far, from its own record of moves. Used once for older requests, and by the sample data. */
create or replace function desk_paused_time(p_ticket uuid, p_opens int[], p_closes int[]) returns interval
language sql stable as $$
  select coalesce(sum(desk_work_time(m.at, m.until, p_opens, p_closes)), interval '0')
    from (select e.at, e.to_value, lead(e.at) over (order by e.seq) as until from ticket_events e where e.ticket_id = p_ticket and e.kind = 'status') m
   where m.to_value in ('waiting_client', 'resolved') and m.until is not null
$$;

-- Runs after keep_ticket, which has set the moves and the first reply's time. Nobody has a grant on what this
-- writes, so no statement can bring a due time forward, push it back or clear a miss.
create or replace function time_ticket() returns trigger
language plpgsql as $$
declare
  h record;
  p record;
  still constant text[] := array['waiting_client', 'resolved'];
  afresh boolean;
  retarget boolean;
begin
  if tg_op = 'UPDATE' and old.status = 'closed' then
    return new;
  end if;
  -- No due time yet: a new request, or one from before there were targets.
  afresh := new.resolution_due is null;
  if new.clock_opens is null then
    select * into h from desk_hours(new.company_id);
    new.clock_opens := h.opens;
    new.clock_closes := h.closes;
  else
    select new.clock_opens as opens, new.clock_closes as closes into h;
  end if;
  retarget := afresh or new.priority <> old.priority or new.client_id is distinct from old.client_id;

  -- What was missed before this change is missed, whatever the change does to the due times.
  if tg_op = 'UPDATE' and not afresh then
    if old.first_responded_at is null and coalesce(new.first_responded_at, now()) > old.first_response_due then
      new.breached_response := true;
    end if;
    if old.paused_since is null and now() > old.resolution_due then
      new.breached_resolution := true;
    end if;
  end if;
  if tg_op = 'UPDATE' and new.status <> old.status then
    if old.paused_since is not null and not (new.status = any (still)) then
      new.paused_time := old.paused_time + desk_work_time(old.paused_since, now(), h.opens, h.closes);
      new.paused_minutes := floor(extract(epoch from new.paused_time) / 60)::int;
      new.paused_since := null;
    elsif old.paused_since is null and new.status = any (still) then
      new.paused_since := now();
    end if;
  end if;

  if retarget then
    select * into p from desk_promise(new.company_id, new.client_id, new.priority);
    if p.first_minutes is null then
      return new; -- No such priority: the table's own check refuses it next.
    end if;
    new.plan_id := p.plan;
    new.resolution_minutes := p.resolution_minutes;
    -- Once answered, the first reply's target is settled.
    if afresh or new.first_responded_at is null then
      new.first_response_minutes := p.first_minutes;
      new.first_response_due := desk_work_add(new.opened_at, p.first_minutes, h.opens, h.closes);
      new.first_response_warn_at := desk_work_add(new.opened_at, ceil(p.first_minutes * 0.75)::int, h.opens, h.closes);
    end if;
  end if;
  if retarget or new.paused_time <> old.paused_time then
    new.resolution_due := desk_work_add(new.opened_at, make_interval(mins => new.resolution_minutes) + new.paused_time, h.opens, h.closes);
    new.resolution_warn_at := desk_work_add(new.opened_at, make_interval(mins => ceil(new.resolution_minutes * 0.75)::int) + new.paused_time, h.opens, h.closes);
  end if;
  if new.assignee_id is not null then
    new.unassigned_warn_at := null;
  elsif tg_op = 'INSERT' or old.assignee_id is not null or (afresh and new.unassigned_warn_at is null) then
    new.unassigned_warn_at := desk_work_add(case when tg_op = 'UPDATE' and old.assignee_id is not null then now() else new.opened_at end, 30, h.opens, h.closes);
  end if;

  -- A miss, once marked, stays marked, whatever the request becomes.
  if not new.breached_response and (afresh or tg_op = 'INSERT' or old.first_responded_at is null)
     and coalesce(new.first_responded_at, new.closed_at, now()) > new.first_response_due then
    new.breached_response := true;
  end if;
  if not new.breached_resolution and new.paused_since is null and coalesce(new.closed_at, now()) > new.resolution_due
     and not (tg_op = 'UPDATE' and old.paused_since is not null) then
    new.breached_resolution := true;
  end if;
  if new.breached_response or new.breached_resolution then
    new.escalation_level := 2;
  end if;
  return new;
end $$;
create trigger tickets_3_time before insert or update on tickets for each row execute function time_ticket();

-- A miss and an escalation are part of the request's record, whoever or whatever found them.
create or replace function record_target_events() returns trigger
language plpgsql as $$
begin
  if new.breached_response and not (tg_op = 'UPDATE' and old.breached_response) then
    insert into ticket_events (company_id, ticket_id, kind, to_value, actor_id) values (new.company_id, new.id, 'target_missed', 'first_reply', app_user_id());
  end if;
  if new.breached_resolution and not (tg_op = 'UPDATE' and old.breached_resolution) then
    insert into ticket_events (company_id, ticket_id, kind, to_value, actor_id) values (new.company_id, new.id, 'target_missed', 'resolution', app_user_id());
  end if;
  if new.escalation_level > (case when tg_op = 'UPDATE' then old.escalation_level else 0 end) then
    insert into ticket_events (company_id, ticket_id, kind, from_value, to_value, actor_id)
    values (new.company_id, new.id, 'escalation', (case when tg_op = 'UPDATE' then old.escalation_level else 0 end)::text, new.escalation_level::text, app_user_id());
  end if;
  return null;
end $$;
-- After tickets_events: a move is recorded before what it showed.
create trigger tickets_events_targets after insert or update on tickets for each row execute function record_target_events();

-- ------------------------------------------------------------- the worker

-- Raised by Axyon alone, never by a person.
alter table notice_kinds no force row level security;
insert into notice_kinds (kind, from_people) values
  ('request_reply_soon', false), ('request_due_soon', false), ('request_reply_late', false), ('request_late', false), ('request_unassigned', false);
alter table notice_kinds force row level security;

/** Whether a request needs something from the worker now. */
create or replace function desk_due(t tickets, p_now timestamptz, p_close_days int) returns boolean
language sql immutable as $$
  select (t.breached_response and not t.told_late_response) or (t.breached_resolution and not t.told_late_resolution)
      or (t.status = 'resolved' and t.resolved_at <= p_now - make_interval(days => p_close_days))
      or (t.status <> 'closed' and t.first_responded_at is null and ((not t.warned_response and not t.breached_response and t.first_response_warn_at <= p_now) or (not t.breached_response and t.first_response_due <= p_now)))
      or (t.status <> 'closed' and t.paused_since is null and ((not t.warned_resolution and not t.breached_resolution and t.resolution_warn_at <= p_now) or (not t.breached_resolution and t.resolution_due <= p_now)
                                      or (not t.told_unassigned and t.assignee_id is null and t.unassigned_warn_at <= p_now)))
$$;

-- The functions below find requests through a policy for the role that owns them alone, open only while one of
-- them runs (the pattern of 0006, 0023, 0027 and 0031).
create policy desk_watch on tickets for all to current_user
  using (current_setting('app.desk_watch', true) = 'on') with check (current_setting('app.desk_watch', true) = 'on');
create policy desk_watch on desk_settings for select to current_user using (current_setting('app.desk_watch', true) = 'on');

create or replace function desk_watch_companies(p_now timestamptz) returns setof uuid
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_now is null then
    raise exception 'Axyon: no time is given' using errcode = '22023';
  end if;
  perform set_config('app.desk_watch', 'on', true);
  return query
    select t.company_id from tickets t left join desk_settings s on s.company_id = t.company_id
     where (t.status <> 'closed' or (t.breached_response and not t.told_late_response) or (t.breached_resolution and not t.told_late_resolution))
       and desk_due(t, p_now, coalesce(s.auto_close_days, 7))
     group by t.company_id order by min(least(t.first_response_warn_at, t.resolution_warn_at, t.unassigned_warn_at, t.resolved_at)), t.company_id
     limit 5000;
  perform set_config('app.desk_watch', '', true);
end $$;

-- One notice to one person, or to everyone who runs the help desk: active people whose role has desk:edit,
-- and sees every request, so that the notice can be opened.
create or replace function desk_tell(p_ticket tickets, p_kind text, p_user uuid) returns void
language plpgsql as $$
begin
  insert into notices (company_id, user_id, kind, subject_type, subject_id, params)
  select p_ticket.company_id, m.user_id, p_kind, 'ticket', p_ticket.id, jsonb_build_object('number', p_ticket.number)
    from memberships m join users u on u.id = m.user_id
   where m.company_id = p_ticket.company_id and m.status = 'active' and not u.is_agent
     and case when p_user is not null then m.user_id = p_user
              else exists (select 1 from role_permissions rp where rp.company_id = m.company_id and rp.role_id = m.role_id and rp.scope = 'all'
                             and rp.module = 'desk' and rp.action in ('edit', 'admin'))
                   and exists (select 1 from role_permissions rp where rp.company_id = m.company_id and rp.role_id = m.role_id and rp.scope = 'all'
                             and rp.module = 'desk' and rp.action in ('view', 'admin')) end;
end $$;
revoke all on function desk_tell(tickets, text, uuid) from public;

/**
 * Look at up to `p_limit` of the current company's requests that need something, do it, and answer how many
 * there were. Each thing is done once: its mark is on the request, whose row is held meanwhile, so two workers
 * never both do it. A target already missed is not first warned about.
 */
create or replace function desk_watch(p_now timestamptz, p_limit int) returns int
language plpgsql security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  t tickets%rowtype;
  days int;
  done int := 0;
  late_reply boolean;
  late_end boolean;
  soon_reply boolean;
  soon_end boolean;
  alone boolean;
begin
  if app_company_id() is null or p_now is null then
    raise exception 'Axyon: no company or time is set' using errcode = '42501';
  end if;
  perform set_config('app.desk_watch', 'on', true);
  days := coalesce((select s.auto_close_days from desk_settings s where s.company_id = app_company_id()), 7);
  for t in
    select * from tickets x
     where x.company_id = app_company_id() and (x.status <> 'closed' or (x.breached_response and not x.told_late_response) or (x.breached_resolution and not x.told_late_resolution))
       and desk_due(x, p_now, days)
     order by x.opened_at, x.id limit p_limit for update skip locked
  loop
    done := done + 1;
    -- Missed now, or marked already by whatever change came before this look, and not told yet.
    late_reply := not t.told_late_response and (t.breached_response or (t.status <> 'closed' and t.first_responded_at is null and t.first_response_due <= p_now));
    late_end := not t.told_late_resolution and (t.breached_resolution or (t.status <> 'closed' and t.paused_since is null and t.resolution_due <= p_now));
    soon_reply := t.status <> 'closed' and not late_reply and not t.breached_response and not t.warned_response and t.first_responded_at is null and t.first_response_warn_at <= p_now;
    soon_end := t.status <> 'closed' and not late_end and not t.breached_resolution and not t.warned_resolution and t.paused_since is null and t.resolution_warn_at <= p_now;
    alone := t.status <> 'closed' and not t.told_unassigned and t.assignee_id is null and t.paused_since is null and t.unassigned_warn_at <= p_now;
    update tickets
       set breached_response = breached_response or late_reply, breached_resolution = breached_resolution or late_end,
           warned_response = warned_response or late_reply or soon_reply, warned_resolution = warned_resolution or late_end or soon_end,
           told_unassigned = told_unassigned or alone, told_late_response = told_late_response or late_reply, told_late_resolution = told_late_resolution or late_end,
           escalation_level = greatest(escalation_level, case when late_reply or late_end then 2 when soon_reply or soon_end then 1 else 0 end)
     where id = t.id;
    if soon_reply then perform desk_tell(t, 'request_reply_soon', t.assignee_id); end if;
    if soon_end then perform desk_tell(t, 'request_due_soon', t.assignee_id); end if;
    if late_reply then perform desk_tell(t, 'request_reply_late', null); end if;
    if late_end then perform desk_tell(t, 'request_late', null); end if;
    if alone then perform desk_tell(t, 'request_unassigned', null); end if;
    if t.status = 'resolved' and t.resolved_at <= p_now - make_interval(days => days) then
      update tickets set status = 'closed' where id = t.id;
    end if;
  end loop;
  perform set_config('app.desk_watch', '', true);
  return done;
end $$;
revoke all on function desk_watch_companies(timestamptz), desk_watch(timestamptz, int) from public;
grant execute on function desk_watch_companies(timestamptz), desk_watch(timestamptz, int) to axyon_worker;

-- ------------------------------------------------- requests from before this
--
-- Each open request gets its targets, counted from when it was raised, with the time it has stood still taken
-- off. What it had already missed is marked, without telling anyone. FORCE is lifted only inside this
-- transaction, as in 0024.
do $$
begin
  alter table tickets no force row level security;
  alter table ticket_events no force row level security;
  update tickets t
     set paused_since = case when t.status in ('waiting_client', 'resolved') then coalesce((select max(e.at) from ticket_events e where e.ticket_id = t.id and e.kind = 'status'), now()) end,
         paused_time = p.stood, paused_minutes = floor(extract(epoch from p.stood) / 60)::int
    from (select x.id, desk_paused_time(x.id, (desk_hours(x.company_id)).opens, (desk_hours(x.company_id)).closes) as stood from tickets x where x.status <> 'closed') p
   where p.id = t.id;
  update tickets set told_late_response = breached_response, told_late_resolution = breached_resolution, told_unassigned = true
   where status <> 'closed' and (breached_response or breached_resolution);
  alter table tickets force row level security;
  alter table ticket_events force row level security;
end $$;

commit;
