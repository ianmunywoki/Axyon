-- 0052: the rules of money accounts, held by the database (review of pull request 75: M1, M2, L1, L2,
-- L4). docs/DECISIONS.md, "Settings › Money accounts".
--
--   * An archived account takes nothing more: no journal line and no journal waiting for approval
--     may name its ledger account. Bringing the account back comes first.
--   * An account is archived only when the books can do without it (money_account_stays): it is empty,
--     is not a standard account or the last of its kind, nothing waiting would post to it, and
--     Paystack does not pay out to it.
--   * A new account is in use from the start, never made already archived, and only on a ledger account of
--     its own kind: otherwise a line like receivables could be made a money account and shut.
--   * Names: no two accounts in use share one, and none takes the name of another line of the chart.
--     Never a whole account number, in a name or a hint word.
--   * The chart: an account's name is changed by the company's owner alone, and nothing else of it.
--   * Changing a money account waits for the books: it holds the company's lock alone, the one
--     lockCompany (services/books.ts) takes. Posting and asking for a journal hold the same lock
--     shared, so they wait for such a change (and for the API), and never for each other. The lock is
--     taken before the statement touches a row, and so before the period lock of 0029a, whichever
--     file made its triggers first: always the company, then the period, as the API does.
--
-- NAMES ALREADY SHARED. Before pull request 75 an account could be brought back under a name another
-- had taken. A unique index would refuse to be made on such data, and the upgrade would fail; so the
-- rule is a trigger, which under the lock above holds as firmly. Accounts that share a name today
-- keep it and stay usable; this file renames nothing, says how many there are, and the owner renames
-- them in Settings › Money accounts. The same for accounts archived against today's rules.
--
-- Reads right with or without 0046 (Paystack's payouts) before it. The runner, though, refuses a file
-- numbered below one a database already holds: 0046 merges first, or takes a number above this one.
-- Forward-safe: functions and triggers only; no table, column or grant changes. No temporary tables.

begin;

-- ------------------------------------------------------------------ a change waits for the books

create or replace function hold_company_lock() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  -- What the rules read after waiting must be how things stand now.
  if current_setting('transaction_isolation') <> 'read committed' and not is_schema_admin() then
    raise exception 'Axyon: the books are written in a read committed transaction' using errcode = '25001';
  end if;
  if app_company_id() is null then
    return null;
  end if;
  if tg_table_name = 'money_accounts' then
    perform pg_advisory_xact_lock(hashtextextended(app_company_id()::text, 0));
  else
    perform pg_advisory_xact_lock_shared(hashtextextended(app_company_id()::text, 0));
  end if;
  return null;
end $$;

create trigger journal_entries_company_lock before insert on journal_entries for each statement execute function hold_company_lock();
create trigger journal_lines_company_lock before insert on journal_lines for each statement execute function hold_company_lock();
create trigger journal_requests_company_lock before insert on journal_requests for each statement execute function hold_company_lock();
create trigger money_accounts_company_lock before insert or update on money_accounts for each statement execute function hold_company_lock();

-- ------------------------------------------------------------------ nothing through an archived one

create or replace function refuse_archived_account() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  shut text;
begin
  if tg_table_name = 'journal_lines' then
    select m.name into shut from money_accounts m
     where m.company_id = new.company_id and m.ledger_account = new.account_code and m.archived_at is not null;
  elsif jsonb_typeof(new.lines) = 'array' then
    select m.name into shut from money_accounts m
     where m.company_id = new.company_id and m.archived_at is not null
       and m.ledger_account in (select l->>'account' from jsonb_array_elements(new.lines) l) limit 1;
  end if;
  if shut is not null and not is_schema_admin() then
    raise exception 'Axyon: % is archived. Bring it back first', shut using errcode = 'P0052';
  end if;
  return new;
end $$;

create trigger journal_lines_account_in_use before insert on journal_lines for each row execute function refuse_archived_account();
create trigger journal_requests_account_in_use before insert on journal_requests for each row execute function refuse_archived_account();

-- ----------------------------------------------------------------------- when one can be archived

/**
 * Why this company's account can't be archived, or null when it can. The API asks it too, for the
 * words it shows, so the rule is written once.
 */
create or replace function money_account_stays(p_id uuid) returns text
language plpgsql set search_path = public, pg_temp as $$
declare
  a money_accounts;
  hit boolean;
begin
  select * into a from money_accounts m where m.id = p_id and m.company_id = app_company_id();
  if not found then
    return null;
  end if;
  if (select coalesce(sum(l.debit_minor - l.credit_minor), 0) from journal_lines l where l.company_id = a.company_id and l.account_code = a.ledger_account) <> 0 then
    return 'not_empty';
  end if;
  if not exists (select 1 from money_accounts m where m.company_id = a.company_id and m.kind = a.kind and m.archived_at is null and m.id <> a.id) then
    return 'last_of_kind';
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
  -- The account Paystack pays out to is a column of 0046, which may come after this file or before:
  -- so it is looked for when the question is asked.
  if exists (select 1 from pg_attribute c where c.attrelid = 'public.payment_settings'::regclass and c.attname = 'paystack_payout_account' and not c.attisdropped) then
    execute 'select exists (select 1 from payment_settings p where p.company_id = $1 and p.paystack_payout_account = $2)' into hit using a.company_id, a.id;
    if hit then
      return 'payouts';
    end if;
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
    -- The same codes as services/money-accounts.ts gives out. 1015 is the chart's USD bank account, 1030 petty cash.
    if not (case new.kind when 'bank' then new.ledger_account ~ '^101[0-46-9]$' when 'mpesa' then new.ledger_account ~ '^102[0-4]$'
                          when 'paystack' then new.ledger_account = '1025' when 'wise' then new.ledger_account = '1035' else false end) then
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

-- After money_accounts_owner (0027), by name: who may, before what may.
create trigger money_accounts_rules before insert or update on money_accounts for each row execute function guard_money_account_rules();

-- -------------------------------------------------------------------------------- the chart's names

create or replace function guard_account_change() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_is_company_owner() then
    raise exception 'Only the company owner renames an account in the books' using errcode = '42501';
  end if;
  if to_jsonb(new) - 'name' is distinct from to_jsonb(old) - 'name' then
    raise exception 'Only the name of an account in the books changes' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger accounts_owner_renames before update on accounts for each row execute function guard_account_change();

-- ------------------------------------------------------------------------------- what is there now
-- Counted and said, never changed. FORCE is lifted for the counting, inside this transaction, as 0024 does.
alter table money_accounts no force row level security;
alter table journal_lines no force row level security;
do $$
declare
  shared int;
  shut int;
begin
  select count(*) into shared from money_accounts m where m.archived_at is null and exists (
    select 1 from money_accounts o where o.company_id = m.company_id and o.id <> m.id and o.archived_at is null and lower(o.name) = lower(m.name));
  select count(*) into shut from money_accounts m where m.archived_at is not null and (m.ledger_account in ('1010', '1020', '1025', '1035')
    or (select coalesce(sum(l.debit_minor - l.credit_minor), 0) from journal_lines l where l.company_id = m.company_id and l.account_code = m.ledger_account) <> 0);
  if shared > 0 then
    raise warning 'Axyon 0052: % money accounts share a name with another in the same company. Nothing was renamed: they keep working, and the owner can rename them in Settings › Money accounts.', shared;
  end if;
  if shut > 0 then
    raise warning 'Axyon 0052: % archived money accounts are standard ones or still hold money. Nothing was changed: nothing can be posted to them until the owner brings them back in Settings › Money accounts.', shut;
  end if;
end $$;
alter table money_accounts force row level security;
alter table journal_lines force row level security;

commit;
