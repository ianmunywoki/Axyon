-- The client portal, part 1 (PT-1; design section 6 of waves 2 and 3, the plan and Fable's
-- reading of it; docs/DECISIONS.md, 25 Dec 2026, "The client portal").
--
-- The people at a client who may sign in, what each may see, their links and sessions; the guards that hold
-- them, and what staff and the worker do with them. No function for a client yet, so no way in.
--
-- THE TWO ROLES:
--   * axyon_portal: what a client signed in to the portal acts as. It holds no right on any table,
--     ever. It may call the portal's functions, and there are none yet.
--   * axyon_portal_reader: owns those functions, so they run with ITS rights: named columns of named
--     tables, under row-level security. Not with the schema owner's, which pass every guard, read every
--     column, and use every policy written for the owner. (The approved design had them run as the owner,
--     held by a policy on every table: rows were held, columns were not.)
--
-- A new table or column is therefore closed to clients until somebody grants it. The test
-- portal-reads-register.test.ts fails until somebody has also written down why.
--
-- HOW A LATER MIGRATION CREATES ONE OF THE PORTAL'S FUNCTIONS. Only this way:
--   select set_config('axyon.back_to', current_user, true);
--   grant create on schema public to axyon_portal_reader;
--   set local role axyon_portal_reader;
--     create function portal_x(...) ... security definer set search_path = public, pg_temp ...;
--     revoke all on function portal_x(...) from public;
--     grant execute on function portal_x(...) to axyon_portal;
--   do $$ begin execute format('set local role %I', current_setting('axyon.back_to')); end $$;
--   revoke create on schema public from axyon_portal_reader;
-- The revoke stands INSIDE the reader's role: said by the schema's owner it only warns, and everybody
-- keeps the right to call the function.
--
-- WHAT THE NAMES MEAN (checked by the test, and by the API each time it starts):
--   * every function whose name begins with portal_ belongs to axyon_portal_reader, and it owns nothing else;
--   * the ones with their owner's rights (security definer) are exactly those axyon_portal may call;
--   * the others run with the caller's rights and are for the reader's own use, in its functions and policies;
--   * a function the reader calls that runs with the schema owner's rights begins with for_portal_.
--
--   * a function for staff, the worker or a trigger begins with neither.
-- The source of a function the reader owns holds none of the words that build or change SQL, not even in
-- a comment (portal-checks.ts lists them): the reader owns its functions, so it could open them.
--
-- WHAT OPENS A ROW is the hash of a live random token, in one of these settings, and never an id:
--   app.portal_session   the session the client is in
--   app.portal_token     a link; or app.portal_browser WITH app.portal_code, the code from the same email
--   app.portal_new       the session being made now: it opens nothing until its row has been let in
--
-- Forward-safe: new tables; new columns that may be empty; one trigger on client_contacts that acts only
-- where somebody has access. Nobody's rights change, but for five trigger functions that everybody could
-- call by name and nobody needs to. A trigger runs whoever may call its function.
-- Rollback: revert the code. The older API refuses to start while its login can reach a role it doesn't
-- know or the schema has a second owner: run deploy/postgres/portal-off.sql first (docs/DEPLOY.md).

begin;

do $$
declare
  missing text[] := array(select r from unnest(array['axyon_portal', 'axyon_portal_reader']) as r where not exists (select 1 from pg_roles where rolname = r));
  r text;
begin
  foreach r in array missing loop
    begin
      execute format('create role %I nologin', r);
    exception when insufficient_privilege then
      raise exception 'Role % does not exist, and the migration owner may not create it. Run deploy/postgres/bootstrap.sql again (it adds the client portal''s roles), then migrate.', r
        using errcode = '42501';
    end;
  end loop;
  -- The portal's functions are created as the reader, so whoever migrates must be able to become it.
  if not pg_has_role(current_user, 'axyon_portal_reader', 'MEMBER') then
    raise exception 'The migration owner % is not a member of axyon_portal_reader, which must own the client portal''s functions. Run deploy/postgres/bootstrap.sql again, then migrate.', current_user
      using errcode = '42501';
  end if;
  -- And must not hold its rights without doing so: the reader's policies would bind the schema owner's own
  -- functions, which would then find no client and no company.
  if not (select rolsuper from pg_roles where rolname = current_user) and pg_has_role(current_user, 'axyon_portal_reader', 'USAGE') then
    raise exception 'The migration owner % inherits axyon_portal_reader. Run deploy/postgres/bootstrap.sql again (it grants it without inheriting), then migrate.', current_user
      using errcode = '42501';
  end if;
end $$;

grant usage on schema public to axyon_portal, axyon_portal_reader;

-- Functions that run with their owner's rights and that everybody could call. All five are for a
-- trigger, so a call by name was refused already; from here on a definer function open to everybody is
-- open to outsiders too, so there is none.
revoke execute on function check_period_open(), hold_mail_when_off(), refuse_company_beside_private(), sync_employee_name(), tell_owner_of_mail() from public;

-- ======================================================================= the tables

-- One switch a company, and which sections. Money alone starts on, so that turning the portal on never
-- shows a project's name or an old file nobody thought of.
create table portal_settings (
  company_id          uuid primary key references companies(id),
  is_on               boolean not null default false,
  money               boolean not null default true,
  projects            boolean not null default false,
  documents           boolean not null default false,
  help                boolean not null default false,
  -- For PT-3, once paying works inside. No page sets it.
  links_need_sign_in  boolean not null default false,
  updated_by          uuid references users(id),
  updated_at          timestamptz not null default now()
);

-- Somebody at a client who signs in. Never a member. The address is who they are here, and never changes.
create table portal_users (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references companies(id),
  email            text not null check (length(email) <= 200 and email = lower(email) and email !~ '[[:cntrl:]]'
                                        and email ~ '^[^[:space:]@,;<>"]+@[^[:space:]@,;<>"]+\.[^[:space:]@,;<>"]+$'),
  name             text not null check (length(btrim(name)) between 1 and 120 and name !~ '[[:cntrl:]]' and not has_hidden_characters(name)),
  status           text not null default 'invited' check (status in ('invited', 'active', 'disabled')),
  -- Several people read this mailbox: the log can only say the address.
  is_shared        boolean not null default false,
  invited_by       uuid not null references users(id),
  created_at       timestamptz not null default now(),
  last_sign_in_at  timestamptz,
  disabled_by      uuid references users(id),
  disabled_at      timestamptz,
  unique (id, company_id),
  unique (company_id, email),
  check ((status = 'disabled') = (disabled_at is not null))
);

