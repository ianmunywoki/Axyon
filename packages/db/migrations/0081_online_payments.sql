-- 0081: online payments made safe to switch on (part G2-03; docs/DECISIONS.md, "Paystack live"). Nothing here
-- switches anything on: the deployment's own setting (AXYON_ONLINE_PAYMENTS) stays off. From here on:
--
--   * A payment made in test mode never reaches the books. Each attempt keeps the mode it was started in
--     (`test`, `live`; `before` for what was there already), and one paid in test mode ends as `tested`.
--   * Keys have a table of their own, `payment_keys`: one row for each time keys are put in, never changed.
--     An attempt keeps the key it was started with. A replaced key stays, sealed, until its work is done; its
--     signing secret goes at once. No key is moved here (a sealed key is bound to where it was): the owner puts
--     them in again. The old columns take no more keys, and `paystack_enabled` can't be true again, so the API
--     from before this migration finds online payments off.
--   * New keys, another payout account, going live, and opening to every client each need the owner's
--     authenticator code: `step_ups`, written as sign-in's own role, one for one change, spent with it.
--   * Off, test, live on invoices the owner names, live for everyone: `payment_settings`, each step kept in
--     `payment_live_steps`.
--   * A payment at Paystack that Axyon didn't start is kept (`paystack_charges`) and waits in To confirm.
--   * What Paystack sends is worked on until it has an answer, however often the API restarts.
--   * An invoice with no client record, or not in shillings, isn't paid online.
--   * Safaricom's own prompt stays shut: `mpesa_live_since` can't be set by anyone who signs in.
--
-- Re-created whole, with one change each: guard_attempt_figures (0046), guard_attempt_moves (0058),
-- journal_rule_receipt (0060), due_payment_checks (0027), due_settlement_syncs (0046).
-- Forward-safe: new tables and columns. It turns off what is on in payment_settings, and changes no books.

begin;

-- ------------------------------------------------------------------- one question for every guard

/** Work with nobody signed in: the worker, and what a provider tells Axyon. Separate database logins change this one function. */
create or replace function is_system_work() returns boolean
language sql stable set search_path = public, pg_temp as $$ select app_user_id() is null and app_company_id() is not null $$;

create or replace function payment_change_mark(p_words text) returns bytea
language sql immutable set search_path = public, pg_temp as $$ select sha256(convert_to(p_words, 'UTF8')) $$;

-- ------------------------------------------------------------------- the authenticator code, for one change

-- When this person's second step was last weakened: a new authenticator, or a recovery code spent. For a day
-- after either, no code of theirs changes how clients pay.
alter table user_credentials add column second_step_weak_at timestamptz;

create or replace function note_authenticator_changed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if old.totp_enabled and new.totp_secret is distinct from old.totp_secret then
    new.second_step_weak_at := now();
  end if;
  return new;
end $$;
create trigger user_credentials_weakened before update on user_credentials for each row execute function note_authenticator_changed();

create or replace function note_recovery_code_spent() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  update user_credentials set second_step_weak_at = now() where user_id = new.user_id;
  return null;
end $$;
create trigger recovery_codes_weakened after update of used_at on recovery_codes for each row when (old.used_at is null and new.used_at is not null) execute function note_recovery_code_spent();

create table step_ups (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  user_id     uuid not null references users(id),
  session_id  uuid not null references sessions(id),
  purpose     text not null check (purpose in ('payment_keys', 'payout_account', 'go_live', 'open_to_clients')),
  -- What is to change, as payment_change_mark() gives it.
  digest      bytea not null check (length(digest) = 32),
  given_at    timestamptz not null default now(),
  used_at     timestamptz
);
create index step_ups_person on step_ups (company_id, user_id, given_at);
alter table step_ups enable row level security;
alter table step_ups force row level security;
create policy given on step_ups for insert to axyon_auth with check (true);
create policy own on step_ups to axyon_app using (company_id = app_company_id() and user_id = app_user_id()) with check (company_id = app_company_id() and user_id = app_user_id());
grant insert on step_ups to axyon_auth;
grant select, update (used_at) on step_ups to axyon_app;

create or replace function guard_step_up() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if old.used_at is not null or old.user_id is distinct from app_user_id() or old.session_id::text is distinct from nullif(current_setting('app.session_id', true), '')
       or old.given_at <= now() - interval '5 minutes' then
      raise exception 'Axyon: that code has been used, or was for something else' using errcode = '42501';
    end if;
    new.used_at := now();
    return new;
  end if;
  if not exists (select 1 from sessions s where s.id = new.session_id and s.user_id = new.user_id and s.mfa_passed and s.revoked_at is null and s.second_step_method is distinct from 'recovery_code') then
    raise exception 'Axyon: a code is given in a session signed in with the authenticator' using errcode = '42501';
  end if;
  if not exists (select 1 from user_credentials c where c.user_id = new.user_id and c.totp_enabled and (c.second_step_weak_at is null or c.second_step_weak_at <= now() - interval '24 hours')) then
    raise exception 'Axyon: not within a day of a new authenticator or a recovery code' using errcode = '42501';
  end if;
  new.given_at := now();
  new.used_at := null;
  return new;
