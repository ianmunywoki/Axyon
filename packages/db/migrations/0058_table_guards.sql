-- 0058: every table the app's role can write checks who the person is (docs/DECISIONS.md,
-- 24 Dec 2026, "Table guards"; standing rules, section 1: role checks in the API and again in the
-- database). `packages/api/test/table-guards.test.ts` is the register: it lists every table and
-- every command each role of the app holds, what covers it, and fails when one has no cover.
--
-- Until now 31 tables let someone with no grants at all write them, by SQL as the app's own role
-- (the register's probes, run without this file). An Employee could rename account 2150 and switch it
-- off, which can stop payroll; change the company's KRA PIN; make a public link to an invoice; mark an
-- online payment as succeeded; sign off a month in someone else's name. The API never allowed any of it.
--
--   1. ACCOUNTS AND WHAT ELSE CHANGES THE MEANING OF THINGS: the chart, hidden fields, client links,
--      the company's details.
--   2. BUSINESS RECORDS: clients, suppliers, quotes, the pipeline, repeating invoices, petty cash boxes.
--   3. DOCUMENTS IN THE BOOKS: invoices, credit notes, bills and their payments, top-ups, imports,
--      certificates, credits. Each is written by someone allowed to, in their own name, with the
--      entry that records it, written now. (The ledger guard, 0029a, holds an entry to its
--      document; this holds the document to its entry.)
--   4. EVIDENCE: the audit log, timelines, petty cash's running record, sign-offs. The person and
--      the time are the database's, never the writer's.
--   5. COUNTERS AND QUEUES: numbers move one at a time, by whoever may use them; a payment attempt
--      never begins as paid.
--   6. THE LEDGER RULES, one condition more (review of pull request 77, M1): an invoice, a credit
--      note, a bill or a claim no longer reaches payroll liabilities, stock or goods received not
--      invoiced; and an inventory account a company adds beside 1200 counts like 1200.
--
-- Every guard is written from the check the API's own route makes (services/*.ts), and changes
-- nobody's rights. Where the API gives nobody a way to write something, the grant is taken away.
--
-- Work with no person set (the worker, a provider's webhook) is let through only where Axyon does
-- such work, and each guard says so. The person is a setting of the session until each database
-- role has its own login (L9, a go-live requirement).
--
-- Forward-safe: functions, triggers and fewer grants. No row is changed, no table is altered.
-- Triggers use journal_writer_is_admin() (0029a), the quick form of is_schema_admin(): a bulk
-- import runs them for every row.

begin;

-- ------------------------------------------------------------------ helpers

/** The person signed in is an active member of this company. */
create or replace function app_is_member() returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from memberships m where m.company_id = app_company_id() and m.user_id = app_user_id() and m.status = 'active')
$$;

/** The last day of `p_day`'s period is still open: the books are not locked over it. */
create or replace function app_day_is_open(p_company uuid, p_day date) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select not exists (select 1 from period_locks p where p.company_id = p_company and p.locked_through >= p_day)
$$;

/**
 * The plain rule, for a record whose only rule is a grant: adding needs one, changing needs another,
 * and it is added in the name of the person adding it. Arguments: area, the action for adding, the
 * action for changing, and the column that names the person. Nobody without a person set writes it.
 */
create or replace function guard_plain_record() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  -- Another company's row: the row policy refuses it, in its own words, straight after this.
  if tg_op = 'INSERT' and new.company_id is distinct from app_company_id() then
    return new;
  end if;
  -- A client's name, email and phone follow its main contact (0030), whose own guard has asked already.
  if tg_op = 'UPDATE' and tg_table_name = 'clients' and pg_trigger_depth() > 1 then
    return new;
  end if;
  if app_user_id() is null or not app_can(tg_argv[0], case tg_op when 'INSERT' then tg_argv[1] else tg_argv[2] end) then
    raise exception 'Your role does not allow you to % % (%)', case tg_op when 'INSERT' then tg_argv[1] else tg_argv[2] end, tg_argv[0], tg_table_name
      using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if (to_jsonb(new) ->> tg_argv[3])::uuid is distinct from app_user_id() then
      raise exception 'A record is added in the name of the person adding it (%)', tg_table_name using errcode = '42501';
    end if;
  elsif to_jsonb(new) ->> tg_argv[3] is distinct from to_jsonb(old) ->> tg_argv[3] then
    raise exception 'A record keeps the name of the person who added it (%)', tg_table_name using errcode = '42501';
  end if;
  return new;
end $$;

-- ============================================================================================
-- 1. The chart, hidden fields, client links, the company's details
-- ============================================================================================

-- The chart changes what every statement says. One route adds to it: the company's owner adds a bank
-- or mobile money account, and with it its line in the chart (services/money-accounts.ts); renaming
-- that account renames its line. Nothing else about an account is ever changed.
revoke update on accounts from axyon_app;
grant update (name) on accounts to axyon_app;

create or replace function guard_account() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  -- A new company's chart, written with the company (services/onboarding.ts).
  if current_user = 'axyon_provisioner' then
    if tg_op = 'INSERT' and exists (select 1 from companies c where c.id = new.company_id and c.created_at = now()) then
      return new;
    end if;
    raise exception 'The chart of accounts is written with a new company' using errcode = '42501';
  end if;
  if not app_is_company_owner() then
    raise exception 'Only the company owner can change the chart of accounts' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if new.type <> 'asset' or new.statement_line <> 'Cash and cash equivalents' or new.is_contra or not new.is_active then
      raise exception 'Only an account that holds money is added to the chart' using errcode = '42501';
    end if;
    return new;
  end if;
  if (to_jsonb(new) - 'name') is distinct from (to_jsonb(old) - 'name')
     or not exists (select 1 from money_accounts m where m.company_id = old.company_id and m.ledger_account = old.code) then
    raise exception 'Only the name of an account that holds money changes' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger accounts_guard before insert or update on accounts for each row execute function guard_account();

/** Where a company holds money is written by the joining role with a new company, and never for one that is there already (0027 let that role through). */
create or replace function guard_founding() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'axyon_provisioner' and not exists (select 1 from companies c where c.id = new.company_id and c.created_at = now()) then
    raise exception 'This is written with a new company' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger money_accounts_founding before insert on money_accounts for each row execute function guard_founding();

-- No route writes which fields a role doesn't see, and nothing reads them yet. The part that builds
-- this gives the grant back, with its guard.
revoke insert, update on masked_fields from axyon_app;

/**
 * A client's link opens a document to whoever holds it (services/sharing.ts): made by someone who may
 * send documents (invoices:create), in their own name, for a document of this company, for 180 days at
 * most. Switched off once, with invoices:edit; making a new link switches off one that has run out.
 */
create or replace function guard_document_link() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.created_by is distinct from app_user_id() or not app_can('invoices', 'create') then
      raise exception 'A client link is made by the person signed in, allowed to send documents' using errcode = '42501';
    end if;
    if new.revoked_at is not null or new.first_viewed_at is not null or new.last_viewed_at is not null or new.view_count <> 0
       or new.expires_at > now() + interval '180 days'
       or not (case new.doc_type
                 when 'invoice' then exists (select 1 from invoices d where d.id = new.doc_id and d.company_id = new.company_id)
                 when 'quote' then exists (select 1 from quotes d where d.id = new.doc_id and d.company_id = new.company_id)
                 when 'credit_note' then exists (select 1 from credit_notes d where d.id = new.doc_id and d.company_id = new.company_id)
                 else false end) then
      raise exception 'A client link is new, opens a document of this company, and lasts 180 days at most' using errcode = '42501';
    end if;
    new.created_at := now();
    return new;
  end if;
  if (to_jsonb(new) - 'revoked_at') is distinct from (to_jsonb(old) - 'revoked_at') or old.revoked_at is not null or new.revoked_at is null then
    raise exception 'A client link is switched off once, and nothing else about it changes' using errcode = '42501';
  end if;
  if app_user_id() is null or not (app_can('invoices', 'edit') or (app_can('invoices', 'create') and old.expires_at <= now())) then
    raise exception 'Your role does not allow switching off client links' using errcode = '42501';
  end if;
  new.revoked_at := now();
  return new;
end $$;

create trigger document_links_guard before insert or update on document_links for each row execute function guard_document_link();

/** The company's own details, printed on its documents and sent to KRA (settings:edit). 0004's guard keeps the owner, the brand manager and how clients pay. */
create or replace function guard_company_details() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if (new.legal_name, new.trading_name, new.kra_pin, new.vat_registered, new.address, new.phone, new.email, new.website)
     is distinct from (old.legal_name, old.trading_name, old.kra_pin, old.vat_registered, old.address, old.phone, old.email, old.website)
     and (app_user_id() is null or not app_can('settings', 'edit')) then
    raise exception 'Your role does not allow changing the company''s details' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger companies_details before update on companies for each row execute function guard_company_details();

-- ============================================================================================
-- 2. Business records
-- ============================================================================================

create trigger clients_guard before insert or update on clients
  for each row execute function guard_plain_record('clients', 'create', 'edit', 'created_by');
create trigger suppliers_guard before insert or update on suppliers
  for each row execute function guard_plain_record('bills', 'create', 'edit', 'created_by');
create trigger crm_leads_guard before insert or update on crm_leads
  for each row execute function guard_plain_record('crm', 'create', 'edit', 'created_by');
create trigger crm_deals_guard before insert or update on crm_deals
  for each row execute function guard_plain_record('crm', 'create', 'edit', 'created_by');
create trigger crm_activities_guard before insert or update on crm_activities
  for each row execute function guard_plain_record('crm', 'create', 'edit', 'created_by');
create trigger petty_cash_boxes_guard before insert or update on petty_cash_boxes
  for each row execute function guard_plain_record('pettycash', 'create', 'edit', 'created_by');

/**
 * The pipeline's stages: crm:admin. The first six are written when anyone who may see the pipeline
 * first opens it (crm:view): those six (DEFAULT_STAGES in services/crm.ts), while there are no others.
 */
create or replace function guard_crm_stage() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() or (app_user_id() is not null and app_can('crm', 'admin')) then
    return new;
  end if;
  if tg_op = 'INSERT' and app_user_id() is not null and app_can('crm', 'view')
     and (new.name, new.position, new.probability, new.outcome) in (
           ('New', 1, 10, 'open'), ('Qualified', 2, 25, 'open'), ('Proposal sent', 3, 50, 'open'),
           ('Negotiation', 4, 75, 'open'), ('Won', 5, 100, 'won'), ('Lost', 6, 0, 'lost'))
     and new.archived_at is null
     and not exists (select 1 from crm_stages s where s.company_id = new.company_id and s.created_at < now()) then
    return new;
  end if;
  raise exception 'Your role does not allow changing the pipeline''s stages' using errcode = '42501';
end $$;

create trigger crm_stages_guard before insert or update on crm_stages for each row execute function guard_crm_stage();

/**
 * A quote: written open by someone with invoices:create, in their own name. Answered once by the team
 * with invoices:edit (the client answers through public_respond_quote, which runs as the schema's
 * owner). Turned into an invoice once, with invoices:create, by the person who issues that invoice now.
 */
create or replace function guard_quote() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if me is null or new.created_by is distinct from me or not app_can('invoices', 'create') then
      raise exception 'A quote is written by the person signed in, allowed to write quotes' using errcode = '42501';
    end if;
    if new.status <> 'open' or new.responded_at is not null or new.responded_name is not null or new.responded_via is not null or new.invoice_id is not null then
      raise exception 'A new quote is open' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.status = 'open' and new.status in ('accepted', 'declined') then
    if me is null or not app_can('invoices', 'edit') or new.responded_via is distinct from 'staff' or new.invoice_id is distinct from old.invoice_id then
      raise exception 'The team records a client''s answer as the team, with leave to change invoices' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.status in ('open', 'accepted') and new.status = 'converted' then
    if me is null or not app_can('invoices', 'create')
       or not exists (select 1 from invoices i where i.id = new.invoice_id and i.company_id = new.company_id and i.quote_id = old.id and i.created_by = me and i.created_at = now())
       or (old.responded_at is not null and (new.responded_at, new.responded_via) is distinct from (old.responded_at, old.responded_via))
       or new.responded_name is distinct from old.responded_name then
      raise exception 'A quote is turned into the invoice issued from it now, by the person issuing it' using errcode = '42501';
    end if;
    return new;
  end if;
  raise exception 'A quote is answered once, and invoiced once' using errcode = '42501';
end $$;

create trigger quotes_guard before insert or update on quotes for each row execute function guard_quote();

/**
 * A repeating invoice: set up with invoices:create, paused, resumed and ended with invoices:edit.
 * Making the drafts that are due moves its count on: the worker's (no person), or part of setting it
 * up, which needs no more than invoices:create.
 */
create or replace function guard_recurring_invoice() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if me is null or new.created_by is distinct from me or not app_can('invoices', 'create') then
      raise exception 'A repeating invoice is set up by the person signed in, allowed to issue invoices' using errcode = '42501';
    end if;
    if new.status <> 'active' or new.made_count <> 0 or new.ended_by is not null or new.ended_at is not null then
      raise exception 'A new repeating invoice has made nothing yet' using errcode = '42501';
    end if;
    return new;
  end if;
  if me is not null and app_can('invoices', 'edit') then
    if new.ended_by is distinct from old.ended_by and new.ended_by is distinct from me then
      raise exception 'A repeating invoice is ended by the person ending it' using errcode = '42501';
    end if;
    return new;
  end if;
  -- Counting on: the dates and the count, and ending by itself when it is finished.
  if old.status = 'active' and new.status in ('active', 'ended') and new.made_count >= old.made_count and new.ended_by is not distinct from old.ended_by
     and (me is null or (app_can('invoices', 'create') and old.created_by = me and old.created_at = now())) then
    return new;
  end if;
  raise exception 'Your role does not allow changing repeating invoices' using errcode = '42501';
end $$;

create trigger recurring_invoices_guard before insert or update on recurring_invoices for each row execute function guard_recurring_invoice();

/** A draft a repeating invoice made: its schedule's own client and lines. Issued with invoices:create, as the invoice issued now; skipped with invoices:edit. Once. */
create or replace function guard_recurring_draft() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if me is not null and not (app_can('invoices', 'create') or app_can('invoices', 'edit')) then
      raise exception 'Your role does not allow repeating invoices' using errcode = '42501';
    end if;
    if new.status <> 'ready' or new.invoice_id is not null or new.decided_by is not null or new.decided_at is not null
       or not exists (select 1 from recurring_invoices r where r.id = new.schedule_id and r.company_id = new.company_id
                         and r.client_id = new.client_id and r.lines = new.lines and r.terms_days = new.terms_days
                         and r.po_number is not distinct from new.po_number and r.notes is not distinct from new.notes) then
      raise exception 'A draft is what its repeating invoice says, waiting to be checked' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.status <> 'ready' or me is null or new.decided_by is distinct from me
     or not ((new.status = 'issued' and app_can('invoices', 'create')
              and exists (select 1 from invoices i where i.id = new.invoice_id and i.company_id = new.company_id and i.created_by = me and i.created_at = now()))
          or (new.status = 'skipped' and app_can('invoices', 'edit'))) then
    raise exception 'A draft is issued or skipped once, by the person doing it, allowed to' using errcode = '42501';
  end if;
  new.decided_at := now();
  return new;
end $$;

create trigger recurring_invoice_drafts_guard before insert or update on recurring_invoice_drafts for each row execute function guard_recurring_draft();

/**
 * The three that had a guard with a way round it, found by the register's probes: a guard that asks
 * about some changes and lets the rest through. Someone with no grants could add a service to the
 * price list, and touch an order or money that arrived without changing what the guard looked at.
 */
create or replace function guard_catalogue_added() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  -- Services are kept with invoices:edit, goods with inventory:edit (0028 also wants stock switched on).
  if not journal_writer_is_admin()
     and (new.created_by is distinct from app_user_id() or not app_can(case new.kind when 'service' then 'invoices' else 'inventory' end, 'edit')) then
    raise exception 'The list is added to by the person signed in, allowed to keep it' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger catalogue_items_added before insert on catalogue_items for each row execute function guard_catalogue_added();

/** Whatever is changed, a person holds at least one of these grants ("area:action"). What each may change is the table's own guard. */
create or replace function guard_holds_one() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  g text;
begin
  -- With no person (a provider, the worker), the table's own guard says what may change.
  if journal_writer_is_admin() or app_user_id() is null then
    return new;
  end if;
  foreach g in array tg_argv loop
    if app_can(split_part(g, ':', 1), split_part(g, ':', 2)) then
      return new;
    end if;
  end loop;
  raise exception 'Your role does not allow changing this (%)', tg_table_name using errcode = '42501';
end $$;

create trigger arrivals_by before update on arrivals
  for each row execute function guard_holds_one('payments:create', 'payments:edit');
create trigger purchase_orders_by before update on purchase_orders
  for each row execute function guard_holds_one('purchasing:create', 'purchasing:approve', 'inventory:create', 'bills:create');

/**
 * A line of a bank statement changes in one way, open to withdrawn, as its statement is withdrawn (0044a),
 * and withdrawing a statement needs banking:edit. 0044a's own guards say which lines may go and when; this
 * asks who, first (by its name).
 */
create or replace function guard_statement_lines_by() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not journal_writer_is_admin() and (app_user_id() is null or not app_can('banking', 'edit')) then
    raise exception 'Your role does not allow withdrawing a statement' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger statement_lines_by before update on statement_lines
  for each row execute function guard_statement_lines_by();

-- ============================================================================================
-- 3. Documents in the books
-- ============================================================================================
--
-- 0029a refuses an entry with no document behind it. The other way round was open: a document could
-- name any entry of the company, an old one included. So by SQL a bill was "paid" by last month's
-- rent, with nothing posted. Each document here names an entry of its own kind, written in the
-- same transaction (journal_entry_is_for, 0029a).

/** What an invoice has had paid or withheld. A later way of settling one (a client's credit) adds itself by re-creating this. */
create or replace function invoice_settled_minor(p_invoice uuid) returns bigint
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return (select coalesce(sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor), 0)::bigint
            from receipts r where r.invoice_id = p_invoice and r.reversed_at is null);
