-- 0061: time on requests, ratings and the monthly service report (design, section 4, part SD-4).
--
--   * time_entries.ticket_id: time spent on a request. It goes to the request's project (the one chosen for
--     it, or its support plan's), so the timesheet, the project and time billing have it as they have any
--     time. One's own, by whoever may answer the request; somebody else's needs projects:edit.
--   * ticket_ratings: "how did we do?", asked once after a request is closed. Only the worker's role can
--     ask, and only whoever holds the link in that email can answer, once. The app's role can read what
--     was said, and can write nothing: no member can rate, or change a rating.
--   * service_reports: what a client is told of one month. The database works out every figure
--     (desk_month), for the page and for the report alike, and keeps the report as it was issued.
--
-- What leaves the company: figures, and each request's number and subject. Never a message or a staff note,
-- who worked on it, for how long, or what they wrote about their time. Hours appear only as one total, and
-- only for a client whose plan includes hours.
--
-- Forward-safe. Rollback: revert the code; leaving 0061 applied is harmless.

begin;

-- ======================================================================= time

alter table time_entries
  add column ticket_id uuid,
  add constraint time_entries_ticket foreign key (ticket_id, company_id) references tickets (id, company_id),
  -- The request says what the work was.
  add constraint time_entries_ticket_or_task check (ticket_id is null or task_id is null);
create index time_entries_ticket on time_entries (company_id, ticket_id, entry_date) where ticket_id is not null;

-- The functions below find what they need through policies for the role that owns them alone, open only
-- while one of them runs (the pattern of 0006, 0023, 0027, 0031 and 0045).
create policy desk_time on projects for select to current_user using (current_setting('app.desk_time', true) = 'on');
create policy desk_time on support_plans for select to current_user using (current_setting('app.desk_time', true) = 'on');
create policy desk_time on time_entries for select to current_user using (current_setting('app.desk_time', true) = 'on');

/**
 * The project a request's time goes to: the one chosen for it, else its support plan's. Its code and name,
 * for whoever sees the request, who may not see projects or plans: never its budget or rates. No row when
 * there is none, or when the project has since gone to another client.
 */
create or replace function desk_time_project(p_ticket uuid, out id uuid, out code text, out name text, out is_open boolean, out is_billable boolean) returns setof record
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.desk_time', 'on', true);
  return query
    select p.id, p.code, p.name, p.status not in ('done', 'cancelled'), p.billing_type <> 'not_billable'
      from tickets t left join support_plans s on s.id = t.plan_id and s.company_id = t.company_id
      join projects p on p.id = coalesce(t.project_id, s.project_id) and p.company_id = t.company_id and p.client_id is not distinct from t.client_id
     where t.id = p_ticket and t.company_id = app_company_id()
       -- As the policy on requests says it: this runs with its owner's rights.
       and (app_can('desk', 'view') or t.assignee_id = app_user_id() or t.created_by = app_user_id());
  perform set_config('app.desk_time', '', true);
end $$;
revoke all on function desk_time_project(uuid) from public;
grant execute on function desk_time_project(uuid) to axyon_app;

/** The names of the projects the signed-in person has logged time on through a request, for their own timesheet. */
create or replace function desk_my_time_projects(out id uuid, out code text, out name text) returns setof record
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.desk_time', 'on', true);
  return query
    select p.id, p.code, p.name from projects p
     where p.company_id = app_company_id()
       and exists (select 1 from time_entries e where e.company_id = p.company_id and e.project_id = p.id and e.ticket_id is not null and e.user_id = app_user_id());
  perform set_config('app.desk_time', '', true);
end $$;
revoke all on function desk_my_time_projects() from public;
grant execute on function desk_my_time_projects() to axyon_app;

-- Time on a request needs no sight of the project (0018 asks for that): the guard below holds it to the
-- request's own.
create policy time_on_request on time_entries for insert with check (
  company_id = app_company_id() and created_by = app_user_id() and time_bill_id is null and invoice_id is null
  and ticket_id is not null and (user_id = app_user_id() or app_can('projects', 'edit'))
);

create or replace function guard_request_time() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  t tickets%rowtype;
  goes_to record;
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.ticket_id is distinct from old.ticket_id or new.project_id <> old.project_id then
      raise exception 'Time on a request stays with it and its project' using errcode = '42501';
    end if;
    return new;
  end if;
  -- Under the policy on requests: one this person can't see isn't there.
  select * into t from tickets x where x.id = new.ticket_id;
  if t.id is null then
    raise exception 'That request was not found' using errcode = '42501';
  end if;
  if app_can('projects', 'edit') is not true
     and (new.user_id is distinct from app_user_id() or (app_can('desk', 'create') is not true and t.assignee_id is distinct from app_user_id())) then
    raise exception 'Your role does not allow logging this time' using errcode = '42501';
  end if;
  if not exists (select 1 from memberships m where m.company_id = new.company_id and m.user_id = new.user_id and m.status = 'active') then
    raise exception 'Time belongs to someone active in the company' using errcode = '42501';
  end if;
  select * into goes_to from desk_time_project(new.ticket_id);
  if goes_to.id is null or not goes_to.is_open or new.project_id is distinct from goes_to.id then
    raise exception 'Time on a request goes to that request''s own project' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger time_entries_request_add before insert on time_entries for each row
  when (new.ticket_id is not null) execute function guard_request_time();