end $$;
create trigger step_ups_guard before insert or update on step_ups for each row execute function guard_step_up();
create trigger step_ups_no_delete before delete on step_ups for each row execute function forbid_change();
create trigger step_ups_no_truncate before truncate on step_ups for each statement execute function forbid_change();

-- ------------------------------------------------------------------- keys

create table payment_keys (
  id              uuid primary key,
  company_id      uuid not null references companies(id),
  mode            text not null check (mode in ('test', 'live')),
  -- Sealed by the API (AES-GCM) and bound to this company and this row. Empty once its work is done.
  secret_sealed   text,
  signing_sealed  text,
  public_key      text check (public_key is null or public_key ~ '^pk_(test|live)_[A-Za-z0-9]{10,100}$'),
  last4           text not null check (length(last4) = 4),
  -- One-way marks of the two secrets, keyed with the server's own: to see the same key twice, and to tie a code to it.
  key_mark        bytea not null check (length(key_mark) = 32),
  signing_mark    bytea check (signing_mark is null or length(signing_mark) = 32),
  -- The address of the server it was put into. A copy of the database somewhere else calls nobody.
  address         text not null check (length(address) between 8 and 200),
  added_by        uuid not null references users(id),
  added_at        timestamptz not null default now(),
  retired_at      timestamptz,
  emptied_at      timestamptz,
  -- The last message signed with this row's own signing secret and a time.
  message_at      timestamptz,
  -- Paystack said no to this key. Cleared by the next answer.
  refused_at      timestamptz,
  -- Payments at Paystack have been listed up to here.
  listed_through  timestamptz,
  unique (id, company_id),
  check ((emptied_at is null) = (secret_sealed is not null)),
  check (emptied_at is null or retired_at is not null),
  check (retired_at is null or signing_sealed is null),
  check (public_key is null or public_key like 'pk_' || mode || '_%')
);
create unique index payment_keys_present on payment_keys (company_id, mode) where retired_at is null;
create unique index payment_keys_once on payment_keys (key_mark) where retired_at is null;

create table payment_live_steps (
  id          bigint generated always as identity primary key,
  company_id  uuid not null references companies(id),
  step        text not null check (step in ('keys', 'payout_account', 'on', 'live', 'open', 'invoices', 'test', 'off')),
  -- The key or the account it is about.
  about       uuid,
  step_up_id  uuid references step_ups(id),
  by_user     uuid not null references users(id),
  at          timestamptz not null default now(),
  -- The list as it stood when the company went live.
  list        jsonb,
  address     text,
  check ((step in ('keys', 'payout_account', 'live', 'open')) = (step_up_id is not null)),
  check ((step in ('keys', 'payout_account', 'live', 'open')) = (about is not null))
);
create unique index payment_live_steps_code on payment_live_steps (step_up_id) where step_up_id is not null;
create index payment_live_steps_company on payment_live_steps (company_id, id);

alter table payment_settings
  add column paystack_on           boolean not null default false,
  add column paystack_live_since   timestamptz,
  add column paystack_live_by      uuid references users(id),
  add column paystack_live_key     uuid,
  add column paystack_open_since   timestamptz,
  add column paystack_open_by      uuid references users(id),
  -- The one invoice the owner tries test payments on, and those offered while live is a trial.
  add column test_invoice_id       uuid,
  add column trial_invoice_ids     uuid[] not null default '{}' check (cardinality(trial_invoice_ids) <= 20),
  add column mpesa_live_since      timestamptz,
  add constraint payment_settings_live_key foreign key (paystack_live_key, company_id) references payment_keys (id, company_id),
  add constraint payment_settings_test_invoice foreign key (test_invoice_id, company_id) references invoices (id, company_id),
  add constraint payment_settings_live check ((paystack_live_since is null) = (paystack_live_key is null) and (paystack_live_since is null) = (paystack_live_by is null)
    and (paystack_live_since is null or (paystack_on and paystack_payout_account is not null))),
  add constraint payment_settings_open check ((paystack_open_since is null) = (paystack_open_by is null) and (paystack_open_since is null or paystack_live_since is not null));

do $$
begin
  alter table payment_settings disable trigger payment_settings_owner;
  alter table payment_settings no force row level security;
  update payment_settings set paystack_enabled = false, mpesa_enabled = false;
  alter table payment_settings force row level security;
  alter table payment_settings enable trigger payment_settings_owner;
end $$;

/** Which key takes this company's payments now: the live one while it is live, else the test one. Null: none. */
create or replace function present_payment_key(p_company uuid) returns payment_keys
language sql stable set search_path = public, pg_temp as $$
  select k.* from payment_settings s join payment_keys k on k.company_id = s.company_id and k.retired_at is null
     and case when s.paystack_live_since is not null then k.id = s.paystack_live_key else k.mode = 'test' end
   where s.company_id = p_company and s.paystack_on