end $$;

/**
 * An invoice: issued with invoices:create, in the issuer's own name, with its entry; one brought in
 * from earlier records also needs the owner or settings:edit (services/imports.ts). Afterwards its
 * state follows the books and nothing else: what is paid by whoever records or reverses a payment
 * (payments:create, payments:edit) or by a provider's confirmation (no person), what is credited by
 * whoever credits it (invoices:edit).
 */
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
  elsif me is not null and not (app_can('payments', 'create') or app_can('payments', 'edit')) then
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

create trigger invoices_guard before insert or update on invoices for each row execute function guard_invoice();

/** A credit note: issued with invoices:edit, in the issuer's own name, with its entry. (Its eTIMS number: 0026's guard.) */
create or replace function guard_credit_note() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if new.created_by is distinct from app_user_id() or not app_can('invoices', 'edit') then
    raise exception 'A credit note is issued by the person signed in, allowed to credit invoices' using errcode = '42501';
  end if;
  if not journal_entry_is_for(new.journal_entry_id, new.company_id, 'credit_note', new.id) then
    raise exception 'A credit note is issued with the journal entry that records it, written now' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger credit_notes_guard before insert on credit_notes for each row execute function guard_credit_note();

/**
 * A bill and paying it. 0029a's guard holds who records a bill, and 0024's who may not pay it; that
 * paying needs bills:approve was asked only of the entry. A bill becomes paid with its payment.
 */
