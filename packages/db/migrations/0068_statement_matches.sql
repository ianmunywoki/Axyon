-- 0068: matches between bank statement lines and the books, made by hand (part G2-12 of the Gate 2 design,
-- first of five; docs/DECISIONS.md, "Bank matching"). Until now a statement line said what the bank saw and
-- nothing in the books answered it. From here on:
--
--   * A match sets lines of one account's statements against what the books hold on that account. A line is
--     matched whole or not at all, and so is a payment or an entry; each has one match at a time (two unique
--     indexes); both sides are the same to the cent; one side is a single thing; and both go the same way.
--       statement_matches: the match, who made it, and when it ended. Read with statements:view.
--       statement_match_lines: its lines. Read the same way.
--       statement_match_moves: its payments and entries, as ids and whether it still holds. Open to the whole
--       company, because guards ask it for people who may not see a statement: one that read nothing would let
--       everything through.
--   * Money in that a statement shows and the books don't hold becomes a payment waiting in To confirm, tied to
--     its line, with none of the bank's words on it. Axyon makes it, or a person who says "it's none of these".
--   * Such a payment is not put in the books while they hold the same amount there, unmatched, until somebody
--     who sees the statement has said that it is another payment (statement_twins).
--   * What the bank shows counts as evidence for a payment only while its match holds (arrival_evidence).
--   * An entry whose line is matched is not reversed: the match ends first.
--   * A statement whose lines only made payments that still wait can be withdrawn, and they go with it.
--
-- Accounts that hold statements already are looked over once after the upgrade, by the worker.
--
-- Nothing here posts to the books. No AI agent, and no work without a person, ends a match.
--
-- Functions re-created here are whole copies, with the change named beside each. From 0027:
-- guard_arrival_evidence. From 0044a: guard_statement_line, statement_import_held. -- From 0053: guard_arrival_ref, arrival_is_evidenced. From 0058: guard_statement_lines_by. From 0060:
-- guard_arrival, record_arrival_decision, check_arrival_confirmed, assert_asked. (test/matches-guards.test.ts holds each to
-- its original but for the lines it names.)
--
-- Forward-safe: new tables, empty columns, a wider list of reasons. The new key on journal_lines reads that
-- whole table once under a lock. It stops if a payment from a statement is there already: no code before this
-- makes one. No temporary tables.

begin;

do $$
begin
  -- FORCE is lifted only inside this transaction, as 0053 does.
  alter table arrivals no force row level security;
  alter table arrival_evidence no force row level security;
  if exists (select 1 from arrivals where origin = 'statement') or exists (select 1 from arrival_evidence where kind = 'statement') then
    raise exception 'A payment from a statement is here already, with no line behind it';
  end if;
  alter table arrivals force row level security;
  alter table arrival_evidence force row level security;
end $$;

-- ------------------------------------------------------------------- keys the links need

alter table journal_lines add constraint journal_lines_whole_key unique (entry_id, line_no, company_id);
alter table arrivals add constraint arrivals_on_account unique (id, money_account_id, company_id);
alter table statement_lines add constraint statement_lines_id_company unique (id, company_id);

-- ------------------------------------------------------------------- the match, and its two sides

create table statement_matches (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  money_account_id  uuid not null,
  -- How it came about. person: somebody matched it. arrived: the line made a payment that waits.
  door              text not null check (door in ('person', 'arrived')),
  -- Empty: Axyon.
  made_by           uuid references users(id),
  made_at           timestamptz not null default now(),
  note              text check (note is null or length(btrim(note)) between 3 and 300),
  request_key       uuid,
  -- "It's none of these": somebody who sees the statement says the money is not what the books already hold.
  cleared_by        uuid references users(id),
  cleared_at        timestamptz,
  ended_by          uuid references users(id),
  ended_at          timestamptz,
  end_note          text check (end_note is null or length(btrim(end_note)) between 3 and 300),
  unique (id, money_account_id, company_id),
  foreign key (money_account_id, company_id) references money_accounts (id, company_id),
  constraint statement_matches_by check (door <> 'person' or made_by is not null),
  constraint statement_matches_cleared check ((cleared_by is null) = (cleared_at is null) and (cleared_by is null or door = 'arrived')),
  constraint statement_matches_ended check ((ended_by is null) = (ended_at is null) and (ended_at is null) = (end_note is null))
);
create unique index statement_matches_request on statement_matches (company_id, request_key) where request_key is not null;
create index statement_matches_account on statement_matches (company_id, money_account_id, made_at);

create table statement_match_lines (
  match_id           uuid not null,
  company_id         uuid not null references companies(id),
  money_account_id   uuid not null,
  statement_line_id  uuid not null,
  live               boolean not null default true,
  ended_at           timestamptz,
  primary key (match_id, statement_line_id),
  foreign key (match_id, money_account_id, company_id) references statement_matches (id, money_account_id, company_id),
  foreign key (statement_line_id, money_account_id, company_id) references statement_lines (id, money_account_id, company_id),
  constraint statement_match_lines_live check (live = (ended_at is null))
);
create unique index statement_match_lines_once on statement_match_lines (company_id, statement_line_id) where live;
create index statement_match_lines_line on statement_match_lines (company_id, statement_line_id);

create table statement_match_moves (
  id                uuid primary key default gen_random_uuid(),
  match_id          uuid not null,
  company_id        uuid not null references companies(id),
  money_account_id  uuid not null,
  -- A payment that came in, or one line of an entry that belongs to no such payment.
  arrival_id        uuid,
  journal_entry_id  uuid,
  line_no           int,
  live              boolean not null default true,
  cleared           boolean not null default false,
  ended_at          timestamptz,
  foreign key (match_id, money_account_id, company_id) references statement_matches (id, money_account_id, company_id),
  foreign key (arrival_id, money_account_id, company_id) references arrivals (id, money_account_id, company_id),
  foreign key (journal_entry_id, line_no, company_id) references journal_lines (entry_id, line_no, company_id),
  constraint statement_match_moves_one check ((arrival_id is null) <> (journal_entry_id is null) and (journal_entry_id is null) = (line_no is null)),
  constraint statement_match_moves_live check (live = (ended_at is null))
);
create unique index statement_match_moves_arrival on statement_match_moves (company_id, arrival_id) where live and arrival_id is not null;
create unique index statement_match_moves_entry on statement_match_moves (company_id, journal_entry_id, line_no) where live and journal_entry_id is not null;
create index statement_match_moves_match on statement_match_moves (match_id);
create index statement_match_moves_of_arrival on statement_match_moves (company_id, arrival_id) where arrival_id is not null;

/** When each account's lines were last looked over for money that waits, and when that was last asked for. */
create table statement_passes (
  company_id        uuid not null references companies(id),
  money_account_id  uuid not null,
  wanted_at         timestamptz not null default now(),
  done_at           timestamptz,
  -- Looks that failed since the last one that went through: each waits longer than the one before.
  failures          int not null default 0 check (failures >= 0),
  failed_at         timestamptz,
  primary key (company_id, money_account_id),
  foreign key (money_account_id, company_id) references money_accounts (id, company_id)
);

do $$
declare
  t text;