create trigger time_entries_request_keep before update on time_entries for each row
  when (old.ticket_id is not null or new.ticket_id is not null) execute function guard_request_time();

-- Which project a request's time goes to, where its plan doesn't say or says another: desk:edit, by someone
-- who sees projects. guard_ticket (0044) knows nothing of this column, so the rule is here.
grant update (project_id) on tickets to axyon_app;
create or replace function guard_request_project() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  -- Another client: the old client's project doesn't come along.
  if new.client_id is distinct from old.client_id and new.project_id is not distinct from old.project_id then
    new.project_id := null;
    return new;
  end if;
  if new.project_id is not distinct from old.project_id or is_schema_admin() then
    return new;
  end if;
  if app_can('desk', 'edit') is not true or app_can('projects', 'view') is not true then
    raise exception 'Your role does not allow choosing where a request''s time goes' using errcode = '42501';
  end if;
  if old.status = 'closed' then
    raise exception 'A closed request can''t be changed' using errcode = 'P0001';
  end if;
  if new.project_id is not null and not exists (
       select 1 from projects p where p.id = new.project_id and p.client_id is not distinct from new.client_id and p.status not in ('done', 'cancelled')) then
    raise exception 'Choose an open project of this request''s client' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger tickets_1_project before update on tickets for each row
  when (old.project_id is distinct from new.project_id or old.client_id is distinct from new.client_id) execute function guard_request_project();

-- It is one of the request's details, so changing it is in its record.
alter table ticket_events drop constraint ticket_events_check;
alter table ticket_events add constraint ticket_events_check
  check ((kind = 'edited') = (field is not null) and field in ('subject', 'client', 'contact', 'group', 'category', 'project'));
create or replace function record_request_project() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  insert into ticket_events (company_id, ticket_id, kind, field, from_value, to_value, actor_id)
  values (new.company_id, new.id, 'edited', 'project', old.project_id::text, new.project_id::text, app_user_id());
  return null;
end $$;
create trigger tickets_events_project after update on tickets for each row
  when (old.project_id is distinct from new.project_id) execute function record_request_project();

-- ==================================================================== ratings

-- Whose request it was and at which address, as it stood when the request was raised, or when the client last
-- wrote on it through their own sign-in (PT-3). The rating link goes there and nowhere else, whatever becomes of
-- the contact since. Written by the trigger below alone.
create table ticket_askers (
  ticket_id   uuid primary key,
  company_id  uuid not null references companies(id),
  contact_id  uuid not null,
  address     text,
  at          timestamptz not null default now(),
  foreign key (ticket_id, company_id) references tickets (id, company_id),
  foreign key (contact_id, company_id) references client_contacts (id, company_id)
);
alter table ticket_askers enable row level security;
alter table ticket_askers force row level security;
-- For whoever sees the request and may see the contact.
create policy company_isolation on ticket_askers for select
  using (company_id = app_company_id() and app_can('clients', 'view') and exists (select 1 from tickets t where t.id = ticket_askers.ticket_id));
create policy desk_watch on ticket_askers for all to current_user
  using (current_setting('app.desk_watch', true) = 'on') with check (current_setting('app.desk_watch', true) = 'on');
create policy desk_time on ticket_askers for select to current_user using (current_setting('app.desk_time', true) = 'on');
grant select on ticket_askers to axyon_app;
create trigger ticket_askers_no_delete before delete on ticket_askers for each row execute function forbid_change();
create trigger ticket_askers_no_truncate before truncate on ticket_askers for each statement execute function forbid_change();

create or replace function keep_asker() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.desk_watch', true), '');
  the_ticket uuid;
begin
  if tg_table_name = 'tickets' then the_ticket := new.id; else the_ticket := new.ticket_id; end if;
  perform set_config('app.desk_watch', 'on', true);
  insert into ticket_askers as a (ticket_id, company_id, contact_id, address)
  select t.id, t.company_id, k.id, k.email from tickets t join client_contacts k on k.id = t.contact_id and k.company_id = t.company_id
   where t.id = the_ticket and t.company_id = new.company_id
    on conflict (ticket_id) do update set contact_id = excluded.contact_id, address = excluded.address, at = now();
  perform set_config('app.desk_watch', kept, true);
  return null;
end $$;
revoke all on function keep_asker() from public;
create trigger tickets_asker after insert on tickets for each row when (new.contact_id is not null) execute function keep_asker();
create trigger ticket_messages_asker after insert on ticket_messages for each row when (new.kind = 'client') execute function keep_asker();