-- One person's right to see one client, as one of its contacts. Switched off once, never on again.
create table portal_access (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  portal_user_id  uuid not null,
  client_id       uuid not null,
  contact_id      uuid not null,
  sees_money      boolean not null default false,
  sees_projects   boolean not null default false,
  sees_documents  boolean not null default false,
  -- For PT-3. No role may set these yet.
  sees_requests   text not null default 'own' check (sees_requests in ('own', 'all')),
  can_accept      boolean not null default false,
  can_sign        boolean not null default false,
  can_pay         boolean not null default false,
  granted_by      uuid not null references users(id),
  granted_at      timestamptz not null default now(),
  first_used_at   timestamptz,
  last_used_at    timestamptz,
  revoked_at      timestamptz,
  revoked_by      uuid references users(id),
  revoked_why     text check (revoked_why in ('switched_off', 'address_changed', 'contact_archived', 'person_disabled')),
  unique (id, company_id),
  unique (id, portal_user_id, client_id, company_id),
  foreign key (portal_user_id, company_id) references portal_users (id, company_id),
  foreign key (contact_id, client_id, company_id) references client_contacts (id, client_id, company_id),
  check ((revoked_at is null) = (revoked_why is null)),
  check ((first_used_at is null) = (last_used_at is null))
);
create unique index portal_access_one_a_client on portal_access (company_id, portal_user_id, client_id) where revoked_at is null;
create unique index portal_access_one_a_contact on portal_access (company_id, contact_id) where revoked_at is null;
create index portal_access_client on portal_access (company_id, client_id);

-- A link that lets its holder in, once. Only its hash is kept. A sign-in link belongs to the browser that
-- asked; an invitation to the mailbox it goes to; a copied one to whoever staff hand it to.
create table portal_sign_in_tokens (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  kind            text not null check (kind in ('sign_in', 'invite', 'copied')),
  token_hash      bytea not null unique check (octet_length(token_hash) = 32),
  portal_user_id  uuid not null,
  access_id       uuid,
  browser_hash    bytea check (octet_length(browser_hash) = 32),
  code_mac        bytea check (octet_length(code_mac) = 32),
  tries           int not null default 0 check (tries between 0 and 5),
  made_by         uuid references users(id),
  -- The request it answers, by its id alone: requests are removed after a day.
  ask_id          uuid,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  used_at         timestamptz,
  called_off_at   timestamptz,
  foreign key (portal_user_id, company_id) references portal_users (id, company_id),
  foreign key (access_id, company_id) references portal_access (id, company_id),
  check ((kind = 'sign_in') = (access_id is null)),
  check ((kind = 'sign_in') = (browser_hash is not null)),
  check ((kind = 'sign_in') = (made_by is null)),
  check ((kind = 'sign_in') = (ask_id is not null)),
  check (kind = 'sign_in' or code_mac is null),
  check (expires_at <= created_at + case kind when 'sign_in' then interval '15 minutes' when 'copied' then interval '24 hours' else interval '72 hours' end)
);
create index portal_sign_in_tokens_person on portal_sign_in_tokens (portal_user_id) where used_at is null and called_off_at is null;
create index portal_sign_in_tokens_browser on portal_sign_in_tokens (company_id, browser_hash) where used_at is null and called_off_at is null;
create index portal_sign_in_tokens_access on portal_sign_in_tokens (access_id, created_at) where access_id is not null;

create table portal_sessions (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  token_hash      bytea not null unique check (octet_length(token_hash) = 32),
  portal_user_id  uuid not null,
  -- The client chosen. Both empty until then.
  access_id       uuid,
  client_id       uuid,
  -- By its id alone: a browser is forgotten 90 days after its last use.
  browser_id      uuid,
  proven_by       text not null check (proven_by in ('link', 'code', 'invite', 'copied')),
  proved_at       timestamptz not null default now(),
  created_at      timestamptz not null default now(),
  last_seen_at    timestamptz not null default now(),
  expires_at      timestamptz not null,
  step_up_at      timestamptz,
  revoked_at      timestamptz,
  revoked_why     text check (revoked_why in ('signed_out', 'signed_out_elsewhere', 'switched_client', 'too_many', 'access_off', 'person_disabled')),
  -- Evidence, emptied after 90 days.
  ip              text check (length(ip) <= 45),
  user_agent      text check (length(user_agent) <= 300 and user_agent !~ '[[:cntrl:]]'),
  unique (id, company_id),
  foreign key (portal_user_id, company_id) references portal_users (id, company_id),
  foreign key (access_id, portal_user_id, client_id, company_id) references portal_access (id, portal_user_id, client_id, company_id),
  check ((access_id is null) = (client_id is null)),
  check ((revoked_at is null) = (revoked_why is null)),
  check (expires_at <= proved_at + interval '8 hours')
);
create index portal_sessions_person on portal_sessions (portal_user_id) where revoked_at is null;
create index portal_sessions_access on portal_sessions (access_id) where revoked_at is null;

-- A code for one act (PT-3). Nothing makes one yet.
create table portal_codes (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  session_id  uuid not null,
  purpose     text not null check (purpose in ('accept', 'sign', 'pay')),
  code_mac    bytea not null check (octet_length(code_mac) = 32),
  tries       int not null default 0 check (tries between 0 and 5),
  asked_at    timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '10 minutes',
  used_at     timestamptz,
  foreign key (session_id, company_id) references portal_sessions (id, company_id),
  check (expires_at <= asked_at + interval '10 minutes')
);
create index portal_codes_session on portal_codes (session_id);

-- Somebody typed an address on the front page. Written without asking whether anybody has it. The address
-- is emptied as soon as the request is dealt with.
create table portal_asks (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references companies(id),
  address        text check (length(address) between 3 and 200 and address = lower(address) and address !~ '[[:cntrl:]]'),
  address_mac    bytea not null check (octet_length(address_mac) = 32),
  network_mac    bytea check (octet_length(network_mac) = 32),
  browser_hash   bytea not null check (octet_length(browser_hash) = 32),
  -- This browser has signed in with this address before.
  known          boolean not null default false,
  created_at     timestamptz not null default now(),
  claimed_until  timestamptz,
  handled_at     timestamptz,
  outcome        text check (outcome in ('sent', 'nobody', 'own_people', 'held', 'late')),
  check ((handled_at is null) = (outcome is null)),
  check ((handled_at is null) = (address is not null))
);
create index portal_asks_waiting on portal_asks (company_id, created_at) where handled_at is null;
create index portal_asks_address on portal_asks (company_id, address_mac, created_at);
create index portal_asks_network on portal_asks (company_id, network_mac, created_at);

-- A browser somebody has signed in from, so that a stranger's tries never use up that person's own.
create table portal_browsers (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  portal_user_id  uuid not null,
  browser_hash    bytea not null check (octet_length(browser_hash) = 32),
  address_mac     bytea not null check (octet_length(address_mac) = 32),
  first_used_at   timestamptz not null default now(),
  last_used_at    timestamptz not null default now(),
  foreign key (portal_user_id, company_id) references portal_users (id, company_id),
  unique (company_id, portal_user_id, browser_hash)
);

-- Who did it, when it was somebody at a client. Written by the portal's own function (step 3) and by no role.
alter table audit_log
  add column portal_user_id uuid,
  add foreign key (portal_user_id, company_id) references portal_users (id, company_id),
  add check (portal_user_id is null or actor_id is null);
-- The keys that earlier parts left for this one.
alter table tickets add foreign key (created_by_portal_user, company_id) references portal_users (id, company_id);
alter table ticket_messages add foreign key (author_portal_user_id, company_id) references portal_users (id, company_id);
alter table file_opens add foreign key (portal_user_id, company_id) references portal_users (id, company_id);

