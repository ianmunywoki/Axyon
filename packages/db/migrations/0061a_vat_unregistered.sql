-- A company that isn't registered for VAT neither charges it nor claims it (docs/DECISIONS.md, 25 Dec
-- 2026, "No VAT for a company that isn't registered").
--
-- Until now every new line started at 16% and nothing compared it with companies.vat_registered, which
-- is false until someone ticks it. A company that never opened Company details could charge its clients
-- VAT, and its books showed VAT owed. The API refuses that now; this holds the same rule for SQL.
--
--   * An invoice, a quote, a repeating invoice and its drafts: no VAT, and no line with a code that adds it.
--     Not a balance brought in from earlier records (import_batch_id): that invoice was issued before Axyon.
--   * An asset sold: no VAT on the sale, asked again when the sale is approved.
--   * A bill claims no VAT, and a petty cash voucher holds none: it stays in the cost. Decided the careful
--     way until the accountant has confirmed it.
--   * A credit note may still take back VAT its invoice charged: it is the only way to put such an invoice
--     right. For every company, registered or not, all the credit notes of an invoice together take back no
--     more VAT than it charged.
--   * The ledger's rules for an invoice, a credit note and a bill (0058) are re-created whole, each with one
--     condition more: the VAT in the entry is the VAT on the document. 0029a asks later parts not to
--     re-create a rule: this is the same control finishing its own.
--
-- Forward-safe: functions and triggers. No row is changed: what was issued stays as it is.
-- Rollback: drop the triggers named `..._1_vat`, and re-create the three journal rules as 0058 has them.

begin;

/** Company details say this company is registered for VAT. */
create or replace function app_vat_registered() returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce((select c.vat_registered from companies c where c.id = app_company_id()), false)
$$;

/** Some line has a code that adds VAT (chargesVat in the ledger's rules/kenya.ts). */
create or replace function lines_charge_vat(p_lines jsonb) returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select exists (select 1 from jsonb_array_elements(case jsonb_typeof(p_lines) when 'array' then p_lines else '[]'::jsonb end) l
                  where l->>'vat' in ('standard', 'reduced'))
$$;

create or replace function guard_vat_registered() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  record jsonb := to_jsonb(new);
  has_vat boolean;
begin
  if journal_writer_is_admin() or record->>'import_batch_id' is not null or app_vat_registered() then
    return new;
  end if;
  has_vat := case tg_table_name
    -- Claimed in the books, not merely on the supplier's paper.
    when 'bills' then (record->>'vat_claimed')::boolean
    when 'petty_cash_vouchers' then (record->>'vat_minor')::bigint > 0
    when 'asset_disposals' then record->>'vat_code' in ('standard', 'reduced') or coalesce((record->>'vat_minor')::bigint, 0) <> 0
    else coalesce((record->>'vat_minor')::bigint, 0) <> 0 or lines_charge_vat(record->'lines') end;
  -- A change is asked about only when it puts the thing in the books: declining, withdrawing or voiding stays open.
  if has_vat and (tg_op = 'INSERT' or (record->>'status' in ('approved', 'posted') and record->>'status' is distinct from to_jsonb(old)->>'status')) then
    raise exception 'A company that is not registered for VAT neither charges nor claims it (%)', tg_table_name using errcode = 'PXVAT';
  end if;
  return new;
end $$;

create trigger invoices_1_vat before insert on invoices for each row execute function guard_vat_registered();
create trigger quotes_1_vat before insert on quotes for each row execute function guard_vat_registered();
create trigger recurring_invoices_1_vat before insert on recurring_invoices for each row execute function guard_vat_registered();
create trigger recurring_invoice_drafts_1_vat before insert on recurring_invoice_drafts for each row execute function guard_vat_registered();
create trigger bills_1_vat before insert on bills for each row execute function guard_vat_registered();
create trigger petty_cash_vouchers_1_vat before insert or update of status on petty_cash_vouchers for each row execute function guard_vat_registered();
create trigger asset_disposals_1_vat before insert or update of status on asset_disposals for each row execute function guard_vat_registered();

/** The credit notes of an invoice take back, together, no more VAT than it charged. For every company. */
create or replace function guard_credit_note_vat() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  charged bigint;
begin
  if journal_writer_is_admin() or new.vat_minor = 0 then
    return new;
  end if;
  -- The invoice first, so that of two credit notes at once the second counts the first.
  select i.vat_minor into charged from invoices i where i.id = new.invoice_id and i.company_id = new.company_id for update;
  if charged is null or new.vat_minor
       + (select coalesce(sum(c.vat_minor), 0) from credit_notes c where c.invoice_id = new.invoice_id and c.company_id = new.company_id) > charged then
    raise exception 'The credit notes of an invoice take back no more VAT than it charged' using errcode = 'PXCNV';
  end if;
  return new;
end $$;

create trigger credit_notes_1_vat before insert on credit_notes for each row execute function guard_credit_note_vat();

-- ------------------------------------------------- the ledger's rules, whole, each with one condition more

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
     -- Output VAT is the VAT the invoice shows, neither more nor less.
     or journal_side(e.id, array['2100']) <> -inv.vat_minor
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
     -- The VAT that comes back is the VAT the credit note shows.
     or journal_side(e.id, array['2100']) <> note.vat_minor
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
     -- VAT to claim is the bill's VAT where the bill says it is claimed, and none where it doesn't.
     or journal_side(e.id, array['1160']) <> (case when bill.vat_claimed then bill.vat_minor else 0 end)
     -- A bill from an order settles what was received and not yet invoiced: 2005, and no other of these.
     or journal_second_person_touched(e.id, case when bill.purchase_order_id is null then array[]::text[] else array['2005'] end) then
    raise exception 'Axyon: a bill entry records a bill recorded now, by the person recording it, for its total' using errcode = '23514';
  end if;
end $$;

commit;