/** One mailbox, however it is written: no capitals and no "+tag". */
create or replace function mail_person(p text) returns text
language sql immutable set search_path = public, pg_temp as $$ select regexp_replace(lower(p), '\+[^@]*@', '@') $$;

create table ticket_ratings (
  ticket_id   uuid primary key,
  company_id  uuid not null references companies(id),
  -- Only the hash of the link's token (SHA-256). Empty only for a rating given in the portal (PT-3).
  token_hash  bytea unique check (octet_length(token_hash) = 32),
  asked_at    timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '30 days',
  score       int check (score between 1 and 5),
  comment     text check (comment is null or (length(btrim(comment)) > 0 and length(comment) <= 1000
                                              and comment !~ '[\u0001-\u0008\u000B-\u001F\u007F-\u009F]' and not has_hidden_characters(comment))),
  rated_at    timestamptz,
  via         text check (via in ('link', 'portal')),
  -- Why no link was sent. Settled once, when the worker first looks, or when a waiting email is called off.
  not_asked   text check (not_asked in ('no_address', 'contact_changed', 'address_changed', 'archived', 'own_people')),
  -- The code of what went wrong the last time the email could not be made. Tried again.
  trouble     text check (trouble ~ '^[A-Za-z0-9_ ]{1,80}$'),
  foreign key (ticket_id, company_id) references tickets (id, company_id),
  check (num_nonnulls(score, rated_at, via) in (0, 3)),
  check (comment is null or rated_at is not null),
  check (token_hash is not null or via = 'portal' or not_asked is not null),
  check (not_asked is null or token_hash is null),
  check (expires_at <= asked_at + interval '30 days')
);
create index ticket_ratings_rated on ticket_ratings (company_id, rated_at) where rated_at is not null;

alter table ticket_ratings enable row level security;
alter table ticket_ratings force row level security;
-- Whoever sees the request sees how it was rated.
create policy company_isolation on ticket_ratings
  using (company_id = app_company_id() and exists (select 1 from tickets t where t.id = ticket_ratings.ticket_id))
  with check (company_id = app_company_id() and exists (select 1 from tickets t where t.id = ticket_ratings.ticket_id));
-- A link is found by its token's hash, one row, only while a function below has set it.
create policy by_token on ticket_ratings for select to current_user
  using (token_hash = decode(nullif(current_setting('app.token_hash', true), ''), 'hex'));
create policy desk_watch on ticket_ratings for all to current_user
  using (current_setting('app.desk_watch', true) = 'on') with check (current_setting('app.desk_watch', true) = 'on');
create policy desk_watch on client_contacts for select to current_user using (current_setting('app.desk_watch', true) = 'on');
-- To read, and never the token's hash. No role may write one: the functions below do.
grant select (ticket_id, company_id, asked_at, expires_at, score, comment, rated_at, via, not_asked, trouble) on ticket_ratings to axyon_app;

-- Holds for every writer: once given, a rating stays as it was given.
create or replace function keep_rating() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if old.rated_at is not null or new.ticket_id <> old.ticket_id or new.company_id <> old.company_id then
    raise exception 'A rating stays as it was given' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger ticket_ratings_keep before update on ticket_ratings for each row execute function keep_rating();
create trigger ticket_ratings_no_delete before delete on ticket_ratings for each row execute function forbid_change();
create trigger ticket_ratings_no_truncate before truncate on ticket_ratings for each statement execute function forbid_change();

-- Whether clients are asked: with the hours, desk:admin (guard_desk_setup, 0045).
grant insert (rating_on), update (rating_on) on desk_settings to axyon_app;

/**
 * Closed requests not settled yet: in the last three days, not merged into another, while ratings and email
 * are both on. `reason` says why one is not to be asked about: the link goes only to the contact the request
 * was raised for, at the address they had then, and never to a mailbox of the company's own people. Nobody
 * is asked more than once a day. One whose email was never made comes round again after ten minutes. For the
 * two functions below, which open the policies it reads through.
 */
create or replace function desk_ratings_due(p_company uuid) returns table (company_id uuid, ticket_id uuid, contact_id uuid, reason text)
language sql stable set search_path = public, pg_temp as $$
  select x.company_id, x.id, x.contact_id, x.reason from (
    select t.company_id, t.id, t.contact_id, t.closed_at,
           case when t.contact_id is null and a.contact_id is null then 'no_address'
                when a.contact_id is distinct from t.contact_id then 'contact_changed'
                when k.archived_at is not null then 'archived'
                when k.email is distinct from a.address then 'address_changed'
                when mail_address_ok(a.address) is not true then 'no_address'
                when exists (select 1 from memberships b join users u on u.id = b.user_id where b.company_id = t.company_id and b.status = 'active' and mail_person(u.email) = mail_person(a.address)) then 'own_people' end as reason
      from tickets t
      join desk_settings s on s.company_id = t.company_id and s.rating_on
      join mail_settings m on m.company_id = t.company_id and m.mode = 'smtp'
      left join ticket_askers a on a.ticket_id = t.id
      left join client_contacts k on k.id = t.contact_id and k.company_id = t.company_id
     where (p_company is null or t.company_id = p_company)
       and t.status = 'closed' and t.closed_at > now() - interval '3 days' and t.merged_into is null
       and not exists (select 1 from ticket_ratings r where r.ticket_id = t.id and (r.rated_at is not null or r.not_asked is not null or r.asked_at > now() - interval '10 minutes'))
       and not exists (select 1 from outbound_messages o where o.company_id = t.company_id and o.related_id = t.id and o.kind = 'ticket_rating')
  ) x
   where x.reason is not null
      or not exists (select 1 from outbound_messages o where o.company_id = x.company_id and o.desk_contact_id = x.contact_id and o.kind = 'ticket_rating'
                        and o.status in ('queued', 'held', 'sent') and o.created_at > now() - interval '24 hours')
   order by x.closed_at, x.id
