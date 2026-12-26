-- Separate database logins: what the database itself holds (part DL-1; docs/DECISIONS.md, 26 Dec 2026,
-- "Separate database logins"; L9 of the review of pull request 52, a go-live requirement).
--
-- Until now the API signed in to the database as one login that could take every role. Now each kind of work
-- has a login of its own (deploy/postgres/bootstrap.sql), and only two may take axyon_app: axyon_api for the
-- requests of people signed in, and axyon_system_api for work that is nobody's (a background job, or what a
-- payment provider tells us). Many of the database's guards let "no person" through as system work. So:
--
--   * On a login that may take axyon_app and is not axyon_system_api, there is no company while no person is
--     set. Every table's policy asks `company_id = app_company_id()`, so nothing of a company's is seen or
--     written there as system work. It asks what the login MAY TAKE, not what it is called: one that nobody
--     named, made by hand or by a later part, does no system work either.
--   * On axyon_system_api there is never a person, whatever the setting says.
--
-- A server that still has one login, or has gone back to one, is told by that login's being able to take
-- axyon_worker, and there every answer is what it was. So this can be applied long before the logins are
-- separated (deploy/db-logins.sh --separate) and stays in place if they are joined again (--rejoin). The same
-- for a superuser, whom the tests and the development database sign in as.
--
-- What this does not do: SQL on the people's login can still name any person and any company. That is part
-- DL-2, and it comes before a second company.
--
-- Forward-safe: two functions of 0001 re-created whole. No table, no row, no guard and no policy is touched.
-- Rollback: revert the code and leave this in place.

begin;

do $$
begin
  if current_setting('server_version_num')::int < 160000 then
    raise exception 'Axyon needs PostgreSQL 16 or later (production runs 17): before it, the database can''t say which role a login may switch to.' using errcode = '0A000';
  end if;
end $$;

-- `session_user` is the login itself, also inside a function that runs with its owner's rights, and no ordinary
-- login can change it. By to_regrole, and "no" where the answer is null: a role that is missing is one that
-- nobody may take. Its bare name would be an error in every policy.

create or replace function app_company_id() returns uuid
language sql stable as $$
  select case
    when nullif(pg_catalog.current_setting('app.user_id', true), '') is null
     and session_user <> 'axyon_system_api'
     and coalesce(pg_catalog.pg_has_role(session_user, pg_catalog.to_regrole('axyon_app')::oid, 'SET'), false)
     and not coalesce(pg_catalog.pg_has_role(session_user, pg_catalog.to_regrole('axyon_worker')::oid, 'SET'), false)
    then null
    else nullif(pg_catalog.current_setting('app.company_id', true), '')::uuid
  end
$$;

create or replace function app_user_id() returns uuid
language sql stable as $$
  select case when session_user <> 'axyon_system_api' then nullif(pg_catalog.current_setting('app.user_id', true), '')::uuid end
$$;

commit;
