-- A company that isn't registered for VAT can't charge it (docs/DECISIONS.md, 25 Dec 2026,
-- "No VAT for a company that isn't registered").
--
-- Until now every new line started at 16% and nothing compared it with companies.vat_registered, which
-- is false until someone ticks it. A company that never opened Company details could charge its clients
-- VAT, and its books showed VAT owed. The API refuses that now; this holds the same rule for SQL.
--
--   * An invoice, a quote, a repeating invoice and its drafts: no VAT, and no line with a code that adds it.
--   * Not a balance brought in from earlier records (import_batch_id): that invoice was issued before Axyon.
--   * A credit note may still take back VAT its invoice charged. It is the only way to put right an invoice
--     that charged VAT by mistake, or before the company left the register. Never more than the invoice
--     charged, less what earlier credit notes took back.
--
-- Forward-safe: functions and triggers. No row is changed: what was issued stays as it is.
-- Rollback: drop the five triggers named `..._1_vat`. Nothing else rests on them.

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
  charged bigint;
begin
  if journal_writer_is_admin() or record->>'import_batch_id' is not null or app_vat_registered() then
    return new;
  end if;
  if coalesce((record->>'vat_minor')::bigint, 0) = 0 and (tg_table_name = 'credit_notes' or not lines_charge_vat(new.lines)) then
    return new;
  end if;
  if tg_table_name = 'credit_notes' then
    -- The invoice first, so that of two credit notes at once the second counts the first.
    select i.vat_minor into charged from invoices i where i.id = (record->>'invoice_id')::uuid and i.company_id = new.company_id for update;
    if charged >= (record->>'vat_minor')::bigint
         + (select coalesce(sum(c.vat_minor), 0) from credit_notes c where c.invoice_id = (record->>'invoice_id')::uuid and c.company_id = new.company_id) then
      return new;
    end if;
  end if;
  raise exception 'A company that is not registered for VAT does not charge it (%)', tg_table_name using errcode = 'PXVAT';
end $$;

create trigger invoices_1_vat before insert on invoices for each row execute function guard_vat_registered();
create trigger quotes_1_vat before insert on quotes for each row execute function guard_vat_registered();
create trigger credit_notes_1_vat before insert on credit_notes for each row execute function guard_vat_registered();
create trigger recurring_invoices_1_vat before insert on recurring_invoices for each row execute function guard_vat_registered();
create trigger recurring_invoice_drafts_1_vat before insert on recurring_invoice_drafts for each row execute function guard_vat_registered();

commit;
