-- 0057: who gets into a company, and as what (docs/DECISIONS.md, 24 Dec 2026, "The invitation guard").
--
-- Until now `invitations` (0005) had only the company check. By SQL as the app's own role, any
-- member wrote an invitation to any role, the Owner role included, with a link of their own, and
-- accepted it: an Employee held every grant in the company. From here the database holds an
-- invitation to the rules services/team.ts has always had, and the role that joins people to a
-- company (axyon_provisioner) brings in only whoever an invitation names, as what it says.
--
-- Nothing changes who may do what. Beside the invitations, on the same road:
--   * memberships: `created_at` (the "joined" date) could be rewritten by any member, and the
--     provisioner's role was let through whatever it wrote. Both closed in guard_membership (0024,
--     re-created here whole). What it asks of a person is as before.
--   * roles, role_permissions, companies.owner_user_id, users and sessions are already closed to
--     the app's role (0024's owner-only guard, 0004's guard, no grant): tested, not changed.
--
-- Forward-safe: functions, triggers and one narrower grant. No row is changed. Invitations open
-- today stay open and are accepted as before. Code from before this migration keeps working.
-- Rollback: drop the trigger `invitations_guard`, re-create guard_membership from 0024, and grant
-- update on memberships to axyon_app again. No data to restore.

begin;

/**
 * Nobody hands out more than they hold (assertRoleWithinReach in services/team.ts): every grant of
 * the role is one the signed-in person has. The company's owner is held to nothing. Stock and
 * purchase orders count for nobody until the company holds goods, as loadActor has it.
 */