begin
  foreach t in array array['statement_matches', 'statement_match_lines', 'statement_match_moves', 'statement_passes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())', t);
    execute format('create trigger %I before delete on %I for each row execute function forbid_change()', t || '_no_delete', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
  end loop;
  -- As the lines themselves (0044a, AP-025). Not the payments and entries: see the top of this file.
  foreach t in array array['statement_matches', 'statement_match_lines'] loop
    execute format('create policy statements_view on %I as restrictive for select using ((select app_user_id() is null or app_can(''statements'', ''view'')))', t);
  end loop;
end $$;
grant select, insert on statement_matches, statement_match_lines, statement_match_moves, statement_passes to axyon_app;
grant update (cleared_by, cleared_at, ended_by, ended_at, end_note) on statement_matches to axyon_app;
grant update (live, ended_at) on statement_match_lines to axyon_app;
grant update (live, cleared, ended_at) on statement_match_moves to axyon_app;
grant update (wanted_at, done_at, failures, failed_at) on statement_passes to axyon_app;

-- ------------------------------------------------------------------- what the bank showed, beside a payment

alter table arrival_evidence
  add column statement_line_id uuid,
  -- Whoever imported the statements that show the line: a statement is their claim, not the bank's proof.
  add column imported_by uuid[],
  add column withdrawn_at timestamptz,
  add constraint arrival_evidence_line foreign key (statement_line_id, company_id) references statement_lines (id, company_id),
  add constraint arrival_evidence_statement check ((kind = 'statement') = (statement_line_id is not null) and (kind = 'statement' or (imported_by is null and withdrawn_at is null))
                                                   and (kind <> 'statement' or (rank = 2 and cardinality(imported_by) > 0)));
create index arrival_evidence_by_line on arrival_evidence (company_id, statement_line_id) where statement_line_id is not null;
grant update (withdrawn_at) on arrival_evidence to axyon_app;

-- ------------------------------------------------------------------- payments from a statement

-- The whole list (0027), with two reasons that a match alone gives.
alter table arrivals drop constraint arrivals_set_aside_reason_check;
alter table arrivals add constraint arrivals_set_aside_reason_check check (set_aside_reason is null or set_aside_reason in
  ('duplicate_of', 'test_payment', 'provider_says_not_paid', 'before_opening_date', 'statement_withdrawn', 'matched_elsewhere'));
-- People who may see payments and not statements read this row.
alter table arrivals add constraint arrivals_no_bank_text check (origin <> 'statement' or (payer_text is null and note_text is null));

-- ------------------------------------------------------------------- small questions the guards share

/** Is this day of the account checked against the bank, and so closed to change? Not yet: G2-14 re-creates this, and every guard here asks it. */
create or replace function statement_day_checked(p_account uuid, p_day date) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select false
$$;

/** The payment an entry belongs to on this account: what it was put against, or the taking back of that. */
create or replace function payment_of_entry(p_entry uuid, p_account uuid, p_company uuid) returns uuid
language sql stable set search_path = public, pg_temp as $$
  select a.id from arrival_allocations l join arrivals a on a.id = l.arrival_id and a.company_id = l.company_id
   where l.company_id = p_company and a.money_account_id = p_account and (l.journal_entry_id = p_entry or l.reversed_by_entry = p_entry) limit 1
$$;

/** Is a payment, or one set aside as its double, matched to a statement line now? */
create or replace function payment_seen_at_bank(p_arrival uuid, p_company uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from statement_match_moves m where m.company_id = p_company and m.live
                    and (m.arrival_id = p_arrival or m.arrival_id in (select d.id from arrivals d where d.company_id = p_company and d.duplicate_of = p_arrival)))
$$;

/**
 * The day of a Paystack payout of this net that is on its way to an account, near a day; else null. With its owner's
 * rights, because people who only confirm or approve payments don't read payouts, and the rule below asks for them.
 */
create policy payout_asked on provider_settlements for select to current_user using (company_id = app_company_id() and current_setting('app.payout_asked', true) = 'on');
create or replace function payout_on_its_way(p_account uuid, p_on date, p_amount bigint) returns date
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  found_on date;
begin
  if app_user_id() is not null and not (app_can('payments', 'view') or app_can('payments', 'create') or app_can('payments', 'approve') or app_can('statements', 'view')) then
    return null;
  end if;
  perform set_config('app.payout_asked', 'on', true);
  select s.settled_on into found_on from provider_settlements s
   where s.company_id = app_company_id() and s.net_minor = p_amount and s.state in ('pending', 'held', 'waiting') and s.settled_on between p_on - 7 and p_on + 7
     and p_account = coalesce(s.payout_account_id, (select p.paystack_payout_account from payment_settings p where p.company_id = s.company_id))
   order by abs(s.settled_on - p_on), s.settled_on limit 1;
  perform set_config('app.payout_asked', '', true);
  return found_on;
end $$;
revoke all on function payout_on_its_way(uuid, date, bigint) from public;
grant execute on function payout_on_its_way(uuid, date, bigint) to axyon_app;

/**
 * What the books hold already on an account for one amount, within a week of a day, that no statement line is
 * matched to: an entry of its own, a payment recorded or waiting that did not come from a statement, or a
 * Paystack payout on its way there. Any of them may be the money a line shows. (`p_arrival`: the payment asked about.)
 */
create or replace function statement_twins(p_account uuid, p_on date, p_amount bigint, p_arrival uuid)
returns table (kind text, arrival_id uuid, journal_entry_id uuid, line_no int, on_day date)
language sql stable set search_path = public, pg_temp as $$
  select 'entry', null::uuid, e.id, l.line_no, e.entry_date
    from money_accounts m join journal_lines l on l.company_id = m.company_id and l.account_code = m.ledger_account
    join journal_entries e on e.id = l.entry_id and e.company_id = l.company_id
   where m.id = p_account and l.debit_minor - l.credit_minor = p_amount and e.entry_date between p_on - 7 and p_on + 7
     and e.source_type <> 'opening' and e.reversal_of is null and not exists (select 1 from journal_entries x where x.company_id = e.company_id and x.reversal_of = e.id)
     and payment_of_entry(e.id, m.id, m.company_id) is null
     and not exists (select 1 from statement_match_moves s where s.company_id = l.company_id and s.journal_entry_id = l.entry_id and s.line_no = l.line_no and s.live)
  union all
  select 'payment', a.id, null, null, a.arrived_on
    from arrivals a
   where a.money_account_id = p_account and a.amount_minor = p_amount and a.origin <> 'statement' and a.id is distinct from p_arrival
     and a.state in ('to_confirm', 'awaiting_approval', 'confirmed', 'parked') and a.arrived_on between p_on - 7 and p_on + 7 and not payment_seen_at_bank(a.id, a.company_id)
  union all
  select 'payout', null, null, null, d.on_day
    from (select payout_on_its_way(p_account, p_on, p_amount) as on_day) d where d.on_day is not null
$$;

/** A bank's id or reference as a payment may keep it: written as one word of 6 to 30 letters and digits, with a digit in it, and no phone number. Else null. */
create or replace function statement_reference(p text) returns text
language sql immutable as $$
  select case when p ~ '^[A-Za-z0-9]{6,30}$' and p ~ '[0-9]' and p !~ '^(0|(00)?254)?[17][0-9]{8}$' then upper(p) end
$$;

/** Does something in the books answer for this line? A payment that still waits does not, though its line is taken. */
create or replace function statement_line_explained(p_line uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from statement_match_lines l where l.statement_line_id = p_line and l.live)
     and not exists (
       select 1 from statement_match_lines l join statement_match_moves m on m.match_id = l.match_id and m.company_id = l.company_id and m.live
         join arrivals a on a.id = m.arrival_id and a.company_id = m.company_id
         left join arrivals t on t.id = a.duplicate_of and t.company_id = a.company_id
        where l.statement_line_id = p_line and l.live
          -- Set aside as another's double: that one answers. From before the opening balances: they do.
          and not (coalesce(t.state, a.state) in ('confirmed', 'parked') or a.set_aside_reason is not distinct from 'before_opening_date'))
$$;

-- ------------------------------------------------------------------- who makes a match, and who ends one

create or replace function guard_statement_match() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: lines are matched in a read committed transaction' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  if person is not null and (not app_can('banking', 'edit') or not app_can('statements', 'view') or exists (select 1 from users u where u.id = person and u.is_agent)) then
    raise exception 'Your role does not allow matching statement lines' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if new.ended_at is not null or new.ended_by is not null or new.end_note is not null then
      raise exception 'Axyon: a match starts live' using errcode = 'P0036';
    end if;
    -- With no person: a payment made from its line, and nothing else.
    if person is null and (new.door <> 'arrived' or new.note is not null or new.request_key is not null) then
      raise exception 'Axyon: a person matches what a statement shows' using errcode = '42501';
    end if;
    new.made_by := person;
    new.made_at := now();
    new.cleared_by := case when new.door = 'arrived' then person end;
    new.cleared_at := case when new.cleared_by is not null then now() end;
    return new;
  end if;
  if person is null then
    raise exception 'Axyon: a person ends a match' using errcode = '42501';
  end if;
  if old.ended_at is not null or (to_jsonb(new) - array['ended_by', 'ended_at', 'end_note', 'cleared_by', 'cleared_at']) is distinct from (to_jsonb(old) - array['ended_by', 'ended_at', 'end_note', 'cleared_by', 'cleared_at']) then
    raise exception 'Axyon: a match stays as it was made, and ends once' using errcode = 'P0036';
  end if;
  if new.ended_at is not null then
    if (new.cleared_by, new.cleared_at) is distinct from (old.cleared_by, old.cleared_at) or new.end_note is null then
      raise exception 'Axyon: say why a match ends' using errcode = 'P0036';
    end if;
    new.ended_by := person;
    new.ended_at := now();
    return new;
  end if;
  if old.door <> 'arrived' or old.cleared_at is not null or new.cleared_at is null or new.ended_by is not null or new.end_note is not null then
    raise exception 'Axyon: a match stays as it was made, and ends once' using errcode = 'P0036';
  end if;
  new.cleared_by := person;
  new.cleared_at := now();
  return new;
end $$;
create trigger statement_matches_guard before insert or update on statement_matches for each row execute function guard_statement_match();

/** The two sides follow their match: written with it, by whoever makes it, and over when it is. */
create or replace function guard_statement_match_side() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  h statement_matches;
  e journal_entries;
  a arrivals;
begin
  if is_schema_admin() then
    return new;
  end if;
  if app_user_id() is not null and (not (app_can('banking', 'edit') and app_can('statements', 'view')) or exists (select 1 from users u where u.id = app_user_id() and u.is_agent)) then
    raise exception 'Your role does not allow matching statement lines' using errcode = '42501';
  end if;
  select * into h from statement_matches where id = new.match_id and company_id = new.company_id;
  if h.id is null then
    raise exception 'Axyon: that match is not there' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    if (to_jsonb(new) - array['live', 'ended_at', 'cleared']) is distinct from (to_jsonb(old) - array['live', 'ended_at', 'cleared']) or not old.live then
      raise exception 'Axyon: a match stays as it was made, and ends once' using errcode = 'P0036';
    end if;
    if h.ended_at is not distinct from now() and not new.live then
      new.ended_at := now();
      return new;
    end if;
    if tg_table_name = 'statement_match_moves' and h.cleared_at is not distinct from now() and new.live and (to_jsonb(new)->>'cleared')::boolean and not (to_jsonb(old)->>'cleared')::boolean then
      return new;
    end if;
    raise exception 'Axyon: the two sides of a match end with it' using errcode = 'P0036';
  end if;
  if h.made_at <> now() or h.made_by is distinct from app_user_id() or h.ended_at is not null then
    raise exception 'Axyon: a match is made whole, by the person making it' using errcode = 'P0036';
  end if;
  new.live := true;
  new.ended_at := null;
  if tg_table_name = 'statement_match_lines' then
    return new;
  end if;
  new.cleared := h.cleared_by is not null;
  if new.arrival_id is not null then
    select * into a from arrivals where id = new.arrival_id and company_id = new.company_id;
    if a.id is null or a.state not in ('to_confirm', 'awaiting_approval', 'confirmed', 'parked') or (a.origin = 'statement') <> (h.door = 'arrived') then
      raise exception 'Axyon: that payment can''t be matched' using errcode = 'P0036';
    end if;
    return new;
  end if;
  select * into e from journal_entries where id = new.journal_entry_id and company_id = new.company_id;
  if h.door <> 'person' or e.id is null or e.source_type = 'opening' or e.reversal_of is not null
     or exists (select 1 from journal_entries x where x.company_id = e.company_id and x.reversal_of = e.id)
     or not exists (select 1 from journal_lines l join money_accounts m on m.company_id = l.company_id and m.ledger_account = l.account_code
                     where l.entry_id = e.id and l.line_no = new.line_no and l.company_id = e.company_id and m.id = new.money_account_id) then
    raise exception 'Axyon: only what stands in the books on the line''s own account is matched to it' using errcode = 'P0036';
  end if;
  if payment_of_entry(e.id, new.money_account_id, new.company_id) is not null then
    raise exception 'Axyon: that entry belongs to a payment, and the payment is what is matched' using errcode = 'P0036';
  end if;
  return new;
end $$;
create trigger statement_match_lines_guard before insert or update on statement_match_lines for each row execute function guard_statement_match_side();
create trigger statement_match_moves_guard before insert or update on statement_match_moves for each row execute function guard_statement_match_side();

/** Ending a match ends both its sides, and what the bank showed for its payment. Clearing one tells the side everybody reads. */
create or replace function follow_statement_match() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.ended_at is not null and old.ended_at is null then
    update statement_match_lines set live = false, ended_at = new.ended_at where match_id = new.id and company_id = new.company_id;
    update statement_match_moves set live = false, ended_at = new.ended_at where match_id = new.id and company_id = new.company_id;
    update arrival_evidence v set withdrawn_at = new.ended_at
     where v.company_id = new.company_id and v.kind = 'statement' and v.withdrawn_at is null
       and v.arrival_id in (select m.arrival_id from statement_match_moves m where m.match_id = new.id and m.arrival_id is not null)
       and v.statement_line_id in (select l.statement_line_id from statement_match_lines l where l.match_id = new.id);
  elsif new.cleared_at is not null and old.cleared_at is null then
    update statement_match_moves set cleared = true where match_id = new.id and company_id = new.company_id;
  end if;
  return null;
end $$;
create trigger statement_matches_follow after update on statement_matches for each row execute function follow_statement_match();

/** A line is matched while a match holds it, and open once none does. */
create or replace function follow_match_line() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    update statement_lines set state = 'matched' where id = new.statement_line_id and company_id = new.company_id and state = 'open';
    if not found then
      raise exception 'Axyon: that line is matched already, or gone' using errcode = 'P0036';
    end if;
    -- What somebody matched may be what kept another line for a person: that one is looked at again.
    if app_user_id() is not null then
      insert into statement_passes (company_id, money_account_id) values (new.company_id, new.money_account_id)
        on conflict (company_id, money_account_id) do update set wanted_at = now();
    end if;
  else
    update statement_lines set state = 'open' where id = new.statement_line_id and company_id = new.company_id and state = 'matched';
    -- The money it shows is looked over again.
    insert into statement_passes (company_id, money_account_id) values (new.company_id, new.money_account_id)
      on conflict (company_id, money_account_id) do update set wanted_at = now();
  end if;
  return null;
end $$;
create trigger statement_match_lines_follow after insert on statement_match_lines for each row execute function follow_match_line();
create trigger statement_match_lines_over after update on statement_match_lines for each row when (old.live and not new.live) execute function follow_match_line();

-- ------------------------------------------------------------------- what a match must add up to

/** One match, whole: asked at commit, once all of it is written. */
create or replace function assert_statement_match(p_match uuid, p_company uuid) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  h statement_matches;
  n_lines int;
  n_moves int;
  live_lines int;
  live_moves int;
  at_bank bigint;
  in_books bigint;
  ways int;
  far boolean;
begin
  select * into h from statement_matches where id = p_match and company_id = p_company;
  if h.id is null then
    raise exception 'Axyon: that match is not there' using errcode = '42501';
  end if;
  select count(*), count(*) filter (where l.live), sum(s.amount_minor) into n_lines, live_lines, at_bank
    from statement_match_lines l join statement_lines s on s.id = l.statement_line_id and s.company_id = l.company_id where l.match_id = h.id and l.company_id = h.company_id;
  select count(*), count(*) filter (where m.live), sum(coalesce(a.amount_minor, j.debit_minor - j.credit_minor)) into n_moves, live_moves, in_books
    from statement_match_moves m left join arrivals a on a.id = m.arrival_id and a.company_id = m.company_id
    left join journal_lines j on j.entry_id = m.journal_entry_id and j.line_no = m.line_no and j.company_id = m.company_id where m.match_id = h.id and m.company_id = h.company_id;
  if n_lines = 0 or n_moves = 0 or live_lines <> (case when h.ended_at is null then n_lines else 0 end) or live_moves <> (case when h.ended_at is null then n_moves else 0 end) then
    raise exception 'Axyon: both sides of a match stand together, and end together' using errcode = 'P0036';
  end if;
  if exists (select 1 from statement_match_lines l join statement_lines s on s.id = l.statement_line_id and s.company_id = l.company_id
              where l.match_id = h.id and l.company_id = h.company_id and statement_day_checked(h.money_account_id, s.line_date)) then
    raise exception 'Axyon: those days are checked against the bank' using errcode = 'P0036';
  end if;
  if h.ended_at is not null then
    return;
  end if;
  if n_lines > 1 and n_moves > 1 then
    raise exception 'Axyon: one line, or one thing in the books: never several against several' using errcode = 'P0036';
  end if;
  if at_bank is distinct from in_books then
    raise exception 'Axyon: a match is the same at the bank and in the books, to the cent' using errcode = 'P0036';
  end if;
  select count(distinct w) into ways from (
    select sign(s.amount_minor) as w from statement_match_lines l join statement_lines s on s.id = l.statement_line_id and s.company_id = l.company_id where l.match_id = h.id
    union all
    select case when m.arrival_id is not null then 1 else sign(j.debit_minor - j.credit_minor) end
      from statement_match_moves m left join journal_lines j on j.entry_id = m.journal_entry_id and j.line_no = m.line_no and j.company_id = m.company_id where m.match_id = h.id) x;
  if ways <> 1 then
    raise exception 'Axyon: everything in a match goes the same way' using errcode = 'P0036';
  end if;
  if exists (select 1 from statement_match_lines l join statement_lines s on s.id = l.statement_line_id and s.company_id = l.company_id
              where l.match_id = h.id and (s.state <> 'matched' or not exists (
                select 1 from statement_imports i where i.status = 'live' and i.company_id = s.company_id
                   and (i.id = s.import_id or exists (select 1 from statement_line_seen x where x.line_id = s.id and x.import_id = i.id))))) then
    raise exception 'Axyon: only a line that a statement still shows is matched' using errcode = 'P0036';
  end if;
  -- What the bank showed stands beside each payment, line by line.
  if exists (select 1 from statement_match_moves m join statement_match_lines l on l.match_id = m.match_id and l.company_id = m.company_id
              where m.match_id = h.id and m.arrival_id is not null and not exists (
                select 1 from arrival_evidence v where v.company_id = m.company_id and v.arrival_id = m.arrival_id and v.statement_line_id = l.statement_line_id and v.withdrawn_at is null)) then
    raise exception 'Axyon: a matched payment names the line that shows it' using errcode = 'P0036';
  end if;
  if h.door = 'arrived' then
    -- Money from before the opening balances is in them already (asked as the match is made. Balances brought in later: check_arrival_confirmed).
    if h.made_at = now() and exists (
         select 1 from statement_match_lines l join statement_lines s on s.id = l.statement_line_id and s.company_id = l.company_id
           join import_batches b on b.company_id = s.company_id and b.kind = 'opening_balances' and b.journal_entry_id is not null and b.reversed_at is null and s.line_date < b.opening_date
          where l.match_id = h.id) then
      raise exception 'Axyon: the opening balances hold that money already' using errcode = 'P0036';
    end if;
    if n_lines <> 1 or n_moves <> 1 or not exists (
         select 1 from statement_match_moves m join arrivals a on a.id = m.arrival_id and a.company_id = m.company_id
           join statement_match_lines l on l.match_id = m.match_id join statement_lines s on s.id = l.statement_line_id and s.company_id = l.company_id
          where m.match_id = h.id and a.origin = 'statement' and a.arrived_on = s.line_date and a.money_account_id = s.money_account_id and a.amount_minor = s.amount_minor) then
      raise exception 'Axyon: a payment from a statement is its line: that amount, that day, that account' using errcode = 'P0036';
    end if;
    return;
  end if;
  -- Far apart, or with a locked month's end between them: whoever matches them says why.
  select exists (
    select 1 from statement_match_lines l join statement_lines s on s.id = l.statement_line_id and s.company_id = l.company_id
      cross join (select coalesce(a.arrived_on, e.entry_date) as on_day from statement_match_moves m left join arrivals a on a.id = m.arrival_id and a.company_id = m.company_id
                    left join journal_entries e on e.id = m.journal_entry_id and e.company_id = m.company_id where m.match_id = h.id) b
     where l.match_id = h.id and (abs(s.line_date - b.on_day) > 31
        or exists (select 1 from period_locks p where p.company_id = h.company_id and p.locked_through >= least(s.line_date, b.on_day) and p.locked_through < greatest(s.line_date, b.on_day)))) into far;
  if far and h.note is null then
    raise exception 'Axyon: a match far apart, or across a locked month, says why' using errcode = 'P0036';
  end if;
end $$;

create or replace function check_statement_match() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'statement_matches' then
    perform assert_statement_match(new.id, new.company_id);
  else
    perform assert_statement_match(new.match_id, new.company_id);
  end if;
  return null;
end $$;
create constraint trigger statement_matches_whole after insert or update on statement_matches
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_statement_match();
create constraint trigger statement_match_lines_whole after insert on statement_match_lines
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_statement_match();
create constraint trigger statement_match_moves_whole after insert on statement_match_moves
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_statement_match();

/**
 * A payment beside its match, asked of the side everybody may read, because whoever confirms may not see a
 * statement. One from a statement has its line until it is set aside with it. A matched one keeps its amount,
 * and is never reversed, nor said never to have come. And a payment with every one set aside as its double has
 * one match in all, so that one receipt never answers for two lines.
 */
create or replace function check_arrival_line() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  a arrivals;
  live boolean;
  over boolean;
  n int;
begin
  if tg_table_name = 'arrivals' then
    select * into a from arrivals where id = new.id and company_id = new.company_id;
  else
    select * into a from arrivals where id = new.arrival_id and company_id = new.company_id;
  end if;
  if a.id is null then
    raise exception 'Axyon: that payment is not there' using errcode = 'P0027';
  end if;
  live := exists (select 1 from statement_match_moves m where m.company_id = a.company_id and m.arrival_id = a.id and m.live);
  over := a.state = 'set_aside' and coalesce(a.set_aside_reason, '') in ('statement_withdrawn', 'matched_elsewhere');
  if over and (live or not exists (select 1 from statement_match_moves m where m.company_id = a.company_id and m.arrival_id = a.id)) then
    raise exception 'Axyon: a payment lets its line go as it is set aside' using errcode = 'P0036';
  end if;
  if a.origin = 'statement' and not live and not over then
    raise exception 'Axyon: a payment from a statement has its line behind it' using errcode = 'P0036';
  end if;
  if live and (a.state = 'reversed' or (a.state = 'set_aside' and coalesce(a.set_aside_reason, '') not in ('duplicate_of', 'before_opening_date'))) then
    raise exception 'Axyon: the bank shows this payment. End its match first' using errcode = 'P0036', constraint = 'entry_matched';
  end if;
  if live and tg_table_name = 'arrivals' and tg_op = 'UPDATE' then
    if old.amount_minor <> new.amount_minor then
      raise exception 'Axyon: the bank shows this payment. End its match first' using errcode = 'P0036', constraint = 'entry_matched';
    end if;
  end if;
  select count(*) into n from statement_match_moves m join arrivals f on f.id = m.arrival_id and f.company_id = m.company_id
   where m.company_id = a.company_id and m.live and coalesce(f.duplicate_of, f.id) = coalesce(a.duplicate_of, a.id);
  if n > 1 then
    raise exception 'Axyon: one payment answers for one match, and its double shares it' using errcode = 'P0036', constraint = 'one_line_each';
  end if;
  return null;
end $$;
create constraint trigger arrivals_from_a_line after insert on arrivals
  deferrable initially deferred for each row when (new.origin = 'statement' and not journal_writer_is_admin()) execute function check_arrival_line();
create constraint trigger arrivals_and_their_line after update on arrivals
  deferrable initially deferred for each row when ((old.state, old.amount_minor) is distinct from (new.state, new.amount_minor) and not journal_writer_is_admin()) execute function check_arrival_line();
create constraint trigger statement_match_moves_payment after insert or update on statement_match_moves
  deferrable initially deferred for each row when (new.arrival_id is not null and not journal_writer_is_admin()) execute function check_arrival_line();

/** Which of the two it was: its statement was withdrawn, or its line is matched to something else. By somebody who sees lines, or refused. */
create or replace function check_line_let_go() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (
       select 1 from statement_match_moves m join statement_match_lines l on l.match_id = m.match_id and l.company_id = m.company_id
         join statement_lines s on s.id = l.statement_line_id and s.company_id = l.company_id
        where m.company_id = new.company_id and m.arrival_id = new.id and m.ended_at = now()
          and case new.set_aside_reason when 'statement_withdrawn' then s.state = 'withdrawn'
                else exists (select 1 from statement_match_lines n join statement_matches h on h.id = n.match_id and h.company_id = n.company_id
                              where n.company_id = s.company_id and n.statement_line_id = s.id and n.live and h.door = 'person' and h.made_at = now()) end) then
    raise exception 'Axyon: a payment is let go only with its statement, or for another match of its line' using errcode = 'P0036';
  end if;
  return null;
end $$;
create constraint trigger arrivals_let_go after update on arrivals
  deferrable initially deferred for each row when (old.state <> 'set_aside' and new.set_aside_reason in ('statement_withdrawn', 'matched_elsewhere') and not journal_writer_is_admin()) execute function check_line_let_go();

/** What a statement showed is written with its match, for that line and that payment. */
create or replace function check_statement_evidence() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from statement_match_lines l join statement_match_moves m on m.match_id = l.match_id and m.company_id = l.company_id
                   join statement_matches h on h.id = l.match_id and h.company_id = l.company_id
                  where l.company_id = new.company_id and l.statement_line_id = new.statement_line_id and l.live and m.arrival_id = new.arrival_id and m.live and h.made_at = now()) then
    raise exception 'Axyon: a payment is shown by a statement only through a match made now' using errcode = 'P0036';
  end if;
  return null;