create or replace function guard_bill_entry() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_table_name = 'bill_payments' then
    if app_user_id() is null or not app_can('bills', 'approve') then
      raise exception 'Your role does not allow paying bills' using errcode = '42501';
    end if;
    if not journal_entry_is_for(new.journal_entry_id, new.company_id, 'bill_payment', new.id) then
      raise exception 'A bill is paid with the journal entry that records it, written now' using errcode = '23514';
    end if;
    return new;
  end if;
  if tg_op = 'INSERT' then
    if not journal_entry_is_for(new.journal_entry_id, new.company_id, 'bill', new.id) then
      raise exception 'A bill is recorded with the journal entry that records it, written now' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.status is distinct from old.status then
    if app_user_id() is null or not app_can('bills', 'approve') then
      raise exception 'Your role does not allow paying bills' using errcode = '42501';
    end if;
    if not (old.status = 'unpaid' and new.status = 'paid'
            and exists (select 1 from bill_payments p join journal_entries e on e.id = p.journal_entry_id and e.company_id = p.company_id
                         where p.bill_id = new.id and p.company_id = new.company_id and e.posted_at = now())) then
      raise exception 'A bill is paid once, with its payment' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

-- Named to fire after the guards these tables already have, which answer first in their own words.
create trigger bills_with_entry before insert or update on bills for each row execute function guard_bill_entry();
create trigger bill_payments_with_entry before insert on bill_payments for each row execute function guard_bill_entry();

