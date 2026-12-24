-- 0046: Paystack's payouts (part G2-04 of "Axyon Gate 2 design", sections 6.5, 7.2 P5 and P7, 7.4;
-- waves 2 and 3 design, 3.3). docs/DECISIONS.md, "G2-04 Paystack fees, payouts and settlements".
--
-- A client's online payment is posted to the Paystack clearing account (1025). Some days later
-- Paystack pays a batch of them out, less its fees. This records that payout from Paystack's own figures:
--   * provider_settlements: one row for each payout Paystack reports, or that a person recorded by
--     hand while Paystack could not be asked. Booked once, as one entry (source `settlement`): Dr the
--     account Paystack pays into, Dr 6320 the fees, Cr 1025 what the clients paid. Nothing is
--     booked unless every payment in it is one Axyon holds and the figures agree to the cent; it
--     waits instead, with the reason.
--   * settlement_charges: which payments each payout holds, with Paystack's fee on each. A payment is in
--     one payout and never leaves it, so it is never paid out twice. The online attempt behind it
--     is named here (design 11.2 put a column on payment_attempts; see the decision).
--   * payment_disputes: payments a client's bank is questioning, as Paystack last told Axyon. A notice
--     only: nothing is posted for a dispute.
--   * settlement_syncs: when each company's Paystack was last asked, so companies take turns.
--   * payment_settings.paystack_payout_account: which money account Paystack pays into. The owner's.
--   * due_settlement_syncs: which companies to ask Paystack about. Ids only, for axyon_worker.
--   * journal_rule_settlement: the rule for `settlement` entries that the ledger guard (0029a) calls. It
--     stands on its own, so this file goes in with or without 0029a before it.
--
-- System work (no person set) books what Paystack reported. A person records a payout by hand with
-- banking:edit, in their own name. Only the schema's owner is exempt from the guards.
-- Forward-safe: new tables, a new empty column, new triggers. No temporary tables, no backfill.

begin;

-- ------------------------------------------------------------------- where Paystack pays out

alter table payment_settings add column paystack_payout_account uuid;
alter table payment_settings add constraint payment_settings_payout_account
  foreign key (paystack_payout_account, company_id) references money_accounts (id, company_id);

-- The owner alone writes payment_settings (0006). Here: a bank or M-Pesa account that is in use.
create or replace function guard_payout_account() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.paystack_payout_account is not null and not exists (
       select 1 from money_accounts m where m.id = new.paystack_payout_account and m.company_id = new.company_id
          and m.kind in ('bank', 'mpesa') and m.archived_at is null) then
    raise exception 'Axyon: Paystack pays out to one of the company''s own bank or M-Pesa accounts' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger payment_settings_payout before insert or update of paystack_payout_account on payment_settings
  for each row execute function guard_payout_account();

-- ------------------------------------------------------------------------------ tables

