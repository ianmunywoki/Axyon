-- 0072: AI agents (part AG-1; docs/DECISIONS.md, 25 Dec 2026, "AG-1"; waves 2 and 3 design, section 9).
--
-- 1. An agent is never taken for a person.
--   * axyon_agent: a database role that agents work in. It may read a few columns of a few tables, and
--     write nothing at all. For an agent in any other role app_can() says no.
--   * An agent has an address nobody can sign up with (@agents.invalid), and can be given no password
--     and no session, by any role.
--   * An agent writes nothing in a person's role: a trigger on every table that the app's role or the
--     joining role may write. (A grant doesn't hold everything: any member may write a to-do of their
--     own, or a line in the audit log.) A test on the catalogue asks for it on every table that comes later.
-- 2. Agents. agent_make() is the only way there is one: for the company's owner, with a role of its own that
--     holds `view` on a few areas from a closed list. It starts switched off.
-- 3. Tokens. Kept as a hash that no role may read; 90 days at most; revoked once and for good. What a token
--     opens is asked again in every statement: the agent's role, the token's scopes, and what whoever set
--     it up may see themselves, now. Each answer is counted and written down (agent_requests).
--   * The database writes every line about agents in the audit log. Nobody writes one by hand.
--
-- Re-created here, whole: app_ceiling (0065) and guard_membership_ground (0065). Whoever re-creates them
-- next copies them from here.
--
-- axyon_agent is made by deploy/postgres/bootstrap.sql. The migration owner may not create roles in
-- production, so on a database made before this migration, run bootstrap.sql again first.
--
-- Forward-safe: new tables, functions, triggers, one check, one column with a default. The only rows added are the
-- grants of the new area `agents`. For every person each answer is
-- what it was (test/upgrade-agents.test.ts).
-- Rollback: revert the code and leave this in place. FIRST run, as the administrator,
--   revoke axyon_agent from axyon_api;
-- because the older API refuses to start when its login can switch to a role it doesn't know. Use the
-- older bootstrap.sql from then on: this one would grant it again.

begin;

-- ------------------------------------------------------------------ the agents' role

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'axyon_agent') then
    begin
      create role axyon_agent nologin;
    exception when insufficient_privilege then
      raise exception 'Role axyon_agent does not exist, and the migration owner may not create it. Run deploy/postgres/bootstrap.sql again (it adds axyon_agent), then migrate.'
        using errcode = '42501';
    end;
  end if;
end $$;

grant usage on schema public to axyon_agent;

/**
 * Is this work done with the agents' role's rights? The one place that says so, as app_in_rules_role()
 * is for rules (0065): inside a function with its owner's rights too, and once each role has a login of
 * its own (L9). An administrator holds every role's rights, so the last question is not asked of one.
 * (Every name with its schema and no `set search_path`: app_can() asks this for every guard, and the
 * setting alone would cost as much as the question.)
 */
create or replace function app_in_agent_role() returns boolean
language plpgsql stable as $$
begin
  if pg_catalog.current_setting('role', true) operator(pg_catalog.=) 'axyon_agent' or session_user operator(pg_catalog.=) 'axyon_agent' then
    return true;
  end if;
  if pg_catalog.pg_has_role(session_user, pg_catalog.to_regrole('axyon_agent'), 'USAGE') then
    return not (select r.rolsuper from pg_catalog.pg_roles r where r.rolname operator(pg_catalog.=) session_user);
  end if;
  return false;
end $$;

/** Is whoever is signed in here an AI agent? By the copy on their membership (0065), which no role may write. No person set: no. */
create or replace function app_person_is_agent() returns boolean
language sql stable as $$
  select exists (select 1 from public.memberships m where m.company_id = public.app_company_id() and m.user_id = public.app_user_id() and m.is_agent)
$$;

-- ------------------------------------------------------------------ never as a person: signing in

-- `.invalid` is a name that never exists (RFC 2606), so no one receives mail there. The address and the
-- mark go together, both ways: a person can't take such an address before an agent does.
do $$
begin
  alter table users add constraint users_agent_address check (is_agent = (rtrim(email, '.') like '%@agents.invalid'));
exception when check_violation then
  raise exception 'Migration 0072: someone here is marked as an AI agent with an ordinary address, or is a person with an address at agents.invalid. Neither is made by Axyon. Look at them in `users` first, then migrate.'
    using errcode = '23514';
end $$;

/** An agent is made by Axyon's own function, never by the role that signs people up. */
create or replace function guard_agent_made() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.is_agent and not is_schema_admin() then
    raise exception 'Axyon: an AI agent is not signed up' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger users_agent_made before insert or update of is_agent on users
  for each row execute function guard_agent_made();

/** No password and no session for an agent, whoever writes it. An account that can't be seen here counts as one. */
create or replace function refuse_agent_sign_in() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if coalesce((select u.is_agent from users u where u.id = new.user_id), true) then
    raise exception 'Axyon: an AI agent never signs in' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger user_credentials_no_agent before insert or update of user_id on user_credentials
  for each row execute function refuse_agent_sign_in();
create trigger sessions_no_agent before insert or update of user_id on sessions
  for each row execute function refuse_agent_sign_in();

-- ------------------------------------------------------------------ never as a person: writing

/**
 * An agent's id, set in a role that is not the agents' own, writes nothing at all. Nothing in Axyon does
 * that; this is for the mistake that would. Once a statement, and it asks nothing when no person is set.
 */