/**
 * A payment received names an entry of its own kind, written now. Who records it: 0012's guard. One
 * entry may carry several receipts, so not "for this receipt". `credit_applied` here, and
 * `other_receipt` for a credit below, are reserved kinds that 0029a refuses until a part adds their rule.
 */
create or replace function guard_receipt_entry() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not journal_writer_is_admin()
     and not exists (select 1 from journal_entries e where e.id = new.journal_entry_id and e.company_id = new.company_id and e.source_type in ('receipt', 'credit_applied') and e.posted_at = now()) then
    raise exception 'A payment is recorded with the journal entry that records it, written now' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger receipts_with_entry before insert on receipts for each row execute function guard_receipt_entry();

/** A petty cash top-up: pettycash:create, in the recorder's own name, with its entry. */
create or replace function guard_petty_cash_topup() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if new.created_by is distinct from app_user_id() or not app_can('pettycash', 'create') then
    raise exception 'A top-up is recorded by the person signed in, allowed to' using errcode = '42501';
  end if;
  if not journal_entry_is_for(new.journal_entry_id, new.company_id, 'transfer', new.id) then
    raise exception 'A top-up is recorded with its journal entry, written now' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger petty_cash_topups_guard before insert on petty_cash_topups for each row execute function guard_petty_cash_topup();