create table provider_settlements (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references companies(id),
  provider           text not null default 'paystack' check (provider = 'paystack'),
  -- 'provider': Paystack told Axyon. 'hand': a person recorded it.
  origin             text not null check (origin in ('provider', 'hand')),
  -- Paystack's own id for the payout. None when recorded by hand.
  provider_id        text check (provider_id is null or provider_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- Paystack's own word for where the payout stands: pending, success, failed.
  provider_status    text check (provider_status is null or length(provider_status) <= 40),
  -- pending: Paystack has not paid it out yet. held: paid out, and something has to be looked at first.
  -- booked: in the books. failed: Paystack could not pay it out. matched: a person had already recorded it.
  state              text not null check (state in ('pending', 'held', 'booked', 'failed', 'matched')),
  held_reason        text check (held_reason is null or held_reason in
                       ('unknown_charge', 'charge_waiting', 'charge_differs', 'charge_settled', 'deduction', 'figures', 'currency', 'too_many', 'no_payout_account', 'not_posted')),
  -- The day Paystack gives for it, and the day it is in the books (later when that day was locked).
  settled_on         date not null,
  entry_date         date,
  -- What clients paid, what Paystack kept, what else it took off (refunds, disputes), and what was paid out.
  gross_minor        bigint check (gross_minor is null or gross_minor >= 0),
  fees_minor         bigint check (fees_minor is null or fees_minor >= 0),
  deductions_minor   bigint check (deductions_minor is null or deductions_minor >= 0),
  net_minor          bigint check (net_minor is null or net_minor >= 0),
  payout_account_id  uuid,
  journal_entry_id   uuid unique,
  -- matched: the payout a person recorded, which this one turned out to be.
  same_as            uuid,
  request_key        uuid,
  created_by         uuid references users(id),
  created_at         timestamptz not null default now(),
  booked_at          timestamptz,
  checked_at         timestamptz not null default now(),
  unique (id, company_id),
  unique (company_id, provider, provider_id),
  foreign key (payout_account_id, company_id) references money_accounts (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  foreign key (same_as, company_id) references provider_settlements (id, company_id),
  constraint provider_settlements_origin check (
    (origin = 'provider' and provider_id is not null and created_by is null and request_key is null)
    or (origin = 'hand' and provider_id is null and created_by is not null and request_key is not null)),
  constraint provider_settlements_held check ((state = 'held') = (held_reason is not null)),
  constraint provider_settlements_matched check ((state = 'matched') = (same_as is not null) and same_as is distinct from id),
  constraint provider_settlements_booked check ((state = 'booked') = (journal_entry_id is not null) and (state = 'booked') = (booked_at is not null)),
  -- A booked payout has every figure, and they agree. Nothing taken off can be explained yet (refunds come with G2-08).
  constraint provider_settlements_figures check (state <> 'booked' or (
    gross_minor is not null and fees_minor is not null and net_minor is not null and deductions_minor is not null
    and entry_date is not null and payout_account_id is not null
    and net_minor > 0 and deductions_minor = 0 and gross_minor = fees_minor + net_minor))
);
create index provider_settlements_state on provider_settlements (company_id, state, settled_on);
create unique index provider_settlements_request on provider_settlements (company_id, request_key) where request_key is not null;

create table settlement_charges (
  company_id     uuid not null references companies(id),
  settlement_id  uuid not null,
  arrival_id     uuid not null,
  -- The online payment behind it, when a client paid through Axyon. None for one typed in by hand.
  attempt_id     uuid,
  -- Paystack's id for the payment.
  provider_id    text check (provider_id is null or provider_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  amount_minor   bigint not null check (amount_minor > 0),
  fee_minor      bigint not null check (fee_minor >= 0 and fee_minor <= amount_minor),
  added_at       timestamptz not null default now(),
  primary key (company_id, arrival_id),
  foreign key (settlement_id, company_id) references provider_settlements (id, company_id),
  foreign key (arrival_id, company_id) references arrivals (id, company_id),
  foreign key (attempt_id, company_id) references payment_attempts (id, company_id)
);
create index settlement_charges_settlement on settlement_charges (company_id, settlement_id);
create unique index settlement_charges_provider on settlement_charges (company_id, provider_id) where provider_id is not null;

create table payment_disputes (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  provider      text not null default 'paystack' check (provider = 'paystack'),
  provider_id   text not null check (provider_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- Paystack's reference for the payment in question, and the arrival Axyon holds for it, if any.
  reference     text check (reference is null or length(reference) <= 100),
  arrival_id    uuid,
  amount_minor  bigint check (amount_minor is null or amount_minor >= 0),
  currency      text check (currency is null or currency ~ '^[A-Z]{3}$'),
  -- Paystack's own words: awaiting-merchant-feedback, awaiting-bank-feedback, pending, resolved.
  status        text not null check (length(status) between 1 and 60),
  resolution    text check (resolution is null or length(resolution) <= 60),
  due_at        timestamptz,
  opened_at     timestamptz not null,
  resolved_at   timestamptz,
  checked_at    timestamptz not null default now(),
  unique (company_id, provider, provider_id),
  foreign key (arrival_id, company_id) references arrivals (id, company_id)
);
create index payment_disputes_open on payment_disputes (company_id, status);

create table settlement_syncs (
  company_id   uuid primary key references companies(id),
  asked_at     timestamptz not null,
  -- When Paystack last answered everything it was asked. Older than asked_at: it is not answering.
  answered_at  timestamptz
);

-- ----------------------------------------------------------------------------- who may read

/** The people who see payouts and disputes, and anyone whose change has to be checked against them. System work sees its company's. */
create or replace function can_read_payouts() returns boolean
language sql stable as $$
  select app_user_id() is null or app_can('payments', 'view') or app_can('payments', 'create') or app_can('payments', 'edit')
      or app_can('banking', 'view') or app_can('banking', 'edit')
$$;

do $$
declare
  t text;
begin
  foreach t in array array['provider_settlements', 'settlement_charges', 'payment_disputes', 'settlement_syncs'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_isolation on %I using (company_id = app_company_id() and (select can_read_payouts())) with check (company_id = app_company_id())', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
  end loop;
end $$;

grant select, insert on provider_settlements, settlement_charges, payment_disputes, settlement_syncs to axyon_app;
grant update (provider_status, state, held_reason, settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor,
              payout_account_id, journal_entry_id, same_as, checked_at) on provider_settlements to axyon_app;
grant update (reference, arrival_id, amount_minor, currency, status, resolution, due_at, resolved_at, checked_at) on payment_disputes to axyon_app;
grant update (asked_at, answered_at) on settlement_syncs to axyon_app;

-- ------------------------------------------------------------------------------- guards

-- What Paystack reported is written with no person set. A person records a payout by hand, whole, in
-- one transaction, in their own name. Booked and matched are the end: such a row never changes.
create or replace function guard_provider_settlement() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if person is not null and not app_can('banking', 'edit') then
    raise exception 'Your role does not allow recording Paystack payouts' using errcode = '42501';
  end if;
  if (person is null) <> (new.origin = 'provider') or new.created_by is distinct from person then
    raise exception 'A payout is recorded in the name of the person recording it, or by Axyon from what Paystack said' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    -- Its payments are written next, and then it is booked.
    if new.state in ('booked', 'matched') then
      raise exception 'Axyon: a payout is written first and booked once its payments are in' using errcode = '23514';
    end if;
    new.created_at := now();
    new.booked_at := null;
    return new;
  end if;
  if (new.id, new.company_id, new.provider, new.origin, new.provider_id, new.request_key, new.created_by, new.created_at)
     is distinct from (old.id, old.company_id, old.provider, old.origin, old.provider_id, old.request_key, old.created_by, old.created_at) then
    raise exception 'Axyon: a payout keeps its own id and who recorded it' using errcode = '23514';
  end if;
  if old.state in ('booked', 'matched') then
    raise exception 'Axyon: a payout in the books stays as it is' using errcode = '23514';
  end if;
  if new.origin = 'hand' and (old.created_at <> now() or new.state <> 'booked') then
    raise exception 'Axyon: a payout recorded by hand is booked as it is recorded' using errcode = '23514';
  end if;
  new.booked_at := case when new.state = 'booked' then now() end;
  return new;
end $$;

create trigger provider_settlements_guard before insert or update on provider_settlements
  for each row execute function guard_provider_settlement();

-- A payment goes into a payout that is being recorded now, and only as Axyon holds it: confirmed, in
-- the Paystack account, for that amount. The row is held, so it can't be reversed at the same moment.
create or replace function guard_settlement_charge() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  s provider_settlements;
  a arrivals;
  told bigint;
begin
  if is_schema_admin() then
    return new;
  end if;
  if person is not null and not app_can('banking', 'edit') then
    raise exception 'Your role does not allow recording Paystack payouts' using errcode = '42501';
  end if;
  select * into s from provider_settlements where id = new.settlement_id and company_id = new.company_id;
  if s.id is null or s.state in ('booked', 'matched') or (person is null) <> (s.origin = 'provider') or s.created_by is distinct from person then
    raise exception 'Axyon: payments go into a payout while it is being recorded' using errcode = '23514';
  end if;
  select * into a from arrivals where id = new.arrival_id and company_id = new.company_id for share;
  if a.id is null or a.state <> 'confirmed' or a.amount_minor <> new.amount_minor
     or not exists (select 1 from money_accounts m where m.id = a.money_account_id and m.company_id = a.company_id and m.kind = 'paystack') then
    raise exception 'Axyon: a payout holds payments received through Paystack, each for its own amount' using errcode = '23514';
  end if;
  if new.attempt_id is not null and not exists (
       select 1 from arrival_evidence x where x.company_id = new.company_id and x.attempt_id = new.attempt_id
          and (x.arrival_id = a.id or exists (select 1 from arrivals d where d.id = x.arrival_id and d.company_id = x.company_id and d.duplicate_of = a.id))) then
    raise exception 'Axyon: that online payment is not this one' using errcode = '23514';
  end if;
  -- By hand the fee is still Paystack's own figure, kept when the payment was confirmed. Never typed.
  if s.origin = 'hand' then
    select case when p.detail->>'fees' ~ '^[0-9]{1,15}$' then (p.detail->>'fees')::bigint end into told
      from payment_attempts p where p.id = new.attempt_id and p.company_id = new.company_id;
    if told is distinct from new.fee_minor then
      raise exception 'Axyon: the fee on a payment is the one Paystack gave' using errcode = '23514';
    end if;
  end if;
  new.added_at := now();
  return new;
end $$;

create trigger settlement_charges_guard before insert on settlement_charges
  for each row execute function guard_settlement_charge();
create trigger settlement_charges_append_only before update or delete on settlement_charges
  for each row execute function forbid_change();

/** Does this entry say exactly what the payout says: out of Paystack, into its payout account, the fees to 6320, and nothing else? */
create or replace function settlement_entry_fits(s provider_settlements, p_entry uuid) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
declare
  e journal_entries;
  bank text;
  holding text[];
begin
  select * into e from journal_entries where id = p_entry and company_id = s.company_id;
  select m.ledger_account into bank from money_accounts m where m.id = s.payout_account_id and m.company_id = s.company_id and m.kind in ('bank', 'mpesa');
  -- The account the payments were received in: the company's one Paystack account.
  select array_agg(distinct m.ledger_account) into holding
    from settlement_charges c
    join arrivals a on a.id = c.arrival_id and a.company_id = c.company_id
    join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id
   where c.settlement_id = s.id and c.company_id = s.company_id;
  if e.id is null or bank is null or coalesce(cardinality(holding), 0) <> 1
     or e.source_type <> 'settlement' or e.source_id <> s.id::text or e.entry_date <> s.entry_date then
    return false;
  end if;
  return (select coalesce(sum(l.credit_minor) filter (where l.account_code = holding[1]), 0) = s.gross_minor
             and coalesce(sum(l.debit_minor) filter (where l.account_code = bank), 0) = s.net_minor
             and coalesce(sum(l.debit_minor) filter (where l.account_code = '6320'), 0) = s.fees_minor
             and coalesce(sum(l.debit_minor), 0) = s.gross_minor and coalesce(sum(l.credit_minor), 0) = s.gross_minor
            from journal_lines l where l.entry_id = e.id and l.company_id = s.company_id);
end $$;

-- Once everything is written: a booked payout's payments add up to it, and its entry says the same. One
-- that isn't booked holds no payments, and one recorded by hand is always booked.
create or replace function check_settlement_adds_up() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  s provider_settlements;
  n int;
  paid bigint;
  kept bigint;
begin
  select * into s from provider_settlements where id = new.id and company_id = new.company_id;
  if s.id is null then
    return null;
  end if;
  select count(*), coalesce(sum(c.amount_minor), 0), coalesce(sum(c.fee_minor), 0) into n, paid, kept
    from settlement_charges c where c.settlement_id = s.id and c.company_id = s.company_id;
  if s.state <> 'booked' then
    if n > 0 or s.origin = 'hand' then
      raise exception 'Axyon: a payout that is not booked holds no payments' using errcode = '23514';
    end if;
    if s.state = 'matched' and not exists (
         select 1 from provider_settlements h where h.id = s.same_as and h.company_id = s.company_id and h.origin = 'hand' and h.state = 'booked'
            and (h.gross_minor, h.fees_minor, h.net_minor) is not distinct from (s.gross_minor, s.fees_minor, s.net_minor)) then
      raise exception 'Axyon: a payout is matched only to the same payout recorded by hand' using errcode = '23514';
    end if;
    return null;
  end if;
  if n = 0 or paid <> s.gross_minor or kept <> s.fees_minor or not settlement_entry_fits(s, s.journal_entry_id) then
    raise exception 'Axyon: a payout is booked only when its payments, its fees and its entry agree to the cent' using errcode = '23514';
  end if;
  return null;
end $$;

create constraint trigger provider_settlements_add_up after insert or update on provider_settlements
  deferrable initially deferred for each row execute function check_settlement_adds_up();

-- And a payment is never left in a payout that wasn't booked.
create or replace function check_charge_booked() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from provider_settlements s where s.id = new.settlement_id and s.company_id = new.company_id and s.state = 'booked' and s.booked_at = now())
     and not is_schema_admin() then
    raise exception 'Axyon: payments go into a payout as it is booked' using errcode = '23514';
  end if;
  return null;
end $$;

create constraint trigger settlement_charges_booked after insert on settlement_charges
  deferrable initially deferred for each row execute function check_charge_booked();

-- Once Paystack has paid a payment out, it can't be reversed, shrink or grow: the money is in the bank.
-- (Reads the payout with the rights of whoever is changing the payment, who can always see it: can_read_payouts.)
create or replace function guard_settled_arrival() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if exists (select 1 from settlement_charges c where c.arrival_id = old.id and c.company_id = old.company_id) then
    raise exception 'Axyon: Paystack has already paid this payment out' using errcode = 'P0046';
  end if;
  return new;
end $$;

create trigger arrivals_settled before update of amount_minor, state on arrivals
  for each row when (new.amount_minor is distinct from old.amount_minor or new.state is distinct from old.state)
  execute function guard_settled_arrival();

-- Disputes and the record of asking: only ever what Paystack said, so never a person.
create or replace function guard_provider_word() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if app_user_id() is not null and not is_schema_admin() then
    raise exception 'Axyon: only what Paystack says is written here' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger payment_disputes_guard before insert or update on payment_disputes for each row execute function guard_provider_word();
create trigger settlement_syncs_guard before insert or update on settlement_syncs for each row execute function guard_provider_word();

-- ------------------------------------------------------------------ the ledger guard's rule

/**
 * `settlement`: a Paystack payout booked in this transaction, for its own figures. With no person, one
 * Paystack reported; by a person (banking:edit), one they recorded themselves. Called by the ledger
 * guard (0029a) for every such entry; without 0029a, check_settlement_adds_up still holds the payout's side.
 */
create or replace function journal_rule_settlement(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  s provider_settlements;
  me uuid := app_user_id();
begin
  if me is not null and not app_can('banking', 'edit') then
    raise exception 'Your role does not allow recording Paystack payouts' using errcode = '42501';
  end if;
  if e.source_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select * into s from provider_settlements where id = e.source_id::uuid and company_id = e.company_id;
  end if;
  if me is null and (s.id is null or s.origin <> 'provider') then
    raise exception 'Axyon: without a person, only a payout Paystack reported is booked' using errcode = '42501';
  end if;
  if s.id is null or s.journal_entry_id is distinct from e.id or s.state <> 'booked' or s.booked_at is distinct from now()
     or e.approved_by is not null or not settlement_entry_fits(s, e.id)
     or (me is not null and (s.origin <> 'hand' or s.created_by is distinct from me or e.prepared_by is distinct from me)) then
    raise exception 'Axyon: a payout entry records a payout booked now, for its own figures' using errcode = '23514';
  end if;
end $$;

-- ----------------------------------------------------------------- what is due, for the worker

create policy settlement_scan on payment_settings for select to current_user
  using (current_setting('app.worker_scan', true) = 'settlements');
create policy settlement_scan on settlement_syncs for select to current_user
  using (current_setting('app.worker_scan', true) = 'settlements');

/**
 * Companies to ask Paystack about: those with live Paystack keys (switched on or not: money already
 * paid still has to be paid out), not asked in the last 50 minutes, longest waiting first. Ids only.
 */
create or replace function due_settlement_syncs(p_now timestamptz, p_limit int) returns table (company_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_limit not between 1 and 1000 then
    raise exception 'Axyon: limits out of range' using errcode = '22023';
  end if;
  perform set_config('app.worker_scan', 'settlements', true);
  return query
    select p.company_id from payment_settings p left join settlement_syncs y on y.company_id = p.company_id
     where p.paystack_secret_live and p.paystack_secret_sealed is not null
       and (y.asked_at is null or y.asked_at <= p_now - interval '50 minutes')
     order by y.asked_at nulls first, p.company_id
     limit p_limit;
  perform set_config('app.worker_scan', '', true);
end $$;

revoke all on function due_settlement_syncs(timestamptz, int) from public;
grant execute on function due_settlement_syncs(timestamptz, int) to axyon_worker;

commit;
