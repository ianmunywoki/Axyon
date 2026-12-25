-- Axyon: put back what portal-off.sql took out, before a version with the client portal starts again.
-- Run by a superuser, after bootstrap.sql (which gives the portal's login its role back):
--
--   dc exec -T postgres psql -U postgres -d axyon < deploy/postgres/portal-on.sql
--
-- It goes by the names (migration portal_identity): every function named portal_... belongs to axyon_portal_reader, and
-- the ones with their owner's rights are those a client's session may call. The API checks all of it as it
-- starts, and refuses if anything is not so. Safe to run again.
\set ON_ERROR_STOP on
begin;
do $$
declare
  f record;
begin
  for f in select p.oid::regprocedure as name, p.prosecdef as calls from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'portal\_%' loop
    execute format('alter function %s owner to axyon_portal_reader', f.name);
    execute format('revoke all on function %s from public', f.name);
    if f.calls then
      execute format('grant execute on function %s to axyon_portal', f.name);
    end if;
  end loop;
end $$;
commit;
