-- Axyon: the database records that it belongs to a private deployment.
--
-- Until now "this deployment runs one company and public sign-up is closed" lived only in the API's
-- settings. An API started against the same database with those settings missing (a typing slip, a
-- restore to a new host) would have opened sign-up and let a second company in beside the first.
--
-- private_deployment holds at most one row. `npm run provision` writes it in the transaction that
-- creates the company. While the row exists:
--   - the database refuses every new company, for every role (trigger on companies, SQLSTATE P0010);
--   - the row cannot be changed or removed by any role, the tables' owner included;
--   - the API refuses sign-up, and refuses to start with settings that do not say private.
-- A database with no row behaves exactly as before: the open platform, any number of companies.
--
-- Making a private deployment open again is therefore a deliberate act by a database administrator
-- (a migration that drops the triggers below), never something a setting or an application role can do.
--
-- Forward-safe: one new table, two functions and four triggers. No existing row is changed. Code
-- from before this migration keeps working against it: it never names the table, and on a database
-- with no row the trigger on companies lets every insert through.
--
-- A database that already holds a never-charged company and nothing else (set up with
-- `npm run provision` before this migration) is recorded as private here. Run this migration as the
-- role that ran the earlier ones, which owns the tables: axyon_owner through the migration runner
-- (an ordinary role, held to row-level security like everyone else), or an administrator. Any other
-- role cannot read every company, and the migration stops rather than guess.

begin;

create table private_deployment (
  -- At most one row: the primary key can hold only the value true.
  only_row        boolean primary key default true check (only_row),
  company_id      uuid not null unique references companies(id),
  provisioned_at  timestamptz not null default now()
);

-- No row-level security here, on purpose. The row says nothing about any tenant (one company id and
-- a time), and the checks below must always see it: a policy that hid it from a role would turn the
-- check off for that role. Access is by grant alone, and only the provisioner has any.
revoke all on private_deployment from public;
grant select, insert on private_deployment to axyon_provisioner;

-- Creating a company and recording a private deployment exclude each other through one advisory
-- lock, 7018001 (the same number as PROVISION_LOCK in packages/api/src/services/onboarding.ts):
-- every company insert holds it shared until its transaction ends, and the record takes it
-- exclusive. So the record waits for sign-ups already under way and then counts them, and a
-- sign-up that arrives while the record is being written waits and then finds it.

-- A private deployment has one company. Once it is recorded, no role can add another.
create or replace function refuse_company_beside_private() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- The check below must see a record committed a moment ago. Only READ COMMITTED takes a fresh
  -- look for each statement; under a stricter level it would look at an old picture and pass.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: a company can only be created in a READ COMMITTED transaction' using errcode = 'P0010';
  end if;
  perform pg_advisory_xact_lock_shared(7018001);
  if exists (select 1 from private_deployment) then
    raise exception 'Axyon: this database belongs to a private deployment, so it holds one company only' using errcode = 'P0010';
  end if;
  return new;
end $$;

create trigger companies_not_beside_private before insert on companies
  for each row execute function refuse_company_beside_private();

-- The record is accepted only for a database that holds exactly one company, and names it. Runs as
-- the role that inserts: axyon_provisioner, which sees every company (policy "provision" in 0002),
-- or the role running this migration.
create or replace function guard_private_deployment() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  n int;
begin
  if tg_op <> 'INSERT' then
    raise exception 'Axyon: % on private_deployment is not allowed; a private deployment stays private', tg_op using errcode = 'P0010';
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: a private deployment can only be recorded in a READ COMMITTED transaction' using errcode = 'P0010';
  end if;
  perform pg_advisory_xact_lock(7018001);
  select count(*) into n from companies;
  if n <> 1 or not exists (select 1 from companies where id = new.company_id) then
    raise exception 'Axyon: a private deployment has exactly one company; this database holds %', n using errcode = 'P0010';
  end if;
  return new;
end $$;

create trigger private_deployment_one_company before insert on private_deployment
  for each row execute function guard_private_deployment();
create trigger private_deployment_fixed before update or delete on private_deployment
  for each row execute function guard_private_deployment();
-- TRUNCATE skips row triggers, so it is refused separately.
create trigger private_deployment_no_truncate before truncate on private_deployment
  for each statement execute function guard_private_deployment();

-- A deployment set up before this migration: one company, never charged, and nothing else.
do $$
declare
  all_companies int;
  free_company uuid;
  free_companies int;
begin
  -- FORCE ROW LEVEL SECURITY holds the tables' owner to the policies, under which it sees no company.
  -- The migration runner's owner is an ordinary role (no superuser, no BYPASSRLS), so for this look,
  -- and for the record that may follow it, the owner is let past the policies of these two tables
  -- only, and held to them again before the block ends. ALTER TABLE locks both tables until this
  -- transaction ends, so no other session ever sees them without FORCE; if anything here fails, the
  -- whole migration is rolled back, FORCE included. Only the tables' owner (or an administrator) can
  -- do this: any other role stops here.
  alter table companies no force row level security;
  alter table subscriptions no force row level security;
  -- With row security off, a role that still cannot read every row gets an error here instead of a
  -- short count, so this never records (or skips) a deployment on a partial view.
  perform set_config('row_security', 'off', true);
  select count(*) into all_companies from companies;
  select count(*), (array_agg(c.id))[1] into free_companies, free_company
    from companies c join subscriptions s on s.id = c.subscription_id where s.no_charge;
  perform set_config('row_security', 'on', true);
  if free_companies = 1 and all_companies = 1 then
    -- Its check counts the companies as this role, so it runs before FORCE is back.
    insert into private_deployment (company_id) values (free_company);
  elsif free_companies > 0 then
    -- A never-charged company beside others: the state this migration exists to prevent. It is
    -- left unrecorded for a person to settle; the API will refuse to start as private on it.
    raise warning 'Axyon: % never-charged company(ies) among % companies; no private deployment was recorded', free_companies, all_companies;
  end if;
  -- As migration 0001 left them.
  alter table companies force row level security;
  alter table subscriptions force row level security;
end $$;

commit;
