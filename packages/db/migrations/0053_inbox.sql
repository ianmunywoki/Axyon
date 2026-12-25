-- 0053: the payments inbox, part 1 (G2-05 of the Gate 2 design; docs/DECISIONS.md, "The payments
-- inbox, part 1"). Until now an online payment Axyon could not post by itself was only a status on an
-- attempt. From here on it is an arrival waiting for a person, and a person says what it was for.
--
--   * arrivals gain what a waiting payment needs: the attempt behind it, why it waits, who already
--     holds its reference, the confirmation's one-time key, and who set it aside.
--   * One function says what a held online payment is worth (held_payment_facts) and one makes its
--     arrival (arrive_held_payment). The backfill here, the API and the retry job all use them, and
--     the guard on arrivals holds an arrival to the same facts.
--   * client_credit_uses: a credit used on an invoice (money that came before its invoice). G2-08
--     widens it for refunds.
--   * guard_arrival and guard_arrival_ref (0027) are re-created: every rule they had stays, and the
--     moves of this part are added. Everything else is refused until the part that opens it (G2-06:
--     parking, approval, undo, reopening).
--   * New guards on client credits, on uses of them and on payment attempts, which had none.
--   * Checks at commit that tie an allocation, a receipt and a credit to each other, to their entry
--     and to the invoice. Without them SQL run as the app's role could mark an invoice paid with
--     nothing posted.
--   * Two ledger rules (0029a's pattern): `other_receipt`, for a client's credit and nothing else
--     yet, and `credit_applied`. Neither can be reversed in this part.
--   * Every held attempt whose amount is known gets its arrival, with a count check. Nothing is
--     posted: the books do not change.
--
-- Forward-safe: new columns are empty, new checks run on rows written from now on. The code from
-- before this migration runs on it, except that it can't close a held payment: that takes a decision
-- on its arrival, which only the new code makes. They wait, and nothing is lost. No temporary tables.

begin;

-- ------------------------------------------------------------------- arrivals: new columns

alter table arrivals
  add column attempt_id uuid,
  -- Why a person is needed. Empty for a payment typed by hand or posted by Axyon.
  add column review_case text check (review_case is null or review_case in
    ('amount_differs', 'mode_differs', 'test_payment', 'already_recorded', 'could_not_post', 'provider_disagrees', 'not_confirmed', 'unknown_charge')),
  -- The arrival that already held this payment's reference when it came.
  add column clash_arrival_id uuid,
  -- The one-time key of the confirmation (request_key stays the key of creation), and what was asked with it.
  add column confirm_key uuid,
  add column confirm_digest bytea check (confirm_digest is null or length(confirm_digest) = 32),
  add column set_aside_by uuid references users(id),
  add column set_aside_at timestamptz,
  add constraint arrivals_attempt foreign key (attempt_id, company_id) references payment_attempts (id, company_id),
  add constraint arrivals_clash foreign key (clash_arrival_id, company_id) references arrivals (id, company_id),
  add constraint arrivals_confirm_pair check ((confirm_key is null) = (confirm_digest is null)),
  add constraint arrivals_set_aside_complete check (
    (state = 'set_aside') = (set_aside_reason is not null) and (state = 'set_aside') = (set_aside_by is not null) and (state = 'set_aside') = (set_aside_at is not null)),
  add constraint arrivals_not_itself check (duplicate_of is distinct from id and clash_arrival_id is distinct from id),
  add constraint arrivals_confirmed_when check (state not in ('confirmed', 'parked') or confirmed_at is not null),
  add constraint arrivals_case_is_online check (review_case is null or (origin in ('paystack', 'mpesa') and prepared_by is null));
create unique index arrivals_one_per_attempt on arrivals (company_id, attempt_id) where attempt_id is not null;
create unique index arrivals_confirm_key on arrivals (company_id, confirm_key) where confirm_key is not null;
create index arrivals_duplicates on arrivals (company_id, duplicate_of) where duplicate_of is not null;
create index arrivals_clashing on arrivals (company_id, clash_arrival_id) where clash_arrival_id is not null;

grant update (confirmed_by, confirmed_at, confirm_key, confirm_digest, set_aside_reason, set_aside_by, set_aside_at, duplicate_of, clash_arrival_id) on arrivals to axyon_app;

-- A charge Axyon did not start (G2-03) is known by the provider's event and has no attempt.
do $$
declare
  c text;
begin
  select conname into strict c from pg_constraint
   where conrelid = 'public.arrival_evidence'::regclass and contype = 'c' and pg_get_constraintdef(oid) ~ 'attempt_id';
  execute format('alter table arrival_evidence drop constraint %I', c);
end $$;
alter table arrival_evidence add constraint arrival_evidence_provider check (kind <> 'provider' or (rank = 1 and (attempt_id is not null or event_id is not null)));

-- ------------------------------------------------------------------- credits and their uses

alter table client_credits add column created_by uuid references users(id);

create table client_credit_uses (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  credit_id         uuid not null,
  kind              text not null check (kind in ('applied')),
  receipt_id        uuid not null unique,
  amount_minor      bigint not null check (amount_minor > 0),
  journal_entry_id  uuid not null unique,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  foreign key (credit_id, company_id) references client_credits (id, company_id),
  foreign key (receipt_id, company_id) references receipts (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create index client_credit_uses_credit on client_credit_uses (company_id, credit_id);
alter table client_credit_uses enable row level security;
alter table client_credit_uses force row level security;
create policy company_isolation on client_credit_uses using (company_id = app_company_id()) with check (company_id = app_company_id());
grant select, insert on client_credit_uses to axyon_app;

create trigger client_credit_uses_no_truncate before truncate on client_credit_uses for each statement execute function forbid_change();
create trigger client_credits_no_truncate before truncate on client_credits for each statement execute function forbid_change();
create trigger receipts_no_truncate before truncate on receipts for each statement execute function forbid_change();

-- ------------------------------------------------------------------- the arrival's timeline

alter table document_events drop constraint document_events_kind_check;
alter table document_events add constraint document_events_kind_check check (kind in
  ('issued', 'shared', 'viewed', 'accepted', 'declined', 'converted', 'credited', 'paid', 'part_paid', 'link_revoked', 'payment_reversed',
   'arrived', 'confirmed', 'reversed', 'evidence_added', 'parked', 'set_aside', 'approved', 'undone', 'matched'));

-- ------------------------------------------------------------------- one code is one payment, however it is typed

create index arrival_refs_reference on arrival_refs (company_id, reference) where released_at is null;

/**
 * The payment that holds this reference, live, under another way of paying: an M-Pesa code typed as a
 * bank reference is still that M-Pesa payment. Two bank accounts may each have a reference of their own
 * that reads the same, so between two banks only a provider's payment counts. A payment set aside as
 * another's double answers for that one. Within one way of paying, arrival_refs_unique holds it.
 */
create or replace function code_held_elsewhere(p_company uuid, p_scope text, p_reference text, p_arrival uuid) returns uuid
language sql stable set search_path = public, pg_temp as $$
  select coalesce(h.duplicate_of, h.id)
    from arrival_refs l join arrivals h on h.id = l.arrival_id and h.company_id = l.company_id
   where l.company_id = p_company and l.reference = p_reference and l.released_at is null and l.scope <> p_scope
     and h.id is distinct from p_arrival and (h.duplicate_of is null or h.duplicate_of is distinct from p_arrival)
     and (l.scope !~ '^bank:' or p_scope !~ '^bank:' or h.origin not in ('hand', 'paste'))
   order by l.added_at, l.id limit 1
$$;

-- ------------------------------------------------------------------- what a held payment is worth

/**
 * What a held online payment tells us: why it waits, the amount the PROVIDER gave (never the amount
 * asked, unless the provider confirmed exactly that), how far it can be trusted (1: the provider
 * answered Axyon; 3: an unsigned callback that nothing confirmed), and the day, when the provider's
 * own message holds one. The amount is null when it isn't known in Kenya shillings.
 */
create or replace function held_payment_facts(a payment_attempts) returns table (held_case text, held_amount bigint, held_rank smallint, paid_on date)
language plpgsql stable set search_path = public, pg_temp as $$
declare
  d jsonb := a.detail;
  p jsonb := a.detail->'paystack';
  why text := a.detail->>'reason';
  said bigint;
  at text;
begin
  -- M-Pesa's callback gives whole shillings, or shillings and cents, as a number.
  if jsonb_typeof(d->'callbackAmount') = 'number' and (d->>'callbackAmount') ~ '^[0-9]{1,10}(\.[0-9]{1,2})?$' then
    said := round((d->>'callbackAmount')::numeric * 100)::bigint;
  end if;
  held_rank := 1;
  if a.provider = 'paystack' and jsonb_typeof(p) = 'object' then
    held_case := case when p->>'domain' = 'test' then 'test_payment' when p->>'domain' is distinct from p->>'expectedDomain' then 'mode_differs' else 'amount_differs' end;
    held_amount := case when p->>'currency' = 'KES' and jsonb_typeof(p->'amount') = 'number' and (p->>'amount') ~ '^[0-9]{1,13}$' then (p->>'amount')::bigint end;
  elsif why = 'already recorded' then
    held_case := 'already_recorded';
    held_amount := a.amount_minor;
  elsif why = 'could not be posted' then
    held_case := 'could_not_post';
    held_amount := a.amount_minor;
  elsif why = 'amount differs' then
    held_case := 'amount_differs';
    held_amount := said;
  elsif why = 'callback and status query disagree' then
    held_case := 'provider_disagrees';
    held_amount := said;
    held_rank := 3;
  elsif why = 'paid but not confirmed in time' then
    held_case := 'not_confirmed';
    -- The status query answering "paid" is Safaricom's own word that the prompt we sent, for our amount, was paid.
    if d->>'queryResult' = '0' then
      held_amount := coalesce(said, a.amount_minor);
    else
      held_amount := said;
      held_rank := 3;
    end if;
  end if;
  if held_amount is not null and held_amount <= 0 then
    held_amount := null;
  end if;
  begin
    if a.provider = 'paystack' then
      select e.body->'data'->>'paid_at' into at from payment_events e
       where e.company_id = a.company_id and e.provider = 'paystack' and e.body->'data'->>'reference' = a.reference and e.body->'data'->>'paid_at' is not null
       order by e.id limit 1;
      if at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' then
        paid_on := (at::timestamptz at time zone 'Africa/Nairobi')::date;
      end if;
    else
      select e.body->>'TransactionDate' into at from payment_events e
       where e.company_id = a.company_id and e.provider = 'mpesa' and e.body->>'CheckoutRequestID' = a.checkout_id and e.body->>'TransactionDate' is not null
       order by e.id limit 1;
      -- Safaricom's time is Nairobi's: 20261210101500.
      if at ~ '^20[0-9]{12}$' then
        paid_on := to_date(left(at, 8), 'YYYYMMDD');
      end if;
    end if;
  exception when others then
    paid_on := null;
  end;
  return next;
end $$;

/**
 * The arrival behind a held online payment, made once. Answers its id, the one it already has, or
 * null when the payment isn't held or its amount in shillings isn't known (it then stays on the list
 * as an attempt). A reference another live arrival holds can't be held twice: the arrival names the
 * holder instead. `p_today` is the day it is taken to have arrived when the provider doesn't say.
 * Runs with the caller's rights, with no person set.
 */
create or replace function arrive_held_payment(p_attempt uuid, p_today date) returns uuid
language plpgsql set search_path = public, pg_temp as $$
declare
  a payment_attempts;
  f record;
  account uuid;
  sc text;
  r record;
  arr uuid;
  clash uuid;
  day date;
begin
  select * into a from payment_attempts where id = p_attempt;
  if a.id is null then
    return null;
  end if;
  -- One at a time per company, the API's own lock, before any row is locked.
  perform pg_advisory_xact_lock(hashtextextended(a.company_id::text, 0));
  select * into a from payment_attempts where id = p_attempt for update;
  select x.id into arr from arrivals x where x.company_id = a.company_id and x.attempt_id = a.id;
  if arr is not null or a.status <> 'needs_review' then
    return arr;
  end if;
  select * into f from held_payment_facts(a);
  if f.held_amount is null then
    return null;
  end if;
  sc := a.provider;
  -- The account payments through this provider land in, as the API chooses it (moneyAccountFor).
  select m.id into account from money_accounts m
   where m.company_id = a.company_id and m.kind = a.provider and m.archived_at is null
   order by m.ledger_account = case a.provider when 'paystack' then '1025' else '1020' end desc, m.created_at, m.id limit 1;
  if account is null then
    return null;
  end if;
  day := least(coalesce(f.paid_on, p_today), p_today);

  -- Who holds it already: by reference, whatever way of paying it was typed under, or (older payments)
  -- by the reference written on a receipt or a credit. A payment set aside as another's double stands for that one.
  select coalesce(h.duplicate_of, h.id) into clash
    from arrival_refs l join arrivals h on h.id = l.arrival_id and h.company_id = l.company_id
   where l.company_id = a.company_id and l.released_at is null
     and l.reference in (select regexp_replace(upper(v), '[^A-Z0-9]', '', 'g') from unnest(array[a.provider_reference, case when a.provider = 'paystack' then a.reference else a.checkout_id end]) v where v is not null)
   order by l.added_at, l.id limit 1;
  if clash is null then
    select x.arrival_id into clash from receipts x
     where x.company_id = a.company_id and x.reversed_at is null and x.arrival_id is not null and x.reference in (upper(a.provider_reference), upper(a.reference))
     order by x.created_at, x.id limit 1;
  end if;
  if clash is null then
    select x.arrival_id into clash from client_credits x join arrivals h on h.id = x.arrival_id and h.company_id = x.company_id
     where x.company_id = a.company_id and h.state = 'confirmed' and x.reference in (upper(a.provider_reference), upper(a.reference))
     order by x.created_at, x.id limit 1;
  end if;

  arr := gen_random_uuid();
  insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, attempt_id, review_case, clash_arrival_id)
  values (arr, a.company_id, account, f.held_amount, day, 'to_confirm', a.provider, a.id, f.held_case, clash);
  for r in
    select distinct on (cleaned) cleaned, k from (
      select left(regexp_replace(upper(coalesce(v, '')), '[^A-Z0-9]', '', 'g'), 100) as cleaned, k, n
        from (values (case when a.provider = 'paystack' then a.reference else a.provider_reference end, case when a.provider = 'paystack' then 'axyon' else 'mpesa_code' end, 1),
                     (case when a.provider = 'mpesa' then a.checkout_id else a.detail->>'paystackId' end, case when a.provider = 'mpesa' then 'checkout_id' else 'provider_id' end, 2)) as t(v, k, n)) c
     where cleaned <> '' order by cleaned, n
  loop
    continue when code_held_elsewhere(a.company_id, sc, r.cleaned, arr) is not null;
    insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values (a.company_id, arr, sc, r.cleaned, r.k)
      on conflict (company_id, scope, reference) where released_at is null do nothing;
  end loop;
  insert into arrival_evidence (company_id, arrival_id, kind, rank, attempt_id)
  values (a.company_id, arr, case f.held_rank when 1 then 'provider' else 'webhook' end, f.held_rank, a.id);
  insert into document_events (company_id, doc_type, doc_id, kind, detail)
  values (a.company_id, 'arrival', arr, 'arrived', jsonb_build_object('amount', f.held_amount, 'channel', a.provider, 'case', f.held_case));
  return arr;
end $$;

-- ------------------------------------------------------------------- small helpers for the guards

/** Has a provider or a statement told Axyon about this arrival, itself or through a payment set aside as its double? */
create or replace function arrival_is_evidenced(p_arrival uuid, p_company uuid) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return exists (select 1 from arrival_evidence e where e.arrival_id = p_arrival and e.company_id = p_company and e.rank < 4)
      or exists (select 1 from arrivals d join arrival_evidence e on e.arrival_id = d.id and e.company_id = d.company_id
                  where d.duplicate_of = p_arrival and d.company_id = p_company and e.rank < 4);
end $$;

/** Does `p_holder` hold, live, a reference that `p_clash` holds or once held? */
create or replace function arrival_shares_ref(p_clash uuid, p_holder uuid, p_company uuid) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return p_clash is not null and exists (
    select 1 from arrival_refs was join arrival_refs live on live.company_id = was.company_id and live.scope = was.scope and live.reference = was.reference
     where was.arrival_id = p_clash and was.company_id = p_company and live.arrival_id = p_holder and live.released_at is null);
end $$;

-- ------------------------------------------------------------------- guard_arrival, re-created

-- 0027's rules, and the moves of the inbox. A person moves an arrival only in these ways:
--   to_confirm -> confirmed    payments:create, once, with a key
--   to_confirm -> set_aside    as another payment's double: payments:create. As a test, or as money the
--                              provider says never came: payments:create and banking:edit
--   confirmed  -> reversed     payments:edit, a payment typed by hand that nobody else reported
-- Who and when are written here, never taken from the writer. Anything else waits for its part.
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
     or (new.prepared_by, new.approved_by, new.attempt_id, new.review_case)
       is distinct from (old.prepared_by, old.approved_by, old.attempt_id, old.review_case)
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
        new.duplicate_of, new.reversed_by, new.reversed_at)
       is distinct from (old.amount_minor, old.state, old.client_id, old.confirmed_by, old.confirmed_at, old.confirm_key, old.confirm_digest, old.set_aside_reason, old.set_aside_by, old.set_aside_at,
        old.duplicate_of, old.reversed_by, old.reversed_at) then
      raise exception 'Axyon: a person decides what a payment was for' using errcode = '42501';
    end if;
    return new;
  end if;
  if exists (select 1 from users u where u.id = person and u.is_agent) then
    raise exception 'Axyon: a person decides what a payment was for' using errcode = '42501';
  end if;
  -- Whatever changes: payments:create, or payments:edit for taking a payment back.
  if not app_can('payments', 'create')
     and not (app_can('payments', 'edit') and ((old.state = 'confirmed' and new.state = 'reversed') or (new.state = old.state and new.amount_minor < old.amount_minor))) then
    raise exception 'Your role does not allow changing this payment' using errcode = '42501';
  end if;

  held_credit := exists (select 1 from arrival_allocations l where l.arrival_id = old.id and l.company_id = old.company_id and l.kind = 'client_credit');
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
    if (new.client_id, new.confirmed_by, new.confirmed_at, new.confirm_key, new.confirm_digest, new.set_aside_reason, new.set_aside_by, new.set_aside_at, new.duplicate_of, new.reversed_by, new.reversed_at)
       is distinct from (old.client_id, old.confirmed_by, old.confirmed_at, old.confirm_key, old.confirm_digest, old.set_aside_reason, old.set_aside_by, old.set_aside_at, old.duplicate_of, old.reversed_by, old.reversed_at) then
      raise exception 'Axyon: who decided a payment, and for whom, comes only with deciding it' using errcode = 'P0027';
    end if;
    return new;
  end if;

  if old.state = 'confirmed' and new.state = 'reversed' then
    if (new.client_id, new.confirmed_by, new.confirmed_at, new.confirm_key, new.confirm_digest, new.set_aside_reason, new.set_aside_by, new.set_aside_at, new.duplicate_of)
       is distinct from (old.client_id, old.confirmed_by, old.confirmed_at, old.confirm_key, old.confirm_digest, old.set_aside_reason, old.set_aside_by, old.set_aside_at, old.duplicate_of) then
      raise exception 'Axyon: a reversal changes nothing else' using errcode = 'P0027';
    end if;
    if old.origin not in ('hand', 'paste') or arrival_is_evidenced(old.id, old.company_id) then
      raise exception 'Axyon: money a provider or a statement reported is never reversed away' using errcode = 'P0027';
    end if;
    if held_credit then
      raise exception 'Axyon: part of this payment is held as the client''s credit, so it can''t be taken back yet' using errcode = 'P0027';
    end if;
    if not app_can('payments', 'edit') or new.reversed_by is distinct from person then
      raise exception 'A payment is reversed by someone allowed to, in their own name' using errcode = '42501';
    end if;
    new.reversed_at := now();
    return new;
  end if;

  if old.state <> 'to_confirm' or new.state not in ('confirmed', 'set_aside') or new.reversed_by is not null or new.reversed_at is not null then
    raise exception 'Axyon: that change of state is not open yet' using errcode = 'P0027';
  end if;
  if new.confirm_key is null then
    raise exception 'Axyon: a decision carries its one-time key' using errcode = 'P0027';
  end if;

  if new.state = 'confirmed' then
    if new.set_aside_reason is not null or new.set_aside_by is not null or new.set_aside_at is not null or new.duplicate_of is not null then
      raise exception 'Axyon: a confirmed payment is not set aside' using errcode = 'P0027';
    end if;
    if old.review_case is not distinct from 'test_payment' then
      raise exception 'Axyon: a test payment never reaches the books' using errcode = 'P0027';
    end if;
    -- Beside a live payment with the same reference it would be the same money twice; and so would it
    -- be if somebody else holds a reference that payment once held.
    if old.clash_arrival_id is not null and (
         not exists (select 1 from arrivals c where c.id = old.clash_arrival_id and c.company_id = old.company_id and c.state = 'reversed')
         or exists (select 1 from arrivals o where o.company_id = old.company_id and o.id <> old.id and o.id <> old.clash_arrival_id and arrival_shares_ref(old.clash_arrival_id, o.id, old.company_id))) then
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
                             where c.company_id = old.company_id and c.reference = l.reference and h.state = 'confirmed' and h.id <> old.id))) then
      raise exception 'Axyon: this payment''s reference is already in the books' using errcode = 'P0027';
    end if;
    new.confirmed_by := person;
    new.confirmed_at := now();
    return new;
  end if;

  -- set_aside
  if new.confirmed_by is not null or new.confirmed_at is not null or new.client_id is not null then
    raise exception 'Axyon: a payment set aside is not confirmed' using errcode = 'P0027';
  end if;
  new.set_aside_by := person;
  new.set_aside_at := now();
  if new.set_aside_reason = 'test_payment' or new.set_aside_reason = 'provider_says_not_paid' then
    if not app_can('banking', 'edit') then
      raise exception 'Your role does not allow setting payments aside' using errcode = '42501';
    end if;
    if new.set_aside_reason = 'test_payment' and old.review_case is distinct from 'test_payment' then
      raise exception 'Axyon: only a test payment is set aside as one' using errcode = 'P0027';
    end if;
    if new.set_aside_reason = 'provider_says_not_paid' and (old.review_case is null or old.review_case not in ('provider_disagrees', 'not_confirmed')
         or exists (select 1 from arrival_evidence e where e.arrival_id = old.id and e.company_id = old.company_id and e.rank = 1)) then
      raise exception 'Axyon: the provider confirmed this money, so it can''t be set aside as not paid' using errcode = 'P0027';
    end if;
    return new;
  end if;
  if new.set_aside_reason is distinct from 'duplicate_of' then
    raise exception 'Axyon: that reason is not open yet' using errcode = 'P0027';
  end if;

  -- "Same payment": the payment it doubles is in the books, on the same account, for the same money.
  select * into t from arrivals where id = new.duplicate_of and company_id = new.company_id;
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

