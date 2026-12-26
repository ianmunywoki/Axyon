-- 0069: the two links between a statement line and the books that Axyon makes by itself (part G2-12 of the
-- Gate 2 design, second of five; docs/DECISIONS.md, "Bank matching: what Axyon links"), and what it thinks of
-- the lines it leaves.
--
--   * reference: the bank's own id for the line, or a bank's own reference, is the reference of exactly one
--     payment, bill payment or petty cash top-up on that account, for the same money.
--   * payout: a Paystack payout in the books whose net is the line's amount, the only one that it could be.
--
-- Either says "this line is that money". It posts nothing, and a person can end it. The database proves each for
-- itself as it is written (statement_link_proven), whatever wrote it, and never from the bank's words or from
-- who paid: a payer can type anything there (AP-025). A pair that a person has ended is never linked again.
--
-- statement_suggestions keeps what the matching engine says of the lines that are left: ids, levels and reason
-- codes, and none of the bank's words. It is a cache. No act reads it, and Axyon writes it afresh.
--
-- Functions re-created here are whole copies of 0068's, with the change named beside each: guard_statement_match,
-- guard_statement_match_side, assert_statement_match, statement_withdrawal. (test/statement-links.test.ts holds
-- each to its original but for the lines it names.)
--
-- Forward-safe: a wider list of ways a match comes about, one new table, two indexes. No temporary tables.

begin;

alter table statement_matches drop constraint statement_matches_door_check;
alter table statement_matches add constraint statement_matches_door_check check (door in ('person', 'arrived', 'reference', 'payout'));
-- Axyon's links have no person behind them.
alter table statement_matches drop constraint statement_matches_by;
alter table statement_matches add constraint statement_matches_by check (case door when 'person' then made_by is not null when 'arrived' then true else made_by is null end);

-- ------------------------------------------------------------------- what proves a link

/**
 * The one thing in the books that a line's own reference, or its payout, proves it to be; no row when nothing does,
 * or more than one thing could be it. `p_match`: the match being checked, whose own sides count as free.
 */
create or replace function statement_link_proven(p_line uuid, p_way text, p_match uuid default null)
returns table (arrival_id uuid, journal_entry_id uuid, line_no int)
language plpgsql stable set search_path = public, pg_temp as $$
declare
  l record;
  code text;
  found_one record;
  n int;
