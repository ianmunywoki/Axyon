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
-- Also here (security review of pull request 78):
--   * M1: an invitation written through the hole before this ran would still let someone in. Every open
--     invitation these rules would refuse is called off below, each with a line in the audit log.
--   * L2: inviting and removing the person who invites wait for each other.
--   * L3: one address, whatever dot ends its domain, is one account.
--
-- Forward-safe: functions, triggers, one index and one narrower grant. The only rows changed are the
-- invitations called off; every other open one is accepted as before. Accounts that already differ
-- only by a final dot stay, and both sign in. Code from before this migration keeps working.
-- Rollback: drop the triggers `invitations_guard`, `invitations_no_truncate` and `users_one_address`,
-- re-create guard_membership from 0024, and grant update on memberships to axyon_app again. An
-- invitation called off stays so: send it again.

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
    -- L2: the company's own lock (lockCompany in services/books.ts), then the sender's membership. By SQL
    -- too, whoever is removing the sender either finds this invitation to call off, or has finished
    -- and what follows reads the sender as removed.
    perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
    perform 1 from memberships m where m.company_id = new.company_id and m.user_id = app_user_id() for share;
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
                where m.company_id = new.company_id and m.status = 'active' and rtrim(u.email, '.') = rtrim(new.email, '.')) then
      raise exception 'That person is already in this company' using errcode = '23505';
    end if;
    if exists (select 1 from invitations i where i.company_id = new.company_id and i.accepted_at is null and i.revoked_at is null
                  and rtrim(i.email, '.') = rtrim(new.email, '.')) then
      raise exception 'That address has an open invitation' using errcode = '23505';
    end if;
    new.created_at := now();
    return new;
  end if;

  if old.accepted_at is not null or old.revoked_at is not null then
    raise exception 'An invitation that was accepted or called off stays as it is' using errcode = '42501';
  end if;

  if current_user = 'axyon_provisioner' then
    if (to_jsonb(new) - 'accepted_at' - 'accepted_user_id') is distinct from (to_jsonb(old) - 'accepted_at' - 'accepted_user_id')
       or new.accepted_at is distinct from now() or old.expires_at <= now() or old.expires_at > old.created_at + interval '7 days'
       -- The same address (users_one_address, below). Where two old accounts differ only by a final dot,
       -- it is for the one spelled as the invitation is.
       or not exists (select 1 from users u where u.id = new.accepted_user_id and rtrim(u.email, '.') = rtrim(old.email, '.')
                         and (u.email = old.email or not exists (select 1 from users x where x.email = old.email))) then
      raise exception 'An invitation is accepted once, while it is open, by the person it was sent to' using errcode = '42501';
    end if;
    return new;
  end if;

  if (to_jsonb(new) - 'revoked_at') is distinct from (to_jsonb(old) - 'revoked_at') or new.revoked_at is null then
    raise exception 'An invitation is called off, and nothing else about it changes' using errcode = '42501';
  end if;
  -- By whoever may invite; or with the change itself, by the person who has just changed the sender's
  -- role or taken them out (revokeInvitationsBy in services/team.ts). "Just" is this transaction: the
  -- sender's membership is a row this transaction wrote. guard_membership let it write that row, and
  -- writes none for a change that changes nothing (review, L1).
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
--   * an update that changes neither role nor status needs users:edit or users:delete, and writes
--     nothing (it used to be let through for anyone, and 0001 granted every column, so any member
--     could rewrite when another had joined).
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
    return null;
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

-- ------------------------------------------------------------------ one address, one account
--
-- "ian@radd.co.ke." and "ian@radd.co.ke" are one mailbox: a dot may end any domain. They could be two
-- accounts, so a second could be made to take an invitation meant for the first (review, L3). A new
-- account is refused when its address is another's but for that dot. A trigger and not a unique index:
-- accounts that are already there are left alone, and both can sign in (services/auth.ts).
create index users_address on users (rtrim(email, '.'));