-- ------------------------------------------------------------------- guard_arrival_ref, re-created

-- A person adds a reference they typed, to a payment they record now; or, taking a payment back, hands
-- its references to the waiting payment that was refused them. A reference is let go only with its
-- payment's reversal, in the same transaction.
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
    if person is null then
      return new;
    end if;
    if new.kind <> 'typed' then
      raise exception 'A person adds only a reference they typed' using errcode = '42501';
    end if;
    if a.state = 'confirmed' and a.confirmed_by = person and a.confirmed_at = now() and app_can('payments', 'create') then
      return new;
    end if;
    if a.state = 'to_confirm' and app_can('payments', 'edit') and exists (
         select 1 from arrivals c join arrival_refs was on was.arrival_id = c.id and was.company_id = c.company_id
          where c.id = a.clash_arrival_id and c.company_id = a.company_id and c.state = 'reversed' and c.reversed_at = now()
            and was.scope = new.scope and was.reference = new.reference and was.released_at = now()) then
      return new;
    end if;
    raise exception 'Your role does not allow adding a reference to this payment' using errcode = '42501';
  end if;
  if person is null or not app_can('payments', 'edit') then
    raise exception 'Your role does not allow reversing payments' using errcode = '42501';
  end if;
  if old.released_at is not null or new.released_at is null or new.released_by is distinct from person
     or (new.id, new.company_id, new.arrival_id, new.scope, new.reference, new.kind, new.added_by, new.added_at)
        is distinct from (old.id, old.company_id, old.arrival_id, old.scope, old.reference, old.kind, old.added_by, old.added_at) then
    raise exception 'Axyon: a reference is released once, and stays as it was' using errcode = 'P0027';
  end if;
  if a.state is distinct from 'reversed' or a.reversed_at is distinct from now() then
    raise exception 'Axyon: a reference is released only as its payment is reversed' using errcode = 'P0027';
  end if;
  new.released_at := now();
  return new;
