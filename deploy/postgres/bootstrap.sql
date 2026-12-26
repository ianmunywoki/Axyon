-- Axyon: database roles. Run once, by a database administrator, before the first migration.
-- Safe to run again. No password is written in this file.
--
-- The bundled Postgres (deploy/docker-compose.yml) runs it by itself the first time it starts, as
-- the superuser, taking the passwords from AXYON_OWNER_DB_PASSWORD and AXYON_API_DB_PASSWORD.
--
-- For a managed Postgres, or by hand, with psql 15 or later, connected to the axyon database:
--   psql "postgres://ADMIN@HOST:5432/axyon?sslmode=verify-full" -f deploy/postgres/bootstrap.sql
-- then set the two passwords inside psql (only a hash is sent; nothing is shown, kept or logged):
--   \password axyon_owner
--   \password axyon_api
-- (If the administrator is not a superuser, it may first need GRANT axyon_owner TO <administrator>
-- to hand the schema over; revoke it afterwards.)
--
-- Roles:
--   axyon_owner  LOGIN. Owns the schema and runs the migrations (MIGRATION_DATABASE_URL), nothing
--                else. An ordinary role: not a superuser, no BYPASSRLS, can't create roles or
--                databases. The SECURITY DEFINER functions the migrations create run as this role,
--                so it must stay ordinary; the migration runner refuses anything else.
--   axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker,
--   axyon_rules, axyon_reports
--                NOLOGIN. The API switches to one of these for each transaction (db.ts). The
--                migrations would create them too, but only a role allowed to create roles could:
--                creating them here means axyon_owner never needs that power.
--                axyon_worker (migration 0027) is the background worker's: it can read no table
--                and may only call a few narrow functions (claim a job, finish it, one "what is
--                due" question per job, recording what KRA returned for an eTIMS submission, and
--                taking and recording an email it sends (0031), which SQL run as axyon_app can't
--                do). A database made before 0027 gets it by running this
--                file again, before that migration (docs/DEPLOY.md, Updating).
--                axyon_rules (migration 0065) is what a company's automatic rules act in: it is
--                told no whenever a person's rights are asked for. The same goes for a database
--                made before 0065: run this file again first.
--                axyon_reports (migration 0070) is what built reports run in: it can read the report
--                views and nothing else, and write nothing. The same goes for a database made before
--                0070: run this file again first.
--   axyon_api    LOGIN NOINHERIT, a member of those seven and of nothing else. The API's login
--                (DATABASE_URL). It holds no rights of its own: every query runs after SET LOCAL ROLE.
--                The API checks all of this at start-up and refuses to run if it isn't so.

\set ON_ERROR_STOP on

select 'create role axyon_owner login'
 where not exists (select from pg_roles where rolname = 'axyon_owner') \gexec

select format('create role %I nologin', r)
  from unnest(array['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker', 'axyon_rules', 'axyon_reports']) as r
 where not exists (select from pg_roles where rolname = r) \gexec

select 'create role axyon_api login noinherit'
 where not exists (select from pg_roles where rolname = 'axyon_api') \gexec
alter role axyon_api noinherit;

-- From PostgreSQL 16 each membership carries its own INHERIT option: say it explicitly.
select current_setting('server_version_num')::int >= 160000 as pg16 \gset
\if :pg16
grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker, axyon_rules, axyon_reports to axyon_api with inherit false, set true;
\else
grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker, axyon_rules, axyon_reports to axyon_api;
\endif

-- The schema belongs to axyon_owner; nobody else may create anything in it.
alter schema public owner to axyon_owner;
revoke create on schema public from public;

-- Only Axyon's two logins (and administrators) may connect to this database.
select format('revoke all on database %I from public', current_database()) \gexec
select format('grant connect on database %I to axyon_owner, axyon_api', current_database()) \gexec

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
\unset owner_password
\unset api_password