create or replace function guard_user_address() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() or (tg_op = 'UPDATE' and new.email = old.email) then
    return new;
  end if;
  -- Two at the same moment wait for each other, and the second then sees the first.
  perform pg_advisory_xact_lock(hashtextextended('address:' || rtrim(new.email, '.'), 0));
  if exists (select 1 from users u where rtrim(u.email, '.') = rtrim(new.email, '.') and u.id <> new.id) then
    raise exception 'There is an account with that address already' using errcode = '23505';
  end if;
  return new;
end $$;

create trigger users_one_address before insert or update of email on users
  for each row execute function guard_user_address();

-- ------------------------------------------------------------------ invitations already open (review, M1)
--
-- What the hole let through still stands: a forged invitation, waiting, would let its writer in. So
-- every open one that guard_invitation would refuse today is called off. One in someone else's name
-- breaks no other rule, so it is known by what is missing: inviting has always written its line in
-- the audit log (services/team.ts), in the same transaction and the sender's name. A real one called
-- off by mistake is sent again; the log says which, and why. FORCE is lifted as 0024 does it.
do $$
declare
  t text;
  tables text[] := array['invitations', 'memberships', 'roles', 'role_permissions', 'companies', 'users', 'stock_settings', 'audit_log'];
  n int;
begin
  foreach t in array tables loop
    execute format('alter table %I no force row level security', t);
  end loop;

  with open_ones as (
    select i.*, c.owner_user_id = i.invited_by as by_owner, r.name as role_name
      from invitations i join companies c on c.id = i.company_id join roles r on r.id = i.role_id
     where i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
  ), sender_can as (
    select m.company_id, m.user_id, p.module, p.action
      from memberships m join role_permissions p on p.role_id = m.role_id and p.company_id = m.company_id and p.scope = 'all'
     where m.status = 'active' and m.user_id in (select o.invited_by from open_ones o)
  ), wrong as (
    select o.id, o.company_id, o.email, o.role_name,
           case
             when not exists (select 1 from sender_can s where s.company_id = o.company_id and s.user_id = o.invited_by and s.module = 'users' and s.action in ('create', 'admin'))
               then 'the person it is from may not invite people'
             when not exists (select 1 from audit_log a where a.company_id = o.company_id and a.action = 'team.invited' and a.target_id = o.id::text and a.actor_id = o.invited_by)
               then 'nothing records that it was sent'
             when not o.by_owner and lower(btrim(o.role_name)) = 'owner'
               then 'only the company owner invites an Owner'
             when not o.by_owner and exists (
                    select 1 from role_permissions g
                     where g.role_id = o.role_id
                       and (not exists (select 1 from sender_can s where s.company_id = o.company_id and s.user_id = o.invited_by and s.module = g.module and s.action in (g.action, 'admin'))
                            or (g.module in ('inventory', 'purchasing') and not coalesce((select x.enabled from stock_settings x where x.company_id = o.company_id), false))))
               then 'its role can do things the person it is from can not'
             when o.expires_at > o.created_at + interval '7 days' or o.created_at > now()
               then 'it lasts longer than seven days'
             when o.email !~ '^[^[:space:]@,;<>"]+@[^[:space:]@,;<>"]+\.[^[:space:]@,;<>"]+$'
               then 'it is not to one plain email address'
             when exists (select 1 from memberships m join users u on u.id = m.user_id
                           where m.company_id = o.company_id and m.status = 'active' and rtrim(u.email, '.') = rtrim(o.email, '.'))
               then 'that person is already in the company'
           end as reason
      from open_ones o
  ), called_off as (
    update invitations i set revoked_at = now() from wrong w where i.id = w.id and w.reason is not null
    returning i.id, i.company_id, w.email, w.role_name, w.reason
  )
  insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
  select k.company_id, null, 'team.invitation_revoked', 'invitation', k.id::text,
         jsonb_build_object('email', k.email, 'role', k.role_name, 'reason', k.reason, 'by', 'Axyon''s upgrade (0057)')
    from called_off k;
  get diagnostics n = row_count;
  if n > 0 then
    raise warning 'Migration 0057: % open invitation(s) that today''s rules would refuse were called off. The audit log says which and why ("team.invitation_revoked"); send again any that were meant', n;
  end if;

  foreach t in array tables loop
    execute format('alter table %I force row level security', t);
  end loop;
end $$;

commit;