end $$;

-- ------------------------------------------------------------------- credits, uses and receipts

create or replace function guard_client_credit() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  a arrivals;
begin
  if is_schema_admin() then
    return new;
  end if;
  select * into a from arrivals where id = new.arrival_id and company_id = new.company_id;
  if new.client_id is null or a.id is null then
    raise exception 'Axyon: a credit names its client and the payment it came from' using errcode = '23514';
  end if;
  if person is null then
    if new.created_by is not null or a.origin not in ('paystack', 'mpesa') then
      raise exception 'Axyon: without a person, only money a provider confirmed is held as credit' using errcode = '42501';
    end if;
    return new;
  end if;
  if not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  new.created_by := person;
  -- An archived client's credit: only for money a provider holds, which has nowhere else to go.
  if a.origin in ('hand', 'paste') and exists (select 1 from clients c where c.id = new.client_id and c.company_id = new.company_id and c.archived_at is not null) then
    raise exception 'Axyon: that client is archived' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger client_credits_guard before insert on client_credits for each row execute function guard_client_credit();

-- In this part a credit is used only as it is made: money that came before its invoice. Using a credit
-- made earlier opens with G2-08.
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
  select coalesce(sum(u.amount_minor), 0) into used from client_credit_uses u where u.credit_id = c.id and u.company_id = c.company_id;
  if used + new.amount_minor > c.amount_minor then
    raise exception 'Axyon: that is more than is left of the credit' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger client_credit_uses_guard before insert on client_credit_uses for each row execute function guard_client_credit_use();

