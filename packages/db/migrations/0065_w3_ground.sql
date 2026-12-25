-- 0065: the ground for wave 3: something that is not a person, acting with limited rights (part W3-00;
-- docs/DECISIONS.md, 25 Dec 2026, "W3-00"; waves 2 and 3 design, section 7.1).
--
--   * axyon_rules: a database role for automation's rules. It is made here with NOTHING: no table, no
--     function that writes. 0066 gives it the little a rule needs. In this role every question a guard
--     asks about a person's rights (app_can, the owner, the brand's keeper) is answered no. (app_can reads
--     two tables, which 0066 lets the role read; asked by the role itself before that, it is an error.)
--   * app_can() in its last form for wave 3. It counts a grant only while the membership has not
--     expired, and for an AI agent only `view`. Every condition it had stays, joined by "and": it can
--     answer no where it said yes, never the other way round. The same for the questions beside it.
--   * memberships.is_agent: a copy of users.is_agent, held to it by a key, so app_can() reads one table less.
--   * memberships.expires_at: empty for everyone, and nobody can set it yet (part TB-3 will).
--   * Four lists ask app_can() once and no longer once a row: same answer, sooner.
--   * audit_log.via_kind and via_id: what acted, beside whose name it acted in. Stamped by the
--     database, whatever the writer says.
--   * No AI agent can be brought into a company yet. app_can() alone doesn't hold one: some things any
--     member may write for themselves (a claim, a to-do). Part AG-1 gives agents a role of their own.
--   * `agent_proposal`: a limit key kept for AG-1, shown nowhere and changed by nobody.
--
-- axyon_rules is made by deploy/postgres/bootstrap.sql. The migration owner may not create roles in
-- production, so on a database made before this migration, run bootstrap.sql again first.
--
-- Forward-safe: new columns, functions, triggers, one longer list of keys. No row is changed, and
-- for everyone who is there today every answer is what it was (test/upgrade-w3-ground.test.ts).
-- Rollback: revert the code and leave this in place. FIRST run, as the administrator,
--   revoke axyon_rules from axyon_api;
-- because the older API refuses to start when its login can switch to a role it doesn't know. Use the
-- older bootstrap.sql from then on: this one would grant it again.

begin;

-- ------------------------------------------------------------------ the rules role

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'axyon_rules') then
    begin
      create role axyon_rules nologin;
    exception when insufficient_privilege then
      raise exception 'Role axyon_rules does not exist, and the migration owner may not create it. Run deploy/postgres/bootstrap.sql again (it adds axyon_rules), then migrate.'
        using errcode = '42501';
    end;
  end if;
end $$;

grant usage on schema public to axyon_rules;

/**
 * Is this work done with the rules role's rights? The one place that says so. Not `current_user`: inside
 * a function with its owner's rights that is the owner. The setting `role` stays as it was there.
 * It must also hold once each role has a login of its own (L9): a session that logged in as this role,
 * or as one that holds its rights without switching, has the setting at "none". An administrator holds
 * every role's rights, so that last question is not asked of one.
 */
create or replace function app_in_rules_role() returns boolean
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
begin
  if current_setting('role', true) = 'axyon_rules' or session_user = 'axyon_rules' then
    return true;
  end if;
  -- (By to_regrole: null, and so no, where the role was taken out again. Its name alone would be an error, for everyone.)
  if pg_has_role(session_user, to_regrole('axyon_rules'), 'USAGE') then
    return not (select r.rolsuper from pg_roles r where r.rolname = session_user);
  end if;
  return false;
end $$;

/** The run a rule is on: a setting of the session, as the person is. Empty for everything else. */
create or replace function app_run_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.run_id', true), '')::uuid
$$;

/** A rule's run is under way in this transaction, for this company and author. There are no runs before 0066. */
create or replace function app_rules_live() returns boolean
language sql stable as $$
  select false
$$;

/**
 * The schema's owner itself at work (a migration), or an administrator: not one of the app's roles, and
 * not a function that runs with the owner's rights, whoever called it. is_schema_admin() says yes to those.
 */
