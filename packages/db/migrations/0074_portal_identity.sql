-- 0074: the client portal, part 1 (PT-1; design section 6 of waves 2 and 3, the plan and Fable's
-- reading of it; docs/DECISIONS.md, 25 Dec 2026, "The client portal").
--
-- STEP 1 OF THE PART: the two database roles, and nothing they can use yet.
--
--   * axyon_portal: what a client signed in to the portal acts as. It holds no right on any table,
--     ever. It may call the portal's functions, and there are none yet.
--   * axyon_portal_reader: owns those functions, so they run with ITS rights: named columns of named
--     tables, under row-level security. Not with the schema owner's, which pass every guard, read every
--     column, and use every policy written for the owner. (The approved design had them run as the owner,
--     held by a policy on every table: rows were held, columns were not.)
--
-- A new table or column is therefore closed to clients until somebody grants it. The test
-- portal-reads-register.test.ts fails until somebody has also written down why.
--
-- HOW A LATER MIGRATION CREATES ONE OF THE PORTAL'S FUNCTIONS. Only this way:
--   select set_config('axyon.back_to', current_user, true);
--   grant create on schema public to axyon_portal_reader;
--   set local role axyon_portal_reader;
--     create function portal_x(...) ... security definer set search_path = public, pg_temp ...;
--     revoke all on function portal_x(...) from public;
--     grant execute on function portal_x(...) to axyon_portal;
--   do $$ begin execute format('set local role %I', current_setting('axyon.back_to')); end $$;
--   revoke create on schema public from axyon_portal_reader;
-- The revoke stands INSIDE the reader's role: said by the schema's owner it only warns, and everybody
-- keeps the right to call the function.
--
-- WHAT THE NAMES MEAN (checked by the test, and by the API each time it starts):
--   * every function whose name begins with portal_ belongs to axyon_portal_reader, and it owns nothing else;
--   * the ones with their owner's rights (security definer) are exactly those axyon_portal may call;
--   * the others run with the caller's rights and are for the reader's own use, in its functions and policies;
--   * a function the reader calls that runs with the schema owner's rights begins with for_portal_.
--
-- Forward-safe: no table, no row, no policy and nobody's rights change, but for five trigger functions
-- that everybody could call by name and nobody needs to. A trigger runs whoever may call its function.
-- Rollback: revert the code. The older API refuses to start while its login can reach a role it doesn't
-- know or the schema has a second owner: run deploy/postgres/portal-off.sql first (docs/DEPLOY.md).

begin;

do $$
declare
  missing text[] := array(select r from unnest(array['axyon_portal', 'axyon_portal_reader']) as r where not exists (select 1 from pg_roles where rolname = r));
  r text;
begin
  foreach r in array missing loop
    begin
      execute format('create role %I nologin', r);
    exception when insufficient_privilege then
      raise exception 'Role % does not exist, and the migration owner may not create it. Run deploy/postgres/bootstrap.sql again (it adds the client portal''s roles), then migrate.', r
        using errcode = '42501';
    end;
  end loop;
  -- The portal's functions are created as the reader, so whoever migrates must be able to become it.
  if not pg_has_role(current_user, 'axyon_portal_reader', 'MEMBER') then
    raise exception 'The migration owner % is not a member of axyon_portal_reader, which must own the client portal''s functions. Run deploy/postgres/bootstrap.sql again, then migrate.', current_user
      using errcode = '42501';
  end if;
end $$;

grant usage on schema public to axyon_portal, axyon_portal_reader;

-- Functions that run with their owner's rights and that everybody could call. All five are for a
-- trigger, so a call by name was refused already; from here on a definer function open to everybody is
-- open to outsiders too, so there is none.
revoke execute on function check_period_open(), hold_mail_when_off(), refuse_company_beside_private(), sync_employee_name(), tell_owner_of_mail() from public;

commit;
