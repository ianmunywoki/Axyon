-- 0045: the help desk's targets and support plans (design, section 4, part SD-2), and five small fixes
-- to 0044 from its review (fix check of 3ed18a8).
--
-- From the review:
--   * F1: an email still waiting follows its contact. A new address is used; an archived contact, or a
--     request that now names someone else, calls it off.
--   * F2: the mark that stands for a token can no longer fold back together out of typed text.
--   * F3: "a request was given to you" is said only when it was, and once.
--   * F4: replies and notes are limited in the database too: 200 an hour for one person.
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
begin
  -- Apart, because a request's row has none of a contact's columns.
  if tg_table_name = 'client_contacts' then
    if new.archived_at is null and mail_address_ok(new.email) then
      go_to := new.email;
      their_name := desk_mail_line(new.name);
    end if;
  end if;
  perform set_config('app.mail', 'on', true);
  update outbound_messages o
     set to_address = coalesce(go_to, o.to_address),
         to_name = case when go_to is null then o.to_name else their_name end,
         status = case when go_to is null then 'cancelled' else o.status end,
         held_reason = case when go_to is null then null else o.held_reason end,
         next_attempt_at = case when go_to is null then null else o.next_attempt_at end
   where o.company_id = new.company_id and o.status in ('queued', 'held', 'failed') and (o.claimed_until is null or o.claimed_until < now())
     and case tg_table_name when 'tickets' then o.desk_ticket_id = new.id else o.desk_contact_id = new.id end;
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
create or replace function limit_ticket_messages() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('desk-messages:' || new.company_id || ':' || app_user_id(), 0));
  if (select count(*) from ticket_messages m where m.company_id = new.company_id and m.author_user_id = app_user_id() and m.created_at > now() - interval '1 hour') >= 200 then
    raise exception 'One person can write 200 replies and notes in an hour' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger ticket_messages_limit before insert on ticket_messages for each row execute function limit_ticket_messages();
create index ticket_messages_by_author on ticket_messages (company_id, author_user_id, created_at) where author_user_id is not null;

-- SD-2 goes here

commit;
