-- Axyon: take the client portal's roles out of use, so that a version from before the migration portal_identity can run
-- (docs/DEPLOY.md, "Rolling back"). Run by a superuser, before the older version starts:
--
--   dc exec -T postgres psql -U postgres -d axyon < deploy/postgres/portal-off.sql
--
-- The older API refuses to start while its login can switch to a role it doesn't know, or while the schema
-- has a second owner. This takes away both, in one transaction, and closes every function of the portal to
-- everybody. No row is touched: people, access and the log stay as they are. Safe to run again.
-- Going forward again: portal-on.sql, then the newer version.
\set ON_ERROR_STOP on
begin;
do $$
declare
  f regprocedure;
begin
  -- Closed first, and only then given to the schema's owner: with that owner's rights an open one would be a hole.
  for f in select p.oid from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proowner = (select oid from pg_roles where rolname = 'axyon_portal_reader') loop
    execute format('revoke all on function %s from public, axyon_portal', f);
    execute format('alter function %s owner to axyon_owner', f);
    execute format('revoke all on function %s from public, axyon_portal, axyon_portal_reader', f);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'axyon_portal_api') then
    revoke axyon_portal from axyon_portal_api;
    alter role axyon_portal_api nologin;
  end if;
  -- Never granted by bootstrap.sql. In case somebody did.
  if exists (select 1 from pg_roles where rolname = 'axyon_api') then
    revoke axyon_portal, axyon_portal_reader from axyon_api;
  end if;
end $$;
select count(*) as portal_functions_still_open from pg_proc p
 where p.pronamespace = 'public'::regnamespace and p.proname like 'portal\_%' and (has_function_privilege('axyon_portal', p.oid, 'execute') or has_function_privilege('axyon_app', p.oid, 'execute'));
commit;