$$;
revoke all on function desk_ratings_due(uuid) from public;
create index tickets_closed_lately on tickets (company_id, closed_at) where status = 'closed';

/** Which companies have someone to ask. Ids only. */
create or replace function desk_rating_companies() returns setof uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.desk_watch', 'on', true);
  perform set_config('app.mail', 'on', true);
  return query select distinct d.company_id from desk_ratings_due(null) d limit 5000;
  perform set_config('app.desk_watch', '', true);
  perform set_config('app.mail', '', true);
end $$;

/**
 * Take the current company's next request to ask about, and keep the hash of the token its link will carry.
 * Answers with what the email needs; no row when there is nobody left to ask. The token itself never
 * reaches the database but sealed, in the outbox, until it is sent.
 */
create or replace function desk_rating_ask(p_hash bytea) returns table (ticket_id uuid, number text, title text, to_address text, to_name text)
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
#variable_conflict use_column
declare
  due record;
begin
  if app_company_id() is null or p_hash is null or octet_length(p_hash) <> 32 then
    raise exception 'Axyon: no company or token is set' using errcode = '42501';
  end if;
  -- The company's lock (lockCompany), so two workers never take the same one.
  perform pg_advisory_xact_lock(hashtextextended(app_company_id()::text, 0));
  perform set_config('app.desk_watch', 'on', true);
  perform set_config('app.mail', 'on', true);
  -- Those nobody is asked about are settled here, with the reason.
  insert into ticket_ratings (ticket_id, company_id, not_asked) select d.ticket_id, d.company_id, d.reason from desk_ratings_due(app_company_id()) d where d.reason is not null
    on conflict (ticket_id) do update set token_hash = null, trouble = null, not_asked = excluded.not_asked;
  select d.* into due from desk_ratings_due(app_company_id()) d where d.reason is null limit 1;
  if due.ticket_id is not null then
    insert into ticket_ratings as r (ticket_id, company_id, token_hash) values (due.ticket_id, due.company_id, p_hash)
      on conflict (ticket_id) do update set token_hash = excluded.token_hash, asked_at = now(), expires_at = now() + interval '30 days';
    return query
      select t.id, t.number, desk_mail_line(t.subject), a.address, desk_mail_line(k.name)
        from tickets t join ticket_askers a on a.ticket_id = t.id join client_contacts k on k.id = a.contact_id where t.id = due.ticket_id;
  end if;
  perform set_config('app.desk_watch', '', true);
  perform set_config('app.mail', '', true);
end $$;
/** Note by its code what stopped the email of a request just taken from being made. It is shown on the request, and tried again. */
create or replace function desk_rating_failed(p_ticket uuid, p_code text) returns void
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
begin
  perform set_config('app.desk_watch', 'on', true);
  update ticket_ratings set trouble = p_code where ticket_id = p_ticket and company_id = app_company_id() and rated_at is null and not_asked is null;
  perform set_config('app.desk_watch', '', true);
end $$;
revoke all on function desk_rating_companies(), desk_rating_ask(bytea), desk_rating_failed(uuid, text) from public;
grant execute on function desk_rating_companies(), desk_rating_ask(bytea), desk_rating_failed(uuid, text) to axyon_worker;

/** How the email that asks is getting on, for whoever sees the request, who may not see the outbox: its status, and why it is held or failed as a code. Never where it goes. */
create or replace function desk_rating_email(p_ticket uuid, out status text, out reason text) returns setof record
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.desk_watch', 'on', true);
  perform set_config('app.mail', 'on', true);
  return query
    select o.status, coalesce(o.held_reason, o.last_error) from outbound_messages o join tickets t on t.id = o.related_id and t.company_id = o.company_id
     where o.kind = 'ticket_rating' and t.id = p_ticket and t.company_id = app_company_id()
       and (app_can('desk', 'view') or t.assignee_id = app_user_id() or t.created_by = app_user_id());
  perform set_config('app.desk_watch', '', true);
  perform set_config('app.mail', '', true);
end $$;
revoke all on function desk_rating_email(uuid) from public;
grant execute on function desk_rating_email(uuid) to axyon_app;

