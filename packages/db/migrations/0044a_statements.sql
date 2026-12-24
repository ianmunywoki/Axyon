-- 0044a: statement import (part G2-10 of the Gate 2 design, 10 Dec 2026, sections 5.3 to 5.5 and 9).
--
-- A person picks a bank or M-Pesa statement; the browser reads it into rows; the server turns rows
-- into statement lines with the account's own mapping. This migration holds what is kept, and the
-- rules that must hold whoever writes to it:
--   * statement_profiles: how one money account's file is read. Each save is a new version; none is
--     ever changed. Needs banking:edit.
--   * statement_imports: one file brought in, by whom and when (stamped here, never by the writer).
--     Needs banking:create. It is written as 'loading', given its lines, then made 'live'. At that
--     step the database checks the whole import (below); after it nothing can be added, and a
--     'loading' import can't be committed.
--   * statement_lines: one line at the bank. A record: its money, dates and text never change. It
--     belongs to the import that first brought it.
--   * statement_line_seen: the same line met again in a later, overlapping import.
--   * statement_import_rows: the rows an import was read from, those left out included, cleaned and
--     with phone and account numbers cut. The record of what Axyon acted on (design 9.1, D5).
--
-- What makes an import live:
--   * its counts are its lines, and the rows it was read from are kept;
--   * where the statement has balances, every balance follows from the one before it, from the
--     opening to the closing balance;
--   * where the account already holds statements with balances, it shares lines with one, or starts
--     (or ends) exactly where one ends (or starts); and any two that share lines share one unbroken
--     run of them, at the end of one and the start of the other (or the whole of one);
--   * without balances, no line the account holds between its first and last day is missing from it,
--     and no transaction id held on its days comes with another amount
--     in place of the line that is held;
--   * a line it shows n times is there n times: its occurrences are 1 to n.
--
-- Duplicates: the database works out each line's fingerprint. The same fingerprint twice in one day
-- is two lines only when one file shows it twice (its occurrence number), so (account, fingerprint,
-- occurrence) is unique among live lines. Where the bank gives its own id, the fingerprint is that id
-- and the amount: M-Pesa writes a payment and its charge under one receipt number. The company's
-- posting lock is taken here too, so two imports at once wait for each other whoever sends them.
--
-- Reading: these five tables can be read only by someone with statements:view (a row policy beside the
-- company's own). With no person set, the server's own work reads its one company, as elsewhere.
--
-- Withdrawing (banking:edit, with a reason) marks the import and those of its lines that no other
-- live import holds. statement_import_held() says why one can't be withdrawn: today, a matched line.
-- G2-14 adds a checked period to it.
--
-- Seeing statement lines is a grant of its own, statements:view, apart from banking:view (the money
-- accounts): a line can show a salary or who paid. The Owner and the Accountant start with it, and the
-- Viewer does not (Ian, 24 Dec 2026, AP-025). Added here to the standard roles that lack it, nothing
-- taken away. Importing, mapping and withdrawing need it beside their banking grant.
--
-- Nothing here posts to the books. Money accounts and the banking permission are 0027's. Forward-safe: five new tables and their functions, nothing existing altered but the new grant. Rollback:
-- drop them (statements brought in are lost; the books are not touched).

begin;

-- ------------------------------------------------------------------ tables

create table statement_profiles (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  money_account_id  uuid not null,
  version           int not null check (version > 0),
  -- The file's headings as the bank wrote them, and cleaned and joined: a mapping is used only for a
  -- file with exactly this signature.
  headings          text[] not null check (cardinality(headings) between 2 and 40),
  signature         text not null check (length(signature) between 3 and 21000),
  mapping           jsonb not null check (jsonb_typeof(mapping) = 'object' and pg_column_size(mapping) <= 8192),
  saved_by          uuid not null references users(id),
  saved_at          timestamptz not null default now(),
  unique (id, money_account_id, company_id),
  unique (company_id, money_account_id, version),
  foreign key (money_account_id, company_id) references money_accounts (id, company_id)
);

create table statement_imports (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  money_account_id  uuid not null,
  profile_id        uuid not null,
  -- What the browser says about the file. The file itself never leaves it.
  file_name         text not null check (length(file_name) between 1 and 200),
  file_size         int not null check (file_size between 1 and 10485760),
  file_hash         text not null check (file_hash ~ '^[0-9a-f]{64}$'),
  -- What the server read: the rows exactly as sent, hashed.
  rows_hash         text not null check (rows_hash ~ '^[0-9a-f]{64}$'),
  row_count         int not null check (row_count between 1 and 5000),
  line_count        int not null check (line_count between 1 and 5000),
  new_count         int not null check (new_count >= 0),
  seen_count        int not null check (seen_count >= 0),
  left_out_count    int not null check (left_out_count between 0 and 5000),
  first_date        date not null,
  last_date         date not null,
  opening_minor     bigint,
  closing_minor     bigint,
  status            text not null default 'loading' check (status in ('loading', 'live', 'withdrawn')),
  imported_by       uuid not null references users(id),
  imported_at       timestamptz not null default now(),
  withdrawn_by      uuid references users(id),
  withdrawn_at      timestamptz,
  withdrawn_reason  text check (withdrawn_reason is null or length(btrim(withdrawn_reason)) between 5 and 300),
  unique (id, money_account_id, company_id),
  foreign key (money_account_id, company_id) references money_accounts (id, company_id),
  foreign key (profile_id, money_account_id, company_id) references statement_profiles (id, money_account_id, company_id),
  check (new_count + seen_count = line_count),
  check (first_date <= last_date),
  check ((opening_minor is null) = (closing_minor is null)),
  check ((status = 'withdrawn') = (withdrawn_at is not null) and (withdrawn_at is null) = (withdrawn_by is null) and (withdrawn_at is null) = (withdrawn_reason is null))
);
-- The same rows again, for the same account, are the same import.
create unique index statement_imports_rows on statement_imports (company_id, money_account_id, rows_hash) where status <> 'withdrawn';
create index statement_imports_account on statement_imports (company_id, money_account_id, first_date);
create index statement_imports_person on statement_imports (company_id, imported_by, imported_at);

create table statement_lines (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  money_account_id  uuid not null,
  -- The import that first brought it, its place there (oldest first) and its row in the file.
  import_id         uuid not null,
  position          int not null check (position between 1 and 5000),
  row_no            int not null check (row_no between 1 and 5000),
  line_date         date not null,
  value_date        date,
  line_time         time,
  -- Cents: money in above zero, money out below.
  amount_minor      bigint not null check (amount_minor <> 0 and abs(amount_minor) <= 1000000000000),
  balance_minor     bigint check (abs(balance_minor) <= 1000000000000),
  -- Text from outside the company: kept as plain text, shown escaped, made safe on every CSV download.
  description       text not null check (length(description) <= 500),
  reference         text check (length(reference) between 1 and 100),
  bank_id           text check (length(bank_id) between 1 and 100),
  payer_text        text check (length(payer_text) between 1 and 200),
  fingerprint       text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  occurrence        int not null check (occurrence between 1 and 5000),
  -- 'matched' and 'set_aside' are for G2-12 and G2-14: nothing sets them yet.
  state             text not null default 'open' check (state in ('open', 'matched', 'set_aside', 'withdrawn')),
  created_at        timestamptz not null default now(),
  unique (id, money_account_id, company_id),
  unique (import_id, position),
  foreign key (import_id, money_account_id, company_id) references statement_imports (id, money_account_id, company_id)
);
create unique index statement_lines_once on statement_lines (company_id, money_account_id, fingerprint, occurrence) where state <> 'withdrawn';
create index statement_lines_bank_id on statement_lines (company_id, money_account_id, bank_id) where bank_id is not null;
create index statement_lines_date on statement_lines (company_id, money_account_id, line_date);

create table statement_line_seen (
  company_id        uuid not null references companies(id),
  money_account_id  uuid not null,
  import_id         uuid not null,
  line_id           uuid not null,
  position          int not null check (position between 1 and 5000),
  row_no            int not null check (row_no between 1 and 5000),
  primary key (import_id, line_id),
  unique (import_id, position),
  foreign key (import_id, money_account_id, company_id) references statement_imports (id, money_account_id, company_id),
  foreign key (line_id, money_account_id, company_id) references statement_lines (id, money_account_id, company_id)
);
create index statement_line_seen_line on statement_line_seen (line_id);

create table statement_import_rows (
  import_id         uuid primary key,
  company_id        uuid not null references companies(id),
  money_account_id  uuid not null,
  rows              jsonb not null check (jsonb_typeof(rows) = 'array' and pg_column_size(rows) <= 8388608),
  foreign key (import_id, money_account_id, company_id) references statement_imports (id, money_account_id, company_id)
);

-- ------------------------------------------------------------- fingerprints

/**
 * What makes a line the same line in two files. With the bank's own id: that id and the amount (a
 * payment and its charge share an id). Without: the dates, amount, text, reference and balance. Each
 * part is written with its length, so no text can be arranged to read as another line's.
 */
create or replace function statement_fingerprint(p_date date, p_value_date date, p_amount bigint, p_balance bigint, p_description text, p_reference text, p_bank_id text) returns text
language plpgsql immutable set search_path = public, pg_temp as $$
begin
  if p_bank_id is not null then
    return encode(sha256(convert_to('id|' || length(p_bank_id) || ':' || p_bank_id || '|' || p_amount, 'UTF8')), 'hex');
  end if;
  return encode(sha256(convert_to('line|' || to_char(p_date, 'YYYY-MM-DD') || '|' || coalesce(to_char(p_value_date, 'YYYY-MM-DD'), '-') || '|' || p_amount || '|' || coalesce(p_balance::text, '-')
    || '|' || length(p_description) || ':' || p_description || '|' || coalesce(length(p_reference) || ':' || p_reference, '-'), 'UTF8')), 'hex');
end $$;

-- ------------------------------------------------------------------ guards

create or replace function guard_statement_profile() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not (app_can('banking', 'edit') and app_can('statements', 'view')) then
    raise exception 'Your role does not allow changing how statements are read' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  if exists (select 1 from money_accounts m where m.id = new.money_account_id and (m.archived_at is not null or m.kind = 'paystack')) then
    raise exception 'Axyon: an archived account, or Paystack, takes no statements' using errcode = 'P0036';
  end if;
  new.saved_by := app_user_id();
  new.saved_at := now();
  new.version := 1 + coalesce((select max(p.version) from statement_profiles p where p.company_id = new.company_id and p.money_account_id = new.money_account_id), 0);
  return new;
end $$;
create trigger statement_profiles_guard before insert on statement_profiles
  for each row execute function guard_statement_profile();

/** Why this import can't be withdrawn, or null. G2-12 and G2-14 re-create it with their own reasons. */
create or replace function statement_import_held(p_import uuid) returns text
language sql stable set search_path = public, pg_temp as $$
  select case when exists (
    select 1 from statement_lines l
     where l.state in ('matched', 'set_aside')
       and (l.import_id = p_import or exists (select 1 from statement_line_seen s where s.line_id = l.id and s.import_id = p_import))
  ) then 'matched' end
$$;

/** Every rule an import must keep, checked as it becomes live. */
create or replace function assert_statement_import(i statement_imports) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  n_new int;
  n_seen int;
  n_all int;
  first_on date;
  last_on date;
  top int;
  places int;
  opens bigint;
  closes bigint;
  bare int;
  breaks int;
  others int;
begin
  select count(*) filter (where x.fresh), count(*) filter (where not x.fresh), count(*), min(x.line_date), max(x.line_date), max(x.position), count(distinct x.position),
         count(*) filter (where x.balance_minor is null),
         count(*) filter (where x.before is not null and x.balance_minor <> x.before + x.amount_minor),
         min(x.balance_minor - x.amount_minor) filter (where x.position = 1), min(x.balance_minor) filter (where x.after is null)
    into n_new, n_seen, n_all, first_on, last_on, top, places, bare, breaks, opens, closes
    from (select y.*, lag(y.balance_minor) over w as before, lead(y.position) over w as after
            from (select true as fresh, l.position, l.line_date, l.amount_minor, l.balance_minor from statement_lines l where l.import_id = i.id and l.state <> 'withdrawn'
                  union all
                  select false, s.position, l.line_date, l.amount_minor, l.balance_minor
                    from statement_line_seen s join statement_lines l on l.id = s.line_id where s.import_id = i.id and l.state <> 'withdrawn') y
          window w as (order by y.position)) x;
  if n_new <> i.new_count or n_seen <> i.seen_count or n_all <> i.line_count or top is distinct from n_all then
    raise exception 'Axyon: a statement import holds exactly the lines it says' using errcode = 'P0036';
  end if;
  if places <> n_all then
    raise exception 'Axyon: a statement import has one line in each place' using errcode = 'P0036';
  end if;
  if not exists (select 1 from statement_import_rows r where r.import_id = i.id and jsonb_array_length(r.rows) = i.row_count) then
    raise exception 'Axyon: an import keeps the rows it was read from' using errcode = 'P0036';
  end if;
  if first_on <> i.first_date or last_on <> i.last_date then
    raise exception 'Axyon: a statement import has the dates of its lines' using errcode = 'P0036';
  end if;
  if (i.opening_minor is null and bare <> n_all) or (i.opening_minor is not null and bare <> 0) then
    raise exception 'Axyon: every line of a statement has a balance, or none has' using errcode = 'P0036';
  end if;
  if i.opening_minor is not null and (breaks > 0 or opens <> i.opening_minor or closes <> i.closing_minor) then
    raise exception 'Axyon: the statement''s balances do not follow from one another' using errcode = 'P0036';
  end if;
  if exists (select 1 from (select l.fingerprint, l.occurrence from statement_lines l where l.import_id = i.id
                            union all
                            select l.fingerprint, l.occurrence from statement_line_seen s join statement_lines l on l.id = s.line_id where s.import_id = i.id) y
              group by y.fingerprint having min(y.occurrence) <> 1 or max(y.occurrence) <> count(*)) then
    raise exception 'Axyon: a line shown n times is held n times' using errcode = 'P0036';
  end if;

  select count(*) into others from statement_imports o
   where o.company_id = i.company_id and o.money_account_id = i.money_account_id and o.status = 'live' and o.id <> i.id;
  if others = 0 then
    return;
  end if;
  if exists (select 1 from statement_imports o where o.company_id = i.company_id and o.money_account_id = i.money_account_id and o.status = 'live' and o.id <> i.id
               and (o.opening_minor is null) <> (i.opening_minor is null)) then
    raise exception 'Axyon: an account''s statements all have balances, or none has' using errcode = 'P0036';
  end if;
  if i.opening_minor is null then
    -- Nothing but the lines themselves to go by: one held between these dates and not in this file
    -- means the overlap doesn't line up. The first and last day may be part days.
    if exists (select 1 from statement_lines l
                where l.company_id = i.company_id and l.money_account_id = i.money_account_id and l.state <> 'withdrawn' and l.import_id <> i.id
                  and l.line_date > i.first_date and l.line_date < i.last_date
                  and not exists (select 1 from statement_line_seen s where s.line_id = l.id and s.import_id = i.id)) then
      raise exception 'Axyon: this statement leaves out lines the account already holds' using errcode = 'P0036';
    end if;
    -- An id held with another amount, on this file's own days, by a line the file no longer shows: the
    -- bank changed it, and keeping both would count one payment twice. With balances, the chain says so.
    if exists (select 1 from statement_lines n join statement_lines l
                 on l.company_id = n.company_id and l.money_account_id = n.money_account_id and l.bank_id = n.bank_id
                where n.import_id = i.id and l.import_id <> i.id and l.state <> 'withdrawn' and l.amount_minor <> n.amount_minor
                  and l.line_date between i.first_date and i.last_date
                  and not exists (select 1 from statement_line_seen s where s.line_id = l.id and s.import_id = i.id)) then
      raise exception 'Axyon: this statement shows a transaction id the account holds with another amount' using errcode = 'P0036';
    end if;
    return;
  end if;
  -- With balances: beside each statement whose dates meet these, either no line is shared and one
  -- ends before the other starts, or the shared lines are one run where the two join.
  if exists (
    with near as (
      select o.id, o.line_count, o.first_date, o.last_date from statement_imports o
       where o.company_id = i.company_id and o.money_account_id = i.money_account_id and o.status = 'live' and o.id <> i.id
         and o.first_date <= i.last_date and o.last_date >= i.first_date
    ), mine as (select s.line_id, s.position from statement_line_seen s where s.import_id = i.id),
    theirs as (
      select l.import_id, l.id as line_id, l.position from statement_lines l join near on near.id = l.import_id
      union all
      select s.import_id, s.line_id, s.position from statement_line_seen s join near on near.id = s.import_id
    ), shared as (
      select t.import_id, count(*) as n, min(m.position) as m1, max(m.position) as m2, min(t.position) as t1, max(t.position) as t2
        from theirs t join mine m on m.line_id = t.line_id group by t.import_id
    )
    select 1 from near left join shared on shared.import_id = near.id
     where case when shared.n is null then near.last_date > i.first_date and near.first_date < i.last_date
                else shared.m2 - shared.m1 + 1 <> shared.n or shared.t2 - shared.t1 + 1 <> shared.n
                  or (shared.m1 > 1 and shared.t1 > 1) or (shared.m2 < i.line_count and shared.t2 < near.line_count) end
  ) then
    raise exception 'Axyon: this statement does not line up with one the account holds' using errcode = 'P0036';
  end if;
  if i.seen_count = 0 and not exists (
       select 1 from statement_imports o
        where o.company_id = i.company_id and o.money_account_id = i.money_account_id and o.status = 'live' and o.id <> i.id
          and ((o.closing_minor = i.opening_minor and o.last_date <= i.first_date) or (o.opening_minor = i.closing_minor and o.first_date >= i.last_date))) then
    raise exception 'Axyon: this statement does not follow from the ones the account holds' using errcode = 'P0036';
  end if;
end $$;

create or replace function guard_statement_import() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  -- One import at a time for a company, whoever sends it: the same lock every posting takes.
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  if tg_op = 'INSERT' then
    if not (app_can('banking', 'create') and app_can('statements', 'view')) then
      raise exception 'Your role does not allow importing statements' using errcode = '42501';
    end if;
    if new.status <> 'loading' or new.withdrawn_at is not null then
      raise exception 'Axyon: an import starts empty and is made live once it is filled' using errcode = 'P0036';
    end if;
    if exists (select 1 from money_accounts m where m.id = new.money_account_id and (m.archived_at is not null or m.kind = 'paystack')) then
      raise exception 'Axyon: an archived account, or Paystack, takes no statements' using errcode = 'P0036';
    end if;
    new.imported_by := app_user_id();
    new.imported_at := now();
    return new;
  end if;

  if (new.id, new.company_id, new.money_account_id, new.profile_id, new.file_name, new.file_size, new.file_hash, new.rows_hash, new.row_count, new.line_count, new.new_count,
      new.seen_count, new.left_out_count, new.first_date, new.last_date, new.opening_minor, new.closing_minor, new.imported_by, new.imported_at)
     is distinct from
     (old.id, old.company_id, old.money_account_id, old.profile_id, old.file_name, old.file_size, old.file_hash, old.rows_hash, old.row_count, old.line_count, old.new_count,
      old.seen_count, old.left_out_count, old.first_date, old.last_date, old.opening_minor, old.closing_minor, old.imported_by, old.imported_at) then
    raise exception 'Axyon: an import stays as it was brought in' using errcode = 'P0036';
  end if;
  if old.status = 'loading' and new.status = 'live' then
    if app_user_id() is distinct from old.imported_by or not app_can('banking', 'create') then
      raise exception 'Your role does not allow importing statements' using errcode = '42501';
    end if;
    perform assert_statement_import(new);
    return new;
  end if;
  if old.status = 'live' and new.status = 'withdrawn' then
    if not app_can('banking', 'edit') then
      raise exception 'Your role does not allow withdrawing a statement' using errcode = '42501';
    end if;
    if statement_import_held(old.id) is not null then
      raise exception 'Axyon: this statement has lines already matched or checked' using errcode = 'P0036';
    end if;
    new.withdrawn_by := app_user_id();
    new.withdrawn_at := now();
    return new;
  end if;
  raise exception 'Axyon: an import goes from loading to live to withdrawn, and never back' using errcode = 'P0036';
end $$;
create trigger statement_imports_guard before insert or update on statement_imports
  for each row execute function guard_statement_import();

-- Withdrawing an import takes with it the lines no other live import holds.
create or replace function withdraw_statement_lines() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  update statement_lines l set state = 'withdrawn'
   where l.state = 'open'
     and not exists (select 1 from statement_imports i where i.id = l.import_id and i.status = 'live')
     and not exists (select 1 from statement_line_seen s join statement_imports i on i.id = s.import_id where s.line_id = l.id and i.status = 'live')
     and l.id in (select x.id from statement_lines x where x.import_id = new.id union all select s.line_id from statement_line_seen s where s.import_id = new.id);
  return null;
end $$;

create trigger statement_imports_withdraw after update on statement_imports
  for each row when (old.status = 'live' and new.status = 'withdrawn') execute function withdraw_statement_lines();

-- An import left half made is never committed.
create or replace function check_statement_import_done() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  -- Refused unless it is seen to be finished: whoever is set by now may not see it at all.
  if not exists (select 1 from statement_imports i where i.id = new.id and i.status <> 'loading') then
    raise exception 'Axyon: an import is finished in the transaction that starts it' using errcode = 'P0036';
  end if;
  return null;
end $$;
create constraint trigger statement_imports_done after insert on statement_imports
  deferrable initially deferred for each row execute function check_statement_import_done();

-- Lines join only an import being filled, by the person filling it, and go only once their import is
-- withdrawn. Each of those steps on the import asked for the grant (banking:create, banking:edit) in the
-- same way, so it isn't asked again here. What a line's import must be is checked once for all the
-- lines a statement writes, not once for each of 5,000: it is asked under the company's lock, and each
-- asking also asks who may see. The fingerprint is worked out here.
create or replace function guard_statement_line() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if not is_schema_admin() then
      if new.state <> 'open' then
        raise exception 'Axyon: a line starts open' using errcode = 'P0036';
      end if;
      new.created_at := now();
    end if;
    new.fingerprint := statement_fingerprint(new.line_date, new.value_date, new.amount_minor, new.balance_minor, new.description, new.reference, new.bank_id);
    return new;
  end if;
  if is_schema_admin() then
    return new;
  end if;
  if (to_jsonb(new) - 'state') is distinct from (to_jsonb(old) - 'state') then
    raise exception 'Axyon: a statement line stays as the bank wrote it' using errcode = 'P0036';
  end if;
  if not (old.state = 'open' and new.state = 'withdrawn') then
    raise exception 'Axyon: that change of state is not open yet' using errcode = 'P0036';
  end if;
  return new;
end $$;
create trigger statement_lines_guard before insert or update on statement_lines
  for each row execute function guard_statement_line();

create or replace function check_statement_lines_added() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not is_schema_admin() and exists (select 1 from added n where not exists (
       select 1 from statement_imports i where i.id = n.import_id and i.status = 'loading' and i.imported_by = app_user_id())) then
    raise exception 'Axyon: lines are added only while their import is being made' using errcode = 'P0036';
  end if;
  return null;
end $$;
create trigger statement_lines_added after insert on statement_lines
  referencing new table as added for each statement execute function check_statement_lines_added();

create or replace function check_statement_lines_gone() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not is_schema_admin() and exists (select 1 from changed n where n.state = 'withdrawn' and (
       not exists (select 1 from statement_imports i where i.id = n.import_id and i.status = 'withdrawn')
       or exists (select 1 from statement_line_seen s join statement_imports i on i.id = s.import_id where s.line_id = n.id and i.status = 'live'))) then
    raise exception 'Axyon: a line goes only when no statement holds it any more' using errcode = 'P0036';
  end if;
  return null;
end $$;
create trigger statement_lines_gone after update on statement_lines
  referencing new table as changed for each statement execute function check_statement_lines_gone();

create or replace function check_statement_lines_seen() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return null;
  end if;
  if exists (select 1 from added n where not exists (
       select 1 from statement_imports i where i.id = n.import_id and i.status = 'loading' and i.imported_by = app_user_id())) then
    raise exception 'Axyon: lines are added only while their import is being made' using errcode = 'P0036';
  end if;
  if exists (select 1 from added n where not exists (
       select 1 from statement_lines l where l.id = n.line_id and l.state <> 'withdrawn' and l.import_id <> n.import_id)) then
    raise exception 'Axyon: only a line an earlier statement still holds is met again' using errcode = 'P0036';
  end if;
  return null;
end $$;
create trigger statement_line_seen_added after insert on statement_line_seen
  referencing new table as added for each statement execute function check_statement_lines_seen();

create or replace function guard_statement_import_rows() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not is_schema_admin() and not exists (select 1 from statement_imports i where i.id = new.import_id and i.status = 'loading' and i.imported_by = app_user_id()) then
    raise exception 'Axyon: rows are kept only while their import is being made' using errcode = 'P0036';
  end if;
  return new;
end $$;
create trigger statement_import_rows_guard before insert on statement_import_rows
  for each row execute function guard_statement_import_rows();

-- ------------------------------------------- row-level security, grants, records

do $$
declare
  t text;
begin
  foreach t in array array['statement_profiles', 'statement_imports', 'statement_lines', 'statement_line_seen', 'statement_import_rows'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())', t);
    -- A line can show a salary or who paid, so seeing one takes statements:view here too, not only in the
    -- API. Asked once a query, not once a row. With no person set (the worker, and work later parts do
    -- for a company), the company alone decides, as for every other table.
    execute format('create policy statements_view on %I as restrictive for select using ((select app_user_id() is null or app_can(''statements'', ''view'')))', t);
    -- A record: kept, never removed. The app role has no DELETE; TRUNCATE skips row triggers.
    execute format('create trigger %I before delete on %I for each row execute function forbid_change()', t || '_no_delete', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
  end loop;
end $$;

grant select, insert on statement_profiles, statement_imports, statement_lines, statement_line_seen, statement_import_rows to axyon_app;
grant update (status, withdrawn_reason, withdrawn_by, withdrawn_at) on statement_imports to axyon_app;
grant update (state) on statement_lines to axyon_app;

-- ------------------------------------------------- who starts with seeing statements

-- Insert only. FORCE is lifted only inside this transaction, as 0024 to 0029 do, with no temporary table.
do $$
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;
  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, 'statements', g.action
    from roles r
    join (values
      ('Owner', 'view'), ('Owner', 'create'), ('Owner', 'edit'), ('Owner', 'approve'), ('Owner', 'export'), ('Owner', 'delete'), ('Owner', 'admin'),
      ('Accountant', 'view')
    ) as g(role_name, action) on g.role_name = r.name and r.is_system
   where not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = 'statements' and p.action = g.action);
  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
