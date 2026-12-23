-- 0029: fixed assets, equipment and vehicles (Ian's direction of 17 Dec 2026, Approvals AP-015).
--
-- What:
--   * An asset register: categories (each with a depreciation method, a life or a rate, and its
--     asset, accumulated depreciation and expense accounts) and the assets themselves.
--   * Depreciation by month: one run a month, in order, one journal each; every asset-month is
--     charged at most once (asset_depreciation), whatever the app does.
--   * Disposals (sale or write-off) that take effect only when someone other than the requester
--     approves them, the company's owner excepted.
--   * Small items (equipment not depreciated), custody of assets and small items by employees,
--     vehicles with a fuel log and trips, and the leaver check.
--   * A new permission area, `assets`, and a new co-signed approval limit, `asset_capitalisation`
--     (KES 5,000 unless a company changes it): anything costing more is an asset, the rest a small item.
--
-- Why in the database as well as the API (standing rules, section 1): the register feeds the books,
-- so who may add, approve and dispose is checked per row here too; an employee reads only the custody
-- records that are their own; and the threshold, the order of runs and "nobody approves their own
-- disposal" hold even if the API has a bug.
--
-- Forward-safe: new tables, new accounts (1540, 1545), new grants, two wider check constraints and
-- two new triggers on employees: one keeps a names-only copy, the other refuses only what the new
-- code also refuses. Code from before this migration never writes these tables.

begin;

-- ------------------------------------------------------------ ledger sources
--
-- Two new sources of this migration's own: 'asset' (a cost moved to an asset account, an asset
-- brought in, a disposal) and 'depreciation' (a month's run). Three wave-1 migrations rewrite this
-- constraint, and the last applied would drop the others' values, so each sets it to exactly this
-- list (waves 2 and 3 design, section 1.3, C1): everything main holds today, plus the sources of
-- the bank, refund and stock work, plus these two. The merges then agree in any order.
alter table journal_entries drop constraint journal_entries_source_type_check;
alter table journal_entries add constraint journal_entries_source_type_check check (source_type in (
  'invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal',
  'credit_note', 'opening', 'petty_cash', 'transfer', 'expense_claim', 'other_receipt',
  'bank_charge', 'refund', 'credit_applied', 'stock', 'asset', 'depreciation'));

-- ------------------------------------------------------------ approval limits
--
-- Every wave-1 migration that touches the key list sets it to exactly these three, so the merges agree.
alter table approval_limits drop constraint approval_limits_key_check;
alter table approval_limits add constraint approval_limits_key_check check (key in ('journal', 'stock_adjustment', 'asset_capitalisation'));
alter table approval_limit_changes drop constraint approval_limit_changes_key_check;
alter table approval_limit_changes add constraint approval_limit_changes_key_check check (key in ('journal', 'stock_adjustment', 'asset_capitalisation'));

/** The company's capitalisation threshold in cents: anything costing more is an asset. KES 5,000 unless a co-signed change says otherwise. */
create or replace function app_asset_threshold() returns bigint
language sql stable as $$
  select coalesce((select l.amount_minor from approval_limits l where l.company_id = app_company_id() and l.key = 'asset_capitalisation'), 500000)
$$;

-- --------------------------------------------------------------- categories

create table asset_categories (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references companies(id),
  name             text not null check (length(btrim(name)) between 1 and 80),
  -- What kind of thing it holds. 'vehicles' turns on registration, fuel and trips.
  kind             text not null check (kind in ('computers', 'furniture', 'vehicles', 'machinery', 'office_equipment', 'other')),
  method           text not null check (method in ('straight_line', 'reducing_balance')),
  -- Straight line: the useful life in months. Reducing balance: the yearly rate in basis points.
  life_months      integer check (life_months between 1 and 1200),
  rate_bp          integer check (rate_bp between 1 and 10000),
  asset_account    text not null,
  accum_account    text not null,
  expense_account  text not null,
  -- The capital allowance class for the tax view (ledger rule pack, draft-unreviewed). Null: not set.
  tax_class        text check (tax_class is null or tax_class ~ '^[a-z_]{2,60}$'),
  is_system        boolean not null default false,
  archived_at      timestamptz,
  created_by       uuid not null references users(id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (id, company_id),
  check ((method = 'straight_line') = (life_months is not null)),
  check ((method = 'reducing_balance') = (rate_bp is not null)),
  check (asset_account <> accum_account and asset_account <> expense_account and accum_account <> expense_account),
  foreign key (company_id, asset_account) references accounts (company_id, code),
  foreign key (company_id, accum_account) references accounts (company_id, code),
  foreign key (company_id, expense_account) references accounts (company_id, code)
);
create unique index asset_categories_name on asset_categories (company_id, lower(btrim(name)));
-- One standard category of each kind per company (they are made the first time someone who may edit the register opens it).
create unique index asset_categories_system on asset_categories (company_id, kind) where is_system;

-- ------------------------------------------------------------- bill lines

-- A bill line made into one or more assets. The primary key means a line is capitalised once.
create table capitalised_bill_lines (
  company_id        uuid not null references companies(id),
  bill_id           uuid not null,
  line_no           integer not null check (line_no between 1 and 100),
  cost_minor        bigint not null check (cost_minor > 0),
  -- The posting that moved the cost to the asset account. Null when the bill already put it there.
  journal_entry_id  uuid,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  primary key (company_id, bill_id, line_no),
  foreign key (bill_id, company_id) references bills (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);

-- ------------------------------------------------------------------ assets

create table fixed_assets (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies(id),
  tag                 text not null check (tag ~ '^[A-Za-z0-9][A-Za-z0-9/_-]{0,23}$'),
  name                text not null check (length(btrim(name)) between 1 and 120),
  category_id         uuid not null,
  serial_number       text check (serial_number is null or length(serial_number) <= 80),
  cost_minor          bigint not null check (cost_minor between 1 and 1000000000000),
  residual_minor      bigint not null default 0 check (residual_minor >= 0),
  acquired_on         date not null check (acquired_on between '1950-01-01' and '2199-12-31'),
  -- 'bill': from a supplier bill's line. 'opening': owned before Axyon, brought in by the owner.
  origin              text not null check (origin in ('bill', 'opening')),
  supplier_id         uuid,
  bill_id             uuid,
  bill_line           integer,
  location            text check (location is null or length(location) <= 120),
  condition           text not null default 'good' check (condition in ('new', 'good', 'fair', 'poor', 'broken')),
  warranty_end        date,
  insurance_end       date,
  notes               text check (notes is null or length(notes) <= 1000),
  status              text not null default 'active' check (status in ('active', 'disposed')),
  disposed_on         date,
  -- Depreciation in the books for this asset, and the last month charged (first day of that month).
  accumulated_minor   bigint not null default 0,
  depreciated_through date check (depreciated_through is null or extract(day from depreciated_through) = 1),
  -- Opening assets: the depreciation they came in with, and the month it ran to.
  opening_accumulated_minor bigint not null default 0 check (opening_accumulated_minor >= 0),
  opening_through     date check (opening_through is null or extract(day from opening_through) = 1),
  -- The posting that put the cost in the asset account, where Axyon made one.
  journal_entry_id    uuid,
  created_by          uuid not null references users(id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (id, company_id),
  check (residual_minor < cost_minor),
  check (accumulated_minor between 0 and cost_minor - residual_minor),
  check (opening_accumulated_minor <= accumulated_minor),
  check ((origin = 'bill') = (bill_id is not null and bill_line is not null)),
  check ((status = 'disposed') = (disposed_on is not null)),
  check (disposed_on is null or disposed_on >= acquired_on),
  foreign key (category_id, company_id) references asset_categories (id, company_id),
  foreign key (supplier_id, company_id) references suppliers (id, company_id),
  foreign key (company_id, bill_id, bill_line) references capitalised_bill_lines (company_id, bill_id, line_no),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create unique index fixed_assets_tag on fixed_assets (company_id, upper(tag));
create index fixed_assets_category on fixed_assets (company_id, category_id);

/** An asset costs more than the threshold; only the company's owner brings in opening assets; an asset leaves only through an approved disposal. */
create or replace function guard_fixed_asset() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.created_by is distinct from app_user_id() then
      raise exception 'An asset is added as the person adding it' using errcode = '42501';
    end if;
    if new.cost_minor <= app_asset_threshold() then
      raise exception 'That costs no more than the small-items limit, so it is a small item, not an asset' using errcode = '23514';
    end if;
    if new.origin = 'opening' and not app_is_company_owner() then
      raise exception 'Only the company owner brings in assets from earlier records' using errcode = '42501';
    end if;
    if new.status <> 'active' then
      raise exception 'A new asset is in use' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.status = 'disposed' and (new.status, new.accumulated_minor, new.depreciated_through, new.disposed_on)
       is distinct from (old.status, old.accumulated_minor, old.depreciated_through, old.disposed_on) then
    raise exception 'A disposed asset no longer changes' using errcode = '42501';
  end if;
  if new.status = 'disposed' and old.status <> 'disposed' and not exists (
       select 1 from asset_disposals d
        where d.asset_id = new.id and d.company_id = new.company_id and d.status = 'approved'
          and d.decided_by = app_user_id() and d.decided_at = now() and d.disposal_date = new.disposed_on) then
    raise exception 'An asset leaves the register only through an approved disposal' using errcode = '42501';
  end if;
  return new;
end $$;

-- ------------------------------------------------------------ depreciation

create table depreciation_runs (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  -- The month charged, as its first day.
  month             date not null check (extract(day from month) = 1),
  status            text not null default 'posted' check (status in ('posted', 'undone')),
  total_minor       bigint not null check (total_minor >= 0),
  asset_count       integer not null check (asset_count >= 0),
  -- Null when there was nothing to charge.
  journal_entry_id  uuid,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  undone_by         uuid references users(id),
  undone_at         timestamptz,
  undo_reason       text check (undo_reason is null or length(undo_reason) between 3 and 300),
  undo_entry_id     uuid,
  unique (id, company_id),
  check ((total_minor > 0) = (journal_entry_id is not null)),
  check ((status = 'undone') = (undone_by is not null) and (undone_by is null) = (undone_at is null)),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  foreign key (undo_entry_id, company_id) references journal_entries (id, company_id)
);
-- One run a month: running a month twice is refused here, whatever the API does.
create unique index depreciation_runs_month on depreciation_runs (company_id, month) where status = 'posted';

/**
 * Runs go in order with no month skipped, and only the latest can be undone, once. A month is run
 * only once it has ended in Kenya (UTC+3, no daylight saving): nothing is posted to a date still to
 * come, for the first run as for every other.
 */
create or replace function guard_depreciation_run() returns trigger
language plpgsql as $$
declare
  latest date;
begin
  if is_schema_admin() then
    return new;
  end if;
  if not app_can('assets', 'edit') then
    raise exception 'Your role does not allow running depreciation' using errcode = '42501';
  end if;
  select max(r.month) into latest from depreciation_runs r where r.company_id = new.company_id and r.status = 'posted' and r.id <> new.id;
  if tg_op = 'INSERT' then
    if new.created_by is distinct from app_user_id() or new.status <> 'posted' then
      raise exception 'A run is posted by the person running it' using errcode = '42501';
    end if;
    if latest is not null and new.month <> (latest + interval '1 month')::date then
      raise exception 'Depreciation runs go month by month, in order' using errcode = '23514';
    end if;
    if (new.month + interval '1 month')::date > ((now() at time zone 'UTC') + interval '3 hours')::date then
      raise exception 'A month is run only once it has ended' using errcode = '23514';
    end if;
    return new;
  end if;
  if (new.id, new.company_id, new.month, new.total_minor, new.asset_count, new.journal_entry_id, new.created_by, new.created_at)
     is distinct from (old.id, old.company_id, old.month, old.total_minor, old.asset_count, old.journal_entry_id, old.created_by, old.created_at)
     or old.status <> 'posted' or new.status <> 'undone' then
    raise exception 'A run is undone once and never rewritten' using errcode = '42501';
  end if;
  if new.undone_by is distinct from app_user_id() or new.undone_at is distinct from now() then
    raise exception 'A run is undone by the person undoing it, now' using errcode = '42501';
  end if;
  if latest is not null and latest > old.month then
    raise exception 'Only the latest run can be undone' using errcode = '23514';
  end if;
  return new;
end $$;

create table asset_disposals (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  asset_id          uuid not null,
  kind              text not null check (kind in ('sale', 'write_off')),
  disposal_date     date not null,
  -- Sale price before VAT. Nothing for a write-off.
  proceeds_minor    bigint not null default 0 check (proceeds_minor between 0 and 1000000000000),
  vat_code          text not null default 'exempt' check (vat_code in ('standard', 'reduced', 'zero', 'exempt')),
  channel           text check (channel is null or channel in ('bank', 'mpesa')),
  reason            text not null check (length(reason) between 3 and 300),
  status            text not null default 'pending' check (status in ('pending', 'approved', 'declined', 'withdrawn')),
  requested_by      uuid not null references users(id),
  requested_at      timestamptz not null default now(),
  decided_by        uuid references users(id),
  decided_at        timestamptz,
  decision_note     text check (decision_note is null or length(decision_note) <= 300),
  -- Filled in when approved: what the books showed and what was posted.
  book_value_minor  bigint,
  catch_up_minor    bigint,
  gain_minor        bigint,
  vat_minor         bigint,
  journal_entry_id  uuid,
  unique (id, company_id),
  check ((kind = 'sale') = (proceeds_minor > 0) and (kind = 'sale') = (channel is not null)),
  check ((status = 'pending') = (decided_by is null) and (decided_by is null) = (decided_at is null)),
  check ((status = 'approved') = (journal_entry_id is not null)),
  foreign key (asset_id, company_id) references fixed_assets (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create unique index asset_disposals_one_pending on asset_disposals (company_id, asset_id) where status = 'pending';
create unique index asset_disposals_one_approved on asset_disposals (company_id, asset_id) where status = 'approved';

/** Asked for by one person, decided once by another (the company's owner may decide their own), never rewritten. */
create or replace function guard_asset_disposal() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.requested_by is distinct from app_user_id() or not app_can('assets', 'edit') then
      raise exception 'Only someone allowed to change assets asks to dispose of one, as themselves' using errcode = '42501';
    end if;
    if new.status <> 'pending' then
      raise exception 'A new disposal waits for approval' using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.id, new.company_id, new.asset_id, new.kind, new.disposal_date, new.proceeds_minor, new.vat_code, new.channel, new.reason, new.requested_by, new.requested_at)
     is distinct from (old.id, old.company_id, old.asset_id, old.kind, old.disposal_date, old.proceeds_minor, old.vat_code, old.channel, old.reason, old.requested_by, old.requested_at)
     or old.status <> 'pending' then
    raise exception 'A disposal can''t be rewritten' using errcode = '42501';
  end if;
  if new.decided_by is distinct from app_user_id() or new.decided_at is distinct from now() then
    raise exception 'A disposal is decided by the person deciding, now' using errcode = '42501';
  end if;
  if new.status = 'withdrawn' and new.decided_by <> old.requested_by then
    raise exception 'Only the person who asked can withdraw a disposal' using errcode = '42501';
  end if;
  if new.status in ('approved', 'declined')
     and (not app_can('assets', 'approve') or (new.decided_by = old.requested_by and not app_is_company_owner())) then
    raise exception 'Someone else, allowed to approve, decides a disposal' using errcode = '42501';
  end if;
  return new;
end $$;

-- Depreciation charged, one row for each asset and month. The unique index means an asset is never
-- charged twice for a month. A row belongs to a run, or to the disposal that caught the asset up.
create table asset_depreciation (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  asset_id      uuid not null,
  month         date not null check (extract(day from month) = 1),
  amount_minor  bigint not null check (amount_minor > 0),
  -- The date of the journal that carries it (the run month's last day, or the disposal date).
  entry_date    date not null,
  run_id        uuid,
  disposal_id   uuid,
  undone_at     timestamptz,
  created_at    timestamptz not null default now(),
  check ((run_id is null) <> (disposal_id is null)),
  check (undone_at is null or run_id is not null),
  foreign key (asset_id, company_id) references fixed_assets (id, company_id),
  foreign key (run_id, company_id) references depreciation_runs (id, company_id),
  foreign key (disposal_id, company_id) references asset_disposals (id, company_id)
);
create unique index asset_depreciation_once on asset_depreciation (company_id, asset_id, month) where undone_at is null;
create index asset_depreciation_run on asset_depreciation (company_id, run_id);

-- ------------------------------------------------------------ small items

create table equipment_items (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references companies(id),
  name           text not null check (length(btrim(name)) between 1 and 120),
  serial_number  text check (serial_number is null or length(serial_number) <= 80),
  -- Optional, and never more than the capitalisation threshold (the trigger checks it).
  cost_minor     bigint check (cost_minor is null or cost_minor between 0 and 1000000000000),
  acquired_on    date,
  location       text check (location is null or length(location) <= 120),
  condition      text not null default 'good' check (condition in ('new', 'good', 'fair', 'poor', 'broken')),
  notes          text check (notes is null or length(notes) <= 1000),
  status         text not null default 'in_use' check (status in ('in_use', 'retired')),
  created_by     uuid not null references users(id),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (id, company_id)
);

create or replace function guard_equipment_item() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' and new.created_by is distinct from app_user_id() then
    raise exception 'A small item is added as the person adding it' using errcode = '42501';
  end if;
  if new.cost_minor is not null and new.cost_minor > app_asset_threshold()
     and (tg_op = 'INSERT' or new.cost_minor is distinct from old.cost_minor) then
    raise exception 'That costs more than the small-items limit, so it is an asset' using errcode = '23514';
  end if;
  return new;
end $$;

-- ------------------------------------------------------------ who works here
--
-- Whoever hands out equipment needs to pick an employee, and the register shows who holds what.
-- Neither is a reason to read employee records (ID numbers, bank details: Data Protection Act 2019),
-- so the names alone are kept here, for people who see assets. Only the trigger below writes this
-- table (the app's role has no insert or update right on it).
create table employee_names (
  employee_id  uuid primary key,
  company_id   uuid not null references companies(id),
  full_name    text not null,
  status       text not null,
  foreign key (employee_id, company_id) references employees (id, company_id)
);

create or replace function sync_employee_name() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into employee_names (employee_id, company_id, full_name, status)
  values (new.id, new.company_id, new.full_name, new.status)
  on conflict (employee_id) do update set full_name = excluded.full_name, status = excluded.status;
  return new;
end $$;
create trigger employees_names after insert or update of full_name, status on employees
  for each row execute function sync_employee_name();

-- ----------------------------------------------------------------- custody

-- Who holds what, with history. The tag, name and serial number are copied in when it is handed
-- over, so HR and the employee read this table alone and never the register (with its costs).
create table asset_custody (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  asset_id        uuid,
  item_id         uuid,
  employee_id     uuid not null,
  tag             text,
  name            text not null check (length(name) between 1 and 120),
  serial_number   text,
  assigned_on     date not null,
  assigned_by     uuid not null references users(id),
  condition_out   text not null check (condition_out in ('new', 'good', 'fair', 'poor', 'broken')),
  note            text check (note is null or length(note) <= 300),
  returned_on     date,
  returned_by     uuid references users(id),
  condition_in    text check (condition_in is null or condition_in in ('new', 'good', 'fair', 'poor', 'broken')),
  return_note     text check (return_note is null or length(return_note) <= 300),
  created_at      timestamptz not null default now(),
  check ((asset_id is null) <> (item_id is null)),
  check ((returned_on is null) = (returned_by is null) and (returned_on is null) = (condition_in is null)),
  check (returned_on is null or returned_on >= assigned_on),
  foreign key (asset_id, company_id) references fixed_assets (id, company_id),
  foreign key (item_id, company_id) references equipment_items (id, company_id),
  foreign key (employee_id, company_id) references employees (id, company_id)
);
-- One holder at a time.
create unique index asset_custody_asset_open on asset_custody (company_id, asset_id) where returned_on is null and asset_id is not null;
create unique index asset_custody_item_open on asset_custody (company_id, item_id) where returned_on is null and item_id is not null;
create index asset_custody_employee on asset_custody (company_id, employee_id);

create or replace function guard_asset_custody() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.assigned_by is distinct from app_user_id() or new.returned_on is not null then
      raise exception 'Equipment is handed over by the person recording it' using errcode = '42501';
    end if;
    -- Read from the names table: whoever hands out equipment sees it, and need not see employee records.
    if not exists (select 1 from employee_names e where e.employee_id = new.employee_id and e.company_id = new.company_id and e.status <> 'left') then
      raise exception 'Someone who has left can''t be given equipment' using errcode = '23514';
    end if;
    if new.asset_id is not null and exists (select 1 from fixed_assets a where a.id = new.asset_id and a.status = 'disposed') then
      raise exception 'A disposed asset can''t be handed out' using errcode = '23514';
    end if;
    return new;
  end if;
  -- UPDATE: only the return, once.
  if (new.id, new.company_id, new.asset_id, new.item_id, new.employee_id, new.tag, new.name, new.serial_number, new.assigned_on, new.assigned_by, new.condition_out, new.note)
     is distinct from (old.id, old.company_id, old.asset_id, old.item_id, old.employee_id, old.tag, old.name, old.serial_number, old.assigned_on, old.assigned_by, old.condition_out, old.note)
     or old.returned_on is not null or new.returned_on is null then
    raise exception 'A custody record changes only when the equipment comes back, once' using errcode = '42501';
  end if;
  if new.returned_by is distinct from app_user_id() then
    raise exception 'A return is recorded by the person recording it' using errcode = '42501';
  end if;
  return new;
end $$;

-- The owner's word that someone may be marked as left while still holding equipment, with the reason.
create table custody_leaver_overrides (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  employee_id  uuid not null,
  reason       text not null check (length(btrim(reason)) between 3 and 300),
  -- What they still held, as text, for the record.
  holding      text not null check (length(holding) <= 2000),
  created_by   uuid not null references users(id),
  created_at   timestamptz not null default now(),
  foreign key (employee_id, company_id) references employees (id, company_id)
);

/** Nobody is marked as left while they hold company equipment, unless the owner overrides it in the same step. */
create or replace function guard_leaver_equipment() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if new.status = 'left' and old.status <> 'left'
     and exists (select 1 from asset_custody c where c.company_id = new.company_id and c.employee_id = new.id and c.returned_on is null)
     and not exists (
       select 1 from custody_leaver_overrides o
        where o.company_id = new.company_id and o.employee_id = new.id and o.created_by = app_user_id() and o.created_at = now()) then
    raise exception 'Axyon: they still hold company equipment. Record it as returned first, or the owner overrides this with a reason.' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger employees_leaver_equipment before update of status on employees
  for each row execute function guard_leaver_equipment();

-- ---------------------------------------------------------------- vehicles

create table vehicles (
  asset_id           uuid primary key,
  company_id         uuid not null references companies(id),
  registration       text not null check (registration ~ '^[A-Z0-9][A-Z0-9 -]{1,14}$'),
  logbook_number     text check (logbook_number is null or length(logbook_number) <= 40),
  make_model         text check (make_model is null or length(make_model) <= 80),
  inspection_due     date,
  service_due_on     date,
  service_due_km     integer check (service_due_km is null or service_due_km between 0 and 5000000),
  odometer_km        integer check (odometer_km is null or odometer_km between 0 and 5000000),
  -- What a billable kilometre is charged at, in cents. Null: not set.
  rate_per_km_minor  bigint check (rate_per_km_minor is null or rate_per_km_minor between 0 and 100000),
  updated_by         uuid not null references users(id),
  updated_at         timestamptz not null default now(),
  unique (asset_id, company_id),
  foreign key (asset_id, company_id) references fixed_assets (id, company_id)
);
create unique index vehicles_registration on vehicles (company_id, replace(registration, ' ', ''));

create table vehicle_fuel (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  asset_id      uuid not null,
  filled_on     date not null,
  litres        numeric(8,2) not null check (litres > 0 and litres <= 5000),
  amount_minor  bigint not null check (amount_minor between 1 and 1000000000000),
  odometer_km   integer check (odometer_km is null or odometer_km between 0 and 5000000),
  -- Where the money is in the books, if it was claimed or paid from petty cash.
  claim_id      uuid,
  voucher_id    uuid,
  note          text check (note is null or length(note) <= 300),
  created_by    uuid not null references users(id),
  created_at    timestamptz not null default now(),
  check (claim_id is null or voucher_id is null),
  foreign key (asset_id, company_id) references vehicles (asset_id, company_id),
  foreign key (claim_id, company_id) references expense_claims (id, company_id),
  foreign key (voucher_id, company_id) references petty_cash_vouchers (id, company_id)
);
create index vehicle_fuel_asset on vehicle_fuel (company_id, asset_id, filled_on);

create table vehicle_trips (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references companies(id),
  asset_id           uuid not null,
  trip_date          date not null,
  start_km           integer not null check (start_km between 0 and 5000000),
  end_km             integer not null check (end_km between 0 and 5000000),
  purpose            text not null check (length(btrim(purpose)) between 1 and 200),
  driver             text check (driver is null or length(driver) <= 120),
  project_id         uuid,
  billable           boolean not null default false,
  rate_per_km_minor  bigint check (rate_per_km_minor is null or rate_per_km_minor between 0 and 100000),
  -- Distance times the rate, for a billable trip.
  amount_minor       bigint not null default 0 check (amount_minor >= 0),
  created_by         uuid not null references users(id),
  created_at         timestamptz not null default now(),
  check (end_km > start_km),
  check (not billable or (project_id is not null and rate_per_km_minor is not null)),
  check (amount_minor = case when billable then (end_km - start_km) * rate_per_km_minor else 0 end),
  foreign key (asset_id, company_id) references vehicles (asset_id, company_id),
  foreign key (project_id, company_id) references projects (id, company_id)
);
create index vehicle_trips_asset on vehicle_trips (company_id, asset_id, trip_date);
create index vehicle_trips_project on vehicle_trips (company_id, project_id) where project_id is not null;

-- ---------------------------------------------------------------- triggers

create trigger fixed_assets_guard before insert or update on fixed_assets
  for each row execute function guard_fixed_asset();
create trigger depreciation_runs_guard before insert or update on depreciation_runs
  for each row execute function guard_depreciation_run();
create trigger asset_disposals_guard before insert or update on asset_disposals
  for each row execute function guard_asset_disposal();
create trigger equipment_items_guard before insert or update on equipment_items
  for each row execute function guard_equipment_item();
create trigger asset_custody_guard before insert or update on asset_custody
  for each row execute function guard_asset_custody();

-- --------------------------------------------------------------- isolation
--
-- Every table: its own company only, and within it only what the person's role allows. Custody is
-- also read by HR (the employee's record) and by the employee it belongs to, and by nobody else.

do $$
declare
  t text;
begin
  foreach t in array array['asset_categories', 'capitalised_bill_lines', 'fixed_assets', 'depreciation_runs', 'asset_disposals',
                           'asset_depreciation', 'equipment_items', 'asset_custody', 'custody_leaver_overrides', 'vehicles',
                           'vehicle_fuel', 'vehicle_trips', 'employee_names'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
  end loop;
  -- Read with assets:view; nothing else about these is special.
  foreach t in array array['asset_categories', 'capitalised_bill_lines', 'fixed_assets', 'depreciation_runs', 'asset_disposals',
                           'asset_depreciation', 'equipment_items', 'vehicles', 'vehicle_fuel', 'vehicle_trips'] loop
    execute format('create policy %I on %I for select using (company_id = app_company_id() and (select app_can(''assets'', ''view'')))', t || '_read', t);
  end loop;
end $$;

-- Categories say where an asset's cost and depreciation post, so adding one, a standard one included,
-- needs assets:edit, as oneself. (The standard ones are made the first time someone who may edit
-- the register opens it; seeing the register is not enough.)
create policy asset_categories_add on asset_categories for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'edit')) and created_by = app_user_id());
create policy asset_categories_change on asset_categories for update
  using (company_id = app_company_id() and (select app_can('assets', 'edit')))
  with check (company_id = app_company_id() and (select app_can('assets', 'edit')));

create policy capitalised_bill_lines_add on capitalised_bill_lines for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'create')) and created_by = app_user_id());

create policy fixed_assets_add on fixed_assets for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'create')));
create policy fixed_assets_change on fixed_assets for update
  using (company_id = app_company_id() and ((select app_can('assets', 'edit')) or (select app_can('assets', 'approve'))))
  with check (company_id = app_company_id() and ((select app_can('assets', 'edit')) or (select app_can('assets', 'approve'))));

create policy depreciation_runs_add on depreciation_runs for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'edit')));
create policy depreciation_runs_change on depreciation_runs for update
  using (company_id = app_company_id() and (select app_can('assets', 'edit')))
  with check (company_id = app_company_id() and (select app_can('assets', 'edit')));

