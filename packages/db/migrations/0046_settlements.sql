-- 0046: Paystack's payouts (part G2-04 of "Axyon Gate 2 design", sections 6.5, 7.2 P5 and P7, 7.4;
-- waves 2 and 3 design, 3.3). docs/DECISIONS.md, "G2-04 Paystack fees, payouts and settlements".
--
-- A client's online payment is posted to the Paystack clearing account (1025). Some days later
-- Paystack pays a batch of them out, less its fees. This records that payout from Paystack's own figures:
--   * provider_settlements: one row for each payout Paystack reports, or that a person recorded by
--     hand while Paystack could not be asked. Booked once, as one entry (source `settlement`): Dr the
--     account Paystack pays into, Dr 6320 the fees, Cr 1025 what the clients paid. Nothing is
--     booked unless every payment in it is one Axyon holds and the figures agree to the cent; it
--     waits instead, with the reason. One recorded by hand is booked only when a second person
--     approves it, and is matched to Paystack's own only when the number, the figures, the day and the
--     account are all the same.
--   * paystack_figures: what Paystack said about each payment when it confirmed it, its fee above all.
--     Written once, with no person set, and never changed: payment_attempts.detail, where the fee used
--     to be read, could be rewritten by anyone in the company (review of pull request 73, H1).
--   * payout_decisions: what a person decided about a payout that waits for one. Paystack's own row
--     stays as Paystack gave it.
--   * settlement_charges: which payments each payout holds, with Paystack's fee on each. A payment is in
--     one payout and never leaves it, so it is never paid out twice. The online attempt behind it
--     is named here (design 11.2 put a column on payment_attempts; see the decision).
--   * payment_disputes: payments a client's bank is questioning, as Paystack last told Axyon. A notice
--     only: nothing is posted for a dispute.
--   * settlement_syncs: when each company's Paystack was last asked, so companies take turns.
--   * payment_settings.paystack_payout_account: which money account Paystack pays into. The owner's.
--   * due_settlement_syncs: which companies to ask Paystack about. Ids only, for axyon_worker.
--   * journal_rule_settlement: the rule for `settlement` entries that the ledger guard (0029a) calls.
--
-- System work (no person set) books what Paystack reported. A person records a payout by hand with
-- payouts:create, in their own name, and someone else approves it with banking:approve. Only the
-- schema's owner is exempt from the guards.
-- Forward-safe: new tables, a new empty column, new triggers. No temporary tables.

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

/** Today in Kenya. */
create or replace function payouts_today() returns date
language sql stable as $$
  select ((now() at time zone 'UTC') + interval '3 hours')::date
$$;

-- ------------------------------------------------------------------------------ tables