end $$;
create constraint trigger arrival_evidence_matched after insert on arrival_evidence
  deferrable initially deferred for each row when (new.kind = 'statement' and not journal_writer_is_admin()) execute function check_statement_evidence();

/** A reference said to be a statement's is its line's own: Axyon's for the line, or the bank's as the bank wrote it, in that account's own scope. */
create or replace function check_statement_reference() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (
       select 1 from arrivals a join statement_match_moves m on m.arrival_id = a.id and m.company_id = a.company_id join statement_match_lines l on l.match_id = m.match_id and l.company_id = m.company_id
         join statement_lines s on s.id = l.statement_line_id and s.company_id = l.company_id join money_accounts c on c.id = s.money_account_id and c.company_id = s.company_id
        where a.id = new.arrival_id and a.company_id = new.company_id and a.origin = 'statement'
          and (new.scope = 'bank:' || c.id and new.reference = 'STM' || upper(replace(s.id::text, '-', ''))
               or new.scope = case c.kind when 'bank' then 'bank:' || c.id else c.kind end
                  and new.reference is not distinct from coalesce(statement_reference(s.bank_id), case when c.kind = 'bank' then statement_reference(s.reference) end))) then
    raise exception 'Axyon: that reference is not the one on its statement line' using errcode = 'P0036';
  end if;
  return null;