/** What the email that asks says, up to its link and after it, and to whom: for its guard alone. The words are those of mail/layouts.ts. */
create or replace function desk_rating_mail(p_ticket uuid) returns table (to_address text, to_name text, subject text, before text, after text, contact_id uuid)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  if pg_trigger_depth() = 0 then
    raise exception 'Only the outbox asks this' using errcode = '42501';
  end if;
  perform set_config('app.desk_watch', 'on', true);
  return query
    select a.address, desk_mail_line(k.name), 'How did we do? (' || t.number || ')',
           c.name || ' has closed “' || desk_mail_line(t.subject) || '” (' || t.number || ').' || E'\n\nTell us how we did. It takes a moment:\n\n',
           E'\n\nThe link works once, for 30 days.\n\n' || c.name || E'\nSent with Axyon', k.id
      from tickets t join ticket_ratings r on r.ticket_id = t.id and r.rated_at is null and r.not_asked is null
      join ticket_askers a on a.ticket_id = t.id and a.contact_id = t.contact_id
      join client_contacts k on k.id = a.contact_id and k.client_id = t.client_id and k.email = a.address
      cross join (select desk_mail_line(coalesce(x.trading_name, x.legal_name)) as name from companies x where x.id = app_company_id()) c
     where t.id = p_ticket and t.company_id = app_company_id() and t.status = 'closed' and k.archived_at is null and mail_address_ok(a.address)
       and not exists (select 1 from memberships b join users u on u.id = b.user_id where b.company_id = t.company_id and b.status = 'active' and mail_person(u.email) = mail_person(a.address));
  perform set_config('app.desk_watch', '', true);
end $$;
revoke all on function desk_rating_mail(uuid) from public;
grant execute on function desk_rating_mail(uuid) to axyon_app;

-- Asking is Axyon's own work: no person queues it, the owner included, so nobody writes a client an email
-- in its name. It says exactly the above, with one link to a page of this kind. (Runs after
-- outbound_messages_guard: triggers go by name.)
create or replace function guard_rating_mail() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  d record;
  link text;
begin
  if is_schema_admin() then
    return new;
  end if;
  if app_user_id() is not null or new.related_type is distinct from 'ticket' then
    raise exception 'Axyon itself asks how a request went' using errcode = '42501';
  end if;
  select * into d from desk_rating_mail(new.related_id);
  if d.to_address is null or new.to_address <> d.to_address or new.to_name is distinct from d.to_name or new.subject <> d.subject
     or not starts_with(new.body_text, d.before) or right(new.body_text, length(d.after)) <> d.after then
    raise exception 'This email goes only to whoever asked, about their own closed request' using errcode = '42501';
  end if;
  link := substr(new.body_text, length(d.before) + 1, length(new.body_text) - length(d.before) - length(d.after));
  if link !~ '^https?://[A-Za-z0-9.:-]+(/[A-Za-z0-9/_-]*)?/rate/\[\[axyon:secret\]\]$' then
    raise exception 'This email carries one link, to the page that asks' using errcode = '42501';
  end if;
  new.desk_ticket_id := new.related_id;
  new.desk_contact_id := d.contact_id;
  return new;
end $$;
create trigger outbound_messages_rating before insert on outbound_messages for each row
  when (new.kind = 'ticket_rating') execute function guard_rating_mail();
create unique index outbound_messages_rating_once on outbound_messages (company_id, related_id) where kind = 'ticket_rating';

-- As in 0045, with two changes. An email that asks for a rating never follows its contact to another address:
-- it is called off, and the request says why. And a message called off or held gives up its token, as 0031
-- asks of every one.
-- Whoever re-creates this next starts from here.
create or replace function desk_mail_follow() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.mail', true), '');
  watch text := coalesce(current_setting('app.desk_watch', true), '');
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
    select m.id, m.kind, m.status, m.related_id from outbound_messages m
     where m.company_id = new.company_id and m.status in ('queued', 'held', 'failed') and (m.claimed_until is null or m.claimed_until < now())
       and case tg_table_name when 'tickets' then m.desk_ticket_id = new.id else m.desk_contact_id = new.id end
     order by m.queued_at, m.id for update
  loop
    if go_to is null or o.kind = 'ticket_rating' then
      update outbound_messages set status = 'cancelled', held_reason = null, next_attempt_at = null, secret_sealed = null where id = o.id;
      if o.kind = 'ticket_rating' then
        perform set_config('app.desk_watch', 'on', true);
        update ticket_ratings set token_hash = null, not_asked = case when go_to is null and tg_table_name = 'client_contacts' and to_jsonb(new) ->> 'archived_at' is not null then 'archived' else 'address_changed' end
         where ticket_id = o.related_id and rated_at is null;
        perform set_config('app.desk_watch', watch, true);
      end if;
      continue;
    end if;
    -- One in the queue joins the new address's queue as any message would, one at a time: past ten in an
    -- hour, it is held and the owner is told.
    held := case when o.status = 'queued' then mail_admit(o.kind, go_to) end;
    update outbound_messages
       set to_address = go_to, to_name = their_name, status = case when held is null then status else 'held' end, held_reason = coalesce(held, held_reason),
           secret_sealed = case when held is null then secret_sealed end
     where id = o.id;
  end loop;
  perform set_config('app.mail', kept, true);
  return null;
