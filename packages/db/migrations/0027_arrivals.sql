-- 0027: Gate 2 foundation. Arrivals (G2-01) and the background worker (G2-02), as designed in
-- "Axyon Gate 2 design" (Fable, 10 Dec 2026), sections 2, 9.3 to 9.6 and 11.2, checked against main
-- at 6aec9fc (Money in from Gate 1 is merged, so receipts already carry reversals and one-time keys).
--
-- Arrivals (G2-01). Money gets its own record, apart from what it paid:
--   * money_accounts: where the company holds money (a bank account, the M-Pesa paybill or till,
--     Paystack, Wise), each on one ledger account. The company's owner alone adds or changes them,
--     here as in the API. Every company gets one for 1010, 1020, 1025 and 1035.
--   * arrivals: one real movement of money in. Receipts (one per invoice paid) and client credits
--     now hang under one, so one transfer that pays several invoices is one arrival.
--   * arrival_refs: every identifier known for an arrival (the M-Pesa code, our AXP reference,
--     Paystack's id, a bank reference), cleaned (capitals and digits), unique per company within a
--     scope: 'mpesa' (an M-Pesa code is unique across Safaricom), 'paystack', 'wise', and
--     'bank:<money account>' (a bank reference is unique only within one bank). This is what stops
--     one payment being counted twice, across channels (findings F2 and F3). A hand-typed payment
--     that is reversed frees its references, so the corrected one can be recorded.
--   * arrival_evidence: what tells Axyon the money arrived (a person typed it; the provider
--     confirmed it). arrival_allocations: what it was for, one row per journal entry part.
--   * Active allocations always add up to the arrival's amount when it is confirmed or parked, and
--     to nothing otherwise (checked when the transaction commits).
--   * The old unique index on receipts' references gives way to arrival_refs, and stays as a plain
--     index. client_credits may now have no invoice (money before any invoice, later parts), must
--     name the client from now on, and accept Wise.
--   * Every existing receipt and credit gets its arrival, references, evidence and allocation, here,
--     with a count check that stops the migration if any is left without one. Nothing is posted:
--     the books do not change.
--   * Accounts 2030 (money received, not yet identified) and 4590 (other income) for every company;
--     new journal sources for later parts; 'arrival' events; the banking permission's starting
--     grants; TRUNCATE refused on the new append-only tables and on payment_events.
--
-- The background worker (G2-02):
--   * axyon_worker: a database role that can read no table. It may only call narrow functions:
--     claim a job (one runner at a time, with a lease), finish it (an audit row per run), and ask
--     what is due: which open payment attempts need a check (company and attempt ids, nothing else),
--     and which companies have a repeating invoice date come (0019's function, moved to this role).
--     The work itself then runs company by company as axyon_app, under row-level security. The one
--     thing this role writes for a company is what KRA returned for an eTIMS submission (0026's
--     etims_record_sent, granted below): a row is marked sent by the sender and by nobody's own SQL.
--   * worker_jobs: one row per job, with its next run, its lease and its last error (never a secret).
--     worker_runs: one row per run, kept.
--
-- Forward-safe: new tables, nullable columns, widened checks, and a unique index made plain. The one
-- step older code would trip on is the check that every new receipt names its arrival (code from
-- before this migration writes none); the pull request carries the rollback.
--
-- axyon_worker is made by deploy/postgres/bootstrap.sql. The migration owner may not create roles in
-- production, so on a database made before this migration, run bootstrap.sql again first.

begin;

-- ------------------------------------------------------------------- the worker's role

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'axyon_worker') then
    begin
      create role axyon_worker nologin;
    exception when insufficient_privilege then
      raise exception 'Role axyon_worker does not exist, and the migration owner may not create it. Run deploy/postgres/bootstrap.sql again (it adds axyon_worker), then migrate.'
        using errcode = '42501';
    end;
  end if;
end $$;

grant usage on schema public to axyon_worker;

-- ---------------------------------------------------------------- composite keys

-- So every link below can carry the company too, and never point into another company.
alter table payment_attempts add constraint payment_attempts_id_company unique (id, company_id);
alter table payment_events add constraint payment_events_id_company unique (id, company_id);
alter table client_credits add constraint client_credits_id_company unique (id, company_id);

-- ---------------------------------------------------------------- money accounts

create table money_accounts (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  kind            text not null check (kind in ('bank', 'mpesa', 'paystack', 'wise')),
  name            text not null check (length(btrim(name)) between 1 and 80),
  ledger_account  text not null,
  -- KES only until multi-currency (design 8.5).
  currency        char(3) not null default 'KES' check (currency = 'KES'),
  -- The last four digits of the account number, never the whole number.
  last_four       text check (last_four is null or last_four ~ '^[0-9]{4}$'),
  -- Words a statement line carries when money moves from this account (design 5.6, step 2).
  hint_words      text[] not null default '{}' check (cardinality(hint_words) <= 10),
  opening_date    date,
  archived_at     timestamptz,
  created_by      uuid references users(id),
  created_at      timestamptz not null default now(),
  updated_by      uuid references users(id),
  updated_at      timestamptz not null default now(),
  unique (id, company_id),
  unique (company_id, ledger_account),
  foreign key (company_id, ledger_account) references accounts (company_id, code)
);

-- The company's owner alone adds or changes a money account; nobody changes what kind it is or which
-- ledger account it posts to (history is posted there). The provisioner, creating a company, adds
-- the four standard ones and nothing else. Migrations pass.
create or replace function guard_money_account() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  w text;
begin
  if is_schema_admin() then
    return coalesce(new, old);
  end if;
  if tg_op = 'DELETE' then
    raise exception 'Axyon: a money account is archived, never removed' using errcode = 'P0027';
  end if;
  foreach w in array new.hint_words loop
    if w !~ '^[A-Z0-9][A-Z0-9 -]{1,39}$' then
      raise exception 'Axyon: hint words are 2 to 40 capitals, digits, spaces or dashes' using errcode = 'P0027';
    end if;
  end loop;
  if tg_op = 'INSERT' and current_user = 'axyon_provisioner' and new.ledger_account in ('1010', '1020', '1025', '1035') then
    return new;
  end if;
  if not app_is_company_owner() then
    raise exception 'Only the company owner adds or changes money accounts' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' and new.created_by is distinct from app_user_id() then
    raise exception 'A money account is added in the name of the person adding it' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    if new.kind is distinct from old.kind or new.ledger_account is distinct from old.ledger_account or new.currency is distinct from old.currency
       or new.created_by is distinct from old.created_by or new.created_at is distinct from old.created_at then
      raise exception 'Axyon: a money account keeps its kind and its ledger account' using errcode = 'P0027';
    end if;
    if new.updated_by is distinct from app_user_id() then
      raise exception 'A money account is changed in the name of the person changing it' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

create trigger money_accounts_owner before insert or update or delete on money_accounts
  for each row execute function guard_money_account();

-- ---------------------------------------------------------------------- arrivals

create table arrivals (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references companies(id),
  money_account_id      uuid not null,
  amount_minor          bigint not null check (amount_minor > 0),
  arrived_on            date not null,
  state                 text not null check (state in ('to_confirm', 'awaiting_approval', 'confirmed', 'parked', 'set_aside', 'reversed')),
  origin                text not null check (origin in ('hand', 'paste', 'paystack', 'mpesa', 'statement', 'wise')),
  payer_text            text check (payer_text is null or length(payer_text) <= 200),
  note_text             text check (note_text is null or length(note_text) <= 500),
  client_id             uuid,
  -- Foreign money (Wise, design 8.5): empty until decision D2 and part G2-17.
  foreign_currency      char(3),
  foreign_amount_minor  bigint,
  rate                  numeric,
  rate_source           text,
  prepared_by           uuid references users(id),
  confirmed_by          uuid references users(id),
  confirmed_at          timestamptz,
  approved_by           uuid references users(id),
  set_aside_reason      text check (set_aside_reason is null or set_aside_reason in ('duplicate_of', 'test_payment', 'provider_says_not_paid', 'before_opening_date')),
  duplicate_of          uuid,
  reversed_by           uuid references users(id),
  reversed_at           timestamptz,
  request_key           uuid,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (id, company_id),
  foreign key (money_account_id, company_id) references money_accounts (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (duplicate_of, company_id) references arrivals (id, company_id),
  constraint arrivals_foreign_later check (foreign_currency is null and foreign_amount_minor is null and rate is null and rate_source is null),
  constraint arrivals_duplicate_named check ((duplicate_of is not null) = (set_aside_reason is not distinct from 'duplicate_of')),
  constraint arrivals_two_people check (approved_by is null or prepared_by is null or approved_by <> prepared_by),
  constraint arrivals_reversal_complete check ((reversed_at is null) = (reversed_by is null) and (state = 'reversed') = (reversed_at is not null))
);
create unique index arrivals_request_key on arrivals (company_id, request_key) where request_key is not null;
create index arrivals_state on arrivals (company_id, state, arrived_on);
create index arrivals_client on arrivals (company_id, client_id) where client_id is not null;

create table arrival_refs (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  arrival_id   uuid not null,
  scope        text not null check (scope in ('mpesa', 'paystack', 'wise') or scope ~ '^bank:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  -- Stored cleaned: capitals and digits only, so "FT 123-456" and "ft123456" are one reference.
  reference    text not null check (reference ~ '^[A-Z0-9]{1,100}$'),
  kind         text not null check (kind in ('typed', 'axyon', 'provider_id', 'mpesa_code', 'checkout_id', 'statement')),
  added_by     uuid references users(id),
  added_at     timestamptz not null default now(),
  released_at  timestamptz,
  released_by  uuid references users(id),
  foreign key (arrival_id, company_id) references arrivals (id, company_id)
);
create unique index arrival_refs_unique on arrival_refs (company_id, scope, reference) where released_at is null;
create index arrival_refs_arrival on arrival_refs (company_id, arrival_id);

create table arrival_evidence (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  arrival_id  uuid not null,
  -- What told Axyon, and how far it can be trusted (design 2.3): 1 the provider confirmed it to
  -- Axyon directly, 2 a statement line, 3 a signed webhook, 4 a person typed or pasted it.
  kind        text not null check (kind in ('provider', 'statement', 'webhook', 'typed', 'pasted')),
  rank        smallint not null check (rank between 1 and 4),
  attempt_id  uuid,
  event_id    bigint,
  added_by    uuid references users(id),
  added_at    timestamptz not null default now(),
  foreign key (arrival_id, company_id) references arrivals (id, company_id),
  foreign key (attempt_id, company_id) references payment_attempts (id, company_id),
  foreign key (event_id, company_id) references payment_events (id, company_id),
  check (kind <> 'provider' or (rank = 1 and attempt_id is not null)),
  check (kind not in ('typed', 'pasted') or (rank = 4 and added_by is not null))
);
create index arrival_evidence_arrival on arrival_evidence (company_id, arrival_id);
create index arrival_evidence_attempt on arrival_evidence (company_id, attempt_id) where attempt_id is not null;

create table arrival_allocations (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references companies(id),
  arrival_id         uuid not null,
  kind               text not null check (kind in ('invoice', 'client_credit', 'other', 'transfer', 'unidentified', 'charge', 'fx')),
  -- What this part put on the money account: a charge the bank kept is negative (design 3.2).
  amount_minor       bigint not null check (amount_minor <> 0 and (kind = 'charge' or amount_minor > 0)),
  receipt_id         uuid,
  credit_id          uuid,
  -- The other side of the entry: 1100 for an invoice, 2025 for credit, 2030 when parked, and so on.
  account_code       text not null,
  journal_entry_id   uuid not null,
  reversed_by_entry  uuid,
  reversed_at        timestamptz,
  created_at         timestamptz not null default now(),
  foreign key (arrival_id, company_id) references arrivals (id, company_id),
  foreign key (receipt_id, company_id) references receipts (id, company_id),
  foreign key (credit_id, company_id) references client_credits (id, company_id),
  foreign key (company_id, account_code) references accounts (company_id, code),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  foreign key (reversed_by_entry, company_id) references journal_entries (id, company_id),
  check ((kind = 'invoice') = (receipt_id is not null)),
  check ((kind = 'client_credit') = (credit_id is not null)),
  check ((reversed_at is null) = (reversed_by_entry is null))
);
create unique index arrival_allocations_receipt on arrival_allocations (receipt_id) where receipt_id is not null;
create unique index arrival_allocations_credit on arrival_allocations (credit_id) where credit_id is not null;
create index arrival_allocations_arrival on arrival_allocations (company_id, arrival_id);

-- -------------------------------------------------------- receipts and credits

alter table receipts add column arrival_id uuid;
alter table receipts add constraint receipts_arrival foreign key (arrival_id, company_id) references arrivals (id, company_id);
-- 'credit': using a client's credit on an invoice (G2-08) is a receipt with no money arriving.
alter table receipts drop constraint receipts_channel_check;
alter table receipts add constraint receipts_channel_check check (channel in ('bank', 'mpesa', 'paystack', 'wise', 'credit'));
-- The reference no longer decides what is a duplicate: arrival_refs does, across channels.
drop index receipts_reference;
create index receipts_reference on receipts (company_id, channel, reference) where reference is not null and reversed_at is null;
-- One arrival pays an invoice once (a second payment of the same invoice is a second arrival).
create unique index receipts_one_per_arrival on receipts (company_id, arrival_id, invoice_id) where arrival_id is not null and reversed_at is null;
create index receipts_arrival on receipts (company_id, arrival_id) where arrival_id is not null;

alter table client_credits add column arrival_id uuid;
alter table client_credits add constraint client_credits_arrival foreign key (arrival_id, company_id) references arrivals (id, company_id);
alter table client_credits alter column invoice_id drop not null;
alter table client_credits drop constraint client_credits_channel_check;
alter table client_credits add constraint client_credits_channel_check check (channel in ('bank', 'mpesa', 'paystack', 'wise'));
-- From now on a credit names its client (old rows from before clients existed are left as they are).
alter table client_credits add constraint client_credits_client_named check (client_id is not null) not valid;
alter table client_credits add constraint client_credits_client foreign key (client_id, company_id) references clients (id, company_id) not valid;
drop index client_credits_reference;
create index client_credits_reference on client_credits (company_id, channel, reference) where reference is not null;

-- ---------------------------------------------------------------- the database's guards

-- Who may write an arrival. A person needs payments:create and writes in their own name, by hand.
-- With no person set (a webhook, the worker), only system work: money a provider confirmed to Axyon
-- itself may be recorded at once; anything else waits for a person. An arrival's money, account and
-- origin never change. In this part a hand-typed arrival may grow (a second invoice paid by the same
-- transfer), shrink or be reversed (a payment typed by mistake); money a provider or a statement
-- reported is never reversed away. Later parts add their own state changes here.
create or replace function guard_arrival() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if person is null then
      if new.origin not in ('paystack', 'mpesa', 'wise', 'statement') or new.prepared_by is not null or new.confirmed_by is not null
         or new.state not in ('to_confirm', 'confirmed') or (new.state = 'confirmed' and new.origin not in ('paystack', 'mpesa')) then
        raise exception 'Axyon: without a person, only money a provider confirmed to Axyon is recorded' using errcode = '42501';
      end if;
      return new;
    end if;
    if not app_can('payments', 'create') then
      raise exception 'Your role does not allow recording payments' using errcode = '42501';
    end if;
    if new.origin not in ('hand', 'paste') or new.prepared_by is distinct from person
       or new.state not in ('to_confirm', 'confirmed') or (new.state = 'confirmed' and new.confirmed_by is distinct from person) then
      raise exception 'A payment is recorded by hand, in the name of the person recording it' using errcode = '42501';
    end if;
    return new;
  end if;

  if (new.id, new.company_id, new.money_account_id, new.arrived_on, new.origin, new.created_at, new.request_key)
       is distinct from (old.id, old.company_id, old.money_account_id, old.arrived_on, old.origin, old.created_at, old.request_key)
     or new.prepared_by is distinct from old.prepared_by or new.confirmed_by is distinct from old.confirmed_by
     or new.confirmed_at is distinct from old.confirmed_at or new.approved_by is distinct from old.approved_by
     or (old.client_id is not null and new.client_id is distinct from old.client_id) then
    raise exception 'Axyon: an arrival keeps its money, account, origin and who recorded it' using errcode = 'P0027';
  end if;
  if old.state = 'reversed' then
    raise exception 'Axyon: a reversed payment stays reversed' using errcode = 'P0027';
  end if;
  if new.amount_minor <> old.amount_minor then
    if old.origin not in ('hand', 'paste') then
      raise exception 'Axyon: money a provider or a statement reported keeps its amount' using errcode = 'P0027';
    end if;
    if person is null or (new.amount_minor > old.amount_minor and not app_can('payments', 'create'))
       or (new.amount_minor < old.amount_minor and not app_can('payments', 'edit')) then
      raise exception 'Your role does not allow changing this payment' using errcode = '42501';
    end if;
  end if;
  if new.state is distinct from old.state then
    if not (old.state = 'confirmed' and new.state = 'reversed') then
      raise exception 'Axyon: that change of state is not open yet' using errcode = 'P0027';
    end if;
    if old.origin not in ('hand', 'paste') then
      raise exception 'Axyon: money a provider or a statement reported is never reversed away' using errcode = 'P0027';
    end if;
    if person is null or not app_can('payments', 'edit') or new.reversed_by is distinct from person then
      raise exception 'A payment is reversed by someone allowed to, in their own name' using errcode = '42501';
    end if;
  elsif new.reversed_by is distinct from old.reversed_by or new.reversed_at is distinct from old.reversed_at then
    raise exception 'Axyon: a reversal comes only with reversing' using errcode = 'P0027';
  end if;
  return new;
end $$;

create trigger arrivals_guard before insert or update on arrivals
  for each row execute function guard_arrival();

-- References, evidence and allocations: written by a person with payments:create in their own name,
-- or by system work with no person set. A reference is released once, and an allocation reversed
-- once, by someone with payments:edit, and nothing else about either ever changes.
create or replace function guard_arrival_ref() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if person is not null and not app_can('payments', 'create') then
      raise exception 'Your role does not allow recording payments' using errcode = '42501';
    end if;
    if new.added_by is distinct from person or new.released_at is not null or new.released_by is not null then
      raise exception 'A reference is added live, in the name of the person adding it' using errcode = '42501';
    end if;
    return new;
  end if;
  if person is null or not app_can('payments', 'edit') then
    raise exception 'Your role does not allow reversing payments' using errcode = '42501';
  end if;
  if old.released_at is not null or new.released_at is null or new.released_by is distinct from person
     or (new.id, new.company_id, new.arrival_id, new.scope, new.reference, new.kind, new.added_by, new.added_at)
        is distinct from (old.id, old.company_id, old.arrival_id, old.scope, old.reference, old.kind, old.added_by, old.added_at) then
    raise exception 'Axyon: a reference is released once, and stays as it was' using errcode = 'P0027';
  end if;
  return new;
end $$;

create or replace function guard_arrival_evidence() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
begin
  if is_schema_admin() then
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

create or replace function guard_arrival_allocation() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if person is not null and not app_can('payments', 'create') then
      raise exception 'Your role does not allow recording payments' using errcode = '42501';
    end if;
    if new.reversed_at is not null or new.reversed_by_entry is not null then
      raise exception 'Axyon: an allocation starts live' using errcode = 'P0027';
    end if;
    return new;
  end if;
  if person is null or not app_can('payments', 'edit') then
    raise exception 'Your role does not allow reversing payments' using errcode = '42501';
  end if;
  if old.reversed_at is not null or new.reversed_at is null
     or (new.id, new.company_id, new.arrival_id, new.kind, new.amount_minor, new.receipt_id, new.credit_id, new.account_code, new.journal_entry_id, new.created_at)
        is distinct from (old.id, old.company_id, old.arrival_id, old.kind, old.amount_minor, old.receipt_id, old.credit_id, old.account_code, old.journal_entry_id, old.created_at) then
    raise exception 'Axyon: an allocation is reversed once, and stays as it was' using errcode = 'P0027';
  end if;
  return new;
end $$;

create trigger arrival_refs_guard before insert or update on arrival_refs
  for each row execute function guard_arrival_ref();
create trigger arrival_evidence_guard before insert on arrival_evidence
  for each row execute function guard_arrival_evidence();
create trigger arrival_allocations_guard before insert or update on arrival_allocations
  for each row execute function guard_arrival_allocation();

-- Every shilling of a confirmed or parked arrival is allocated, and nothing of any other is: checked
-- once the transaction's writes are all in (design 11.2, G2-01).
create or replace function assert_arrival_allocated(p_arrival uuid) returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  a arrivals;
  live bigint;
  n int;
begin
  select * into a from arrivals where id = p_arrival;
  if a.id is null then
    return;
  end if;
  select coalesce(sum(amount_minor), 0), count(*) into live, n
    from arrival_allocations where arrival_id = a.id and company_id = a.company_id and reversed_at is null;
  if a.state in ('confirmed', 'parked') and (n = 0 or live <> a.amount_minor) then
    raise exception 'Axyon: a confirmed payment of % is allocated % in all', a.amount_minor, live using errcode = 'P0027';
  end if;
  if a.state not in ('confirmed', 'parked') and n > 0 then
    raise exception 'Axyon: a payment that is not confirmed has nothing allocated' using errcode = 'P0027';
  end if;
end $$;

create or replace function check_arrival_allocated() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  perform assert_arrival_allocated(new.id);
  return null;
end $$;

create or replace function check_allocation_arrival() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  perform assert_arrival_allocated(new.arrival_id);
  return null;
end $$;

create constraint trigger arrivals_allocated after insert or update on arrivals
  deferrable initially deferred for each row execute function check_arrival_allocated();
create constraint trigger arrival_allocations_allocated after insert or update on arrival_allocations
  deferrable initially deferred for each row execute function check_allocation_arrival();

-- TRUNCATE skips row triggers, so the append-only tables refuse it separately (design 9.5). The
-- same gap is closed on payment_events, the providers' own evidence.
create trigger arrivals_no_truncate before truncate on arrivals for each statement execute function forbid_change();
create trigger arrival_refs_no_truncate before truncate on arrival_refs for each statement execute function forbid_change();
create trigger arrival_evidence_no_truncate before truncate on arrival_evidence for each statement execute function forbid_change();
create trigger arrival_allocations_no_truncate before truncate on arrival_allocations for each statement execute function forbid_change();
create trigger money_accounts_no_truncate before truncate on money_accounts for each statement execute function forbid_change();
create trigger payment_events_no_truncate before truncate on payment_events for each statement execute function forbid_change();

-- ------------------------------------------------------------ the ledger and events

-- Sources the later parts of Gate 2 post (design 11.2, G2-01). 'transfer' is already there (0015).
-- Three migrations of this wave rewrite this list (0027, 0028 stock, 0029 assets). Each sets it to
-- exactly this, so whichever is applied last leaves all of them in (waves 2 and 3 design, C1).
alter table journal_entries drop constraint journal_entries_source_type_check;
alter table journal_entries add constraint journal_entries_source_type_check check (source_type in
  ('invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal', 'credit_note', 'opening',
   'petty_cash', 'transfer', 'expense_claim', 'other_receipt', 'bank_charge', 'refund', 'credit_applied', 'stock', 'asset', 'depreciation'));

-- Each arrival has a timeline, as documents do.
alter table document_events drop constraint document_events_doc_type_check;
alter table document_events add constraint document_events_doc_type_check check (doc_type in ('invoice', 'quote', 'credit_note', 'arrival'));
alter table document_events drop constraint document_events_kind_check;
alter table document_events add constraint document_events_kind_check check (kind in
  ('issued', 'shared', 'viewed', 'accepted', 'declined', 'converted', 'credited', 'paid', 'part_paid', 'link_revoked', 'payment_reversed',
   'arrived', 'confirmed', 'reversed', 'evidence_added'));

-- -------------------------------------------------------------- row-level security

do $$
declare
  t text;
begin
  foreach t in array array['money_accounts', 'arrivals', 'arrival_refs', 'arrival_evidence', 'arrival_allocations'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())', t);
  end loop;
end $$;

grant select, insert on money_accounts, arrivals, arrival_refs, arrival_evidence, arrival_allocations to axyon_app;
grant update (name, last_four, hint_words, opening_date, archived_at, updated_by, updated_at) on money_accounts to axyon_app;
grant update (amount_minor, state, client_id, reversed_by, reversed_at, updated_at) on arrivals to axyon_app;
grant update (released_at, released_by) on arrival_refs to axyon_app;
grant update (reversed_by_entry, reversed_at) on arrival_allocations to axyon_app;
-- A new company's four standard money accounts, written as it is created.
grant select, insert on money_accounts to axyon_provisioner;

-- ------------------------------------------------- backfill: accounts, grants, arrivals
--
-- FORCE is lifted only inside this transaction: ALTER TABLE keeps the tables locked until it ends, so
-- no other session ever sees them without it, and any failure rolls everything back, FORCE included.
-- No temporary tables: production gives the migration owner no TEMP right.
do $$
declare
  forced text[] := array['companies', 'accounts', 'roles', 'role_permissions', 'invoices', 'receipts', 'client_credits',
                         'payment_attempts', 'journal_entries', 'document_events', 'money_accounts', 'arrivals', 'arrival_refs', 'arrival_evidence', 'arrival_allocations'];
  t text;
  r record;
  c record;
  att record;
  arr uuid;
  acct uuid;
  sc text;
  ref text;
  orig text;
  live_ref boolean;
  left_over int;
begin
  foreach t in array forced loop
    execute format('alter table %I no force row level security', t);
  end loop;

  -- The chart's two new accounts (new companies get them from the chart in the code).
  insert into accounts (company_id, code, name, type, statement_line)
    select co.id, a.code, a.name, a.type, a.line from companies co
     cross join (values ('2030', 'Money received, not yet identified', 'liability', 'Trade and other payables'),
                        ('4590', 'Other income', 'revenue', 'Other income')) as a(code, name, type, line)
    on conflict (company_id, code) do nothing;

  -- The banking permission: the Owner role holds every action, as of every other area; the standard
  -- Accountant sees, imports and matches; the standard Viewer sees (services/permissions.ts).
  insert into role_permissions (company_id, role_id, module, action)
  select ro.company_id, ro.id, 'banking', g.action
    from roles ro
    join (values ('Owner', 'view'), ('Owner', 'create'), ('Owner', 'edit'), ('Owner', 'approve'), ('Owner', 'export'), ('Owner', 'delete'), ('Owner', 'admin'),
                 ('Accountant', 'view'), ('Accountant', 'create'), ('Accountant', 'edit'), ('Viewer', 'view')) as g(role, action) on g.role = ro.name
   where ro.is_system
     and not exists (select 1 from role_permissions p where p.role_id = ro.id and p.module = 'banking' and p.action = g.action);

  -- Every company's four standard money accounts, on the ledger accounts payments already post to.
  insert into money_accounts (company_id, kind, name, ledger_account)
  select a.company_id, k.kind, k.name, a.code
    from accounts a
    join (values ('1010', 'bank', 'Bank'), ('1020', 'mpesa', 'M-Pesa'), ('1025', 'paystack', 'Paystack'), ('1035', 'wise', 'Wise')) as k(code, kind, name) on k.code = a.code
  on conflict (company_id, ledger_account) do nothing;

  -- One arrival for each payment received. Payments typed by hand that carry the same reference for
  -- the same way of paying (one transfer that paid several invoices, Gate 1's "same transfer") are
  -- one arrival; everything else is its own. A reversed payment is its own arrival, reversed, with
  -- its references released. Where two separate payments' references clean to the same text, the
  -- first keeps it and the later one's is kept released, so nothing is merged that wasn't one.
  for r in
    select x.*, i.client_id as invoice_client,
           (select a.id from payment_attempts a where a.receipt_id = x.id and a.company_id = x.company_id and a.status = 'succeeded' order by a.updated_at limit 1) as attempt
      from receipts x join invoices i on i.id = x.invoice_id and i.company_id = x.company_id
     order by x.company_id, x.receipt_date, x.created_at, x.id
  loop
    orig := case when r.attempt is null then 'hand' else (select provider from payment_attempts where id = r.attempt) end;
    select m.id into acct from money_accounts m
     where m.company_id = r.company_id and m.ledger_account = case r.channel when 'bank' then '1010' when 'mpesa' then '1020' when 'paystack' then '1025' else '1035' end;
    if acct is null then
      raise exception 'Backfill: company % has no money account for %', r.company_id, r.channel;
    end if;
    sc := case r.channel when 'bank' then 'bank:' || acct::text else r.channel end;
    ref := nullif(regexp_replace(upper(coalesce(r.reference, '')), '[^A-Z0-9]', '', 'g'), '');
    arr := null;
    if orig = 'hand' and r.reversed_at is null and r.reference is not null then
      select x.arrival_id into arr from receipts x join arrivals a on a.id = x.arrival_id
       where x.company_id = r.company_id and x.channel = r.channel and x.reference = r.reference and x.reversed_at is null
         and a.origin = 'hand' and a.state = 'confirmed' and x.invoice_id <> r.invoice_id
       limit 1;
    end if;
    if arr is null then
      insert into arrivals (company_id, money_account_id, amount_minor, arrived_on, state, origin, client_id, prepared_by, confirmed_by, confirmed_at,
                            reversed_by, reversed_at, request_key, created_at, updated_at)
      values (r.company_id, acct, r.amount_minor, r.receipt_date, case when r.reversed_at is null then 'confirmed' else 'reversed' end, orig,
              r.invoice_client, case when orig = 'hand' then r.created_by end, case when orig = 'hand' then r.created_by end, r.created_at,
              r.reversed_by, r.reversed_at, case when orig = 'hand' then r.request_key end, r.created_at, coalesce(r.reversed_at, r.created_at))
      returning id into arr;
      if ref is not null then
        live_ref := r.reversed_at is null and not exists (
          select 1 from arrival_refs f where f.company_id = r.company_id and f.scope = sc and f.reference = ref and f.released_at is null);
        insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by, added_at, released_at, released_by)
        values (r.company_id, arr, sc, ref,
                case when orig = 'hand' then 'typed' when orig = 'paystack' then 'axyon' when ref like 'WSCO%' then 'checkout_id' else 'mpesa_code' end,
                case when orig = 'hand' then r.created_by end, r.created_at,
                case when live_ref then null else coalesce(r.reversed_at, r.created_at) end, case when live_ref then null else r.reversed_by end);
      end if;
      if orig = 'hand' then
        insert into arrival_evidence (company_id, arrival_id, kind, rank, added_by, added_at) values (r.company_id, arr, 'typed', 4, r.created_by, r.created_at);
      else
        insert into arrival_evidence (company_id, arrival_id, kind, rank, attempt_id, added_at) values (r.company_id, arr, 'provider', 1, r.attempt, r.created_at);
        -- What else the provider told us: Paystack's own id, and an M-Pesa code that came after the
        -- payment was recorded under the checkout id.
        select a.provider, a.provider_reference, a.detail into att from payment_attempts a where a.id = r.attempt;
        for c in
          select v.k, nullif(regexp_replace(upper(coalesce(v.v, '')), '[^A-Z0-9]', '', 'g'), '') as cleaned
            from (values ('provider_id', case when att.provider = 'paystack' then att.detail->>'paystackId' end),
                         ('mpesa_code', case when att.provider = 'mpesa' then att.provider_reference end)) as v(k, v)
        loop
          if c.cleaned is not null and not exists (
               select 1 from arrival_refs f where f.company_id = r.company_id and f.scope = sc and f.reference = c.cleaned and f.released_at is null) then
            insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_at) values (r.company_id, arr, sc, c.cleaned, c.k, r.created_at);
          end if;
        end loop;
      end if;
    else
      update arrivals set amount_minor = amount_minor + r.amount_minor where id = arr;
      insert into arrival_evidence (company_id, arrival_id, kind, rank, added_by, added_at) values (r.company_id, arr, 'typed', 4, r.created_by, r.created_at);
    end if;
    insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, receipt_id, account_code, journal_entry_id, reversed_by_entry, reversed_at, created_at)
    values (r.company_id, arr, 'invoice', r.amount_minor, r.id, '1100', r.journal_entry_id, r.reversal_entry_id, r.reversed_at, r.created_at);
    update receipts set arrival_id = arr where id = r.id;
    insert into document_events (company_id, doc_type, doc_id, kind, detail, actor_id, at)
    values (r.company_id, 'arrival', arr, 'confirmed', jsonb_build_object('receipt', r.number, 'amount', r.amount_minor, 'channel', r.channel, 'from', 'before arrivals'),
            case when orig = 'hand' then r.created_by end, r.created_at);
  end loop;

  -- Client credits: money paid online beyond what the invoice owed. Part of the same payment as the
  -- receipt posted in the same entry, or (when the invoice was already paid) a payment of its own.
  for c in
    select x.*, e.entry_date,
           (select a.id from payment_attempts a where a.company_id = x.company_id and a.status = 'succeeded' and a.provider = x.channel
               and (upper(a.provider_reference) = x.reference or upper(a.reference) = x.reference) order by a.updated_at limit 1) as attempt
      from client_credits x join journal_entries e on e.id = x.journal_entry_id and e.company_id = x.company_id
     order by x.company_id, x.created_at, x.id
  loop
    select x.arrival_id into arr from receipts x where x.company_id = c.company_id and x.journal_entry_id = c.journal_entry_id and x.arrival_id is not null limit 1;
    if arr is null then
      select m.id into acct from money_accounts m
       where m.company_id = c.company_id and m.ledger_account = case c.channel when 'bank' then '1010' when 'mpesa' then '1020' when 'paystack' then '1025' else '1035' end;
      sc := case c.channel when 'bank' then 'bank:' || acct::text else c.channel end;
      orig := case when c.attempt is not null then c.channel else 'hand' end;
      if orig = 'hand' then
        raise exception 'Backfill: client credit % has no payment confirmed online behind it', c.id;
      end if;
      insert into arrivals (company_id, money_account_id, amount_minor, arrived_on, state, origin, client_id, confirmed_at, created_at, updated_at)
      values (c.company_id, acct, c.amount_minor, c.entry_date, 'confirmed', orig, c.client_id, c.created_at, c.created_at, c.created_at)
      returning id into arr;
      insert into arrival_evidence (company_id, arrival_id, kind, rank, attempt_id, added_at) values (c.company_id, arr, 'provider', 1, c.attempt, c.created_at);
      ref := nullif(regexp_replace(upper(coalesce(c.reference, '')), '[^A-Z0-9]', '', 'g'), '');
      if ref is not null then
        live_ref := not exists (select 1 from arrival_refs f where f.company_id = c.company_id and f.scope = sc and f.reference = ref and f.released_at is null);
        insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_at, released_at)
        values (c.company_id, arr, sc, ref, case when orig = 'paystack' then 'axyon' else 'mpesa_code' end, c.created_at, case when live_ref then null else c.created_at end);
      end if;
      insert into document_events (company_id, doc_type, doc_id, kind, detail, at)
      values (c.company_id, 'arrival', arr, 'confirmed', jsonb_build_object('credit', c.amount_minor, 'channel', c.channel, 'from', 'before arrivals'), c.created_at);
    else
      update arrivals set amount_minor = amount_minor + c.amount_minor where id = arr;
    end if;
    insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, credit_id, account_code, journal_entry_id, created_at)
    values (c.company_id, arr, 'client_credit', c.amount_minor, c.id, '2025', c.journal_entry_id, c.created_at);
    update client_credits set arrival_id = arr where id = c.id;
  end loop;

  -- The count check: nothing is left without its arrival, and every confirmed arrival adds up.
  select count(*) into left_over from receipts where arrival_id is null;
  if left_over > 0 then
    raise exception 'Backfill left % receipts without an arrival', left_over;
  end if;
  select count(*) into left_over from client_credits where arrival_id is null;
  if left_over > 0 then
    raise exception 'Backfill left % client credits without an arrival', left_over;
  end if;
  select count(*) into left_over from arrivals a
   where a.state = 'confirmed' and a.amount_minor <> (select coalesce(sum(l.amount_minor), 0) from arrival_allocations l where l.arrival_id = a.id and l.reversed_at is null);
  if left_over > 0 then
    raise exception 'Backfill left % arrivals whose parts do not add up', left_over;
  end if;

  -- The checks that wait for the end of the transaction (every confirmed arrival adds up) run now,
  -- over everything just written: a table can't be altered while they are still waiting.
  set constraints all immediate;

  foreach t in array forced loop
    execute format('alter table %I force row level security', t);
  end loop;
