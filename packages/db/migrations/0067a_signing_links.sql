-- Documents, part 3, second of six parts (DOC-3): links, codes, the public signing page, and an outside
-- signer's decision. What the first part refused, it still refuses: this adds the one way through.
--
--   * EVERY KIND OF EMAIL HAS A CHECK OF ITS OWN, or it is not sent (review of c821b57, M2). Since 0031 the
--     outbox took a "request to sign", a "statement" or a "portal invitation" with any words, address and link
--     from the owner or from system work. message_kinds.checked_by now names the trigger that says what a kind
--     may say; a kind that names none, or one that isn't there, is refused, whoever asks.
--   * THE DOCUMENT IS DRAWN AGAIN BEFORE THE FIRST LINK (M1): the worker draws it from its frozen words and
--     compares it with the fingerprint that was sent. Until that is on record as the same, no link is made.
--   * sign_links: only the worker makes one. The database keeps the hash of its token and never the token.
--   * sign_codes: six digits, kept as a keyed fingerprint only. They go from a mail server the platform runs, not the
--     sending company's, so nobody at that company holds both. They are never in the outbox.
--   * sign_passes: what a right code earns one browser for an hour. A decision needs one the document was sent under.
--   * Every public function reads all of it again, under the envelope's lock: the link alive, the signer not
--     stopped, their turn, in time, the pass. Any "no" is the same nothing.
--   * As the last person signs, the record of it (certificate) and the evidence are written from these rows.
--   * A changed address, an archived contact or a changed mail server stops a signer for good: call it off and send a new one.
--
-- Nobody signs for the company yet (part 3), and nothing is sealed (part 4). Production can't switch signing on.
--
-- Forward-safe: new tables and triggers, one new column. Rollback: revert the code; leaving this applied is
-- harmless, but older code can't then queue a kind of email that has no check, which nothing in it does.

begin;

-- ============================================================= every kind of email has a check

alter table message_kinds add column checked_by text check (checked_by ~ '^outbound_messages_[a-z_]{1,40}$');
comment on column message_kinds.checked_by is 'The trigger on outbound_messages that says what this kind may say, to whom. None: nobody sends it.';
alter table message_kinds no force row level security;
insert into message_kinds (kind, secret, life) values ('signing_ended', 'never', '48 hours');
update message_kinds set checked_by = case kind
    -- To the owner's own address and nobody else's (0031, 0044).
    when 'mail_test' then 'outbound_messages_guard'
    when 'ticket_received' then 'outbound_messages_ticket' when 'ticket_reply' then 'outbound_messages_ticket'
    when 'ticket_rating' then 'outbound_messages_rating'
    when 'signing_request' then 'outbound_messages_signing' when 'signing_reminder' then 'outbound_messages_signing' when 'signing_ended' then 'outbound_messages_signing' end;
alter table message_kinds force row level security;
-- One already waiting that nothing in Axyon wrote: it doesn't go.
alter table outbound_messages no force row level security;
update outbound_messages m set status = 'cancelled', held_reason = null, next_attempt_at = null, secret_sealed = null
  from message_kinds k where k.kind = m.kind and (k.checked_by is null or k.kind like 'signing%') and m.status in ('draft', 'queued', 'held');
alter table outbound_messages force row level security;

-- For every writer. A later part gives its kind a trigger, and names it in checked_by, in its own migration.
create or replace function guard_checked_mail() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  k message_kinds%rowtype;
begin
  if tg_op = 'UPDATE' and not (new.status = 'queued' and old.status <> 'queued') then
    return new;
  end if;
  select * into k from message_kinds x where x.kind = new.kind;
  -- An unknown kind is refused by outbound_messages_guard, in its own words, straight after this.
  if k.kind is not null and (k.checked_by is null or not exists (
       select 1 from pg_trigger t where t.tgrelid = 'public.outbound_messages'::regclass and t.tgname = k.checked_by and t.tgenabled in ('O', 'A') and not t.tgisinternal)) then
    raise exception 'Axyon doesn''t send this kind of email yet: nothing says what it may say' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger outbound_messages_checked before insert or update of status on outbound_messages for each row execute function guard_checked_mail();

-- ================================================================== what the pages say

alter table sign_texts no force row level security;
insert into sign_texts (kind, version, body) values
  ('statement', 2,
   '1. This doesn''t prove who was at the keyboard. It shows which mailbox was used.'
   || E'\n2. The link went through <company>''s own mail server and the code through Axyon''s. Whoever can read that mailbox could have read both. Whoever runs <company>''s mail server could have read the link.'
   || E'\n3. Axyon didn''t check anyone''s identity document, or that the mailbox belongs to them. The address was given by the person named beside it.'
   || E'\n4. This doesn''t prove that a person may sign for the organisation named. They said so.'
   || E'\n5. This doesn''t show that anyone read or understood the document. It shows that the document was sent to the browser that gave the code.'
   || E'\n6. Axyon didn''t check what the document says, or that every reader shows it alike.'
   || E'\n7. The times are this server''s clock, not a time stamp from a licensed authority.'
   || E'\n8. The seal, where there is one, shows that nothing changed after sealing. It is a check against tampering, not a signing certificate from a licensed provider.'
   || E'\n9. Axyon does not claim that this is an "advanced electronic signature". Whether this record is enough for your document is a question for an advocate.');
alter table sign_texts force row level security;

-- ============================================================================ the tables

-- Whether the document came out the same when it was drawn again. One row an envelope, the worker's.
create table sign_checks (
  envelope_id  uuid primary key,
  company_id   uuid not null references companies(id),
  tries        int not null default 0,
  next_at      timestamptz not null default now(),
  same         boolean,
  checked_at   timestamptz,
  foreign key (envelope_id, company_id) references sign_envelopes (id, company_id),
  check ((same is null) = (checked_at is null))
);

create table sign_links (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  envelope_id   uuid not null,
  signer_id     uuid not null,
  kind          text not null check (kind in ('request', 'reminder')),
  token_hash    bytea not null unique check (octet_length(token_hash) = 32),
  made_at       timestamptz not null default clock_timestamp(),
  -- The email it went into: one email for each link.
  message_id    uuid unique,
  -- The company's mail server as it was then, and who had set it: whoever runs it could have read the link.
  mail_version  int not null,
  mail_host     text not null,
  mail_from     text not null,
  mail_set_by   uuid references users(id),
  mail_set_at   timestamptz not null,
  ended_at      timestamptz,
  ended_why     text check (ended_why ~ '^[a-z_]{1,40}$'),
  unique (id, company_id),
  foreign key (envelope_id, company_id) references sign_envelopes (id, company_id),
  foreign key (signer_id, company_id) references sign_signers (id, company_id),
  check ((ended_at is null) = (ended_why is null))
);
create index sign_links_signer on sign_links (signer_id, made_at);

