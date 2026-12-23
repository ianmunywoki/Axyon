-- 0028: products and stock, with purchase orders (Ian's direction of 17 Dec 2026, Approvals AP-015:
-- "Axyon must also serve organisations that hold inventory").
--
--   * A company switches the module on ("We sell or hold goods"); until then nothing here shows, and
--     the API counts the new grants for nothing (services/permissions.ts, loadActor).
--   * Goods are items in the existing catalogue (one list of things a company sells or buys): a kind
--     (service, stocked or non-stocked), a code, accounts, reorder points and optional batch, expiry
--     and serial tracking. The KRA item classification fields are the catalogue's own (eTIMS, 0026).
--   * Stock lives at locations (stores, shops, vans). Every change is an immutable movement row:
--     opening, received, sold, returned, transferred, adjusted or counted. Quantities can't go below
--     zero unless the company allows it. Each item's value (weighted average or FIFO, chosen before
--     the first movement; never LIFO, IFRS for SMEs 13.18) is kept in stock_values, and the database
--     checks at every commit that it equals the sum of the item's movements.
--   * Purchase orders: draft, approved by someone other than the raiser (the owner excepted), sent,
--     received in part or in full (goods received notes), then billed. A bill made from an order is
--     matched against it (ordered, received, billed); a bill that doesn't match waits for approval
--     before it can be paid.
--   * Stock counts and adjustments wait for approval; above the company's stock adjustment limit
--     (co-signed limits, KES 10,000 to start) someone other than the counter approves (the owner
--     excepted, as with journals).
--   * Accounts: goods received not invoiced (2005), sale of goods (4050), cost of goods sold (5050),
--     stock adjustments and losses (5060). Inventory (1200) is already in the chart.
--   * Permissions: inventory and purchasing, and the standard Storekeeper role.
--
-- Forward-safe: new tables, new nullable or defaulted columns, new triggers that code from before this
-- migration never meets (it writes none of these tables and no bill from an order), one wider check
-- constraint on approval limits and one on journal sources. Rollback: revert the code; leaving 0028
-- applied is harmless.

begin;

-- ------------------------------------------------------------------ helpers

-- The approval limit keys every wave-1 migration agrees on (wave 1 common rules, 17 Dec 2026).
alter table approval_limits drop constraint approval_limits_key_check;
alter table approval_limits add constraint approval_limits_key_check check (key in ('journal', 'stock_adjustment', 'asset_capitalisation'));
alter table approval_limit_changes drop constraint approval_limit_changes_key_check;
alter table approval_limit_changes add constraint approval_limit_changes_key_check check (key in ('journal', 'stock_adjustment', 'asset_capitalisation'));

-- Stock postings are a new ledger source ('stock'). Three wave-1 migrations re-make this constraint
-- (0027 arrivals, 0028 stock, 0029 assets), and the last one applied would drop the others' values,
-- so each sets it to exactly this one list (waves 2 and 3 design, section 1.3, C1).
alter table journal_entries drop constraint journal_entries_source_type_check;
alter table journal_entries add constraint journal_entries_source_type_check check (source_type in
  ('invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal', 'credit_note', 'opening',
   'petty_cash', 'transfer', 'expense_claim', 'other_receipt', 'bank_charge', 'refund', 'credit_applied',
   'stock', 'asset', 'depreciation'));

-- ------------------------------------------------------------------ settings

create table stock_settings (
  company_id      uuid primary key references companies(id),
  enabled         boolean not null default false,
  valuation       text not null default 'average' check (valuation in ('average', 'fifo')),
  allow_negative  boolean not null default false,
  updated_by      uuid not null references users(id),
  updated_at      timestamptz not null default now()
);

create or replace function app_stock_on() returns boolean
language sql stable as $$
  select coalesce((select s.enabled from stock_settings s where s.company_id = app_company_id()), false)
$$;

/** The company's stock adjustment limit in cents: its own once co-signed, or KES 10,000. */
create or replace function app_stock_limit() returns bigint
language sql stable as $$
  select coalesce((select l.amount_minor from approval_limits l where l.company_id = app_company_id() and l.key = 'stock_adjustment'), 1000000)
$$;

-- ------------------------------------------------------------- the catalogue