$$;

-- ------------------------------------------------------------------- attempts know their mode and key

alter table payment_attempts
  add column mode      text not null default 'before' check (mode in ('before', 'test', 'live')),
  add column key_id    uuid,
  add column asked_at  timestamptz,
  -- The client came back, or Paystack sent word: asked about before the rest.
  add column signs_at  timestamptz,
  add constraint payment_attempts_key foreign key (key_id, company_id) references payment_keys (id, company_id),
  add constraint payment_attempts_mode check ((mode = 'before') <= (key_id is null) and (mode <> 'before' and provider = 'paystack') <= (key_id is not null));
alter table payment_attempts drop constraint payment_attempts_status_check;
alter table payment_attempts add constraint payment_attempts_status_check check (status in
  ('created', 'pending', 'unsure', 'succeeded', 'tested', 'failed', 'expired', 'needs_review', 'resolved', 'dismissed'));
alter table payment_attempts add constraint payment_attempts_tested check (status <> 'tested' or (mode = 'test' and receipt_id is null));
grant update (asked_at, signs_at) on payment_attempts to axyon_app;
create index payment_attempts_open on payment_attempts (company_id, invoice_id) where provider = 'paystack' and status in ('created', 'pending', 'unsure');
create index payment_attempts_of_key on payment_attempts (key_id, status) where key_id is not null;

/**
 * An online payment starts only where the company offers one: its mode and its key are written here, never by
 * the writer. Named to run before the guards that were there.
 */
create or replace function guard_attempt_start() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  s payment_settings;
  k payment_keys;
  i invoices;
begin
  if is_schema_admin() then
    return new;
  end if;
  if not is_system_work() then
    raise exception 'Axyon: an online payment is started by the client paying it' using errcode = '42501';
  end if;
  select * into s from payment_settings where company_id = new.company_id;
  select * into i from invoices where id = new.invoice_id and company_id = new.company_id;
  if s.company_id is null or i.id is null then
    raise exception 'Axyon: this company takes no online payments' using errcode = 'P0081';
  end if;
  -- Anything beyond what is owed would have nowhere to go (a credit needs a client), and shillings are all that is asked for.
  if i.client_id is null or coalesce(to_jsonb(i)->>'currency', 'KES') <> 'KES' then
    raise exception 'Axyon: this invoice is not paid online' using errcode = 'P0081', constraint = 'not_online';
  end if;
  new.asked_at := null;
  new.signs_at := null;
  if new.provider = 'mpesa' then
    if s.mpesa_live_since is null then
      raise exception 'Axyon: the M-Pesa prompt is not open' using errcode = 'P0081';
    end if;
    new.mode := case when s.mpesa_live then 'live' else 'test' end;
    new.key_id := null;
    return new;
  end if;
  k := present_payment_key(new.company_id);
  if k.id is null or k.refused_at is not null then
    raise exception 'Axyon: Paystack is off, or refuses this company''s key' using errcode = 'P0081';
  end if;
  if (k.mode = 'test' and new.invoice_id is distinct from s.test_invoice_id)
     or (k.mode = 'live' and s.paystack_open_since is null and not (new.invoice_id = any (s.trial_invoice_ids))) then
    raise exception 'Axyon: online payment is not offered on this invoice' using errcode = 'P0081';
  end if;
  if (select count(*) from payment_attempts a where a.company_id = new.company_id and a.invoice_id = new.invoice_id and a.provider = 'paystack' and a.status in ('created', 'pending', 'unsure')) >= 3 then
    raise exception 'Axyon: three payments are open on this invoice already' using errcode = 'P0081', constraint = 'too_many_open';
  end if;
  new.mode := k.mode;
  new.key_id := k.id;
  return new;
end $$;
create trigger payment_attempts_0_start before insert on payment_attempts for each row execute function guard_attempt_start();

-- 0046's: a test payment is final too.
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
  if old.status = 'tested' and (new.status, new.detail, new.receipt_id) is distinct from (old.status, old.detail, old.receipt_id) then
    raise exception 'Axyon: a test payment stays as it was' using errcode = '23514';
  end if;
  if old.status = 'succeeded' and ((new.status, new.receipt_id) is distinct from (old.status, old.receipt_id)
       or (old.provider = 'paystack' and (new.detail, new.provider_reference, new.checkout_id) is distinct from (old.detail, old.provider_reference, old.checkout_id))) then
    raise exception 'Axyon: a payment the provider confirmed stays as it was' using errcode = '23514';
  end if;
  return new;
end $$;