/** A credit counts as used only when it was: by a receipt "from credit" of this person, for this amount, posted now by its own entry. */
create or replace function check_credit_used() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (
       select 1 from receipts r join journal_entries e on e.id = r.journal_entry_id and e.company_id = r.company_id
        where r.id = new.receipt_id and r.company_id = new.company_id and r.channel = 'credit' and r.reversed_at is null
          and r.created_by = new.created_by and r.amount_minor = new.amount_minor
          and e.id = new.journal_entry_id and e.source_type = 'credit_applied' and e.source_id = r.id::text and e.posted_at = now()) then
    raise exception 'Axyon: a credit is used by paying an invoice with it' using errcode = '23514';
  end if;
  return null;
end $$;
create constraint trigger client_credit_uses_real after insert on client_credit_uses
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_credit_used();

-- Two sessions settling one invoice go one after the other, so the ceiling below holds between them.
create or replace function lock_company_first() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  return new;
end $$;
create trigger receipts_company_lock before insert on receipts for each row execute function lock_company_first();

-- ------------------------------------------------------------------- the checks at commit

/** An allocation written now, its receipt or credit, and its entry all say the same thing. */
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
begin
  select * into a from arrivals where id = new.arrival_id and company_id = new.company_id;
  select * into e from journal_entries where id = new.journal_entry_id and company_id = new.company_id;
  if e.id is null or e.posted_at is distinct from now() then
    raise exception 'Axyon: what a payment was for is posted as it is decided' using errcode = 'P0027';
  end if;
  -- On the day the money arrived; later only when that day's books are locked.
  if e.entry_date < a.arrived_on or (e.entry_date > a.arrived_on and not exists (select 1 from period_locks p where p.company_id = a.company_id and p.locked_through >= a.arrived_on)) then
    raise exception 'Axyon: a payment is posted on the day it arrived' using errcode = 'P0027';
  end if;
  -- Money a provider or a statement reported is its client's, now and at any later move. (One transfer
  -- typed by hand may pay two clients' invoices, as it always could.)
  if a.origin not in ('hand', 'paste') or arrival_is_evidenced(a.id, a.company_id) then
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
  else
    raise exception 'Axyon: that use of a payment is not open yet' using errcode = 'P0027';
  end if;
  return null;