alter table catalogue_items
  add column kind                 text not null default 'service' check (kind in ('service', 'stocked', 'non_stocked')),
  add column sku                  text check (sku is null or sku ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$'),
  add column inventory_account    text check (inventory_account is null or inventory_account ~ '^[0-9]{4}$'),
  add column cost_account         text check (cost_account is null or cost_account ~ '^[0-9]{4}$'),
  add column purchase_price_minor bigint check (purchase_price_minor is null or purchase_price_minor between 0 and 1000000000000),
  add column reorder_level        numeric(18, 3) check (reorder_level is null or reorder_level >= 0),
  add column reorder_qty          numeric(18, 3) check (reorder_qty is null or reorder_qty > 0),
  add column track_batches        boolean not null default false,
  add column track_expiry         boolean not null default false,
  add column track_serials        boolean not null default false;
alter table catalogue_items
  add constraint catalogue_items_stocked_accounts check (kind <> 'stocked' or (inventory_account is not null and cost_account is not null)),
  add constraint catalogue_items_tracking check ((not track_expiry or track_batches) and not (track_batches and track_serials) and (kind = 'stocked' or not (track_batches or track_serials)));
create unique index catalogue_items_sku on catalogue_items (company_id, lower(sku)) where sku is not null;
create unique index if not exists catalogue_items_id_company on catalogue_items (id, company_id);
grant update (kind, sku, inventory_account, cost_account, purchase_price_minor, reorder_level, reorder_qty, track_batches, track_expiry, track_serials)
  on catalogue_items to axyon_app;

-- --------------------------------------------------------------- locations

create table stock_locations (
  id          uuid primary key,
  company_id  uuid not null references companies(id),
  name        text not null check (length(btrim(name)) between 1 and 80),
  kind        text not null default 'store' check (kind in ('store', 'shop', 'van', 'other')),
  is_default  boolean not null default false,
  active      boolean not null default true,
  created_by  uuid not null references users(id),
  created_at  timestamptz not null default now(),
  unique (id, company_id),
  check (active or not is_default)
);
create unique index stock_locations_name on stock_locations (company_id, lower(btrim(name)));
create unique index stock_locations_default on stock_locations (company_id) where is_default;

-- --------------------------------------------------------------- movements

create table stock_movements (
  id                uuid primary key,
  company_id        uuid not null references companies(id),
  item_id           uuid not null,
  location_id       uuid not null,
  kind              text not null check (kind in ('opening', 'received', 'sold', 'returned', 'transferred', 'adjusted', 'counted')),
  -- Signed: goods in above zero, goods out below.
  quantity          numeric(18, 3) not null check (quantity <> 0),
  -- What the movement changed the item's stock value by, in cents (zero for a transfer).
  value_minor       bigint not null,
  batch             text check (batch is null or length(batch) between 1 and 60),
  expires_on        date,
  serial            text check (serial is null or length(serial) between 1 and 80),
  source_type       text not null check (source_type in ('opening', 'goods_receipt', 'invoice', 'credit_note', 'transfer', 'count')),
  source_id         uuid not null,
  journal_entry_id  uuid,
  moved_on          date not null,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  foreign key (item_id, company_id) references catalogue_items (id, company_id),
  foreign key (location_id, company_id) references stock_locations (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  check (serial is null or abs(quantity) = 1),
  check (expires_on is null or batch is not null),
  check (kind = 'transferred' or source_type <> 'transfer'),
  check (kind <> 'transferred' or value_minor = 0)
);
create index stock_movements_item on stock_movements (company_id, item_id, location_id);
create index stock_movements_source on stock_movements (company_id, source_type, source_id);
create index stock_movements_day on stock_movements (company_id, moved_on);

-- Each item's value for the whole company: quantity, value, FIFO layers and the last receipt.
create table stock_values (
  company_id    uuid not null references companies(id),
  item_id       uuid not null,
  quantity      numeric(18, 3) not null default 0,
  value_minor   bigint not null default 0,
  layers        jsonb not null default '[]'::jsonb check (jsonb_typeof(layers) = 'array'),
  last_receipt  jsonb,
  updated_at    timestamptz not null default now(),
  primary key (company_id, item_id),
  foreign key (item_id, company_id) references catalogue_items (id, company_id)
);

-- ---------------------------------------------------------- purchase orders

create table purchase_orders (
  id             uuid primary key,
  company_id     uuid not null references companies(id),
  number         text not null check (number ~ '^PO-[0-9]{4}-[0-9]{4,}$'),
  supplier_id    uuid not null,
  location_id    uuid not null,
  status         text not null default 'draft'
                 check (status in ('draft', 'approved', 'sent', 'part_received', 'received', 'billed', 'cancelled')),
  order_date     date not null,
  expected_on    date,
  -- [{ line, itemId, description, quantity, unitPrice, vat, account }]: quantities in units, prices in cents.
  lines          jsonb not null check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) between 1 and 100),
  net_minor      bigint not null check (net_minor >= 0),
  vat_minor      bigint not null check (vat_minor >= 0),
  gross_minor    bigint not null check (gross_minor >= 0),
  notes          text check (notes is null or length(notes) <= 1000),
  created_by     uuid not null references users(id),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  -- Everyone who has changed what the order says since it was raised (supplier, place, dates, lines,
  -- amounts, notes), each once, in the order they first did. Added to by the guard below from the
  -- session's own person, never taken from the writer, never shortened, and not granted for update.
  changers       uuid[] not null default '{}',
  approved_by    uuid references users(id),
  approved_at    timestamptz,
  sent_at        timestamptz,
  cancelled_by   uuid references users(id),
  cancelled_at   timestamptz,
  cancel_reason  text check (cancel_reason is null or length(cancel_reason) between 3 and 300),
  unique (company_id, number),
  unique (id, company_id),
  foreign key (supplier_id, company_id) references suppliers (id, company_id),
  foreign key (location_id, company_id) references stock_locations (id, company_id),
  check ((approved_by is null) = (approved_at is null)),
  check (status in ('draft', 'cancelled') or approved_by is not null),
  check ((status = 'cancelled') = (cancelled_by is not null))
);
create index purchase_orders_status on purchase_orders (company_id, status);

