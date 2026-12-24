-- 0064: using a client's credit, and refunding it by hand (G2-08 of the Gate 2 design, the first half;
-- docs/DECISIONS.md, "Client credit and refunds"). Refunds through Paystack take a later migration.
--
--   * credit_left(credit): the one answer to how much of a credit is left. Nothing unless its money is in the
--     books; else its amount, less what invoices took, less every refund that is not declined, withdrawn or
--     taken back. A state nobody thought of holds the money.
--   * credit_use_requests: one row for each time somebody uses credit on an invoice, with its one-time key. It
--     can draw on several credits, so the key can't live on a receipt.
--   * refunds: asked, approved by somebody else, paid by hand, and taken back. The steps and who took them are
--     the database's. refund_events is their record, written by a trigger.
--   * The ledger takes source `refund`: Dr 2025, Cr the account it was paid from, and nothing else.
--   * Credit used on an invoice after it was made can be taken back alone.
--
-- Re-created whole, each with its change named: from 0060 check_allocation_reversed, check_receipt_reversed,
-- guard_client_credit_use, journal_rule_credit_applied, journal_reversal_rule_credit_applied; from 0053
-- check_credit_used. Run test/inbox-2-guards.test.ts after any change to one of them.
--
-- Needs 0046, 0058, 0059 and 0060. Changes nothing already in the books.

begin;

-- ------------------------------------------------------------------- tables

create table credit_use_requests (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  invoice_id   uuid not null,
  request_key  uuid not null,
  -- What was asked, so the same key with something else in it is refused.
  digest       bytea not null check (length(digest) = 32),
  asked_by     uuid not null references users(id),
  asked_at     timestamptz not null default now(),
  unique (id, company_id),
  unique (company_id, request_key),
  foreign key (invoice_id, company_id) references invoices (id, company_id)
);

-- Empty for credit used in the decision that made it (0053).
alter table client_credit_uses add column request_id uuid;
alter table client_credit_uses add constraint client_credit_uses_request foreign key (request_id, company_id) references credit_use_requests (id, company_id);
create index client_credit_uses_by_request on client_credit_uses (company_id, request_id) where request_id is not null;