end $$;
create constraint trigger arrival_allocations_posted after insert on arrival_allocations
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_allocation_posted();

/**
 * An allocation is taken back only by the reversal of its own entry, written now, and only when the money
 * was typed by hand and nobody else has reported it: what a provider confirmed stays where it was put. A
 * client's credit is not taken back yet (guard_arrival refuses the arrival too; this names the reason).
 */
create or replace function check_allocation_reversed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if arrival_is_evidenced(new.arrival_id, new.company_id)
     or not exists (select 1 from arrivals a where a.id = new.arrival_id and a.company_id = new.company_id and a.origin in ('hand', 'paste')) then
    raise exception 'Axyon: money a provider or a statement reported is never reversed away' using errcode = 'P0027';
  end if;
  if new.kind = 'client_credit' then
    raise exception 'Axyon: money held as a client''s credit can''t be taken back yet' using errcode = 'P0027';
  end if;
  if not exists (select 1 from journal_entries e where e.id = new.reversed_by_entry and e.company_id = new.company_id and e.source_type = 'reversal'
                    and e.posted_at = now() and e.reversal_of = new.journal_entry_id) then
    raise exception 'Axyon: a payment''s share is taken back by the reversal of its own entry' using errcode = 'P0027';
  end if;
  return null;
end $$;
create constraint trigger arrival_allocations_taken_back after update on arrival_allocations
  deferrable initially deferred for each row when (new.reversed_at is distinct from old.reversed_at and not journal_writer_is_admin()) execute function check_allocation_reversed();