end $$;

-- From now on every receipt names its arrival, except credit used on an invoice (G2-08).
alter table receipts add constraint receipts_arrival_named check (channel = 'credit' or arrival_id is not null);
alter table client_credits add constraint client_credits_arrival_named check (arrival_id is not null);

-- ----------------------------------------------------------------- the worker

create table worker_jobs (
  name             text primary key check (name ~ '^[a-z][a-z0-9_.-]{2,40}$'),
  every_seconds    int not null check (every_seconds between 10 and 86400),
  next_run_at      timestamptz not null,
  -- The lease: whoever claimed the job holds it until then, and nobody else runs it meanwhile.
  claimed_until    timestamptz,
  claim_token      uuid,
  claimed_by       text check (claimed_by is null or length(claimed_by) <= 100),
  last_started_at  timestamptz,
  last_success_at  timestamptz,
  -- The kind of error only (its name and code), never a message that could carry data or a secret.
  last_error       text check (last_error is null or length(last_error) <= 200),
  failures         int not null default 0 check (failures >= 0),
  updated_at       timestamptz not null default now()
);

create table worker_runs (
  id           bigint generated always as identity primary key,
  job          text not null references worker_jobs(name),
  claim_token  uuid not null unique,
  instance     text check (instance is null or length(instance) <= 100),
  started_at   timestamptz not null,
  finished_at  timestamptz,
  outcome      text check (outcome is null or outcome in ('ok', 'partial', 'failed', 'skipped')),
  companies    int check (companies is null or companies >= 0),
  items        int check (items is null or items >= 0),
  changed      int check (changed is null or changed >= 0),
  errors       int check (errors is null or errors >= 0),
  error_text   text check (error_text is null or length(error_text) <= 200)
);
create index worker_runs_job on worker_runs (job, started_at);
create trigger worker_runs_no_truncate before truncate on worker_runs for each statement execute function forbid_change();