create table paystack_figures (
  attempt_id    uuid primary key,
  company_id    uuid not null references companies(id),
  -- Paystack's id for the payment.
  provider_id   text check (provider_id is null or provider_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  amount_minor  bigint not null check (amount_minor > 0),
  -- Its fee. None when Paystack didn't give one that can be read.
  fee_minor     bigint check (fee_minor is null or (fee_minor >= 0 and fee_minor <= amount_minor)),
  told_at       timestamptz not null default now(),
  foreign key (attempt_id, company_id) references payment_attempts (id, company_id)
);
create index paystack_figures_company on paystack_figures (company_id);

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
  -- By hand: waiting for a second person, then booked or declined (turned down, or taken back).
  state              text not null check (state in ('pending', 'held', 'booked', 'failed', 'matched', 'waiting', 'declined')),
  held_reason        text check (held_reason is null or held_reason in
                       ('hand_differs', 'unknown_charge', 'charge_waiting', 'charge_differs', 'charge_settled', 'deduction', 'figures', 'currency', 'too_many', 'no_payout_account', 'not_posted')),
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
  -- hand_differs: the payout recorded by hand that this one is like, and what is not the same.
  compared_with      uuid,
  differs            text[] check (differs is null or (cardinality(differs) > 0 and differs <@ array['reference', 'amount', 'date', 'account', 'payments', 'status'])),
  -- By hand: Paystack's number for the payout as the person typed it, and the payments they say it holds.
  reference          text check (reference is null or reference ~ '^[A-Za-z0-9_-]{1,64}$'),
  payments           uuid[],
  request_key        uuid,
  created_by         uuid references users(id),
  -- By hand: who approved it, turned it down or took it back. Nobody when Paystack reported it first.
  decided_by         uuid references users(id),
  decided_at         timestamptz,
  decision_note      text check (decision_note is null or length(decision_note) between 1 and 300),
  -- The registered owner approved their own, because nobody else could.
  sole_signer        boolean not null default false,
  created_at         timestamptz not null default now(),
  booked_at          timestamptz,
  checked_at         timestamptz not null default now(),
  unique (id, company_id),
  unique (company_id, provider, provider_id),
  foreign key (payout_account_id, company_id) references money_accounts (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  foreign key (same_as, company_id) references provider_settlements (id, company_id),
  foreign key (compared_with, company_id) references provider_settlements (id, company_id),
  constraint provider_settlements_origin check (
    (origin = 'provider' and state not in ('waiting', 'declined') and provider_id is not null and created_by is null and request_key is null
      and reference is null and payments is null and decided_by is null and decided_at is null and decision_note is null and not sole_signer)
    or (origin = 'hand' and state in ('waiting', 'booked', 'declined') and provider_id is null and created_by is not null and request_key is not null
      and reference is not null and payments is not null and cardinality(payments) between 1 and 2000
      and (state = 'waiting') = (decided_at is null) and (state <> 'booked' or decided_by is not null)
      -- Nobody approves their own, except the owner marked as the only person who could.
      and sole_signer = (state = 'booked' and decided_by is not distinct from created_by))),
  constraint provider_settlements_differs check ((held_reason is not distinct from 'hand_differs') = (differs is not null) and (differs is null) = (compared_with is null)),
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
-- One of Paystack's is one of a person's, and the other way round; a number is recorded by hand once.
create unique index provider_settlements_same_as on provider_settlements (company_id, same_as) where same_as is not null;
create unique index provider_settlements_reference on provider_settlements (company_id, reference) where state in ('waiting', 'booked') and reference is not null;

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
create unique index settlement_charges_attempt on settlement_charges (company_id, attempt_id) where attempt_id is not null;

-- What a person decided about a payout that waits for one, once, with a note.
--   same: Paystack's payout is the one recorded by hand, though its number, day or account differs.
--   closed: Axyon will never book it, or it needs nothing more.
--   looked_into: the owner has looked for a payout recorded by hand that Paystack never showed.
create table payout_decisions (
  company_id     uuid not null references companies(id),
  settlement_id  uuid not null,
  kind           text not null check (kind in ('same', 'closed', 'looked_into')),
  -- same: the payout recorded by hand.
  hand_id        uuid,
  note           text not null check (length(btrim(note)) >= 3 and length(note) <= 300),
  decided_by     uuid not null references users(id),
  sole_signer    boolean not null default false,
  decided_at     timestamptz not null default now(),
  primary key (company_id, settlement_id),
  foreign key (settlement_id, company_id) references provider_settlements (id, company_id),
  foreign key (hand_id, company_id) references provider_settlements (id, company_id),
  check ((kind = 'same') = (hand_id is not null))
);
create unique index payout_decisions_hand on payout_decisions (company_id, hand_id) where hand_id is not null;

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
      or app_can('banking', 'view') or app_can('payouts', 'create') or app_can('banking', 'approve')
$$;

do $$
declare
  t text;
begin
  foreach t in array array['paystack_figures', 'provider_settlements', 'settlement_charges', 'payout_decisions', 'payment_disputes', 'settlement_syncs'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_isolation on %I using (company_id = app_company_id() and (select can_read_payouts())) with check (company_id = app_company_id())', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
  end loop;
end $$;

grant select, insert on paystack_figures, provider_settlements, settlement_charges, payout_decisions, payment_disputes, settlement_syncs to axyon_app;
grant update (provider_status, state, held_reason, settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor, payout_account_id,
              journal_entry_id, same_as, compared_with, differs, decided_by, decided_at, decision_note, sole_signer, checked_at) on provider_settlements to axyon_app;
grant update (reference, arrival_id, amount_minor, currency, status, resolution, due_at, resolved_at, checked_at) on payment_disputes to axyon_app;
grant update (asked_at, answered_at) on settlement_syncs to axyon_app;

-- ------------------------------------------------------------------------------- guards

-- What Paystack said about a payment it confirmed. Written as the payment is recorded, with no person
-- set, for the payment's own amount; then it never changes.
create or replace function guard_paystack_figures() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if app_user_id() is not null then
    raise exception 'Axyon: only what Paystack says is written here' using errcode = '42501';
  end if;
  if not exists (select 1 from payment_attempts p where p.id = new.attempt_id and p.company_id = new.company_id and p.provider = 'paystack'
                    and p.status = 'succeeded' and p.updated_at = now() and p.amount_minor = new.amount_minor) then
    raise exception 'Axyon: Paystack''s figures are kept as it confirms a payment' using errcode = '23514';
  end if;
  new.told_at := now();
  return new;
end $$;

create trigger paystack_figures_guard before insert on paystack_figures
  for each row execute function guard_paystack_figures();

-- An online payment is started, followed and confirmed by Axyon with no person set. The one thing a
-- person does is deal with a payment held for review, once. A payment that succeeded stays as it was:
-- its state, its receipt, and for Paystack everything it said. (The inbox, G2-05, adds a guard of its
-- own with the same rule for people; both hold.)
create or replace function guard_attempt_figures() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if person is not null then
      raise exception 'Axyon: an online payment is started by the client paying it' using errcode = '42501';
    end if;
    if new.status not in ('created', 'pending') or new.receipt_id is not null then
      raise exception 'Axyon: an online payment starts open' using errcode = '23514';
    end if;
    return new;
  end if;
  if person is not null and not (old.status = 'needs_review' and new.status in ('resolved', 'dismissed') and app_can('payments', 'create')
       and (new.checkout_id, new.provider_reference, new.queries, new.last_query_at) is not distinct from (old.checkout_id, old.provider_reference, old.queries, old.last_query_at)
       and not exists (select 1 from jsonb_each(old.detail) o where new.detail->o.key is distinct from o.value)
       and not exists (select 1 from jsonb_object_keys(new.detail) k where k in ('fees', 'paystackId') and not old.detail ? k)) then
    raise exception 'Axyon: only the provider''s word changes an online payment' using errcode = '42501';
  end if;
  if old.status = 'succeeded' and ((new.status, new.receipt_id) is distinct from (old.status, old.receipt_id)
       or (old.provider = 'paystack' and (new.detail, new.provider_reference, new.checkout_id) is distinct from (old.detail, old.provider_reference, old.checkout_id))) then
    raise exception 'Axyon: a payment the provider confirmed stays as it was' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger payment_attempts_figures before insert or update on payment_attempts
  for each row execute function guard_attempt_figures();

/** What Paystack said about the payment behind an arrival: its own, or that of the same payment reported twice and set aside. All null when Paystack never confirmed one. */
create or replace function paystack_told(p_company uuid, p_arrival uuid) returns paystack_figures
language sql stable set search_path = public, pg_temp as $$
  select f.*
    from arrival_evidence x
    join arrivals o on o.id = x.arrival_id and o.company_id = x.company_id
    join arrivals a on a.id = p_arrival and a.company_id = x.company_id
    join paystack_figures f on f.attempt_id = x.attempt_id and f.company_id = x.company_id
   where x.company_id = p_company and x.kind = 'provider' and (o.id = p_arrival or o.duplicate_of = p_arrival) and f.amount_minor = a.amount_minor
   order by (o.id = p_arrival) desc, x.added_at, x.id limit 1
$$;

/** Anyone else, active in this company and not an AI agent, who may approve a payout. The test app_other_order_approvers() makes for purchase orders. */
create or replace function app_other_payout_approvers() returns integer
language sql stable as $$
  select count(distinct m.user_id)::int
    from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id and rp.scope = 'all'
    join users u on u.id = m.user_id
   where m.company_id = app_company_id() and m.status = 'active' and m.user_id <> app_user_id() and not u.is_agent
     and rp.module = 'banking' and rp.action in ('approve', 'admin')
$$;

/**
 * A payout recorded by hand, as it is recorded and again as it is approved: payments Axyon holds that
 * are in no other payout, their amounts and Paystack's own fees to the cent, a day not ahead of today
 * nor before the payments, and an account of the company's that is in use.
 */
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
   where a.company_id = s.company_id and a.id = any (s.payments) and a.state = 'confirmed' and t.fee_minor is not null
     and not exists (select 1 from settlement_charges c where c.arrival_id = a.id and c.company_id = a.company_id and c.settlement_id <> s.id);
  if n <> cardinality(s.payments) or paid is distinct from s.gross_minor or kept is distinct from s.fees_minor
     or s.deductions_minor is distinct from 0 or s.net_minor is distinct from paid - kept or s.net_minor <= 0 then
    raise exception 'Axyon: a payout recorded by hand holds payments Paystack still has, for their amounts less Paystack''s own fees' using errcode = '23514';
  end if;
  if s.settled_on > payouts_today() or s.settled_on < newest or s.entry_date is distinct from s.settled_on then
    raise exception 'Axyon: a payout is dated from its newest payment to today' using errcode = '23514';
  end if;
end $$;

-- What Paystack reported is written with no person set. A person records a payout by hand, whole, in
-- their own name, and nothing about it changes after that: to change one, take it back and record it
-- again, in the name of whoever does. It is booked when someone else approves it. The registered owner
-- approves their own only while no other active person could, with a note, and it is marked so.
-- Booked and matched are the end; only Paystack's word for a payout it reported is still kept up to date.
create or replace function guard_provider_settlement() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  still provider_settlements;
  newest date;
begin
  if is_schema_admin() then
    return new;
  end if;
  if (person is null and new.origin = 'hand' and tg_op = 'INSERT') or (person is not null and new.origin = 'provider') then
    raise exception 'A payout is recorded in the name of the person recording it, or by Axyon from what Paystack said' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    new.created_at := now();
    new.booked_at := null;
    if new.origin = 'provider' then
      -- Its payments are written next, and then it is booked.
      if new.state in ('booked', 'matched') then
        raise exception 'Axyon: a payout is written first and booked once its payments are in' using errcode = '23514';
      end if;
      return new;
    end if;
    if not app_can('payouts', 'create') then
      raise exception 'Your role does not allow recording Paystack payouts' using errcode = '42501';
    end if;
    if new.created_by is distinct from person then
      raise exception 'A payout is recorded in the name of the person recording it, or by Axyon from what Paystack said' using errcode = '42501';
    end if;
    if new.state <> 'waiting' or new.provider_status is not null then
      raise exception 'Axyon: a payout recorded by hand waits for a second person' using errcode = '42501';
    end if;
    if exists (select 1 from provider_settlements r where r.company_id = new.company_id and r.provider_id = new.reference and r.state in ('booked', 'matched')) then
      raise exception 'Axyon: Paystack has already reported that payout' using errcode = '23514';
    end if;
    perform assert_hand_payout(new);
    return new;
  end if;

  if (new.id, new.company_id, new.provider, new.origin, new.provider_id, new.reference, new.payments, new.request_key, new.created_by, new.created_at)
     is distinct from (old.id, old.company_id, old.provider, old.origin, old.provider_id, old.reference, old.payments, old.request_key, old.created_by, old.created_at) then
    raise exception 'Axyon: a payout keeps its own id and who recorded it' using errcode = '23514';
  end if;

  if old.origin = 'hand' then
    -- One decision, and nothing else about it.
    still := old;
    still.state := new.state;
    still.journal_entry_id := new.journal_entry_id;
    still.decided_by := new.decided_by;
    still.decided_at := new.decided_at;
    still.decision_note := new.decision_note;
    still.sole_signer := new.sole_signer;
    still.booked_at := new.booked_at;
    if old.state <> 'waiting' or new.state not in ('booked', 'declined') or new is distinct from still then
      raise exception 'Axyon: a payout recorded by hand stays as it was recorded' using errcode = '23514';
    end if;
    if new.decided_by is distinct from person then
      raise exception 'A payout is decided in the name of the person deciding' using errcode = '42501';
    end if;
    new.decided_at := now();
    if new.state = 'declined' then
      new.sole_signer := false;
      if person is null then
        -- Paystack reported it first, and Axyon booked that.
        if not exists (select 1 from settlement_charges c where c.company_id = new.company_id and c.arrival_id = any (new.payments)) then
          raise exception 'A payout waiting for a second person is decided by one' using errcode = '42501';
        end if;
      elsif not (app_can('banking', 'approve') or (person = new.created_by and app_can('payouts', 'create'))) then
        raise exception 'Your role does not allow approving Paystack payouts' using errcode = '42501';
      end if;
      return new;
    end if;
    if person is null or not app_can('banking', 'approve') then
      raise exception 'Your role does not allow approving Paystack payouts' using errcode = '42501';
    end if;
    if not ((person <> new.created_by and not new.sole_signer)
            or (person = new.created_by and new.sole_signer and app_is_company_owner() and app_other_payout_approvers() = 0
                and length(btrim(coalesce(new.decision_note, ''))) >= 3)) then
      raise exception 'Someone else, allowed to approve payouts, approves a payout recorded by hand' using errcode = '42501';
    end if;
    perform assert_hand_payout(new);
    new.booked_at := now();
    return new;
  end if;

  -- In the books, or decided by a person: only what Paystack says of it now.
  if old.state in ('booked', 'matched') or exists (select 1 from payout_decisions d where d.settlement_id = old.id and d.company_id = old.company_id) then
    still := old;
    still.provider_status := new.provider_status;
    still.checked_at := new.checked_at;
    if new is distinct from still then
      raise exception 'Axyon: a payout in the books stays as it is' using errcode = '23514';
    end if;
    return new;
  end if;
  new.booked_at := null;
  if new.state = 'booked' then
    -- Into the account the owner chose, in use; on a day not ahead of today nor before it or its payments.
    perform 1 from payment_settings p join money_accounts m on m.id = p.paystack_payout_account and m.company_id = p.company_id
      where p.company_id = new.company_id and m.id = new.payout_account_id and m.archived_at is null for share of m;
    if not found then
      raise exception 'Axyon: a payout Paystack reported goes into the account the owner chose' using errcode = '23514';
    end if;
    select max(a.arrived_on) into newest from settlement_charges c join arrivals a on a.id = c.arrival_id and a.company_id = c.company_id
     where c.settlement_id = new.id and c.company_id = new.company_id;
    if new.provider_status is distinct from 'success' or new.entry_date > payouts_today() or new.entry_date < new.settled_on or new.entry_date < newest then
      raise exception 'Axyon: a payout is dated from its newest payment to today' using errcode = '23514';
    end if;
    new.booked_at := now();
  end if;
  return new;
end $$;

-- A person's word on a payout that waits for one.
create or replace function guard_payout_decision() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  s provider_settlements;
  h provider_settlements;
  seen boolean;
begin
  if is_schema_admin() then
    return new;
  end if;
  if person is null or new.decided_by is distinct from person or not app_can('banking', 'approve') then
    raise exception 'Your role does not allow deciding about Paystack payouts' using errcode = '42501';
  end if;
  new.decided_at := now();
  select * into s from provider_settlements where id = new.settlement_id and company_id = new.company_id for share;
  if new.kind = 'looked_into' then
    h := s;
  else
    select * into h from provider_settlements where id = s.compared_with and company_id = s.company_id;
  end if;
  seen := h.id is not null and (exists (select 1 from provider_settlements r where r.same_as = h.id and r.company_id = h.company_id)
                                or exists (select 1 from payout_decisions d where d.hand_id = h.id and d.company_id = h.company_id));
  if new.kind = 'looked_into' then
    if not app_is_company_owner() then
      raise exception 'Only the company''s owner says a payout Paystack never showed was looked into' using errcode = '42501';
    end if;
    if s.id is null or s.origin <> 'hand' or s.state <> 'booked' or seen then
      raise exception 'Axyon: that payout is not waiting to be seen at Paystack' using errcode = '23514';
    end if;
    new.sole_signer := false;
    return new;
  end if;
  if s.id is null or s.origin <> 'provider' or not (s.state = 'held' or (new.kind = 'closed' and s.state in ('booked', 'matched') and s.provider_status <> 'success')) then
    raise exception 'Axyon: that payout is not waiting for a person' using errcode = '23514';
  end if;
  if new.kind = 'same' then
    if s.held_reason <> 'hand_differs' or not s.differs <@ array['reference', 'date', 'account'] or seen or h.state <> 'booked'
       or (s.gross_minor, s.fees_minor, s.net_minor) is distinct from (h.gross_minor, h.fees_minor, h.net_minor) then
      raise exception 'Axyon: only a payout with the same payments and figures can be the same payout' using errcode = '23514';
    end if;
    new.hand_id := h.id;
  end if;
  -- Never whoever recorded the payout it is compared with, but for the owner when nobody else could.
  if new.sole_signer <> (h.created_by is not distinct from person)
     or (new.sole_signer and not (app_is_company_owner() and app_other_payout_approvers() = 0)) then
    raise exception 'Someone else decides about a payout this person recorded' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger payout_decisions_guard before insert on payout_decisions
  for each row execute function guard_payout_decision();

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
  if a.id is null or a.state <> 'confirmed' or a.amount_minor <> new.amount_minor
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
-- that isn't booked holds no payments.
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
    if n > 0 then
      raise exception 'Axyon: a payout that is not booked holds no payments' using errcode = '23514';
    end if;
    if s.state = 'matched' and old.state <> 'matched' and not exists (
         select 1 from provider_settlements h where h.id = s.same_as and h.company_id = s.company_id and h.origin = 'hand' and h.state = 'booked'
            and h.reference = s.provider_id and h.settled_on = s.settled_on and s.provider_status = 'success' and s.deductions_minor = 0
            and (h.gross_minor, h.fees_minor, h.net_minor) = (s.gross_minor, s.fees_minor, s.net_minor)
            and h.payout_account_id = (select p.paystack_payout_account from payment_settings p where p.company_id = s.company_id)
            and not exists (select 1 from payout_decisions d where d.hand_id = h.id and d.company_id = h.company_id)) then
      raise exception 'Axyon: a payout is matched only to the same payout recorded by hand: its number, figures, day and account' using errcode = '23514';
    end if;
    return null;
  end if;
  if n = 0 or (s.origin = 'hand' and n <> cardinality(s.payments)) or paid <> s.gross_minor or kept <> s.fees_minor or not settlement_entry_fits(s, s.journal_entry_id) then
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

create trigger paystack_figures_append_only before update or delete on paystack_figures
  for each row execute function forbid_change();
create trigger payout_decisions_append_only before update or delete on payout_decisions
  for each row execute function forbid_change();
create trigger payment_disputes_guard before insert or update on payment_disputes for each row execute function guard_provider_word();
create trigger settlement_syncs_guard before insert or update on settlement_syncs for each row execute function guard_provider_word();

-- ------------------------------------------------------------------ the ledger guard's rule

/**
 * `settlement`: a Paystack payout booked in this transaction, for its own figures. With no person, one
 * Paystack reported; by a person (banking:approve), one recorded by hand that they approve now, the
 * entry prepared by whoever recorded it. Called by the ledger guard (0029a) for every such entry.
 */
create or replace function journal_rule_settlement(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  s provider_settlements;
  me uuid := app_user_id();
begin
  if me is not null and not app_can('banking', 'approve') then
    raise exception 'Your role does not allow approving Paystack payouts' using errcode = '42501';
  end if;
  select * into s from provider_settlements where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if me is null and (s.id is null or s.origin <> 'provider') then
    raise exception 'Axyon: without a person, only a payout Paystack reported is booked' using errcode = '42501';
  end if;
  if s.id is null or s.journal_entry_id is distinct from e.id or s.state <> 'booked' or s.booked_at is distinct from now()
     or not settlement_entry_fits(s, e.id)
     or (me is null and e.approved_by is not null)
     or (me is not null and (s.origin <> 'hand' or s.decided_by is distinct from me or e.prepared_by is distinct from s.created_by
                             or e.approved_by is distinct from (case when s.sole_signer then null else me end))) then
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

-- ------------------------------------------------- who starts with recording payouts
--
-- An action of its own, because `banking:edit` comes with sight of bank statement lines (0044a) and this work
-- needs none. Owner holds every action of every area. Every other role, a standard one or a company's own, is
-- given it if it could do this work under the older grants (banking:edit with payments:view), and nothing more.
-- Insert only. FORCE is lifted only inside this transaction, as 0044a does, with no temporary table.
do $$
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;
  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, 'payouts', g.action
    from roles r
   cross join (values ('view'), ('create'), ('edit'), ('approve'), ('export'), ('delete'), ('admin')) as g(action)
   where ((r.is_system and r.name = 'Owner')
          or (g.action = 'create'
              and exists (select 1 from role_permissions p where p.role_id = r.id and p.module = 'banking' and p.action in ('edit', 'admin') and p.scope = 'all')
              and exists (select 1 from role_permissions p where p.role_id = r.id and p.module = 'payments' and p.action in ('view', 'admin') and p.scope = 'all')))
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = 'payouts' and p.action = g.action);
  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