-- 0058's: a test payment ends as one, is final, and is never money.
create or replace function guard_attempt_moves() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if me is not null and not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'created' or new.receipt_id is not null or new.provider_reference is not null or new.checkout_id is not null then
      raise exception 'An online payment begins as just started' using errcode = '42501';
    end if;
    return new;
  end if;
  if me is not null and not (old.status = 'needs_review' and new.status in ('resolved', 'dismissed')) then
    raise exception 'A person closes an online payment that was held for them, and nothing else' using errcode = '42501';
  end if;
  if new.status is distinct from old.status then
    if old.status in ('succeeded', 'tested', 'resolved', 'dismissed') then
      raise exception 'An online payment that was settled stays so' using errcode = '42501';
    end if;
    if me is null and new.status in ('resolved', 'dismissed') then
      raise exception 'An online payment held for a person is closed by one' using errcode = '42501';
    end if;
    if new.status = 'tested' and (me is not null or new.mode <> 'test' or new.receipt_id is not null) then
      raise exception 'Only a payment made in test mode is a test' using errcode = '42501';
    end if;
    if new.status = 'succeeded' and new.mode = 'test' then
      raise exception 'A test payment is never recorded as money' using errcode = '42501';
    end if;
    if new.status = 'succeeded' and not exists (
         select 1 from arrival_evidence x where x.company_id = new.company_id and x.attempt_id = new.id and x.kind = 'provider') then
      raise exception 'An online payment succeeds with the money that arrived' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

-- 0060's: nothing recorded without a person rests on a test.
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
                    and p.status = 'succeeded' and p.mode <> 'test' and p.updated_at = now() and p.invoice_id::text is not distinct from e.document_id))) then
    raise exception 'Axyon: without a person, only a payment a provider confirmed to Axyon is recorded' using errcode = '42501';
  end if;
end $$;

-- ------------------------------------------------------------------- who changes how clients pay

/**
 * What the owner did, kept for good. The code is spent here, against exactly this change: the new keys' marks,
 * the account, or the key that goes live.
 */
create or replace function guard_live_step() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  k payment_keys;
  want text;
  mark bytea;
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_is_company_owner() or new.company_id is distinct from app_company_id() then
    raise exception 'Only the company owner can change how clients pay online' using errcode = '42501';
  end if;
  new.by_user := app_user_id();
  new.at := now();
  if new.step in ('keys', 'live', 'open') then
    select * into k from payment_keys where id = new.about and company_id = new.company_id and retired_at is null;
    if k.id is null then
      raise exception 'Axyon: those keys are not in use' using errcode = 'P0081';
    end if;
  end if;
  if new.step = 'keys' then
    want := 'payment_keys';
    mark := payment_change_mark('keys:' || encode(k.key_mark, 'hex') || ':' || coalesce(encode(k.signing_mark, 'hex'), 'none'));
  elsif new.step = 'payout_account' then
    want := 'payout_account';
    mark := payment_change_mark('payout:' || new.about::text);
  elsif new.step = 'live' then
    want := 'go_live';
    mark := payment_change_mark('live:' || new.about::text);
    if new.list is null or new.address is distinct from k.address then
      raise exception 'Axyon: going live keeps the list, and the address' using errcode = 'P0081';
    end if;
  elsif new.step = 'open' then
    want := 'open_to_clients';
    mark := payment_change_mark('open:' || new.about::text);
  else
    return new;
  end if;
  update step_ups set used_at = now()
   where id = new.step_up_id and company_id = new.company_id and user_id = app_user_id() and purpose = want and digest = mark and used_at is null;
  if not found then
    raise exception 'Axyon: this change needs the owner''s code, given for it' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger payment_live_steps_guard before insert on payment_live_steps for each row execute function guard_live_step();
create trigger payment_live_steps_append_only before update or delete on payment_live_steps for each row execute function forbid_change();
create trigger payment_live_steps_no_truncate before truncate on payment_live_steps for each statement execute function forbid_change();

/** The owner did this, just now, in this transaction. */
create or replace function live_step_now(p_company uuid, p_step text, p_about uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from payment_live_steps s where s.company_id = p_company and s.step = p_step and s.about is not distinct from p_about and s.at = now() and s.by_user = app_user_id())
$$;

/** Is there still something to ask Paystack with this key: a payment open or held, one it hasn't paid out, or a dispute. */
create or replace function payment_key_needed(p_key uuid) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
declare
  k payment_keys;
begin
  select * into k from payment_keys where id = p_key;
  if k.id is null then
    raise exception 'Axyon: no such key' using errcode = 'P0081';
  end if;
  return exists (select 1 from payment_attempts a where a.key_id = k.id and a.company_id = k.company_id and a.status in ('created', 'pending', 'unsure', 'needs_review'))
      or exists (select 1 from payment_attempts a join arrival_evidence x on x.attempt_id = a.id and x.company_id = a.company_id
                   join arrivals v on v.id = x.arrival_id and v.company_id = x.company_id
                  where a.key_id = k.id and a.company_id = k.company_id and k.mode = 'live' and v.state in ('to_confirm', 'awaiting_approval', 'confirmed', 'parked')
                    and not exists (select 1 from settlement_charges c where c.company_id = v.company_id and c.arrival_id = v.id))
      or exists (select 1 from paystack_charges p left join arrivals v on v.id = p.arrival_id and v.company_id = p.company_id
                  where p.key_id = k.id and p.company_id = k.company_id and (v.id is null or v.state in ('to_confirm', 'awaiting_approval', 'confirmed', 'parked'))
                    and p.currency = 'KES' and not exists (select 1 from settlement_charges c where c.company_id = p.company_id and c.arrival_id = p.arrival_id))
      or (k.mode = 'live' and exists (select 1 from payment_disputes d where d.company_id = k.company_id and d.resolved_at is null));