-- No role may read or write these tables. The three functions below reach them through policies
-- that open only while the function has set its own key, and close again before it returns. The
-- policies apply only to the role that owns the functions.
alter table worker_jobs enable row level security;
alter table worker_jobs force row level security;
alter table worker_runs enable row level security;
alter table worker_runs force row level security;
create policy worker_functions on worker_jobs for all to current_user
  using (current_setting('app.worker', true) = 'on') with check (current_setting('app.worker', true) = 'on');
create policy worker_functions on worker_runs for all to current_user
  using (current_setting('app.worker', true) = 'on') with check (current_setting('app.worker', true) = 'on');

/**
 * Claim a job if it is due and nobody holds it: one UPDATE, so two API processes never run the same
 * job at once. A job seen for the first time is registered, due now. Returns the claim's token (the
 * run's id for finishing it), or null when the job is not due or is held.
 */
create or replace function worker_claim(p_job text, p_every_seconds int, p_lease_seconds int, p_instance text, p_now timestamptz) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  token uuid;
begin
  if p_job !~ '^[a-z][a-z0-9_.-]{2,40}$' or p_every_seconds not between 10 and 86400 or p_lease_seconds not between 5 and 86400 then
    raise exception 'Axyon: not a job the worker can claim' using errcode = '22023';
  end if;
  perform set_config('app.worker', 'on', true);
  insert into worker_jobs (name, every_seconds, next_run_at) values (p_job, p_every_seconds, p_now)
    on conflict (name) do update set every_seconds = excluded.every_seconds, updated_at = now()
    where worker_jobs.every_seconds <> excluded.every_seconds;
  update worker_jobs
     set claimed_until = p_now + make_interval(secs => p_lease_seconds), claim_token = gen_random_uuid(),
         claimed_by = left(p_instance, 100), last_started_at = p_now, updated_at = now()
   where name = p_job and next_run_at <= p_now and (claimed_until is null or claimed_until <= p_now)
  returning claim_token into token;
  if token is not null then
    insert into worker_runs (job, claim_token, instance, started_at) values (p_job, token, left(p_instance, 100), p_now);
  end if;
  perform set_config('app.worker', '', true);
  return token;