end $$;

-- ------------------------------------------------- the page behind the link
--
-- Two functions for the public role, which can call these and read no table. An unknown, used or expired
-- link is the same nothing.

/** Whose request it was: the company's name and colours, and the request's number. Nothing about the client, nor what was asked. */
create or replace function public_rating(p_hash bytea) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  r ticket_ratings%rowtype;
  answer jsonb;
begin
  if p_hash is null or octet_length(p_hash) <> 32 then
    return null;
  end if;
  perform set_config('app.token_hash', encode(p_hash, 'hex'), true);
  select * into r from ticket_ratings x where x.token_hash = p_hash and x.rated_at is null and x.expires_at > now();
  perform set_config('app.token_hash', '', true);
  if r.ticket_id is null then
    return null;
  end if;
  perform set_config('app.company_id', r.company_id::text, true);
  perform set_config('app.desk_watch', 'on', true);
  select jsonb_build_object('company', coalesce(c.trading_name, c.legal_name), 'number', t.number,
                            'look', case when b.company_id is not null then jsonb_build_object('primaryColor', b.primary_color, 'secondaryColor', b.secondary_color, 'actionSource', b.action_source) end)
    into answer
    from tickets t join companies c on c.id = t.company_id left join company_branding b on b.company_id = t.company_id
   where t.id = r.ticket_id and t.company_id = r.company_id;
  -- Leave nothing switched on for the rest of the caller's transaction.
  perform set_config('app.desk_watch', '', true);
  perform set_config('app.company_id', '', true);
  return answer;
end $$;

/** Give the one rating a link is good for. Answers whether it was taken. Two at once: the second finds it spent. */
create or replace function public_rate(p_hash bytea, p_score int, p_comment text) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  r ticket_ratings%rowtype;
begin
  if p_hash is null or octet_length(p_hash) <> 32 or p_score is null or p_score not between 1 and 5 then
    return false;
  end if;
  perform set_config('app.token_hash', encode(p_hash, 'hex'), true);
  select * into r from ticket_ratings x where x.token_hash = p_hash and x.rated_at is null and x.expires_at > now();
  perform set_config('app.token_hash', '', true);
  if r.ticket_id is null then
    return false;
  end if;
  perform set_config('app.company_id', r.company_id::text, true);
  perform set_config('app.desk_watch', 'on', true);
  update ticket_ratings x set score = p_score, comment = p_comment, rated_at = now(), via = 'link'
   where x.ticket_id = r.ticket_id and x.token_hash = p_hash and x.rated_at is null and x.expires_at > now()
  returning x.* into r;
  if found then
    insert into ticket_events (company_id, ticket_id, kind, to_value) values (r.company_id, r.ticket_id, 'rated', p_score::text);
    insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
    values (r.company_id, null, 'request.rated', 'ticket', r.ticket_id::text, jsonb_build_object('score', p_score, 'via', 'client link'));
  end if;
  perform set_config('app.desk_watch', '', true);
  perform set_config('app.company_id', '', true);
  return r.rated_at is not null;
end $$;
revoke all on function public_rating(bytea), public_rate(bytea, int, text) from public;
grant execute on function public_rating(bytea), public_rate(bytea, int, text) to axyon_public;

-- ======================================================== the service report

/**
 * One month at the help desk for one client, or for each client that had any: what the page shows and what
 * a report is made of, worked out in one place. For people with desk:view, and the same for each of them
 * (time is added up whoever logged it, which is why this runs with its owner's rights).
 *
 *   * A target counts in the month it was settled: met when the first reply went, or the request closed, in
 *     time; missed when it was marked missed. So a miss is always in exactly one month, however late the
 *     request is closed, and nothing about a month that is over changes but by late time.
 *   * `requests`: every one open at any time in the month, by number and subject. No message, no name. Only
 *     what came from the client or was raised for one of their people. What staff raised about a client, with
 *     nobody named, is `own`: a number, and in no other count. A request keeps its place here if the contact
 *     is taken off it later, so a miss can't be put out of sight that way.
 *   * `hours`: one total, and only where a plan includes hours.
 */
create or replace function desk_month(p_month date, p_client uuid) returns table (client_id uuid, figures jsonb)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  starts timestamptz := p_month::timestamp at time zone 'Africa/Nairobi';
  ends timestamptz := (p_month + interval '1 month') at time zone 'Africa/Nairobi';
  next_month date := (p_month + interval '1 month')::date;