create or replace function app_owner_session() returns boolean
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  owner_name name := (select pg_get_userbyid(c.relowner) from pg_class c where c.oid = 'public.companies'::regclass);
begin
  return current_setting('role', true) in ('none', owner_name::text)
     and (session_user = owner_name or (select r.rolsuper from pg_roles r where r.rolname = session_user));
end $$;

-- ------------------------------------------------------------------ how long a membership lasts

alter table memberships add column expires_at timestamptz;
comment on column memberships.expires_at is 'After this the person is as someone who left. Empty: no end. Set by nobody yet (TB-3).';

-- Whether this member is an AI agent: users.is_agent, copied here by the database and written by nobody.
-- app_can() is asked for every row some lists read, and looking the person up in `users` each time made
-- it half as slow again (measured on PostgreSQL 16: docs/DECISIONS.md).
alter table memberships add column is_agent boolean not null default false;
alter table memberships no force row level security;
alter table users no force row level security;
update memberships m set is_agent = true from users u where u.id = m.user_id and u.is_agent;
-- The copy can't differ, whoever writes either of the two: a key holds it, and carries a change across. (A
-- trigger did at first. As the schema's owner, who sees no membership, it changed nothing and said nothing.)
alter table users add constraint users_id_agent_key unique (id, is_agent);
alter table memberships add constraint memberships_agent_copy foreign key (user_id, is_agent) references users (id, is_agent) on update cascade;
alter table memberships force row level security;
alter table users force row level security;

/** Three things no role of the app writes about who is in a company, and no function on its behalf: an end date, an AI agent, and which of the two someone is. */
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
    raise exception 'Axyon: no AI agent joins a company yet' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger memberships_ground before insert or update on memberships
  for each row execute function guard_membership_ground();

-- ------------------------------------------------------------------ what the guards ask
--
-- Each is re-created whole, from its last text: app_can from 0021, app_user_can from 0012,
-- app_is_company_owner from 0016, app_is_brand_keeper from 0004, app_is_member from 0058, member_can
-- from 0060. Conditions are added and none is taken away.

/**
 * What a rule may ever be allowed, whatever its author may: nothing. A part that gives rules a new step
 * re-creates this one, with the closed list its steps need, and leaves app_can alone.
 */
create or replace function app_ceiling(p_module text, p_action text) returns boolean
language sql stable as $$
  select not public.app_in_rules_role()
$$;

/** The person signed in holds this grant here, or the area's `admin`. Every guard rests on it. */
create or replace function app_can(p_module text, p_action text) returns boolean
language sql stable as $$
  select public.app_ceiling(p_module, p_action) and exists (
    select 1
      from public.memberships m
      join public.role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id
     where m.company_id = public.app_company_id() and m.user_id = public.app_user_id() and m.status = 'active'
       and (m.expires_at is null or m.expires_at > now())
       and (not m.is_agent or p_action = 'view')
       and rp.module = p_module and rp.action in (p_action, 'admin') and rp.scope = 'all'
  )
$$;

/** The same question, as the first receipts asked it. It had a copy of its own, which counted a grant over "own" records as one over all. */
create or replace function app_user_can(p_module text, p_action text) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select app_can(p_module, p_action)
$$;

/**
 * The person signed in registered this company, and is still in it. A rule they wrote is not them, and an
 * agent never is. (The rules role is answered before anything is read: it may not read companies, and an
 * error would be taken for a right its author lost.)
 */
create or replace function app_is_company_owner() returns boolean
language plpgsql stable as $$
begin
  if public.app_in_rules_role() then
    return false;
  end if;
  return exists (select 1 from public.companies c where c.id = public.app_company_id() and c.owner_user_id = public.app_user_id())
     and exists (select 1 from public.memberships m where m.company_id = public.app_company_id() and m.user_id = public.app_user_id() and m.status = 'active'
                    and (m.expires_at is null or m.expires_at > now()) and not m.is_agent)
     and not exists (select 1 from public.users u where u.id = public.app_user_id() and u.is_agent);
end $$;