create or replace function app_no_agent_writes() returns trigger
language plpgsql as $$
begin
  if coalesce(pg_catalog.current_setting('app.user_id', true), '') = '' or public.app_in_agent_role() then
    return null;
  end if;
  if public.app_person_is_agent() then
    raise exception 'Axyon: an AI agent writes nothing in a person''s place (%)', tg_table_name using errcode = '42501';
  end if;
  return null;
end $$;

-- ------------------------------------------------------------------ agents

-- A role that belongs to one agent and to nobody else. It is on no list of roles.
alter table roles add column for_agents boolean not null default false;

/** What an agent may be let see, a closed list. A part that adds an area re-creates this. Never pay, people, users, settings, limits, files, rules or agents themselves (agents-never.test.ts). */
create or replace function agent_areas() returns text[]
language sql immutable as $$
  select array['clients', 'invoices', 'bills', 'payments']
$$;

/** How much there may be. */
create or replace function agent_limit(p_what text) returns int
language sql immutable as $$
  select case p_what
    when 'agents' then 10            -- agents not stopped, in a company
    when 'tokens' then 3             -- live tokens of one agent
    when 'token_days' then 90        -- days a token lasts at most
    when 'requests_day' then 10000   -- requests of one agent in a day
    when 'rows_day' then 20000       -- rows one agent reads in a day, at most (its owner may set fewer)
    when 'page' then 100             -- rows in one answer
    when 'kept_months' then 12       -- how long each request is remembered
  end
$$;

/** Today, in Nairobi: the day the limits count. */
create or replace function agent_day() returns date
language sql stable as $$
  select (now() at time zone 'Africa/Nairobi')::date
$$;

create table agents (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  user_id         uuid not null unique references users(id),
  role_id         uuid not null unique,
  name            text not null check (name ~ '^[A-Za-z0-9][A-Za-z0-9 .,''&()/-]{0,59}$' and name = btrim(name)),
  status          text not null default 'off' check (status in ('off', 'on', 'stopped')),
  -- Whoever made it. It never sees more than they do, now.
  set_up_by       uuid not null,
  rows_per_day    int not null default 20000 check (rows_per_day between 100 and 20000),
  created_at      timestamptz not null default now(),
  -- The transaction it was made in: guard_membership_ground() lets its membership in then, and never again.
  made_in         xid8 not null default pg_current_xact_id(),
  stopped_at      timestamptz,
  stopped_by      uuid references users(id),
  stopped_reason  text check (stopped_reason in ('by_person', 'person_left')),
  unique (id, company_id),
  foreign key (role_id, company_id) references roles (id, company_id),
  foreign key (company_id, user_id) references memberships (company_id, user_id) deferrable initially deferred,
  foreign key (company_id, set_up_by) references memberships (company_id, user_id),
  check ((status = 'stopped') = (stopped_at is not null) and (status = 'stopped') = (stopped_reason is not null)),
  check (stopped_by is null or status = 'stopped')
);
create unique index agents_name on agents (company_id, lower(name));

-- One row for each company that has made an agent, written with the first. A guard that finds none refuses.
create table agent_settings (
  company_id   uuid primary key references companies(id),
  all_stopped  boolean not null default false,
  changed_by   uuid references users(id),
  changed_at   timestamptz not null default now()
);

create table api_tokens (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  agent_id      uuid not null,
  name          text not null check (name ~ '^[A-Za-z0-9][A-Za-z0-9 .,''&()/-]{0,59}$' and name = btrim(name)),
  -- SHA-256 of the token. The token itself is shown once and kept nowhere. No role may read this column.
  token_hash    bytea not null unique check (length(token_hash) = 32),
  -- Its first letters, to tell tokens apart.
  prefix        text not null check (prefix ~ '^axy_[A-Za-z0-9_-]{4}$'),
  scopes        text[] not null check (cardinality(scopes) between 1 and 20),
  expires_at    timestamptz not null,
  created_by    uuid not null references users(id),
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  last_address  text check (length(last_address) <= 60),
  revoked_at    timestamptz,
  revoked_by    uuid references users(id),
  unique (id, company_id),
  foreign key (agent_id, company_id) references agents (id, company_id),
  check (revoked_by is null or revoked_at is not null)
);
create index api_tokens_agent on api_tokens (agent_id, created_at desc);

-- What each token did in a day: the counts the day's limits go by.
create table agent_usage (
  company_id  uuid not null references companies(id),
  agent_id    uuid not null,
  token_id    uuid not null,
  day         date not null,
  requests    int not null default 0 check (requests >= 0),
  rows_read   int not null default 0 check (rows_read >= 0),
  primary key (agent_id, day, token_id),
  foreign key (agent_id, company_id) references agents (id, company_id),
  foreign key (token_id, company_id) references api_tokens (id, company_id)
);

-- Each answer an agent was given: which list, from where in it, how many rows. After a token is stolen this
-- says whose records went, and to which address. Never what was in them.
create table agent_requests (
  id          bigint generated always as identity primary key,
  company_id  uuid not null references companies(id),
  agent_id    uuid not null,
  token_id    uuid not null,
  list        text not null check (list ~ '^[a-z]{3,20}$'),
  area        text not null,
  -- The filters and the place in the list, ids and codes only; and the last id given.
  asked       jsonb not null default '{}'::jsonb,
  last_id     uuid,
  rows_given  int not null check (rows_given between 0 and 100),
  address     text check (length(address) <= 60),
  at          timestamptz not null default now(),
  foreign key (agent_id, company_id) references agents (id, company_id),
  foreign key (token_id, company_id) references api_tokens (id, company_id)
);
create index agent_requests_agent on agent_requests (agent_id, at desc);
create index agent_requests_old on agent_requests (at);