begin
  select s.id, s.company_id, s.money_account_id, s.amount_minor, s.line_date, s.state, s.bank_id, s.reference, m.kind, m.ledger_account, m.currency into l
    from statement_lines s join money_accounts m on m.id = s.money_account_id and m.company_id = s.company_id where s.id = p_line;
  if l.id is null or l.currency <> 'KES' or l.kind = 'paystack' or l.state not in ('open', 'matched')
     or exists (select 1 from statement_match_lines x where x.company_id = l.company_id and x.statement_line_id = l.id and x.live and x.match_id is distinct from p_match)
     -- Money from before the opening balances is in them already.
     or exists (select 1 from import_batches b where b.company_id = l.company_id and b.kind = 'opening_balances' and b.journal_entry_id is not null and b.reversed_at is null and l.line_date < b.opening_date) then
    return;
  end if;

  if p_way = 'reference' then
    -- Only as the bank wrote it: one word, with a digit in it, and no phone number. A bank's reference column is the
    -- bank's; M-Pesa's and Wise's hold what the payer typed.
    code := coalesce(statement_reference(l.bank_id), case when l.kind = 'bank' then statement_reference(l.reference) end);
    if code is null
       -- An invoice's number comes back with every payment of it.
       or exists (select 1 from invoices i where i.company_id = l.company_id and upper(regexp_replace(i.number, '[^A-Za-z0-9]', '', 'g')) = code)
       -- Another line with it, for the same money, could be the one.
       or exists (select 1 from statement_lines o where o.company_id = l.company_id and o.money_account_id = l.money_account_id and o.id <> l.id and o.state <> 'withdrawn' and o.amount_minor = l.amount_minor
                    and code in (coalesce(upper(o.bank_id), ''), case when l.kind = 'bank' then coalesce(upper(o.reference), '') else '' end)) then
      return;
    end if;
    -- Everything that holds it, whatever its amount: a bank uses a reference again, so for one only what is near.
    select count(*), (array_agg(h.a))[1] as a, (array_agg(h.e))[1] as e, (array_agg(h.ln))[1] as ln, (array_agg(h.amount))[1] as amount, (array_agg(h.on_day))[1] as on_day into found_one
      from (
        select distinct p.id as a, null::uuid as e, null::int as ln, p.amount_minor as amount, p.arrived_on as on_day
          from arrival_refs f join arrivals x on x.id = f.arrival_id and x.company_id = f.company_id
          join arrivals p on p.id = coalesce(x.duplicate_of, x.id) and p.company_id = x.company_id
         where f.company_id = l.company_id and f.released_at is null and f.reference = code and f.scope = case l.kind when 'bank' then 'bank:' || l.money_account_id else l.kind end
           and p.state in ('to_confirm', 'awaiting_approval', 'confirmed', 'parked')
        union all
        select null, e.id, j.line_no, j.debit_minor - j.credit_minor, e.entry_date
          from (select b.journal_entry_id, b.company_id, b.reference from bill_payments b where b.company_id = l.company_id
                union all select t.journal_entry_id, t.company_id, t.reference from petty_cash_topups t where t.company_id = l.company_id) r
          join journal_entries e on e.id = r.journal_entry_id and e.company_id = r.company_id
          join journal_lines j on j.entry_id = e.id and j.company_id = e.company_id and j.account_code = l.ledger_account
         where upper(regexp_replace(r.reference, '[^A-Za-z0-9]', '', 'g')) = code and not exists (select 1 from journal_entries v where v.company_id = e.company_id and v.reversal_of = e.id)) h
     where l.kind <> 'bank' or abs(h.on_day - l.line_date) <= 3;
    if found_one.count <> 1 or found_one.amount <> l.amount_minor then
      return;
    end if;
    if found_one.a is not null and exists (select 1 from arrivals p where p.id = found_one.a and p.company_id = l.company_id and (p.money_account_id <> l.money_account_id or p.origin = 'statement')) then
      return;
    end if;

  elsif p_way = 'payout' then
    if l.amount_minor <= 0 then
      return;
    end if;
    -- The only payout of this net it could be, whatever its state; and the only line it could be.
    select count(*), (array_agg(s.state))[1] as state, null::uuid as a, (array_agg(s.journal_entry_id))[1] as e, (array_agg(j.line_no))[1] as ln, (array_agg(s.settled_on))[1] as settled, (array_agg(e.entry_date))[1] as on_day,
           (array_agg(j.debit_minor - j.credit_minor))[1] as amount into found_one
      from provider_settlements s left join journal_entries e on e.id = s.journal_entry_id and e.company_id = s.company_id
      left join journal_lines j on j.entry_id = e.id and j.company_id = e.company_id and j.account_code = l.ledger_account
     where s.company_id = l.company_id and s.net_minor = l.amount_minor and s.state in ('pending', 'held', 'waiting', 'booked') and s.settled_on between l.line_date - 9 and l.line_date + 1
       and coalesce(s.payout_account_id, (select p.paystack_payout_account from payment_settings p where p.company_id = s.company_id)) is not distinct from l.money_account_id;
    if found_one.count <> 1 or found_one.state <> 'booked' or found_one.ln is null or found_one.amount <> l.amount_minor
       or exists (select 1 from journal_entries v where v.company_id = l.company_id and v.reversal_of = found_one.e)
       or exists (select 1 from statement_lines o where o.company_id = l.company_id and o.money_account_id = l.money_account_id and o.id <> l.id and o.state <> 'withdrawn' and o.amount_minor = l.amount_minor
                    and o.line_date between found_one.settled - 1 and found_one.settled + 9)
       -- Nor anything else in the books of that amount, near, with no line of its own.
       or exists (select 1 from statement_twins(l.money_account_id, l.line_date, l.amount_minor, null) t where t.journal_entry_id is distinct from found_one.e) then
      return;
    end if;
  else
    return;
  end if;

  -- A person says why for these.
  if abs(l.line_date - found_one.on_day) > 31
     or exists (select 1 from period_locks p where p.company_id = l.company_id and p.locked_through >= least(l.line_date, found_one.on_day) and p.locked_through < greatest(l.line_date, found_one.on_day)) then
    return;
  end if;
  -- Free, and never a pair that somebody has ended.
  select count(*) into n from statement_match_moves m left join arrivals d on d.id = m.arrival_id and d.company_id = m.company_id
   where m.company_id = l.company_id and (m.live and m.match_id is distinct from p_match or not m.live and exists (select 1 from statement_match_lines x where x.match_id = m.match_id and x.company_id = m.company_id and x.statement_line_id = l.id))
     and (coalesce(d.duplicate_of, d.id) = found_one.a or m.journal_entry_id = found_one.e and m.line_no = found_one.ln);
  if n > 0 then
    return;
  end if;
  return query select found_one.a, found_one.e, found_one.ln;