create or replace function app_is_brand_keeper(company uuid) returns boolean
language plpgsql stable as $$
begin
  if public.app_in_rules_role() then
    return false;
  end if;
  return exists (
    select 1 from public.companies c
      join public.memberships m on m.company_id = c.id and m.user_id = public.app_user_id() and m.status = 'active'
       and (m.expires_at is null or m.expires_at > now()) and not m.is_agent
     where c.id = company and public.app_user_id() in (c.owner_user_id, c.brand_manager_id)
  );
end $$;

/** The person signed in is an active member of this company. (True in the rules role too: a rule's audit line is in its author's name.) */
create or replace function app_is_member() returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from memberships m where m.company_id = app_company_id() and m.user_id = app_user_id() and m.status = 'active'
                    and (m.expires_at is null or m.expires_at > now()))
$$;

/** Someone who still works here, as a person, and whose role holds the grant. app_can asks it of whoever is signed in. */
create or replace function member_can(p_company uuid, p_user uuid, p_module text, p_action text) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (
    select 1 from memberships m
      join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id and rp.scope = 'all'
     where m.company_id = p_company and m.user_id = p_user and m.status = 'active' and (m.expires_at is null or m.expires_at > now())
       and not m.is_agent and rp.module = p_module and rp.action in (p_action, 'admin'))
$$;

-- ------------------------------------------------------------------ asked once, not once a row
--
-- Four lists asked app_can() again for every row they read. The answer can't differ from row to row, so it
-- is asked once, as the newer policies do. The words are the same: who sees what is unchanged.
alter policy company_isolation on tickets
  using (company_id = app_company_id() and ((select app_can('desk', 'view')) or assignee_id = app_user_id() or created_by = app_user_id()));
alter policy task_read on tasks
  using (company_id = app_company_id() and ((select app_can('projects', 'view')) or assignee_id = app_user_id() or created_by = app_user_id()));
alter policy project_read on projects
  using (company_id = app_company_id()
         and ((select app_can('projects', 'view')) or exists (select 1 from tasks t where t.project_id = projects.id and t.assignee_id = app_user_id())));
alter policy time_read on time_entries
  using (company_id = app_company_id() and (user_id = app_user_id() or (select app_can('projects', 'view'))));

-- ------------------------------------------------------------------ what acted, on every audit line

alter table audit_log
  add column via_kind text check (via_kind in ('automation', 'agent')),
  add column via_id uuid,
  add constraint audit_log_via_whole check ((via_kind is null) = (via_id is null));

/**
 * What acted in the person's name. The writer has no say: whatever it sent is written over. A line from the
 * rules role belongs to a run that is under way; before 0066 there is none, so that role writes no line.
 */
create or replace function stamp_audit_via() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.via_kind := null;
  new.via_id := null;
  if app_in_rules_role() then
    if not app_rules_live() then
      raise exception 'Axyon: no rule is running' using errcode = '42501';
    end if;
    new.via_kind := 'automation';
    new.via_id := app_run_id();
  elsif exists (select 1 from users u where u.id = app_user_id() and u.is_agent) then
    new.via_kind := 'agent';
    new.via_id := app_user_id();
  end if;
  return new;
end $$;

create trigger audit_log_via before insert on audit_log for each row execute function stamp_audit_via();

-- ------------------------------------------------------------------ a limit kept for AI agents
--
-- The most an agent may put in one proposal. The key lists are 0029a's with one more; the reserved list is
-- 0060's with one more. AG-1 takes it off the reserved list.
alter table approval_limits drop constraint approval_limits_key_check;
alter table approval_limits add constraint approval_limits_key_check check (key in
  ('journal', 'stock_adjustment', 'asset_capitalisation', 'petty_cash', 'purchase_order', 'bank_charge_kept', 'fx_writeoff', 'agent_proposal'));
alter table approval_limit_changes drop constraint approval_limit_changes_key_check;
alter table approval_limit_changes add constraint approval_limit_changes_key_check check (key in
  ('journal', 'stock_adjustment', 'asset_capitalisation', 'petty_cash', 'purchase_order', 'bank_charge_kept', 'fx_writeoff', 'agent_proposal'));

create or replace function approval_limit_reserved_keys() returns text[]
language sql immutable as $$
  select array['purchase_order', 'fx_writeoff', 'agent_proposal']
$$;

commit;