/** A withholding certificate: payments:create, in the recorder's own name, with an entry of its own, written now. (journal_rule_journal holds the entry to it.) */
create or replace function guard_wht_certificate() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if new.recorded_by is distinct from app_user_id() or not app_can('payments', 'create') then
    raise exception 'A certificate is recorded by the person signed in, allowed to record payments' using errcode = '42501';
  end if;
  if not exists (select 1 from journal_entries e where e.id = new.journal_entry_id and e.company_id = new.company_id and e.source_type = 'journal' and e.posted_at = now())
     or exists (select 1 from wht_certificates w where w.company_id = new.company_id and w.journal_entry_id = new.journal_entry_id) then
    raise exception 'A certificate is recorded with a journal entry of its own, written now' using errcode = '23514';
  end if;
  new.recorded_at := now();
  return new;
end $$;

create trigger wht_certificates_guard before insert on wht_certificates for each row execute function guard_wht_certificate();

/**
 * Bringing in earlier records (services/imports.ts, NEEDS): the company's owner, or settings:edit, and
 * the grant for what the file holds. Opening balances, and reversing them, are the owner's alone.
 */
create or replace function guard_import_by() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if me is null or new.created_by is distinct from me or not (app_is_company_owner() or app_can('settings', 'edit'))
       or not (case new.kind
                 when 'clients' then app_can('clients', 'create')
                 when 'invoices' then app_can('invoices', 'create')
                 when 'numbering' then app_can('invoices', 'edit')
                 when 'opening_balances' then app_is_company_owner() and app_can('journals', 'create')
                 else false end) then
      raise exception 'Earlier records are brought in by the person signed in, allowed to bring them in' using errcode = '42501';
    end if;
    if new.reversed_at is not null or (new.journal_entry_id is not null
         and not (new.kind = 'opening_balances' and journal_entry_is_for(new.journal_entry_id, new.company_id, 'opening', new.id))) then
      raise exception 'Opening balances are brought in with their journal entry, written now' using errcode = '23514';
    end if;
    new.created_at := now();
    return new;
  end if;
  if not app_is_company_owner() or new.reversed_by is distinct from me then
    raise exception 'Only the company owner reverses opening balances' using errcode = '42501';
  end if;
  if not exists (select 1 from journal_entries e where e.id = new.reversal_entry_id and e.company_id = new.company_id
                    and e.reversal_of = old.journal_entry_id and e.posted_at = now()) then
    raise exception 'Opening balances are reversed with the entry that reverses theirs, written now' using errcode = '23514';
  end if;
  new.reversed_at := now();
  return new;
end $$;

create trigger import_batches_by before insert or update on import_batches for each row execute function guard_import_by();

/**
 * A client's credit is money (it will pay invoices), so it is held to the money that arrived: written
 * with its entry, by a provider's confirmation (no person) or by someone with payments:create, for its
 * invoice's client; and at commit its arrival's allocation names it, for its amount, in the same entry.
 * journal_rule_receipt (0029a) then holds that entry to the allocations. It never looked at the credit.
 */