/** An arrival confirmed out of To confirm: whose it is, in whose name, and still holding its reference. */
create or replace function check_arrival_confirmed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  a arrivals;
  asked invoices;
begin
  select * into a from arrivals where id = new.id and company_id = new.company_id;
  if exists (select 1 from arrival_allocations l join receipts r on r.id = l.receipt_id and r.company_id = l.company_id join invoices i on i.id = r.invoice_id and i.company_id = r.company_id
              where l.arrival_id = a.id and l.company_id = a.company_id and (r.created_by is distinct from a.confirmed_by or i.client_id is distinct from a.client_id))
     or exists (select 1 from arrival_allocations l join client_credits c on c.id = l.credit_id and c.company_id = l.company_id
                 where l.arrival_id = a.id and l.company_id = a.company_id and (c.created_by is distinct from a.confirmed_by or c.client_id is distinct from a.client_id)) then
    raise exception 'Axyon: a payment is confirmed for one client, by the person confirming it' using errcode = 'P0027';
  end if;
  if a.attempt_id is not null then
    -- The payer opened one client's invoice to pay: the money is that client's.
    select i.* into asked from payment_attempts x join invoices i on i.id = x.invoice_id and i.company_id = x.company_id where x.id = a.attempt_id and x.company_id = a.company_id;
    if asked.client_id is distinct from a.client_id
       or (asked.client_id is null and exists (select 1 from arrival_allocations l left join receipts r on r.id = l.receipt_id
                                                where l.arrival_id = a.id and l.company_id = a.company_id and r.invoice_id is distinct from asked.id)) then
      raise exception 'Axyon: this money was paid by another client' using errcode = 'P0027';
    end if;
  end if;
  if not exists (select 1 from arrival_refs l where l.arrival_id = a.id and l.company_id = a.company_id and l.released_at is null) then
    raise exception 'Axyon: a confirmed payment holds its reference' using errcode = 'P0027';
  end if;
  if a.review_case in ('provider_disagrees', 'not_confirmed')
     and not exists (select 1 from arrival_evidence e where e.arrival_id = a.id and e.company_id = a.company_id
                        and (e.rank = 1 or (e.kind = 'typed' and e.added_by = a.confirmed_by))) then
    raise exception 'Axyon: a payment the provider didn''t confirm is confirmed by someone who checked it' using errcode = 'P0027';
  end if;
  return null;
end $$;
create constraint trigger arrivals_confirmed_whole after update on arrivals
  deferrable initially deferred for each row when (old.state = 'to_confirm' and new.state = 'confirmed' and not journal_writer_is_admin()) execute function check_arrival_confirmed();

/** A payment taken back lets go of every reference, and the waiting payment that was refused them holds them. */
create or replace function check_arrival_handed_over() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  waiting uuid;
begin
  if exists (select 1 from arrival_refs l where l.arrival_id = new.id and l.company_id = new.company_id and l.released_at is null) then
    raise exception 'Axyon: a reversed payment lets go of its references' using errcode = 'P0027';
  end if;
  select w.id into waiting from arrivals w where w.company_id = new.company_id and w.clash_arrival_id = new.id and w.state = 'to_confirm' order by w.created_at, w.id limit 1;
  if waiting is not null and exists (
       select 1 from arrival_refs was where was.arrival_id = new.id and was.company_id = new.company_id and was.released_at = now()
          and not exists (select 1 from arrival_refs l where l.company_id = was.company_id and l.scope = was.scope and l.reference = was.reference and l.arrival_id = waiting and l.released_at is null)) then
    raise exception 'Axyon: the reference goes to the payment waiting with it' using errcode = 'P0027';
  end if;
  return null;