end $$;

/**
 * Finish a run: its outcome and counts go on its row, and the job is released and scheduled. After a
 * failure it is tried again sooner (30 s, 1, 2, 4 … minutes, never later than its usual interval).
 * A run that outlived its lease (someone else may have claimed the job since) records its outcome but
 * leaves the job to whoever holds it now. Returns whether this run still held the job.
 */
create or replace function worker_finish(p_token uuid, p_outcome text, p_companies int, p_items int, p_changed int, p_errors int, p_error text, p_now timestamptz) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  held boolean;
begin
  if p_outcome not in ('ok', 'partial', 'failed', 'skipped') then
    raise exception 'Axyon: not an outcome' using errcode = '22023';
  end if;
  perform set_config('app.worker', 'on', true);
  update worker_runs set finished_at = p_now, outcome = p_outcome, companies = p_companies, items = p_items, changed = p_changed, errors = p_errors,
                         error_text = left(p_error, 200)
   where claim_token = p_token and finished_at is null;
  update worker_jobs
     set claimed_until = null, claim_token = null, claimed_by = null, updated_at = now(),
         last_success_at = case when p_outcome = 'failed' then last_success_at else p_now end,
         last_error = case when p_outcome = 'ok' or p_outcome = 'skipped' then null else left(p_error, 200) end,
         failures = case when p_outcome = 'failed' then failures + 1 else 0 end,
         next_run_at = p_now + case when p_outcome = 'failed'
                                    then least(make_interval(secs => every_seconds), make_interval(secs => 30 * power(2, least(failures, 10))::int))
                                    else make_interval(secs => every_seconds) end
   where claim_token = p_token
  returning true into held;
  perform set_config('app.worker', '', true);
  return coalesce(held, false);
