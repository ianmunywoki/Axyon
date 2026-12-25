-- Axyon: database roles. Run once, by a database administrator, before the first migration.
-- Safe to run again. No password is written in this file.
--
-- The bundled Postgres (deploy/docker-compose.yml) runs it by itself the first time it starts, as
-- the superuser, taking the passwords from AXYON_OWNER_DB_PASSWORD, AXYON_API_DB_PASSWORD and
-- AXYON_PORTAL_DB_PASSWORD.
--
-- For a managed Postgres, or by hand, with psql 15 or later, connected to the axyon database:
--   psql "postgres://ADMIN@HOST:5432/axyon?sslmode=verify-full" -f deploy/postgres/bootstrap.sql
-- then set the passwords inside psql (only a hash is sent; nothing is shown, kept or logged):
--   \password axyon_owner
--   \password axyon_api
--   \password axyon_portal_api     (needed only once the client portal is switched on)
-- (If the administrator is not a superuser, it may first need GRANT axyon_owner TO <administrator>
-- to hand the schema over; revoke it afterwards.)
--
-- Roles:
--   axyon_owner  LOGIN. Owns the schema and runs the migrations (MIGRATION_DATABASE_URL), nothing
--                else. An ordinary role: not a superuser, no BYPASSRLS, can't create roles or
--                databases. The SECURITY DEFINER functions the migrations create run as this role,
--                so it must stay ordinary; the migration runner refuses anything else.
--   axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker
--                NOLOGIN. The API switches to one of these for each transaction (db.ts). The
--                migrations would create them too, but only a role allowed to create roles could:
--                creating them here means axyon_owner never needs that power.
--                axyon_worker (migration 0027) is the background worker's: it can read no table
--                and may only call a few narrow functions (claim a job, finish it, one "what is
--                due" question per job, recording what KRA returned for an eTIMS submission, and
--                taking and recording an email it sends (0031), which SQL run as axyon_app can't
--                do). A database made before 0027 gets it by running this
--                file again, before that migration (docs/DEPLOY.md, Updating).
--   axyon_portal NOLOGIN (migration portal_identity). What a client signed in to the portal acts as: it may call
--                the portal's functions and holds no right on any table. Only axyon_portal_api may
--                switch to it, never axyon_api.
--   axyon_portal_reader
--                NOLOGIN. Owns the portal's functions, so they run with its rights and not with
--                axyon_owner's: it may read named columns of named tables, under row-level security,
--                and nothing else. Only axyon_owner may become it (to create those functions). No
--                other login may, and the API refuses to start if one can.
--                A database made before that migration gets both, and the login below, by running this file
--                again, before that migration.
--   axyon_portal_api
--                LOGIN NOINHERIT, a member of axyon_portal alone: the portal's own connections
--                (AXYON_PORTAL_DATABASE_URL). So a fault in a page that outsiders reach never sits on a
--                connection that could switch to what staff act as. The limits below are a floor under
--                the ones the API sets itself.
--   axyon_api    LOGIN NOINHERIT, a member of the first five and of nothing else. The API's login
--                (DATABASE_URL). It holds no rights of its own: every query runs after SET LOCAL ROLE.
--                The API checks all of this at start-up and refuses to run if it isn't so.

\set ON_ERROR_STOP on

select 'create role axyon_owner login'
 where not exists (select from pg_roles where rolname = 'axyon_owner') \gexec

select format('create role %I nologin', r)
  from unnest(array['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker']) as r
 where not exists (select from pg_roles where rolname = r) \gexec

select format('create role %I nologin', r)
  from unnest(array['axyon_portal', 'axyon_portal_reader']) as r
 where not exists (select from pg_roles where rolname = r) \gexec

select 'create role axyon_api login noinherit'
 where not exists (select from pg_roles where rolname = 'axyon_api') \gexec
alter role axyon_api noinherit;

select 'create role axyon_portal_api login noinherit'
 where not exists (select from pg_roles where rolname = 'axyon_portal_api') \gexec
alter role axyon_portal_api login noinherit connection limit 8;
alter role axyon_portal_api set statement_timeout = '10s';
alter role axyon_portal_api set idle_in_transaction_session_timeout = '15s';

-- From PostgreSQL 16 each membership carries its own INHERIT option: say it explicitly.
select current_setting('server_version_num')::int >= 160000 as pg16 \gset
\if :pg16
grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker to axyon_api with inherit false, set true;
grant axyon_portal to axyon_portal_api with inherit false, set true;
-- So that a migration can create the portal's functions as the reader. Without its rights the rest of the time.
grant axyon_portal_reader to axyon_owner with inherit false, set true;
\else
grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker to axyon_api;
grant axyon_portal to axyon_portal_api;
grant axyon_portal_reader to axyon_owner;
\endif

-- The schema belongs to axyon_owner; nobody else may create anything in it.
alter schema public owner to axyon_owner;
revoke create on schema public from public;

-- Only Axyon's three logins (and administrators) may connect to this database.
select format('revoke all on database %I from public', current_database()) \gexec
select format('grant connect on database %I to axyon_owner, axyon_api, axyon_portal_api', current_database()) \gexec

-- Passwords, when given through the environment (the bundled Postgres's first start).
\getenv owner_password AXYON_OWNER_DB_PASSWORD
\getenv api_password AXYON_API_DB_PASSWORD
\if :{?owner_password}
alter role axyon_owner password :'owner_password';
\else
select 'axyon_owner has no password yet: in psql, run \password axyon_owner' as next_step;
\endif
\if :{?api_password}
alter role axyon_api password :'api_password';
\else
select 'axyon_api has no password yet: in psql, run \password axyon_api' as next_step;
\endif
-- Empty in the bundled Postgres until gen-secrets.sh has made it: then the portal's login has none, and can't sign in.
\getenv portal_password AXYON_PORTAL_DB_PASSWORD
\if :{?portal_password}
select :'portal_password' <> '' as portal_password_given \gset
\else
\set portal_password_given f
\endif
\if :portal_password_given
alter role axyon_portal_api password :'portal_password';
\else
select 'axyon_portal_api was given no password (the client portal needs one before it is switched on)' as next_step;
\endif
\unset owner_password
\unset api_password
\unset portal_password