create table sign_codes (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  signer_id   uuid not null,
  link_id     uuid not null,
  -- A keyed fingerprint of the link and the code together, made by the API. A plain one of six digits is guessed at once.
  code_mac    bytea not null check (octet_length(code_mac) = 32),
  asked_at    timestamptz not null default clock_timestamp(),
  expires_at  timestamptz not null default clock_timestamp() + interval '10 minutes',
  tries       int not null default 0 check (tries between 0 and 5),
  used_at     timestamptz,
  -- The email with it didn't go.
  unsent      boolean not null default false,
  foreign key (signer_id, company_id) references sign_signers (id, company_id),
  foreign key (link_id, company_id) references sign_links (id, company_id)
);
create index sign_codes_signer on sign_codes (signer_id, asked_at desc);
create index sign_codes_company on sign_codes (company_id, asked_at);

create table sign_passes (
  pass_hash   bytea primary key check (octet_length(pass_hash) = 32),
  company_id  uuid not null references companies(id),
  link_id     uuid not null,
  signer_id   uuid not null,
  code_id     uuid not null unique references sign_codes(id),
  made_at     timestamptz not null default clock_timestamp(),
  expires_at  timestamptz not null default clock_timestamp() + interval '60 minutes',
  -- When the document's bytes were sent to the browser that holds it.
  shown_at    timestamptz,
  -- Spent on the decision being written in this very transaction.
  spent_at    timestamptz,
  foreign key (link_id, company_id) references sign_links (id, company_id),
  foreign key (signer_id, company_id) references sign_signers (id, company_id)
);

-- Who has been told that what they were asked to sign is over: once each.
create unique index outbound_messages_signing_ended_once on outbound_messages (company_id, related_id) where kind = 'signing_ended';

do $$
declare
  t text;
