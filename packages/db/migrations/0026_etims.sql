-- 0026: eTIMS through KRA's Online Sales Control Unit (OSCU), ready for each company's own details
-- (Ian's direction of 17 Dec 2026, Approvals AP-015: "get the eTIMS connector and everything so that
-- when I'm ready, I just put in the information and continue").
--
--   * etims_settings: one row per company. Mode Off (the default), Sandbox or Production; the KRA
--     PIN, branch id and device serial number; KRA's base addresses (editable, but only ever on
--     kra.go.ke over https); the receipt verification address for the QR code; the default KRA item
--     for invoice lines that aren't in the services list. Written by the company's owner alone.
--   * etims_devices: what KRA returned when the device was initialised, per mode, with the
--     communication key sealed by the API (AES-256-GCM, bound to the company and mode). Owner only;
--     a plain key can't be stored (the column takes sealed values only).
--   * KRA codes on each catalogue item (item classification, product type, packaging and quantity
--     units, tax type, origin), and the item code KRA knows it by. The same shape is meant for stock
--     items later (services/etims.ts, KraItemCodes).
--   * KRA's code lists and item classifications, fetched and cached per company.
--   * etims_submissions: the outbox. Issuing an invoice or a credit note while eTIMS is on queues
--     one row in the same transaction. One sale, one submission (unique), safe to send again. Once
--     KRA has accepted it, its control data never changes.
--   * Manual mode stays: the eTIMS invoice number from KRA's portal can be recorded on an invoice or
--     credit note, and an invoice in another currency carries the rate used to report it in KES.
--   * The client's link shows the control data (public_document, as in 0012, plus "etims").
--
-- Forward-safe: new tables, new nullable columns, guards that only look at the new columns, and
-- public_document returning one more key. Code from before this migration never names any of them.
-- Rollback: revert the code; the tables and columns can stay (nothing older reads them).

begin;

-- ------------------------------------------------------------------ settings

create table etims_settings (
  company_id          uuid primary key references companies(id),
  mode                text not null default 'off' check (mode in ('off', 'sandbox', 'production')),
  kra_pin             text check (kra_pin is null or kra_pin ~ '^[A-Z][0-9]{9}[A-Z]$'),
  branch_id           text not null default '00' check (branch_id ~ '^[0-9]{2}$'),
  device_serial       text check (device_serial is null or device_serial ~ '^[A-Za-z0-9._/-]{1,100}$'),
  -- KRA's published defaults (OSCU specification v2.0, April 2023). Only https, only kra.go.ke.
  sandbox_url         text not null default 'https://etims-api-sbx.kra.go.ke/etims-api/'
                      check (length(sandbox_url) <= 200 and sandbox_url ~ '^https://([a-z0-9-]+\.)*kra\.go\.ke/([A-Za-z0-9._~-]+/)*$'),
  production_url      text not null default 'https://etims-api.kra.go.ke/etims-api/'
                      check (length(production_url) <= 200 and production_url ~ '^https://([a-z0-9-]+\.)*kra\.go\.ke/([A-Za-z0-9._~-]+/)*$'),
  -- Where the QR code on an invoice points: {pin}, {branch} and {signature} are filled in.
  sandbox_verify_url  text not null default 'https://etims-sbx.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data={pin}{branch}{signature}'
                      check (length(sandbox_verify_url) <= 300 and sandbox_verify_url ~ '^https://([a-z0-9-]+\.)*kra\.go\.ke/[!-~]*$' and position('{signature}' in sandbox_verify_url) > 0),
  production_verify_url text not null default 'https://etims.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data={pin}{branch}{signature}'
                      check (length(production_verify_url) <= 300 and production_verify_url ~ '^https://([a-z0-9-]+\.)*kra\.go\.ke/[!-~]*$' and position('{signature}' in production_verify_url) > 0),
  -- The KRA item for invoice lines that aren't in the services list with codes of their own.
  default_item_class  text check (default_item_class is null or default_item_class ~ '^[0-9]{2,10}$'),
  default_pkg_unit    text not null default 'NT' check (default_pkg_unit ~ '^[A-Z0-9]{1,5}$'),
  default_qty_unit    text not null default 'U' check (default_qty_unit ~ '^[A-Z0-9]{1,5}$'),
  updated_by          uuid references users(id),
  updated_at          timestamptz not null default now(),
  check (mode = 'off' or (kra_pin is not null and device_serial is not null))
);
-- Sandbox and Production are held apart: the two addresses are on different hosts, and neither is on
-- the other mode's published host. Test documents never go to KRA's live service, nor real ones to its test one.
alter table etims_settings add constraint etims_settings_modes_apart check (
  substring(sandbox_url from '^https://([^/]+)/') <> substring(production_url from '^https://([^/]+)/')
  and substring(sandbox_url from '^https://([^/]+)/') <> 'etims-api.kra.go.ke'
  and substring(production_url from '^https://([^/]+)/') <> 'etims-api-sbx.kra.go.ke');