begin
  if app_company_id() is null or app_can('desk', 'view') is not true then
    raise exception 'Your role does not show the help desk''s months' using errcode = '42501';
  end if;
  if p_month is null or extract(day from p_month) <> 1 or p_month not between date '2020-01-01' and date '2199-12-01' then
    raise exception 'A report is for one month' using errcode = '22023';
  end if;
  perform set_config('app.desk_time', 'on', true);
  return query
  with every as (
    select (t.source <> 'staff' or t.contact_id is not null or exists (select 1 from ticket_askers a where a.ticket_id = t.id)) as theirs, t.id, t.client_id, t.number, t.subject, t.opened_at, t.first_responded_at, t.closed_at, t.merged_into,
           t.first_response_due, t.resolution_due, t.breached_response, t.breached_resolution
      from tickets t
     where t.company_id = app_company_id() and t.client_id is not null and (p_client is null or t.client_id = p_client)
       and t.opened_at < ends and (t.closed_at is null or t.closed_at >= starts)
  ), mine as (
    select * from every e where e.theirs
  ), ours as (
    select e.client_id, count(*)::int as n from every e where not e.theirs group by 1
  ), happened as (
    select e.ticket_id,
           bool_or(e.kind = 'target_missed' and e.to_value = 'first_reply') as late_reply,
           bool_or(e.kind = 'target_missed' and e.to_value = 'resolution') as late_end,
           count(*) filter (where e.kind = 'status' and e.from_value = 'resolved' and e.to_value = 'open') as reopened,
           count(*) filter (where e.kind = 'priority' and array_position(array['urgent', 'high', 'normal', 'low'], e.to_value) > array_position(array['urgent', 'high', 'normal', 'low'], e.from_value)) as lowered
      from ticket_events e join mine on mine.id = e.ticket_id
     where e.company_id = app_company_id() and e.at >= starts and e.at < ends
     group by 1
  ), each as (
    select m.*, m.opened_at >= starts as raised_now, coalesce(m.closed_at < ends, false) as closed_now,
           coalesce(h.late_reply, false) as late_reply, coalesce(h.late_end, false) as late_end, coalesce(h.reopened, 0) as reopened, coalesce(h.lowered, 0) as lowered,
           coalesce(m.first_response_due is not null and not m.breached_response and m.first_responded_at >= starts and m.first_responded_at < ends, false) as reply_met,
           coalesce(m.resolution_due is not null and not m.breached_resolution and m.merged_into is null and m.closed_at < ends, false) as end_met
      from mine m left join happened h on h.ticket_id = m.id
  ), counted as (
    select x.client_id, count(*) filter (where x.raised_now)::int as raised, count(*) filter (where x.closed_now)::int as closed, count(*) filter (where not x.closed_now)::int as still_open,
           count(*) filter (where x.closed_now and x.merged_into is not null)::int as merged,
           sum(x.reopened)::int as reopened, sum(x.lowered)::int as lowered,
           count(*) filter (where x.reply_met)::int as reply_met, count(*) filter (where x.late_reply)::int as reply_missed,
           count(*) filter (where x.end_met)::int as end_met, count(*) filter (where x.late_end)::int as end_missed, count(*)::int as n
      from each x group by 1
  ), listed as (
    select l.client_id, jsonb_agg(jsonb_build_object(
             'number', l.number, 'title', l.subject,
             'raisedOn', (l.opened_at at time zone 'Africa/Nairobi')::date,
             'closedOn', case when l.closed_now then (l.closed_at at time zone 'Africa/Nairobi')::date end,
             'lateReply', l.late_reply, 'lateEnd', l.late_end) order by l.opened_at, l.number) as requests
      from (select x.*, row_number() over (partition by x.client_id order by x.opened_at, x.number) as nth from each x) l
     where l.nth <= 500 group by 1
  ), rated as (
    select t.client_id, count(*)::int as n, round(avg(r.score), 1) as average
      from ticket_ratings r join tickets t on t.id = r.ticket_id
     where r.company_id = app_company_id() and r.rated_at >= starts and r.rated_at < ends and t.client_id is not null and (p_client is null or t.client_id = p_client)
     group by 1
  ), plan as (
    -- The one that covered them last in the month.
    select distinct on (p.client_id) p.client_id, p.name, p.hours_included
      from support_plans p
     where p.company_id = app_company_id() and (p_client is null or p.client_id = p_client)
       and p.starts_on < next_month and coalesce(p.ends_on, date 'infinity') >= p_month
       and coalesce((p.ended_at at time zone 'Africa/Nairobi')::date, date 'infinity') >= p_month
     order by p.client_id, p.starts_on desc, p.created_at desc
  ), worked as (
    select t.client_id, sum(e.hours) as hours
      from time_entries e join tickets t on t.id = e.ticket_id and t.company_id = e.company_id
     where e.company_id = app_company_id() and e.entry_date >= p_month and e.entry_date < next_month and (p_client is null or t.client_id = p_client)
     group by 1
  ), who as (
    select x.client_id from counted x union select x.client_id from rated x union select x.client_id from plan x union select x.client_id from ours x union select x.client_id from worked x where x.client_id is not null
  )
  select w.client_id, jsonb_build_object(
           'v', 1, 'month', to_char(p_month, 'YYYY-MM'), 'company', o.name, 'client', c.name, 'plan', p.name,
           'raised', coalesce(n.raised, 0), 'closed', coalesce(n.closed, 0), 'merged', coalesce(n.merged, 0), 'stillOpen', coalesce(n.still_open, 0),
           'own', coalesce(u.n, 0), 'reopened', coalesce(n.reopened, 0), 'lowered', coalesce(n.lowered, 0),
           'firstReply', jsonb_build_object('met', coalesce(n.reply_met, 0), 'missed', coalesce(n.reply_missed, 0)),
           'resolution', jsonb_build_object('met', coalesce(n.end_met, 0), 'missed', coalesce(n.end_missed, 0)),
           'hours', case when p.hours_included is not null then jsonb_build_object('used', coalesce(k.hours, 0.00), 'included', p.hours_included) end,
           'ratings', case when r.n is not null then jsonb_build_object('count', r.n, 'average', r.average) end,
           'requests', coalesce(l.requests, '[]'::jsonb), 'notListed', greatest(coalesce(n.n, 0) - 500, 0))
    from who w join clients c on c.id = w.client_id and c.company_id = app_company_id()
    cross join (select coalesce(x.trading_name, x.legal_name) as name from companies x where x.id = app_company_id()) o
    left join counted n on n.client_id = w.client_id left join ours u on u.client_id = w.client_id left join listed l on l.client_id = w.client_id left join rated r on r.client_id = w.client_id
    left join plan p on p.client_id = w.client_id left join worked k on k.client_id = w.client_id
   order by lower(c.name), w.client_id;
  perform set_config('app.desk_time', '', true);