create policy asset_disposals_add on asset_disposals for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'edit')));
create policy asset_disposals_change on asset_disposals for update
  using (company_id = app_company_id() and ((select app_can('assets', 'edit')) or (select app_can('assets', 'approve'))))
  with check (company_id = app_company_id() and ((select app_can('assets', 'edit')) or (select app_can('assets', 'approve'))));

-- Charged by a run (assets:edit) or by the approval of a disposal (assets:approve).
create policy asset_depreciation_add on asset_depreciation for insert with check (
  company_id = app_company_id()
  and ((run_id is not null and (select app_can('assets', 'edit'))) or (disposal_id is not null and (select app_can('assets', 'approve')))));
create policy asset_depreciation_change on asset_depreciation for update
  using (company_id = app_company_id() and (select app_can('assets', 'edit')))
  with check (company_id = app_company_id() and (select app_can('assets', 'edit')));

create policy equipment_items_add on equipment_items for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'create')));
create policy equipment_items_change on equipment_items for update
  using (company_id = app_company_id() and (select app_can('assets', 'edit')))
  with check (company_id = app_company_id() and (select app_can('assets', 'edit')));

create policy asset_custody_read on asset_custody for select using (
  company_id = app_company_id()
  and ((select app_can('assets', 'view')) or (select app_can('hr', 'view')) or (select app_can('hr', 'edit')) or app_is_own_employee(employee_id)));
