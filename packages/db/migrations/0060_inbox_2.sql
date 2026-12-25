-- 0060: the payments inbox, part 2 (G2-06 of the Gate 2 design; docs/DECISIONS.md, "The payments inbox,
-- part 2"). Part 1 (0053) let a person say what a payment was for. From here on:
--
--   * Every decision has a row that stays, in arrival_decisions: what was chosen, by whom, when, and the
--     one-time key. It outlives an undo, so an old request can never decide a payment a second time.
--   * A decision can be undone (payments:edit). Its entries are reversed on their own day, and a locked day
--     refuses the whole undo. Money a provider or a statement reported goes back to waiting and is never
--     reversed away; once Paystack has paid it out it is parked instead, so 1025 stays right.
--   * What was set aside can be opened again.
--   * Money nobody knows is parked in 2030, and identified later.
--   * Other money in, a transfer from another account and a charge the bank kept, for money that came
--     through no client's payment link. Those that need a second person wait as an ask: the approver
--     approves exactly what was asked, never their own, and may hold payments:approve and nothing else.
--   * The limit bank_charge_kept (0029a) comes into use.
--
-- Functions re-created here are whole copies with the change named beside each. From 0053: guard_arrival,
-- the checks on allocations and confirmations, two ledger rules, guard_client_credit_use, arrivals_seen.
-- From 0046: guard_settled_arrival, guard_settlement_charge, assert_hand_payout. From 0058:
-- guard_document_event, guard_invoice and the trigger arrivals_by. From 0012, 0027 and 0029a:
-- guard_receipt_insert, guard_arrival_allocation, journal_rule_receipt, approval_limit_reserved_keys.
--
-- Forward-safe: a new table, and checks on rows written from now on. The code of part 1 runs on it: the
-- database writes the decision rows for its moves itself. Nothing is posted. No temporary tables.

begin;

-- ------------------------------------------------------------------- what was decided, for good

create table arrival_decisions (
  id                uuid primary key default gen_random_uuid(),
  seq               bigint generated always as identity,
  company_id        uuid not null references companies(id),
  arrival_id        uuid not null,
  kind              text not null check (kind in ('confirmed', 'parked', 'set_aside', 'asked', 'approved', 'declined', 'withdrawn', 'undone', 'reopened')),
  -- The ask that is answered, or the decision that is undone.
  about             uuid,
  -- An ask alone says what was chosen. Whatever answers it reads it here.
  outcome           text check (outcome is null or outcome in ('other', 'transfer', 'bank_charge', 'same_payment_other')),
  reason_code       text,
  account_code      text,
  other_account_id  uuid,
  words             text check (words is null or length(btrim(words)) between 3 and 500),
  -- What will be posted, part by part: ids, accounts and amounts, never a name.
  plan              jsonb,
  stamp             text check (stamp is null or stamp ~ '^[0-9a-f]{64}$'),
  key               uuid,
  digest            bytea check (digest is null or length(digest) = 32),
  decided_by        uuid not null references users(id),
  decided_at        timestamptz not null default now(),
  unique (id, company_id),
  foreign key (arrival_id, company_id) references arrivals (id, company_id),
  foreign key (about, company_id) references arrival_decisions (id, company_id),
  foreign key (other_account_id, company_id) references money_accounts (id, company_id),
  check ((kind = 'asked') = (outcome is not null)),
  check (kind = 'asked' or (reason_code is null and account_code is null and other_account_id is null and plan is null and stamp is null)),
  check (kind in ('confirmed', 'set_aside') or (kind in ('approved', 'declined', 'withdrawn', 'undone', 'reopened')) = (about is not null))
);
-- One answer for each ask, and one undo for each decision.
create unique index arrival_decisions_about on arrival_decisions (company_id, about) where about is not null;
create unique index arrival_decisions_key on arrival_decisions (company_id, key) where key is not null;
create index arrival_decisions_arrival on arrival_decisions (company_id, arrival_id, seq);
alter table arrival_decisions enable row level security;
alter table arrival_decisions force row level security;
create policy company_isolation on arrival_decisions using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy arrival_decisions_seen on arrival_decisions as restrictive for select using ((select app_user_id() is null
  or app_can('payments', 'view') or app_can('payments', 'create') or app_can('payments', 'edit') or app_can('payments', 'approve') or app_can('banking', 'view') or app_can('banking', 'edit')));
grant select, insert on arrival_decisions to axyon_app;
create trigger arrival_decisions_no_truncate before truncate on arrival_decisions for each statement execute function forbid_change();
create trigger arrival_decisions_append_only before update or delete on arrival_decisions for each row execute function forbid_change();

-- Someone who may only approve reads what they approve.
drop policy arrivals_seen on arrivals;
create policy arrivals_seen on arrivals as restrictive for select using ((select app_user_id() is null
  or app_can('payments', 'view') or app_can('payments', 'create') or app_can('payments', 'edit') or app_can('payments', 'approve') or app_can('banking', 'view') or app_can('banking', 'edit')));

alter table arrivals add constraint arrivals_asked_and_approved check (approved_by is null or approved_by is distinct from confirmed_by);
grant update (approved_by) on arrivals to axyon_app;

-- ------------------------------------------------------------------- small questions the guards share

/** A client's credit counts while the money behind it does: its share of the payment has not been taken back. */
create or replace function credit_is_live(p_credit uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from arrival_allocations l where l.credit_id = p_credit and l.reversed_at is null)
$$;

/** The ask on a payment that nobody has answered, if there is one. */
create or replace function open_ask(p_arrival uuid, p_company uuid) returns arrival_decisions
language sql stable set search_path = public, pg_temp as $$
  select d from arrival_decisions d
   where d.arrival_id = p_arrival and d.company_id = p_company and d.kind = 'asked'
     and not exists (select 1 from arrival_decisions x where x.company_id = d.company_id and x.about = d.id)
   order by d.seq desc limit 1
$$;

/** The ask behind what is being posted for a payment now: answered in this transaction by whoever is signed in. */
create or replace function ask_being_done(p_arrival uuid, p_company uuid) returns arrival_decisions
language sql stable set search_path = public, pg_temp as $$
  select d from arrival_decisions d join arrival_decisions x on x.company_id = d.company_id and x.about = d.id
   where d.arrival_id = p_arrival and d.company_id = p_company and d.kind = 'asked' and x.kind in ('confirmed', 'approved')
     and x.decided_at = now() and x.decided_by = app_user_id()
   order by d.seq desc limit 1
$$;

/** Is this person approving what somebody else asked about this payment, in this transaction? */
create or replace function approving_now(p_arrival uuid, p_company uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select app_can('payments', 'approve') and exists (
    select 1 from arrival_decisions x join arrival_decisions d on d.id = x.about and d.company_id = x.company_id
     where x.arrival_id = p_arrival and x.company_id = p_company and x.kind = 'approved' and x.decided_at = now() and x.decided_by = app_user_id() and d.decided_by <> app_user_id())
$$;

/** Is a decision about this payment being undone now, by this person? */
create or replace function undoing_now(p_arrival uuid, p_company uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select app_can('payments', 'edit') and exists (
    select 1 from arrival_decisions x where x.arrival_id = p_arrival and x.company_id = p_company and x.kind = 'undone' and x.decided_at = now() and x.decided_by = app_user_id())
$$;

/** The decision a payment stands on now: the newest of the kind that put it where it is. */
create or replace function standing_decision(a arrivals) returns arrival_decisions
language sql stable set search_path = public, pg_temp as $$
  select d from arrival_decisions d
   where d.arrival_id = a.id and d.company_id = a.company_id
     and d.kind = any (case a.state when 'confirmed' then array['confirmed', 'approved'] when 'parked' then array['parked'] when 'set_aside' then array['set_aside'] else array[]::text[] end)
     and not exists (select 1 from arrival_decisions x where x.company_id = d.company_id and x.about = d.id)
   order by d.seq desc limit 1
$$;

/** Someone who still works here, as a person, and whose role holds the grant. app_can asks it of whoever is signed in. */
create or replace function member_can(p_company uuid, p_user uuid, p_module text, p_action text) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (
    select 1 from memberships m join users u on u.id = m.user_id
      join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id and rp.scope = 'all'
     where m.company_id = p_company and m.user_id = p_user and m.status = 'active' and not u.is_agent and rp.module = p_module and rp.action in (p_action, 'admin'))
$$;

/** Has Paystack paid this payment out to the company (0046)? Its money has then left 1025. */
create or replace function arrival_paid_out(p_arrival uuid, p_company uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from settlement_charges c where c.arrival_id = p_arrival and c.company_id = p_company)
$$;

/**
 * Money that came through no client's payment link: a statement line, a Wise credit, or a charge Axyon
 * did not start, told by the provider or the bank. Only this can be the company's own money, a transfer,
 * or short by what the bank kept.
 */
create or replace function arrival_is_open_money(a arrivals) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return a.id is not null and (a.origin in ('statement', 'wise') or a.review_case is not distinct from 'unknown_charge') and a.origin not in ('hand', 'paste')
     and arrival_is_evidenced(a.id, a.company_id)
     and not exists (select 1 from arrivals x left join arrival_evidence v on v.arrival_id = x.id and v.company_id = x.company_id
                      where x.company_id = a.company_id and (x.id = a.id or x.duplicate_of = a.id) and (x.attempt_id is not null or v.attempt_id is not null));
end $$;

/** The company's limit for a charge the bank kept out of a payment: its own once a change is co-signed, or KES 500. */
create or replace function app_bank_charge_limit() returns bigint
language sql stable as $$
  select coalesce((select l.amount_minor from approval_limits l where l.company_id = app_company_id() and l.key = 'bank_charge_kept'), 50000)
$$;

/**
 * Where other money in goes, by its reason: a fixed list, the same as OTHER_REASONS in services/inbox.ts
 * (test/inbox-other.test.ts compares them). Null when the reason or the account picked is not one it allows.
 */
create or replace function money_in_account(p_reason text, p_choice text) returns text
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return case p_reason
    when 'interest' then '4500'
    when 'director' then '2400'
    when 'loan' then '2300'
    when 'share_capital' then '3000'
    when 'other_income' then '4590'
    when 'kra_refund' then case when p_choice in ('1170', '1140') then p_choice end
    when 'supplier_refund' then (
      select a.code from accounts a
       where a.company_id = app_company_id() and a.code = p_choice and a.type = 'expense' and a.is_active and a.code not between '6000' and '6099'
         and a.code <> all (journal_control_accounts()) and a.code <> all (journal_second_person_accounts())
         and not exists (select 1 from money_accounts m where m.company_id = a.company_id and m.ledger_account = a.code))
  end;
end $$;

/** Does this ask need a second person? Worked out again, whoever writes the entry, from the ask, the payment and the company's limits. */
create or replace function ask_needs_second(d arrival_decisions) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
declare
  a arrivals;
  charge bigint;
begin
  select * into a from arrivals where id = d.arrival_id and company_id = d.company_id;
  if a.id is null then
    return true;
  end if;
  if d.outcome = 'other' then
    return a.amount_minor >= app_journal_limit() or d.reason_code in ('director', 'loan', 'share_capital', 'kra_refund');
  elsif d.outcome = 'bank_charge' then
    select -sum((p->>'amount')::bigint) into charge from jsonb_array_elements(d.plan) p where p->>'kind' = 'charge';
    return charge is null or charge > app_bank_charge_limit() or charge * 100 > a.amount_minor;
  end if;
  return true;
end $$;

-- ------------------------------------------------------------------- who may write a decision

/**
 * Who and when are the database's. `confirmed`, `approved`, `parked` and `set_aside`, and the undoing of a
 * payment typed by hand, are written only by Axyon itself as the payment moves (record_arrival_decision).
 * A person writes what needs their words: an ask, its refusal or its withdrawal, an undo, a reopening. At
 * commit each is held to the move it stands for (check_decision_whole).
 */
create or replace function guard_arrival_decision() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  a arrivals;
  ask arrival_decisions;
  was arrival_decisions;
  other money_accounts;
  itself boolean := pg_trigger_depth() > 1;
begin
  if is_schema_admin() then
    return new;
  end if;
  if person is null or exists (select 1 from users u where u.id = person and u.is_agent) then
    raise exception 'Axyon: a person decides what a payment was for' using errcode = '42501';
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: payments are decided in a read committed transaction' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  new.decided_by := person;
  new.decided_at := now();
  select * into a from arrivals where id = new.arrival_id and company_id = new.company_id;
  if a.id is null then
    raise exception 'Axyon: a decision is about a payment of this company' using errcode = '42501';
  end if;
  -- One decision about a payment at a time. An ask that needs nobody else is answered as it is made.
  if exists (select 1 from arrival_decisions d where d.arrival_id = a.id and d.company_id = a.company_id and d.decided_at = now()
                and not (d.kind = 'asked' and d.decided_by = person and new.about is not distinct from d.id and new.kind in ('confirmed', 'set_aside'))) then
    raise exception 'Axyon: one decision about a payment at a time' using errcode = 'P0027';
  end if;
  if new.about is not null then
    select * into was from arrival_decisions d where d.id = new.about and d.company_id = new.company_id and d.arrival_id = a.id;
    if was.id is null then
      raise exception 'Axyon: that is not a decision about this payment' using errcode = 'P0027';
    end if;
  end if;
  ask := open_ask(a.id, a.company_id);

  if new.kind in ('confirmed', 'approved', 'parked', 'set_aside') then
    if not itself then
      raise exception 'Kept by Axyon when a payment is decided' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.kind = 'asked' then
    if not app_can('payments', 'create') then
      raise exception 'Your role does not allow recording payments' using errcode = '42501';
    end if;
    if ask.id is not null then
      raise exception 'Axyon: this payment is waiting for a second person already' using errcode = 'P0027';
    end if;
    if a.state not in ('to_confirm', 'parked') then
      raise exception 'Axyon: that payment is decided already' using errcode = 'P0027';
    end if;
    if new.outcome = 'same_payment_other' then
      if not app_is_company_owner() or length(btrim(coalesce(new.words, ''))) < 10 or a.state <> 'to_confirm' then
        raise exception 'Only the company owner says two different amounts are one payment, and why' using errcode = '42501';
      end if;
      if new.plan is not null or new.account_code is not null or new.reason_code is not null or new.other_account_id is not null then
        raise exception 'Axyon: nothing is posted for the same payment' using errcode = 'P0027';
      end if;
      return new;
    end if;
    if new.stamp is null or jsonb_typeof(new.plan) is distinct from 'array' then
      raise exception 'Axyon: an ask says what will be posted' using errcode = 'P0027';
    end if;
    if not arrival_is_open_money(a) then
      raise exception 'Axyon: this money came from a client, so it is theirs: an invoice, or their credit' using errcode = 'P0027';
    end if;
    if new.outcome = 'other' then
      if length(btrim(coalesce(new.words, ''))) < 10 or new.other_account_id is not null
         or new.account_code is null or money_in_account(new.reason_code, new.account_code) is distinct from new.account_code then
        raise exception 'Axyon: other money in has a reason from the list, that reason''s account, and a few words' using errcode = 'P0027';
      end if;
    elsif new.outcome = 'transfer' then
      select * into other from money_accounts m where m.id = new.other_account_id and m.company_id = new.company_id;
      -- What Paystack pays out is booked with its fees by its payout (0046).
      if other.id is null or other.id = a.money_account_id or other.archived_at is not null or other.currency <> 'KES' or other.kind = 'paystack'
         or new.reason_code is not null or new.account_code is distinct from other.ledger_account then
        raise exception 'Axyon: a transfer comes from another of the company''s own accounts, in use' using errcode = 'P0027';
      end if;
    elsif new.reason_code is not null or new.account_code is not null or new.other_account_id is not null then
      raise exception 'Axyon: a charge the bank kept goes to bank charges' using errcode = 'P0027';
    end if;
    return new;
  end if;

  if new.kind in ('declined', 'withdrawn') then
    if ask.id is null or new.about <> ask.id then
      raise exception 'Axyon: nothing is waiting for an answer' using errcode = 'P0027';
    end if;
    if new.kind = 'withdrawn' and ask.decided_by <> person then
      raise exception 'Only the person who asked takes it back' using errcode = '42501';
    end if;
    if new.kind = 'declined' and (ask.decided_by = person or not app_can('payments', 'approve')) then
      raise exception 'Someone else, allowed to approve, answers what you asked' using errcode = '42501';
    end if;
    return new;
  end if;

  -- undone, reopened
  if not app_can('payments', 'edit') then
    raise exception 'Your role does not allow taking a payment back' using errcode = '42501';
  end if;
  if ask.id is not null then
    raise exception 'Axyon: this payment is waiting for a second person' using errcode = 'P0027';
  end if;
  if not itself and length(btrim(coalesce(new.words, ''))) < 3 then
    raise exception 'Axyon: say why' using errcode = 'P0027';
  end if;
  -- Written as the payment typed by hand goes, its own move is over already, and it stood on its newest.
  if itself then
    return new;
  end if;
  if (standing_decision(a)).id is distinct from was.id or (new.kind = 'reopened') <> (was.kind = 'set_aside') then
    raise exception 'Axyon: only the decision a payment stands on is undone' using errcode = 'P0027';
  end if;
  if was.kind = 'approved' and not app_is_company_owner()
     and exists (select 1 from arrival_decisions d where d.id = was.about and d.company_id = was.company_id and d.decided_by = person) then
    raise exception 'A second person approved this, so whoever asked for it can''t take it back alone' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger arrival_decisions_guard before insert on arrival_decisions for each row execute function guard_arrival_decision();

-- ------------------------------------------------------------------- the moves of a payment
--
-- 0053's guard_arrival, whole, with the moves of this part. A person moves a payment only in these ways:
--   to_confirm        -> confirmed, parked, set_aside   payments:create (and banking:edit for three reasons)
--   to_confirm        -> awaiting_approval              payments:create, with an ask
--   awaiting_approval -> confirmed                      payments:approve, somebody else
--   awaiting_approval -> to_confirm                     refused by somebody else, or withdrawn by the asker
--   parked            -> confirmed                      as from to_confirm; an ask leaves it parked meanwhile
--   confirmed, parked -> to_confirm                     payments:edit, money somebody else reported
--   confirmed         -> parked                         the same, once Paystack has paid it out
--   confirmed         -> reversed                       payments:edit, money typed by hand
--   set_aside         -> to_confirm                     payments:edit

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
     and not (app_can('payments', 'approve') and ((old.state = 'awaiting_approval' and new.state in ('confirmed', 'to_confirm')) or (old.state = 'parked' and new.state = 'confirmed'))) then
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
         not exists (select 1 from arrivals c where c.id = old.clash_arrival_id and c.company_id = old.company_id and (c.state = 'reversed' or c.duplicate_of is not distinct from old.id))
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

-- 0053's, whole, but for one case: a held online payment is closed as its money is parked too.

create or replace function guard_payment_attempt() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  a arrivals;
  f record;
begin
  if is_schema_admin() or person is null then
    return new;
  end if;
  if tg_op = 'INSERT' or old.status <> 'needs_review' or new.status not in ('resolved', 'dismissed')
     or (new.checkout_id, new.provider_reference, new.queries, new.last_query_at) is distinct from (old.checkout_id, old.provider_reference, old.queries, old.last_query_at)
     -- What the provider said stays: a person's words are added to it.
     or exists (select 1 from jsonb_each(old.detail) d where new.detail->d.key is distinct from d.value) then
    raise exception 'Axyon: a person closes a held online payment, and changes nothing else about one' using errcode = '42501';
  end if;
  if not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  if new.receipt_id is not null and not exists (
       select 1 from receipts r where r.id = new.receipt_id and r.company_id = new.company_id and r.invoice_id = new.invoice_id and r.reversed_at is null) then
    raise exception 'Axyon: an online payment''s receipt is for the invoice it was paying' using errcode = '23514';
  end if;
  select * into a from arrivals where attempt_id = old.id and company_id = old.company_id;
  if new.status = 'resolved' then
    if a.id is not null then
      if not ((a.state in ('confirmed', 'parked') and a.confirmed_at = now()) or (a.state = 'set_aside' and a.set_aside_reason = 'duplicate_of' and a.set_aside_at = now())) then
        raise exception 'Axyon: a held payment is closed as its money is decided' using errcode = '23514';
      end if;
    elsif not exists (select 1 from receipts r join journal_entries e on e.id = r.journal_entry_id and e.company_id = r.company_id
                       where r.id = new.receipt_id and r.company_id = new.company_id and r.created_by = person and e.posted_at = now()) then
      raise exception 'Axyon: a held payment is closed with the receipt that records it' using errcode = '23514';
    end if;
    return new;
  end if;
  if not app_can('banking', 'edit') then
    raise exception 'Your role does not allow setting payments aside' using errcode = '42501';
  end if;
  if new.receipt_id is not null
     or (a.id is not null and not (a.state = 'set_aside' and a.set_aside_at = now()))
     or (a.id is null and coalesce(new.detail->>'dismissed', '') not in ('test_payment', 'provider_says_not_paid')) then
    raise exception 'Axyon: a held payment is set aside for one of the reasons on the list' using errcode = '23514';
  end if;
  -- With no arrival, the reason is held to what the provider said. One whose amount is known gets its
  -- arrival first; one the provider confirmed is real money, in whatever currency.
  if a.id is null then
    select * into f from held_payment_facts(old);
    if f.held_amount is not null
       or (new.detail->>'dismissed' = 'test_payment' and f.held_case is distinct from 'test_payment')
       or (new.detail->>'dismissed' = 'provider_says_not_paid' and f.held_case is not null and f.held_rank = 1) then
      raise exception 'Axyon: that is not what the provider said about this payment' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------- one writer for what a move means

/**
 * The row for each move that needs nobody's words, written by Axyon as the payment moves, whichever code
 * moved it: confirmed, approved, parked, set aside, and a payment typed by hand taken back. It carries the
 * decision's one-time key, so the key stays spent after an undo.
 */
create or replace function record_arrival_decision() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  ask arrival_decisions;
begin
  if is_schema_admin() or person is null then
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
create trigger arrivals_decided after insert or update on arrivals for each row execute function record_arrival_decision();

/** A payment's move and the decision that says so go together, both ways (the other: check_decision_whole). */
create or replace function check_move_decided() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if app_user_id() is not null and not exists (
       select 1 from arrival_decisions d where d.arrival_id = new.id and d.company_id = new.company_id and d.decided_at = now() and d.decided_by = app_user_id()
          and d.kind = any (case when old.state = 'set_aside' then array['reopened']
                                 when old.state = 'awaiting_approval' and new.state = 'to_confirm' then array['declined', 'withdrawn']
                                 when old.state in ('confirmed', 'parked') and new.state <> 'confirmed' then array['undone']
                                 when new.state = 'confirmed' then array['confirmed', 'approved']
                                 when new.state = 'awaiting_approval' then array['asked'] else array[new.state] end)) then
    raise exception 'Axyon: a payment moves with a decision' using errcode = 'P0027';
  end if;
  return null;
end $$;
create constraint trigger arrivals_moved_by_decision after update on arrivals
  deferrable initially deferred for each row when (old.state is distinct from new.state and not journal_writer_is_admin()) execute function check_move_decided();

/** What a decision says, against the payment as the transaction leaves it: what is posted, and what no longer is. */
create or replace function check_decision_whole() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  a arrivals;
  ask arrival_decisions;
begin
  select * into a from arrivals where id = new.arrival_id and company_id = new.company_id;
  if a.id is null then
    raise exception 'Axyon: a decision is about a payment of this company' using errcode = '42501';
  end if;
  if new.kind = 'asked' then
    if not exists (select 1 from arrival_decisions x where x.company_id = new.company_id and x.about = new.id)
       and (a.state not in ('awaiting_approval', 'parked') or exists (select 1 from arrival_allocations l where l.arrival_id = a.id and l.company_id = a.company_id and l.created_at = now())) then
      raise exception 'Axyon: what waits for a second person is not posted' using errcode = 'P0027';
    end if;
    return null;
  end if;
  if not (case new.kind
            when 'confirmed' then a.state = 'confirmed' and a.confirmed_at = now()
            when 'approved' then a.state = 'confirmed' and a.confirmed_at = now() and a.approved_by = new.decided_by
            when 'parked' then a.state = 'parked' and a.confirmed_at = now()
            when 'set_aside' then a.state = 'set_aside' and a.set_aside_at = now()
            when 'undone' then a.state in ('to_confirm', 'reversed') or (a.state = 'parked' and a.confirmed_at = now())
            when 'reopened' then a.state = 'to_confirm'
            else a.state in ('to_confirm', 'parked') end) then
    raise exception 'Axyon: a decision is carried out as it is made' using errcode = 'P0027';
  end if;
  if new.kind in ('declined', 'withdrawn') and exists (select 1 from arrival_allocations l where l.arrival_id = a.id and l.company_id = a.company_id and (l.created_at = now() or l.reversed_at = now())) then
    raise exception 'Axyon: nothing is posted for an ask that was refused' using errcode = 'P0027';
  end if;

  -- What was asked is what is posted, part by part, whoever approves it.
  if new.kind in ('confirmed', 'approved') and new.about is not null then
    select * into ask from arrival_decisions d where d.id = new.about and d.company_id = new.company_id and d.kind = 'asked';
    if ask.id is null or exists (
         (select p->>'kind', p->>'invoice', p->>'account', (p->>'amount')::bigint from jsonb_array_elements(ask.plan) p
          except all
          select l.kind, r.invoice_id::text, l.account_code, l.amount_minor from arrival_allocations l left join receipts r on r.id = l.receipt_id and r.company_id = l.company_id
           where l.arrival_id = a.id and l.company_id = a.company_id and l.reversed_at is null)
         union all
         (select l.kind, r.invoice_id::text, l.account_code, l.amount_minor from arrival_allocations l left join receipts r on r.id = l.receipt_id and r.company_id = l.company_id
           where l.arrival_id = a.id and l.company_id = a.company_id and l.reversed_at is null
          except all
          select p->>'kind', p->>'invoice', p->>'account', (p->>'amount')::bigint from jsonb_array_elements(ask.plan) p)) then
      raise exception 'Axyon: what is posted is what was asked, and nothing else' using errcode = 'P0027';
    end if;
  end if;

  -- An undo leaves nothing behind: every receipt taken back, and every invoice saying what it owes.
  if new.kind = 'undone' then
    if exists (select 1 from arrival_allocations l where l.arrival_id = a.id and l.company_id = a.company_id and l.reversed_at is null and (a.state <> 'parked' or l.kind <> 'unidentified'))
       or exists (select 1 from receipts r where r.company_id = a.company_id and r.reversed_at is null
                     and (r.arrival_id = a.id or r.id in (select u.receipt_id from client_credit_uses u join client_credits c on c.id = u.credit_id and c.company_id = u.company_id where c.arrival_id = a.id and c.company_id = a.company_id)))
       or exists (select 1 from receipts r join invoices i on i.id = r.invoice_id and i.company_id = r.company_id
                   where r.company_id = a.company_id and r.reversed_at = now() and i.status not in ('void', 'credited')
                     and i.status <> case when i.gross_minor - i.credited_minor - invoice_settled_minor(i.id) <= 0 then 'paid' when invoice_settled_minor(i.id) > 0 then 'part_paid' else 'issued' end) then
      raise exception 'Axyon: an undo takes back everything the decision did' using errcode = 'P0027';
    end if;
  end if;
  return null;
end $$;
create constraint trigger arrival_decisions_whole after insert on arrival_decisions
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_decision_whole();

-- 0058's rule that whoever changes a payment holds one of these grants, with the approver's added.
drop trigger arrivals_by on arrivals;
create trigger arrivals_by before update on arrivals
  for each row execute function guard_holds_one('payments:create', 'payments:edit', 'payments:approve');

-- ------------------------------------------------------------------- shares of a payment

-- 0027's, whole, with four cases beside payments:create and payments:edit: an approver writes the shares of
-- what they approve; whoever undoes a payment Paystack has paid out parks it; and the parked share is taken
-- back as its money is identified, by whoever identifies or approves it.

create or replace function guard_arrival_allocation() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if person is not null and not app_can('payments', 'create') and not approving_now(new.arrival_id, new.company_id)
       and not (new.kind = 'unidentified' and undoing_now(new.arrival_id, new.company_id)) then
      raise exception 'Your role does not allow recording payments' using errcode = '42501';
    end if;
    if new.reversed_at is not null or new.reversed_by_entry is not null then
      raise exception 'Axyon: an allocation starts live' using errcode = 'P0027';
    end if;
    return new;
  end if;
  if person is null or not (app_can('payments', 'edit') or (old.kind = 'unidentified' and (app_can('payments', 'create') or approving_now(old.arrival_id, old.company_id))
       and exists (select 1 from arrivals a where a.id = old.arrival_id and a.company_id = old.company_id and a.state = 'confirmed' and a.confirmed_at = now()))) then
    raise exception 'Your role does not allow reversing payments' using errcode = '42501';
  end if;
  if old.reversed_at is not null or new.reversed_at is null
     or (new.id, new.company_id, new.arrival_id, new.kind, new.amount_minor, new.receipt_id, new.credit_id, new.account_code, new.journal_entry_id, new.created_at)
        is distinct from (old.id, old.company_id, old.arrival_id, old.kind, old.amount_minor, old.receipt_id, old.credit_id, old.account_code, old.journal_entry_id, old.created_at) then
    raise exception 'Axyon: an allocation is reversed once, and stays as it was' using errcode = 'P0027';
  end if;
  -- When, by the database's clock: the checks at commit read it.
  new.reversed_at := now();
  return new;
end $$;

-- 0053's, whole, with the uses of this part, and the day of money that was parked: the day its parked entry was
-- taken back, so the account the money is in moves once.

create or replace function check_allocation_posted() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  a arrivals;
  e journal_entries;
  r receipts;
  c client_credits;
  tax bigint;
  credited bigint;
  whose uuid;
  moved date;
begin
  select * into a from arrivals where id = new.arrival_id and company_id = new.company_id;
  select * into e from journal_entries where id = new.journal_entry_id and company_id = new.company_id;
  if a.id is null or e.id is null or e.posted_at is distinct from now() then
    raise exception 'Axyon: what a payment was for is posted as it is decided' using errcode = 'P0027';
  end if;
  -- On the day the money arrived; later only when that day's books are locked.
  select max(x.entry_date) into moved from arrival_allocations l join journal_entries x on x.id = l.reversed_by_entry and x.company_id = l.company_id
   where l.arrival_id = a.id and l.company_id = a.company_id and l.reversed_at = now();
  if moved is not null then
    if e.entry_date <> moved then
      raise exception 'Axyon: money taken back and put elsewhere moves on one day' using errcode = 'P0027';
    end if;
  elsif e.entry_date < a.arrived_on or (e.entry_date > a.arrived_on and not exists (select 1 from period_locks p where p.company_id = a.company_id and p.locked_through >= a.arrived_on)) then
    raise exception 'Axyon: a payment is posted on the day it arrived' using errcode = 'P0027';
  end if;
  -- Money a provider or a statement reported is its client's, now and at any later move. (One transfer
  -- typed by hand may pay two clients' invoices, as it always could.)
  if new.kind in ('invoice', 'client_credit') and (a.origin not in ('hand', 'paste') or arrival_is_evidenced(a.id, a.company_id)) then
    whose := case new.kind when 'invoice' then (select i.client_id from receipts x join invoices i on i.id = x.invoice_id and i.company_id = x.company_id where x.id = new.receipt_id and x.company_id = new.company_id)
                           else (select x.client_id from client_credits x where x.id = new.credit_id and x.company_id = new.company_id) end;
    if whose is distinct from a.client_id
       or exists (select 1 from payment_attempts p join invoices i on i.id = p.invoice_id and i.company_id = p.company_id
                   where p.company_id = a.company_id and i.client_id is distinct from whose
                     and (p.id = a.attempt_id or exists (select 1 from arrival_evidence x where x.arrival_id = a.id and x.company_id = a.company_id and x.attempt_id = p.id))) then
      raise exception 'Axyon: this money was paid by another client' using errcode = 'P0027';
    end if;
  end if;
  select coalesce(sum(l.amount_minor), 0) into credited
    from arrival_allocations l where l.company_id = e.company_id and l.journal_entry_id = e.id and l.kind = 'client_credit';
  if new.kind = 'invoice' then
    select * into r from receipts where id = new.receipt_id and company_id = new.company_id;
    tax := r.withheld_income_tax_minor + r.withheld_vat_minor;
    if new.account_code <> '1100' or e.source_type <> 'receipt' or e.source_id <> r.id::text or r.journal_entry_id <> e.id or r.arrival_id is distinct from a.id
       or r.amount_minor <> new.amount_minor or r.receipt_date <> e.entry_date
       or journal_side(e.id, array['1100']) <> -(new.amount_minor + tax) or journal_side(e.id, array['2025']) <> -credited then
      raise exception 'Axyon: a payment''s receipt, its share and its entry are one amount' using errcode = 'P0027';
    end if;
  elsif new.kind = 'client_credit' then
    select * into c from client_credits where id = new.credit_id and company_id = new.company_id;
    if new.account_code <> '2025' or c.journal_entry_id <> e.id or c.arrival_id is distinct from a.id or c.amount_minor <> new.amount_minor
       or journal_side(e.id, array['2025']) <> -credited
       or not ((e.source_type = 'other_receipt' and e.source_id = c.id::text) or (e.source_type = 'receipt' and app_user_id() is null)) then
      raise exception 'Axyon: a credit, its share of the payment and its entry are one amount' using errcode = 'P0027';
    end if;
  elsif new.kind in ('other', 'transfer', 'unidentified', 'charge') then
    -- What each may be is the ledger's rule for it (arrival_posting_rule_<kind>).
    if e.source_type <> 'other_receipt' or e.source_id <> new.id::text or journal_side(e.id, array[new.account_code]) <> -new.amount_minor then
      raise exception 'Axyon: a share of a payment and its entry are one amount' using errcode = 'P0027';
    end if;
  else
    raise exception 'Axyon: that use of a payment is not open yet' using errcode = 'P0027';
  end if;
  return null;
end $$;

/**
 * A share is taken back by the reversal of its own entry, written now: as its decision is undone; as parked
 * money is identified; or, one receipt at a time, for money typed by hand that nobody else reported. On the
 * entry's own day, so a locked day refuses it all. Only parked money whose day is locked by now moves today.
 */
create or replace function check_allocation_reversed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  a arrivals;
  was journal_entries;
  e journal_entries;
  identified boolean;
begin
  select * into a from arrivals where id = new.arrival_id and company_id = new.company_id;
  select * into was from journal_entries where id = new.journal_entry_id and company_id = new.company_id;
  select * into e from journal_entries where id = new.reversed_by_entry and company_id = new.company_id;
  if a.id is null or was.id is null or e.id is null or e.source_type <> 'reversal' or e.posted_at <> now() or e.reversal_of is distinct from was.id then
    raise exception 'Axyon: a payment''s share is taken back by the reversal of its own entry' using errcode = 'P0027';
  end if;
  identified := new.kind = 'unidentified' and a.state = 'confirmed' and a.confirmed_at = now()
    and exists (select 1 from arrival_decisions d where d.arrival_id = a.id and d.company_id = a.company_id and d.decided_at = now() and d.kind in ('confirmed', 'approved'));
  if not identified
     and not exists (select 1 from arrival_decisions d where d.arrival_id = a.id and d.company_id = a.company_id and d.decided_at = now() and d.kind = 'undone')
     and (a.origin not in ('hand', 'paste') or arrival_is_evidenced(a.id, a.company_id) or new.kind <> 'invoice') then
    raise exception 'Axyon: money a provider or a statement reported is never reversed away' using errcode = 'P0027';
  end if;
  if e.entry_date <> was.entry_date
     and not (identified and not app_day_is_open(new.company_id, was.entry_date) and e.entry_date = (now() at time zone 'Africa/Nairobi')::date) then
    raise exception 'Axyon: a payment is taken back on the day it was recorded' using errcode = 'P0027';
  end if;
  if new.kind = 'client_credit' and exists (
       select 1 from client_credit_uses u join receipts r on r.id = u.receipt_id and r.company_id = u.company_id
        where u.credit_id = new.credit_id and u.company_id = new.company_id and r.reversed_at is null) then
    raise exception 'Axyon: that credit has been used, so that is taken back first' using errcode = 'P0027';
  end if;
  return null;
end $$;

/** A receipt is taken back on its own day, never one whose tax certificate is recorded, and one "from credit" only with the decision that used it. */
create or replace function check_receipt_reversed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if exists (select 1 from wht_certificates w where w.receipt_id = new.id and w.company_id = new.company_id) then
    raise exception 'Axyon: the client''s withholding certificate is recorded against this payment' using errcode = 'P0027';
  end if;
  if not exists (select 1 from journal_entries e join journal_entries was on was.id = e.reversal_of and was.company_id = e.company_id
                  where e.id = new.reversal_entry_id and e.company_id = new.company_id and e.posted_at = now() and was.id = new.journal_entry_id and e.entry_date = was.entry_date) then
    raise exception 'Axyon: a payment is taken back on the day it was recorded' using errcode = 'P0027';
  end if;
  if new.channel = 'credit' and not exists (
       select 1 from client_credit_uses u join client_credits c on c.id = u.credit_id and c.company_id = u.company_id
         join arrival_decisions d on d.arrival_id = c.arrival_id and d.company_id = c.company_id and d.kind = 'undone' and d.decided_at = now()
        where u.receipt_id = new.id and u.company_id = new.company_id) then
    raise exception 'Axyon: credit used on an invoice comes back with the decision that used it' using errcode = 'P0027';
  end if;
  return null;
end $$;
create constraint trigger receipts_taken_back after update on receipts
  deferrable initially deferred for each row when (old.reversed_at is null and new.reversed_at is not null and not journal_writer_is_admin()) execute function check_receipt_reversed();

-- 0053's, whole: for a payment going into the books any way, looking only at what is live, and finding the
-- client whose link was opened through a payment set aside as this one's double too.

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
  return null;
end $$;

drop trigger arrivals_confirmed_whole on arrivals;
create constraint trigger arrivals_confirmed_whole after update on arrivals
  deferrable initially deferred for each row when (new.state in ('confirmed', 'parked') and old.state is distinct from new.state and not journal_writer_is_admin()) execute function check_arrival_confirmed();

-- 0053's, whole, but for the sum: a use counts while its receipt does.

create or replace function guard_client_credit_use() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  c client_credits;
  r receipts;
  used bigint;
begin
  if is_schema_admin() then
    return new;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: credits are used in a read committed transaction' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  if person is null or not app_can('payments', 'create') then
    raise exception 'Your role does not allow using a client''s credit' using errcode = '42501';
  end if;
  new.created_by := person;
  select * into c from client_credits where id = new.credit_id and company_id = new.company_id;
  if c.id is null or c.client_id is null then
    raise exception 'Axyon: a credit with no client can''t be used' using errcode = '23514';
  end if;
  if c.created_by is distinct from person
     or not exists (select 1 from journal_entries e where e.id = c.journal_entry_id and e.company_id = c.company_id and e.posted_at = now()) then
    raise exception 'Axyon: using a credit made earlier is not open yet' using errcode = '42501';
  end if;
  if not exists (select 1 from arrival_allocations l join arrivals a on a.id = l.arrival_id and a.company_id = l.company_id
                  where l.credit_id = c.id and l.company_id = c.company_id and l.reversed_at is null and a.state = 'confirmed') then
    raise exception 'Axyon: that credit''s payment is not in the books' using errcode = '23514';
  end if;
  select * into r from receipts where id = new.receipt_id and company_id = new.company_id;
  if not exists (select 1 from invoices i where i.id = r.invoice_id and i.company_id = new.company_id and i.client_id = c.client_id and i.currency = 'KES') then
    raise exception 'Axyon: a credit is used on its own client''s invoice, in Kenya shillings' using errcode = '23514';
  end if;
  select coalesce(sum(u.amount_minor), 0) into used from client_credit_uses u join receipts x on x.id = u.receipt_id and x.company_id = u.company_id
   where u.credit_id = c.id and u.company_id = c.company_id and x.reversed_at is null;
  if used + new.amount_minor > c.amount_minor then
    raise exception 'Axyon: that is more than is left of the credit' using errcode = '23514';
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------- the ledger's rules

-- 0053's, whole, but for who may post: an approver, for what they approve now; and whoever undoes, parking a
-- payment that Paystack has paid out.

create or replace function journal_rule_other_receipt(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  k text;
  whose uuid;
  n int;
  rule regprocedure;
begin
  if app_user_id() is null or not (app_can('payments', 'create') or app_can('payments', 'approve') or app_can('payments', 'edit')) then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  select min(l.kind), count(*), (array_agg(l.arrival_id))[1] into k, n, whose from arrival_allocations l where l.company_id = e.company_id and l.journal_entry_id = e.id;
  if n <> 1 then
    raise exception 'Axyon: this entry records one use of money that arrived' using errcode = '23514';
  end if;
  if app_user_id() is null or not (app_can('payments', 'create') or approving_now(whose, e.company_id) or (k = 'unidentified' and undoing_now(whose, e.company_id))) then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  rule := to_regprocedure(format('public.arrival_posting_rule_%s(public.journal_entries)', k));
  if rule is null or not exists (
       select 1 from pg_proc p join pg_class t on t.oid = 'public.journal_entries'::regclass where p.oid = rule and p.proowner = t.relowner) then
    raise exception 'Axyon: nothing posts money received as "%" yet, so this is refused', k using errcode = '42501';
  end if;
  execute format('select public.%I($1)', 'arrival_posting_rule_' || k) using e;
end $$;

/** The two lines every use of a payment has: the account the money is in, against one other; nothing else. */
create or replace function assert_two_sided(e journal_entries, l arrival_allocations) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  account text;
begin
  select m.ledger_account into account from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id where a.id = l.arrival_id and a.company_id = l.company_id;
  if l.id is null or account is null or l.reversed_at is not null or e.source_id is distinct from l.id::text or e.document_id is not null
     or (select count(*) from journal_lines x where x.entry_id = e.id) <> 2 or journal_total(e.id) <> abs(l.amount_minor)
     or journal_side(e.id, array[account]) <> l.amount_minor or journal_side(e.id, array[l.account_code]) <> -l.amount_minor then
    raise exception 'Axyon: this entry is one use of money that arrived, for its amount, and nothing else' using errcode = '23514';
  end if;
end $$;

/**
 * Money that is not a client's, by the ask that says what it is. In the asker's name; with the approver's
 * when it needs one, which is worked out here again; alone, when it doesn't, or the company's owner asked.
 */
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
    if e.approved_by is not null or (ask_needs_second(ask) and not app_is_company_owner()) then
      raise exception 'This waits for a second person' using errcode = '42501';
    end if;
  elsif e.approved_by is distinct from me or not approving_now(a.id, a.company_id) then
    raise exception 'Someone else, allowed to approve, answers what was asked' using errcode = '42501';
  end if;
  return ask;
end $$;

/** Other money in: to its reason's account. */
create or replace function arrival_posting_rule_other(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  l arrival_allocations;
  ask arrival_decisions;
begin
  select * into l from arrival_allocations where journal_entry_id = e.id and company_id = e.company_id;
  perform assert_two_sided(e, l);
  ask := assert_asked(e, l, 'other');
  if l.account_code is distinct from ask.account_code or money_in_account(ask.reason_code, ask.account_code) is distinct from l.account_code then
    raise exception 'Axyon: other money in goes to its reason''s account' using errcode = '23514';
  end if;
end $$;

/** A transfer: out of another of the company's own accounts. */
create or replace function arrival_posting_rule_transfer(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  l arrival_allocations;
  ask arrival_decisions;
begin
  select * into l from arrival_allocations where journal_entry_id = e.id and company_id = e.company_id;
  perform assert_two_sided(e, l);
  ask := assert_asked(e, l, 'transfer');
  if not exists (select 1 from money_accounts m join arrivals a on a.id = l.arrival_id and a.company_id = m.company_id
                  where m.id = ask.other_account_id and m.company_id = e.company_id and m.ledger_account = l.account_code and m.archived_at is null and m.currency = 'KES' and m.kind <> 'paystack' and m.id <> a.money_account_id) then
    raise exception 'Axyon: a transfer comes from another of the company''s own accounts, in use' using errcode = '23514';
  end if;
end $$;

/** A charge the bank kept: exactly what the one invoice was short of, at most a tenth of it, and no tax the client kept back. */
create or replace function arrival_posting_rule_charge(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  l arrival_allocations;
  s arrival_allocations;
  r receipts;
  i invoices;
begin
  select * into l from arrival_allocations where journal_entry_id = e.id and company_id = e.company_id;
  perform assert_two_sided(e, l);
  perform assert_asked(e, l, 'bank_charge');
  select * into s from arrival_allocations x where x.arrival_id = l.arrival_id and x.company_id = l.company_id and x.reversed_at is null and x.kind = 'invoice';
  select * into r from receipts where id = s.receipt_id and company_id = l.company_id;
  select * into i from invoices where id = r.invoice_id and company_id = l.company_id;
  if i.id is null or l.account_code <> '6310' or l.amount_minor >= 0 or r.withheld_income_tax_minor <> 0 or r.withheld_vat_minor <> 0
     or (select count(*) from arrival_allocations x where x.arrival_id = l.arrival_id and x.company_id = l.company_id and x.reversed_at is null) <> 2
     or -l.amount_minor * 10 > s.amount_minor or i.gross_minor - i.credited_minor - invoice_settled_minor(i.id) <> 0
     or not exists (select 1 from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id where a.id = l.arrival_id and a.company_id = l.company_id and m.kind in ('bank', 'wise')) then
    raise exception 'Axyon: a charge the bank kept is what one invoice was short of, and at most a tenth of it' using errcode = '23514';
  end if;
end $$;

/** Money nobody knows yet: into 2030, by the person parking it, or by whoever undoes a payment already paid out. */
create or replace function arrival_posting_rule_unidentified(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  l arrival_allocations;
  a arrivals;
begin
  select * into l from arrival_allocations where journal_entry_id = e.id and company_id = e.company_id;
  perform assert_two_sided(e, l);
  select * into a from arrivals where id = l.arrival_id and company_id = l.company_id;
  if a.id is null or a.state <> 'parked' or a.confirmed_at <> now() or a.confirmed_by is distinct from app_user_id() or l.account_code <> '2030' or l.amount_minor <> a.amount_minor
     or e.prepared_by is distinct from app_user_id() or e.approved_by is not null then
    raise exception 'Axyon: parked money is the whole payment, in 2030, in the name of the person parking it' using errcode = '23514';
  end if;
end $$;

/** Taking back an entry of money that arrived: with its share, as its decision is undone or as parked money is identified. (On which day: check_allocation_reversed.) */
create or replace function journal_reversal_rule_other_receipt(e journal_entries, orig journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  l arrival_allocations;
  a arrivals;
begin
  select * into l from arrival_allocations where journal_entry_id = orig.id and company_id = e.company_id and reversed_by_entry = e.id;
  select * into a from arrivals where id = l.arrival_id and company_id = l.company_id;
  if l.id is null or a.id is null then
    raise exception 'Axyon: a reversal of money that arrived is recorded on its share of the payment' using errcode = '23514';
  end if;
  if not undoing_now(a.id, a.company_id)
     and not (l.kind = 'unidentified' and a.state = 'confirmed' and a.confirmed_at = now() and (approving_now(a.id, a.company_id) or (app_can('payments', 'create') and a.confirmed_by is not distinct from app_user_id()))) then
    raise exception 'Axyon: money that arrived is taken back only as its decision is undone, or as parked money is identified' using errcode = '42501';
  end if;
end $$;

/** Taking back a client's credit used on an invoice: with the decision that used it. */
create or replace function journal_reversal_rule_credit_applied(e journal_entries, orig journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  r receipts;
  c client_credits;
begin
  select * into r from receipts where id = journal_uuid(orig.source_id) and company_id = e.company_id and journal_entry_id = orig.id and reversal_entry_id = e.id and reversed_by = app_user_id();
  select x.* into c from client_credits x join client_credit_uses u on u.credit_id = x.id and u.company_id = x.company_id where u.receipt_id = r.id and u.company_id = e.company_id;
  if r.id is null or c.id is null or not undoing_now(c.arrival_id, c.company_id) then
    raise exception 'Axyon: credit used on an invoice comes back with the decision that used it' using errcode = '42501';
  end if;
end $$;

-- 0053's, whole, counting only what is live: a decision taken back lends nothing to the next one.

create or replace function journal_rule_credit_applied(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  r receipts;
  u client_credit_uses;
  c client_credits;
  tax bigint;
begin
  if me is null or not app_can('payments', 'create') then
    raise exception 'Your role does not allow using a client''s credit' using errcode = '42501';
  end if;
  select * into r from receipts where id = journal_uuid(e.source_id) and company_id = e.company_id;
  select * into u from client_credit_uses where receipt_id = r.id and company_id = e.company_id;
  select * into c from client_credits where id = u.credit_id and company_id = e.company_id;
  tax := r.withheld_income_tax_minor + r.withheld_vat_minor;
  if r.id is null or c.id is null or r.channel <> 'credit' or r.journal_entry_id is distinct from e.id or r.reversed_at is not null or r.created_by is distinct from me
     or e.prepared_by is distinct from me or e.approved_by is not null or e.document_id is distinct from r.invoice_id::text
     or u.journal_entry_id is distinct from e.id or u.amount_minor <> r.amount_minor
     or journal_total(e.id) <> r.amount_minor + tax or journal_side(e.id, array['2025']) <> r.amount_minor
     or journal_side(e.id, array['1145']) <> r.withheld_income_tax_minor or journal_side(e.id, array['1150']) <> r.withheld_vat_minor
     or journal_side(e.id, array['1100']) <> -(r.amount_minor + tax) or journal_strays(e.id, array['2025', '1145', '1150', '1100'])
     or e.entry_date < (select i.issue_date from invoices i where i.id = r.invoice_id and i.company_id = r.company_id)
     or e.entry_date < (select x.entry_date from journal_entries x where x.id = c.journal_entry_id and x.company_id = c.company_id) then
    raise exception 'Axyon: this entry records a client''s credit used on an invoice now, for its amount' using errcode = '23514';
  end if;
  if tax > 0 and (select a.amount_minor from arrivals a where a.id = c.arrival_id and a.company_id = c.company_id)
       - (select coalesce(sum(l.amount_minor), 0) from arrival_allocations l where l.arrival_id = c.arrival_id and l.company_id = c.company_id and l.kind = 'invoice' and l.reversed_at is null)
       - (select coalesce(sum(x.amount_minor), 0) from client_credit_uses x join client_credits y on y.id = x.credit_id and y.company_id = x.company_id join receipts z on z.id = x.receipt_id and z.company_id = x.company_id
              where y.arrival_id = c.arrival_id and y.company_id = c.company_id and z.reversed_at is null) > 100 then
    raise exception 'Axyon: tax kept back is booked only when the whole payment went to invoices' using errcode = '23514';
  end if;
end $$;

-- 0029a's, whole, with one case: the receipt of an ask that somebody else approves now is in the asker's
-- name, and its entry in both.

create or replace function journal_rule_receipt(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  rcpt receipts;
  me uuid := app_user_id();
  allocated bigint;
  parts int;
  withheld bigint := 0;
  withheld_vat bigint := 0;
  loose int;
  ask arrival_decisions;
begin
  select coalesce(sum(a.amount_minor), 0), count(*),
         count(*) filter (where a.reversed_at is not null or a.kind not in ('invoice', 'client_credit')
                             or (a.kind = 'invoice' and a.receipt_id is distinct from journal_uuid(e.source_id)))
    into allocated, parts, loose
    from arrival_allocations a where a.company_id = e.company_id and a.journal_entry_id = e.id;
  select * into rcpt from receipts where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if me is not null and approving_now(rcpt.arrival_id, e.company_id) then
    ask := ask_being_done(rcpt.arrival_id, e.company_id);
  end if;
  if me is not null and ask.id is null and not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  if rcpt.id is not null then
    if rcpt.journal_entry_id is distinct from e.id or rcpt.reversed_at is not null or e.document_id is distinct from rcpt.invoice_id::text then
      raise exception 'Axyon: a payment entry records the payment it names, for its invoice' using errcode = '23514';
    end if;
    withheld := rcpt.withheld_income_tax_minor + rcpt.withheld_vat_minor;
    withheld_vat := rcpt.withheld_vat_minor;
  end if;
  -- Every side: the money on the accounts it arrived in, the tax withheld on its two accounts, and
  -- all of it off receivables and client credits. Nothing is left for a line anywhere else.
  if parts = 0 or loose > 0 or journal_total(e.id) <> allocated + withheld or e.approved_by is distinct from (case when ask.id is not null then me end)
     or journal_side(e.id, array['1100', '2025']) <> -(allocated + withheld)
     or journal_side(e.id, array['1145']) <> withheld - withheld_vat or journal_side(e.id, array['1150']) <> withheld_vat
     or journal_side(e.id, array(
          select m.ledger_account
            from arrival_allocations a
            join arrivals v on v.id = a.arrival_id and v.company_id = a.company_id
            join money_accounts m on m.id = v.money_account_id and m.company_id = v.company_id
           where a.company_id = e.company_id and a.journal_entry_id = e.id)) <> allocated then
    raise exception 'Axyon: a payment entry records money that arrived and was allocated now, for that amount' using errcode = '23514';
  end if;
  if me is not null then
    if rcpt.id is null or rcpt.created_by is distinct from coalesce(ask.decided_by, me) or e.prepared_by is distinct from coalesce(ask.decided_by, me) then
      raise exception 'Axyon: a payment is recorded by the person recording it, with its receipt' using errcode = '23514';
    end if;
    return;
  end if;
  -- No person: only what a provider confirmed to Axyon itself.
  if exists (
       select 1 from arrival_allocations a join arrivals v on v.id = a.arrival_id and v.company_id = a.company_id
        where a.company_id = e.company_id and a.journal_entry_id = e.id
          and (v.origin not in ('paystack', 'mpesa') or v.state <> 'confirmed' or v.prepared_by is not null
               or not exists (
                 select 1 from arrival_evidence x join payment_attempts p on p.id = x.attempt_id and p.company_id = x.company_id
                  where x.arrival_id = v.id and x.company_id = v.company_id and x.kind = 'provider'
                    and p.status = 'succeeded' and p.updated_at = now() and p.invoice_id::text is not distinct from e.document_id))) then
    raise exception 'Axyon: without a person, only a payment a provider confirmed to Axyon is recorded' using errcode = '42501';
  end if;
end $$;

-- 0012's, whole, with the same case.

create or replace function guard_receipt_insert() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() or app_user_id() is null then
    return new;
  end if;
  if approving_now(new.arrival_id, new.company_id) then
    if new.created_by is distinct from (ask_being_done(new.arrival_id, new.company_id)).decided_by then
      raise exception 'A payment is recorded in the name of the person who asked for it' using errcode = '42501';
    end if;
    return new;
  end if;
  if not app_user_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  if new.created_by is distinct from app_user_id() then
    raise exception 'A payment is recorded in the name of the person recording it' using errcode = '42501';
  end if;
  return new;
end $$;

/** The invoice of a receipt that this person's approval records now (0058's guards on invoices and timelines let that through). */
create or replace function approving_invoice_now(p_invoice uuid, p_company uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from receipts r where r.invoice_id = p_invoice and r.company_id = p_company and r.reversed_at is null and r.created_at = now() and approving_now(r.arrival_id, r.company_id))
$$;

-- 0058's two, whole, with that case.

create or replace function guard_invoice() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  settled bigint;
  owed bigint;
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if me is null or not app_can('invoices', 'create')
       or (new.import_batch_id is not null and not (app_is_company_owner() or app_can('settings', 'edit'))) then
      raise exception 'Your role does not allow issuing invoices' using errcode = '42501';
    end if;
    -- 23514 here, as journal_rule_invoice (0029a) says it: they may issue invoices, in their own name.
    if new.created_by is distinct from me then
      raise exception 'An invoice is issued in the name of the person issuing it' using errcode = '23514';
    end if;
    if new.status <> 'issued' or new.credited_minor <> 0 then
      raise exception 'A new invoice is unpaid' using errcode = '42501';
    end if;
    if not journal_entry_is_for(new.journal_entry_id, new.company_id, case when new.import_batch_id is null then 'invoice' else 'opening' end, new.id) then
      raise exception 'An invoice is issued with the journal entry that records it, written now' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.status is not distinct from old.status and new.credited_minor = old.credited_minor then
    return new;
  end if;
  if new.credited_minor <> old.credited_minor then
    if me is null or not app_can('invoices', 'edit') then
      raise exception 'Your role does not allow crediting invoices' using errcode = '42501';
    end if;
    if new.credited_minor <> (select coalesce(sum(c.gross_minor), 0) from credit_notes c where c.invoice_id = new.id and c.company_id = new.company_id) then
      raise exception 'What an invoice was credited is what its credit notes add up to' using errcode = '23514';
    end if;
  elsif me is not null and not (app_can('payments', 'create') or app_can('payments', 'edit') or approving_invoice_now(new.id, new.company_id)) then
    raise exception 'Your role does not allow recording or reversing payments' using errcode = '42501';
  end if;
  if new.status is distinct from old.status then
    settled := invoice_settled_minor(new.id);
    owed := new.gross_minor - new.credited_minor - settled;
    if not (case new.status
              when 'paid' then owed <= 0
              when 'credited' then owed <= 0 and settled = 0 and new.credited_minor > 0
              when 'part_paid' then owed > 0 and settled > 0
              when 'issued' then owed > 0 and settled = 0
              else false end) then
      raise exception 'An invoice is paid, part paid or credited as its payments and credit notes say' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

create or replace function guard_document_event() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if me is null then
    if new.actor_id is not null or not (new.doc_type = 'arrival' or new.kind in ('paid', 'part_paid')) then
      raise exception 'Without a person, only a payment is added to a timeline' using errcode = '42501';
    end if;
  else
    if (new.actor_id is not null and new.actor_id <> me) or new.kind = 'viewed'
       or not (case when new.doc_type = 'arrival' then app_can('payments', 'create') or app_can('payments', 'edit') or app_can('payments', 'approve')
                    when new.kind in ('paid', 'part_paid') then app_can('payments', 'create') or (new.doc_type = 'invoice' and approving_invoice_now(new.doc_id, new.company_id))
                    when new.kind = 'payment_reversed' then app_can('payments', 'edit')
                    when new.kind in ('issued', 'shared', 'converted') then app_can('invoices', 'create') or (new.doc_type = 'credit_note' and app_can('invoices', 'edit'))
                    else app_can('invoices', 'edit') end) then
      raise exception 'A timeline is written in the name of the person signed in, allowed to do what it says' using errcode = '42501';
    end if;
    new.actor_id := me;
  end if;
  if not (case new.doc_type
            when 'invoice' then exists (select 1 from invoices d where d.id = new.doc_id and d.company_id = new.company_id)
            when 'quote' then exists (select 1 from quotes d where d.id = new.doc_id and d.company_id = new.company_id)
            when 'credit_note' then exists (select 1 from credit_notes d where d.id = new.doc_id and d.company_id = new.company_id)
            when 'arrival' then exists (select 1 from arrivals d where d.id = new.doc_id and d.company_id = new.company_id)
            else false end) then
    raise exception 'A timeline belongs to a document of this company' using errcode = '23514';
  end if;
  new.at := now();
  return new;
end $$;

-- 0058's, whole, with the same case: the news of the receipt that this person's approval records now.

create or replace function guard_activity_event() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if app_user_id() is null or not (activity_event_allowed(new.type) or (new.type = 'payment.received' and new.subject_type = 'receipt' and exists (
       select 1 from receipts r where r.id = journal_uuid(new.subject_id) and r.company_id = new.company_id and r.created_at = now() and approving_now(r.arrival_id, r.company_id)))) or new.published_at is not null then
    raise exception 'News is written by the person who made it, allowed to' using errcode = '42501';
  end if;
  -- About something of this company that is there (review of pull request 81, L1). What it says of it is still its writer's.
  if journal_uuid(new.subject_id) is null or not (case new.subject_type
       when 'invoice' then new.type like 'invoice.%' and exists (select 1 from invoices d where d.id = journal_uuid(new.subject_id) and d.company_id = new.company_id)
       when 'receipt' then new.type like 'payment.%' and exists (select 1 from receipts d where d.id = journal_uuid(new.subject_id) and d.company_id = new.company_id)
       when 'asset' then new.type like 'asset.%' and exists (select 1 from fixed_assets d where d.id = journal_uuid(new.subject_id) and d.company_id = new.company_id)
       when 'bill' then new.type = 'asset.added' and exists (select 1 from bills d where d.id = journal_uuid(new.subject_id) and d.company_id = new.company_id)
       when 'depreciation_run' then new.type = 'asset.depreciated' and exists (select 1 from depreciation_runs d where d.id = journal_uuid(new.subject_id) and d.company_id = new.company_id)
       else false end) then
    raise exception 'News is about something this company has' using errcode = '23514';
  end if;
  new.occurred_at := now();
  return new;
end $$;

-- ------------------------------------------------------------------- payouts (0046)

-- 0046's three, whole. A payment that was paid out may move between confirmed and parked, both in the books
-- and for the same amount; and a payout holds a parked payment as it holds a confirmed one.

create or replace function guard_settled_arrival() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.amount_minor = old.amount_minor and old.state in ('confirmed', 'parked') and new.state in ('confirmed', 'parked') then
    return new;
  end if;
  if exists (select 1 from settlement_charges c where c.arrival_id = old.id and c.company_id = old.company_id) then
    raise exception 'Axyon: Paystack has already paid this payment out' using errcode = 'P0046';
  end if;
  return new;
end $$;

create or replace function guard_settlement_charge() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  s provider_settlements;
  a arrivals;
  told paystack_figures;
begin
  if is_schema_admin() then
    return new;
  end if;
  if person is not null and not app_can('banking', 'approve') then
    raise exception 'Your role does not allow approving Paystack payouts' using errcode = '42501';
  end if;
  select * into s from provider_settlements where id = new.settlement_id and company_id = new.company_id;
  -- By hand, its payments go in as it is approved: the ones it was recorded with, and no others.
  if s.id is null or s.state in ('booked', 'matched', 'declined') or (person is null) <> (s.origin = 'provider')
     or (s.origin = 'hand' and not new.arrival_id = any (s.payments)) then
    raise exception 'Axyon: payments go into a payout while it is being recorded' using errcode = '23514';
  end if;
  select * into a from arrivals where id = new.arrival_id and company_id = new.company_id for share;
  if a.id is null or a.state not in ('confirmed', 'parked') or a.amount_minor <> new.amount_minor
     or not exists (select 1 from money_accounts m where m.id = a.money_account_id and m.company_id = a.company_id and m.kind = 'paystack') then
    raise exception 'Axyon: a payout holds payments received through Paystack, each for its own amount' using errcode = '23514';
  end if;
  if new.attempt_id is not null and not exists (
       select 1 from arrival_evidence x where x.company_id = new.company_id and x.attempt_id = new.attempt_id and x.kind = 'provider'
          and (x.arrival_id = a.id or exists (select 1 from arrivals d where d.id = x.arrival_id and d.company_id = x.company_id and d.duplicate_of = a.id))) then
    raise exception 'Axyon: that online payment is not this one' using errcode = '23514';
  end if;
  -- The fee is the one Paystack gave when it confirmed the payment (paystack_figures), whoever books
  -- the payout. By hand there has to be one; it is never typed.
  told := paystack_told(new.company_id, a.id);
  if (told.attempt_id is not null and (new.attempt_id is distinct from told.attempt_id or (told.fee_minor is not null and told.fee_minor <> new.fee_minor)))
     or (s.origin = 'hand' and told.fee_minor is null) then
    raise exception 'Axyon: the fee on a payment is the one Paystack gave' using errcode = '23514';
  end if;
  new.added_at := now();
  return new;
end $$;

create or replace function assert_hand_payout(s provider_settlements) returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  n int;
  paid bigint;
  kept bigint;
  newest date;
begin
  perform 1 from money_accounts m where m.id = s.payout_account_id and m.company_id = s.company_id and m.kind in ('bank', 'mpesa') and m.archived_at is null for share;
  if not found then
    raise exception 'Axyon: a payout goes into one of the company''s own bank or M-Pesa accounts, in use' using errcode = '23514';
  end if;
  select count(*), sum(a.amount_minor), sum(t.fee_minor), max(a.arrived_on) into n, paid, kept, newest
    from arrivals a
    join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id and m.kind = 'paystack'
    cross join lateral paystack_told(a.company_id, a.id) t
   where a.company_id = s.company_id and a.id = any (s.payments) and a.state in ('confirmed', 'parked') and t.fee_minor is not null
     and not exists (select 1 from settlement_charges c where c.arrival_id = a.id and c.company_id = a.company_id and c.settlement_id <> s.id);
  if n <> cardinality(s.payments) or paid is distinct from s.gross_minor or kept is distinct from s.fees_minor
     or s.deductions_minor is distinct from 0 or s.net_minor is distinct from paid - kept or s.net_minor <= 0 then
    raise exception 'Axyon: a payout recorded by hand holds payments Paystack still has, for their amounts less Paystack''s own fees' using errcode = '23514';
  end if;
  if s.settled_on > payouts_today() or s.settled_on < newest or s.entry_date is distinct from s.settled_on then
    raise exception 'Axyon: a payout is dated from its newest payment to today' using errcode = '23514';
  end if;
end $$;

-- ------------------------------------------------------------------- the limit that comes into use

create or replace function approval_limit_reserved_keys() returns text[]
language sql immutable as $$
  select array['purchase_order', 'fx_writeoff']
$$;

-- ------------------------------------------------------------------- what was decided before
--
-- Every payment a person confirmed, set aside or took back gets the row it would have had. FORCE is lifted
-- only inside this transaction, as 0053 does.
do $$
declare
  forced text[] := array['arrivals', 'arrival_decisions'];
  t text;
  left_over int;
begin
  foreach t in array forced loop
    execute format('alter table %I no force row level security', t);
  end loop;
  insert into arrival_decisions (company_id, arrival_id, kind, key, digest, decided_by, decided_at)
    select company_id, id, 'confirmed', confirm_key, confirm_digest, confirmed_by, coalesce(confirmed_at, created_at) from arrivals
     where confirmed_by is not null and state in ('confirmed', 'reversed') order by coalesce(confirmed_at, created_at), id;
  insert into arrival_decisions (company_id, arrival_id, kind, key, digest, decided_by, decided_at)
    select company_id, id, 'set_aside', confirm_key, confirm_digest, set_aside_by, set_aside_at from arrivals where state = 'set_aside' order by set_aside_at, id;
  insert into arrival_decisions (company_id, arrival_id, kind, about, decided_by, decided_at)
    select a.company_id, a.id, 'undone', d.id, a.reversed_by, a.reversed_at from arrivals a join arrival_decisions d on d.arrival_id = a.id and d.company_id = a.company_id
     where a.state = 'reversed' order by a.reversed_at, a.id;
  select count(*) into left_over from arrivals a
   where ((a.state in ('confirmed', 'reversed') and a.confirmed_by is not null) or a.state = 'set_aside')
     and (select count(*) from arrival_decisions d where d.arrival_id = a.id and d.company_id = a.company_id and d.kind in ('confirmed', 'set_aside')) <> 1;
  if left_over > 0 then
    raise exception 'Backfill left % decided payments without their decision', left_over;
  end if;
  set constraints all immediate;
  foreach t in array forced loop
    execute format('alter table %I force row level security', t);
  end loop;
end $$;

commit;