-- Goods received notes: quantities against an order, at one location.
create table goods_receipts (
  id                uuid primary key,
  company_id        uuid not null references companies(id),
  number            text not null check (number ~ '^GRN-[0-9]{4}-[0-9]{4,}$'),
  order_id          uuid not null,
  location_id       uuid not null,
  received_on       date not null,
  note              text check (note is null or length(note) <= 500),
  -- [{ line, itemId, quantity, value, batch, expiresOn, serials }]
  lines             jsonb not null check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) between 1 and 100),
  value_minor       bigint not null check (value_minor >= 0),
  journal_entry_id  uuid,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  unique (company_id, number),
  unique (id, company_id),
  foreign key (order_id, company_id) references purchase_orders (id, company_id),
  foreign key (location_id, company_id) references stock_locations (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create index goods_receipts_order on goods_receipts (company_id, order_id);

-- A bill made from an order: matched (ordered, received, billed), or waiting for approval to be paid.
alter table bills
  add column purchase_order_id  uuid,
  add column match_status       text check (match_status in ('matched', 'needs_approval', 'approved')),
  -- [{ line, orderLine, quantity, unitPrice }] and [{ code, line, message }]
  add column match_lines        jsonb,
  add column match_flags        jsonb not null default '[]'::jsonb,
  add column match_decided_by   uuid references users(id),
  add column match_decided_at   timestamptz,
  add column match_note         text check (match_note is null or length(match_note) <= 300),
  -- Approved by the company's owner alone, as the only person who could (see guard_bill_match).
  add column match_sole_signer  boolean not null default false;
alter table bills
  add constraint bills_purchase_order_fk foreign key (purchase_order_id, company_id) references purchase_orders (id, company_id),
  add constraint bills_match_consistent check ((purchase_order_id is null) = (match_status is null) and (purchase_order_id is null) = (match_lines is null)),
  add constraint bills_match_decided check ((match_status = 'approved') = (match_decided_by is not null) and (match_decided_by is null) = (match_decided_at is null)),
  add constraint bills_match_sole_signer check (not match_sole_signer or (match_status = 'approved' and length(btrim(coalesce(match_note, ''))) >= 3));
create index bills_purchase_order on bills (company_id, purchase_order_id) where purchase_order_id is not null;
grant update (match_status, match_decided_by, match_decided_at, match_note, match_sole_signer) on bills to axyon_app;

-- ---------------------------------------------------- counts and adjustments

create table stock_counts (
  id                uuid primary key,
  company_id        uuid not null references companies(id),
  number            text not null check (number ~ '^CNT-[0-9]{4}-[0-9]{4,}$'),
  kind              text not null check (kind in ('count', 'adjustment')),
  location_id       uuid not null,
  status            text not null default 'draft' check (status in ('draft', 'submitted', 'approved', 'rejected', 'cancelled')),
  counted_on        date not null,
  reason            text check (reason is null or length(reason) <= 300),
  -- [{ itemId, batch, serial, expected, counted, difference, value }]: quantities in units, value in cents.
  lines             jsonb not null default '[]'::jsonb check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) <= 500),
  -- The differences at cost, every line counted whatever its sign; and in and out netted.
  value_minor       bigint not null default 0 check (value_minor >= 0),
  net_value_minor   bigint not null default 0,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  -- Everyone who has changed the draft (its lines, date or reason) since it was started, each once.
  -- And who handed it in. Both come from the guard below and the session's own person, never from
  -- the writer; the list is never shortened; neither is granted for update.
  changers          uuid[] not null default '{}',
  submitted_by      uuid references users(id),
  submitted_at      timestamptz,
  decided_by        uuid references users(id),
  decided_at        timestamptz,
  decision_note     text check (decision_note is null or length(decision_note) <= 300),
  journal_entry_id  uuid,
  unique (company_id, number),
  unique (id, company_id),
  foreign key (location_id, company_id) references stock_locations (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  check ((status in ('approved', 'rejected')) = (decided_by is not null) and (decided_by is null) = (decided_at is null)),
  check (status = 'draft' or status = 'cancelled' or submitted_at is not null)
);
create index stock_counts_status on stock_counts (company_id, status);

-- ------------------------------------------------------------ row-level security

do $$
declare
  t text;
