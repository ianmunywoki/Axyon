-- 0076: plans, seats, what payroll is used, and what a closed company may still do (part TB-1;
-- docs/DECISIONS.md, 25 Dec 2026, "TB-1"; waves 2 and 3 design, section 10).
--
--   1. THE PRICE LIST is data. This file writes the four plans' names and no amount. Ian publishes a list
--      with `npm run plans` (as the schema's owner, like a migration). A list is never edited: a new one
--      is a new version. Until there is one, nothing is priced and nothing is limited.
--   2. TERMS: what a company is on, and since when. Never edited; the last row holds.
--   3. SEATS, counted by the database from the grants people hold, in every place one can appear:
--      memberships, invitations and what a role can do. Always counted whole, under the company's lock.
--   4. PAYROLL USE: one row for each person and pay month, once ever.
--   5. CLOSED: a company whose subscription is suspended or has ended starts no new business. It keeps
--      everything it has. NOTHING IN THIS FILE CLOSES A COMPANY: the two functions that could are granted
--      to nobody (TB-2 will). A company that is never charged can't be closed at all.
--   6. The wizard's memory (company_setup), read by part TB-4.
--
-- Who may write: no role of the app holds INSERT or UPDATE on the tables of 1 to 4. They are written by
-- the functions here, or by the schema's owner.
--
-- Forward-safe: new tables, columns, functions and triggers. Every subscription gets one row of terms with
-- no version, so nobody's rights or limits change. The app's role can no longer read
-- subscriptions.billing_email, which nothing read.
-- Rollback: revert the code and leave this in place. If a price list is live, the older API says "something
-- went wrong" where this one says "no free seat". To lift the limit, as the schema's owner:
--   drop trigger memberships_seats_1 on memberships; drop trigger memberships_seats_2 on memberships;
--   drop trigger invitations_seats_1 on invitations; drop trigger invitations_seats_2 on invitations;
--   drop trigger role_permissions_seats_1 on role_permissions; drop trigger role_permissions_seats_2 on role_permissions;

begin;

-- ============================================================================================
-- 1. The price list
-- ============================================================================================

create table plans (
  code        text primary key check (code in ('starter', 'growth', 'business', 'enterprise')),
  name        text not null check (length(trim(name)) between 1 and 40),
  -- Whether a company may take it by itself. The others are agreed with RADD.
  self_serve  boolean not null,
  sort        int not null unique
);
insert into plans (code, name, self_serve, sort) values
  ('starter', 'Starter', true, 1), ('growth', 'Growth', true, 2), ('business', 'Business', true, 3), ('enterprise', 'Enterprise', false, 4);

create table plan_versions (
  plan_code             text not null references plans(code),
  version               int not null check (version > 0),
  -- For the whole year, and for one month. Both typed by Ian: neither is worked out from the other.
  yearly_minor          bigint check (yearly_minor between 1 and 1000000000000),
  monthly_minor         bigint check (monthly_minor between 1 and 1000000000000),
  -- How many people. Empty: agreed with each company.
  seats                 int check (seats between 1 and 10000),
  -- For each person paid, each month.
  payroll_person_minor  bigint not null check (payroll_person_minor between 0 and 1000000000000),
  vat_included          boolean not null,
  effective_from        date not null,
  published_by          text not null check (length(trim(published_by)) between 1 and 120),
  published_at          timestamptz not null default now(),
  primary key (plan_code, version),
  check ((yearly_minor is null) = (monthly_minor is null))
);

create trigger plan_versions_final before update or delete on plan_versions for each row execute function forbid_change();
create trigger plan_versions_no_truncate before truncate on plan_versions for each statement execute function forbid_change();
create trigger plans_no_truncate before truncate on plans for each statement execute function forbid_change();

alter table plans enable row level security;
alter table plans force row level security;
alter table plan_versions enable row level security;
alter table plan_versions force row level security;
-- Read and written by the functions below, which run as the owner of this schema, and by nobody else.
create policy price_list on plans for select to current_user using (true);
create policy price_list on plan_versions for select to current_user using (true);
create policy publish on plan_versions for insert to current_user with check (true);

/** The day it is in Nairobi. */
create or replace function nairobi_today() returns date
language sql stable as $$
  select (now() at time zone 'Africa/Nairobi')::date
$$;

/**
 * A new price list: an array of {plan, yearlyMinor, monthlyMinor, seats, payrollPersonMinor, vatIncluded,
 * effectiveFrom}. Whole or not at all: every plan a company may take by itself, priced and with its seats.
 * Granted to nobody: `npm run plans` calls it as the schema's owner.
 */
create or replace function publish_plans(p_list jsonb, p_by text) returns int
language plpgsql set search_path = public, pg_temp as $$
declare
  p plans;
  item jsonb;
  last plan_versions;
  below plan_versions;
  made plan_versions;
  n int := 0;
begin
  if not app_owner_session() then
    raise exception 'A price list is published by the schema''s owner' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('price list', 0));
  for p in select * from plans order by sort loop
    item := null;
    if (select count(*) from jsonb_array_elements(p_list) e where e->>'plan' = p.code) > 1 then
      raise exception 'The list names % twice', p.name using errcode = 'PPLAN';
    end if;
    select e into item from jsonb_array_elements(p_list) e where e->>'plan' = p.code;
    if item is null then
      if p.self_serve then
        raise exception 'The list leaves out %', p.name using errcode = 'PPLAN';
      end if;
      continue;
    end if;
    if p.self_serve and (item->>'yearlyMinor' is null or item->>'monthlyMinor' is null or item->>'seats' is null) then
      raise exception '% needs a price for a year, a price for a month, and its number of people', p.name using errcode = 'PPLAN';
    end if;
    select * into last from plan_versions v where v.plan_code = p.code order by v.version desc limit 1;
    if (item->>'effectiveFrom')::date < greatest(nairobi_today(), last.effective_from) then
      raise exception 'A price list starts today or later, and not before the one it follows' using errcode = 'PPLAN';
    end if;
    insert into plan_versions (plan_code, version, yearly_minor, monthly_minor, seats, payroll_person_minor, vat_included, effective_from, published_by)
    values (p.code, coalesce(last.version, 0) + 1, (item->>'yearlyMinor')::bigint, (item->>'monthlyMinor')::bigint, (item->>'seats')::int,
            (item->>'payrollPersonMinor')::bigint, (item->>'vatIncluded')::boolean, (item->>'effectiveFrom')::date, trim(p_by))
    returning * into made;
    if p.self_serve then
      if below.plan_code is not null and (made.yearly_minor < below.yearly_minor or made.monthly_minor < below.monthly_minor or made.seats < below.seats) then
        raise exception '% costs less, or takes fewer people, than the plan below it', p.name using errcode = 'PPLAN';
      end if;
      below := made;
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function publish_plans(jsonb, text) from public;