create or replace function guard_credit_recorded() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if app_user_id() is not null and not app_can('payments', 'create') then
    raise exception 'Your role does not allow recording payments' using errcode = '42501';
  end if;
  if not exists (select 1 from journal_entries e where e.id = new.journal_entry_id and e.company_id = new.company_id and e.source_type in ('receipt', 'other_receipt') and e.posted_at = now())
     or (new.invoice_id is not null and not exists (
           select 1 from invoices i where i.id = new.invoice_id and i.company_id = new.company_id and i.client_id is not distinct from new.client_id)) then
    raise exception 'A credit is recorded with the payment it came from, for that payment''s client' using errcode = '23514';
  end if;
  new.created_at := now();
  return new;
end $$;

create or replace function check_client_credit_allocated() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from arrival_allocations a
                  where a.company_id = new.company_id and a.credit_id = new.id and a.kind = 'client_credit' and a.arrival_id = new.arrival_id
                    and a.amount_minor = new.amount_minor and a.journal_entry_id = new.journal_entry_id) then
    raise exception 'A client''s credit is money that arrived, for the amount set aside from it' using errcode = '23514';
  end if;
  return null;
end $$;

create trigger client_credits_recorded before insert on client_credits for each row execute function guard_credit_recorded();
create constraint trigger client_credits_allocated after insert on client_credits
  deferrable initially deferred for each row
  when (not journal_writer_is_admin())
  execute function check_client_credit_allocated();

-- ============================================================================================
-- 4. Evidence: the person and the time are the database's
-- ============================================================================================

/**
 * The audit log. A person's line is theirs: an active member of the company, whoever the writer
 * said. A line with no person (the worker, a provider) names nobody. The joining role writes the
 * two lines that are its own, about someone who is a member. "The access review was done" is what
 * the Roles page shows the owner (services/roles.ts), so it is the owner's to write.
 * What a line says is still its writer's: the log records what the API did.
 */
create or replace function guard_audit_line() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  new.at := now();
  if current_user = 'axyon_provisioner' then
    if new.action not in ('company.created', 'team.joined')
       or not exists (select 1 from memberships m where m.company_id = new.company_id and m.user_id = new.actor_id and m.status = 'active') then
      raise exception 'The audit log keeps who did what: this line is not the joining role''s' using errcode = '42501';
    end if;
    return new;
  end if;
  if me is null then
    if new.actor_id is not null then
      raise exception 'The audit log keeps who did what: no person is signed in' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.actor_id is distinct from me and new.actor_id is not null then
    raise exception 'The audit log keeps who did what: a line is in the name of the person signed in' using errcode = '42501';
  end if;
  if not app_is_member() or (new.action = 'roles.reviewed' and not app_is_company_owner()) then
    raise exception 'The audit log keeps who did what: not for you to write' using errcode = '42501';
  end if;
  new.actor_id := me;
  return new;
end $$;

create trigger audit_log_who before insert on audit_log for each row execute function guard_audit_line();

/**
 * What Home shows as news, each kind by whoever may do what it tells of. The kinds are
 * activity_event_allowed(): a part that adds one re-creates it. A line of news is never changed.
 */
create or replace function activity_event_allowed(p_type text) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return case p_type
    when 'invoice.issued' then app_can('invoices', 'create')
    when 'payment.received' then app_can('payments', 'create')
    when 'payment.reversed' then app_can('payments', 'edit')
    when 'asset.added' then app_can('assets', 'create')
    when 'asset.depreciated' then app_can('assets', 'edit')
    when 'asset.disposed' then app_can('assets', 'approve')
    else false end;
end $$;

create or replace function guard_activity_event() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if app_user_id() is null or not activity_event_allowed(new.type) or new.published_at is not null then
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

create trigger activity_events_guard before insert on activity_events for each row execute function guard_activity_event();
revoke update on activity_events from axyon_app;