create policy asset_custody_add on asset_custody for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'edit')));
-- A return is recorded with assets:edit; approving a disposal (assets:approve) also ends the custody.
create policy asset_custody_change on asset_custody for update
  using (company_id = app_company_id() and ((select app_can('assets', 'edit')) or (select app_can('assets', 'approve'))))
  with check (company_id = app_company_id() and ((select app_can('assets', 'edit')) or (select app_can('assets', 'approve'))));

-- Names: read by people who see assets or people; written only by the trigger (as the tables' owner,
-- who is held to this policy too: the row's company is the one in use).
create policy employee_names_read on employee_names for select using (
  company_id = app_company_id() and ((select app_can('assets', 'view')) or (select app_can('hr', 'view'))));
create policy employee_names_sync_add on employee_names for insert with check (company_id = app_company_id());
create policy employee_names_sync_change on employee_names for update
  using (company_id = app_company_id()) with check (company_id = app_company_id());
grant select on employee_names to axyon_app;

create policy custody_leaver_overrides_read on custody_leaver_overrides for select using (
  company_id = app_company_id() and (app_is_company_owner() or (select app_can('hr', 'view')) or (select app_can('assets', 'view'))));
create policy custody_leaver_overrides_add on custody_leaver_overrides for insert with check (
  company_id = app_company_id() and app_is_company_owner() and created_by = app_user_id());

create policy vehicles_add on vehicles for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'edit')) and updated_by = app_user_id());
create policy vehicles_change on vehicles for update
  using (company_id = app_company_id() and ((select app_can('assets', 'edit')) or (select app_can('assets', 'create'))))
  with check (company_id = app_company_id() and ((select app_can('assets', 'edit')) or (select app_can('assets', 'create'))) and updated_by = app_user_id());

