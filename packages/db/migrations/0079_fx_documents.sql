-- Dollar documents (part FX-2; design 3.5 of waves 2 and 3, the plan, and the review of the plan with its
-- 8 musts). docs/DECISIONS.md, "FX-2 Dollar documents".
--
-- THE RULE, as in FX-1: every money column that exists stays KES cents. A dollar amount is written beside
-- it, never in its place, so every total, report and guard that exists reads what it read before.
--
--   * invoices, quotes, credit_notes, recurring_invoices and their drafts say their currency. A dollar one
--     carries its dollars whole; a KES one carries none.
--   * An invoice, and a quote, points at the day's own rate row. The rate is the one in force for its day,
--     asked here, and never changes afterwards. A credit note uses its invoice's.
--   * On each line: shillings are the dollars at the rate, and VAT is the code's rate on each currency's own
--     amount before VAT. ONE METHOD (not settled by an accountant: DECISIONS). It is fx_document_vat() here
--     and foreignLine() in the ledger package, and a test holds the two equal.
--   * A credit note's figures are differences: what a line had left before, less what it has left after,
--     counted in dollars. So the parts of a line always add up to the line, in all four figures.
--   * Dollar documents can't be paid until part FX-3. Receipts and credit are refused already (0053, 0060);
--     here, an online payment.
--   * 0026's four columns (fx_rate and the rest) are closed for good and stay empty. An API from before this
--     part reads a dollar invoice's fx_rate, finds none and sends KRA nothing; it would otherwise multiply
--     shillings by the rate again. A later migration drops them.
--
-- Re-created whole: public_document (0026's, with the dollars). Dropped: guard_fx_rate and its trigger.
-- Needs 0059, 0061a, 0063. Forward-safe: new columns, functions and triggers; no row is changed and
-- nothing is posted. It stops, naming them, if an invoice says it is in another currency: Axyon never made
-- one. Error code: P0079.

begin;

-- As an ordinary owner this file sees no row while FORCE is on, so it is lifted for the question, as 0024 does.
alter table invoices no force row level security;
do $$
declare
  odd text;
begin
  select string_agg(i.number || ' (' || i.currency || ', company ' || i.company_id || ')', '; ') into odd from invoices i where i.currency <> 'KES' or i.fx_rate is not null;
  if odd is not null then
    raise exception 'Axyon: these invoices say they are in another currency, which Axyon never made. Look at each before updating (docs/DEPLOY.md): %', odd;
  end if;
end $$;
alter table invoices force row level security;

-- ------------------------------------------------------------------ columns

alter table clients add column default_currency char(3) not null default 'KES' constraint clients_currency_known check (default_currency in ('KES', 'USD'));

alter table invoices
  add column fx_rate_id        uuid,
  -- The day whose rate it is (Friday's, for a Sunday) and the rate: that row's, held by the key below.
  add column fx_rate_day       date,
  add column fx_rate_used      numeric,
  add column fx_net_minor      bigint,
  add column fx_vat_minor      bigint,
  add column fx_gross_minor    bigint,
  -- Written by the database alone, from the credit notes.
  add column fx_credited_minor bigint,
  add constraint invoices_currency_known check (currency in ('KES', 'USD')),
  add constraint invoices_fx_whole check (
    case when currency = 'KES' then num_nonnulls(fx_rate_id, fx_rate_day, fx_rate_used, fx_net_minor, fx_vat_minor, fx_gross_minor, fx_credited_minor) = 0
         else num_nulls(fx_rate_id, fx_rate_day, fx_rate_used, fx_net_minor, fx_vat_minor, fx_gross_minor, fx_credited_minor) = 0 end),
  add constraint invoices_fx_amounts check (currency = 'KES' or (fx_net_minor >= 0 and fx_vat_minor >= 0 and fx_gross_minor = fx_net_minor + fx_vat_minor
    and fx_gross_minor between 1 and 1000000000000 and fx_credited_minor between 0 and fx_gross_minor)),
  add constraint invoices_fx_rate_row foreign key (fx_rate_id, company_id, currency, fx_rate_day, fx_rate_used) references fx_rates (id, company_id, currency, rate_date, rate),
  -- Must 1 of the plan's review: an older API finds no rate here, and refuses.
  add constraint invoices_old_rate_closed check (fx_rate is null and fx_rate_source is null and fx_rate_date is null and fx_rate_by is null);

alter table quotes
  add column currency       char(3) not null default 'KES',
  -- For the shilling figure in lists alone: the client never sees it, and the invoice takes its own day's.
  add column fx_rate_id     uuid,
  add column fx_rate_day    date,
  add column fx_rate_used   numeric,
  add column fx_net_minor   bigint,
  add column fx_vat_minor   bigint,
  add column fx_gross_minor bigint,
  add constraint quotes_currency_known check (currency in ('KES', 'USD')),
  add constraint quotes_fx_whole check (
    case when currency = 'KES' then num_nonnulls(fx_rate_id, fx_rate_day, fx_rate_used, fx_net_minor, fx_vat_minor, fx_gross_minor) = 0
         else num_nulls(fx_rate_id, fx_rate_day, fx_rate_used, fx_net_minor, fx_vat_minor, fx_gross_minor) = 0 end),
  add constraint quotes_fx_amounts check (currency = 'KES' or (fx_net_minor >= 0 and fx_vat_minor >= 0 and fx_gross_minor = fx_net_minor + fx_vat_minor and fx_gross_minor <= 1000000000000)),
  add constraint quotes_fx_rate_row foreign key (fx_rate_id, company_id, currency, fx_rate_day, fx_rate_used) references fx_rates (id, company_id, currency, rate_date, rate);

alter table credit_notes
  -- Its invoice's, and at its invoice's rate, which is read there: one record of it.
  add column currency       char(3) not null default 'KES',
  add column fx_net_minor   bigint,
  add column fx_vat_minor   bigint,
  add column fx_gross_minor bigint,
  add constraint credit_notes_currency_known check (currency in ('KES', 'USD')),
  add constraint credit_notes_fx_whole check (
    case when currency = 'KES' then num_nonnulls(fx_net_minor, fx_vat_minor, fx_gross_minor) = 0 else num_nulls(fx_net_minor, fx_vat_minor, fx_gross_minor) = 0 end),
  add constraint credit_notes_fx_amounts check (currency = 'KES' or (fx_net_minor >= 0 and fx_vat_minor >= 0 and fx_gross_minor = fx_net_minor + fx_vat_minor and fx_gross_minor between 1 and 1000000000000));

-- A repeating invoice has no day yet, so no rate: a dollar one holds dollars and no shillings at all.
alter table recurring_invoices add column currency char(3) not null default 'KES' constraint recurring_invoices_currency_known check (currency in ('KES', 'USD'));
alter table recurring_invoice_drafts add column currency char(3) not null default 'KES' constraint recurring_invoice_drafts_currency_known check (currency in ('KES', 'USD'));

grant update (default_currency) on clients to axyon_app;

-- 0026's way to set or change a rate after issue: closed.
revoke update (fx_rate, fx_rate_source, fx_rate_date, fx_rate_by) on invoices from axyon_app;
drop trigger invoices_fx_rate_guard on invoices;
drop function guard_fx_rate();

-- ------------------------------------------------------------------ the arithmetic of a line

/**
 * VAT on an amount before VAT, half up, as applyRate rounds it in the ledger package. The rates are the rule
 * packs' (rules/kenya.ts; a test holds them equal for every pack). A change of rate is a new version of this
 * function, by its date. And if the accountant answers that shilling VAT is the dollar VAT at the rate, this
 * and fx_line_figures are what changes.
 */
create or replace function fx_document_vat(p_net bigint, p_code text, p_date date) returns bigint
language sql immutable set search_path = public, pg_temp as $$
  select round(p_net * case p_code when 'standard' then 16 when 'reduced' then 8 else 0 end::numeric / 100)::bigint
$$;

/** The four figures of so many dollars of a line: dollars before VAT, their VAT, shillings before VAT, their VAT. */
create or replace function fx_line_figures(p_dollars bigint, p_code text, p_rate numeric, p_date date, out fx_net bigint, out fx_vat bigint, out net bigint, out vat bigint)
language plpgsql immutable set search_path = public, pg_temp as $$
begin
  fx_net := p_dollars;
  fx_vat := fx_document_vat(p_dollars, p_code, p_date);
  net := fx_to_kes(p_dollars, p_rate);
  vat := fx_document_vat(net, p_code, p_date);
end $$;

/** No line of a KES document says anything in another currency. */
create or replace function assert_no_fx_lines(p_lines jsonb) returns void
language plpgsql immutable set search_path = public, pg_temp as $$
begin
  if jsonb_typeof(p_lines) = 'array' and exists (select 1 from jsonb_array_elements(p_lines) l where l ? 'fx') then
    raise exception 'Axyon: a document in shillings has no amount in another currency' using errcode = 'P0079';
  end if;
end $$;

/**
 * The shape of a dollar document's lines, before any figure is worked out: each has `fx` with whole amounts
 * and nothing else in it, and no unit price in shillings beside it.
 */
create or replace function assert_fx_lines(p_lines jsonb, p_allowed text[], p_needed text[]) returns void
language plpgsql immutable set search_path = public, pg_temp as $$
begin
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Axyon: a document in dollars has lines' using errcode = 'P0079';
  end if;
  if exists (select 1 from jsonb_array_elements(p_lines) l
              where jsonb_typeof(l) <> 'object' or jsonb_typeof(l->'fx') is distinct from 'object' or l ? 'rate'
                 or coalesce(l->>'vat', '') not in ('standard', 'reduced', 'zero', 'exempt')
                 or exists (select 1 from jsonb_object_keys(l->'fx') k where not k = any (p_allowed))
                 or not (l->'fx') ?& p_needed
                 or exists (select 1 from jsonb_each(l->'fx') v where jsonb_typeof(v.value) <> 'number' or v.value #>> '{}' !~ '^(0|[1-9][0-9]{0,12})$')) then
    raise exception 'Axyon: each line of a dollar document says its amounts in whole cents of a dollar, and nothing more' using errcode = 'P0079';
  end if;
end $$;

-- ------------------------------------------------------------------ guards

/** Is a currency on, for the company that is set? */
create or replace function currency_is_on(p_currency text) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select p_currency = 'KES' or exists (select 1 from company_currencies c where c.company_id = app_company_id() and c.currency = p_currency::char(3) and c.disabled_at is null)
$$;

/**
 * An invoice or a quote in dollars. The rate is asked here, inside the company's lock, and written from its
 * own row whatever was sent; so is "How to pay", which is the owner's text for dollars and never the shilling
 * paybill (musts 1, 5 and 6 of the plan's review).
 */
create or replace function guard_document_currency() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  today date := ((now() at time zone 'UTC') + interval '3 hours')::date;
  r record;
  typed fx_rates;
  sums record;
  their_currency char(3);
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_table_name = 'invoices' and (to_jsonb(new)->>'quote_id') is not null then
    select q.currency into their_currency from quotes q where q.id = (to_jsonb(new)->>'quote_id')::uuid and q.company_id = new.company_id;
    if their_currency is distinct from new.currency then
      raise exception 'Axyon: an invoice is in the currency of the quote it comes from' using errcode = 'P0079';
    end if;
  end if;
  if new.currency = 'KES' then
    perform assert_no_fx_lines(new.lines);
    return new;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: a document in dollars is written in a read committed transaction' using errcode = '25001';
  end if;
  if new.company_id is distinct from app_company_id() then
    raise exception 'Axyon: a document is written inside its own company' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text, 0));
  if not currency_is_on(new.currency) then
    raise exception 'Axyon: % is not switched on', new.currency using errcode = 'P0079';
  end if;
  if tg_table_name = 'invoices' then
    if new.issue_date > today then
      raise exception 'Axyon: an invoice in dollars is not dated ahead: that day has no rate yet' using errcode = 'P0079';
    end if;
    if (to_jsonb(new)->>'import_batch_id') is not null then
      raise exception 'Axyon: only invoices in shillings are brought in from earlier records' using errcode = 'P0079';
    end if;
  end if;

  select f.* into r from fx_rate_for(new.currency, least(new.issue_date, today)) f;
  if r.id is null then
    raise exception 'Axyon: there is no rate for %', new.issue_date using errcode = 'P0079';
  end if;
  if new.fx_rate_id is distinct from r.id then
    raise exception 'Axyon: the rate for % is another one now', new.issue_date using errcode = 'P0079';
  end if;
  new.fx_rate_day := r.rate_date;
  new.fx_rate_used := r.rate;
  if tg_table_name = 'invoices' then
    -- Review of the plan, should 16: a rate over 5% from the days around it is not used by whoever typed it.
    select * into typed from fx_rates x where x.id = r.id and x.company_id = new.company_id;
    if typed.typed_twice and typed.entered_by = app_user_id() and not app_is_company_owner() then
      raise exception 'Someone else issues at a rate this far from the days around it' using errcode = '42501';
    end if;
  end if;

  perform assert_fx_lines(new.lines, array['rate', 'net', 'vat'], array['net', 'vat']);
  select sum((l->'fx'->>'net')::bigint) as fx_net, sum((l->'fx'->>'vat')::bigint) as fx_vat, sum(f.net) as net, sum(f.vat) as vat,
         bool_and((l->'fx'->>'net')::bigint = f.fx_net and (l->'fx'->>'vat')::bigint = f.fx_vat and l->>'net' = f.net::text and not l ? 'vatMinor') as exact
    into sums
    from jsonb_array_elements(new.lines) l cross join lateral fx_line_figures((l->'fx'->>'net')::bigint, l->>'vat', r.rate, new.issue_date) f;
  if not coalesce(sums.exact, false) or (new.fx_net_minor, new.fx_vat_minor, new.net_minor, new.vat_minor) is distinct from (sums.fx_net::bigint, sums.fx_vat::bigint, sums.net::bigint, sums.vat::bigint) then
    raise exception 'Axyon: a dollar document''s shillings and VAT are worked out from its dollars at the rate, line by line' using errcode = 'P0079';
  end if;

  new.issuer_details := (coalesce(new.issuer_details, '{}'::jsonb) - 'paymentInstructions')
    || jsonb_build_object('paymentInstructions', (select c.payment_instructions from company_currencies c where c.company_id = new.company_id and c.currency = new.currency));
  return new;
end $$;

/** A new dollar invoice has nothing credited yet: written here, so nobody need send it. */
create or replace function start_fx_credited() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.fx_credited_minor := case when new.currency = 'KES' then null else 0 end;
  return new;
end $$;

-- Named to fire after the VAT guard (…_1_vat) and before 0058's.
create trigger invoices_2_currency before insert on invoices for each row execute function guard_document_currency();
create trigger invoices_2_nothing_credited before insert on invoices for each row execute function start_fx_credited();
create trigger quotes_2_currency before insert on quotes for each row execute function guard_document_currency();

/**
 * A repeating invoice, its drafts, and the invoice a draft becomes: one currency from end to end. No rate is
 * asked: none is needed until a person issues the draft, and the job that makes drafts never stops for one.
 */
create or replace function guard_repeating_currency() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  other char(3);
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.invoice_id is not null and new.invoice_id is distinct from old.invoice_id then
      select i.currency into other from invoices i where i.id = new.invoice_id and i.company_id = new.company_id;
      if other is distinct from new.currency then
        raise exception 'Axyon: a draft is issued in its own currency' using errcode = 'P0079';
      end if;
    end if;
    return new;
  end if;
  if tg_table_name = 'recurring_invoice_drafts' then
    select r.currency into other from recurring_invoices r where r.id = (to_jsonb(new)->>'schedule_id')::uuid and r.company_id = new.company_id;
    if other is distinct from new.currency then
      raise exception 'Axyon: a draft is in the currency of its repeating invoice' using errcode = 'P0079';
    end if;
  end if;
  if new.currency = 'KES' then
    perform assert_no_fx_lines(new.lines);
    return new;
  end if;
  if not currency_is_on(new.currency) then
    raise exception 'Axyon: % is not switched on', new.currency using errcode = 'P0079';
  end if;
  perform assert_fx_lines(new.lines, array['rate', 'net'], array['net']);
  if exists (select 1 from jsonb_array_elements(new.lines) l where l ? 'net') then
    raise exception 'Axyon: a repeating invoice in dollars holds no shillings: they are worked out on the day it is issued' using errcode = 'P0079';
  end if;
  return new;
end $$;

create trigger recurring_invoices_2_currency before insert on recurring_invoices for each row execute function guard_repeating_currency();
create trigger recurring_invoice_drafts_2_currency before insert or update of invoice_id on recurring_invoice_drafts for each row execute function guard_repeating_currency();

/**
 * A credit note on a dollar invoice (must 4). Each line's four figures are what the invoice's line had left
 * before, less what it has left after, with "left" counted in dollars and the invoice's own rate. Worked out
 * here from the invoice and its earlier notes; any other figure is refused.
 */
create or replace function guard_credit_note_currency() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  inv invoices;
  l record;
  code text;
  whole bigint;
  gone bigint;
  taken bigint;
  a record;
  b record;
  seen int[] := '{}';
  t_fx_net bigint := 0; t_fx_vat bigint := 0; t_net bigint := 0; t_vat bigint := 0;
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  -- The invoice first, so that of two notes at once the second counts the first (as 0061a's guard does).
  select * into inv from invoices i where i.id = new.invoice_id and i.company_id = new.company_id for update;
  if inv.id is null or inv.currency <> new.currency then
    raise exception 'Axyon: a credit note is in the currency of its invoice' using errcode = 'P0079';
  end if;
  if new.currency = 'KES' then
    perform assert_no_fx_lines(new.lines);
    return new;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: a document in dollars is written in a read committed transaction' using errcode = '25001';
  end if;
  perform assert_fx_lines(new.lines, array['net', 'vat'], array['net', 'vat']);
  for l in select x as line, x->>'sourceLine' as source from jsonb_array_elements(new.lines) x loop
    if coalesce(l.source, '') !~ '^(0|[1-9][0-9]{0,2})$' or inv.lines->(l.source::int) is null or l.source::int = any (seen) then
      raise exception 'Axyon: each line of a credit note names one line of its invoice, once' using errcode = 'P0079';
    end if;
    seen := seen || l.source::int;
    code := inv.lines->(l.source::int)->>'vat';
    whole := (inv.lines->(l.source::int)->'fx'->>'net')::bigint;
    taken := (l.line->'fx'->>'net')::bigint;
    select coalesce(sum((x->'fx'->>'net')::bigint), 0) into gone
      from credit_notes c, jsonb_array_elements(c.lines) x where c.company_id = new.company_id and c.invoice_id = new.invoice_id and x->>'sourceLine' = l.source;
    if taken < 1 or taken > whole - gone then
      raise exception 'Axyon: a credit note credits no more on a line than is left of it' using errcode = 'P0079';
    end if;
    select * into b from fx_line_figures(whole - gone, code, inv.fx_rate_used, inv.issue_date);
    select * into a from fx_line_figures(whole - gone - taken, code, inv.fx_rate_used, inv.issue_date);
    if l.line->>'vat' <> code or (l.line->'fx'->>'vat')::bigint <> b.fx_vat - a.fx_vat or l.line->>'net' is distinct from (b.net - a.net)::text or l.line->>'vatMinor' is distinct from (b.vat - a.vat)::text then
      raise exception 'Axyon: a credit note takes back what its dollars were at the invoice''s own rate' using errcode = 'P0079';
    end if;
    t_fx_net := t_fx_net + taken; t_fx_vat := t_fx_vat + b.fx_vat - a.fx_vat; t_net := t_net + b.net - a.net; t_vat := t_vat + b.vat - a.vat;
  end loop;
  if (new.fx_net_minor, new.fx_vat_minor, new.net_minor, new.vat_minor) is distinct from (t_fx_net, t_fx_vat, t_net, t_vat) then
    raise exception 'Axyon: a credit note''s lines add up to it, in both currencies' using errcode = 'P0079';
  end if;
  new.issuer_details := new.issuer_details || jsonb_build_object('paymentInstructions', null);
  return new;
end $$;

create trigger credit_notes_2_currency before insert on credit_notes for each row execute function guard_credit_note_currency();

/** What was credited in dollars follows what was credited in shillings: the database's own sum, never sent. Both are owed until both are nil. */
create or replace function follow_fx_credited() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.fx_credited_minor := (select coalesce(sum(c.fx_gross_minor), 0) from credit_notes c where c.invoice_id = new.id and c.company_id = new.company_id);
  if (new.fx_credited_minor = new.fx_gross_minor) <> (new.credited_minor = new.gross_minor) then
    raise exception 'Axyon: an invoice credited in full is credited in full in both currencies' using errcode = 'P0079';
  end if;
  return new;
end $$;

create trigger invoices_2_fx_credited before update of credited_minor on invoices
  for each row when (new.currency <> 'KES') execute function follow_fx_credited();

/** A client's own currency: one that is on. Who may write a client: 0058's guard. */
create or replace function guard_client_currency() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not journal_writer_is_admin() and (tg_op = 'INSERT' or new.default_currency is distinct from old.default_currency) and not currency_is_on(new.default_currency) then
    raise exception 'Axyon: % is not switched on', new.default_currency using errcode = 'P0079';
  end if;
  return new;
end $$;

create trigger clients_2_currency before insert or update of default_currency on clients for each row execute function guard_client_currency();

/** Paystack and M-Pesa are asked for shillings, so never for an invoice in dollars (must 7). FX-3 leaves this. */
create or replace function guard_attempt_currency() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not journal_writer_is_admin() and new.invoice_id is not null
     and exists (select 1 from invoices i where i.id = new.invoice_id and i.company_id = new.company_id and i.currency <> 'KES') then
    raise exception 'Axyon: an invoice in dollars is not paid online' using errcode = 'P0079';
  end if;
  return new;
end $$;

create trigger payment_attempts_2_shillings_only before insert or update of invoice_id on payment_attempts for each row execute function guard_attempt_currency();

-- ------------------------------------------------- which entry carries dollars (FX-1's way in)

/** Receivables carry a document's dollars, whole, on one line; nothing else does; a KES document's entry carries none. */
create or replace function assert_entry_dollars(e journal_entries, p_currency text, p_dollars bigint, p_debit boolean) returns void
language plpgsql stable set search_path = public, pg_temp as $$
begin
  if p_currency = 'KES' then
    if exists (select 1 from journal_lines l where l.entry_id = e.id and l.fx_currency is not null) then
      raise exception 'Axyon: a document in shillings is recorded in shillings alone' using errcode = 'P0079';
    end if;
  elsif (select count(*) from journal_lines l where l.entry_id = e.id and l.fx_currency is not null) <> 1
     or (select count(*) from journal_lines l where l.entry_id = e.id and l.account_code = '1100') <> 1
     or not exists (select 1 from journal_lines l where l.entry_id = e.id and l.account_code = '1100' and l.fx_currency = p_currency::char(3)
                       and l.fx_amount_minor = p_dollars and (l.debit_minor > 0) = p_debit) then
    raise exception 'Axyon: what a client owes in dollars is recorded with its dollars' using errcode = 'P0079';
  end if;
end $$;

create or replace function journal_fx_rule_invoice(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  inv invoices;
begin
  select * into inv from invoices where id = journal_uuid(e.source_id) and company_id = e.company_id;
  perform assert_entry_dollars(e, coalesce(inv.currency, 'KES'), inv.fx_gross_minor, true);
end $$;

create or replace function journal_fx_rule_credit_note(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  note credit_notes;
begin
  select * into note from credit_notes where id = journal_uuid(e.source_id) and company_id = e.company_id;
  perform assert_entry_dollars(e, coalesce(note.currency, 'KES'), note.fx_gross_minor, false);
end $$;

-- ------------------------------------------------------------------ the client's link

/** A dollar document's lines for the client: this list and nothing else, with the dollar price and amount. */
create or replace function public_fx_lines(p_lines jsonb) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
           'description', e->'description', 'detail', e->'detail', 'quantity', e->'quantity', 'rate', e->'fx'->'rate', 'net', e->'fx'->'net', 'vat', e->'vat'))), '[]'::jsonb)
    from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) e
$$;

-- As in 0026, whole, with a dollar document's dollars. A KES document's answer is the same, byte for byte (a test
-- holds it): `currency` and `foreign` are there for a dollar one alone. No rate's id, typist or note is sent.
create or replace function public_document(p_hash bytea, p_count_view boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  l document_links;
  doc jsonb;
  lh uuid;
begin
  l := link_for(p_hash);
  if l.id is null then
    return null;
  end if;
  if l.doc_type = 'invoice' then
    select jsonb_build_object(
             'type', 'invoice', 'number', i.number, 'issueDate', i.issue_date, 'dueDate', i.due_date, 'termsDays', i.terms_days,
             'poNumber', i.po_number, 'client', i.client_details - 'id' - 'withholdsIncomeTax' - 'withholdsVat', 'issuer', i.issuer_details, 'lines', public_lines(i.lines),
             'net', i.net_minor, 'vat', i.vat_minor, 'gross', i.gross_minor, 'credited', i.credited_minor, 'notes', i.notes, 'status', i.status,
             'paid', coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r
                                where r.invoice_id = i.id and r.company_id = l.company_id and r.reversed_at is null), 0))
             || case when i.currency = 'KES' then '{}'::jsonb else jsonb_build_object('currency', i.currency, 'foreign', jsonb_build_object(
                  'lines', public_fx_lines(i.lines), 'net', i.fx_net_minor, 'vat', i.fx_vat_minor, 'gross', i.fx_gross_minor, 'credited', i.fx_credited_minor,
                  'rate', i.fx_rate_used::text, 'rateDay', i.fx_rate_day, 'rateSource', (select x.source from fx_rates x where x.id = i.fx_rate_id and x.company_id = i.company_id))) end,
           i.letterhead_id
      into doc, lh from invoices i where i.id = l.doc_id and i.company_id = l.company_id;
  elsif l.doc_type = 'quote' then
    select (jsonb_build_object(
             'type', 'quote', 'number', q.number, 'issueDate', q.issue_date, 'dueDate', q.expiry_date, 'expiryDate', q.expiry_date,
             'poNumber', q.po_number, 'client', q.client_details - 'id' - 'withholdsIncomeTax' - 'withholdsVat', 'issuer', q.issuer_details, 'lines', public_lines(q.lines),
             'net', q.net_minor, 'vat', q.vat_minor, 'gross', q.gross_minor, 'notes', q.notes, 'status', q.status,
             'respondedAt', q.responded_at, 'respondedName', q.responded_name)
             -- No shillings on a dollar quote: they are worked out on the invoice's day.
             - case when q.currency = 'KES' then array[]::text[] else array['lines', 'net', 'vat', 'gross'] end)
             || case when q.currency = 'KES' then '{}'::jsonb else jsonb_build_object('currency', q.currency, 'foreign', jsonb_build_object(
                  'lines', public_fx_lines(q.lines), 'net', q.fx_net_minor, 'vat', q.fx_vat_minor, 'gross', q.fx_gross_minor)) end,
           q.letterhead_id
      into doc, lh from quotes q where q.id = l.doc_id and q.company_id = l.company_id;
  else
    select jsonb_build_object(
             'type', 'credit_note', 'number', c.number, 'issueDate', c.issue_date, 'dueDate', c.issue_date, 'reason', c.reason,
             'invoiceNumber', (select number from invoices where id = c.invoice_id and company_id = l.company_id),
             'client', c.client_details - 'id' - 'withholdsIncomeTax' - 'withholdsVat', 'issuer', c.issuer_details, 'lines', public_lines(c.lines),
             'net', c.net_minor, 'vat', c.vat_minor, 'gross', c.gross_minor, 'status', 'issued')
             || case when c.currency = 'KES' then '{}'::jsonb else (select jsonb_build_object('currency', c.currency, 'foreign', jsonb_build_object(
                  'lines', public_fx_lines(c.lines), 'net', c.fx_net_minor, 'vat', c.fx_vat_minor, 'gross', c.fx_gross_minor,
                  'rate', i.fx_rate_used::text, 'rateDay', i.fx_rate_day, 'rateSource', (select x.source from fx_rates x where x.id = i.fx_rate_id and x.company_id = i.company_id)))
                  from invoices i where i.id = c.invoice_id and i.company_id = l.company_id) end,
           c.letterhead_id
      into doc, lh from credit_notes c where c.id = l.doc_id and c.company_id = l.company_id;
  end if;
  if doc is null then
    return null;
  end if;
  doc := doc
    || jsonb_build_object('letterhead', (select jsonb_build_object('id', x.id, 'margins', x.margins, 'hasNext', x.next_hash is not null) from letterheads x where x.id = lh and x.company_id = l.company_id))
    || jsonb_build_object('look', (select jsonb_build_object('primaryColor', b.primary_color, 'secondaryColor', b.secondary_color, 'inkColor', b.ink_color,
                                                           'neutralColor', b.neutral_color, 'actionSource', b.action_source, 'warmth', b.warmth,
                                                           'documentFooter', b.document_footer, 'hasLogo', b.logo is not null)
                                   from company_branding b where b.company_id = l.company_id))
    || jsonb_build_object('expiresAt', l.expires_at)
    || jsonb_build_object('etims', case when l.doc_type in ('invoice', 'credit_note') then etims_public(l.company_id, l.doc_type, l.doc_id) end);
  if p_count_view then
    update document_links set view_count = view_count + 1, last_viewed_at = now(), first_viewed_at = coalesce(first_viewed_at, now()) where id = l.id;
    if l.first_viewed_at is null then
      insert into document_events (company_id, doc_type, doc_id, kind) values (l.company_id, l.doc_type, l.doc_id, 'viewed');
    end if;
  end if;
  return doc;
end $$;

commit;