/**
 * A document's timeline: a line in the name of the person signed in, by someone who issues, changes or
 * is paid for documents, about a document of this company. That a client opened a document is written
 * by the public functions alone, which run as the schema's owner. With no person, a provider's payment.
 */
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
       or not (case when new.doc_type = 'arrival' then app_can('payments', 'create') or app_can('payments', 'edit')
                    when new.kind in ('paid', 'part_paid') then app_can('payments', 'create')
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

create trigger document_events_guard before insert on document_events for each row execute function guard_document_event();
create trigger document_events_append_only before update or delete on document_events for each row execute function forbid_change();

/**
 * What each petty cash box holds, line by line: the sum over every box is account 1030, so a line is
 * what its entry, written now, moves on 1030, once, for the record that entry is about.
 */
create or replace function guard_petty_cash_movement() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  ok boolean;
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  ok := app_user_id() is not null and case new.kind
    when 'void' then app_can('pettycash', 'edit')
    when 'claim' then app_can('claims', 'approve')
    when 'topup' then app_can('pettycash', 'create')
    else app_can('pettycash', 'create') or app_can('pettycash', 'approve') end;
  if not coalesce(ok, false) then
    raise exception 'Your role does not allow moving petty cash' using errcode = '42501';
  end if;
  if not exists (
       select 1 from journal_entries e left join journal_entries o on o.id = e.reversal_of and o.company_id = e.company_id
        where e.id = new.journal_entry_id and e.company_id = new.company_id and e.posted_at = now()
          and coalesce(o.source_id, e.source_id) = new.source_id::text
          and e.source_type = (case new.kind when 'topup' then 'transfer' when 'void' then 'reversal' when 'claim' then 'expense_claim' else 'petty_cash' end))
     or journal_side(new.journal_entry_id, array['1030']) <> new.amount_minor
     or exists (select 1 from petty_cash_movements m where m.company_id = new.company_id and m.journal_entry_id = new.journal_entry_id) then
    raise exception 'A petty cash box moves by what its journal entry, written now, moves' using errcode = '23514';
  end if;
  new.created_at := now();
  return new;
end $$;

create index if not exists petty_cash_movements_entry on petty_cash_movements (company_id, journal_entry_id);
create trigger petty_cash_movements_guard before insert on petty_cash_movements for each row execute function guard_petty_cash_movement();

/**
 * Signing off: a month's step (services/month-end.ts) and an account looked over (services/reports.ts,
 * reviewAccount). reports:edit, in the name of the person signing, now, and only while the month is
 * open: once the books are locked over it a sign-off stays as it is, and none is taken away.
 */
create or replace function guard_sign_off() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  r jsonb := to_jsonb(coalesce(new, old));
  last_day date := case tg_table_name when 'month_end_steps' then ((r->>'month')::date + interval '1 month' - interval '1 day')::date else (r->>'period_end')::date end;
begin
  if journal_writer_is_admin() then
    return coalesce(new, old);
  end if;
  if app_user_id() is null or not app_can('reports', 'edit') then
    raise exception 'Your role does not allow signing off the books' using errcode = '42501';
  end if;
  if not app_day_is_open((r->>'company_id')::uuid, last_day) then
    raise exception 'The books are locked, so what was signed off stays as it is' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if (r->>(case tg_table_name when 'month_end_steps' then 'done_by' else 'reviewed_by' end))::uuid is distinct from app_user_id() then
    raise exception 'A sign-off is in the name of the person signing' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and (case tg_table_name when 'month_end_steps' then (to_jsonb(old)->>'month', to_jsonb(old)->>'step') is distinct from (r->>'month', r->>'step')
                           else (to_jsonb(old)->>'period_end', to_jsonb(old)->>'account_code') is distinct from (r->>'period_end', r->>'account_code') end) then
    raise exception 'A sign-off stays with what was signed off' using errcode = '42501';
  end if;
  if tg_table_name = 'month_end_steps' then
    new.done_at := now();
  else
    new.reviewed_at := now();
  end if;
  return new;
end $$;

create trigger month_end_steps_guard before insert or update or delete on month_end_steps for each row execute function guard_sign_off();
create trigger account_reviews_guard before insert or update or delete on account_reviews for each row execute function guard_sign_off();

-- TRUNCATE skips row triggers. No role of the app holds it; it is refused for every role on what is evidence.
do $$
declare
  t text;
begin
  foreach t in array array['activity_events', 'document_events', 'petty_cash_movements', 'petty_cash_topups', 'month_end_steps', 'account_reviews',
                           'wht_certificates', 'import_batches', 'client_credits', 'invoices', 'credit_notes', 'receipts', 'bills', 'bill_payments',
                           'payroll_payments', 'goods_receipts', 'stock_movements'] loop
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_kept_whole', t);
  end loop;
end $$;

-- Sign-in ends a session and notes when it was last used, and changes nothing else about one: never whose
-- it is (review of pull request 81). The role that signs people in keeps no more than that.
revoke update on sessions from axyon_auth;
grant update (last_seen_at, revoked_at) on sessions to axyon_auth;

-- ============================================================================================
-- 5. Counters and queues
-- ============================================================================================

/** The number Axyon counts on from: raised by bringing in earlier records (settings:edit or the owner, and leave to issue or change invoices), in the raiser's name. 0013 keeps it from going down. */
create or replace function guard_number_floor_by() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if new.updated_by is distinct from app_user_id() or not (app_is_company_owner() or app_can('settings', 'edit'))
     or not (app_can('invoices', 'create') or app_can('invoices', 'edit')) then
    raise exception 'Your role does not allow changing where numbers start' using errcode = '42501';
  end if;
  new.updated_at := now();
  return new;
end $$;

create trigger document_number_floors_guard before insert or update on document_number_floors for each row execute function guard_number_floor_by();

/** A counter goes up by one, for someone who may use the number: any member's own claim; KRA's item codes with invoices:edit or inventory:edit. */
create or replace function guard_counter() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  col text := case tg_table_name when 'etims_item_seq' then 'last_no' else 'last' end;
  before int := case when tg_op = 'UPDATE' then (to_jsonb(old)->>col)::int else 0 end;
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if app_user_id() is null or not (case tg_table_name
       when 'expense_claim_counters' then app_is_member()
       else app_can('invoices', 'edit') or app_can('inventory', 'edit') end) then
    raise exception 'Your role does not allow taking this number' using errcode = '42501';
  end if;
  if (to_jsonb(new)->>col)::int <> before + 1 or (tg_op = 'UPDATE' and (to_jsonb(new) - col) is distinct from (to_jsonb(old) - col)) then
    raise exception 'Numbers are taken one at a time' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger expense_claim_counters_guard before insert or update on expense_claim_counters for each row execute function guard_counter();
create trigger etims_item_seq_guard before insert or update on etims_item_seq for each row execute function guard_counter();

/** What KRA was told about an item: noted by the worker (no person), or by whoever registers it (invoices:edit) or sends the document it is on (invoices:create). */
create or replace function guard_etims_registered() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not journal_writer_is_admin() and app_user_id() is not null and not (app_can('invoices', 'edit') or app_can('invoices', 'create')) then
    raise exception 'Your role does not allow registering items with KRA' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger etims_registered_items_guard before insert or update on etims_registered_items for each row execute function guard_etims_registered();

/**
 * An online payment being tried. Started and moved on by Axyon itself, with no person set; a payment
 * with no person rests on one that is `succeeded` (journal_rule_receipt), so none begins that way, and
 * one becomes so only with the money that arrived (its arrival's evidence names it). One held for a
 * person is closed by a person with payments:create: recorded by hand, or nothing to record.
 */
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
    if old.status in ('succeeded', 'resolved', 'dismissed') then
      raise exception 'An online payment that was settled stays so' using errcode = '42501';
    end if;
    if me is null and new.status in ('resolved', 'dismissed') then
      raise exception 'An online payment held for a person is closed by one' using errcode = '42501';
    end if;
    if new.status = 'succeeded' and not exists (
         select 1 from arrival_evidence x where x.company_id = new.company_id and x.attempt_id = new.id and x.kind = 'provider') then
      raise exception 'An online payment succeeds with the money that arrived' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

create trigger payment_attempts_moves before insert or update on payment_attempts for each row execute function guard_attempt_moves();

/** What a provider sent, as it was sent: taken in by Axyon itself, never by a person. */
create or replace function guard_payment_event() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not journal_writer_is_admin() and app_user_id() is not null then
    raise exception 'What a payment provider sends is not written by a person' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger payment_events_guard before insert or update on payment_events for each row execute function guard_payment_event();

-- ============================================================================================
-- 6. The ledger rules, one condition more
-- ============================================================================================

/**
 * Does an entry touch an account whose balance always takes a second person to move by journal:
 * payroll liabilities, stock, goods received not invoiced (journal_second_person_accounts, 0056), or
 * an inventory account the company keeps beside 1200? The accounts in `p_allowed` don't count.
 */
create or replace function journal_second_person_touched(p_entry uuid, p_allowed text[]) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return exists (select 1 from journal_lines l where l.entry_id = p_entry and l.account_code <> all (p_allowed)
                    and (l.account_code = any (journal_second_person_accounts())
                         or exists (select 1 from accounts a where a.company_id = l.company_id and a.code = l.account_code
                                       and a.type = 'asset' and a.statement_line = 'Inventories')));
end $$;

-- The rules for an invoice, a credit note, a bill and a claim (0029a) and for a journal (0056), whole,
-- each with that one condition added. The API has always refused such lines (review of pull request 77,
-- M1). 0029a asks later parts not to re-create a rule: this is the same control finishing its own.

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
     or journal_side(e.id, array['1100']) <> inv.gross_minor or journal_strays(e.id, array['1100', '2100'])
     or journal_second_person_touched(e.id, array[]::text[]) then
    raise exception 'Axyon: an invoice entry records an invoice issued now, by the person issuing it, for its total' using errcode = '23514';
  end if;
end $$;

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
     or journal_second_person_touched(e.id, array[]::text[])
     -- Review of pull request 59, L3: an invoice is never credited for more than it was for.
     or (select coalesce(sum(c.gross_minor), 0) from credit_notes c where c.company_id = e.company_id and c.invoice_id = note.invoice_id)
        > (select i.gross_minor from invoices i where i.id = note.invoice_id and i.company_id = e.company_id) then
    raise exception 'Axyon: a credit note entry records a credit note issued now, by the person issuing it, for its total' using errcode = '23514';
  end if;
end $$;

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
     or journal_side(e.id, array['2000']) <> -bill.gross_minor or journal_strays(e.id, array['2000', '1160'])
     -- A bill from an order settles what was received and not yet invoiced: 2005, and no other of these.
     or journal_second_person_touched(e.id, case when bill.purchase_order_id is null then array[]::text[] else array['2005'] end) then
    raise exception 'Axyon: a bill entry records a bill recorded now, by the person recording it, for its total' using errcode = '23514';
  end if;
end $$;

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
     or journal_strays(e.id, array[case claim.channel when 'bank' then '1010' when 'mpesa' then '1020' else '1030' end])
     or journal_second_person_touched(e.id, array[]::text[]) then
    raise exception 'Axyon: a claim entry records an approved claim paid now, by the person paying it, for its total' using errcode = '23514';
  end if;
end $$;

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
       or journal_strays(e.id, array[]::text[])
       -- Payroll liabilities, stock and goods received not invoiced (Ian, 24 Dec 2026, AP-025 item 6).
       or journal_second_person_touched(e.id, array[]::text[])) then
    raise exception 'A journal at or above the limit, or touching a control account, waits for a second person' using errcode = '42501';
  end if;
end $$;

commit;