end $$;

create or replace function guard_payment_key() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if not app_is_company_owner() or new.company_id is distinct from app_company_id() then
      raise exception 'Only the company owner can change how clients pay online' using errcode = '42501';
    end if;
    new.added_by := app_user_id();
    new.added_at := now();
    new.retired_at := null;
    new.emptied_at := null;
    new.message_at := null;
    new.refused_at := null;
    new.listed_through := null;
    return new;
  end if;
  if is_system_work() then
    -- What Paystack's answers tell of the key, and the secret once there is nothing left to ask with it.
    if new.retired_at is distinct from old.retired_at or new.signing_sealed is distinct from old.signing_sealed or (new.message_at is distinct from old.message_at and old.signing_sealed is null) then
      raise exception 'Axyon: keys are changed by the company''s owner' using errcode = '42501';
    end if;
    if new.secret_sealed is distinct from old.secret_sealed then
      if new.secret_sealed is not null or old.retired_at is null or payment_key_needed(old.id) then
        raise exception 'Axyon: a key is kept while there is something to ask with it' using errcode = 'P0081';
      end if;
      new.emptied_at := now();
    end if;
    return new;
  end if;
  if not app_is_company_owner() then
    raise exception 'Only the company owner can change how clients pay online' using errcode = '42501';
  end if;
  if old.retired_at is not null or new.retired_at is null
     or (to_jsonb(new) - '{retired_at,signing_sealed}'::text[]) is distinct from (to_jsonb(old) - '{retired_at,signing_sealed}'::text[]) then
    raise exception 'Axyon: keys are replaced, never changed' using errcode = '42501';
  end if;
  if exists (select 1 from payment_settings s where s.company_id = old.company_id and s.paystack_live_key = old.id) then
    raise exception 'Axyon: the company stops being live before its key goes' using errcode = 'P0081';
  end if;
  new.retired_at := now();
  new.signing_sealed := null;
  return new;
end $$;
create trigger payment_keys_guard before insert or update on payment_keys for each row execute function guard_payment_key();
create trigger payment_keys_no_delete before delete on payment_keys for each row execute function forbid_change();
create trigger payment_keys_no_truncate before truncate on payment_keys for each statement execute function forbid_change();

create or replace function check_payment_key_decided() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not is_schema_admin() and not live_step_now(new.company_id, 'keys', new.id) then
    raise exception 'Axyon: new keys need the owner''s code' using errcode = '42501';
  end if;
  return null;
end $$;
create constraint trigger payment_keys_decided after insert on payment_keys deferrable initially deferred for each row execute function check_payment_key_decided();