end $$;

-- Open online payments the sweep should ask about (design 7.2, P1): Paystack payments still waiting
-- after 10 minutes, and M-Pesa prompts past their window (or that M-Pesa said were paid but were not
-- confirmed in time). A week back at most. Least recently touched first, at most p_per_company for
-- any one company, so one company can't starve the rest. Ids only.
create policy worker_scan on payment_attempts for select to current_user
  using (current_setting('app.worker_scan', true) = 'payments');

create or replace function due_payment_checks(p_now timestamptz, p_limit int, p_per_company int) returns table (company_id uuid, attempt_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_limit not between 1 and 1000 or p_per_company not between 1 and 1000 then
    raise exception 'Axyon: limits out of range' using errcode = '22023';
  end if;
  perform set_config('app.worker_scan', 'payments', true);
  return query
    select d.company_id, d.id from (
      select a.company_id, a.id, a.updated_at, row_number() over (partition by a.company_id order by a.updated_at, a.id) as n
        from payment_attempts a
       where a.created_at > p_now - interval '7 days'
         and ((a.provider = 'paystack' and a.status in ('created', 'pending') and a.created_at <= p_now - interval '10 minutes')
           or (a.provider = 'mpesa' and a.status in ('created', 'pending') and a.created_at <= p_now - interval '2 minutes')
           or (a.provider = 'mpesa' and a.status = 'expired' and a.receipt_id is null and a.detail->>'callbackResult' = '0'))
    ) d
    where d.n <= p_per_company
    order by d.updated_at, d.id
    limit p_limit;
  perform set_config('app.worker_scan', '', true);
end $$;

-- Repeating invoices (0019): the worker now asks which companies have a date come, so the question
-- moves to its role. The app role, which runs every signed-in person's requests, no longer needs an
-- answer that spans companies, and loses it.
revoke execute on function recurring_due_companies(date) from axyon_app;
grant execute on function recurring_due_companies(date) to axyon_worker;

-- The eTIMS sender (0026) runs on the worker too (jobs.ts, `etims.send`), so its question, which
-- companies have a document due to go to KRA, moves to the worker's role in the same way. It was
-- granted to the app role only because the worker's role did not exist yet when 0026 was written.
revoke execute on function etims_companies_due(timestamptz) from axyon_app;
grant execute on function etims_companies_due(timestamptz) to axyon_worker;

-- Recording what KRA returned for a submission, and marking it sent (0026, etims_record_sent), is
-- the sender's alone. It is called as the worker's role, by the worker's own pass and by "Send now"
-- alike; the app role, which runs every signed-in person's requests, can't call it. 0026 leaves it
-- granted to nobody, because the worker's role did not exist yet.
grant execute on function etims_record_sent(uuid, bigint, bigint, text, text, text, text, timestamptz, text, jsonb, timestamptz) to axyon_worker;

revoke all on function worker_claim(text, int, int, text, timestamptz), worker_finish(uuid, text, int, int, int, int, text, timestamptz),
  due_payment_checks(timestamptz, int, int) from public;
grant execute on function worker_claim(text, int, int, text, timestamptz), worker_finish(uuid, text, int, int, int, int, text, timestamptz),
  due_payment_checks(timestamptz, int, int) to axyon_worker;

commit;