end $$;
revoke all on function desk_month(date, uuid) from public;
grant execute on function desk_month(date, uuid) to axyon_app;

/** The mark of a set of figures: the same figures always have the same one. */
create or replace function desk_seal(p_figures jsonb) returns text
language sql immutable set search_path = public, pg_temp as $$ select encode(sha256(convert_to(p_figures::text, 'UTF8')), 'hex') $$;

create table service_reports (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references companies(id),
  client_id      uuid not null,
  month          date not null check (extract(day from month) = 1),
  -- A report put right is a new one beside the old: 1, then 2.
  version        int not null check (version > 0),
  figures        jsonb not null check (jsonb_typeof(figures) = 'object'),
  sealed_sha256  text not null,
  issued_by      uuid not null references users(id),
  issued_at      timestamptz not null default now(),
  unique (company_id, client_id, month, version),
  foreign key (client_id, company_id) references clients (id, company_id),
  constraint service_reports_sealed check (sealed_sha256 = desk_seal(figures))
);
create index service_reports_month on service_reports (company_id, month);
alter table service_reports enable row level security;
alter table service_reports force row level security;
create policy company_isolation on service_reports
  using (company_id = app_company_id() and app_can('desk', 'view'))
  with check (company_id = app_company_id() and app_can('desk', 'view') and app_can('desk', 'approve'));
-- Whose and which month. The figures, the version, the person and the time are the database's.
grant select, insert (company_id, client_id, month) on service_reports to axyon_app;

create or replace function guard_service_report() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  latest service_reports%rowtype;
begin
  if is_schema_admin() then
    return new;
  end if;
  if app_user_id() is null or app_can('desk', 'approve') is not true or app_can('desk', 'view') is not true then
    raise exception 'Your role does not allow issuing service reports' using errcode = '42501';
  end if;
  if new.company_id is distinct from app_company_id() then
    raise exception 'A report belongs to the company that issues it' using errcode = '42501';
  end if;
  if new.month + interval '1 month' > now() at time zone 'Africa/Nairobi' then
    raise exception 'A month is reported once it is over' using errcode = 'P0001';
  end if;
  -- The company's lock (lockCompany): two at once take turns, and the second sees the first.
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  new.figures := (select m.figures from desk_month(new.month, new.client_id) m);
  if new.figures is null then
    raise exception 'There is nothing to report for that client in that month' using errcode = 'P0001';
  end if;
  new.sealed_sha256 := desk_seal(new.figures);
  select * into latest from service_reports r where r.client_id = new.client_id and r.month = new.month order by r.version desc limit 1;
  if latest.sealed_sha256 = new.sealed_sha256 then
    raise exception 'Nothing has changed since this report was issued' using errcode = 'P0001';
  end if;
  new.version := coalesce(latest.version, 0) + 1;
  new.issued_by := app_user_id();
  new.issued_at := now();
  return new;
end $$;
create trigger service_reports_guard before insert on service_reports for each row execute function guard_service_report();
-- What the client was sent is kept as sent, by every role.
create trigger service_reports_append_only before update or delete on service_reports for each row execute function forbid_change();
create trigger service_reports_no_truncate before truncate on service_reports for each statement execute function forbid_change();

commit;