end $$;
create constraint trigger arrivals_handed_over after update on arrivals
  deferrable initially deferred for each row when (old.state = 'confirmed' and new.state = 'reversed' and not journal_writer_is_admin()) execute function check_arrival_handed_over();

/** A receipt rests on money: its share of an arrival, or a client's credit used. And no invoice is settled beyond its total. */
create or replace function check_receipt_backed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  i invoices;
  e journal_entries;
  settled bigint;
  tax bigint := new.withheld_income_tax_minor + new.withheld_vat_minor;
begin
  select * into i from invoices where id = new.invoice_id and company_id = new.company_id;
  if i.currency <> 'KES' then
    raise exception 'Axyon: only an invoice in Kenya shillings is paid here yet' using errcode = '23514';
  end if;
  if new.channel = 'credit' then
    select * into e from journal_entries where id = new.journal_entry_id and company_id = new.company_id;
    if new.arrival_id is not null or new.number is not null or e.source_type is distinct from 'credit_applied' or e.source_id is distinct from new.id::text or e.posted_at is distinct from now()
       or e.entry_date <> new.receipt_date
       or (select coalesce(sum(u.amount_minor), 0) from client_credit_uses u where u.receipt_id = new.id and u.company_id = new.company_id) <> new.amount_minor then
      raise exception 'Axyon: a credit used on an invoice is a credit the client had' using errcode = '23514';
    end if;
  elsif not exists (select 1 from arrival_allocations l where l.receipt_id = new.id and l.company_id = new.company_id and l.arrival_id = new.arrival_id and l.amount_minor = new.amount_minor) then
    raise exception 'Axyon: a receipt is a share of money that arrived' using errcode = '23514';
  end if;
  select coalesce(sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor), 0) + i.credited_minor into settled
    from receipts r where r.invoice_id = i.id and r.company_id = i.company_id and r.reversed_at is null;
  -- KES 1 over: the payer's rounding, which a payment in full has always been allowed.
  if settled > i.gross_minor + 100 then
    raise exception 'Axyon: % can''t be paid beyond its total', i.number using errcode = '23514';
  end if;
  -- Tax the client kept back is never typed: with it, this one payment comes to the whole invoice. And it
  -- is never more than tax could be: the invoice's VAT, and a fifth of the rest (a ceiling, not the rate).
  if tax > 0 and (abs(new.amount_minor + tax - i.gross_minor) > 100 or settled <> new.amount_minor + tax
       or new.withheld_vat_minor > i.vat_minor or new.withheld_income_tax_minor * 5 > i.net_minor + 500) then
    raise exception 'Axyon: that is not tax a client keeps back from this invoice' using errcode = '23514';
  end if;
  return null;
end $$;
create constraint trigger receipts_backed after insert on receipts
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_receipt_backed();

create or replace function check_credit_backed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from arrival_allocations l where l.credit_id = new.id and l.company_id = new.company_id and l.arrival_id = new.arrival_id and l.amount_minor = new.amount_minor) then
    raise exception 'Axyon: a credit is a share of money that arrived' using errcode = '23514';
  end if;
  return null;
end $$;
create constraint trigger client_credits_backed after insert on client_credits
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_credit_backed();

-- ------------------------------------------------------------------- payment attempts

-- An attempt is the provider's story: only system work writes it. A person closes a held one, together
-- with what closes it: its arrival decided, or, when it has none, a receipt for its invoice or a reason.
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
      if not ((a.state = 'confirmed' and a.confirmed_at = now()) or (a.state = 'set_aside' and a.set_aside_reason = 'duplicate_of' and a.set_aside_at = now())) then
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
create trigger payment_attempts_guard before insert or update on payment_attempts for each row execute function guard_payment_attempt();

/**
 * An online payment still to be explained that has no arrival: held, or closed by a payment typed by
 * hand that was reversed since, with nothing live holding its reference. (Money in another currency is
 * closed that way.) The attempt stays closed; the list and Home ask this.
 */
create or replace function held_without_arrival(a payment_attempts) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  if a.status not in ('needs_review', 'resolved') or exists (select 1 from arrivals x where x.company_id = a.company_id and x.attempt_id = a.id) then
    return false;
  end if;
  return a.status = 'needs_review' or (
    exists (select 1 from receipts r where r.id = a.receipt_id and r.company_id = a.company_id and r.reversed_at is not null)
    and not exists (select 1 from arrival_refs l where l.company_id = a.company_id and l.released_at is null
                       and l.reference in (regexp_replace(upper(a.reference), '[^A-Z0-9]', '', 'g'), regexp_replace(upper(a.provider_reference), '[^A-Z0-9]', '', 'g'))));
end $$;

-- ------------------------------------------------------------------- the ledger's rules

/**
 * `other_receipt`: money that arrived and pays no invoice. What it was for decides the rule, in a
 * function named arrival_posting_rule_<kind of allocation>(journal_entries); a kind with none is
 * refused. This part adds the client's credit. A later part adds its kind and re-creates nothing.
 */