begin
  foreach t in array array['sign_checks', 'sign_links', 'sign_codes', 'sign_passes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    -- No role of the API holds any grant on these. The functions below, for the role that owns them alone.
    execute format('create policy signing on %I for all to current_user using (current_setting(''app.signing'', true) = ''on'') with check (current_setting(''app.signing'', true) = ''on'')', t);
    execute format('create trigger %I before delete on %I for each row execute function forbid_change()', t || '_no_delete', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
  end loop;
end $$;

alter table sign_events drop constraint sign_events_kind_check;
alter table sign_events add constraint sign_events_kind_check check (kind in (
  'sent', 'drawn_same', 'drawn_other', 'link_made', 'link_sent', 'link_failed', 'reminded', 'sent_again', 'link_stopped', 'code_asked', 'code_unsent', 'code_right', 'code_wrong', 'document_sent',
  'signed', 'declined', 'voided', 'expired', 'all_signed', 'sealed', 'copy_downloaded', 'evidence_read', 'cleared'));

-- What may change in each, for every writer.
create or replace function keep_sign_rows() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  may text[] := case tg_table_name
    when 'sign_checks' then array['tries', 'next_at', 'same', 'checked_at']
    when 'sign_links' then array['message_id', 'ended_at', 'ended_why']
    when 'sign_codes' then array['tries', 'used_at', 'unsent']
    when 'sign_passes' then array['shown_at', 'spent_at'] end;
  was jsonb := to_jsonb(old);
  now_is jsonb := to_jsonb(new);
  c text;
begin
  if (now_is - may) is distinct from (was - may) then
    raise exception 'A link, a code and a pass stay as they were made' using errcode = '42501';
  end if;
  -- What was set once stays set as it is: an ended link never opens again, a spent code or pass is spent.
  foreach c in array array['message_id', 'ended_at', 'ended_why', 'used_at', 'shown_at', 'spent_at', 'same', 'checked_at'] loop
    if was ->> c is not null and now_is ->> c is distinct from was ->> c then
      raise exception 'A link, a code and a pass are used once' using errcode = '42501';
    end if;
  end loop;
  if tg_table_name = 'sign_codes' and (now_is ->> 'tries')::int < (was ->> 'tries')::int then
    raise exception 'A try that was made was made' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger sign_checks_keep before update on sign_checks for each row execute function keep_sign_rows();
create trigger sign_links_keep before update on sign_links for each row execute function keep_sign_rows();
create trigger sign_codes_keep before update on sign_codes for each row execute function keep_sign_rows();
create trigger sign_passes_keep before update on sign_passes for each row execute function keep_sign_rows();

-- A sending is dated the moment it is made, not when its transaction began (review of c821b57, L3).
create or replace function date_sign_envelope() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.sent_at := clock_timestamp();
  new.expires_at := new.sent_at + make_interval(days => new.expires_days);
  return new;
end $$;
create trigger sign_envelopes_time before insert on sign_envelopes for each row execute function date_sign_envelope();

-- ================================================================================ helpers
--
-- All of these are for the functions of this file alone: no role may call them.

/** Tell the sender something about a document that is out, and the owner too where they should know. Someone who has left is told nothing. */
create or replace function sign_tell(p_envelope uuid, p_kind text, p_owner boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  mail text := coalesce(current_setting('app.mail', true), '');
begin
  perform set_config('app.mail', 'on', true);
  insert into notices (company_id, user_id, kind, subject_type, subject_id)
    select distinct e.company_id, m.user_id, p_kind, 'sign_envelope', e.id
      from sign_envelopes e join companies c on c.id = e.company_id
      join memberships m on m.company_id = e.company_id and m.status = 'active' and (m.user_id = e.sent_by or (p_owner and m.user_id = c.owner_user_id))
     where e.id = p_envelope;
  perform set_config('app.mail', mail, true);
end $$;
alter table notice_kinds no force row level security;
insert into notice_kinds (kind, from_people) values
  ('signing_all_signed', false), ('signing_declined', false), ('signing_expired', false), ('signing_stopped', false), ('signing_link_trouble', false), ('signing_drawn_other', false);
alter table notice_kinds force row level security;

/** Enough of an address to know it by: "gr…@kilima.co.ke" (shortAddress in the API). */
create or replace function sign_short(p_address text) returns text
language sql immutable set search_path = public, pg_temp as $$
  select left(p_address, least(2, greatest(1, position('@' in p_address) - 2))) || '…' || substr(p_address, position('@' in p_address))
$$;

/** Everyone before this signer has signed, or the order doesn't matter. */
create or replace function sign_turn(s sign_signers) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from sign_envelopes e where e.id = s.envelope_id and (e.turns = 'any'
    or not exists (select 1 from sign_signers b where b.envelope_id = s.envelope_id and b.position < s.position and b.status <> 'signed')))
$$;

/** Where a link stands: `live` (its email is waiting or handed over), `making` (just made), `unsent` (its email never went), `ended`. */
create or replace function sign_link_state(l sign_links) returns text
language sql stable set search_path = public, pg_temp as $$
  select case when l.ended_at is not null and l.ended_why <> 'unsent' then 'ended' when l.ended_at is not null then 'unsent'
              when o.status in ('queued', 'sent') then 'live' when o.id is null and l.message_id is null and l.made_at > now() - interval '10 minutes' then 'making' else 'unsent' end
    from (select 1) x left join outbound_messages o on o.id = l.message_id and o.company_id = l.company_id
$$;

/** End the links of an envelope, or of one signer, and call off their emails that haven't gone. */
create or replace function sign_end_links(p_envelope uuid, p_signer uuid, p_why text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  mail text := coalesce(current_setting('app.mail', true), '');
begin
  perform set_config('app.mail', 'on', true);
  update outbound_messages m set status = 'cancelled', held_reason = null, next_attempt_at = null, secret_sealed = null
   where m.status in ('queued', 'held') and (m.claimed_until is null or m.claimed_until < now())
     and m.id in (select l.message_id from sign_links l where l.envelope_id = p_envelope and (p_signer is null or l.signer_id = p_signer) and l.message_id is not null);
  update sign_links l set ended_at = clock_timestamp(), ended_why = p_why where l.envelope_id = p_envelope and (p_signer is null or l.signer_id = p_signer) and l.ended_at is null;
  perform set_config('app.mail', mail, true);
end $$;
revoke all on function sign_tell(uuid, text, boolean), sign_end_links(uuid, uuid, text) from public;

-- Whatever ends an envelope or a signer's part in it ends the links with it.
create or replace function sign_links_follow() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.signing', true), '');
begin
  perform set_config('app.signing', 'on', true);
  if tg_table_name = 'sign_envelopes' then
    perform sign_end_links(new.id, null, 'over');
  else
    perform sign_end_links(new.envelope_id, new.id, case when new.status <> 'waiting' then 'decided' else 'stopped' end);
  end if;
  perform set_config('app.signing', kept, true);
  return null;
end $$;
revoke all on function sign_links_follow() from public;
create trigger sign_envelopes_links after update of status on sign_envelopes for each row when (old.status = 'sent' and new.status <> 'sent') execute function sign_links_follow();
create trigger sign_signers_links after update of status, stopped on sign_signers for each row
  when (old.status is distinct from new.status or old.stopped is distinct from new.stopped) execute function sign_links_follow();

-- An outside signer decides with a pass, in a browser that was sent the document (review of c821b57, L4): spent
-- on this decision, in this transaction. Nobody decides for the company yet: part 3 says how.
create or replace function guard_sign_pass() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.who = 'member' then
    raise exception 'Nobody signs for the company yet' using errcode = '42501';
  end if;
  if not exists (select 1 from sign_passes p join sign_links l on l.id = p.link_id
                  where p.signer_id = new.id and l.signer_id = new.id and l.ended_at is null and p.spent_at = now() and p.shown_at is not null and p.expires_at > clock_timestamp()) then
    raise exception 'A signer decides through their own link, once the document was sent to them' using errcode = '42501';
  end if;
  return new;
end $$;
-- (After sign_signers_keep: triggers go by name.)
create trigger sign_signers_pass before update of status on sign_signers for each row when (old.status = 'waiting' and new.status <> 'waiting') execute function guard_sign_pass();

/** Switch a signer off, with the reason, and tell whoever sent the document. For good: it is called off and sent again. */
create or replace function sign_stop(p_signer uuid, p_why text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s sign_signers%rowtype;
begin
  select x.* into s from sign_signers x where x.id = p_signer;
  -- The envelope first, as everything else here does.
  perform 1 from sign_envelopes e where e.id = s.envelope_id and e.status = 'sent' and e.expires_at > clock_timestamp() for update;
  if not found then
    return;
  end if;
  update sign_signers x set stopped = p_why where x.id = p_signer and x.status = 'waiting' and x.stopped is null;
  if found then
    perform sign_event(s.envelope_id, s.id, 'link_stopped', app_user_id(), null, null, p_why);
    perform sign_tell(s.envelope_id, 'signing_stopped', false);
  end if;
end $$;
revoke all on function sign_stop(uuid, text) from public;

-- A contact's address changes, or they are archived, while they are asked to sign: their links end. Never
-- does one follow to the new address. A corrected name alone changes nothing: the record keeps the one it was sent with.
create or replace function sign_contact_changed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.signing', true), '');
  company text := coalesce(current_setting('app.company_id', true), '');
  s uuid;
begin
  -- Whoever changes it, by whatever way: the operator's own hand too, with no company set.
  perform set_config('app.company_id', new.company_id::text, true);
  perform set_config('app.signing', 'on', true);
  for s in select x.id from sign_signers x join sign_envelopes e on e.id = x.envelope_id
            where x.company_id = new.company_id and x.contact_id = new.id and x.status = 'waiting' and x.stopped is null and e.status = 'sent' order by x.envelope_id loop
    perform sign_stop(s, case when new.archived_at is not null then 'archived' else 'address_changed' end);
  end loop;
  perform set_config('app.signing', kept, true);
  perform set_config('app.company_id', company, true);
  return null;
end $$;
revoke all on function sign_contact_changed() from public;
create trigger client_contacts_signing after update on client_contacts for each row
  when (old.email is distinct from new.email or old.archived_at is distinct from new.archived_at) execute function sign_contact_changed();

-- The company's mail server is pointed elsewhere: whoever runs the new one, or ran the old, may have read a link
-- that is out (plan review, M1). Those who have one are stopped.
create or replace function sign_mail_changed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.signing', true), '');
  company text := coalesce(current_setting('app.company_id', true), '');
  s uuid;
begin
  -- Whoever changes it, by whatever way: the operator's own hand too, with no company set.
  perform set_config('app.company_id', new.company_id::text, true);
  perform set_config('app.signing', 'on', true);
  for s in select distinct l.signer_id from sign_links l join sign_envelopes e on e.id = l.envelope_id
            where l.company_id = new.company_id and l.ended_at is null and e.status = 'sent' order by 1 loop
    perform sign_stop(s, 'mail_changed');
  end loop;
  perform set_config('app.signing', kept, true);
  perform set_config('app.company_id', company, true);
  return null;
end $$;
revoke all on function sign_mail_changed() from public;
create trigger mail_settings_signing after update on mail_settings for each row
  when ((old.host, old.username, old.from_address) is distinct from (new.host, new.username, new.from_address)) execute function sign_mail_changed();

-- ================================================================================ the emails

/** What a signing email says, up to its link and after it, and to whom. The words are those of mail/layouts.ts; signing-links.test.ts holds the two together. */
create or replace function sign_words(p_signer uuid, p_kind text)
returns table (to_address text, to_name text, company text, sender text, title text, note text, why text, draft text, subject text, before text, after text)
language sql stable set search_path = public, pg_temp as $$
  with w as (
    select s.address, desk_mail_line(s.name) as name, desk_mail_line(coalesce(c.trading_name, c.legal_name)) as company, desk_mail_line(u.display_name) as sender, desk_mail_line(e.title) as title,
           replace(btrim(e.message, E' \n\t'), '[[axyon:secret]]', '(axyon:secret)') as note,
           case e.status when 'declined' then 'Someone who was asked to sign declined.' when 'voided' then 'It was called off.' when 'expired' then 'Its time ran out.' end as why,
           case when exists (select 1 from sign_texts t where t.version = sign_text_version(t.kind) and t.checked_by_advocate_on is null) then 'Draft wording. No advocate has read it.' end as draft
      from sign_signers s join sign_envelopes e on e.id = s.envelope_id join companies c on c.id = s.company_id join users u on u.id = e.sent_by where s.id = p_signer
  )
  select w.address, w.name, w.company, w.sender, w.title, w.note, w.why, w.draft,
         case p_kind when 'signing_request' then w.company || ' asks you to sign: ' || w.title when 'signing_reminder' then 'Reminder to sign: ' || w.title else 'No longer for signing: ' || w.title end,
         case p_kind when 'signing_request' then w.sender || ' at ' || w.company || ' asks you to read and sign “' || w.title || '”.' || coalesce(E'\n\n' || nullif(w.note, ''), '') || E'\n\nRead it here:\n\n'
                     when 'signing_reminder' then '“' || w.title || '” from ' || w.company || ' is still waiting for your signature.' || E'\n\nRead it here:\n\n'
                     else '“' || w.title || '” from ' || w.company || ' is no longer waiting for signatures. ' || w.why || E'\n\nYou don’t need to do anything.' end,
         case when p_kind <> 'signing_ended' then E'\n\nThe link is yours alone. Please don’t forward it. The page asks for a code, which Axyon emails to this same address.' else '' end
           || coalesce(E'\n\n' || w.draft, '') || E'\n\n' || w.company || E'\nSent with Axyon'
    from w
$$;
revoke all on function sign_words(uuid, text) from public;

/** For the outbox's guard alone: what the email must say, and that there is something to send. Marks the link as mailed: one email each. */
create or replace function sign_mail(p_signer uuid, p_kind text, p_message uuid) returns table (to_address text, to_name text, subject text, before text, after text)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  kept text := coalesce(current_setting('app.signing', true), '');
begin
  if pg_trigger_depth() = 0 then
    raise exception 'Only the outbox asks this' using errcode = '42501';
  end if;
  perform set_config('app.signing', 'on', true);
  if p_kind = 'signing_ended' then
    perform 1 from sign_signers s join sign_envelopes e on e.id = s.envelope_id
     where s.id = p_signer and s.company_id = app_company_id() and s.who <> 'member' and s.status <> 'declined' and s.address is not null
       and e.status in ('declined', 'voided', 'expired') and e.ended_at > now() - interval '3 days' and exists (select 1 from sign_links l where l.signer_id = s.id and l.message_id is not null);
  else
    update sign_links l set message_id = p_message
     where l.id = (select x.id from sign_links x where x.signer_id = p_signer and x.company_id = app_company_id() and x.kind = replace(p_kind, 'signing_', '')
                      and x.message_id is null and x.ended_at is null and x.made_at > now() - interval '10 minutes' order by x.made_at desc limit 1);
  end if;
  if found then
    return query select w.to_address, w.to_name, w.subject, w.before, w.after from sign_words(p_signer, p_kind) w;
  end if;
  perform set_config('app.signing', kept, true);
end $$;
revoke all on function sign_mail(uuid, text, uuid) from public;
grant execute on function sign_mail(uuid, text, uuid) to axyon_app;

-- For every writer: Axyon alone writes to a signer, in these words, at the address the document was sent for,
-- with one link to one page. (After outbound_messages_guard: triggers go by name.)
create or replace function guard_signing_mail() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  d record;
  link text;
begin
  if app_user_id() is not null or new.related_type is distinct from 'sign_signer' or new.status = 'draft' then
    raise exception 'Axyon itself writes to whoever is asked to sign' using errcode = '42501';
  end if;
  select * into d from sign_mail(new.related_id, new.kind, new.id);
  if d.to_address is null or new.to_address is distinct from d.to_address or new.to_name is distinct from d.to_name
     -- A subject over the length a message can carry ends in "…".
     or not (new.subject = d.subject or (length(new.subject) >= 100 and right(new.subject, 1) = '…' and left(new.subject, -1) = left(d.subject, length(new.subject) - 1)))
     or not starts_with(new.body_text, d.before) or right(new.body_text, length(d.after)) <> d.after or length(new.body_text) < length(d.before) + length(d.after) then
    raise exception 'This email goes only to whoever is asked to sign, in Axyon''s own words' using errcode = '42501';
  end if;
  link := substr(new.body_text, length(d.before) + 1, length(new.body_text) - length(d.before) - length(d.after));
  if (case when new.kind = 'signing_ended' then link <> '' else link !~ '^https?://[A-Za-z0-9.:-]+(/[A-Za-z0-9/_-]*)?/sign/\[\[axyon:secret\]\]$' end) then
    raise exception 'This email carries one link, to the page where it is signed' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger outbound_messages_signing before insert on outbound_messages for each row
  when (new.kind in ('signing_request', 'signing_reminder', 'signing_ended')) execute function guard_signing_mail();

-- ================================================================================ the worker

/** Which companies have something out, or just over. Ids only. */
create or replace function sign_companies_due() returns setof uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.signing', 'on', true);
  return query select x.company_id from (select distinct e.company_id from sign_envelopes e where e.status = 'sent' or (e.ended_at > now() - interval '3 days' and e.cleared_at is null)) x order by random() limit 5000;
  perform set_config('app.signing', '', true);
end $$;

/** End what has run out of time, and say once that an email couldn't be sent after three tries. Answers how many it ended. */
create or replace function sign_tick() returns int
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  n int := 0;
  r record;
begin
  if app_company_id() is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  perform set_config('app.signing', 'on', true);
  perform set_config('app.mail', 'on', true);
  for r in select e.id from sign_envelopes e where e.company_id = app_company_id() and e.status = 'sent' and e.expires_at <= clock_timestamp() order by e.id for update skip locked loop
    update sign_envelopes set status = 'expired', ended_at = clock_timestamp() where id = r.id;
    perform sign_event(r.id, null, 'expired', null, null, null, null);
    perform sign_tell(r.id, 'signing_expired', false);
    n := n + 1;
  end loop;
  for r in select s.id, s.envelope_id from sign_signers s join sign_envelopes e on e.id = s.envelope_id
            where e.company_id = app_company_id() and e.status = 'sent' and s.status = 'waiting' and s.stopped is null
              and (select count(*) from sign_links l where l.signer_id = s.id and sign_link_state(l) = 'unsent') >= 3
              and not exists (select 1 from sign_links l where l.signer_id = s.id and sign_link_state(l) in ('live', 'making'))
              and not exists (select 1 from sign_events v where v.signer_id = s.id and v.kind = 'link_failed') loop
    perform sign_event(r.envelope_id, r.id, 'link_failed', null, null, null, null);
    perform sign_tell(r.envelope_id, 'signing_link_trouble', false);
  end loop;
  perform set_config('app.signing', '', true);
  perform set_config('app.mail', '', true);
  return n;
end $$;

/** The company's next document to draw again before anyone is asked to sign it: its frozen words, and the fingerprint that was sent. */
create or replace function sign_check_take() returns table (envelope_id uuid, resolved jsonb, sha256 text)
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
#variable_conflict use_column
declare
  e sign_envelopes%rowtype;
begin
  if app_company_id() is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtext('signing:' || app_company_id()::text));
  perform set_config('app.signing', 'on', true);
  perform set_config('app.attachment_space', 'on', true);
  select x.* into e from sign_envelopes x left join sign_checks c on c.envelope_id = x.id
   where x.company_id = app_company_id() and x.status = 'sent' and (c.envelope_id is null or (c.same is null and c.next_at <= now())) order by x.sent_at, x.id limit 1;
  if e.id is not null then
    -- Tried again after 1, 5, then every 30 minutes, if the writer was busy or fell over.
    insert into sign_checks as c (envelope_id, company_id, tries, next_at) values (e.id, e.company_id, 1, now() + interval '1 minute')
      on conflict (envelope_id) do update set tries = c.tries + 1, next_at = now() + case when c.tries = 1 then interval '5 minutes' else interval '30 minutes' end;
    return query select e.id, g.resolved, encode(e.document_sha256, 'hex') from (select 1) o left join generated_documents g on g.id = e.generated_id and g.company_id = e.company_id;
  end if;
  perform set_config('app.signing', '', true);
  perform set_config('app.attachment_space', '', true);
end $$;

/** Whether it came out the same. If not, no link is ever made for it, and the sender and the owner are told. */
create or replace function sign_check_done(p_envelope uuid, p_same boolean) returns void
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
begin
  perform set_config('app.signing', 'on', true);
  update sign_checks c set same = p_same, checked_at = clock_timestamp() where c.envelope_id = p_envelope and c.company_id = app_company_id() and c.same is null and p_same is not null;
  if not found then
    raise exception 'Nothing was asked about that document' using errcode = '42501';
  end if;
  perform sign_event(p_envelope, null, case when p_same then 'drawn_same' else 'drawn_other' end, null, null, null, null);
  if not p_same then
    perform sign_tell(p_envelope, 'signing_drawn_other', true);
  end if;
  perform set_config('app.signing', '', true);
end $$;

/**
 * Make the company's next link, keeping only the hash of its token, and answer with what its email needs. A request
 * when it is somebody's turn and they have no link that reached the outbox (tried three times, an hour apart); a
 * reminder three and seven days after the first. None at all for a document that hasn't been drawn again and found the same.
 */
create or replace function sign_link_take(p_hash bytea)
returns table (signer_id uuid, kind text, to_address text, to_name text, sender text, title text, note text, draft text)
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
#variable_conflict use_column
declare
  d record;
begin
  if app_company_id() is null or p_hash is null or octet_length(p_hash) <> 32 then
    raise exception 'Axyon: no company or token is set' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtext('signing:' || app_company_id()::text));
  perform set_config('app.signing', 'on', true);
  perform set_config('app.mail', 'on', true);
  -- The mail server written down is the one there is when this commits: a change to it waits, and then stops this link too.
  perform 1 from mail_settings m where m.company_id = app_company_id() for share;
  select x.* into d from (
    select s.id as signer, e.id as envelope, e.attachment_id as file, s.address,
           case when k.live = 0 and k.unsent < 3 and (k.last is null or k.last < now() - interval '1 hour') then 'request'
                when k.live > 0 and e.expires_at > now() + interval '4 hours' and ((k.reminders = 0 and k.first < now() - interval '3 days') or (k.reminders = 1 and k.first < now() - interval '7 days'))
                     and k.last < now() - interval '1 day' then 'reminder' end as kind,
           m.version, m.host, m.from_address, m.updated_by, m.updated_at
      from sign_signers s join sign_envelopes e on e.id = s.envelope_id
      join sign_checks c on c.envelope_id = e.id and c.same
      join mail_settings m on m.company_id = e.company_id and m.mode = 'smtp'
      cross join lateral (select count(*) filter (where sign_link_state(l) in ('live', 'making')) as live, count(*) filter (where sign_link_state(l) = 'unsent') as unsent,
                                 count(*) filter (where l.kind = 'reminder' and sign_link_state(l) in ('live', 'making')) as reminders, min(l.made_at) as first, max(l.made_at) as last from sign_links l where l.signer_id = s.id) k
     where e.company_id = app_company_id() and e.status = 'sent' and e.expires_at > clock_timestamp() and s.who <> 'member' and s.status = 'waiting' and s.stopped is null and sign_turn(s)
     order by e.sent_at, s.position) x
   where x.kind is not null limit 1;
  if d.signer is not null then
    -- Held as everything that changes a document that is out is held: a call-off is before this or after it.
    perform 1 from sign_envelopes e where e.id = d.envelope and e.status = 'sent' for update;
    -- Read after the wait: they may have been stopped, or have decided, meanwhile.
    if found and exists (select 1 from sign_signers s where s.id = d.signer and s.status = 'waiting' and s.stopped is null) then
      insert into sign_links (company_id, envelope_id, signer_id, kind, token_hash, mail_version, mail_host, mail_from, mail_set_by, mail_set_at)
        values (app_company_id(), d.envelope, d.signer, d.kind, p_hash, d.version, d.host, d.from_address, d.updated_by, d.updated_at);
      -- From now on a client may have this file (attachment_sent).
      perform set_config('app.attachment_space', 'on', true);
      perform set_config('app.attachment_usage', 'on', true);
      update attachments a set link_made_at = now() where a.id = d.file and a.company_id = app_company_id() and a.link_made_at is null;
      perform set_config('app.attachment_space', '', true);
      perform set_config('app.attachment_usage', '', true);
      perform sign_event(d.envelope, d.signer, case d.kind when 'request' then 'link_made' else 'reminded' end, null, null, null, sign_short(d.address));
      return query select d.signer, d.kind, w.to_address, w.to_name, w.sender, w.title, w.note, w.draft from sign_words(d.signer, 'signing_' || d.kind) w;
    end if;
  end if;
  perform set_config('app.signing', '', true);
  perform set_config('app.mail', '', true);
end $$;

/** The email of a link just made was held back or couldn't be made: the link is worth nothing. */
create or replace function sign_link_unsent(p_hash bytea) returns void
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
begin
  perform set_config('app.signing', 'on', true);
  update sign_links l set ended_at = clock_timestamp(), ended_why = 'unsent' where l.token_hash = p_hash and l.company_id = app_company_id() and l.ended_at is null;
  perform set_config('app.signing', '', true);
end $$;

/** Somebody who was asked to sign a document that is now over, and hasn't been told. */
create or replace function sign_ended_next() returns table (signer_id uuid, to_address text, to_name text, title text, why text, draft text)
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
#variable_conflict use_column
declare
  s uuid;
begin
  perform set_config('app.signing', 'on', true);
  perform set_config('app.mail', 'on', true);
  select x.id into s from sign_signers x join sign_envelopes e on e.id = x.envelope_id join mail_settings m on m.company_id = e.company_id and m.mode = 'smtp'
   where e.company_id = app_company_id() and e.status in ('declined', 'voided', 'expired') and e.ended_at > now() - interval '3 days' and e.cleared_at is null and x.who <> 'member' and x.status <> 'declined'
     -- Whoever was written to: an email that never left told them nothing.
     and exists (select 1 from sign_links l join outbound_messages o on o.id = l.message_id where l.signer_id = x.id and o.status = 'sent')
     and not exists (select 1 from outbound_messages o where o.company_id = e.company_id and o.kind = 'signing_ended' and o.related_id = x.id)
   order by e.ended_at, x.position limit 1;
  if s is not null then
    return query select s, w.to_address, w.to_name, w.title, w.why, w.draft from sign_words(s, 'signing_ended') w;
  end if;
  perform set_config('app.signing', '', true);
  perform set_config('app.mail', '', true);
end $$;

/** The email with a code didn't go: the page says so, and another may be asked for at once. */
create or replace function sign_code_unsent(p_code uuid) returns void
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  c sign_codes%rowtype;
begin
  perform set_config('app.signing', 'on', true);
  update sign_codes x set unsent = true where x.id = p_code and x.company_id = app_company_id() and x.used_at is null returning x.* into c;
  if c.id is not null then
    perform sign_event(s.envelope_id, s.id, 'code_unsent', null, null, null, null) from sign_signers s where s.id = c.signer_id;
  end if;
  perform set_config('app.signing', '', true);
end $$;
revoke all on function sign_companies_due(), sign_tick(), sign_check_take(), sign_check_done(uuid, boolean), sign_link_take(bytea), sign_link_unsent(bytea), sign_ended_next(), sign_code_unsent(uuid) from public;
grant execute on function sign_companies_due(), sign_tick(), sign_check_take(), sign_check_done(uuid, boolean), sign_link_take(bytea), sign_link_unsent(bytea), sign_ended_next(), sign_code_unsent(uuid) to axyon_worker;

-- ==================================================================== what is on record at the end

/** As the last person signs: the record everyone who signed will get, and the company's own evidence, from the rows alone. */
create or replace function sign_freeze(p_envelope uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  e sign_envelopes%rowtype;
  c companies%rowtype;
  firm text;
  proof text;
  record_text text;
begin
  select * into e from sign_envelopes x where x.id = p_envelope;
  select * into c from companies x where x.id = e.company_id;
  firm := coalesce(c.trading_name, c.legal_name);
  perform set_config('app.mail', 'on', true);
  proof := jsonb_build_object(
    'what', 'axyon-signing-evidence/1', 'envelope', e.id, 'documentSha256', encode(e.document_sha256, 'hex'),
    -- So that its fingerprint can't be worked out from guesses at what is in it.
    'salt', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
    'signers', (select jsonb_agg(jsonb_build_object('position', s.position, 'name', s.name, 'address', s.address, 'contact', s.contact_id, 'addressGivenBy', s.address_set_by, 'addressGivenAt', s.address_set_at,
                  'decidedAt', s.decided_at, 'networkAddress', host(s.ip), 'browser', s.user_agent, 'seenSha256', encode(s.seen_sha256, 'hex'),
                  'links', (select jsonb_agg(jsonb_build_object('kind', l.kind, 'madeAt', l.made_at, 'handedOverAt', o.sent_at, 'mailServer', l.mail_host, 'mailFrom', l.mail_from, 'mailSettings', l.mail_version,
                                                               'mailSetBy', l.mail_set_by, 'mailSetAt', l.mail_set_at) order by l.made_at) from sign_links l left join outbound_messages o on o.id = l.message_id where l.signer_id = s.id),
                  'codes', (select jsonb_agg(jsonb_build_object('askedAt', k.asked_at, 'tries', k.tries, 'rightAt', k.used_at, 'unsent', k.unsent) order by k.asked_at) from sign_codes k where k.signer_id = s.id),
                  'documentSentAt', (select jsonb_agg(p.shown_at order by p.shown_at) from sign_passes p where p.signer_id = s.id and p.shown_at is not null)) order by s.position) from sign_signers s where s.envelope_id = e.id),
    'events', (select jsonb_agg(jsonb_build_object('at', v.at, 'kind', v.kind, 'signer', v.signer_id, 'member', v.user_id, 'networkAddress', host(v.ip), 'browser', v.user_agent, 'detail', v.detail) order by v.seq) from sign_events v where v.envelope_id = e.id))::text;
  record_text := jsonb_build_object(
    'what', 'axyon-signing-record/1', 'envelope', e.id, 'title', e.title,
    'document', jsonb_build_object('bytes', e.document_bytes, 'sha256', encode(e.document_sha256, 'hex')),
    'company', jsonb_build_object('name', firm, 'legalName', c.legal_name, 'kraPinAsEntered', c.kra_pin),
    'sentBy', (select u.display_name from users u where u.id = e.sent_by), 'sentAt', e.sent_at, 'turns', e.turns,
    'signers', (select jsonb_agg(jsonb_build_object('position', s.position, 'name', s.name, 'for', s.for_name, 'address', s.address,
                  'addressGivenBy', (select u.display_name from users u where u.id = s.address_set_by), 'addressGivenAt', s.address_set_at,
                  'how', 'Signed by someone who gave a link that Axyon handed to ' || firm || '''s mail server for ' || s.address || ', and a code that Axyon''s own mail server handed on for the same address.',
                  'documentSentAt', (select max(p.shown_at) from sign_passes p where p.signer_id = s.id), 'signedAt', s.decided_at,
                  'agreedTo', (select t.body from sign_texts t where t.kind = 'consent' and t.version = s.consent_version), 'consentVersion', s.consent_version,
                  'signature', case s.signature_kind when 'typed' then jsonb_build_object('typed', s.signature_text) else jsonb_build_object('drawn', s.signature_strokes) end) order by s.position) from sign_signers s where s.envelope_id = e.id),
    'evidenceSha256', encode(sha256(convert_to(proof, 'UTF8')), 'hex'),
    'statementVersion', sign_text_version('statement'),
    'whatThisDoesNotProve', (select replace(t.body, '<company>', firm) from sign_texts t where t.kind = 'statement' and t.version = sign_text_version('statement')),
    'readByAnAdvocate', not exists (select 1 from sign_texts t where t.version = sign_text_version(t.kind) and t.checked_by_advocate_on is null))::text;
  update sign_envelopes set status = 'signed', certificate = record_text, evidence = proof, certificate_sha256 = sha256(convert_to(record_text, 'UTF8')), evidence_sha256 = sha256(convert_to(proof, 'UTF8')) where id = e.id;
  perform set_config('app.mail', '', true);
end $$;
revoke all on function sign_freeze(uuid) from public;

/** The record of a finished signing: whoever can see its file, with documents:view. The evidence: documents:admin, and each reading is on record. */
create or replace function sign_read(p_envelope uuid, p_what text) returns text
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  e sign_envelopes%rowtype;
  a attachments%rowtype;
begin
  perform set_config('app.signing', 'on', true);
  perform set_config('app.attachment_usage', '', true);
  select * into e from sign_envelopes x where x.id = p_envelope and x.company_id = app_company_id();
  select * into a from attachments x where x.id = e.attachment_id and x.company_id = app_company_id();
  if e.id is null or a.id is null or app_user_id() is null or p_what is null or p_what not in ('certificate', 'evidence')
     or app_can('documents', case p_what when 'certificate' then 'view' else 'admin' end) is not true
     or exists (select 1 from unnest(a.drawn_from) area where app_can(area, 'view') is not true) then
    raise exception 'There is no such record for you to read' using errcode = '42501';
  end if;
  if p_what = 'evidence' and e.evidence is not null then
    perform sign_event(e.id, null, 'evidence_read', app_user_id(), null, null, null);
  end if;
  perform set_config('app.signing', '', true);
  return case p_what when 'certificate' then e.certificate else e.evidence end;
end $$;
revoke all on function sign_read(uuid, text) from public;
grant execute on function sign_read(uuid, text) to axyon_app;

-- =============================================================== the pages behind a link
--
-- For the public role, which can call these and read no table. Each finds the link by its token's hash, holds the
-- envelope, and looks at everything again (plan review, M13). None says why it answers nothing.

/** The link, if it is good at this moment. Switches the signing policies and its company on; sign_leave() switches them off. */
create or replace function sign_enter(p_hash bytea) returns sign_links
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  l sign_links%rowtype;
begin
  perform set_config('app.company_id', '', true);
  perform set_config('app.user_id', '', true);
  if p_hash is null or octet_length(p_hash) <> 32 then
    return null;
  end if;
  perform set_config('app.signing', 'on', true);
  select * into l from sign_links x where x.token_hash = p_hash and x.ended_at is null;
  if l.id is null then
    return null;
  end if;
  perform set_config('app.company_id', l.company_id::text, true);
  perform 1 from sign_envelopes e where e.id = l.envelope_id and e.status = 'sent' and e.expires_at > clock_timestamp() for update;
  if not found then
    return null;
  end if;
  -- Read after the wait: a decision, a stop or an end just made is seen.
  if not exists (select 1 from sign_signers s where s.id = l.signer_id and s.who <> 'member' and s.status = 'waiting' and s.stopped is null and sign_turn(s))
     or not exists (select 1 from sign_links x where x.id = l.id and x.ended_at is null) then
    return null;
  end if;
  return l;
end $$;
create or replace function sign_leave() returns void
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  perform set_config('app.signing', '', true);
  perform set_config('app.company_id', '', true);
end $$;
/** A live pass of this very link. */
create or replace function sign_pass_for(l sign_links, p_pass bytea) returns sign_passes
language sql stable set search_path = public, pg_temp as $$
  select p from sign_passes p where p.pass_hash = p_pass and p.link_id = l.id and p.spent_at is null and p.expires_at > clock_timestamp()
$$;
/** Whether whoever is signed in to Axyon in this browser works at the company that sent the document. */
create or replace function sign_inside(l sign_links, p_viewer uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from memberships m where m.company_id = l.company_id and m.user_id = p_viewer and m.status = 'active')
$$;
revoke all on function sign_enter(bytea), sign_leave(), sign_pass_for(sign_links, bytea), sign_inside(sign_links, uuid) from public;

/** What the first page shows: the company, and where the code would go. Not the document, nor anyone's name: whoever holds a link may be anyone. */
create or replace function public_sign_open(p_hash bytea, p_viewer uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  l sign_links%rowtype;
  answer jsonb;
begin
  l := sign_enter(p_hash);
  if l.id is not null then
    select jsonb_build_object('company', coalesce(c.trading_name, c.legal_name), 'inside', sign_inside(l, p_viewer), 'to', sign_short(s.address),
             'look', case when b.company_id is not null then jsonb_build_object('primaryColor', b.primary_color, 'secondaryColor', b.secondary_color, 'actionSource', b.action_source) end,
             'code', (select jsonb_build_object('until', k.expires_at, 'unsent', k.unsent) from sign_codes k where k.link_id = l.id and k.used_at is null and k.tries < 5 and k.expires_at > clock_timestamp() order by k.asked_at desc limit 1),
             'draft', exists (select 1 from sign_texts t where t.version = sign_text_version(t.kind) and t.checked_by_advocate_on is null))
      into answer from sign_signers s join companies c on c.id = s.company_id left join company_branding b on b.company_id = s.company_id where s.id = l.signer_id;
  end if;
  perform sign_leave();
  return answer;
end $$;

/**
 * Ask for a code. `again`: another one, although one is live. Answers what the email needs, for the API alone, or why
 * not: `live` (one is, use it), `wait` (half a minute between two), `many` (5 in an hour, 10 in a day, for one signer
 * over all their links; 300 in a day for a company).
 */
create or replace function public_sign_ask(p_hash bytea, p_mac bytea, p_again boolean, p_viewer uuid, p_ip inet, p_agent text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  l sign_links%rowtype;
  s sign_signers%rowtype;
  newest sign_codes%rowtype;
  made uuid;
  answer jsonb;
begin
  l := sign_enter(p_hash);
  if l.id is not null then
    select * into s from sign_signers x where x.id = l.signer_id;
    select * into newest from sign_codes k where k.signer_id = s.id order by k.asked_at desc limit 1;
    if sign_inside(l, p_viewer) then
      answer := jsonb_build_object('result', 'inside');
    elsif newest.link_id = l.id and newest.used_at is null and not newest.unsent and newest.tries < 5 and newest.expires_at > clock_timestamp() and p_again is not true then
      answer := jsonb_build_object('result', 'live');
    elsif newest.asked_at > clock_timestamp() - interval '30 seconds' and not newest.unsent then
      answer := jsonb_build_object('result', 'wait');
    else
      -- Two at once in a company are both counted.
      perform pg_advisory_xact_lock(hashtext('signing-codes:' || l.company_id::text));
      if (select count(*) filter (where k.asked_at > clock_timestamp() - interval '1 hour') >= 5 or count(*) >= 10 from sign_codes k where k.signer_id = s.id and k.asked_at > clock_timestamp() - interval '24 hours')
         or (select count(*) from sign_codes k where k.company_id = l.company_id and k.asked_at > clock_timestamp() - interval '24 hours') >= 300 then
        answer := jsonb_build_object('result', 'many');
      else
        insert into sign_codes (company_id, signer_id, link_id, code_mac) values (l.company_id, s.id, l.id, p_mac) returning id into made;
        perform sign_event(l.envelope_id, s.id, 'code_asked', null, p_ip, p_agent, sign_short(s.address));
        select jsonb_build_object('result', 'asked', 'codeId', made, 'companyId', l.company_id, 'to', s.address, 'name', desk_mail_line(s.name), 'company', desk_mail_line(coalesce(c.trading_name, c.legal_name)),
                                  'draft', exists (select 1 from sign_texts t where t.version = sign_text_version(t.kind) and t.checked_by_advocate_on is null)) into answer from companies c where c.id = l.company_id;
      end if;
    end if;
  end if;
  perform sign_leave();
  return answer;
end $$;

/** Give a code. Right: the browser gets a pass. Wrong: five tries a code, and fifteen wrong ones in all switch the signer's links off for good. */
create or replace function public_sign_check(p_hash bytea, p_mac bytea, p_pass bytea, p_viewer uuid, p_ip inet, p_agent text) returns text
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  l sign_links%rowtype;
  k sign_codes%rowtype;
  answer text;
begin
  l := sign_enter(p_hash);
  if l.id is not null and not sign_inside(l, p_viewer) then
    -- The newest alone: asking for another ends the one before.
    select * into k from sign_codes x where x.signer_id = l.signer_id order by x.asked_at desc limit 1 for update;
    if k.id is null or k.link_id <> l.id or k.used_at is not null or k.tries >= 5 or k.expires_at <= clock_timestamp() then
      answer := 'none';
    elsif k.code_mac = p_mac and p_pass is not null then
      update sign_codes set tries = tries + 1, used_at = clock_timestamp() where id = k.id;
      insert into sign_passes (pass_hash, company_id, link_id, signer_id, code_id) values (p_pass, l.company_id, l.id, l.signer_id, k.id);
      perform sign_event(l.envelope_id, l.signer_id, 'code_right', null, p_ip, p_agent, null);
      answer := 'right';
    else
      update sign_codes set tries = tries + 1 where id = k.id;
      perform sign_event(l.envelope_id, l.signer_id, 'code_wrong', null, p_ip, p_agent, null);
      answer := case when k.tries + 1 >= 5 then 'none' else 'wrong' end;
      if (select count(*) from sign_events v where v.signer_id = l.signer_id and v.kind = 'code_wrong') >= 15 then
        perform sign_stop(l.signer_id, 'too_many_codes');
        answer := null;
      end if;
    end if;
  end if;
  perform sign_leave();
  return answer;
end $$;

/** What a signer sees once their code was right. The others by name and state only: never an address. */
create or replace function public_sign_page(p_hash bytea, p_pass bytea) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  l sign_links%rowtype;
  p sign_passes%rowtype;
  answer jsonb;
begin
  l := sign_enter(p_hash);
  if l.id is not null then
    p := sign_pass_for(l, p_pass);
    if p.pass_hash is not null then
      select jsonb_build_object('title', e.title, 'sender', u.display_name, 'message', e.message, 'name', s.name, 'forName', s.for_name, 'bytes', e.document_bytes, 'until', e.expires_at, 'passUntil', p.expires_at,
               'others', (select coalesce(jsonb_agg(jsonb_build_object('name', o.name, 'state', o.status) order by o.position), '[]'::jsonb) from sign_signers o where o.envelope_id = e.id and o.id <> s.id),
               'consent', (select jsonb_build_object('version', t.version, 'body', replace(replace(t.body, '<name>', s.name), '<who>', s.for_name)) from sign_texts t where t.kind = 'consent' and t.version = sign_text_version('consent')))
        into answer from sign_signers s join sign_envelopes e on e.id = s.envelope_id join users u on u.id = e.sent_by where s.id = l.signer_id;
    end if;
  end if;
  perform sign_leave();
  return answer;
end $$;

/** The document's own bytes, for a browser that holds a pass. That they were sent is what a decision rests on. */
create or replace function public_sign_file(p_hash bytea, p_pass bytea, p_ip inet, p_agent text) returns text
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  l sign_links%rowtype;
  p sign_passes%rowtype;
  answer text;
begin
  l := sign_enter(p_hash);
  if l.id is not null then
    p := sign_pass_for(l, p_pass);
    if p.pass_hash is not null then
      perform set_config('app.attachment_space', 'on', true);
      -- The very bytes that were sent for signature, or none.
      select encode(b.bytes, 'base64') into answer from sign_envelopes e join attachment_blobs b on b.attachment_id = e.attachment_id and b.company_id = e.company_id
       where e.id = l.envelope_id and sha256(b.bytes) = e.document_sha256;
      perform set_config('app.attachment_space', '', true);
      if answer is not null and p.shown_at is null then
        update sign_passes set shown_at = clock_timestamp() where pass_hash = p.pass_hash;
        perform sign_event(l.envelope_id, l.signer_id, 'document_sent', null, p_ip, p_agent, null);
      end if;
    end if;
  end if;
  perform sign_leave();
  return answer;
end $$;

/** Sign. Answers `signed`, or nothing. What may be signed, by whom and when, is the triggers' on sign_signers to say. */
create or replace function public_sign(p_hash bytea, p_pass bytea, p_given jsonb, p_viewer uuid, p_ip inet, p_agent text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  l sign_links%rowtype;
  p sign_passes%rowtype;
  answer jsonb;
begin
  l := sign_enter(p_hash);
  if l.id is not null and not sign_inside(l, p_viewer) then
    p := sign_pass_for(l, p_pass);
    if p.pass_hash is not null and p.shown_at is not null then
      update sign_passes set spent_at = now() where pass_hash = p.pass_hash;
      update sign_signers set status = 'signed', decided_at = clock_timestamp(), signature_kind = p_given ->> 'kind',
             signature_text = case when p_given ->> 'kind' = 'typed' then p_given ->> 'text' end, signature_strokes = case when p_given ->> 'kind' = 'drawn' then p_given -> 'strokes' end,
             authorised = (p_given ->> 'authorised')::boolean, consent_version = (p_given ->> 'consentVersion')::int, seen_sha256 = decode(p_given ->> 'sha256', 'hex'), ip = p_ip, user_agent = p_agent
       where id = l.signer_id;
      perform sign_event(l.envelope_id, l.signer_id, 'signed', null, p_ip, p_agent, null);
      insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values (l.company_id, null, 'signing.signed', 'sign_envelope', l.envelope_id::text, jsonb_build_object('via', 'signing link'));
      if not exists (select 1 from sign_signers s where s.envelope_id = l.envelope_id and s.status <> 'signed') then
        perform sign_event(l.envelope_id, null, 'all_signed', null, null, null, null);
        perform sign_freeze(l.envelope_id);
        perform sign_tell(l.envelope_id, 'signing_all_signed', true);
      end if;
      answer := jsonb_build_object('result', 'signed', 'companyId', l.company_id);
    end if;
  end if;
  perform sign_leave();
  return answer;
end $$;

/** Decline, with a reason. It ends the document for everyone. */
create or replace function public_sign_decline(p_hash bytea, p_pass bytea, p_reason text, p_viewer uuid, p_ip inet, p_agent text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  l sign_links%rowtype;
  p sign_passes%rowtype;
  answer jsonb;
begin
  l := sign_enter(p_hash);
  if l.id is not null and not sign_inside(l, p_viewer) then
    p := sign_pass_for(l, p_pass);
    if p.pass_hash is not null and p.shown_at is not null then
      update sign_passes set spent_at = now() where pass_hash = p.pass_hash;
      update sign_signers set status = 'declined', decided_at = clock_timestamp(), decline_reason = p_reason, ip = p_ip, user_agent = p_agent where id = l.signer_id;
      perform sign_event(l.envelope_id, l.signer_id, 'declined', null, p_ip, p_agent, null);
      update sign_envelopes set status = 'declined', ended_at = clock_timestamp() where id = l.envelope_id;
      insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values (l.company_id, null, 'signing.declined', 'sign_envelope', l.envelope_id::text, jsonb_build_object('via', 'signing link'));
      perform sign_tell(l.envelope_id, 'signing_declined', false);
      answer := jsonb_build_object('result', 'declined', 'companyId', l.company_id);
    end if;
  end if;
  perform sign_leave();
  return answer;
end $$;
revoke all on function public_sign_open(bytea, uuid), public_sign_ask(bytea, bytea, boolean, uuid, inet, text), public_sign_check(bytea, bytea, bytea, uuid, inet, text), public_sign_page(bytea, bytea),
  public_sign_file(bytea, bytea, inet, text), public_sign(bytea, bytea, jsonb, uuid, inet, text), public_sign_decline(bytea, bytea, text, uuid, inet, text) from public;
grant execute on function public_sign_open(bytea, uuid), public_sign_ask(bytea, bytea, boolean, uuid, inet, text), public_sign_check(bytea, bytea, bytea, uuid, inet, text), public_sign_page(bytea, bytea),
  public_sign_file(bytea, bytea, inet, text), public_sign(bytea, bytea, jsonb, uuid, inet, text), public_sign_decline(bytea, bytea, text, uuid, inet, text) to axyon_public;

commit;