end $$;
create constraint trigger arrival_refs_on_statement after insert on arrival_refs
  deferrable initially deferred for each row when (new.kind = 'statement' and not journal_writer_is_admin()) execute function check_statement_reference();

/** What the bank shows is not reversed under its match. A payment is undone as before: its match holds the payment, not its entries. */
create or replace function refuse_reversing_matched() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  -- In turn with whoever is matching it now: they take this lock too.
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  if exists (select 1 from statement_match_moves m where m.company_id = new.company_id and m.journal_entry_id = new.reversal_of and m.live) then
    raise exception 'Axyon: a statement line is matched to this entry. End the match first' using errcode = 'P0036', constraint = 'entry_matched';
  end if;
  return new;
end $$;
create trigger journal_entries_matched before insert on journal_entries for each row when (new.reversal_of is not null) execute function refuse_reversing_matched();

-- ------------------------------------------------------------------- looking over the lines

/** Asked for by an import, by a match that ends, and by people who may do either; done by Axyon alone. */
create or replace function guard_statement_pass() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if app_user_id() is not null then
    if not (app_can('banking', 'create') or app_can('banking', 'edit')) or (case when tg_op = 'INSERT' then new.done_at is not null or new.failures <> 0 or new.failed_at is not null else (new.done_at, new.failures, new.failed_at) is distinct from (old.done_at, old.failures, old.failed_at) end) then
      raise exception 'Your role does not allow this' using errcode = '42501';
    end if;
    new.wanted_at := now();
  end if;
  if tg_op = 'UPDATE' and (new.company_id, new.money_account_id) is distinct from (old.company_id, old.money_account_id) then
    raise exception 'Axyon: that stays as it is' using errcode = 'P0036';
  end if;
  return new;
end $$;
create trigger statement_passes_guard before insert or update on statement_passes for each row execute function guard_statement_pass();

create or replace function want_statement_pass() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  insert into statement_passes (company_id, money_account_id) values (new.company_id, new.money_account_id)
    on conflict (company_id, money_account_id) do update set wanted_at = now();
  return null;
end $$;
create trigger statement_imports_pass after update on statement_imports
  for each row when (old.status = 'loading' and new.status = 'live') execute function want_statement_pass();

