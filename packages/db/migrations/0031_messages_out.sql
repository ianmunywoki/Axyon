-- 0031: Messages out and notices (part W2-01; waves 2 and 3 design, section 2.4; decision W2-D1).
--
--   * mail_settings: the company's own mail server. Written and read by the company's owner alone.
--     The password is sealed by the API (AES-256-GCM, bound to the company and the field), and the
--     app role can't read even the sealed value.
--   * message_kinds: the closed list of messages Axyon sends. A later part gives its own kind the
--     permission a person needs to queue it, by updating its row in its own migration; until then
--     only the company's owner, or system work, may queue it. (A table and not a check constraint,
--     so that parts built side by side don't rewrite one shared list.)
--   * outbound_messages: the outbox. The app role queues, holds and cancels its own company's
--     messages and nothing else. Trying one, marking it sent and recording a failure belong to the
--     background worker's role, through the functions below. A token travels sealed in its own
--     column, is wiped the moment the message is no longer queued, and the app role can't read it.
--     Limits are counted here: 500 messages a company in 24 hours, 10 to one address in an hour.
--   * notice_kinds, notices: what a member is told on Home. A member reads only their own.
--
-- Forward-safe: new tables and functions only. Nothing that exists is changed.
-- Rollback: revert the code; the tables can stay (nothing older reads them).

begin;

-- ------------------------------------------------------------------ mail settings

-- A public host name: lower case, at least two labels, the last one starting with a letter (so never
-- an address), and never a name that only means something inside a network. What it resolves to is
-- checked by the API when it is saved and again at every send.
create or replace function mail_host_ok(h text) returns boolean
language sql immutable as $$
  select length(h) <= 253
     and h ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$'
     and h !~ '(^|\.)(localhost|localdomain|local|internal|intranet|private|corp|home|lan|arpa|onion|test|example|invalid)$'
$$;

-- One plain address: no spaces, quotes, comments, commas or line breaks, so it can only ever be one recipient.
create or replace function mail_address_ok(a text) returns boolean
language sql immutable as $$
  select length(a) <= 254
     and a ~ '^[A-Za-z0-9!#$%&''*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&''*+/=?^_`{|}~-]+)*@([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]{0,61}[A-Za-z0-9]$'
     and position('@' in a) <= 65
$$;

-- A value that goes into a header: no control characters, so no line breaks.
create or replace function mail_header_ok(v text, longest int) returns boolean
language sql immutable as $$
  select length(v) between 1 and longest and v !~ '[\u0001-\u001F\u007F-\u009F\u2028\u2029]'
$$;

