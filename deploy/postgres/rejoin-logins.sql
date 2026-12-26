-- Axyon: back to one login for everything, so that a version from before separate logins can run. Run by an
-- administrator FROM THE NEWER CHECKOUT, before the older version is checked out and while no API is running
-- (deploy/db-logins.sh --rejoin; docs/DEPLOY.md, "Rolling back"). Safe to run again. Undone by separate-logins.sql.
--
-- axyon_api gets its six roles back, and the new logins can't sign in any more. No row is touched, and
-- the migration stays: it answers as before wherever one login may take every role.
-- For a version from before migration 0065, also: revoke axyon_rules from axyon_api;
\set ON_ERROR_STOP on
begin;
grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker, axyon_rules to axyon_api with inherit false, set true;
select format('alter role %I nologin', r)
  from unnest(array['axyon_system_api', 'axyon_auth_api', 'axyon_public_api', 'axyon_worker_api', 'axyon_joining_api']) as r \gexec
commit;
select count(pg_terminate_backend(pid)) as connections_ended from pg_stat_activity
 where usename in ('axyon_system_api', 'axyon_auth_api', 'axyon_public_api', 'axyon_worker_api', 'axyon_joining_api');
