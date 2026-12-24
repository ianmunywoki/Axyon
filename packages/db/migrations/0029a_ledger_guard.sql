-- Three controls Ian approved on 23 Dec 2026 (approval AP-017). docs/DECISIONS.md, "The ledger
-- guard, the Accountant's view of pay runs, and petty cash under the co-signed limit".
--
-- 1. THE LEDGER GUARD (security review of pull request 52, M4, ledger half; older than wave 1).
--    Until now the database let anyone signed in to a company write any journal entry: as the
--    app's role, by SQL, an Employee with no grants posted balanced entries with source `stock`,
--    `asset` and `depreciation` and nothing behind them. From here on a journal entry commits only
--    when the thing it says it records exists in the same company, is in the right state, points
--    back at this entry, agrees with its amounts where that is cheap to check, and the person
--    writing holds the grant that thing needs. One rule per source type, in a function named
--    journal_rule_<source type>(journal_entries). A source type with no such function is refused.
--    Later migrations add a source type by creating its function: they never re-create the guard.
--    See "Adding a journal source type" in docs/DECISIONS.md.
--
--    Also here, the same class of hole on stock (M4, stock half, what was left; L7): a stock
--    movement must agree with the document it names, not only name one that exists.
--
-- 2. THE ACCOUNTANT SEES PAY RUNS AGAIN, view only (`payroll:view`; no `hr`, no export).
--
-- 3. PETTY CASH UNDER THE CO-SIGNED LIMIT RULE. The amount above which a voucher needs a second
--    person moves from petty_cash_policy (any holder of pettycash:admin changed it alone) to
--    approval_limits, key `petty_cash`: proposed with controls:edit, co-signed with
--    controls:approve, never by the proposer (0024's guard_limit_change and guard_approval_limit).
--    The key lists of both tables become the seven keys of waves 1 and 2.
--
-- Wave 1's migrations (0025 to 0029) are not edited: everything here is a new function, a new
-- trigger, a new index, or a constraint this migration owns. No temporary tables.

begin;

-- ============================================================================================
-- 1. The ledger guard
-- ============================================================================================

-- ------------------------------------------------------------------ small helpers

/** Text as a uuid, or null when it is not one (source_id and document_id are text). Never raises. */
create or replace function journal_uuid(p text) returns uuid
language sql immutable as $$
  select case when p ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then p::uuid end
$$;

/**
 * Is the role writing this the schema's owner or a superuser? The same question is_schema_admin()
 * (0004) asks, for the hot path: it is asked for every journal entry. Read straight from pg_class
 * and pg_roles (is_schema_admin() goes through the pg_tables view), and written in PL/pgSQL so
 * its plan is kept for the session: a SQL function called from a trigger is planned again for
 * every statement. Measured on PostgreSQL 16: 0.4 ms a call for is_schema_admin(), 0.01 ms here.
 */
create or replace function journal_writer_is_admin() returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return coalesce((select r.rolsuper or r.oid = (select c.relowner from pg_class c where c.oid = 'public.companies'::regclass)
                     from pg_roles r where r.rolname = current_user), false);
end $$;

/** What an entry moves: the sum of its debits (which equals its credits once it balances). PL/pgSQL for the same reason. */
create or replace function journal_total(p_entry uuid) returns bigint
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return (select coalesce(sum(l.debit_minor), 0)::bigint from journal_lines l where l.entry_id = p_entry);
end $$;

/**
 * What an entry adds to a set of accounts: debits less credits. With journal_total it pins one
 * side of an entry: "the total is the invoice's gross, and so is what lands on receivables" leaves
 * no debit anywhere else. PL/pgSQL for the same reason.
 */
create or replace function journal_side(p_entry uuid, p_accounts text[]) returns bigint
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return (select coalesce(sum(l.debit_minor - l.credit_minor), 0)::bigint from journal_lines l where l.entry_id = p_entry and l.account_code = any (p_accounts));
end $$;

/**
 * Does an entry touch a control account other than the ones its kind of posting always uses? A
 * control account is one of the standard ones (journal_control_accounts, below) or the ledger
 * account of a bank or mobile money account the company added later (money_accounts, 0027). Money, receivables, payables and tax are what the journal rule
 * keeps for a second person, so no other kind of entry reaches them except in its own way: an
 * invoice touches receivables and output VAT and never the bank. PL/pgSQL for the same reason.
 */
create or replace function journal_strays(p_entry uuid, p_allowed text[]) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return exists (select 1 from journal_lines l where l.entry_id = p_entry and l.account_code <> all (p_allowed)
                    and (l.account_code = any (journal_control_accounts())
                         or exists (select 1 from money_accounts m where m.company_id = l.company_id and m.ledger_account = l.account_code)));
end $$;

/**
 * Accounts that hold money or mirror documents: a manual journal touching one needs a second
 * person unless the owner posts it. The same list as CONTROL_ACCOUNTS in services/reports.ts
 * (test/ledger-guard.test.ts compares the two); change both together.
 */
create or replace function journal_control_accounts() returns text[]
language sql immutable as $$
  select array['1010', '1015', '1020', '1025', '1030', '1035', '1100', '1140', '1145', '1150', '1160', '2000', '2025', '2030', '2100', '2105', '2110', '2115']
$$;

/** The company's journal limit (0024): its own once a change is co-signed, or KES 250,000. */
create or replace function app_journal_limit() returns bigint
language sql stable as $$
  select coalesce((select l.amount_minor from approval_limits l where l.company_id = app_company_id() and l.key = 'journal'), 25000000)
$$;

/** The company's petty cash limit (section 3): its own once a change is co-signed, or KES 5,000. */
create or replace function app_petty_cash_limit() returns bigint
language sql stable as $$
  select coalesce((select l.amount_minor from approval_limits l where l.company_id = app_company_id() and l.key = 'petty_cash'), 500000)
$$;

-- ------------------------------------------------------------------ indexed lookups
--
-- The guard finds a document by its primary key wherever the entry names it. These are for the
-- places where the document is found from the entry instead.
create index journal_entries_source on journal_entries (company_id, source_type, source_id);
create index arrival_allocations_entry on arrival_allocations (company_id, journal_entry_id);
create index wht_certificates_entry on wht_certificates (company_id, journal_entry_id);
create index journal_requests_entry on journal_requests (company_id, entry_id) where entry_id is not null;
create index if not exists credit_notes_by_invoice on credit_notes (company_id, invoice_id);
create index capitalised_bill_lines_entry on capitalised_bill_lines (company_id, journal_entry_id) where journal_entry_id is not null;

-- ------------------------------------------------------------------ entries and lines, as written
--
-- An entry is stamped with the time of the transaction that writes it, whatever the writer sent.
-- Its lines are written in that same transaction and never afterwards: "posted in this
-- transaction" is `posted_at = now()`, the test wave 1's guards use for "decided now".
--
-- The period lock and a posting, at the same moment. 0001 refuses an entry dated in a locked
-- period by reading the lock as the entry is written. A transaction that had written its entry and
-- then stayed open could commit after the books were locked over it. So every posting holds a
-- shared lock on its company's period until its transaction ends, and moving the period lock
-- (guard_period_lock, below) takes the same lock alone: it waits for postings under way, and a
-- posting that waited for it reads the lock again here. Postings never wait for each other.
-- (A 64-bit key of its own, so two companies do not share one: lockCompany in the API hashes the
-- company's id alone, this hashes it with a prefix.)
create or replace function journal_period_key(p_company uuid) returns bigint
language sql immutable as $$
  select hashtextextended('period:' || p_company::text, 0)
$$;

create or replace function guard_journal_entry_insert() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  locked date;
begin
  -- Fix check of pull request 59, M2. What follows reads the lock as it stands now, which only a READ
  -- COMMITTED transaction does: a REPEATABLE READ or SERIALIZABLE session begun before the books were
  -- locked would read them as still open, and the rules would read their documents as of then too.
  -- The API posts at read committed, always. The schema's owner (a restore, a migration) is not held to it.
  if current_setting('transaction_isolation') <> 'read committed' and not journal_writer_is_admin() then
    raise exception 'Axyon: journal entries are posted in a read committed transaction' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock_shared(journal_period_key(new.company_id));
  select p.locked_through into locked from period_locks p where p.company_id = new.company_id;
  if locked is not null and new.entry_date <= locked then
    raise exception 'Axyon: the books are locked through %', locked using errcode = 'P0003';
  end if;
  -- The usual case sends no time and gets now() from the column's default: nothing to do.
  if new.posted_at is distinct from now() and not journal_writer_is_admin() then
    new.posted_at := now();
  end if;
  return new;
end $$;

create trigger journal_entries_stamp before insert on journal_entries
  for each row execute function guard_journal_entry_insert();

-- Lines are also written in order, each numbered after the last. The guard below runs for an
-- entry's last line, and "last" has to mean the line written last: see there.
create or replace function guard_journal_line_insert() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  -- Two look-ups by primary key for every line; who is writing is asked only when one fails.
  if not exists (select 1 from journal_entries e where e.id = new.entry_id and e.company_id = new.company_id and e.posted_at = now())
     and not journal_writer_is_admin() then
    raise exception 'Axyon: a journal entry''s lines are written with it, never added afterwards' using errcode = '42501';
  end if;
  if exists (select 1 from journal_lines l where l.entry_id = new.entry_id and l.line_no >= new.line_no)
     and not journal_writer_is_admin() then
    raise exception 'Axyon: a journal entry''s lines are written in order, each numbered after the last' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger journal_lines_with_entry before insert on journal_lines
  for each row execute function guard_journal_line_insert();

-- UPDATE and DELETE were already impossible (no grant to the app's role, and forbid_change for
-- every role). TRUNCATE skips row triggers, so it is refused separately, for every role.
create trigger journal_entries_no_truncate before truncate on journal_entries for each statement execute function forbid_change();
create trigger journal_lines_no_truncate before truncate on journal_lines for each statement execute function forbid_change();

-- Only a reversal names the entry it reverses (review of pull request 59, M1). 0001's index lets an
-- entry be reversed once, and counts any entry that names it: a one-cent journal naming a
-- receipt's entry used up that receipt's reversal. NOT VALID: it holds for every entry written
-- from now on, and an upgrade is not stopped by an entry of long ago.
alter table journal_entries add constraint journal_entries_reversal_named
  check ((source_type = 'reversal') = (reversal_of is not null)) not valid;

-- ------------------------------------------------------------------ the guard itself
--
-- Runs when the transaction commits, because an entry is written before the document that points
-- at it (the document's foreign key needs the entry to exist first). It is a constraint trigger:
-- SET CONSTRAINTS can make it run sooner, never skip it, and only the table's owner can disable it.
--
-- It hangs on the entry's lines, not only on the entry. A deferred check that has been made to run
-- early (SET CONSTRAINTS … IMMEDIATE) has run for good, and lines can still be written in the same
-- transaction: checked on the entry alone, a small journal could pass and then grow into the bank.
-- So every line queues the check, and the check runs in full for the entry's last line: lines are
-- written in order (guard_journal_line_insert), so the last line is the one written last, and
-- whenever lines are added its check is still to come. The entry's own trigger refuses an entry
-- with no lines, which no line would ever speak for.
--
-- Who is exempt is settled when the row is written, not at commit: a trigger's WHEN clause is
-- evaluated straight after the insert, as the role doing the insert. So an entry and lines written
-- by the role that owns the schema, by a superuser, or inside a SECURITY DEFINER function those
-- own (a migration's backfill, a restore, a definer function added later) are not queued for the
-- check, and nothing an ordinary session does afterwards (SET ROLE included) changes what was
-- queued for its own. The app's role, with or without a person set, is always checked. (A definer
-- function writes an entry and its lines together: lines it added to an entry the app's role
-- wrote would not be checked.)
--
-- The function runs with the rights of the session that commits (no SECURITY DEFINER): it sees
-- what that person may see. Every rule needs a grant that lets its document be read.
create or replace function check_journal_entry_source() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  e journal_entries;
  rule regprocedure;
  line_count int;
  debits bigint;
  credits bigint;
begin
  if tg_table_name = 'journal_entries' then
    -- An entry with no lines never reached 0001's balance check, which fires on lines, and no line
    -- of its own will bring it here. Refused in 0001's own words. With lines, they bring it.
    if (select count(*) from journal_lines l where l.entry_id = new.id and l.company_id = new.company_id) < 2 then
      raise exception 'Axyon: journal entry % needs at least two lines', new.id using errcode = 'P0002';
    end if;
    return null;
  end if;

  -- A line. Only the entry's last line carries the check (one look-up by primary key for the others).
  if exists (select 1 from journal_lines l where l.entry_id = new.entry_id and l.line_no > new.line_no) then
    return null;
  end if;
  select * into e from journal_entries where id = new.entry_id and company_id = new.company_id;
  if e.id is null then
    raise exception 'Axyon: a journal line belongs to an entry of this company' using errcode = '42501';
  end if;
  -- The rules below compare totals, so balance is settled first, in 0001's own words.
  select count(*), coalesce(sum(l.debit_minor), 0), coalesce(sum(l.credit_minor), 0) into line_count, debits, credits
    from journal_lines l where l.entry_id = e.id and l.company_id = e.company_id;
  if line_count < 2 then
    raise exception 'Axyon: journal entry % needs at least two lines', e.id using errcode = 'P0002';
  end if;
  if debits <> credits then
    raise exception 'Axyon: journal entry % is unbalanced (debits %, credits %)', e.id, debits, credits using errcode = 'P0002';
  end if;

  rule := to_regprocedure(format('public.journal_rule_%s(public.journal_entries)', e.source_type));
  -- Only a function the schema's owner made counts as a rule.
  if rule is null or not exists (
       select 1 from pg_proc p join pg_class t on t.oid = 'public.journal_entries'::regclass
        where p.oid = rule and p.proowner = t.relowner) then
    raise exception 'Axyon: nothing posts journal entries of type "%" yet, so this one is refused', e.source_type using errcode = '42501';
  end if;
  execute format('select public.%I($1)', 'journal_rule_' || e.source_type) using e;
  return null;
end $$;

create constraint trigger journal_entries_source_guard after insert on journal_entries
  deferrable initially deferred for each row
  when (not journal_writer_is_admin())
  execute function check_journal_entry_source();

-- Named to fire after 0001's journal_lines_balanced (triggers on one event fire in name order).
create constraint trigger journal_lines_source_guard after insert on journal_lines
  deferrable initially deferred for each row
  when (not journal_writer_is_admin())
  execute function check_journal_entry_source();

-- ------------------------------------------------------------------ the rules, one per source type
--
-- Each takes the entry and returns nothing, or raises: 42501 when the person may not post it,
-- 23514 when no document stands behind it. `e.id` is always this entry; a document "points back"
-- when its journal_entry_id is e.id, which also means a document has one entry and no second.
-- `me` is the person signed in. Where a posting's control side is always the same account (1100
-- receivables, 2000 payables, 2025 client credits, 1030 petty cash, 1010 and 1020 for a payment's
-- channel), the rule holds the entry to it, so a document can't carry an entry of another shape.

/** `invoice`: an invoice issued now by this person (invoices:create), for the invoice's gross. */
create or replace function journal_rule_invoice(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  inv invoices;
  me uuid := app_user_id();
begin
  if me is null or not app_can('invoices', 'create') then
    raise exception 'Your role does not allow issuing invoices' using errcode = '42501';
  end if;
  select * into inv from invoices where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if inv.id is null or inv.journal_entry_id is distinct from e.id or inv.import_batch_id is not null
     or inv.created_by is distinct from me or e.prepared_by is distinct from me or e.approved_by is not null
     or e.entry_date <> inv.issue_date or journal_total(e.id) <> inv.gross_minor
     or journal_side(e.id, array['1100']) <> inv.gross_minor or journal_strays(e.id, array['1100', '2100']) then
    raise exception 'Axyon: an invoice entry records an invoice issued now, by the person issuing it, for its total' using errcode = '23514';
  end if;
end $$;

/** `credit_note`: a credit note issued now by this person (invoices:edit), for its gross, against its invoice. */
create or replace function journal_rule_credit_note(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  note credit_notes;
  me uuid := app_user_id();
begin
  if me is null or not app_can('invoices', 'edit') then
    raise exception 'Your role does not allow crediting invoices' using errcode = '42501';
  end if;
  select * into note from credit_notes where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if note.id is null or note.journal_entry_id is distinct from e.id or note.created_by is distinct from me
     or e.prepared_by is distinct from me or e.approved_by is not null
     or e.document_id is distinct from note.invoice_id::text or journal_total(e.id) <> note.gross_minor
     or journal_side(e.id, array['1100']) <> -note.gross_minor or journal_strays(e.id, array['1100', '2100'])
     -- Review of pull request 59, L3: an invoice is never credited for more than it was for.
     or (select coalesce(sum(c.gross_minor), 0) from credit_notes c where c.company_id = e.company_id and c.invoice_id = note.invoice_id)
        > (select i.gross_minor from invoices i where i.id = note.invoice_id and i.company_id = e.company_id) then
    raise exception 'Axyon: a credit note entry records a credit note issued now, by the person issuing it, for its total' using errcode = '23514';
  end if;
end $$;

/**
 * `receipt`: money allocated from an arrival (0027) in this transaction. The entry is the one its
 * allocations name, and what it debits is the money allocated plus the tax the client withheld.
 *   - A person: payments:create, a receipt they recorded, in their own name.
 *   - No person (a provider's confirmation reaching Axyon): every allocation's arrival came from
 *     Paystack or M-Pesa, is confirmed, and rests on a payment attempt for that invoice settled in
 *     this transaction. Money beyond what the invoice owed has a client credit and no receipt.
 */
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
begin
  if me is not null and not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  select coalesce(sum(a.amount_minor), 0), count(*),
         count(*) filter (where a.reversed_at is not null or a.kind not in ('invoice', 'client_credit')
                             or (a.kind = 'invoice' and a.receipt_id is distinct from journal_uuid(e.source_id)))
    into allocated, parts, loose
    from arrival_allocations a where a.company_id = e.company_id and a.journal_entry_id = e.id;
  select * into rcpt from receipts where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if rcpt.id is not null then
    if rcpt.journal_entry_id is distinct from e.id or rcpt.reversed_at is not null or e.document_id is distinct from rcpt.invoice_id::text then
      raise exception 'Axyon: a payment entry records the payment it names, for its invoice' using errcode = '23514';
    end if;
    withheld := rcpt.withheld_income_tax_minor + rcpt.withheld_vat_minor;
    withheld_vat := rcpt.withheld_vat_minor;
  end if;
  -- Every side: the money on the accounts it arrived in, the tax withheld on its two accounts, and
  -- all of it off receivables and client credits. Nothing is left for a line anywhere else.
  if parts = 0 or loose > 0 or journal_total(e.id) <> allocated + withheld or e.approved_by is not null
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
    if rcpt.id is null or rcpt.created_by is distinct from me or e.prepared_by is distinct from me then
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

/** `bill`: a supplier bill recorded now by this person (bills:create), for its gross. */
create or replace function journal_rule_bill(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  bill bills;
  me uuid := app_user_id();
begin
  if me is null or not app_can('bills', 'create') then
    raise exception 'Your role does not allow recording bills' using errcode = '42501';
  end if;
  select * into bill from bills where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if bill.id is null or bill.journal_entry_id is distinct from e.id or bill.created_by is distinct from me
     or e.prepared_by is distinct from me or e.approved_by is not null
     or e.entry_date <> bill.bill_date or journal_total(e.id) <> bill.gross_minor
     or journal_side(e.id, array['2000']) <> -bill.gross_minor or journal_strays(e.id, array['2000', '1160']) then
    raise exception 'Axyon: a bill entry records a bill recorded now, by the person recording it, for its total' using errcode = '23514';
  end if;
end $$;

/** `bill_payment`: paying a bill, recorded now by this person (bills:approve), for what was paid plus the tax withheld. */
create or replace function journal_rule_bill_payment(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  pay bill_payments;
  bill bills;
  me uuid := app_user_id();
begin
  if me is null or not app_can('bills', 'approve') then
    raise exception 'Your role does not allow paying bills' using errcode = '42501';
  end if;
  select * into pay from bill_payments where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if pay.id is null or pay.journal_entry_id is distinct from e.id or pay.created_by is distinct from me
     or e.prepared_by is distinct from me or e.approved_by is not null
     or e.document_id is distinct from pay.bill_id::text or journal_total(e.id) <> pay.amount_minor + pay.wht_minor
     or journal_side(e.id, array['2000']) <> pay.amount_minor + pay.wht_minor
     or journal_side(e.id, array[case pay.channel when 'bank' then '1010' else '1020' end]) <> -pay.amount_minor
     or journal_side(e.id, array['2110']) <> -pay.wht_minor then
    raise exception 'Axyon: a bill payment entry records a payment recorded now, by the person recording it, for its amount' using errcode = '23514';
  end if;
  -- The bill itself: paid in full, once (0006's unique key). Who may pay it is 0024's guard on bill_payments.
  select * into bill from bills b where b.id = pay.bill_id and b.company_id = e.company_id;
  if bill.id is null or pay.amount_minor + pay.wht_minor <> bill.gross_minor or pay.wht_minor <> bill.wht_minor then
    raise exception 'Axyon: a bill is paid in full: its total, less the tax withheld' using errcode = '23514';
  end if;

end $$;

/**
 * `payroll`: a pay run approved now by this person, or a payment of what an approved run owes
 * recorded now by this person. Both need payroll:approve.
 *   - The run: prepared by its preparer, approved by someone else (or by the owner alone, marked
 *     on the run, which 0016's pay_run_guard holds to the owner). Net pay in the entry is the
 *     run's net pay.
 *   - A payment: for its amount, against its run.
 */
create or replace function journal_rule_payroll(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  run pay_runs;
  pay payroll_payments;
  me uuid := app_user_id();
begin
  if me is null or not app_can('payroll', 'approve') then
    raise exception 'Your role does not allow approving or paying payroll' using errcode = '42501';
  end if;
  select * into run from pay_runs where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if run.id is not null then
    if run.journal_entry_id is distinct from e.id or run.status <> 'approved' or run.approved_by is distinct from me
       or e.prepared_by is distinct from run.prepared_by
       or (run.prepared_by = me and not (run.self_approved and app_is_company_owner() and e.approved_by is null))
       or (run.prepared_by <> me and e.approved_by is distinct from me)
       or (select coalesce(sum(l.credit_minor - l.debit_minor), 0) from journal_lines l where l.entry_id = e.id and l.account_code = '2150')
          <> coalesce((run.totals->>'netPay')::bigint, 0)
       or journal_strays(e.id, array[]::text[]) then
      raise exception 'Axyon: a payroll entry records a pay run approved now, by the person approving it, for its net pay' using errcode = '23514';
    end if;
    return;
  end if;
  select * into pay from payroll_payments where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if pay.id is null or pay.journal_entry_id is distinct from e.id or pay.created_by is distinct from me
     or e.prepared_by is distinct from me or e.approved_by is not null
     or e.document_id is distinct from pay.run_id::text or journal_total(e.id) <> pay.amount_minor
     or journal_side(e.id, array[case pay.channel when 'bank' then '1010' else '1020' end]) <> -pay.amount_minor
     or journal_strays(e.id, array[case pay.channel when 'bank' then '1010' else '1020' end])
     or not exists (select 1 from pay_runs r where r.id = pay.run_id and r.company_id = e.company_id and r.status = 'approved') then
    raise exception 'Axyon: a payroll entry records a pay run approved now or a payroll payment recorded now, for its amount' using errcode = '23514';
  end if;
end $$;

/**
 * `journal`: a manual journal, under the rule it has always had in the API, now held here too.
 *   - A withholding tax certificate for a payment (payments:create): the certificate recorded now
 *     by this person, for its amount. (It moves the credit between two control accounts, and the
 *     certificate is its document.)
 *   - A journal a second person approved (journals:approve): the request, prepared by someone
 *     else, approved now by this person, posted with exactly the lines that were asked for.
 *   - Posted straight away by its preparer (journals:create): by the company's owner, or below
 *     the co-signed journal limit and away from every control account.
 */
create or replace function journal_rule_journal(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  cert wht_certificates;
  req journal_requests;
  me uuid := app_user_id();
begin
  if me is null then
    raise exception 'A journal is posted by a person' using errcode = '42501';
  end if;
  select * into cert from wht_certificates where company_id = e.company_id and journal_entry_id = e.id;
  if cert.receipt_id is not null then
    if not app_can('payments', 'create') then
      raise exception 'Your role does not allow recording withholding certificates' using errcode = '42501';
    end if;
    if cert.recorded_by is distinct from me or e.prepared_by is distinct from me or e.approved_by is not null
       or journal_total(e.id) <> cert.amount_minor
       or journal_side(e.id, array['1140']) <> cert.amount_minor or journal_side(e.id, array['1145']) <> -cert.amount_minor
       or not exists (select 1 from receipts r where r.id = cert.receipt_id and r.company_id = e.company_id
                         and r.reversed_at is null and r.withheld_income_tax_minor = cert.amount_minor) then
      raise exception 'Axyon: a certificate entry records the certificate, by the person recording it, for its amount' using errcode = '23514';
    end if;
    return;
  end if;
  select * into req from journal_requests where company_id = e.company_id and entry_id = e.id;
  if req.id is not null then
    if not app_can('journals', 'approve') then
      raise exception 'Your role does not allow approving journals' using errcode = '42501';
    end if;
    if req.status <> 'approved' or req.decided_by is distinct from me or req.decided_at is distinct from now() or req.prepared_by = me
       or e.prepared_by is distinct from req.prepared_by or e.approved_by is distinct from me
       or e.entry_date <> req.entry_date or journal_total(e.id) <> req.total_minor
       or (select count(*) from journal_lines l where l.entry_id = e.id) <> jsonb_array_length(req.lines)
       or exists (
            (select l.account_code, l.debit_minor, l.credit_minor, count(*) from journal_lines l where l.entry_id = e.id group by 1, 2, 3)
            except
            (select x->>'account', coalesce((x->>'debit')::bigint, 0), coalesce((x->>'credit')::bigint, 0), count(*)
               from jsonb_array_elements(req.lines) x group by 1, 2, 3)) then
      raise exception 'Axyon: an approved journal is posted as it was asked for, by a second person' using errcode = '23514';
    end if;
    return;
  end if;
  if not app_can('journals', 'create') then
    raise exception 'Your role does not allow posting journals' using errcode = '42501';
  end if;
  if e.prepared_by is distinct from me or e.approved_by is not null then
    raise exception 'Axyon: a journal posted straight away is in the name of the person posting it' using errcode = '23514';
  end if;
  if not app_is_company_owner() and (
       journal_total(e.id) >= app_journal_limit()
       -- A control account: the standard ones, and any bank or mobile money account the company added
       -- later (Ian, 17 Dec 2026, AP-014: the limit is fine "if it doesn't touch bank").
       or journal_strays(e.id, array[]::text[])) then
    raise exception 'A journal at or above the limit, or touching a control account, waits for a second person' using errcode = '42501';
  end if;
end $$;

/**
 * `opening`: what a company brings in from earlier records (0013).
 *   - The opening balances: their batch, written now by the company's owner alone. The amounts
 *     are the file's and are kept nowhere else, so they are not compared.
 *   - An unpaid invoice brought forward: the imported invoice, written now with its batch by this
 *     person (the owner, or settings:edit), for the invoice's total.
 */
create or replace function journal_rule_opening(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  inv invoices;
  batch import_batches;
  me uuid := app_user_id();
begin
  if me is null or not (app_is_company_owner() or app_can('settings', 'edit')) then
    raise exception 'Only the company owner, or someone who can change company settings, brings in earlier records' using errcode = '42501';
  end if;
  if e.prepared_by is distinct from me or e.approved_by is not null then
    raise exception 'Axyon: earlier records are brought in by the person bringing them in' using errcode = '23514';
  end if;
  select * into batch from import_batches where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if batch.id is not null then
    if not app_is_company_owner() then
      raise exception 'Only the company owner brings in opening balances' using errcode = '42501';
    end if;
    if batch.kind <> 'opening_balances' or batch.journal_entry_id is distinct from e.id or batch.created_by is distinct from me
       or batch.reversed_at is not null or e.entry_date is distinct from batch.opening_date then
      raise exception 'Axyon: an opening entry records the opening balances brought in now' using errcode = '23514';
    end if;
    return;
  end if;
  select * into inv from invoices where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if inv.id is null or inv.journal_entry_id is distinct from e.id or inv.import_batch_id is null or inv.created_by is distinct from me
     or journal_total(e.id) <> inv.gross_minor or journal_side(e.id, array['1100']) <> inv.gross_minor
     or journal_side(e.id, array['3400']) <> -inv.gross_minor
     or not exists (select 1 from import_batches x where x.id = inv.import_batch_id and x.company_id = e.company_id and x.created_by = me and x.created_at = now()) then
    raise exception 'Axyon: an opening entry records an invoice or the balances brought in now, for that amount' using errcode = '23514';
  end if;
end $$;

/**
 * `petty_cash`: a voucher paid, or a cash count's difference booked.
 *   - A voucher: posted, for its amount, in its creator's name. Its creator alone
 *     (pettycash:create) at or under the co-signed petty cash limit, or the owner; above it,
 *     someone else with pettycash:approve.
 *   - A count: booked, for its difference, in the counter's name, by someone else with
 *     pettycash:approve; the owner's own count is booked by the owner.
 */
create or replace function journal_rule_petty_cash(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  vch petty_cash_vouchers;
  cnt petty_cash_counts;
  me uuid := app_user_id();
begin
  if me is null then
    raise exception 'Petty cash is recorded by a person' using errcode = '42501';
  end if;
  select * into vch from petty_cash_vouchers where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if vch.id is not null then
    if vch.journal_entry_id is distinct from e.id or vch.status <> 'posted' or e.prepared_by is distinct from vch.created_by
       or e.approved_by is distinct from vch.approved_by or journal_total(e.id) <> vch.amount_minor
       or journal_side(e.id, array['1030']) <> -vch.amount_minor or journal_side(e.id, array[vch.expense_account, '1160']) <> vch.amount_minor
       -- H1: an expense account (a voucher written before the guard on its table could name any), and no other control account.
       or journal_side(e.id, array['1160']) <> vch.vat_minor or journal_strays(e.id, array['1030', '1160'])
       or not exists (select 1 from accounts a where a.company_id = e.company_id and a.code = vch.expense_account and a.type = 'expense' and not a.is_contra) then
      raise exception 'Axyon: a petty cash entry records a voucher paid now, for its amount' using errcode = '23514';
    end if;
    if vch.approved_by is null then
      if vch.created_by is distinct from me or not app_can('pettycash', 'create')
         or (vch.amount_minor > app_petty_cash_limit() and not app_is_company_owner()) then
        raise exception 'A voucher above the petty cash limit waits for a second person' using errcode = '42501';
      end if;
    elsif vch.approved_by is distinct from me or vch.created_by = me or not app_can('pettycash', 'approve') then
      raise exception 'A voucher is approved by someone else, allowed to approve petty cash' using errcode = '42501';
    end if;
    return;
  end if;
  select * into cnt from petty_cash_counts where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if cnt.id is null or cnt.journal_entry_id is distinct from e.id or cnt.status <> 'booked' or e.prepared_by is distinct from cnt.created_by
     or journal_total(e.id) <> abs(cnt.difference_minor)
     or journal_side(e.id, array['1030']) <> cnt.difference_minor or journal_side(e.id, array['6330']) <> -cnt.difference_minor
     or journal_strays(e.id, array['1030']) then
    raise exception 'Axyon: a petty cash entry records a voucher paid or a count booked now, for its amount' using errcode = '23514';
  end if;
  if cnt.approved_by is distinct from me
     or (cnt.created_by = me and not (app_is_company_owner() and app_can('pettycash', 'create') and e.approved_by is null))
     or (cnt.created_by <> me and not (app_can('pettycash', 'approve') and e.approved_by is not distinct from me)) then
    raise exception 'A cash count is booked by someone else, allowed to approve petty cash' using errcode = '42501';
  end if;
end $$;

/** `transfer`: a petty cash box topped up from the bank or M-Pesa, recorded now by this person (pettycash:create), for its amount. */
create or replace function journal_rule_transfer(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  topup petty_cash_topups;
  me uuid := app_user_id();
begin
  if me is null or not app_can('pettycash', 'create') then
    raise exception 'Your role does not allow topping up petty cash' using errcode = '42501';
  end if;
  select * into topup from petty_cash_topups where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if topup.id is null or topup.journal_entry_id is distinct from e.id or topup.created_by is distinct from me
     or e.prepared_by is distinct from me or e.approved_by is not null or journal_total(e.id) <> topup.amount_minor
     or journal_side(e.id, array['1030']) <> topup.amount_minor
     or journal_side(e.id, array[case topup.channel when 'bank' then '1010' else '1020' end]) <> -topup.amount_minor then
    raise exception 'Axyon: a transfer entry records a top-up recorded now, by the person recording it, for its amount' using errcode = '23514';
  end if;
end $$;

/** `expense_claim`: an approved claim paid now by this person (claims:approve), for the claim's total. */
create or replace function journal_rule_expense_claim(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  claim expense_claims;
  me uuid := app_user_id();
begin
  if me is null or not app_can('claims', 'approve') then
    raise exception 'Your role does not allow paying claims' using errcode = '42501';
  end if;
  select * into claim from expense_claims where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if claim.id is null or claim.journal_entry_id is distinct from e.id or claim.status <> 'paid' or claim.decided_by is null
     -- Approved by someone other than the claimant; the company's owner approves their own (guard_expense_claim holds who decided).
     or (claim.decided_by = claim.claimant_id and not exists (select 1 from companies c where c.id = e.company_id and c.owner_user_id = claim.decided_by))
     or claim.paid_by is distinct from me or e.prepared_by is distinct from me
     or (e.approved_by is not null and (e.approved_by is distinct from claim.decided_by or e.approved_by = me))
     or journal_total(e.id) <> claim.total_minor
     or journal_side(e.id, array[case claim.channel when 'bank' then '1010' when 'mpesa' then '1020' else '1030' end]) <> -claim.total_minor
     or journal_strays(e.id, array[case claim.channel when 'bank' then '1010' when 'mpesa' then '1020' else '1030' end]) then
    raise exception 'Axyon: a claim entry records an approved claim paid now, by the person paying it, for its total' using errcode = '23514';
  end if;
end $$;

/**
 * `stock`: the value of goods moved (0028), or a bill's price differences against its order. One
 * entry per document, in the name of the person writing it.
 *   - Goods moved: the entry names the document its movements name (a goods received note, an
 *     invoice, a credit note, a count, or opening stock). Every movement of that document is
 *     written in this transaction by this person, and what the entry adds to the stock accounts
 *     of the items moved is exactly what the movements add to their value. The grant is the
 *     document's: a goods received note inventory:create, a sale invoices:create, a return
 *     invoices:edit, a count or adjustment inventory:approve, opening stock the owner alone. A
 *     goods received note and an approved count point back at the entry themselves.
 *   - No movements under that id: a bill recorded now from a purchase order by this person
 *     (bills:create). The difference is worked out from the order's prices line by line and is
 *     not re-computed here.
 */
create or replace function journal_rule_stock(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  doc uuid := journal_uuid(e.source_id);
  moves int;
  sources int;
  strays int;
  src text;
  moved bigint;
  ok boolean;
  bill bills;
begin
  if me is null then
    raise exception 'Stock is moved by a person' using errcode = '42501';
  end if;
  if e.prepared_by is distinct from me or e.approved_by is not null
     or exists (select 1 from journal_entries x where x.company_id = e.company_id and x.source_type = 'stock' and x.source_id = e.source_id and x.id <> e.id) then
    raise exception 'Axyon: a stock entry is the one entry for its document, in the name of the person moving the stock' using errcode = '23514';
  end if;
  select count(*), count(distinct m.source_type),
         count(*) filter (where m.created_by is distinct from me or m.created_at is distinct from now()
                             or (m.journal_entry_id is not null and m.journal_entry_id <> e.id)),
         min(m.source_type), coalesce(sum(m.value_minor), 0)
    into moves, sources, strays, src, moved
    from stock_movements m
   where m.company_id = e.company_id and m.source_id = doc
     and m.source_type = any (array['goods_receipt', 'invoice', 'credit_note', 'count', 'opening']);
  if moves = 0 then
    if not app_can('bills', 'create') then
      raise exception 'Your role does not allow recording bills' using errcode = '42501';
    end if;
    select * into bill from bills b where b.id = doc and b.company_id = e.company_id and b.purchase_order_id is not null
                                       and b.created_by = me and b.created_at = now();
    -- The difference is the bill's lines against the order's prices: never more than the two
    -- together, and only between goods received not invoiced and the cost accounts.
    if bill.id is null
       or journal_total(e.id) > bill.gross_minor + (
            select coalesce(sum(ceil((m->>'quantity')::numeric * (o->>'unitPrice')::numeric)), 0)
              from purchase_orders po, jsonb_array_elements(bill.match_lines) m, jsonb_array_elements(po.lines) o
             where po.id = bill.purchase_order_id and po.company_id = e.company_id and (o->>'line') = (m->>'orderLine'))
       or exists (select 1 from journal_lines l join accounts a on a.company_id = l.company_id and a.code = l.account_code
                   where l.entry_id = e.id and l.account_code <> '2005' and a.type <> 'expense') then
      raise exception 'Axyon: a stock entry records goods moved now, or the price differences of a bill recorded now from its order' using errcode = '23514';
    end if;
    return;
  end if;
  ok := case src
    when 'invoice' then app_can('invoices', 'create')
    when 'credit_note' then app_can('invoices', 'edit')
    when 'goods_receipt' then app_can('inventory', 'create')
    when 'count' then app_can('inventory', 'approve')
    when 'opening' then app_is_company_owner()
    else false
  end;
  if not coalesce(ok, false) then
    raise exception 'Your role does not allow this stock movement' using errcode = '42501';
  end if;
  if sources <> 1 or strays > 0
     or moved <> (select coalesce(sum(l.debit_minor - l.credit_minor), 0) from journal_lines l
                   where l.entry_id = e.id and l.account_code in (
                     select i.inventory_account from catalogue_items i
                      where i.company_id = e.company_id and i.id in (
                        select m.item_id from stock_movements m
                         where m.company_id = e.company_id and m.source_id = doc and m.source_type = src)))
     -- The other side is a cost account, goods received not invoiced, or opening balance equity: nothing else.
     or exists (select 1 from journal_lines l join accounts a on a.company_id = l.company_id and a.code = l.account_code
                 where l.entry_id = e.id and l.account_code not in ('2005', '3400') and a.type <> 'expense' and a.statement_line <> 'Inventories') then
    raise exception 'Axyon: a stock entry records the movements of one document, written now by this person, for their value' using errcode = '23514';
  end if;
  ok := case src
    when 'goods_receipt' then exists (select 1 from goods_receipts g where g.id = doc and g.company_id = e.company_id and g.journal_entry_id = e.id and g.created_by = me)
    when 'count' then exists (select 1 from stock_counts k where k.id = doc and k.company_id = e.company_id and k.journal_entry_id = e.id
                                 and k.status = 'approved' and k.decided_by = me and k.decided_at = now())
    when 'invoice' then exists (select 1 from invoices i where i.id = doc and i.company_id = e.company_id and i.created_at = now())
    when 'credit_note' then exists (select 1 from credit_notes c where c.id = doc and c.company_id = e.company_id and c.created_at = now())
    else true
  end;
  if not ok then
    raise exception 'Axyon: a stock entry records the document that moved the goods, written now' using errcode = '23514';
  end if;
end $$;

/**
 * `asset`: three things in the asset register (0029).
 *   - A disposal approved now by this person (assets:approve): the entry takes the asset's cost
 *     off its account. Gain, loss and catch-up depreciation are worked out and not re-computed here.
 *   - An asset brought in from earlier records, by the company's owner (assets:create), for its cost.
 *   - A bill line's cost moved to an asset account (assets:create): the line registered now by
 *     this person, for its cost, against its bill.
 */
create or replace function journal_rule_asset(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  disposal asset_disposals;
  asset fixed_assets;
  category asset_categories;
  bill_line capitalised_bill_lines;
  money text;
  me uuid := app_user_id();
begin
  if me is null then
    raise exception 'The asset register is kept by a person' using errcode = '42501';
  end if;
  select * into disposal from asset_disposals where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if disposal.id is not null then
    if not app_can('assets', 'approve') then
      raise exception 'Your role does not allow approving disposals' using errcode = '42501';
    end if;
    if disposal.journal_entry_id is distinct from e.id or disposal.status <> 'approved' or disposal.decided_by is distinct from me
       or disposal.decided_at is distinct from now() or e.prepared_by is distinct from disposal.requested_by
       or e.approved_by is distinct from (case when disposal.requested_by = me then null else me end)
       or e.entry_date <> disposal.disposal_date then
      raise exception 'Axyon: an asset entry records a disposal approved now, by the person approving it, for the asset''s cost' using errcode = '23514';
    end if;
    -- What the disposal records, side by side: the cost off the asset's account, the money in on
    -- its channel, output VAT, and a total that leaves room for the gain it states and no more.
    -- Every other line is on the category's two depreciation accounts or on gain and loss on disposal.
    select f.* into asset from fixed_assets f where f.id = disposal.asset_id and f.company_id = e.company_id;
    select c.* into category from asset_categories c where c.id = asset.category_id and c.company_id = e.company_id;
    money := case disposal.channel when 'bank' then '1010' when 'mpesa' then '1020' end;
    if category.id is null
       or journal_side(e.id, array[category.asset_account]) <> -asset.cost_minor
       or journal_total(e.id) <> asset.cost_minor + coalesce(disposal.vat_minor, 0) + greatest(coalesce(disposal.gain_minor, 0), 0)
       or journal_side(e.id, array['2100']) <> -coalesce(disposal.vat_minor, 0)
       or (money is not null and journal_side(e.id, array[money]) <> disposal.proceeds_minor + coalesce(disposal.vat_minor, 0))
       or exists (select 1 from journal_lines l where l.entry_id = e.id
                     and l.account_code <> all (array[category.asset_account, category.accum_account, category.expense_account, '2100', '4520', '7020', coalesce(money, '2100')])) then
      raise exception 'Axyon: an asset entry records a disposal approved now, by the person approving it, for the asset''s cost' using errcode = '23514';
    end if;
    return;
  end if;
  if not app_can('assets', 'create') then
    raise exception 'Your role does not allow adding assets' using errcode = '42501';
  end if;
  if e.prepared_by is distinct from me or e.approved_by is not null then
    raise exception 'Axyon: an asset entry is in the name of the person adding the asset' using errcode = '23514';
  end if;
  select * into asset from fixed_assets where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if asset.id is not null then
    if not app_is_company_owner() then
      raise exception 'Only the company owner brings in assets from earlier records' using errcode = '42501';
    end if;
    if asset.journal_entry_id is distinct from e.id or asset.origin <> 'opening' or asset.created_by is distinct from me
       or journal_total(e.id) <> asset.cost_minor then
      raise exception 'Axyon: an asset entry records an asset brought in now, for its cost' using errcode = '23514';
    end if;
    return;
  end if;
  select * into bill_line from capitalised_bill_lines where company_id = e.company_id and journal_entry_id = e.id;
  if bill_line.bill_id is null or bill_line.created_by is distinct from me or e.document_id is distinct from bill_line.bill_id::text
     or journal_total(e.id) <> bill_line.cost_minor
     -- The cost moves from where a bill may put it (a cost account, or equipment) to an equipment account.
     or exists (select 1 from journal_lines l join accounts a on a.company_id = l.company_id and a.code = l.account_code
                 where l.entry_id = e.id and not (a.type = 'asset' and a.code ~ '^1[56]' and not a.is_contra)
                   and not (l.credit_minor > 0 and a.type = 'expense' and not a.is_contra)) then
    raise exception 'Axyon: an asset entry records a disposal, an asset brought in, or a bill line registered now, for its cost' using errcode = '23514';
  end if;
end $$;

/** `depreciation`: a month's run made now by this person (assets:edit), for the run's total, dated the month's last day. */
create or replace function journal_rule_depreciation(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  run depreciation_runs;
  me uuid := app_user_id();
begin
  if me is null or not app_can('assets', 'edit') then
    raise exception 'Your role does not allow running depreciation' using errcode = '42501';
  end if;
  select * into run from depreciation_runs where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if run.id is null or run.journal_entry_id is distinct from e.id or run.status <> 'posted' or run.created_by is distinct from me
     or e.prepared_by is distinct from me or e.approved_by is not null
     or e.entry_date <> (run.month + interval '1 month' - interval '1 day')::date or journal_total(e.id) <> run.total_minor
     -- Charged to an expense account, against accumulated depreciation: nothing else.
     or exists (select 1 from journal_lines l join accounts a on a.company_id = l.company_id and a.code = l.account_code
                 where l.entry_id = e.id and not (l.debit_minor > 0 and a.type = 'expense' and not a.is_contra)
                   and not (l.credit_minor > 0 and a.type = 'asset' and a.is_contra and a.code ~ '^1[56]')) then
    raise exception 'Axyon: a depreciation entry records a run made now, by the person running it, for its total' using errcode = '23514';
  end if;
end $$;

/**
 * `reversal`: the mirror image of one earlier entry of the same company, once. The foreign key
 * on (reversal_of, company_id) keeps it in the company and 0001's unique index keeps it to one.
 * Here: the entry it reverses is not itself a reversal, the lines are its lines with the sides
 * swapped, and the rule for reversing that kind of entry agrees, in a function named
 * journal_reversal_rule_<the original's source type>(reversal, original). A kind with no such
 * function is never reversed this way.
 */
create or replace function journal_rule_reversal(e journal_entries) returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  orig journal_entries;
  rule regprocedure;
  me uuid := app_user_id();
begin
  if me is null then
    raise exception 'An entry is reversed by a person' using errcode = '42501';
  end if;
  select * into orig from journal_entries where id = e.reversal_of and company_id = e.company_id;
  if orig.id is null or orig.source_type = 'reversal' or orig.reversal_of is not null then
    raise exception 'Axyon: a reversal names one entry of this company that is not itself a reversal' using errcode = '23514';
  end if;
  if e.prepared_by is distinct from me or e.approved_by is not null
     or exists (
          (select l.account_code, l.debit_minor, l.credit_minor, count(*) from journal_lines l where l.entry_id = e.id group by 1, 2, 3)
          except
          (select l.account_code, l.credit_minor, l.debit_minor, count(*) from journal_lines l where l.entry_id = orig.id group by 1, 2, 3))
     or (select count(*) from journal_lines l where l.entry_id = e.id) <> (select count(*) from journal_lines l where l.entry_id = orig.id) then
    raise exception 'Axyon: a reversal is the mirror image of the entry it reverses, in the name of the person reversing it' using errcode = '23514';
  end if;
  rule := to_regprocedure(format('public.journal_reversal_rule_%s(public.journal_entries, public.journal_entries)', orig.source_type));
  if rule is null or not exists (
       select 1 from pg_proc p join pg_class t on t.oid = 'public.journal_entries'::regclass
        where p.oid = rule and p.proowner = t.relowner) then
    raise exception 'Axyon: entries of type "%" are not reversed this way', orig.source_type using errcode = '42501';
  end if;
  execute format('select public.%I($1, $2)', 'journal_reversal_rule_' || orig.source_type) using e, orig;
end $$;

/** Reversing a payment (0012): by someone with payments:edit, in their own name, recorded on the receipt. */
create or replace function journal_reversal_rule_receipt(e journal_entries, orig journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
begin
  if not app_can('payments', 'edit') then
    raise exception 'Your role does not allow reversing payments' using errcode = '42501';
  end if;
  if not exists (select 1 from receipts r where r.id = journal_uuid(orig.source_id) and r.company_id = e.company_id and r.journal_entry_id = orig.id
                    and r.reversal_entry_id = e.id and r.reversed_by = app_user_id()) then
    raise exception 'Axyon: a payment''s reversal is recorded on its receipt, by the person reversing it' using errcode = '23514';
  end if;
end $$;

/** Voiding a paid voucher (0015): by someone with pettycash:edit, recorded on the voucher. A booked count is not reversed. */
create or replace function journal_reversal_rule_petty_cash(e journal_entries, orig journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
begin
  if not app_can('pettycash', 'edit') then
    raise exception 'Your role does not allow voiding vouchers' using errcode = '42501';
  end if;
  if not exists (select 1 from petty_cash_vouchers v where v.id = journal_uuid(orig.source_id) and v.company_id = e.company_id and v.journal_entry_id = orig.id
                    and v.void_entry_id = e.id and v.status = 'void' and v.voided_by = app_user_id()) then
    raise exception 'Axyon: a voucher''s reversal is recorded on the voucher, by the person voiding it' using errcode = '23514';
  end if;
end $$;

/** Undoing a depreciation run (0029): by someone with assets:edit, recorded on the run. */
create or replace function journal_reversal_rule_depreciation(e journal_entries, orig journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
begin
  if not app_can('assets', 'edit') then
    raise exception 'Your role does not allow undoing depreciation' using errcode = '42501';
  end if;
  if not exists (select 1 from depreciation_runs r where r.id = journal_uuid(orig.source_id) and r.company_id = e.company_id and r.journal_entry_id = orig.id
                    and r.undo_entry_id = e.id and r.status = 'undone' and r.undone_by = app_user_id()) then
    raise exception 'Axyon: a run''s reversal is recorded on the run, by the person undoing it' using errcode = '23514';
  end if;
end $$;

/** Reversing the opening balances (0013): the company's owner alone, recorded on their batch. A brought-forward invoice is not reversed. */
create or replace function journal_reversal_rule_opening(e journal_entries, orig journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
begin
  if not app_is_company_owner() then
    raise exception 'Only the company owner reverses opening balances' using errcode = '42501';
  end if;
  if not exists (select 1 from import_batches b where b.id = journal_uuid(orig.source_id) and b.company_id = e.company_id and b.kind = 'opening_balances'
                    and b.journal_entry_id = orig.id and b.reversal_entry_id = e.id and b.reversed_by = app_user_id()) then
    raise exception 'Axyon: the opening balances'' reversal is recorded on their batch, by the owner' using errcode = '23514';
  end if;
end $$;

/**
 * Reversing a manual journal: the company's owner alone (journals:create). No screen does this
 * yet; the owner may post the same lines as a journal of their own, so this gives nobody anything
 * new, and it keeps the link to the entry reversed. (The development seed uses it.)
 */
create or replace function journal_reversal_rule_journal(e journal_entries, orig journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
begin
  if not (app_is_company_owner() and app_can('journals', 'create')) then
    raise exception 'Only the company owner reverses a journal' using errcode = '42501';
  end if;
end $$;

-- `settlement`, `other_receipt`, `bank_charge`, `refund` and `credit_applied` are in the list of
-- source types and nothing posts them yet. They have no rule, so they are refused, until the part
-- that first posts one adds its function.

-- ------------------------------------------------------------------ what the rules lean on
--
-- A document's link to its entry is set once. Where the app's role may write the column at all
-- (a voucher is posted after it is written, a run after it is prepared), it goes from empty to an
-- entry and then stays: otherwise a document could be pointed at a second, forged entry while the
-- first stayed in the books.
create or replace function guard_entry_link() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  col text;
  was text;
begin
  if is_schema_admin() then
    return new;
  end if;
  foreach col in array tg_argv loop
    was := to_jsonb(old) ->> col;
    if was is not null and (to_jsonb(new) ->> col) is distinct from was then
      raise exception 'Axyon: a document keeps the journal entry that recorded it' using errcode = '42501';
    end if;
  end loop;
  return new;
end $$;

create trigger petty_cash_vouchers_entry_link before update of journal_entry_id, void_entry_id on petty_cash_vouchers
  for each row execute function guard_entry_link('journal_entry_id', 'void_entry_id');
create trigger petty_cash_counts_entry_link before update of journal_entry_id on petty_cash_counts
  for each row execute function guard_entry_link('journal_entry_id');
create trigger expense_claims_entry_link before update of journal_entry_id on expense_claims
  for each row execute function guard_entry_link('journal_entry_id');
create trigger pay_runs_entry_link before update of journal_entry_id on pay_runs
  for each row execute function guard_entry_link('journal_entry_id');
create trigger journal_requests_entry_link before update of entry_id on journal_requests
  for each row execute function guard_entry_link('entry_id');
create trigger stock_counts_entry_link before update of journal_entry_id on stock_counts
  for each row execute function guard_entry_link('journal_entry_id');
create trigger asset_disposals_entry_link before update of journal_entry_id on asset_disposals
  for each row execute function guard_entry_link('journal_entry_id');
create trigger depreciation_runs_entry_link before update of undo_entry_id on depreciation_runs
  for each row execute function guard_entry_link('undo_entry_id');
create trigger receipts_entry_link before update of reversal_entry_id on receipts
  for each row execute function guard_entry_link('reversal_entry_id');
create trigger import_batches_entry_link before update of reversal_entry_id on import_batches
  for each row execute function guard_entry_link('reversal_entry_id');

-- A journal waiting for a second person (0004) had only the API between it and its approval: by
-- SQL an approver could write a request in a colleague's name and approve it. Now a request is
-- written pending, by its preparer (journals:create), and decided once, now, by someone else with
-- journals:approve, in their own name.
create or replace function guard_journal_request() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.prepared_by is distinct from app_user_id() or not app_can('journals', 'create') then
      raise exception 'A journal is asked for by the person preparing it, allowed to post journals' using errcode = '42501';
    end if;
    if new.status <> 'pending' or new.decided_by is not null or new.decided_at is not null or new.entry_id is not null then
      raise exception 'A journal asked for starts as waiting' using errcode = '42501';
    end if;
    new.prepared_at := now();
    return new;
  end if;
  if old.status <> 'pending' or new.status not in ('approved', 'rejected') then
    raise exception 'A journal asked for is decided once' using errcode = '42501';
  end if;
  if new.decided_by is distinct from app_user_id() or new.decided_at is distinct from now()
     or new.decided_by = old.prepared_by or not app_can('journals', 'approve') then
    raise exception 'Someone other than the person who prepared a journal, allowed to approve journals, decides it, now' using errcode = '42501';
  end if;
  if (new.status = 'approved') <> (new.entry_id is not null) then
    raise exception 'An approved journal names its entry, and a rejected one has none' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger journal_requests_guard before insert or update on journal_requests
  for each row execute function guard_journal_request();

-- The period lock (0001) is what "locked periods are refused" rests on, and any member could move
-- it by SQL. Now as the API has always had it: locking forward needs reports:approve, in the
-- locker's own name; moving a lock back is the company owner's alone.
create or replace function guard_period_lock() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  -- Alone with the period: postings under way finish first, and those that follow read this lock
  -- (guard_journal_entry_insert). For every role.
  perform pg_advisory_xact_lock(journal_period_key(new.company_id));
  if is_schema_admin() then
    return new;
  end if;
  if new.locked_by is distinct from app_user_id() then
    raise exception 'The books are locked or reopened in the name of the person doing it' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new.locked_through < old.locked_through then
    if not app_is_company_owner() then
      raise exception 'Only the company owner can reopen locked books' using errcode = '42501';
    end if;
  elsif not app_can('reports', 'approve') then
    raise exception 'Your role does not allow locking the books' using errcode = '42501';
  -- Review of pull request 59, L2, as the API has it: only days that have passed (in Kenya), and
  -- the current month only by the company's owner.
  elsif new.locked_through > ((now() at time zone 'UTC') + interval '3 hours')::date then
    raise exception 'Only dates that have passed can be locked' using errcode = '23514';
  elsif new.locked_through >= date_trunc('month', (now() at time zone 'UTC') + interval '3 hours')::date and not app_is_company_owner() then
    raise exception 'Only the company owner can lock the current month' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger period_locks_guard before insert or update on period_locks
  for each row execute function guard_period_lock();

-- ------------------------------------------------------------------ claims, vouchers and cash counts
--
-- The security review of pull request 59, C1. The rules for `expense_claim` and `petty_cash` read
-- who wrote, who approved and what state from these three tables (0015), and nothing but
-- row-level security stood between a person with the grant and those columns: an Accountant
-- approved and paid their own claim in one statement, wrote a voucher above the limit "in the
-- owner's name" and approved it, and booked a count "the owner made". Now, as wave 1 does for its
-- own documents: the writer is the person signed in, a record starts in its first state with
-- nothing decided, and it is decided once, by the person signed in, who is someone else wherever
-- the API asks for someone else. These are the API's rules (services/claims.ts, pettycash.ts).

/**
 * Fix check, FL1: a claim, a voucher or a count is marked paid with the entry that records it, not
 * with any entry: one of this company, of the record's kind, naming the record, written in this
 * transaction. (Otherwise a record could say "paid" with nothing posted, and could never then be paid.)
 */
create or replace function journal_entry_is_for(p_entry uuid, p_company uuid, p_type text, p_record uuid) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return exists (select 1 from journal_entries e where e.id = p_entry and e.company_id = p_company
                    and e.source_type = p_type and e.source_id = p_record::text and e.posted_at = now());
end $$;

create or replace function guard_expense_claim() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    -- Whose claim it is and that it starts as submitted is 0015's row policy (claims_submit), which answers after this.
    if new.decided_by is not null or new.decided_at is not null or new.paid_by is not null or new.paid_at is not null or new.journal_entry_id is not null then
      raise exception 'A claim is handed in with nothing decided' using errcode = '42501';
    end if;
    return new;
  end if;
  if not app_can('claims', 'approve') then
    raise exception 'Your role does not allow approving or paying claims' using errcode = '42501';
  end if;
  if old.status = 'submitted' and new.status in ('approved', 'rejected') then
    if new.decided_by is distinct from me or new.decided_at is null or new.paid_by is not null or new.paid_at is not null or new.journal_entry_id is not null then
      raise exception 'A claim is decided by the person deciding it, and paid afterwards' using errcode = '42501';
    end if;
    if old.claimant_id = me and not app_is_company_owner() then
      raise exception 'Someone else must approve your own claim' using errcode = '42501';
    end if;
  elsif old.status = 'approved' and new.status = 'paid' then
    if new.paid_by is distinct from me or new.paid_at is null or new.journal_entry_id is null
       or (new.decided_by, new.decided_at) is distinct from (old.decided_by, old.decided_at) or new.reject_reason is distinct from old.reject_reason then
      raise exception 'An approved claim is paid by the person paying it, and its approval stays as it was' using errcode = '42501';
    end if;
    if not journal_entry_is_for(new.journal_entry_id, new.company_id, 'expense_claim', new.id) then
      raise exception 'A record is marked paid with the journal entry that records it, written now' using errcode = '23514';
    end if;
  else
    raise exception 'A claim is approved or turned down once, and paid once after it is approved' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger expense_claims_guard before insert or update on expense_claims
  for each row execute function guard_expense_claim();

create or replace function guard_petty_cash_voucher() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.created_by is distinct from me or not app_can('pettycash', 'create') then
      raise exception 'A voucher is written by the person signed in, allowed to write vouchers' using errcode = '42501';
    end if;
    if new.status <> 'awaiting_approval' or new.journal_entry_id is not null or new.approved_by is not null or new.approved_at is not null
       or new.rejected_by is not null or new.voided_by is not null or new.voided_at is not null or new.void_entry_id is not null then
      raise exception 'A new voucher waits to be paid or approved' using errcode = '42501';
    end if;
    -- Review of pull request 59, H1: the column took any account, so a voucher moved payables, the bank or VAT.
    if not exists (select 1 from accounts a where a.company_id = new.company_id and a.code = new.expense_account
                      and a.type = 'expense' and not a.is_contra and a.is_active) then
      raise exception 'A voucher is booked to an expense account in use' using errcode = '23514';
    end if;
    return new;
  end if;
  if old.status = 'awaiting_approval' and new.status = 'posted' then
    if new.journal_entry_id is null or new.rejected_by is not null or new.voided_by is not null or new.void_entry_id is not null then
      raise exception 'A voucher is paid with its journal entry' using errcode = '42501';
    end if;
    if new.approved_by is null then
      -- Paid by its writer alone: at or under the co-signed limit, or the company's owner.
      if new.approved_at is not null or old.created_by is distinct from me or not app_can('pettycash', 'create')
         or (old.amount_minor > app_petty_cash_limit() and not app_is_company_owner()) then
        raise exception 'A voucher above the petty cash limit waits for a second person' using errcode = '42501';
      end if;
    elsif new.approved_by is distinct from me or old.created_by = me or new.approved_at is distinct from now() or not app_can('pettycash', 'approve') then
      raise exception 'A voucher is approved by someone else, allowed to approve petty cash, now' using errcode = '42501';
    end if;
    if not journal_entry_is_for(new.journal_entry_id, new.company_id, 'petty_cash', new.id) then
      raise exception 'A record is marked paid with the journal entry that records it, written now' using errcode = '23514';
    end if;
  elsif old.status = 'awaiting_approval' and new.status = 'rejected' then
    if new.rejected_by is distinct from me or old.created_by = me or not app_can('pettycash', 'approve')
       or new.journal_entry_id is not null or new.approved_by is not null or new.voided_by is not null or new.void_entry_id is not null then
      raise exception 'A voucher is turned down by someone else, allowed to approve petty cash' using errcode = '42501';
    end if;
  elsif old.status in ('awaiting_approval', 'posted') and new.status = 'void' then
    if new.voided_by is distinct from me or new.voided_at is distinct from now() or not app_can('pettycash', 'edit')
       or (old.status = 'posted') <> (new.void_entry_id is not null)
       or (new.journal_entry_id, new.approved_by, new.approved_at, new.rejected_by) is distinct from (old.journal_entry_id, old.approved_by, old.approved_at, old.rejected_by) then
      raise exception 'A voucher is voided by the person voiding it, allowed to void vouchers, with its reversal if it was paid' using errcode = '42501';
    end if;
  else
    raise exception 'A voucher is paid or turned down once, and voided once' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger petty_cash_vouchers_guard before insert or update on petty_cash_vouchers
  for each row execute function guard_petty_cash_voucher();

create or replace function guard_petty_cash_count() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.created_by is distinct from me or not app_can('pettycash', 'create') then
      raise exception 'Cash is counted by the person signed in, allowed to count it' using errcode = '42501';
    end if;
    if new.status not in ('balanced', 'awaiting_approval') or new.approved_by is not null or new.approved_at is not null or new.journal_entry_id is not null then
      raise exception 'A new count balances, or waits for its difference to be booked' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.status <> 'awaiting_approval' or new.status not in ('booked', 'rejected') then
    raise exception 'A count''s difference is booked or turned down once' using errcode = '42501';
  end if;
  if new.approved_by is distinct from me or new.approved_at is distinct from now() or (new.status = 'booked') <> (new.journal_entry_id is not null) then
    raise exception 'A count is decided by the person deciding it, now, and booked with its journal entry' using errcode = '42501';
  end if;
  -- Someone else, allowed to approve; the owner books their own count (and has no need to turn it down).
  if (old.created_by = me and not (new.status = 'booked' and app_is_company_owner() and app_can('pettycash', 'create')))
     or (old.created_by <> me and not app_can('pettycash', 'approve')) then
    raise exception 'A cash count is booked by someone else, allowed to approve petty cash' using errcode = '42501';
  end if;
  if new.status = 'booked' and not journal_entry_is_for(new.journal_entry_id, new.company_id, 'petty_cash', new.id) then
    raise exception 'A record is marked paid with the journal entry that records it, written now' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger petty_cash_counts_guard before insert or update on petty_cash_counts
  for each row execute function guard_petty_cash_count();

-- The same fault, looked for in every document a rule trusts (DECISIONS has the table). One more
-- had it: a bill's recorder is whoever the writer typed (0006 has no guard on bills), so "whoever
-- recorded a bill doesn't record paying it" (0024's guard on bill payments, the owner excepted)
-- rested on a name the payer could write. Now a bill is recorded in the recorder's own name, and
-- journal_rule_bill_payment holds the payment to the bill's total.
create or replace function guard_bill_recorded_by() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if new.created_by is distinct from app_user_id() or not app_can('bills', 'create') or new.status <> 'unpaid' then
    raise exception 'A bill is recorded in the name of the person recording it, allowed to record bills' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger bills_recorded_by before insert on bills
  for each row execute function guard_bill_recorded_by();

-- ============================================================================================
-- Stock: a movement agrees with the document it names (M4, stock half, what was left)
-- ============================================================================================
--
-- 0028 checks at commit that the document a movement names exists. That left a real id standing
-- in for a made-up one: by SQL, Billing wrote `sold` -5 against an invoice with no goods on it,
-- the Storekeeper `received` +500 against a goods received note for 10, and an approver
-- `adjusted` -30 against a count approved earlier. Now, at commit, for the movement's item:
--   * goods received: the note is written in this transaction by the same person, and the
--     movements for the item add up to the note's quantity for it (not its value: goods that fill
--     a gap left by selling below zero go in at less than the note's value, by design);
--   * sold: the invoice is issued in this transaction, and the movements add up to what its lines
--     sell of the item;
--   * returned: the credit note is issued in this transaction, and no more of the item has come
--     back on the invoice's credit notes than the invoice sold;
--   * counted or adjusted: the count is approved in this transaction by the same person, the
--     movement's kind is the count's, and the movements add up to the count's difference for it.
-- A count is approved once (0028's guard_stock_count), so an approved count is used once.
-- New triggers only: 0028 is not edited, and its own checks still run.
create or replace function check_stock_movement_agrees() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  qty numeric;
  doc_qty numeric;
  grn goods_receipts;
  inv invoices;
  note credit_notes;
  cnt stock_counts;
begin
  if new.source_type not in ('goods_receipt', 'invoice', 'credit_note', 'count') then
    return null;
  end if;
  select coalesce(sum(m.quantity), 0) into qty
    from stock_movements m
   where m.company_id = new.company_id and m.source_type = new.source_type and m.source_id = new.source_id and m.item_id = new.item_id;

  if new.source_type = 'goods_receipt' then
    select * into grn from goods_receipts where id = new.source_id and company_id = new.company_id;
    select coalesce(sum((l->>'quantity')::numeric), 0) into doc_qty
      from jsonb_array_elements(grn.lines) l where lower(l->>'itemId') = new.item_id::text;
    if grn.id is null or grn.created_at is distinct from now() or grn.created_by is distinct from new.created_by or qty <> doc_qty
       -- No more value than the note gives the item (less, where goods fill a gap left by selling below zero).
       or (select coalesce(sum(m.value_minor), 0) from stock_movements m
            where m.company_id = new.company_id and m.source_type = 'goods_receipt' and m.source_id = new.source_id and m.item_id = new.item_id)
          > (select coalesce(sum((l->>'value')::numeric), 0) from jsonb_array_elements(grn.lines) l where lower(l->>'itemId') = new.item_id::text) then
      raise exception 'Goods go into stock with their goods received note, for the quantity it records' using errcode = '23514';
    end if;

  elsif new.source_type = 'invoice' then
    select * into inv from invoices where id = new.source_id and company_id = new.company_id;
    select coalesce(sum((l->>'quantity')::numeric), 0) into doc_qty
      from jsonb_array_elements(inv.lines) l where lower(l->>'itemId') = new.item_id::text;
    if inv.id is null or inv.created_at is distinct from now() or inv.created_by is distinct from new.created_by or -qty <> doc_qty then
      raise exception 'Goods leave stock when their invoice is issued, for the quantity its lines sell' using errcode = '23514';
    end if;

  elsif new.source_type = 'credit_note' then
    select * into note from credit_notes where id = new.source_id and company_id = new.company_id;
    if note.id is null or note.created_at is distinct from now() or note.created_by is distinct from new.created_by
       or (select coalesce(sum(m.quantity), 0) from stock_movements m
            where m.company_id = new.company_id and m.item_id = new.item_id
              and ((m.source_type = 'invoice' and m.source_id = note.invoice_id)
                or (m.source_type = 'credit_note' and m.source_id in (select c.id from credit_notes c where c.invoice_id = note.invoice_id and c.company_id = new.company_id)))) > 0 then
      raise exception 'Goods come back with their credit note, and never more than its invoice sold' using errcode = '23514';
    end if;

  else
    select * into cnt from stock_counts where id = new.source_id and company_id = new.company_id;
    select coalesce(sum((l->>'difference')::numeric), 0) into doc_qty
      from jsonb_array_elements(cnt.lines) l where lower(l->>'itemId') = new.item_id::text;
    if cnt.id is null or cnt.status <> 'approved' or cnt.decided_at is distinct from now() or cnt.decided_by is distinct from new.created_by
       or new.kind <> (case cnt.kind when 'count' then 'counted' else 'adjusted' end) or qty <> doc_qty then
      raise exception 'Stock is corrected when its count or adjustment is approved, for the differences it records' using errcode = '23514';
    end if;
  end if;
  return null;
end $$;

-- The note itself (review of pull request 59, H2). 0028's guard_goods_receipt holds a note to "an
-- approved order still waiting"; nothing held what the note says to the order, so by SQL the
-- Storekeeper received 500 reams at KES 1,800 against an order for 10 at KES 480. Now each line of
-- a note is a line of its order, for the order's item; what has been received on that line, this
-- note included, is no more than was ordered; and its value is the quantity at the order's price
-- (nothing, for a line that is not a stocked item). One note at a time per order.
create or replace function guard_goods_receipt_within_order() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  ord purchase_orders;
begin
  if is_schema_admin() then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('goods-received:' || new.order_id::text, 0));
  select * into ord from purchase_orders o where o.id = new.order_id and o.company_id = new.company_id;
  if ord.id is null
     or new.value_minor <> (select coalesce(sum((l->>'value')::numeric), 0) from jsonb_array_elements(new.lines) l)
     or exists (
          select 1
            from (select (l->>'line') as line, sum((l->>'quantity')::numeric) as quantity, sum((l->>'value')::numeric) as value,
                         bool_or(coalesce((l->>'quantity')::numeric, 0) <= 0) as empty, min(lower(l->>'itemId')) as item, count(distinct lower(l->>'itemId')) as items
                    from jsonb_array_elements(new.lines) l group by 1) n
            left join jsonb_array_elements(ord.lines) o on (o->>'line') = n.line
           where o is null or n.empty or n.items > 1 or n.item is distinct from lower(o->>'itemId')
              or n.value is distinct from (case when coalesce((o->>'stocked')::boolean, false) then round(n.quantity * (o->>'unitPrice')::numeric) else 0 end)
              or n.quantity + (select coalesce(sum((x->>'quantity')::numeric), 0)
                                 from goods_receipts g, jsonb_array_elements(g.lines) x
                                where g.company_id = new.company_id and g.order_id = new.order_id and g.id <> new.id and (x->>'line') = n.line)
                 > (o->>'quantity')::numeric) then
    raise exception 'Goods are received for no more than was ordered, at the order’s price' using errcode = '23514';
  end if;
  return new;
end $$;

-- Named to fire after 0028's goods_receipts_guard, which answers first in its own words.
create trigger goods_receipts_within_order before insert on goods_receipts
  for each row execute function guard_goods_receipt_within_order();

-- WHEN is evaluated as the movement is written (see the ledger guard above): the schema's owner,
-- for a backfill or a restore, is not held to it. Triggers on one event fire in name order, so
-- this one runs after 0028's stock_movements_in_step and stock_movements_source: a movement with
-- no document at all, or a value out of step, is still refused in 0028's words.
create constraint trigger stock_movements_with_document after insert on stock_movements
  deferrable initially deferred for each row
  when (not journal_writer_is_admin())
  execute function check_stock_movement_agrees();

-- ============================================================================================
-- 3. Petty cash under the co-signed limit rule; the approval limit keys of waves 1 and 2
-- ============================================================================================
--
-- This migration owns the key lists from here on. `petty_cash` is live now. `purchase_order`,
-- `bank_charge_kept` and `fx_writeoff` are reserved for wave 2: the database takes them, and the
-- API shows and changes none of them until a later part switches each on.
alter table approval_limits drop constraint approval_limits_key_check;
alter table approval_limits add constraint approval_limits_key_check check (key in
  ('journal', 'stock_adjustment', 'asset_capitalisation', 'petty_cash', 'purchase_order', 'bank_charge_kept', 'fx_writeoff'));
alter table approval_limit_changes drop constraint approval_limit_changes_key_check;
alter table approval_limit_changes add constraint approval_limit_changes_key_check check (key in
  ('journal', 'stock_adjustment', 'asset_capitalisation', 'petty_cash', 'purchase_order', 'bank_charge_kept', 'fx_writeoff'));

-- A reserved key is not proposed (review of pull request 59, L1: by SQL a pending change to
-- `fx_writeoff` was written, shown on the page and co-signed through the API). The list is this
-- function: the migration that switches a key on re-creates it without that key.
create or replace function approval_limit_reserved_keys() returns text[]
language sql immutable as $$
  select array['purchase_order', 'bank_charge_kept', 'fx_writeoff']
$$;

create or replace function guard_reserved_limit_key() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.key = any (approval_limit_reserved_keys()) and not is_schema_admin() then
    raise exception 'That limit is not in use yet' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger approval_limit_changes_in_use before insert on approval_limit_changes
  for each row execute function guard_reserved_limit_key();
create trigger approval_limits_in_use before insert or update on approval_limits
  for each row execute function guard_reserved_limit_key();

-- Each company's own amount is carried across as it stands. A company that never set one has no
-- row in petty_cash_policy and keeps Axyon's KES 5,000 (app_petty_cash_limit, DEFAULT_LIMITS).
-- approval_limits holds at most KES 100 million; petty_cash_policy allowed more, and a company
-- that had set more gets the most the limits table holds. FORCE is lifted only inside this
-- transaction (as 0024 does): the tables stay locked until it ends.
do $$
begin
  alter table approval_limits no force row level security;
  alter table petty_cash_policy no force row level security;

  insert into approval_limits (company_id, key, amount_minor, updated_at)
  select p.company_id, 'petty_cash', least(p.approval_threshold_minor, 10000000000), p.updated_at
    from petty_cash_policy p
  on conflict (company_id, key) do nothing;

  alter table approval_limits force row level security;
  alter table petty_cash_policy force row level security;
end $$;

-- The old table stays as the record of what each company had (nothing reads it any more), and
-- the app's role can no longer write it: there is one way to change the limit.
revoke insert, update on petty_cash_policy from axyon_app;

-- ============================================================================================
-- 2. The Accountant sees pay runs again
-- ============================================================================================
--
-- `payroll:view` for the standard Accountant role: pay runs, payslips and salaries, to post and
-- check the payroll journals and file the returns. Not `hr` (people's records) and not
-- `payroll:export` (the PAYE, SHIF and NSSF files), which was the owner's alone before 0024 too.
-- Insert only: an owner's own changes to the role are left as they are, and nothing is removed.
do $$
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, 'payroll', 'view'
    from roles r
   where r.is_system and r.name = 'Accountant'
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = 'payroll' and p.action = 'view');

  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