/** The switch: what the owner may change in payment_settings, and with what. (assert_payment_owner has asked who.) */
create or replace function guard_payment_switch() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  was payment_settings;
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_is_company_owner() then
    raise exception 'Only the company owner can change how clients pay online' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    was := old;
  else
    was.paystack_on := false; was.trial_invoice_ids := '{}'; was.paystack_live := false; was.paystack_secret_live := false;
  end if;
  -- Before 0081 keys were kept here. Nothing writes them any more, the older API included.
  if new.paystack_enabled or (new.paystack_public_key, new.paystack_secret_sealed, new.paystack_secret_last4, new.paystack_signing_sealed, new.paystack_live, new.paystack_secret_live)
       is distinct from (was.paystack_public_key, was.paystack_secret_sealed, was.paystack_secret_last4, was.paystack_signing_sealed, was.paystack_live, was.paystack_secret_live) then
    raise exception 'Axyon: Paystack keys are kept in payment_keys' using errcode = 'P0081';
  end if;
  if new.mpesa_live_since is distinct from was.mpesa_live_since or (new.mpesa_enabled and new.mpesa_live_since is null) then
    raise exception 'Axyon: the M-Pesa prompt is not open' using errcode = 'P0081';
  end if;
  if new.paystack_payout_account is distinct from was.paystack_payout_account and not live_step_now(new.company_id, 'payout_account', new.paystack_payout_account) then
    raise exception 'Axyon: another payout account needs the owner''s code' using errcode = '42501';
  end if;
  if new.paystack_on and not exists (select 1 from payment_keys k where k.company_id = new.company_id and k.retired_at is null) then
    raise exception 'Axyon: keys come before the switch' using errcode = 'P0081';
  end if;
  if new.paystack_live_since is null then
    new.paystack_live_by := null; new.paystack_live_key := null; new.paystack_open_since := null; new.paystack_open_by := null;
  elsif (new.paystack_live_since, new.paystack_live_key, new.paystack_live_by) is distinct from (was.paystack_live_since, was.paystack_live_key, was.paystack_live_by) then
    if was.paystack_live_since is not null or not live_step_now(new.company_id, 'live', new.paystack_live_key)
       or not exists (select 1 from payment_keys k where k.id = new.paystack_live_key and k.company_id = new.company_id and k.mode = 'live' and k.retired_at is null and k.signing_sealed is not null)
       or not exists (select 1 from money_accounts m where m.id = new.paystack_payout_account and m.company_id = new.company_id and m.archived_at is null) then
      raise exception 'Axyon: going live needs live keys, the signing secret, a payout account and the owner''s code' using errcode = 'P0081';
    end if;
    new.paystack_live_since := now();
    new.paystack_live_by := app_user_id();
    new.paystack_open_since := null;
    new.paystack_open_by := null;
  end if;
  if new.paystack_open_since is not null and (new.paystack_open_since, new.paystack_open_by) is distinct from (was.paystack_open_since, was.paystack_open_by) then
    if was.paystack_open_since is not null or was.paystack_live_since is null or not live_step_now(new.company_id, 'open', new.paystack_live_key) then
      raise exception 'Axyon: opening to every client comes after live, and needs the owner''s code' using errcode = 'P0081';
    end if;
    new.paystack_open_since := now();
    new.paystack_open_by := app_user_id();
  end if;
  if exists (select 1 from unnest(new.trial_invoice_ids) t(id) where not exists (select 1 from invoices i where i.id = t.id and i.company_id = new.company_id)) then
    raise exception 'Axyon: that invoice is not this company''s' using errcode = 'P0081';
  end if;
  return new;
end $$;
create trigger payment_settings_switch before insert or update on payment_settings for each row execute function guard_payment_switch();

-- ------------------------------------------------------------------- charges Axyon didn't start

create table paystack_charges (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  key_id       uuid not null,
  -- Paystack's own number for the payment: one payment, one number.
  provider_id  text not null check (provider_id ~ '^[0-9]{1,20}$'),
  reference    text not null check (length(reference) between 1 and 100),
  amount_minor bigint not null check (amount_minor > 0),
  currency     text not null check (currency ~ '^[A-Z]{3}$'),
  fee_minor    bigint check (fee_minor is null or fee_minor between 0 and amount_minor),
  channel      text check (channel is null or length(channel) <= 40),
  paid_on      date not null,
  -- The message that told of it; empty when Axyon found it in Paystack's list.
  event_id     bigint,
  arrival_id   uuid,
  told_at      timestamptz not null default now(),
  unique (company_id, provider_id),
  foreign key (key_id, company_id) references payment_keys (id, company_id),
  foreign key (event_id, company_id) references payment_events (id, company_id),
  foreign key (arrival_id, company_id) references arrivals (id, company_id)
);
create index paystack_charges_arrival on paystack_charges (company_id, arrival_id) where arrival_id is not null;

create or replace function guard_paystack_charge() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not is_system_work() then
    raise exception 'Axyon: only what Paystack says is written here' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if not exists (select 1 from payment_keys k where k.id = new.key_id and k.company_id = new.company_id and k.mode = 'live') then
      raise exception 'Axyon: only real payments are kept' using errcode = 'P0081';
    end if;
    new.arrival_id := null;
    new.told_at := now();
    return new;
  end if;
  if old.arrival_id is not null or new.arrival_id is null or (to_jsonb(new) - 'arrival_id') is distinct from (to_jsonb(old) - 'arrival_id') then
    raise exception 'Axyon: a charge stays as Paystack gave it' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger paystack_charges_guard before insert or update on paystack_charges for each row execute function guard_paystack_charge();
create trigger paystack_charges_no_delete before delete on paystack_charges for each row execute function forbid_change();
create trigger paystack_charges_no_truncate before truncate on paystack_charges for each statement execute function forbid_change();

/**
 * The payment behind a charge Axyon didn't start, in To confirm. The same payment is the same number at
 * Paystack: one held already under it is that one. A reference typed by hand has no number, so the charge is
 * taken to be that payment only when the amount is the same; otherwise it is a second payment, and names the
 * first. Null when it isn't in shillings: it is kept, and Home shows it. Runs with no person set.
 */
create or replace function arrive_unknown_charge(p_charge uuid) returns uuid
language plpgsql set search_path = public, pg_temp as $$
declare
  c paystack_charges;
  account uuid;
  held arrivals;
  clash uuid;
  arr uuid;
  ref text;