/** What each plan costs and holds now: the newest version whose day has come. Never who published it, or what is still to come. */
create or replace function live_plans() returns table (code text, name text, self_serve boolean, version int, yearly_minor bigint, monthly_minor bigint, seats int, payroll_person_minor bigint, vat_included boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select p.code, p.name, p.self_serve, v.version, v.yearly_minor, v.monthly_minor, v.seats, v.payroll_person_minor, v.vat_included
    from plans p
    cross join lateral (select * from plan_versions x where x.plan_code = p.code and x.effective_from <= nairobi_today() order by x.version desc limit 1) v
   order by p.sort
$$;
revoke all on function live_plans() from public;
grant execute on function live_plans() to axyon_app, axyon_public;

-- ============================================================================================
-- 2. What a company is on
-- ============================================================================================

alter table companies add constraint companies_id_subscription_key unique (id, subscription_id);

create table subscription_terms (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null,
  subscription_id  uuid not null,
  seq              int not null check (seq > 0),
  plan_code        text not null references plans(code),
  -- Empty: from before there was a price list. No price agreed, no limit.
  plan_version     int,
  -- Empty until the company chooses how to pay.
  cycle            text check (cycle in ('yearly', 'monthly')),
  -- Agreed with RADD by hand, for this company: people, what each year or month costs, and a discount until a day.
  seats_agreed     int check (seats_agreed between 1 and 10000),
  price_agreed_minor bigint check (price_agreed_minor between 0 and 1000000000000),
  discount_bp      int check (discount_bp between 1 and 10000),
  discount_until   date,
  how              text not null check (how in ('sign_up', 'chosen', 'agreed', 'upgrade')),
  by_user          uuid references users(id),
  by_name          text check (length(trim(by_name)) between 1 and 120),
  at               timestamptz not null default now(),
  unique (subscription_id, seq),
  foreign key (company_id, subscription_id) references companies (id, subscription_id),
  foreign key (plan_code, plan_version) references plan_versions (plan_code, version),
  check ((discount_bp is null) = (discount_until is null)),
  check ((how = 'chosen') = (by_user is not null) and (how = 'agreed') = (by_name is not null)),
  check (how <> 'chosen' or (plan_version is not null and cycle is not null)),
  check (how = 'agreed' or (seats_agreed is null and price_agreed_minor is null and discount_bp is null))
);

create trigger subscription_terms_final before update or delete on subscription_terms for each row execute function forbid_change();
create trigger subscription_terms_no_truncate before truncate on subscription_terms for each statement execute function forbid_change();
alter table subscription_terms enable row level security;
alter table subscription_terms force row level security;
-- What a company pays is for its owner and whoever keeps its settings, not for everyone in it.
create policy terms_read on subscription_terms for select using (company_id = app_company_id() and (app_is_company_owner() or app_can('settings', 'edit')));
create policy terms_functions on subscription_terms for all to current_user using (company_id = app_company_id()) with check (company_id = app_company_id());
grant select on subscription_terms to axyon_app;

-- The address bills go to is not everyone's to read. The other columns stay as they were.
revoke select on subscriptions from axyon_app;
grant select (id, workspace_id, plan, status, trial_ends_at, created_at, no_charge) on subscriptions to axyon_app;

/** The terms that hold now, for the current company. For the functions below. */
create or replace function terms_now() returns subscription_terms
language sql stable security definer set search_path = public, pg_temp as $$
  select t from subscription_terms t where t.company_id = app_company_id() order by t.seq desc limit 1
$$;
revoke all on function terms_now() from public;

/** A new company starts on the plan it named, at today's version if there is a price list. It has agreed to no price: it chooses later. */
create or replace function first_terms() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.company_id', true), '');
begin
  perform set_config('app.company_id', new.id::text, true);
  insert into subscription_terms (company_id, subscription_id, seq, plan_code, plan_version, how)
  select new.id, s.id, 1, s.plan, (select l.version from live_plans() l where l.code = s.plan and not s.no_charge), 'sign_up'
    from subscriptions s where s.id = new.subscription_id;
  perform set_config('app.company_id', kept, true);
  return null;
end $$;
revoke all on function first_terms() from public;
create trigger companies_first_terms after insert on companies for each row execute function first_terms();

/** For the Plan page: what the company is on, for whoever may read its terms. */
create or replace function my_plan() returns table (code text, name text, version int, cycle text, how text, since timestamptz, yearly_minor bigint, monthly_minor bigint, price_agreed_minor bigint,
                                                    payroll_person_minor bigint, vat_included boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select t.plan_code, p.name, t.plan_version, t.cycle, t.how, t.at, v.yearly_minor, v.monthly_minor, t.price_agreed_minor, v.payroll_person_minor, v.vat_included
    from terms_now() t join plans p on p.code = t.plan_code left join plan_versions v on v.plan_code = t.plan_code and v.version = t.plan_version
   where app_is_company_owner() or app_can('settings', 'edit')
$$;
revoke all on function my_plan() from public;
grant execute on function my_plan() to axyon_app;

-- ============================================================================================
-- 3. Seats
-- ============================================================================================

-- What stood when the current transaction first touched a seat. Joining closes an invitation and then adds
-- a membership; changing a role takes its grants out and puts others in. Compared one statement at a time,
-- a company already over its limit could do neither. Not a count to read: that is app_seats_used().
create table company_seats (
  company_id  uuid primary key references companies(id),
  before      int not null,
  tx          xid8 not null
);
create trigger company_seats_no_truncate before truncate on company_seats for each statement execute function forbid_change();
alter table company_seats enable row level security;
alter table company_seats force row level security;
create policy seats_functions on company_seats for all to current_user using (company_id = app_company_id()) with check (company_id = app_company_id());

/**
 * Seats in use in the current company. A seat is a person who can do or see something through their role:
 * an active member, or an open invitation, whose role holds a grant over all records. One person whose
 * role only views is free. An AI agent takes none. A membership with an end still to come takes one.
 * Grants for stock and orders count before the company holds goods: switching goods on adds nobody.
 */
create or replace function app_seats_used() returns int
language sql stable security definer set search_path = public, pg_temp as $$
  with people as (
    select m.role_id from memberships m
     where m.company_id = app_company_id() and m.status = 'active' and not m.is_agent and (m.expires_at is null or m.expires_at > now())
    union all
    select i.role_id from invitations i
     where i.company_id = app_company_id() and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
  ), kinds as (
    select g.grants, g.beyond from people p
     cross join lateral (select count(*) as grants, count(*) filter (where r.action <> 'view') as beyond
                           from role_permissions r where r.company_id = app_company_id() and r.role_id = p.role_id and r.scope = 'all') g
  )
  select (count(*) filter (where grants > 0) - least(1, count(*) filter (where grants > 0 and beyond = 0)))::int from kinds
$$;
revoke all on function app_seats_used() from public;
grant execute on function app_seats_used() to axyon_app;

/** How many seats the company may use. Empty: no limit (never charged, no price list yet, or agreed without one). */
create or replace function app_seat_limit() returns int
language sql stable security definer set search_path = public, pg_temp as $$
  select case when s.no_charge then null else coalesce(t.seats_agreed, (select v.seats from plan_versions v where v.plan_code = t.plan_code and v.version = t.plan_version)) end
    from terms_now() t join subscriptions s on s.id = t.subscription_id
$$;
revoke all on function app_seat_limit() from public;
grant execute on function app_seat_limit() to axyon_app;

/**
 * No seat beyond the plan's. For each statement that could add one: before it, the company's own lock (as
 * lockCompany in services/books.ts takes it), so that whoever is second counts the first; after it, a count.
 * Only adding is refused. Nobody is ever put out: a company over its limit keeps its people.
 */
create or replace function hold_seats() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c uuid := app_company_id();
  held company_seats;
  allowed int;
  used int;
begin
  -- With no company set, the row policies of these three tables let nothing be written (tested).
  if c is null or app_owner_session() then
    return null;
  end if;
  -- A company being made: its roles come before its first person.
  if not exists (select 1 from memberships m where m.company_id = c) then
    return null;
  end if;
  if tg_when = 'BEFORE' then
    if current_setting('transaction_isolation') <> 'read committed' then
      raise exception 'Axyon: who is in a company changes in a read committed transaction' using errcode = '25001';
    end if;
    perform pg_advisory_xact_lock(hashtextextended(c::text, 0));
    insert into company_seats as s (company_id, before, tx) values (c, app_seats_used(), pg_current_xact_id())
      on conflict (company_id) do update set before = excluded.before, tx = excluded.tx where s.tx <> excluded.tx;
    return null;
  end if;
  allowed := app_seat_limit();
  if allowed is null then
    return null;
  end if;
  used := app_seats_used();
  select * into held from company_seats s where s.company_id = c and s.tx = pg_current_xact_id();
  if used > allowed and used > coalesce(held.before, 0) then
    raise exception 'Every seat on this plan is in use' using errcode = 'PSEAT';
  end if;
  return null;
end $$;
revoke all on function hold_seats() from public;

do $$
declare
  t text;
begin
  foreach t in array array['memberships', 'invitations', 'role_permissions'] loop
    execute format('create trigger %I before insert or update or delete on %I for each statement execute function hold_seats()', t || '_seats_1', t);
    execute format('create trigger %I after insert or update or delete on %I for each statement execute function hold_seats()', t || '_seats_2', t);
  end loop;
end $$;

/**
 * The owner chooses a plan and how to pay. `p_seen` is the version whose price was on the screen: compared,
 * never priced from. Refused when more seats are in use than the plan has. The same choice again changes nothing.
 */
create or replace function choose_plan(p_plan text, p_cycle text, p_seen int) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c uuid := app_company_id();
  live record;
  cur subscription_terms;
begin
  if c is null or not app_is_company_owner() then
    raise exception 'Only the company owner chooses the plan' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(c::text, 0));
  if (select s.no_charge from subscriptions s join companies x on x.subscription_id = s.id where x.id = c) then
    raise exception 'This company is never charged, so it has no plan to choose' using errcode = 'PPLAN';
  end if;
  select * into live from live_plans() l where l.code = p_plan and l.self_serve;
  if live.code is null or p_cycle is null or p_cycle not in ('yearly', 'monthly') then
    raise exception 'That plan can''t be chosen' using errcode = 'PPLAN';
  end if;
  if p_seen is distinct from live.version then
    raise exception 'The prices changed' using errcode = 'PPRIC';
  end if;
  if app_seats_used() > live.seats then
    raise exception 'More seats are in use than that plan has' using errcode = 'PSEAT';
  end if;
  cur := terms_now();
  if cur.how = 'agreed' then
    raise exception 'These terms were agreed by hand' using errcode = 'PPLAN';
  end if;
  if (cur.plan_code, cur.plan_version, cur.cycle) is not distinct from (live.code, live.version, p_cycle) then
    return false;
  end if;
  insert into subscription_terms (company_id, subscription_id, seq, plan_code, plan_version, cycle, how, by_user)
  values (c, cur.subscription_id, cur.seq + 1, live.code, live.version, p_cycle, 'chosen', app_user_id());
  update subscriptions set plan = live.code where id = cur.subscription_id;
  insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
  values (c, app_user_id(), 'plan.chosen', 'subscription', cur.subscription_id::text, jsonb_build_object('plan', live.code, 'version', live.version, 'cycle', p_cycle, 'from', cur.plan_code));
  return true;
end $$;
revoke all on function choose_plan(text, text, int) from public;
grant execute on function choose_plan(text, text, int) to axyon_app;

/**
 * Terms agreed with RADD by hand (Enterprise, a founding company). Granted to nobody: `npm run plans` calls
 * it as the schema's owner. The company sees them on its Plan page and in its audit log.
 */
create or replace function agree_terms(p_company uuid, p_terms jsonb, p_by text) returns int
language plpgsql set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.company_id', true), '');
  cur subscription_terms;
  made subscription_terms;
begin
  if not app_owner_session() then
    raise exception 'Terms are agreed by the schema''s owner' using errcode = '42501';
  end if;
  perform set_config('app.company_id', p_company::text, true);
  perform pg_advisory_xact_lock(hashtextextended(p_company::text, 0));
  cur := terms_now();
  if cur.id is null or (select s.no_charge from subscriptions s where s.id = cur.subscription_id) then
    raise exception 'There is no company with that id that is charged' using errcode = 'PPLAN';
  end if;
  insert into subscription_terms (company_id, subscription_id, seq, plan_code, plan_version, cycle, seats_agreed, price_agreed_minor, discount_bp, discount_until, how, by_name)
  values (p_company, cur.subscription_id, cur.seq + 1, p_terms->>'plan', (select l.version from live_plans() l where l.code = p_terms->>'plan'), p_terms->>'cycle',
          (p_terms->>'seats')::int, (p_terms->>'priceMinor')::bigint, (p_terms->>'discountBp')::int, (p_terms->>'discountUntil')::date, 'agreed', trim(p_by))
  returning * into made;
  update subscriptions set plan = made.plan_code where id = cur.subscription_id;
  insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
  values (p_company, null, 'plan.agreed', 'subscription', cur.subscription_id::text, jsonb_build_object('plan', made.plan_code, 'version', made.plan_version, 'cycle', made.cycle,
          'seats', made.seats_agreed, 'price', made.price_agreed_minor, 'discountBp', made.discount_bp, 'discountUntil', made.discount_until, 'by', made.by_name));
  perform set_config('app.company_id', kept, true);
  return made.seq;
end $$;
revoke all on function agree_terms(uuid, jsonb, text) from public;

-- ============================================================================================
-- 4. What payroll is used
-- ============================================================================================

create table usage_payroll (
  company_id     uuid not null,
  -- The month they were paid for. One person counts once for it, whenever its run is approved.
  period         text not null check (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  employee_id    uuid not null,
  -- The month it was counted in: the bill it belongs to. The database's own clock, never the run's.
  counted_month  text not null check (counted_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  counted_at     timestamptz not null default now(),
  primary key (company_id, period, employee_id),
  foreign key (employee_id, company_id) references employees (id, company_id)
);
create index usage_payroll_month on usage_payroll (company_id, counted_month);
create trigger usage_payroll_final before update or delete on usage_payroll for each row execute function forbid_change();
create trigger usage_payroll_no_truncate before truncate on usage_payroll for each statement execute function forbid_change();
alter table usage_payroll enable row level security;
alter table usage_payroll force row level security;
create policy usage_read on usage_payroll for select using (company_id = app_company_id() and (app_is_company_owner() or app_can('payroll', 'view')));
grant select on usage_payroll to axyon_app;

-- For the two functions below alone: these policies are for the owner of this schema, by name.
create policy usage_scan on usage_payroll for all to current_user using (current_setting('app.usage_scan', true) = 'on') with check (current_setting('app.usage_scan', true) = 'on');
create policy usage_scan on pay_runs for select to current_user using (current_setting('app.usage_scan', true) = 'on');
create policy usage_scan on pay_run_lines for select to current_user using (current_setting('app.usage_scan', true) = 'on');

/** Which companies have an approved pay run with someone in it not counted yet. Ids, and nothing else. */
create or replace function payroll_use_companies() returns setof uuid
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.usage_scan', 'on', true);
  return query
    select distinct l.company_id from pay_run_lines l join pay_runs r on r.id = l.run_id and r.company_id = l.company_id
     where r.status = 'approved' and not exists (select 1 from usage_payroll u where u.company_id = l.company_id and u.period = r.period and u.employee_id = l.employee_id);
  perform set_config('app.usage_scan', '', true);
exception when others then
  perform set_config('app.usage_scan', '', true);
  raise;
end $$;

/** Count them, for the company set. Answers how many rows it added. A second run adds none. A company that is never charged is not counted. */
create or replace function count_payroll_use() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  n int := 0;
begin
  if app_company_id() is null or coalesce((select s.no_charge from subscriptions s join companies c on c.subscription_id = s.id where c.id = app_company_id()), true) then
    return 0;
  end if;
  perform set_config('app.usage_scan', 'on', true);
  insert into usage_payroll (company_id, period, employee_id, counted_month)
  select distinct l.company_id, r.period, l.employee_id, to_char(nairobi_today(), 'YYYY-MM')
    from pay_run_lines l join pay_runs r on r.id = l.run_id and r.company_id = l.company_id
   where r.status = 'approved' and r.company_id = app_company_id()
  on conflict do nothing;
  get diagnostics n = row_count;
  perform set_config('app.usage_scan', '', true);
  return n;
exception when others then
  perform set_config('app.usage_scan', '', true);
  raise;
end $$;
revoke all on function payroll_use_companies() from public;
revoke all on function count_payroll_use() from public;
grant execute on function payroll_use_companies(), count_payroll_use() to axyon_worker;

-- ============================================================================================
-- 5. Closed
-- ============================================================================================

alter table subscriptions
  add column closed_at timestamptz,
  add column closed_why text check (closed_why in ('unpaid', 'ended')),
  add constraint subscriptions_closed_whole check ((closed_at is null) = (closed_why is null)),
  add constraint subscriptions_no_charge_never_closes check (not no_charge or closed_at is null);
grant select (closed_at, closed_why) on subscriptions to axyon_app;

/** The current company is closed to new business. A trial that is over, or a late payment, closes nothing. */
create or replace function company_is_closed() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from companies c join subscriptions s on s.id = c.subscription_id where c.id = app_company_id() and s.closed_at is not null)
$$;
revoke all on function company_is_closed() from public;
grant execute on function company_is_closed() to axyon_app, axyon_provisioner, axyon_public, axyon_rules, axyon_worker;

/** Close, or open again. Granted to nobody: part TB-2 gives them to its own job. Doing it twice changes nothing. */
create or replace function close_company(p_company uuid, p_why text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.company_id', true), '');
  n int;
begin
  perform set_config('app.company_id', p_company::text, true);
  update subscriptions s set closed_at = now(), closed_why = p_why from companies c where c.id = p_company and s.id = c.subscription_id and s.closed_at is null;
  get diagnostics n = row_count;
  if n > 0 then
    insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values (p_company, null, 'subscription.closed', 'company', p_company::text, jsonb_build_object('why', p_why));
  end if;
  perform set_config('app.company_id', kept, true);
  return n > 0;
end $$;

create or replace function reopen_company(p_company uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.company_id', true), '');
  n int;
begin
  perform set_config('app.company_id', p_company::text, true);
  update subscriptions s set closed_at = null, closed_why = null from companies c where c.id = p_company and s.id = c.subscription_id and s.closed_at is not null;
  get diagnostics n = row_count;
  if n > 0 then
    insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values (p_company, null, 'subscription.reopened', 'company', p_company::text, '{}'::jsonb);
  end if;
  perform set_config('app.company_id', kept, true);
  return n > 0;
end $$;
revoke all on function close_company(uuid, text) from public;
revoke all on function reopen_company(uuid) from public;

/** For the worker: which of these companies are closed. One at a time, so nothing reads subscriptions across companies. */
create or replace function closed_among(p_companies uuid[]) returns setof uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.company_id', true), '');
  c uuid;
begin
  foreach c in array p_companies loop
    perform set_config('app.company_id', c::text, true);
    if company_is_closed() then
      return next c;
    end if;
  end loop;
  perform set_config('app.company_id', kept, true);
end $$;
revoke all on function closed_among(uuid[]) from public;
grant execute on function closed_among(uuid[]) to axyon_worker;

/**
 * A closed company starts no new business. This holds what starts it; the API refuses every other write but
 * those on its list (OPEN_WHILE_CLOSED in services/plans.ts): people and pay, tax on what was already sold,
 * taking someone's access away, the plan itself.
 */
create or replace function guard_company_open() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not app_owner_session() and company_is_closed() then
    raise exception 'This company is closed to new work' using errcode = 'PSHUT';
  end if;
  return null;
end $$;

do $$
declare
  t text;
begin
  foreach t in array array['invoices', 'quotes', 'recurring_invoices', 'recurring_invoice_drafts', 'bills', 'purchase_orders', 'journal_requests', 'clients',
                           'suppliers', 'projects', 'crm_leads', 'crm_deals', 'tickets', 'import_batches', 'attachments', 'invitations'] loop
    execute format('create trigger %I before insert on %I for each statement execute function guard_company_open()', t || '_company_open', t);
  end loop;
end $$;

-- ============================================================================================
-- 6. The setup wizard's memory (TB-4)
-- ============================================================================================

-- Only what the records can't say: that a step was put off, and what was answered about VAT. The answer is
-- written with the answer itself, by the service that saves Company details.
create table company_setup (
  company_id  uuid not null references companies(id),
  step        text not null check (step in ('company', 'pay', 'client', 'etims', 'invoice', 'records', 'look', 'accounts', 'people', 'goods', 'plan')),
  state       text not null check (state in ('open', 'skipped', 'answered')),
  answer      text check (answer in ('yes', 'no', 'not_sure')),
  by_user     uuid not null references users(id),
  at          timestamptz not null default now(),
  primary key (company_id, step),
  check ((state = 'answered') = (answer is not null)),
  check (answer is null or step = 'company')
);
create trigger company_setup_no_truncate before truncate on company_setup for each statement execute function forbid_change();
alter table company_setup enable row level security;
alter table company_setup force row level security;
create policy company_isolation on company_setup using (company_id = app_company_id()) with check (company_id = app_company_id());
grant select, insert (company_id, step, state, answer), update (state, answer) on company_setup to axyon_app;

create or replace function guard_company_setup() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if app_owner_session() then
    return new;
  end if;
  if app_user_id() is null or not app_can('settings', 'edit') then
    raise exception 'Your role does not allow setting up the company' using errcode = '42501';
  end if;
  -- "No" to VAT is not kept beside details that say "yes".
  if new.answer is not null and (new.answer = 'yes') is distinct from (select c.vat_registered from companies c where c.id = new.company_id) then
    raise exception 'The answer about VAT is what Company details say' using errcode = '23514';
  end if;
  new.by_user := app_user_id();
  new.at := now();
  return new;
end $$;
create trigger company_setup_guard before insert or update on company_setup for each row execute function guard_company_setup();

-- ============================================================================================
-- Everyone who is here already
-- ============================================================================================

-- One row of terms for each company, with no version: no price agreed and no limit, as today. FORCE is
-- lifted for this look and put back, as 0024 does it.
do $$
declare
  t text;
  tables text[] := array['companies', 'subscriptions', 'subscription_terms'];
  companies_n int;
  terms_n int;
begin
  foreach t in array tables loop
    execute format('alter table %I no force row level security', t);
  end loop;
  insert into subscription_terms (company_id, subscription_id, seq, plan_code, how)
  select c.id, s.id, 1, s.plan, 'upgrade' from companies c join subscriptions s on s.id = c.subscription_id;
  select count(*) into companies_n from companies;
  select count(*) into terms_n from subscription_terms;
  if companies_n <> terms_n then
    raise exception 'Migration 0076: % companies but % rows of terms', companies_n, terms_n;
  end if;
  foreach t in array tables loop
    execute format('alter table %I force row level security', t);
  end loop;
end $$;

commit;