create table refunds (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references companies(id),
  credit_id          uuid not null,
  -- Copied from the credit by the guard, never taken from the writer.
  client_id          uuid not null,
  money_account_id   uuid not null,
  amount_minor       bigint not null check (amount_minor > 0),
  reason             text not null check (length(btrim(reason)) >= 3 and length(reason) <= 500),
  request_key        uuid not null,
  state              text not null default 'asked' check (state in ('asked', 'approved', 'paid', 'reversed', 'declined', 'withdrawn')),
  asked_by           uuid not null references users(id),
  asked_at           timestamptz not null default now(),
  approved_by        uuid references users(id),
  approved_at        timestamptz,
  approval_note      text check (approval_note is null or length(approval_note) <= 500),
  -- The registered owner approved their own, because nobody else could. The database says so.
  sole_signer        boolean not null default false,
  ended_by           uuid references users(id),
  ended_at           timestamptz,
  end_note           text check (end_note is null or length(end_note) <= 500),
  paid_by            uuid references users(id),
  paid_at            timestamptz,
  paid_on            date,
  -- The bank's or M-Pesa's own reference for the money sent, cleaned: capitals and digits.
  reference          text check (reference is null or reference ~ '^[A-Z0-9]{3,100}$'),
  journal_entry_id   uuid unique,
  reversed_by        uuid references users(id),
  reversed_at        timestamptz,
  reversal_reason    text check (reversal_reason is null or length(reversal_reason) <= 500),
  reversal_entry_id  uuid unique,
  unique (id, company_id),
  unique (company_id, request_key),
  foreign key (credit_id, company_id) references client_credits (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (money_account_id, company_id) references money_accounts (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  foreign key (reversal_entry_id, company_id) references journal_entries (id, company_id),
  constraint refunds_approved check ((approved_by is null) = (approved_at is null) and (state in ('approved', 'paid', 'reversed')) <= (approved_by is not null)
    and (state in ('asked', 'declined')) <= (approved_by is null) and (approved_by is distinct from asked_by or approved_by is null or sole_signer) and (sole_signer <= (approved_by is not null))),
  constraint refunds_ended check ((state in ('declined', 'withdrawn')) = (ended_by is not null) and (ended_by is null) = (ended_at is null)),
  constraint refunds_paid check ((state in ('paid', 'reversed')) = (paid_by is not null) and (paid_by is null) = (paid_at is null) and (paid_by is null) = (paid_on is null)
    and (paid_by is null) = (reference is null) and (paid_by is null) = (journal_entry_id is null)),
  constraint refunds_reversed check ((state = 'reversed') = (reversed_by is not null) and (reversed_by is null) = (reversed_at is null) and (reversed_by is null) = (reversal_entry_id is null)
    and (reversed_by is null) = (reversal_reason is null))
);
create index refunds_credit on refunds (company_id, credit_id);
create index refunds_state on refunds (company_id, state, asked_at);
-- One reference is one payment out of that account, while it stands: typed wrongly and taken back, it is typed again.
create unique index refunds_reference on refunds (company_id, money_account_id, reference) where state = 'paid';

create table refund_events (
  id          bigint generated always as identity primary key,
  company_id  uuid not null references companies(id),
  refund_id   uuid not null,
  -- 'lapsed': whoever approved it may not any more, so it waits for somebody else again.
  kind        text not null check (kind in ('asked', 'approved', 'declined', 'withdrawn', 'paid', 'reversed', 'lapsed')),
  by_user     uuid not null references users(id),
  at          timestamptz not null default now(),
  note        text check (note is null or length(note) <= 500),
  foreign key (refund_id, company_id) references refunds (id, company_id)
);
create index refund_events_refund on refund_events (company_id, refund_id, id);

do $$
declare
  t text;
begin
  foreach t in array array['credit_use_requests', 'refunds', 'refund_events'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())', t);
    -- The people who see payments, as arrivals_seen (0060): nobody who can use, refund or undo a credit counts too little.
    execute format($p$create policy %I on %I as restrictive for select using ((select app_user_id() is null
      or app_can('payments', 'view') or app_can('payments', 'create') or app_can('payments', 'edit') or app_can('payments', 'approve') or app_can('banking', 'view') or app_can('banking', 'edit')))$p$, t || '_seen', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_no_truncate', t);
  end loop;
end $$;
grant select, insert on credit_use_requests, refunds, refund_events to axyon_app;
grant update (state, approval_note, end_note, paid_on, reference, journal_entry_id, reversal_reason, reversal_entry_id) on refunds to axyon_app;
create trigger credit_use_requests_append_only before update or delete on credit_use_requests for each row execute function forbid_change();
create trigger refund_events_append_only before update or delete on refund_events for each row execute function forbid_change();
create trigger refunds_no_delete before delete on refunds for each row execute function forbid_change();

-- ------------------------------------------------------------------- how much is left

/** A credit counts while its money does: its share of the payment is not taken back, and the payment is confirmed. */
create or replace function credit_counts(p_credit uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from arrival_allocations l join arrivals a on a.id = l.arrival_id and a.company_id = l.company_id
                  where l.credit_id = p_credit and l.reversed_at is null and a.state = 'confirmed')
$$;

/** What invoices took from a credit, and every refund that holds some of it, whatever its state but the three that let go. */
create or replace function credit_spent(p_credit uuid) returns bigint
language sql stable set search_path = public, pg_temp as $$
  select (coalesce((select sum(u.amount_minor) from client_credit_uses u join receipts r on r.id = u.receipt_id and r.company_id = u.company_id where u.credit_id = p_credit and r.reversed_at is null), 0)
        + coalesce((select sum(f.amount_minor) from refunds f where f.credit_id = p_credit and f.state not in ('declined', 'withdrawn', 'reversed')), 0))::bigint
$$;

/** What is left of a credit: the one answer, for the guards, the services and the pages. Call it after the company's lock, in a statement of its own. */
create or replace function credit_left(p_credit uuid) returns bigint
language sql stable set search_path = public, pg_temp as $$
  select coalesce((select case when credit_counts(c.id) then c.amount_minor - credit_spent(c.id) else 0 end from client_credits c where c.id = p_credit), 0)::bigint
$$;

/** Has more gone from a credit than it holds, or anything from one whose money isn't in the books? */
create or replace function credit_overdrawn(p_credit uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select credit_spent(p_credit) > 0 and (not credit_counts(p_credit) or credit_left(p_credit) < 0)
$$;

/** Was the credit behind this receipt used after it was made? From the two entries as they stand, never from the clock. */
create or replace function credit_used_later(p_receipt uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from client_credit_uses u join client_credits c on c.id = u.credit_id and c.company_id = u.company_id
                   join journal_entries made on made.id = c.journal_entry_id and made.company_id = c.company_id
                   join journal_entries used on used.id = u.journal_entry_id and used.company_id = u.company_id
                  where u.receipt_id = p_receipt and used.posted_at <> made.posted_at)
$$;

-- ------------------------------------------------------------------- who may approve a refund

/** Did this person have a hand in the money behind a credit: made the credit, typed or confirmed its payment, or decided anything about it? */
create or replace function credit_touched_by(p_credit uuid, p_user uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from client_credits c join arrivals a on a.id = c.arrival_id and a.company_id = c.company_id
                  where c.id = p_credit and (p_user in (c.created_by, a.prepared_by, a.confirmed_by, a.approved_by)
                     or exists (select 1 from arrival_decisions d where d.arrival_id = a.id and d.company_id = a.company_id and d.decided_by = p_user)))
$$;

/**
 * May this person sign for a refund, as things stand now? 'plain': somebody else's, money they had no hand
 * in. 'sole': the registered owner's own, while nobody else active could sign. Null: no. Credit that rests on
 * somebody's typing can be made up, so its refund is the owner's to approve.
 */
create or replace function refund_signature(r refunds, p_user uuid) returns text
language plpgsql stable set search_path = public, pg_temp as $$
declare
  owner uuid;
  own boolean;
  typed boolean;
  others boolean;
begin
  if p_user is null or not member_can(r.company_id, p_user, 'payments', 'approve') then
    return null;
  end if;
  select c.owner_user_id into owner from companies c where c.id = r.company_id;
  own := p_user = r.asked_by or credit_touched_by(r.credit_id, p_user);
  select not arrival_is_evidenced(c.arrival_id, c.company_id) into typed from client_credits c where c.id = r.credit_id and c.company_id = r.company_id;
  if p_user = owner then
    if not own then
      return 'plain';
    end if;
    others := exists (select 1 from memberships m where m.company_id = r.company_id and m.user_id <> p_user and m.user_id <> r.asked_by
                         and member_can(r.company_id, m.user_id, 'payments', 'approve') and not credit_touched_by(r.credit_id, m.user_id));
    return case when not others then 'sole' end;
  end if;
  if own then
    return null;
  end if;
  -- Money on somebody's word: the owner signs, unless the word or the ask is the owner's own.
  if typed is distinct from false and not (owner = r.asked_by or credit_touched_by(r.credit_id, owner)) then
    return null;
  end if;
  return 'plain';
end $$;

-- ------------------------------------------------------------------- guards

create or replace function guard_credit_use_request() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  if app_user_id() is null or not app_can('payments', 'create') then
    raise exception 'Your role does not allow using a client''s credit' using errcode = '42501';
  end if;
  new.asked_by := app_user_id();
  new.asked_at := now();
  return new;
end $$;
create trigger credit_use_requests_guard before insert on credit_use_requests for each row execute function guard_credit_use_request();

/** A request is kept only with what it did. */
create or replace function check_credit_use_request() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from client_credit_uses u where u.request_id = new.id and u.company_id = new.company_id) then
    raise exception 'Axyon: a request to use credit is kept with the credit it used' using errcode = '23514';
  end if;
  return null;
end $$;
create constraint trigger credit_use_requests_real after insert on credit_use_requests
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_credit_use_request();

/**
 * A refund's steps. Who and when are the database's; the credit, client, amount, account and reason never
 * change. Only a person: refunds nobody signed for wait for the part that talks to Paystack.
 *   (new)     -> asked      payments:create, holding that much of the credit
 *   asked     -> approved   payments:approve, not one's own (refund_signature)
 *   asked     -> declined   payments:approve, not the asker, saying why
 *   asked     -> withdrawn  the asker
 *   approved  -> withdrawn  the asker, or whoever approved it
 *   approved  -> paid       payments:create, with its entry, while the approval still holds
 *   approved  -> asked      when it no longer does
 *   paid      -> reversed   payments:edit, saying why; not whoever said it was paid, but for the owner
 */
create or replace function guard_refund() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  c client_credits;
  a arrivals;
  via text;
  signed text;
begin
  if is_schema_admin() then
    return new;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: refunds are decided in a read committed transaction' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  if me is null or exists (select 1 from users u where u.id = me and u.is_agent) then
    raise exception 'Axyon: a person decides about a refund' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    if not app_can('payments', 'create') then
      raise exception 'Your role does not allow asking for a refund' using errcode = '42501';
    end if;
    select * into c from client_credits where id = new.credit_id and company_id = new.company_id;
    if c.id is null or c.client_id is null then
      raise exception 'Axyon: a refund gives back a client''s credit' using errcode = '23514';
    end if;
    if new.state <> 'asked' or new.approved_by is not null or new.approval_note is not null or new.ended_by is not null or new.end_note is not null or new.paid_by is not null
       or new.paid_on is not null or new.reference is not null or new.journal_entry_id is not null or new.reversed_by is not null or new.reversal_entry_id is not null or new.reversal_reason is not null then
      raise exception 'Axyon: a refund starts by being asked for' using errcode = '42501';
    end if;
    select * into a from arrivals where id = c.arrival_id and company_id = c.company_id;
    select m.kind into via from money_accounts m where m.id = a.money_account_id and m.company_id = a.company_id;
    if a.origin = 'paystack' or via is not distinct from 'paystack' then
      raise exception 'Axyon: money that came through Paystack is not refunded by hand' using errcode = '23514';
    end if;
    perform assert_refund_account(new.money_account_id, new.company_id);
    if new.amount_minor > credit_left(c.id) then
      raise exception 'Axyon: that is more than is left of the credit' using errcode = '23514';
    end if;
    new.client_id := c.client_id;
    new.asked_by := me;
    new.asked_at := now();
    new.sole_signer := false;
    return new;
  end if;

  if (new.id, new.company_id, new.credit_id, new.client_id, new.money_account_id, new.amount_minor, new.reason, new.request_key, new.asked_by, new.asked_at)
     is distinct from (old.id, old.company_id, old.credit_id, old.client_id, old.money_account_id, old.amount_minor, old.reason, old.request_key, old.asked_by, old.asked_at)
     or new.state = old.state then
    raise exception 'Axyon: a refund stays as it was asked for, and only moves on' using errcode = '23514';
  end if;
  -- Nothing but what the step writes: the rest is put back as it was.
  new.approved_by := old.approved_by; new.approved_at := old.approved_at; new.sole_signer := old.sole_signer;
  new.ended_by := old.ended_by; new.ended_at := old.ended_at;
  new.paid_by := old.paid_by; new.paid_at := old.paid_at;
  new.reversed_by := old.reversed_by; new.reversed_at := old.reversed_at;
  if (new.state <> 'approved' and new.state <> 'asked' and new.approval_note is distinct from old.approval_note)
     or (new.state not in ('declined', 'withdrawn') and new.end_note is distinct from old.end_note)
     or (new.state <> 'paid' and (new.paid_on, new.reference, new.journal_entry_id) is distinct from (old.paid_on, old.reference, old.journal_entry_id))
     or (new.state <> 'reversed' and (new.reversal_reason, new.reversal_entry_id) is distinct from (old.reversal_reason, old.reversal_entry_id)) then
    raise exception 'Axyon: a refund''s step writes only what belongs to it' using errcode = '23514';
  end if;

  if old.state = 'asked' and new.state = 'approved' then
    signed := refund_signature(old, me);
    if signed is null then
      raise exception 'Someone else, allowed to approve and with no hand in the money, approves a refund' using errcode = '42501';
    end if;
    if signed = 'sole' and length(btrim(coalesce(new.approval_note, ''))) < 3 then
      raise exception 'Axyon: the owner says why they approve their own refund' using errcode = '23514';
    end if;
    new.approved_by := me;
    new.approved_at := now();
    new.sole_signer := signed = 'sole';
  elsif old.state = 'asked' and new.state = 'declined' then
    if not app_can('payments', 'approve') or me = old.asked_by then
      raise exception 'Someone else, allowed to approve, declines a refund' using errcode = '42501';
    end if;
    if length(btrim(coalesce(new.end_note, ''))) < 3 then
      raise exception 'Axyon: say why it is declined' using errcode = '23514';
    end if;
    new.ended_by := me;
    new.ended_at := now();
  elsif old.state in ('asked', 'approved') and new.state = 'withdrawn' then
    if me <> old.asked_by and me is distinct from old.approved_by then
      raise exception 'Whoever asked for a refund withdraws it, or whoever approved it' using errcode = '42501';
    end if;
    new.ended_by := me;
    new.ended_at := now();
  elsif old.state = 'approved' and new.state = 'asked' then
    if not app_can('payments', 'create') or refund_signature(old, old.approved_by) is not distinct from (case when old.sole_signer then 'sole' else 'plain' end) then
      raise exception 'Axyon: an approval that still holds stays' using errcode = '42501';
    end if;
    new.approved_by := null;
    new.approved_at := null;
    new.approval_note := null;
    new.sole_signer := false;
  elsif old.state = 'approved' and new.state = 'paid' then
    if not app_can('payments', 'create') then
      raise exception 'Your role does not allow recording payments' using errcode = '42501';
    end if;
    if refund_signature(old, old.approved_by) is distinct from (case when old.sole_signer then 'sole' else 'plain' end) then
      raise exception 'Axyon: whoever approved this refund may not any more' using errcode = '42501';
    end if;
    perform assert_refund_account(new.money_account_id, new.company_id);
    if new.paid_on is null or new.paid_on > payouts_today() or new.paid_on < ((old.approved_at at time zone 'UTC') + interval '3 hours')::date or not app_day_is_open(new.company_id, new.paid_on) then
      raise exception 'Axyon: a refund is dated from its approval to today, on a day that is open' using errcode = '23514';
    end if;
    new.paid_by := me;
    new.paid_at := now();
  elsif old.state = 'paid' and new.state = 'reversed' then
    if not app_can('payments', 'edit') or (me = old.paid_by and not app_is_company_owner()) then
      raise exception 'Someone else, allowed to, takes a paid refund back' using errcode = '42501';
    end if;
    if length(btrim(coalesce(new.reversal_reason, ''))) < 3 then
      raise exception 'Axyon: say why it is taken back' using errcode = '23514';
    end if;
    new.reversed_by := me;
    new.reversed_at := now();
  else
    raise exception 'Axyon: that step is not open' using errcode = '23514';
  end if;
  return new;
end $$;

/** The account a refund is paid from: the company's own bank, M-Pesa or Wise, in shillings and in use. Held until the transaction ends. */
create or replace function assert_refund_account(p_account uuid, p_company uuid) returns void
language plpgsql set search_path = public, pg_temp as $$
begin
  perform 1 from money_accounts m where m.id = p_account and m.company_id = p_company and m.kind in ('bank', 'mpesa', 'wise') and m.currency = 'KES' and m.archived_at is null for share;
  if not found then
    raise exception 'Axyon: a refund is paid from one of the company''s own accounts, in shillings and in use' using errcode = '23514';
  end if;
end $$;

create trigger refunds_guard before insert or update on refunds for each row execute function guard_refund();

/** Each step's line in the record, as it is taken, in the name the step was stamped with. */
create or replace function log_refund() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return null;
  end if;
  insert into refund_events (company_id, refund_id, kind, by_user, note)
  values (new.company_id, new.id, case when tg_op = 'UPDATE' and new.state = 'asked' then 'lapsed' else new.state end, app_user_id(),
          case new.state when 'approved' then new.approval_note when 'declined' then new.end_note when 'withdrawn' then new.end_note when 'reversed' then new.reversal_reason end);
  return null;
end $$;
create trigger refunds_logged after insert or update on refunds for each row execute function log_refund();

create or replace function guard_refund_event() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if pg_trigger_depth() < 2 or app_user_id() is null then
    raise exception 'Kept by Axyon as a refund moves on' using errcode = '42501';
  end if;
  new.by_user := app_user_id();
  new.at := now();
  return new;
end $$;
create trigger refund_events_guard before insert on refund_events for each row execute function guard_refund_event();

/** At commit: in the books exactly when it is paid, out of them exactly when it is taken back, and never more than the credit holds. */
create or replace function check_refund_whole() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  r refunds;
begin
  select * into r from refunds where id = new.id and company_id = new.company_id;
  if (r.state in ('paid', 'reversed')) <> exists (select 1 from journal_entries e where e.company_id = r.company_id and e.source_type = 'refund' and e.source_id = r.id::text and e.id = r.journal_entry_id)
     or (r.state = 'reversed') <> exists (select 1 from journal_entries e where e.company_id = r.company_id and e.source_type = 'reversal' and e.id = r.reversal_entry_id and e.reversal_of = r.journal_entry_id) then
    raise exception 'Axyon: a refund is in the books exactly when it is paid' using errcode = '23514';
  end if;
  if credit_overdrawn(r.credit_id) then
    raise exception 'Axyon: that is more than is left of the credit' using errcode = '23514';
  end if;
  return null;
end $$;
create constraint trigger refunds_whole after insert or update on refunds
  deferrable initially deferred for each row when (not journal_writer_is_admin()) execute function check_refund_whole();

-- Taking money back waits its turn too, so nothing is used or refunded beside it.
create trigger receipts_1_company_lock before update of reversed_at on receipts for each row execute function lock_company_first();
create trigger arrival_allocations_1_company_lock before update of reversed_at on arrival_allocations for each row execute function lock_company_first();

-- ------------------------------------------------------------------- others' functions, whole

-- 0060's, but for credit used later: by anyone who records payments, in one request, up to what is left.

create or replace function guard_client_credit_use() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  person uuid := app_user_id();
  c client_credits;
  r receipts;
  later boolean;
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
  later := not exists (select 1 from journal_entries e where e.id = c.journal_entry_id and e.company_id = c.company_id and e.posted_at = now());
  if not later and c.created_by is distinct from person then
    raise exception 'Axyon: credit is used as its payment is decided by the person deciding it' using errcode = '42501';
  end if;
  if not credit_counts(c.id) then
    raise exception 'Axyon: that credit''s payment is not in the books' using errcode = '23514';
  end if;
  select * into r from receipts where id = new.receipt_id and company_id = new.company_id;
  if not exists (select 1 from invoices i where i.id = r.invoice_id and i.company_id = new.company_id and i.client_id = c.client_id and i.currency = 'KES') then
    raise exception 'Axyon: a credit is used on its own client''s invoice, in Kenya shillings' using errcode = '23514';
  end if;
  -- Used later: one request, made now by this person, for this invoice.
  if later <> (new.request_id is not null) or (later and not exists (
       select 1 from credit_use_requests q where q.id = new.request_id and q.company_id = new.company_id and q.invoice_id = r.invoice_id and q.asked_by = person and q.asked_at = now())) then
    raise exception 'Axyon: credit is used later by a request for that invoice, made now' using errcode = '23514';
  end if;
  if new.amount_minor > credit_left(c.id) then
    raise exception 'Axyon: that is more than is left of the credit' using errcode = '23514';
  end if;
  return new;
end $$;

-- 0053's, and for credit used later: no tax, number or payment of its own, to the cent, and never overdrawn.

create or replace function check_credit_used() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  r receipts;
  i invoices;
  settled bigint;
begin
  if not exists (
       select 1 from receipts x join journal_entries e on e.id = x.journal_entry_id and e.company_id = x.company_id
        where x.id = new.receipt_id and x.company_id = new.company_id and x.channel = 'credit' and x.reversed_at is null
          and x.created_by = new.created_by and x.amount_minor = new.amount_minor
          and e.id = new.journal_entry_id and e.source_type = 'credit_applied' and e.source_id = x.id::text and e.posted_at = now()) then
    raise exception 'Axyon: a credit is used by paying an invoice with it' using errcode = '23514';
  end if;
  if credit_overdrawn(new.credit_id) then
    raise exception 'Axyon: that is more than is left of the credit' using errcode = '23514';
  end if;
  if credit_used_later(new.receipt_id) then
    select * into r from receipts where id = new.receipt_id and company_id = new.company_id;
    if r.withheld_income_tax_minor <> 0 or r.withheld_vat_minor <> 0 or r.number is not null or r.arrival_id is not null or r.reference is not null then
      raise exception 'Axyon: credit used later carries no tax, no receipt number and no payment of its own' using errcode = '23514';
    end if;
    -- To the cent: nobody rounds a sum they choose. And the invoice says what it owes.
    select * into i from invoices where id = r.invoice_id and company_id = r.company_id;
    settled := invoice_settled_minor(i.id);
    if i.gross_minor - i.credited_minor - settled < 0 or i.status is distinct from (case when i.gross_minor - i.credited_minor - settled = 0 then 'paid' else 'part_paid' end) then
      raise exception 'Axyon: credit pays at most what the invoice owes, and the invoice says so' using errcode = '23514';
    end if;
  end if;
  return null;
end $$;

-- 0060's, but that credit used later goes back alone.

create or replace function check_receipt_reversed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  i invoices;
  settled bigint;
begin
  if exists (select 1 from wht_certificates w where w.receipt_id = new.id and w.company_id = new.company_id) then
    raise exception 'Axyon: the client''s withholding certificate is recorded against this payment' using errcode = 'P0027';
  end if;
  if not exists (select 1 from journal_entries e join journal_entries was on was.id = e.reversal_of and was.company_id = e.company_id
                  where e.id = new.reversal_entry_id and e.company_id = new.company_id and e.posted_at = now() and was.id = new.journal_entry_id and e.entry_date = was.entry_date) then
    raise exception 'Axyon: a payment is taken back on the day it was recorded' using errcode = 'P0027';
  end if;
  -- Credit used after it was made goes back alone: by someone allowed to, in their own name, saying why.
  if new.channel = 'credit' and credit_used_later(new.id) then
    if app_user_id() is null or not app_can('payments', 'edit') or new.reversed_by is distinct from app_user_id() or length(btrim(coalesce(new.reversal_reason, ''))) < 3 then
      raise exception 'Axyon: credit used on an invoice is taken back by someone allowed to, in their own name, saying why' using errcode = '42501';
    end if;
    select * into i from invoices where id = new.invoice_id and company_id = new.company_id;
    settled := invoice_settled_minor(i.id);
    if i.status not in ('void', 'credited') and i.status <> (case when i.gross_minor - i.credited_minor - settled <= 0 then 'paid' when settled > 0 then 'part_paid' else 'issued' end) then
      raise exception 'Axyon: the invoice owes it again' using errcode = 'P0027';
    end if;
  elsif new.channel = 'credit' and not exists (
       select 1 from client_credit_uses u join client_credits c on c.id = u.credit_id and c.company_id = u.company_id
         join arrival_decisions d on d.arrival_id = c.arrival_id and d.company_id = c.company_id and d.kind = 'undone' and d.decided_at = now()
        where u.receipt_id = new.id and u.company_id = new.company_id) then
    raise exception 'Axyon: credit used on an invoice comes back with the decision that used it' using errcode = 'P0027';
  end if;
  return null;
end $$;

-- 0060's, but that a refund counts as the credit being used.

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
  if new.kind = 'client_credit' and credit_spent(new.credit_id) > 0 then
    raise exception 'Axyon: that credit has been used or refunded, so that is taken back first' using errcode = 'P0027';
  end if;
  return null;
end $$;

-- ------------------------------------------------------------------- the ledger's rules

-- 0060's, but that credit used later is recorded today, with no tax.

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
  if (select x.posted_at from journal_entries x where x.id = c.journal_entry_id and x.company_id = c.company_id) is distinct from e.posted_at
     and (tax > 0 or e.entry_date not between payouts_today() - 1 and payouts_today()) then
    raise exception 'Axyon: credit used later is recorded today, with no tax' using errcode = '23514';
  end if;
  if tax > 0 and (select a.amount_minor from arrivals a where a.id = c.arrival_id and a.company_id = c.company_id)
       - (select coalesce(sum(l.amount_minor), 0) from arrival_allocations l where l.arrival_id = c.arrival_id and l.company_id = c.company_id and l.kind = 'invoice' and l.reversed_at is null)
       - (select coalesce(sum(x.amount_minor), 0) from client_credit_uses x join client_credits y on y.id = x.credit_id and y.company_id = x.company_id join receipts z on z.id = x.receipt_id and z.company_id = x.company_id
              where y.arrival_id = c.arrival_id and y.company_id = c.company_id and z.reversed_at is null) > 100 then
    raise exception 'Axyon: tax kept back is booked only when the whole payment went to invoices' using errcode = '23514';
  end if;
end $$;

-- 0060's, but that credit used later goes back alone.

create or replace function journal_reversal_rule_credit_applied(e journal_entries, orig journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  r receipts;
  c client_credits;
begin
  select * into r from receipts where id = journal_uuid(orig.source_id) and company_id = e.company_id and journal_entry_id = orig.id and reversal_entry_id = e.id and reversed_by = app_user_id();
  select x.* into c from client_credits x join client_credit_uses u on u.credit_id = x.id and u.company_id = x.company_id where u.receipt_id = r.id and u.company_id = e.company_id;
  if r.id is not null and c.id is not null and credit_used_later(r.id) then
    if not app_can('payments', 'edit') or length(btrim(coalesce(r.reversal_reason, ''))) < 3 then
      raise exception 'Axyon: credit used on an invoice is taken back by someone allowed to, in their own name, saying why' using errcode = '42501';
    end if;
    return;
  end if;
  if r.id is null or c.id is null or not undoing_now(c.arrival_id, c.company_id) then
    raise exception 'Axyon: credit used on an invoice comes back with the decision that used it' using errcode = '42501';
  end if;
end $$;

/** `refund`: a client's credit paid back by hand, now, by this person, as somebody allowed approved it. */
create or replace function journal_rule_refund(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  r refunds;
  m money_accounts;
begin
  if me is null or not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording refunds' using errcode = '42501';
  end if;
  select * into r from refunds where id = journal_uuid(e.source_id) and company_id = e.company_id;
  select * into m from money_accounts where id = r.money_account_id and company_id = r.company_id;
  if r.id is null or r.journal_entry_id is distinct from e.id or r.state <> 'paid' or r.paid_at <> now() or r.paid_by is distinct from me
     or e.prepared_by is distinct from me or e.approved_by is distinct from nullif(r.approved_by, me)
     or e.entry_date is distinct from r.paid_on or e.document_id is not null
     or m.kind not in ('bank', 'mpesa', 'wise') or m.currency <> 'KES' or m.archived_at is not null
     or (select count(*) from journal_lines l where l.entry_id = e.id) <> 2 or journal_total(e.id) <> r.amount_minor
     or journal_side(e.id, array['2025']) <> r.amount_minor or journal_side(e.id, array[m.ledger_account]) <> -r.amount_minor
     or not exists (select 1 from journal_lines l join clients k on k.company_id = l.company_id and k.code = l.client where l.entry_id = e.id and l.account_code = '2025' and k.id = r.client_id)
     or refund_signature(r, r.approved_by) is distinct from (case when r.sole_signer then 'sole' else 'plain' end) then
    raise exception 'Axyon: a refund entry gives one client''s credit back from one account, as it was approved' using errcode = '23514';
  end if;
end $$;

/** Taking a refund back: it was never paid, or typed wrongly. On its own day, by the person the refund says. */
create or replace function journal_reversal_rule_refund(e journal_entries, orig journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
begin
  if not app_can('payments', 'edit') or e.entry_date <> orig.entry_date or not exists (
       select 1 from refunds r where r.company_id = e.company_id and r.journal_entry_id = orig.id and r.reversal_entry_id = e.id and r.state = 'reversed' and r.reversed_at = now() and r.reversed_by = app_user_id()) then
    raise exception 'Axyon: a refund is taken back on its own day, with the refund' using errcode = '42501';
  end if;
end $$;

commit;