begin
  select * into c from paystack_charges where id = p_charge;
  if c.id is null then
    raise exception 'Axyon: no such charge' using errcode = 'P0081';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(c.company_id::text, 0));
  select * into c from paystack_charges where id = p_charge for update;
  if c.arrival_id is not null or c.currency <> 'KES' then
    return c.arrival_id;
  end if;
  select m.id into account from money_accounts m where m.company_id = c.company_id and m.kind = 'paystack' and m.archived_at is null
   order by m.ledger_account = '1025' desc, m.created_at, m.id limit 1;
  if account is null then
    raise exception 'Axyon: there is no Paystack account' using errcode = 'P0081';
  end if;
  ref := left(regexp_replace(upper(c.reference), '[^A-Z0-9]', '', 'g'), 100);
  select a.* into held from arrival_refs l join arrivals a on a.id = l.arrival_id and a.company_id = l.company_id
   where l.company_id = c.company_id and l.scope = 'paystack' and l.kind = 'provider_id' and l.reference = c.provider_id and l.released_at is null;
  if held.id is null and ref <> '' then
    select a.* into held from arrival_refs l join arrivals a on a.id = l.arrival_id and a.company_id = l.company_id
     where l.company_id = c.company_id and l.scope = 'paystack' and l.kind <> 'provider_id' and l.reference = ref and l.released_at is null;
    if held.id is not null and (held.amount_minor <> c.amount_minor or held.money_account_id <> account
         or exists (select 1 from arrival_refs o where o.company_id = c.company_id and o.arrival_id = held.id and o.kind = 'provider_id' and o.released_at is null)) then
      clash := coalesce(held.duplicate_of, held.id);
      held := null;
    end if;
  end if;
  if held.id is not null then
    arr := held.id;
  else
    arr := gen_random_uuid();
    insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, review_case, clash_arrival_id)
    values (arr, c.company_id, account, c.amount_minor, c.paid_on, 'to_confirm', 'paystack', 'unknown_charge', clash);
    if ref <> '' and clash is null and ref <> c.provider_id then
      insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values (c.company_id, arr, 'paystack', ref, 'axyon')
        on conflict (company_id, scope, reference) where released_at is null do nothing;
    end if;
    insert into document_events (company_id, doc_type, doc_id, kind, detail)
    values (c.company_id, 'arrival', arr, 'arrived', jsonb_build_object('amount', c.amount_minor, 'channel', 'paystack', 'case', 'unknown_charge'));
  end if;
  insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values (c.company_id, arr, 'paystack', c.provider_id, 'provider_id')
    on conflict (company_id, scope, reference) where released_at is null do nothing;
  if not exists (select 1 from arrival_evidence x where x.company_id = c.company_id and x.arrival_id = arr and x.kind in ('provider', 'webhook')) then
    -- Paystack answered Axyon about it, so it counts as its word (rank 1); `provider` is for an attempt of Axyon's own.
    insert into arrival_evidence (company_id, arrival_id, kind, rank, event_id) values (c.company_id, arr, 'webhook', 1, c.event_id);
  end if;
  update paystack_charges set arrival_id = arr where id = c.id;
  return arr;
end $$;

-- ------------------------------------------------------------------- what Paystack sends, until it is answered

alter table payment_events
  -- charge, dispute, refund, or null for one that asks nothing of Axyon; and the number of what it is about.
  add column kind          text check (kind is null or kind in ('charge', 'dispute', 'refund')),
  add column about         text check (about is null or length(about) <= 100),
  add column key_id        uuid,
  add column tries         int not null default 0,
  add column next_try_at   timestamptz,
  add column finished_at   timestamptz,
  add constraint payment_events_key foreign key (key_id, company_id) references payment_keys (id, company_id);
alter table payment_events disable trigger payment_events_guard;
alter table payment_events no force row level security;
update payment_events set finished_at = coalesce(processed_at, received_at);
alter table payment_events force row level security;
alter table payment_events enable trigger payment_events_guard;
grant update (tries, next_try_at, finished_at) on payment_events to axyon_app;
create index payment_events_open on payment_events (next_try_at) where finished_at is null;
create index payment_events_lately on payment_events (company_id, received_at);

create policy worker_scan on payment_events for select to current_user using (current_setting('app.worker_scan', true) = 'events');

/** Messages with no final answer yet and due another try. Ids only. */
create or replace function due_payment_events(p_now timestamptz, p_limit int, p_per_company int) returns table (company_id uuid, event_id bigint)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_limit not between 1 and 1000 or p_per_company not between 1 and 1000 then
    raise exception 'Axyon: limits out of range' using errcode = '22023';
  end if;
  perform set_config('app.worker_scan', 'events', true);
  return query
    select d.company_id, d.id from (
      select e.company_id, e.id, e.next_try_at, row_number() over (partition by e.company_id order by e.next_try_at, e.id) as n
        from payment_events e where e.finished_at is null and e.next_try_at <= p_now
    ) d
    where d.n <= p_per_company order by d.next_try_at, d.id limit p_limit;
  perform set_config('app.worker_scan', '', true);
end $$;