create policy worker_scan on statement_passes for select to current_user using (current_setting('app.worker_scan', true) = 'statements');
/** Accounts whose lines are due a look: asked for since the last one, or an hour has gone by (the books move too). Ids only, for the worker. */
create or replace function due_statement_passes(p_now timestamptz, p_limit int) returns table (company_id uuid, money_account_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_limit not between 1 and 1000 then
    raise exception 'Axyon: limits out of range' using errcode = '22023';
  end if;
  perform set_config('app.worker_scan', 'statements', true);
  return query
    select p.company_id, p.money_account_id from statement_passes p
     where (p.done_at is null or p.wanted_at > p.done_at or p.done_at < p_now - interval '1 hour')
       -- One that failed waits twice as long each time, up to an hour, and behind the others.
       and (p.failed_at is null or p.failed_at < p_now - least(60, 2 ^ p.failures) * interval '1 minute')
     order by p.failures, p.done_at nulls first, p.company_id, p.money_account_id limit p_limit;
  perform set_config('app.worker_scan', '', true);
end $$;
revoke all on function due_statement_passes(timestamptz, int) from public;
grant execute on function due_statement_passes(timestamptz, int) to axyon_worker;

-- ------------------------------------------------------------------- the same money, typed after its statement

-- Kept when somebody types a payment that a statement shows already, and says that it is another one: whoever recorded it.
alter table arrivals add column another_payment boolean not null default false;
alter table arrivals add constraint arrivals_another_payment check (not another_payment or origin in ('hand', 'paste'));
grant update (another_payment) on arrivals to axyon_app;

/** A payment from a statement, for one amount on one account within a week of a day, that stands or waits: the money somebody is typing may be it. */
create or replace function statement_payment_like(p_account uuid, p_on date, p_amount bigint, p_company uuid) returns uuid
language sql stable set search_path = public, pg_temp as $$
  select a.id from arrivals a
   where a.company_id = p_company and a.money_account_id = p_account and a.amount_minor = p_amount and a.origin = 'statement'
     and a.state in ('to_confirm', 'awaiting_approval', 'confirmed', 'parked') and a.arrived_on between p_on - 7 and p_on + 7
   order by abs(a.arrived_on - p_on), a.arrived_on, a.id limit 1
$$;

/** Typed or pasted, and on a statement already: refused, unless whoever records it says it is another payment. */
create or replace function check_typed_once() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if exists (select 1 from arrivals a where a.id = new.id and a.company_id = new.company_id and a.state = 'confirmed' and not a.another_payment and a.amount_minor = new.amount_minor)
     and statement_payment_like(new.money_account_id, new.arrived_on, new.amount_minor, new.company_id) is not null then
    raise exception 'Axyon: a payment from a statement is here for the same money' using errcode = 'P0027', constraint = 'on_a_statement';
  end if;
  return null;
end $$;
create constraint trigger arrivals_typed_once after insert on arrivals
  deferrable initially deferred for each row when (new.origin in ('hand', 'paste') and not journal_writer_is_admin()) execute function check_typed_once();
create constraint trigger arrivals_grown_once after update of amount_minor on arrivals
  deferrable initially deferred for each row when (new.origin in ('hand', 'paste') and new.amount_minor > old.amount_minor and not journal_writer_is_admin()) execute function check_typed_once();

-- ------------------------------------------------------------------- other money in, from one's own import

/** Is a statement that this person alone imported all that shows this payment? The file could be made up. */
create or replace function arrival_from_own_import(p_arrival uuid, p_person uuid, p_company uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from arrivals a where a.id = p_arrival and a.company_id = p_company and a.origin = 'statement')
     and not exists (select 1 from arrival_evidence e where e.company_id = p_company and e.arrival_id = p_arrival and e.withdrawn_at is null and (e.rank = 1 or e.kind = 'statement' and exists (select 1 from unnest(e.imported_by) u where u <> p_person)))
$$;

/** Anyone else, active in this company and not an AI agent, who may approve money in. The test app_other_payout_approvers() makes for payouts. */
create or replace function app_other_money_in_approvers() returns integer
language sql stable as $$
  select count(distinct m.user_id)::int
    from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id and rp.scope = 'all'
    join users u on u.id = m.user_id
   where m.company_id = app_company_id() and m.status = 'active' and m.user_id <> app_user_id() and not u.is_agent
     and (m.expires_at is null or m.expires_at > now()) and rp.module = 'payments' and rp.action in ('approve', 'admin')
$$;

-- ------------------------------------------------------------------- others' functions, whole, with what changes

-- 0060's: money from a statement waits, made by Axyon or by somebody who matches lines; and two more reasons to set
-- it aside, which only a match gives. They are never opened again, and hold nothing back from another payment.

create or replace function guard_arrival() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  att payment_attempts;
  f record;
  t arrivals;
  payer uuid;
  shared boolean;
  held_credit boolean;
  ask arrival_decisions;
  mine arrival_decisions;
  into_books boolean;
begin
  if is_schema_admin() then
    return new;
  end if;
  -- What follows reads other rows as they stand now, one writer at a time per company.
  if person is not null and current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: payments are decided in a read committed transaction' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));

  if tg_op = 'INSERT' then
    -- From a line of a statement: Axyon's own work, or somebody saying the money is none of what the books hold.
    -- It waits, with no client and none of the bank's words; its line stands behind it at commit.
    if new.origin = 'statement' and (new.state <> 'to_confirm' or new.client_id is not null or new.prepared_by is not null or new.confirmed_by is not null
         or new.approved_by is not null or new.attempt_id is not null or new.review_case is not null) then
      raise exception 'Axyon: money on a statement waits for a person to say what it was' using errcode = 'P0027';
    end if;
    if new.confirm_key is not null or new.set_aside_reason is not null or new.set_aside_by is not null or new.set_aside_at is not null or new.duplicate_of is not null then
      raise exception 'Axyon: an arrival is decided after it is recorded' using errcode = 'P0027';
    end if;
    if person is null then
      if new.origin not in ('paystack', 'mpesa', 'wise', 'statement') or new.prepared_by is not null or new.confirmed_by is not null
         or new.state not in ('to_confirm', 'confirmed') or (new.state = 'confirmed' and (new.origin not in ('paystack', 'mpesa') or new.review_case is not null)) then
        raise exception 'Axyon: without a person, only money a provider confirmed to Axyon is recorded' using errcode = '42501';
      end if;
      if new.state = 'to_confirm' and new.origin in ('paystack', 'mpesa') then
        if new.review_case is null or (new.review_case = 'unknown_charge') <> (new.attempt_id is null) then
          raise exception 'Axyon: an online payment waits for a reason, and names its attempt' using errcode = 'P0027';
        end if;
        if new.attempt_id is not null then
          select * into att from payment_attempts where id = new.attempt_id and company_id = new.company_id;
          select * into f from held_payment_facts(att);
          if att.status is distinct from 'needs_review' or att.provider <> new.origin or f.held_amount is distinct from new.amount_minor
             or f.held_case is distinct from new.review_case or new.client_id is not null then
            raise exception 'Axyon: a waiting payment is what its provider said, and has no client until a person decides' using errcode = 'P0027';
          end if;
        end if;
      end if;
      return new;
    end if;
    if new.origin = 'statement' and app_can('banking', 'edit') and app_can('statements', 'view') and not exists (select 1 from users u where u.id = person and u.is_agent) then
      return new;
    end if;
    if not app_can('payments', 'create') then
      raise exception 'Your role does not allow recording payments' using errcode = '42501';
    end if;
    if new.origin not in ('hand', 'paste') or new.prepared_by is distinct from person or new.state <> 'confirmed' or new.confirmed_by is distinct from person
       or new.attempt_id is not null or new.clash_arrival_id is not null then
      raise exception 'A payment is recorded by hand, in the name of the person recording it' using errcode = '42501';
    end if;
    new.confirmed_at := now();
    return new;
  end if;

  if (new.id, new.company_id, new.money_account_id, new.arrived_on, new.origin, new.created_at, new.request_key)
       is distinct from (old.id, old.company_id, old.money_account_id, old.arrived_on, old.origin, old.created_at, old.request_key)
     or (new.prepared_by, new.attempt_id, new.review_case)
       is distinct from (old.prepared_by, old.attempt_id, old.review_case)
     -- The provider's code can come late, and be one that is in the books already: system work then
     -- names the payment that holds it, once, while this one waits.
     or (new.clash_arrival_id is distinct from old.clash_arrival_id
         and not (person is null and old.clash_arrival_id is null and old.state = 'to_confirm' and new.state = 'to_confirm')) then
    raise exception 'Axyon: an arrival keeps its money, account, origin and who recorded it' using errcode = 'P0027';
  end if;
  -- "It is another payment" is said as money is added to one, by whoever records it, and is never taken back.
  if new.another_payment <> old.another_payment and (not new.another_payment or person is null or not app_can('payments', 'create') or new.amount_minor <= old.amount_minor) then
    raise exception 'Axyon: what a person said of a payment stays as it was' using errcode = 'P0027';
  end if;
  if old.state = 'reversed' then
    raise exception 'Axyon: a reversed payment stays reversed' using errcode = 'P0027';
  end if;

  if person is null then
    if (new.amount_minor, new.state, new.client_id, new.confirmed_by, new.confirmed_at, new.confirm_key, new.confirm_digest, new.set_aside_reason, new.set_aside_by, new.set_aside_at,
        new.duplicate_of, new.reversed_by, new.reversed_at, new.approved_by)
       is distinct from (old.amount_minor, old.state, old.client_id, old.confirmed_by, old.confirmed_at, old.confirm_key, old.confirm_digest, old.set_aside_reason, old.set_aside_by, old.set_aside_at,
        old.duplicate_of, old.reversed_by, old.reversed_at, old.approved_by) then
      raise exception 'Axyon: a person decides what a payment was for' using errcode = '42501';
    end if;
    return new;
  end if;
  if exists (select 1 from users u where u.id = person and u.is_agent) then
    raise exception 'Axyon: a person decides what a payment was for' using errcode = '42501';
  end if;
  -- Whatever changes: payments:create; payments:edit for taking a decision back; payments:approve for
  -- answering what somebody else asked.
  if not app_can('payments', 'create')
     and not (app_can('payments', 'edit') and ((old.state in ('confirmed', 'parked') and new.state in ('reversed', 'to_confirm', 'parked')) or (old.state = 'set_aside' and new.state = 'to_confirm')
                                               or (new.state = old.state and new.amount_minor < old.amount_minor)))
     and not (app_can('payments', 'approve') and ((old.state = 'awaiting_approval' and new.state in ('confirmed', 'to_confirm')) or (old.state = 'parked' and new.state = 'confirmed')))
     and not (app_can('banking', 'edit') and app_can('statements', 'view') and old.state = 'to_confirm' and new.state = 'set_aside' and coalesce(new.set_aside_reason, '') in ('statement_withdrawn', 'matched_elsewhere')) then
    raise exception 'Your role does not allow changing this payment' using errcode = '42501';
  end if;

  held_credit := exists (select 1 from arrival_allocations l where l.arrival_id = old.id and l.company_id = old.company_id and l.kind = 'client_credit' and l.reversed_at is null);
  if new.amount_minor <> old.amount_minor then
    if old.state <> 'confirmed' or new.state <> 'confirmed' or old.origin not in ('hand', 'paste') or arrival_is_evidenced(old.id, old.company_id) then
      raise exception 'Axyon: money a provider or a statement reported keeps its amount' using errcode = 'P0027';
    end if;
    if new.amount_minor < old.amount_minor and not app_can('payments', 'edit') then
      raise exception 'Your role does not allow changing this payment' using errcode = '42501';
    end if;
    if new.amount_minor < old.amount_minor and held_credit then
      raise exception 'Axyon: part of this payment is held as the client''s credit, so it can''t be taken back yet' using errcode = 'P0027';
    end if;
  end if;

  if new.state = old.state then
    if (new.client_id, new.confirmed_by, new.confirmed_at, new.confirm_key, new.confirm_digest, new.set_aside_reason, new.set_aside_by, new.set_aside_at, new.duplicate_of, new.reversed_by, new.reversed_at, new.approved_by)
       is distinct from (old.client_id, old.confirmed_by, old.confirmed_at, old.confirm_key, old.confirm_digest, old.set_aside_reason, old.set_aside_by, old.set_aside_at, old.duplicate_of, old.reversed_by, old.reversed_at, old.approved_by) then
      raise exception 'Axyon: who decided a payment, and for whom, comes only with deciding it' using errcode = 'P0027';
    end if;
    return new;
  end if;

  ask := open_ask(old.id, old.company_id);

  -- Taking a payment typed by hand back, as 0027 let it. Its credit goes with it now, all in one step.
  if old.state = 'confirmed' and new.state = 'reversed' then
    if (new.client_id, new.confirmed_by, new.confirmed_at, new.confirm_key, new.confirm_digest, new.set_aside_reason, new.set_aside_by, new.set_aside_at, new.duplicate_of, new.approved_by)
       is distinct from (old.client_id, old.confirmed_by, old.confirmed_at, old.confirm_key, old.confirm_digest, old.set_aside_reason, old.set_aside_by, old.set_aside_at, old.duplicate_of, old.approved_by) then
      raise exception 'Axyon: a reversal changes nothing else' using errcode = 'P0027';
    end if;
    if old.origin not in ('hand', 'paste') or arrival_is_evidenced(old.id, old.company_id) then
      raise exception 'Axyon: money a provider or a statement reported is never reversed away' using errcode = 'P0027';
    end if;
    if not app_can('payments', 'edit') or new.reversed_by is distinct from person then
      raise exception 'A payment is reversed by someone allowed to, in their own name' using errcode = '42501';
    end if;
    new.reversed_at := now();
    return new;
  end if;
  if new.reversed_by is not null or new.reversed_at is not null or new.amount_minor <> old.amount_minor then
    raise exception 'Axyon: a decision changes nothing about the money' using errcode = 'P0027';
  end if;

  -- Back to waiting: a decision undone, something set aside opened again, or an ask refused or withdrawn.
  -- The row that says so, in this person's name and with their words, is written first.
  if new.state = 'to_confirm' or (old.state = 'confirmed' and new.state = 'parked') then
    select * into mine from arrival_decisions d
     where d.arrival_id = old.id and d.company_id = old.company_id and d.decided_at = now() and d.decided_by = person
       and d.kind = any (case old.state when 'set_aside' then array['reopened'] when 'awaiting_approval' then array['declined', 'withdrawn'] else array['undone'] end);
    if mine.id is null then
      raise exception 'Axyon: a payment goes back to waiting with the decision that sends it there' using errcode = 'P0027';
    end if;
    if old.state in ('confirmed', 'parked') then
      -- What Axyon posted by itself, on the provider's word and the client's own choice, nobody decided.
      if old.confirmed_by is null then
        raise exception 'Axyon: this payment was recorded by Axyon itself, so there is no decision to undo' using errcode = 'P0027';
      end if;
      if not arrival_is_evidenced(old.id, old.company_id) then
        raise exception 'Axyon: a payment typed by hand is reversed, not put back' using errcode = 'P0027';
      end if;
      -- Its money has left the Paystack account with the payout, so it stays in the books, in 2030.
      if arrival_paid_out(old.id, old.company_id) <> (new.state = 'parked') then
        raise exception 'Axyon: a payment Paystack has paid out is parked, and any other goes back to waiting' using errcode = 'P0046';
      end if;
    elsif old.state = 'set_aside' then
      if old.set_aside_reason = 'test_payment' then
        raise exception 'Axyon: a test payment stays set aside' using errcode = 'P0027';
      end if;
      if old.set_aside_reason in ('statement_withdrawn', 'matched_elsewhere') then
        raise exception 'Axyon: its line is somewhere else now, so this payment stays set aside' using errcode = 'P0027';
      end if;
      select * into t from arrivals where id = old.duplicate_of and company_id = old.company_id;
      if t.id is not null and t.origin in ('hand', 'paste') and t.state = 'to_confirm' then
        raise exception 'Axyon: the payment this one doubles is waiting itself, so that one is decided first' using errcode = 'P0027';
      end if;
      if t.id is not null and exists (select 1 from settlement_charges c join arrival_evidence v on v.company_id = c.company_id and v.attempt_id = c.attempt_id
                                       where c.arrival_id = t.id and c.company_id = t.company_id and v.arrival_id = old.id) then
        raise exception 'Axyon: Paystack paid that payment out on this one''s word' using errcode = 'P0046';
      end if;
    elsif old.state <> 'awaiting_approval' then
      raise exception 'Axyon: that change of state is not open' using errcode = 'P0027';
    end if;
    new.client_id := null;
    new.approved_by := null;
    new.confirm_key := null;
    new.confirm_digest := null;
    new.set_aside_reason := null;
    new.set_aside_by := null;
    new.set_aside_at := null;
    new.duplicate_of := null;
    new.confirmed_by := case when new.state = 'parked' then person end;
    new.confirmed_at := case when new.state = 'parked' then now() end;
    return new;
  end if;

  -- Waiting for a second person: nothing is posted, and nothing about the payment changes.
  if old.state = 'to_confirm' and new.state = 'awaiting_approval' then
    if ask.id is null or ask.decided_by <> person or ask.decided_at <> now()
       or (new.client_id, new.confirmed_by, new.confirmed_at, new.confirm_key, new.confirm_digest, new.approved_by, new.set_aside_reason, new.set_aside_by, new.set_aside_at, new.duplicate_of) is distinct from
          (old.client_id, old.confirmed_by, old.confirmed_at, old.confirm_key, old.confirm_digest, old.approved_by, old.set_aside_reason, old.set_aside_by, old.set_aside_at, old.duplicate_of) then
      raise exception 'Axyon: a payment waits for a second person with the ask that says what for' using errcode = 'P0027';
    end if;
    return new;
  end if;

  into_books := new.state = 'confirmed' and old.state in ('to_confirm', 'awaiting_approval', 'parked') or new.state = 'parked' and old.state = 'to_confirm';
  if not into_books and not (old.state = 'to_confirm' and new.state = 'set_aside') then
    raise exception 'Axyon: that change of state is not open' using errcode = 'P0027';
  end if;
  if new.confirm_key is null then
    raise exception 'Axyon: a decision carries its one-time key' using errcode = 'P0027';
  end if;

  if into_books then
    if new.set_aside_reason is not null or new.set_aside_by is not null or new.set_aside_at is not null or new.duplicate_of is not null then
      raise exception 'Axyon: a confirmed payment is not set aside' using errcode = 'P0027';
    end if;
    if old.review_case is not distinct from 'test_payment' then
      raise exception 'Axyon: a test payment never reaches the books' using errcode = 'P0027';
    end if;
    -- Beside a live payment with the same reference it would be the same money twice; and so would it
    -- be if somebody else holds a reference that payment once held. (Or that payment is this one's own
    -- double by now: the owner said that this one has the right amount.)
    if old.clash_arrival_id is not null and (
         not exists (select 1 from arrivals c where c.id = old.clash_arrival_id and c.company_id = old.company_id and (c.state = 'reversed' or c.duplicate_of is not distinct from old.id or c.set_aside_reason in ('statement_withdrawn', 'matched_elsewhere')))
         or exists (select 1 from arrivals o where o.company_id = old.company_id and o.id <> old.id and o.id <> old.clash_arrival_id and o.duplicate_of is distinct from old.id
                       and arrival_shares_ref(old.clash_arrival_id, o.id, old.company_id))) then
      raise exception 'Axyon: this payment''s reference is already in the books' using errcode = 'P0027';
    end if;
    -- Looked up again now: the clash was worked out when this payment came. Typed under another way of
    -- paying, or on a receipt or a credit from before references were kept, it is the same money.
    if exists (
         select 1 from arrival_refs l
          where l.arrival_id = old.id and l.company_id = old.company_id and l.released_at is null
            and (code_held_elsewhere(old.company_id, l.scope, l.reference, old.id) is not null
                 or exists (select 1 from receipts r where r.company_id = old.company_id and r.reference = l.reference and r.reversed_at is null and r.arrival_id is distinct from old.id)
                 or exists (select 1 from client_credits c join arrivals h on h.id = c.arrival_id and h.company_id = c.company_id
                             where c.company_id = old.company_id and c.reference = l.reference and h.state = 'confirmed' and h.id <> old.id and credit_is_live(c.id)))) then
      raise exception 'Axyon: this payment''s reference is already in the books' using errcode = 'P0027';
    end if;
    if ask.id is not null and ask.decided_by = person and ask.decided_at = now() and new.state = 'confirmed' and old.state <> 'awaiting_approval' then
      -- Asked and done by one person: the ledger's rule says whether it could be.
      new.approved_by := null;
      new.confirmed_by := person;
    elsif ask.id is not null then
      if new.state <> 'confirmed' or ask.decided_by = person or not app_can('payments', 'approve') then
        raise exception 'Someone else, allowed to approve, answers what was asked' using errcode = '42501';
      end if;
      if not member_can(old.company_id, ask.decided_by, 'payments', 'create') then
        raise exception 'Axyon: whoever asked for this may not record payments any more' using errcode = '42501';
      end if;
      new.confirmed_by := ask.decided_by;
      new.approved_by := person;
    else
      if old.state = 'awaiting_approval' then
        raise exception 'Axyon: nothing is waiting for an answer' using errcode = 'P0027';
      end if;
      if not app_can('payments', 'create') then
        raise exception 'Your role does not allow recording payments' using errcode = '42501';
      end if;
      new.confirmed_by := person;
      new.approved_by := null;
    end if;
    if new.state = 'parked' then
      new.client_id := null;
    end if;
    new.confirmed_at := now();
    return new;
  end if;

  -- set_aside
  if new.confirmed_by is not null or new.confirmed_at is not null or new.client_id is not null or new.approved_by is not null then
    raise exception 'Axyon: a payment set aside is not confirmed' using errcode = 'P0027';
  end if;
  new.set_aside_by := person;
  new.set_aside_at := now();
  -- Never a chain: another payment stands for the ones set aside as its doubles, so it isn't set aside itself.
  if exists (select 1 from arrivals d where d.company_id = old.company_id and d.duplicate_of = old.id) then
    raise exception 'Axyon: another payment was set aside as this one. That is opened again first' using errcode = 'P0027';
  end if;
  -- Its line went with its statement, or is matched to something else. (check_arrival_line, at commit: which of
  -- the two, and that its match is over.) One that somebody once decided takes the owner.
  if new.set_aside_reason in ('statement_withdrawn', 'matched_elsewhere') then
    if old.origin <> 'statement' or not app_can('banking', 'edit') or not app_can('statements', 'view') then
      raise exception 'Your role does not allow matching statement lines' using errcode = '42501';
    end if;
    if exists (select 1 from arrival_decisions d where d.arrival_id = old.id and d.company_id = old.company_id) and not app_is_company_owner() then
      raise exception 'Somebody decided this payment before, so only the company owner takes its line away' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.set_aside_reason in ('test_payment', 'provider_says_not_paid', 'before_opening_date') then
    if not app_can('banking', 'edit') then
      raise exception 'Your role does not allow setting payments aside' using errcode = '42501';
    end if;
    if new.set_aside_reason = 'test_payment' and old.review_case is distinct from 'test_payment' then
      raise exception 'Axyon: only a test payment is set aside as one' using errcode = 'P0027';
    end if;
    if new.set_aside_reason = 'provider_says_not_paid' then
      if old.review_case is null or old.review_case not in ('provider_disagrees', 'not_confirmed')
         or exists (select 1 from arrival_evidence e where e.arrival_id = old.id and e.company_id = old.company_id and e.rank = 1) then
        raise exception 'Axyon: the provider confirmed this money, so it can''t be set aside as not paid' using errcode = 'P0027';
      end if;
      -- It was in the books once, on somebody's word that they found it. Hiding it now takes the owner.
      if exists (select 1 from arrival_decisions d where d.arrival_id = old.id and d.company_id = old.company_id and d.kind in ('confirmed', 'approved', 'parked')) and not app_is_company_owner() then
        raise exception 'This payment was in the books before, so only the company owner says it never came' using errcode = '42501';
      end if;
    end if;
    -- The balances the company opened its books with hold it already.
    if new.set_aside_reason = 'before_opening_date' and not exists (
         select 1 from import_batches b where b.company_id = old.company_id and b.kind = 'opening_balances' and b.journal_entry_id is not null and b.reversed_at is null and old.arrived_on < b.opening_date) then
      raise exception 'Axyon: only money from before the opening balances is in them' using errcode = 'P0027';
    end if;
    return new;
  end if;
  if new.set_aside_reason is distinct from 'duplicate_of' then
    raise exception 'Axyon: that reason is not on the list' using errcode = 'P0027';
  end if;

  -- "Same payment": the payment it doubles is in the books, on the same account, for the same money.
  select * into t from arrivals where id = new.duplicate_of and company_id = new.company_id;
  -- One reference, two amounts or two accounts: the owner says which payment stands, and why. The other
  -- way round, the one in the books was undone first, and is set aside as the waiting one's double.
  if ask.id is not null then
    if ask.outcome <> 'same_payment_other' or ask.decided_by <> person or ask.decided_at <> now() or not app_is_company_owner()
       or t.id is null or t.id = old.id or t.duplicate_of is not null or t.origin in ('hand', 'paste')
       or not ((t.state = 'confirmed' and (t.id is not distinct from old.clash_arrival_id or arrival_shares_ref(old.clash_arrival_id, t.id, old.company_id)))
               or (t.state = 'to_confirm' and t.clash_arrival_id is not distinct from old.id)) then
      raise exception 'Axyon: only the owner takes two reports of one reference as one payment' using errcode = 'P0027';
    end if;
    return new;
  end if;
  if t.id is null or t.state <> 'confirmed' or t.money_account_id <> old.money_account_id or t.amount_minor <> old.amount_minor then
    raise exception 'Axyon: the same payment is one already in the books, on the same account and for the same amount' using errcode = 'P0027';
  end if;
  -- One reference is one payment, whoever typed or reported the other. Without a shared reference, only
  -- a payment typed by hand that nobody else has reported, within a week, from the client who was paying:
  -- otherwise two real payments of one amount could be folded into one.
  shared := t.id is not distinct from old.clash_arrival_id or arrival_shares_ref(old.clash_arrival_id, t.id, old.company_id);
  if not shared then
    if old.clash_arrival_id is not null and exists (select 1 from arrivals c where c.id = old.clash_arrival_id and c.company_id = old.company_id and c.state <> 'reversed') then
      raise exception 'Axyon: another payment holds this one''s reference' using errcode = 'P0027';
    end if;
    if t.origin not in ('hand', 'paste') or arrival_is_evidenced(t.id, t.company_id) or abs(t.arrived_on - old.arrived_on) > 7 then
      raise exception 'Axyon: that payment is not this one' using errcode = 'P0027';
    end if;
    if old.attempt_id is not null then
      select i.client_id into payer from payment_attempts x join invoices i on i.id = x.invoice_id and i.company_id = x.company_id where x.id = old.attempt_id and x.company_id = old.company_id;
      if payer is null or t.client_id is distinct from payer then
        raise exception 'Axyon: that payment is another client''s' using errcode = 'P0027';
      end if;
    end if;
  end if;
  return new;
end $$;

drop trigger arrivals_by on arrivals;
create trigger arrivals_by before update on arrivals
  for each row execute function guard_holds_one('payments:create', 'payments:edit', 'payments:approve', 'banking:edit');

-- 0060's: a payment that starts by waiting has had no decision.

create or replace function record_arrival_decision() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  ask arrival_decisions;
begin
  if is_schema_admin() or person is null then
    return null;
  end if;
  if tg_op = 'INSERT' and new.state = 'to_confirm' then
    return null;
  end if;
  if tg_op = 'INSERT' then
    insert into arrival_decisions (company_id, arrival_id, kind, decided_by) values (new.company_id, new.id, 'confirmed', person);
    return null;
  end if;
  if new.state = old.state then
    return null;
  end if;
  ask := open_ask(new.id, new.company_id);
  if new.state = 'confirmed' then
    insert into arrival_decisions (company_id, arrival_id, kind, about, key, digest, decided_by)
    values (new.company_id, new.id, case when new.approved_by is null then 'confirmed' else 'approved' end, ask.id, new.confirm_key, new.confirm_digest, person);
  elsif new.state = 'parked' and old.state = 'to_confirm' then
    insert into arrival_decisions (company_id, arrival_id, kind, key, digest, decided_by) values (new.company_id, new.id, 'parked', new.confirm_key, new.confirm_digest, person);
  elsif new.state = 'set_aside' then
    insert into arrival_decisions (company_id, arrival_id, kind, about, key, digest, decided_by) values (new.company_id, new.id, 'set_aside', ask.id, new.confirm_key, new.confirm_digest, person);
  elsif new.state = 'reversed' then
    insert into arrival_decisions (company_id, arrival_id, kind, about, decided_by) values (new.company_id, new.id, 'undone', (standing_decision(old)).id, person);
  end if;
  return null;
end $$;

-- 0060's: and money that the books may hold already is not recorded twice (statement_twins).

create or replace function check_arrival_confirmed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  a arrivals;
  asked invoices;
begin
  select * into a from arrivals where id = new.id and company_id = new.company_id;
  if a.id is null then
    raise exception 'Axyon: that payment is not there' using errcode = 'P0027';
  end if;
  if exists (select 1 from arrival_allocations l join receipts r on r.id = l.receipt_id and r.company_id = l.company_id join invoices i on i.id = r.invoice_id and i.company_id = r.company_id
              where l.arrival_id = a.id and l.company_id = a.company_id and l.reversed_at is null and (r.created_by is distinct from a.confirmed_by or i.client_id is distinct from a.client_id))
     or exists (select 1 from arrival_allocations l join client_credits c on c.id = l.credit_id and c.company_id = l.company_id
                 where l.arrival_id = a.id and l.company_id = a.company_id and l.reversed_at is null and (c.created_by is distinct from a.confirmed_by or c.client_id is distinct from a.client_id)) then
    raise exception 'Axyon: a payment is confirmed for one client, by the person confirming it' using errcode = 'P0027';
  end if;
  -- The payer opened one client's invoice to pay: the money is that client's.
  select i.* into asked from payment_attempts x join invoices i on i.id = x.invoice_id and i.company_id = x.company_id
   where x.company_id = a.company_id and (x.id = a.attempt_id
      or x.id in (select v.attempt_id from arrival_evidence v where v.company_id = a.company_id and v.arrival_id = a.id)
      or x.id in (select d.attempt_id from arrivals d where d.company_id = a.company_id and d.duplicate_of = a.id))
   order by (x.id is not distinct from a.attempt_id) desc, x.id limit 1;
  if asked.id is not null and a.state = 'confirmed' then
    if asked.client_id is distinct from a.client_id
       or (asked.client_id is null and exists (select 1 from arrival_allocations l left join receipts r on r.id = l.receipt_id
                                                where l.arrival_id = a.id and l.company_id = a.company_id and l.reversed_at is null and r.invoice_id is distinct from asked.id)) then
      raise exception 'Axyon: this money was paid by another client' using errcode = 'P0027';
    end if;
  end if;
  if not exists (select 1 from arrival_refs l where l.company_id = a.company_id and l.released_at is null
                    and (l.arrival_id = a.id or l.arrival_id in (select d.id from arrivals d where d.company_id = a.company_id and d.duplicate_of = a.id))) then
    raise exception 'Axyon: a confirmed payment holds its reference' using errcode = 'P0027';
  end if;
  if a.review_case in ('provider_disagrees', 'not_confirmed')
     and not exists (select 1 from arrival_evidence e where e.arrival_id = a.id and e.company_id = a.company_id
                        and (e.rank = 1 or (e.kind = 'typed' and e.added_by = a.confirmed_by))) then
    raise exception 'Axyon: a payment the provider didn''t confirm is confirmed by someone who checked it' using errcode = 'P0027';
  end if;
  -- The opening balances can be brought in after a statement: they hold what came before their day. Set aside as that,
  -- it leaves the list. (Parked money is in the books by then, and is still identified.)
  if a.origin = 'statement' and old.state <> 'parked'
     and exists (select 1 from import_batches b where b.company_id = a.company_id and b.kind = 'opening_balances' and b.journal_entry_id is not null and b.reversed_at is null and a.arrived_on < b.opening_date) then
    raise exception 'Axyon: the opening balances hold that money already' using errcode = 'P0027';
  end if;
  -- Money on a statement that the books may hold already is not recorded a second time, until somebody who
  -- sees the statement has said that it is another payment.
  if a.origin = 'statement' and not exists (select 1 from statement_match_moves m where m.company_id = a.company_id and m.arrival_id = a.id and m.live and m.cleared)
     and exists (select 1 from statement_twins(a.money_account_id, a.arrived_on, a.amount_minor, a.id)) then
    raise exception 'Axyon: the same amount is in the books on this account and not yet matched' using errcode = 'P0027';
  end if;
  return null;
end $$;

-- 0053's: Axyon's own reference for a line is nobody's to type; a payment from a statement gets the bank's as it is
-- made, and lets them go as its line does.

create or replace function guard_arrival_ref() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  a arrivals;
begin
  if is_schema_admin() then
    return new;
  end if;
  select * into a from arrivals where id = new.arrival_id and company_id = new.company_id;
  if tg_op = 'INSERT' then
    if new.added_by is distinct from person or new.released_at is not null or new.released_by is not null then
      raise exception 'A reference is added live, in the name of the person adding it' using errcode = '42501';
    end if;
    -- As the unique index says it within one way of paying, so every caller treats both alike.
    if code_held_elsewhere(new.company_id, new.scope, new.reference, new.arrival_id) is not null then
      raise exception 'Axyon: % is already the reference of another payment', new.reference using errcode = '23505', constraint = 'arrival_refs_unique';
    end if;
    -- Axyon's own reference for money from a statement line: the line's id, and nobody types one.
    if new.reference ~ '^STM[0-9A-F]{32}$' and (new.kind <> 'statement' or a.origin <> 'statement') then
      raise exception 'Axyon: that reference is Axyon''s own' using errcode = 'P0027';
    end if;
    if person is null then
      return new;
    end if;
    if new.kind = 'statement' and a.origin = 'statement' and a.state = 'to_confirm' and a.created_at = now() and app_can('banking', 'edit') and app_can('statements', 'view') then
      return new;
    end if;
    if new.kind <> 'typed' then
      raise exception 'A person adds only a reference they typed' using errcode = '42501';
    end if;
    if a.state = 'confirmed' and a.confirmed_by = person and a.confirmed_at = now() and app_can('payments', 'create') then
      return new;
    end if;
    if a.state = 'to_confirm' and (app_can('payments', 'edit') or app_can('banking', 'edit')) and exists (
         select 1 from arrivals c join arrival_refs was on was.arrival_id = c.id and was.company_id = c.company_id
          where c.id = a.clash_arrival_id and c.company_id = a.company_id
            and ((c.state = 'reversed' and c.reversed_at = now() and app_can('payments', 'edit')) or (c.set_aside_reason in ('statement_withdrawn', 'matched_elsewhere') and c.set_aside_at = now()))
            and was.scope = new.scope and was.reference = new.reference and was.released_at = now()) then
      return new;
    end if;
    raise exception 'Your role does not allow adding a reference to this payment' using errcode = '42501';
  end if;
  if person is null or not (app_can('payments', 'edit') or (app_can('banking', 'edit') and coalesce(a.set_aside_reason, '') in ('statement_withdrawn', 'matched_elsewhere') and coalesce(a.set_aside_at = now(), false))) then
    raise exception 'Your role does not allow reversing payments' using errcode = '42501';
  end if;
  if old.released_at is not null or new.released_at is null or new.released_by is distinct from person
     or (new.id, new.company_id, new.arrival_id, new.scope, new.reference, new.kind, new.added_by, new.added_at)
        is distinct from (old.id, old.company_id, old.arrival_id, old.scope, old.reference, old.kind, old.added_by, old.added_at) then
    raise exception 'Axyon: a reference is released once, and stays as it was' using errcode = 'P0027';
  end if;
  if (a.state is distinct from 'reversed' or a.reversed_at is distinct from now())
     and not (coalesce(a.set_aside_reason, '') in ('statement_withdrawn', 'matched_elsewhere') and a.set_aside_at = now()) then
    raise exception 'Axyon: a reference is released only as its payment is reversed' using errcode = 'P0027';
  end if;
  new.released_at := now();
  return new;
end $$;

-- 0027's: the bank's word, by its line. Who imported it is the database's to say.

create or replace function guard_arrival_evidence() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  -- The bank's word: with its line and the names of whoever imported it, and over once its match is (0044a's lines).
  if tg_op = 'UPDATE' then
    if person is null or not app_can('banking', 'edit') or old.kind <> 'statement' or old.withdrawn_at is not null
       or (to_jsonb(new) - 'withdrawn_at') is distinct from (to_jsonb(old) - 'withdrawn_at')
       or not exists (select 1 from statement_match_lines l join statement_match_moves m on m.match_id = l.match_id and m.company_id = l.company_id
                       where l.company_id = old.company_id and l.statement_line_id = old.statement_line_id and m.arrival_id = old.arrival_id and l.ended_at = now()) then
      raise exception 'Axyon: what a statement showed is taken back only as its match ends' using errcode = '42501';
    end if;
    new.withdrawn_at := now();
    return new;
  end if;
  new.withdrawn_at := null;
  if new.kind = 'statement' then
    if person is not null and not (app_can('banking', 'edit') and app_can('statements', 'view')) then
      raise exception 'Your role does not allow matching statement lines' using errcode = '42501';
    end if;
    new.added_by := person;
    new.rank := 2;
    new.imported_by := array(
      select distinct i.imported_by from statement_imports i
       where i.company_id = new.company_id and i.status = 'live'
         and i.id in (select l.import_id from statement_lines l where l.id = new.statement_line_id union all select s.import_id from statement_line_seen s where s.line_id = new.statement_line_id) order by 1);
    return new;
  end if;
  if person is not null and not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  -- A person adds what a person typed; a provider's word is added with no person set.
  if new.added_by is distinct from person or (person is null) <> (new.kind in ('provider', 'statement', 'webhook')) then
    raise exception 'Evidence is added in the name of the person adding it' using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger arrival_evidence_guard on arrival_evidence;
