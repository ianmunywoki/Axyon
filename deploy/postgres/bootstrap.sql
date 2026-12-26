-- Axyon: database roles and logins. Run by a database administrator, before the first migration.
-- Safe to run again. No password is written in this file, and none is set by it.
--
-- The bundled Postgres (deploy/docker-compose.yml) runs it by itself the first time it starts, as
-- the superuser, taking one password, axyon_owner's, from AXYON_OWNER_DB_PASSWORD. The API's logins get
-- theirs from deploy/db-logins.sh --make: until then none of them can sign in.
--
-- For a managed Postgres, or by hand, with psql 15 or later, connected to the axyon database:
--   psql "postgres://ADMIN@HOST:5432/axyon?sslmode=verify-full" -f deploy/postgres/bootstrap.sql
-- then set each login's password inside psql (only a hash is sent; nothing is shown, kept or logged):
--   \password axyon_owner
--   \password axyon_api            and the same for axyon_system_api, axyon_auth_api, axyon_public_api,
--                                  axyon_worker_api and axyon_joining_api
-- (If the administrator is not a superuser, it may first need GRANT axyon_owner TO <administrator>
-- to hand the schema over; revoke it afterwards.)
--
-- Roles:
--   axyon_owner  LOGIN. Owns the schema and runs the migrations (MIGRATION_DATABASE_URL), nothing
--                else. An ordinary role: not a superuser, no BYPASSRLS, can't create roles or
--                databases. The SECURITY DEFINER functions the migrations create run as this role,
--                so it must stay ordinary; the migration runner refuses anything else.
--   axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker,
--   axyon_rules
--                NOLOGIN. The API acts as one of these in each transaction (db.ts). The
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
--
-- The API's logins (packages/api/src/db-logins.ts). Each is LOGIN NOINHERIT and may take the one role beside
-- it and nothing else. None holds a right of its own: every query runs after SET LOCAL ROLE. So a fault in
-- SQL on one of them stays with that kind of work. The API checks all of it at start-up, and refuses to run
-- if it isn't so.
--   axyon_api          axyon_app            the requests of people signed in (DATABASE_URL)
--   axyon_system_api   axyon_app            work that is nobody's: background jobs, payment providers
--   axyon_auth_api     axyon_auth           sign-in, and every request's session
--   axyon_public_api   axyon_public         client links
--   axyon_worker_api   axyon_worker,        claiming background jobs, and companies' own rules
--                      axyon_rules
--   axyon_joining_api  axyon_provisioner    joining a company, and creating one
--
-- On a server from before this part, axyon_api may still take every role. This file adds the new logins and
-- leaves that as it is, so the API that is running carries on: deploy/db-logins.sh --separate takes the
-- others away, once that API has stopped (docs/DEPLOY.md, Updating).

\set ON_ERROR_STOP on

select 'create role axyon_owner login'
 where not exists (select from pg_roles where rolname = 'axyon_owner') \gexec

select format('create role %I nologin', r)
  from unnest(array['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker', 'axyon_rules']) as r
 where not exists (select from pg_roles where rolname = r) \gexec

select format('create role %I login noinherit', r)
  from unnest(array['axyon_api', 'axyon_system_api', 'axyon_auth_api', 'axyon_public_api', 'axyon_worker_api', 'axyon_joining_api']) as r
 where not exists (select from pg_roles where rolname = r) \gexec
select format('alter role %I noinherit', r)
  from unnest(array['axyon_api', 'axyon_system_api', 'axyon_auth_api', 'axyon_public_api', 'axyon_worker_api', 'axyon_joining_api']) as r \gexec

-- From PostgreSQL 16 each membership carries its own INHERIT option: say it explicitly. (Before 16 the
-- migrations stop: Axyon needs 16 or later.)
grant axyon_app to axyon_api, axyon_system_api with inherit false, set true;
grant axyon_auth to axyon_auth_api with inherit false, set true;
grant axyon_public to axyon_public_api with inherit false, set true;
grant axyon_worker, axyon_rules to axyon_worker_api with inherit false, set true;
grant axyon_provisioner to axyon_joining_api with inherit false, set true;

-- A floor under the limits the API sets itself. Twice the connections it opens, because at an update the old
-- API and the new one overlap. (axyon_api's share can be raised in deploy/.env, so it has no such limit.)
alter role axyon_system_api connection limit 4;
alter role axyon_auth_api connection limit 6;
alter role axyon_public_api connection limit 4;
alter role axyon_worker_api connection limit 4;
alter role axyon_joining_api connection limit 4;
-- A transaction left open and idle for a minute is ended: no request waits on anything outside inside one.
select format('alter role %I set idle_in_transaction_session_timeout = %L', r, '60s')
  from unnest(array['axyon_api', 'axyon_system_api', 'axyon_auth_api', 'axyon_public_api', 'axyon_worker_api', 'axyon_joining_api']) as r \gexec
-- Sign-in is asked at every request and client links by strangers: neither ever has long work.
alter role axyon_auth_api set statement_timeout = '10s';
alter role axyon_auth_api set lock_timeout = '5s';
alter role axyon_public_api set statement_timeout = '10s';

-- The schema belongs to axyon_owner; nobody else may create anything in it.
alter schema public owner to axyon_owner;
revoke create on schema public from public;

-- Only Axyon's logins (and administrators) may connect to this database.
select format('revoke all on database %I from public', current_database()) \gexec
select format('grant connect on database %I to axyon_owner, axyon_api, axyon_system_api, axyon_auth_api, axyon_public_api, axyon_worker_api, axyon_joining_api', current_database()) \gexec

-- The owner's password, when given through the environment (the bundled Postgres's first start).
\getenv owner_password AXYON_OWNER_DB_PASSWORD
\if :{?owner_password}
begin;
-- A statement that fails is written to the server's log whole. This one never is.
set local log_min_error_statement = 'panic';
set local log_statement = 'none';
set local log_min_duration_statement = -1;
alter role axyon_owner password :'owner_password';
commit;
\else
select 'axyon_owner was given no password here. If it has none yet: in psql, \password axyon_owner' as next_step;
\endif
\unset owner_password