-- Who gave a contact the address it has now, and when. Signing (DOC-3) keeps the same two; whichever comes
-- second finds them there. Empty for the addresses already there: nobody kept it.
alter table client_contacts
  add column if not exists email_set_by uuid references users(id),
  add column if not exists email_set_at timestamptz;
create or replace function note_contact_address() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' or new.email is distinct from old.email then
    new.email_set_by := case when new.email is not null then app_user_id() end;
    new.email_set_at := case when new.email is not null then now() end;
  else
    new.email_set_by := old.email_set_by;
    new.email_set_at := old.email_set_at;
  end if;
  return new;
end $$;
drop trigger if exists client_contacts_2_address on client_contacts;
create trigger client_contacts_2_address before insert or update on client_contacts for each row execute function note_contact_address();

-- ==================================================================== what never changes, whoever writes

do $$
declare
  t text;
begin
  foreach t in array array['portal_settings', 'portal_users', 'portal_access', 'portal_sign_in_tokens', 'portal_sessions', 'portal_codes', 'portal_asks', 'portal_browsers'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
    -- For the functions below that run with their owner's rights, and only while one of them runs (0031).
    execute format('create policy portal_work on %I for all to current_user using (current_setting(''app.portal_work'', true) = ''on'') with check (current_setting(''app.portal_work'', true) = ''on'')', t);
  end loop;
  -- Four are swept after a time (client_portal_sweep). The people, their access and their sessions stay.
  foreach t in array array['portal_settings', 'portal_users', 'portal_access', 'portal_sessions'] loop
    execute format('create trigger %I before delete on %I for each row execute function forbid_change()', t || '_no_delete', t);
  end loop;
end $$;

/** A person keeps their address, and who let them in. */
create function keep_client_person() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if (new.id, new.company_id, new.email, new.invited_by, new.created_at) is distinct from (old.id, old.company_id, old.email, old.invited_by, old.created_at) then
    raise exception 'A client''s person keeps the address they were let in with' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger portal_users_keep before update on portal_users for each row execute function keep_client_person();

/** Access stays one person's to one client. Switched off, it stays so. */
create function keep_client_access() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if (new.id, new.company_id, new.portal_user_id, new.client_id, new.contact_id, new.granted_by, new.granted_at)
     is distinct from (old.id, old.company_id, old.portal_user_id, old.client_id, old.contact_id, old.granted_by, old.granted_at) then
    raise exception 'Access is one person''s, to one client, from whoever gave it' using errcode = '42501';
  end if;
  if old.revoked_at is not null then
    raise exception 'Access that was switched off stays off: invite them again' using errcode = '42501';
  end if;
  if old.first_used_at is not null and new.first_used_at is distinct from old.first_used_at then
    raise exception 'Access was first used once' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger portal_access_keep before update on portal_access for each row execute function keep_client_access();

/** A session keeps who it is for, how that was proved and when it ends. It ends once. Times are the database's. */
create function keep_client_session() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.revoked_at is not null or new.step_up_at is not null or new.proved_at > now() then
      raise exception 'A new session has not ended' using errcode = '42501';
    end if;
    new.created_at := now();
    new.last_seen_at := now();
    return new;
  end if;
  if (new.id, new.company_id, new.token_hash, new.portal_user_id, new.access_id, new.client_id, new.browser_id, new.proven_by, new.proved_at, new.created_at, new.expires_at)
     is distinct from (old.id, old.company_id, old.token_hash, old.portal_user_id, old.access_id, old.client_id, old.browser_id, old.proven_by, old.proved_at, old.created_at, old.expires_at)
     or (new.ip is distinct from old.ip and new.ip is not null) or (new.user_agent is distinct from old.user_agent and new.user_agent is not null) then
    raise exception 'A session keeps who it is for, how that was proved, and when it ends' using errcode = '42501';
  end if;
  if old.revoked_at is not null and (new.revoked_at, new.revoked_why, new.last_seen_at, new.step_up_at) is distinct from (old.revoked_at, old.revoked_why, old.last_seen_at, old.step_up_at) then
    raise exception 'A session that ended stays ended' using errcode = '42501';
  end if;
  if new.revoked_at is distinct from old.revoked_at then new.revoked_at := now(); end if;
  if new.last_seen_at is distinct from old.last_seen_at then new.last_seen_at := now(); end if;
  if new.step_up_at is distinct from old.step_up_at then new.step_up_at := now(); end if;
  return new;
end $$;
create trigger portal_sessions_keep before insert or update on portal_sessions for each row execute function keep_client_session();

/** A link or a code stays as it was made. It is spent once, and called off once. */
create function keep_client_token() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if (to_jsonb(new) - '{used_at,called_off_at,tries}'::text[]) is distinct from (to_jsonb(old) - '{used_at,called_off_at,tries}'::text[]) then
    raise exception 'A link or a code stays as it was made' using errcode = '42501';
  end if;
  if (old.used_at is not null and new.used_at is distinct from old.used_at)
     or (to_jsonb(old) ->> 'called_off_at' is not null and to_jsonb(new) is distinct from to_jsonb(old)) then
    raise exception 'A link or a code is used once' using errcode = '42501';
  end if;
  if new.used_at is distinct from old.used_at then new.used_at := now(); end if;
  return new;
end $$;
create trigger portal_sign_in_tokens_keep before update on portal_sign_in_tokens for each row execute function keep_client_token();
create trigger portal_codes_keep before update on portal_codes for each row execute function keep_client_token();

/** A wrong try adds one, whatever the statement says: it can read nothing, so it can't add to what it can't see. */
create function count_client_try() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.tries := old.tries + 1;
  return new;
end $$;
create trigger portal_sign_in_tokens_tries before update of tries on portal_sign_in_tokens for each row execute function count_client_try();
create trigger portal_codes_tries before update of tries on portal_codes for each row execute function count_client_try();

/** A browser is remembered for one person, and last used now. */
create function keep_client_browser() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    new.first_used_at := now();
  elsif (to_jsonb(new) - 'last_used_at') is distinct from (to_jsonb(old) - 'last_used_at') then
    raise exception 'A browser is remembered for one person' using errcode = '42501';
  end if;
  new.last_used_at := now();
  return new;
end $$;
create trigger portal_browsers_keep before insert or update on portal_browsers for each row execute function keep_client_browser();

/** Only the portal's own function names somebody at a client in the audit log. */
create function guard_audit_client() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not journal_writer_is_admin() then
    raise exception 'The audit log keeps who did what: a client''s act is written by the portal alone' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger audit_log_client before insert on audit_log for each row when (new.portal_user_id is not null) execute function guard_audit_client();

-- =================================================================== who on the staff may do what

/** Whether an address is the mailbox of somebody who works here, "+tag" or not. For the guard below alone. */
create function works_here(p_address text) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if pg_trigger_depth() = 0 then
    raise exception 'Only the client portal''s guards ask this' using errcode = '42501';
  end if;
  return exists (select 1 from memberships m join users u on u.id = m.user_id
                  where m.company_id = app_company_id() and m.status = 'active' and mail_person(u.email) = mail_person(p_address));
end $$;
revoke all on function works_here(text) from public;
grant execute on function works_here(text) to axyon_app;

/** Turning the portal on, and which sections: portal:admin. */
create function guard_client_portal() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if app_user_id() is null or app_can('portal', 'admin') is not true then
    raise exception 'Your role does not allow changing the client portal' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new.company_id <> old.company_id then
    raise exception 'These settings stay with their company' using errcode = '42501';
  end if;
  new.updated_by := app_user_id();
  new.updated_at := now();
  return new;
end $$;
create trigger portal_settings_guard before insert or update on portal_settings for each row execute function guard_client_portal();

/**
 * Letting somebody in: portal:edit, as oneself, a live contact's address as it is now, and never the mailbox
 * of somebody who works here. Staff disable a person and may let them be invited again. Only the person's own
 * first sign-in makes them active.
 */
create function guard_client_person() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if current_user = 'axyon_portal_reader' then
    if tg_op <> 'UPDATE' or (to_jsonb(new) - '{status,last_sign_in_at}'::text[]) is distinct from (to_jsonb(old) - '{status,last_sign_in_at}'::text[])
       or old.status = 'disabled' or not (new.status = old.status or (old.status = 'invited' and new.status = 'active')) then
      raise exception 'A client''s person signs in, and changes nothing else' using errcode = '42501';
    end if;
    if new.last_sign_in_at is distinct from old.last_sign_in_at then new.last_sign_in_at := now(); end if;
    return new;
  end if;
  if app_user_id() is null or app_can('portal', 'edit') is not true then
    raise exception 'Your role does not allow letting clients in' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if new.company_id is distinct from app_company_id() or new.status <> 'invited' or new.last_sign_in_at is not null then
      raise exception 'A new person at a client is invited' using errcode = '42501';
    end if;
    if not exists (select 1 from client_contacts k join clients c on c.id = k.client_id and c.company_id = k.company_id
                    where k.company_id = new.company_id and k.email = new.email and k.archived_at is null and c.archived_at is null) then
      raise exception 'Only a contact of a client can be let in, at the address on file' using errcode = '42501';
    end if;
    if works_here(new.email) then
      raise exception 'This address belongs to somebody who works here' using errcode = '42501';
    end if;
    new.invited_by := app_user_id();
    new.created_at := now();
    return new;
  end if;
  if new.last_sign_in_at is distinct from old.last_sign_in_at then
    raise exception 'When somebody signed in is the portal''s to say' using errcode = '42501';
  end if;
  if new.status is distinct from old.status then
    if new.status = 'disabled' then
      new.disabled_by := app_user_id();
      new.disabled_at := now();
    elsif old.status = 'disabled' and new.status = 'invited' then
      new.disabled_by := null;
      new.disabled_at := null;
    else
      raise exception 'A person becomes active by signing in' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;
create trigger portal_users_guard before insert or update on portal_users for each row execute function guard_client_person();

/**
 * What a person sees of one client: portal:edit, as oneself. Nobody shows a client what they can't see
 * themselves. Whoever isn't the owner can't let in an address they gave the contact themselves in the last
 * seven days: that is how somebody inside would become the client.
 */
create function guard_client_access() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  who record;
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if current_user = 'axyon_portal_reader' then
    if tg_op <> 'UPDATE' or (to_jsonb(new) - '{first_used_at,last_used_at}'::text[]) is distinct from (to_jsonb(old) - '{first_used_at,last_used_at}'::text[]) then
      raise exception 'Access is used by the person, and changed by staff' using errcode = '42501';
    end if;
    new.first_used_at := coalesce(old.first_used_at, now());
    new.last_used_at := now();
    return new;
  end if;
  if app_user_id() is null or app_can('portal', 'edit') is not true then
    raise exception 'Your role does not allow letting clients in' using errcode = '42501';
  end if;
  if (new.sees_money and (tg_op = 'INSERT' or not old.sees_money) and app_can('invoices', 'view') is not true)
     or (new.sees_projects and (tg_op = 'INSERT' or not old.sees_projects) and app_can('projects', 'view') is not true)
     or (new.sees_documents and (tg_op = 'INSERT' or not old.sees_documents) and app_can('documents', 'view') is not true) then
    raise exception 'Nobody shows a client what their own role does not see' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if new.company_id is distinct from app_company_id() or new.revoked_at is not null or new.first_used_at is not null
       or new.can_accept or new.can_sign or new.can_pay or new.sees_requests <> 'own' then
      raise exception 'New access is on, unused, and to look only' using errcode = '42501';
    end if;
    select k.email_set_by, k.email_set_at into who
      from portal_users u
      join client_contacts k on k.id = new.contact_id and k.client_id = new.client_id and k.company_id = u.company_id and k.email = u.email and k.archived_at is null
      join clients c on c.id = k.client_id and c.company_id = k.company_id and c.archived_at is null
     where u.id = new.portal_user_id and u.company_id = new.company_id and u.status <> 'disabled';
    if not found then
      raise exception 'Access is for a contact of this client, at the address on file' using errcode = '42501';
    end if;
    if who.email_set_by = app_user_id() and who.email_set_at > now() - interval '7 days' and not app_is_company_owner() then
      raise exception 'You gave this contact its address in the last 7 days, so somebody else lets them in' using errcode = '42501';
    end if;
    new.granted_by := app_user_id();
    new.granted_at := now();
    return new;
  end if;
  if (to_jsonb(new) - '{sees_money,sees_projects,sees_documents,revoked_at}'::text[]) is distinct from (to_jsonb(old) - '{sees_money,sees_projects,sees_documents,revoked_at}'::text[]) then
    raise exception 'Staff choose what a client sees, or switch access off' using errcode = '42501';
  end if;
  if new.revoked_at is not null then
    new.revoked_at := now();
    new.revoked_by := app_user_id();
    new.revoked_why := 'switched_off';
  end if;
  return new;
end $$;
create trigger portal_access_guard before insert or update on portal_access for each row execute function guard_client_access();

-- ==================================================================== switching off, at once
--
-- Both tables here are ones the portal's functions may change, so these two triggers could run with the
-- schema owner's rights on a row a client's request wrote. They are listed in portal-checks.ts
-- (PORTAL_FUNCTIONS.triggers), and each acts on that row's own person and company, never on a setting.

/** Access switched off: its sessions end and its waiting links die in the same transaction. */
create function end_shut_access() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.portal_work', true), '');
begin
  perform set_config('app.portal_work', 'on', true);
  update portal_sessions set revoked_at = now(), revoked_why = 'access_off' where access_id = new.id and company_id = new.company_id and revoked_at is null;
  -- A sign-in link is the person's, not the access's: it dies with the last one.
  update portal_sign_in_tokens t set called_off_at = now()
   where t.portal_user_id = new.portal_user_id and t.company_id = new.company_id and t.used_at is null and t.called_off_at is null
     and (t.access_id = new.id
          or (t.access_id is null and not exists (select 1 from portal_access a where a.portal_user_id = new.portal_user_id and a.company_id = new.company_id and a.revoked_at is null)));
  perform set_config('app.portal_work', kept, true);
  return null;
end $$;
revoke all on function end_shut_access() from public;
create trigger portal_access_off after update on portal_access for each row
  when (old.revoked_at is null and new.revoked_at is not null) execute function end_shut_access();

/** A person disabled: every access off, every session ended, every link dead. */
create function end_disabled_person() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.portal_work', true), '');
begin
  perform set_config('app.portal_work', 'on', true);
  update portal_sessions set revoked_at = now(), revoked_why = 'person_disabled' where portal_user_id = new.id and company_id = new.company_id and revoked_at is null;
  update portal_sign_in_tokens set called_off_at = now() where portal_user_id = new.id and company_id = new.company_id and used_at is null and called_off_at is null;
  update portal_access set revoked_at = now(), revoked_by = new.disabled_by, revoked_why = 'person_disabled' where portal_user_id = new.id and company_id = new.company_id and revoked_at is null;
  perform set_config('app.portal_work', kept, true);
  return null;
end $$;
revoke all on function end_disabled_person() from public;
create trigger portal_users_disabled after update on portal_users for each row
  when (old.status <> 'disabled' and new.status = 'disabled') execute function end_disabled_person();

-- Told to the OLD address when a contact with access is changed or archived. No link in it.
alter table message_kinds no force row level security;
insert into message_kinds (kind, secret, life) values ('portal_closed', 'never', '48 hours');
alter table message_kinds force row level security;
/** Axyon itself writes this one, by the trigger below. No person queues it, the owner included. */
create function guard_closed_mail() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not is_schema_admin() then
    raise exception 'Axyon itself tells a client that their access has ended' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger outbound_messages_closed before insert on outbound_messages for each row
  when (new.kind = 'portal_closed') execute function guard_closed_mail();

/**
 * A contact's address changed, or the contact archived: their access is off. It never moves to the new
 * address, and changing it back doesn't bring it back. With the schema owner's rights, because
 * clients:edit is enough to change a contact. The person hears of it at the address they had; the message is
 * in nobody's name, so whoever made the change can't call it off.
 */
create function shut_access_of_contact() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  work text := coalesce(current_setting('app.portal_work', true), '');
  mail text := coalesce(current_setting('app.mail', true), '');
  company text := coalesce(current_setting('app.company_id', true), '');
  why text := case when new.archived_at is not null then 'contact_archived' else 'address_changed' end;
  a record;
  held text;
begin
  perform set_config('app.portal_work', 'on', true);
  if exists (select 1 from portal_access x where x.contact_id = new.id and x.company_id = new.company_id and x.revoked_at is null) then
    perform set_config('app.company_id', new.company_id::text, true);
    perform set_config('app.mail', 'on', true);
    for a in
      select x.id, x.client_id, u.email, u.name, desk_mail_line(c.name) as client, desk_mail_line(coalesce(o.trading_name, o.legal_name)) as company, desk_mail_line(o.email) as reply
        from portal_access x join portal_users u on u.id = x.portal_user_id join clients c on c.id = x.client_id join companies o on o.id = x.company_id
       where x.contact_id = new.id and x.company_id = new.company_id and x.revoked_at is null order by x.id for update of x
    loop
      update portal_access set revoked_at = now(), revoked_by = app_user_id(), revoked_why = why where id = a.id;
      insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
      values (new.company_id, app_user_id(), 'portal.access_ended', 'portal_access', a.id::text, jsonb_build_object('why', why, 'clientId', a.client_id));
      if mail_address_ok(a.email) then
        held := mail_admit('portal_closed', a.email);
        insert into outbound_messages (company_id, kind, to_address, to_name, subject, body_text, related_type, related_id, status, held_reason, queued_at, send_before)
        values (new.company_id, 'portal_closed', a.email, desk_mail_line(a.name), left('Your access to ' || a.company || '’s client portal has ended', 200),
                'Your access to ' || a.company || '’s client portal for ' || a.client || ' has ended, because '
                  || case why when 'address_changed' then 'the email address on file was changed' else 'you are no longer on file as a contact' end || '.'
                  || E'\n\nNot expected? Contact ' || coalesce(nullif(a.reply, ''), a.company) || E'.\n\n' || a.company || E'\nSent with Axyon',
                'portal_access', a.id, case when held is null then 'queued' else 'held' end, held, case when held is null then now() end,
                case when held is null then now() + (select k.life from message_kinds k where k.kind = 'portal_closed') end);
      end if;
    end loop;
    perform set_config('app.mail', mail, true);
    perform set_config('app.company_id', company, true);
  end if;
  perform set_config('app.portal_work', work, true);
  return null;
end $$;
revoke all on function shut_access_of_contact() from public;
create trigger client_contacts_portal after update on client_contacts for each row
  when (new.email is distinct from old.email or (old.archived_at is null and new.archived_at is not null)) execute function shut_access_of_contact();

-- ========================================================================= what staff do

/**
 * Keep the hash of an invitation's link: portal:edit, for access that still holds. `copied` is one that
 * staff hand over themselves, before the person's first sign-in and never after, so nobody walks in as a
 * client who is already there. Five an hour for one access and sixty a day for the company. The one before
 * it stops working. The link itself never reaches the database.
 */
create function make_portal_invitation(p_access uuid, p_kind text, p_hash bytea) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.portal_work', true), '');
  a record;
  made uuid;
begin
  if app_company_id() is null or app_user_id() is null or app_can('portal', 'edit') is not true then
    raise exception 'Your role does not allow letting clients in' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('invite', 'copied') or p_hash is null or octet_length(p_hash) <> 32 then
    raise exception 'Axyon: not an invitation' using errcode = '22023';
  end if;
  -- Counted under a lock, so two at once can't both be the last.
  perform pg_advisory_xact_lock(hashtextextended('portal invitations ' || app_company_id()::text, 0));
  perform set_config('app.portal_work', 'on', true);
  select x.id, x.portal_user_id, x.client_id, x.first_used_at into a
    from portal_access x join portal_users u on u.id = x.portal_user_id and u.status <> 'disabled'
    join client_contacts k on k.id = x.contact_id and k.company_id = x.company_id and k.archived_at is null and k.email = u.email
    join clients c on c.id = x.client_id and c.company_id = x.company_id and c.archived_at is null
    join portal_settings s on s.company_id = x.company_id and s.is_on
   where x.id = p_access and x.company_id = app_company_id() and x.revoked_at is null for update of x;
  if not found then
    raise exception 'There is no access here to invite to' using errcode = 'P0002';
  end if;
  if p_kind = 'copied' and a.first_used_at is not null then
    raise exception 'They have signed in before: a copied link is for the first time only' using errcode = '42501';
  end if;
  if (select count(*) from portal_sign_in_tokens t where t.access_id = a.id and t.created_at > now() - interval '1 hour') >= 5
     or (select count(*) from portal_sign_in_tokens t where t.company_id = app_company_id() and t.access_id is not null and t.created_at > now() - interval '24 hours') >= 60 then
    raise exception 'Too many invitations for now' using errcode = '54000';
  end if;
  update portal_sign_in_tokens set called_off_at = now() where access_id = a.id and used_at is null and called_off_at is null;
  insert into portal_sign_in_tokens (company_id, kind, token_hash, portal_user_id, access_id, made_by, expires_at)
  values (app_company_id(), p_kind, p_hash, a.portal_user_id, a.id, app_user_id(), now() + case p_kind when 'copied' then interval '24 hours' else interval '72 hours' end)
  returning id into made;
  insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
  values (app_company_id(), app_user_id(), 'portal.invited', 'portal_access', a.id::text, jsonb_build_object('how', p_kind, 'clientId', a.client_id));
  perform set_config('app.portal_work', kept, true);
  return made;
end $$;
revoke all on function make_portal_invitation(uuid, text, bytea) from public;
grant execute on function make_portal_invitation(uuid, text, bytea) to axyon_app;

-- ==================================================================== what the worker does

/** Which companies have a request for a link waiting. Ids only. */
create function client_asks_due() returns setof uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.portal_work', 'on', true);
  return query select x.company_id from portal_asks x where x.handled_at is null and (x.claimed_until is null or x.claimed_until < now())
                group by x.company_id order by min(x.created_at) limit 5000;
  perform set_config('app.portal_work', '', true);
end $$;

/** Who may have a link at this address: somebody not disabled, with access that would open. For the two below, which open the policies it reads through. */
create function client_at_address(p_company uuid, p_address text) returns table (id uuid, email text, name text)
language sql stable set search_path = public, pg_temp as $$
  select u.id, u.email, u.name from portal_users u
   where u.company_id = p_company and u.email = p_address and u.status <> 'disabled'
     and exists (select 1 from portal_access a join client_contacts k on k.id = a.contact_id and k.company_id = a.company_id and k.archived_at is null and k.email = u.email
                   join clients c on c.id = a.client_id and c.company_id = a.company_id and c.archived_at is null
                  where a.portal_user_id = u.id and a.company_id = u.company_id and a.revoked_at is null and coalesce(a.last_used_at, a.granted_at) > now() - interval '180 days')
$$;
revoke all on function client_at_address(uuid, text) from public;

/**
 * Take the current company's next request, for two minutes, and answer who it is for. Requests from nobody
 * who has access, from somebody who works here, or too late are closed on the way, and their address emptied.
 * No row: nothing left. Two workers never take the same one.
 */
create function client_ask_take() returns table (ask_id uuid, to_address text, to_name text, known boolean)
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  a portal_asks%rowtype;
  who record;
  ended text;
begin
  if app_company_id() is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  perform set_config('app.portal_work', 'on', true);
  for i in 1..500 loop
    select * into a from portal_asks x where x.company_id = app_company_id() and x.handled_at is null and (x.claimed_until is null or x.claimed_until < now())
     order by x.created_at, x.id limit 1 for update skip locked;
    exit when not found;
    select * into who from client_at_address(a.company_id, a.address);
    ended := case when a.created_at < now() - interval '15 minutes' or not exists (select 1 from portal_settings s where s.company_id = a.company_id and s.is_on) then 'late'
                  when who.id is null then 'nobody'
                  when exists (select 1 from memberships m join users u on u.id = m.user_id where m.company_id = a.company_id and m.status = 'active' and mail_person(u.email) = mail_person(a.address)) then 'own_people' end;
    if ended is null then
      update portal_asks x set claimed_until = now() + interval '2 minutes' where x.id = a.id;
      perform set_config('app.portal_work', '', true);
      return query select a.id, who.email::text, desk_mail_line(who.name), a.known;
      return;
    end if;
    update portal_asks x set handled_at = now(), outcome = ended, address = null, claimed_until = null where x.id = a.id;
  end loop;
  perform set_config('app.portal_work', '', true);
end $$;

/** Keep the hash of the link that answers a request just taken, and of its code. An earlier one for the same request stops working. */
create function client_ask_keep(p_ask uuid, p_hash bytea, p_code_mac bytea) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  a portal_asks%rowtype;
  who record;
  made uuid;
begin
  if app_company_id() is null or p_hash is null then
    raise exception 'Axyon: no company or link is set' using errcode = '42501';
  end if;
  perform set_config('app.portal_work', 'on', true);
  select * into a from portal_asks x where x.id = p_ask and x.company_id = app_company_id() and x.handled_at is null and x.claimed_until > now() and x.created_at > now() - interval '15 minutes' for update;
  select * into who from client_at_address(a.company_id, a.address);
  if a.id is null or who.id is null then
    raise exception 'This request is not this worker''s, or is over' using errcode = 'P0002';
  end if;
  update portal_sign_in_tokens t set called_off_at = now() where t.ask_id = a.id and t.used_at is null and t.called_off_at is null;
  insert into portal_sign_in_tokens (company_id, kind, token_hash, portal_user_id, browser_hash, code_mac, ask_id, expires_at)
  values (a.company_id, 'sign_in', p_hash, who.id, a.browser_hash, p_code_mac, a.id, a.created_at + interval '15 minutes') returning id into made;
  perform set_config('app.portal_work', '', true);
  return made;
end $$;

/** Close a request just taken, and empty its address. */
create function client_ask_done(p_ask uuid, p_outcome text) returns void
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
begin
  perform set_config('app.portal_work', 'on', true);
  update portal_asks set handled_at = now(), outcome = p_outcome, address = null, claimed_until = null where id = p_ask and company_id = app_company_id() and handled_at is null;
  perform set_config('app.portal_work', '', true);
end $$;

/** Once a day, for every company: remove what is past its use, and empty what was kept as evidence. Answers how many rows. */
create function client_portal_sweep() returns int
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  n int;
  total int := 0;
begin
  perform set_config('app.portal_work', 'on', true);
  delete from portal_asks where created_at < now() - interval '24 hours';
  get diagnostics n = row_count; total := total + n;
  delete from portal_sign_in_tokens where created_at < now() - interval '30 days';
  get diagnostics n = row_count; total := total + n;
  delete from portal_codes where asked_at < now() - interval '30 days';
  get diagnostics n = row_count; total := total + n;
  delete from portal_browsers where last_used_at < now() - interval '90 days';
  get diagnostics n = row_count; total := total + n;
  update portal_sessions set ip = null, user_agent = null where created_at < now() - interval '90 days' and (ip is not null or user_agent is not null);
  get diagnostics n = row_count; total := total + n;
  perform set_config('app.portal_work', '', true);
  return total;
end $$;
revoke all on function client_asks_due(), client_ask_take(), client_ask_keep(uuid, bytea, bytea), client_ask_done(uuid, text), client_portal_sweep() from public;
grant execute on function client_asks_due(), client_ask_take(), client_ask_keep(uuid, bytea, bytea), client_ask_done(uuid, text), client_portal_sweep() to axyon_worker;

-- ================================================================== what the app's role may touch

-- Who has access is personal data: for portal:view, and for whoever may change it.
create policy company_isolation on portal_settings to axyon_app using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy company_isolation on portal_users to axyon_app
  using (company_id = app_company_id() and (app_can('portal', 'view') or app_can('portal', 'edit'))) with check (company_id = app_company_id());
create policy company_isolation on portal_access to axyon_app
  using (company_id = app_company_id() and (app_can('portal', 'view') or app_can('portal', 'edit'))) with check (company_id = app_company_id());
create policy company_isolation on portal_sessions for select to axyon_app
  using (company_id = app_company_id() and (app_can('portal', 'view') or app_can('portal', 'edit')));

grant select on portal_settings, portal_users, portal_access to axyon_app;
grant insert (company_id, is_on, money, projects, documents, help), update (is_on, money, projects, documents, help) on portal_settings to axyon_app;
grant insert (id, company_id, email, name, is_shared), update (name, is_shared, status) on portal_users to axyon_app;
grant insert (id, company_id, portal_user_id, client_id, contact_id, sees_money, sees_projects, sees_documents), update (sees_money, sees_projects, sees_documents, revoked_at) on portal_access to axyon_app;
-- Never the token's hash or the network address.
grant select (id, company_id, portal_user_id, client_id, created_at, last_seen_at, expires_at, revoked_at, proven_by, user_agent) on portal_sessions to axyon_app;

-- ========================================================= the look-ups behind the reader's policies
--
-- With the caller's rights, so the reader's own policies hold inside them too; none is for a client to call.

select set_config('axyon.back_to', current_user, true);
grant create on schema public to axyon_portal_reader;
set local role axyon_portal_reader;

/** The live session whose token's hash is in the setting: the policy on portal_sessions lets no other row be seen. */
create function portal_session(out id uuid, out company_id uuid, out portal_user_id uuid, out access_id uuid, out client_id uuid) returns setof record
language sql stable set search_path = public, pg_temp as $$
  select s.id, s.company_id, s.portal_user_id, s.access_id, s.client_id from portal_sessions s
   where s.token_hash = decode(nullif(current_setting('app.portal_session', true), ''), 'hex') and s.revoked_at is null
$$;
/** Before there is a session: the link in the setting, live or spent in this very transaction; or a live one by the browser's mark AND the code's. */
create function portal_link(out company_id uuid, out portal_user_id uuid, out token_hash bytea, out kind text, out access_id uuid) returns setof record
language sql stable set search_path = public, pg_temp as $$
  select t.company_id, t.portal_user_id, t.token_hash, t.kind, t.access_id from portal_sign_in_tokens t
   where t.token_hash = decode(nullif(current_setting('app.portal_token', true), ''), 'hex')
      or (t.browser_hash = decode(nullif(current_setting('app.portal_browser', true), ''), 'hex') and t.code_mac = decode(nullif(current_setting('app.portal_code', true), ''), 'hex')) limit 1
$$;
/** Whose it is: the session's person, or the link's. */
create function portal_person() returns uuid language sql stable set search_path = public, pg_temp as $$
  select coalesce((select s.portal_user_id from portal_session() s), (select l.portal_user_id from portal_link() l))
$$;
/** The company whose front page is asked for, or whose session it is: only while its portal is on. */
create function portal_site() returns uuid language sql stable set search_path = public, pg_temp as $$ select p.company_id from portal_settings p $$;
/** The session, while everything behind it still holds: asked again by every statement, so switching off holds whatever a trigger missed. */
create function portal_now(out company_id uuid, out portal_user_id uuid, out client_id uuid, out money boolean, out projects boolean, out documents boolean, out help boolean) returns setof record
language sql stable set search_path = public, pg_temp as $$
  select s.company_id, s.portal_user_id, s.client_id, p.money and coalesce(a.sees_money, false), p.projects and coalesce(a.sees_projects, false),
         p.documents and coalesce(a.sees_documents, false), p.help and s.client_id is not null
    from portal_session() s join portal_settings p on p.company_id = s.company_id and p.is_on
    join portal_users u on u.id = s.portal_user_id and u.status = 'active'
    left join portal_access a on a.id = s.access_id and a.client_id = s.client_id and a.revoked_at is null and coalesce(a.last_used_at, a.granted_at) > now() - interval '180 days'
    left join client_contacts k on k.id = a.contact_id and k.archived_at is null and k.email = u.email
    left join clients c on c.id = a.client_id and c.archived_at is null
   where s.access_id is null or (a.id is not null and k.id is not null and c.id is not null)
$$;
create function portal_company() returns uuid language sql stable set search_path = public, pg_temp as $$ select n.company_id from portal_now() n $$;
create function portal_client() returns uuid language sql stable set search_path = public, pg_temp as $$ select n.client_id from portal_now() n $$;
create function portal_sees(p_section text) returns boolean language sql stable set search_path = public, pg_temp as $$
  select coalesce((select case p_section when 'money' then n.money when 'projects' then n.projects when 'documents' then n.documents when 'help' then n.help end from portal_now() n), false)
$$;
revoke all on function portal_session(), portal_link(), portal_person(), portal_site(), portal_now(), portal_company(), portal_client(), portal_sees(text) from public;

do $$ begin execute format('set local role %I', current_setting('axyon.back_to')); end $$;
revoke create on schema public from axyon_portal_reader;

-- =============================================================== what the portal's functions may see
--
-- On each table one restrictive policy, portal_scope, and one that lets rows in. The first says whose row it
-- is by asking the settings above. On the two tables that hold tokens it compares the row itself and calls
-- nothing: a look-up that read its own table would go round for ever.

-- The session the client is in. A new one is written under app.portal_new, and only as portal_made allows.
create policy portal_scope on portal_sessions as restrictive for all to axyon_portal_reader
  using (token_hash = decode(nullif(current_setting('app.portal_session', true), ''), 'hex') and revoked_at is null and expires_at > now() and last_seen_at > now() - interval '30 minutes')
  with check (token_hash in (decode(nullif(current_setting('app.portal_session', true), ''), 'hex'), decode(nullif(current_setting('app.portal_new', true), ''), 'hex')));
create policy portal_read on portal_sessions for all to axyon_portal_reader
  using (token_hash = decode(nullif(current_setting('app.portal_session', true), ''), 'hex') and revoked_at is null and expires_at > now() and last_seen_at > now() - interval '30 minutes')
  with check (token_hash in (decode(nullif(current_setting('app.portal_session', true), ''), 'hex'), decode(nullif(current_setting('app.portal_new', true), ''), 'hex')));
-- A session is made for whoever has just proved who they are, and for nobody a function was told of: the
-- person of the link spent in this very transaction; or, choosing another client, the person of the session
-- being left, with its proof and its end copied and never made fresh. The client is one of theirs.
create policy portal_made on portal_sessions as restrictive for insert to axyon_portal_reader with check (
  token_hash = decode(nullif(current_setting('app.portal_new', true), ''), 'hex')
  and (exists (select 1 from portal_sign_in_tokens t
                where t.token_hash = decode(nullif(current_setting('app.portal_token', true), ''), 'hex') and t.used_at = now()
                  and t.portal_user_id = portal_sessions.portal_user_id and t.company_id = portal_sessions.company_id and portal_sessions.proved_at = now()
                  and case t.kind when 'sign_in' then portal_sessions.proven_by in ('link', 'code') else portal_sessions.proven_by = t.kind end)
       or exists (select 1 from portal_sessions s
                where s.token_hash = decode(nullif(current_setting('app.portal_session', true), ''), 'hex')
                  and s.portal_user_id = portal_sessions.portal_user_id and s.company_id = portal_sessions.company_id
                  and s.proven_by = portal_sessions.proven_by and s.proved_at = portal_sessions.proved_at and portal_sessions.expires_at <= s.expires_at))
  and (access_id is null or exists (select 1 from portal_access a
                where a.id = portal_sessions.access_id and a.portal_user_id = portal_sessions.portal_user_id and a.client_id = portal_sessions.client_id and a.revoked_at is null)));

create policy portal_scope on portal_sign_in_tokens as restrictive for all to axyon_portal_reader
  using (called_off_at is null and expires_at > now()
         and ((token_hash = decode(nullif(current_setting('app.portal_token', true), ''), 'hex') and (used_at is null or used_at = now()))
              or (used_at is null and kind = 'sign_in' and tries < 5 and browser_hash = decode(nullif(current_setting('app.portal_browser', true), ''), 'hex')
                  and (code_mac = decode(nullif(current_setting('app.portal_code', true), ''), 'hex') or company_id = app_company_id()))))
  with check (token_hash = decode(nullif(current_setting('app.portal_token', true), ''), 'hex') or browser_hash = decode(nullif(current_setting('app.portal_browser', true), ''), 'hex'));
-- To read one: its token; or the browser's mark and the code's, both.
create policy portal_read on portal_sign_in_tokens for all to axyon_portal_reader
  using (called_off_at is null and expires_at > now()
         and ((token_hash = decode(nullif(current_setting('app.portal_token', true), ''), 'hex') and (used_at is null or used_at = now()))
              or (used_at is null and kind = 'sign_in' and tries < 5 and browser_hash = decode(nullif(current_setting('app.portal_browser', true), ''), 'hex')
                  and code_mac = decode(nullif(current_setting('app.portal_code', true), ''), 'hex'))))
  with check (token_hash = decode(nullif(current_setting('app.portal_token', true), ''), 'hex') or browser_hash = decode(nullif(current_setting('app.portal_browser', true), ''), 'hex'));
-- To count a wrong code, by an UPDATE that can read nothing: the live ones of this browser, at this company.
create policy portal_try on portal_sign_in_tokens for update to axyon_portal_reader
  using (used_at is null and called_off_at is null and expires_at > now() and kind = 'sign_in' and tries < 5 and company_id = app_company_id()
         and browser_hash = decode(nullif(current_setting('app.portal_browser', true), ''), 'hex'))
  with check (browser_hash = decode(nullif(current_setting('app.portal_browser', true), ''), 'hex'));

do $$
declare
  p record;
begin
  for p in select * from (values
    ('portal_settings', 'company_id = app_company_id() and is_on', true),
    ('portal_users', 'id = (select portal_person()) and status <> ''disabled''', true),
    ('portal_access', 'portal_user_id = (select portal_person()) and revoked_at is null', true),
    ('portal_codes', 'session_id = (select s.id from portal_session() s)', true),
    ('portal_asks', 'company_id = (select portal_site())', true),
    ('portal_browsers', 'portal_user_id = (select portal_person())', true),
    ('companies', 'id = (select portal_site())', false),
    ('company_branding', 'company_id = (select portal_site())', false),
    -- The clients this person may choose between, by name.
    ('clients', '(select portal_person()) is not null and exists (select 1 from portal_access a where a.client_id = clients.id and a.company_id = clients.company_id)', false),
    ('client_contacts', '(select portal_person()) is not null and exists (select 1 from portal_access a where a.contact_id = client_contacts.id and a.company_id = client_contacts.company_id)', false)
  ) as v(t, says, own) loop
    execute format('create policy portal_scope on %I as restrictive for all to axyon_portal_reader using (%s) with check (%s)', p.t, p.says, p.says);
    -- The company's own tables have company_isolation, which lets the reader's rows in.
    if p.own then
      execute format('create policy portal_read on %I for all to axyon_portal_reader using (%s) with check (%s)', p.t, p.says, p.says);
    end if;
  end loop;
end $$;

-- By column, never by table: a new column stays closed. portal-reads.register.ts says why each is here.
grant select (company_id, is_on, money, projects, documents, help) on portal_settings to axyon_portal_reader;
grant select (id, company_id, email, name, status), update (last_sign_in_at, status) on portal_users to axyon_portal_reader;
grant select (id, company_id, portal_user_id, client_id, contact_id, sees_money, sees_projects, sees_documents, granted_at, first_used_at, last_used_at, revoked_at),
      update (first_used_at, last_used_at) on portal_access to axyon_portal_reader;
grant select (id, company_id, portal_user_id, access_id, client_id, token_hash, browser_id, proven_by, proved_at, created_at, last_seen_at, expires_at, revoked_at, user_agent),
      insert (company_id, token_hash, portal_user_id, access_id, client_id, browser_id, proven_by, proved_at, expires_at, ip, user_agent),
      update (last_seen_at, revoked_at, revoked_why) on portal_sessions to axyon_portal_reader;
grant select (id, company_id, kind, token_hash, portal_user_id, access_id, browser_hash, code_mac, tries, expires_at, used_at, called_off_at),
      update (tries, used_at) on portal_sign_in_tokens to axyon_portal_reader;
grant select (id, company_id, session_id, purpose, expires_at, used_at), insert (company_id, session_id, purpose, code_mac), update (tries, used_at) on portal_codes to axyon_portal_reader;
grant select (company_id, address_mac, network_mac, known, created_at), insert (company_id, address, address_mac, network_mac, browser_hash, known) on portal_asks to axyon_portal_reader;
grant select (id, company_id, portal_user_id, browser_hash, address_mac, last_used_at), insert (company_id, portal_user_id, browser_hash, address_mac), update (last_used_at) on portal_browsers to axyon_portal_reader;
grant select (id, legal_name, trading_name, phone, email) on companies to axyon_portal_reader;
grant select (company_id, primary_color, secondary_color, ink_color, neutral_color, action_source, warmth, document_footer, logo, logo_type, logo_updated_at) on company_branding to axyon_portal_reader;
grant select (id, company_id, archived_at, name) on clients to axyon_portal_reader;
grant select (id, company_id, client_id, email, archived_at) on client_contacts to axyon_portal_reader;

-- ================================================================ who holds it, where companies exist
do $$
declare
  grants text[] := array['Accountant:portal:view', 'Billing:portal:view', 'Support agent:portal:view',
    'Owner:portal:view', 'Owner:portal:create', 'Owner:portal:edit', 'Owner:portal:approve', 'Owner:portal:export', 'Owner:portal:delete', 'Owner:portal:admin'];
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;
  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, split_part(g.x, ':', 2), split_part(g.x, ':', 3)
    from roles r join unnest(grants) as g(x) on split_part(g.x, ':', 1) = r.name
   where r.is_system
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = split_part(g.x, ':', 2) and p.action = split_part(g.x, ':', 3));
  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