/** A right a token may carry: reading one area. AG-2 adds proposing. */
create or replace function agent_scopes_ok(p_scopes text[]) returns boolean
language sql immutable as $$
  select cardinality(p_scopes) = (select count(distinct s) from unnest(p_scopes) s)
     and not exists (select 1 from unnest(p_scopes) s where s is null or not (s like 'read:%' and substr(s, 6) = any (agent_areas())))
$$;
alter table api_tokens add constraint api_tokens_scopes check (agent_scopes_ok(scopes));

-- ------------------------------------------------------------------ who sees and writes these

do $$
declare
  t text;
begin
  foreach t in array array['agents', 'agent_settings', 'api_tokens', 'agent_usage', 'agent_requests'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
    -- The functions below run as the tables' owner, one company at a time. Each switches this setting on
    -- for itself, and it opens nothing for any other role.
    execute format($f$create policy agent_functions on %I to current_user using (current_setting('app.agents', true) = 'on' and company_id = app_company_id()) with check (current_setting('app.agents', true) = 'on' and company_id = app_company_id())$f$, t);
  end loop;
  foreach t in array array['agents', 'agent_settings', 'api_tokens', 'agent_usage'] loop
    execute format('create trigger %I before delete on %I for each row execute function forbid_change()', t || '_kept', t);
  end loop;
  foreach t in array array['agents', 'api_tokens', 'agent_usage', 'agent_requests'] loop
    execute format($f$create policy company_isolation on %I to axyon_app using (company_id = app_company_id() and (select app_can('agents', 'view'))) with check (company_id = app_company_id())$f$, t);
  end loop;
end $$;
create policy company_isolation on agent_settings to axyon_app using (company_id = app_company_id()) with check (company_id = app_company_id());
-- A token names its company, so signing in with one looks before a company is set: by its hash, for one row.
create policy agent_sign_in on api_tokens for select to current_user
  using (current_setting('app.agents', true) = 'sign-in' and token_hash = decode(nullif(current_setting('app.agent_token', true), ''), 'hex'));
-- Forgetting old requests, across companies.
create policy agent_forget on agent_requests to current_user
  using (current_setting('app.agents', true) = 'forget' and at < now() - make_interval(months => agent_limit('kept_months')));
-- Making an agent adds an account that is one.
create policy agent_functions on users to current_user using (current_setting('app.agents', true) = 'on' and is_agent) with check (current_setting('app.agents', true) = 'on' and is_agent);

grant select on agents, agent_settings, agent_usage, agent_requests to axyon_app;
grant update (name, status, rows_per_day) on agents to axyon_app;
grant update (all_stopped) on agent_settings to axyon_app;
grant select (id, company_id, agent_id, name, prefix, scopes, expires_at, created_by, created_at, last_used_at, last_address, revoked_at, revoked_by) on api_tokens to axyon_app;
grant insert (id, company_id, agent_id, name, token_hash, prefix, scopes, expires_at), update (revoked_at) on api_tokens to axyon_app;

-- ------------------------------------------------------------------ the agent's own role in the company

/** An agent's role is made with the agent and never changed by hand: not named, given away, or brought back as a person's. */
create or replace function guard_agent_role() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not is_schema_admin() and (case tg_op when 'INSERT' then new.for_agents when 'DELETE' then old.for_agents else old.for_agents or new.for_agents end) then
    raise exception 'Axyon: an agent''s own role is changed on the agent''s page' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;
create trigger roles_for_agents before insert or update or delete on roles for each row execute function guard_agent_role();

/** What an agent's role may hold, whoever writes it: seeing an area on the list. */
create or replace function guard_agent_grant() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if exists (select 1 from roles r where r.id = coalesce(new.role_id, old.role_id) and r.for_agents) then
    if not is_schema_admin() then
      raise exception 'Axyon: an agent''s own role is changed on the agent''s page' using errcode = '42501';
    end if;
    if tg_op <> 'DELETE' and (new.action <> 'view' or new.scope <> 'all' or new.module <> all (agent_areas())) then
      raise exception 'Axyon: an agent may see what is on the list, and do nothing' using errcode = '42501';
    end if;
  end if;
  return coalesce(new, old);
end $$;
create trigger role_permissions_for_agents before insert or update or delete on role_permissions for each row execute function guard_agent_grant();

/** No person is invited into an agent's role. */
create or replace function guard_agent_role_invited() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if exists (select 1 from roles r where r.id = new.role_id and r.for_agents) then
    raise exception 'Axyon: that role belongs to an AI agent' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger invitations_not_for_agents before insert or update of role_id on invitations for each row execute function guard_agent_role_invited();

/**
 * 0065's guard, whole, with an agent let in at one moment: by agent_make(), in the transaction that made it,
 * into its own role, for the company's owner. It rests on what the tables hold, not on "a function is
 * running": any other function with its owner's rights is refused. After that nothing about it changes.
 * And a person never has an agent's role, nor an agent a person's.
 */
create or replace function guard_membership_ground() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  -- Someone who can't be seen here counts as an agent. (A function with its owner's rights sees only this
  -- company's people, so one that brought in anybody new would find nobody, and is refused below.)
  if tg_op = 'INSERT' then
    new.is_agent := coalesce((select u.is_agent from users u where u.id = new.user_id), true);
  end if;
  if app_owner_session() then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.is_agent is distinct from old.is_agent then
    raise exception 'Axyon: whether a member is an AI agent is not changed here' using errcode = '42501';
  end if;
  if new.expires_at is distinct from (case tg_op when 'UPDATE' then old.expires_at end) then
    raise exception 'Axyon: no membership is given an end date yet' using errcode = '42501';
  end if;
  if new.is_agent then
    -- (`agents` is asked for only where it can be read: a role of the app that brings someone in reads nothing there.)
    if tg_op = 'INSERT' and is_schema_admin() then
      if new.status = 'active' and app_is_company_owner() and exists (
           select 1 from agents a where a.company_id = new.company_id and a.user_id = new.user_id and a.role_id = new.role_id
              and a.made_in = pg_current_xact_id() and a.set_up_by = app_user_id()) then
        return new;
      end if;
    end if;
    raise exception 'Axyon: no AI agent joins a company but as it is made' using errcode = '42501';
  end if;
  if (tg_op = 'INSERT' or new.role_id is distinct from old.role_id) and exists (select 1 from roles r where r.id = new.role_id and r.for_agents) then
    raise exception 'Axyon: that role belongs to an AI agent' using errcode = '42501';
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------ what may change

/**
 * An agent, by a person. Whoever made it, while they are the owner, may switch it on, start it again and let
 * it read more in a day. Its name, fewer rows, switching it off and stopping it: whoever runs the agents.
 */
create or replace function guard_agent() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  owns boolean;
begin
  if is_schema_admin() then
    return new;
  end if;
  if (to_jsonb(new) - 'name' - 'status' - 'rows_per_day') is distinct from (to_jsonb(old) - 'name' - 'status' - 'rows_per_day') then
    raise exception 'Axyon: that about an agent never changes' using errcode = '42501';
  end if;
  owns := app_is_company_owner() and old.set_up_by = app_user_id();
  if app_user_id() is null or not (owns or app_can('agents', 'admin')) then
    raise exception 'Your role does not allow you to run the agents' using errcode = '42501';
  end if;
  if not owns and ((new.status is distinct from old.status and (new.status = 'on' or old.status = 'stopped')) or new.rows_per_day > old.rows_per_day) then
    raise exception 'Only the company owner lets an agent do more' using errcode = '42501';
  end if;
  if old.status = 'stopped' and new.status not in ('stopped', 'off') then
    raise exception 'Axyon: a stopped agent is first made ready again, and then switched on' using errcode = 'P0072';
  end if;
  if new.name is distinct from old.name and exists (select 1 from users u join memberships m on m.user_id = u.id where m.company_id = new.company_id and not u.is_agent and lower(btrim(u.display_name)) = lower(new.name)) then
    raise exception 'Axyon: an agent doesn''t take a colleague''s name' using errcode = 'P0072', detail = 'NAME';
  end if;
  if new.status is distinct from old.status then
    new.stopped_at := case new.status when 'stopped' then now() end;
    new.stopped_by := case new.status when 'stopped' then app_user_id() end;
    new.stopped_reason := case new.status when 'stopped' then 'by_person' end;
  end if;
  return new;
end $$;
create trigger agents_guard before update on agents for each row execute function guard_agent();

/** Stopping every agent of a company: whoever runs them. Letting them start again: the owner. */
create or replace function guard_agent_settings() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if app_user_id() is null or not (app_is_company_owner() or (new.all_stopped and app_can('agents', 'admin'))) then
    raise exception 'Your role does not allow you to do this for every agent' using errcode = '42501';
  end if;
  new.changed_by := app_user_id();
  new.changed_at := now();
  return new;
end $$;
create trigger agent_settings_guard before update on agent_settings for each row execute function guard_agent_settings();

/**
 * A token: made by whoever made the agent, while they are the owner, for what the agent may see. (That their
 * authenticator was asked is the API's to hold: L9.) Then it is only ever revoked, once.
 */
create or replace function guard_api_token() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  a agents%rowtype;
  s agent_settings%rowtype;
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if (to_jsonb(new) - 'revoked_at') is distinct from (to_jsonb(old) - 'revoked_at') or old.revoked_at is not null or new.revoked_at is null then
      raise exception 'Axyon: a token is revoked once, and nothing else about it changes' using errcode = '42501';
    end if;
    if app_user_id() is null or not (app_is_company_owner() or app_can('agents', 'admin')) then
      raise exception 'Your role does not allow you to run the agents' using errcode = '42501';
    end if;
    new.revoked_at := now();
    new.revoked_by := app_user_id();
    return new;
  end if;
  if not app_is_company_owner() then
    raise exception 'Only the company owner makes a token' using errcode = '42501';
  end if;
  -- In this order everywhere: the company's settings, the agent, its token. A stop waits, or is seen.
  select * into s from agent_settings where company_id = new.company_id for share;
  if not found or s.all_stopped then
    raise exception 'Axyon: every agent here is stopped' using errcode = 'P0072', detail = 'STOPPED';
  end if;
  select * into a from agents where id = new.agent_id and company_id = new.company_id for update;
  if not found or a.set_up_by <> app_user_id() then
    raise exception 'Only the owner who set this agent up makes a token for it' using errcode = '42501';
  end if;
  if a.status = 'stopped' then
    raise exception 'Axyon: this agent is stopped' using errcode = 'P0072', detail = 'STOPPED';
  end if;
  if new.expires_at <= now() or new.expires_at > now() + make_interval(days => agent_limit('token_days')) then
    raise exception 'Axyon: a token lasts from now for % days at most', agent_limit('token_days') using errcode = 'P0072', detail = 'EXPIRY';
  end if;
  if exists (select 1 from unnest(new.scopes) x where not exists (select 1 from role_permissions p where p.role_id = a.role_id and 'read:' || p.module = x)) then
    raise exception 'Axyon: a token opens only what its agent may see' using errcode = 'P0072', detail = 'SCOPE';
  end if;
  if (select count(*) from api_tokens t where t.agent_id = a.id and t.revoked_at is null and t.expires_at > now()) >= agent_limit('tokens') then
    raise exception 'Axyon: this agent has % tokens already', agent_limit('tokens') using errcode = 'P0072', detail = 'TOO_MANY';
  end if;
  new.created_by := app_user_id();
  new.created_at := now();
  return new;
end $$;
create trigger api_tokens_guard before insert or update on api_tokens for each row execute function guard_api_token();

-- ------------------------------------------------------------------ what follows, and what the log says

/** One line in the audit log, in the name of whoever is signed in. Only the functions here write a line about agents. */
create or replace function agent_line(p_company uuid, p_action text, p_target_type text, p_target uuid, p_detail jsonb) returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values (p_company, app_user_id(), p_action, p_target_type, p_target::text, p_detail)
$$;
revoke all on function agent_line(uuid, text, text, uuid, jsonb) from public;

/** Nobody writes such a line by hand: neither that a token was revoked, nor that an agent proposed something. */
create or replace function guard_agent_line() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not is_schema_admin() then
    raise exception 'The audit log keeps who did what: a line about an agent is written by Axyon itself' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger audit_log_agents before insert on audit_log for each row when (new.action ~ '^(agents?|proposal)\.') execute function guard_agent_line();

/** An agent changed: its log line, its account's name, and a stopped one's tokens. */
create or replace function agent_changed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.agents', true), '');
  gone int;
begin
  perform set_config('app.agents', 'on', true);
  if tg_op = 'INSERT' then
    perform agent_line(new.company_id, 'agent.made', 'agent', new.id, jsonb_build_object('name', new.name, 'sees', (select coalesce(jsonb_agg(p.module order by p.module), '[]') from role_permissions p where p.role_id = new.role_id), 'rowsPerDay', new.rows_per_day));
    perform set_config('app.agents', kept, true);
    return null;
  end if;
  if new.name <> old.name then
    update users set display_name = new.name || ' (AI agent)' where id = new.user_id;
  end if;
  if (new.name, new.rows_per_day) is distinct from (old.name, old.rows_per_day) then
    perform agent_line(new.company_id, 'agent.changed', 'agent', new.id, jsonb_strip_nulls(jsonb_build_object(
      'name', case when new.name <> old.name then jsonb_build_object('from', old.name, 'to', new.name) end,
      'rowsPerDay', case when new.rows_per_day <> old.rows_per_day then jsonb_build_object('from', old.rows_per_day, 'to', new.rows_per_day) end)));
  end if;
  if new.status <> old.status then
    if new.status = 'stopped' then
      update api_tokens set revoked_at = now(), revoked_by = app_user_id() where agent_id = new.id and revoked_at is null;
      get diagnostics gone = row_count;
    end if;
    perform agent_line(new.company_id, case new.status when 'on' then 'agent.on' when 'off' then case old.status when 'stopped' then 'agent.ready' else 'agent.off' end else 'agent.stopped' end,
      'agent', new.id, jsonb_strip_nulls(jsonb_build_object('name', new.name, 'reason', new.stopped_reason, 'tokensRevoked', gone)));
  end if;
  perform set_config('app.agents', kept, true);
  return null;
end $$;
revoke all on function agent_changed() from public;
create trigger agents_changed after insert or update on agents for each row execute function agent_changed();

/** Every agent of a company stopped: no token is left. Started again: none comes back. */
create or replace function agents_all_changed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.agents', true), '');
  gone int := 0;
begin
  perform set_config('app.agents', 'on', true);
  if new.all_stopped = old.all_stopped then
    perform set_config('app.agents', kept, true);
    return null;
  end if;
  if new.all_stopped then
    update api_tokens set revoked_at = now(), revoked_by = app_user_id() where company_id = new.company_id and revoked_at is null;
    get diagnostics gone = row_count;
  end if;
  perform agent_line(new.company_id, case when new.all_stopped then 'agents.all_stopped' else 'agents.started' end, 'company', new.company_id, jsonb_build_object('tokensRevoked', gone));
  perform set_config('app.agents', kept, true);
  return null;
end $$;
revoke all on function agents_all_changed() from public;
create trigger agent_settings_changed after update on agent_settings for each row execute function agents_all_changed();

/** A token made, or revoked by hand. (Those a stop takes are counted on the stop's own line.) */
create or replace function api_token_changed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.agents', true), '');
begin
  perform set_config('app.agents', 'on', true);
  if tg_op = 'INSERT' then
    perform agent_line(new.company_id, 'agent.token_made', 'api_token', new.id, jsonb_build_object('agent', new.agent_id, 'name', new.name, 'scopes', to_jsonb(new.scopes), 'ends', new.expires_at));
  elsif new.revoked_at is not null and old.revoked_at is null and pg_trigger_depth() < 2 then
    perform agent_line(new.company_id, 'agent.token_revoked', 'api_token', new.id, jsonb_build_object('agent', new.agent_id, 'name', new.name));
  end if;
  perform set_config('app.agents', kept, true);
  return null;
end $$;
revoke all on function api_token_changed() from public;
create trigger api_tokens_changed after insert or update of revoked_at on api_tokens for each row execute function api_token_changed();

/** Whoever set agents up is no longer here: their agents stop with them, in the same transaction. */
create or replace function stop_agents_of_leaver() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.agents', true), '');
  here text := coalesce(current_setting('app.company_id', true), '');
begin
  -- Whoever takes them out, work with no company set included.
  perform set_config('app.agents', 'on', true), set_config('app.company_id', old.company_id::text, true);
  update agents set status = 'stopped', stopped_at = now(), stopped_reason = 'person_left', stopped_by = null
   where company_id = old.company_id and set_up_by = old.user_id and status <> 'stopped';
  perform set_config('app.agents', kept, true), set_config('app.company_id', here, true);
  return null;
end $$;
revoke all on function stop_agents_of_leaver() from public;
create trigger memberships_stop_agents after update on memberships for each row when (old.status = 'active' and new.status <> 'active') execute function stop_agents_of_leaver();

-- ------------------------------------------------------------------ making one

/**
 * Make an agent, for the company's owner: its account, its own role, itself, its membership. It starts off,
 * with no token. The only way there is one.
 */
create or replace function agent_make(p_name text, p_areas text[], p_rows_per_day int) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c uuid := app_company_id();
  who uuid := gen_random_uuid();
  the_role uuid := gen_random_uuid();
  made uuid := gen_random_uuid();
begin
  perform set_config('app.agents', 'on', true);
  if app_in_agent_role() or app_in_rules_role() or not app_is_company_owner() or not member_can(c, app_user_id(), 'agents', 'admin') then
    raise exception 'Only the company owner makes an agent' using errcode = '42501';
  end if;
  if coalesce(cardinality(p_areas), 0) = 0 or not p_areas <@ agent_areas() or array_position(p_areas, null) is not null then
    raise exception 'Axyon: an agent sees something, and only what is on the list' using errcode = 'P0072', detail = 'AREAS';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('agents:' || c::text, 0));
  if (select count(*) from agents a where a.company_id = c and a.status <> 'stopped') >= agent_limit('agents') then
    raise exception 'Axyon: a company has % agents at most', agent_limit('agents') using errcode = 'P0072', detail = 'TOO_MANY';
  end if;
  if exists (select 1 from users u join memberships m on m.user_id = u.id where m.company_id = c and not u.is_agent and lower(btrim(u.display_name)) = lower(btrim(p_name))) then
    raise exception 'Axyon: an agent doesn''t take a colleague''s name' using errcode = 'P0072', detail = 'NAME';
  end if;
  insert into agent_settings (company_id, changed_by) values (c, app_user_id()) on conflict (company_id) do nothing;
  insert into users (id, email, display_name, is_agent) values (who, 'agent-' || made || '@agents.invalid', p_name || ' (AI agent)', true);
  insert into roles (id, company_id, name, for_agents) values (the_role, c, 'AI agent ' || made, true);
  insert into role_permissions (company_id, role_id, module, action) select c, the_role, x, 'view' from unnest(p_areas) x group by x;
  insert into agents (id, company_id, user_id, role_id, name, set_up_by, rows_per_day) values (made, c, who, the_role, p_name, app_user_id(), coalesce(p_rows_per_day, agent_limit('rows_day')));
  insert into memberships (company_id, user_id, role_id) values (c, who, the_role);
  perform set_config('app.agents', '', true);
  return made;