create or replace function app_role_within_reach(p_role uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select app_is_company_owner() or not exists (
    select 1 from role_permissions rp
     where rp.role_id = p_role
       and (not app_can(rp.module, rp.action) or (rp.module in ('inventory', 'purchasing') and not app_stock_on()))
  )
$$;

/**
 * An invitation: written by the person inviting, allowed to invite (users:create), for a role within
 * their reach; the Owner role by the company's owner alone. Called off once, never brought back.
 * Accepted once, while it is open, by the person it was sent to, in the hands of the joining role,
 * which acts for no member. Nothing else about it ever changes.
 */
create or replace function guard_invitation() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if app_user_id() is null or new.invited_by is distinct from app_user_id() or not app_can('users', 'create') then
      raise exception 'Someone is invited by the person signed in, allowed to invite people' using errcode = '42501';
    end if;
    if new.accepted_at is not null or new.accepted_user_id is not null or new.revoked_at is not null then
      raise exception 'A new invitation is open' using errcode = '42501';
    end if;
    -- INVITE_DAYS in services/team.ts.
    if new.expires_at > now() + interval '7 days' then
      raise exception 'An invitation lasts seven days at most' using errcode = '42501';
    end if;
    if not app_is_company_owner() and (
         exists (select 1 from roles r where r.id = new.role_id and lower(btrim(r.name)) = 'owner')
         or not app_role_within_reach(new.role_id)) then
      raise exception 'That role can do things your role cannot. Ask the owner to give it.' using errcode = '42501';
    end if;
    -- EMAIL in services/validate.ts.
    if new.email !~ '^[^[:space:]@,;<>"]+@[^[:space:]@,;<>"]+\.[^[:space:]@,;<>"]+$' then
      raise exception 'An invitation goes to one plain email address' using errcode = '23514';
    end if;
    if exists (select 1 from memberships m join users u on u.id = m.user_id
                where m.company_id = new.company_id and m.status = 'active' and lower(u.email) = new.email) then
      raise exception 'That person is already in this company' using errcode = '23505';
    end if;
    new.created_at := now();
    return new;
  end if;

  if old.accepted_at is not null or old.revoked_at is not null then
    raise exception 'An invitation that was accepted or called off stays as it is' using errcode = '42501';
  end if;

  if current_user = 'axyon_provisioner' then
    if (to_jsonb(new) - 'accepted_at' - 'accepted_user_id') is distinct from (to_jsonb(old) - 'accepted_at' - 'accepted_user_id')
       or new.accepted_at is distinct from now() or old.expires_at <= now()
       -- The same mailbox: a private deployment drops a dot at the end of an address (canonicalEmail).
       or not exists (select 1 from users u where u.id = new.accepted_user_id and rtrim(lower(u.email), '.') = rtrim(old.email, '.')) then
      raise exception 'An invitation is accepted once, while it is open, by the person it was sent to' using errcode = '42501';
    end if;
    return new;
  end if;

  if (to_jsonb(new) - 'revoked_at') is distinct from (to_jsonb(old) - 'revoked_at') or new.revoked_at is null then
    raise exception 'An invitation is called off, and nothing else about it changes' using errcode = '42501';
  end if;
  -- By whoever may invite; or with the change itself, by the person who has just changed the sender's
  -- role or taken them out (revokeInvitationsBy in services/team.ts). "Just" is this transaction: the
  -- sender's membership is a row this transaction wrote, which guard_membership let it write.
  if not app_can('users', 'create') and not (
       (app_can('users', 'edit') or app_can('users', 'delete'))
       and exists (select 1 from memberships m
                    where m.company_id = old.company_id and m.user_id = old.invited_by and m.xmin = pg_current_xact_id()::xid)) then
    raise exception 'Your role does not allow calling off invitations' using errcode = '42501';
  end if;
  new.revoked_at := now();
  return new;
end $$;

create trigger invitations_guard before insert or update on invitations
  for each row execute function guard_invitation();
-- No role of the app holds DELETE. TRUNCATE skips row triggers, so it is refused for every role.
create trigger invitations_no_truncate before truncate on invitations
  for each statement execute function forbid_change();

-- ------------------------------------------------------------------ memberships
--
-- 0024's guard, whole, with these changes:
--   * the joining role is held to what it does: a new company's owner, as the first person in it,
--     in its Owner role; or whoever an invitation accepted in this transaction names, in its role;
--   * an update that changes neither role nor status needs users:edit or users:delete (it used to
--     be let through for anyone, and 0001 granted every column, so any member could rewrite when
--     another had joined).
-- What it asks of a person who changes a role or takes someone out is 0024's, word for word.
revoke update on memberships from axyon_app;
grant update (role_id, status) on memberships to axyon_app;

create or replace function guard_membership() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  owner_id uuid;
begin
  if is_schema_admin() then
    return coalesce(new, old);
  end if;
  if current_user = 'axyon_provisioner' then
    if tg_op = 'DELETE' or new.status <> 'active'
       or (tg_op = 'UPDATE' and (to_jsonb(new) - 'status' - 'role_id') is distinct from (to_jsonb(old) - 'status' - 'role_id'))
       or not (
         exists (select 1 from invitations i
                  where i.company_id = new.company_id and i.accepted_user_id = new.user_id and i.role_id = new.role_id and i.accepted_at = now())
         or (tg_op = 'INSERT'
             and not exists (select 1 from memberships m where m.company_id = new.company_id)
             and exists (select 1 from companies c where c.id = new.company_id and c.owner_user_id = new.user_id)
             and exists (select 1 from roles r where r.id = new.role_id and r.is_system and r.name = 'Owner'))) then
      raise exception 'Only an invitation accepted now adds someone to a company' using errcode = '42501';
    end if;
    return new;
  end if;
  if tg_op <> 'UPDATE' or (new.company_id, new.user_id, new.created_at) is distinct from (old.company_id, old.user_id, old.created_at) then
    raise exception 'Only joining by invitation adds someone to a company' using errcode = '42501';
  end if;
  select c.owner_user_id into owner_id from companies c where c.id = old.company_id;
  if old.user_id = owner_id or old.user_id = app_user_id() then
    raise exception 'Nobody changes the owner''s membership, or their own' using errcode = '42501';
  end if;
  if new.role_id is not distinct from old.role_id and new.status is not distinct from old.status then
    if not (app_can('users', 'edit') or app_can('users', 'delete')) then
      raise exception 'Your role does not allow changing roles' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.role_id is distinct from old.role_id and not app_can('users', 'edit') then
    raise exception 'Your role does not allow changing roles' using errcode = '42501';
  end if;
  if new.status is distinct from old.status and (new.status <> 'removed' or not app_can('users', 'delete')) then
    raise exception 'Only an invitation brings someone back; removing needs users:delete' using errcode = '42501';
  end if;
  if not app_is_company_owner() and (
       exists (select 1 from roles r where r.id in (old.role_id, new.role_id) and r.is_system and r.name = 'Owner')
       or exists (select 1 from role_permissions rp where rp.role_id in (old.role_id, new.role_id) and not app_can(rp.module, rp.action))) then
    raise exception 'That role can do things your role cannot. Ask the owner.' using errcode = '42501';
  end if;
  return new;
end $$;

commit;