create trigger arrival_evidence_guard before insert or update on arrival_evidence for each row execute function guard_arrival_evidence();

-- 0060's: other money in from one's own import takes a second person, and the company's owner is alone in it only while nobody else could approve.

create or replace function assert_asked(e journal_entries, l arrival_allocations, p_outcome text) returns arrival_decisions
language plpgsql stable set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  a arrivals;
  ask arrival_decisions;
begin
  select * into a from arrivals where id = l.arrival_id and company_id = l.company_id;
  ask := ask_being_done(l.arrival_id, l.company_id);
  if a.id is null or ask.id is null or ask.outcome <> p_outcome or not arrival_is_open_money(a) then
    raise exception 'Axyon: only money that came from no client, and that somebody said is this' using errcode = '23514';
  end if;
  if e.prepared_by is distinct from ask.decided_by or a.confirmed_by is distinct from ask.decided_by or e.approved_by is distinct from a.approved_by then
    raise exception 'Axyon: this entry is in the name of whoever asked, and of whoever approved it' using errcode = '23514';
  end if;
  if ask.decided_by = me then
    if e.approved_by is not null or (ask_needs_second(ask) and not app_is_company_owner())
       or (p_outcome = 'other' and arrival_from_own_import(a.id, me, a.company_id) and not (app_is_company_owner() and app_other_money_in_approvers() = 0)) then
      raise exception 'This waits for a second person' using errcode = '42501';
    end if;
  elsif e.approved_by is distinct from me or not approving_now(a.id, a.company_id) then
    raise exception 'Someone else, allowed to approve, answers what was asked' using errcode = '42501';
  end if;
  return ask;
