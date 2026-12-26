-- Axyon: each login keeps its own role and no other. Run by an administrator after bootstrap.sql, while no
-- API is running (deploy/db-logins.sh --separate does it, after `docker compose stop api`). Safe to run again.
-- Undone by rejoin-logins.sql.
\set ON_ERROR_STOP on
begin;
revoke axyon_auth, axyon_provisioner, axyon_public, axyon_worker, axyon_rules from axyon_api;
select format('alter role %I login', r)
  from unnest(array['axyon_system_api', 'axyon_auth_api', 'axyon_public_api', 'axyon_worker_api', 'axyon_joining_api']) as r \gexec
commit;