begin
  foreach t in array array['stock_settings', 'stock_locations', 'stock_movements', 'stock_values', 'purchase_orders', 'goods_receipts', 'stock_counts'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
  end loop;
end $$;

-- Everyone in the company reads whether it holds goods; company-settings admins (the owner by default) change it.
-- Whether stock may go below zero is the registered owner's alone (guard_stock_settings).
create policy company_isolation on stock_settings
  using (company_id = app_company_id())
  with check (company_id = app_company_id() and app_can('settings', 'edit') and updated_by = app_user_id());
create policy company_isolation on stock_locations using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy company_isolation on stock_movements using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy company_isolation on stock_values using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy company_isolation on purchase_orders using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy company_isolation on goods_receipts using (company_id = app_company_id()) with check (company_id = app_company_id());
create policy company_isolation on stock_counts using (company_id = app_company_id()) with check (company_id = app_company_id());

-- Movements and goods received notes are never changed or removed: corrections are new movements.
grant select, insert on stock_settings, stock_locations, stock_movements, stock_values, purchase_orders, goods_receipts, stock_counts to axyon_app;
grant update (enabled, valuation, allow_negative, updated_by, updated_at) on stock_settings to axyon_app;
grant update (name, kind, active) on stock_locations to axyon_app;
grant update (quantity, value_minor, layers, last_receipt, updated_at) on stock_values to axyon_app;
grant update (supplier_id, location_id, status, order_date, expected_on, lines, net_minor, vat_minor, gross_minor, notes, updated_at,
              approved_by, approved_at, sent_at, cancelled_by, cancelled_at, cancel_reason) on purchase_orders to axyon_app;
grant update (status, counted_on, reason, lines, value_minor, net_value_minor, submitted_at, decided_by, decided_at, decision_note, journal_entry_id)
  on stock_counts to axyon_app;

-- ---------------------------------------------------------------- guards
--
-- The API checks all of this first; the database refuses it again, as the app's own role, whatever the
-- app does. Migrations (the schema's owner) pass.

create or replace function guard_stock_settings() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  -- Off by default; only the company's registered owner lets stock go below zero, or stops it again.
  if new.allow_negative is distinct from (case when tg_op = 'INSERT' then false else old.allow_negative end) and not app_is_company_owner() then
    raise exception 'Only the company owner changes whether stock may go below zero' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new.valuation is distinct from old.valuation
     and exists (select 1 from stock_movements m where m.company_id = new.company_id) then
    raise exception 'The valuation method is fixed once stock has moved' using errcode = '42501';
  end if;
  if not new.enabled and (exists (select 1 from stock_values v where v.company_id = new.company_id and (v.quantity <> 0 or v.value_minor <> 0))
     or exists (select 1 from purchase_orders o where o.company_id = new.company_id and o.status in ('draft', 'approved', 'sent', 'part_received'))) then
    raise exception 'Stock is still held or ordered: count it to zero and close open orders first' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger stock_settings_guard before insert or update on stock_settings for each row execute function guard_stock_settings();

create or replace function guard_catalogue_stock() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  if tg_op = 'INSERT' then
    if new.kind <> 'service' or new.sku is not null or new.inventory_account is not null or new.cost_account is not null
       or new.purchase_price_minor is not null or new.reorder_level is not null or new.reorder_qty is not null then
      if not (app_stock_on() and app_can('inventory', 'edit')) then
        raise exception 'Adding goods needs the stock module and inventory editing' using errcode = '42501';
      end if;
    end if;
    return new;
  end if;
  -- One catalogue, two keepers. Whatever changes on a service (its name, price, VAT, KRA's codes),
  -- the writer may edit the services list; whatever changes on goods, the writer may edit stock. An
  -- item crosses from one to the other only with both rights, and a service carries no stock details.
  if new is distinct from old then
    if (old.kind = 'service' or new.kind = 'service') and not app_can('invoices', 'edit') then
      raise exception 'Changing a service needs invoice editing' using errcode = '42501';
    end if;
    if (old.kind <> 'service' or new.kind <> 'service') and not (app_stock_on() and app_can('inventory', 'edit')) then
      raise exception 'Changing goods needs the stock module and inventory editing' using errcode = '42501';
    end if;
  end if;
  if (new.kind, new.sku, new.inventory_account, new.cost_account, new.purchase_price_minor, new.reorder_level, new.reorder_qty,
      new.track_batches, new.track_expiry, new.track_serials)
     is distinct from (old.kind, old.sku, old.inventory_account, old.cost_account, old.purchase_price_minor, old.reorder_level, old.reorder_qty,
      old.track_batches, old.track_expiry, old.track_serials) then
    if old.kind = 'service' and new.kind = 'service' then
      raise exception 'A service carries no stock details' using errcode = '42501';
    end if;
    if (new.kind, new.track_batches, new.track_expiry, new.track_serials, new.inventory_account)
       is distinct from (old.kind, old.track_batches, old.track_expiry, old.track_serials, old.inventory_account)
       and exists (select 1 from stock_movements m where m.company_id = new.company_id and m.item_id = new.id) then
      raise exception 'An item that has moved keeps its kind, tracking and inventory account' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;
create trigger catalogue_items_stock_guard before insert or update on catalogue_items for each row execute function guard_catalogue_stock();

create or replace function guard_stock_location() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  -- The main location is made when the module is first switched on, by whoever may switch it on.
  if not (app_stock_on() and (app_can('inventory', 'edit')
          or (tg_op = 'INSERT' and new.is_default and app_can('settings', 'edit')))) then
    raise exception 'Locations need the stock module and inventory editing' using errcode = '42501';
  end if;
  if new.created_by is distinct from (case when tg_op = 'INSERT' then app_user_id() else old.created_by end) then
    raise exception 'A location is added as the person adding it' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new.is_default is distinct from old.is_default then
    raise exception 'The main location stays the main location' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger stock_locations_guard before insert or update on stock_locations for each row execute function guard_stock_location();

-- Who may move stock, by what moved it.
create or replace function guard_stock_movement() returns trigger
language plpgsql as $$
declare
  allowed boolean;
begin
  if is_schema_admin() then return new; end if;
  if not app_stock_on() then
    raise exception 'The stock module is off' using errcode = '42501';
  end if;
  if new.created_by is distinct from app_user_id() then
    raise exception 'A movement is recorded as the person recording it' using errcode = '42501';
  end if;
  if not exists (select 1 from catalogue_items i where i.id = new.item_id and i.kind = 'stocked') then
    raise exception 'Only stocked items move' using errcode = '42501';
  end if;
  allowed := case new.source_type
    when 'invoice' then app_can('invoices', 'create') and new.kind = 'sold' and new.quantity < 0
    when 'credit_note' then app_can('invoices', 'edit') and new.kind = 'returned' and new.quantity > 0
    when 'goods_receipt' then app_can('inventory', 'create') and new.kind = 'received' and new.quantity > 0
    when 'transfer' then app_can('inventory', 'create') and new.kind = 'transferred'
    when 'count' then app_can('inventory', 'approve') and new.kind in ('counted', 'adjusted')
    when 'opening' then app_is_company_owner() and new.kind = 'opening' and new.quantity > 0
    else false
  end;
  if not coalesce(allowed, false) then
    raise exception 'Your role does not allow this stock movement' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger stock_movements_guard before insert on stock_movements for each row execute function guard_stock_movement();

-- Nothing goes below zero where it is held, unless the company allows it; a serial number is in one place at most.
create or replace function check_stock_levels() returns trigger
language plpgsql as $$
declare
  negative_ok boolean;
begin
  select coalesce((select s.allow_negative from stock_settings s where s.company_id = new.company_id), false) into negative_ok;
  if not negative_ok and new.quantity < 0 then
    if (select sum(m.quantity) from stock_movements m where m.company_id = new.company_id and m.item_id = new.item_id and m.location_id = new.location_id) < 0 then
      raise exception 'Not enough stock there' using errcode = '23514';
    end if;
    if new.batch is not null and (select sum(m.quantity) from stock_movements m
        where m.company_id = new.company_id and m.item_id = new.item_id and m.location_id = new.location_id and m.batch = new.batch) < 0 then
      raise exception 'Not enough of that batch there' using errcode = '23514';
    end if;
  end if;
  if new.serial is not null and (
       (select sum(m.quantity) from stock_movements m where m.company_id = new.company_id and m.item_id = new.item_id and m.serial = new.serial) not in (0, 1)
       or (select sum(m.quantity) from stock_movements m
            where m.company_id = new.company_id and m.item_id = new.item_id and m.location_id = new.location_id and m.serial = new.serial) not in (0, 1)) then
    raise exception 'Serial number % is not where that says', new.serial using errcode = '23514';
  end if;
  return null;
end $$;
create trigger stock_movements_levels after insert on stock_movements for each row execute function check_stock_levels();

-- At commit: each item's stored value equals the sum of its movements, so a value is never set by hand.
create or replace function check_stock_value() returns trigger
language plpgsql as $$
declare
  q numeric;
  v bigint;
  sq numeric;
  sv bigint;
begin
  select coalesce(sum(m.quantity), 0), coalesce(sum(m.value_minor), 0) into q, v
    from stock_movements m where m.company_id = new.company_id and m.item_id = new.item_id;
  select coalesce(s.quantity, 0), coalesce(s.value_minor, 0) into sq, sv
    from stock_values s where s.company_id = new.company_id and s.item_id = new.item_id;
  if coalesce(sq, 0) <> q or coalesce(sv, 0) <> v then
    raise exception 'Stock value out of step with its movements' using errcode = '23514';
  end if;
  return null;
end $$;
create constraint trigger stock_values_in_step after insert or update on stock_values
  deferrable initially deferred for each row execute function check_stock_value();
create constraint trigger stock_movements_in_step after insert on stock_movements
  deferrable initially deferred for each row execute function check_stock_value();

-- At commit: every movement has its document behind it, and a transfer takes nothing out of the company.
--   * A movement said to come from a goods received note, an invoice, a credit note or a count names
--     one that exists in the same company (a count must also be approved: only approval moves stock).
--     Checked at commit, because a goods received note is written after its movements.
--   * The movements of one transfer add up to zero for each item, batch and serial number: what
--     leaves one place arrives at another. A one-sided "transfer" was a way to remove stock with no
--     count and no approval, whatever the stock adjustment limit.
-- Opening stock has no document of its own; it is the company owner's alone (guard_stock_movement).
create or replace function check_stock_movement_source() returns trigger
language plpgsql as $$
declare
  found boolean;
begin
  if is_schema_admin() then return null; end if;
  if new.source_type = 'transfer' then
    if (select coalesce(sum(m.quantity), 0) from stock_movements m
         where m.company_id = new.company_id and m.source_type = 'transfer' and m.source_id = new.source_id and m.item_id = new.item_id
           and m.batch is not distinct from new.batch and m.serial is not distinct from new.serial) <> 0 then
      raise exception 'A transfer puts down what it picks up: its movements add up to zero for each item' using errcode = '23514';
    end if;
    return null;
  end if;
  found := case new.source_type
    when 'goods_receipt' then exists (select 1 from goods_receipts g where g.id = new.source_id and g.company_id = new.company_id)
    when 'invoice' then exists (select 1 from invoices i where i.id = new.source_id and i.company_id = new.company_id)
    when 'credit_note' then exists (select 1 from credit_notes c where c.id = new.source_id and c.company_id = new.company_id)
    when 'count' then exists (select 1 from stock_counts c where c.id = new.source_id and c.company_id = new.company_id and c.status = 'approved')
    else true
  end;
  if not found then
    raise exception 'A stock movement names the document that moved it, and no such % exists', replace(new.source_type, '_', ' ') using errcode = '23514';
  end if;
  return null;
end $$;
create constraint trigger stock_movements_source after insert on stock_movements
  deferrable initially deferred for each row execute function check_stock_movement_source();

create or replace function guard_stock_value() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  if not (app_stock_on() and (app_can('inventory', 'create') or app_can('inventory', 'approve') or app_can('invoices', 'create')
          or app_can('invoices', 'edit') or app_is_company_owner())) then
    raise exception 'Your role does not move stock' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger stock_values_guard before insert or update on stock_values for each row execute function guard_stock_value();

-- Purchase orders: raised, approved by someone else (the owner excepted), sent, received, billed.
-- "Someone else" is neither the person who raised the order nor anyone who has changed what it says:
-- otherwise an approver could rewrite a colleague's draft and approve their own figures. Everyone
-- who changed it is kept, not only the last: a later save by somebody else clears nobody.
create or replace function guard_purchase_order() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  if tg_op = 'INSERT' then
    if not (app_stock_on() and app_can('purchasing', 'create')) or new.created_by is distinct from app_user_id()
       or new.status <> 'draft' or new.approved_by is not null or new.sent_at is not null then
      raise exception 'An order is raised as a draft, by someone allowed to raise orders, as themselves' using errcode = '42501';
    end if;
    new.changers := '{}';
    return new;
  end if;
  if (new.id, new.company_id, new.number, new.created_by, new.created_at) is distinct from (old.id, old.company_id, old.number, old.created_by, old.created_at) then
    raise exception 'An order keeps its number and who raised it' using errcode = '42501';
  end if;
  if (new.supplier_id, new.location_id, new.order_date, new.expected_on, new.lines, new.net_minor, new.vat_minor, new.gross_minor, new.notes)
     is distinct from (old.supplier_id, old.location_id, old.order_date, old.expected_on, old.lines, old.net_minor, old.vat_minor, old.gross_minor, old.notes) then
    if not (old.status = 'draft' and new.status = 'draft' and app_can('purchasing', 'create')) then
      raise exception 'Only a draft order changes' using errcode = '42501';
    end if;
    -- Whoever changes what a draft says joins the list of its changers, whatever the statement says.
    new.changers := case when app_user_id() = any(old.changers) then old.changers else old.changers || app_user_id() end;
  else
    new.changers := old.changers;
  end if;
  if (new.approved_by, new.approved_at) is distinct from (old.approved_by, old.approved_at)
     and not (old.status = 'draft' and new.status = 'approved') then
    raise exception 'An order is approved once' using errcode = '42501';
  end if;
  if new.status is distinct from old.status then
    if old.status = 'draft' and new.status = 'approved' then
      if not app_can('purchasing', 'approve') or new.approved_by is distinct from app_user_id() or new.approved_at is distinct from now()
         or ((new.approved_by = old.created_by or new.approved_by = any(old.changers)) and not app_is_company_owner()) then
        raise exception 'Someone else, allowed to approve orders, approves it' using errcode = '42501';
      end if;
    elsif old.status = 'approved' and new.status = 'sent' then
      if not app_can('purchasing', 'create') or new.sent_at is distinct from now() then
        raise exception 'Your role does not allow sending orders' using errcode = '42501';
      end if;
    elsif old.status in ('approved', 'sent', 'part_received') and new.status in ('part_received', 'received') then
      if not app_can('inventory', 'create') then
        raise exception 'Your role does not allow receiving goods' using errcode = '42501';
      end if;
    elsif old.status in ('approved', 'sent', 'part_received', 'received') and new.status = 'billed' then
      -- Fully received and fully billed: set by whichever of the two comes last.
      if not (app_can('bills', 'create') or app_can('inventory', 'create')) then
        raise exception 'Your role does not allow closing orders' using errcode = '42501';
      end if;
    elsif old.status in ('draft', 'approved', 'sent') and new.status = 'cancelled' then
      if not app_can('purchasing', 'create') or new.cancelled_by is distinct from app_user_id() or new.cancelled_at is distinct from now()
         or exists (select 1 from goods_receipts g where g.order_id = old.id) then
        raise exception 'An order with nothing received is cancelled by someone allowed to raise orders' using errcode = '42501';
      end if;
    else
      raise exception 'An order can''t go from % to %', old.status, new.status using errcode = '42501';
    end if;
  end if;
  if new.sent_at is distinct from old.sent_at and not (old.status = 'approved' and new.status = 'sent') then
    raise exception 'An order is sent once' using errcode = '42501';
  end if;
  if (new.cancelled_by, new.cancelled_at, new.cancel_reason) is distinct from (old.cancelled_by, old.cancelled_at, old.cancel_reason) and new.status <> 'cancelled' then
    raise exception 'Only cancelling sets who cancelled' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger purchase_orders_guard before insert or update on purchase_orders for each row execute function guard_purchase_order();

create or replace function guard_goods_receipt() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  if not (app_stock_on() and app_can('inventory', 'create')) or new.created_by is distinct from app_user_id() then
    raise exception 'Goods are received by someone allowed to, as themselves' using errcode = '42501';
  end if;
  if not exists (select 1 from purchase_orders o where o.id = new.order_id and o.status in ('approved', 'sent', 'part_received')) then
    raise exception 'Goods are received only against an approved order still waiting for them' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger goods_receipts_guard before insert on goods_receipts for each row execute function guard_goods_receipt();

/** Anyone else, active in this company and not an AI agent, who may approve orders, and so the match of a bill. The test app_other_limit_cosigners() makes for limits, for purchasing. */
create or replace function app_other_order_approvers() returns integer
language sql stable as $$
  select count(distinct m.user_id)::int
    from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id and rp.scope = 'all'
    join users u on u.id = m.user_id
   where m.company_id = app_company_id() and m.status = 'active' and m.user_id <> app_user_id() and not u.is_agent
     and rp.module = 'purchasing' and rp.action in ('approve', 'admin')
$$;

-- A bill made from an order is never approved when it is recorded; a bill that doesn't match is
-- approved for payment once, by someone allowed to approve orders other than whoever recorded it,
-- and then paid.
-- One way out, so a company with nobody else is not left with a bill it can never pay (Ian, 23 Dec
-- 2026, approval AP-019; the rule approval limits already follow): the company's registered owner
-- may approve the match of a bill they recorded themselves only while no other active person may
-- approve orders, with a note, and it is recorded as approved by one signer. The day a second
-- approver exists the owner is refused again, like anyone.
create or replace function guard_bill_match() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  if tg_op = 'INSERT' then
    if new.match_sole_signer then
      raise exception 'A bill is not approved when it is recorded' using errcode = '42501';
    end if;
    if new.purchase_order_id is not null and (new.match_status not in ('matched', 'needs_approval') or not app_can('purchasing', 'view')) then
      raise exception 'A bill from an order is matched against it when it is recorded' using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.purchase_order_id, new.match_lines, new.match_flags) is distinct from (old.purchase_order_id, old.match_lines, old.match_flags) then
    raise exception 'A bill''s order and match don''t change' using errcode = '42501';
  end if;
  if (new.match_status, new.match_decided_by, new.match_decided_at, new.match_note, new.match_sole_signer)
     is distinct from (old.match_status, old.match_decided_by, old.match_decided_at, old.match_note, old.match_sole_signer) then
    if not (old.match_status = 'needs_approval' and new.match_status = 'approved' and app_can('purchasing', 'approve')
            and new.match_decided_by = app_user_id() and new.match_decided_at = now()
            and ((new.match_decided_by <> old.created_by and not new.match_sole_signer)
                 or (new.match_decided_by = old.created_by and new.match_sole_signer and app_is_company_owner()
                     and app_other_order_approvers() = 0 and length(btrim(coalesce(new.match_note, ''))) >= 3))) then
      raise exception 'Someone else, allowed to approve orders, approves a bill that doesn''t match' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;
create trigger bills_match_guard before insert or update on bills for each row execute function guard_bill_match();

create or replace function guard_bill_payment_match() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  if exists (select 1 from bills b where b.id = new.bill_id and b.match_status = 'needs_approval') then
    raise exception 'This bill doesn''t match its order: it waits for approval before it is paid' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger bill_payments_match before insert on bill_payments for each row execute function guard_bill_payment_match();

-- Counts and adjustments: entered and submitted by someone who counts, decided by someone who approves;
-- above the stock adjustment limit, never by a person who counted (the owner excepted). "Counted"
-- is whoever started the count, everyone who changed the draft, and whoever handed it in. Otherwise
-- an approver could fill in a colleague's draft and approve it alone; and since everyone who changed
-- it is kept, not only the last, somebody else's later line or correction clears nobody.
create or replace function guard_stock_count() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  if new.value_minor <> (select coalesce(sum(abs((l->>'value')::bigint)), 0) from jsonb_array_elements(new.lines) l)
     or new.net_value_minor <> (select coalesce(sum((l->>'value')::bigint), 0) from jsonb_array_elements(new.lines) l) then
    raise exception 'A count''s value is the sum of its lines' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if not (app_stock_on() and app_can('inventory', 'create')) or new.created_by is distinct from app_user_id() or new.status <> 'draft' then
      raise exception 'A count is started as a draft, by someone who counts, as themselves' using errcode = '42501';
    end if;
    new.changers := '{}';
    new.submitted_by := null;
    return new;
  end if;
  if (new.id, new.company_id, new.number, new.kind, new.location_id, new.created_by, new.created_at)
     is distinct from (old.id, old.company_id, old.number, old.kind, old.location_id, old.created_by, old.created_at) then
    raise exception 'A count keeps its number, place and counter' using errcode = '42501';
  end if;
  -- Who changed the draft and who handed it in: kept as they were unless this statement does one of them.
  new.changers := old.changers;
  new.submitted_by := old.submitted_by;
  if (new.lines, new.reason, new.counted_on) is distinct from (old.lines, old.reason, old.counted_on) then
    if not (old.status = 'draft' and app_can('inventory', 'create')) then
      raise exception 'Only a draft count changes' using errcode = '42501';
    end if;
    -- Handing in also rewrites the lines (what each difference is worth); that person is kept as the
    -- one who handed it in, beside everyone who filled the draft in.
    if new.status = 'draft' and not (app_user_id() = any(old.changers)) then
      new.changers := old.changers || app_user_id();
    end if;
  end if;
  if new.status is distinct from old.status then
    if old.status = 'draft' and new.status in ('submitted', 'cancelled') then
      if not app_can('inventory', 'create') or (new.status = 'submitted' and new.submitted_at is distinct from now()) then
        raise exception 'Your role does not allow submitting counts' using errcode = '42501';
      end if;
      if new.status = 'submitted' then
        new.submitted_by := app_user_id();
      end if;
    elsif old.status = 'submitted' and new.status in ('approved', 'rejected') then
      if not app_can('inventory', 'approve') or new.decided_by is distinct from app_user_id() or new.decided_at is distinct from now() then
        raise exception 'Someone allowed to approve stock decides a count, as themselves' using errcode = '42501';
      end if;
      if new.status = 'approved' and (new.decided_by in (old.created_by, old.submitted_by) or new.decided_by = any(old.changers)) and not app_is_company_owner()
         and new.value_minor > app_stock_limit() then
        raise exception 'Above the stock adjustment limit, someone other than the counter approves' using errcode = '42501';
      end if;
    else
      raise exception 'A count can''t go from % to %', old.status, new.status using errcode = '42501';
    end if;
  elsif old.status <> 'draft' and (new.submitted_at, new.decided_by, new.decided_at, new.decision_note)
     is distinct from (old.submitted_at, old.decided_by, old.decided_at, old.decision_note) then
    raise exception 'A decided count stays decided' using errcode = '42501';
  end if;
  if new.journal_entry_id is distinct from old.journal_entry_id and not (old.status = 'submitted' and new.status = 'approved') then
    raise exception 'A count is posted when it is approved' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger stock_counts_guard before insert or update on stock_counts for each row execute function guard_stock_count();

-- ------------------------------------------------- existing companies today
--
-- The new accounts, the Storekeeper role, and exactly the new grants SYSTEM_ROLES gives each standard
-- role (services/permissions.ts; test/upgrade-backfill.test.ts checks it). A company's own role called
-- Storekeeper is kept, and no standard one is made beside it. FORCE is lifted only inside this
-- transaction, as 0024 does: the tables stay locked until it ends, and any failure rolls everything
-- back, FORCE included. No temporary tables (production gives the migrator no TEMP right).
do $$
declare
  grants text[] := array[
    'Accountant:inventory:view', 'Accountant:purchasing:view',
    'Purchases:purchasing:view', 'Purchases:purchasing:create', 'Purchases:inventory:view',
    'Storekeeper:inventory:view', 'Storekeeper:inventory:create',
    'Viewer:inventory:view'
  ];
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;
  alter table accounts no force row level security;

  insert into accounts (company_id, code, name, type, statement_line, is_contra)
  select c.company_id, a.code, a.name, a.type, a.statement_line, false
    from (select distinct company_id from roles) c
   cross join (values
     ('2005', 'Goods received not invoiced', 'liability', 'Trade and other payables'),
     ('4050', 'Revenue, sale of goods', 'revenue', 'Revenue'),
     ('5050', 'Cost of goods sold', 'expense', 'Cost of sales'),
     ('5060', 'Stock adjustments and losses', 'expense', 'Cost of sales')
   ) as a(code, name, type, statement_line)
   where not exists (select 1 from accounts x where x.company_id = c.company_id and x.code = a.code);

  insert into roles (company_id, name, is_system)
  select c.company_id, 'Storekeeper', true
    from (select distinct company_id from roles) c
   where not exists (select 1 from roles r where r.company_id = c.company_id and lower(btrim(r.name)) = 'storekeeper');

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, split_part(g.x, ':', 2), split_part(g.x, ':', 3)
    from roles r join unnest(grants) as g(x) on split_part(g.x, ':', 1) = r.name
   where r.is_system
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = split_part(g.x, ':', 2) and p.action = split_part(g.x, ':', 3));

  -- The Owner role holds every action of the two new areas, as of every other.
  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, m.module, a.action
    from roles r
   cross join (values ('inventory'), ('purchasing')) as m(module)
   cross join (values ('view'), ('create'), ('edit'), ('approve'), ('export'), ('delete'), ('admin')) as a(action)
   where r.is_system and r.name = 'Owner'
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = m.module and p.action = a.action);

  alter table roles force row level security;
  alter table role_permissions force row level security;
  alter table accounts force row level security;
end $$;

commit;