end $$;

-- 0053's: what a statement showed counts while its match holds.

create or replace function arrival_is_evidenced(p_arrival uuid, p_company uuid) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return exists (select 1 from arrival_evidence e where e.arrival_id = p_arrival and e.company_id = p_company and e.rank < 4 and e.withdrawn_at is null)
      or exists (select 1 from arrivals d join arrival_evidence e on e.arrival_id = d.id and e.company_id = d.company_id
                  where d.duplicate_of = p_arrival and d.company_id = p_company and e.rank < 4 and e.withdrawn_at is null);
end $$;

-- 0044a's: matched, and open again.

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
  -- Matched while a match holds it, and open again as that match ends.
  if old.state = 'open' and new.state = 'matched' and exists (select 1 from statement_match_lines m where m.company_id = new.company_id and m.statement_line_id = new.id and m.live) then
    return new;
  end if;
  if old.state = 'matched' and new.state = 'open' and not exists (select 1 from statement_match_lines m where m.company_id = new.company_id and m.statement_line_id = new.id and m.live)
     and exists (select 1 from statement_match_lines m where m.company_id = new.company_id and m.statement_line_id = new.id and m.ended_at = now()) then
    return new;
  end if;
  if not (old.state = 'open' and new.state = 'withdrawn') then
    raise exception 'Axyon: that change of state is not open yet' using errcode = 'P0036';
  end if;
  return new;