create or replace function journal_rule_other_receipt(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  k text;
  n int;
  rule regprocedure;
begin
  if app_user_id() is null or not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  select min(l.kind), count(*) into k, n from arrival_allocations l where l.company_id = e.company_id and l.journal_entry_id = e.id;
  if n <> 1 then
    raise exception 'Axyon: this entry records one use of money that arrived' using errcode = '23514';
  end if;
  rule := to_regprocedure(format('public.arrival_posting_rule_%s(public.journal_entries)', k));
  if rule is null or not exists (
       select 1 from pg_proc p join pg_class t on t.oid = 'public.journal_entries'::regclass where p.oid = rule and p.proowner = t.relowner) then
    raise exception 'Axyon: nothing posts money received as "%" yet, so this is refused', k using errcode = '42501';
  end if;
  execute format('select public.%I($1)', 'arrival_posting_rule_' || k) using e;
end $$;

/** Money held as a client's credit, by the person deciding it: into the account it arrived in, against 2025, and nothing else. */
create or replace function arrival_posting_rule_client_credit(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  c client_credits;
  account text;
begin
  if me is null or not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  select * into c from client_credits where id = journal_uuid(e.source_id) and company_id = e.company_id;
  select m.ledger_account into account from arrivals a join money_accounts m on m.id = a.money_account_id and m.company_id = a.company_id where a.id = c.arrival_id and a.company_id = c.company_id;
  if c.id is null or c.journal_entry_id is distinct from e.id or c.created_by is distinct from me or e.prepared_by is distinct from me or e.approved_by is not null
     or e.document_id is not null or account is null
     or (select count(*) from journal_lines l where l.entry_id = e.id) <> 2 or journal_total(e.id) <> c.amount_minor
     or journal_side(e.id, array[account]) <> c.amount_minor or journal_side(e.id, array['2025']) <> -c.amount_minor or journal_strays(e.id, array[account, '2025']) then
    raise exception 'Axyon: a credit entry records a client''s credit made now, by the person making it, for its amount' using errcode = '23514';
  end if;
end $$;

/** `credit_applied`: a client's credit used on an invoice, by this person, now. Tax only when the whole payment went to invoices. */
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
       - (select coalesce(sum(l.amount_minor), 0) from arrival_allocations l where l.arrival_id = c.arrival_id and l.company_id = c.company_id and l.kind = 'invoice')
       - (select coalesce(sum(x.amount_minor), 0) from client_credit_uses x join client_credits y on y.id = x.credit_id and y.company_id = x.company_id where y.arrival_id = c.arrival_id and y.company_id = c.company_id) > 100 then
    raise exception 'Axyon: tax kept back is booked only when the whole payment went to invoices' using errcode = '23514';
  end if;
end $$;

-- ------------------------------------------------------------------- who sees arrivals

-- Beside company_isolation: money coming in is seen by those who work with it, and by system work.
create policy arrivals_seen on arrivals as restrictive for select using ((select app_user_id() is null
  or app_can('payments', 'view') or app_can('payments', 'create') or app_can('payments', 'edit') or app_can('banking', 'view') or app_can('banking', 'edit')));

-- ------------------------------------------------------------------- held payments still without an arrival

create policy worker_scan on arrivals for select to current_user using (current_setting('app.worker_scan', true) = 'payments');

/** Held online payments whose amount is known and that have no arrival (making it failed, or the API before this migration held them). Ids only, for the worker. */
create or replace function due_held_payments(p_limit int, p_per_company int) returns table (company_id uuid, attempt_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_limit not between 1 and 1000 or p_per_company not between 1 and 1000 then
    raise exception 'Axyon: limits out of range' using errcode = '22023';
  end if;
  perform set_config('app.worker_scan', 'payments', true);
  return query
    select d.company_id, d.id from (
      select a.company_id, a.id, a.updated_at, row_number() over (partition by a.company_id order by a.updated_at, a.id) as n
        from payment_attempts a cross join lateral held_payment_facts(a) f
       where a.status = 'needs_review' and f.held_amount is not null
         and not exists (select 1 from arrivals x where x.company_id = a.company_id and x.attempt_id = a.id)
    ) d
    where d.n <= p_per_company
    order by d.updated_at, d.id
    limit p_limit;
  perform set_config('app.worker_scan', '', true);
end $$;
revoke all on function due_held_payments(int, int) from public;
grant execute on function due_held_payments(int, int) to axyon_worker;
create index payment_attempts_held on payment_attempts (company_id, updated_at) where status = 'needs_review';

-- ------------------------------------------------------------------- backfill
--
-- FORCE is lifted only inside this transaction, as 0027 does: the tables stay locked until it ends.
do $$
declare
  forced text[] := array['payment_attempts', 'payment_events', 'money_accounts', 'arrivals', 'arrival_refs', 'arrival_evidence', 'arrival_allocations', 'receipts', 'client_credits', 'document_events'];
  t text;
  a record;
  left_over int;
begin
  foreach t in array forced loop
    execute format('alter table %I no force row level security', t);
  end loop;
  for a in select id, updated_at from payment_attempts where status = 'needs_review' order by company_id, updated_at, id loop
    perform arrive_held_payment(a.id, (a.updated_at at time zone 'Africa/Nairobi')::date);
  end loop;
  select count(*) into left_over from payment_attempts x cross join lateral held_payment_facts(x) f
   where x.status = 'needs_review' and f.held_amount is not null
     -- With no account of that kind in use there is nowhere for it to arrive: it stays listed, and the
     -- worker makes its arrival once there is one.
     and exists (select 1 from money_accounts m where m.company_id = x.company_id and m.kind = x.provider and m.archived_at is null)
     and (select count(*) from arrivals r where r.company_id = x.company_id and r.attempt_id = x.id and r.state = 'to_confirm' and r.amount_minor = f.held_amount) <> 1;
  if left_over > 0 then
    raise exception 'Backfill left % held online payments without an arrival', left_over;
  end if;
  set constraints all immediate;
  foreach t in array forced loop
    execute format('alter table %I force row level security', t);
  end loop;
end $$;

commit;