end $$;
create index bill_payments_by_reference on bill_payments (company_id, upper(regexp_replace(reference, '[^A-Za-z0-9]', '', 'g'))) where reference is not null;
create index petty_cash_topups_by_reference on petty_cash_topups (company_id, upper(regexp_replace(reference, '[^A-Za-z0-9]', '', 'g')));

-- ------------------------------------------------------------------- 0068's, whole, with what changes

-- With no person, two ways more; and they are Axyon's alone.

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
    -- With no person: a payment made from its line, or a link the database proves (assert_statement_match, at commit).
    if person is null and (new.door not in ('arrived', 'reference', 'payout') or new.note is not null or new.request_key is not null) then
      raise exception 'Axyon: a person matches what a statement shows' using errcode = '42501';
    end if;
    if person is not null and new.door not in ('arrived', 'person') then
      raise exception 'Axyon: only Axyon links by a reference or a payout' using errcode = '42501';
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

-- An entry is matched by those two as well.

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
  if h.door = 'arrived' or e.id is null or e.source_type = 'opening' or e.reversal_of is not null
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

-- Such a link is what the line proves.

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
  -- Axyon's own link: that line, and the one thing its reference or its payout proves.
  if h.door in ('reference', 'payout') and (n_lines <> 1 or n_moves <> 1 or not exists (
       select 1 from statement_match_lines l join statement_match_moves m on m.match_id = l.match_id and m.company_id = l.company_id
         join lateral statement_link_proven(l.statement_line_id, h.door, h.id) p on p.arrival_id is not distinct from m.arrival_id
           and p.journal_entry_id is not distinct from m.journal_entry_id and p.line_no is not distinct from m.line_no
        where l.match_id = h.id and l.company_id = h.company_id)) then
    raise exception 'Axyon: nothing proves that link, so a person makes it' using errcode = 'P0036', constraint = 'link_not_proven';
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

-- They hold no withdrawal up.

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
  -- Axyon's own links hold nothing up: they end with the statement, and what they pointed at stays as it was.
  select case when exists (select 1 from theirs where line_state = 'set_aside' or door is null or door = 'person') then 'matched'
              when exists (select 1 from theirs where door = 'arrived' and state <> 'to_confirm') then 'decided'
              when exists (select 1 from theirs where door = 'arrived' and decided) then 'owner' end
$$;

-- ------------------------------------------------------------------- what Axyon thinks of the rest

create table statement_suggestions (
  statement_line_id  uuid primary key,
  company_id         uuid not null references companies(id),
  money_account_id   uuid not null,
  looked_at          timestamptz not null default now(),
  level              text not null check (level in ('strong', 'likely', 'possible')),
  -- Best first: [{ key, level, kind, reasons: [codes] }]. Never a name, an amount, or a word of the bank's.
  suggestions        jsonb not null check (jsonb_typeof(suggestions) = 'array' and pg_column_size(suggestions) <= 16384),
  foreign key (statement_line_id, money_account_id, company_id) references statement_lines (id, money_account_id, company_id)
);
create index statement_suggestions_by_account on statement_suggestions (company_id, money_account_id);
alter table statement_suggestions enable row level security;
alter table statement_suggestions force row level security;
create policy company_isolation on statement_suggestions using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy statements_view on statement_suggestions as restrictive for select using ((select app_user_id() is null or app_can('statements', 'view')));
grant select, insert, update, delete on statement_suggestions to axyon_app;

/** Axyon's own notes: written, and thrown away, with no person set. */
create or replace function guard_statement_suggestion() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not is_schema_admin() and app_user_id() is not null then
    raise exception 'Your role does not allow this' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;
create trigger statement_suggestions_guard before insert or update or delete on statement_suggestions for each row execute function guard_statement_suggestion();
create trigger statement_suggestions_no_truncate before truncate on statement_suggestions for each statement execute function forbid_change();

commit;