create policy vehicle_fuel_add on vehicle_fuel for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'create')) and created_by = app_user_id());
create policy vehicle_trips_add on vehicle_trips for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'create')) and created_by = app_user_id());

grant select, insert on asset_categories, capitalised_bill_lines, fixed_assets, depreciation_runs, asset_disposals, asset_depreciation,
  equipment_items, asset_custody, custody_leaver_overrides, vehicles, vehicle_fuel, vehicle_trips to axyon_app;
-- Nothing here is ever deleted, and only these columns ever change.
grant update (name, method, life_months, rate_bp, asset_account, accum_account, expense_account, tax_class, archived_at, updated_at) on asset_categories to axyon_app;
grant update (tag, name, serial_number, residual_minor, location, condition, warranty_end, insurance_end, notes, status, disposed_on,
              accumulated_minor, depreciated_through, updated_at) on fixed_assets to axyon_app;
grant update (status, undone_by, undone_at, undo_reason, undo_entry_id) on depreciation_runs to axyon_app;
grant update (undone_at) on asset_depreciation to axyon_app;
grant update (status, decided_by, decided_at, decision_note, book_value_minor, catch_up_minor, gain_minor, vat_minor, journal_entry_id) on asset_disposals to axyon_app;
grant update (name, serial_number, cost_minor, acquired_on, location, condition, notes, status, updated_at) on equipment_items to axyon_app;
grant update (returned_on, returned_by, condition_in, return_note) on asset_custody to axyon_app;
grant update (registration, logbook_number, make_model, inspection_due, service_due_on, service_due_km, odometer_km, rate_per_km_minor,
              updated_by, updated_at) on vehicles to axyon_app;