-- 0027's: also a checkout whose start got no answer, for thirty days, at gaps that grow with its age, and first those with a sign of life.
create or replace function due_payment_checks(p_now timestamptz, p_limit int, p_per_company int) returns table (company_id uuid, attempt_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_limit not between 1 and 1000 or p_per_company not between 1 and 1000 then
    raise exception 'Axyon: limits out of range' using errcode = '22023';
  end if;
  perform set_config('app.worker_scan', 'payments', true);
  return query
    select d.company_id, d.id from (
      select a.company_id, a.id, a.updated_at, a.signs_at, row_number() over (partition by a.company_id order by (a.signs_at is null), a.updated_at, a.id) as n
        from payment_attempts a
       where (a.provider = 'paystack' and a.mode <> 'before' and a.status in ('created', 'pending', 'unsure') and a.created_at <= p_now - interval '10 minutes' and a.created_at > p_now - interval '30 days'
               and (a.asked_at is null or a.asked_at <= p_now - greatest(interval '4 minutes', (p_now - a.created_at) / case when a.signs_at is null then 8 else 24 end)))
          or (a.provider = 'mpesa' and a.created_at > p_now - interval '7 days'
               and ((a.status in ('created', 'pending') and a.created_at <= p_now - interval '2 minutes')
                 or (a.status = 'expired' and a.receipt_id is null and a.detail->>'callbackResult' = '0')))
    ) d
    where d.n <= p_per_company
    order by (d.signs_at is null), d.updated_at, d.id
    limit p_limit;
  perform set_config('app.worker_scan', '', true);
end $$;

-- 0046's: a company with a live key that isn't emptied, whatever the switch says. Money already paid still has to be paid out.
create or replace function due_settlement_syncs(p_now timestamptz, p_limit int) returns table (company_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_limit not between 1 and 1000 then
    raise exception 'Axyon: limits out of range' using errcode = '22023';
  end if;
  perform set_config('app.worker_scan', 'settlements', true);
  return query
    select p.company_id from (select distinct k.company_id from payment_keys k where k.mode = 'live' and k.secret_sealed is not null) p
      left join settlement_syncs y on y.company_id = p.company_id
     where y.asked_at is null or y.asked_at <= p_now - interval '50 minutes'
     order by y.asked_at nulls first, p.company_id
     limit p_limit;
  perform set_config('app.worker_scan', '', true);
end $$;

-- ------------------------------------------------------------------- how often Paystack is asked

create table paystack_asks (
  company_id  uuid primary key references companies(id),
  minute      timestamptz not null,
  n           int not null check (n >= 0)
);
create or replace function guard_paystack_asks() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not is_schema_admin() and not is_system_work() then
    raise exception 'Axyon counts these itself' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger paystack_asks_guard before insert or update on paystack_asks for each row execute function guard_paystack_asks();

-- ------------------------------------------------------------------- who sees what

do $$
declare
  t text;
begin
  foreach t in array array['payment_keys', 'payment_live_steps', 'paystack_charges', 'paystack_asks'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
  end loop;
end $$;
-- Keys, sealed as they are, are read by the owner and by system work alone.
create policy company_isolation on payment_keys using (company_id = app_company_id() and (is_system_work() or app_is_company_owner())) with check (company_id = app_company_id());
create policy company_isolation on payment_live_steps using (company_id = app_company_id() and app_is_company_owner()) with check (company_id = app_company_id());
create policy company_isolation on paystack_charges using (company_id = app_company_id() and (select can_read_payouts())) with check (company_id = app_company_id());
create policy company_isolation on paystack_asks using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy settlement_scan on payment_keys for select to current_user using (current_setting('app.worker_scan', true) = 'settlements');
create policy key_asked on payment_keys for select to current_user using (company_id = app_company_id() and current_setting('app.key_asked', true) = 'on');

/** Whether Paystack is asked for this company: a live key is in. For people who see payments and never a key. */
create or replace function paystack_connected() returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  yes boolean;
begin
  perform set_config('app.key_asked', 'on', true);
  yes := exists (select 1 from payment_keys k where k.company_id = app_company_id() and k.mode = 'live' and k.retired_at is null);
  perform set_config('app.key_asked', '', true);
  return yes;
end $$;

grant select, insert on payment_keys, payment_live_steps, paystack_charges, paystack_asks to axyon_app;
grant update (retired_at, signing_sealed, secret_sealed, emptied_at, message_at, refused_at, listed_through) on payment_keys to axyon_app;
grant update (arrival_id) on paystack_charges to axyon_app;
grant update (minute, n) on paystack_asks to axyon_app;

revoke all on function due_payment_events(timestamptz, int, int), paystack_connected() from public;
grant execute on function due_payment_events(timestamptz, int, int) to axyon_worker;
grant execute on function paystack_connected() to axyon_app;

alter table notice_kinds no force row level security;
insert into notice_kinds (kind, from_people) values ('payment_keys_changed', true), ('payments_live', true);
alter table notice_kinds force row level security;

commit;
