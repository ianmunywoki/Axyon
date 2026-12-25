-- 0072: AI agents (part AG-1; docs/DECISIONS.md, 25 Dec 2026, "AG-1"; waves 2 and 3 design, section 9).
--
-- The ground: an agent is never taken for a person.
--   * axyon_agent: a database role that agents work in. It is made here with NOTHING: no table, no
--     function that writes. In this role, and for an agent in any other, app_can() says no.
--   * An agent has an address nobody can sign up with (@agents.invalid), and can be given no password
--     and no session, by any role.
--   * An agent writes nothing in a person's role: a trigger on every table that the app's role or the
--     joining role may write. (A grant doesn't hold everything: any member may write a to-do of their
--     own, or a line in the audit log.) A test on the catalogue asks for it on every table that comes later.
--
-- axyon_agent is made by deploy/postgres/bootstrap.sql. The migration owner may not create roles in
-- production, so on a database made before this migration, run bootstrap.sql again first.
--
-- Forward-safe: functions, triggers and one check. No row is changed. For every person each answer is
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

/**
 * What a grant may never do, whatever the role says. A rule: nothing (0065). An agent: nothing, in its
 * own role or in anyone else's. app_can() asks this first. More than one part re-creates it: copy the
 * last text whole. rules-never.test.ts and agents-never.test.ts each fail when their line is lost.
 */
create or replace function app_ceiling(p_module text, p_action text) returns boolean
language plpgsql stable as $$
begin
  if public.app_in_rules_role() then
    return false;
  end if;
  if public.app_in_agent_role() then
    return false;
  end if;
  return not public.app_person_is_agent();
end $$;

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