-- ------------------------------------------------ the background worker's question
--
-- Which companies have a month of depreciation ready to run: assets in use bought before this
-- month, and no run yet for last month. For the worker (0027, job `assets.depreciation`), which asks
-- outside any one company. It answers the company's id and the first month not yet run, nothing
-- else, and it posts nothing: a run is made by a person who may (guard_depreciation_run). The
-- function sees across companies through policies that apply to the role owning it alone, opened
-- by a setting only while it runs (the pattern of 0027's due_payment_checks).
create policy worker_scan on fixed_assets for select to current_user
  using (current_setting('app.worker_scan', true) = 'depreciation');
create policy worker_scan on depreciation_runs for select to current_user
  using (current_setting('app.worker_scan', true) = 'depreciation');

create or replace function depreciation_due_companies(p_today date) returns table (company_id uuid, month date)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  this_month date;
  last_month date;
begin
  if p_today is null then
    raise exception 'Axyon: not a date' using errcode = '22023';
  end if;
  this_month := date_trunc('month', p_today)::date;
  last_month := (this_month - interval '1 month')::date;
  perform set_config('app.worker_scan', 'depreciation', true);
  return query
    select c.company_id, coalesce((c.latest + interval '1 month')::date, last_month)
      from (select a.company_id,
                   (select max(r.month) from depreciation_runs r where r.company_id = a.company_id and r.status = 'posted') as latest
              from fixed_assets a
             where a.status = 'active' and a.acquired_on < this_month
             group by a.company_id) c
     where c.latest is null or c.latest < last_month
     order by c.company_id
     limit 5000;
  perform set_config('app.worker_scan', '', true);
end $$;
revoke all on function depreciation_due_companies(date) from public;
grant execute on function depreciation_due_companies(date) to axyon_worker;

-- --------------------------------------------- existing companies catch up
--
-- The standard roles get exactly what a company made today gets for the new area (SYSTEM_ROLES in
-- services/permissions.ts; test/upgrade-backfill.test.ts checks it): the Owner everything, the
-- Accountant view, create and edit, the Viewer view. Every company gets the two machinery accounts,
-- and the names of the people already on record are copied.
-- FORCE is lifted only inside this transaction: ALTER TABLE keeps the tables locked until it ends,
-- so no other session ever sees them without it, and any failure rolls everything back. No
-- temporary table: production gives the migration owner no TEMP right.
do $$
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;
  alter table accounts no force row level security;
  alter table employees no force row level security;
  alter table employee_names no force row level security;

  -- The names of the people already on record.
  insert into employee_names (employee_id, company_id, full_name, status)
  select e.id, e.company_id, e.full_name, e.status from employees e
  on conflict (employee_id) do nothing;

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, 'assets', g.action
    from roles r
    join (values
      ('Owner', 'view'), ('Owner', 'create'), ('Owner', 'edit'), ('Owner', 'approve'), ('Owner', 'export'), ('Owner', 'delete'), ('Owner', 'admin'),
      ('Accountant', 'view'), ('Accountant', 'create'), ('Accountant', 'edit'),
      ('Viewer', 'view')
    ) as g(role_name, action) on g.role_name = r.name and r.is_system
   where not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = 'assets' and p.action = g.action);

  -- Every company has its Owner role; companies itself stays forced, so companies are found through roles.
  insert into accounts (company_id, code, name, type, statement_line, is_contra)
  select c.company_id, a.code, a.name, 'asset', 'Property, plant and equipment', a.contra
    from (select distinct company_id from roles) c
   cross join (values ('1540', 'Plant and machinery, cost', false), ('1545', 'Plant and machinery, accumulated depreciation', true)) as a(code, name, contra)
   where not exists (select 1 from accounts x where x.company_id = c.company_id and x.code = a.code);

  alter table roles force row level security;
  alter table role_permissions force row level security;
  alter table accounts force row level security;
  alter table employees force row level security;
  alter table employee_names force row level security;
end $$;

commit;