end $$;
revoke all on function agent_make(text, text[], int) from public;

/** Change what an agent may see, for the owner who set it up. A token keeps its scopes, and opens what is in both. */
create or replace function agent_sees(p_agent uuid, p_areas text[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  a agents%rowtype;
  was text[];
  now_ text[];
begin
  perform set_config('app.agents', 'on', true);
  if app_in_agent_role() or app_in_rules_role() or not app_is_company_owner() then
    raise exception 'Only the company owner changes what an agent sees' using errcode = '42501';
  end if;
  if coalesce(cardinality(p_areas), 0) = 0 or not p_areas <@ agent_areas() or array_position(p_areas, null) is not null then
    raise exception 'Axyon: an agent sees something, and only what is on the list' using errcode = 'P0072', detail = 'AREAS';
  end if;
  select * into a from agents x where x.id = p_agent and x.company_id = app_company_id() for update;
  if not found or a.set_up_by <> app_user_id() then
    raise exception 'Only the owner who set this agent up changes what it sees' using errcode = '42501';
  end if;
  select coalesce(array_agg(p.module order by p.module), '{}') into was from role_permissions p where p.role_id = a.role_id;
  select array_agg(distinct x order by x) into now_ from unnest(p_areas) x;
  if was = now_ then
    perform set_config('app.agents', '', true);
    return;
  end if;
  delete from role_permissions where role_id = a.role_id and module <> all (now_);
  insert into role_permissions (company_id, role_id, module, action) select a.company_id, a.role_id, x, 'view' from unnest(now_) x where x <> all (was);
  perform agent_line(a.company_id, 'agent.changed', 'agent', a.id, jsonb_build_object('sees', jsonb_build_object('from', to_jsonb(was), 'to', to_jsonb(now_))));
  perform set_config('app.agents', '', true);
end $$;
revoke all on function agent_sees(uuid, text[]) from public;
grant execute on function agent_make(text, text[], int), agent_sees(uuid, text[]) to axyon_app;

-- ------------------------------------------------------------------ a token, asked about every time

/**
 * Whose token is this? For the sign-in role, before any company is known. It answers only for a token that
 * would open something now, counts the request, and says when the day is full. Everything about the token is
 * asked again in each statement that follows (app_agent_may).
 */
create or replace function agent_sign_in(p_hash text, p_address text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  t api_tokens%rowtype;
  a agents%rowtype;
  n int;
  said jsonb;
begin
  if p_hash !~ '^[0-9a-f]{64}$' then
    return null;
  end if;
  perform set_config('app.agents', 'sign-in', true), set_config('app.agent_token', p_hash, true);
  select * into t from api_tokens x where x.token_hash = decode(p_hash, 'hex');
  -- (With nothing found the company is empty, the agent isn't found either, and the last question says no.)
  perform set_config('app.company_id', coalesce(t.company_id::text, ''), true), set_config('app.agents', 'on', true);
  select * into a from agents x where x.id = t.agent_id;
  perform set_config('app.user_id', coalesce(a.user_id::text, ''), true);
  if agent_token_stands(null) then
    -- What follows is Axyon's own count, not something the agent writes.
    perform set_config('app.user_id', '', true);
    insert into agent_usage as u (company_id, agent_id, token_id, day, requests) values (t.company_id, a.id, t.id, agent_day(), 1)
      on conflict (agent_id, day, token_id) do update set requests = u.requests + 1;
    select sum(u.requests) into n from agent_usage u where u.agent_id = a.id and u.day = agent_day();
    if t.last_used_at is null or t.last_used_at < now() - interval '1 minute' or t.last_address is distinct from left(p_address, 60) then
      update api_tokens set last_used_at = now(), last_address = left(p_address, 60) where id = t.id;
    end if;
    said := jsonb_build_object('token', t.id, 'agent', a.id, 'name', a.name, 'company', t.company_id, 'user', a.user_id, 'scopes', to_jsonb(t.scopes), 'ends', t.expires_at,
      'full', n > agent_limit('requests_day'), 'rowsPerDay', a.rows_per_day,
      'rowsToday', (select coalesce(sum(u.rows_read), 0) from agent_usage u where u.agent_id = a.id and u.day = agent_day()));
  end if;
  perform set_config('app.agents', '', true), set_config('app.agent_token', '', true), set_config('app.company_id', '', true), set_config('app.user_id', '', true);
  return said;
end $$;
revoke all on function agent_sign_in(text, text) from public;

/**
 * Does the token this transaction carries stand, now, for the agent signed in here? Not revoked, not over,
 * the agent on, the company's agents not stopped; whoever set it up is the company's owner and still
 * here. With a scope: the token has it, and whoever set the agent up may see that area themselves.
 * What is not found is a no.
 */
create or replace function agent_token_stands(p_scope text) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.agents', true), '');
  yes boolean;
begin
  perform set_config('app.agents', 'on', true);
  yes := exists (
    select 1 from api_tokens t
      join agents a on a.id = t.agent_id and a.company_id = t.company_id
      join agent_settings s on s.company_id = a.company_id
      join companies c on c.id = a.company_id
      join memberships m on m.company_id = a.company_id and m.user_id = a.set_up_by
     where t.token_hash = decode(nullif(current_setting('app.agent_token', true), ''), 'hex')
       and t.revoked_at is null and t.expires_at > now()
       and a.user_id = app_user_id() and a.company_id = app_company_id() and a.status = 'on' and not s.all_stopped
       and c.owner_user_id = a.set_up_by and m.status = 'active' and (m.expires_at is null or m.expires_at > now()) and not m.is_agent
       and (p_scope is null or (p_scope = any (t.scopes) and p_scope like 'read:%' and member_can(a.company_id, a.set_up_by, substr(p_scope, 6), 'view'))));
  perform set_config('app.agents', kept, true);
  return yes;
end $$;
revoke all on function agent_token_stands(text) from public;

/** The same, for one scope, which must be named. What the agents' role may ask. */
create or replace function app_agent_may(p_scope text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select p_scope is not null and agent_token_stands(p_scope)
$$;
revoke all on function app_agent_may(text) from public;

/**
 * An answer about to be given: its rows count towards the day, and it is written down. Refused when the
 * day's rows are used up, so nothing is sent. Asks about the token itself, for the area it is about.
 */
create or replace function agent_note_rows(p_list text, p_area text, p_asked jsonb, p_last uuid, p_rows int, p_address text) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  t api_tokens%rowtype;
  most int;
  n int;
begin
  perform set_config('app.agents', 'on', true);
  -- (The token's scope and whoever set the agent up, and then the agent's own role: app_can asks for both.)
  if p_area is null or not app_agent_may('read:' || p_area) or not app_can(p_area, 'view') then
    raise exception 'Axyon: this token opens nothing here' using errcode = '42501';
  end if;
  if p_rows is null or p_rows not between 0 and agent_limit('page') then
    raise exception 'Axyon: an answer has % rows at most', agent_limit('page') using errcode = '22023';
  end if;
  -- Ids and codes only: a log of requests is no place for words.
  if jsonb_typeof(p_asked) is distinct from 'object' or length(p_asked::text) > 400
     or exists (select 1 from jsonb_each_text(p_asked) e where e.key !~ '^[a-zA-Z]{1,20}$' or e.value !~ '^[0-9a-z_-]{1,40}$') then
    raise exception 'Axyon: what was asked is written down in ids and codes' using errcode = '22023';
  end if;
  select * into t from api_tokens x where x.token_hash = decode(current_setting('app.agent_token', true), 'hex');
  select a.rows_per_day into most from agents a where a.id = t.agent_id for update;
  insert into agent_usage as u (company_id, agent_id, token_id, day, rows_read) values (t.company_id, t.agent_id, t.id, agent_day(), p_rows)
    on conflict (agent_id, day, token_id) do update set rows_read = u.rows_read + excluded.rows_read;
  select sum(u.rows_read) into n from agent_usage u where u.agent_id = t.agent_id and u.day = agent_day();
  if n > most then
    raise exception 'Axyon: this agent has read all it may today' using errcode = 'P0072', detail = 'ROWS';
  end if;
  insert into agent_requests (company_id, agent_id, token_id, list, area, asked, last_id, rows_given, address)
  values (t.company_id, t.agent_id, t.id, p_list, p_area, p_asked, p_last, p_rows, left(p_address, 60));
  perform set_config('app.agents', '', true);
end $$;
revoke all on function agent_note_rows(text, text, jsonb, uuid, int, text) from public;

/** Requests older than a year are forgotten. For the worker, a few thousand at a time. */
create or replace function agent_requests_forget() returns int
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  n int;
begin
  perform set_config('app.agents', 'forget', true);
  delete from agent_requests where id in (select r.id from agent_requests r where r.at < now() - make_interval(months => agent_limit('kept_months')) order by r.at limit 5000);
  get diagnostics n = row_count;
  perform set_config('app.agents', '', true);
  return n;
end $$;
revoke all on function agent_requests_forget() from public;

/** The companies with a request that old. */
create or replace function agent_forget_companies() returns setof uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.agents', 'forget', true);
  return query select distinct r.company_id from agent_requests r where r.at < now() - make_interval(months => agent_limit('kept_months'));
  perform set_config('app.agents', '', true);
end $$;
revoke all on function agent_forget_companies() from public;

grant execute on function agent_sign_in(text, text) to axyon_auth;
grant execute on function app_agent_may(text), agent_note_rows(text, text, jsonb, uuid, int, text) to axyon_agent;
grant execute on function agent_requests_forget(), agent_forget_companies() to axyon_worker;

/**
 * What a grant may never do, whatever the role says. A rule: nothing (0065). An agent: nothing in anyone
 * else's role; in its own, seeing an area its token opens now. app_can() asks this first, and the agent's own
 * role after it. More than one part re-creates it: copy the last text whole. rules-never.test.ts and
 * agents-never.test.ts each fail when their line is lost.
 * (One `if` at a time: only the agents' role may call app_agent_may().)
 */
create or replace function app_ceiling(p_module text, p_action text) returns boolean
language plpgsql stable as $$
begin
  if public.app_in_rules_role() then
    return false;
  end if;
  if public.app_in_agent_role() then
    if p_action <> 'view' then
      return false;
    end if;
    return public.app_agent_may('read:' || p_module);
  end if;
  -- (app_can() itself leaves an agent nothing but `view`, so only then is this left to ask. It is asked for
  -- every row somebody brings in.)
  return p_action <> 'view' or not public.app_person_is_agent();
end $$;

-- ------------------------------------------------------------------ what the agents' role may read
--
-- A few columns of a few tables. No tax number, phone, email, address, contact, note or payer's words. Beside
-- each table's own policies one more that can only take rows away: the token opens this area, now.
grant select (company_id, user_id, role_id, status, expires_at, is_agent) on memberships to axyon_agent;
grant select (company_id, role_id, module, action, scope) on role_permissions to axyon_agent;
grant select (id, company_id, code, name, payment_terms_days, archived_at) on clients to axyon_agent;
grant select (id, company_id, number, client_id, client, currency, issue_date, due_date, status, gross_minor, credited_minor) on invoices to axyon_agent;
grant select (company_id, invoice_id, amount_minor, withheld_income_tax_minor, withheld_vat_minor, reversed_at) on receipts to axyon_agent;
grant select (id, company_id, code, name, payment_terms_days, default_account, archived_at) on suppliers to axyon_agent;
grant select (id, company_id, number, supplier_id, supplier_reference, bill_date, due_date, status, gross_minor) on bills to axyon_agent;
grant select (id, company_id, amount_minor, arrived_on, state, origin, client_id) on arrivals to axyon_agent;

create policy agent_sees on memberships as restrictive for select to axyon_agent using (user_id = app_user_id());
create policy agent_sees on role_permissions as restrictive for select to axyon_agent using (role_id in (select m.role_id from memberships m where m.user_id = app_user_id()));
create policy agent_sees on clients as restrictive for select to axyon_agent using ((select app_can('clients', 'view')));
create policy agent_sees on invoices as restrictive for select to axyon_agent using ((select app_can('invoices', 'view')));
-- (For what an invoice still owes, and nothing else.)
create policy agent_sees on receipts as restrictive for select to axyon_agent using ((select app_can('invoices', 'view')));
create policy agent_sees on suppliers as restrictive for select to axyon_agent using ((select app_can('bills', 'view')));
create policy agent_sees on bills as restrictive for select to axyon_agent using ((select app_can('bills', 'view')));
create policy agent_sees on arrivals as restrictive for select to axyon_agent using ((select app_can('payments', 'view')));

-- ------------------------------------------------------------------ who may run the agents
--
-- Exactly the new grants SYSTEM_ROLES gives each standard role (services/permissions.ts;
-- test/upgrade-backfill.test.ts checks it), as 0066 does. Only inserts.
do $$
declare
  grants text[] := array['Accountant:agents:view', 'Owner:agents:view', 'Owner:agents:create', 'Owner:agents:edit', 'Owner:agents:approve', 'Owner:agents:export', 'Owner:agents:delete', 'Owner:agents:admin'];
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

-- ------------------------------------------------------------------ and on every table, last

do $$
declare
  t text;
begin
  for t in
    select c.relname from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
       and exists (select 1 from unnest(array['axyon_app', 'axyon_provisioner']) as r(role)
                    where has_any_column_privilege(r.role, c.oid, 'INSERT') or has_any_column_privilege(r.role, c.oid, 'UPDATE') or has_table_privilege(r.role, c.oid, 'DELETE'))
     order by 1
  loop
    execute format('create trigger no_agent_writes before insert or update or delete on %I for each statement execute function app_no_agent_writes()', t);
  end loop;
end $$;

commit;