-- What KRA returned at initialisation, per mode. The key is sealed by the API before it gets here.
create table etims_devices (
  company_id        uuid not null references companies(id),
  mode              text not null check (mode in ('sandbox', 'production')),
  -- The details the device was initialised with: changing them in the settings means initialising again.
  kra_pin           text not null check (kra_pin ~ '^[A-Z][0-9]{9}[A-Z]$'),
  branch_id         text not null check (branch_id ~ '^[0-9]{2}$'),
  device_serial     text not null check (device_serial ~ '^[A-Za-z0-9._/-]{1,100}$'),
  cmc_key_sealed    text check (cmc_key_sealed is null or cmc_key_sealed ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  key_source        text check (key_source is null or key_source in ('initialised', 'entered')),
  sdc_id            text check (sdc_id is null or sdc_id ~ '^[A-Za-z0-9-]{1,40}$'),
  mrc_no            text check (mrc_no is null or mrc_no ~ '^[A-Za-z0-9-]{1,40}$'),
  device_id         text check (device_id is null or device_id ~ '^[A-Za-z0-9-]{1,40}$'),
  taxpayer_name     text check (taxpayer_name is null or length(taxpayer_name) <= 100),
  branch_name       text check (branch_name is null or length(branch_name) <= 100),
  initialised_at    timestamptz,
  initialised_by    uuid references users(id),
  updated_at        timestamptz not null default now(),
  primary key (company_id, mode),
  check ((cmc_key_sealed is null) = (key_source is null))
);

-- Owner only, as with online payments (0006): the person who registered the company. Migrations pass.
create or replace function assert_etims_owner() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return coalesce(new, old);
  end if;
  if not app_is_company_owner() or coalesce(new.company_id, old.company_id) <> app_company_id() then
    raise exception 'Only the company owner can change the eTIMS connection' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    raise exception 'eTIMS settings are changed, never removed' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger etims_settings_owner before insert or update or delete on etims_settings
  for each row execute function assert_etims_owner();
create trigger etims_devices_owner before insert or update or delete on etims_devices
  for each row execute function assert_etims_owner();

-- ------------------------------------------------------ KRA codes on items

alter table catalogue_items add column etims_item_class text check (etims_item_class is null or etims_item_class ~ '^[0-9]{2,10}$');
alter table catalogue_items add column etims_item_type text check (etims_item_type is null or etims_item_type in ('1', '2', '3'));
alter table catalogue_items add column etims_pkg_unit text check (etims_pkg_unit is null or etims_pkg_unit ~ '^[A-Z0-9]{1,5}$');
alter table catalogue_items add column etims_qty_unit text check (etims_qty_unit is null or etims_qty_unit ~ '^[A-Z0-9]{1,5}$');
alter table catalogue_items add column etims_tax_type text check (etims_tax_type is null or etims_tax_type in ('A', 'B', 'C', 'D', 'E'));
alter table catalogue_items add column etims_origin text check (etims_origin is null or etims_origin ~ '^[A-Z]{2}$');
-- KRA's item code: origin, product type, packaging unit, quantity unit, then seven digits (OSCU spec 4.19).
alter table catalogue_items add column etims_item_code text check (etims_item_code is null or etims_item_code ~ '^[A-Z]{2}[1-3][A-Z0-9]{2,10}[0-9]{7}$');
-- All the codes, or none.
alter table catalogue_items add constraint catalogue_items_etims_complete check (
  (etims_item_code is null) = (etims_item_class is null) and (etims_item_code is null) = (etims_item_type is null)
  and (etims_item_code is null) = (etims_pkg_unit is null) and (etims_item_code is null) = (etims_qty_unit is null)
  and (etims_item_code is null) = (etims_tax_type is null) and (etims_item_code is null) = (etims_origin is null));
create unique index catalogue_items_etims_code on catalogue_items (company_id, etims_item_code) where etims_item_code is not null;
grant update (etims_item_class, etims_item_type, etims_pkg_unit, etims_qty_unit, etims_tax_type, etims_origin, etims_item_code) on catalogue_items to axyon_app;

-- The last of the seven digits used, per company, shared by every kind of item that gets a KRA code.
create table etims_item_seq (
  company_id  uuid primary key references companies(id),
  last_no     int not null check (last_no between 1 and 9999899)
);

-- Which item codes KRA has, per mode, and with what details (registered again when they change).
create table etims_registered_items (
  company_id     uuid not null references companies(id),
  mode           text not null check (mode in ('sandbox', 'production')),
  item_code      text not null check (item_code ~ '^[A-Z]{2}[1-3][A-Z0-9]{2,10}[0-9]{7}$'),
  fingerprint    text not null check (length(fingerprint) <= 600),
  registered_at  timestamptz not null default now(),
  primary key (company_id, mode, item_code)
);

-- ------------------------------------------------------- KRA's code lists

create table etims_codes (
  company_id   uuid not null references companies(id),
  cls          text not null check (cls ~ '^[0-9A-Z]{1,5}$'),
  cls_name     text check (cls_name is null or length(cls_name) <= 100),
  code         text not null check (length(code) between 1 and 10),
  name         text not null check (length(name) <= 200),
  description  text check (description is null or length(description) <= 500),
  sort_order   int,
  -- userDfnCd1: for tax types, the rate.
  extra        text check (extra is null or length(extra) <= 40),
  in_use       boolean not null default true,
  primary key (company_id, cls, code)
);

create table etims_item_classes (
  company_id  uuid not null references companies(id),
  code        text not null check (code ~ '^[0-9]{1,10}$'),
  name        text not null check (length(name) <= 300),
  level       int,
  tax_type    text check (tax_type is null or tax_type in ('A', 'B', 'C', 'D', 'E')),
  in_use      boolean not null default true,
  primary key (company_id, code)
);
create index etims_item_classes_name on etims_item_classes (company_id, lower(name));

create table etims_code_fetches (
  company_id   uuid not null references companies(id),
  list         text not null check (list in ('codes', 'item_classes')),
  mode         text not null check (mode in ('sandbox', 'production')),
  fetched_at   timestamptz not null,
  fetched_by   uuid references users(id),
  rows_kept    int not null check (rows_kept >= 0),
  primary key (company_id, list)
);

-- The lists are reference data from KRA: refreshed by the owner or someone who keeps the services list.
-- Checked once per statement (a refresh writes tens of thousands of rows); row-level security keeps
-- every row to the current company.
create or replace function assert_etims_codes_writer() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return null;
  end if;
  if not (app_is_company_owner() or app_can('invoices', 'edit')) then
    raise exception 'Only the owner, or someone who keeps the services list, refreshes KRA''s codes' using errcode = '42501';
  end if;
  return null;
end $$;

create trigger etims_codes_writer before insert or update or delete on etims_codes
  for each statement execute function assert_etims_codes_writer();
create trigger etims_item_classes_writer before insert or update or delete on etims_item_classes
  for each statement execute function assert_etims_codes_writer();
create trigger etims_code_fetches_writer before insert or update or delete on etims_code_fetches
  for each statement execute function assert_etims_codes_writer();

-- ------------------------------------------------------------------ outbox

create table etims_submissions (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references companies(id),
  mode             text not null check (mode in ('sandbox', 'production')),
  kind             text not null check (kind in ('sale', 'credit_note')),
  invoice_id       uuid not null,
  credit_note_id   uuid,
  -- KRA's invoice number for this device: one sequence per company and mode. A credit note names its sale's.
  invc_no          bigint not null check (invc_no > 0),
  org_invc_no      bigint check (org_invc_no is null or org_invc_no > 0),
  -- OSCU spec 4.17: why a credit note was raised.
  reason_code      text check (reason_code is null or reason_code in ('01', '02', '03', '04', '05', '06')),
  status           text not null default 'queued' check (status in ('queued', 'sent')),
  attempts         int not null default 0 check (attempts >= 0),
  -- How many of those tries were the background worker's own. These alone set how long the next
  -- wait is, so a person pressing "Send now" never lengthens it.
  worker_tries     int not null default 0 check (worker_tries >= 0),
  next_attempt_at  timestamptz,
  claimed_until    timestamptz,
  last_error_code  text check (last_error_code is null or length(last_error_code) <= 40),
  last_error       text check (last_error is null or length(last_error) <= 600),
  last_attempt_at  timestamptz,
  -- What KRA returned (OSCU spec 3.3.6.1): never changed once sent.
  rcpt_no          bigint,
  total_rcpt_no    bigint,
  internal_data    text check (internal_data is null or internal_data ~ '^[A-Za-z0-9+/=_-]{1,100}$'),
  signature        text check (signature is null or signature ~ '^[A-Za-z0-9+/=_-]{1,100}$'),
  sdc_id           text check (sdc_id is null or sdc_id ~ '^[A-Za-z0-9-]{1,40}$'),
  mrc_no           text check (mrc_no is null or mrc_no ~ '^[A-Za-z0-9-]{1,40}$'),
  sdc_time         timestamptz,
  qr_url           text check (qr_url is null or (length(qr_url) <= 600 and qr_url ~ '^https://([a-z0-9-]+\.)*kra\.go\.ke/')),
  -- The amounts reported, in KES cents, and the rate when the document is in another currency.
  reported         jsonb,
  sent_at          timestamptz,
  sent_by          uuid references users(id),
  created_by       uuid not null references users(id),
  created_at       timestamptz not null default now(),
  foreign key (invoice_id, company_id) references invoices (id, company_id),
  foreign key (credit_note_id, company_id) references credit_notes (id, company_id),
  check ((kind = 'sale') = (credit_note_id is null)),
  check ((kind = 'sale') = (org_invc_no is null)),
  check ((kind = 'sale') = (reason_code is null)),
  check (status <> 'sent' or (rcpt_no is not null and internal_data is not null and signature is not null and sdc_id is not null
                              and sdc_time is not null and sent_at is not null and qr_url is not null and reported is not null)),
  check (status = 'sent' or (rcpt_no is null and internal_data is null and signature is null and sent_at is null and qr_url is null))
);
-- One sale, one submission; one credit note, one submission; one number per device.
create unique index etims_submissions_sale on etims_submissions (company_id, invoice_id) where kind = 'sale';
create unique index etims_submissions_credit on etims_submissions (company_id, credit_note_id) where kind = 'credit_note';
create unique index etims_submissions_number on etims_submissions (company_id, mode, invc_no);
create index etims_submissions_due on etims_submissions (company_id, status, next_attempt_at);

create or replace function guard_etims_submission() returns trigger
language plpgsql as $$
declare
  current_mode text;
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    select mode into current_mode from etims_settings where company_id = new.company_id;
    if coalesce(current_mode, 'off') = 'off' or new.mode <> current_mode then
      raise exception 'eTIMS is not on in this mode, so nothing is queued' using errcode = '42501';
    end if;
    if new.company_id <> app_company_id() or new.created_by is distinct from app_user_id() then
      raise exception 'A submission is queued by the person issuing the document' using errcode = '42501';
    end if;
    if new.status <> 'queued' or new.attempts <> 0 or new.worker_tries <> 0 or new.claimed_until is not null or new.rcpt_no is not null or new.reported is not null then
      raise exception 'A submission starts queued, with nothing from KRA' using errcode = '42501';
    end if;
    if new.kind = 'sale' and not app_can('invoices', 'create') then
      raise exception 'Only someone who issues invoices queues a sale' using errcode = '42501';
    end if;
    if new.kind = 'credit_note' then
      if not app_can('invoices', 'edit') then
        raise exception 'Only someone who credits invoices queues a credit note' using errcode = '42501';
      end if;
      if not exists (select 1 from etims_submissions s where s.company_id = new.company_id and s.invoice_id = new.invoice_id
                        and s.kind = 'sale' and s.mode = new.mode and s.invc_no = new.org_invc_no) then
        raise exception 'A credit note goes through eTIMS only with the sale it reduces' using errcode = '42501';
      end if;
    end if;
    return new;
  end if;
  -- What KRA accepted is the tax record: it never changes.
  if old.status = 'sent' then
    raise exception 'KRA has accepted this submission; it can''t change' using errcode = '42501';
  end if;
  -- What the app's role may do to a queued row is the sender's bookkeeping and nothing else: hold it
  -- for a try, and note how the try went. Marking it sent, with what KRA returned, is not the app
  -- role's to do at all (etims_record_sent, below; the column grants say the same).
  if new.status <> 'queued'
     or (new.rcpt_no, new.total_rcpt_no, new.internal_data, new.signature, new.sdc_id, new.mrc_no, new.sdc_time, new.qr_url, new.reported, new.sent_at, new.sent_by)
        is distinct from (old.rcpt_no, old.total_rcpt_no, old.internal_data, old.signature, old.sdc_id, old.mrc_no, old.sdc_time, old.qr_url, old.reported, old.sent_at, old.sent_by) then
    raise exception 'Only the sender records what KRA returned' using errcode = '42501';
  end if;
  if (new.id, new.company_id, new.mode, new.kind, new.invoice_id, new.credit_note_id, new.invc_no, new.org_invc_no, new.reason_code, new.created_by, new.created_at)
     is distinct from (old.id, old.company_id, old.mode, old.kind, old.invoice_id, old.credit_note_id, old.invc_no, old.org_invc_no, old.reason_code, old.created_by, old.created_at) then
    raise exception 'A submission keeps its document and its number' using errcode = '42501';
  end if;
  -- A person sends or retries only if they may issue invoices ("Send now", "Retry"). With no person
  -- set it is the background worker's own pass over the company.
  if app_user_id() is not null and not app_can('invoices', 'create') then
    raise exception 'Only someone who issues invoices sends or retries a submission' using errcode = '42501';
  end if;
  -- A try is counted once, and a row is held for the length of one try: nobody parks it for years.
  if new.attempts not in (old.attempts, old.attempts + 1) then
    raise exception 'A try is counted once' using errcode = '42501';
  end if;
  -- The worker's own tries are counted by the worker's pass alone (no person set), each with its try.
  if new.worker_tries <> old.worker_tries
     and not (app_user_id() is null and new.worker_tries = old.worker_tries + 1 and new.attempts = old.attempts + 1) then
    raise exception 'Only the background worker counts its own tries' using errcode = '42501';
  end if;
  if new.claimed_until is not null and new.claimed_until > now() + interval '5 minutes' then
    raise exception 'A submission is held for a few minutes at most' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger etims_submissions_guard before insert or update on etims_submissions
  for each row execute function guard_etims_submission();

/**
 * Record what KRA returned for one queued submission of the current company, and mark it sent: the
 * only way a row becomes "sent". It is for the sender alone (services/etims.ts, sendEtimsQueue),
 * which calls it straight after KRA's answer, as the background worker's database role: migration
 * 0027 grants it to axyon_worker and to nobody else, so SQL running as the app's role, whoever the
 * person, can neither call it nor write these columns. The same call writes the audit entry.
 * With a person set ("Send now", "Retry") that person is recorded as the sender.
 * By the time this is called KRA has already accepted the document, so nothing here refuses it:
 * not a claim that has run out (the claim isn't looked at), and not who the person is (that is
 * checked before anything is sent). A receipt KRA gave must never be lost for either reason.
 * Answers whether the row was still queued; a row already sent is left alone.
 */
create or replace function etims_record_sent(
  p_id uuid, p_rcpt_no bigint, p_total_rcpt_no bigint, p_internal_data text, p_signature text, p_sdc_id text, p_mrc_no text,
  p_sdc_time timestamptz, p_qr_url text, p_reported jsonb, p_sent_at timestamptz
) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s etims_submissions%rowtype;
  doc text;
begin
  if app_company_id() is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  update etims_submissions
     set status = 'sent', claimed_until = null, next_attempt_at = null, last_error_code = null, last_error = null,
         rcpt_no = p_rcpt_no, total_rcpt_no = p_total_rcpt_no, internal_data = p_internal_data, signature = p_signature, sdc_id = p_sdc_id,
         mrc_no = p_mrc_no, sdc_time = p_sdc_time, qr_url = p_qr_url, reported = p_reported, sent_at = p_sent_at, sent_by = app_user_id()
   where id = p_id and company_id = app_company_id() and status = 'queued'
  returning * into s;
  if not found then
    return false;
  end if;
  select coalesce(c.number, i.number) into doc
    from invoices i left join credit_notes c on c.id = s.credit_note_id and c.company_id = s.company_id
   where i.id = s.invoice_id and i.company_id = s.company_id;
  insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
  values (s.company_id, app_user_id(), 'etims.sent', 'etims_submission', s.id::text,
          jsonb_build_object('kind', s.kind, 'mode', s.mode, 'document', doc, 'invcNo', s.invc_no, 'receiptNo', s.rcpt_no, 'attempt', s.attempts));
  return true;
end $$;
revoke all on function etims_record_sent(uuid, bigint, bigint, text, text, text, text, timestamptz, text, jsonb, timestamptz) from public;

-- ------------------------------------------------- manual mode, and currency

-- The number KRA's portal gave the invoice, when it was issued there by hand (eTIMS off).
alter table invoices add column etims_number text check (etims_number is null or etims_number ~ '^[A-Z0-9][A-Z0-9/._-]{3,79}$');
alter table invoices add column etims_number_at timestamptz;
alter table invoices add column etims_number_by uuid references users(id);
-- An invoice in another currency is reported to KRA in KES at this rate (KES per unit), entered by a
-- person or taken from the Central Bank's rate for the day. Axyon never guesses one.
-- Named fx_rate, not after eTIMS: it is the invoice's one rate of record, which the books and the
-- document will use too when Axyon issues in other currencies (waves 2 and 3 design, 1.3, C2).
alter table invoices add column fx_rate numeric(18, 6) check (fx_rate is null or (fx_rate > 0 and fx_rate < 1000000));
alter table invoices add column fx_rate_source text check (fx_rate_source is null or fx_rate_source in ('entered', 'cbk'));
alter table invoices add column fx_rate_date date;
alter table invoices add column fx_rate_by uuid references users(id);
alter table invoices add constraint invoices_fx_rate_complete check (
  (fx_rate is null) = (fx_rate_source is null) and (fx_rate is null) = (fx_rate_date is null) and (fx_rate is null) = (fx_rate_by is null));
alter table invoices add constraint invoices_etims_number_complete check ((etims_number is null) = (etims_number_at is null));
grant update (etims_number, etims_number_at, etims_number_by, fx_rate, fx_rate_source, fx_rate_date, fx_rate_by) on invoices to axyon_app;

alter table credit_notes add column etims_number text check (etims_number is null or etims_number ~ '^[A-Z0-9][A-Z0-9/._-]{3,79}$');
alter table credit_notes add column etims_number_at timestamptz;
alter table credit_notes add column etims_number_by uuid references users(id);
alter table credit_notes add constraint credit_notes_etims_number_complete check ((etims_number is null) = (etims_number_at is null));
grant update (etims_number, etims_number_at, etims_number_by) on credit_notes to axyon_app;

-- The number from the portal: recorded by someone who may issue (or, for a credit note, credit)
-- invoices, in their own name, and never on a document KRA already has through Axyon.
create or replace function guard_etims_number() returns trigger
language plpgsql as $$
declare
  is_invoice boolean := tg_table_name = 'invoices';
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('invoices', case when is_invoice then 'create' else 'edit' end) then
    raise exception 'Your role can''t record eTIMS details on this document' using errcode = '42501';
  end if;
  if new.etims_number is distinct from old.etims_number then
    if new.etims_number is not null and new.etims_number_by is distinct from app_user_id() then
      raise exception 'The eTIMS number is recorded by the person entering it' using errcode = '42501';
    end if;
    if exists (select 1 from etims_submissions s where s.company_id = new.company_id and s.status = 'sent'
                  and ((is_invoice and s.kind = 'sale' and s.invoice_id = new.id) or (not is_invoice and s.credit_note_id = new.id))) then
      raise exception 'This document went to KRA through Axyon; its eTIMS details came from KRA' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

-- The rate: only on an invoice in another currency, in the name of the person entering it, and
-- never changed once KRA has the invoice at it.
create or replace function guard_fx_rate() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('invoices', 'create') then
    raise exception 'Your role can''t record eTIMS details on this document' using errcode = '42501';
  end if;
  if new.fx_rate is distinct from old.fx_rate or new.fx_rate_source is distinct from old.fx_rate_source
     or new.fx_rate_date is distinct from old.fx_rate_date then
    if new.currency = 'KES' then
      raise exception 'An invoice in KES needs no rate' using errcode = '42501';
    end if;
    if new.fx_rate is not null and new.fx_rate_by is distinct from app_user_id() then
      raise exception 'The rate is recorded by the person entering it' using errcode = '42501';
    end if;
    if exists (select 1 from etims_submissions s where s.company_id = new.company_id and s.kind = 'sale' and s.invoice_id = new.id and s.status = 'sent') then
      raise exception 'KRA already has this invoice at the rate it was sent with' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

create trigger invoices_etims_number_guard before update of etims_number, etims_number_at, etims_number_by
  on invoices for each row execute function guard_etims_number();
create trigger invoices_fx_rate_guard before update of fx_rate, fx_rate_source, fx_rate_date, fx_rate_by
  on invoices for each row execute function guard_fx_rate();
create trigger credit_notes_etims_number_guard before update of etims_number, etims_number_at, etims_number_by
  on credit_notes for each row execute function guard_etims_number();

-- ------------------------------------------------------------- row security

do $$
declare
  t text;
begin
  foreach t in array array['etims_settings', 'etims_devices', 'etims_item_seq', 'etims_registered_items', 'etims_codes',
                           'etims_item_classes', 'etims_code_fetches', 'etims_submissions'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

-- No delete anywhere but the cached code lists, which a refresh replaces.
grant select, insert, update on etims_settings, etims_devices to axyon_app;
grant select, insert, update on etims_item_seq to axyon_app;
grant select, insert, update on etims_registered_items to axyon_app;
grant select, insert, update, delete on etims_codes, etims_item_classes, etims_code_fetches to axyon_app;
grant select, insert on etims_submissions to axyon_app;
-- The sender's bookkeeping only. The status and what KRA returned are written by etims_record_sent alone.
grant update (attempts, worker_tries, next_attempt_at, claimed_until, last_error_code, last_error, last_attempt_at) on etims_submissions to axyon_app;

-- ----------------------------------------------- the background worker's scan

-- Which companies have a submission due to send, for a worker that runs outside any one company.
-- Only ids, nothing else. The function sees across companies through a policy that applies to the
-- role owning it alone, opened by a setting only while it runs (the pattern of 0006 and 0023).
create policy etims_due_scan on etims_submissions for select to current_user
  using (nullif(current_setting('app.etims_scan', true), '') = 'on');
create policy etims_due_scan on etims_settings for select to current_user
  using (nullif(current_setting('app.etims_scan', true), '') = 'on');

create or replace function etims_companies_due(p_now timestamptz) returns setof uuid
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.etims_scan', 'on', true);
  -- The company whose document has been due longest comes first, so companies take turns (the
  -- worker gives each a share of a run, in this order).
  return query
    select s.company_id from etims_submissions s join etims_settings e on e.company_id = s.company_id
     where s.status = 'queued' and s.mode = e.mode and s.next_attempt_at is not null and s.next_attempt_at <= p_now
       and (s.claimed_until is null or s.claimed_until < p_now)
     group by s.company_id
     order by min(s.next_attempt_at), s.company_id;
  perform set_config('app.etims_scan', '', true);
end $$;
revoke all on function etims_companies_due(timestamptz) from public;
grant execute on function etims_companies_due(timestamptz) to axyon_app;

-- ------------------------------------------------------ the client's own link

-- The control data as printed: what KRA returned for the document, or the number from KRA's portal.
create or replace function etims_public(p_company uuid, p_doc_type text, p_doc_id uuid) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select coalesce(
    (select jsonb_build_object('mode', s.mode, 'receiptNo', s.rcpt_no, 'totalReceipts', s.total_rcpt_no, 'internalData', s.internal_data,
                               'signature', s.signature, 'sdcId', s.sdc_id, 'mrcNo', s.mrc_no, 'time', s.sdc_time, 'qrUrl', s.qr_url,
                               'invcNo', s.invc_no)
       from etims_submissions s
      where s.company_id = p_company and s.status = 'sent'
        and ((p_doc_type = 'invoice' and s.kind = 'sale' and s.invoice_id = p_doc_id) or (p_doc_type = 'credit_note' and s.credit_note_id = p_doc_id))),
    (select jsonb_build_object('manualNumber', i.etims_number) from invoices i
      where p_doc_type = 'invoice' and i.company_id = p_company and i.id = p_doc_id and i.etims_number is not null),
    (select jsonb_build_object('manualNumber', c.etims_number) from credit_notes c
      where p_doc_type = 'credit_note' and c.company_id = p_company and c.id = p_doc_id and c.etims_number is not null))
$$;

-- As in migration 0012, with the document's eTIMS control data added.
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
                                where r.invoice_id = i.id and r.company_id = l.company_id and r.reversed_at is null), 0)),
           i.letterhead_id
      into doc, lh from invoices i where i.id = l.doc_id and i.company_id = l.company_id;
  elsif l.doc_type = 'quote' then
    select jsonb_build_object(
             'type', 'quote', 'number', q.number, 'issueDate', q.issue_date, 'dueDate', q.expiry_date, 'expiryDate', q.expiry_date,
             'poNumber', q.po_number, 'client', q.client_details - 'id' - 'withholdsIncomeTax' - 'withholdsVat', 'issuer', q.issuer_details, 'lines', public_lines(q.lines),
             'net', q.net_minor, 'vat', q.vat_minor, 'gross', q.gross_minor, 'notes', q.notes, 'status', q.status,
             'respondedAt', q.responded_at, 'respondedName', q.responded_name),
           q.letterhead_id
      into doc, lh from quotes q where q.id = l.doc_id and q.company_id = l.company_id;
  else
    select jsonb_build_object(
             'type', 'credit_note', 'number', c.number, 'issueDate', c.issue_date, 'dueDate', c.issue_date, 'reason', c.reason,
             'invoiceNumber', (select number from invoices where id = c.invoice_id and company_id = l.company_id),
             'client', c.client_details - 'id' - 'withholdsIncomeTax' - 'withholdsVat', 'issuer', c.issuer_details, 'lines', public_lines(c.lines),
             'net', c.net_minor, 'vat', c.vat_minor, 'gross', c.gross_minor, 'status', 'issued'),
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

revoke all on function etims_public(uuid, text, uuid) from public;

commit;