end $$;

-- 0058's: Axyon marks a line as matched.

create or replace function guard_statement_lines_by() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  -- Axyon's own work, with no person, marks a line as matched and does nothing else to one.
  if app_user_id() is null and old.state = 'open' and new.state = 'matched' then
    return new;
  end if;
  if not journal_writer_is_admin() and (app_user_id() is null or not app_can('banking', 'edit')) then
    raise exception 'Your role does not allow withdrawing a statement' using errcode = '42501';
  end if;
  return new;
end $$;

-- 0044a's: a line another live statement shows too stays, with its match, and holds nothing up.

create or replace function statement_import_held(p_import uuid) returns text
language sql stable set search_path = public, pg_temp as $$
  select case when exists (
    select 1 from statement_lines l
     where l.state in ('matched', 'set_aside')
       -- Not one that another live statement shows as well: that line stays, and so does its match.
       and not exists (select 1 from statement_imports o where o.id <> p_import and o.status = 'live'
                          and (o.id = l.import_id or exists (select 1 from statement_line_seen s where s.line_id = l.id and s.import_id = o.id)))
       and (l.import_id = p_import or exists (select 1 from statement_line_seen s where s.line_id = l.id and s.import_id = p_import))
  ) then 'matched' end
$$;

/**
 * Before a statement is withdrawn, what of it must be dealt with, for the people asking and the page. Null: nothing,
 * or only payments that wait, which go with it. 'matched': a match somebody made. 'decided': one of its payments is
 * decided, or waits for a second person. 'owner': one was decided once and undone, so it takes the company's owner.
 */
create or replace function statement_withdrawal(p_import uuid) returns text
language sql stable set search_path = public, pg_temp as $$
  with going as (
    select l.id, l.state, l.company_id from statement_lines l
     where l.state in ('matched', 'set_aside') and (l.import_id = p_import or exists (select 1 from statement_line_seen s where s.line_id = l.id and s.import_id = p_import))
       and not exists (select 1 from statement_imports o where o.id <> p_import and o.status = 'live'
                          and (o.id = l.import_id or exists (select 1 from statement_line_seen s where s.line_id = l.id and s.import_id = o.id)))
  ), theirs as (
    select g.state as line_state, h.door, a.state, exists (select 1 from arrival_decisions d where d.company_id = a.company_id and d.arrival_id = a.id) as decided
      from going g left join statement_match_lines l on l.statement_line_id = g.id and l.live left join statement_matches h on h.id = l.match_id
      left join statement_match_moves m on m.match_id = h.id and m.live left join arrivals a on a.id = m.arrival_id and a.company_id = m.company_id
  )
  select case when exists (select 1 from theirs where line_state = 'set_aside' or door is distinct from 'arrived') then 'matched'
              when exists (select 1 from theirs where state <> 'to_confirm') then 'decided'
              when exists (select 1 from theirs where decided) then 'owner' end
$$;

-- Accounts that hold statements from before this are due a look.
alter table statement_imports no force row level security;
alter table statement_passes no force row level security;
insert into statement_passes (company_id, money_account_id) select distinct company_id, money_account_id from statement_imports where status = 'live';
alter table statement_imports force row level security;
alter table statement_passes force row level security;

commit;
