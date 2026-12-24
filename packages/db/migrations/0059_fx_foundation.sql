-- 0059: currency foundation (part FX-1; design 3.5 of waves 2 and 3, the plan, and the review of the
-- plan with its 21 instructions). docs/DECISIONS.md, "FX-1 Currency foundation".
--
-- THE RULE: every money column that exists stays KES cents. A foreign amount is written beside it,
-- never in its place, so every total, report and guard that exists reads what it read before.
--
--   * company_currencies: a row switches a currency on (USD only, for now). The company's owner alone.
--   * fx_rates: the day's rates, typed by people, versioned. A row never changes, for any role: a
--     correction is a new row, and the highest version is the day's rate.
--   * money_accounts may be in USD: a bank or Wise account on a ledger account of its own that never
--     had a line. One currency for life, for every role.
--   * journal_lines carry a foreign amount: always on a foreign account, never on any other but
--     receivables and payables (part FX-2).
--   * Which entry may carry one: journal_fx_rule_<source type>(journal_entries), beside 0029a's
--     journal_rule_<source type>. Here: `journal` and `reversal`. Later parts add their own function
--     and never re-create the guard.
--   * Doors closed until their part: an arrival (FX-3) and a statement (G2-16) on a foreign account.
--
-- FX-1 posts nothing by itself: not for a rate, not for switching USD on, not for opening an account.
--
-- Locks, always in this order: the company (the API's lockCompany, the same key), then the period
-- (0029a). Every guard that compares rows takes its locks first and reads in later statements, and is
-- refused outside read committed.
--
-- A later migration that writes journal lines itself as an ordinary schema owner must lift FORCE on
-- money_accounts first, as 0024 does: the line guard refuses what it can't see (it fails closed).
--
-- Needs 0029a, 0046 and 0052. Forward-safe: new tables, empty columns, one check widened, new functions and
-- triggers. Only 0052's two rules of money accounts are re-created, at the end. No temporary table, no
-- backfill. Error code: P0059.

begin;

-- ------------------------------------------------------------------ arithmetic

/**
 * Foreign cents to KES cents at a rate: exact, once for each line, half away from zero. The same as
 * toKes in the ledger package; a test holds the two equal. Refuses what it can't answer exactly.
 */
create or replace function fx_to_kes(p_minor bigint, p_rate numeric) returns bigint
language plpgsql immutable set search_path = public, pg_temp as $$
declare
  kes numeric;
begin
  if p_minor is null or p_minor < 0 or p_rate is null or not (p_rate > 0 and p_rate < 1000000) or p_rate <> round(p_rate, 6) then
    raise exception 'Axyon: that amount or rate can''t be turned into shillings' using errcode = 'P0059';
  end if;
  kes := round(p_minor * p_rate);
  -- The largest whole number the API can hold exactly.
  if kes > 9007199254740991 then
    raise exception 'Axyon: that amount is too large' using errcode = 'P0059';
  end if;
  return kes::bigint;
end $$;

/**
 * Is a figure more than p_percent away from the one it is compared with? |new - ref| x 100 > percent x ref,
 * in exact numbers, so exactly 5% is not over 5%. The same as fxBeyond in the ledger package.
 */
create or replace function fx_beyond(p_new numeric, p_ref numeric, p_percent int) returns boolean
language sql immutable as $$
  select abs(p_new - p_ref) * 100 > p_percent * p_ref
$$;

-- ------------------------------------------------------------------ which currencies are on

-- So a currency can name a default account of this company, in this currency.
alter table money_accounts add constraint money_accounts_id_company_currency unique (id, company_id, currency);

create table company_currencies (
  company_id                uuid not null references companies(id),
  currency                  char(3) not null check (currency = 'USD'),
  -- "How to pay" in this currency, shown to clients from part FX-2. Line breaks, and nothing else hidden.
  payment_instructions      text check (payment_instructions is null or (length(btrim(payment_instructions)) > 0 and length(payment_instructions) <= 500
                                        and payment_instructions !~ '[\u0001-\u0009\u000B-\u001F\u007F-\u009F]' and not has_hidden_characters(payment_instructions))),
  -- The account that receives it.
  default_money_account_id  uuid,
  enabled_by                uuid not null references users(id),
  enabled_at                timestamptz not null default now(),
  -- Null while the currency is on.
  disabled_at               timestamptz,
  updated_by                uuid not null references users(id),
  updated_at                timestamptz not null default now(),
  primary key (company_id, currency),
  foreign key (default_money_account_id, company_id, currency) references money_accounts (id, company_id, currency)
);

-- ------------------------------------------------------------------ the day's rates

create table fx_rates (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  currency     char(3) not null,
  rate_date    date not null check (rate_date >= date '2000-01-01'),
  -- The day's rate is the highest version. Given by the database.
  version      int not null check (version > 0),
  -- KES for one unit. The narrower bounds catch 12.9, 1290 and a rate typed upside down.
  -- Up to six decimals. Not numeric(18,6), which rounds a longer one without a word: it is refused.
  rate         numeric not null check (rate > 0 and rate < 1000000),
  -- cbk: the Central Bank's rate for the day, as the person read it. entered: any other. The same two
  -- words, with the same meaning, as invoices.fx_rate_source (0026).
  source       text not null check (source in ('cbk', 'entered')),
  note         text check (note is null or (length(btrim(note)) >= 3 and length(note) <= 100 and note !~ '[[:cntrl:]]' and not has_hidden_characters(note))),
  -- Whether the person typed it twice. The database can't know they did; it keeps that they said so.
  typed_twice  boolean not null default false,
  entered_by   uuid not null references users(id),
  entered_at   timestamptz not null default now(),
  unique (company_id, currency, rate_date, version),
  -- FX-2 and FX-3 point a key at all five, so the rate and date copied onto a document are this row's.
  unique (id, company_id, currency, rate_date, rate),
  foreign key (company_id, currency) references company_currencies (company_id, currency),
  constraint fx_rates_usd_range check (currency <> 'USD' or rate between 20 and 1000),
  constraint fx_rates_six_decimals check (scale(rate) <= 6),
  constraint fx_rates_note_needed check (note is not null or (source = 'cbk' and version = 1)),
  -- The Central Bank publishes none on a Saturday or a Sunday.
  constraint fx_rates_cbk_weekday check (source <> 'cbk' or extract(isodow from rate_date) < 6)
);

do $$
declare
  t text;
begin
  foreach t in array array['company_currencies', 'fx_rates'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
  end loop;
end $$;

create trigger company_currencies_no_delete before delete on company_currencies for each row execute function forbid_change();
-- For every role, the schema's owner included: a rate that was used stays as it was used.
create trigger fx_rates_append_only before update or delete on fx_rates for each row execute function forbid_change();

grant select on company_currencies, fx_rates to axyon_app;
grant insert (company_id, currency, payment_instructions, default_money_account_id) on company_currencies to axyon_app;
grant update (payment_instructions, default_money_account_id, disabled_at) on company_currencies to axyon_app;
grant insert (company_id, currency, rate_date, rate, source, note, typed_twice) on fx_rates to axyon_app;

-- ------------------------------------------------------------------ reading a rate

/**
 * The rate in force on a day: the current version for the newest date from five days before up to the
 * day itself (weekends and holidays), or no row. Never a later day, and never a guess. For the company
 * that is set, and nothing when none is: it does not lean on row-level security alone.
 */
create or replace function fx_rate_for(p_currency text, p_date date)
returns table (id uuid, rate_date date, version int, rate numeric)
language plpgsql stable set search_path = public, pg_temp as $$
begin
  if app_company_id() is null then
    return;
  end if;
  return query
    select r.id, r.rate_date, r.version, r.rate from fx_rates r
     where r.company_id = app_company_id() and r.currency = p_currency::char(3) and r.rate_date between p_date - 5 and p_date
     order by r.rate_date desc, r.version desc limit 1;
end $$;

/**
 * What a rate for a day is compared with (review of pull request 79, H1). Corrections can be corrected,
 * so comparing with other days' current rates alone lets two days walk each other up, 5% a step. Every
 * day therefore also counts by a rate that does not move with corrections: its first version, or the
 * last one the company's owner entered.
 *   * the day's own first version and its current one (`own`, `near`);
 *   * the nearest earlier and the nearest later day: current and fixed (`near`);
 *   * every day within 30 days either side: current and fixed;
 *   * the nearest earlier and later day that is `firm`: its fixed rate was typed on the day itself, or by
 *     the owner. Days filled in late can't then be compared only with other days filled in late.
 * `near` is held to 5% and 20%, the rest to 20%. The API asks this too, for its words.
 */
create or replace function fx_rate_compared(p_currency text, p_date date)
returns table (rate_date date, rate numeric, near boolean, own boolean, firm boolean)
language plpgsql stable set search_path = public, pg_temp as $$
declare
  owner uuid;
begin
  if app_company_id() is null then
    return;
  end if;
  select c.owner_user_id into owner from companies c where c.id = app_company_id();
  return query
    with r as (
      select x.rate_date as d, x.version as v, x.rate as k, x.entered_by is not distinct from owner as by_owner,
             x.entered_by is not distinct from owner or ((x.entered_at at time zone 'UTC') + interval '3 hours')::date = x.rate_date as on_time
        from fx_rates x where x.company_id = app_company_id() and x.currency = p_currency::char(3)
    ), cur as (select distinct on (r.d) r.d, r.k from r order by r.d, r.v desc),
    fixed as (select distinct on (r.d) r.d, r.k, r.on_time from r where r.v = 1 or r.by_owner order by r.d, r.by_owner desc, r.v desc),
    ends as (
      select max(f.d) filter (where f.d < p_date) as before, min(f.d) filter (where f.d > p_date) as after,
             max(f.d) filter (where f.d < p_date and f.on_time) as firm_before, min(f.d) filter (where f.d > p_date and f.on_time) as firm_after
        from fixed f)
    select a.d, a.k, coalesce(a.d = p_date or a.d = e.before or a.d = e.after, false), a.d = p_date,
           a.is_fixed and coalesce(a.d = e.firm_before or a.d = e.firm_after, false)
      from (select c.d, c.k, false as is_fixed from cur c
            union all select f.d, f.k, true from fixed f where f.d <> p_date
            union all select r.d, r.k, true from r where r.d = p_date and r.v = 1) a cross join ends e
     where a.d in (p_date, e.before, e.after, e.firm_before, e.firm_after) or a.d between p_date - 30 and p_date + 30
     order by a.d, a.is_fixed;
end $$;

/** Did this person enter any version of the rate in force on a day? Whoever set the rate a journal is judged by does not approve that journal. */
create or replace function fx_rate_set_by(p_currency text, p_date date, p_user uuid) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return exists (select 1 from fx_rate_for(p_currency, p_date) f
                   join fx_rates r on r.company_id = app_company_id() and r.currency = p_currency::char(3) and r.rate_date = f.rate_date
                  where r.entered_by = p_user);
end $$;

/** Anyone else who could approve a journal p_preparer asked for, judged by that day's rate: active, not an AI agent, and not one who set the rate. */
create or replace function fx_other_journal_approvers(p_currency text, p_date date, p_preparer uuid) returns integer
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return (select count(distinct m.user_id)::int
            from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id and rp.scope = 'all'
            join users u on u.id = m.user_id
           where m.company_id = app_company_id() and m.status = 'active' and m.user_id not in (app_user_id(), p_preparer) and not u.is_agent
             and rp.module = 'journals' and rp.action in ('approve', 'admin') and not fx_rate_set_by(p_currency, p_date, m.user_id));
end $$;

/**
 * Who may correct a day's rate, or give a past day its first: the company's owner, or a person who may
 * approve journals. Never an AI agent. The one place the right is named (the API asks this function).
 */
create or replace function fx_may_correct_rate() returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return app_user_id() is not null
     and exists (select 1 from users u where u.id = app_user_id() and not u.is_agent)
     and (app_is_company_owner() or app_can('journals', 'approve'));
end $$;

-- ------------------------------------------------------------------ guards: currencies and rates

create or replace function guard_company_currency() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  archived boolean;
begin
  if is_schema_admin() then
    return new;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: currencies are changed in a read committed transaction' using errcode = '25001';
  end if;
  if new.company_id is distinct from app_company_id() or not app_is_company_owner() then
    raise exception 'Only the company owner changes its currencies' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  if tg_op = 'INSERT' then
    new.enabled_by := app_user_id();
    new.enabled_at := now();
    new.disabled_at := null;
  else
    if (new.company_id, new.currency) is distinct from (old.company_id, old.currency) then
      raise exception 'Axyon: a currency row keeps its company and currency' using errcode = 'P0059';
    end if;
    new.enabled_by := old.enabled_by;
    new.enabled_at := old.enabled_at;
    -- Off is now, or not at all: the time is never typed.
    if new.disabled_at is not null then
      new.disabled_at := coalesce(old.disabled_at, now());
    end if;
  end if;
  new.updated_by := app_user_id();
  new.updated_at := now();
  if new.default_money_account_id is not null and (tg_op = 'INSERT' or new.default_money_account_id is distinct from old.default_money_account_id) then
    select m.archived_at is not null into archived from money_accounts m where m.id = new.default_money_account_id and m.company_id = new.company_id;
    if coalesce(archived, true) then
      raise exception 'Axyon: money is received in one of the company''s own accounts, in use' using errcode = 'P0059';
    end if;
  end if;
  return new;
end $$;

create trigger company_currencies_guard before insert or update on company_currencies
  for each row execute function guard_company_currency();

-- The company's lock before the row. A journal holds it from its first line (0052) and reads the currency's
-- row at commit; a change that held the row and then waited for the lock would stop one of the two.
create or replace function hold_company_lock_alone() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if app_company_id() is not null then
    perform pg_advisory_xact_lock(hashtextextended(app_company_id()::text, 0));
  end if;
  return null;
end $$;

create trigger company_currencies_company_lock before insert or update on company_currencies
  for each statement execute function hold_company_lock_alone();

create or replace function guard_fx_rate_entry() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  locked date;
  cur numeric;
  latest int;
  today date := ((now() at time zone 'UTC') + interval '3 hours')::date;
  n record;
  compared boolean := false;
  earlier boolean := false;
  over5 boolean := false;
  over20 boolean := false;
begin
  if is_schema_admin() then
    return new;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: a rate is entered in a read committed transaction' using errcode = '25001';
  end if;
  if new.company_id is distinct from app_company_id() or app_user_id() is null
     or not exists (select 1 from users u where u.id = app_user_id() and not u.is_agent) then
    raise exception 'A rate is entered by a person, in their own name' using errcode = '42501';
  end if;
  if not (app_can('invoices', 'create') or app_can('payments', 'create')) then
    raise exception 'Your role does not allow entering exchange rates' using errcode = '42501';
  end if;
  if new.rate <> round(new.rate, 6) then
    raise exception 'Axyon: a rate has up to six decimals' using errcode = 'P0059';
  end if;
  new.rate := round(new.rate, 6);
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  perform pg_advisory_xact_lock_shared(journal_period_key(new.company_id));

  if not exists (select 1 from company_currencies c where c.company_id = new.company_id and c.currency = new.currency and c.disabled_at is null) then
    raise exception 'Axyon: % is not switched on', new.currency using errcode = 'P0059';
  end if;
  if new.rate_date > today then
    raise exception 'Axyon: a rate can''t be for a day to come' using errcode = 'P0059';
  end if;
  select p.locked_through into locked from period_locks p where p.company_id = new.company_id;
  if locked is not null and new.rate_date <= locked then
    raise exception 'Axyon: the books are locked through %', locked using errcode = 'P0003';
  end if;

  select r.version, r.rate into latest, cur from fx_rates r
   where r.company_id = new.company_id and r.currency = new.currency and r.rate_date = new.rate_date order by r.version desc limit 1;
  -- A first rate for a past day moves up to five days after it, so it is a correction too.
  if latest is not null or new.rate_date < today then
    if not fx_may_correct_rate() then
      raise exception 'Your role does not allow correcting an exchange rate' using errcode = '42501';
    end if;
    if new.note is null then
      raise exception 'Axyon: a correction says why' using errcode = 'P0059';
    end if;
    if cur = new.rate then
      raise exception 'Axyon: that is the day''s rate already' using errcode = 'P0059';
    end if;
  end if;

  for n in select * from fx_rate_compared(new.currency, new.rate_date) loop
    compared := compared or not n.own;
    earlier := earlier or (n.firm and n.rate_date < new.rate_date);
    over5 := over5 or (n.near and fx_beyond(new.rate, n.rate, 5));
    over20 := over20 or fx_beyond(new.rate, n.rate, 20);
  end loop;
  -- A past day's first rate also needs an earlier day to stand on, or rates could be walked backwards.
  if (not compared or over20 or (latest is null and new.rate_date < today and not earlier)) and not app_is_company_owner() then
    raise exception 'Only the company owner enters the first rate, or one more than 20%% away from the others' using errcode = '42501';
  end if;
  if (over5 or over20) and not new.typed_twice then
    raise exception 'Axyon: a rate more than 5%% away from the last one is typed twice' using errcode = 'P0059';
  end if;

  new.version := coalesce(latest, 0) + 1;
  new.entered_by := app_user_id();
  new.entered_at := now();
  return new;
end $$;

create trigger fx_rates_guard before insert on fx_rates
  for each row execute function guard_fx_rate_entry();

-- ------------------------------------------------------------------ foreign money accounts

alter table money_accounts drop constraint money_accounts_currency_check;
alter table money_accounts add constraint money_accounts_currency_check check (currency in ('KES', 'USD'));
alter table money_accounts add constraint money_accounts_foreign_kind check (currency = 'KES' or kind in ('bank', 'wise'));

-- Beside 0027's guard. A KES account passes straight through. Opening a foreign account waits for every
-- posting under way (the period lock, alone), so its ledger account is seen as it is, and a posting that
-- waited for this one then sees the account: its dollars are complete from the first line.
create or replace function guard_foreign_money_account() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' and new.currency is distinct from old.currency then
    raise exception 'Axyon: a money account keeps its currency' using errcode = 'P0059';
  end if;
  if new.currency = 'KES' then
    return new;
  end if;
  if tg_op = 'UPDATE' and (new.ledger_account, new.company_id) is distinct from (old.ledger_account, old.company_id) then
    raise exception 'Axyon: a money account keeps its ledger account' using errcode = 'P0059';
  end if;
  if tg_op = 'UPDATE' and not (old.archived_at is null and new.archived_at is not null) then
    return new;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: money accounts are changed in a read committed transaction' using errcode = '25001';
  end if;
  -- The registered owner, whatever role writes: the provisioner and the schema's owner open none either.
  if new.company_id is distinct from app_company_id() or not app_is_company_owner() then
    raise exception 'Only the company owner adds or changes a foreign money account' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  perform pg_advisory_xact_lock(journal_period_key(new.company_id));

  if tg_op = 'INSERT' then
    if not exists (select 1 from company_currencies c where c.company_id = new.company_id and c.currency = new.currency and c.disabled_at is null) then
      raise exception 'Axyon: % is not switched on', new.currency using errcode = 'P0059';
    end if;
    if new.ledger_account in ('1010', '1020', '1025', '1030', '1035') or not exists (
         select 1 from accounts a where a.company_id = new.company_id and a.code = new.ledger_account
            and a.type = 'asset' and not a.is_contra and a.is_active and a.statement_line = 'Cash and cash equivalents') then
      raise exception 'Axyon: a foreign account has a cash account of its own in the books' using errcode = 'P0059';
    end if;
    if exists (select 1 from journal_lines l where l.company_id = new.company_id and l.account_code = new.ledger_account) then
      raise exception 'Axyon: account % already has entries in shillings', new.ledger_account using errcode = 'P0059';
    end if;
    return new;
  end if;

  if exists (select 1 from journal_lines l where l.company_id = new.company_id and l.account_code = new.ledger_account
              having coalesce(sum(l.debit_minor - l.credit_minor), 0) <> 0
                  or coalesce(sum(case when l.debit_minor > 0 then l.fx_amount_minor else -l.fx_amount_minor end), 0) <> 0) then
    raise exception 'Axyon: % still holds money in the books', old.name using errcode = 'P0059';
  end if;
  if exists (select 1 from company_currencies c where c.company_id = new.company_id and c.default_money_account_id = new.id) then
    raise exception 'Axyon: % is where that currency is received', old.name using errcode = 'P0059';
  end if;
  return new;
end $$;

create trigger money_accounts_foreign before insert or update on money_accounts
  for each row execute function guard_foreign_money_account();

-- ------------------------------------------------------------------ foreign amounts on journal lines

alter table journal_lines add column fx_currency char(3);
-- Cents of that currency, on the line's own side: a debit in is money in. 0 is for FX-4's restating
-- line, which moves shillings and no dollars, and only that part's rule will take it.
alter table journal_lines add column fx_amount_minor bigint;
alter table journal_lines add constraint journal_lines_fx_whole check ((fx_currency is null) = (fx_amount_minor is null));
alter table journal_lines add constraint journal_lines_fx_known check (fx_currency is null or fx_currency = 'USD');
alter table journal_lines add constraint journal_lines_fx_amount check (fx_amount_minor is null or fx_amount_minor between 0 and 1000000000000);

-- Why a journal's dollars are at a value of their own and not the day's (fix check of pull request 79, N1).
-- Kept on the entry, which never changes, and read wherever the entry is.
alter table journal_entries add column fx_value_reason text;
alter table journal_entries add constraint journal_entries_fx_value_reason check (fx_value_reason is null
  or (source_type = 'journal' and length(btrim(fx_value_reason)) >= 10 and length(fx_value_reason) <= 300 and fx_value_reason !~ '[[:cntrl:]]' and not has_hidden_characters(fx_value_reason)));

-- For every role. A foreign account's line always says how many dollars, archived or not; receivables
-- and payables may (FX-2); nothing else does. It fails closed: a writer who can't see the company's
-- money accounts is refused, not taken to be writing to an ordinary account.
create or replace function guard_journal_line_currency() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  held char(3);
begin
  if row_security_active('public.money_accounts') and new.company_id is distinct from app_company_id() then
    raise exception 'Axyon: journal lines are written inside their own company' using errcode = '42501';
  end if;
  select m.currency into held from money_accounts m where m.company_id = new.company_id and m.ledger_account = new.account_code;
  if held is not null and held <> 'KES' then
    if new.fx_currency is distinct from held or new.fx_amount_minor is null then
      raise exception 'Axyon: a line on account % says how many % it moves', new.account_code, held using errcode = 'P0059';
    end if;
  elsif (new.fx_currency is not null or new.fx_amount_minor is not null) and new.account_code not in ('1100', '2000') then
    raise exception 'Axyon: account % holds shillings only', new.account_code using errcode = 'P0059';
  end if;
  return new;
end $$;

create trigger journal_lines_currency before insert on journal_lines
  for each row execute function guard_journal_line_currency();

-- ------------------------------------------------------------------ which entry may carry one
--
-- At commit, as 0029a's own guard and for its reasons: queued by every line, run in full for the
-- entry's last line, so a check made to run early is still to come when a line is added. Every entry
-- calls its type's journal_fx_rule_<source type>, if there is one, dollars or not. A type with none, or
-- with one the schema's owner did not make, carries no foreign amount, and so can't touch a foreign
-- account at all.
create or replace function check_journal_entry_currency() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  e journal_entries;
  rule regprocedure;
begin
  if exists (select 1 from journal_lines l where l.entry_id = new.entry_id and l.line_no > new.line_no) then
    return null;
  end if;
  select * into e from journal_entries where id = new.entry_id and company_id = new.company_id;
  if e.id is null then
    raise exception 'Axyon: a journal line belongs to an entry of this company' using errcode = '42501';
  end if;
  rule := to_regprocedure(format('public.journal_fx_rule_%s(public.journal_entries)', e.source_type));
  if rule is null or not exists (
       select 1 from pg_proc p join pg_class t on t.oid = 'public.journal_entries'::regclass
        where p.oid = rule and p.proowner = t.relowner) then
    if exists (select 1 from journal_lines l where l.entry_id = e.id and l.fx_currency is not null) then
      raise exception 'Axyon: nothing posts foreign amounts in entries of type "%" yet, so this one is refused', e.source_type using errcode = '42501';
    end if;
    return null;
  end if;
  execute format('select public.%I($1)', 'journal_fx_rule_' || e.source_type) using e;
  return null;
end $$;

-- Named to fire after 0029a's journal_lines_source_guard (triggers on one event fire in name order).
create constraint trigger journal_lines_source_guard_fx after insert on journal_lines
  deferrable initially deferred for each row
  when (not journal_writer_is_admin())
  execute function check_journal_entry_currency();

/**
 * `journal`: a manual journal. Who may post it is 0029a's. Here: dollars only on the company's own live
 * foreign accounts, with the currency on; never on receivables or payables, where they belong to a
 * document; at the day's rate, to the cent; the same dollars
 * out as in where both move; and an approved request is posted with the dollars that were asked for, and
 * not by anyone who set the rate it is judged by.
 * One way to another value than the day's: dollars the company already held. The registered owner posts it
 * straight away, against opening balance equity or the company's own KES money accounts and nothing else,
 * and says why; the reason stays on the entry. A reason on any other journal is refused, so it means this.
 */
create or replace function journal_fx_rule_journal(e journal_entries) returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  req journal_requests;
  l record;
  used char(3);
  day_rate numeric;
  own_value boolean := false;
begin
  select * into req from journal_requests where company_id = e.company_id and entry_id = e.id;
  if req.id is not null and exists (
       (select x.account_code, x.debit_minor, x.credit_minor, x.fx_currency::text, x.fx_amount_minor, count(*)
          from journal_lines x where x.entry_id = e.id group by 1, 2, 3, 4, 5)
       except
       (select x->>'account', coalesce((x->>'debit')::bigint, 0), coalesce((x->>'credit')::bigint, 0), x->'fx'->>'currency', (x->'fx'->>'amount')::bigint, count(*)
          from jsonb_array_elements(req.lines) x group by 1, 2, 3, 4, 5)) then
    raise exception 'Axyon: an approved journal is posted with the foreign amounts that were asked for' using errcode = '23514';
  end if;

  for used in select distinct x.fx_currency from journal_lines x where x.entry_id = e.id and x.fx_currency is not null loop
    -- Held until the entry commits: switching the currency off waits for it, and it for that.
    perform 1 from company_currencies c where c.company_id = e.company_id and c.currency = used and c.disabled_at is null for share;
    if not found then
      raise exception 'Axyon: % is not switched on', used using errcode = 'P0059';
    end if;
    select f.rate into day_rate from fx_rate_for(used, e.entry_date) f;
    for l in select x.account_code, x.debit_minor + x.credit_minor as kes, x.fx_amount_minor as amount, m.id as account, m.archived_at
               from journal_lines x left join money_accounts m on m.company_id = x.company_id and m.ledger_account = x.account_code and m.currency = x.fx_currency
              where x.entry_id = e.id and x.fx_currency = used loop
      if l.account is null then
        raise exception 'Axyon: a journal carries foreign amounts on the company''s foreign accounts alone' using errcode = 'P0059';
      end if;
      if l.archived_at is not null then
        raise exception 'Axyon: account % is archived', l.account_code using errcode = 'P0059';
      end if;
      if l.amount <= 0 then
        raise exception 'Axyon: a foreign amount in a journal is above zero' using errcode = 'P0059';
      end if;
      -- Its shillings are its dollars at the day's rate, within one cent (review of pull request 79, L1).
      own_value := own_value or day_rate is null or abs(l.kes - fx_to_kes(l.amount, day_rate)) > 1;
    end loop;
    -- Dollars are never made between two foreign lines: not in and out of one account, and where some
    -- leave and some arrive, whatever else is in the entry, they are the same dollars. For everyone.
    if exists (select 1 from journal_lines x where x.entry_id = e.id and x.fx_currency = used
                group by x.account_code having count(*) filter (where x.debit_minor > 0) > 0 and count(*) filter (where x.credit_minor > 0) > 0) then
      raise exception 'Axyon: a journal moves a foreign account one way' using errcode = 'P0059';
    end if;
    if exists (select 1 from journal_lines x where x.entry_id = e.id and x.fx_currency = used
                having count(*) filter (where x.debit_minor > 0) > 0 and count(*) filter (where x.credit_minor > 0) > 0
                   and sum(case when x.debit_minor > 0 then x.fx_amount_minor else -x.fx_amount_minor end) <> 0) then
      raise exception 'Axyon: what leaves one foreign account arrives in the other' using errcode = 'P0059';
    end if;
    -- Asked again here, at commit: a rate corrected after the approval was written counts too.
    if req.id is not null and fx_rate_set_by(used, e.entry_date, app_user_id())
       and not (req.rate_sole_signer and app_is_company_owner() and fx_other_journal_approvers(used, e.entry_date, req.prepared_by) = 0) then
      raise exception 'Whoever set the rate a journal uses does not approve it' using errcode = '42501';
    end if;
  end loop;

  if own_value and not (app_is_company_owner() and e.approved_by is null and req.id is null and e.fx_value_reason is not null
       and exists (select 1 from journal_lines x where x.entry_id = e.id and x.fx_currency is null)
       and not exists (select 1 from journal_lines x where x.entry_id = e.id and x.fx_currency is null and x.account_code <> '3400'
                          and not exists (select 1 from money_accounts k where k.company_id = x.company_id and k.ledger_account = x.account_code and k.currency = 'KES'))) then
    raise exception 'Axyon: a journal''s shillings are its foreign amount at the day''s rate' using errcode = 'P0059';
  end if;
  if e.fx_value_reason is not null and not own_value then
    raise exception 'Axyon: this journal is at the day''s rate, so it carries no reason for another value' using errcode = 'P0059';
  end if;
end $$;

/**
 * `reversal`: the mirror of its original in the foreign amounts too, line for line. Also on an account
 * archived since, and with the currency off: what was recorded can always be undone.
 */
create or replace function journal_fx_rule_reversal(e journal_entries) returns void
language plpgsql set search_path = public, pg_temp as $$
begin
  if exists (
       (select l.account_code, l.debit_minor, l.credit_minor, l.fx_currency, l.fx_amount_minor, count(*) from journal_lines l where l.entry_id = e.id group by 1, 2, 3, 4, 5)
       except
       (select l.account_code, l.credit_minor, l.debit_minor, l.fx_currency, l.fx_amount_minor, count(*) from journal_lines l
         where l.entry_id = e.reversal_of and l.company_id = e.company_id group by 1, 2, 3, 4, 5))
     or (select count(*) from journal_lines l where l.entry_id = e.id)
        <> (select count(*) from journal_lines l where l.entry_id = e.reversal_of and l.company_id = e.company_id) then
    raise exception 'Axyon: a reversal takes back the same foreign amounts as the entry it reverses' using errcode = '23514';
  end if;
end $$;

-- ------------------------------------------------------------------ who set the rate, and who approves
--
-- Whoever entered any version of the day's rate a journal is judged by does not approve that journal.
-- One way out, as for approval limits and orders: the registered owner, only while no other active
-- person could, with a note, and it is marked. The database works the mark out, whatever was sent.
alter table journal_requests add column rate_sole_signer boolean not null default false;

create or replace function guard_journal_request_rate() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  used text;
begin
  if is_schema_admin() then
    return new;
  end if;
  new.rate_sole_signer := false;
  if tg_op = 'INSERT' or new.status <> 'approved' then
    return new;
  end if;
  for used in select distinct x->'fx'->>'currency' from jsonb_array_elements(new.lines) x where x->'fx'->>'currency' is not null loop
    if fx_rate_set_by(used, new.entry_date, app_user_id()) then
      if not app_is_company_owner() or fx_other_journal_approvers(used, new.entry_date, new.prepared_by) > 0
         or length(btrim(coalesce(new.decision_note, ''))) < 3 then
        raise exception 'Whoever set the rate a journal uses does not approve it' using errcode = '42501';
      end if;
      new.rate_sole_signer := true;
    end if;
  end loop;
  return new;
end $$;

create trigger journal_requests_rate before insert or update on journal_requests
  for each row execute function guard_journal_request_rate();

-- ------------------------------------------------------------------ doors closed until their part
--
-- A table whose amounts are shillings takes no foreign account. The trigger names the column that points
-- at the account. FX-3 drops the one on arrivals, and G2-16 the one on statements. Paystack's payouts
-- (0046) are in shillings for good: the part that merges second puts this on payment_settings.
create or replace function refuse_foreign_account() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  account uuid := (to_jsonb(new)->>tg_argv[0])::uuid;
begin
  if account is not null and exists (select 1 from money_accounts m where m.id = account and m.company_id = new.company_id and m.currency <> 'KES') then
    raise exception 'Axyon: that account holds foreign money, and this takes shillings only' using errcode = 'P0059';
  end if;
  return new;
end $$;

create trigger arrivals_shillings_only before insert on arrivals
  for each row execute function refuse_foreign_account('money_account_id');
create trigger statement_profiles_shillings_only before insert on statement_profiles
  for each row execute function refuse_foreign_account('money_account_id');

-- Paystack pays shillings out, so never into a foreign account (0046).
create trigger payment_settings_shillings_only before insert or update of paystack_payout_account on payment_settings
  for each row execute function refuse_foreign_account('paystack_payout_account');
-- Nor is a payout recorded by hand into one: it could never be approved, and would hold its payments meanwhile.
create trigger provider_settlements_shillings_only before insert or update of payout_account_id on provider_settlements
  for each row execute function refuse_foreign_account('payout_account_id');

-- ------------------------------------------------- the rules of money accounts (0052), with currencies
--
-- Both re-created whole, for these conditions and nothing else. An account that holds dollars isn't empty,
-- even at nil shillings; the last of its kind is the last in shillings; the account that receives dollars
-- stays while it does; and a dollar account goes on a ledger account for dollars. (0046 is before this file
-- now, so its column is read plainly.)

/** Why this company's account can't be archived, or null when it can. The API asks it too, for the words it shows. */
create or replace function money_account_stays(p_id uuid) returns text
language plpgsql set search_path = public, pg_temp as $$
declare
  a money_accounts;
begin
  select * into a from money_accounts m where m.id = p_id and m.company_id = app_company_id();
  if not found then
    return null;
  end if;
  if (select coalesce(sum(l.debit_minor - l.credit_minor), 0) from journal_lines l where l.company_id = a.company_id and l.account_code = a.ledger_account) <> 0
     or (a.currency <> 'KES' and (select coalesce(sum(case when l.debit_minor > 0 then l.fx_amount_minor else -l.fx_amount_minor end), 0)
                                    from journal_lines l where l.company_id = a.company_id and l.account_code = a.ledger_account) <> 0) then
    return 'not_empty';
  end if;
  -- Payments and bills go through the shilling ones by themselves, so each kind keeps one of those. Nothing
  -- needs a dollar account to be there, but the one that receives dollars stays until another does.
  if a.currency = 'KES' and not exists (select 1 from money_accounts m where m.company_id = a.company_id and m.kind = a.kind and m.currency = 'KES' and m.archived_at is null and m.id <> a.id) then
    return 'last_of_kind';
  end if;
  if exists (select 1 from company_currencies c where c.company_id = a.company_id and c.default_money_account_id = a.id) then
    return 'receives_foreign';
  end if;
  if a.ledger_account in ('1010', '1020', '1025', '1035') then
    return 'standard';
  end if;
  if exists (select 1 from journal_requests r where r.company_id = a.company_id and r.status = 'pending' and jsonb_typeof(r.lines) = 'array'
                and exists (select 1 from jsonb_array_elements(r.lines) l where l->>'account' = a.ledger_account)) then
    return 'journal_waiting';
  end if;
  if exists (select 1 from arrivals w where w.company_id = a.company_id and w.money_account_id = a.id and w.state in ('to_confirm', 'awaiting_approval', 'parked')) then
    return 'money_waiting';
  end if;
  if exists (select 1 from payment_settings p where p.company_id = a.company_id and p.paystack_payout_account = a.id) then
    return 'payouts';
  end if;
  return null;
end $$;

create or replace function guard_money_account_rules() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  why text;
  back boolean := tg_op = 'UPDATE' and old.archived_at is not null and new.archived_at is null;
  named boolean := tg_op = 'INSERT' or new.name is distinct from old.name;
begin
  -- Migrations, and the four standard accounts as a company is created.
  if is_schema_admin() or (tg_op = 'INSERT' and current_user = 'axyon_provisioner') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.archived_at is not null then
      raise exception 'Axyon: a new money account starts in use' using errcode = 'P0052';
    end if;
    -- The same codes as services/money-accounts.ts gives out. 1030 is petty cash. 1015 is the chart's USD bank
    -- account: for dollars alone, as 1036 to 1039 are, and 1035 is the shilling Wise account for good.
    if not (case when new.currency = 'KES'
                 then case new.kind when 'bank' then new.ledger_account ~ '^101[0-46-9]$' when 'mpesa' then new.ledger_account ~ '^102[0-4]$'
                                    when 'paystack' then new.ledger_account = '1025' when 'wise' then new.ledger_account = '1035' else false end
                 else case new.kind when 'bank' then new.ledger_account ~ '^101[1-9]$' when 'wise' then new.ledger_account ~ '^103[6-9]$' else false end end) then
      raise exception 'Axyon: that ledger account is not for this kind of money account' using errcode = 'P0052';
    end if;
  end if;
  if tg_op = 'UPDATE' and old.archived_at is null and new.archived_at is not null then
    why := money_account_stays(new.id);
    if why is not null then
      raise exception 'Axyon: % can''t be archived (%)', old.name, why using errcode = 'P0052';
    end if;
  end if;
  if new.archived_at is null and (named or back) and exists (
       select 1 from money_accounts m where m.company_id = new.company_id and m.id <> new.id and m.archived_at is null and lower(m.name) = lower(new.name)) then
    raise exception 'Axyon: another money account in use has that name' using errcode = 'P0052';
  end if;
  if named and exists (
       select 1 from accounts c where c.company_id = new.company_id and c.code <> new.ledger_account and lower(c.name) = lower(new.name)) then
    raise exception 'Axyon: another account in the books has that name' using errcode = 'P0052';
  end if;
  -- Seven digits in a row, or nine with spaces, dots, dashes or strokes between.
  if (named and new.name ~ '[0-9]{7}|[0-9]([ ./-]?[0-9]){8}')
     or ((tg_op = 'INSERT' or new.hint_words is distinct from old.hint_words) and exists (select 1 from unnest(new.hint_words) w where w ~ '[0-9]{7}|[0-9]([ ./-]?[0-9]){8}')) then
    raise exception 'Axyon: only the last four digits of an account number are kept' using errcode = 'P0052';
  end if;
  return new;
end $$;

commit;