create table mail_settings (
  company_id       uuid primary key references companies(id),
  mode             text not null default 'off' check (mode in ('off', 'smtp')),
  host             text check (host is null or mail_host_ok(host)),
  port             int check (port is null or port in (465, 587)),
  username         text check (username is null or mail_header_ok(username, 254)),
  password_sealed  text check (password_sealed is null or password_sealed ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  -- What the app may know about the password: whether there is one.
  has_password     boolean not null generated always as (password_sealed is not null) stored,
  from_name        text check (from_name is null or mail_header_ok(from_name, 100)),
  from_address     text check (from_address is null or mail_address_ok(from_address)),
  reply_to         text check (reply_to is null or mail_address_ok(reply_to)),
  -- When a test message was last accepted with the settings as they are now. Written by mail_record_sent.
  verified_at      timestamptz,
  version          int not null default 1,
  -- The server's trouble, kept against the company and not against its messages. After no answer, or a
  -- refusal before any message was named (a wrong password, a certificate that fails), the
  -- company waits 1, 5, then 30 minutes, so a silent server can't take every run from the others.
  -- Written by the worker's functions alone; a changed connection starts afresh.
  paused_until     timestamptz,
  trouble          text check (trouble is null or trouble ~ '^[A-Z0-9_]{1,40}$'),
  trouble_count    int not null default 0 check (trouble_count between 0 and 3),
  trouble_message  uuid,
  -- When the worker last turned to this company: those it turned to longest ago go first.
  last_turn_at     timestamptz,
  updated_by       uuid references users(id),
  updated_at       timestamptz not null default now(),
  check (mode = 'off' or (host is not null and port is not null and username is not null and password_sealed is not null
                          and from_name is not null and from_address is not null))
);

-- Owner only, as with online payments and eTIMS: the person who registered the company. Migrations
-- and the functions below pass.
create or replace function guard_mail_settings() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return coalesce(new, old);
  end if;
  if not app_is_company_owner() or coalesce(new.company_id, old.company_id) <> app_company_id() then
    raise exception 'Only the company owner can change the email settings' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    raise exception 'Email settings are changed, never removed' using errcode = '42501';
  end if;
  new.updated_by := app_user_id();
  new.updated_at := now();
  if tg_op = 'INSERT' then
    new.verified_at := null;
    new.version := 1;
    new.paused_until := null;
    new.trouble := null;
    new.trouble_count := 0;
    new.trouble_message := null;
    new.last_turn_at := null;
    return new;
  end if;
  if new.company_id <> old.company_id then
    raise exception 'Email settings stay with their company' using errcode = '42501';
  end if;
  -- A saved password is never sent to a server, or used for an account, other than the one it was typed for.
  if (new.host is distinct from old.host or new.username is distinct from old.username)
     and new.password_sealed is not null and new.password_sealed is not distinct from old.password_sealed then
    raise exception 'A new mail server or username needs its password typed again' using errcode = '42501';
  end if;
  new.version := old.version + 1;
  if (new.host, new.port, new.username, new.password_sealed, new.from_address)
     is distinct from (old.host, old.port, old.username, old.password_sealed, old.from_address) then
    new.verified_at := null;
    new.paused_until := null;
    new.trouble := null;
    new.trouble_count := 0;
    new.trouble_message := null;
  end if;
  return new;
end $$;
create trigger mail_settings_guard before insert or update or delete on mail_settings
  for each row execute function guard_mail_settings();
create trigger mail_settings_no_truncate before truncate on mail_settings for each statement execute function forbid_change();

-- ------------------------------------------------------------------ the outbox

create table message_kinds (
  kind           text primary key check (kind ~ '^[a-z][a-z_]{2,39}$'),
  -- What a person needs to queue one themselves. Empty: only the company's owner (or system work).
  person_module  text,
  person_action  text,
  -- Whether the message carries a one-time token.
  secret         text not null check (secret in ('always', 'may', 'never')),
  -- How long after joining the queue it is still worth sending. Past that it is never sent.
  life           interval not null check (life between interval '1 minute' and interval '3 days'),
  check ((person_module is null) = (person_action is null))
);
insert into message_kinds (kind, secret, life) values
  -- Someone is waiting at the screen for these two.
  ('mail_test', 'never', '10 minutes'), ('portal_sign_in', 'always', '15 minutes'),
  -- A link that opens something: long enough for all five tries (2 hours 36 minutes), and no longer.
  ('portal_invite', 'always', '4 hours'), ('signing_request', 'always', '4 hours'), ('signing_reminder', 'always', '4 hours'),
  -- News of the moment, which reads oddly the day after.
  ('ticket_received', 'may', '24 hours'), ('ticket_rating', 'always', '24 hours'),
  -- Still true, and still wanted, two days later.
  ('signing_done', 'may', '48 hours'), ('ticket_reply', 'may', '48 hours'), ('statement', 'may', '48 hours');

create table outbound_messages (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references companies(id),
  kind             text not null references message_kinds(kind),
  to_address       text not null check (mail_address_ok(to_address)),
  to_name          text check (to_name is null or mail_header_ok(to_name, 120)),
  subject          text not null check (mail_header_ok(subject, 200)),
  -- Plain text: line breaks and tabs, and no other control character. A bare carriage return is
  -- refused too: some servers take it for the end of a line.
  body_text        text not null check (length(body_text) between 1 and 20000 and body_text !~ '[\u0001-\u0008\u000B-\u001F\u007F-\u009F]'),
  -- The token, sealed and bound to this message's id. Its place in the body is marked, and it is put
  -- there only as the message is sent. Kept only while the message is queued.
  secret_sealed    text check (secret_sealed is null or secret_sealed ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  needs_secret     boolean not null default false,
  -- What the message is about: for finding it, never proof of anything. Each part checks its own record.
  related_type     text check (related_type is null or related_type ~ '^[a-z][a-z_]{1,39}$'),
  related_id       uuid,
  status           text not null check (status in ('draft', 'queued', 'sent', 'failed', 'held', 'cancelled')),
  held_reason      text check (held_reason is null or held_reason in ('off', 'company_limit', 'address_limit', 'person')),
  attempts         int not null default 0 check (attempts >= 0),
  -- Empty on a queued message: due now.
  next_attempt_at  timestamptz,
  claimed_until    timestamptz,
  claim_token      uuid,
  -- What went wrong, as a short code: the server's reply code, or what stopped it getting that far.
  last_error       text check (last_error is null or last_error ~ '^[A-Z0-9_]{1,40}$'),
  -- When it last joined the queue: what the limits count.
  queued_at        timestamptz,
  -- Never sent after this, by the database's own clock: a stopped worker, a slow server or a restored
  -- backup can't bring an old message back. Set by the guard from the kind's life as it joins the queue.
  send_before      timestamptz,
  -- When it was last handed to the mail server: what the limits count as it is sent.
  tried_at         timestamptz,
  sent_at          timestamptz,
  created_by       uuid references users(id),
  created_at       timestamptz not null default now(),
  unique (id, company_id),
  check ((related_type is null) = (related_id is null)),
  check ((status = 'held') = (held_reason is not null)),
  check ((status = 'sent') = (sent_at is not null)),
  check (status <> 'queued' or (queued_at is not null and send_before is not null)),
  check (secret_sealed is null or (needs_secret and status = 'queued')),
  check (status <> 'queued' or not needs_secret or secret_sealed is not null),
  check (length(body_text) - length(replace(body_text, '[[axyon:secret]]', '')) = case when needs_secret then length('[[axyon:secret]]') else 0 end)
);
create index outbound_messages_due on outbound_messages (company_id, next_attempt_at) where status = 'queued';
create index outbound_messages_queued_at on outbound_messages (company_id, queued_at) where queued_at is not null;
create index outbound_messages_tried_at on outbound_messages (company_id, lower(to_address), tried_at) where tried_at is not null;
create index outbound_messages_send_before on outbound_messages (send_before) where status = 'queued';
create index outbound_messages_related on outbound_messages (company_id, related_type, related_id) where related_id is not null;
create index outbound_messages_log on outbound_messages (company_id, created_at desc);

/**
 * May a message join the current company's queue? Answers null for yes, or why it is held: email is
 * off, 500 messages in the last 24 hours, or 10 to this address in the last hour. Counted under the
 * company's lock (the one lockCompany takes), so two at once can't both take the last place. The
 * app's role sees only some of the messages, so the count is made here, and answers with a word only.
 * A test message needs a mail server, but not that email is turned on: it is how the owner finds
 * out whether to.
 */
create or replace function mail_admit(p_kind text, p_address text) returns text
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.mail', true), '');
  s mail_settings%rowtype;
  answer text;
begin
  if app_company_id() is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  -- Asked by the outbox's own guard and by nobody directly: the answer says whether an address was
  -- written to, which is not every member's to know.
  if pg_trigger_depth() = 0 then
    raise exception 'Only the outbox asks this' using errcode = '42501';
  end if;
  -- Counted under a lock, which only works when each count sees what others have just committed. A
  -- transaction that keeps one old picture of the data would let everyone in.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: messages are counted in read committed transactions only' using errcode = '0A000';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(app_company_id()::text, 0));
  perform set_config('app.mail', 'on', true);
  select * into s from mail_settings where company_id = app_company_id();
  if s.company_id is null or (s.mode = 'off' and not (p_kind = 'mail_test' and s.host is not null and s.port is not null
       and s.username is not null and s.password_sealed is not null and s.from_name is not null and s.from_address is not null)) then
    answer := 'off';
  elsif (select count(*) from outbound_messages m where m.company_id = app_company_id() and m.queued_at > now() - interval '24 hours'
            and (m.status in ('queued', 'sent', 'failed') or m.attempts > 0)) >= 500 then
    answer := 'company_limit';
  elsif (select count(*) from outbound_messages m where m.company_id = app_company_id() and m.queued_at > now() - interval '1 hour'
            and lower(m.to_address) = lower(p_address) and (m.status in ('queued', 'sent', 'failed') or m.attempts > 0)) >= 10 then
    answer := 'address_limit';
  end if;
  perform set_config('app.mail', kept, true);
  return answer;
end $$;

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
     and not coalesce(app_can(k.person_module, k.person_action), false) then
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
create trigger outbound_messages_guard before insert or update on outbound_messages
  for each row execute function guard_outbound_message();
create trigger outbound_messages_no_delete before delete on outbound_messages for each row execute function forbid_change();
create trigger outbound_messages_no_truncate before truncate on outbound_messages for each statement execute function forbid_change();

-- ------------------------------------------------------------------ notices

create table notice_kinds (
  kind         text primary key check (kind ~ '^[a-z][a-z_]{2,39}$'),
  -- Whether a person's own action may raise it for someone else. No: only the database's own functions, or system work.
  from_people  boolean not null
);
insert into notice_kinds (kind, from_people) values ('mail_over_limit', false), ('mail_failed', false), ('mail_trouble', false);

-- Ids and numbers only: numbers, uuids, and document numbers such as INV-2026-0001. No free text, no names.
create or replace function notice_params_ok(p jsonb) returns boolean
language sql immutable as $$
  select jsonb_typeof(p) = 'object' and length(p::text) <= 1000
     and not exists (
       select 1 from jsonb_each(case when jsonb_typeof(p) = 'object' then p else '{}'::jsonb end) e
        where e.key !~ '^[A-Za-z][A-Za-z0-9]{0,39}$'
           or not (jsonb_typeof(e.value) = 'number'
                   or (jsonb_typeof(e.value) = 'string' and (e.value #>> '{}') ~ '^[A-Za-z0-9][A-Za-z0-9/._-]{0,63}$' and (e.value #>> '{}') ~ '[0-9]')))
$$;

create table notices (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  user_id       uuid not null,
  kind          text not null references notice_kinds(kind),
  subject_type  text check (subject_type is null or subject_type ~ '^[a-z][a-z_]{1,39}$'),
  subject_id    uuid,
  params        jsonb not null default '{}' check (notice_params_ok(params)),
  -- Whose action raised it; empty for system work.
  created_by    uuid references users(id),
  created_at    timestamptz not null default now(),
  read_at       timestamptz,
  foreign key (company_id, user_id) references memberships (company_id, user_id),
  check ((subject_type is null) = (subject_id is null))
);
create index notices_unread on notices (company_id, user_id, created_at desc) where read_at is null;

create or replace function guard_notice() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if (to_jsonb(new) - 'read_at') is distinct from (to_jsonb(old) - 'read_at') or old.user_id is distinct from app_user_id() then
      raise exception 'A notice is only ever marked read, by the person it is for' using errcode = '42501';
    end if;
    new.read_at := coalesce(old.read_at, now());
    return new;
  end if;
  if new.company_id is distinct from app_company_id()
     or not exists (select 1 from memberships m where m.company_id = new.company_id and m.user_id = new.user_id and m.status = 'active') then
    raise exception 'A notice is for an active member of the company' using errcode = '42501';
  end if;
  if app_user_id() is not null and not coalesce((select k.from_people from notice_kinds k where k.kind = new.kind), false) then
    raise exception 'Only Axyon itself raises this notice' using errcode = '42501';
  end if;
  new.created_by := app_user_id();
  new.created_at := now();
  new.read_at := null;
  return new;
end $$;
create trigger notices_guard before insert or update on notices for each row execute function guard_notice();
create trigger notices_no_delete before delete on notices for each row execute function forbid_change();
create trigger notices_no_truncate before truncate on notices for each statement execute function forbid_change();

-- The owner is told when a limit holds a message, when one fails for good, and when their mail
-- server refuses Axyon: once, until they have read it, however many follow. Only the functions here
-- call this; no role may, so nobody can raise these by hand.
create or replace function tell_owner(p_company uuid, p_kind text, p_message uuid, p_params jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.mail', true), '');
begin
  perform set_config('app.mail', 'on', true);
  insert into notices (company_id, user_id, kind, subject_type, subject_id, params)
  select c.id, c.owner_user_id, p_kind, case when p_message is not null then 'outbound_message' end, p_message, p_params
    from companies c join memberships m on m.company_id = c.id and m.user_id = c.owner_user_id
   where c.id = p_company
     and not exists (select 1 from notices n where n.company_id = c.id and n.user_id = c.owner_user_id and n.kind = p_kind and n.read_at is null);
  perform set_config('app.mail', kept, true);
end $$;
revoke all on function tell_owner(uuid, text, uuid, jsonb) from public;

create or replace function tell_owner_of_mail() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  what text;
begin
  if tg_op = 'UPDATE' and new.status = old.status then
    return null;
  end if;
  what := case when new.status = 'failed' and new.kind <> 'mail_test' then 'mail_failed'
               when new.status = 'held' and new.held_reason in ('company_limit', 'address_limit') and new.kind <> 'mail_test' then 'mail_over_limit' end;
  if what is not null then
    perform tell_owner(new.company_id, what, new.id, case when what = 'mail_over_limit' then jsonb_build_object('limit', case when new.held_reason = 'company_limit' then 500 else 10 end) else '{}'::jsonb end);
  end if;
  return null;
end $$;
create trigger outbound_messages_tell_owner after insert or update on outbound_messages
  for each row execute function tell_owner_of_mail();

-- Turning email off holds what is still queued, so nothing old goes out when it is turned on again.
create or replace function hold_mail_when_off() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.mail', true), '');
begin
  if new.mode = 'off' and old.mode <> 'off' then
    perform set_config('app.mail', 'on', true);
    update outbound_messages set status = 'held', held_reason = 'off', secret_sealed = null, next_attempt_at = null, claimed_until = null, claim_token = null
     where company_id = new.company_id and status = 'queued' and kind <> 'mail_test';
    perform set_config('app.mail', kept, true);
  end if;
  return null;
end $$;
create trigger mail_settings_hold after update on mail_settings for each row execute function hold_mail_when_off();

-- ------------------------------------------------------------- row security

do $$
declare
  t text;
begin
  foreach t in array array['mail_settings', 'message_kinds', 'outbound_messages', 'notice_kinds', 'notices'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
  end loop;
  -- The functions here see what they need through a policy for the role that owns them alone, open only
  -- while one of them runs (the pattern of 0006, 0023 and 0027).
  foreach t in array array['mail_settings', 'outbound_messages', 'notices'] loop
    execute format('create policy mail_functions on %I for all to current_user using (current_setting(''app.mail'', true) = ''on'') with check (current_setting(''app.mail'', true) = ''on'')', t);
  end loop;
end $$;

create policy anyone on message_kinds for select using (true);
create policy anyone on notice_kinds for select using (true);

-- The connection is the owner's to see as well as to change.
create policy owner_only on mail_settings
  using (company_id = app_company_id() and app_is_company_owner())
  with check (company_id = app_company_id() and app_is_company_owner());

-- The outbox holds who the company writes to: the owner sees it all, others what they queued themselves.
create policy company_isolation on outbound_messages
  using (company_id = app_company_id() and (app_user_id() is null or created_by = app_user_id() or app_is_company_owner()))
  with check (company_id = app_company_id());

-- A member's own, and nobody else's: not the owner, and not system work either.
create policy own_notices on notices for select using (company_id = app_company_id() and user_id = app_user_id());
create policy own_notices_read on notices for update
  using (company_id = app_company_id() and user_id = app_user_id()) with check (company_id = app_company_id() and user_id = app_user_id());
create policy tell_a_member on notices for insert with check (company_id = app_company_id());

grant select on message_kinds, notice_kinds to axyon_app;
grant select (company_id, mode, host, port, username, has_password, from_name, from_address, reply_to, verified_at, version, paused_until, trouble, updated_by, updated_at) on mail_settings to axyon_app;
grant insert (company_id, mode, host, port, username, password_sealed, from_name, from_address, reply_to) on mail_settings to axyon_app;
grant update (mode, host, port, username, password_sealed, from_name, from_address, reply_to) on mail_settings to axyon_app;
-- Not the body, the sealed token or the claim.
grant select (id, company_id, kind, to_address, to_name, subject, needs_secret, related_type, related_id, status, held_reason, attempts, next_attempt_at,
              claimed_until, last_error, queued_at, send_before, sent_at, created_by, created_at) on outbound_messages to axyon_app;
grant insert (id, company_id, kind, to_address, to_name, subject, body_text, secret_sealed, related_type, related_id, status, send_before) on outbound_messages to axyon_app;
grant update (status) on outbound_messages to axyon_app;
grant select on notices to axyon_app;
grant insert (id, company_id, user_id, kind, subject_type, subject_id, params) on notices to axyon_app;
grant update (read_at) on notices to axyon_app;

-- ----------------------------------------------- the background worker's functions

-- None of them waits longer than two seconds for a row somebody else holds: a company's own SQL can
-- lock its own rows, and that must not stop the run for everyone.

/**
 * Fail what has waited past its time, for every company, by the database's own clock, and wipe its
 * token. Not one being sent at this moment. A row somebody holds is left for the next run.
 */
create or replace function mail_expire() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update outbound_messages set status = 'failed', last_error = 'EXPIRED', secret_sealed = null, next_attempt_at = null, claimed_until = null, claim_token = null
   where id in (select o.id from outbound_messages o where o.status = 'queued' and o.send_before <= now() and (o.claimed_until is null or o.claimed_until < now())
                 order by o.send_before limit 1000 for update skip locked);
end $$;

/**
 * Which companies have a message due. Those the worker turned to longest ago come first, whatever
 * their backlog, so companies take turns; one whose server gave no answer is left out until its
 * pause is over. Ids only.
 */
create or replace function mail_companies_due(p_now timestamptz) returns setof uuid
language plpgsql security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
begin
  perform set_config('app.mail', 'on', true);
  perform mail_expire();
  return query
    select m.company_id from outbound_messages m join mail_settings s on s.company_id = m.company_id
     where m.status = 'queued' and m.send_before > now() and (s.mode = 'smtp' or m.kind = 'mail_test') and (s.paused_until is null or s.paused_until <= p_now)
       and (m.next_attempt_at is null or m.next_attempt_at <= p_now) and (m.claimed_until is null or m.claimed_until < now())
     group by m.company_id, s.last_turn_at
     order by s.last_turn_at nulls first, min(coalesce(m.next_attempt_at, m.queued_at)), m.company_id;
  perform set_config('app.mail', '', true);
end $$;

/**
 * Take the current company's next due message (or the one named) to try it once, and answer with it
 * and the mail server to use; null when there is none. Held for five minutes by the database's own
 * clock, longer than a try can take, so two senders never have the same one and a sender that died
 * lets go. One whose last try got no answer goes after the others, so it can't stand at the head
 * of the queue. Never one past its time (send_before), whatever clock the caller keeps. The limits
 * are counted again here, by what was handed to the mail server: one over them stays queued until
 * there is room or its time is up. Nothing while the company is paused, except a message asked for by name (the owner's
 * test). The company's settings row is locked first, so two claims for one company take turns.
 * The sealed password and token come out only here, for the worker's role alone.
 */
create or replace function mail_claim(p_now timestamptz, p_only uuid, p_tried uuid[]) returns jsonb
language plpgsql security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  m outbound_messages%rowtype;
  s mail_settings%rowtype;
  day_count int;
begin
  if app_company_id() is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  -- The limits are counted under a lock, which only works when each count sees what others have
  -- just committed. A transaction that keeps one old picture of the data would let everyone in.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: messages are counted in read committed transactions only' using errcode = '0A000';
  end if;
  perform set_config('app.mail', 'on', true);
  update mail_settings set last_turn_at = clock_timestamp() where company_id = app_company_id() returning * into s;
  select count(*) into day_count from outbound_messages where company_id = app_company_id() and tried_at > now() - interval '24 hours';
  select * into m from outbound_messages o
   where o.company_id = app_company_id() and o.status = 'queued' and o.send_before > now() and (s.mode = 'smtp' or o.kind = 'mail_test')
     and (o.next_attempt_at is null or o.next_attempt_at <= p_now) and (o.claimed_until is null or o.claimed_until < now())
     and (o.id = p_only or (p_only is null and (s.paused_until is null or s.paused_until <= p_now))) and not (o.id = any(coalesce(p_tried, '{}')))
     -- One tried within the window is counted already, so its next try is no extra message.
     and (day_count < 500 or o.tried_at > now() - interval '24 hours')
     and (o.tried_at > now() - interval '1 hour'
          or (select count(*) from outbound_messages x where x.company_id = o.company_id and lower(x.to_address) = lower(o.to_address) and x.tried_at > now() - interval '1 hour') < 10)
   order by (o.last_error is not distinct from 'NO_ANSWER'), case when o.last_error = 'NO_ANSWER' then o.attempts else 0 end, o.queued_at, o.id
   limit 1 for update skip locked;
  if m.id is null then
    perform set_config('app.mail', '', true);
    return null;
  end if;
  update outbound_messages set attempts = attempts + 1, tried_at = now(), claimed_until = now() + interval '5 minutes', claim_token = gen_random_uuid()
   where id = m.id returning * into m;
  perform set_config('app.mail', '', true);
  return jsonb_build_object(
    'id', m.id, 'claim', m.claim_token, 'kind', m.kind, 'attempt', m.attempts, 'toAddress', m.to_address, 'toName', m.to_name,
    'subject', m.subject, 'body', m.body_text, 'secretSealed', m.secret_sealed,
    'settings', jsonb_build_object('version', s.version, 'host', s.host, 'port', s.port, 'username', s.username, 'passwordSealed', s.password_sealed,
                                   'fromName', s.from_name, 'fromAddress', s.from_address, 'replyTo', s.reply_to));
end $$;

/**
 * Record that the mail server accepted a message: the only way one becomes "sent". By the time this
 * is called the message has gone, so nothing refuses it: not a claim that has run out, not email
 * turned off meanwhile, not a cancel that came too late. The token is wiped. Writes the audit entry,
 * without the address. Answers whether it was recorded now (one already sent is left alone).
 */
create or replace function mail_record_sent(p_id uuid, p_settings_version int, p_now timestamptz) returns boolean
language plpgsql security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  m outbound_messages%rowtype;
begin
  if app_company_id() is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  perform set_config('app.mail', 'on', true);
  update outbound_messages
     set status = 'sent', sent_at = p_now, secret_sealed = null, held_reason = null, claimed_until = null, claim_token = null, next_attempt_at = null, last_error = null
   where id = p_id and company_id = app_company_id() and status <> 'sent' and attempts > 0
  returning * into m;
  if m.id is not null then
    -- The server is well: whatever trouble there was is over.
    update mail_settings
       set verified_at = case when m.kind = 'mail_test' then p_now else verified_at end, paused_until = null, trouble = null, trouble_count = 0, trouble_message = null
     where company_id = m.company_id and version = p_settings_version and (m.kind = 'mail_test' or trouble is not null);
    insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
    values (m.company_id, app_user_id(), 'mail.sent', 'outbound_message', m.id::text, jsonb_build_object('kind', m.kind, 'attempt', m.attempts));
  end if;
  perform set_config('app.mail', '', true);
  return m.id is not null;
end $$;

/**
 * Record that a try failed, by the sender that still holds it: tried again after 1, 5, 30 and 120
 * minutes, then failed, with its token wiped. A test is tried once. p_whose says whose the trouble is:
 *   message    the server answered, and refused this one: the company carries on
 *   no_answer  the server said nothing usable: the company also waits 1, 5, then 30 minutes. The
 *              wait grows only when different messages go unanswered, so one message that never gets
 *              an answer can't keep the others waiting longer than a minute.
 *   setup      the server or the settings refused before any message was named (a wrong password, a
 *              certificate that fails): the company waits the same way, and the message gives its try
 *              back and stays as it was. A test, which exists to find this out, fails.
 * Answers the message's status, or
 * null when it was no longer this sender's to change.
 */
create or replace function mail_record_failed(p_id uuid, p_claim uuid, p_code text, p_whose text, p_settings_version int, p_now timestamptz) returns text
language plpgsql security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  m outbound_messages%rowtype;
  n int;
begin
  if app_company_id() is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  if p_whose is null or p_whose not in ('message', 'no_answer', 'setup') then
    raise exception 'Axyon: not whose trouble that is' using errcode = '22023';
  end if;
  perform set_config('app.mail', 'on', true);
  if p_whose = 'setup' then
    update outbound_messages o set attempts = o.attempts - 1, tried_at = null, claimed_until = null, claim_token = null
     where o.id = p_id and o.company_id = app_company_id() and o.status = 'queued' and o.claim_token = p_claim and o.kind <> 'mail_test'
    returning * into m;
  end if;
  if m.id is null then
    update outbound_messages o
       set status = case when o.kind = 'mail_test' or o.attempts > 4 then 'failed' else 'queued' end,
           next_attempt_at = case when o.kind = 'mail_test' or o.attempts > 4 then null
                                  else p_now + make_interval(mins => (array[1, 5, 30, 120])[greatest(o.attempts, 1)]) end,
           secret_sealed = case when o.kind = 'mail_test' or o.attempts > 4 then null else o.secret_sealed end,
           last_error = p_code, claimed_until = null, claim_token = null
     where o.id = p_id and o.company_id = app_company_id() and o.status = 'queued' and o.claim_token = p_claim
    returning * into m;
  end if;
  if m.id is not null then
    select case when p_whose = 'message' then 0 when p_whose = 'no_answer' and s.trouble_message = p_id then 1 else least(s.trouble_count + 1, 3) end into n
      from mail_settings s where s.company_id = m.company_id and s.version = p_settings_version;
    update mail_settings
       set trouble_count = n, trouble = case when n > 0 then p_code end, trouble_message = case when n > 0 then p_id end,
           paused_until = case when n > 0 then p_now + make_interval(mins => (array[1, 5, 30])[n]) end
     where company_id = m.company_id and version = p_settings_version and (n > 0 or trouble is not null);
    -- The owner hears of a refusal at once, and of silence once it has lasted: messages are waiting.
    if m.kind <> 'mail_test' and ((p_whose = 'setup' and n > 0) or n = 3) then
      perform tell_owner(m.company_id, 'mail_trouble', null, '{}');
    end if;
  end if;
  if m.status = 'failed' then
    insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
    values (m.company_id, app_user_id(), 'mail.failed', 'outbound_message', m.id::text, jsonb_build_object('kind', m.kind, 'attempts', m.attempts, 'code', m.last_error));
  end if;
  perform set_config('app.mail', '', true);
  return m.status;
end $$;

revoke all on function mail_admit(text, text), mail_expire(), mail_companies_due(timestamptz), mail_claim(timestamptz, uuid, uuid[]),
  mail_record_sent(uuid, int, timestamptz), mail_record_failed(uuid, uuid, text, text, int, timestamptz) from public;
grant execute on function mail_admit(text, text) to axyon_app;
grant execute on function mail_companies_due(timestamptz), mail_claim(timestamptz, uuid, uuid[]),
  mail_record_sent(uuid, int, timestamptz), mail_record_failed(uuid, uuid, text, text, int, timestamptz) to axyon_worker;

commit;
