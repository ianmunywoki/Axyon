-- Axyon: may every database login take its own role, and no other? One line for each thing that is wrong, and
-- none when all is right. Reads only. Run by deploy/db-logins.sh --check, by restore.sh, and every night by
-- backup.sh, because an older bootstrap.sql run by mistake would join the logins again without a word.
-- The lists are those of packages/api/src/db-logins.ts (held to it by test/db-logins.test.ts).
--
-- A membership counts when it can be used: SET or INHERIT. The administrator of a managed PostgreSQL, who made
-- the roles, is listed as a member of each with neither. A superuser may take every role, and is passed over.
with expected (role, login) as (values
  ('axyon_app', 'axyon_api'), ('axyon_app', 'axyon_system_api'), ('axyon_auth', 'axyon_auth_api'), ('axyon_public', 'axyon_public_api'),
  ('axyon_worker', 'axyon_worker_api'), ('axyon_rules', 'axyon_worker_api'), ('axyon_provisioner', 'axyon_joining_api'), ('axyon_owner', 'axyon_restore')
), actual as (
  select r.rolname::text as role, m.rolname::text as login, bool_or(a.inherit_option) as inherits, m.rolsuper as super
    from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member
   where a.set_option or a.inherit_option
   group by r.rolname, m.rolname, m.rolsuper
), wrong (line) as (
  -- A role is missing from its login, or the login itself is missing.
  select format('%s can not take %s. Run: deploy/db-logins.sh --make', e.login, e.role) from expected e
   where exists (select 1 from pg_roles where rolname = e.role)
     and not exists (select 1 from actual a where a.role = e.role and a.login = e.login)
     and (e.login <> 'axyon_restore' or exists (select 1 from pg_roles where rolname = 'axyon_restore'))
  union all
  -- Someone else may take one of Axyon's roles.
  select format('%s can take %s, and must not. Run: revoke %s from %s;', a.login, a.role, quote_ident(a.role), quote_ident(a.login)) from actual a
   where a.role in (select role from expected) and not a.super
     and not exists (select 1 from expected e where e.role = a.role and e.login = a.login)
  union all
  -- Someone may take one of the logins itself, and with it whatever it may take.
  select format('%s can take %s, and must not. Run: revoke %s from %s;', a.login, a.role, quote_ident(a.role), quote_ident(a.login)) from actual a
   where a.role in (select login from expected union select 'axyon_backup') and not a.super
  union all
  -- One of Axyon's logins or roles may take something that isn't Axyon's.
  select format('%s can take %s, and must not. Run: revoke %s from %s;', a.login, a.role, quote_ident(a.role), quote_ident(a.login)) from actual a
   where a.login in (select login from expected union select role from expected) and a.role not in (select role from expected)
  union all
  -- The API's logins hold nothing until they take their role.
  select format('%s holds the rights of %s without taking it. Run: grant %s to %s with inherit false, set true;', a.login, a.role, quote_ident(a.role), quote_ident(a.login))
    from actual a join expected e on e.role = a.role and e.login = a.login where a.inherits and a.login <> 'axyon_restore'
  union all
  select format('%s can log in, and must not. Run: alter role %s nologin password null;', r.rolname, quote_ident(r.rolname)) from pg_roles r
   where r.rolname in (select role from expected where role <> 'axyon_owner') and r.rolcanlogin
  union all
  select format('%s has a power it must not have (superuser, bypassrls, createrole, createdb or replication)', r.rolname) from pg_roles r
   where (r.rolname in (select role from expected) or r.rolname in (select login from expected where login <> 'axyon_restore'))
     and (r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb or r.rolreplication)
)
select line from wrong order by line;
